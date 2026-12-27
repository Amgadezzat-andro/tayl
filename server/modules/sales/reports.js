'use strict';
const { HttpError } = require('../../core/errors');

/**
 * تقارير العملاء والمبيعات والرقابة (32 تقريرًا) ولوحة المتابعة. كل تقرير يحترم نطاق الفروع ونطاق العملاء، وكل قيمة نص عشري
 * من القاعدة (dec_sum) أو المحرك العشري — لا Number. التصدير بخلايا رقمية حقيقية (core/xlsx).
 * مصادر الحقيقة: الحساب الفرعي للعملاء (sal_ar_entries) المرتبط بالقيود، والتسويات، وسطور المستندات المرحّلة،
 * ومطابقتها مع الأستاذ (gl_entries) لكل حساب مراقبة وفرع. لا بيانات تجريبية ولا أرقام ثابتة.
 * المبالغ بالعملة الأساسية: صافي الفاتورة من المبلغ الأساسي المحفوظ لكل سطر، والمرتجعات والإشعارات بسعر مستندها.
 */
function createReports(services, C, M) {
  const { db } = services;
  const { fail, D } = C;
  const id = (v) => (/^\d{1,15}$/.test(String(v ?? '')) ? Number(v) : null);
  const dateQ = (v, name) => { if (v == null || v === '') return null; if (!C.DATE_RE.test(String(v))) throw new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { [name]: 'INVALID' } }); return String(v); };
  const nm = (r, p = '') => ({ ar: r[p + 'name_ar'], en: r[p + 'name_en'] });
  const col = (key, type = 'text', extra = {}) => ({ key, label: 'sal.col.' + key, type, ...extra });
  const sum = (rows, k) => D.canonical(D.sum(rows.map((r) => r[k] || '0').concat(['0'])));
  const add = (a, b) => D.canonical(D.add(a || '0', b || '0'));
  const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
  const base = () => C.base().code;
  const toB = (x, rate) => C.amt(D.mul(x || '0', rate), base());
  function scope(ctx, q, bcol, ccol) {
    const w = []; const p = [];
    const bf = ctx.access.sqlFilter(bcol, q.branchId); w.push(bf.sql); p.push(...bf.params);
    if (ccol) { const cf = C.customerSql(ctx, ccol); w.push(cf.sql); p.push(...cf.params); if (id(q.customerId)) { w.push(`${ccol} = ?`); p.push(id(q.customerId)); } }
    return { w, p };
  }
  const range = (q, w, p, c) => { const f = dateQ(q.from, 'from'); const t = dateQ(q.to, 'to'); if (f) { w.push(`${c} >= ?`); p.push(f); } if (t) { w.push(`${c} <= ?`); p.push(t); } return { from: f, to: t }; };

  // ══ وقائع المبيعات: سطور الفواتير والإشعارات والمرتجعات المرحّلة بإشارة (المرتجع والدائن سالب) ══
  function facts(ctx, q, { kinds = ['invoice', 'debit_note', 'credit_note', 'return'] } = {}) {
    const out = [];
    const { w, p } = scope(ctx, q, 'i.branch_id', 'i.customer_id');
    w.push("i.status = 'posted'", 'i.is_opening = 0');
    range(q, w, p, 'i.invoice_date');
    if (id(q.currencyId)) { w.push('i.currency_id = ?'); p.push(id(q.currencyId)); }
    if (id(q.itemId)) { w.push('l.item_id = ?'); p.push(id(q.itemId)); }
    const ik = kinds.filter((k) => k !== 'return');
    if (ik.length) {
      for (const r of db.prepare(`SELECT l.*, i.kind, i.invoice_date d, i.number, i.id doc_id, i.rate, i.branch_id, i.customer_id, i.currency_id, b.code branch_code, c.code c_code, c.name_ar c_name_ar, c.name_en c_name_en,
          it.code item_code, it.name_ar it_name_ar, it.name_en it_name_en, cu.code cur FROM sal_invoice_lines l JOIN sal_invoices i ON i.id = l.invoice_id JOIN branches b ON b.id = i.branch_id
          JOIN sal_customers c ON c.id = i.customer_id JOIN currencies cu ON cu.id = i.currency_id LEFT JOIN inv_items it ON it.id = l.item_id
          WHERE ${w.join(' AND ')} AND i.kind IN (${ik.map(() => '?').join(',')})`).all(...p, ...ik)) {
        const s = r.kind === 'credit_note' ? -1 : 1;
        const sg = (x) => (s < 0 ? D.canonical(D.neg(x)) : D.canonical(x));
        const disc = D.add(r.discount, r.header_discount);
        out.push({ kind: r.kind, date: r.d, number: r.number, docId: r.doc_id, branchId: r.branch_id, branch: r.branch_code, customerId: r.customer_id, customer: r.c_code, customerName: nm(r, 'c_'),
          itemId: r.item_id, item: r.item_code || r.description || '', itemName: r.item_code ? nm(r, 'it_') : null, currency: r.cur, qty: r.kind === 'invoice' ? r.base_qty : '0',
          grossBase: sg(toB(r.gross, r.rate)), discountBase: sg(toB(disc, r.rate)), netBase: sg(r.base_net || toB(r.net, r.rate)), taxBase: sg(r.base_tax || toB(r.tax, r.rate)),
          costBase: r.kind === 'invoice' ? (r.cost || '0') : '0', taxCodeId: r.tax_code_id, unitPrice: r.unit_price, factor: r.factor, rate: r.rate, lineDiscount: r.discount, headerDiscount: r.header_discount, gross: r.gross });
      }
    }
    if (kinds.includes('return')) {
      const s2 = scope(ctx, q, 'r.branch_id', 'r.customer_id');
      s2.w.push("r.status = 'posted'");
      range(q, s2.w, s2.p, 'r.return_date');
      if (id(q.currencyId)) { s2.w.push('r.currency_id = ?'); s2.p.push(id(q.currencyId)); }
      if (id(q.itemId)) { s2.w.push('rl.item_id = ?'); s2.p.push(id(q.itemId)); }
      for (const r of db.prepare(`SELECT rl.*, r.return_date d, r.number, r.id doc_id, r.rate, r.branch_id, r.customer_id, r.reason, b.code branch_code, c.code c_code, c.name_ar c_name_ar, c.name_en c_name_en,
          it.code item_code, it.name_ar it_name_ar, it.name_en it_name_en, cu.code cur, il.tax_code_id, il.description il_desc FROM sal_return_lines rl JOIN sal_returns r ON r.id = rl.return_id
          JOIN sal_invoice_lines il ON il.id = rl.invoice_line_id JOIN branches b ON b.id = r.branch_id JOIN sal_customers c ON c.id = r.customer_id JOIN currencies cu ON cu.id = r.currency_id
          LEFT JOIN inv_items it ON it.id = rl.item_id WHERE ${s2.w.join(' AND ')}`).all(...s2.p)) {
        const neg = (x) => D.canonical(D.neg(x));
        out.push({ kind: 'return', date: r.d, number: r.number, docId: r.doc_id, branchId: r.branch_id, branch: r.branch_code, customerId: r.customer_id, customer: r.c_code, customerName: nm(r, 'c_'),
          itemId: r.item_id, item: r.item_code || r.il_desc || '', itemName: r.item_code ? nm(r, 'it_') : null, currency: r.cur, qty: neg(r.base_qty), returnedQty: r.base_qty,
          grossBase: neg(toB(r.gross, r.rate)), discountBase: neg(toB(r.discount, r.rate)), netBase: neg(toB(r.net, r.rate)), taxBase: neg(toB(r.tax, r.rate)), costBase: neg(r.cost || '0'),
          taxCodeId: r.tax_code_id, reason: r.reason, disposition: r.disposition });
      }
    }
    return out;
  }
  function group(rows, keyFn, init) {
    const by = new Map();
    for (const r of rows) {
      const k = keyFn(r);
      const g = by.get(k) || { ...init(r), docs: new Set(), qty: '0', grossBase: '0', discountBase: '0', netBase: '0', taxBase: '0', returnsBase: '0', creditsBase: '0', costBase: '0' };
      g.docs.add(`${r.kind}:${r.docId}`);
      g.qty = add(g.qty, r.qty); g.grossBase = add(g.grossBase, r.kind === 'invoice' || r.kind === 'debit_note' ? r.grossBase : '0');
      g.discountBase = add(g.discountBase, r.kind === 'invoice' ? r.discountBase : '0');
      if (r.kind === 'return') g.returnsBase = add(g.returnsBase, D.neg(r.netBase));
      if (r.kind === 'credit_note') g.creditsBase = add(g.creditsBase, D.neg(r.netBase));
      g.netBase = add(g.netBase, r.netBase); g.taxBase = add(g.taxBase, r.taxBase); g.costBase = add(g.costBase, r.costBase);
      by.set(k, g);
    }
    return [...by.values()].map((g) => ({ ...g, docs: g.docs.size, salesBase: D.canonical(D.sub(g.grossBase, g.discountBase)), totalBase: add(g.netBase, g.taxBase),
      marginBase: D.canonical(D.sub(g.netBase, g.costBase)) }));
  }
  const SUM_COLS = [col('docs', 'int'), col('qty', 'qty'), col('grossBase', 'amount'), col('discountBase', 'amount'), col('salesBase', 'amount'), col('returnsBase', 'amount'), col('creditsBase', 'amount'),
    col('netBase', 'amount'), col('taxBase', 'amount'), col('totalBase', 'amount')];
  const sumTotals = (rows) => Object.fromEntries(['qty', 'grossBase', 'discountBase', 'salesBase', 'returnsBase', 'creditsBase', 'netBase', 'taxBase', 'totalBase', 'costBase', 'marginBase'].map((k) => [k, sum(rows, k)]));

  // ══ تقارير المبيعات ══
  function invoicesReport(ctx, q) {
    const { w, p } = scope(ctx, q, 'i.branch_id', 'i.customer_id');
    w.push("i.status IN ('posted', 'reversed')");
    if (['invoice', 'credit_note', 'debit_note'].includes(q.kind)) { w.push('i.kind = ?'); p.push(q.kind); }
    range(q, w, p, 'i.invoice_date');
    if (id(q.currencyId)) { w.push('i.currency_id = ?'); p.push(id(q.currencyId)); }
    const rows = db.prepare(`SELECT i.*, c.code c_code, c.name_ar, c.name_en, cu.code cur, b.code branch_code FROM sal_invoices i JOIN sal_customers c ON c.id = i.customer_id JOIN currencies cu ON cu.id = i.currency_id
      JOIN branches b ON b.id = i.branch_id WHERE ${w.join(' AND ')} ORDER BY i.invoice_date, i.id`).all(...p).map((i) => ({ number: i.number, kind: i.kind, date: i.invoice_date, due: i.due_date,
      branch: i.branch_code, customer: i.c_code, customerName: nm(i), saleType: i.sale_type, currency: i.cur, total: i.total, totalBase: i.base_total, outstanding: M.invoices.outstanding(i),
      status: M.invoices.displayStatus(i), doc: { type: 'invoice', id: i.id } }));
    return { columns: [col('number'), col('kind', 'text', { i18n: 'sal.kind.' }), col('date', 'date'), col('due', 'date'), col('branch'), col('customer'), col('customerName'), col('saleType', 'text', { i18n: 'sal.saleType.' }),
      col('currency'), col('total', 'fc'), col('totalBase', 'amount'), col('outstanding', 'fc'), col('status', 'text', { i18n: 'sal.status.' })], rows, totals: { totalBase: sum(rows.filter((r) => r.status !== 'reversed'), 'totalBase') } };
  }
  const groupedSales = (keyFn, init, cols, sortKey) => (ctx, q) => {
    const rows = group(facts(ctx, q), keyFn, init).sort(sortKey);
    return { columns: [...cols, ...SUM_COLS], rows, totals: sumTotals(rows) };
  };
  const daily = groupedSales((r) => r.date, (r) => ({ date: r.date }), [col('date', 'date')], (a, b) => a.date.localeCompare(b.date));
  const monthly = groupedSales((r) => r.date.slice(0, 7), (r) => ({ month: r.date.slice(0, 7) }), [col('month')], (a, b) => a.month.localeCompare(b.month));
  const byCustomer = groupedSales((r) => r.customerId, (r) => ({ customer: r.customer, customerName: r.customerName }), [col('customer'), col('customerName')], (a, b) => D.cmp(b.netBase, a.netBase));
  const byBranch = groupedSales((r) => r.branchId, (r) => ({ branch: r.branch }), [col('branch')], (a, b) => a.branch.localeCompare(b.branch));
  function byItem(ctx, q) {
    const rows = group(facts(ctx, q), (r) => r.itemId || `d:${r.item}`, (r) => ({ item: r.item, itemName: r.itemName })).sort((a, b) => D.cmp(b.netBase, a.netBase));
    return { columns: [col('item'), col('itemName'), ...SUM_COLS, col('costBase', 'amount'), col('marginBase', 'amount')], rows, totals: sumTotals(rows) };
  }
  function byPeriod(ctx, q) {
    const g = ['day', 'month', 'quarter', 'year'].includes(q.period) ? q.period : 'month';
    const k = (d) => (g === 'day' ? d : g === 'month' ? d.slice(0, 7) : g === 'year' ? d.slice(0, 4) : `${d.slice(0, 4)}-Q${Math.floor((Number(d.slice(5, 7)) - 1) / 3) + 1}`);
    const rows = group(facts(ctx, q), (r) => k(r.date), (r) => ({ period: k(r.date) })).sort((a, b) => a.period.localeCompare(b.period));
    return { columns: [col('period'), ...SUM_COLS, col('costBase', 'amount'), col('marginBase', 'amount')], rows, totals: sumTotals(rows), meta: { period: g } };
  }
  function discounts(ctx, q) {
    const rows = facts(ctx, q, { kinds: ['invoice'] }).filter((r) => !D.isZero(r.lineDiscount) || !D.isZero(r.headerDiscount)).map((r) => ({ number: r.number, date: r.date, customer: r.customer, customerName: r.customerName,
      item: r.item, currency: r.currency, gross: r.gross, lineDiscount: r.lineDiscount, headerDiscount: r.headerDiscount, discountBase: r.discountBase,
      pct: D.isZero(r.gross) ? '0' : D.div(D.mul(D.add(r.lineDiscount, r.headerDiscount), '100'), r.gross), doc: { type: 'invoice', id: r.docId } }))
      .map((r) => ({ ...r, pct: C.amt(r.pct, base()) }));
    return { columns: [col('number'), col('date', 'date'), col('customer'), col('customerName'), col('item'), col('currency'), col('gross', 'fc'), col('lineDiscount', 'fc'), col('headerDiscount', 'fc'), col('pct', 'pct'), col('discountBase', 'amount')],
      rows, totals: { discountBase: sum(rows, 'discountBase') } };
  }
  function taxes(ctx, q) {
    const by = new Map();
    for (const r of facts(ctx, q)) {
      const k = r.taxCodeId || 0;
      const t = by.get(k) || { taxCodeId: k, base: '0', tax: '0', salesTax: '0', returnsTax: '0' };
      t.base = add(t.base, r.netBase); t.tax = add(t.tax, r.taxBase);
      if (D.isNegative(r.taxBase)) t.returnsTax = add(t.returnsTax, D.neg(r.taxBase)); else t.salesTax = add(t.salesTax, r.taxBase);
      by.set(k, t);
    }
    const rows = [...by.values()].map((t) => { const x = t.taxCodeId ? db.prepare('SELECT code, name_ar, name_en, rate FROM sal_tax_codes WHERE id = ?').get(t.taxCodeId) : null;
      return { taxCode: x ? x.code : '—', taxName: x ? nm(x) : null, rate: x ? x.rate : '0', taxable: t.base, salesTax: t.salesTax, returnsTax: t.returnsTax, netTax: t.tax }; })
      .sort((a, b) => a.taxCode.localeCompare(b.taxCode));
    return { columns: [col('taxCode'), col('taxName'), col('rate', 'pct'), col('taxable', 'amount'), col('salesTax', 'amount'), col('returnsTax', 'amount'), col('netTax', 'amount')], rows,
      totals: { taxable: sum(rows, 'taxable'), salesTax: sum(rows, 'salesTax'), returnsTax: sum(rows, 'returnsTax'), netTax: sum(rows, 'netTax') } };
  }
  function returnsReport(ctx, q) {
    const rows = facts(ctx, q, { kinds: ['return'] }).map((r) => ({ number: r.number, date: r.date, customer: r.customer, customerName: r.customerName, item: r.item, qty: r.returnedQty,
      disposition: r.disposition, netBase: D.canonical(D.neg(r.netBase)), taxBase: D.canonical(D.neg(r.taxBase)), costBase: D.canonical(D.neg(r.costBase)), reason: r.reason, doc: { type: 'return', id: r.docId } }));
    return { columns: [col('number'), col('date', 'date'), col('customer'), col('customerName'), col('item'), col('qty', 'qty'), col('disposition', 'text', { i18n: 'sal.disp.' }), col('netBase', 'amount'),
      col('taxBase', 'amount'), col('costBase', 'amount'), col('reason')], rows, totals: { qty: sum(rows, 'qty'), netBase: sum(rows, 'netBase'), taxBase: sum(rows, 'taxBase'), costBase: sum(rows, 'costBase') } };
  }
  function netSales(ctx, q) {
    const f = facts(ctx, q);
    const by = (k) => sum(f.filter((r) => r.kind === k), 'netBase');
    const salesGross = sum(f.filter((r) => r.kind === 'invoice'), 'grossBase'); const disc = sum(f.filter((r) => r.kind === 'invoice'), 'discountBase');
    const inv = by('invoice'); const ret = D.canonical(D.neg(by('return'))); const cn = D.canonical(D.neg(by('credit_note'))); const dn = by('debit_note');
    const cost = sum(f, 'costBase');
    const net = D.canonical(D.add(D.sub(D.sub(inv, ret), cn), dn));
    const rows = [{ line: 'gross', amount: salesGross }, { line: 'discounts', amount: D.canonical(D.neg(disc)) }, { line: 'invoices', amount: inv }, { line: 'returns', amount: D.canonical(D.neg(ret)) },
      { line: 'credit_notes', amount: D.canonical(D.neg(cn)) }, { line: 'debit_notes', amount: dn }, { line: 'net_sales', amount: net }, { line: 'cost', amount: D.canonical(D.neg(cost)) },
      { line: 'gross_margin', amount: D.canonical(D.sub(net, cost)) }];
    return { columns: [col('line', 'text', { i18n: 'sal.netline.' }), col('amount', 'amount')], rows, totals: {} };
  }
  function quantities(ctx, q) {
    const by = new Map();
    for (const r of facts(ctx, q, { kinds: ['invoice', 'return'] }).filter((x) => x.itemId)) {
      const g = by.get(r.itemId) || { item: r.item, itemName: r.itemName, sold: '0', returned: '0' };
      if (r.kind === 'invoice') g.sold = add(g.sold, r.qty); else g.returned = add(g.returned, r.returnedQty);
      by.set(r.itemId, g);
    }
    const rows = [...by.values()].map((g) => ({ ...g, net: D.canonical(D.sub(g.sold, g.returned)), unit: '' })).sort((a, b) => a.item.localeCompare(b.item));
    return { columns: [col('item'), col('itemName'), col('sold', 'qty'), col('returned', 'qty'), col('net', 'qty')], rows, totals: { sold: sum(rows, 'sold'), returned: sum(rows, 'returned'), net: sum(rows, 'net') } };
  }
  function orderLines(ctx, q) {
    const { w, p } = scope(ctx, q, 'o.branch_id', 'o.customer_id');
    w.push("o.status IN ('approved', 'in_progress', 'partial')");
    if (id(q.itemId)) { w.push('ol.item_id = ?'); p.push(id(q.itemId)); }
    return db.prepare(`SELECT ol.*, o.number, o.order_date, o.expected_date, o.rate, o.currency_id, c.code c_code, c.name_ar, c.name_en, i.code item_code, cu.code cur FROM sal_order_lines ol
      JOIN sal_orders o ON o.id = ol.order_id JOIN sal_customers c ON c.id = o.customer_id LEFT JOIN inv_items i ON i.id = ol.item_id JOIN currencies cu ON cu.id = o.currency_id
      WHERE ${w.join(' AND ')} ORDER BY coalesce(o.expected_date, o.order_date), o.id, ol.line_no`).all(...p).map((l) => {
      const tr = M.track(l);
      const remValue = C.amt(D.div(D.mul(l.total, tr.remaining), l.base_qty), l.cur);
      return { number: l.number, date: l.order_date, expected: l.expected_date, customer: l.c_code, customerName: nm(l), item: l.item_code || l.description, ordered: l.base_qty, delivered: tr.delivered,
        invoiced: tr.invoiced, remaining: tr.remaining, currency: l.cur, remainingValue: remValue, remainingBase: toB(remValue, l.rate),
        late: l.expected_date && l.expected_date < C.today() && D.gt(tr.remaining, '0') ? 'yes' : 'no', partial: !D.isZero(tr.executed) && D.gt(tr.remaining, '0') ? 'yes' : 'no', doc: { type: 'order', id: l.order_id } };
    });
  }
  const OL_COLS = [col('number'), col('date', 'date'), col('expected', 'date'), col('customer'), col('customerName'), col('item'), col('ordered', 'qty'), col('delivered', 'qty'), col('invoiced', 'qty'),
    col('remaining', 'qty'), col('currency'), col('remainingValue', 'fc'), col('remainingBase', 'amount'), col('late', 'text', { i18n: 'common.' })];
  function openOrders(ctx, q) { const rows = orderLines(ctx, q).filter((r) => D.gt(r.remaining, '0')); return { columns: OL_COLS, rows, totals: { remainingBase: sum(rows, 'remainingBase') }, notGl: true }; }
  function deliveryStatus(ctx, q) {
    const rows = orderLines(ctx, q).filter((r) => r.partial === 'yes' || r.late === 'yes' || D.gt(r.delivered, r.invoiced));
    // البضاعة المسلّمة غير المفوترة لكل مستند تسليم
    const { w, p } = scope(ctx, q, 'd.branch_id', 'd.customer_id');
    w.push("d.status = 'posted'", 'd.invoice_id IS NULL');
    const gd = db.prepare(`SELECT dl.id, d.id did, d.number, d.delivery_date, c.code c_code, c.name_ar, c.name_en, i.code item_code, dl.base_qty, (SELECT dec_sum(qty) FROM sal_gdni_moves WHERE delivery_line_id = dl.id) oq,
      (SELECT dec_sum(value) FROM sal_gdni_moves WHERE delivery_line_id = dl.id) ov FROM sal_delivery_lines dl JOIN sal_deliveries d ON d.id = dl.delivery_id JOIN sal_customers c ON c.id = d.customer_id
      JOIN inv_items i ON i.id = dl.item_id WHERE ${w.join(' AND ')}`).all(...p).filter((x) => x.oq && D.gt(x.oq, '0'))
      .map((x) => ({ number: x.number, date: x.delivery_date, expected: null, customer: x.c_code, customerName: nm(x), item: x.item_code, ordered: null, delivered: x.base_qty, invoiced: D.canonical(D.sub(x.base_qty, x.oq)),
        remaining: x.oq, currency: base(), remainingValue: null, remainingBase: x.ov, late: 'no', doc: { type: 'delivery', id: x.did } }));
    const all = [...rows, ...gd];
    return { columns: OL_COLS, rows: all, totals: { remainingBase: sum(all, 'remainingBase') }, notGl: true };
  }

  // ══ تقارير العملاء ══
  /** البنود المفتوحة حتى تاريخ: الفواتير والإشعارات المدينة بمستحقها، والدائن غير المخصص (سندات/إشعارات دائنة/مردودات). */
  function openItems(ctx, q, asOf) {
    const { w, p } = scope(ctx, q, 'i.branch_id', 'i.customer_id');
    w.push("i.status IN ('posted', 'reversed')", 'i.invoice_date <= ?'); p.push(asOf);
    if (id(q.currencyId)) { w.push('i.currency_id = ?'); p.push(id(q.currencyId)); }
    // المستند المعكوس يبقى مفتوحًا حتى تاريخ قيد عكسه (التاريخ المحاسبي، لا توقيت التنفيذ)
    const revInv = "(i.status = 'posted' OR (i.status = 'reversed' AND (SELECT entry_date FROM sal_journals WHERE id = i.reversal_journal_id) > ?))";
    const revRet = "(r.status = 'posted' OR (r.status = 'reversed' AND (SELECT entry_date FROM sal_journals WHERE id = r.reversal_journal_id) > ?))";
    const revRec = `(r.status = 'posted' OR (r.status = 'reversed' AND (SELECT j.entry_date FROM trs_vouchers v JOIN trs_journals j ON j.id = v.reversal_journal_id WHERE v.id = r.voucher_id) > ?)
      OR (r.status = 'bounced' AND (SELECT max(entry_date) FROM sal_ar_entries WHERE doc_kind = 'bounce' AND doc_id = r.id) > ?))`;

    const items = db.prepare(`SELECT i.*, c.code c_code, c.name_ar, c.name_en, cu.code cur,
      (SELECT dec_sum(s.amount) FROM sal_settlements s WHERE s.invoice_id = i.id AND s.settle_date <= ? AND (s.reversed = 0 OR s.reversed_on > ?)) paid,
      (SELECT dec_sum(s.invoice_base) FROM sal_settlements s WHERE s.invoice_id = i.id AND s.settle_date <= ? AND (s.reversed = 0 OR s.reversed_on > ?)) paid_base
      FROM sal_invoices i JOIN sal_customers c ON c.id = i.customer_id JOIN currencies cu ON cu.id = i.currency_id WHERE ${w.join(' AND ')} AND ${revInv} ORDER BY i.due_date, i.id`)
      .all(asOf, asOf, asOf, asOf, ...p, asOf).map((i) => {
        if (i.kind === 'credit_note') {
          const used = db.prepare('SELECT dec_sum(amount) a, dec_sum(source_base) b FROM sal_settlements WHERE credit_id = ? AND settle_date <= ? AND (reversed = 0 OR reversed_on > ?)').get(i.id, asOf, asOf);
          return { ...i, credit: true, open: D.canonical(D.neg(D.sub(i.total, used.a || '0'))), openBase: D.canonical(D.neg(D.sub(i.base_total, used.b || '0'))) };
        }
        return { ...i, credit: false, open: D.canonical(D.sub(i.total, i.paid || '0')), openBase: D.canonical(D.sub(i.base_total, i.paid_base || '0')) };
      });
    const s2 = scope(ctx, q, 'r.branch_id', 'r.customer_id');
    const recs = db.prepare(`SELECT r.*, c.code c_code, c.name_ar, c.name_en, cu.code cur FROM sal_receipts r JOIN sal_customers c ON c.id = r.customer_id JOIN currencies cu ON cu.id = r.currency_id
      WHERE ${s2.w.join(' AND ')} AND r.receipt_date <= ? AND ${revRec}${id(q.currencyId) ? ' AND r.currency_id = ?' : ''}`).all(...s2.p, asOf, asOf, asOf, ...(id(q.currencyId) ? [id(q.currencyId)] : []))
      .map((r) => { const used = db.prepare('SELECT dec_sum(amount) a, dec_sum(source_base) b FROM sal_settlements WHERE receipt_id = ? AND settle_date <= ? AND (reversed = 0 OR reversed_on > ?)').get(r.id, asOf, asOf);
        return { ...r, kind: 'receipt', number: r.number, invoice_date: r.receipt_date, due_date: r.receipt_date, credit: true, open: D.canonical(D.neg(D.sub(r.amount, used.a || '0'))), openBase: D.canonical(D.neg(D.sub(r.base_amount, used.b || '0'))) }; });
    const s3 = scope(ctx, q, 'r.branch_id', 'r.customer_id');
    const rets = db.prepare(`SELECT r.*, c.code c_code, c.name_ar, c.name_en, cu.code cur FROM sal_returns r JOIN sal_customers c ON c.id = r.customer_id JOIN currencies cu ON cu.id = r.currency_id
      WHERE ${s3.w.join(' AND ')} AND r.return_date <= ? AND ${revRet}${id(q.currencyId) ? ' AND r.currency_id = ?' : ''}`).all(...s3.p, asOf, asOf, ...(id(q.currencyId) ? [id(q.currencyId)] : []))
      .map((r) => { const used = db.prepare('SELECT dec_sum(amount) a, dec_sum(source_base) b FROM sal_settlements WHERE return_id = ? AND settle_date <= ? AND (reversed = 0 OR reversed_on > ?)').get(r.id, asOf, asOf);
        return { ...r, kind: 'return', invoice_date: r.return_date, due_date: r.return_date, credit: true, open: D.canonical(D.neg(D.sub(r.total, used.a || '0'))), openBase: D.canonical(D.neg(D.sub(r.base_total, used.b || '0'))) }; });
    return [...items, ...recs, ...rets].filter((x) => !D.isZero(x.open) || !D.isZero(x.openBase));
  }
  /**
   * B7 — تقسيم بند مفتوح على أقساط شرط السداد المحفوظ في الفاتورة (والمسدَّد يخصم من الأقدم أولًا)، لكل قسط تاريخ استحقاقه.
   * الفاتورة بلا شرط أو بشرط قسط واحد أو بتاريخ استحقاق يدوي لا يطابق أطول قسط (بأساس تاريخ الفاتورة أو نهاية شهرها) تبقى بندًا واحدًا بتاريخها.
   * مجموع الأجزاء = الرصيد المفتوح بالضبط بعملة المستند وبالأساسية.
   */
  function partsOf(i) {
    const one = [{ due: i.due_date, open: i.open, openBase: i.openBase, installment: null }];
    if (i.credit || !i.due_date || !i.terms_snapshot) return one;
    let snap; try { snap = JSON.parse(i.terms_snapshot); } catch { return one; }
    const split = services.paymentTerms.openInstallments(snap, { dueDate: i.due_date, bases: [i.invoice_date, C.endOfMonth(i.invoice_date)],
      parts: [{ total: i.total, paid: i.paid || '0', currency: i.cur }, { total: i.base_total, paid: i.paid_base || '0', currency: base() }] });
    if (!split) return one;
    const out = split.filter((x) => !D.isZero(x.open[0]) || !D.isZero(x.open[1])).map((x) => ({ due: x.dueDate, open: x.open[0], openBase: x.open[1], installment: `${x.no}/${x.count}` }));
    return out.length ? out : one;
  }
  const docOf = (x) => ({ type: x.kind === 'receipt' ? 'receipt' : x.kind === 'return' ? 'return' : 'invoice', id: x.id });
  function aging(ctx, q) {
    const asOf = dateQ(q.asOf, 'asOf') || C.today();
    const buckets = C.settings().aging_buckets.split(',').map(Number);
    const labels = ['current', ...buckets.map((b, i) => `b${i}`), 'over'];
    const bucketOf = (due) => { const dd = daysBetween(due || asOf, asOf); if (dd <= 0) return 'current'; const i = buckets.findIndex((b) => dd <= b); return i < 0 ? 'over' : `b${i}`; };
    const detail = q.detail === '1';
    const by = new Map(); const rows = [];
    for (const i of openItems(ctx, q, asOf)) for (const pt of partsOf(i)) {
      const b = i.credit ? 'credits' : bucketOf(pt.due);
      if (detail) { rows.push({ customer: i.c_code, customerName: nm(i), number: i.number, kind: i.kind, date: i.invoice_date, due: i.credit ? null : pt.due, currency: i.cur, open: pt.open, openBase: pt.openBase,
        bucket: b, days: i.credit ? 0 : Math.max(daysBetween(pt.due, asOf), 0), installment: pt.installment, doc: docOf(i) }); continue; }
      const c = by.get(i.customer_id) || { customer: i.c_code, customerName: nm(i), total: '0', credits: '0', ...Object.fromEntries(labels.map((l) => [l, '0'])) };
      c[b] = add(c[b], pt.openBase); c.total = add(c.total, pt.openBase);
      by.set(i.customer_id, c);
    }
    const bucketCols = labels.map((l, i) => ({ key: l, label: l === 'current' ? 'sal.col.notDue' : l === 'over' ? 'sal.col.over' : 'sal.col.bucket', labelArgs: l === 'over' ? { d: buckets[buckets.length - 1] } : l === 'current' ? {} : { from: i === 1 ? 1 : buckets[i - 2] + 1, to: buckets[i - 1] }, type: 'amount' }));
    if (detail) return { columns: [col('customer'), col('customerName'), col('number'), col('kind', 'text', { i18n: 'sal.kind.' }), col('date', 'date'), col('due', 'date'), col('days', 'int'), col('currency'), col('open', 'fc'), col('openBase', 'amount'), col('bucket', 'text', { i18n: 'sal.bucket.' })],
      rows, totals: { openBase: sum(rows, 'openBase') }, meta: { asOf, buckets } };
    const out = [...by.values()].sort((a, b) => a.customer.localeCompare(b.customer));
    return { columns: [col('customer'), col('customerName'), ...bucketCols, col('credits', 'amount'), col('total', 'amount')], rows: out, totals: Object.fromEntries([...labels, 'credits', 'total'].map((l) => [l, sum(out, l)])), meta: { asOf, buckets } };
  }
  function overdue(ctx, q) {
    const asOf = C.today(); const by = new Map();
    // B7: المتأخر هو الأقساط التي حلّ أجلها فقط (لا كامل رصيد الفاتورة)
    for (const i of openItems(ctx, q, asOf).filter((x) => !x.credit && x.due_date && D.gt(x.open, '0'))) {
      const late = partsOf(i).filter((pt) => pt.due && pt.due < asOf);
      if (!late.length) continue;
      const oldest = late.reduce((m, pt) => (pt.due < m ? pt.due : m), late[0].due);
      const c = by.get(i.customer_id) || { customer: i.c_code, customerName: nm(i), invoices: 0, overdueBase: '0', maxDays: 0, oldestDue: oldest };
      c.invoices += 1; c.overdueBase = add(c.overdueBase, sum(late, 'openBase')); c.maxDays = Math.max(c.maxDays, daysBetween(oldest, asOf)); if (oldest < c.oldestDue) c.oldestDue = oldest;
      by.set(i.customer_id, c);
    }
    const rows = [...by.values()].sort((a, b) => b.maxDays - a.maxDays);
    return { columns: [col('customer'), col('customerName'), col('invoices', 'int'), col('oldestDue', 'date'), col('maxDays', 'int'), col('overdueBase', 'amount')], rows, totals: { overdueBase: sum(rows, 'overdueBase') } };
  }
  function customerRows(ctx, q) {
    const w = []; const p = [];
    const cf = C.customerSql(ctx, 'c.id'); w.push(cf.sql); p.push(...cf.params);
    if (id(q.customerId)) { w.push('c.id = ?'); p.push(id(q.customerId)); }
    if (id(q.branchId)) { w.push('(c.branch_id = ? OR c.branch_id IS NULL)'); p.push(id(q.branchId)); }
    if (['company', 'individual', 'other'].includes(q.customerType)) { w.push('c.customer_type = ?'); p.push(q.customerType); }
    if (q.active === '1' || q.active === '0') { w.push('c.is_active = ?'); p.push(Number(q.active)); }
    return db.prepare(`SELECT c.*, b.code branch_code, cu.code cur, (SELECT dec_sum(debit) FROM sal_ar_entries e WHERE e.customer_id = c.id) d, (SELECT dec_sum(credit) FROM sal_ar_entries e WHERE e.customer_id = c.id) cr,
      (SELECT max(entry_date) FROM sal_ar_entries e WHERE e.customer_id = c.id) last FROM sal_customers c LEFT JOIN branches b ON b.id = c.branch_id JOIN currencies cu ON cu.id = c.currency_id WHERE ${w.join(' AND ')} ORDER BY c.code`).all(...p);
  }
  function customersList(ctx, q) {
    const rows = customerRows(ctx, q).map((c) => ({ customer: c.code, customerName: nm(c), customerType: c.customer_type, phone: c.phone, taxNumber: c.tax_number, city: c.city, branch: c.branch_code || '*',
      currency: c.cur, creditLimit: c.credit_limit, balance: D.canonical(D.sub(c.d || '0', c.cr || '0')), lastActivity: c.last, status: c.is_active === 1 ? 'active' : 'inactive' }));
    return { columns: [col('customer'), col('customerName'), col('customerType', 'text', { i18n: 'sal.ctype.' }), col('phone'), col('taxNumber'), col('city'), col('branch'), col('currency'),
      col('creditLimit', 'amount'), col('balance', 'amount'), col('lastActivity', 'date'), col('status', 'text', { i18n: 'common.' })], rows, totals: { balance: sum(rows, 'balance') } };
  }
  function balances(ctx, q) {
    const asOf = dateQ(q.asOf, 'asOf') || C.today();
    const { w, p } = scope(ctx, q, 'e.branch_id', 'e.customer_id');
    w.push('e.entry_date <= ?'); p.push(asOf);
    const rows = db.prepare(`SELECT e.customer_id, c.code, c.name_ar, c.name_en, dec_sum(e.debit) d, dec_sum(e.credit) cr FROM sal_ar_entries e JOIN sal_customers c ON c.id = e.customer_id WHERE ${w.join(' AND ')}
      GROUP BY e.customer_id ORDER BY c.code`).all(...p).map((r) => ({ customer: r.code, customerName: nm(r), debit: r.d, credit: r.cr, balance: D.canonical(D.sub(r.d, r.cr)) }))
      .filter((r) => !D.isZero(r.balance) || q.zero === '1');
    const side = (r) => (D.gt(r.balance, '0') ? 'debit' : D.lt(r.balance, '0') ? 'credit' : 'zero');
    return { columns: [col('customer'), col('customerName'), col('debit', 'amount'), col('credit', 'amount'), col('balance', 'amount'), col('side', 'text', { i18n: 'sal.side.' })],
      rows: rows.map((r) => ({ ...r, side: side(r) })), totals: { debit: sum(rows, 'debit'), credit: sum(rows, 'credit'), balance: sum(rows, 'balance') }, meta: { asOf } };
  }
  function debitCredit(ctx, q) {
    const r = balances(ctx, q);
    const rows = r.rows.filter((x) => !q.side || x.side === q.side).sort((a, b) => a.side.localeCompare(b.side) || D.cmp(b.balance, a.balance));
    return { ...r, rows, totals: { debitBalances: sum(rows.filter((x) => x.side === 'debit'), 'balance'), creditBalances: sum(rows.filter((x) => x.side === 'credit'), 'balance'), balance: sum(rows, 'balance') },
      columns: [...r.columns] };
  }
  function overLimit(ctx, q) {
    const rows = customerRows(ctx, q).filter((c) => c.credit_limit != null).map((c) => { const ex = M.exposure(c); return { customer: c.code, customerName: nm(c), creditLimit: c.credit_limit,
      balance: ex.balance, openOrders: ex.openOrders, exposure: ex.total, excess: D.canonical(D.sub(ex.total, c.credit_limit)) }; }).filter((r) => D.gt(r.excess, '0')).sort((a, b) => D.cmp(b.excess, a.excess));
    return { columns: [col('customer'), col('customerName'), col('creditLimit', 'amount'), col('balance', 'amount'), col('openOrders', 'amount'), col('exposure', 'amount'), col('excess', 'amount')], rows, totals: { excess: sum(rows, 'excess') } };
  }
  function receiptsReport(ctx, q) {
    const { w, p } = scope(ctx, q, 'r.branch_id', 'r.customer_id');
    w.push("r.status IN ('posted', 'reversed', 'bounced')");
    range(q, w, p, 'r.receipt_date');
    if (id(q.treasuryId)) { w.push('r.treasury_id = ?'); p.push(id(q.treasuryId)); }
    if (id(q.currencyId)) { w.push('r.currency_id = ?'); p.push(id(q.currencyId)); }
    const rows = db.prepare(`SELECT r.*, c.code c_code, c.name_ar, c.name_en, t.code t_code, cu.code cur FROM sal_receipts r JOIN sal_customers c ON c.id = r.customer_id JOIN treasuries t ON t.id = r.treasury_id
      JOIN currencies cu ON cu.id = r.currency_id WHERE ${w.join(' AND ')} ORDER BY r.receipt_date, r.id`).all(...p).map((r) => ({ number: r.number, date: r.receipt_date, customer: r.c_code, customerName: nm(r),
      treasury: r.t_code, method: r.method, reference: r.reference, currency: r.cur, amount: r.amount, amountBase: r.base_amount, unallocated: r.status === 'posted' ? M.receipts.sourceRemaining({ receiptId: r.id }) : '0',
      status: r.status, doc: { type: 'receipt', id: r.id } }));
    const live = rows.filter((r) => r.status === 'posted');
    return { columns: [col('number'), col('date', 'date'), col('customer'), col('customerName'), col('treasury'), col('method', 'text', { i18n: 'sal.method.' }), col('reference'), col('currency'), col('amount', 'fc'),
      col('amountBase', 'amount'), col('unallocated', 'fc'), col('status', 'text', { i18n: 'sal.status.' })], rows, totals: { amountBase: sum(live, 'amountBase') } };
  }
  function arBy(ctx, q, dim) {
    const asOf = dateQ(q.asOf, 'asOf') || C.today();
    const { w, p } = scope(ctx, q, 'e.branch_id', 'e.customer_id');
    w.push('e.entry_date <= ?'); p.push(asOf);
    const g = dim === 'branch' ? 'b.code' : 'cu.code';
    const rows = db.prepare(`SELECT ${g} k, dec_sum(e.debit) d, dec_sum(e.credit) cr, dec_sum(e.debit_fc) dfc, dec_sum(e.credit_fc) cfc, count(DISTINCT e.customer_id) n FROM sal_ar_entries e
      JOIN branches b ON b.id = e.branch_id JOIN currencies cu ON cu.id = e.currency_id WHERE ${w.join(' AND ')} GROUP BY ${g} ORDER BY ${g}`).all(...p)
      .map((r) => ({ [dim]: r.k, customers: r.n, ...(dim === 'currency' ? { balanceFc: D.canonical(D.sub(r.dfc, r.cfc)) } : {}), debit: r.d, credit: r.cr, balance: D.canonical(D.sub(r.d, r.cr)) }));
    return { columns: [col(dim), col('customers', 'int'), ...(dim === 'currency' ? [col('balanceFc', 'fc')] : []), col('debit', 'amount'), col('credit', 'amount'), col('balance', 'amount')], rows,
      totals: { debit: sum(rows, 'debit'), credit: sum(rows, 'credit'), balance: sum(rows, 'balance') }, meta: { asOf } };
  }
  function statement(ctx, q) {
    if (!id(q.customerId)) throw new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { customerId: 'REQUIRED' } });
    const c = C.customerRow(id(q.customerId));
    if (!c || !C.customerVisible(ctx, c)) fail(404, 'NOT_FOUND', 'غير موجود');
    const from = dateQ(q.from, 'from'); const to = dateQ(q.to, 'to') || C.today();
    const bf = ctx.access.sqlFilter('e.branch_id', q.branchId);
    const cur = id(q.currencyId);
    const w = [bf.sql, 'e.customer_id = ?']; const p = [...bf.params, c.id];
    if (cur) { w.push('e.currency_id = ?'); p.push(cur); }
    const op = from ? db.prepare(`SELECT dec_sum(debit_fc) dfc, dec_sum(credit_fc) cfc, dec_sum(debit) d, dec_sum(credit) c FROM sal_ar_entries e WHERE ${w.join(' AND ')} AND e.entry_date < ?`).get(...p, from) : {};
    let bal = D.canonical(D.sub(op.d || '0', op.c || '0')); let balFc = cur ? D.canonical(D.sub(op.dfc || '0', op.cfc || '0')) : null;
    const rows = [{ date: from || '', number: '', kind: 'opening', description: '', currency: '', debitFc: null, creditFc: null, debit: null, credit: null, balanceFc: balFc, balance: bal }];
    for (const e of db.prepare(`SELECT e.*, cu.code cur FROM sal_ar_entries e JOIN currencies cu ON cu.id = e.currency_id WHERE ${w.join(' AND ')}${from ? ' AND e.entry_date >= ?' : ''} AND e.entry_date <= ? ORDER BY e.entry_date, e.id`)
      .all(...p, ...(from ? [from] : []), to)) {
      bal = D.canonical(D.add(bal, D.sub(e.debit, e.credit)));
      if (cur) balFc = D.canonical(D.add(balFc, D.sub(e.debit_fc, e.credit_fc)));
      const gl = e.gl_source === 'sales' ? (db.prepare('SELECT gl_number FROM sal_journals WHERE id = ?').get(e.journal_id) || {}).gl_number : (db.prepare('SELECT gl_number FROM trs_journals WHERE id = ?').get(e.journal_id) || {}).gl_number;
      rows.push({ date: e.entry_date, number: e.doc_number, kind: e.doc_kind, description: e.description || '', due: e.due_date, currency: e.cur, debitFc: e.debit_fc, creditFc: e.credit_fc, debit: e.debit, credit: e.credit,
        balanceFc: balFc, balance: bal, glNumber: gl || null, doc: docLink(e) });
    }
    return { columns: [col('date', 'date'), col('number'), col('kind', 'text', { i18n: 'sal.ar.' }), col('description'), col('due', 'date'), col('currency'), col('debitFc', 'fc'), col('creditFc', 'fc'),
      ...(cur ? [col('balanceFc', 'fc')] : []), col('debit', 'amount'), col('credit', 'amount'), col('balance', 'amount'), col('glNumber')], rows, totals: { debit: sum(rows.slice(1), 'debit'), credit: sum(rows.slice(1), 'credit') },
      meta: { customer: { code: c.code, nameAr: c.name_ar, nameEn: c.name_en }, from, to, currency: cur ? C.cur(cur).code : null, closing: bal, closingFc: balFc } };
  }
  function docLink(e) {
    if (['invoice', 'debit_note', 'credit_note', 'fx'].includes(e.doc_kind)) return { type: 'invoice', id: e.doc_id };
    if (['receipt', 'bounce'].includes(e.doc_kind)) return { type: 'receipt', id: e.doc_id };
    if (e.doc_kind === 'return') return { type: 'return', id: e.doc_id };
    if (e.doc_kind === 'reversal') {
      for (const [t, table] of [['invoice', 'sal_invoices'], ['receipt', 'sal_receipts'], ['return', 'sal_returns']]) { const x = db.prepare(`SELECT id FROM ${table} WHERE number = ?`).get(e.doc_number); if (x) return { type: t, id: x.id }; }
    }
    return null;
  }
  function unpaid(ctx, q) {
    const asOf = C.today(); const soon = C.addDays(asOf, C.settings().due_soon_days);
    // B7: سطر لكل قسط مفتوح (الفاتورة بلا أقساط تبقى سطرًا واحدًا)
    const rows = openItems(ctx, q, asOf).filter((i) => !i.credit && D.gt(i.open, '0')).flatMap((i) => partsOf(i).map((pt) => ({ number: i.number, customer: i.c_code, customerName: nm(i), date: i.invoice_date, due: pt.due, currency: i.cur,
      total: i.total, open: pt.open, openBase: pt.openBase, state: pt.due < asOf ? 'overdue' : pt.due <= soon ? 'due_soon' : 'not_due', days: daysBetween(asOf, pt.due), installment: pt.installment, doc: { type: 'invoice', id: i.id } })))
      .filter((r) => !q.state || r.state === q.state);
    return { columns: [col('number'), col('customer'), col('customerName'), col('date', 'date'), col('due', 'date'), col('days', 'int'), col('state', 'text', { i18n: 'sal.due.' }), col('currency'), col('total', 'fc'), col('open', 'fc'), col('openBase', 'amount')],
      rows, totals: { openBase: sum(rows, 'openBase') } };
  }

  // ══ تقارير الرقابة والمراجعة ══
  const DOCS = [['invoice', 'sal_invoices', 'invoice_date'], ['return', 'sal_returns', 'return_date'], ['delivery', 'sal_deliveries', 'delivery_date'], ['receipt', 'sal_receipts', 'receipt_date']];
  function unposted(ctx, q) {
    const rows = [];
    for (const [type, table, dcol] of DOCS) {
      const { w, p } = scope(ctx, q, 'd.branch_id', 'd.customer_id');
      w.push("d.status IN ('draft', 'approved')");
      range(q, w, p, `d.${dcol}`);
      for (const d of db.prepare(`SELECT d.*, c.code c_code, c.name_ar, c.name_en FROM ${table} d JOIN sal_customers c ON c.id = d.customer_id WHERE ${w.join(' AND ')}`).all(...p)) {
        rows.push({ type, number: d.number || `#${d.id}`, date: d[dcol], customer: d.c_code, customerName: nm(d), status: d.status, amount: d.total ?? d.amount ?? d.total_cost ?? null,
          age: daysBetween(d.created_at.slice(0, 10), C.today()), createdBy: C.userName(d.created_by), doc: { type, id: d.id } });
      }
    }
    rows.sort((a, b) => b.age - a.age);
    return { columns: [col('type', 'text', { i18n: 'sal.doc.' }), col('number'), col('date', 'date'), col('customer'), col('customerName'), col('status', 'text', { i18n: 'sal.status.' }), col('amount', 'fc'), col('age', 'int'), col('createdBy')], rows, totals: {} };
  }
  function reversed(ctx, q) {
    const rows = [];
    for (const [type, table, dcol] of DOCS) {
      const { w, p } = scope(ctx, q, 'd.branch_id', 'd.customer_id');
      w.push("d.status IN ('reversed', 'bounced')");
      range(q, w, p, `d.${dcol}`);
      for (const d of db.prepare(`SELECT d.*, c.code c_code, c.name_ar, c.name_en FROM ${table} d JOIN sal_customers c ON c.id = d.customer_id WHERE ${w.join(' AND ')}`).all(...p)) {
        rows.push({ type, number: d.number, date: d[dcol], customer: d.c_code, customerName: nm(d), status: d.status, amount: d.total ?? d.amount ?? d.total_cost ?? null, reversedAt: (d.reversed_at || '').slice(0, 10),
          reversedBy: C.userName(d.reversed_by), reason: d.reversal_reason, doc: { type, id: d.id } });
      }
    }
    rows.sort((a, b) => (b.reversedAt || '').localeCompare(a.reversedAt || ''));
    return { columns: [col('type', 'text', { i18n: 'sal.doc.' }), col('number'), col('date', 'date'), col('customer'), col('customerName'), col('status', 'text', { i18n: 'sal.status.' }), col('amount', 'fc'), col('reversedAt', 'date'), col('reversedBy'), col('reason')], rows, totals: {} };
  }
  /** العمليات التي تمت على المستند بعد اعتماده/ترحيله (من سجل التدقيق: إلغاء، عكس، إغلاق، تخصيص...). */
  function postApproval(ctx, q) {
    const ENT = { sal_quotation: ['sal_quotations', 'quotation'], sal_order: ['sal_orders', 'order'], sal_invoice: ['sal_invoices', 'invoice'], sal_return: ['sal_returns', 'return'], sal_receipt: ['sal_receipts', 'receipt'], sal_delivery: ['sal_deliveries', 'delivery'] };
    const f = dateQ(q.from, 'from'); const t = dateQ(q.to, 'to');
    const rows = [];
    for (const [ent, [table, type]] of Object.entries(ENT)) {
      const hasApproved = ['sal_quotations', 'sal_orders', 'sal_invoices', 'sal_returns'].includes(table);
      const { w, p } = scope(ctx, q, 'd.branch_id', 'd.customer_id');
      for (const d of db.prepare(`SELECT d.id, d.number, ${hasApproved ? 'd.approved_at' : 'NULL approved_at'}, ${['sal_invoices', 'sal_returns', 'sal_receipts', 'sal_deliveries'].includes(table) ? 'd.posted_at' : 'NULL posted_at'} FROM ${table} d WHERE ${w.join(' AND ')}`).all(...p)) {
        const since = [d.approved_at, d.posted_at].filter(Boolean).sort()[0];
        if (!since) continue;
        for (const a of db.prepare(`SELECT occurred_at, actor, action, details FROM audit_log WHERE entity_type = ? AND entity_id = ? AND occurred_at > ? AND action NOT LIKE '%_approved' AND action NOT LIKE '%_posted' ORDER BY id`).all(ent, String(d.id), since)) {
          if (f && a.occurred_at.slice(0, 10) < f) continue;
          if (t && a.occurred_at.slice(0, 10) > t) continue;
          const det = a.details ? JSON.parse(a.details) : {};
          rows.push({ type, number: d.number, approvedAt: since.slice(0, 16).replace('T', ' '), at: a.occurred_at.slice(0, 16).replace('T', ' '), actor: a.actor, action: a.action, reason: det.reason || null, doc: { type, id: d.id } });
        }
      }
    }
    rows.sort((a, b) => b.at.localeCompare(a.at));
    return { columns: [col('type', 'text', { i18n: 'sal.doc.' }), col('number'), col('approvedAt'), col('at'), col('actor'), col('action', 'text', { i18n: 'audit.action.' }), col('reason')], rows, totals: {} };
  }
  function creditOverrides(ctx, q) {
    const f = dateQ(q.from, 'from'); const t = dateQ(q.to, 'to');
    const rows = db.prepare(`SELECT occurred_at, actor, entity_id, details FROM audit_log WHERE action = 'sales.credit_overridden'${f ? ' AND occurred_at >= ?' : ''}${t ? ' AND occurred_at < date(?, \'+1 day\')' : ''} ORDER BY id DESC`)
      .all(...(f ? [f] : []), ...(t ? [t] : [])).map((a) => ({ a, d: JSON.parse(a.details || '{}'), c: C.customerRow(Number(a.entity_id)) }))
      .filter((x) => x.c && C.customerVisible(ctx, x.c) && (!id(q.customerId) || x.c.id === id(q.customerId)))
      .map(({ a, d, c }) => ({ at: a.occurred_at.slice(0, 16).replace('T', ' '), actor: a.actor, customer: c.code, customerName: nm(c), document: d.document, limit: d.limit, exposure: d.exposure, requested: d.requested, after: d.after,
        policy: d.policy, reason: d.reason }));
    return { columns: [col('at'), col('actor'), col('customer'), col('customerName'), col('document'), col('limit', 'amount'), col('exposure', 'amount'), col('requested', 'amount'), col('after', 'amount'), col('policy', 'text', { i18n: 'sal.creditPolicy.' }), col('reason')], rows, totals: {} };
  }
  /** الأسعار غير المعتادة: سعر وحدة الأساس بالعملة الأساسية يبتعد عن متوسط الصنف في الفترة بأكثر من النسبة المضبوطة. */
  function unusualPrices(ctx, q) {
    const pct = C.settings().price_deviation_pct;
    const f = facts(ctx, q, { kinds: ['invoice'] }).filter((r) => r.itemId && !D.isZero(r.qty));
    const avg = new Map();
    for (const r of f) { const a = avg.get(r.itemId) || { v: '0', q: '0' }; a.v = add(a.v, D.add(r.netBase, '0')); a.q = add(a.q, r.qty); avg.set(r.itemId, a); }
    const rows = [];
    for (const r of f) {
      const a = avg.get(r.itemId);
      if (D.isZero(a.q)) continue;
      if (D.isZero(a.v)) continue;
      const mean = D.div(a.v, a.q); const unit = D.div(r.netBase, r.qty);
      // الانحراف % = (سعر السطر − المتوسط) ÷ المتوسط × 100 = (صافي السطر × كمية الصنف − قيمة الصنف × كمية السطر) × 100 ÷ (قيمة الصنف × كمية السطر): قسمة واحدة أخيرة
      const dev = D.div(D.mul(D.sub(D.mul(r.netBase, a.q), D.mul(a.v, r.qty)), '100'), D.mul(a.v, r.qty));
      if (D.gt(D.abs(dev), pct)) rows.push({ number: r.number, date: r.date, customer: r.customer, customerName: r.customerName, item: r.item, qty: r.qty, unitBase: D.commit(unit, 'unit_price'), averageBase: D.commit(mean, 'unit_price'),
        deviation: C.amt(dev, base()), doc: { type: 'invoice', id: r.docId } });
    }
    rows.sort((a, b) => D.cmp(D.abs(b.deviation), D.abs(a.deviation)));
    return { columns: [col('number'), col('date', 'date'), col('customer'), col('customerName'), col('item'), col('qty', 'qty'), col('unitBase', 'price'), col('averageBase', 'price'), col('deviation', 'pct')], rows, totals: {}, meta: { threshold: pct } };
  }
  /** الفواتير المكررة أو المحتمل تكرارها: نفس العميل والتاريخ والإجمالي، أو نفس مرجع العميل. */
  function duplicates(ctx, q) {
    const { w, p } = scope(ctx, q, 'i.branch_id', 'i.customer_id');
    w.push("i.status IN ('draft', 'approved', 'posted')", "i.kind = 'invoice'");
    range(q, w, p, 'i.invoice_date');
    const all = db.prepare(`SELECT i.*, c.code c_code, c.name_ar, c.name_en, cu.code cur FROM sal_invoices i JOIN sal_customers c ON c.id = i.customer_id JOIN currencies cu ON cu.id = i.currency_id WHERE ${w.join(' AND ')} ORDER BY i.id`).all(...p);
    const groups = new Map();
    for (const i of all) {
      for (const [k, rule] of [[`${i.customer_id}|${i.invoice_date}|${i.total}|${i.currency_id}`, 'same_amount_date'], ...(i.customer_ref ? [[`${i.customer_id}|ref|${i.customer_ref.trim().toUpperCase()}`, 'same_reference']] : [])]) {
        if (!groups.has(k)) groups.set(k, { rule, list: [] }); groups.get(k).list.push(i);
      }
    }
    const rows = [];
    for (const g of groups.values()) if (g.list.length > 1) for (const i of g.list) rows.push({ rule: g.rule, number: i.number || `#${i.id}`, date: i.invoice_date, customer: i.c_code, customerName: nm(i), customerRef: i.customer_ref,
      currency: i.cur, total: i.total, status: i.status, group: g.list.map((x) => x.number || `#${x.id}`).join(' / '), doc: { type: 'invoice', id: i.id } });
    return { columns: [col('rule', 'text', { i18n: 'sal.dup.' }), col('number'), col('date', 'date'), col('customer'), col('customerName'), col('customerRef'), col('currency'), col('total', 'fc'), col('status', 'text', { i18n: 'sal.status.' }), col('group')], rows, totals: {} };
  }
  /**
   * مطابقة دفتر العملاء (والبضاعة المسلّمة غير المفوترة) مع الأستاذ لكل حساب وفرع. قيود المبيعات = مصدر sales + قيود الخزينة
   * المرتبطة بحركات العملاء (سندات التحصيل/ارتداد الشيكات) + مستندات المخزون الصادرة من المبيعات؛ غيرها يُعرض منفصلًا (لا يُخفى).
   */
  function reconciliation(ctx, q) {
    const asOf = dateQ(q.asOf, 'asOf') || C.today();
    const s = C.settings();
    const bf = ctx.access.sqlFilter('e.branch_id', q.branchId); const gf = ctx.access.sqlFilter('g.branch_id', q.branchId);
    const sub = db.prepare(`SELECT e.branch_id, e.account_id, dec_sum(e.debit) d, dec_sum(e.credit) c FROM sal_ar_entries e WHERE ${bf.sql} AND e.entry_date <= ? GROUP BY e.branch_id, e.account_id`).all(...bf.params, asOf);
    const df = ctx.access.sqlFilter('d.branch_id', q.branchId);
    const gdni = db.prepare(`SELECT d.branch_id, dec_sum(m.value) v FROM sal_gdni_moves m JOIN sal_delivery_lines dl ON dl.id = m.delivery_line_id JOIN sal_deliveries d ON d.id = dl.delivery_id WHERE ${df.sql} AND m.move_date <= ? GROUP BY d.branch_id`).all(...df.params, asOf);
    const accs = new Set([...sub.map((r) => r.account_id), ...C.arControlAccounts()]);
    const SAL = `(g.source_type = 'sales' OR (g.source_type = 'treasury' AND EXISTS (SELECT 1 FROM sal_ar_entries x WHERE x.gl_source = 'treasury' AND x.journal_id = g.source_id AND x.account_id = g.account_id))
      OR (g.source_type = 'inventory' AND (SELECT source_module FROM inv_documents WHERE id = g.source_id) = 'sales'))`;
    const ids = [...accs, ...(s.gdni_account_id ? [s.gdni_account_id] : [])];
    const gl = ids.length ? db.prepare(`SELECT g.branch_id, g.account_id, ${SAL} sal, dec_sum(g.debit) d, dec_sum(g.credit) c FROM gl_entries g WHERE ${gf.sql} AND g.posting_date <= ? AND g.source_type <> 'carry_forward'
      AND g.account_id IN (${ids.map(() => '?').join(',')}) GROUP BY g.branch_id, g.account_id, sal`).all(...gf.params, asOf, ...ids) : [];
    const rows = new Map();
    const acc = (a) => db.prepare('SELECT code, name_ar, name_en FROM accounts WHERE id = ?').get(a);
    const branch = (b) => db.prepare('SELECT code FROM branches WHERE id = ?').get(b).code;
    const row = (b, a, role) => { const k = `${b}|${a}`; if (!rows.has(k)) { const x = acc(a); rows.set(k, { branch: branch(b), account: x.code, accountName: { ar: x.name_ar, en: x.name_en }, role, subledger: '0', gl: '0', glOther: '0' }); } return rows.get(k); };
    for (const r of sub) { const x = row(r.branch_id, r.account_id, 'ar'); x.subledger = add(x.subledger, D.sub(r.d, r.c)); }
    for (const r of gdni) if (s.gdni_account_id) { const x = row(r.branch_id, s.gdni_account_id, 'gdni'); x.subledger = add(x.subledger, r.v); }
    for (const r of gl) { const x = row(r.branch_id, r.account_id, r.account_id === s.gdni_account_id ? 'gdni' : 'ar'); const k = r.sal ? 'gl' : 'glOther'; x[k] = add(x[k], D.sub(r.d, r.c)); }
    const out = [...rows.values()].map((x) => ({ ...x, glTotal: add(x.gl, x.glOther), difference: D.canonical(D.sub(x.gl, x.subledger)), status: !D.eq(x.gl, x.subledger) ? 'difference' : D.isZero(x.glOther) ? 'ok' : 'other_sources' }))
      .sort((a, b) => a.branch.localeCompare(b.branch) || a.account.localeCompare(b.account));
    return { columns: [col('branch'), col('account'), col('accountName'), col('role', 'text', { i18n: 'sal.role.' }), col('subledger', 'amount'), col('gl', 'amount'), col('difference', 'amount'), col('glOther', 'amount'),
      col('glTotal', 'amount'), col('status', 'text', { i18n: 'sal.recon.' })], rows: out, totals: {}, meta: { asOf }, reconciled: out.every((x) => x.status === 'ok'),   // [v1.2.1 FIX-08] قيود من مصادر أخرى على حساب المراقبة = غير مطابق (لا تُعتبر سليمة تلقائيًا)
      otherSources: out.some((x) => x.status === 'other_sources') };
  }

  const REPORTS = {
    // العملاء
    customers: customersList, statement, balances, aging, overdue, 'over-limit': overLimit, receipts: receiptsReport, 'debit-credit': debitCredit,
    'ar-by-branch': (ctx, q) => arBy(ctx, q, 'branch'), 'ar-by-currency': (ctx, q) => arBy(ctx, q, 'currency'),
    // المبيعات
    invoices: invoicesReport, daily, monthly, 'by-customer': byCustomer, 'by-item': byItem, 'by-branch': byBranch, 'by-period': byPeriod, discounts, taxes, returns: returnsReport,
    'net-sales': netSales, quantities, 'open-orders': openOrders, 'delivery-status': deliveryStatus, unpaid,
    // الرقابة
    unposted, reversed, 'post-approval': postApproval, 'credit-overrides': creditOverrides, 'unusual-prices': unusualPrices, duplicates, reconciliation,
  };
  const CUSTOMER_REPORTS = ['customers', 'statement', 'balances', 'aging', 'overdue', 'over-limit', 'receipts', 'debit-credit', 'ar-by-branch', 'ar-by-currency', 'reconciliation', 'credit-overrides', 'unpaid'];
  const GROUPS = { customers: CUSTOMER_REPORTS.slice(0, 10), sales: ['invoices', 'daily', 'monthly', 'by-customer', 'by-item', 'by-branch', 'by-period', 'discounts', 'taxes', 'returns', 'net-sales', 'quantities', 'open-orders', 'delivery-status', 'unpaid'],
    control: ['unposted', 'reversed', 'post-approval', 'credit-overrides', 'unusual-prices', 'duplicates', 'reconciliation'] };
  const permFor = (name) => (CUSTOMER_REPORTS.includes(name) ? 'customer_reports' : 'sales_reports');
  function run(ctx, name, q = {}) {
    const fn = REPORTS[name];
    if (!fn) fail(404, 'NOT_FOUND', 'تقرير غير موجود');
    const perm = permFor(name);
    if (!ctx.access.can(`${perm}.view`) && !(perm === 'customer_reports' && ctx.access.can('sales_reports.view'))) fail(403, 'FORBIDDEN', 'لا تملك صلاحية تنفيذ هذه العملية');
    const r = fn(ctx, q);
    r.report = name; r.baseCurrency = base(); r.generatedAt = new Date().toISOString();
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
      rows.push(r.columns.map((c, i) => (i === 0 ? t('sal.total') : r.totals[c.key] != null ? fmt(c, r.totals[c.key]) : '')));
      xrows.push(r.columns.map((c, i) => (i === 0 ? t('sal.total') : r.totals[c.key] != null ? { num: r.totals[c.key] } : '')));
    }
    const company = services.company.get() || {};
    const m = r.meta || {};
    const meta = [
      `${t('fs.company')}: ${lang === 'ar' ? company.nameAr || company.name_ar || '' : company.nameEn || company.name_en || ''}`,
      `${t('fs.branches')}: ${r.scope.all ? t('ledger.allBranches') : r.scope.branches.join(' / ')}`,
      ...(m.customer ? [`${t('sal.col.customer')}: ${m.customer.code} ${lang === 'ar' ? m.customer.nameAr : m.customer.nameEn}`] : []),
      ...(m.from || m.to ? [`${t('fs.period')}: ${m.from || '…'} → ${m.to || '…'}`] : []), ...(m.asOf ? [`${t('fs.asOf')}: ${m.asOf}`] : []),
      `${t('fs.currency')}: ${m.currency || r.baseCurrency}`, `${t('fs.issuedAt')}: ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC`,
      ...(r.report === 'reconciliation' ? [r.reconciled ? t('sal.recon.allOk') : t('sal.recon.hasDiff'), ...(r.otherSources ? [t('sal.recon.otherNote')] : [])] : []), ...(r.notGl ? [t('sal.notGlNote')] : []),
    ];
    return { title: t('sal.report.' + r.report), meta, columns: header, rows, xrows };
  }

  /** لوحة متابعة المبيعات والعملاء: كل الأرقام من البيانات الفعلية بفلتر الفترة والفرع والعملة. */
  function summary(ctx, q = {}) {
    const today = C.today();
    const from = dateQ(q.from, 'from') || today.slice(0, 7) + '-01'; const to = dateQ(q.to, 'to') || today;
    const qq = { from, to, ...(id(q.branchId) ? { branchId: String(id(q.branchId)) } : {}), ...(id(q.currencyId) ? { currencyId: String(id(q.currencyId)) } : {}) };
    const f = facts(ctx, qq);
    const k = (kind) => f.filter((r) => r.kind === kind);
    const salesBase = D.canonical(D.sub(sum(k('invoice'), 'grossBase'), sum(k('invoice'), 'discountBase')));
    const returnsBase = D.canonical(D.neg(sum(k('return'), 'netBase')));
    const creditsBase = D.canonical(D.neg(sum(k('credit_note'), 'netBase')));
    const netSales = sum(f, 'netBase');
    const rec = receiptsReport(ctx, qq);
    const receiptsBase = rec.totals.amountBase;
    const open = openItems(ctx, { ...(qq.branchId ? { branchId: qq.branchId } : {}), ...(qq.currencyId ? { currencyId: qq.currencyId } : {}) }, today);
    const debts = open.filter((x) => !x.credit && D.gt(x.open, '0'));
    const arBalance = sum(open, 'openBase');
    const overdueParts = debts.filter((x) => x.due_date).map((x) => partsOf(x).filter((pt) => pt.due && pt.due < today)).filter((l) => l.length);
    const overdueRows = overdueParts.flat();
    const topBy = (rows, key, n = 5) => rows.sort((a, b) => D.cmp(b[key], a[key])).slice(0, n);
    const byCust = group(f, (r) => r.customerId, (r) => ({ customerId: r.customerId, customer: r.customer, customerName: r.customerName }));
    const debtBy = new Map();
    for (const x of open) { const c = debtBy.get(x.customer_id) || { customerId: x.customer_id, customer: x.c_code, customerName: nm(x), balance: '0' }; c.balance = add(c.balance, x.openBase); debtBy.set(x.customer_id, c); }
    const byBr = group(f, (r) => r.branchId, (r) => ({ branch: r.branch })).sort((a, b) => a.branch.localeCompare(b.branch));
    const days = daysBetween(from, to);
    const trendKey = days > 62 ? (d) => d.slice(0, 7) : (d) => d;
    const trend = group(f, (r) => trendKey(r.date), (r) => ({ period: trendKey(r.date) })).sort((a, b) => a.period.localeCompare(b.period)).map((g) => ({ period: g.period, netBase: g.netBase }));
    const drafts = (table) => { const b = ctx.access.sqlFilter('branch_id', qq.branchId); return db.prepare(`SELECT count(*) n FROM ${table} WHERE ${b.sql} AND status IN ('draft', 'approved')`).get(...b.params).n; };
    return {
      baseCurrency: base(), today, from, to, branchId: qq.branchId || null, currencyId: qq.currencyId || null,
      sales: salesBase, returns: returnsBase, creditNotes: creditsBase, netSales, receipts: receiptsBase, arBalance, overdue: sum(overdueRows, 'openBase'), overdueCount: overdueParts.length,
      unpaid: sum(debts, 'openBase'), unpaidCount: debts.length, collectionRatio: D.isZero(D.add(netSales, sum(f, 'taxBase'))) ? null : C.amt(D.div(D.mul(receiptsBase, '100'), D.add(netSales, sum(f, 'taxBase'))), base()),
      topCustomers: topBy(byCust, 'netBase').map((c) => ({ customerId: c.customerId, customer: c.customer, customerName: c.customerName, netBase: c.netBase })),
      topDebtors: topBy([...debtBy.values()].filter((c) => D.gt(c.balance, '0')), 'balance'), byBranch: byBr.map((b) => ({ branch: b.branch, netBase: b.netBase })), trend,
      pending: { quotations: drafts('sal_quotations'), orders: drafts('sal_orders'), invoices: drafts('sal_invoices'), deliveries: drafts('sal_deliveries'), returns: drafts('sal_returns'), receipts: drafts('sal_receipts') },
      openOrders: sum(openOrders(ctx, qq).rows, 'remainingBase'), setupMissing: !C.settings().ar_account_id || !C.settings().sales_account_id,
    };
  }

  return { run, table, summary, REPORTS: Object.keys(REPORTS), GROUPS, permFor };
}

module.exports = { createReports };
