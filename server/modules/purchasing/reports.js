'use strict';
const { HttpError } = require('../../core/errors');

/**
 * مركز تقارير المشتريات والحسابات الدائنة (20 تقريرًا + لوحة المؤشرات). كل تقرير يحترم نطاق الفروع ونطاق الموردين،
 * وكل قيمة نص عشري من القاعدة (dec_sum) أو المحرك العشري — لا Number. التصدير بخلايا رقمية حقيقية.
 * التقارير المحاسبية من مصادر الحقيقة: حساب المورد الفرعي (pur_ap_entries) المرتبط بالقيود، والمستلم غير المفوتر (pur_grni_moves)،
 * ومطابقتها مع الأستاذ (gl_entries) لكل حساب مراقبة وفرع.
 */
function createReports(services, C, M) {
  const { db } = services;
  const { fail, D } = C;
  const id = (v) => (/^\d{1,15}$/.test(String(v ?? '')) ? Number(v) : null);
  const dateQ = (v, name) => { if (v == null || v === '') return null; if (!C.DATE_RE.test(String(v))) throw new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { [name]: 'INVALID' } }); return String(v); };
  const nm = (r, p = '') => ({ ar: r[p + 'name_ar'], en: r[p + 'name_en'] });
  const col = (key, type = 'text', extra = {}) => ({ key, label: 'pur.col.' + key, type, ...extra });
  const sum = (rows, k) => D.canonical(D.sum(rows.map((r) => r[k] || '0')));
  const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
  function scope(ctx, q, bcol, scol) {
    const w = []; const p = [];
    const bf = ctx.access.sqlFilter(bcol, q.branchId); w.push(bf.sql); p.push(...bf.params);
    if (scol) { const sf = C.supplierSql(ctx, scol); w.push(sf.sql); p.push(...sf.params); if (id(q.supplierId)) { w.push(`${scol} = ?`); p.push(id(q.supplierId)); } }
    return { w, p };
  }
  const range = (q, w, p, colName) => { const f = dateQ(q.from, 'from'); const t = dateQ(q.to, 'to'); if (f) { w.push(`${colName} >= ?`); p.push(f); } if (t) { w.push(`${colName} <= ?`); p.push(t); } return { from: f, to: t }; };

  // 1) طلبات الشراء المفتوحة والمتأخرة
  function openRequisitions(ctx, q) {
    const { w, p } = scope(ctx, q, 'r.branch_id');
    w.push("r.status IN ('submitted', 'under_review', 'approved')");
    const rows = db.prepare(`SELECT r.*, b.code branch_code FROM pur_requisitions r JOIN branches b ON b.id = r.branch_id WHERE ${w.join(' AND ')} ORDER BY r.needed_by IS NULL, r.needed_by, r.id`).all(...p).map((r) => {
      const ls = db.prepare('SELECT * FROM pur_requisition_lines WHERE req_id = ?').all(r.id);
      const open = ls.filter((l) => { const approved = l.approved_qty == null ? l.base_qty : C.baseQty(l.approved_qty, l.factor); return D.gt(approved, M.requisitions.track(l.id).ordered); }).length;
      return { id: r.id, number: r.number, date: r.req_date, neededBy: r.needed_by, branch: r.branch_code, priority: r.priority, status: r.status, lines: ls.length, openLines: open,
        late: r.needed_by && r.needed_by < C.today() ? 'yes' : 'no', doc: { type: 'requisition', id: r.id } };
    }).filter((r) => r.openLines > 0 && (q.late !== '1' || r.late === 'yes'));
    return { columns: [col('number'), col('date', 'date'), col('neededBy', 'date'), col('branch'), col('priority', 'text', { i18n: 'pur.priority.' }), col('status', 'text', { i18n: 'pur.rq.' }),
      col('lines', 'int'), col('openLines', 'int'), col('late', 'text', { i18n: 'common.' })], rows, totals: {} };
  }
  // 2) أوامر الشراء المفتوحة والمتبقي — 7) الاستلامات الجزئية والمتأخرة — 19) التزامات الشراء المستقبلية
  function orderLines(ctx, q) {
    const { w, p } = scope(ctx, q, 'o.branch_id', 'o.supplier_id');
    w.push("o.status IN ('approved', 'confirmed', 'partial')");
    if (id(q.itemId)) { w.push('ol.item_id = ?'); p.push(id(q.itemId)); }
    if (id(q.currencyId)) { w.push('o.currency_id = ?'); p.push(id(q.currencyId)); }
    return db.prepare(`SELECT ol.*, o.number, o.order_date, o.expected_date oexp, o.rate, o.currency_id, s.code supplier_code, s.name_ar s_name_ar, s.name_en s_name_en, i.code item_code, i.name_ar i_name_ar, i.name_en i_name_en, c.code currency_code
      FROM pur_order_lines ol JOIN pur_orders o ON o.id = ol.order_id JOIN pur_suppliers s ON s.id = o.supplier_id LEFT JOIN inv_items i ON i.id = ol.item_id JOIN currencies c ON c.id = o.currency_id
      WHERE ${w.join(' AND ')} ORDER BY coalesce(ol.expected_date, o.expected_date), o.id, ol.line_no`).all(...p).map((l) => {
      const tr = M.orders.track(l.id);
      const remaining = D.canonical(D.max(D.sub(l.base_qty, tr.received), '0'));
      const remValue = C.amt(D.div(D.mul(l.total, remaining), l.base_qty), l.currency_code);
      const exp = l.expected_date || l.oexp;
      return { orderId: l.order_id, number: l.number, date: l.order_date, expected: exp, supplier: `${l.supplier_code}`, supplierName: nm(l, 's_'), item: l.item_code || l.description,
        itemName: l.item_code ? nm(l, 'i_') : null, ordered: l.base_qty, received: tr.received, remaining, currency: l.currency_code, remainingValue: remValue, remainingBase: C.toBase(remValue, l.rate),
        late: exp && exp < C.today() && D.gt(remaining, '0') ? 'yes' : 'no', partial: !D.isZero(tr.received) && D.gt(remaining, '0') ? 'yes' : 'no', doc: { type: 'order', id: l.order_id } };
    });
  }
  const OL_COLS = [col('number'), col('date', 'date'), col('expected', 'date'), col('supplier'), col('supplierName'), col('item'), col('ordered', 'qty'), col('received', 'qty'),
    col('remaining', 'qty'), col('currency'), col('remainingValue', 'fc'), col('remainingBase', 'amount'), col('late', 'text', { i18n: 'common.' })];
  function openOrders(ctx, q) { const rows = orderLines(ctx, q).filter((r) => D.gt(r.remaining, '0')); return { columns: OL_COLS, rows, totals: { remainingBase: sum(rows, 'remainingBase') } }; }
  function receiptStatus(ctx, q) { const rows = orderLines(ctx, q).filter((r) => r.late === 'yes' || r.partial === 'yes'); return { columns: [...OL_COLS, col('partial', 'text', { i18n: 'common.' })], rows, totals: { remainingBase: sum(rows, 'remainingBase') } }; }
  function commitments(ctx, q) {
    const rows = orderLines(ctx, q).filter((r) => D.gt(r.remaining, '0'));
    const by = new Map();
    for (const r of rows) {
      const k = `${r.supplier}|${(r.expected || '').slice(0, 7)}|${r.currency}`;
      const c = by.get(k) || { supplier: r.supplier, supplierName: r.supplierName, month: (r.expected || '').slice(0, 7) || '—', currency: r.currency, lines: 0, remainingValue: '0', remainingBase: '0' };
      c.lines += 1; c.remainingValue = D.canonical(D.add(c.remainingValue, r.remainingValue)); c.remainingBase = D.canonical(D.add(c.remainingBase, r.remainingBase));
      by.set(k, c);
    }
    const out = [...by.values()].sort((a, b) => a.month.localeCompare(b.month) || a.supplier.localeCompare(b.supplier));
    return { columns: [col('supplier'), col('supplierName'), col('month'), col('currency'), col('lines', 'int'), col('remainingValue', 'fc'), col('remainingBase', 'amount')], rows: out, totals: { remainingBase: sum(out, 'remainingBase') }, notGl: true };
  }
  // 3) أداء الموردين ومواعيد التوريد
  function supplierPerformance(ctx, q) {
    const { w, p } = scope(ctx, q, 'r.branch_id', 'r.supplier_id');
    w.push("r.status = 'posted'");
    range(q, w, p, 'r.receipt_date');
    const by = new Map();
    for (const r of db.prepare(`SELECT r.*, o.expected_date, s.code, s.name_ar, s.name_en FROM pur_receipts r JOIN pur_suppliers s ON s.id = r.supplier_id LEFT JOIN pur_orders o ON o.id = r.order_id WHERE ${w.join(' AND ')}`).all(...p)) {
      const c = by.get(r.supplier_id) || { supplier: r.code, supplierName: nm(r), receipts: 0, withDate: 0, onTime: 0, delayDays: 0, received: '0', rejected: '0', returns: 0, exceptions: 0 };
      c.receipts += 1;
      if (r.expected_date) { c.withDate += 1; const dd = daysBetween(r.expected_date, r.receipt_date); if (dd <= 0) c.onTime += 1; else c.delayDays += dd; }
      for (const l of db.prepare('SELECT base_qty, qty_rejected, factor FROM pur_receipt_lines WHERE receipt_id = ?').all(r.id)) { c.received = D.add(c.received, l.base_qty); c.rejected = D.add(c.rejected, D.mul(l.qty_rejected, l.factor)); }
      by.set(r.supplier_id, c);
    }
    for (const [sid, c] of by) {
      c.returns = db.prepare("SELECT count(*) n FROM pur_returns WHERE supplier_id = ? AND status = 'posted'").get(sid).n;
      c.exceptions = db.prepare("SELECT count(*) n FROM pur_invoices WHERE supplier_id = ? AND match_status = 'overridden' AND status = 'posted'").get(sid).n;
    }
    const rows = [...by.values()].map((c) => ({ ...c, received: D.canonical(c.received), rejected: D.canonical(c.rejected),
      onTimePct: c.withDate ? D.canonical(D.toStorage(D.div(D.mul(String(c.onTime), '100'), String(c.withDate)).toDecimalPlaces(2), 'rate')) : null,
      avgDelay: c.withDate - c.onTime > 0 ? D.canonical(D.toStorage(D.div(String(c.delayDays), String(c.withDate - c.onTime)).toDecimalPlaces(1), 'rate')) : '0',
      rejectPct: D.isZero(c.received) ? '0' : D.canonical(D.toStorage(D.div(D.mul(c.rejected, '100'), c.received).toDecimalPlaces(2), 'rate')) }));
    return { columns: [col('supplier'), col('supplierName'), col('receipts', 'int'), col('onTimePct', 'pct'), col('avgDelay', 'pct'), col('received', 'qty'), col('rejected', 'qty'), col('rejectPct', 'pct'), col('returns', 'int'), col('exceptions', 'int')], rows, totals: {} };
  }
  // 4) مقارنة عروض الأسعار
  function rfqComparison(ctx, q) {
    if (!id(q.rfqId)) throw new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { rfqId: 'REQUIRED' } });
    const c = M.rfq.compare(ctx, id(q.rfqId));
    const rows = [];
    c.lines.forEach((l, i) => { for (const x of c.quotes.filter((y) => y.lines)) { const ql = x.lines[i]; if (!ql.quoted) continue; rows.push({ line: l.lineNo, item: l.itemCode || l.description, supplier: x.supplierCode, supplierName: { ar: x.supplierNameAr, en: x.supplierNameEn },
      currency: x.currency, qty: ql.baseQty, unitPrice: ql.unitPriceBase, discountPct: ql.discountPct, netPerUnit: ql.netPerBaseUnit, taxRate: ql.taxRate, costPerUnitBase: ql.costPerBaseUnitBase, costBase: ql.costBase,
      leadDays: ql.leadDays ?? x.deliveryDays, validUntil: x.validUntil, lowest: l.lowestQuoteId === x.id ? 'yes' : 'no', awarded: c.rfq.awardedQuoteId === x.id ? 'yes' : 'no' }); } });
    return { columns: [col('line', 'int'), col('item'), col('supplier'), col('supplierName'), col('currency'), col('qty', 'qty'), col('unitPrice', 'price'), col('discountPct', 'pct'), col('netPerUnit', 'price'),
      col('taxRate', 'pct'), col('costPerUnitBase', 'price'), col('costBase', 'amount'), col('leadDays', 'int'), col('validUntil', 'date'), col('lowest', 'text', { i18n: 'common.' }), col('awarded', 'text', { i18n: 'common.' })], rows, totals: {}, meta: { rfq: c.rfq.number } };
  }
  // 5) تحليل أسعار الشراء للصنف عبر الزمن والموردين
  function priceHistory(ctx, q) {
    if (!id(q.itemId)) throw new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { itemId: 'REQUIRED' } });
    const { w, p } = scope(ctx, q, 'i.branch_id', 'i.supplier_id');
    w.push("i.status = 'posted'", "il.line_kind = 'item'", 'il.item_id = ?'); p.push(id(q.itemId));
    range(q, w, p, 'i.invoice_date');
    const rows = db.prepare(`SELECT i.id, i.number, i.kind, i.invoice_date, i.rate, s.code, s.name_ar, s.name_en, c.code cur, il.base_qty, il.net, il.base_amount FROM pur_invoice_lines il JOIN pur_invoices i ON i.id = il.invoice_id
      JOIN pur_suppliers s ON s.id = i.supplier_id JOIN currencies c ON c.id = i.currency_id WHERE ${w.join(' AND ')} ORDER BY i.invoice_date, i.id`).all(...p).map((r) => ({
      date: r.invoice_date, number: r.number, kind: r.kind, supplier: r.code, supplierName: nm(r), currency: r.cur, qty: r.base_qty,
      unitPrice: D.canonical(D.toStorage(D.div(r.net, r.base_qty).toDecimalPlaces(10), 'unit_price')),
      unitCostBase: r.base_amount ? D.canonical(D.toStorage(D.div(r.base_amount, r.base_qty).toDecimalPlaces(10), 'unit_price')) : null, doc: { type: 'invoice', id: r.id } }));
    return { columns: [col('date', 'date'), col('number'), col('kind', 'text', { i18n: 'pur.kind.' }), col('supplier'), col('supplierName'), col('currency'), col('qty', 'qty'), col('unitPrice', 'price'), col('unitCostBase', 'price')], rows, totals: {},
      meta: { item: (() => { const it = C.itemRow(id(q.itemId)); return it ? { code: it.code, nameAr: it.name_ar, nameEn: it.name_en } : null; })() } };
  }
  // 6) المشتريات حسب المورد/الصنف/الفرع/الفترة — 17) تحليل المصروفات حسب النوع ومركز التكلفة
  function lineFacts(ctx, q, kinds) {
    const { w, p } = scope(ctx, q, 'i.branch_id', 'i.supplier_id');
    w.push("i.status = 'posted'", `il.line_kind IN (${kinds.map(() => '?').join(',')})`); p.push(...kinds);
    range(q, w, p, 'i.invoice_date');
    if (id(q.itemId)) { w.push('il.item_id = ?'); p.push(id(q.itemId)); }
    if (id(q.costCenterId)) { w.push('coalesce(il.cost_center_id, i.cost_center_id) = ?'); p.push(id(q.costCenterId)); }
    return db.prepare(`SELECT il.*, i.kind, i.invoice_date, i.branch_id, i.supplier_id, s.code s_code, s.name_ar s_name_ar, s.name_en s_name_en, b.code b_code, it.code i_code, it.name_ar i_name_ar, it.name_en i_name_en,
      a.code a_code, a.name_ar a_name_ar, a.name_en a_name_en, cc.code cc_code FROM pur_invoice_lines il JOIN pur_invoices i ON i.id = il.invoice_id JOIN pur_suppliers s ON s.id = i.supplier_id JOIN branches b ON b.id = i.branch_id
      LEFT JOIN inv_items it ON it.id = il.item_id LEFT JOIN accounts a ON a.id = il.account_id LEFT JOIN cost_centers cc ON cc.id = coalesce(il.cost_center_id, i.cost_center_id) WHERE ${w.join(' AND ')}`).all(...p)
      .map((l) => ({ ...l, signed: l.kind === 'credit_note' ? D.canonical(D.neg(l.base_amount || '0')) : (l.base_amount || '0'), sqty: l.kind === 'credit_note' ? D.canonical(D.neg(l.base_qty)) : l.base_qty }));
  }
  function purchases(ctx, q) {
    const g = ['supplier', 'item', 'branch', 'month'].includes(q.groupBy) ? q.groupBy : 'supplier';
    const by = new Map();
    for (const l of lineFacts(ctx, q, ['item', 'service', 'landed_cost', 'price'])) {
      const k = g === 'supplier' ? l.s_code : g === 'item' ? (l.i_code || '—') : g === 'branch' ? l.b_code : l.invoice_date.slice(0, 7);
      const name = g === 'supplier' ? nm(l, 's_') : g === 'item' && l.i_code ? nm(l, 'i_') : null;
      const c = by.get(k) || { key: k, name, lines: 0, qty: '0', amount: '0' };
      c.lines += 1; c.amount = D.canonical(D.add(c.amount, l.signed)); if (l.line_kind === 'item') c.qty = D.canonical(D.add(c.qty, l.sqty));
      by.set(k, c);
    }
    const rows = [...by.values()].sort((a, b) => a.key.localeCompare(b.key));
    return { columns: [col('key'), col('name'), col('lines', 'int'), ...(g === 'item' ? [col('qty', 'qty')] : []), col('amount', 'amount')], rows, totals: { amount: sum(rows, 'amount') }, meta: { groupBy: g } };
  }
  function expenses(ctx, q) {
    const by = new Map();
    for (const l of lineFacts(ctx, q, ['service', 'landed_cost'])) {
      const type = l.line_kind === 'landed_cost' ? l.lc_type : 'service';
      const k = `${type}|${l.a_code || ''}|${l.cc_code || ''}`;
      const c = by.get(k) || { type, account: l.a_code || '', accountName: l.a_code ? nm(l, 'a_') : null, costCenter: l.cc_code || '', lines: 0, amount: '0' };
      c.lines += 1; c.amount = D.canonical(D.add(c.amount, l.signed));
      by.set(k, c);
    }
    const rows = [...by.values()];
    return { columns: [col('type', 'text', { i18n: 'pur.exp.' }), col('account'), col('accountName'), col('costCenter'), col('lines', 'int'), col('amount', 'amount')], rows, totals: { amount: sum(rows, 'amount') } };
  }
  // 8) فروق الأمر والاستلام والفاتورة — 9) الفواتير غير المطابقة والمعلقة
  function variances(ctx, q) {
    const { w, p } = scope(ctx, q, 'i.branch_id', 'i.supplier_id');
    w.push("i.status IN ('draft', 'posted')");
    range(q, w, p, 'i.invoice_date');
    if (q.onlyFailed !== '0') w.push('m.passed = 0');
    const rows = db.prepare(`SELECT m.*, i.id iid, i.number, i.status, i.match_status, l.line_no, s.code s_code, it.code item_code FROM pur_match_results m JOIN pur_invoices i ON i.id = m.invoice_id
      JOIN pur_invoice_lines l ON l.id = m.invoice_line_id JOIN pur_suppliers s ON s.id = i.supplier_id LEFT JOIN inv_items it ON it.id = l.item_id WHERE ${w.join(' AND ')} ORDER BY i.id, l.line_no, m.id`).all(...p)
      .map((r) => ({ number: r.number || `#${r.iid}`, status: r.status, matchStatus: r.match_status, supplier: r.s_code, line: r.line_no, item: r.item_code, check: r.check_type, expected: r.expected,
        actual: r.actual, difference: r.difference, tolerance: r.tolerance, passed: r.passed === 1 ? 'yes' : 'no', doc: { type: 'invoice', id: r.iid } }));
    return { columns: [col('number'), col('status', 'text', { i18n: 'pur.status.' }), col('matchStatus', 'text', { i18n: 'pur.match.' }), col('supplier'), col('line', 'int'), col('item'),
      col('check', 'text', { i18n: 'pur.check.' }), col('expected', 'num'), col('actual', 'num'), col('difference', 'num'), col('tolerance', 'num'), col('passed', 'text', { i18n: 'common.' })], rows, totals: {} };
  }
  function unmatched(ctx, q) {
    const { w, p } = scope(ctx, q, 'i.branch_id', 'i.supplier_id');
    w.push("i.kind = 'invoice'", "((i.status = 'draft' AND i.match_status IN ('pending', 'exception', 'overridden')) OR (i.status = 'posted' AND i.match_status = 'overridden'))");
    const rows = db.prepare(`SELECT i.*, s.code s_code, s.name_ar, s.name_en, c.code cur FROM pur_invoices i JOIN pur_suppliers s ON s.id = i.supplier_id JOIN currencies c ON c.id = i.currency_id WHERE ${w.join(' AND ')} ORDER BY i.invoice_date`).all(...p)
      .map((i) => ({ number: i.number || `#${i.id}`, date: i.invoice_date, supplier: i.s_code, supplierName: nm(i), supplierInvoiceNo: i.supplier_invoice_no, status: i.status, matchStatus: i.match_status,
        currency: i.cur, total: i.total, exceptions: db.prepare('SELECT count(*) n FROM pur_match_results WHERE invoice_id = ? AND passed = 0').get(i.id).n, overrideReason: i.override_reason, doc: { type: 'invoice', id: i.id } }));
    return { columns: [col('number'), col('date', 'date'), col('supplier'), col('supplierName'), col('supplierInvoiceNo'), col('status', 'text', { i18n: 'pur.status.' }), col('matchStatus', 'text', { i18n: 'pur.match.' }),
      col('currency'), col('total', 'fc'), col('exceptions', 'int'), col('overrideReason')], rows, totals: {} };
  }
  // 10) أعمار الديون — 11) المستحقة والمتأخرة
  function openItems(ctx, q, asOf) {
    const { w, p } = scope(ctx, q, 'i.branch_id', 'i.supplier_id');
    w.push("i.status = 'posted'", "i.kind IN ('invoice', 'debit_note')", 'i.invoice_date <= ?'); p.push(asOf);
    if (id(q.currencyId)) { w.push('i.currency_id = ?'); p.push(id(q.currencyId)); }
    return db.prepare(`SELECT i.*, s.code s_code, s.name_ar, s.name_en, c.code cur,
      (SELECT dec_sum(dec_add(x.amount, x.discount)) FROM pur_settlements x WHERE x.invoice_id = i.id AND x.reversed = 0 AND x.settle_date <= ?) paid,
      (SELECT dec_sum(x.invoice_base) FROM pur_settlements x WHERE x.invoice_id = i.id AND x.reversed = 0 AND x.settle_date <= ?) paid_base
      FROM pur_invoices i JOIN pur_suppliers s ON s.id = i.supplier_id JOIN currencies c ON c.id = i.currency_id WHERE ${w.join(' AND ')} ORDER BY i.due_date, i.id`).all(asOf, asOf, ...p)
      .map((i) => ({ ...i, open: D.canonical(D.sub(i.total, i.paid || '0')), openBase: D.canonical(D.sub(i.base_total, i.paid_base || '0')) })).filter((i) => D.gt(i.open, '0'));
  }
  /**
   * B7 — تقسيم رصيد الفاتورة المفتوح على أقساط شرط السداد المحفوظ فيها (المسدَّد والخصم يُخصمان من الأقدم أولًا)، لكل قسط تاريخ استحقاقه.
   * بلا شرط، أو قسط واحد، أو تاريخ استحقاق يدوي لا يطابق أطول قسط من تاريخ الفاتورة → بند واحد بتاريخ استحقاق الفاتورة. المجموع = المفتوح بالضبط.
   */
  function partsOf(i) {
    const one = [{ due: i.due_date, open: i.open, openBase: i.openBase, installment: null }];
    if (!i.due_date || !i.payment_snapshot) return one;
    let snap; try { snap = JSON.parse(i.payment_snapshot); } catch { return one; }
    const split = services.paymentTerms.openInstallments(snap, { dueDate: i.due_date, bases: [i.invoice_date],
      parts: [{ total: i.total, paid: i.paid || '0', currency: i.cur }, { total: i.base_total, paid: i.paid_base || '0', currency: C.base().code }] });
    if (!split) return one;
    const out = split.filter((x) => !D.isZero(x.open[0]) || !D.isZero(x.open[1])).map((x) => ({ due: x.dueDate, open: x.open[0], openBase: x.open[1], installment: `${x.no}/${x.count}` }));
    return out.length ? out : one;
  }
  function aging(ctx, q) {
    const asOf = dateQ(q.asOf, 'asOf') || C.today();
    const buckets = C.settings().aging_buckets.split(',').map(Number);
    const labels = ['current', ...buckets.map((b, i) => `b${i}`), 'over'];
    const bucketOf = (due) => { const dd = daysBetween(due || asOf, asOf); if (dd <= 0) return 'current'; const i = buckets.findIndex((b) => dd <= b); return i < 0 ? 'over' : `b${i}`; };
    const detail = q.detail === '1';
    const by = new Map(); const rows = [];
    for (const i of openItems(ctx, q, asOf)) for (const pt of partsOf(i)) {
      const b = bucketOf(pt.due);
      if (detail) { rows.push({ supplier: i.s_code, supplierName: nm(i), number: i.number, date: i.invoice_date, due: pt.due, currency: i.cur, open: pt.open, openBase: pt.openBase, bucket: b, days: Math.max(daysBetween(pt.due, asOf), 0), installment: pt.installment, doc: { type: 'invoice', id: i.id } }); continue; }
      const k = `${i.supplier_id}`;
      const c = by.get(k) || { supplier: i.s_code, supplierName: nm(i), total: '0', ...Object.fromEntries(labels.map((l) => [l, '0'])) };
      c[b] = D.canonical(D.add(c[b], pt.openBase)); c.total = D.canonical(D.add(c.total, pt.openBase));
      by.set(k, c);
    }
    const bucketCols = labels.map((l, i) => ({ key: l, label: l === 'current' ? 'pur.col.notDue' : l === 'over' ? 'pur.col.over' : 'pur.col.bucket', labelArgs: l === 'over' ? { d: buckets[buckets.length - 1] } : l === 'current' ? {} : { from: i === 1 ? 1 : buckets[i - 2] + 1, to: buckets[i - 1] }, type: 'amount' }));
    if (detail) return { columns: [col('supplier'), col('supplierName'), col('number'), col('date', 'date'), col('due', 'date'), col('days', 'int'), col('currency'), col('open', 'fc'), col('openBase', 'amount'), col('bucket', 'text', { i18n: 'pur.bucket.' })], rows, totals: { openBase: sum(rows, 'openBase') }, meta: { asOf, buckets } };
    const out = [...by.values()].sort((a, b) => a.supplier.localeCompare(b.supplier));
    return { columns: [col('supplier'), col('supplierName'), ...bucketCols, col('total', 'amount')], rows: out, totals: Object.fromEntries([...labels, 'total'].map((l) => [l, sum(out, l)])), meta: { asOf, buckets } };
  }
  function due(ctx, q) {
    const asOf = C.today(); const soon = C.addDays(asOf, C.settings().due_soon_days);
    // B7: سطر لكل قسط مفتوح (الفاتورة بلا أقساط تبقى سطرًا واحدًا)
    const rows = openItems(ctx, q, asOf).flatMap((i) => partsOf(i).map((pt) => ({ number: i.number, supplier: i.s_code, supplierName: nm(i), supplierInvoiceNo: i.supplier_invoice_no, date: i.invoice_date, due: pt.due, currency: i.cur,
      open: pt.open, openBase: pt.openBase, state: pt.due < asOf ? 'overdue' : pt.due <= soon ? 'due_soon' : 'not_due', days: daysBetween(asOf, pt.due), installment: pt.installment, doc: { type: 'invoice', id: i.id } })))
      .filter((r) => !q.state || r.state === q.state);
    return { columns: [col('number'), col('supplier'), col('supplierName'), col('supplierInvoiceNo'), col('date', 'date'), col('due', 'date'), col('days', 'int'), col('state', 'text', { i18n: 'pur.due.' }), col('currency'), col('open', 'fc'), col('openBase', 'amount')],
      rows, totals: { openBase: sum(rows, 'openBase') } };
  }
  // 12) كشف حساب المورد
  function statement(ctx, q) {
    if (!id(q.supplierId)) throw new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { supplierId: 'REQUIRED' } });
    const s = C.supplierRow(id(q.supplierId));
    if (!s || !C.supplierVisible(ctx, s)) fail(404, 'NOT_FOUND', 'غير موجود');
    const from = dateQ(q.from, 'from'); const to = dateQ(q.to, 'to') || C.today();
    const ledger = q.ledger === 'advance' ? 'advance' : 'ap';
    const bf = ctx.access.sqlFilter('e.branch_id', q.branchId);
    const cur = id(q.currencyId);
    const w = [bf.sql, 'e.supplier_id = ?', 'e.ledger = ?']; const p = [...bf.params, s.id, ledger];
    if (cur) { w.push('e.currency_id = ?'); p.push(cur); }
    const sign = ledger === 'ap' ? (d, c) => D.sub(c, d) : (d, c) => D.sub(d, c);
    const op = from ? db.prepare(`SELECT dec_sum(debit_fc) dfc, dec_sum(credit_fc) cfc, dec_sum(debit) d, dec_sum(credit) c FROM pur_ap_entries e WHERE ${w.join(' AND ')} AND e.entry_date < ?`).get(...p, from) : {};
    let bal = D.canonical(sign(op.d || '0', op.c || '0')); let balFc = cur ? D.canonical(sign(op.dfc || '0', op.cfc || '0')) : null;
    const rows = [{ date: from || '', number: '', kind: 'opening', description: '', currency: '', debitFc: null, creditFc: null, debit: null, credit: null, balanceFc: balFc, balance: bal }];
    for (const e of db.prepare(`SELECT e.*, c.code cur FROM pur_ap_entries e JOIN currencies c ON c.id = e.currency_id WHERE ${w.join(' AND ')}${from ? ' AND e.entry_date >= ?' : ''} AND e.entry_date <= ? ORDER BY e.entry_date, e.id`).all(...p, ...(from ? [from] : []), to)) {
      bal = D.canonical(D.add(bal, sign(e.debit, e.credit)));
      if (cur) balFc = D.canonical(D.add(balFc, sign(e.debit_fc, e.credit_fc)));
      const j = e.journal_id ? db.prepare('SELECT gl_number FROM pur_journals WHERE id = ?').get(e.journal_id) : null;
      rows.push({ date: e.entry_date, number: e.doc_number, kind: e.doc_kind, description: e.description || '', due: e.due_date, currency: e.cur, debitFc: e.debit_fc, creditFc: e.credit_fc, debit: e.debit, credit: e.credit,
        balanceFc: balFc, balance: bal, glNumber: j ? j.gl_number : null, doc: docLink(e) });
    }
    return { columns: [col('date', 'date'), col('number'), col('kind', 'text', { i18n: 'pur.ap.' }), col('description'), col('due', 'date'), col('currency'), col('debitFc', 'fc'), col('creditFc', 'fc'),
      ...(cur ? [col('balanceFc', 'fc')] : []), col('debit', 'amount'), col('credit', 'amount'), col('balance', 'amount'), col('glNumber')], rows, totals: { debit: sum(rows.slice(1), 'debit'), credit: sum(rows.slice(1), 'credit') },
      meta: { supplier: { code: s.code, nameAr: s.name_ar, nameEn: s.name_en }, from, to, ledger, currency: cur ? C.cur(cur).code : null, closing: bal, closingFc: balFc } };
  }
  function docLink(e) {
    if (['invoice', 'debit_note', 'credit_note'].includes(e.doc_kind)) return { type: 'invoice', id: e.doc_id };
    if (['payment', 'advance'].includes(e.doc_kind)) return { type: 'payment', id: e.doc_id };
    if (e.doc_kind === 'reversal') { const i = db.prepare('SELECT id FROM pur_invoices WHERE number = ?').get(e.doc_number); if (i) return { type: 'invoice', id: i.id }; const p = db.prepare('SELECT id FROM pur_payments WHERE number = ?').get(e.doc_number); return p ? { type: 'payment', id: p.id } : null; }
    return null;
  }
  // 13) الدفعات المقدمة غير المسواة
  function advances(ctx, q) {
    const { w, p } = scope(ctx, q, 'p.branch_id', 'p.supplier_id');
    w.push("p.status = 'posted'", "p.advance_amount <> '0'");
    const rows = db.prepare(`SELECT p.*, s.code s_code, s.name_ar, s.name_en, c.code cur FROM pur_payments p JOIN pur_suppliers s ON s.id = p.supplier_id JOIN currencies c ON c.id = p.currency_id WHERE ${w.join(' AND ')} ORDER BY p.pay_date`).all(...p)
      .map((x) => { const r = M.payments.advanceRemaining(x); return { number: x.number, date: x.pay_date, supplier: x.s_code, supplierName: nm(x), currency: x.cur, advance: x.advance_amount, remaining: r.fc, remainingBase: r.base, reason: x.advance_reason, doc: { type: 'payment', id: x.id } }; })
      .filter((r) => D.gt(r.remaining, '0'));
    return { columns: [col('number'), col('date', 'date'), col('supplier'), col('supplierName'), col('currency'), col('advance', 'fc'), col('remaining', 'fc'), col('remainingBase', 'amount'), col('reason')], rows, totals: { remainingBase: sum(rows, 'remainingBase') } };
  }
  // 14) المدفوعات
  function paymentsReport(ctx, q) {
    const { w, p } = scope(ctx, q, 'p.branch_id', 'p.supplier_id');
    w.push("p.status = 'posted'");
    range(q, w, p, 'p.pay_date');
    if (id(q.treasuryId)) { w.push('p.treasury_id = ?'); p.push(id(q.treasuryId)); }
    const rows = db.prepare(`SELECT p.*, s.code s_code, s.name_ar, s.name_en, t.code t_code, c.code cur, j.gl_number FROM pur_payments p JOIN pur_suppliers s ON s.id = p.supplier_id JOIN treasuries t ON t.id = p.treasury_id
      JOIN currencies c ON c.id = p.currency_id LEFT JOIN pur_journals j ON j.id = p.journal_id WHERE ${w.join(' AND ')} ORDER BY p.pay_date, p.id`).all(...p)
      .map((x) => ({ number: x.number, date: x.pay_date, supplier: x.s_code, supplierName: nm(x), treasury: x.t_code, reference: x.reference, currency: x.cur, amount: x.amount, advance: x.advance_amount, base: x.base_amount, glNumber: x.gl_number, doc: { type: 'payment', id: x.id } }));
    return { columns: [col('number'), col('date', 'date'), col('supplier'), col('supplierName'), col('treasury'), col('reference'), col('currency'), col('amount', 'fc'), col('advance', 'fc'), col('base', 'amount'), col('glNumber')], rows, totals: { base: sum(rows, 'base') } };
  }
  // 15) مرتجعات المشتريات
  function returnsReport(ctx, q) {
    const { w, p } = scope(ctx, q, 't.branch_id', 't.supplier_id');
    w.push("t.status = 'posted'");
    range(q, w, p, 't.return_date');
    const rows = db.prepare(`SELECT x.*, t.id tid, t.number, t.return_date, t.reason, s.code s_code, s.name_ar, s.name_en, r.number receipt_number, i.code item_code, i.name_ar i_name_ar, i.name_en i_name_en
      FROM pur_return_lines x JOIN pur_returns t ON t.id = x.return_id JOIN pur_suppliers s ON s.id = t.supplier_id JOIN pur_receipts r ON r.id = t.receipt_id JOIN pur_receipt_lines rl ON rl.id = x.receipt_line_id
      JOIN inv_items i ON i.id = rl.item_id WHERE ${w.join(' AND ')} ORDER BY t.return_date, t.id, x.line_no`).all(...p).map((x) => {
      const credited = db.prepare(`SELECT dec_sum(il.base_qty) q FROM pur_invoice_lines il JOIN pur_invoices i ON i.id = il.invoice_id WHERE il.return_line_id = ? AND i.status = 'posted'`).get(x.id).q || '0';
      return { number: x.number, date: x.return_date, supplier: x.s_code, supplierName: nm(x), receipt: x.receipt_number, item: x.item_code, itemName: nm(x, 'i_'), qty: x.base_qty, fromRejected: x.from_rejected ? 'yes' : 'no',
        receiptValue: x.grni_base, stockValue: x.stock_value, credited, reason: x.reason, doc: { type: 'return', id: x.tid } };
    });
    return { columns: [col('number'), col('date', 'date'), col('supplier'), col('supplierName'), col('receipt'), col('item'), col('itemName'), col('qty', 'qty'), col('fromRejected', 'text', { i18n: 'common.' }),
      col('receiptValue', 'amount'), col('stockValue', 'amount'), col('credited', 'qty'), col('reason')], rows, totals: { receiptValue: sum(rows, 'receiptValue'), stockValue: sum(rows, 'stockValue') } };
  }
  // 16) المصروفات الإضافية وتوزيعها
  function landedCosts(ctx, q) {
    const { w, p } = scope(ctx, q, 'i.branch_id', 'i.supplier_id');
    w.push("i.status = 'posted'");
    range(q, w, p, 'i.invoice_date');
    if (id(q.itemId)) { w.push('rl.item_id = ?'); p.push(id(q.itemId)); }
    const rows = db.prepare(`SELECT a.*, l.lc_type, l.lc_basis, i.id iid, i.number, i.invoice_date, c.code cur, s.code s_code, r.number receipt_number, it.code item_code, it.name_ar, it.name_en FROM pur_lc_allocations a
      JOIN pur_invoice_lines l ON l.id = a.invoice_line_id JOIN pur_invoices i ON i.id = l.invoice_id JOIN currencies c ON c.id = i.currency_id JOIN pur_suppliers s ON s.id = i.supplier_id
      JOIN pur_receipt_lines rl ON rl.id = a.receipt_line_id JOIN pur_receipts r ON r.id = rl.receipt_id JOIN inv_items it ON it.id = rl.item_id WHERE ${w.join(' AND ')} ORDER BY i.invoice_date, i.id, a.id`).all(...p)
      .map((a) => ({ number: a.number, date: a.invoice_date, supplier: a.s_code, type: a.lc_type, basis: a.lc_basis, receipt: a.receipt_number, item: a.item_code, itemName: nm(a), basisValue: a.basis_value,
        currency: a.cur, amount: a.amount, amountBase: a.amount_base, onhandBase: a.onhand_base, consumedBase: a.consumed_base, doc: { type: 'invoice', id: a.iid } }));
    return { columns: [col('number'), col('date', 'date'), col('supplier'), col('type', 'text', { i18n: 'pur.lc.' }), col('basis', 'text', { i18n: 'pur.basis.' }), col('receipt'), col('item'), col('itemName'),
      col('basisValue', 'num'), col('currency'), col('amount', 'fc'), col('amountBase', 'amount'), col('onhandBase', 'amount'), col('consumedBase', 'amount')], rows,
      totals: { amountBase: sum(rows, 'amountBase'), onhandBase: sum(rows, 'onhandBase'), consumedBase: sum(rows, 'consumedBase') } };
  }
  // 18) مطابقة حسابات الموردين والمستلم غير المفوتر مع الأستاذ
  function reconciliation(ctx, q) {
    const asOf = dateQ(q.asOf, 'asOf') || C.today();
    const s = C.settings();
    const bf = ctx.access.sqlFilter('e.branch_id', q.branchId); const gf = ctx.access.sqlFilter('g.branch_id', q.branchId);
    const sub = db.prepare(`SELECT e.branch_id, e.account_id, e.ledger, dec_sum(e.debit) d, dec_sum(e.credit) c FROM pur_ap_entries e WHERE ${bf.sql} AND e.entry_date <= ? GROUP BY e.branch_id, e.account_id, e.ledger`).all(...bf.params, asOf);
    const grni = db.prepare(`SELECT r.branch_id, dec_sum(m.value) v FROM pur_grni_moves m JOIN pur_receipt_lines rl ON rl.id = m.receipt_line_id JOIN pur_receipts r ON r.id = rl.receipt_id WHERE ${ctx.access.sqlFilter('r.branch_id', q.branchId).sql} AND m.move_date <= ? GROUP BY r.branch_id`)
      .all(...ctx.access.sqlFilter('r.branch_id', q.branchId).params, asOf);
    const accs = new Set([...sub.map((r) => r.account_id), s.ap_account_id, s.advance_account_id,
      ...db.prepare('SELECT ap_account_id a FROM pur_supplier_groups UNION SELECT advance_account_id FROM pur_supplier_groups UNION SELECT ap_account_id FROM pur_suppliers UNION SELECT advance_account_id FROM pur_suppliers').all().map((r) => r.a)].filter(Boolean));
    // قيود المشتريات = مصدر purchasing + مستندات المخزون الصادرة من المشتريات؛ وغيرها (قيود يدوية/مخزون مباشر) يُعرض منفصلًا للمراجعة
    const PUR = `(g.source_type = 'purchasing' OR (g.source_type = 'inventory' AND (SELECT source_module FROM inv_documents WHERE id = g.source_id) = 'purchases')
      OR (g.source_type = 'treasury' AND EXISTS (SELECT 1 FROM pur_ap_entries x WHERE x.gl_source = 'treasury' AND x.journal_id = g.source_id AND x.account_id = g.account_id)))`;   // [v1.3.0 A1] الاستردادات
    const glRows = (ids) => (ids.length ? db.prepare(`SELECT g.branch_id, g.account_id, ${PUR} pur, dec_sum(g.debit) d, dec_sum(g.credit) c FROM gl_entries g WHERE ${gf.sql} AND g.posting_date <= ? AND g.source_type <> 'carry_forward'
      AND g.account_id IN (${ids.map(() => '?').join(',')}) GROUP BY g.branch_id, g.account_id, pur`).all(...gf.params, asOf, ...ids) : []);
    const gl = glRows([...accs, ...(s.grni_account_id ? [s.grni_account_id] : [])]);
    const key = (b, a) => `${b}|${a}`;
    const rows = new Map();
    const acc = (a) => db.prepare('SELECT code, name_ar, name_en FROM accounts WHERE id = ?').get(a);
    const branch = (b) => db.prepare('SELECT code FROM branches WHERE id = ?').get(b).code;
    const row = (b, a, role) => { const k = key(b, a); if (!rows.has(k)) { const x = acc(a); rows.set(k, { branch: branch(b), account: x.code, accountName: { ar: x.name_ar, en: x.name_en }, role, subledger: '0', gl: '0', glOther: '0' }); } return rows.get(k); };
    for (const r of sub) { const x = row(r.branch_id, r.account_id, r.ledger); x.subledger = D.canonical(D.add(x.subledger, r.ledger === 'ap' ? D.sub(r.c, r.d) : D.sub(r.d, r.c))); }
    for (const r of grni) if (s.grni_account_id) { const x = row(r.branch_id, s.grni_account_id, 'grni'); x.subledger = D.canonical(D.add(x.subledger, r.v)); }
    for (const r of gl) {
      const role = r.account_id === s.grni_account_id ? 'grni' : r.account_id === s.advance_account_id || db.prepare('SELECT 1 FROM pur_ap_entries WHERE account_id = ? AND ledger = \'advance\' LIMIT 1').get(r.account_id) ? 'advance' : 'ap';
      const x = row(r.branch_id, r.account_id, role); const k = r.pur ? 'gl' : 'glOther';
      x[k] = D.canonical(D.add(x[k], role === 'advance' ? D.sub(r.d, r.c) : D.sub(r.c, r.d)));
    }
    const out = [...rows.values()].map((x) => ({ ...x, glTotal: D.canonical(D.add(x.gl, x.glOther)), difference: D.canonical(D.sub(x.gl, x.subledger)),
      status: !D.eq(x.gl, x.subledger) ? 'difference' : D.isZero(x.glOther) ? 'ok' : 'other_sources' }))
      .sort((a, b) => a.branch.localeCompare(b.branch) || a.account.localeCompare(b.account));
    return { columns: [col('branch'), col('account'), col('accountName'), col('role', 'text', { i18n: 'pur.role.' }), col('subledger', 'amount'), col('gl', 'amount'), col('difference', 'amount'),
      col('glOther', 'amount'), col('glTotal', 'amount'), col('status', 'text', { i18n: 'pur.recon.' })],
      rows: out, totals: {}, meta: { asOf }, reconciled: out.every((x) => x.status === 'ok'),   // [v1.2.1 FIX-08] قيود من مصادر أخرى على حساب المراقبة = غير مطابق (لا تُعتبر سليمة تلقائيًا)
      otherSources: out.some((x) => x.status === 'other_sources') };
  }

  const REPORTS = {
    'open-requisitions': openRequisitions, 'open-orders': openOrders, 'supplier-performance': supplierPerformance, 'rfq-comparison': rfqComparison, 'price-history': priceHistory,
    purchases, 'receipt-status': receiptStatus, variances, unmatched, aging, due, statement, advances, payments: paymentsReport, returns: returnsReport, 'landed-costs': landedCosts,
    expenses, reconciliation, commitments,
  };
  const ACCOUNT_REPORTS = ['aging', 'due', 'statement', 'advances', 'reconciliation'];
  function run(ctx, name, q = {}) {
    const fn = REPORTS[name];
    if (!fn) fail(404, 'NOT_FOUND', 'تقرير غير موجود');
    if (!ctx.access.can('purchasing_reports.view') && !(ACCOUNT_REPORTS.includes(name) && ctx.access.can('purchasing_supplier_accounts.view'))) fail(403, 'FORBIDDEN', 'لا تملك صلاحية تنفيذ هذه العملية');
    const r = fn(ctx, q);
    r.report = name; r.baseCurrency = C.base().code; r.generatedAt = new Date().toISOString();
    r.meta = { from: q.from || null, to: q.to || null, ...(r.meta || {}) };
    const sc = ctx.access.scope(q.branchId && q.branchId !== 'all' ? q.branchId : 'all');
    r.scope = { all: sc.all, branches: sc.all ? [] : db.prepare(`SELECT code FROM branches WHERE id IN (${(sc.ids || []).map(() => '?').join(',') || 'NULL'}) ORDER BY code`).all(...(sc.ids || [])).map((b) => b.code) };
    return r;
  }

  /** الطباعة والتصدير: عناوين مترجمة، قيم منسقة للطباعة، وخلايا رقمية حقيقية في Excel. */
  function table(r, lang) {
    const t = (k, v) => services.i18n.t(lang, k, v);
    const kinds = { qty: 'quantity', amount: 'amount', fc: 'amount', price: 'unit_price', pct: 'rate', num: null };
    const fmt = (c, v) => {
      if (v == null || v === '') return '';
      if (c.type in kinds) return kinds[c.type] ? D.format(v, kinds[c.type], c.type === 'amount' ? r.baseCurrency : undefined) : String(v);
      if (c.type === 'int') return String(v);
      if (v && typeof v === 'object' && 'ar' in v) return lang === 'ar' ? v.ar : v.en;
      if (c.i18n) return t(c.i18n + v);
      return String(v);
    };
    const isNum = (c) => c.type in kinds || c.type === 'int';
    const header = r.columns.map((c) => t(c.label, c.labelArgs));
    const rows = r.rows.map((row) => r.columns.map((c) => fmt(c, row[c.key])));
    const xrows = r.rows.map((row) => r.columns.map((c) => (isNum(c) && row[c.key] != null && row[c.key] !== '' ? { num: String(row[c.key]) } : fmt(c, row[c.key]))));
    if (Object.keys(r.totals || {}).length) {
      rows.push(r.columns.map((c, i) => (i === 0 ? t('pur.total') : r.totals[c.key] != null ? fmt(c, r.totals[c.key]) : '')));
      xrows.push(r.columns.map((c, i) => (i === 0 ? t('pur.total') : r.totals[c.key] != null ? { num: r.totals[c.key] } : '')));
    }
    const company = services.company.get() || {};
    const m = r.meta || {};
    const meta = [
      `${t('fs.company')}: ${lang === 'ar' ? company.nameAr || company.name_ar || '' : company.nameEn || company.name_en || ''}`,
      `${t('fs.branches')}: ${r.scope.all ? t('ledger.allBranches') : r.scope.branches.join(' / ')}`,
      ...(m.supplier ? [`${t('pur.col.supplier')}: ${m.supplier.code} ${lang === 'ar' ? m.supplier.nameAr : m.supplier.nameEn}`] : []),
      ...(m.from || m.to ? [`${t('fs.period')}: ${m.from || '…'} → ${m.to || '…'}`] : []), ...(m.asOf ? [`${t('fs.asOf')}: ${m.asOf}`] : []),
      `${t('fs.currency')}: ${m.currency || r.baseCurrency}`, `${t('fs.issuedAt')}: ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC`,
      ...(r.report === 'reconciliation' ? [r.reconciled ? t('pur.recon.allOk') : t('pur.recon.hasDiff'), ...(r.otherSources ? [t('pur.recon.otherNote')] : [])] : []), ...(r.notGl ? [t('pur.notGlNote')] : []),
    ];
    return { title: t('pur.report.' + r.report), meta, columns: header, rows, xrows };
  }

  /** لوحة المؤشرات والتنبيهات. */
  function summary(ctx) {
    const today = C.today(); const month = today.slice(0, 7) + '-01';
    const q = {};
    const bf = (c) => ctx.access.sqlFilter(c);
    const sf = (c) => C.supplierSql(ctx, c);
    const cnt = (sql, ...p) => db.prepare(sql).get(...p).n;
    const b1 = bf('r.branch_id'); const b2 = bf('o.branch_id'); const s2 = sf('o.supplier_id'); const b3 = bf('i.branch_id'); const s3 = sf('i.supplier_id');
    const items = openItems(ctx, q, today);
    const soon = C.addDays(today, C.settings().due_soon_days);
    const parts = items.flatMap((i) => partsOf(i).map((pt) => ({ id: i.id, pt })));
    const apBal = db.prepare(`SELECT dec_sum(e.credit) c, dec_sum(e.debit) d FROM pur_ap_entries e WHERE ${bf('e.branch_id').sql} AND e.ledger = 'ap' AND ${sf('e.supplier_id').sql}`).get(...bf('e.branch_id').params, ...sf('e.supplier_id').params);
    const advRows = advances(ctx, q).rows;
    const grni = db.prepare(`SELECT dec_sum(m.value) v FROM pur_grni_moves m JOIN pur_receipt_lines rl ON rl.id = m.receipt_line_id JOIN pur_receipts r ON r.id = rl.receipt_id WHERE ${b1.sql}`).get(...b1.params).v || '0';
    const pays = db.prepare(`SELECT dec_sum(p.base_amount) v FROM pur_payments p WHERE ${bf('p.branch_id').sql} AND p.status = 'posted' AND p.pay_date >= ?`).get(...bf('p.branch_id').params, month).v || '0';
    const open = orderLines(ctx, q).filter((r) => D.gt(r.remaining, '0'));
    const canMoney = ctx.access.can('purchasing_supplier_accounts.view') || ctx.access.can('purchasing_reports.view');
    return {
      baseCurrency: C.base().code, today,
      requisitionsPending: cnt(`SELECT count(*) n FROM pur_requisitions r WHERE ${b1.sql} AND r.status IN ('submitted', 'under_review')`, ...b1.params),
      ordersPending: cnt(`SELECT count(*) n FROM pur_orders o WHERE ${b2.sql} AND ${s2.sql} AND o.status = 'submitted'`, ...b2.params, ...s2.params),
      openOrders: cnt(`SELECT count(*) n FROM pur_orders o WHERE ${b2.sql} AND ${s2.sql} AND o.status IN ('approved', 'confirmed', 'partial')`, ...b2.params, ...s2.params),
      lateOrders: new Set(open.filter((r) => r.late === 'yes').map((r) => r.orderId)).size,
      draftReceipts: cnt(`SELECT count(*) n FROM pur_receipts r WHERE ${b1.sql} AND r.status = 'draft'`, ...b1.params),
      invoiceExceptions: cnt(`SELECT count(*) n FROM pur_invoices i WHERE ${b3.sql} AND ${s3.sql} AND i.status = 'draft' AND i.match_status = 'exception'`, ...b3.params, ...s3.params),
      draftInvoices: cnt(`SELECT count(*) n FROM pur_invoices i WHERE ${b3.sql} AND ${s3.sql} AND i.status = 'draft'`, ...b3.params, ...s3.params),
      ...(canMoney ? {
        commitments: sum(open, 'remainingBase'), apBalance: D.canonical(D.sub(apBal.c || '0', apBal.d || '0')),
        // B7: بالأقساط — المبلغ مجموع الأقساط في الحالة، والعدد عدد الفواتير التي لها قسط فيها
        overdue: sum(parts.filter((x) => x.pt.due < today).map((x) => x.pt).concat([{ openBase: '0' }]), 'openBase'), overdueCount: new Set(parts.filter((x) => x.pt.due < today).map((x) => x.id)).size,
        dueSoon: sum(parts.filter((x) => x.pt.due >= today && x.pt.due <= soon).map((x) => x.pt).concat([{ openBase: '0' }]), 'openBase'), dueSoonCount: new Set(parts.filter((x) => x.pt.due >= today && x.pt.due <= soon).map((x) => x.id)).size,
        advances: sum(advRows, 'remainingBase'), grni: D.canonical(grni), paymentsThisMonth: D.canonical(pays),
      } : {}),
    };
  }

  return { run, table, summary, REPORTS: Object.keys(REPORTS) };
}

module.exports = { createReports };
