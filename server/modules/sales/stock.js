'use strict';
const { inTransaction } = require('../../core/db');
const { validator } = require('../../core/validate');

/**
 * تسليم المبيعات ومردوداتها — نقطة الربط الوحيدة مع المخزون (services.inventory.documents فقط، source_module = 'sales').
 *  مصدر واحد لكل كمية: إما مستند التسليم، أو الفاتورة التي تصرف بنفسها، أو تسليم لاحق لفاتورة سبقت التسليم — لا صرف مرتين.
 *  - التسليم من أمر بيع (أو مباشر بإعداد وصلاحية وسبب): صرف مخزني مقابل «بضاعة مسلّمة غير مفوترة» (أصل وسيط) بالتكلفة الفعلية
 *    من المحرك؛ والفاتورة تنقل التكلفة نفسها إلى تكلفة المبيعات (مطابقة الإيراد والتكلفة في الفترة نفسها). sal_gdni_moves لكل سطر.
 *  - التسليم اللاحق لفاتورة سبقت التسليم: الإيراد اعتُرف به في الفاتورة، فالصرف مقابل تكلفة المبيعات مباشرة (حساب الصرف للصنف).
 *  - المردود (من فاتورة مرحّلة): مستند «مرتجع» عبر المحرك بمرجع سطر الصرف الأصلي ⇒ القيمة = التكلفة الأصلية للكمية المرتجعة،
 *    مقابل تكلفة المبيعات. الصالح إلى مخزن البيع، والتالف/تحت الفحص إلى مخزن حجر (حالة المخزون القائمة) — لا إعادة تلقائية للمتاح.
 */
