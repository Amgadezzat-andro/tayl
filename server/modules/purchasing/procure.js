'use strict';
const { HttpError } = require('../../core/errors');
const { inTransaction } = require('../../core/db');
const { validator } = require('../../core/validate');

/**
 * طلبات الشراء الداخلية، طلبات عروض الأسعار والمقارنة والترسية، وأوامر الشراء (اعتماد، تعديل موثق، إغلاق، إلغاء).
 * لا أثر لأي منها على المخزون أو الأستاذ أو حساب المورد: أمر الشراء التزام مستقبلي فقط.
 * الاعتماد: لا يوجد محرك موافقات في المشروع؛ المسار المباشر بصلاحيات واضحة (approve) وخيار «المعتمِد غير المنشئ».
 * الكميات بوحدة السطر مع معامل التحويل المحفوظ، والمقارنات والتتبع بوحدة الأساس.
 */
function createProcurement(services, C) {
  const { db, audit } = services;
  const { fail, need, D } = C;
  const bad = (name, code, extra) => new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { [name]: code }, ...(extra || {}) });
  const atLine = (n, fn) => { try { return fn(); } catch (e) { if (e instanceof HttpError && !(e.details && e.details.line)) throw new HttpError(e.status, e.code, e.message, { ...(e.details || {}), line: n }); throw e; } };
  const stamp = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  const unitRow = (id) => db.prepare('SELECT id, code, name_ar, name_en FROM units WHERE id = ?').get(id);
  const brief = (table, id) => (id ? db.prepare(`SELECT id, code, name_ar nameAr, name_en nameEn FROM ${table} WHERE id = ?`).get(id) : null);
  const userName = (id) => (id ? (db.prepare('SELECT username FROM users WHERE id = ?').get(id) || {}).username || null : null);
  function branchOk(ctx, id) {
    ctx.access.assertBranch(id);
    if (!services.branches.isActive(id)) fail(409, 'BRANCH_INACTIVE', 'الفرع معطّل');
  }
  function warehouseOk(ctx, id, branchId, name = 'warehouseId') {
    if (id == null) return null;
    const w = services.inventory.warehouses.assertWarehouse(ctx, id, { active: true, field: name });
    if (branchId != null && w.branch_id !== branchId) throw bad(name, 'OTHER_BRANCH');
    return w;
  }
  const ccOk = (ctx, id) => { if (id != null) services.costCenters.assertUsable(id, ctx); };
  function approverCheck(ctx, row) {
    if (C.settings().approver_must_differ === 1 && (row.created_by === ctx.user.id || row.submitted_by === ctx.user.id)) fail(409, 'APPROVER_MUST_DIFFER', 'المعتمِد يجب أن يختلف عن المنشئ/المقدّم');
  }

  /** سطر كمي عام (صنف أو وصف حر): الوحدة والمعامل المحفوظ والكمية الأساسية الدقيقة. */
  function qtyLine(l, n, { requireItem = false, stockKind = null } = {}) {
    return atLine(n, () => {
      const d = validator(l).id('itemId', { required: requireItem }).id('unitId').str('description', { max: 300 }).done();
      const qty = C.dec(l.qty, 'quantity', 'qty', { positive: true });
      let item = null; let factor = '1'; let unitId = d.unitId ?? null;
      if (d.itemId != null) {
        item = C.usableItem(d.itemId, n);
        if (stockKind === 'item' && item.is_stock !== 1) fail(409, 'ITEM_NOT_STOCK', 'سطر الصنف لصنف مخزني؛ استخدم سطر خدمة لغير المخزني', { item: item.code });
        if (stockKind === 'service' && item.is_stock === 1) fail(409, 'ITEM_IS_STOCK', 'الصنف المخزني يُطلب كسطر صنف', { item: item.code });
        unitId = unitId ?? item.base_unit_id;
        factor = C.factorOf(item, unitId, n);
      } else {
        if (!d.description) throw bad('description', 'REQUIRED');
        if (unitId != null && !unitRow(unitId)) throw bad('unitId', 'NOT_FOUND');
      }
      return { item, itemId: item ? item.id : null, unitId, factor, qty, baseQty: C.baseQty(qty, factor, item, n), description: d.description ?? null };
    });
  }
  const linesArr = (lines, max = 500) => { if (!Array.isArray(lines) || lines.length < 1 || lines.length > max) throw bad('lines', 'INVALID'); return lines; };

  // ════════════════ طلبات الشراء الداخلية ════════════════
  const reqRow = (id) => db.prepare('SELECT * FROM pur_requisitions WHERE id = ?').get(id);
  function reqVisible(ctx, id) {
    const r = reqRow(id);
    if (!r || !ctx.access.branchAllowed(r.branch_id)) fail(404, 'NOT_FOUND', 'غير موجود');
    return r;
  }
  /** الكميات المرتبطة بسطر طلب: المطلوب من المورد (أوامر غير ملغاة)، والمستلم الصافي. */
  function reqLineTrack(lineId) {
    const o = db.prepare(`SELECT dec_sum(ol.base_qty) q FROM pur_order_lines ol JOIN pur_orders o ON o.id = ol.order_id WHERE ol.requisition_line_id = ? AND o.status <> 'cancelled'`).get(lineId).q || '0';
    const r = db.prepare(`SELECT dec_sum(rl.base_qty) q FROM pur_receipt_lines rl JOIN pur_receipts r ON r.id = rl.receipt_id JOIN pur_order_lines ol ON ol.id = rl.order_line_id
      WHERE ol.requisition_line_id = ? AND r.status = 'posted'`).get(lineId).q || '0';
    const ret = db.prepare(`SELECT dec_sum(x.base_qty) q FROM pur_return_lines x JOIN pur_returns t ON t.id = x.return_id JOIN pur_receipt_lines rl ON rl.id = x.receipt_line_id
      JOIN pur_order_lines ol ON ol.id = rl.order_line_id WHERE ol.requisition_line_id = ? AND t.status = 'posted'`).get(lineId).q || '0';
    return { ordered: o, received: D.canonical(D.sub(r, ret)) };
  }
  function reqParse(body, partial) {
    const d = validator(body, { partial }).id('branchId', { required: !partial }).str('department', { max: 120 }).id('costCenterId').id('warehouseId')
      .str('reqDate', { required: !partial, pattern: C.DATE_RE }).str('neededBy', { pattern: C.DATE_RE }).oneOf('priority', ['low', 'normal', 'high', 'urgent'])
      .str('reason', { max: 500, multiline: true }).str('notes', { max: 1000, multiline: true }).done();
    if (!partial || body.lines !== undefined) d.lines = linesArr(body.lines);
    return d;
  }
  function reqWriteLines(ctx, id, branchId, lines) {
    db.prepare('DELETE FROM pur_requisition_lines WHERE req_id = ?').run(id);
    const ins = db.prepare(`INSERT INTO pur_requisition_lines (req_id, line_no, item_id, description, unit_id, factor, qty, base_qty, spec, warehouse_id, cost_center_id, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    lines.forEach((l, i) => {
      const q = qtyLine(l, i + 1);
      const x = atLine(i + 1, () => validator(l).str('spec', { max: 500, multiline: true }).id('warehouseId').id('costCenterId').str('notes', { max: 300 }).done());
      atLine(i + 1, () => { warehouseOk(ctx, x.warehouseId, branchId); ccOk(ctx, x.costCenterId); });
      ins.run(id, i + 1, q.itemId, q.description, q.unitId, q.factor, q.qty, q.baseQty, x.spec ?? null, x.warehouseId ?? null, x.costCenterId ?? null, x.notes ?? null);
    });
  }
  const requisitions = {
    create(ctx, body) {
      need(ctx, 'purchasing_requisitions.create');
      const d = reqParse(body, false);
      return inTransaction(db, () => {
        branchOk(ctx, d.branchId); warehouseOk(ctx, d.warehouseId, d.branchId); ccOk(ctx, d.costCenterId);
        if (d.neededBy && d.neededBy < d.reqDate) throw bad('neededBy', 'BEFORE_DATE');
        const id = Number(db.prepare(`INSERT INTO pur_requisitions (branch_id, department, cost_center_id, warehouse_id, req_date, needed_by, priority, reason, notes, created_by, updated_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(d.branchId, d.department ?? null, d.costCenterId ?? null, d.warehouseId ?? null, d.reqDate, d.neededBy ?? null,
          d.priority || 'normal', d.reason ?? null, d.notes ?? null, ctx.user.id, ctx.user.id).lastInsertRowid);
        reqWriteLines(ctx, id, d.branchId, d.lines);
        audit.fromCtx(ctx, { action: 'purchasing.requisition_created', source: 'purchasing', entityType: 'pur_requisition', entityId: id, details: { lines: d.lines.length } });
        return id;
      });
    },
    update(ctx, id, body) {
      need(ctx, 'purchasing_requisitions.create');
      const d = reqParse(body, true);
      return inTransaction(db, () => {
        const r = reqVisible(ctx, id);
        if (r.status !== 'draft') fail(409, 'NOT_DRAFT', 'الطلب ليس مسودة؛ المعتمد لا يُعدَّل (ألغِه وأنشئ طلبًا جديدًا)');
        const n = { branch_id: d.branchId ?? r.branch_id, department: 'department' in d ? d.department : r.department, cost_center_id: 'costCenterId' in d ? d.costCenterId : r.cost_center_id,
          warehouse_id: 'warehouseId' in d ? d.warehouseId : r.warehouse_id, req_date: d.reqDate ?? r.req_date, needed_by: 'neededBy' in d ? d.neededBy : r.needed_by,
          priority: d.priority ?? r.priority, reason: 'reason' in d ? d.reason : r.reason, notes: 'notes' in d ? d.notes : r.notes };
        branchOk(ctx, n.branch_id); warehouseOk(ctx, n.warehouse_id, n.branch_id); ccOk(ctx, n.cost_center_id);
        db.prepare(`UPDATE pur_requisitions SET branch_id = ?, department = ?, cost_center_id = ?, warehouse_id = ?, req_date = ?, needed_by = ?, priority = ?, reason = ?, notes = ?,
          updated_by = ?, updated_at = ${stamp} WHERE id = ?`).run(n.branch_id, n.department, n.cost_center_id, n.warehouse_id, n.req_date, n.needed_by, n.priority, n.reason, n.notes, ctx.user.id, id);
        if (d.lines) reqWriteLines(ctx, id, n.branch_id, d.lines);
        audit.fromCtx(ctx, { action: 'purchasing.requisition_updated', source: 'purchasing', entityType: 'pur_requisition', entityId: id, details: { fields: Object.keys(d) } });
        return id;
      });
    },
    submit(ctx, id) {
      need(ctx, 'purchasing_requisitions.submit');
      return inTransaction(db, () => {
        const r = reqVisible(ctx, id);
        if (r.status !== 'draft') fail(409, 'NOT_DRAFT', 'الطلب ليس مسودة');
        const num = C.issueNumber(ctx, 'pur_requisition', r.branch_id, r.req_date, id);
        const auto = C.settings().requisition_approval === 0;
        if (auto) db.prepare('UPDATE pur_requisition_lines SET approved_qty = qty WHERE req_id = ?').run(id);
        db.prepare(`UPDATE pur_requisitions SET status = ?, number = ?, series_id = ?, fiscal_year_id = ?, submitted_by = ?, submitted_at = ${stamp}${auto ? `, decided_by = ?, decided_at = ${stamp}` : ''} WHERE id = ?`)
          .run(auto ? 'approved' : 'submitted', num.number, num.seriesId, num.fiscalYearId, ctx.user.id, ...(auto ? [ctx.user.id] : []), id);
        audit.fromCtx(ctx, { action: auto ? 'purchasing.requisition_auto_approved' : 'purchasing.requisition_submitted', source: 'purchasing', entityType: 'pur_requisition', entityId: id, details: { number: num.number } });
        return id;
      });
    },
    review(ctx, id) {
      need(ctx, 'purchasing_requisitions.approve');
      return inTransaction(db, () => {
        const r = reqVisible(ctx, id);
        if (r.status !== 'submitted') fail(409, 'INVALID_STATUS', 'الطلب ليس مقدّمًا');
        db.prepare(`UPDATE pur_requisitions SET status = 'under_review', reviewed_by = ?, reviewed_at = ${stamp} WHERE id = ?`).run(ctx.user.id, id);
        audit.fromCtx(ctx, { action: 'purchasing.requisition_under_review', source: 'purchasing', entityType: 'pur_requisition', entityId: id, details: { number: r.number } });
        return id;
      });
    },
    approve(ctx, id, body = {}) {
      need(ctx, 'purchasing_requisitions.approve');
      return inTransaction(db, () => {
        const r = reqVisible(ctx, id);
        if (!['submitted', 'under_review'].includes(r.status)) fail(409, 'INVALID_STATUS', 'الطلب ليس بانتظار الاعتماد');
        approverCheck(ctx, r);
        const given = new Map((Array.isArray(body.lines) ? body.lines : []).map((l) => [l.lineId, l.approvedQty]));
        const changes = [];
        for (const l of db.prepare('SELECT * FROM pur_requisition_lines WHERE req_id = ? ORDER BY line_no').all(id)) {
          const q = given.has(l.id) ? atLine(l.line_no, () => C.dec(given.get(l.id), 'quantity', 'approvedQty')) : l.qty;
          if (D.gt(q, l.qty)) fail(409, 'APPROVED_EXCEEDS_REQUESTED', 'الكمية المعتمدة أكبر من المطلوبة', { line: l.line_no });
          if (!D.eq(q, l.qty)) changes.push({ line: l.line_no, requested: l.qty, approved: q });
          db.prepare('UPDATE pur_requisition_lines SET approved_qty = ? WHERE id = ?').run(q, l.id);
        }
        db.prepare(`UPDATE pur_requisitions SET status = 'approved', decided_by = ?, decided_at = ${stamp} WHERE id = ?`).run(ctx.user.id, id);
        audit.fromCtx(ctx, { action: 'purchasing.requisition_approved', source: 'purchasing', entityType: 'pur_requisition', entityId: id, details: { number: r.number, changes } });
        return id;
      });
    },
    reject(ctx, id, body = {}) {
      need(ctx, 'purchasing_requisitions.reject');
      const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).done();
      return inTransaction(db, () => {
        const r = reqVisible(ctx, id);
        if (!['submitted', 'under_review'].includes(r.status)) fail(409, 'INVALID_STATUS', 'الطلب ليس بانتظار الاعتماد');
        db.prepare(`UPDATE pur_requisitions SET status = 'rejected', status_reason = ?, decided_by = ?, decided_at = ${stamp} WHERE id = ?`).run(d.reason, ctx.user.id, id);
        audit.fromCtx(ctx, { action: 'purchasing.requisition_rejected', source: 'purchasing', entityType: 'pur_requisition', entityId: id, details: { number: r.number, reason: d.reason } });
        return id;
      });
    },
    cancel(ctx, id, body = {}) {
      need(ctx, 'purchasing_requisitions.cancel');
      const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).done();
      return inTransaction(db, () => {
        const r = reqVisible(ctx, id);
        if (!['draft', 'submitted', 'under_review'].includes(r.status)) fail(409, 'INVALID_STATUS', 'لا يُلغى الطلب في حالته الحالية (المعتمد يُغلق)');
        db.prepare(`UPDATE pur_requisitions SET status = 'cancelled', status_reason = ?, closed_by = ?, closed_at = ${stamp} WHERE id = ?`).run(d.reason, ctx.user.id, id);
        audit.fromCtx(ctx, { action: 'purchasing.requisition_cancelled', source: 'purchasing', entityType: 'pur_requisition', entityId: id, details: { number: r.number, reason: d.reason } });
        return id;
      });
    },
    close(ctx, id, body = {}) {
      need(ctx, 'purchasing_requisitions.cancel');
      const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).done();
      return inTransaction(db, () => {
        const r = reqVisible(ctx, id);
        if (r.status !== 'approved') fail(409, 'INVALID_STATUS', 'الإغلاق للطلب المعتمد فقط');
        db.prepare(`UPDATE pur_requisitions SET status = 'closed', status_reason = ?, closed_by = ?, closed_at = ${stamp} WHERE id = ?`).run(d.reason, ctx.user.id, id);
        audit.fromCtx(ctx, { action: 'purchasing.requisition_closed', source: 'purchasing', entityType: 'pur_requisition', entityId: id, details: { number: r.number, reason: d.reason } });
        return id;
      });
    },
    get(ctx, id) {
      const r = reqVisible(ctx, id);
      const lines = db.prepare('SELECT * FROM pur_requisition_lines WHERE req_id = ? ORDER BY line_no').all(id).map((l) => {
        const it = l.item_id ? C.itemRow(l.item_id) : null; const u = l.unit_id ? unitRow(l.unit_id) : null;
        const tr = reqLineTrack(l.id);
        const approvedBase = l.approved_qty == null ? null : C.baseQty(l.approved_qty, l.factor);
        return { id: l.id, lineNo: l.line_no, itemId: l.item_id, itemCode: it ? it.code : null, itemNameAr: it ? it.name_ar : null, itemNameEn: it ? it.name_en : null,
          description: l.description, unitId: l.unit_id, unitCode: u ? u.code : null, factor: l.factor, qty: l.qty, baseQty: l.base_qty, approvedQty: l.approved_qty,
          spec: l.spec, warehouseId: l.warehouse_id, costCenterId: l.cost_center_id, notes: l.notes, orderedBase: tr.ordered, receivedBase: tr.received,
          remainingBase: approvedBase == null ? null : D.canonical(D.max(D.sub(approvedBase, tr.ordered), '0')) };
      });
      return { id: r.id, number: r.number, status: r.status, branch: brief('branches', r.branch_id), branchId: r.branch_id, department: r.department, costCenterId: r.cost_center_id,
        warehouseId: r.warehouse_id, warehouse: brief('inv_warehouses', r.warehouse_id), reqDate: r.req_date, neededBy: r.needed_by, priority: r.priority, reason: r.reason, notes: r.notes,
        statusReason: r.status_reason, createdBy: userName(r.created_by), submittedBy: userName(r.submitted_by), decidedBy: userName(r.decided_by), decidedAt: r.decided_at,
        late: !!(r.needed_by && r.needed_by < C.today() && ['submitted', 'under_review', 'approved'].includes(r.status)), lines };
    },
    list(ctx, q = {}) {
      const w = []; const p = [];
      const bf = ctx.access.sqlFilter('r.branch_id', q.branchId); w.push(bf.sql); p.push(...bf.params);
      if (q.status) { w.push('r.status = ?'); p.push(String(q.status)); }
      if (C.DATE_RE.test(q.from || '')) { w.push('r.req_date >= ?'); p.push(q.from); }
      if (C.DATE_RE.test(q.to || '')) { w.push('r.req_date <= ?'); p.push(q.to); }
      if (q.q) { w.push("(r.number LIKE ? ESCAPE '\\' OR r.department LIKE ? ESCAPE '\\')"); const s = '%' + String(q.q).slice(0, 60).replace(/[\\%_]/g, '\\$&') + '%'; p.push(s, s); }
      const limit = Math.min(Number.parseInt(q.limit, 10) || 100, 500); const offset = Math.max(Number.parseInt(q.offset, 10) || 0, 0);
      const total = db.prepare(`SELECT count(*) c FROM pur_requisitions r WHERE ${w.join(' AND ')}`).get(...p).c;
      const rows = db.prepare(`SELECT r.*, b.code branch_code, (SELECT count(*) FROM pur_requisition_lines l WHERE l.req_id = r.id) lines FROM pur_requisitions r JOIN branches b ON b.id = r.branch_id
        WHERE ${w.join(' AND ')} ORDER BY r.req_date DESC, r.id DESC LIMIT ? OFFSET ?`).all(...p, limit, offset);
      return { total, limit, offset, items: rows.map((r) => ({ id: r.id, number: r.number, status: r.status, branchCode: r.branch_code, reqDate: r.req_date, neededBy: r.needed_by,
        priority: r.priority, department: r.department, lines: r.lines, late: !!(r.needed_by && r.needed_by < C.today() && ['submitted', 'under_review', 'approved'].includes(r.status)) })) };
    },
    track: reqLineTrack,
  };

  // ════════════════ طلبات عروض الأسعار ════════════════
  const rfqRow = (id) => db.prepare('SELECT * FROM pur_rfqs WHERE id = ?').get(id);
  function rfqVisible(ctx, id) { const r = rfqRow(id); if (!r || !ctx.access.branchAllowed(r.branch_id)) fail(404, 'NOT_FOUND', 'غير موجود'); return r; }
  function rfqWriteLines(ctx, id, lines, reqId) {
    db.prepare('DELETE FROM pur_rfq_lines WHERE rfq_id = ?').run(id);
    const ins = db.prepare('INSERT INTO pur_rfq_lines (rfq_id, line_no, item_id, description, unit_id, factor, qty, base_qty, requisition_line_id, spec) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    lines.forEach((l, i) => {
      const q = qtyLine(l, i + 1);
      const x = atLine(i + 1, () => validator(l).id('requisitionLineId').str('spec', { max: 500, multiline: true }).done());
      if (x.requisitionLineId != null) {
        const rl = db.prepare('SELECT l.*, r.status, r.id rid FROM pur_requisition_lines l JOIN pur_requisitions r ON r.id = l.req_id WHERE l.id = ?').get(x.requisitionLineId);
        if (!rl || rl.status !== 'approved' || (reqId && rl.rid !== reqId)) throw bad('requisitionLineId', 'NOT_APPROVED', { line: i + 1 });
      }
      ins.run(id, i + 1, q.itemId, q.description, q.unitId, q.factor, q.qty, q.baseQty, x.requisitionLineId ?? null, x.spec ?? null);
    });
  }
  function rfqSuppliers(ctx, id, ids, branchId) {
    for (const sid of ids) {
      const s = C.assertSupplier(ctx, sid, branchId);
      db.prepare('INSERT OR IGNORE INTO pur_quotes (rfq_id, supplier_id, currency_id, payment_term_id) VALUES (?, ?, ?, ?)').run(id, s.id, s.currency_id, s.payment_term_id);
    }
  }
  /** تقييم عرض: لكل سطر سعر الوحدة الأساسية قبل/بعد الخصم وبعد الضريبة، والإجمالي بعملة العرض والعملة الأساسية. */
  function quoteEval(q, rfqLines) {
    const c = C.cur(q.currency_id); const code = c.code;
    const lines = db.prepare('SELECT * FROM pur_quote_lines WHERE quote_id = ?').all(q.id);
    const byLine = new Map(lines.map((l) => [l.rfq_line_id, l]));
    let total = '0'; let totalBase = '0'; let complete = true; let maxLead = q.delivery_days ?? null;
    const out = rfqLines.map((rl) => {
      const l = byLine.get(rl.id);
      if (!l) { complete = false; return { rfqLineId: rl.id, quoted: false }; }
      const t = C.taxCode(l.tax_code_id);
      const calc = C.computeLine({ qty: l.qty, unitPrice: l.unit_price, discountPct: l.discount_pct, taxRate: t.rate }, code, 0);
      const bq = C.baseQty(l.qty, l.factor);
      const perBase = (x) => (D.isZero(bq) ? '0' : D.canonical(D.toStorage(D.div(x, bq).toDecimalPlaces(10), 'unit_price')));
      const cost = t.recoverable === 1 ? calc.net : calc.total;   // الضريبة القابلة للاسترداد لا تدخل التكلفة المقارنة
      const costBase = C.toBase(cost, q.rate);
      total = D.canonical(D.add(total, calc.total)); totalBase = D.canonical(D.add(totalBase, costBase));
      if (!D.eq(bq, rl.base_qty)) complete = false;
      if (l.lead_days != null) maxLead = Math.max(maxLead ?? 0, l.lead_days);
      return { rfqLineId: rl.id, quoted: true, lineId: l.id, qty: l.qty, unitId: l.unit_id, factor: l.factor, baseQty: bq, unitPrice: l.unit_price, discountPct: l.discount_pct, taxRate: t.rate,
        taxRecoverable: t.recoverable === 1, gross: calc.gross, net: calc.net, tax: calc.tax, total: calc.total, unitPriceBase: perBase(D.div(calc.gross, '1')),
        netPerBaseUnit: perBase(calc.net), costPerBaseUnitBase: perBase(costBase), costBase, leadDays: l.lead_days, fullQty: D.eq(bq, rl.base_qty) };
    });
    return { lines: out, total, totalBase, complete, currency: code, rate: q.rate, leadDays: maxLead };
  }
  const rfq = {
    create(ctx, body) {
      need(ctx, 'purchasing_rfq.create');
      const d = validator(body).id('branchId', { required: true }).str('rfqDate', { required: true, pattern: C.DATE_RE }).str('respondBy', { pattern: C.DATE_RE }).id('requisitionId')
        .str('deliveryTerms', { max: 300 }).id('paymentTermId').str('notes', { max: 1000, multiline: true }).ids('supplierIds', { max: 50 }).done();
      return inTransaction(db, () => {
        branchOk(ctx, d.branchId);
        if (d.paymentTermId != null) services.paymentTerms.assertUsable(d.paymentTermId, ctx);
        let lines = body.lines;
        if (d.requisitionId != null) {
          const r = reqVisible(ctx, d.requisitionId);
          if (r.status !== 'approved') fail(409, 'REQUISITION_NOT_APPROVED', 'طلب الشراء غير معتمد');
          if (lines == null) {
            lines = requisitions.get(ctx, r.id).lines.filter((l) => l.remainingBase && D.gt(l.remainingBase, '0'))
              .map((l) => ({ itemId: l.itemId, description: l.description, unitId: l.unitId, qty: D.canonical(D.toStorage(D.div(l.remainingBase, l.factor), 'quantity')), requisitionLineId: l.id, spec: l.spec }));
            if (!lines.length) fail(409, 'NOTHING_REMAINING', 'لا كميات متبقية في طلب الشراء');
          }
        }
        linesArr(lines);
        const id = Number(db.prepare('INSERT INTO pur_rfqs (branch_id, rfq_date, respond_by, requisition_id, delivery_terms, payment_term_id, notes, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(d.branchId, d.rfqDate, d.respondBy ?? null, d.requisitionId ?? null, d.deliveryTerms ?? null, d.paymentTermId ?? null, d.notes ?? null, ctx.user.id).lastInsertRowid);
        rfqWriteLines(ctx, id, lines, d.requisitionId);
        rfqSuppliers(ctx, id, d.supplierIds || [], d.branchId);
        audit.fromCtx(ctx, { action: 'purchasing.rfq_created', source: 'purchasing', entityType: 'pur_rfq', entityId: id, details: { suppliers: (d.supplierIds || []).length, lines: lines.length } });
        return id;
      });
    },
    update(ctx, id, body) {
      need(ctx, 'purchasing_rfq.edit');
      const d = validator(body, { partial: true }).str('rfqDate', { pattern: C.DATE_RE }).str('respondBy', { pattern: C.DATE_RE }).str('deliveryTerms', { max: 300 }).id('paymentTermId')
        .str('notes', { max: 1000, multiline: true }).ids('supplierIds', { max: 50 }).done();
      return inTransaction(db, () => {
        const r = rfqVisible(ctx, id);
        if (!['draft', 'sent'].includes(r.status)) fail(409, 'INVALID_STATUS', 'طلب العرض مُرسى أو مغلق');
        if (r.status === 'draft') {
          db.prepare(`UPDATE pur_rfqs SET rfq_date = ?, respond_by = ?, delivery_terms = ?, payment_term_id = ?, notes = ?, updated_at = ${stamp} WHERE id = ?`)
            .run(d.rfqDate ?? r.rfq_date, 'respondBy' in d ? d.respondBy : r.respond_by, 'deliveryTerms' in d ? d.deliveryTerms : r.delivery_terms,
              'paymentTermId' in d ? d.paymentTermId : r.payment_term_id, 'notes' in d ? d.notes : r.notes, id);
          if (body.lines !== undefined) rfqWriteLines(ctx, id, linesArr(body.lines), r.requisition_id);
        } else if (body.lines !== undefined) fail(409, 'INVALID_STATUS', 'سطور طلب العرض ثابتة بعد الإرسال');
        if (d.supplierIds) rfqSuppliers(ctx, id, d.supplierIds, r.branch_id);
        audit.fromCtx(ctx, { action: 'purchasing.rfq_updated', source: 'purchasing', entityType: 'pur_rfq', entityId: id, details: { fields: Object.keys(d) } });
        return id;
      });
    },
    send(ctx, id) {
      need(ctx, 'purchasing_rfq.edit');
      return inTransaction(db, () => {
        const r = rfqVisible(ctx, id);
        if (r.status !== 'draft') fail(409, 'NOT_DRAFT', 'طلب العرض ليس مسودة');
        if (!db.prepare('SELECT 1 FROM pur_quotes WHERE rfq_id = ?').get(id)) fail(409, 'NO_SUPPLIERS', 'أضف موردًا واحدًا على الأقل');
        const num = C.issueNumber(ctx, 'pur_rfq', r.branch_id, r.rfq_date, id);
        db.prepare(`UPDATE pur_rfqs SET status = 'sent', number = ?, series_id = ?, fiscal_year_id = ?, updated_at = ${stamp} WHERE id = ?`).run(num.number, num.seriesId, num.fiscalYearId, id);
        audit.fromCtx(ctx, { action: 'purchasing.rfq_sent', source: 'purchasing', entityType: 'pur_rfq', entityId: id, details: { number: num.number } });
        return id;
      });
    },
    /** تسجيل عرض مورد يدويًا (لا اتصال خارجي): الحالة، المرجع، الصلاحية، العملة والسعر، شروط التوريد والسداد والجودة، والسطور. */
    saveQuote(ctx, id, supplierId, body) {
      need(ctx, 'purchasing_rfq.edit');
      const d = validator(body).oneOf('status', ['received', 'declined', 'invited'], { required: true }).str('quoteRef', { max: 60 }).str('quoteDate', { pattern: C.DATE_RE })
        .str('validUntil', { pattern: C.DATE_RE }).id('currencyId').int('deliveryDays', { min: 0, max: 3650 }).id('paymentTermId').str('deliveryTerms', { max: 300 })
        .str('qualityNotes', { max: 500, multiline: true }).str('notes', { max: 1000, multiline: true }).done();
      return inTransaction(db, () => {
        const r = rfqVisible(ctx, id);
        if (r.status !== 'sent') fail(409, 'INVALID_STATUS', 'العروض تُسجل لطلب عرض مُرسل فقط');
        const q = db.prepare('SELECT * FROM pur_quotes WHERE rfq_id = ? AND supplier_id = ?').get(id, supplierId);
        if (!q) fail(404, 'NOT_FOUND', 'المورد غير مدعو لهذا الطلب');
        const currencyId = d.currencyId ?? q.currency_id;
        const qd = d.quoteDate || r.rfq_date;
        const rate = C.rateFor(ctx, currencyId, qd, body);
        if (d.paymentTermId != null) services.paymentTerms.assertUsable(d.paymentTermId, ctx);
        db.prepare(`UPDATE pur_quotes SET status = ?, quote_ref = ?, quote_date = ?, valid_until = ?, currency_id = ?, rate = ?, delivery_days = ?, payment_term_id = ?, delivery_terms = ?,
          quality_notes = ?, notes = ?, updated_at = ${stamp} WHERE id = ?`).run(d.status, d.quoteRef ?? null, d.quoteDate ?? null, d.validUntil ?? null, currencyId, rate.rate,
          d.deliveryDays ?? null, d.paymentTermId ?? q.payment_term_id, d.deliveryTerms ?? null, d.qualityNotes ?? null, d.notes ?? null, q.id);
        db.prepare('DELETE FROM pur_quote_lines WHERE quote_id = ?').run(q.id);
        if (d.status === 'received') {
          const rls = new Map(db.prepare('SELECT * FROM pur_rfq_lines WHERE rfq_id = ?').all(id).map((l) => [l.id, l]));
          const ins = db.prepare('INSERT INTO pur_quote_lines (quote_id, rfq_line_id, unit_id, factor, qty, unit_price, discount_pct, tax_code_id, lead_days, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
          linesArr(body.lines).forEach((l, i) => atLine(i + 1, () => {
            const x = validator(l).id('rfqLineId', { required: true }).id('unitId').id('taxCodeId').int('leadDays', { min: 0, max: 3650 }).str('notes', { max: 300 }).done();
            const rl = rls.get(x.rfqLineId); if (!rl) throw bad('rfqLineId', 'NOT_IN_RFQ');
            const it = rl.item_id ? C.itemRow(rl.item_id) : null;
            const unitId = x.unitId ?? rl.unit_id; const factor = it ? C.factorOf(it, unitId, i + 1) : '1';
            const qty = l.qty == null ? D.canonical(D.toStorage(D.div(rl.base_qty, factor), 'quantity')) : C.dec(l.qty, 'quantity', 'qty', { positive: true });
            const disc = l.discountPct == null ? '0' : C.dec(l.discountPct, 'rate', 'discountPct');
            if (D.gt(disc, '100')) throw bad('discountPct', 'OUT_OF_RANGE');
            C.taxCode(x.taxCodeId);
            ins.run(q.id, rl.id, unitId, factor, qty, C.dec(l.unitPrice, 'unit_price', 'unitPrice'), disc, x.taxCodeId ?? null, x.leadDays ?? null, x.notes ?? null);
          }));
        }
        audit.fromCtx(ctx, { action: 'purchasing.quote_recorded', source: 'purchasing', entityType: 'pur_rfq', entityId: id, details: { supplierId, status: d.status, rate: rate.rate, rateSource: rate.rateSource } });
        return id;
      });
    },
    /** المقارنة: كل العروض المستلمة لكل سطر، بالوحدة الأساسية وبالعملة الأساسية، مع الشروط والصلاحية ومدة التوريد، والأقل سعرًا. */
    compare(ctx, id) {
      const r = rfqVisible(ctx, id);
      const rls = db.prepare('SELECT * FROM pur_rfq_lines WHERE rfq_id = ? ORDER BY line_no').all(id);
      const quotes = db.prepare('SELECT q.*, s.code supplier_code, s.name_ar, s.name_en FROM pur_quotes q JOIN pur_suppliers s ON s.id = q.supplier_id WHERE q.rfq_id = ? ORDER BY s.code').all(id);
      const today = C.today();
      const evals = quotes.map((q) => ({ q, e: q.status === 'received' ? quoteEval(q, rls) : null }));
      const complete = evals.filter((x) => x.e && x.e.complete);
      const lowest = complete.length ? complete.reduce((a, b) => (D.lt(b.e.totalBase, a.e.totalBase) ? b : a)) : null;
      const lowestPerLine = rls.map((rl, i) => {
        const cands = evals.filter((x) => x.e && x.e.lines[i].quoted);
        return cands.length ? cands.reduce((a, b) => (D.lt(b.e.lines[i].costPerBaseUnitBase, a.e.lines[i].costPerBaseUnitBase) ? b : a)).q.id : null;
      });
      return {
        rfq: { id: r.id, number: r.number, status: r.status, awardedQuoteId: r.awarded_quote_id, awardReason: r.award_reason, awardedLowest: r.awarded_lowest === 1 },
        baseCurrency: C.base().code,
        lines: rls.map((l, i) => { const it = l.item_id ? C.itemRow(l.item_id) : null; return { id: l.id, lineNo: l.line_no, itemCode: it ? it.code : null, itemNameAr: it ? it.name_ar : null, itemNameEn: it ? it.name_en : null, description: l.description, qty: l.qty, baseQty: l.base_qty, lowestQuoteId: lowestPerLine[i] }; }),
        quotes: evals.map(({ q, e }) => ({ id: q.id, supplierId: q.supplier_id, supplierCode: q.supplier_code, supplierNameAr: q.name_ar, supplierNameEn: q.name_en, status: q.status,
          quoteRef: q.quote_ref, quoteDate: q.quote_date, validUntil: q.valid_until, expired: !!(q.valid_until && q.valid_until < today), currency: (C.cur(q.currency_id) || {}).code, rate: q.rate,
          deliveryDays: q.delivery_days, paymentTerm: brief('payment_terms', q.payment_term_id), deliveryTerms: q.delivery_terms, qualityNotes: q.quality_notes, notes: q.notes,
          ...(e ? { total: e.total, totalBase: e.totalBase, complete: e.complete, leadDays: e.leadDays, lines: e.lines } : {}), lowest: !!(lowest && lowest.q.id === q.id) })),
        lowestQuoteId: lowest ? lowest.q.id : null,
      };
    },
    award(ctx, id, body = {}) {
      need(ctx, 'purchasing_rfq.award');
      const d = validator(body).id('quoteId', { required: true }).str('reason', { min: 3, max: 500, multiline: true }).done();
      return inTransaction(db, () => {
        const r = rfqVisible(ctx, id);
        if (r.status !== 'sent') fail(409, 'INVALID_STATUS', 'الترسية لطلب عرض مُرسل فقط');
        const cmp = rfq.compare(ctx, id);
        const q = cmp.quotes.find((x) => x.id === d.quoteId);
        if (!q || q.status !== 'received') fail(409, 'QUOTE_NOT_RECEIVED', 'العرض غير مستلم');
        if (!q.complete) fail(409, 'QUOTE_INCOMPLETE', 'العرض لا يغطي كل السطور بكمياتها');
        const lowest = cmp.lowestQuoteId === q.id;
        if (!lowest || q.expired) {
          need(ctx, 'purchasing_rfq.award_override');
          if (!d.reason) fail(409, 'AWARD_REASON_REQUIRED', 'سبب اختيار عرض غير الأقل سعرًا أو منتهي الصلاحية إلزامي');
        }
        db.prepare(`UPDATE pur_rfqs SET status = 'awarded', awarded_quote_id = ?, award_reason = ?, awarded_lowest = ?, awarded_by = ?, awarded_at = ${stamp}, updated_at = ${stamp} WHERE id = ?`)
          .run(q.id, d.reason ?? null, lowest ? 1 : 0, ctx.user.id, id);
        audit.fromCtx(ctx, { action: 'purchasing.rfq_awarded', source: 'purchasing', entityType: 'pur_rfq', entityId: id, details: { number: r.number, quoteId: q.id, supplier: q.supplierCode,
          lowest, expired: q.expired, reason: d.reason ?? null, totalBase: q.totalBase, lowestTotalBase: (cmp.quotes.find((x) => x.id === cmp.lowestQuoteId) || {}).totalBase || null } });
        return id;
      });
    },
    cancel(ctx, id, body = {}) {
      need(ctx, 'purchasing_rfq.edit');
      const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).done();
      return inTransaction(db, () => {
        const r = rfqVisible(ctx, id);
        if (!['draft', 'sent'].includes(r.status)) fail(409, 'INVALID_STATUS', 'لا يُلغى طلب عرض مُرسى');
        db.prepare(`UPDATE pur_rfqs SET status = 'cancelled', status_reason = ?, updated_at = ${stamp} WHERE id = ?`).run(d.reason, id);
        audit.fromCtx(ctx, { action: 'purchasing.rfq_cancelled', source: 'purchasing', entityType: 'pur_rfq', entityId: id, details: { reason: d.reason } });
        return id;
      });
    },
    /** تحويل العرض المُرسى إلى أمر شراء (مسودة) بنفس السطور والأسعار والخصومات والضرائب والعملة والشروط — دون إعادة إدخال. */
    toOrder(ctx, id, body = {}) {
      need(ctx, 'purchasing_orders.create');
      const d = validator(body).id('warehouseId').str('orderDate', { pattern: C.DATE_RE }).str('expectedDate', { pattern: C.DATE_RE }).done();
      return inTransaction(db, () => {
        const r = rfqVisible(ctx, id);
        if (r.status !== 'awarded') fail(409, 'INVALID_STATUS', 'لم تتم الترسية بعد');
        if (db.prepare("SELECT 1 FROM pur_orders WHERE rfq_id = ? AND status <> 'cancelled'").get(id)) fail(409, 'ALREADY_ORDERED', 'تم تحويل العرض إلى أمر شراء من قبل');
        const q = db.prepare('SELECT * FROM pur_quotes WHERE id = ?').get(r.awarded_quote_id);
        const rls = new Map(db.prepare('SELECT * FROM pur_rfq_lines WHERE rfq_id = ?').all(id).map((l) => [l.id, l]));
        const qls = db.prepare('SELECT * FROM pur_quote_lines WHERE quote_id = ? ORDER BY rfq_line_id').all(q.id);
        const orderDate = d.orderDate || C.today();
        const oid = orders.create(ctx, {
          supplierId: q.supplier_id, branchId: r.branch_id, warehouseId: d.warehouseId ?? null, orderDate, expectedDate: d.expectedDate ?? (q.delivery_days != null ? C.addDays(orderDate, q.delivery_days) : null),
          currencyId: q.currency_id,
          paymentTermId: q.payment_term_id, deliveryTerms: q.delivery_terms || r.delivery_terms, source: 'rfq', rfqId: id, quoteId: q.id, requisitionId: r.requisition_id,
          lines: qls.map((l) => { const rl = rls.get(l.rfq_line_id); const it = rl.item_id ? C.itemRow(rl.item_id) : null; return {
            lineKind: it && it.is_stock === 1 ? 'item' : 'service', itemId: rl.item_id, description: rl.description, unitId: l.unit_id, qty: l.qty, unitPrice: l.unit_price,
            discountPct: l.discount_pct, taxCodeId: l.tax_code_id, requisitionLineId: rl.requisition_line_id, quoteLineId: l.id }; }),
        }, { fromRfq: true });
        audit.fromCtx(ctx, { action: 'purchasing.rfq_converted', source: 'purchasing', entityType: 'pur_rfq', entityId: id, details: { orderId: oid } });
        return oid;
      });
    },
    get(ctx, id) {
      const r = rfqVisible(ctx, id);
      const lines = db.prepare('SELECT * FROM pur_rfq_lines WHERE rfq_id = ? ORDER BY line_no').all(id).map((l) => { const it = l.item_id ? C.itemRow(l.item_id) : null; const u = l.unit_id ? unitRow(l.unit_id) : null; return {
        id: l.id, lineNo: l.line_no, itemId: l.item_id, itemCode: it ? it.code : null, itemNameAr: it ? it.name_ar : null, itemNameEn: it ? it.name_en : null, description: l.description,
        unitId: l.unit_id, unitCode: u ? u.code : null, factor: l.factor, qty: l.qty, baseQty: l.base_qty, requisitionLineId: l.requisition_line_id, spec: l.spec }; });
      const order = db.prepare("SELECT id, number, status FROM pur_orders WHERE rfq_id = ? AND status <> 'cancelled'").get(id) || null;
      return { id: r.id, number: r.number, status: r.status, branchId: r.branch_id, branch: brief('branches', r.branch_id), rfqDate: r.rfq_date, respondBy: r.respond_by, requisitionId: r.requisition_id,
        deliveryTerms: r.delivery_terms, paymentTermId: r.payment_term_id, notes: r.notes, statusReason: r.status_reason, awardedQuoteId: r.awarded_quote_id, awardReason: r.award_reason,
        awardedBy: userName(r.awarded_by), awardedAt: r.awarded_at, lines, order, comparison: rfq.compare(ctx, id) };
    },
    list(ctx, q = {}) {
      const w = []; const p = [];
      const bf = ctx.access.sqlFilter('r.branch_id', q.branchId); w.push(bf.sql); p.push(...bf.params);
      if (q.status) { w.push('r.status = ?'); p.push(String(q.status)); }
      const rows = db.prepare(`SELECT r.*, b.code branch_code, (SELECT count(*) FROM pur_quotes x WHERE x.rfq_id = r.id) suppliers, (SELECT count(*) FROM pur_quotes x WHERE x.rfq_id = r.id AND x.status = 'received') received
        FROM pur_rfqs r JOIN branches b ON b.id = r.branch_id WHERE ${w.join(' AND ')} ORDER BY r.rfq_date DESC, r.id DESC LIMIT 500`).all(...p);
      return { items: rows.map((r) => ({ id: r.id, number: r.number, status: r.status, branchCode: r.branch_code, rfqDate: r.rfq_date, respondBy: r.respond_by, suppliers: r.suppliers, received: r.received })) };
    },
  };

  // ════════════════ أوامر الشراء ════════════════
  const orderRow = (id) => db.prepare('SELECT * FROM pur_orders WHERE id = ?').get(id);
  function orderVisible(ctx, id) {
    const o = orderRow(id);
    if (!o || !ctx.access.branchAllowed(o.branch_id) || !C.supplierVisible(ctx, C.supplierRow(o.supplier_id))) fail(404, 'NOT_FOUND', 'غير موجود');
    return o;
  }
  /** المستلم الصافي لسطر أمر (الاستلامات المرحّلة − المرتجعات المرحّلة)، والمقبول والمرفوض والمفوتر — بوحدة الأساس. */
  function orderLineTrack(lineId) {
    const r = db.prepare(`SELECT dec_sum(rl.base_qty) q FROM pur_receipt_lines rl JOIN pur_receipts r ON r.id = rl.receipt_id WHERE rl.order_line_id = ? AND r.status = 'posted'`).get(lineId);
    const rej = db.prepare(`SELECT rl.qty_rejected, rl.factor FROM pur_receipt_lines rl JOIN pur_receipts r ON r.id = rl.receipt_id WHERE rl.order_line_id = ? AND r.status = 'posted'`).all(lineId)
      .reduce((a, x) => D.add(a, D.mul(x.qty_rejected, x.factor)), '0');
    const ret = db.prepare(`SELECT dec_sum(x.base_qty) q FROM pur_return_lines x JOIN pur_returns t ON t.id = x.return_id JOIN pur_receipt_lines rl ON rl.id = x.receipt_line_id
      WHERE rl.order_line_id = ? AND t.status = 'posted'`).get(lineId).q || '0';
    const inv = db.prepare(`SELECT dec_sum(CASE WHEN i.kind = 'credit_note' THEN '-' || il.base_qty ELSE il.base_qty END) q FROM pur_invoice_lines il JOIN pur_invoices i ON i.id = il.invoice_id
      WHERE il.order_line_id = ? AND i.status = 'posted' AND il.line_kind IN ('item', 'service') AND il.base_qty <> '0'`).get(lineId).q || '0';
    return { received: D.canonical(D.sub(r.q || '0', ret)), returned: ret, rejected: D.canonical(rej), invoiced: D.canonical(inv) };
  }
  function orderTotals(id) {
    const ls = db.prepare('SELECT gross, discount, net, tax, total FROM pur_order_lines WHERE order_id = ?').all(id);
    db.prepare('UPDATE pur_orders SET gross = ?, discount = ?, net = ?, tax = ?, total = ? WHERE id = ?').run(C.sumOf(ls, 'gross'), C.sumOf(ls, 'discount'), C.sumOf(ls, 'net'), C.sumOf(ls, 'tax'), C.sumOf(ls, 'total'), id);
  }
  function orderWriteLines(ctx, o, lines) {
    const code = C.cur(o.currency_id).code;
    const prev = new Map(db.prepare('SELECT * FROM pur_order_lines WHERE order_id = ?').all(o.id).map((l) => [l.line_no, l]));
    const keep = new Map();
    for (const [no, l] of prev) { const tr = orderLineTrack(l.id); if (!D.isZero(tr.received) || !D.isZero(tr.invoiced)) keep.set(no, { l, tr }); }
    const rows = lines.map((l, i) => atLine(i + 1, () => {
      const kind = l.lineKind === 'service' ? 'service' : 'item';
      const q = qtyLine(l, i + 1, { requireItem: kind === 'item', stockKind: kind });
      const x = validator(l).id('taxCodeId').id('accountId').id('costCenterId').id('requisitionLineId').id('quoteLineId').str('expectedDate', { pattern: C.DATE_RE }).str('notes', { max: 300 }).done();
      const price = C.dec(l.unitPrice, 'unit_price', 'unitPrice');
      const disc = l.discountPct == null || l.discountPct === '' ? '0' : C.dec(l.discountPct, 'rate', 'discountPct');
      if (D.gt(disc, '100')) throw bad('discountPct', 'OUT_OF_RANGE');
      const t = C.taxCode(x.taxCodeId);
      const calc = C.computeLine({ qty: q.qty, unitPrice: price, discountPct: disc, taxRate: t.rate }, code, i + 1);
      if (x.accountId != null) services.accounts.assertPostable(x.accountId, ctx);
      ccOk(ctx, x.costCenterId);
      if (x.requisitionLineId != null) {
        const rl = db.prepare('SELECT l.*, r.status, r.branch_id FROM pur_requisition_lines l JOIN pur_requisitions r ON r.id = l.req_id WHERE l.id = ?').get(x.requisitionLineId);
        if (!rl || rl.status !== 'approved' || rl.branch_id !== o.branch_id) throw bad('requisitionLineId', 'NOT_APPROVED');
        if ((rl.item_id || null) !== q.itemId) throw bad('requisitionLineId', 'ITEM_MISMATCH');
        const approved = C.baseQty(rl.approved_qty || '0', rl.factor);
        const others = db.prepare(`SELECT dec_sum(ol.base_qty) q FROM pur_order_lines ol JOIN pur_orders o ON o.id = ol.order_id WHERE ol.requisition_line_id = ? AND o.status <> 'cancelled' AND o.id <> ?`).get(rl.id, o.id).q || '0';
        const thisOrder = lines.slice(0, i).filter((y) => y.requisitionLineId === rl.id).reduce((a, y, k) => D.add(a, C.baseQty(y.qty, q.factor, null, k)), '0');
        if (D.gt(D.add(D.add(others, thisOrder), q.baseQty), approved)) fail(409, 'REQUISITION_EXCEEDED', 'الكمية تتجاوز المتبقي المعتمد من طلب الشراء', { approved, ordered: others, requested: q.baseQty });
      }
      const k0 = keep.get(i + 1);
      if (k0) {
        if (k0.l.item_id !== q.itemId || k0.l.line_kind !== kind) fail(409, 'LINE_HAS_RECEIPTS', 'سطر عليه استلامات/فواتير: لا يتغير صنفه');
        if (D.lt(q.baseQty, k0.tr.received) || D.lt(q.baseQty, k0.tr.invoiced)) fail(409, 'QTY_BELOW_RECEIVED', 'الكمية أقل من المستلم/المفوتر', { received: k0.tr.received, invoiced: k0.tr.invoiced });
      }
      return { kind, q, x, price, disc, t, calc };
    }));
    for (const [no] of keep) if (no > rows.length) fail(409, 'LINE_HAS_RECEIPTS', 'لا يُحذف سطر عليه استلامات أو فواتير', { line: no });
    // التحديث في مكانه للحفاظ على معرفات السطور المرتبطة بالاستلامات
    const upd = db.prepare(`UPDATE pur_order_lines SET line_kind = ?, item_id = ?, description = ?, unit_id = ?, factor = ?, qty = ?, base_qty = ?, unit_price = ?, discount_pct = ?, discount = ?,
      tax_code_id = ?, tax_rate = ?, tax_recoverable = ?, gross = ?, net = ?, tax = ?, total = ?, account_id = ?, cost_center_id = ?, requisition_line_id = ?, quote_line_id = ?, expected_date = ?, notes = ? WHERE id = ?`);
    const ins = db.prepare(`INSERT INTO pur_order_lines (order_id, line_no, line_kind, item_id, description, unit_id, factor, qty, base_qty, unit_price, discount_pct, discount, tax_code_id, tax_rate,
      tax_recoverable, gross, net, tax, total, account_id, cost_center_id, requisition_line_id, quote_line_id, expected_date, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const [no, l] of prev) if (no > rows.length) db.prepare('DELETE FROM pur_order_lines WHERE id = ?').run(l.id);
    rows.forEach((r, i) => {
      const v = [r.kind, r.q.itemId, r.q.description, r.q.unitId, r.q.factor, r.q.qty, r.q.baseQty, r.price, r.disc, r.calc.discount, r.t.id, r.t.rate, r.t.recoverable,
        r.calc.gross, r.calc.net, r.calc.tax, r.calc.total, r.x.accountId ?? null, r.x.costCenterId ?? null, r.x.requisitionLineId ?? null, r.x.quoteLineId ?? null, r.x.expectedDate ?? null, r.x.notes ?? null];
      const p = prev.get(i + 1);
      if (p) upd.run(...v, p.id); else ins.run(o.id, i + 1, ...v);
    });
    orderTotals(o.id);
  }
  function orderParse(body, partial) {
    const d = validator(body, { partial }).id('supplierId', { required: !partial }).id('branchId', { required: !partial }).id('warehouseId').str('deliveryPlace', { max: 200 })
      .str('orderDate', { required: !partial, pattern: C.DATE_RE }).str('expectedDate', { pattern: C.DATE_RE }).id('currencyId').id('paymentTermId').str('deliveryTerms', { max: 300 })
      .oneOf('source', ['direct', 'requisition', 'rfq']).id('requisitionId').id('rfqId').id('quoteId').str('directReason', { min: 3, max: 500, multiline: true })
      .str('notes', { max: 1000, multiline: true }).done();
    if (!partial || body.lines !== undefined) d.lines = linesArr(body.lines);
    return d;
  }
  function paymentSnapshot(termId) { return termId ? JSON.stringify(services.paymentTerms.snapshot(termId)) : null; }
  /** تعرض المورد بالعملة الأساسية: رصيده الدائن + التزامات أوامره المفتوحة (المتبقي غير المستلم). */
  function exposure(supplierId, exceptOrderId = null) {
    const ap = db.prepare("SELECT dec_sum(credit) c, dec_sum(debit) d FROM pur_ap_entries WHERE supplier_id = ? AND ledger = 'ap'").get(supplierId);
    let open = '0';
    for (const o of db.prepare("SELECT * FROM pur_orders WHERE supplier_id = ? AND status IN ('approved', 'confirmed', 'partial') AND id IS NOT ?").all(supplierId, exceptOrderId)) {
      for (const l of db.prepare('SELECT * FROM pur_order_lines WHERE order_id = ?').all(o.id)) {
        const tr = orderLineTrack(l.id);
        const rem = D.max(D.sub(l.base_qty, D.max(tr.received, tr.invoiced)), '0');
        if (D.gt(rem, '0')) open = D.add(open, C.toBase(C.amt(D.div(D.mul(l.total, rem), l.base_qty), C.cur(o.currency_id).code), o.rate));
      }
    }
    return { ap: D.canonical(D.sub(ap.c || '0', ap.d || '0')), openOrders: D.canonical(open), total: D.canonical(D.add(D.sub(ap.c || '0', ap.d || '0'), open)) };
  }
  function approveOrder(ctx, o, body) {
    const s = C.supplierRow(o.supplier_id);
    if (s.credit_limit != null) {
      const ex = exposure(s.id, o.id);
      const after = D.add(ex.total, C.toBase(o.total, o.rate));
      if (D.gt(after, s.credit_limit)) {
        if (!ctx.access.can('purchasing.credit_override')) fail(409, 'CREDIT_LIMIT_EXCEEDED', 'الأمر يتجاوز الحد الائتماني للمورد', { limit: s.credit_limit, exposure: ex.total, after: D.canonical(after) });
        const reason = body && typeof body.creditReason === 'string' ? body.creditReason.trim() : '';
        if (reason.length < 3) fail(409, 'CREDIT_REASON_REQUIRED', 'تجاوز الحد الائتماني يتطلب سببًا', { limit: s.credit_limit, after: D.canonical(after) });
        db.prepare('UPDATE pur_orders SET credit_reason = ? WHERE id = ?').run(reason.slice(0, 500), o.id);
        audit.fromCtx(ctx, { action: 'purchasing.credit_limit_overridden', source: 'purchasing', entityType: 'pur_order', entityId: o.id, details: { supplier: s.code, limit: s.credit_limit, after: D.canonical(after), reason } });
      }
    }
    db.prepare(`UPDATE pur_orders SET status = 'approved', approved_by = ?, approved_at = ${stamp}, updated_at = ${stamp} WHERE id = ?`).run(ctx.user.id, o.id);
    refreshOrder(o.id);   // أمر معدَّل عليه استلامات سابقة يعود لحالته الفعلية (جزئي/مكتمل)
  }
  /** حالة الأمر بعد الاستلام/عكسه: مستلم بالكامل، جزئي، أو معتمد/مؤكد. */
  function refreshOrder(orderId) {
    const o = orderRow(orderId);
    if (!o || !['approved', 'confirmed', 'partial', 'received'].includes(o.status)) return;
    const ls = db.prepare('SELECT * FROM pur_order_lines WHERE order_id = ?').all(orderId).map((l) => ({ l, tr: orderLineTrack(l.id) }));
    const full = ls.every((x) => D.gte(x.tr.received, x.l.base_qty));
    const any = ls.some((x) => !D.isZero(x.tr.received));
    const next = full ? 'received' : any ? 'partial' : (o.confirmed_by ? 'confirmed' : 'approved');
    if (next !== o.status) db.prepare(`UPDATE pur_orders SET status = ?, updated_at = ${stamp} WHERE id = ?`).run(next, orderId);
  }
  const orders = {
    create(ctx, body, opts = {}) {
      need(ctx, 'purchasing_orders.create');
      const d = orderParse(body, false);
      return inTransaction(db, () => {
        branchOk(ctx, d.branchId);
        const s = C.assertSupplier(ctx, d.supplierId, d.branchId);
        warehouseOk(ctx, d.warehouseId, d.branchId);
        const currencyId = d.currencyId ?? s.currency_id;
        const rate = C.rateFor(ctx, currencyId, d.orderDate, body);
        void opts;
        const termId = d.paymentTermId ?? s.payment_term_id ?? null;
        if (termId) services.paymentTerms.assertUsable(termId, ctx);
        const source = d.source || (d.requisitionId ? 'requisition' : 'direct');
        if (source === 'direct' && C.settings().allow_direct_orders !== 1) fail(409, 'DIRECT_ORDERS_DISABLED', 'أوامر الشراء المباشرة غير مسموحة وفق الإعدادات');
        if (d.requisitionId != null) { const r = reqVisible(ctx, d.requisitionId); if (r.status !== 'approved') fail(409, 'REQUISITION_NOT_APPROVED', 'طلب الشراء غير معتمد'); }
        let lines = d.lines;
        if (source === 'requisition' && body.lines == null) lines = [];
        const id = Number(db.prepare(`INSERT INTO pur_orders (branch_id, supplier_id, warehouse_id, delivery_place, order_date, expected_date, currency_id, rate, rate_id, rate_source, payment_term_id,
          payment_snapshot, delivery_terms, source, requisition_id, rfq_id, quote_id, direct_reason, notes, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(d.branchId, s.id, d.warehouseId ?? null, d.deliveryPlace ?? null, d.orderDate, d.expectedDate ?? null, currencyId, rate.rate, rate.rateId, rate.rateSource, termId,
            paymentSnapshot(termId), d.deliveryTerms ?? null, source, d.requisitionId ?? null, d.rfqId ?? null, d.quoteId ?? null, d.directReason ?? null, d.notes ?? null, ctx.user.id, ctx.user.id).lastInsertRowid);
        orderWriteLines(ctx, orderRow(id), lines);
        audit.fromCtx(ctx, { action: 'purchasing.order_created', source: 'purchasing', entityType: 'pur_order', entityId: id, details: { supplier: s.code, source, lines: lines.length, rateSource: rate.rateSource, rate: rate.rate } });
        return id;
      });
    },
    /** أمر من طلب شراء معتمد (كلي أو جزئي): السطور المحددة بكمياتها أو كل المتبقي. */
    fromRequisition(ctx, reqId, body = {}) {
      need(ctx, 'purchasing_orders.create');
      const r = requisitions.get(ctx, reqId);
      if (r.status !== 'approved') fail(409, 'REQUISITION_NOT_APPROVED', 'طلب الشراء غير معتمد');
      const pick = Array.isArray(body.lines) ? new Map(body.lines.map((l) => [l.requisitionLineId, l])) : null;
      const lines = r.lines.filter((l) => (pick ? pick.has(l.id) : l.remainingBase && D.gt(l.remainingBase, '0'))).map((l) => {
        const p = pick ? pick.get(l.id) : {};
        const it = l.itemId ? C.itemRow(l.itemId) : null;
        return { lineKind: it && it.is_stock === 1 ? 'item' : 'service', itemId: l.itemId, description: l.description, unitId: l.unitId,
          qty: p.qty ?? D.canonical(D.toStorage(D.div(l.remainingBase, l.factor), 'quantity')), unitPrice: p.unitPrice ?? '0', discountPct: p.discountPct, taxCodeId: p.taxCodeId,
          accountId: p.accountId, costCenterId: l.costCenterId, requisitionLineId: l.id };
      });
      if (!lines.length) fail(409, 'NOTHING_REMAINING', 'لا كميات متبقية في طلب الشراء');
      return orders.create(ctx, { ...body, branchId: r.branchId, warehouseId: body.warehouseId ?? r.warehouseId, source: 'requisition', requisitionId: r.id, lines });
    },
    update(ctx, id, body) {
      need(ctx, 'purchasing_orders.edit_draft');
      const d = orderParse(body, true);
      return inTransaction(db, () => {
        const o = orderVisible(ctx, id);
        if (o.status !== 'draft') fail(409, 'NOT_DRAFT', 'الأمر ليس مسودة؛ المعتمد يُعدَّل بمسار التعديل الموثق');
        if (d.supplierId != null && d.supplierId !== o.supplier_id && o.revision > 0) fail(409, 'SUPPLIER_LOCKED', 'لا يتغير مورد أمر معتمد سابقًا');
        const next = { ...o, supplier_id: d.supplierId ?? o.supplier_id, branch_id: d.branchId ?? o.branch_id, warehouse_id: 'warehouseId' in d ? d.warehouseId : o.warehouse_id,
          delivery_place: 'deliveryPlace' in d ? d.deliveryPlace : o.delivery_place, order_date: d.orderDate ?? o.order_date, expected_date: 'expectedDate' in d ? d.expectedDate : o.expected_date,
          currency_id: d.currencyId ?? o.currency_id, payment_term_id: 'paymentTermId' in d ? d.paymentTermId : o.payment_term_id, delivery_terms: 'deliveryTerms' in d ? d.deliveryTerms : o.delivery_terms,
          direct_reason: 'directReason' in d ? d.directReason : o.direct_reason, notes: 'notes' in d ? d.notes : o.notes };
        if (o.revision > 0 && (next.currency_id !== o.currency_id || next.branch_id !== o.branch_id)) fail(409, 'AMENDMENT_LOCKED', 'التعديل لا يغيّر الفرع أو العملة');
        branchOk(ctx, next.branch_id);
        C.assertSupplier(ctx, next.supplier_id, next.branch_id);
        warehouseOk(ctx, next.warehouse_id, next.branch_id);
        if (next.payment_term_id) services.paymentTerms.assertUsable(next.payment_term_id, ctx);
        const rate = o.revision > 0 && body.rate == null ? { rate: o.rate, rateId: o.rate_id, rateSource: o.rate_source } : C.rateFor(ctx, next.currency_id, next.order_date, body);
        db.prepare(`UPDATE pur_orders SET supplier_id = ?, branch_id = ?, warehouse_id = ?, delivery_place = ?, order_date = ?, expected_date = ?, currency_id = ?, rate = ?, rate_id = ?, rate_source = ?,
          payment_term_id = ?, payment_snapshot = ?, delivery_terms = ?, direct_reason = ?, notes = ?, updated_by = ?, updated_at = ${stamp} WHERE id = ?`)
          .run(next.supplier_id, next.branch_id, next.warehouse_id, next.delivery_place, next.order_date, next.expected_date, next.currency_id, rate.rate, rate.rateId, rate.rateSource,
            next.payment_term_id, paymentSnapshot(next.payment_term_id), next.delivery_terms, next.direct_reason, next.notes, ctx.user.id, id);
        if (d.lines) orderWriteLines(ctx, orderRow(id), d.lines);
        else if (next.currency_id !== o.currency_id) orderWriteLines(ctx, orderRow(id), orders.get(ctx, id).lines.map((l) => ({ ...l, lineKind: l.lineKind })));
        audit.fromCtx(ctx, { action: 'purchasing.order_updated', source: 'purchasing', entityType: 'pur_order', entityId: id, details: { fields: Object.keys(d), revision: o.revision } });
        return id;
      });
    },
    submit(ctx, id, body = {}) {
      need(ctx, 'purchasing_orders.submit');
      return inTransaction(db, () => {
        const o = orderVisible(ctx, id);
        if (o.status !== 'draft') fail(409, 'NOT_DRAFT', 'الأمر ليس مسودة');
        if (!db.prepare('SELECT 1 FROM pur_order_lines WHERE order_id = ?').get(id)) fail(409, 'NO_LINES', 'الأمر بلا سطور');
        if (o.source === 'direct') {
          need(ctx, 'purchasing_orders.direct');
          if (!o.direct_reason) fail(409, 'DIRECT_REASON_REQUIRED', 'سبب الأمر المباشر (دون طلب شراء أو عرض سعر) إلزامي');
        }
        C.assertSupplier(ctx, o.supplier_id, o.branch_id);
        let number = o.number;
        if (!number) {
          const num = C.issueNumber(ctx, 'pur_order', o.branch_id, o.order_date, id);
          number = num.number;
          db.prepare('UPDATE pur_orders SET number = ?, series_id = ?, fiscal_year_id = ? WHERE id = ?').run(num.number, num.seriesId, num.fiscalYearId, id);
        }
        db.prepare(`UPDATE pur_orders SET status = 'submitted', submitted_by = ?, submitted_at = ${stamp}, updated_at = ${stamp} WHERE id = ?`).run(ctx.user.id, id);
        const auto = C.settings().order_approval === 0;
        if (auto) approveOrder(ctx, orderRow(id), body);
        audit.fromCtx(ctx, { action: auto ? 'purchasing.order_auto_approved' : 'purchasing.order_submitted', source: 'purchasing', entityType: 'pur_order', entityId: id, details: { number, revision: o.revision, total: o.total } });
        return id;
      });
    },
    approve(ctx, id, body = {}) {
      need(ctx, 'purchasing_orders.approve');
      return inTransaction(db, () => {
        const o = orderVisible(ctx, id);
        if (o.status !== 'submitted') fail(409, 'INVALID_STATUS', 'الأمر ليس بانتظار الاعتماد');
        approverCheck(ctx, o);
        approveOrder(ctx, o, body);
        audit.fromCtx(ctx, { action: 'purchasing.order_approved', source: 'purchasing', entityType: 'pur_order', entityId: id, details: { number: o.number, revision: o.revision, total: o.total, currency: C.cur(o.currency_id).code } });
        return id;
      });
    },
    reject(ctx, id, body = {}) {
      need(ctx, 'purchasing_orders.approve');
      const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).done();
      return inTransaction(db, () => {
        const o = orderVisible(ctx, id);
        if (o.status !== 'submitted') fail(409, 'INVALID_STATUS', 'الأمر ليس بانتظار الاعتماد');
        db.prepare(`UPDATE pur_orders SET status = 'draft', status_reason = ?, updated_at = ${stamp} WHERE id = ?`).run(d.reason, id);
        audit.fromCtx(ctx, { action: 'purchasing.order_returned_to_draft', source: 'purchasing', entityType: 'pur_order', entityId: id, details: { number: o.number, reason: d.reason } });
        return id;
      });
    },
    confirm(ctx, id) {
      need(ctx, 'purchasing_orders.confirm');
      return inTransaction(db, () => {
        const o = orderVisible(ctx, id);
        if (o.status !== 'approved') fail(409, 'INVALID_STATUS', 'التأكيد/الإرسال لأمر معتمد فقط');
        db.prepare(`UPDATE pur_orders SET status = 'confirmed', confirmed_by = ?, confirmed_at = ${stamp}, updated_at = ${stamp} WHERE id = ?`).run(ctx.user.id, id);
        audit.fromCtx(ctx, { action: 'purchasing.order_confirmed', source: 'purchasing', entityType: 'pur_order', entityId: id, details: { number: o.number } });
        return id;
      });
    },
    /** تعديل موثق لأمر معتمد: لقطة كاملة في سجل المراجعات، ثم يعود مسودة بمراجعة جديدة ويلزم إعادة الاعتماد. */
    amend(ctx, id, body = {}) {
      need(ctx, 'purchasing_orders.amend');
      const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).done();
      return inTransaction(db, () => {
        const o = orderVisible(ctx, id);
        if (!['approved', 'confirmed', 'partial'].includes(o.status)) fail(409, 'INVALID_STATUS', 'التعديل لأمر معتمد غير مكتمل الاستلام');
        const snap = orders.get(ctx, id);
        db.prepare('INSERT INTO pur_order_revisions (order_id, revision, snapshot, reason, created_by) VALUES (?, ?, ?, ?, ?)').run(id, o.revision, JSON.stringify(snap), d.reason, ctx.user.id);
        db.prepare(`UPDATE pur_orders SET status = 'draft', revision = ?, status_reason = ?, approved_by = NULL, approved_at = NULL, submitted_by = NULL, submitted_at = NULL, updated_by = ?, updated_at = ${stamp} WHERE id = ?`)
          .run(o.revision + 1, d.reason, ctx.user.id, id);
        audit.fromCtx(ctx, { action: 'purchasing.order_amendment_started', source: 'purchasing', entityType: 'pur_order', entityId: id, details: { number: o.number, revision: o.revision + 1, reason: d.reason, previousTotal: o.total } });
        return id;
      });
    },
    close(ctx, id, body = {}) {
      need(ctx, 'purchasing_orders.close');
      const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).done();
      return inTransaction(db, () => {
        const o = orderVisible(ctx, id);
        if (!['approved', 'confirmed', 'partial', 'received'].includes(o.status)) fail(409, 'INVALID_STATUS', 'الإغلاق لأمر معتمد فقط');
        db.prepare(`UPDATE pur_orders SET status = 'closed', status_reason = ?, closed_by = ?, closed_at = ${stamp}, updated_at = ${stamp} WHERE id = ?`).run(d.reason, ctx.user.id, id);
        audit.fromCtx(ctx, { action: 'purchasing.order_closed', source: 'purchasing', entityType: 'pur_order', entityId: id, details: { number: o.number, reason: d.reason } });
        return id;
      });
    },
    cancel(ctx, id, body = {}) {
      need(ctx, 'purchasing_orders.cancel');
      const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).done();
      return inTransaction(db, () => {
        const o = orderVisible(ctx, id);
        if (!['draft', 'submitted', 'approved', 'confirmed'].includes(o.status)) fail(409, 'INVALID_STATUS', 'لا يُلغى أمر عليه استلامات (أغلقه)');
        if (db.prepare("SELECT 1 FROM pur_receipts r WHERE r.order_id = ? AND r.status IN ('draft', 'posted')").get(id)) fail(409, 'ORDER_HAS_RECEIPTS', 'للأمر استلامات أو مسودات استلام');
        if (o.status === 'submitted') db.prepare(`UPDATE pur_orders SET status = 'draft' WHERE id = ?`).run(id);
        db.prepare(`UPDATE pur_orders SET status = 'cancelled', status_reason = ?, closed_by = ?, closed_at = ${stamp}, updated_at = ${stamp} WHERE id = ?`).run(d.reason, ctx.user.id, id);
        audit.fromCtx(ctx, { action: 'purchasing.order_cancelled', source: 'purchasing', entityType: 'pur_order', entityId: id, details: { number: o.number, reason: d.reason } });
        return id;
      });
    },
    get(ctx, id) {
      const o = orderVisible(ctx, id);
      const s = C.supplierRow(o.supplier_id); const c = C.cur(o.currency_id);
      const lines = db.prepare('SELECT * FROM pur_order_lines WHERE order_id = ? ORDER BY line_no').all(id).map((l) => {
        const it = l.item_id ? C.itemRow(l.item_id) : null; const u = l.unit_id ? unitRow(l.unit_id) : null; const tr = orderLineTrack(l.id);
        return { id: l.id, lineNo: l.line_no, lineKind: l.line_kind, itemId: l.item_id, itemCode: it ? it.code : null, itemNameAr: it ? it.name_ar : null, itemNameEn: it ? it.name_en : null,
          description: l.description, unitId: l.unit_id, unitCode: u ? u.code : null, factor: l.factor, qty: l.qty, baseQty: l.base_qty, unitPrice: l.unit_price, discountPct: l.discount_pct,
          discount: l.discount, taxCodeId: l.tax_code_id, taxRate: l.tax_rate, gross: l.gross, net: l.net, tax: l.tax, total: l.total, accountId: l.account_id, costCenterId: l.cost_center_id,
          requisitionLineId: l.requisition_line_id, quoteLineId: l.quote_line_id, expectedDate: l.expected_date, notes: l.notes,
          receivedBase: tr.received, rejectedBase: tr.rejected, returnedBase: tr.returned, invoicedBase: tr.invoiced,
          remainingBase: ['closed', 'cancelled'].includes(o.status) ? '0' : D.canonical(D.max(D.sub(l.base_qty, tr.received), '0')) };
      });
      return { id: o.id, number: o.number, status: o.status, revision: o.revision, branchId: o.branch_id, branch: brief('branches', o.branch_id), supplierId: s.id,
        supplier: { id: s.id, code: s.code, nameAr: s.name_ar, nameEn: s.name_en }, warehouseId: o.warehouse_id, warehouse: brief('inv_warehouses', o.warehouse_id), deliveryPlace: o.delivery_place,
        orderDate: o.order_date, expectedDate: o.expected_date, currencyId: o.currency_id, currency: c.code, rate: o.rate, rateSource: o.rate_source, paymentTermId: o.payment_term_id,
        paymentTerms: o.payment_snapshot ? JSON.parse(o.payment_snapshot) : null, deliveryTerms: o.delivery_terms, source: o.source, requisitionId: o.requisition_id, rfqId: o.rfq_id,
        quoteId: o.quote_id, directReason: o.direct_reason, creditReason: o.credit_reason, statusReason: o.status_reason, gross: o.gross, discount: o.discount, net: o.net, tax: o.tax,
        total: o.total, totalBase: C.toBase(o.total, o.rate), baseCurrency: C.base().code, notes: o.notes, createdBy: userName(o.created_by), approvedBy: userName(o.approved_by), approvedAt: o.approved_at,
        late: !!(o.expected_date && o.expected_date < C.today() && ['approved', 'confirmed', 'partial'].includes(o.status)), lines,
        revisions: db.prepare('SELECT revision, reason, created_by, created_at FROM pur_order_revisions WHERE order_id = ? ORDER BY revision').all(id).map((r) => ({ revision: r.revision, reason: r.reason, by: userName(r.created_by), at: r.created_at })),
        receipts: db.prepare("SELECT id, number, status, receipt_date FROM pur_receipts WHERE order_id = ? AND status <> 'cancelled' ORDER BY id").all(id).map((r) => ({ id: r.id, number: r.number, status: r.status, date: r.receipt_date })),
        invoices: db.prepare(`SELECT DISTINCT i.id, i.number, i.kind, i.status FROM pur_invoices i JOIN pur_invoice_lines il ON il.invoice_id = i.id WHERE il.order_line_id IN (SELECT id FROM pur_order_lines WHERE order_id = ?) AND i.status <> 'cancelled'`).all(id) };
    },
    revision(ctx, id, rev) {
      orderVisible(ctx, id);
      const r = db.prepare('SELECT * FROM pur_order_revisions WHERE order_id = ? AND revision = ?').get(id, rev);
      if (!r) fail(404, 'NOT_FOUND', 'غير موجود');
      return { revision: r.revision, reason: r.reason, by: userName(r.created_by), at: r.created_at, snapshot: JSON.parse(r.snapshot) };
    },
    list(ctx, q = {}) {
      const w = []; const p = [];
      const bf = ctx.access.sqlFilter('o.branch_id', q.branchId); w.push(bf.sql); p.push(...bf.params);
      const sf = C.supplierSql(ctx, 'o.supplier_id'); w.push(sf.sql); p.push(...sf.params);
      if (q.status) { w.push('o.status = ?'); p.push(String(q.status)); }
      if (/^\d+$/.test(q.supplierId || '')) { w.push('o.supplier_id = ?'); p.push(Number(q.supplierId)); }
      if (C.DATE_RE.test(q.from || '')) { w.push('o.order_date >= ?'); p.push(q.from); }
      if (C.DATE_RE.test(q.to || '')) { w.push('o.order_date <= ?'); p.push(q.to); }
      if (q.open === '1') w.push("o.status IN ('approved', 'confirmed', 'partial')");
      if (q.q) { w.push("(o.number LIKE ? ESCAPE '\\' OR s.code LIKE ? ESCAPE '\\' OR s.name_ar LIKE ? ESCAPE '\\' OR s.name_en LIKE ? ESCAPE '\\')"); const x = '%' + String(q.q).slice(0, 60).replace(/[\\%_]/g, '\\$&') + '%'; p.push(x, x, x, x); }
      const limit = Math.min(Number.parseInt(q.limit, 10) || 100, 500); const offset = Math.max(Number.parseInt(q.offset, 10) || 0, 0);
      const total = db.prepare(`SELECT count(*) c FROM pur_orders o JOIN pur_suppliers s ON s.id = o.supplier_id WHERE ${w.join(' AND ')}`).get(...p).c;
      const rows = db.prepare(`SELECT o.*, s.code supplier_code, s.name_ar, s.name_en, b.code branch_code, c.code currency_code FROM pur_orders o JOIN pur_suppliers s ON s.id = o.supplier_id
        JOIN branches b ON b.id = o.branch_id JOIN currencies c ON c.id = o.currency_id WHERE ${w.join(' AND ')} ORDER BY o.order_date DESC, o.id DESC LIMIT ? OFFSET ?`).all(...p, limit, offset);
      return { total, limit, offset, items: rows.map((o) => ({ id: o.id, number: o.number, status: o.status, revision: o.revision, orderDate: o.order_date, expectedDate: o.expected_date,
        supplierCode: o.supplier_code, supplierNameAr: o.name_ar, supplierNameEn: o.name_en, branchCode: o.branch_code, currency: o.currency_code, total: o.total, source: o.source,
        late: !!(o.expected_date && o.expected_date < C.today() && ['approved', 'confirmed', 'partial'].includes(o.status)) })) };
    },
    track: orderLineTrack, refresh: refreshOrder, exposure, row: orderRow, visible: orderVisible,
  };

  return { requisitions, rfq, orders };
}

module.exports = { createProcurement };
