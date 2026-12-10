'use strict';
const { HttpError } = require('../../core/errors');

/**
 * تقارير التصنيع (30 تقريرًا) ولوحة المتابعة — كلها من البيانات المرحّلة الفعلية (لا أرقام ثابتة):
 * كل تقرير ⇒ { columns: [{ key, label, type }], rows, totals, meta }؛ الصف قد يحمل doc = { type, id } للرجوع إلى المستند الأصلي.
 * الفلاتر المشتركة: الفترة (from/to أو asOf)، الفرع، المنتج، أمر الإنتاج، مركز التكلفة، مركز الإنتاج، المرحلة.
 * الطباعة بالعربية والإنجليزية والتصدير إلى Excel بخلايا رقمية حقيقية (table()).
 */
function createReports(services, C, BOM, O, X, K) {
  const { db, decimal: D } = services;
  const { fail } = C;
  const id = (v) => (v == null || v === '' ? null : C.idOf(v, 'id'));
  const dq = (v, n) => (v == null || v === '' ? null : C.date(v, n));
  const col = (key, type = 'text', extra = {}) => ({ key, label: 'mfg.col.' + key, type, ...extra });
  const nm = (r, p = '') => ({ ar: r[p + 'name_ar'], en: r[p + 'name_en'] });
  const sum = (rows, k) => C.sumOf(rows, k);
  const totalsOf = (rows, keys) => Object.fromEntries(keys.map((k) => [k, sum(rows, k)]));

  /** نطاق الأوامر: الفرع (صلاحية)، المنتج، الأمر، مركز التكلفة. */
  function orderScope(ctx, q, a = 'o') {
    const bf = ctx.access.sqlFilter(`${a}.branch_id`, q.branchId);
    const w = [bf.sql]; const p = [...bf.params];
    if (id(q.productItemId)) { w.push(`${a}.product_item_id = ?`); p.push(id(q.productItemId)); }
    if (id(q.orderId)) { w.push(`${a}.id = ?`); p.push(id(q.orderId)); }
    if (id(q.costCenterId)) { w.push(`${a}.cost_center_id = ?`); p.push(id(q.costCenterId)); }
    return { w, p };
  }
  const range = (q, w, p, c) => { const f = dq(q.from, 'from'); const t = dq(q.to, 'to'); if (f) { w.push(`${c} >= ?`); p.push(f); } if (t) { w.push(`${c} <= ?`); p.push(t); } return { from: f, to: t }; };
  const ORDER_SQL = 'SELECT o.*, i.code item_code, i.name_ar, i.name_en, b.code branch_code FROM mfg_orders o JOIN inv_items i ON i.id = o.product_item_id JOIN branches b ON b.id = o.branch_id';
  const orderRow = (o) => ({ doc: { type: 'order', id: o.id }, number: o.number || `#${o.id}`, status: o.status, branch: o.branch_code, product: o.item_code, productName: nm(o), qtyPlanned: o.qty_planned,
    orderDate: o.order_date, dueDate: o.due_date, priority: o.priority });

  // 1–3 الأوامر، المفتوحة، المتأخرة
  function ordersReport(ctx, q, mode = 'all') {
    const { w, p } = orderScope(ctx, q);
    if (mode === 'open') { w.push(`o.status IN (${O.OPEN.map(() => '?').join(',')})`); p.push(...O.OPEN); }
    if (mode === 'late') { w.push(`o.status IN (${O.ACTIVE.map(() => '?').join(',')}) AND o.due_date < ?`); p.push(...O.ACTIVE, C.today()); }
    if (q.status && mode === 'all') { w.push('o.status = ?'); p.push(String(q.status)); }
    range(q, w, p, 'o.order_date');
    const rows = db.prepare(`${ORDER_SQL} WHERE ${w.join(' AND ')} ORDER BY o.due_date IS NULL, o.due_date, o.id`).all(...p).map((o) => {
      const rc = O.received(o.id);
      return { ...orderRow(o), received: rc.good, damaged: rc.damaged, remaining: D.gt(o.qty_planned, rc.processed) ? C.sub(o.qty_planned, rc.processed) : '0', wip: C.wipBalance(o.id),
        stdUnitCost: o.std_unit_cost, daysLate: o.due_date && o.due_date < C.today() ? Math.round((Date.parse(C.today()) - Date.parse(o.due_date)) / 86400000) : null };
    });
    return { columns: [col('number'), col('status', 'text', { i18n: 'mfg.status.' }), col('branch'), col('product'), col('productName'), col('orderDate', 'date'), col('dueDate', 'date'),
      col('priority', 'text', { i18n: 'mfg.priority.' }), col('qtyPlanned', 'qty'), col('received', 'qty'), col('remaining', 'qty'), col('wip', 'amount'), ...(mode === 'late' ? [col('daysLate', 'int')] : [])],
    rows, totals: totalsOf(rows, ['qtyPlanned', 'received', 'remaining', 'wip']) };
  }
  // 4 خطة الإنتاج
  function plan(ctx, q) {
    const { w, p } = orderScope(ctx, q);
    w.push(`o.status IN (${O.ACTIVE.map(() => '?').join(',')})`); p.push(...O.ACTIVE);
    range(q, w, p, 'o.due_date');
    const rows = db.prepare(`${ORDER_SQL} WHERE ${w.join(' AND ')} ORDER BY o.due_date IS NULL, o.due_date, CASE o.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, o.id`).all(...p).map((o) => {
      const rc = O.received(o.id);
      const remaining = D.gt(o.qty_planned, rc.processed) ? C.sub(o.qty_planned, rc.processed) : '0';
      const mats = O.materialsView(o).filter((m) => !m.extra);
      return { ...orderRow(o), startDate: o.start_date, remaining, stdRemaining: o.std_unit_cost ? C.amt(D.mul(remaining, o.std_unit_cost)) : null,
        materialsRemaining: C.amt(D.sum(mats.map((m) => D.mul(m.remaining, m.stdUnitCost)).concat(['0']))) };
    });
    return { columns: [col('number'), col('status', 'text', { i18n: 'mfg.status.' }), col('product'), col('productName'), col('priority', 'text', { i18n: 'mfg.priority.' }), col('startDate', 'date'),
      col('dueDate', 'date'), col('qtyPlanned', 'qty'), col('remaining', 'qty'), col('stdRemaining', 'amount'), col('materialsRemaining', 'amount')], rows, totals: totalsOf(rows, ['qtyPlanned', 'remaining', 'stdRemaining', 'materialsRemaining']) };
  }
  // 5–6 احتياجات المواد والنقص
  function requirements(ctx, q, shortOnly = false) {
    const m = O.mrp(ctx, { branchId: q.branchId, orderIds: id(q.orderId) ? String(id(q.orderId)) : undefined, productItemIdFilter: q.productItemId, asOf: q.asOf, multi: q.multi === '0' ? '0' : '1' });
    const rows = m.rows.filter((r) => !shortOnly || D.gt(r.shortage, '0')).map((r) => ({ level: r.level, item: r.item.code, itemName: { ar: r.item.nameAr, en: r.item.nameEn }, warehouse: r.warehouse ? r.warehouse.code : '',
      required: r.required, onHand: r.onHand, reserved: r.reserved, available: r.available, shortage: r.shortage, suggested: r.suggested, action: r.action, sources: r.sources }));
    return { columns: [col('level', 'int'), col('item'), col('itemName'), col('warehouse'), col('required', 'qty'), col('onHand', 'qty'), col('reserved', 'qty'), col('available', 'qty'), col('shortage', 'qty'),
      col('suggested', 'qty'), col('action', 'text', { i18n: 'mfg.mrpAction.' }), col('sources')], rows, totals: {}, meta: { asOf: m.asOf }, notGl: true };
  }
  // 7 استهلاك المواد حسب الأمر، 9 المرتجعات، 19 تكلفة المواد المباشرة
  function materialFacts(ctx, q, kinds = ['issue', 'return']) {
    const { w, p } = orderScope(ctx, q);
    w.push("d.status = 'posted'", `d.kind IN (${kinds.map(() => '?').join(',')})`); p.push(...kinds);
    range(q, w, p, 'd.doc_date');
    if (id(q.itemId)) { w.push('l.item_id = ?'); p.push(id(q.itemId)); }
    return db.prepare(`SELECT l.*, d.kind, d.number doc_number, d.id did, d.doc_date, d.stage_id, o.number order_number, o.id oid, i.code item_code, i.name_ar, i.name_en, w.code wh_code
      FROM mfg_material_lines l JOIN mfg_material_docs d ON d.id = l.doc_id JOIN mfg_orders o ON o.id = d.order_id JOIN inv_items i ON i.id = l.item_id JOIN inv_warehouses w ON w.id = d.warehouse_id
      WHERE ${w.join(' AND ')} ORDER BY d.doc_date, d.id, l.line_no`).all(...p);
  }
  function consumption(ctx, q) {
    const g = new Map();
    for (const r of materialFacts(ctx, q)) {
      const k = `${r.oid}|${r.item_id}`;
      const x = g.get(k) || { doc: { type: 'order', id: r.oid }, order: r.order_number, item: r.item_code, itemName: nm(r), issued: '0', returned: '0', net: '0', value: '0' };
      if (r.kind === 'issue') { x.issued = C.add(x.issued, r.base_qty); x.value = C.add(x.value, r.value); } else { x.returned = C.add(x.returned, r.base_qty); x.value = C.sub(x.value, r.value); }
      x.net = C.sub(x.issued, x.returned); g.set(k, x);
    }
    const rows = [...g.values()];
    return { columns: [col('order'), col('item'), col('itemName'), col('issued', 'qty'), col('returned', 'qty'), col('net', 'qty'), col('value', 'amount')], rows, totals: totalsOf(rows, ['value']) };
  }
  function returnsReport(ctx, q) {
    const rows = materialFacts(ctx, q, ['return']).map((r) => ({ doc: { type: 'material', id: r.did }, number: r.doc_number, date: r.doc_date, order: r.order_number, warehouse: r.wh_code, item: r.item_code,
      itemName: nm(r), qty: r.base_qty, value: r.value }));
    return { columns: [col('number'), col('date', 'date'), col('order'), col('warehouse'), col('item'), col('itemName'), col('qty', 'qty'), col('value', 'amount')], rows, totals: totalsOf(rows, ['qty', 'value']) };
  }
  function directMaterial(ctx, q) {
    const rows = materialFacts(ctx, q).map((r) => ({ doc: { type: 'material', id: r.did }, number: r.doc_number, kind: r.kind, date: r.doc_date, order: r.order_number, item: r.item_code, itemName: nm(r),
      qty: r.kind === 'issue' ? r.base_qty : C.neg(r.base_qty), value: r.kind === 'issue' ? r.value : C.neg(r.value), stage: r.stage_id ? C.stageRow(r.stage_id).code : '' }));
    return { columns: [col('number'), col('kind', 'text', { i18n: 'mfg.kind.' }), col('date', 'date'), col('order'), col('stage'), col('item'), col('itemName'), col('qty', 'qty'), col('value', 'amount')],
      rows, totals: totalsOf(rows, ['value']) };
  }
  // 8 مقارنة المعياري والفعلي للمواد، 24 انحرافات المواد، 25 انحرافات العمالة، 23 انحرافات التكلفة
  function scopedOrders(ctx, q) {
    const { w, p } = orderScope(ctx, q);
    w.push("o.status NOT IN ('draft', 'cancelled')");
    const f = dq(q.from, 'from'); const t = dq(q.to, 'to');
    if (f || t) { w.push(`EXISTS (SELECT 1 FROM mfg_wip_moves m WHERE m.order_id = o.id${f ? ' AND m.move_date >= ?' : ''}${t ? ' AND m.move_date <= ?' : ''})`); if (f) p.push(f); if (t) p.push(t); }
    return db.prepare(`${ORDER_SQL} WHERE ${w.join(' AND ')} ORDER BY o.id`).all(...p);
  }
  const vrow = (r) => ({ doc: { type: 'order', id: r.orderId }, order: r.orderNumber, type: r.type, item: r.item ? r.item.code : '', stage: r.stage ? r.stage.code : '', costCenter: r.costCenter ? r.costCenter.code : '',
    qtyStd: r.qtyStd ?? r.hoursStd ?? null, qtyActual: r.qtyActual ?? r.hoursActual ?? null, std: r.std, actual: r.actual, diff: r.diff, pct: r.pct, reason: r.reason || '' });
  const VCOLS = [col('order'), col('type', 'text', { i18n: 'mfg.var.' }), col('item'), col('stage'), col('costCenter'), col('qtyStd', 'qty'), col('qtyActual', 'qty'), col('std', 'amount'), col('actual', 'amount'),
    col('diff', 'amount'), col('pct', 'pct'), col('reason')];
  function varianceRows(ctx, q, types) {
    const rows = [];
    for (const o of scopedOrders(ctx, q)) for (const r of K.variances(ctx, o.id, { skipPerm: true }).rows) if (types.includes(r.type) && !(D.isZero(r.std) && D.isZero(r.actual))) rows.push(vrow(r));
    return { columns: VCOLS, rows, totals: totalsOf(rows, ['std', 'actual', 'diff']) };
  }
  function materialStdActual(ctx, q) {
    const rows = [];
    for (const o of scopedOrders(ctx, q)) {
      const v = K.variances(ctx, o.id, { skipPerm: true });
      for (const r of v.rows.filter((x) => x.type === 'material_qty')) {
        const pr = v.rows.find((x) => x.type === 'material_price' && x.item && x.item.id === r.item.id && ((x.stage || {}).id || 0) === ((r.stage || {}).id || 0));
        rows.push({ doc: { type: 'order', id: o.id }, order: o.number, item: r.item.code, itemName: { ar: r.item.nameAr, en: r.item.nameEn }, stage: r.stage ? r.stage.code : '', qtyStd: r.qtyStd, qtyActual: r.qtyActual,
          qtyDiff: C.sub(r.qtyActual, r.qtyStd), stdValue: r.std, actualValue: pr ? pr.actual : r.actual, diff: C.sub(pr ? pr.actual : r.actual, r.std) });
      }
    }
    return { columns: [col('order'), col('item'), col('itemName'), col('stage'), col('qtyStd', 'qty'), col('qtyActual', 'qty'), col('qtyDiff', 'qty'), col('stdValue', 'amount'), col('actualValue', 'amount'), col('diff', 'amount')],
      rows, totals: totalsOf(rows, ['stdValue', 'actualValue', 'diff']) };
  }
  function costVariances(ctx, q) {
    const rows = scopedOrders(ctx, q).map((o) => {
      const v = K.variances(ctx, o.id, { skipPerm: true });
      return { doc: { type: 'order', id: o.id }, order: o.number, product: o.item_code, productName: nm(o), status: o.status, basis: v.basis, ...v.totals };
    });
    const keys = ['materialPrice', 'materialQty', 'laborRate', 'laborEfficiency', 'machineRate', 'machineEfficiency', 'overhead', 'scrap', 'total'];
    return { columns: [col('order'), col('product'), col('productName'), col('status', 'text', { i18n: 'mfg.status.' }), col('basis', 'qty'), ...keys.map((k) => col(k, 'amount'))], rows, totals: totalsOf(rows, keys) };
  }
  // 10–12 الإنتاج التام، نصف التام، حسب المنتج؛ 14 حسب الفرع؛ 28 المنتجات الثانوية؛ 17 تكلفة الوحدة
  function receiptFacts(ctx, q, { kinds = ['main', 'co_product'], roles = null } = {}) {
    const { w, p } = orderScope(ctx, q);
    w.push("r.status = 'posted'", `l.kind IN (${kinds.map(() => '?').join(',')})`); p.push(...kinds);
    range(q, w, p, 'r.receipt_date');
    if (roles) { w.push(`coalesce((SELECT mfg_role FROM mfg_products WHERE item_id = l.item_id), '') IN (${roles.map(() => '?').join(',')})`); p.push(...roles); }
    if (id(q.stageId)) { w.push('r.stage_id = ?'); p.push(id(q.stageId)); }
    return db.prepare(`SELECT l.*, r.number rnum, r.id rid, r.receipt_date, r.stage_id, o.number order_number, o.id oid, o.branch_id, b.code branch_code, i.code item_code, i.name_ar, i.name_en, w.code wh_code
      FROM mfg_receipt_lines l JOIN mfg_receipts r ON r.id = l.receipt_id JOIN mfg_orders o ON o.id = r.order_id JOIN branches b ON b.id = o.branch_id JOIN inv_items i ON i.id = l.item_id
      LEFT JOIN inv_warehouses w ON w.id = l.warehouse_id WHERE ${w.join(' AND ')} ORDER BY r.receipt_date, r.id, l.line_no`).all(...p);
  }
  function productionLines(ctx, q, roles) {
    const rows = receiptFacts(ctx, q, { roles }).filter((r) => r.quality !== 'damaged').map((r) => ({ doc: { type: 'receipt', id: r.rid }, number: r.rnum, date: r.receipt_date, order: r.order_number, item: r.item_code, itemName: nm(r), kind: r.kind,
      quality: r.quality, warehouse: r.wh_code || '', qty: r.qty, value: r.value, unitCost: r.unit_cost }));
    return { columns: [col('number'), col('date', 'date'), col('order'), col('item'), col('itemName'), col('kind', 'text', { i18n: 'mfg.out.' }), col('quality', 'text', { i18n: 'mfg.quality.' }), col('warehouse'),
      col('qty', 'qty'), col('value', 'amount'), col('unitCost', 'price')], rows, totals: totalsOf(rows, ['qty', 'value']) };
  }
  function grouped(rows, keyFn, init) {
    const g = new Map();
    for (const r of rows) { const k = keyFn(r); const x = g.get(k) || init(r); x.qty = C.add(x.qty, r.quality === 'damaged' ? '0' : r.qty); x.damaged = C.add(x.damaged, r.quality === 'damaged' ? r.qty : '0'); x.value = C.add(x.value, r.value); g.set(k, x); }
    return [...g.values()].map((x) => ({ ...x, unitCost: D.isZero(x.qty) ? null : C.ucost(x.value, x.qty) }));
  }
  function byProduct(ctx, q) {
    const rows = grouped(receiptFacts(ctx, q, { kinds: ['main', 'co_product'] }), (r) => r.item_id, (r) => ({ product: r.item_code, productName: nm(r), qty: '0', damaged: '0', value: '0' }));
    return { columns: [col('product'), col('productName'), col('qty', 'qty'), col('damaged', 'qty'), col('value', 'amount'), col('unitCost', 'price')], rows, totals: totalsOf(rows, ['qty', 'damaged', 'value']) };
  }
  function byBranch(ctx, q) {
    const rows = grouped(receiptFacts(ctx, q), (r) => r.branch_id, (r) => ({ branch: r.branch_code, qty: '0', damaged: '0', value: '0' }));
    return { columns: [col('branch'), col('qty', 'qty'), col('damaged', 'qty'), col('value', 'amount'), col('unitCost', 'price')], rows, totals: totalsOf(rows, ['qty', 'damaged', 'value']) };
  }
  function byProducts(ctx, q) {
    const rows = receiptFacts(ctx, q, { kinds: ['by_product', 'scrap'] }).map((x) => ({ doc: { type: 'receipt', id: x.rid }, number: x.rnum, date: x.receipt_date, order: x.order_number, item: x.item_code,
      itemName: nm(x), kind: x.kind, quality: x.quality, warehouse: x.wh_code || '', qty: x.qty, value: x.value, unitCost: x.unit_cost }));
    return { columns: [col('number'), col('date', 'date'), col('order'), col('item'), col('itemName'), col('kind', 'text', { i18n: 'mfg.out.' }), col('warehouse'), col('qty', 'qty'), col('value', 'amount'),
      col('unitCost', 'price')], rows, totals: totalsOf(rows, ['qty', 'value']) };
  }
  function unitCost(ctx, q) {
    const { w, p } = orderScope(ctx, q);
    w.push("r.status = 'posted'"); range(q, w, p, 'r.receipt_date');
    const rows = db.prepare(`SELECT r.*, o.number order_number, i.code item_code, i.name_ar, i.name_en FROM mfg_receipts r JOIN mfg_orders o ON o.id = r.order_id JOIN inv_items i ON i.id = o.product_item_id
      WHERE ${w.join(' AND ')} ORDER BY r.receipt_date, r.id`).all(...p).map((r) => ({ doc: { type: 'receipt', id: r.id }, number: r.number, date: r.receipt_date, order: r.order_number, product: r.item_code, productName: nm(r),
      goodQty: r.good_qty, unitCost: r.unit_cost, stdUnitCost: r.std_unit_cost, diff: r.unit_cost && r.std_unit_cost ? D.canonical(D.sub(r.unit_cost, r.std_unit_cost)) : null,
      pct: r.unit_cost && r.std_unit_cost && !D.isZero(r.std_unit_cost) ? D.commit(D.div(D.mul(D.sub(r.unit_cost, r.std_unit_cost), '100'), r.std_unit_cost), 'rate') : null }));
    return { columns: [col('number'), col('date', 'date'), col('order'), col('product'), col('productName'), col('goodQty', 'qty'), col('unitCost', 'price'), col('stdUnitCost', 'price'), col('diff', 'price'), col('pct', 'pct')], rows, totals: {} };
  }
  // 13 الإنتاج حسب المرحلة (التكلفة لكل مرحلة)
  function byStage(ctx, q) {
    const { w, p } = orderScope(ctx, q);
    range(q, w, p, 'm.move_date');
    const g = new Map();
    for (const r of db.prepare(`SELECT m.stage_id, m.element, dec_sum(m.amount) a FROM mfg_wip_moves m JOIN mfg_orders o ON o.id = m.order_id WHERE ${w.join(' AND ')} GROUP BY m.stage_id, m.element`).all(...p)) {
      const k = r.stage_id || 0;
      const x = g.get(k) || { stage: r.stage_id ? C.stageRow(r.stage_id).code : '—', stageName: r.stage_id ? nm(C.stageRow(r.stage_id)) : null, material: '0', labor: '0', machine: '0', overhead: '0', transfer: '0', relieved: '0', balance: '0' };
      if (['material', 'labor', 'machine', 'overhead', 'transfer'].includes(r.element)) x[r.element] = C.add(x[r.element], r.a); else x.relieved = C.sub(x.relieved, r.a);
      x.balance = C.add(x.balance, r.a); g.set(k, x);
    }
    const good = new Map(db.prepare(`SELECT r.stage_id, dec_sum(l.qty) q FROM mfg_receipt_lines l JOIN mfg_receipts r ON r.id = l.receipt_id JOIN mfg_orders o ON o.id = r.order_id
      WHERE r.status = 'posted' AND l.kind = 'main' AND l.quality <> 'damaged' AND ${orderScope(ctx, q).w.join(' AND ')} GROUP BY r.stage_id`).all(...orderScope(ctx, q).p).map((r) => [r.stage_id || 0, r.q]));
    const rows = [...g.entries()].map(([k, x]) => ({ ...x, qty: good.get(k) || '0' }));
    return { columns: [col('stage'), col('stageName'), col('material', 'amount'), col('labor', 'amount'), col('machine', 'amount'), col('overhead', 'amount'), col('transfer', 'amount'), col('relieved', 'amount'),
      col('balance', 'amount'), col('qty', 'qty')], rows, totals: totalsOf(rows, ['material', 'labor', 'machine', 'overhead', 'transfer', 'relieved', 'balance', 'qty']) };
  }
  // 15 الإنتاج تحت التشغيل (في تاريخ)، 16 تكلفة الأمر، 18 تكلفة المنتج
  function wip(ctx, q) {
    const asOf = dq(q.asOf, 'asOf') || C.today();
    const { w, p } = orderScope(ctx, q);
    w.push("o.status NOT IN ('draft', 'cancelled')");
    const rows = [];
    for (const o of db.prepare(`${ORDER_SQL} WHERE ${w.join(' AND ')} ORDER BY o.id`).all(...p)) {
      const e = O.wipByElement(o.id, asOf);
      const bal = C.wipBalance(o.id, { asOf });
      if (D.isZero(bal) && !Object.keys(e).length) continue;
      if (D.isZero(bal) && !O.ACTIVE.includes(o.status)) continue;
      rows.push({ ...orderRow(o), material: e.material || '0', labor: e.labor || '0', machine: e.machine || '0', overhead: e.overhead || '0',
        relieved: C.neg(C.add(C.add(C.add(e.output, e.byproduct), C.add(e.scrap, e.abnormal)), e.variance)), balance: bal, account: C.accBrief(o.wip_account_id).code });
    }
    return { columns: [col('number'), col('status', 'text', { i18n: 'mfg.status.' }), col('product'), col('productName'), col('material', 'amount'), col('labor', 'amount'), col('machine', 'amount'),
      col('overhead', 'amount'), col('relieved', 'amount'), col('balance', 'amount'), col('account')], rows, totals: totalsOf(rows, ['material', 'labor', 'machine', 'overhead', 'relieved', 'balance']), meta: { asOf } };
  }
  function orderCost(ctx, q) {
    const rows = scopedOrders(ctx, q).map((o) => {
      const s = K.costSheet(ctx, o.id);
      return { ...orderRow(o), received: s.received.good, material: s.added.material, labor: s.added.labor, machine: s.added.machine, overhead: s.added.overhead, total: s.totalAdded,
        output: C.add(s.relieved.output, s.relieved.byproduct), abnormal: s.relieved.abnormal, variance: s.relieved.variance, balance: s.wipBalance, actualUnitCost: s.actualUnitCost, stdUnitCost: s.stdUnitCost };
    });
    return { columns: [col('number'), col('status', 'text', { i18n: 'mfg.status.' }), col('product'), col('received', 'qty'), col('material', 'amount'), col('labor', 'amount'), col('machine', 'amount'), col('overhead', 'amount'),
      col('total', 'amount'), col('output', 'amount'), col('abnormal', 'amount'), col('variance', 'amount'), col('balance', 'amount'), col('actualUnitCost', 'price'), col('stdUnitCost', 'price')],
    rows, totals: totalsOf(rows, ['material', 'labor', 'machine', 'overhead', 'total', 'output', 'abnormal', 'variance', 'balance']) };
  }
  function productCost(ctx, q) {
    const g = new Map();
    for (const r of receiptFacts(ctx, q, { kinds: ['main'] })) {
      if (r.quality === 'damaged') continue;
      const x = g.get(r.item_id) || { product: r.item_code, productName: nm(r), qty: '0', value: '0', std: '0', orders: new Set() };
      x.qty = C.add(x.qty, r.qty); x.value = C.add(x.value, r.value); x.orders.add(r.oid);
      const o = O.orderRow(r.oid); if (o.std_unit_cost) x.std = C.add(x.std, C.amt(D.mul(r.qty, o.std_unit_cost)));
      g.set(r.item_id, x);
    }
    const rows = [...g.values()].map((x) => ({ product: x.product, productName: x.productName, orders: x.orders.size, qty: x.qty, value: x.value, unitCost: C.ucost(x.value, x.qty), stdValue: x.std,
      stdUnitCost: C.ucost(x.std, x.qty), diff: C.sub(x.value, x.std) }));
    return { columns: [col('product'), col('productName'), col('orders', 'int'), col('qty', 'qty'), col('value', 'amount'), col('unitCost', 'price'), col('stdValue', 'amount'), col('stdUnitCost', 'price'), col('diff', 'amount')],
      rows, totals: totalsOf(rows, ['qty', 'value', 'stdValue', 'diff']) };
  }
  // 20 تكلفة العمالة
  function laborCost(ctx, q) {
    const { w, p } = orderScope(ctx, q);
    w.push("t.status = 'posted'"); range(q, w, p, 't.entry_date');
    if (id(q.workCenterId)) { w.push('t.work_center_id = ?'); p.push(id(q.workCenterId)); }
    if (id(q.stageId)) { w.push('t.stage_id = ?'); p.push(id(q.stageId)); }
    const rows = db.prepare(`SELECT t.*, o.number order_number, wc.code wc_code, s.code stage_code FROM mfg_time_entries t JOIN mfg_orders o ON o.id = t.order_id JOIN mfg_work_centers wc ON wc.id = t.work_center_id
      LEFT JOIN mfg_stages s ON s.id = t.stage_id WHERE ${w.join(' AND ')} ORDER BY t.entry_date, t.id`).all(...p).map((t) => ({ doc: { type: 'time', id: t.id, orderId: t.order_id }, number: t.number, date: t.entry_date,
      order: t.order_number, stage: t.stage_code || '', workCenter: t.wc_code, laborHours: t.labor_hours, laborRate: t.labor_rate, laborCost: t.labor_cost, machineHours: t.machine_hours, machineCost: t.machine_cost, overhead: t.overhead_amount }));
    return { columns: [col('number'), col('date', 'date'), col('order'), col('stage'), col('workCenter'), col('laborHours', 'qty'), col('laborRate', 'price'), col('laborCost', 'amount'), col('machineHours', 'qty'),
      col('machineCost', 'amount'), col('overhead', 'amount')], rows, totals: totalsOf(rows, ['laborHours', 'laborCost', 'machineHours', 'machineCost', 'overhead']) };
  }
  // 21 التكاليف الصناعية غير المباشرة الفعلية، 22 التوزيع، 26 انحرافات التحميل
  function overheadCost(ctx, q) {
    const bf = ctx.access.sqlFilter('x.branch_id', q.branchId);
    const w = [bf.sql, "x.status = 'posted'"]; const p = [...bf.params];
    range(q, w, p, 'x.entry_date');
    if (id(q.workCenterId)) { w.push('x.work_center_id = ?'); p.push(id(q.workCenterId)); }
    if (id(q.costCenterId)) { w.push('x.cost_center_id = ?'); p.push(id(q.costCenterId)); }
    const rows = db.prepare(`SELECT x.*, wc.code wc_code, a.code acc_code, cc.code cc_code, al.number alloc FROM mfg_overhead_actuals x LEFT JOIN mfg_work_centers wc ON wc.id = x.work_center_id JOIN accounts a ON a.id = x.expense_account_id
      LEFT JOIN cost_centers cc ON cc.id = x.cost_center_id LEFT JOIN mfg_allocations al ON al.id = x.allocation_id WHERE ${w.join(' AND ')} ORDER BY x.entry_date, x.id`).all(...p)
      .map((x) => ({ doc: { type: 'overhead', id: x.id }, number: x.number, date: x.entry_date, category: x.category, workCenter: x.wc_code || '', costCenter: x.cc_code || '', account: x.acc_code, amount: x.amount, allocation: x.alloc || '' }));
    return { columns: [col('number'), col('date', 'date'), col('category', 'text', { i18n: 'mfg.cat.' }), col('workCenter'), col('costCenter'), col('account'), col('amount', 'amount'), col('allocation')], rows, totals: totalsOf(rows, ['amount']) };
  }
  function allocationsReport(ctx, q) {
    const bf = ctx.access.sqlFilter('a.branch_id', q.branchId);
    const w = [bf.sql, "a.status = 'posted'"]; const p = [...bf.params];
    range(q, w, p, 'a.entry_date');
    if (id(q.workCenterId)) { w.push('a.work_center_id = ?'); p.push(id(q.workCenterId)); }
    if (id(q.orderId)) { w.push('l.order_id = ?'); p.push(id(q.orderId)); }
    const rows = db.prepare(`SELECT l.*, a.number, a.entry_date, a.basis, a.rate, a.period_from, a.period_to, wc.code wc_code, o.number order_number, s.code stage_code FROM mfg_allocation_lines l JOIN mfg_allocations a ON a.id = l.allocation_id
      JOIN mfg_work_centers wc ON wc.id = a.work_center_id JOIN mfg_orders o ON o.id = l.order_id LEFT JOIN mfg_stages s ON s.id = l.stage_id WHERE ${w.join(' AND ')} ORDER BY a.id, l.id`).all(...p)
      .map((l) => ({ doc: { type: 'order', id: l.order_id }, number: l.number, date: l.entry_date, workCenter: l.wc_code, basis: l.basis, period: `${l.period_from} → ${l.period_to}`, order: l.order_number, stage: l.stage_code || '',
        basisQty: l.basis_qty, rate: l.rate, amount: l.amount }));
    return { columns: [col('number'), col('date', 'date'), col('workCenter'), col('basis', 'text', { i18n: 'mfg.basis.' }), col('period'), col('order'), col('stage'), col('basisQty', 'qty'), col('rate', 'price'), col('amount', 'amount')],
      rows, totals: totalsOf(rows, ['amount']) };
  }
  function absorption(ctx, q) {
    const bf = ctx.access.sqlFilter('w.branch_id', q.branchId);
    const f = dq(q.from, 'from') || '0000-01-01'; const t = dq(q.to, 'to') || '9999-12-31';
    const rows = db.prepare(`SELECT w.* FROM mfg_work_centers w WHERE ${bf.sql}${id(q.workCenterId) ? ' AND w.id = ?' : ''} ORDER BY w.code`).all(...bf.params, ...(id(q.workCenterId) ? [id(q.workCenterId)] : [])).map((w) => {
      const actual = db.prepare("SELECT dec_sum(amount) a FROM mfg_overhead_actuals WHERE work_center_id = ? AND status = 'posted' AND entry_date BETWEEN ? AND ?").get(w.id, f, t).a || '0';
      const std = db.prepare("SELECT dec_sum(overhead_amount) oh, dec_sum(machine_cost) mc FROM mfg_time_entries WHERE work_center_id = ? AND status = 'posted' AND entry_date BETWEEN ? AND ?").get(w.id, f, t);
      const outQ = db.prepare(`SELECT dec_sum(m.amount) a FROM mfg_wip_moves m JOIN mfg_receipts r ON m.source_kind = 'receipt' AND r.id = m.source_id WHERE m.element = 'overhead' AND r.status = 'posted' AND m.move_date BETWEEN ? AND ?
        AND m.stage_id IN (SELECT stage_id FROM mfg_order_operations WHERE order_id = m.order_id AND work_center_id = ?)`).get(f, t, w.id).a || '0';
      const alloc = db.prepare("SELECT dec_sum(total_amount) a FROM mfg_allocations WHERE work_center_id = ? AND status = 'posted' AND entry_date BETWEEN ? AND ?").get(w.id, f, t).a || '0';
      const applied = C.add(C.add(std.oh, outQ), alloc);
      const diff = C.sub(applied, actual);
      return { workCenter: w.code, workCenterName: nm(w), basis: w.overhead_basis, rate: w.overhead_rate, actual, applied, machineApplied: std.mc || '0', diff,
        state: D.isZero(diff) ? 'balanced' : D.gt(diff, '0') ? 'over' : 'under' };
    }).filter((r) => !D.isZero(r.actual) || !D.isZero(r.applied));
    return { columns: [col('workCenter'), col('workCenterName'), col('basis', 'text', { i18n: 'mfg.basis.' }), col('rate', 'price'), col('actual', 'amount'), col('applied', 'amount'), col('machineApplied', 'amount'),
      col('diff', 'amount'), col('state', 'text', { i18n: 'mfg.absorb.' })], rows, totals: totalsOf(rows, ['actual', 'applied', 'machineApplied', 'diff']) };
  }
  // 27 الهالك الطبيعي وغير الطبيعي
  function scrap(ctx, q) {
    const { w, p } = orderScope(ctx, q);
    w.push("r.status = 'posted'"); range(q, w, p, 'r.receipt_date');
    const rows = db.prepare(`SELECT r.*, o.number order_number, i.code item_code, i.name_ar, i.name_en FROM mfg_receipts r JOIN mfg_orders o ON o.id = r.order_id JOIN inv_items i ON i.id = o.product_item_id
      WHERE ${w.join(' AND ')} ORDER BY r.receipt_date, r.id`).all(...p).map((r) => {
      const d = JSON.parse(r.cost_detail);
      return { doc: { type: 'receipt', id: r.id }, number: r.number, date: r.receipt_date, order: r.order_number, product: r.item_code, processed: r.processed_qty, goodQty: r.good_qty, damaged: r.damaged_qty,
        stdPct: d.normalSpoilagePct || '0', actualPct: D.isZero(r.processed_qty) ? '0' : D.commit(D.div(D.mul(r.damaged_qty, '100'), r.processed_qty), 'rate'), normal: r.normal_spoilage_qty, abnormal: r.abnormal_qty,
        abnormalValue: r.abnormal_value, byproductValue: r.byproduct_value };
    });
    return { columns: [col('number'), col('date', 'date'), col('order'), col('product'), col('processed', 'qty'), col('goodQty', 'qty'), col('damaged', 'qty'), col('stdPct', 'pct'), col('actualPct', 'pct'),
      col('normal', 'qty'), col('abnormal', 'qty'), col('abnormalValue', 'amount'), col('byproductValue', 'amount')], rows, totals: totalsOf(rows, ['processed', 'goodQty', 'damaged', 'normal', 'abnormal', 'abnormalValue', 'byproductValue']) };
  }
  // 29 مقارنة تكلفة الإنتاج بين الفترات
  function periods(ctx, q) {
    const g = new Map();
    for (const r of receiptFacts(ctx, q, { kinds: ['main'] })) {
      if (r.quality === 'damaged') continue;
      const per = r.receipt_date.slice(0, 7); const k = `${per}|${r.item_id}`;
      const x = g.get(k) || { period: per, product: r.item_code, productName: nm(r), qty: '0', value: '0' };
      x.qty = C.add(x.qty, r.qty); x.value = C.add(x.value, r.value); g.set(k, x);
    }
    const rows = [...g.values()].sort((a, b) => a.product.localeCompare(b.product) || a.period.localeCompare(b.period));
    let prev = null;
    for (const r of rows) {
      r.unitCost = C.ucost(r.value, r.qty);
      r.change = prev && prev.product === r.product ? D.canonical(D.sub(r.unitCost, prev.unitCost)) : null;
      r.changePct = r.change != null && !D.isZero(prev.unitCost) ? D.commit(D.div(D.mul(r.change, '100'), prev.unitCost), 'rate') : null;
      prev = r;
    }
    return { columns: [col('period'), col('product'), col('productName'), col('qty', 'qty'), col('value', 'amount'), col('unitCost', 'price'), col('change', 'price'), col('changePct', 'pct')], rows, totals: totalsOf(rows, ['qty', 'value']) };
  }
  // 30 مطابقة WIP مع الأستاذ
  function reconciliation(ctx, q) {
    const asOf = dq(q.asOf, 'asOf') || C.today();
    const bf = ctx.access.sqlFilter('o.branch_id', q.branchId);
    const sub = db.prepare(`SELECT o.branch_id, o.wip_account_id acc, dec_sum(m.amount) a FROM mfg_wip_moves m JOIN mfg_orders o ON o.id = m.order_id WHERE ${bf.sql} AND m.move_date <= ? GROUP BY o.branch_id, o.wip_account_id`).all(...bf.params, asOf);
    const accs = new Set([...sub.map((r) => r.acc), C.settings().wip_account_id, ...db.prepare('SELECT DISTINCT wip_account_id a FROM mfg_products WHERE wip_account_id IS NOT NULL').all().map((r) => r.a)].filter(Boolean));
    const gf = ctx.access.sqlFilter('g.branch_id', q.branchId);
    const rows = new Map();
    const row = (b, a) => { const k = `${b}|${a}`; if (!rows.has(k)) rows.set(k, { branchId: b, branch: C.brief('branches', b).code, account: C.accBrief(a).code, accountName: { ar: C.accBrief(a).nameAr, en: C.accBrief(a).nameEn }, subledger: '0', gl: '0', glOther: '0' }); return rows.get(k); };
    for (const r of sub) row(r.branch_id, r.acc).subledger = r.a;
    if (accs.size) {
      const ids = [...accs];
      for (const r of db.prepare(`SELECT g.branch_id, g.account_id, (g.source_type = 'manufacturing' OR (g.source_type = 'inventory' AND (SELECT source_module FROM inv_documents WHERE id = g.source_id) = 'manufacturing')) mine,
          dec_sum(g.debit) d, dec_sum(g.credit) c FROM gl_entries g WHERE ${gf.sql} AND g.account_id IN (${ids.map(() => '?').join(',')}) AND g.posting_date <= ? AND g.source_type <> 'carry_forward' GROUP BY g.branch_id, g.account_id, mine`).all(...gf.params, ...ids, asOf)) {
        const x = row(r.branch_id, r.account_id); const v = C.sub(r.d, r.c);
        if (r.mine) x.gl = C.add(x.gl, v); else x.glOther = C.add(x.glOther, v);
      }
    }
    const out = [...rows.values()].map((x) => ({ ...x, difference: C.sub(x.gl, x.subledger), glTotal: C.add(x.gl, x.glOther), status: !D.eq(x.gl, x.subledger) ? 'difference' : D.isZero(x.glOther) ? 'ok' : 'other_sources' }));
    return { columns: [col('branch'), col('account'), col('accountName'), col('subledger', 'amount'), col('gl', 'amount'), col('difference', 'amount'), col('glOther', 'amount'), col('glTotal', 'amount'), col('status', 'text', { i18n: 'mfg.recon.' })],
      rows: out, totals: {}, meta: { asOf }, reconciled: out.every((x) => x.status !== 'difference'), otherSources: out.some((x) => x.status === 'other_sources') };
  }

  const REPORTS = {
    orders: (c, q) => ordersReport(c, q, 'all'), 'open-orders': (c, q) => ordersReport(c, q, 'open'), 'late-orders': (c, q) => ordersReport(c, q, 'late'), plan,
    requirements: (c, q) => requirements(c, q, false), shortages: (c, q) => requirements(c, q, true), consumption, 'material-std-actual': materialStdActual, 'material-returns': returnsReport,
    finished: (c, q) => productionLines(c, q, ['finished']), 'semi-finished': (c, q) => productionLines(c, q, ['semi_finished']), 'by-product': byProduct, 'by-stage': byStage, 'by-branch': byBranch,
    wip, 'order-cost': orderCost, 'unit-cost': unitCost, 'product-cost': productCost, 'direct-material': directMaterial, 'labor-cost': laborCost, overhead: overheadCost, allocations: allocationsReport,
    'cost-variances': costVariances, 'material-variances': (c, q) => varianceRows(c, q, ['material_price', 'material_qty']),
    'labor-variances': (c, q) => varianceRows(c, q, ['labor_rate', 'labor_efficiency', 'machine_rate', 'machine_efficiency']), absorption, scrap, 'by-products': byProducts, periods, reconciliation,
  };
  const GROUPS = {
    production: ['orders', 'open-orders', 'late-orders', 'plan', 'requirements', 'shortages', 'finished', 'semi-finished', 'by-product', 'by-stage', 'by-branch'],
    materials: ['consumption', 'material-std-actual', 'material-returns', 'direct-material', 'scrap', 'by-products'],
    costs: ['wip', 'order-cost', 'unit-cost', 'product-cost', 'labor-cost', 'overhead', 'allocations', 'periods', 'reconciliation'],
    variances: ['cost-variances', 'material-variances', 'labor-variances', 'absorption'],
  };
  function run(ctx, name, q = {}) {
    const fn = REPORTS[name];
    if (!fn) fail(404, 'NOT_FOUND', 'تقرير غير موجود');
    if (!ctx.access.can('mfg_reports.view')) throw new HttpError(403, 'FORBIDDEN', 'لا تملك صلاحية تنفيذ هذه العملية');
    const r = fn(ctx, q);
    r.report = name; r.baseCurrency = C.base().code; r.generatedAt = new Date().toISOString();
    r.meta = { from: q.from || null, to: q.to || null, ...(r.meta || {}) };
    if (id(q.productItemId)) r.meta.product = BOM.itemBrief(id(q.productItemId));
    if (id(q.orderId)) r.meta.order = (O.orderRow(id(q.orderId)) || {}).number || null;
    const sc = ctx.access.scope(q.branchId && q.branchId !== 'all' ? q.branchId : 'all');
    r.scope = { all: sc.all, branches: sc.all ? [] : db.prepare(`SELECT code FROM branches WHERE id IN (${(sc.ids || []).map(() => '?').join(',') || 'NULL'}) ORDER BY code`).all(...(sc.ids || [])).map((b) => b.code) };
    return r;
  }
  /** الطباعة والتصدير: عناوين مترجمة، قيم منسقة للطباعة، وخلايا رقمية حقيقية في Excel. */
  function table(r, lang) {
    const t = (k, v) => services.i18n.t(lang, k, v);
    const kinds = { qty: 'quantity', amount: 'amount', price: 'unit_cost', pct: 'rate' };
    const fmt = (c, v) => {
      if (v == null || v === '') return '';
      if (c.type in kinds) return D.format(v, kinds[c.type], c.type === 'amount' ? r.baseCurrency : undefined);
      if (c.type === 'int') return String(v);
      if (v && typeof v === 'object' && 'ar' in v) return lang === 'ar' ? v.ar : v.en;
      if (c.i18n) return t(c.i18n + v);
      return String(v);
    };
    const isNum = (c) => c.type in kinds || c.type === 'int';
    const header = r.columns.map((c) => t(c.label));
    const rows = r.rows.map((row) => r.columns.map((c) => fmt(c, row[c.key])));
    const xrows = r.rows.map((row) => r.columns.map((c) => (isNum(c) && row[c.key] != null && row[c.key] !== '' ? { num: String(row[c.key]) } : fmt(c, row[c.key]))));
    if (Object.keys(r.totals || {}).length) {
      rows.push(r.columns.map((c, i) => (i === 0 ? t('mfg.total') : r.totals[c.key] != null ? fmt(c, r.totals[c.key]) : '')));
      xrows.push(r.columns.map((c, i) => (i === 0 ? t('mfg.total') : r.totals[c.key] != null ? { num: r.totals[c.key] } : '')));
    }
    const company = services.company.get() || {};
    const m = r.meta || {};
    const meta = [
      `${t('fs.company')}: ${lang === 'ar' ? company.nameAr || company.name_ar || '' : company.nameEn || company.name_en || ''}`,
      `${t('fs.branches')}: ${r.scope.all ? t('ledger.allBranches') : r.scope.branches.join(' / ')}`,
      ...(m.product ? [`${t('mfg.col.product')}: ${m.product.code} ${lang === 'ar' ? m.product.nameAr : m.product.nameEn}`] : []), ...(m.order ? [`${t('mfg.col.order')}: ${m.order}`] : []),
      ...(m.from || m.to ? [`${t('fs.period')}: ${m.from || '…'} → ${m.to || '…'}`] : []), ...(m.asOf ? [`${t('fs.asOf')}: ${m.asOf}`] : []),
      `${t('fs.currency')}: ${r.baseCurrency}`, `${t('fs.issuedAt')}: ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC`,
      ...(r.report === 'reconciliation' ? [r.reconciled ? t('mfg.recon.allOk') : t('mfg.recon.hasDiff'), ...(r.otherSources ? [t('mfg.recon.otherNote')] : [])] : []), ...(r.notGl ? [t('mfg.notGlNote')] : []),
    ];
    return { title: t('mfg.report.' + r.report), meta, columns: header, rows, xrows };
  }

  /** لوحة متابعة التصنيع: كلها من البيانات الفعلية بفلتر الفترة والفرع والمنتج. */
  function summary(ctx, q = {}) {
    const today = C.today();
    const from = dq(q.from, 'from') || today.slice(0, 7) + '-01'; const to = dq(q.to, 'to') || today;
    const qq = { from, to, ...(id(q.branchId) ? { branchId: String(id(q.branchId)) } : {}), ...(id(q.productItemId) ? { productItemId: String(id(q.productItemId)) } : {}) };
    const { w, p } = orderScope(ctx, qq);
    const count = (extra, ...a) => db.prepare(`SELECT count(*) n FROM mfg_orders o WHERE ${w.join(' AND ')} AND ${extra}`).get(...p, ...a).n;
    const open = count(`o.status IN (${O.OPEN.map(() => '?').join(',')})`, ...O.OPEN);
    const inProgress = count("o.status IN ('in_progress', 'partial')");
    const late = count(`o.status IN (${O.ACTIVE.map(() => '?').join(',')}) AND o.due_date < ?`, ...O.ACTIVE, today);
    const facts = receiptFacts(ctx, qq, { kinds: ['main', 'co_product'] });
    const good = facts.filter((r) => r.quality !== 'damaged');
    const qty = sum(good.filter((r) => r.kind === 'main'), 'qty');
    const value = sum(good, 'value');
    const mainValue = sum(good.filter((r) => r.kind === 'main'), 'value');
    const damaged = sum(facts.filter((r) => r.quality === 'damaged'), 'qty');
    const wipRows = db.prepare(`SELECT o.id FROM mfg_orders o WHERE ${w.join(' AND ')} AND o.status NOT IN ('draft', 'cancelled')`).all(...p);
    const wipValue = C.sumOf(wipRows.map((o) => C.wipBalance(o.id)));
    const mat = db.prepare(`SELECT dec_sum(m.amount) a FROM mfg_wip_moves m JOIN mfg_orders o ON o.id = m.order_id WHERE ${w.join(' AND ')} AND m.element = 'material' AND m.move_date BETWEEN ? AND ?`).get(...p, from, to).a || '0';
    const closed = db.prepare(`SELECT o.product_item_id, i.code, i.name_ar, i.name_en, dec_sum(o.close_variance) v FROM mfg_orders o JOIN inv_items i ON i.id = o.product_item_id WHERE ${w.join(' AND ')} AND o.status = 'closed' AND o.close_date BETWEEN ? AND ? GROUP BY o.product_item_id`).all(...p, from, to);
    const abnormal = db.prepare(`SELECT dec_sum(r.abnormal_value) a FROM mfg_receipts r JOIN mfg_orders o ON o.id = r.order_id WHERE ${w.join(' AND ')} AND r.status = 'posted' AND r.receipt_date BETWEEN ? AND ?`).get(...p, from, to).a || '0';
    const byProd = grouped(good.filter((r) => r.kind === 'main'), (r) => r.item_id, (r) => ({ productItemId: r.item_id, product: r.item_code, productName: nm(r), qty: '0', damaged: '0', value: '0' }))
      .sort((a, b) => D.cmp(b.qty, a.qty)).slice(0, 5);
    const byBr = grouped(good, (r) => r.branch_id, (r) => ({ branch: r.branch_code, qty: '0', damaged: '0', value: '0' })).sort((a, b) => a.branch.localeCompare(b.branch));
    const byCc = db.prepare(`SELECT o.cost_center_id cc, dec_sum(m.amount) a FROM mfg_wip_moves m JOIN mfg_orders o ON o.id = m.order_id WHERE ${w.join(' AND ')} AND m.element IN ('material', 'labor', 'machine', 'overhead')
      AND m.move_date BETWEEN ? AND ? GROUP BY o.cost_center_id`).all(...p, from, to).map((r) => ({ costCenter: r.cc ? C.brief('cost_centers', r.cc).code : '—', amount: r.a }));
    const s = C.settings();
    return {
      baseCurrency: C.base().code, today, from, to, branchId: qq.branchId || null, productItemId: qq.productItemId || null,
      openOrders: open, inProgress, lateOrders: late, producedQty: qty, producedValue: value, wipValue, unitCost: D.isZero(qty) ? null : C.ucost(mainValue, qty), materialConsumed: mat,
      scrapRatio: D.isZero(C.add(qty, damaged)) ? null : D.commit(D.div(D.mul(damaged, '100'), C.add(qty, damaged)), 'rate'), damagedQty: damaged, abnormalValue: abnormal,
      closedVariance: C.sumOf(closed, 'v'), topProducts: byProd, topVariances: closed.filter((r) => !D.isZero(r.v)).sort((a, b) => D.cmp(D.abs(b.v), D.abs(a.v))).slice(0, 5)
        .map((r) => ({ productItemId: r.product_item_id, product: r.code, productName: nm(r), variance: r.v })),
      byBranch: byBr.map((b) => ({ branch: b.branch, qty: b.qty, value: b.value })), byCostCenter: byCc,
      setupMissing: !s.wip_account_id || !s.labor_applied_account_id || !s.overhead_applied_account_id || !s.variance_account_id,
    };
  }

  return { run, table, summary, REPORTS: Object.keys(REPORTS), GROUPS };
}

module.exports = { createReports };
