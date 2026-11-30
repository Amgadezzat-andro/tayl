'use strict';
const { HttpError } = require('../../core/errors');
const { inTransaction } = require('../../core/db');
const { validator } = require('../../core/validate');

/**
 * استلامات الموردين ومرتجعات المشتريات — نقطة الربط مع نواة المخزون (المرحلة 6). لا كتابة مباشرة إلى المخزون أبدًا:
 *  - الاستلام: مستند إضافة عبر services.inventory.documents (createDraft بمصدر purchases ثم post داخليًا) للمقبول وتحت الفحص،
 *    ومستند إضافة إلى مخزن الحجر للمرفوض (ولتحت الفحص لصنف بلا دفعات). القيد (مخزون مقابل مستلم غير مفوتر) من محرك المخزون نفسه.
 *    تكلفة الوحدة = صافي سعر الأمر (بعد الخصم، + الضريبة غير القابلة للاسترداد) × سعر صرف تاريخ الاستلام.
 *  - الاستلام لا ينشئ التزامًا على المورد (الافتراضي: فصل الاستلام عن الفاتورة).
 *  - المرتجع: مستند صرف عبر المحرك (المتوسط الحالي) مقابل المستلم غير المفوتر؛ والفرق بين قيمة الاستلام الأصلية والمتوسط الحالي
 *    يُقيد بقيد مشتريات على حساب فروق الأسعار، فيُسوّى المستلم غير المفوتر بالقيمة الأصلية تمامًا.
 *  - العكس عبر عكس المحرك المركزي (يُمنع إن استُهلكت الكمية أو نُقلت) وبعد التأكد من عدم وجود فواتير/مرتجعات مرحّلة عليه.
 */