function createStock(services, C, O, X) {
  const { db, audit } = services;
  const { fail, need, D } = C;
  const bad = (n, c) => C.field(n, c);
  const inv = () => services.inventory.documents;

  // ════════ مستندات التسليم ════════
  const dRow = (id) => db.prepare('SELECT * FROM sal_deliveries WHERE id = ?').get(id);
  function dVisible(ctx, id) {
    const d = dRow(id);
    if (!d || !ctx.access.branchAllowed(d.branch_id) || !C.customerVisible(ctx, C.customerRow(d.customer_id))) fail(404, 'NOT_FOUND', 'غير موجود');
    return d;
  }
  const deliveredOfInvoiceLine = (ilId) => db.prepare("SELECT dec_sum(dl.base_qty) q FROM sal_delivery_lines dl JOIN sal_deliveries d ON d.id = dl.delivery_id WHERE dl.invoice_line_id = ? AND d.status = 'posted'").get(ilId).q || '0';
  function parse(body, partial) {
    const d = validator(body, { partial }).id('orderId').id('invoiceId').id('customerId').id('warehouseId', { required: !partial }).str('deliveryDate', { required: !partial, pattern: C.DATE_RE })
      .str('directReason', { min: 3, max: 500, multiline: true }).str('overReason', { min: 3, max: 500, multiline: true }).str('receiverName', { max: 120 }).str('notes', { max: 1000, multiline: true }).done();
    if (!partial || body.lines !== undefined) {
      if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 500) throw bad('lines', 'INVALID');
      d.lines = body.lines.map((l, i) => C.atLine(i + 1, () => {
        const v = validator(l || {}).id('orderLineId').id('invoiceLineId').id('itemId').id('unitId').decimal('qty', { required: true }).id('batchId').id('locationId').str('notes', { max: 300 }).done();
        v.qty = C.dec(v.qty, 'quantity', 'qty', { positive: true });
        if (l.serials != null) {
          if (!Array.isArray(l.serials) || l.serials.length > 5000 || !l.serials.every((s) => typeof s === 'string' && s.trim() && s.length <= 80)) throw bad('serials', 'INVALID');
          v.serials = l.serials.map((s) => s.trim());
        }
        return v;
      }));
    }
    return d;
  }
  /** الكمية الأساسية لسطر التسليم + التحقق من مرجعه (سطر أمر/فاتورة) وأن الصنف مخزني. */
  function resolveLine(ctx, doc, l, n) {
    return C.atLine(n, () => {
      let itemId = l.itemId; let unitId = l.unitId; let ref = null;
      if (doc.order_id) {
        if (!l.orderLineId) throw bad('orderLineId', 'REQUIRED');
        ref = db.prepare('SELECT * FROM sal_order_lines WHERE id = ? AND order_id = ?').get(l.orderLineId, doc.order_id);
        if (!ref) throw bad('orderLineId', 'NOT_FOUND');
        itemId = ref.item_id; unitId = l.unitId ?? ref.unit_id;
      } else if (doc.invoice_id) {
        if (!l.invoiceLineId) throw bad('invoiceLineId', 'REQUIRED');
        ref = db.prepare('SELECT * FROM sal_invoice_lines WHERE id = ? AND invoice_id = ?').get(l.invoiceLineId, doc.invoice_id);
        if (!ref || ref.deliver_later !== 1) throw bad('invoiceLineId', 'NOT_DELIVER_LATER');
        itemId = ref.item_id; unitId = l.unitId ?? ref.unit_id;
      } else if (l.orderLineId || l.invoiceLineId) throw bad('orderLineId', 'NOT_ALLOWED');
      if (!itemId) throw bad('itemId', 'REQUIRED');
      const item = C.usableItem(itemId, n);
      if (item.is_stock !== 1) fail(409, 'ITEM_NOT_STOCK', 'الصنف غير مخزني؛ لا يُسلَّم بمستند تسليم', { item: item.code });
      unitId = unitId ?? item.base_unit_id;
      const factor = C.factorOf(item, unitId, n);
      return { item, unitId, factor, baseQty: C.baseQty(l.qty, factor, item, n), ref };
    });
  }
  function saveDelivery(ctx, id, body) {
    const partial = id != null;
    const d = parse(body, partial);
    return inTransaction(db, () => {
      const o = partial ? dVisible(ctx, id) : null;
      if (o && o.status !== 'draft') fail(409, 'NOT_DRAFT', 'المستند ليس مسودة؛ المرحّل يُعكس');
      const n = { order_id: o ? o.order_id : d.orderId ?? null, invoice_id: o ? o.invoice_id : d.invoiceId ?? null, customer_id: o ? o.customer_id : d.customerId ?? null,
        warehouse_id: d.warehouseId ?? o?.warehouse_id, delivery_date: d.deliveryDate ?? o?.delivery_date };
      if (n.order_id && n.invoice_id) throw bad('invoiceId', 'NOT_ALLOWED');
      let branchId;
      if (n.order_id) {
        const ord = O.oVisible(ctx, n.order_id);
        if (!['approved', 'in_progress', 'partial'].includes(ord.status)) fail(409, 'ORDER_NOT_OPEN', 'أمر البيع غير مفتوح للتنفيذ', { status: ord.status });
        n.customer_id = ord.customer_id; branchId = ord.branch_id;
      } else if (n.invoice_id) {
        const iv = X.invoices.visible(ctx, n.invoice_id);
        if (iv.status !== 'posted' || iv.kind !== 'invoice') fail(409, 'INVOICE_NOT_POSTED', 'الفاتورة غير مرحّلة');
        n.customer_id = iv.customer_id; branchId = iv.branch_id;
      } else if (!n.customer_id) throw bad('customerId', 'REQUIRED');
      const wh = services.inventory.warehouses.assertWarehouse(ctx, n.warehouse_id, { active: true });
      if (wh.wh_type === 'quarantine') fail(409, 'WAREHOUSE_QUARANTINE', 'لا يُسلَّم للعملاء من مخزن الحجر', { warehouse: wh.code });
      if (branchId != null && wh.branch_id !== branchId) fail(409, 'WAREHOUSE_BRANCH', 'المخزن يتبع فرعًا آخر غير فرع المستند', { warehouse: wh.code });
      branchId = wh.branch_id;
      C.branchOk(ctx, branchId);
      C.assertCustomer(ctx, n.customer_id, branchId);
      services.ledger.assertDraftable(ctx, branchId, n.delivery_date);
      const doc = { order_id: n.order_id, invoice_id: n.invoice_id };
      const lines = d.lines || db.prepare('SELECT * FROM sal_delivery_lines WHERE delivery_id = ? ORDER BY line_no').all(id).map((l) => ({ orderLineId: l.order_line_id, invoiceLineId: l.invoice_line_id,
        itemId: l.item_id, unitId: l.unit_id, qty: l.qty, batchId: l.batch_id, locationId: l.location_id, serials: l.serials ? JSON.parse(l.serials) : undefined, notes: l.notes }));
      const resolved = lines.map((l, i) => ({ l, r: resolveLine(ctx, doc, l, i + 1) }));
      const head = { branch_id: branchId, customer_id: n.customer_id, order_id: n.order_id, invoice_id: n.invoice_id, warehouse_id: wh.id, delivery_date: n.delivery_date,
        direct_reason: 'directReason' in d ? d.directReason : o ? o.direct_reason : null, over_reason: 'overReason' in d ? d.overReason : o ? o.over_reason : null,
        receiver_name: 'receiverName' in d ? d.receiverName : o ? o.receiver_name : null, notes: 'notes' in d ? d.notes : o ? o.notes : null };
      let docId = id;
      if (o) {
        const cols = Object.keys(head);
        db.prepare(`UPDATE sal_deliveries SET ${cols.map((k) => `${k} = ?`).join(', ')}, updated_by = ?, updated_at = ${C.stamp} WHERE id = ?`).run(...cols.map((k) => head[k]), ctx.user.id, id);
      } else {
        const cols = [...Object.keys(head), 'created_by', 'updated_by'];
        docId = Number(db.prepare(`INSERT INTO sal_deliveries (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...Object.values(head), ctx.user.id, ctx.user.id).lastInsertRowid);
      }
      db.prepare('DELETE FROM sal_delivery_lines WHERE delivery_id = ?').run(docId);
      const ins = db.prepare(`INSERT INTO sal_delivery_lines (delivery_id, line_no, order_line_id, invoice_line_id, item_id, unit_id, factor, qty, base_qty, batch_id, location_id, serials, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      resolved.forEach(({ l, r }, i) => ins.run(docId, i + 1, doc.order_id ? r.ref.id : null, doc.invoice_id ? r.ref.id : null, r.item.id, r.unitId, r.factor, l.qty, r.baseQty,
        l.batchId ?? null, l.locationId ?? null, l.serials ? JSON.stringify(l.serials) : null, l.notes ?? null));
      if (n.order_id) O.refreshStatus(n.order_id);
      audit.fromCtx(ctx, { action: o ? 'sales.delivery_updated' : 'sales.delivery_created', source: 'sales', entityType: 'sal_delivery', entityId: docId, details: { warehouse: wh.code, lines: resolved.length, orderId: n.order_id, invoiceId: n.invoice_id } });
      return docId;
    });
  }
  /** تسليم من أمر بيع بالمتبقي من سطور الأصناف المخزنية. */
  function fromOrder(ctx, orderId, body = {}) {
    const o = O.oVisible(ctx, orderId);
    const ls = db.prepare('SELECT l.*, i.is_stock FROM sal_order_lines l JOIN inv_items i ON i.id = l.item_id WHERE l.order_id = ? ORDER BY l.line_no').all(orderId)
      .filter((l) => l.is_stock === 1).map((l) => ({ l, rem: O.track(l).remaining })).filter((x) => D.gt(x.rem, '0'));
    if (!ls.length) fail(409, 'NOTHING_TO_DELIVER', 'لا كميات متبقية للتسليم في هذا الأمر');
    const wh = body.warehouseId || o.warehouse_id;
    if (!wh) throw bad('warehouseId', 'REQUIRED');
    return saveDelivery(ctx, null, { orderId, warehouseId: wh, deliveryDate: body.deliveryDate || C.today(),
      lines: ls.map((x) => ({ orderLineId: x.l.id, ...C.inUnit(x.rem, x.l.factor, x.l.unit_id, x.l.item_id) })) });
  }
  /** تسليم لاحق لفاتورة سبقت التسليم: المتبقي من سطورها المؤجلة. */
  function fromInvoice(ctx, invoiceId, body = {}) {
    const iv = X.invoices.visible(ctx, invoiceId);
    const ls = db.prepare('SELECT * FROM sal_invoice_lines WHERE invoice_id = ? AND deliver_later = 1 ORDER BY line_no').all(invoiceId)
      .map((l) => ({ l, rem: D.canonical(D.sub(l.base_qty, deliveredOfInvoiceLine(l.id))) })).filter((x) => D.gt(x.rem, '0'));
    if (!ls.length) fail(409, 'NOTHING_TO_DELIVER', 'لا كميات متبقية للتسليم في هذه الفاتورة');
    const wh = body.warehouseId || iv.warehouse_id;
    if (!wh) throw bad('warehouseId', 'REQUIRED');
    return saveDelivery(ctx, null, { invoiceId, warehouseId: wh, deliveryDate: body.deliveryDate || C.today(),
      lines: ls.map((x) => ({ invoiceLineId: x.l.id, ...C.inUnit(x.rem, x.l.factor, x.l.unit_id, x.l.item_id) })) });
  }
  function cancelDelivery(ctx, id) {
    need(ctx, 'sales_deliveries.create');
    return inTransaction(db, () => {
      const d = dVisible(ctx, id);
      if (d.status !== 'draft') fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
      db.prepare(`UPDATE sal_deliveries SET status = 'cancelled', updated_by = ?, updated_at = ${C.stamp} WHERE id = ?`).run(ctx.user.id, id);
      if (d.order_id) O.refreshStatus(d.order_id);
      audit.fromCtx(ctx, { action: 'sales.delivery_cancelled', source: 'sales', entityType: 'sal_delivery', entityId: id });
      return id;
    });
  }
  /** سطر المستند المخزني المقابل (بنفس رقم السطر) بقيمته وسطره. */
  const invLinesOf = (docId) => db.prepare('SELECT * FROM inv_document_lines WHERE doc_id = ? ORDER BY line_no').all(docId);

  function postDelivery(ctx, id, body = {}) {
    need(ctx, 'sales_deliveries.post');
    return C.once(ctx, body.idempotencyKey, 'delivery.post', () => {
      const d = dVisible(ctx, id);
      if (d.status === 'posted') fail(409, 'ALREADY_POSTED', 'المستند مرحّل من قبل', { number: d.number });
      if (d.status !== 'draft') fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
      const c = C.assertCustomer(ctx, d.customer_id, d.branch_id);
      C.preflight(ctx, d.branch_id, d.delivery_date);
      const lines = db.prepare('SELECT * FROM sal_delivery_lines WHERE delivery_id = ? ORDER BY line_no').all(id);
      if (!lines.length) fail(409, 'NO_LINES', 'المستند بلا سطور');
      const st = C.settings();
      // مصدر المستند: أمر بيع مفتوح، أو فاتورة بتسليم لاحق، أو مباشر (إعداد + صلاحية + سبب)
      let over = false;
      if (d.order_id) {
        const ord = db.prepare('SELECT * FROM sal_orders WHERE id = ?').get(d.order_id);
        if (!['approved', 'in_progress', 'partial'].includes(ord.status)) fail(409, 'ORDER_NOT_OPEN', 'أمر البيع غير مفتوح للتنفيذ', { status: ord.status });
        const byLine = new Map();
        for (const l of lines) byLine.set(l.order_line_id, D.add(byLine.get(l.order_line_id) || '0', l.base_qty));
        for (const [olId, q] of byLine) {
          const ol = db.prepare('SELECT * FROM sal_order_lines WHERE id = ?').get(olId);
          const tr = O.track(ol);
          const limit = D.mul(ol.base_qty, D.add('1', D.div(st.over_delivery_pct, '100')));
          if (D.gt(D.add(tr.executed, q), ol.base_qty)) {
            if (D.gt(D.add(tr.executed, q), limit)) { need(ctx, 'sales_orders.over_deliver'); if (!d.over_reason) fail(409, 'OVER_DELIVERY', 'الكمية تتجاوز المتبقي من أمر البيع؛ يلزم سبب وصلاحية', { line: ol.line_no, remaining: tr.remaining, requested: D.canonical(q) }); }
            over = true;
          }
        }
      } else if (d.invoice_id) {
        const iv = db.prepare('SELECT * FROM sal_invoices WHERE id = ?').get(d.invoice_id);
        if (iv.status !== 'posted') fail(409, 'INVOICE_NOT_POSTED', 'الفاتورة غير مرحّلة');
        const byLine = new Map();
        for (const l of lines) byLine.set(l.invoice_line_id, D.add(byLine.get(l.invoice_line_id) || '0', l.base_qty));
        for (const [ilId, q] of byLine) {
          const il = db.prepare('SELECT * FROM sal_invoice_lines WHERE id = ?').get(ilId);
          const done = deliveredOfInvoiceLine(ilId);
          if (D.gt(D.add(done, q), il.base_qty)) fail(409, 'OVER_DELIVERY', 'الكمية تتجاوز غير المسلّم من الفاتورة', { line: il.line_no, remaining: D.canonical(D.sub(il.base_qty, done)), requested: D.canonical(q) });
        }
      } else {
        if (st.allow_direct_deliveries !== 1) fail(409, 'DIRECT_DELIVERIES_DISABLED', 'التسليم دون أمر بيع غير مسموح وفق الإعدادات');
        need(ctx, 'sales_deliveries.direct');
        if (!d.direct_reason) fail(409, 'DIRECT_REASON_REQUIRED', 'سبب التسليم المباشر (دون أمر بيع) إلزامي');
      }
      // الحساب المقابل: البضاعة المسلّمة غير المفوترة؛ وللتسليم اللاحق لفاتورة: حساب الصرف (تكلفة المبيعات) للصنف
      const counter = d.invoice_id ? null : C.settingAcc('gdni_account_id', 'gdni');
      const num = C.issueNumber(ctx, 'sal_delivery', d.branch_id, d.delivery_date, id, { open: true });
      const docId = inv().createDraft(ctx, { docType: 'issue', warehouseId: d.warehouse_id, docDate: d.delivery_date, externalRef: num.number.slice(0, 60),
        reason: `تسليم مبيعات ${num.number} — ${c.code}`.slice(0, 500), ...(counter ? { counterAccountId: counter } : {}),
        lines: lines.map((l) => ({ itemId: l.item_id, unitId: l.unit_id, qty: l.qty, ...(l.batch_id ? { batchId: l.batch_id } : {}), ...(l.location_id ? { locationId: l.location_id } : {}),
          ...(l.serials ? { serials: JSON.parse(l.serials) } : {}) })) }, { sourceModule: 'sales' });
      const r = inv().post(ctx, docId, {}, { internal: true });
      const il = invLinesOf(docId);
      let totalCost = '0';
      lines.forEach((l, i) => {
        const x = il[i];
        db.prepare('UPDATE sal_delivery_lines SET inv_line_id = ?, cost = ? WHERE id = ?').run(x.id, x.value, l.id);
        totalCost = D.add(totalCost, x.value);
        if (!d.invoice_id) C.gdniMove({ ...l, cost: x.value }, 'delivery', id, d.delivery_date, l.base_qty);
      });
      const period = services.fiscal.assertOpen(d.delivery_date);
      db.prepare(`UPDATE sal_deliveries SET status = 'posted', number = ?, series_id = ?, fiscal_year_id = ?, fiscal_period_id = ?, inv_doc_id = ?, total_cost = ?, posted_by = ?, posted_at = ${C.stamp} WHERE id = ?`)
        .run(num.number, num.seriesId, num.fiscalYearId, period.id, docId, D.canonical(totalCost), ctx.user.id, id);
      if (d.order_id) O.refreshStatus(d.order_id);
      if (d.invoice_id) for (const oid of db.prepare('SELECT DISTINCT ol.order_id o FROM sal_invoice_lines il JOIN sal_order_lines ol ON ol.id = il.order_line_id WHERE il.invoice_id = ?').all(d.invoice_id)) O.refreshStatus(oid.o);
      audit.fromCtx(ctx, { action: 'sales.delivery_posted', source: 'sales', entityType: 'sal_delivery', entityId: id, details: { number: num.number, customer: c.code, inventoryDoc: r.number,
        glNumber: r.glNumber, cost: D.canonical(totalCost), counter: counter ? 'gdni' : 'cogs', ...(over ? { overReason: d.over_reason } : {}), ...(d.direct_reason && !d.order_id && !d.invoice_id ? { directReason: d.direct_reason } : {}) } });
      return { id, number: num.number, inventoryDoc: r.number, glNumber: r.glNumber, cost: D.canonical(totalCost) };
    });
  }
  function reverseDelivery(ctx, id, body = {}) {
    need(ctx, 'sales_deliveries.reverse');
    const v = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).str('date', { pattern: C.DATE_RE }).done();
    return C.once(ctx, body.idempotencyKey, 'delivery.reverse', () => {
      const d = dVisible(ctx, id);
      if (d.status !== 'posted') fail(409, 'NOT_POSTED', 'المستند غير مرحّل');
      const used = db.prepare(`SELECT i.number, i.id FROM sal_invoice_lines il JOIN sal_invoices i ON i.id = il.invoice_id JOIN sal_delivery_lines dl ON dl.id = il.delivery_line_id
        WHERE dl.delivery_id = ? AND i.status IN ('draft', 'approved', 'posted') LIMIT 1`).get(id);
      if (used) fail(409, 'DELIVERY_INVOICED', 'للتسليم فواتير مرتبطة؛ اعكس الفاتورة أو ألغِ مسودتها أولًا', { invoice: used.number || used.id });
      if (d.invoice_id) {
        const ret = db.prepare(`SELECT r.number FROM sal_return_lines rl JOIN sal_returns r ON r.id = rl.return_id JOIN sal_delivery_lines dl ON dl.invoice_line_id = rl.invoice_line_id
          WHERE dl.delivery_id = ? AND r.status = 'posted' LIMIT 1`).get(id);
        if (ret) fail(409, 'DELIVERY_RETURNED', 'على الفاتورة مردودات مرحّلة؛ اعكسها أولًا', { return: ret.number });
      }
      const date = v.date || (C.today() > d.delivery_date ? C.today() : d.delivery_date);
      if (date < d.delivery_date) fail(409, 'REVERSAL_DATE', 'تاريخ العكس لا يسبق تاريخ المستند الأصلي');
      C.preflight(ctx, d.branch_id, date);
      const r = inv().reverse(ctx, d.inv_doc_id, { reason: v.reason, date }, { internal: true });
      C.reverseGdni('delivery', id, date, id);
      db.prepare(`UPDATE sal_deliveries SET status = 'reversed', reversal_reason = ?, reversed_by = ?, reversed_at = ${C.stamp} WHERE id = ?`).run(v.reason, ctx.user.id, id);
      if (d.order_id) O.refreshStatus(d.order_id);
      audit.fromCtx(ctx, { action: 'sales.delivery_reversed', source: 'sales', entityType: 'sal_delivery', entityId: id, details: { number: d.number, reason: v.reason, date, inventoryReversal: r.number } });
      return { id, number: d.number, reversal: r.number, glNumber: r.glNumber };
    });
  }
  function getDelivery(ctx, id) {
    const d = dVisible(ctx, id);
    const lines = db.prepare(`SELECT l.*, i.code item_code, i.name_ar item_name_ar, i.name_en item_name_en, u.code unit_code, b.batch_no FROM sal_delivery_lines l JOIN inv_items i ON i.id = l.item_id
      JOIN units u ON u.id = l.unit_id LEFT JOIN inv_batches b ON b.id = l.batch_id WHERE l.delivery_id = ? ORDER BY l.line_no`).all(id).map((l) => {
      const g = C.gdniOpen(l.id);
      const invoiced = db.prepare("SELECT dec_sum(il.base_qty) q FROM sal_invoice_lines il JOIN sal_invoices i ON i.id = il.invoice_id WHERE il.delivery_line_id = ? AND i.status = 'posted'").get(l.id).q || '0';
      return { id: l.id, lineNo: l.line_no, orderLineId: l.order_line_id, invoiceLineId: l.invoice_line_id, itemId: l.item_id, itemCode: l.item_code, itemNameAr: l.item_name_ar,
        itemNameEn: l.item_name_en, unitId: l.unit_id, unitCode: l.unit_code, factor: l.factor, qty: l.qty, baseQty: l.base_qty, batchId: l.batch_id, batchNo: l.batch_no,
        locationId: l.location_id, serials: l.serials ? JSON.parse(l.serials) : null, cost: l.cost, invoiced, uninvoiced: d.invoice_id ? '0' : g.qty, gdniValue: g.value, notes: l.notes };
    });
    const invDoc = d.inv_doc_id ? db.prepare('SELECT id, number, gl_number glNumber FROM inv_documents WHERE id = ?').get(d.inv_doc_id) : null;
    const rev = d.inv_doc_id ? db.prepare('SELECT id, number, gl_number glNumber FROM inv_documents WHERE reverses_id = ?').get(d.inv_doc_id) : null;
    return { id: d.id, number: d.number, status: d.status, branchId: d.branch_id, branch: C.brief('branches', d.branch_id), customerId: d.customer_id, customer: C.brief('sal_customers', d.customer_id),
      orderId: d.order_id, order: d.order_id ? db.prepare('SELECT id, number FROM sal_orders WHERE id = ?').get(d.order_id) : null, invoiceId: d.invoice_id,
      invoice: d.invoice_id ? db.prepare('SELECT id, number FROM sal_invoices WHERE id = ?').get(d.invoice_id) : null, warehouseId: d.warehouse_id, warehouse: C.brief('inv_warehouses', d.warehouse_id),
      deliveryDate: d.delivery_date, directReason: d.direct_reason, overReason: d.over_reason, receiverName: d.receiver_name, notes: d.notes, totalCost: d.total_cost, baseCurrency: C.base().code,
      inventoryDoc: invDoc, reversalDoc: rev, reversalReason: d.reversal_reason, createdBy: C.userName(d.created_by), postedBy: C.userName(d.posted_by), postedAt: d.posted_at, lines,
      invoices: db.prepare(`SELECT DISTINCT i.id, i.number, i.status FROM sal_invoices i JOIN sal_invoice_lines il ON il.invoice_id = i.id JOIN sal_delivery_lines dl ON dl.id = il.delivery_line_id WHERE dl.delivery_id = ?`).all(id),
      history: C.history('sal_delivery', id) };
  }
  function listDeliveries(ctx, q = {}) {
    const w = []; const p = [];
    const bf = ctx.access.sqlFilter('d.branch_id', q.branchId); w.push(bf.sql); p.push(...bf.params);
    const cf = C.customerSql(ctx, 'd.customer_id'); w.push(cf.sql); p.push(...cf.params);
    if (/^\d+$/.test(q.customerId || '')) { w.push('d.customer_id = ?'); p.push(Number(q.customerId)); }
    if (/^\d+$/.test(q.orderId || '')) { w.push('d.order_id = ?'); p.push(Number(q.orderId)); }
    if (['draft', 'posted', 'reversed', 'cancelled'].includes(q.status)) { w.push('d.status = ?'); p.push(q.status); }
    if (C.DATE_RE.test(q.from || '')) { w.push('d.delivery_date >= ?'); p.push(q.from); }
    if (C.DATE_RE.test(q.to || '')) { w.push('d.delivery_date <= ?'); p.push(q.to); }
    if (q.q) { const x = '%' + String(q.q).slice(0, 60).replace(/[\\%_]/g, '\\$&') + '%'; w.push("(d.number LIKE ? ESCAPE '\\' OR c.code LIKE ? ESCAPE '\\' OR c.name_ar LIKE ? ESCAPE '\\' OR c.name_en LIKE ? ESCAPE '\\')"); p.push(x, x, x, x); }
    const limit = Math.min(Number.parseInt(q.limit, 10) || 100, 1000); const offset = Math.max(Number.parseInt(q.offset, 10) || 0, 0);
    const from = 'sal_deliveries d JOIN sal_customers c ON c.id = d.customer_id JOIN inv_warehouses w ON w.id = d.warehouse_id LEFT JOIN sal_orders o ON o.id = d.order_id LEFT JOIN sal_invoices i ON i.id = d.invoice_id';
    const total = db.prepare(`SELECT count(*) n FROM ${from} WHERE ${w.join(' AND ')}`).get(...p).n;
    return { total, limit, offset, items: db.prepare(`SELECT d.*, c.code c_code, c.name_ar c_ar, c.name_en c_en, w.code wh_code, o.number order_number, i.number invoice_number FROM ${from}
      WHERE ${w.join(' AND ')} ORDER BY d.delivery_date DESC, d.id DESC LIMIT ? OFFSET ?`).all(...p, limit, offset).map((d) => ({ id: d.id, number: d.number, status: d.status, date: d.delivery_date,
      customerId: d.customer_id, customerCode: d.c_code, customerNameAr: d.c_ar, customerNameEn: d.c_en, warehouseCode: d.wh_code, orderNumber: d.order_number, invoiceNumber: d.invoice_number, totalCost: d.total_cost })) };
  }

  // ════════ مردودات المبيعات ════════
  const rRow = (id) => db.prepare('SELECT * FROM sal_returns WHERE id = ?').get(id);
  function rVisible(ctx, id) {
    const r = rRow(id);
    if (!r || !ctx.access.branchAllowed(r.branch_id) || !C.customerVisible(ctx, C.customerRow(r.customer_id))) fail(404, 'NOT_FOUND', 'غير موجود');
    return r;
  }
  /** المرتجع من سطر فاتورة (المرحّل غير المعكوس)، باستثناء مستند معيّن. */
  const returnedOf = (ilId, exceptId = 0) => db.prepare("SELECT dec_sum(rl.base_qty) q, dec_sum(rl.gross) g, dec_sum(rl.discount) d, dec_sum(rl.tax) t FROM sal_return_lines rl JOIN sal_returns r ON r.id = rl.return_id WHERE rl.invoice_line_id = ? AND r.status = 'posted' AND r.id <> ?").get(ilId, exceptId);
  /** الكمية المسلّمة فعليًا لسطر فاتورة (المرتجع لا يتجاوزها): من التسليم المرتبط، أو الصرف من الفاتورة، أو التسليمات اللاحقة. */
  function shippedOf(il) {
    if (il.line_kind !== 'item') return il.base_qty;
    if (il.deliver_later === 1) return deliveredOfInvoiceLine(il.id);
    return il.base_qty;
  }
  /** مبالغ المرتجع بنسبة كمية سطر الفاتورة؛ إرجاع آخر المتبقي يأخذ المتبقي بالضبط (لا بواقي). */
  function prorate(il, baseQty, code, exceptId) {
    const prev = returnedOf(il.id, exceptId);
    const pq = prev.q || '0';
    const remQty = D.sub(il.base_qty, pq);
    const disc = D.add(il.discount, il.header_discount);
    if (D.eq(baseQty, remQty)) {
      const g = D.canonical(D.sub(il.gross, prev.g || '0')); const ds = D.canonical(D.sub(disc, prev.d || '0')); const t = D.canonical(D.sub(il.tax, prev.t || '0'));
      return { gross: g, discount: ds, net: D.canonical(D.sub(g, ds)), tax: t, total: D.canonical(D.add(D.sub(g, ds), t)) };
    }
    const ratio = (x) => C.amt(D.div(D.mul(x, baseQty), il.base_qty), code);
    const g = ratio(il.gross); const ds = ratio(disc); const t = ratio(il.tax);
    return { gross: g, discount: ds, net: D.canonical(D.sub(g, ds)), tax: t, total: D.canonical(D.add(D.sub(g, ds), t)) };
  }
  function parseReturn(body, partial) {
    const d = validator(body, { partial }).id('invoiceId', { required: !partial }).str('returnDate', { required: !partial, pattern: C.DATE_RE }).str('reason', { required: !partial, min: 3, max: 500, multiline: true })
      .id('warehouseId').id('quarantineWarehouseId').done();
    if (!partial || body.lines !== undefined) {
      if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 500) throw bad('lines', 'INVALID');
      d.lines = body.lines.map((l, i) => C.atLine(i + 1, () => {
        const v = validator(l || {}).id('invoiceLineId', { required: true }).decimal('qty', { required: true }).oneOf('disposition', ['restock', 'damaged', 'inspection', 'none']).str('notes', { max: 300 }).done();
        v.qty = C.dec(v.qty, 'quantity', 'qty', { positive: true });
        if (l.serials != null) {
          if (!Array.isArray(l.serials) || !l.serials.every((s) => typeof s === 'string' && s.trim() && s.length <= 80)) throw bad('serials', 'INVALID');
          v.serials = l.serials.map((s) => s.trim());
        }
        return v;
      }));
    }
    return d;
  }
  function saveReturn(ctx, id, body) {
    const partial = id != null;
    const d = parseReturn(body, partial);
    return inTransaction(db, () => {
      const o = partial ? rVisible(ctx, id) : null;
      if (o && o.status !== 'draft') fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
      const invoiceId = o ? o.invoice_id : d.invoiceId;
      const iv = X.invoices.visible(ctx, invoiceId);
      if (iv.status !== 'posted' || iv.kind !== 'invoice') fail(409, 'INVOICE_NOT_POSTED', 'المردود من فاتورة مبيعات مرحّلة فقط');
      if (iv.is_opening === 1) fail(409, 'OPENING_NOT_RETURNABLE', 'لا مردود على رصيد افتتاحي؛ استخدم إشعارًا دائنًا');
      const code = C.cur(iv.currency_id).code;
      const date = d.returnDate ?? o.return_date;
      if (date < iv.invoice_date) throw bad('returnDate', 'BEFORE_INVOICE');
      services.ledger.assertDraftable(ctx, iv.branch_id, date);
      const n = { warehouse_id: 'warehouseId' in d ? d.warehouseId : o ? o.warehouse_id : iv.warehouse_id, quarantine_warehouse_id: 'quarantineWarehouseId' in d ? d.quarantineWarehouseId : o ? o.quarantine_warehouse_id : null };
      const raw = d.lines || db.prepare('SELECT * FROM sal_return_lines WHERE return_id = ? ORDER BY line_no').all(id).map((l) => ({ invoiceLineId: l.invoice_line_id, qty: l.qty, disposition: l.disposition, notes: l.notes }));
      let tot = { gross: '0', discount: '0', net: '0', tax: '0', total: '0' };
      const rows = raw.map((l, i) => C.atLine(i + 1, () => {
        const il = db.prepare('SELECT * FROM sal_invoice_lines WHERE id = ? AND invoice_id = ?').get(l.invoiceLineId, invoiceId);
        if (!il) throw bad('invoiceLineId', 'NOT_FOUND');
        if (il.line_kind === 'opening') throw bad('invoiceLineId', 'NOT_RETURNABLE');
        const item = il.item_id ? C.itemRow(il.item_id) : null;
        const baseQty = item ? C.baseQty(l.qty, il.factor, item, i + 1) : l.qty;
        const disposition = il.line_kind === 'item' ? (l.disposition && l.disposition !== 'none' ? l.disposition : 'restock') : 'none';
        const prev = returnedOf(il.id, o ? o.id : 0).q || '0';
        const allowed = D.sub(shippedOf(il), prev);
        if (D.gt(baseQty, allowed)) fail(409, 'RETURN_EXCEEDS_INVOICED', 'كمية المردود تتجاوز المسموح بإرجاعه بعد المرتجعات السابقة', { item: item ? item.code : il.description, allowed: D.canonical(D.max(allowed, '0')), requested: baseQty });
        const a = prorate(il, baseQty, code, o ? o.id : 0);
        for (const k of Object.keys(tot)) tot[k] = D.canonical(D.add(tot[k], a[k]));
        return { il, item, qty: l.qty, baseQty, disposition, notes: l.notes ?? null, serials: l.serials || null, ...a };
      }));
      tot = Object.fromEntries(Object.entries(tot).map(([k, v]) => [k, D.canonical(v)]));
      const needs = (disp) => rows.some((r) => r.disposition === disp);
      if (needs('restock')) {
        if (!n.warehouse_id) throw bad('warehouseId', 'REQUIRED');
        const w = services.inventory.warehouses.assertWarehouse(ctx, n.warehouse_id, { active: true });
        if (w.wh_type === 'quarantine' || w.branch_id !== iv.branch_id) throw bad('warehouseId', 'NOT_SELLABLE');
      }
      if (needs('damaged') || needs('inspection')) {
        if (!n.quarantine_warehouse_id) throw bad('quarantineWarehouseId', 'REQUIRED');
        const w = services.inventory.warehouses.assertWarehouse(ctx, n.quarantine_warehouse_id, { active: true });
        if (w.wh_type !== 'quarantine' || w.branch_id !== iv.branch_id) throw bad('quarantineWarehouseId', 'NOT_QUARANTINE');
      }
      const head = { branch_id: iv.branch_id, customer_id: iv.customer_id, invoice_id: iv.id, return_date: date, reason: d.reason ?? o.reason, warehouse_id: n.warehouse_id ?? null,
        quarantine_warehouse_id: n.quarantine_warehouse_id ?? null, currency_id: iv.currency_id, rate: iv.rate, rate_source: iv.rate_source, ...tot };
      let docId = id;
      if (o) {
        const cols = Object.keys(head);
        db.prepare(`UPDATE sal_returns SET ${cols.map((k) => `${k} = ?`).join(', ')}, status = 'draft', approved_by = NULL, approved_at = NULL, updated_by = ?, updated_at = ${C.stamp} WHERE id = ?`).run(...cols.map((k) => head[k]), ctx.user.id, id);
      } else {
        const cols = [...Object.keys(head), 'created_by', 'updated_by'];
        docId = Number(db.prepare(`INSERT INTO sal_returns (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...Object.values(head), ctx.user.id, ctx.user.id).lastInsertRowid);
      }
      db.prepare('DELETE FROM sal_return_lines WHERE return_id = ?').run(docId);
      const ins = db.prepare(`INSERT INTO sal_return_lines (return_id, line_no, invoice_line_id, item_id, unit_id, factor, qty, base_qty, disposition, gross, discount, net, tax, total, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      rows.forEach((r, i) => ins.run(docId, i + 1, r.il.id, r.il.item_id, r.il.unit_id, r.il.factor, r.qty, r.baseQty, r.disposition, r.gross, r.discount, r.net, r.tax, r.total, r.notes));
      audit.fromCtx(ctx, { action: o ? 'sales.return_updated' : 'sales.return_created', source: 'sales', entityType: 'sal_return', entityId: docId, details: { invoice: iv.number, total: tot.total, lines: rows.length } });
      return docId;
    });
  }
  function approveReturn(ctx, id) {
    need(ctx, 'sales_returns.approve');
    return inTransaction(db, () => {
      const r = rVisible(ctx, id);
      if (r.status !== 'draft') fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
      C.approverCheck(ctx, r);
      db.prepare(`UPDATE sal_returns SET status = 'approved', approved_by = ?, approved_at = ${C.stamp} WHERE id = ?`).run(ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'sales.return_approved', source: 'sales', entityType: 'sal_return', entityId: id, details: { total: r.total } });
      return id;
    });
  }
  function cancelReturn(ctx, id) {
    need(ctx, 'sales_returns.create');
    return inTransaction(db, () => {
      const r = rVisible(ctx, id);
      if (!['draft', 'approved'].includes(r.status)) fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
      db.prepare(`UPDATE sal_returns SET status = 'cancelled', updated_by = ?, updated_at = ${C.stamp} WHERE id = ?`).run(ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'sales.return_cancelled', source: 'sales', entityType: 'sal_return', entityId: id });
      return id;
    });
  }
  /** مصادر الصرف الأصلية لسطر فاتورة (سطر المستند المخزني) بالمتبقي القابل للإرجاع لكل دفعة. */
  function issueSources(il) {
    let invLines = [];
    if (il.inv_line_id) invLines = [il.inv_line_id];
    else if (il.delivery_line_id) invLines = [db.prepare('SELECT inv_line_id FROM sal_delivery_lines WHERE id = ?').get(il.delivery_line_id).inv_line_id];
    else if (il.deliver_later === 1) invLines = db.prepare("SELECT dl.inv_line_id FROM sal_delivery_lines dl JOIN sal_deliveries d ON d.id = dl.delivery_id WHERE dl.invoice_line_id = ? AND d.status = 'posted' ORDER BY dl.id").all(il.id).map((x) => x.inv_line_id);
    const out = [];
    for (const lid of invLines.filter(Boolean)) {
      for (const b of db.prepare("SELECT batch_id, dec_sum(qty) q FROM inv_moves WHERE line_id = ? AND direction = 'out' GROUP BY batch_id ORDER BY batch_id").all(lid)) {
        const back = db.prepare(`SELECT dec_sum(m.qty) q FROM inv_moves m JOIN inv_document_lines x ON x.id = m.line_id JOIN inv_documents d ON d.id = m.doc_id
          WHERE x.ref_line_id = ? AND d.doc_type = 'return' AND m.direction = 'in' AND m.batch_id IS ? AND NOT EXISTS (SELECT 1 FROM inv_documents rv WHERE rv.reverses_id = d.id)`).get(lid, b.batch_id).q || '0';
        const rem = D.canonical(D.sub(b.q, back));
        if (D.gt(rem, '0')) out.push({ invLineId: lid, batchId: b.batch_id, remaining: rem });
      }
    }
    return out;
  }
  function postReturn(ctx, id, body = {}) {
    need(ctx, 'sales_returns.post');
    return C.once(ctx, body.idempotencyKey, 'return.post', () => {
      const r = rVisible(ctx, id);
      if (r.status === 'posted') fail(409, 'ALREADY_POSTED', 'المستند مرحّل من قبل', { number: r.number });
      if (!['draft', 'approved'].includes(r.status)) fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
      if (C.settings().return_approval === 1 && r.status !== 'approved') fail(409, 'APPROVAL_REQUIRED', 'المردود يتطلب اعتمادًا قبل الترحيل');
      const iv = db.prepare('SELECT * FROM sal_invoices WHERE id = ?').get(r.invoice_id);
      if (iv.status !== 'posted') fail(409, 'INVOICE_NOT_POSTED', 'الفاتورة الأصلية غير مرحّلة أو معكوسة');
      const c = C.assertCustomer(ctx, r.customer_id, r.branch_id, { active: false });
      C.preflight(ctx, r.branch_id, r.return_date);
      const lines = db.prepare('SELECT * FROM sal_return_lines WHERE return_id = ? ORDER BY line_no').all(id);
      if (!lines.length) fail(409, 'NO_LINES', 'المستند بلا سطور');
      if (D.isZero(r.total)) fail(409, 'ZERO_TOTAL', 'إجمالي المستند صفر');
      // إعادة التحقق من الكميات على البيانات الحالية (مرتجعات مرحّلة منذ الحفظ)
      const serialsIn = new Map((Array.isArray(body.serials) ? body.serials : []).filter((x) => x && Number.isInteger(x.line) && Array.isArray(x.serials)).map((x) => [x.line, x.serials.map(String)]));
      for (const l of lines) C.atLine(l.line_no, () => {
        const il = db.prepare('SELECT * FROM sal_invoice_lines WHERE id = ?').get(l.invoice_line_id);
        const prev = returnedOf(il.id, id).q || '0';
        if (D.gt(D.add(prev, l.base_qty), shippedOf(il))) fail(409, 'RETURN_EXCEEDS_INVOICED', 'كمية المردود تتجاوز المسموح بإرجاعه بعد المرتجعات السابقة', { allowed: D.canonical(D.max(D.sub(shippedOf(il), prev), '0')), requested: l.base_qty });
      });
      const num = C.issueNumber(ctx, 'sal_return', r.branch_id, r.return_date, id, { open: true });
      // ── المخزون: مستند «مرتجع» لكل وجهة (صالح / حجر) بمرجع سطر الصرف الأصلي، مقابل تكلفة المبيعات ──
      const docs = {};
      const plan = { restock: [], quarantine: [] };
      for (const l of lines.filter((x) => x.disposition !== 'none')) C.atLine(l.line_no, () => {
        const il = db.prepare('SELECT * FROM sal_invoice_lines WHERE id = ?').get(l.invoice_line_id);
        const item = C.itemRow(l.item_id);
        let rest = l.base_qty;
        const parts = [];
        for (const s of issueSources(il)) {
          if (!D.gt(rest, '0')) break;
          const take = D.canonical(D.min(rest, s.remaining));
          parts.push({ ...s, qty: take }); rest = D.canonical(D.sub(rest, take));
        }
        if (D.gt(rest, '0')) fail(409, 'RETURN_EXCEEDS_ISSUE', 'الكمية تتجاوز المتبقي من الصرف الأصلي', { item: item.code, missing: rest });
        const serials = serialsIn.get(l.line_no) || null;
        if (item.track_serials === 1 && parts.length > 1) fail(409, 'RETURN_SPLIT_SERIALS', 'صنف بأرقام مسلسلة صُرف من أكثر من مصدر؛ أرجعه بسطور منفصلة', { item: item.code });
        const key = l.disposition === 'restock' ? 'restock' : 'quarantine';
        for (const p of parts) plan[key].push({ l, item, ...p, serials });
      });
      let totalCost = '0';
      for (const [key, items] of Object.entries(plan)) {
        if (!items.length) continue;
        const wh = key === 'restock' ? r.warehouse_id : r.quarantine_warehouse_id;
        const docId = inv().createDraft(ctx, { docType: 'return', warehouseId: wh, docDate: r.return_date, externalRef: num.number.slice(0, 60),
          reason: `مردود مبيعات ${num.number} — ${c.code}: ${r.reason}`.slice(0, 500),
          lines: items.map((x) => ({ itemId: x.item.id, unitId: x.item.base_unit_id, qty: x.qty, refLineId: x.invLineId, ...(x.batchId ? { batchId: x.batchId } : {}), ...(x.serials ? { serials: x.serials } : {}) })) },
        { sourceModule: 'sales' });
        const res = inv().post(ctx, docId, {}, { internal: true });
        docs[key] = { id: docId, number: res.number, glNumber: res.glNumber };
        const il = invLinesOf(docId);
        items.forEach((x, i) => { x.cost = il[i].value; x.invLineId2 = il[i].id; totalCost = D.add(totalCost, il[i].value); });
        for (const l of lines) {
          const mine = items.filter((x) => x.l.id === l.id);
          if (mine.length) db.prepare('UPDATE sal_return_lines SET inv_line_id = ?, cost = ? WHERE id = ?').run(mine[0].invLineId2, D.canonical(D.sum(mine.map((x) => x.cost))), l.id);
        }
      }
      // ── القيد: مردودات المبيعات (الإجمالي) + ضريبة المخرجات مدين، والخصم والعملاء دائن — بسعر الفاتورة الأصلية ──
      const code = C.cur(r.currency_id).code;
      const doc = { currency_id: r.currency_id, rate: r.rate, rate_source: r.rate_source };
      const B = C.toBase(r.total, r.rate);
      const comps = [];
      for (const l of lines) { comps.push({ k: 'net', l, fc: l.net }); if (!D.isZero(l.tax)) comps.push({ k: 'tax', l, fc: l.tax }); }
      const shares = D.allocate(B, comps.map((x) => x.fc), 'amount', C.base().code);
      const gl = []; const neg = (x) => D.canonical(D.neg(x));
      comps.forEach((x, i) => {
        const il = db.prepare('SELECT * FROM sal_invoice_lines WHERE id = ?').get(x.l.invoice_line_id);
        if (x.k === 'tax') {
          const t = db.prepare('SELECT account_id FROM sal_tax_codes WHERE id = ?').get(il.tax_code_id);
          if (!t || !t.account_id) fail(409, 'ACCOUNTING_SETTINGS_MISSING', 'حساب ضريبة المبيعات غير محدد لرمز الضريبة', { role: 'tax' });
          gl.push(C.J.fcLine('tax', t.account_id, doc, x.fc, shares[i], il.cost_center_id));
          return;
        }
        const discBase = D.isZero(x.l.discount) ? '0' : C.toBase(x.l.discount, r.rate);
        gl.push(C.J.fcLine('returns', C.returnsAccountOf(c), doc, x.l.gross, D.canonical(D.add(shares[i], discBase)), il.cost_center_id));
        if (!D.isZero(x.l.discount)) gl.push(C.J.fcLine('discount', C.discountAccountOf(c), doc, neg(x.l.discount), neg(discBase), il.cost_center_id));
      });
      const arAcc = iv.ar_account_id;
      gl.push(C.J.fcLine('ar', arAcc, doc, neg(r.total), neg(B)));
      const j = C.J.postJournal(ctx, { sourceKind: 'return', sourceId: id, branchId: r.branch_id, date: r.return_date, description: `مردود مبيعات ${num.number} — ${c.code} — ${iv.number}`, lines: gl });
      C.arEntry({ date: r.return_date, branchId: r.branch_id, customerId: c.id, docKind: 'return', docId: id, docNumber: num.number, accountId: arAcc, currencyId: r.currency_id,
        creditFc: r.total, credit: B, journalId: j.journalId, description: `${iv.number}: ${r.reason}` });
      const period = services.fiscal.assertOpen(r.return_date);
      db.prepare(`UPDATE sal_returns SET status = 'posted', number = ?, series_id = ?, fiscal_year_id = ?, fiscal_period_id = ?, base_total = ?, total_cost = ?, ar_account_id = ?, journal_id = ?,
        restock_doc_id = ?, quarantine_doc_id = ?, posted_by = ?, posted_at = ${C.stamp} WHERE id = ?`).run(num.number, num.seriesId, num.fiscalYearId, period.id, B, D.canonical(totalCost), arAcc, j.journalId,
        docs.restock ? docs.restock.id : null, docs.quarantine ? docs.quarantine.id : null, ctx.user.id, id);
      // يُخصَّص دائن المردود تلقائيًا على مستحق الفاتورة الأصلية (والباقي رصيد دائن للعميل)
      const applied = X.receipts.autoApply(ctx, { kind: 'return', id, invoiceId: iv.id, date: r.return_date });
      audit.fromCtx(ctx, { action: 'sales.return_posted', source: 'sales', entityType: 'sal_return', entityId: id, details: { number: num.number, invoice: iv.number, customer: c.code, total: r.total,
        baseTotal: B, glNumber: j.glNumber, cost: D.canonical(totalCost), inventory: Object.values(docs).map((x) => x.number), applied, reason: r.reason } });
      return { id, number: num.number, glNumber: j.glNumber, total: r.total, baseTotal: B, cost: D.canonical(totalCost), inventory: Object.values(docs), applied };
    });
  }
  function reverseReturn(ctx, id, body = {}) {
    need(ctx, 'sales_returns.reverse');
    const v = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).str('date', { pattern: C.DATE_RE }).done();
    return C.once(ctx, body.idempotencyKey, 'return.reverse', () => {
      const r = rVisible(ctx, id);
      if (r.status !== 'posted') fail(409, 'NOT_POSTED', 'المستند غير مرحّل');
      const date = v.date || (C.today() > r.return_date ? C.today() : r.return_date);
      if (date < r.return_date) fail(409, 'REVERSAL_DATE', 'تاريخ العكس لا يسبق تاريخ المستند الأصلي');
      C.preflight(ctx, r.branch_id, date);
      // تخصيصات الدائن تُلغى أولًا (تعود الفواتير مستحقة)، ثم المخزون عبر المحرك، ثم القيد والحساب الفرعي
      X.receipts.unapplySource(ctx, { returnId: id, reason: v.reason, date });
      const invRev = [];
      for (const docId of [r.restock_doc_id, r.quarantine_doc_id].filter(Boolean)) invRev.push(inv().reverse(ctx, docId, { reason: v.reason, date }, { internal: true }).number);
      const j = C.J.reverseJournal(ctx, r.journal_id, { date, description: `عكس ${r.number}` });
      C.reverseArEntries('return', id, { date, journalId: j.journalId, number: r.number });
      db.prepare(`UPDATE sal_returns SET status = 'reversed', reversal_reason = ?, reversal_journal_id = ?, reversed_by = ?, reversed_at = ${C.stamp} WHERE id = ?`).run(v.reason, j.journalId, ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'sales.return_reversed', source: 'sales', entityType: 'sal_return', entityId: id, details: { number: r.number, reason: v.reason, date, glNumber: j.glNumber, inventory: invRev } });
      return { id, number: r.number, glNumber: j.glNumber };
    });
  }
  function getReturn(ctx, id) {
    const r = rVisible(ctx, id);
    const iv = db.prepare('SELECT id, number, invoice_date date FROM sal_invoices WHERE id = ?').get(r.invoice_id);
    const lines = db.prepare(`SELECT l.*, i.code item_code, i.name_ar item_name_ar, i.name_en item_name_en, u.code unit_code, il.description il_desc, il.line_no il_no, il.unit_price
      FROM sal_return_lines l JOIN sal_invoice_lines il ON il.id = l.invoice_line_id LEFT JOIN inv_items i ON i.id = l.item_id LEFT JOIN units u ON u.id = l.unit_id WHERE l.return_id = ? ORDER BY l.line_no`).all(id)
      .map((l) => ({ id: l.id, lineNo: l.line_no, invoiceLineId: l.invoice_line_id, invoiceLineNo: l.il_no, itemId: l.item_id, itemCode: l.item_code, itemNameAr: l.item_name_ar, itemNameEn: l.item_name_en,
        description: l.il_desc, unitCode: l.unit_code, qty: l.qty, baseQty: l.base_qty, unitPrice: l.unit_price, disposition: l.disposition, gross: l.gross, discount: l.discount, net: l.net, tax: l.tax, total: l.total, cost: l.cost, notes: l.notes }));
    const docOf = (x) => (x ? db.prepare('SELECT id, number, gl_number glNumber FROM inv_documents WHERE id = ?').get(x) : null);
    return { id: r.id, number: r.number, status: r.status, branchId: r.branch_id, customerId: r.customer_id, customer: C.brief('sal_customers', r.customer_id), invoiceId: r.invoice_id, invoice: iv,
      returnDate: r.return_date, reason: r.reason, warehouseId: r.warehouse_id, warehouse: C.brief('inv_warehouses', r.warehouse_id), quarantineWarehouseId: r.quarantine_warehouse_id,
      quarantineWarehouse: C.brief('inv_warehouses', r.quarantine_warehouse_id), currency: C.cur(r.currency_id).code, rate: r.rate, gross: r.gross, discount: r.discount, net: r.net, tax: r.tax, total: r.total,
      baseTotal: r.base_total, totalCost: r.total_cost, baseCurrency: C.base().code, restockDoc: docOf(r.restock_doc_id), quarantineDoc: docOf(r.quarantine_doc_id), glNumber: C.J.journalNumber(r.journal_id),
      reversalGlNumber: C.J.journalNumber(r.reversal_journal_id), gl: C.J.glOf(r.journal_id), reversalReason: r.reversal_reason, outstandingCredit: X.receipts.sourceRemaining({ returnId: id }),
      settlements: X.receipts.settlementsOf({ returnId: id }), createdBy: C.userName(r.created_by), approvedBy: C.userName(r.approved_by), postedBy: C.userName(r.posted_by), lines, history: C.history('sal_return', id) };
  }
  function listReturns(ctx, q = {}) {
    const w = []; const p = [];
    const bf = ctx.access.sqlFilter('r.branch_id', q.branchId); w.push(bf.sql); p.push(...bf.params);
    const cf = C.customerSql(ctx, 'r.customer_id'); w.push(cf.sql); p.push(...cf.params);
    if (/^\d+$/.test(q.customerId || '')) { w.push('r.customer_id = ?'); p.push(Number(q.customerId)); }
    if (/^\d+$/.test(q.invoiceId || '')) { w.push('r.invoice_id = ?'); p.push(Number(q.invoiceId)); }
    if (['draft', 'approved', 'posted', 'reversed', 'cancelled'].includes(q.status)) { w.push('r.status = ?'); p.push(q.status); }
    if (C.DATE_RE.test(q.from || '')) { w.push('r.return_date >= ?'); p.push(q.from); }
    if (C.DATE_RE.test(q.to || '')) { w.push('r.return_date <= ?'); p.push(q.to); }
    if (q.q) { const x = '%' + String(q.q).slice(0, 60).replace(/[\\%_]/g, '\\$&') + '%'; w.push("(r.number LIKE ? ESCAPE '\\' OR i.number LIKE ? ESCAPE '\\' OR c.code LIKE ? ESCAPE '\\' OR c.name_ar LIKE ? ESCAPE '\\')"); p.push(x, x, x, x); }
    const limit = Math.min(Number.parseInt(q.limit, 10) || 100, 1000); const offset = Math.max(Number.parseInt(q.offset, 10) || 0, 0);
    const from = 'sal_returns r JOIN sal_customers c ON c.id = r.customer_id JOIN sal_invoices i ON i.id = r.invoice_id JOIN currencies cu ON cu.id = r.currency_id';
    const total = db.prepare(`SELECT count(*) n FROM ${from} WHERE ${w.join(' AND ')}`).get(...p).n;
    return { total, limit, offset, items: db.prepare(`SELECT r.*, c.code c_code, c.name_ar c_ar, c.name_en c_en, i.number invoice_number, cu.code cur FROM ${from} WHERE ${w.join(' AND ')} ORDER BY r.return_date DESC, r.id DESC LIMIT ? OFFSET ?`)
      .all(...p, limit, offset).map((r) => ({ id: r.id, number: r.number, status: r.status, date: r.return_date, customerId: r.customer_id, customerCode: r.c_code, customerNameAr: r.c_ar, customerNameEn: r.c_en,
        invoiceNumber: r.invoice_number, currency: r.cur, total: r.total, reason: r.reason })) };
  }

  return {
    deliveries: { create: (ctx, b) => { need(ctx, 'sales_deliveries.create'); return saveDelivery(ctx, null, b); }, update: (ctx, id, b) => { need(ctx, 'sales_deliveries.create'); return saveDelivery(ctx, id, b); },
      fromOrder: (ctx, id, b) => { need(ctx, 'sales_deliveries.create'); return fromOrder(ctx, id, b); }, fromInvoice: (ctx, id, b) => { need(ctx, 'sales_deliveries.create'); return fromInvoice(ctx, id, b); },
      cancel: cancelDelivery, post: postDelivery, reverse: reverseDelivery, get: getDelivery, list: listDeliveries, visible: dVisible },
    returns: { create: (ctx, b) => { need(ctx, 'sales_returns.create'); return saveReturn(ctx, null, b); }, update: (ctx, id, b) => { need(ctx, 'sales_returns.create'); return saveReturn(ctx, id, b); },
      approve: approveReturn, cancel: cancelReturn, post: postReturn, reverse: reverseReturn, get: getReturn, list: listReturns, visible: rVisible, returnedOf, shippedOf },
    deliveredOfInvoiceLine,
  };
}

module.exports = { createStock };