function createStock(services, C, P) {
  const { db, audit } = services;
  const { fail, need, D } = C;
  const E = () => services.inventory.documents;
  const bad = (name, code, extra) => new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { [name]: code }, ...(extra || {}) });
  const atLine = (n, fn) => { try { return fn(); } catch (e) { if (e instanceof HttpError && !(e.details && e.details.line)) throw new HttpError(e.status, e.code, e.message, { ...(e.details || {}), line: n }); throw e; } };
  const stamp = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  const brief = (table, id) => (id ? db.prepare(`SELECT id, code, name_ar nameAr, name_en nameEn FROM ${table} WHERE id = ?`).get(id) : null);
  const userName = (id) => (id ? (db.prepare('SELECT username FROM users WHERE id = ?').get(id) || {}).username || null : null);
  const unitCode = (id) => (id ? (db.prepare('SELECT code FROM units WHERE id = ?').get(id) || {}).code || null : null);

  // ════════════════ الاستلامات ════════════════
  const rcRow = (id) => db.prepare('SELECT * FROM pur_receipts WHERE id = ?').get(id);
  function rcVisible(ctx, id) {
    const r = rcRow(id);
    if (!r || !ctx.access.branchAllowed(r.branch_id) || !C.supplierVisible(ctx, C.supplierRow(r.supplier_id))) fail(404, 'NOT_FOUND', 'غير موجود');
    if (!services.inventory.warehouses.allowed(ctx, db.prepare('SELECT * FROM inv_warehouses WHERE id = ?').get(r.warehouse_id))) fail(404, 'NOT_FOUND', 'غير موجود');
    return r;
  }
  function parseReceipt(body, partial) {
    const d = validator(body, { partial }).id('supplierId').id('orderId').id('warehouseId').id('rejectWarehouseId')
      .str('receiptDate', { required: !partial, pattern: C.DATE_RE }).str('supplierDocNo', { max: 60 }).str('reference', { max: 60 })
      .str('directReason', { min: 3, max: 500, multiline: true }).str('overReason', { min: 3, max: 500, multiline: true }).str('notes', { max: 1000, multiline: true }).done();
    if (!partial || body.lines !== undefined) { if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 500) throw bad('lines', 'INVALID'); d.lines = body.lines; }
    return d;
  }
  /** سطر الاستلام: الكميات الثلاث، الوحدة والمعامل، وسعر الوحدة الصافي بعملة المستند (من سطر الأمر أو مدخل للاستلام المباشر). */
  function receiptLine(ctx, l, n, head) {
    return atLine(n, () => {
      const x = validator(l).id('orderLineId').oneOf('lineKind', ['item', 'service']).id('itemId').id('unitId').str('description', { max: 300 })
        .str('batchNo', { max: 60 }).str('productionDate', { pattern: C.DATE_RE }).str('expiryDate', { pattern: C.DATE_RE }).id('locationId').str('notes', { max: 300 }).done();
      const qa = C.dec(l.qtyAccepted ?? '0', 'quantity', 'qtyAccepted');
      const qi = C.dec(l.qtyInspection ?? '0', 'quantity', 'qtyInspection');
      const qr = C.dec(l.qtyRejected ?? '0', 'quantity', 'qtyRejected');
      const qty = D.canonical(D.add(D.add(qa, qi), qr));
      if (D.isZero(qty)) throw bad('qtyAccepted', 'MUST_BE_POSITIVE');
      let ol = null; let kind = x.lineKind || 'item'; let itemId = x.itemId ?? null; let unitId = x.unitId ?? null; let price;
      if (head.order_id) {
        if (x.orderLineId == null) throw bad('orderLineId', 'REQUIRED');
        ol = db.prepare('SELECT * FROM pur_order_lines WHERE id = ? AND order_id = ?').get(x.orderLineId, head.order_id);
        if (!ol) throw bad('orderLineId', 'NOT_IN_ORDER');
        kind = ol.line_kind; itemId = ol.item_id; unitId = unitId ?? ol.unit_id;
      } else if (x.orderLineId != null) throw bad('orderLineId', 'NOT_ALLOWED');
      let item = null; let factor = '1';
      if (itemId != null) {
        item = C.usableItem(itemId, n);
        if (kind === 'item' && item.is_stock !== 1) fail(409, 'ITEM_NOT_STOCK', 'الصنف غير مخزني', { item: item.code });
        unitId = unitId ?? item.base_unit_id;
        factor = C.factorOf(item, unitId, n);
      } else if (kind === 'item') throw bad('itemId', 'REQUIRED');
      else if (!x.description && !ol) throw bad('description', 'REQUIRED');
      const baseQty = C.baseQty(qty, factor, item, n);
      if (ol) {
        // صافي سعر وحدة الأساس من سطر الأمر × معامل وحدة الاستلام (الضريبة غير القابلة للاسترداد تدخل التكلفة)
        const perBase = D.div(ol.tax_recoverable === 1 ? ol.net : ol.total, ol.base_qty);
        price = D.toStorage(D.mul(perBase, factor).toDecimalPlaces(10), 'unit_price');
      } else price = C.dec(l.unitPrice, 'unit_price', 'unitPrice');
      const serials = l.serials == null ? null : (Array.isArray(l.serials) && l.serials.length <= 5000 && l.serials.every((s) => typeof s === 'string' && s.trim()) ? l.serials.map((s) => s.trim()) : (() => { throw bad('serials', 'INVALID'); })());
      if (kind === 'service' && (x.batchNo || serials || x.locationId)) throw bad('batchNo', 'NOT_ALLOWED');
      const weight = l.weight == null || l.weight === '' ? null : C.dec(l.weight, 'quantity', 'weight');
      const volume = l.volume == null || l.volume === '' ? null : C.dec(l.volume, 'quantity', 'volume');
      return { ol, kind, item, itemId, unitId, factor, qa, qi, qr, qty, baseQty, price, batchNo: x.batchNo ?? null, productionDate: x.productionDate ?? null, expiryDate: x.expiryDate ?? null,
        locationId: x.locationId ?? null, serials, weight, volume, description: x.description ?? (ol ? ol.description : null), notes: x.notes ?? null };
    });
  }
  function writeReceiptLines(ctx, id, head, lines) {
    db.prepare('DELETE FROM pur_receipt_lines WHERE receipt_id = ?').run(id);
    const ins = db.prepare(`INSERT INTO pur_receipt_lines (receipt_id, line_no, order_line_id, line_kind, item_id, description, unit_id, factor, qty_accepted, qty_inspection, qty_rejected, qty, base_qty,
      unit_price, batch_no, production_date, expiry_date, location_id, serials, weight, volume, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    lines.forEach((l, i) => {
      const c = receiptLine(ctx, l, i + 1, head);
      ins.run(id, i + 1, c.ol ? c.ol.id : null, c.kind, c.itemId, c.description, c.unitId, c.factor, c.qa, c.qi, c.qr, c.qty, c.baseQty, c.price, c.batchNo, c.productionDate,
        c.expiryDate, c.locationId, c.serials ? JSON.stringify(c.serials) : null, c.weight, c.volume, c.notes);
    });
  }
  function resolveHead(ctx, d, prev) {
    const orderId = 'orderId' in d ? d.orderId : prev ? prev.order_id : null;
    let o = null;
    if (orderId != null) {
      o = P.orders.visible(ctx, orderId);
      if (!['approved', 'confirmed', 'partial'].includes(o.status)) fail(409, 'ORDER_NOT_OPEN', 'أمر الشراء غير مفتوح للاستلام', { status: o.status });
    }
    const supplierId = o ? o.supplier_id : d.supplierId ?? (prev && prev.supplier_id);
    if (supplierId == null) throw bad('supplierId', 'REQUIRED');
    const whId = d.warehouseId ?? (prev && prev.warehouse_id) ?? (o && o.warehouse_id);
    if (whId == null) throw bad('warehouseId', 'REQUIRED');
    const wh = services.inventory.warehouses.assertWarehouse(ctx, whId, { active: true });
    ctx.access.assertBranch(wh.branch_id);
    if (o && o.branch_id !== wh.branch_id) throw bad('warehouseId', 'OTHER_BRANCH');
    if (wh.wh_type === 'quarantine') throw bad('warehouseId', 'QUARANTINE_WAREHOUSE');
    const rejId = 'rejectWarehouseId' in d ? d.rejectWarehouseId : prev ? prev.reject_warehouse_id : null;
    if (rejId != null) {
      const rw = services.inventory.warehouses.assertWarehouse(ctx, rejId, { active: true, field: 'rejectWarehouseId' });
      if (rw.branch_id !== wh.branch_id || rw.wh_type !== 'quarantine') throw bad('rejectWarehouseId', 'NOT_QUARANTINE_OF_BRANCH');
    }
    const s = C.assertSupplier(ctx, supplierId, wh.branch_id);
    return { order: o, supplier: s, wh, order_id: o ? o.id : null, branch_id: wh.branch_id, reject_warehouse_id: rejId ?? null, currency_id: o ? o.currency_id : s.currency_id };
  }
  const receipts = {
    create(ctx, body) {
      need(ctx, 'purchasing_receipts.create');
      const d = parseReceipt(body, false);
      return inTransaction(db, () => {
        const h = resolveHead(ctx, d, null);
        if (!h.order && C.settings().allow_direct_receipts !== 1) fail(409, 'DIRECT_RECEIPTS_DISABLED', 'الاستلام المباشر غير مسموح وفق الإعدادات');
        const id = Number(db.prepare(`INSERT INTO pur_receipts (branch_id, supplier_id, order_id, warehouse_id, reject_warehouse_id, receipt_date, supplier_doc_no, reference, direct_reason, over_reason,
          currency_id, rate, rate_source, notes, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '1', 'base', ?, ?, ?)`)
          .run(h.branch_id, h.supplier.id, h.order_id, h.wh.id, h.reject_warehouse_id, d.receiptDate, d.supplierDocNo ?? null, d.reference ?? null, d.directReason ?? null, d.overReason ?? null,
            h.currency_id, d.notes ?? null, ctx.user.id, ctx.user.id).lastInsertRowid);
        writeReceiptLines(ctx, id, h, d.lines);
        audit.fromCtx(ctx, { action: 'purchasing.receipt_created', source: 'purchasing', entityType: 'pur_receipt', entityId: id, details: { order: h.order ? h.order.number : null, lines: d.lines.length } });
        return id;
      });
    },
    /** استلام من أمر شراء: كل المتبقي (أو المحدد) مقبولًا افتراضيًا. */
    fromOrder(ctx, orderId, body = {}) {
      const o = P.orders.get(ctx, orderId);
      const lines = o.lines.filter((l) => D.gt(l.remainingBase, '0')).map((l) => ({ orderLineId: l.id, unitId: l.unitId, qtyAccepted: D.canonical(D.toStorage(D.div(l.remainingBase, l.factor), 'quantity')) }));
      if (!lines.length) fail(409, 'NOTHING_REMAINING', 'لا كميات متبقية على الأمر');
      return receipts.create(ctx, { warehouseId: o.warehouseId, receiptDate: C.today(), ...body, orderId, lines: body.lines || lines });
    },
    update(ctx, id, body) {
      need(ctx, 'purchasing_receipts.edit_draft');
      const d = parseReceipt(body, true);
      return inTransaction(db, () => {
        const r = rcVisible(ctx, id);
        if (r.status !== 'draft') fail(409, 'NOT_DRAFT', 'الاستلام ليس مسودة؛ المرحّل يُعكس');
        const h = resolveHead(ctx, d, r);
        db.prepare(`UPDATE pur_receipts SET branch_id = ?, supplier_id = ?, order_id = ?, warehouse_id = ?, reject_warehouse_id = ?, receipt_date = ?, supplier_doc_no = ?, reference = ?,
          direct_reason = ?, over_reason = ?, currency_id = ?, notes = ?, updated_by = ?, updated_at = ${stamp} WHERE id = ?`)
          .run(h.branch_id, h.supplier.id, h.order_id, h.wh.id, h.reject_warehouse_id, d.receiptDate ?? r.receipt_date, 'supplierDocNo' in d ? d.supplierDocNo : r.supplier_doc_no,
            'reference' in d ? d.reference : r.reference, 'directReason' in d ? d.directReason : r.direct_reason, 'overReason' in d ? d.overReason : r.over_reason, h.currency_id,
            'notes' in d ? d.notes : r.notes, ctx.user.id, id);
        if (d.lines) writeReceiptLines(ctx, id, h, d.lines);
        else if (h.order_id !== r.order_id) fail(409, 'LINES_REQUIRED', 'تغيير الأمر يتطلب إعادة إدخال السطور');
        audit.fromCtx(ctx, { action: 'purchasing.receipt_updated', source: 'purchasing', entityType: 'pur_receipt', entityId: id, details: { fields: Object.keys(d) } });
        return id;
      });
    },
    cancel(ctx, id) {
      need(ctx, 'purchasing_receipts.edit_draft');
      return inTransaction(db, () => {
        const r = rcVisible(ctx, id);
        if (r.status !== 'draft') fail(409, 'NOT_DRAFT', 'الاستلام ليس مسودة');
        db.prepare(`UPDATE pur_receipts SET status = 'cancelled', cancelled_by = ?, cancelled_at = ${stamp} WHERE id = ?`).run(ctx.user.id, id);
        audit.fromCtx(ctx, { action: 'purchasing.receipt_cancelled', source: 'purchasing', entityType: 'pur_receipt', entityId: id });
        return id;
      });
    },
    post(ctx, id, body = {}) {
      need(ctx, 'purchasing_receipts.post');
      return C.once(ctx, body.idempotencyKey, 'receipt.post', () => {
        const r = rcVisible(ctx, id);
        if (r.status === 'posted') fail(409, 'ALREADY_POSTED', 'الاستلام مرحّل من قبل', { number: r.number });
        if (r.status !== 'draft') fail(409, 'NOT_DRAFT', 'الاستلام ليس مسودة');
        const h = resolveHead(ctx, {}, r);
        if (!h.order) {
          if (C.settings().allow_direct_receipts !== 1) fail(409, 'DIRECT_RECEIPTS_DISABLED', 'الاستلام المباشر غير مسموح وفق الإعدادات');
          need(ctx, 'purchasing_receipts.direct');
          if (!r.direct_reason) fail(409, 'DIRECT_REASON_REQUIRED', 'سبب الاستلام المباشر (دون أمر شراء) إلزامي');
        }
        C.preflight(ctx, r.branch_id, r.receipt_date);
        const rate = C.rateFor(ctx, r.currency_id, r.receipt_date, {});
        const lines = db.prepare('SELECT * FROM pur_receipt_lines WHERE receipt_id = ? ORDER BY line_no').all(id);
        // الاستلام الزائد عن المفتوح: صلاحية + سبب + تدقيق
        const over = [];
        const s = C.settings();
        const byOl = new Map();
        for (const l of lines) if (l.order_line_id) byOl.set(l.order_line_id, D.add(byOl.get(l.order_line_id) || '0', l.base_qty));
        for (const [olId, q] of byOl) {
          const ol = db.prepare('SELECT * FROM pur_order_lines WHERE id = ?').get(olId);
          const tr = P.orders.track(olId);
          const limit = D.mul(ol.base_qty, D.add('1', D.div(s.over_receipt_pct, '100')));
          if (D.gt(D.add(tr.received, q), limit)) over.push({ line: ol.line_no, ordered: ol.base_qty, received: tr.received, receiving: D.canonical(q) });
        }
        if (over.length) {
          need(ctx, 'purchasing_receipts.over_receive');
          if (!r.over_reason) fail(409, 'OVER_RECEIPT_REASON_REQUIRED', 'استلام كمية تتجاوز المفتوح على الأمر يتطلب سببًا', { lines: over });
        }
        const grni = C.settingAcc('grni_account_id', 'grni');
        const num = C.issueNumber(ctx, 'pur_receipt', r.branch_id, r.receipt_date, id, { open: true });
        // سطور مستندي المحرك: الرئيسي (مقبول + تحت الفحص لصنف الدفعات) والحجر (مرفوض + تحت الفحص لصنف بلا دفعات)
        const main = []; const rej = [];
        for (const l of lines.filter((x) => x.line_kind === 'item')) atLine(l.line_no, () => {
          const it = C.itemRow(l.item_id);
          const priceCost = D.toStorage(D.mul(l.unit_price, rate.rate).toDecimalPlaces(10), 'unit_cost');
          const serials = l.serials ? JSON.parse(l.serials) : null;
          const batch = { batchNo: l.batch_no, productionDate: l.production_date, expiryDate: l.expiry_date };
          if (it.track_batches === 1 && !l.batch_no) fail(409, 'BATCH_REQUIRED', 'الصنف يتتبع الدفعات: أدخل رقم الدفعة', { item: it.code });
          const batchInsp = it.track_batches === 1;
          if (batchInsp && !D.isZero(l.qty_accepted) && !D.isZero(l.qty_inspection)) fail(409, 'INSPECTION_SPLIT_LINE', 'للدفعة الواحدة حالة جودة واحدة: افصل المقبول وتحت الفحص في سطرين بدفعتين');
          const mainQty = D.canonical(D.add(l.qty_accepted, batchInsp ? l.qty_inspection : '0'));
          const rejQty = D.canonical(D.add(l.qty_rejected, batchInsp ? '0' : l.qty_inspection));
          let sAcc = null; let sRej = null;
          if (serials) {
            const nMain = Number(D.canonical(D.mul(mainQty, l.factor)));
            sAcc = serials.slice(0, nMain); sRej = serials.slice(nMain);
          }
          if (!D.isZero(mainQty)) main.push({ rl: l, line: { itemId: l.item_id, unitId: l.unit_id, qty: mainQty, unitCost: priceCost, ...batch, locationId: l.location_id,
            ...(sAcc && sAcc.length ? { serials: sAcc } : {}), ...(batchInsp && !D.isZero(l.qty_inspection) ? { toStatus: 'inspection' } : {}) } });
          if (!D.isZero(rejQty)) {
            if (!r.reject_warehouse_id) fail(409, 'REJECT_WAREHOUSE_REQUIRED', 'حدد مخزن الحجر للكميات المرفوضة/تحت الفحص', { item: it.code });
            rej.push({ rl: l, line: { itemId: l.item_id, unitId: l.unit_id, qty: rejQty, unitCost: priceCost, ...batch, ...(sRej && sRej.length ? { serials: sRej } : {}) } });
          }
        });
        const postInv = (whId, ls, kind) => {
          if (!ls.length) return null;
          const docId = E().createDraft(ctx, { docType: 'receipt', warehouseId: whId, docDate: r.receipt_date, counterAccountId: grni, externalRef: num.number,
            reason: kind === 'reject' ? `مرفوض/تحت الفحص — استلام ${num.number}` : `استلام مورد ${num.number}`, lines: ls.map((x) => x.line) }, { sourceModule: 'purchases' });
          E().post(ctx, docId, {}, { internal: true });
          const invLines = db.prepare('SELECT id, value FROM inv_document_lines WHERE doc_id = ? ORDER BY line_no').all(docId);
          ls.forEach((x, i) => { x.invLineId = invLines[i].id; x.value = invLines[i].value || '0'; });
          return docId;
        };
        const mainDoc = postInv(r.warehouse_id, main, 'main');
        const rejDoc = postInv(r.reject_warehouse_id, rej, 'reject');
        let total = '0';
        for (const l of lines) {
          const m = main.find((x) => x.rl.id === l.id); const x = rej.find((y) => y.rl.id === l.id);
          const value = l.line_kind === 'item' ? D.canonical(D.add(m ? m.value : '0', x ? x.value : '0')) : null;
          const cost = l.line_kind === 'item' ? D.toStorage(D.mul(l.unit_price, rate.rate).toDecimalPlaces(10), 'unit_cost') : null;
          db.prepare('UPDATE pur_receipt_lines SET unit_cost = ?, value = ?, inv_line_id = ?, inv_reject_line_id = ? WHERE id = ?').run(cost, value, m ? m.invLineId : null, x ? x.invLineId : null, l.id);
          if (value != null) total = D.canonical(D.add(total, value));
        }
        for (const l of db.prepare("SELECT * FROM pur_receipt_lines WHERE receipt_id = ? AND line_kind = 'item'").all(id)) C.grniMove(l, 'receipt', id, r.receipt_date, l.base_qty, l.value);
        const period = services.fiscal.assertOpen(r.receipt_date);
        db.prepare(`UPDATE pur_receipts SET status = 'posted', number = ?, series_id = ?, fiscal_year_id = ?, fiscal_period_id = ?, rate = ?, rate_id = ?, rate_source = ?, inv_doc_id = ?,
          inv_reject_doc_id = ?, total_value = ?, posted_by = ?, posted_at = ${stamp} WHERE id = ?`)
          .run(num.number, num.seriesId, num.fiscalYearId, period.id, rate.rate, rate.rateId, rate.rateSource, mainDoc, rejDoc, total, ctx.user.id, id);
        if (r.order_id) P.orders.refresh(r.order_id);
        const invNo = (x) => (x ? db.prepare('SELECT number, gl_number FROM inv_documents WHERE id = ?').get(x) : null);
        audit.fromCtx(ctx, { action: 'purchasing.receipt_posted', source: 'purchasing', entityType: 'pur_receipt', entityId: id, details: { number: num.number, date: r.receipt_date, total,
          inventory: [invNo(mainDoc), invNo(rejDoc)].filter(Boolean), ...(over.length ? { overReceipt: over, overReason: r.over_reason } : {}), ...(!h.order ? { direct: true, directReason: r.direct_reason } : {}) } });
        return { id, number: num.number, total, inventoryDocs: [mainDoc, rejDoc].filter(Boolean) };
      });
    },
    reverse(ctx, id, body = {}) {
      need(ctx, 'purchasing_receipts.reverse');
      const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).str('date', { pattern: C.DATE_RE }).done();
      return C.once(ctx, body.idempotencyKey, 'receipt.reverse', () => {
        const r = rcVisible(ctx, id);
        if (r.status !== 'posted') fail(409, 'NOT_POSTED', 'الاستلام غير مرحّل');
        const used = db.prepare(`SELECT i.number FROM pur_invoice_lines il JOIN pur_invoices i ON i.id = il.invoice_id JOIN pur_receipt_lines rl ON rl.id = il.receipt_line_id
          WHERE rl.receipt_id = ? AND i.status = 'posted' UNION ALL SELECT i.number FROM pur_lc_allocations a JOIN pur_invoice_lines il ON il.id = a.invoice_line_id JOIN pur_invoices i ON i.id = il.invoice_id
          JOIN pur_receipt_lines rl ON rl.id = a.receipt_line_id WHERE rl.receipt_id = ? AND i.status = 'posted' UNION ALL SELECT t.number FROM pur_return_lines x JOIN pur_returns t ON t.id = x.return_id
          JOIN pur_receipt_lines rl ON rl.id = x.receipt_line_id WHERE rl.receipt_id = ? AND t.status = 'posted' LIMIT 1`).get(id, id, id);
        if (used) fail(409, 'RECEIPT_IN_USE', 'على الاستلام فواتير أو مصروفات أو مرتجعات مرحّلة؛ اعكسها أولًا', { document: used.number });
        const date = d.date || (C.today() > r.receipt_date ? C.today() : r.receipt_date);
        if (date < r.receipt_date) fail(409, 'REVERSAL_DATE', 'تاريخ العكس لا يسبق تاريخ الاستلام');
        const out = [];
        for (const docId of [r.inv_reject_doc_id, r.inv_doc_id].filter(Boolean)) out.push(E().reverse(ctx, docId, { reason: `عكس استلام ${r.number}: ${d.reason}`.slice(0, 500), date }, { internal: true }));
        C.reverseGrni('receipt', id, date, id);
        db.prepare(`UPDATE pur_receipts SET status = 'reversed', reversal_reason = ?, reversed_by = ?, reversed_at = ${stamp} WHERE id = ?`).run(d.reason, ctx.user.id, id);
        if (r.order_id) P.orders.refresh(r.order_id);
        audit.fromCtx(ctx, { action: 'purchasing.receipt_reversed', source: 'purchasing', entityType: 'pur_receipt', entityId: id, details: { number: r.number, reason: d.reason, date, inventory: out.map((x) => x.number) } });
        return { id, number: r.number, reversals: out.map((x) => ({ id: x.id, number: x.number, glNumber: x.glNumber })) };
      });
    },
    get(ctx, id) {
      const r = rcVisible(ctx, id);
      const s = C.supplierRow(r.supplier_id);
      const lines = db.prepare('SELECT * FROM pur_receipt_lines WHERE receipt_id = ? ORDER BY line_no').all(id).map((l) => {
        const it = l.item_id ? C.itemRow(l.item_id) : null;
        const g = l.line_kind === 'item' && r.status !== 'draft' ? C.grniOpen(l.id) : null;
        const ret = db.prepare("SELECT dec_sum(x.base_qty) q FROM pur_return_lines x JOIN pur_returns t ON t.id = x.return_id WHERE x.receipt_line_id = ? AND t.status = 'posted'").get(l.id).q || '0';
        const inv = invoicedOf(l.id);
        const batch = l.inv_line_id ? db.prepare('SELECT b.id, b.batch_no, b.status FROM inv_document_lines x JOIN inv_batches b ON b.id = x.batch_id WHERE x.id = ?').get(l.inv_line_id) : null;
        return { id: l.id, lineNo: l.line_no, orderLineId: l.order_line_id, lineKind: l.line_kind, itemId: l.item_id, itemCode: it ? it.code : null, itemNameAr: it ? it.name_ar : null,
          itemNameEn: it ? it.name_en : null, description: l.description, unitId: l.unit_id, unitCode: unitCode(l.unit_id), factor: l.factor, qtyAccepted: l.qty_accepted,
          qtyInspection: l.qty_inspection, qtyRejected: l.qty_rejected, qty: l.qty, baseQty: l.base_qty, unitPrice: l.unit_price, unitCost: l.unit_cost, value: l.value,
          batchNo: l.batch_no, batchId: batch ? batch.id : null, batchStatus: batch ? batch.status : null, productionDate: l.production_date, expiryDate: l.expiry_date, locationId: l.location_id,
          serials: l.serials ? JSON.parse(l.serials) : null, weight: l.weight, volume: l.volume, notes: l.notes, invLineId: l.inv_line_id, invRejectLineId: l.inv_reject_line_id,
          returnedBase: ret, invoicedBase: inv, grniQty: g ? g.qty : null, grniValue: g ? g.value : null };
      });
      const invDoc = (x) => (x ? db.prepare('SELECT id, number, gl_number glNumber FROM inv_documents WHERE id = ?').get(x) : null);
      const revOf = (x) => (x ? db.prepare('SELECT id, number, gl_number glNumber FROM inv_documents WHERE reverses_id = ?').get(x) : null);
      return { id: r.id, number: r.number, status: r.status, branchId: r.branch_id, branch: brief('branches', r.branch_id), supplierId: s.id,
        supplier: { id: s.id, code: s.code, nameAr: s.name_ar, nameEn: s.name_en }, orderId: r.order_id, order: r.order_id ? db.prepare('SELECT id, number FROM pur_orders WHERE id = ?').get(r.order_id) : null,
        warehouseId: r.warehouse_id, warehouse: brief('inv_warehouses', r.warehouse_id), rejectWarehouseId: r.reject_warehouse_id, rejectWarehouse: brief('inv_warehouses', r.reject_warehouse_id),
        receiptDate: r.receipt_date, supplierDocNo: r.supplier_doc_no, reference: r.reference, directReason: r.direct_reason, overReason: r.over_reason, currency: C.cur(r.currency_id).code,
        rate: r.rate, rateSource: r.rate_source, totalValue: r.total_value, baseCurrency: C.base().code, notes: r.notes, reversalReason: r.reversal_reason,
        createdBy: userName(r.created_by), postedBy: userName(r.posted_by), postedAt: r.posted_at, reversedBy: userName(r.reversed_by), reversedAt: r.reversed_at,
        inventoryDoc: invDoc(r.inv_doc_id), rejectDoc: invDoc(r.inv_reject_doc_id), inventoryReversals: [revOf(r.inv_doc_id), revOf(r.inv_reject_doc_id)].filter(Boolean), lines };
    },
    list(ctx, q = {}) {
      const w = []; const p = [];
      const bf = ctx.access.sqlFilter('r.branch_id', q.branchId); w.push(bf.sql); p.push(...bf.params);
      const sf = C.supplierSql(ctx, 'r.supplier_id'); w.push(sf.sql); p.push(...sf.params);
      const wf = services.inventory.warehouses.sqlFilter(ctx, 'r.warehouse_id'); w.push(wf.sql); p.push(...wf.params);
      if (q.status) { w.push('r.status = ?'); p.push(String(q.status)); }
      if (/^\d+$/.test(q.supplierId || '')) { w.push('r.supplier_id = ?'); p.push(Number(q.supplierId)); }
      if (/^\d+$/.test(q.orderId || '')) { w.push('r.order_id = ?'); p.push(Number(q.orderId)); }
      if (C.DATE_RE.test(q.from || '')) { w.push('r.receipt_date >= ?'); p.push(q.from); }
      if (C.DATE_RE.test(q.to || '')) { w.push('r.receipt_date <= ?'); p.push(q.to); }
      if (q.q) { w.push("(r.number LIKE ? ESCAPE '\\' OR r.supplier_doc_no LIKE ? ESCAPE '\\' OR s.code LIKE ? ESCAPE '\\')"); const x = '%' + String(q.q).slice(0, 60).replace(/[\\%_]/g, '\\$&') + '%'; p.push(x, x, x); }
      const limit = Math.min(Number.parseInt(q.limit, 10) || 100, 500); const offset = Math.max(Number.parseInt(q.offset, 10) || 0, 0);
      const total = db.prepare(`SELECT count(*) c FROM pur_receipts r JOIN pur_suppliers s ON s.id = r.supplier_id WHERE ${w.join(' AND ')}`).get(...p).c;
      const rows = db.prepare(`SELECT r.*, s.code supplier_code, s.name_ar, s.name_en, o.number order_number, w.code wh_code FROM pur_receipts r JOIN pur_suppliers s ON s.id = r.supplier_id
        LEFT JOIN pur_orders o ON o.id = r.order_id JOIN inv_warehouses w ON w.id = r.warehouse_id WHERE ${w.join(' AND ')} ORDER BY r.receipt_date DESC, r.id DESC LIMIT ? OFFSET ?`).all(...p, limit, offset);
      return { total, limit, offset, items: rows.map((r) => ({ id: r.id, number: r.number, status: r.status, receiptDate: r.receipt_date, supplierCode: r.supplier_code,
        supplierNameAr: r.name_ar, supplierNameEn: r.name_en, orderNumber: r.order_number, warehouseCode: r.wh_code, totalValue: r.total_value, supplierDocNo: r.supplier_doc_no })) };
    },
    row: rcRow, visible: rcVisible,
  };
  /** الكمية المفوترة الصافية لسطر استلام (فواتير − إشعارات دائنة) بوحدة الأساس. */
  function invoicedOf(receiptLineId, exceptInvoiceId = null) {
    return db.prepare(`SELECT dec_sum(CASE WHEN i.kind = 'credit_note' THEN '-' || il.base_qty ELSE il.base_qty END) q FROM pur_invoice_lines il JOIN pur_invoices i ON i.id = il.invoice_id
      WHERE il.receipt_line_id = ? AND i.status = 'posted' AND il.line_kind = 'item' AND il.base_qty <> '0' AND i.id IS NOT ?`).get(receiptLineId, exceptInvoiceId).q || '0';
  }
  const returnedOf = (receiptLineId, fromRejected = null) => db.prepare(`SELECT dec_sum(x.base_qty) q FROM pur_return_lines x JOIN pur_returns t ON t.id = x.return_id
    WHERE x.receipt_line_id = ? AND t.status = 'posted'${fromRejected == null ? '' : ' AND x.from_rejected = ?'}`).get(receiptLineId, ...(fromRejected == null ? [] : [fromRejected ? 1 : 0])).q || '0';

  // ════════════════ مرتجعات المشتريات ════════════════
  const rtRow = (id) => db.prepare('SELECT * FROM pur_returns WHERE id = ?').get(id);
  function rtVisible(ctx, id) {
    const t = rtRow(id);
    if (!t) fail(404, 'NOT_FOUND', 'غير موجود');
    rcVisible(ctx, t.receipt_id);
    return t;
  }
  function writeReturnLines(id, rc, lines) {
    db.prepare('DELETE FROM pur_return_lines WHERE return_id = ?').run(id);
    const ins = db.prepare('INSERT INTO pur_return_lines (return_id, line_no, receipt_line_id, from_rejected, qty, base_qty, serials, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    lines.forEach((l, i) => atLine(i + 1, () => {
      const x = validator(l).id('receiptLineId', { required: true }).bool('fromRejected').str('notes', { max: 300 }).done();
      const rl = db.prepare('SELECT * FROM pur_receipt_lines WHERE id = ? AND receipt_id = ?').get(x.receiptLineId, rc.id);
      if (!rl) throw bad('receiptLineId', 'NOT_IN_RECEIPT');
      if (rl.line_kind !== 'item') throw bad('receiptLineId', 'SERVICE_LINE');
      const qty = C.dec(l.qty, 'quantity', 'qty', { positive: true });
      const serials = l.serials == null ? null : (Array.isArray(l.serials) && l.serials.every((s) => typeof s === 'string' && s.trim()) ? JSON.stringify(l.serials.map((s) => s.trim())) : (() => { throw bad('serials', 'INVALID'); })());
      ins.run(id, i + 1, rl.id, x.fromRejected ? 1 : 0, qty, C.baseQty(qty, rl.factor, null, i + 1), serials, x.notes ?? null);
    }));
  }
  const returns = {
    create(ctx, body) {
      need(ctx, 'purchasing_returns.create');
      const d = validator(body).id('receiptId', { required: true }).str('returnDate', { required: true, pattern: C.DATE_RE }).str('reason', { required: true, min: 3, max: 500, multiline: true })
        .str('reference', { max: 60 }).str('notes', { max: 1000, multiline: true }).done();
      if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 500) throw bad('lines', 'INVALID');
      return inTransaction(db, () => {
        const rc = rcVisible(ctx, d.receiptId);
        if (rc.status !== 'posted') fail(409, 'RECEIPT_NOT_POSTED', 'المرتجع من استلام مرحّل غير معكوس فقط');
        C.assertSupplier(ctx, rc.supplier_id, rc.branch_id);
        const id = Number(db.prepare('INSERT INTO pur_returns (branch_id, supplier_id, receipt_id, return_date, reason, reference, notes, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(rc.branch_id, rc.supplier_id, rc.id, d.returnDate, d.reason, d.reference ?? null, d.notes ?? null, ctx.user.id).lastInsertRowid);
        writeReturnLines(id, rc, body.lines);
        audit.fromCtx(ctx, { action: 'purchasing.return_created', source: 'purchasing', entityType: 'pur_return', entityId: id, details: { receipt: rc.number, lines: body.lines.length } });
        return id;
      });
    },
    update(ctx, id, body) {
      need(ctx, 'purchasing_returns.create');
      const d = validator(body, { partial: true }).str('returnDate', { pattern: C.DATE_RE }).str('reason', { min: 3, max: 500, multiline: true }).str('reference', { max: 60 }).str('notes', { max: 1000, multiline: true }).done();
      return inTransaction(db, () => {
        const t = rtVisible(ctx, id);
        if (t.status !== 'draft') fail(409, 'NOT_DRAFT', 'المرتجع ليس مسودة');
        db.prepare(`UPDATE pur_returns SET return_date = ?, reason = ?, reference = ?, notes = ?, updated_at = ${stamp} WHERE id = ?`)
          .run(d.returnDate ?? t.return_date, d.reason ?? t.reason, 'reference' in d ? d.reference : t.reference, 'notes' in d ? d.notes : t.notes, id);
        if (body.lines !== undefined) writeReturnLines(id, rcRow(t.receipt_id), body.lines);
        return id;
      });
    },
    cancel(ctx, id) {
      need(ctx, 'purchasing_returns.create');
      return inTransaction(db, () => {
        const t = rtVisible(ctx, id);
        if (t.status !== 'draft') fail(409, 'NOT_DRAFT', 'المرتجع ليس مسودة');
        db.prepare(`UPDATE pur_returns SET status = 'cancelled', cancelled_by = ?, cancelled_at = ${stamp} WHERE id = ?`).run(ctx.user.id, id);
        return id;
      });
    },
    post(ctx, id, body = {}) {
      need(ctx, 'purchasing_returns.post');
      return C.once(ctx, body.idempotencyKey, 'return.post', () => {
        const t = rtVisible(ctx, id);
        if (t.status === 'posted') fail(409, 'ALREADY_POSTED', 'المرتجع مرحّل من قبل', { number: t.number });
        if (t.status !== 'draft') fail(409, 'NOT_DRAFT', 'المرتجع ليس مسودة');
        const rc = rcRow(t.receipt_id);
        if (rc.status !== 'posted') fail(409, 'RECEIPT_NOT_POSTED', 'الاستلام الأصلي معكوس');
        C.preflight(ctx, t.branch_id, t.return_date);
        if (t.return_date < rc.receipt_date) fail(409, 'RETURN_DATE', 'تاريخ المرتجع قبل تاريخ الاستلام');
        const lines = db.prepare('SELECT * FROM pur_return_lines WHERE return_id = ? ORDER BY line_no').all(id);
        const grni = C.settingAcc('grni_account_id', 'grni');
        const num = C.issueNumber(ctx, 'pur_return', t.branch_id, t.return_date, id, { open: true });
        const groups = { main: [], rej: [] };
        const planned = new Map();
        for (const l of lines) atLine(l.line_no, () => {
          const rl = db.prepare('SELECT * FROM pur_receipt_lines WHERE id = ?').get(l.receipt_line_id);
          const invLineId = l.from_rejected ? rl.inv_reject_line_id : rl.inv_line_id;
          if (!invLineId) fail(409, 'NOTHING_TO_RETURN', l.from_rejected ? 'لا كمية مرفوضة في هذا السطر' : 'لا كمية مقبولة في هذا السطر');
          const il = db.prepare('SELECT * FROM inv_document_lines WHERE id = ?').get(invLineId);
          const k = `${rl.id}|${l.from_rejected}`;
          const done = D.add(returnedOf(rl.id, l.from_rejected === 1), planned.get(k) || '0');
          if (D.gt(D.add(done, l.base_qty), il.base_qty)) fail(409, 'RETURN_EXCEEDS_RECEIVED', 'كمية المرتجع تتجاوز المستلم ناقص المرتجعات السابقة', { received: il.base_qty, returned: D.canonical(done), requested: l.base_qty });
          planned.set(k, D.canonical(D.add(done, l.base_qty)));
          (l.from_rejected ? groups.rej : groups.main).push({ l, rl, line: { itemId: rl.item_id, unitId: rl.unit_id, qty: l.qty, batchId: il.batch_id, locationId: il.location_id,
            ...(l.serials ? { serials: JSON.parse(l.serials) } : {}) } });
        });
        const postInv = (whId, ls) => {
          if (!ls.length) return null;
          const docId = E().createDraft(ctx, { docType: 'issue', warehouseId: whId, docDate: t.return_date, counterAccountId: grni, externalRef: num.number,
            reason: `مرتجع إلى المورد ${num.number}: ${t.reason}`.slice(0, 500), lines: ls.map((x) => x.line) }, { sourceModule: 'purchases' });
          E().post(ctx, docId, {}, { internal: true, unrestricted: true });
          const invLines = db.prepare('SELECT id, value FROM inv_document_lines WHERE doc_id = ? ORDER BY line_no').all(docId);
          ls.forEach((x, i) => { x.invLineId = invLines[i].id; x.value = invLines[i].value || '0'; });
          return docId;
        };
        const mainDoc = postInv(rc.warehouse_id, groups.main);
        const rejDoc = postInv(rc.reject_warehouse_id, groups.rej);
        let total = '0'; let diff = '0';
        for (const x of [...groups.main, ...groups.rej]) {
          const g = C.grniMove(x.rl, 'return', id, t.return_date, D.canonical(D.neg(x.l.base_qty)));
          const gv = D.canonical(D.neg(g));
          db.prepare('UPDATE pur_return_lines SET grni_base = ?, stock_value = ?, inv_line_id = ? WHERE id = ?').run(gv, x.value, x.invLineId, x.l.id);
          total = D.canonical(D.add(total, gv)); diff = D.canonical(D.add(diff, D.sub(gv, x.value)));
        }
        // فرق القيمة الأصلية عن المتوسط الحالي: مدين المستلم غير المفوتر / دائن فروق الأسعار (أو العكس)
        let j = null;
        if (!D.isZero(diff)) {
          const varAcc = C.settingAcc('price_variance_account_id', 'variance');
          j = C.postJournal(ctx, { sourceKind: 'return', sourceId: id, branchId: t.branch_id, date: t.return_date, description: `فرق تكلفة مرتجع مشتريات ${num.number}`,
            lines: [C.baseLine('grni', grni, diff), C.baseLine('variance', varAcc, D.canonical(D.neg(diff)))] });
        }
        const period = services.fiscal.assertOpen(t.return_date);
        db.prepare(`UPDATE pur_returns SET status = 'posted', number = ?, series_id = ?, fiscal_year_id = ?, fiscal_period_id = ?, inv_doc_id = ?, inv_reject_doc_id = ?, journal_id = ?,
          total_value = ?, posted_by = ?, posted_at = ${stamp} WHERE id = ?`).run(num.number, num.seriesId, num.fiscalYearId, period.id, mainDoc, rejDoc, j ? j.journalId : null, total, ctx.user.id, id);
        if (rc.order_id) P.orders.refresh(rc.order_id);
        audit.fromCtx(ctx, { action: 'purchasing.return_posted', source: 'purchasing', entityType: 'pur_return', entityId: id, details: { number: num.number, receipt: rc.number, total, costDifference: diff, glNumber: j ? j.glNumber : null } });
        return { id, number: num.number, total, glNumber: j ? j.glNumber : null, inventoryDocs: [mainDoc, rejDoc].filter(Boolean) };
      });
    },
    reverse(ctx, id, body = {}) {
      need(ctx, 'purchasing_returns.reverse');
      const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).str('date', { pattern: C.DATE_RE }).done();
      return C.once(ctx, body.idempotencyKey, 'return.reverse', () => {
        const t = rtVisible(ctx, id);
        if (t.status !== 'posted') fail(409, 'NOT_POSTED', 'المرتجع غير مرحّل');
        const cn = db.prepare(`SELECT i.number FROM pur_invoice_lines il JOIN pur_invoices i ON i.id = il.invoice_id JOIN pur_return_lines x ON x.id = il.return_line_id WHERE x.return_id = ? AND i.status = 'posted' LIMIT 1`).get(id);
        if (cn) fail(409, 'RETURN_IN_USE', 'على المرتجع إشعار دائن مرحّل؛ اعكسه أولًا', { document: cn.number });
        const date = d.date || (C.today() > t.return_date ? C.today() : t.return_date);
        if (date < t.return_date) fail(409, 'REVERSAL_DATE', 'تاريخ العكس لا يسبق تاريخ المرتجع');
        const out = [];
        for (const docId of [t.inv_reject_doc_id, t.inv_doc_id].filter(Boolean)) out.push(E().reverse(ctx, docId, { reason: `عكس مرتجع ${t.number}: ${d.reason}`.slice(0, 500), date }, { internal: true }));
        const j = C.reverseJournal(ctx, t.journal_id, { date, description: `عكس فرق تكلفة مرتجع ${t.number}` });
        C.reverseGrni('return', id, date, id);
        db.prepare(`UPDATE pur_returns SET status = 'reversed', reversal_reason = ?, reversal_journal_id = ?, reversed_by = ?, reversed_at = ${stamp} WHERE id = ?`).run(d.reason, j ? j.journalId : null, ctx.user.id, id);
        const rc = rcRow(t.receipt_id);
        if (rc.order_id) P.orders.refresh(rc.order_id);
        audit.fromCtx(ctx, { action: 'purchasing.return_reversed', source: 'purchasing', entityType: 'pur_return', entityId: id, details: { number: t.number, reason: d.reason, date, inventory: out.map((x) => x.number) } });
        return { id, number: t.number };
      });
    },
    get(ctx, id) {
      const t = rtVisible(ctx, id);
      const rc = rcRow(t.receipt_id); const s = C.supplierRow(t.supplier_id);
      const lines = db.prepare('SELECT * FROM pur_return_lines WHERE return_id = ? ORDER BY line_no').all(id).map((l) => {
        const rl = db.prepare('SELECT * FROM pur_receipt_lines WHERE id = ?').get(l.receipt_line_id); const it = C.itemRow(rl.item_id);
        const credited = db.prepare(`SELECT dec_sum(il.base_qty) q FROM pur_invoice_lines il JOIN pur_invoices i ON i.id = il.invoice_id WHERE il.return_line_id = ? AND i.status = 'posted'`).get(l.id).q || '0';
        return { id: l.id, lineNo: l.line_no, receiptLineId: l.receipt_line_id, receiptLineNo: rl.line_no, itemId: it.id, itemCode: it.code, itemNameAr: it.name_ar, itemNameEn: it.name_en,
          unitCode: unitCode(rl.unit_id), fromRejected: l.from_rejected === 1, qty: l.qty, baseQty: l.base_qty, serials: l.serials ? JSON.parse(l.serials) : null, grniBase: l.grni_base,
          stockValue: l.stock_value, creditedBase: credited, unitPrice: rl.unit_price, notes: l.notes };
      });
      const invDoc = (x) => (x ? db.prepare('SELECT id, number, gl_number glNumber FROM inv_documents WHERE id = ?').get(x) : null);
      return { id: t.id, number: t.number, status: t.status, branchId: t.branch_id, supplierId: s.id, supplier: { id: s.id, code: s.code, nameAr: s.name_ar, nameEn: s.name_en },
        receiptId: rc.id, receipt: { id: rc.id, number: rc.number }, returnDate: t.return_date, reason: t.reason, reference: t.reference, notes: t.notes, totalValue: t.total_value,
        currency: C.cur(rc.currency_id).code, baseCurrency: C.base().code, glNumber: C.journalNumber(t.journal_id), gl: C.glOf(t.journal_id), inventoryDoc: invDoc(t.inv_doc_id), rejectDoc: invDoc(t.inv_reject_doc_id),
        reversalReason: t.reversal_reason, postedBy: userName(t.posted_by), postedAt: t.posted_at, lines,
        creditNotes: db.prepare(`SELECT DISTINCT i.id, i.number, i.status FROM pur_invoices i JOIN pur_invoice_lines il ON il.invoice_id = i.id JOIN pur_return_lines x ON x.id = il.return_line_id WHERE x.return_id = ? AND i.status <> 'cancelled'`).all(id) };
    },
    list(ctx, q = {}) {
      const w = []; const p = [];
      const bf = ctx.access.sqlFilter('t.branch_id', q.branchId); w.push(bf.sql); p.push(...bf.params);
      const sf = C.supplierSql(ctx, 't.supplier_id'); w.push(sf.sql); p.push(...sf.params);
      if (q.status) { w.push('t.status = ?'); p.push(String(q.status)); }
      if (/^\d+$/.test(q.supplierId || '')) { w.push('t.supplier_id = ?'); p.push(Number(q.supplierId)); }
      const rows = db.prepare(`SELECT t.*, s.code supplier_code, s.name_ar, s.name_en, r.number receipt_number FROM pur_returns t JOIN pur_suppliers s ON s.id = t.supplier_id JOIN pur_receipts r ON r.id = t.receipt_id
        WHERE ${w.join(' AND ')} ORDER BY t.return_date DESC, t.id DESC LIMIT 500`).all(...p);
      return { items: rows.map((t) => ({ id: t.id, number: t.number, status: t.status, returnDate: t.return_date, supplierCode: t.supplier_code, supplierNameAr: t.name_ar, supplierNameEn: t.name_en,
        receiptNumber: t.receipt_number, totalValue: t.total_value, reason: t.reason })) };
    },
    row: rtRow,
  };

  return { receipts, returns, invoicedOf, returnedOf };
}

module.exports = { createStock };
