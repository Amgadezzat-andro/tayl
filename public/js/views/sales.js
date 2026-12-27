'use strict';
/*
 * العملاء والمبيعات (المرحلة 10): لوحة المتابعة، دليل العملاء وكشف الحساب، عروض الأسعار، أوامر البيع، مستندات التسليم،
 * فواتير المبيعات وتفاصيلها وسجل حركتها، المردودات، سندات التحصيل وتخصيصها، الإشعارات المدينة والدائنة، التقارير، والإعدادات.
 * كل قيمة عشرية نص من الخادم (لا Number)، وكل تحقق نهائي في الخادم؛ الأزرار تظهر حسب الحالة والصلاحية فقط.
 */
window.TAYL = window.TAYL || {};
TAYL.views = TAYL.views || {};
(() => {
  const { el, t, fill, panel, pageHead, button, badge, toast, errorText, name, modal, confirm, form, table } = TAYL.ui;
  const api = TAYL.api;
  const B = '/api/sales';
  const params = () => new URLSearchParams((location.hash.split('?')[1]) || '');
  const go = (h) => { if (location.hash === h) window.dispatchEvent(new HashChangeEvent('hashchange')); else location.hash = h; };
  const ikey = () => 'ui-' + crypto.randomUUID();
  let metaCache = null;
  const meta = async () => { if (!metaCache) metaCache = await api.get(`${B}/meta`); return metaCache; };

  /** عرض نص عشري بفواصل الآلاف وتقريب نصي للعرض فقط — بلا Number. */
  function dec(s, dp = null) {
    if (s === null || s === undefined || s === '') return '';
    const neg = String(s).startsWith('-');
    let [i, f = ''] = String(neg ? String(s).slice(1) : s).split('.');
    if (dp !== null) {
      if (f.length > dp) {
        const up = f.charCodeAt(dp) >= 53;
        const digits = (i + f.slice(0, dp)).split('');
        if (up) { let k = digits.length - 1; for (; k >= 0; k--) { if (digits[k] === '9') digits[k] = '0'; else { digits[k] = String.fromCharCode(digits[k].charCodeAt(0) + 1); break; } } if (k < 0) digits.unshift('1'); }
        const all = digits.join(''); i = all.slice(0, all.length - dp) || '0'; f = all.slice(all.length - dp);
      } else f = f.padEnd(dp, '0');
    }
    i = i.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const out = f ? `${i}.${f}` : i;
    return (neg && /[1-9]/.test(out) ? '-' : '') + out;
  }
  const num = (s, dp = null) => el('span', { class: 'num', dir: 'ltr', text: dec(s, dp) });
  const AMT = 2; const PRICE = 4;
  const detailText = (e) => {
    const d = e && e.details; if (!d) return '';
    const parts = [];
    if (d.line) parts.push(`${t('sal.col.line')} ${d.line}`);
    for (const k of ['item', 'invoice', 'document', 'customer', 'number']) if (d[k]) parts.push(String(d[k]));
    if (d.available) parts.push(`${t('sal.available')}: ${d.available}`);
    if (d.remaining) parts.push(`${t('sal.col.remaining')}: ${d.remaining}`);
    if (d.outstanding) parts.push(`${t('sal.col.outstanding')}: ${d.outstanding}`);
    if (d.limit) parts.push(`${t('sal.creditLimit')}: ${d.limit} / ${d.after}`);
    return parts.length ? ` (${parts.join(' — ')})` : '';
  };
  const wrap = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(errorText(e) + detailText(e), 'bad'); } };
  const select = (opts, value, attrs = {}) => { const s = el('select', attrs, opts.map((o) => el('option', { value: o.value, text: o.label }))); if (value !== undefined && value !== null) s.value = String(value); return s; };
  const field = (key, input, req = false, hint = null) => el('div', { class: 'field' }, el('label', { class: req ? 'req' : null, text: t(key) }), input, hint ? el('p', { class: 'hint', text: t(hint) }) : null);
  const src = (path, extra = 'usable=1') => TAYL.combobox.lookupSource(`${B}/${path}`, extra);
  const S = {
    customer: src('customers'), item: src('ref/items'), unit: src('ref/units'), account: src('ref/accounts'), cc: src('ref/cost-centers'), tax: src('tax-codes'),
    treasury: src('ref/treasuries'), term: src('ref/payment-terms'), method: src('ref/payment-methods'), currency: src('ref/currencies', 'active=1'),
  };
  const cbVal = (id, label) => (id ? { id, label: label || '#' + id } : null);
  const docLabel = (d) => d.number || `${t('sal.status.draft')} #${d.id}`;
  const TONE = { posted: 'ok', approved: 'ok', paid: 'ok', accepted: 'ok', completed: 'ok', converted: 'ok', sent: 'warn', draft: 'warn', partial: 'warn', in_progress: 'warn',
    rejected: 'bad', expired: 'bad', reversed: 'muted', cancelled: 'muted', closed: 'muted', bounced: 'bad' };
  const st = (s) => badge('sal.status.' + s, TONE[s] || 'muted');
  const facts = (pairs) => el('dl', { class: 'facts inv-facts' }, pairs.filter(Boolean).map(([k, v]) => el('div', null, el('dt', { text: t(k) }), el('dd', null, v == null || v === '' ? '—' : v))));
  const ltr = (s) => el('span', { dir: 'ltr', text: s == null ? '' : String(s) });
  const cus = (x) => (x ? `${x.code} — ${name(x)}` : '');
  const itemText = (l) => (l.itemCode ? `${l.itemCode} — ${name({ nameAr: l.itemNameAr, nameEn: l.itemNameEn })}` : l.description || '');
  const branches = () => api.get(`${B}/ref/branches`);
  const warehouses = async () => (await api.get(`${B}/ref/warehouses/lookup?usable=1`)).items;
  const reasonDialog = (titleKey, onSubmit, extraFields = []) => {
    const f = form({ submitKey: titleKey, fields: [{ name: 'reason', label: 'sal.reason', type: 'textarea', required: true, full: true }, ...extraFields],
      async onSubmit(v) { await onSubmit(v); close(); }, onCancel: () => close() });
    const close = modal({ title: t(titleKey), body: f.node });
  };
  const glTable = (gl) => table({ columns: [
    { label: 'sal.col.account', render: (g) => el('span', null, el('code', { dir: 'ltr', text: g.accountCode }), ' ' + name({ nameAr: g.accountNameAr, nameEn: g.accountNameEn })) },
    { label: 'sal.col.role', render: (g) => t('sal.role.' + g.role) }, { label: 'sal.col.currency', render: (g) => ltr(`${g.currency} ${g.rate !== '1' ? '@' + g.rate : ''}`) },
    { label: 'sal.col.debit', cls: 'num-col', render: (g) => num(g.debit, AMT) }, { label: 'sal.col.credit', cls: 'num-col', render: (g) => num(g.credit, AMT) },
  ], rows: gl });
  const historyPanel = (h) => (h && h.length ? panel('sal.history', table({ columns: [
    { label: 'sal.col.date', render: (x) => ltr(x.at.slice(0, 16).replace('T', ' ')) }, { label: 'sal.col.user', render: (x) => x.actor },
    { label: 'sal.col.action', render: (x) => t('audit.action.' + x.action) }, { label: 'sal.reason', render: (x) => (x.details && x.details.reason) || '' },
  ], rows: h })) : null);
  const printBtn = (app, perm, kind, id) => (app.can(perm) ? button('common.print', () => TAYL.ui.printFrom(`${B}/${kind}/${id}/print?lang=${window.I18N.lang}`), 'btn small') : null);
  const back = (href) => el('a', { class: 'btn small', href, text: t('sal.backToList') });
  const reverseBtn = (app, perm, kind, d) => (d.status === 'posted' && app.can(perm) ? button('sal.reverse', () => reasonDialog('sal.reverse', async (v) => {
    const r = await api.post(`${B}/${kind}/${d.id}/reverse`, { reason: v.reason, ...(v.date ? { date: v.date } : {}), idempotencyKey: ikey() });
    toast(t('sal.reversedOk', { number: r.number })); go(location.hash);
  }, [{ name: 'date', label: 'sal.reverseDate', type: 'date', hint: 'sal.reverseDateHint' }]), 'btn small danger') : null);

  // ════════ لوحة المتابعة ════════
  TAYL.views.salDashboard = {
    key: 'nav.salDashboard', perm: 'sales.view',
    async render(root, app) {
      const p = params(); const brs = await branches();
      const f = { from: el('input', { type: 'date', value: p.get('from') || '', 'aria-label': t('sal.from') }), to: el('input', { type: 'date', value: p.get('to') || '', 'aria-label': t('sal.to') }),
        branchId: select([{ value: '', label: t('ledger.allBranches') }, ...brs.map((b) => ({ value: String(b.id), label: b.code }))], p.get('branchId') || '', { 'aria-label': t('sal.col.branch') }),
        currency: TAYL.combobox.create({ source: S.currency, value: null, label: t('sal.currency') }) };
      const out = el('div');
      const stat = (v, k, href) => el(href ? 'a' : 'div', { class: 'stat', href }, el('span', { class: 'stat-value', dir: 'ltr', text: v }), el('span', { class: 'stat-label', text: t(k) }));
      // عرض نسبي للعرض فقط (Number هنا للرسم لا للحساب المالي)
      const barFill = (pct) => { const x = el('span', { class: 'sal-bar-fill' }); x.style.inlineSize = `${pct}%`; return x; };
      async function load() {
        const q = { from: f.from.value, to: f.to.value, branchId: f.branchId.value, currencyId: f.currency.value ? f.currency.value.id : '' };
        const s = await api.get(`${B}/summary?${new URLSearchParams(Object.fromEntries(Object.entries(q).filter(([, v]) => v)))}`);
        const money = (v) => `${dec(v, AMT)} ${s.baseCurrency}`;
        const bars = (rows, key, lab) => { const max = rows.reduce((m, r) => (r[key] && Number(r[key]) > m ? Number(r[key]) : m), 0) || 1;
          return el('div', { class: 'sal-bars' }, rows.map((r) => el('div', { class: 'sal-bar' }, el('span', { class: 'sal-bar-label', text: lab(r) }), el('span', { class: 'sal-bar-track' }, barFill(Math.max(2, Math.round((Number(r[key]) / max) * 100)))), num(r[key], AMT)))); };
        fill(out,
          s.setupMissing ? el('p', { class: 'notice warn', text: t('sal.setupMissing') }) : null,
          el('p', { class: 'muted', text: `${t('sal.period')}: ${s.from} → ${s.to}` }),
          panel('sal.kpis', el('div', { class: 'stats' },
            stat(money(s.sales), 'sal.kpi.sales', '#/salSalesReports?report=invoices'), stat(money(s.netSales), 'sal.kpi.netSales', '#/salSalesReports?report=net-sales'),
            stat(money(s.receipts), 'sal.kpi.receipts', '#/salReceipts'), stat(money(s.arBalance), 'sal.kpi.arBalance', '#/salCustomerReports?report=balances'),
            stat(`${money(s.overdue)} (${s.overdueCount})`, 'sal.kpi.overdue', '#/salCustomerReports?report=overdue'), stat(`${money(s.unpaid)} (${s.unpaidCount})`, 'sal.kpi.unpaid', '#/salSalesReports?report=unpaid'),
            stat(money(s.returns), 'sal.kpi.returns', '#/salReturns'), stat(s.collectionRatio == null ? '—' : `${dec(s.collectionRatio, 2)}%`, 'sal.kpi.collectionRatio'),
            stat(money(s.openOrders), 'sal.kpi.openOrders', '#/salSalesReports?report=open-orders'))),
          el('div', { class: 'sal-grid' },
            panel('sal.topCustomers', s.topCustomers.length ? bars(s.topCustomers, 'netBase', (r) => r.customer) : el('p', { class: 'muted', text: t('sal.noData') })),
            panel('sal.topDebtors', s.topDebtors.length ? bars(s.topDebtors, 'balance', (r) => r.customer) : el('p', { class: 'muted', text: t('sal.noData') })),
            panel('sal.byBranch', s.byBranch.length ? bars(s.byBranch, 'netBase', (r) => r.branch) : el('p', { class: 'muted', text: t('sal.noData') })),
            panel('sal.trend', s.trend.length ? bars(s.trend, 'netBase', (r) => r.period) : el('p', { class: 'muted', text: t('sal.noData') }))),
          panel('sal.pending', el('div', { class: 'stats' }, ...['quotations', 'orders', 'invoices', 'deliveries', 'returns', 'receipts'].map((k) => stat(String(s.pending[k]), 'sal.pending.' + k)))));
      }
      for (const x of [f.from, f.to, f.branchId]) x.addEventListener('change', wrap(load));
      f.currency.input.addEventListener('change', wrap(load));
      const quick = [
        app.can('quotations.create') ? button('sal.new.quotation', () => go('#/salQuotation'), 'btn small') : null,
        app.can('sales_orders.create') ? button('sal.new.order', () => go('#/salOrder'), 'btn small') : null,
        app.can('sales_invoices.create') ? button('sal.new.invoice', () => go('#/salInvoice'), 'btn small') : null,
        app.can('customer_receipts.create') ? button('sal.new.receipt', () => go('#/salReceipt'), 'btn small') : null,
      ].filter(Boolean);
      fill(root, pageHead('nav.salDashboard', button('keys.button', () => TAYL.keys.help(), 'btn small')),
        panel(null, el('div', { class: 'filters' }, el('label', { class: 'inline' }, t('sal.from'), ' ', f.from), el('label', { class: 'inline' }, t('sal.to'), ' ', f.to), f.branchId, f.currency.node, button('sal.show', wrap(load), 'btn small primary'))),
        quick.length ? panel('sal.quick', el('div', { class: 'form-actions start' }, quick)) : null, out);
      await load();
    },
  };

  // ════════ العملاء ════════
  const TYPES = ['company', 'individual', 'other'];
  async function historyDialog(r) {
    const rows = await api.get(`${B}/customers/${r.id}/history`);
    const ch = (d) => (d && d.changes ? Object.entries(d.changes).map(([k, v]) => `${k}: ${v.from ?? '—'} → ${v.to ?? '—'}`).join(' | ') : '');
    modal({ title: `${t('sal.history')} — ${r.code}`, wide: true, body: table({ columns: [
      { label: 'sal.col.date', render: (x) => ltr(x.at.slice(0, 16).replace('T', ' ')) }, { label: 'sal.col.user', render: (x) => x.actor },
      { label: 'sal.col.action', render: (x) => t('audit.action.' + x.action) }, { label: 'sal.col.changes', render: (x) => el('small', { dir: 'ltr', text: ch(x.details) }) },
    ], rows }) });
  }
  TAYL.views.salCustomers = TAYL.masterView({
    key: 'nav.salCustomers', resource: 'customers', base: `${B}/customers`, exportName: 'customers', addKey: 'sal.addCustomer', editKey: 'sal.editCustomer', intro: 'sal.customersIntro',
    columns: [
      { label: 'sal.code', render: (r) => el('code', { dir: 'ltr', text: r.code }), sortValue: (r) => r.code },
      { label: 'common.nameAr', render: (r) => r.nameAr }, { label: 'common.nameEn', render: (r) => r.nameEn }, { label: 'sal.customerType', render: (r) => t('sal.ctype.' + r.customerType) },
      { label: 'sal.phone', render: (r) => ltr(r.phone) }, { label: 'sal.taxNumber', render: (r) => ltr(r.taxNumber) }, { label: 'sal.city', render: (r) => r.city || '' },
      { label: 'sal.branch', render: (r) => ltr(r.branchCode || t('sal.allBranches')) }, { label: 'sal.creditLimit', cls: 'num-col', render: (r) => num(r.creditLimit, AMT) },
      { label: 'sal.balance', cls: 'num-col', render: (r) => num(r.balance, AMT) }, { label: 'sal.lastActivity', render: (r) => ltr(r.lastActivity) },
      { label: 'common.status', render: (r) => badge(r.isActive ? 'common.active' : 'common.inactive', r.isActive ? 'ok' : 'muted') },
    ],
    filters: [{ name: 'customerType', label: 'sal.customerType', options: () => TYPES.map((c) => ({ value: c, label: t('sal.ctype.' + c) })) }],
    rowActions: (r, app) => [button('sal.history', wrap(() => historyDialog(r)), 'btn small'),
      app.can('customers.view') ? button('sal.statement', () => go('#/salStatement?customerId=' + r.id), 'btn small') : null],
    fields: (row, app) => [
      { ...TAYL.fields.code(row, 30), required: false, hint: 'sal.codeHint' }, ...TAYL.fields.names(row, 200),
      { name: 'customerType', label: 'sal.customerType', type: 'select', required: true, value: row ? row.customerType : 'company', options: TYPES.map((c) => ({ value: c, label: t('sal.ctype.' + c) })) },
      { name: 'taxNumber', label: 'sal.taxNumber', dir: 'ltr', value: row && row.taxNumber, hint: 'sal.similarHint' }, { name: 'registrationNo', label: 'sal.registrationNo', dir: 'ltr', value: row && row.registrationNo },
      { name: 'phone', label: 'sal.phone', dir: 'ltr', value: row && row.phone }, { name: 'email', label: 'sal.email', dir: 'ltr', value: row && row.email },
      { name: 'contactPerson', label: 'sal.contactPerson', value: row && row.contactPerson }, { name: 'city', label: 'sal.city', value: row && row.city },
      { name: 'governorate', label: 'sal.governorate', value: row && row.governorate }, { name: 'country', label: 'sal.country', value: row && row.country },
      { name: 'address', label: 'sal.address', type: 'textarea', value: row && row.address },
      { name: 'branchId', label: 'sal.branch', type: 'select', value: row && row.branchId ? String(row.branchId) : '', options: [{ value: '', label: t('sal.allBranches') }, ...(app.session.branches || []).map((b) => ({ value: String(b.id), label: b.code }))] },
      { name: 'currencyId', label: 'sal.currency', type: 'combobox', required: true, source: S.currency, value: cbVal(row && row.currencyId, row && row.currencyCode) },
      { name: 'paymentTermId', label: 'sal.paymentTerm', type: 'combobox', source: S.term, value: cbVal(row && row.paymentTermId) },
      { name: 'paymentMethodId', label: 'sal.paymentMethod', type: 'combobox', source: S.method, value: cbVal(row && row.paymentMethodId) },
      { name: 'creditDays', label: 'sal.creditDays', type: 'number', min: 0, value: row && row.creditDays },
      { name: 'creditLimit', label: 'sal.creditLimit', dir: 'ltr', inputmode: 'decimal', value: row && row.creditLimit, hint: 'sal.creditLimitHint' },
      { name: 'taxCodeId', label: 'sal.defaultTax', type: 'combobox', source: S.tax, value: cbVal(row && row.taxCodeId) },
      { name: 'costCenterId', label: 'sal.costCenter', type: 'combobox', source: S.cc, value: cbVal(row && row.costCenterId) },
      ...(app.can('customers.manage_accounts') ? [
        { name: 'arAccountId', label: 'sal.arAccount', type: 'combobox', source: S.account, value: cbVal(row && row.arAccountId), hint: 'sal.inheritHint' },
        { name: 'salesAccountId', label: 'sal.salesAccount', type: 'combobox', source: S.account, value: cbVal(row && row.salesAccountId) },
        { name: 'returnsAccountId', label: 'sal.returnsAccount', type: 'combobox', source: S.account, value: cbVal(row && row.returnsAccountId) },
        { name: 'discountAccountId', label: 'sal.discountAccount', type: 'combobox', source: S.account, value: cbVal(row && row.discountAccountId) }] : []),
      { name: 'duplicateReason', label: 'sal.duplicateReason', value: '', hint: 'sal.duplicateHint' },
      { name: 'notes', label: 'sal.notes', type: 'textarea', value: row && row.notes },
    ],
    toBody: (v) => { const o = { ...v }; for (const k of ['code', 'creditLimit', 'phone', 'email', 'taxNumber', 'contactPerson', 'city', 'governorate', 'country', 'address', 'registrationNo', 'notes', 'duplicateReason']) if (o[k] === '') { if (k === 'code' || k === 'duplicateReason') delete o[k]; else o[k] = null; }
      o.branchId = o.branchId ? Number(o.branchId) : null; return o; },
    top: () => el('p', { class: 'muted', text: t('sal.similarNote') }),
  });
  TAYL.views.salTaxCodes = TAYL.masterView({
    key: 'nav.salTaxCodes', resource: 'sales_tax_codes', base: `${B}/tax-codes`, exportName: 'sales-tax-codes', addKey: 'sal.addTax', editKey: 'sal.editTax', intro: 'sal.taxIntro',
    columns: [{ label: 'sal.code', render: (r) => el('code', { dir: 'ltr', text: r.code }) }, { label: 'common.name', render: (r) => name(r) }, { label: 'sal.taxRate', render: (r) => ltr(r.rate + '%') },
      { label: 'sal.account', render: (r) => ltr(r.account ? r.account.code : '') }, { label: 'common.status', render: (r) => badge(r.isActive ? 'common.active' : 'common.inactive', r.isActive ? 'ok' : 'muted') }],
    fields: (row) => [TAYL.fields.code(row, 30), ...TAYL.fields.names(row, 120),
      { name: 'rate', label: 'sal.taxRate', required: true, dir: 'ltr', inputmode: 'decimal', value: row ? row.rate : '' },
      { name: 'accountId', label: 'sal.taxAccount', type: 'combobox', source: S.account, value: cbVal(row && row.accountId, row && row.account && row.account.code) }, TAYL.fields.description(row)],
  });

  // ════════ كشف حساب العميل ════════
  TAYL.views.salStatement = {
    key: 'nav.salStatement', perm: ['customers.view', 'customer_reports.view'],
    async render(root, app) {
      const p = params();
      const c = TAYL.combobox.create({ source: S.customer, value: p.get('customerId') ? cbVal(Number(p.get('customerId'))) : null, label: t('sal.col.customer') });
      const from = el('input', { type: 'date', 'aria-label': t('sal.from') }); const to = el('input', { type: 'date', 'aria-label': t('sal.to') });
      const out = el('div');
      async function load() {
        const id = c.value ? c.value.id : null;
        if (!id) { fill(out, el('p', { class: 'muted', text: t('sal.pickCustomer') })); return; }
        const qs = new URLSearchParams({ customerId: id, ...(from.value ? { from: from.value } : {}), ...(to.value ? { to: to.value } : {}) }).toString();
        const [acc, stmt] = await Promise.all([api.get(`${B}/customers/${id}/account`), api.get(`${B}/reports/statement?${qs}`)]);
        fill(out,
          panel('sal.balances', table({ columns: [{ label: 'sal.col.currency', render: (b) => ltr(b.currency) }, { label: 'sal.col.balanceFc', cls: 'num-col', render: (b) => num(b.balanceFc, AMT) },
            { label: 'sal.col.balance', cls: 'num-col', render: (b) => num(b.balance, AMT) }], rows: acc.balances }),
          facts([['sal.creditLimit', num(acc.creditLimit, AMT)], ['sal.exposure', [num(acc.exposure.total, AMT), ' ', ltr(acc.baseCurrency)]], ['sal.openOrdersValue', num(acc.exposure.openOrders, AMT)]])),
          panel('sal.openInvoices', table({ columns: [{ label: 'sal.col.number', render: (x) => el('a', { href: '#/salInvoice?id=' + x.id, dir: 'ltr', text: x.number }) }, { label: 'sal.col.date', render: (x) => ltr(x.date) },
            { label: 'sal.col.due', render: (x) => [ltr(x.dueDate), x.overdue ? badge('sal.overdue', 'bad') : null] }, { label: 'sal.col.total', cls: 'num-col', render: (x) => num(x.total, AMT) },
            { label: 'sal.col.outstanding', cls: 'num-col', render: (x) => num(x.outstanding, AMT) }, { label: 'sal.col.currency', render: (x) => ltr(x.currency) }], rows: acc.openInvoices })),
          acc.unallocated.length ? panel('sal.unallocatedReceipts', table({ columns: [{ label: 'sal.col.number', render: (x) => el('a', { href: '#/salReceipt?id=' + x.id, dir: 'ltr', text: x.number }) },
            { label: 'sal.col.date', render: (x) => ltr(x.date) }, { label: 'sal.col.unallocated', cls: 'num-col', render: (x) => num(x.unallocated, AMT) }], rows: acc.unallocated })) : null,
          panel('sal.report.statement', el('div', { class: 'form-actions start' },
            app.can('customer_reports.print') ? button('common.print', () => TAYL.ui.printFrom(`${B}/reports/statement/print?${qs}&lang=${window.I18N.lang}`), 'btn small') : null,
            app.can('customer_reports.export') ? button('common.export', () => TAYL.ui.download(`${B}/reports/statement/export.xlsx?${qs}&lang=${window.I18N.lang}`, 'statement.xlsx'), 'btn small') : null), reportTable(stmt)));
      }
      for (const x of [from, to]) x.addEventListener('change', wrap(load));
      c.input.addEventListener('change', wrap(load));
      fill(root, pageHead('nav.salStatement'), panel(null, el('div', { class: 'filters' }, c.node, el('label', { class: 'inline' }, t('sal.from'), ' ', from), el('label', { class: 'inline' }, t('sal.to'), ' ', to), button('sal.show', wrap(load), 'btn small primary'))), out);
      await load();
    },
  };

  // ════════ قوائم المستندات ════════
  function docList({ key, perm, path, view, statuses, columns, newRoute, newPerm, kind }) {
    return {
      key, perm,
      async render(root, app) {
        const f = { q: el('input', { type: 'search', id: 'page-search', placeholder: t('sal.searchDocs'), 'aria-label': t('common.search') }),
          status: select([{ value: '', label: t('common.allStatuses') }, ...statuses.map((s) => ({ value: s, label: t('sal.status.' + s) }))], '', { 'aria-label': t('common.status') }),
          from: el('input', { type: 'date', 'aria-label': t('sal.from') }), to: el('input', { type: 'date', 'aria-label': t('sal.to') }) };
        const holder = el('div');
        async function load() {
          const q = { q: f.q.value, status: f.status.value, from: f.from.value, to: f.to.value, ...(kind ? { kind } : {}) };
          const r = await api.get(`${B}/${path}?${new URLSearchParams(Object.fromEntries(Object.entries(q).filter(([, v]) => v)))}`);
          fill(holder, table({ columns: [{ label: 'sal.col.number', render: (d) => el('a', { href: `#/${view}?id=${d.id}`, dir: 'ltr', text: docLabel(d) }) }, ...columns,
            { label: 'common.status', render: (d) => st(d.displayStatus || d.status) }], rows: r.items }), el('p', { class: 'muted', text: t('master.count', { n: r.total ?? r.items.length }) }));
        }
        for (const k of ['status', 'from', 'to']) f[k].addEventListener('change', wrap(load));
        f.q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); wrap(load)(); } });
        const canNew = newRoute && app.can(newPerm);
        TAYL.keys.setPage([canNew ? { combo: 'Ctrl+N', alt: 'Alt+N', labelKey: 'keys.new', run: () => go(newRoute) } : null, { combo: 'Ctrl+F', labelKey: 'keys.search', run: () => f.q.focus() }]);
        fill(root, pageHead(key, canNew ? button('sal.new', () => go(newRoute), 'btn primary') : null, button('keys.button', () => TAYL.keys.help(), 'btn small')),
          panel(null, el('div', { class: 'filters' }, f.q, f.status, f.from, f.to), holder));
        await load();
      },
    };
  }
  const cusCol = { label: 'sal.col.customer', render: (d) => `${d.customerCode} — ${name({ nameAr: d.customerNameAr, nameEn: d.customerNameEn })}` };
  const dateCol = { label: 'sal.col.date', render: (d) => ltr(d.date) };
  const totalCol = { label: 'sal.col.total', cls: 'num-col', render: (d) => [num(d.total, AMT), ' ', ltr(d.currency)] };
  TAYL.views.salQuotations = docList({ key: 'nav.salQuotations', perm: 'quotations.view', path: 'quotations', view: 'salQuotation', newRoute: '#/salQuotation', newPerm: 'quotations.create',
    statuses: ['draft', 'approved', 'sent', 'accepted', 'rejected', 'expired', 'converted', 'cancelled'], columns: [dateCol, { label: 'sal.validUntil', render: (d) => ltr(d.validUntil) }, cusCol, totalCol] });
  TAYL.views.salOrders = docList({ key: 'nav.salOrders', perm: 'sales_orders.view', path: 'orders', view: 'salOrder', newRoute: '#/salOrder', newPerm: 'sales_orders.create',
    statuses: ['draft', 'approved', 'in_progress', 'partial', 'completed', 'closed', 'cancelled'], columns: [dateCol, { label: 'sal.col.expected', render: (d) => [ltr(d.expectedDate), d.late ? badge('sal.late', 'bad') : null] }, cusCol, totalCol] });
  TAYL.views.salDeliveries = docList({ key: 'nav.salDeliveries', perm: 'sales_deliveries.view', path: 'deliveries', view: 'salDelivery', newRoute: '#/salDelivery', newPerm: 'sales_deliveries.create',
    statuses: ['draft', 'posted', 'reversed', 'cancelled'], columns: [dateCol, cusCol, { label: 'sal.doc.order', render: (d) => ltr(d.orderNumber || d.invoiceNumber || t('sal.direct')) },
      { label: 'sal.col.warehouse', render: (d) => ltr(d.warehouseCode) }, { label: 'sal.col.cost', cls: 'num-col', render: (d) => num(d.totalCost, AMT) }] });
  const invCols = [{ label: 'sal.col.kind', render: (d) => [t('sal.kind.' + d.kind), d.isOpening ? [' ', badge('sal.opening', '')] : null] }, dateCol, { label: 'sal.col.due', render: (d) => [ltr(d.dueDate), d.overdue ? badge('sal.overdue', 'bad') : null] },
    cusCol, { label: 'sal.col.saleType', render: (d) => t('sal.saleType.' + d.saleType) }, totalCol, { label: 'sal.col.outstanding', cls: 'num-col', render: (d) => num(d.outstanding, AMT) }];
  TAYL.views.salInvoices = docList({ key: 'nav.salInvoices', perm: 'sales_invoices.view', path: 'invoices', view: 'salInvoice', newRoute: '#/salInvoice', newPerm: 'sales_invoices.create', kind: 'invoice',
    statuses: ['draft', 'approved', 'posted', 'partial', 'paid', 'reversed', 'cancelled'], columns: invCols });
  TAYL.views.salNotes = docList({ key: 'nav.salNotes', perm: 'sales_notes.view', path: 'invoices', view: 'salInvoice', newRoute: '#/salInvoice?kind=credit_note', newPerm: 'sales_notes.create', kind: 'notes',
    statuses: ['draft', 'approved', 'posted', 'reversed', 'cancelled'], columns: invCols });
  TAYL.views.salReturns = docList({ key: 'nav.salReturns', perm: 'sales_returns.view', path: 'returns', view: 'salReturn', statuses: ['draft', 'approved', 'posted', 'reversed', 'cancelled'],
    columns: [dateCol, cusCol, { label: 'sal.doc.invoice', render: (d) => ltr(d.invoiceNumber) }, totalCol, { label: 'sal.reason', render: (d) => d.reason }] });
  TAYL.views.salReceipts = docList({ key: 'nav.salReceipts', perm: 'customer_receipts.view', path: 'receipts', view: 'salReceipt', newRoute: '#/salReceipt', newPerm: 'customer_receipts.create',
    statuses: ['draft', 'posted', 'reversed', 'bounced', 'cancelled'], columns: [dateCol, cusCol, { label: 'sal.col.treasury', render: (d) => ltr(d.treasuryCode) },
      { label: 'sal.col.method', render: (d) => t('sal.method.' + d.method) }, { label: 'sal.col.amount', cls: 'num-col', render: (d) => [num(d.amount, AMT), ' ', ltr(d.currency)] },
      { label: 'sal.col.unallocated', cls: 'num-col', render: (d) => num(d.unallocated, AMT) }] });

  // ════════ محرر السطور ════════
  function linesEditor(cols, { onItem } = {}) {
    const body = el('tbody'); const rows = [];
    function add(v = {}) {
      const r = { inputs: {} };
      const cells = cols.map((c) => {
        let input;
        if (c.type === 'item') { const cb = TAYL.combobox.create({ source: S.item, value: v.itemId ? { id: v.itemId, label: itemText(v) } : null, label: t(c.label), onChange: () => refreshUnits() }); r.inputs[c.key] = { value: () => (cb.value ? cb.value.id : null), node: cb.node }; }
        else if (['account', 'cc', 'tax'].includes(c.type)) { const cb = TAYL.combobox.create({ source: S[c.type], value: cbVal(v[c.key], v[c.key + 'Label']), label: t(c.label) }); r.inputs[c.key] = { value: () => (cb.value ? cb.value.id : null), node: cb.node }; }
        else if (c.type === 'unit') { input = el('select', { 'aria-label': t(c.label) }); r.inputs[c.key] = { value: () => Number.parseInt(input.value, 10) || null, node: input, sel: input }; }
        else if (c.type === 'select') { input = select(c.options(), v[c.key] ?? c.default ?? '', { 'aria-label': t(c.label) }); r.inputs[c.key] = { value: () => input.value || null, node: input }; }
        else if (c.type === 'check') { input = el('input', { type: 'checkbox', 'aria-label': t(c.label) }); input.checked = !!v[c.key]; r.inputs[c.key] = { value: () => input.checked, node: input }; }
        else if (c.type === 'ro') { input = el('span', { class: 'muted' }, c.render ? c.render(v) : String(v[c.key] ?? '')); r.inputs[c.key] = { value: () => v[c.key] ?? null, node: input, ro: true }; }
        else { input = el('input', { type: 'text', dir: c.type === 'dec' ? 'ltr' : null, inputmode: c.type === 'dec' ? 'decimal' : null, class: c.type === 'dec' ? 'num' : null, 'aria-label': t(c.label),
          value: v[c.key] && (v[c.key] !== '0' || c.keepZero) ? v[c.key] : '' }); r.inputs[c.key] = { value: () => input.value.trim() || null, node: input }; }
        return el('td', { class: c.type === 'item' || ['account', 'cc', 'tax'].includes(c.type) ? 'cb-cell' : null }, r.inputs[c.key].node);
      });
      async function refreshUnits() {
        const u = r.inputs.unitId; const it = r.inputs.itemId;
        if (!u || !it) return;
        u.sel.replaceChildren();
        const id = it.value();
        if (!id) { u.sel.append(el('option', { value: '', text: '—' })); return; }
        const x = await api.get(`${B}/ref/items/${id}/units`);
        u.sel.append(el('option', { value: String(x.base.unitId), text: x.base.unitCode }), ...x.units.filter((y) => y.isActive).map((y) => el('option', { value: String(y.unitId), text: `${y.unitCode} (${dec(y.factor)})` })));
        if (v.unitId) u.sel.value = String(v.unitId);
        if (onItem) onItem(r, id);
      }
      const remove = el('button', { type: 'button', class: 'btn small icon danger', title: t('journal.removeLine'), 'aria-label': t('journal.removeLine'), text: '×', on: { click: () => { rows.splice(rows.indexOf(r), 1); tr.remove(); } } });
      const tr = el('tr', null, cells, el('td', null, remove));
      r.v = v; rows.push(r); body.append(tr);
      if (r.inputs.unitId) refreshUnits();
      return r;
    }
    const read = () => rows.map((r) => {
      const o = { ...(r.v.keep || {}) };
      for (const c of cols) { const x = r.inputs[c.key]; if (x.ro) continue; const val = x.value(); if (val !== null && val !== '' && val !== false) o[c.key] = val; }
      return o;
    }).filter((o) => Object.keys(o).length);
    const node = el('div', { class: 'table-wrap' }, el('table', { class: 'data inv-lines' }, el('thead', null, el('tr', null, cols.map((c) => el('th', { class: c.required ? 'req' : null, text: t(c.label) })), el('th', null))), body));
    return { node, add, read, rows };
  }
  function editorShell(root, { titleKey, backHref, intro, head, lines, actions, extra }) {
    const alert = el('p', { class: 'form-alert', role: 'alert', hidden: true });
    const run = (fn) => async () => { alert.hidden = true; try { await fn(); } catch (e) { alert.hidden = false; alert.textContent = errorText(e) + detailText(e); } };
    TAYL.keys.setPage([lines ? { combo: 'Alt+L', alt: 'Insert', labelKey: 'journal.addLine', run: () => lines.add() } : null, actions[0] ? { combo: 'Ctrl+S', labelKey: 'keys.save', run: run(actions[0].fn) } : null]);
    fill(root, pageHead(titleKey, button('keys.button', () => TAYL.keys.help(), 'btn small'), back(backHref)), intro ? el('p', { class: 'muted', text: t(intro) }) : null,
      panel(null, el('div', { class: 'form-grid' }, head), lines ? [lines.node, el('div', { class: 'form-actions start' }, button('journal.addLine', () => lines.add(), 'btn small'))] : null, extra || null, alert,
        el('div', { class: 'form-actions' }, actions.filter(Boolean).map((a) => button(a.key, run(a.fn), a.cls || 'btn')))));
  }
  const inp = (v, attrs = {}) => el('input', { value: v ?? '', ...attrs });
  const dateIn = (v) => el('input', { type: 'date', value: v || '' });
  const cb = (source, value, labelKey) => TAYL.combobox.create({ source, value, label: t(labelKey) });
  const v0 = (x) => (x && x.value ? x.value.id : null);
  const txt = (x) => (x.value.trim() ? x.value.trim() : null);
  const branchSel = (brs, value) => select(brs.map((b) => ({ value: String(b.id), label: `${b.code} — ${name(b)}` })), value);
  const whSel = (whs, value, quarantine = false) => select([{ value: '', label: '—' }, ...whs.filter((w) => (w.whType === 'quarantine') === quarantine).map((w) => ({ value: String(w.id), label: `${w.code} — ${name(w)}` }))], value);
  const LINE_COLS = [{ key: 'itemId', label: 'sal.col.item', type: 'item' }, { key: 'description', label: 'sal.col.description', type: 'text' }, { key: 'unitId', label: 'sal.col.unit', type: 'unit' },
    { key: 'qty', label: 'sal.col.qty', type: 'dec', required: true }, { key: 'unitPrice', label: 'sal.col.unitPrice', type: 'dec', required: true, keepZero: true },
    { key: 'discountPct', label: 'sal.col.discountPct', type: 'dec' }, { key: 'discount', label: 'sal.col.discountAmt', type: 'dec' }, { key: 'taxCodeId', label: 'sal.col.taxCode', type: 'tax' }];
  const totalsPanel = (d) => panel('sal.totals', facts([['sal.col.totalQty', num(d.totalQty)], ['sal.col.gross', num(d.gross, AMT)], ['sal.col.discount', num(d.discount, AMT)], ['sal.col.taxable', num(d.net, AMT)],
    ['sal.col.tax', num(d.tax, AMT)], ['sal.col.total', [num(d.total, AMT), ' ', ltr(d.currency)]], d.paid != null ? ['sal.col.paid', num(d.paid, AMT)] : null, d.outstanding != null ? ['sal.col.outstanding', num(d.outstanding, AMT)] : null]),
  el('p', { class: 'hint', text: t('sal.taxBasisHint') }));
  const linesView = (d, extra = []) => panel('sal.lines', table({ columns: [
    { label: 'sal.col.item', render: (l) => itemText(l) }, { label: 'sal.col.unit', render: (l) => ltr(l.unitCode) }, { label: 'sal.col.qty', cls: 'num-col', render: (l) => num(l.qty) },
    { label: 'sal.col.unitPrice', cls: 'num-col', render: (l) => num(l.unitPrice, PRICE) }, { label: 'sal.col.discount', cls: 'num-col', render: (l) => num(l.discount, AMT) },
    { label: 'sal.col.headerDiscount', cls: 'num-col', render: (l) => num(l.headerDiscount, AMT) }, { label: 'sal.col.taxRate', render: (l) => ltr(l.taxRate + '%') },
    { label: 'sal.col.tax', cls: 'num-col', render: (l) => num(l.tax, AMT) }, { label: 'sal.col.total', cls: 'num-col', render: (l) => num(l.total, AMT) }, ...extra,
  ], rows: d.lines }));
  const customerHead = async (h, d) => {
    h.customer.input.addEventListener('change', wrap(async () => {
      const id = v0(h.customer); if (!id) return;
      const c = await api.get(`${B}/customers/${id}`);
      if (h.currency && !v0(h.currency)) h.currency.set(cbVal(c.currencyId, c.currencyCode));
      if (h.info) fill(h.info, el('span', { class: 'muted' }, `${t('sal.balance')}: `, num(c.balance, AMT), c.creditLimit ? [' · ', t('sal.creditLimit'), ': ', num(c.creditLimit, AMT)] : null));
    }));
    void d;
  };

  // ════════ عرض السعر وأمر البيع (محرر مشترك) ════════
  function quoteOrderEditor(kind) {
    const isQ = kind === 'quotation';
    const path = isQ ? 'quotations' : 'orders'; const view = isQ ? 'salQuotation' : 'salOrder'; const list = isQ ? '#/salQuotations' : '#/salOrders';
    return {
      key: isQ ? 'nav.salQuotations' : 'nav.salOrders', perm: isQ ? 'quotations.view' : 'sales_orders.view',
      async render(root, app) {
        const id = params().get('id');
        const d = id ? await api.get(`${B}/${path}/${id}`) : null;
        if (d && d.status !== 'draft') return (isQ ? viewQuotation : viewOrder)(root, app, d);
        const m = await meta(); const brs = await branches(); const whs = isQ ? [] : await warehouses();
        const curB = app.session.branch ? app.session.branch.id : (brs[0] && brs[0].id);
        const h = { customer: cb(S.customer, d ? { id: d.customerId, label: cus(d.customer) } : null, 'sal.col.customer'), branchId: branchSel(brs, d ? d.branchId : curB),
          date: dateIn(d ? (isQ ? d.quoteDate : d.orderDate) : m.today), second: dateIn(d ? (isQ ? d.validUntil : d.expectedDate) : ''), currency: cb(S.currency, d ? cbVal(d.currencyId, d.currency) : null, 'sal.currency'),
          term: cb(S.term, cbVal(d && d.paymentTermId), 'sal.paymentTerm'), customerRef: inp(d && d.customerRef, { dir: 'ltr', maxlength: 60 }), headerDiscount: inp(d && d.headerDiscount !== '0' ? d.headerDiscount : '', { dir: 'ltr', inputmode: 'decimal' }),
          warehouseId: isQ ? null : whSel(whs, d ? d.warehouseId : ''), deliveryAddress: isQ ? null : inp(d && d.deliveryAddress, { maxlength: 300 }), notes: el('textarea', { rows: 2, maxlength: 1000 }), info: el('div'),
          rate: inp('', { dir: 'ltr', inputmode: 'decimal' }), rateReason: inp('', { maxlength: 300 }) };
        if (d && d.notes) h.notes.value = d.notes;
        await customerHead(h, d);
        const lines = linesEditor(LINE_COLS);
        if (d) d.lines.forEach((l) => lines.add({ ...l, discount: l.discountPct !== '0' ? '' : l.discount })); else lines.add({ taxCodeId: m.settings.defaultTaxCodeId });
        let cur0 = d;
        const body = () => ({ customerId: v0(h.customer), branchId: Number(h.branchId.value), [isQ ? 'quoteDate' : 'orderDate']: h.date.value, [isQ ? 'validUntil' : 'expectedDate']: h.second.value || null,
          currencyId: v0(h.currency), paymentTermId: v0(h.term), customerRef: txt(h.customerRef), headerDiscount: txt(h.headerDiscount) || '0', notes: txt(h.notes),
          ...(isQ ? {} : { warehouseId: Number.parseInt(h.warehouseId.value, 10) || null, deliveryAddress: txt(h.deliveryAddress) }),
          ...(txt(h.rate) ? { rate: txt(h.rate), rateReason: txt(h.rateReason) } : {}), lines: lines.read() });
        const save = async () => { cur0 = cur0 ? await api.put(`${B}/${path}/${cur0.id}`, body()) : await api.post(`${B}/${path}`, body()); history.replaceState(null, '', `#/${view}?id=${cur0.id}`); toast(t('common.saved')); return cur0; };
        const appr = isQ ? (m.settings.quotationApproval ? 'quotations.approve' : 'quotations.create') : (m.settings.orderApproval ? 'sales_orders.approve' : 'sales_orders.create');
        editorShell(root, { titleKey: d ? (isQ ? 'sal.editQuotation' : 'sal.editOrder') : (isQ ? 'sal.new.quotation' : 'sal.new.order'), backHref: list, intro: isQ ? 'sal.help.quotation' : 'sal.help.order',
          head: [field('sal.col.customer', h.customer.node, true), el('div', { class: 'field' }, h.info), field('sal.col.branch', h.branchId, true), field('sal.col.date', h.date, true),
            field(isQ ? 'sal.validUntil' : 'sal.col.expected', h.second), field('sal.currency', h.currency.node, false, 'sal.currencyHint'), field('sal.paymentTerm', h.term.node),
            field('sal.customerRef', h.customerRef), field('sal.headerDiscount', h.headerDiscount, false, 'sal.headerDiscountHint'),
            isQ ? null : [field('sal.col.warehouse', h.warehouseId), field('sal.deliveryAddress', h.deliveryAddress)],
            app.can('sales.override_rate') ? [field('sal.manualRate', h.rate), field('sal.rateReason', h.rateReason)] : null, el('div', { class: 'field full' }, el('label', { text: t('sal.notes') }), h.notes)],
          lines, extra: d ? totalsPanel({ ...d, totalQty: null, paid: null, outstanding: null }) : null,
          actions: [{ key: 'sal.saveDraft', fn: save },
            app.can(appr) ? { key: 'sal.approve', cls: 'btn primary', fn: async () => { const x = await save(); await approveDoc(path, x.id, view); } } : null,
            cur0 && app.can(isQ ? 'quotations.cancel' : 'sales_orders.cancel') ? { key: 'sal.cancelDoc', cls: 'btn danger', fn: () => reasonDialog('sal.cancelDoc', async (v) => { await api.post(`${B}/${path}/${cur0.id}/cancel`, v); go(list); }) } : null] });
      },
    };
  }
  /** الاعتماد؛ عند تجاوز الحد الائتماني يُطلب سبب موثق (والتجاوز في سياسة المنع لمن يملك الصلاحية فقط). */
  async function approveDoc(path, id2, view) {
    try { await api.post(`${B}/${path}/${id2}/approve`, {}); go(`#/${view}?id=${id2}`); } catch (e) {
      const ask = e && (e.code === 'CREDIT_REASON_REQUIRED' || (e.code === 'CREDIT_LIMIT_EXCEEDED' && TAYL.app.can('sales.credit_override')));
      if (!ask) throw e;
      reasonDialog('sal.creditOverride', async (v) => { await api.post(`${B}/${path}/${id2}/approve`, { creditReason: v.reason }); go(`#/${view}?id=${id2}`); });
    }
  }
  TAYL.views.salQuotation = quoteOrderEditor('quotation');
  TAYL.views.salOrder = quoteOrderEditor('order');
  function viewQuotation(root, app, d) {
    const act = (path, needReason) => () => { const run = async (b) => { await api.post(`${B}/quotations/${d.id}/${path}`, b); go(location.hash); }; if (needReason) reasonDialog('sal.act.' + path, run); else wrap(() => run({}))(); };
    const open = ['approved', 'sent'].includes(d.storedStatus);
    fill(root, pageHead('nav.salQuotations', printBtn(app, 'quotations.print', 'quotations', d.id),
      d.status === 'approved' && app.can('quotations.send') ? button('sal.act.send', act('send'), 'btn small') : null,
      open && d.status !== 'expired' && app.can('quotations.decide') ? button('sal.act.accept', act('accept'), 'btn small primary') : null,
      open && app.can('quotations.decide') ? button('sal.act.reject', act('reject', true), 'btn small') : null,
      d.status === 'accepted' && app.can('sales_orders.create') ? button('sal.toOrder', wrap(async () => { const o = await api.post(`${B}/quotations/${d.id}/order`, {}); go('#/salOrder?id=' + o.id); }), 'btn small primary') : null,
      d.order ? el('a', { class: 'btn small', href: '#/salOrder?id=' + d.order.id, text: `${t('sal.doc.order')} ${d.order.number || ''}` }) : null,
      open && app.can('quotations.cancel') ? button('sal.cancelDoc', act('cancel', true), 'btn small danger') : null, back('#/salQuotations')),
    panel(null, facts([['sal.col.number', ltr(d.number)], ['common.status', st(d.status)], ['sal.col.customer', cus(d.customer)], ['sal.col.date', ltr(d.quoteDate)], ['sal.validUntil', ltr(d.validUntil)],
      ['sal.currency', ltr(`${d.currency} @ ${d.rate}`)], ['sal.customerRef', ltr(d.customerRef)], ['sal.statusReason', d.statusReason], ['sal.approvedBy', d.approvedBy], ['sal.notes', d.notes]])),
    linesView(d), totalsPanel({ ...d, totalQty: null, paid: null, outstanding: null }), historyPanel(d.history));
  }
  function viewOrder(root, app, d) {
    const act = (path) => () => reasonDialog('sal.act.' + path, async (v) => { await api.post(`${B}/orders/${d.id}/${path}`, v); go(location.hash); });
    const open = ['approved', 'in_progress', 'partial'].includes(d.status);
    fill(root, pageHead('nav.salOrders', printBtn(app, 'sales_orders.print', 'orders', d.id),
      open && app.can('sales_deliveries.create') ? button('sal.deliver', wrap(async () => { const r = await api.post(`${B}/orders/${d.id}/delivery`, {}); go('#/salDelivery?id=' + r.id); }), 'btn small primary') : null,
      open && app.can('sales_invoices.create') ? button('sal.toInvoice', wrap(async () => { const r = await api.post(`${B}/orders/${d.id}/invoice`, {}); go('#/salInvoice?id=' + r.id); }), 'btn small') : null,
      open && app.can('sales_orders.close') ? button('sal.act.close', act('close'), 'btn small') : null,
      ['approved', 'in_progress'].includes(d.status) && app.can('sales_orders.cancel') ? button('sal.cancelDoc', act('cancel'), 'btn small danger') : null, back('#/salOrders')),
    panel(null, facts([['sal.col.number', ltr(d.number)], ['common.status', st(d.status)], ['sal.col.customer', cus(d.customer)], ['sal.col.date', ltr(d.orderDate)],
      ['sal.col.expected', [ltr(d.expectedDate), d.late ? badge('sal.late', 'bad') : null]], ['sal.doc.quotation', d.quotation ? el('a', { href: '#/salQuotation?id=' + d.quotation.id, dir: 'ltr', text: d.quotation.number }) : ''],
      ['sal.col.warehouse', d.warehouse ? d.warehouse.code : ''], ['sal.currency', ltr(`${d.currency} @ ${d.rate}`)], ['sal.col.totalBase', [num(d.totalBase, AMT), ' ', ltr(d.baseCurrency)]],
      ['sal.creditReason', d.creditReason], ['sal.statusReason', d.statusReason], ['sal.approvedBy', d.approvedBy]])),
    linesView(d, [{ label: 'sal.col.ordered', cls: 'num-col', render: (l) => num(l.ordered) }, { label: 'sal.col.delivered', cls: 'num-col', render: (l) => num(l.delivered) },
      { label: 'sal.col.invoiced', cls: 'num-col', render: (l) => num(l.invoiced) }, { label: 'sal.col.remaining', cls: 'num-col', render: (l) => num(l.remaining) }]),
    d.deliveries.length || d.invoices.length ? panel('sal.related', el('p', { class: 'inv-links' },
      d.deliveries.map((x) => [el('a', { href: '#/salDelivery?id=' + x.id, dir: 'ltr', text: x.number || '#' + x.id }), ' ']), d.invoices.map((x) => [el('a', { href: '#/salInvoice?id=' + x.id, dir: 'ltr', text: x.number || '#' + x.id }), ' ']))) : null,
    historyPanel(d.history));
  }
  // ════════ مستند التسليم ════════
  TAYL.views.salDelivery = {
    key: 'nav.salDeliveries', perm: 'sales_deliveries.view',
    async render(root, app) {
      const id = params().get('id');
      const d = id ? await api.get(`${B}/deliveries/${id}`) : null;
      if (d && d.status !== 'draft') return viewDelivery(root, app, d);
      const m = await meta(); const whs = await warehouses();
      const linked = d && (d.orderId || d.invoiceId);
      const h = { customer: cb(S.customer, d ? { id: d.customerId, label: cus(d.customer) } : null, 'sal.col.customer'), warehouseId: whSel(whs, d ? d.warehouseId : ''),
        date: dateIn(d ? d.deliveryDate : m.today), receiver: inp(d && d.receiverName, { maxlength: 120 }), directReason: inp(d && d.directReason, { maxlength: 500 }), overReason: inp(d && d.overReason, { maxlength: 500 }) };
      const cols = linked ? [{ key: 'ref', label: 'sal.col.item', type: 'ro', render: (v) => itemText(v) }, { key: 'qty', label: 'sal.col.qty', type: 'dec', required: true }]
        : [{ key: 'itemId', label: 'sal.col.item', type: 'item' }, { key: 'unitId', label: 'sal.col.unit', type: 'unit' }, { key: 'qty', label: 'sal.col.qty', type: 'dec', required: true }];
      const lines = linesEditor(cols);
      if (d) d.lines.forEach((l) => lines.add({ ...l, keep: d.orderId ? { orderLineId: l.orderLineId, unitId: l.unitId } : d.invoiceId ? { invoiceLineId: l.invoiceLineId, unitId: l.unitId } : {} })); else lines.add();
      let cur0 = d;
      const body = () => ({ ...(linked ? {} : { customerId: v0(h.customer) }), ...(d && d.orderId ? { orderId: d.orderId } : {}), ...(d && d.invoiceId ? { invoiceId: d.invoiceId } : {}),
        warehouseId: Number(h.warehouseId.value), deliveryDate: h.date.value, receiverName: txt(h.receiver), directReason: txt(h.directReason), overReason: txt(h.overReason), lines: lines.read() });
      const save = async () => { cur0 = cur0 ? await api.put(`${B}/deliveries/${cur0.id}`, body()) : await api.post(`${B}/deliveries`, body()); history.replaceState(null, '', '#/salDelivery?id=' + cur0.id); toast(t('common.saved')); return cur0; };
      editorShell(root, { titleKey: d ? 'sal.editDelivery' : 'sal.new.delivery', backHref: '#/salDeliveries', intro: linked ? 'sal.help.deliveryLinked' : 'sal.help.deliveryDirect',
        head: [linked ? field('sal.doc.order', ltr((d.order || d.invoice || {}).number)) : field('sal.col.customer', h.customer.node, true), field('sal.col.warehouse', h.warehouseId, true),
          field('sal.col.date', h.date, true), field('sal.receiverName', h.receiver), linked ? field('sal.overReason', h.overReason, false, 'sal.overHint') : field('sal.directReason', h.directReason, true)],
        lines, actions: [{ key: 'sal.saveDraft', fn: save },
          app.can('sales_deliveries.post') ? { key: 'sal.post', cls: 'btn primary', fn: async () => { const x = await save(); if (!(await confirm(t('sal.confirmPost')))) return; const r = await api.post(`${B}/deliveries/${x.id}/post`, { idempotencyKey: ikey() }); toast(t('sal.postedOk', { number: r.number })); go('#/salDelivery?id=' + x.id); } } : null,
          cur0 ? { key: 'sal.cancelDoc', cls: 'btn danger', fn: async () => { await api.post(`${B}/deliveries/${cur0.id}/cancel`, {}); go('#/salDeliveries'); } } : null] });
    },
  };
  function viewDelivery(root, app, d) {
    fill(root, pageHead('nav.salDeliveries', printBtn(app, 'sales_deliveries.print', 'deliveries', d.id), reverseBtn(app, 'sales_deliveries.reverse', 'deliveries', d),
      d.status === 'posted' && !d.invoiceId && app.can('sales_invoices.create') ? button('sal.toInvoice', wrap(async () => { const r = await api.post(`${B}/deliveries/${d.id}/invoice`, {}); go('#/salInvoice?id=' + r.id); }), 'btn small primary') : null,
      back('#/salDeliveries')),
    panel(null, facts([['sal.col.number', ltr(d.number)], ['common.status', st(d.status)], ['sal.col.customer', cus(d.customer)], ['sal.col.date', ltr(d.deliveryDate)], ['sal.col.warehouse', d.warehouse ? d.warehouse.code : ''],
      ['sal.doc.order', d.order ? el('a', { href: '#/salOrder?id=' + d.order.id, dir: 'ltr', text: d.order.number }) : d.invoice ? el('a', { href: '#/salInvoice?id=' + d.invoice.id, dir: 'ltr', text: d.invoice.number }) : t('sal.direct')],
      ['sal.col.cost', [num(d.totalCost, AMT), ' ', ltr(d.baseCurrency)]], ['sal.inventoryDoc', [d.inventoryDoc, d.reversalDoc].filter(Boolean).map((x) => [el('a', { href: '#/invDocument?id=' + x.id, dir: 'ltr', text: `${x.number} / ${x.glNumber || ''}` }), ' '])],
      ['sal.receiverName', d.receiverName], ['sal.directReason', d.directReason], ['sal.overReason', d.overReason], ['sal.reversalReason', d.reversalReason]])),
    panel('sal.lines', table({ columns: [{ label: 'sal.col.item', render: (l) => itemText(l) }, { label: 'sal.col.unit', render: (l) => ltr(l.unitCode) }, { label: 'sal.col.qty', cls: 'num-col', render: (l) => num(l.qty) },
      { label: 'sal.col.batch', render: (l) => ltr(l.batchNo) }, { label: 'sal.col.cost', cls: 'num-col', render: (l) => num(l.cost, AMT) }, { label: 'sal.col.invoiced', cls: 'num-col', render: (l) => num(l.invoiced) },
      { label: 'sal.col.uninvoiced', cls: 'num-col', render: (l) => num(l.uninvoiced) }], rows: d.lines })),
    d.invoices.length ? panel('sal.related', el('p', { class: 'inv-links' }, d.invoices.map((x) => [el('a', { href: '#/salInvoice?id=' + x.id, dir: 'ltr', text: x.number || '#' + x.id }), ' ']))) : null,
    historyPanel(d.history));
  }

  // ════════ الفاتورة والإشعارات ════════
  TAYL.views.salInvoice = {
    key: 'nav.salInvoices', perm: ['sales_invoices.view', 'sales_notes.view'],
    async render(root, app) {
      const p = params(); const id = p.get('id');
      const d = id ? await api.get(`${B}/invoices/${id}`) : null;
      if (d && d.status !== 'draft') return viewInvoice(root, app, d);
      const m = await meta(); const brs = await branches(); const whs = await warehouses();
      const kind = d ? d.kind : (p.get('kind') || 'invoice');
      const curB = app.session.branch ? app.session.branch.id : (brs[0] && brs[0].id);
      const h = { customer: cb(S.customer, d ? { id: d.customerId, label: cus(d.customer) } : null, 'sal.col.customer'), branchId: branchSel(brs, d ? d.branchId : curB),
        date: dateIn(d ? d.invoiceDate : m.today), due: dateIn(d && d.dueDate), currency: cb(S.currency, d ? cbVal(d.currencyId, d.currency) : null, 'sal.currency'),
        term: cb(S.term, cbVal(d && d.paymentTermId), 'sal.paymentTerm'), saleType: select(['credit', 'cash'].map((x) => ({ value: x, label: t('sal.saleType.' + x) })), d ? d.saleType : 'credit'),
        treasury: cb(S.treasury, cbVal(d && d.cashTreasuryId), 'sal.cashTreasury'), warehouseId: whSel(whs, d ? d.warehouseId : ''), cc: cb(S.cc, cbVal(d && d.costCenterId), 'sal.costCenter'),
        customerRef: inp(d && d.customerRef, { dir: 'ltr', maxlength: 60 }), headerDiscount: inp(d && d.headerDiscount !== '0' ? d.headerDiscount : '', { dir: 'ltr', inputmode: 'decimal' }),
        related: inp(d && d.relatedInvoiceId ? String(d.relatedInvoiceId) : (p.get('related') || ''), { type: 'number', min: 1 }), reason: inp(d && d.reason, { maxlength: 500 }),
        creditReason: inp(d && d.creditReason, { maxlength: 500 }), overReason: inp(d && d.overReason, { maxlength: 500 }), isOpening: el('input', { type: 'checkbox' }), info: el('div'),
        rate: inp('', { dir: 'ltr', inputmode: 'decimal' }), rateReason: inp('', { maxlength: 300 }), notes: el('textarea', { rows: 2, maxlength: 1000 }) };
      h.isOpening.checked = !!(d && d.isOpening);
      if (d && d.notes) h.notes.value = d.notes;
      await customerHead(h, d);
      const cols = [...LINE_COLS, ...(kind === 'invoice' ? [{ key: 'deliverLater', label: 'sal.col.deliverLater', type: 'check' }] : []), { key: 'accountId', label: 'sal.col.account', type: 'account' }, { key: 'costCenterId', label: 'sal.costCenter', type: 'cc' }];
      const lines = linesEditor(cols);
      if (d) d.lines.forEach((l) => lines.add({ ...l, discount: l.discountPct !== '0' ? '' : l.discount, keep: { ...(l.orderLineId ? { orderLineId: l.orderLineId } : {}), ...(l.deliveryLineId ? { deliveryLineId: l.deliveryLineId } : {}) } }));
      else lines.add({ taxCodeId: kind === 'debit_note' ? null : m.settings.defaultTaxCodeId });
      let cur0 = d;
      const out = el('div');
      const body = () => ({ kind, isOpening: h.isOpening.checked, customerId: v0(h.customer), branchId: Number(h.branchId.value), invoiceDate: h.date.value, dueDate: h.due.value || null,
        currencyId: v0(h.currency), paymentTermId: v0(h.term), saleType: kind === 'invoice' ? h.saleType.value : 'credit', cashTreasuryId: h.saleType.value === 'cash' ? v0(h.treasury) : null,
        warehouseId: Number.parseInt(h.warehouseId.value, 10) || null, costCenterId: v0(h.cc), customerRef: txt(h.customerRef), headerDiscount: txt(h.headerDiscount) || '0',
        relatedInvoiceId: kind !== 'invoice' && h.related.value ? Number(h.related.value) : null, reason: txt(h.reason), creditReason: txt(h.creditReason), overReason: txt(h.overReason), notes: txt(h.notes),
        ...(txt(h.rate) ? { rate: txt(h.rate), rateReason: txt(h.rateReason) } : {}), lines: lines.read() });
      const save = async () => { const { kind: k0, isOpening: o0, ...rest } = body(); void k0; void o0; cur0 = cur0 ? await api.put(`${B}/invoices/${cur0.id}`, rest) : await api.post(`${B}/invoices`, body());
        history.replaceState(null, '', '#/salInvoice?id=' + cur0.id); toast(t('common.saved')); fill(out, totalsPanel(cur0)); return cur0; };
      const perm = (a) => (kind === 'invoice' ? `sales_invoices.${a}` : `sales_notes.${a}`);
      editorShell(root, { titleKey: d ? 'sal.editInvoice' : 'sal.new.' + kind, backHref: kind === 'invoice' ? '#/salInvoices' : '#/salNotes', intro: 'sal.help.' + kind,
        head: [field('sal.col.customer', h.customer.node, true), el('div', { class: 'field' }, h.info), field('sal.col.branch', h.branchId, true), field('sal.col.date', h.date, true),
          field('sal.col.due', h.due, false, 'sal.dueHint'), field('sal.currency', h.currency.node, false, 'sal.currencyHint'), field('sal.paymentTerm', h.term.node),
          kind === 'invoice' ? [field('sal.col.saleType', h.saleType), field('sal.cashTreasury', h.treasury.node, false, 'sal.cashHint'), field('sal.col.warehouse', h.warehouseId, false, 'sal.warehouseHint')] : [field('sal.relatedInvoiceId', h.related), field('sal.reason', h.reason, true)],
          field('sal.costCenter', h.cc.node), field('sal.customerRef', h.customerRef), field('sal.headerDiscount', h.headerDiscount, false, 'sal.headerDiscountHint'),
          kind === 'invoice' ? [field('sal.creditReason', h.creditReason, false, 'sal.creditReasonHint'), field('sal.overReason', h.overReason, false, 'sal.overHint')] : null,
          kind !== 'debit_note' && app.can('sales_invoices.opening') ? field('sal.openingBalance', h.isOpening, false, 'sal.openingHint') : null,
          app.can('sales.override_rate') ? [field('sal.manualRate', h.rate), field('sal.rateReason', h.rateReason)] : null, el('div', { class: 'field full' }, el('label', { text: t('sal.notes') }), h.notes)],
        lines, extra: [el('p', { class: 'hint', text: t('sal.linesHint') }), out],
        actions: [{ key: 'sal.saveDraft', fn: save },
          app.can(perm('approve')) && m.settings.invoiceApproval ? { key: 'sal.approve', fn: async () => { const x = await save(); await api.post(`${B}/invoices/${x.id}/approve`, {}); go('#/salInvoice?id=' + x.id); } } : null,
          app.can(perm('post')) ? { key: 'sal.post', cls: 'btn primary', fn: async () => { const x = await save(); if (!(await confirm(t('sal.confirmPost')))) return; const r = await api.post(`${B}/invoices/${x.id}/post`, { idempotencyKey: ikey() }); toast(t('sal.postedOk', { number: r.number })); go('#/salInvoice?id=' + x.id); } } : null,
          cur0 ? { key: 'sal.cancelDoc', cls: 'btn danger', fn: async () => { await api.post(`${B}/invoices/${cur0.id}/cancel`, {}); go('#/salInvoices'); } } : null] });
      if (d) fill(out, totalsPanel(d));
    },
  };
  function viewInvoice(root, app, d) {
    const perm = (a) => (d.kind === 'invoice' ? `sales_invoices.${a}` : `sales_notes.${a}`);
    const post = wrap(async () => { if (!(await confirm(t('sal.confirmPost')))) return; const r = await api.post(`${B}/invoices/${d.id}/post`, { idempotencyKey: ikey() }); toast(t('sal.postedOk', { number: r.number })); go(location.hash); });
    const returnDialog = () => {
      const whs0 = el('select'); const qrn = el('select');
      warehouses().then((ws) => { fill(whs0, whSel(ws, d.warehouseId || '').childNodes); fill(qrn, whSel(ws, '', true).childNodes); });
      const items = d.lines.filter((l) => l.lineKind !== 'opening');
      const rows = items.map((l) => ({ l, qty: el('input', { dir: 'ltr', inputmode: 'decimal', class: 'num', 'aria-label': t('sal.col.qty') }),
        disp: select(['restock', 'damaged', 'inspection'].map((x) => ({ value: x, label: t('sal.disp.' + x) })), 'restock', { 'aria-label': t('sal.col.disposition') }) }));
      const reason = el('textarea', { rows: 2, maxlength: 500 }); const date = dateIn(new Date().toISOString().slice(0, 10));
      const alert = el('p', { class: 'form-alert', hidden: true });
      const close = modal({ title: t('sal.toReturn'), wide: true, body: el('div', null, el('div', { class: 'form-grid' }, field('sal.col.date', date, true), field('sal.restockWarehouse', whs0), field('sal.quarantineWarehouse', qrn),
        el('div', { class: 'field full' }, el('label', { class: 'req', text: t('sal.reason') }), reason)),
        table({ columns: [{ label: 'sal.col.item', render: (x) => itemText(x.l) }, { label: 'sal.col.qty', render: (x) => num(x.l.qty) }, { label: 'sal.col.returned', render: (x) => num(x.l.returned) },
          { label: 'sal.col.returnQty', render: (x) => x.qty }, { label: 'sal.col.disposition', render: (x) => (x.l.lineKind === 'item' ? x.disp : '') }], rows }), alert,
        el('div', { class: 'form-actions' }, button('sal.saveDraft', async () => {
          try {
            const r = await api.post(`${B}/invoices/${d.id}/return`, { returnDate: date.value, reason: reason.value.trim(), warehouseId: Number.parseInt(whs0.value, 10) || null, quarantineWarehouseId: Number.parseInt(qrn.value, 10) || null,
              lines: rows.filter((x) => x.qty.value.trim()).map((x) => ({ invoiceLineId: x.l.id, qty: x.qty.value.trim(), ...(x.l.lineKind === 'item' ? { disposition: x.disp.value } : {}) })) });
            close(); go('#/salReturn?id=' + r.id);
          } catch (e) { alert.hidden = false; alert.textContent = errorText(e) + detailText(e); }
        }, 'btn primary'))) });
    };
    const unapply = (x) => reasonDialog('sal.unapply', async (v) => { await api.post(`${B}/settlements/${x.id}/reverse`, { ...v, idempotencyKey: ikey() }); go(location.hash); });
    const open = d.status === 'posted' && d.outstanding !== '0';
    fill(root, pageHead(d.kind === 'invoice' ? 'nav.salInvoices' : 'nav.salNotes', printBtn(app, perm('print'), 'invoices', d.id),
      d.status === 'approved' && app.can(perm('post')) ? button('sal.post', post, 'btn small primary') : null,
      d.status === 'approved' && app.can(perm('create')) ? button('sal.toDraft', wrap(async () => { await api.post(`${B}/invoices/${d.id}/draft`, {}); go(location.hash); }), 'btn small') : null,
      reverseBtn(app, perm('reverse'), 'invoices', d),
      open && d.kind !== 'credit_note' && app.can('customer_receipts.create') ? button('sal.collect', () => go(`#/salReceipt?customerId=${d.customerId}&invoiceId=${d.id}`), 'btn small primary') : null,
      d.status === 'posted' && d.kind === 'invoice' && app.can('sales_returns.create') ? button('sal.toReturn', returnDialog, 'btn small') : null,
      d.status === 'posted' && d.kind === 'invoice' && app.can('sales_notes.create') ? button('sal.new.credit_note', () => go(`#/salInvoice?kind=credit_note&related=${d.id}`), 'btn small') : null,
      d.status === 'posted' && d.lines.some((l) => l.deliverLater) && app.can('sales_deliveries.create') ? button('sal.deliver', wrap(async () => { const r = await api.post(`${B}/invoices/${d.id}/delivery`, {}); go('#/salDelivery?id=' + r.id); }), 'btn small') : null,
      back(d.kind === 'invoice' ? '#/salInvoices' : '#/salNotes')),
    panel(null, facts([['sal.col.number', ltr(d.number)], ['sal.col.kind', [t('sal.kind.' + d.kind), d.isOpening ? [' ', badge('sal.opening', '')] : null]], ['common.status', st(d.displayStatus)],
      ['sal.col.customer', cus(d.customer)], ['sal.col.branch', d.branch ? d.branch.code : ''], ['sal.col.date', ltr(d.invoiceDate)], ['sal.col.due', ltr(d.dueDate)], ['sal.col.saleType', t('sal.saleType.' + d.saleType)],
      ['sal.currency', ltr(`${d.currency} @ ${d.rate} (${t('sal.rateSource.' + d.rateSource)})`)], ['sal.col.totalBase', [num(d.baseTotal, AMT), ' ', ltr(d.baseCurrency)]],
      ['sal.doc.order', d.order ? el('a', { href: '#/salOrder?id=' + d.order.id, dir: 'ltr', text: d.order.number }) : ''],
      ['sal.relatedInvoice', d.relatedInvoice ? el('a', { href: '#/salInvoice?id=' + d.relatedInvoice.id, dir: 'ltr', text: d.relatedInvoice.number }) : ''],
      ['sal.cashReceipt', d.cashReceipt ? el('a', { href: '#/salReceipt?id=' + d.cashReceipt.id, dir: 'ltr', text: d.cashReceipt.number }) : ''], ['sal.reason', d.reason],
      ['sal.col.cost', num(d.totalCost, AMT)], ['sal.inventoryDoc', d.inventoryDoc ? el('a', { href: '#/invDocument?id=' + d.inventoryDoc.id, dir: 'ltr', text: d.inventoryDoc.number }) : ''],
      ['sal.glNumber', ltr(d.glNumber)], ['sal.reversalGl', ltr(d.reversalGlNumber)], ['sal.reversalReason', d.reversalReason], ['sal.creditReason', d.creditReason],
      ['sal.approvedBy', d.approvedBy], ['sal.postedBy', d.postedBy ? `${d.postedBy} — ${(d.postedAt || '').slice(0, 16).replace('T', ' ')}` : '']])),
    linesView(d, [{ label: 'sal.col.cost', cls: 'num-col', render: (l) => num(l.cost, AMT) }, { label: 'sal.col.returned', cls: 'num-col', render: (l) => num(l.returned) },
      { label: 'sal.doc.delivery', render: (l) => (l.delivery ? el('a', { href: '#/salDelivery?id=' + l.delivery.id, dir: 'ltr', text: l.delivery.number }) : l.deliverLater ? [t('sal.deliverLater'), ' ', num(l.delivered)] : '') }]),
    totalsPanel(d),
    d.settlements.length ? panel('sal.settlements', table({ columns: [{ label: 'sal.col.date', render: (x) => ltr(x.date) },
      { label: 'sal.col.source', render: (x) => (x.receiptId ? el('a', { href: '#/salReceipt?id=' + x.receiptId, dir: 'ltr', text: x.receiptNumber }) : x.returnId ? el('a', { href: '#/salReturn?id=' + x.returnId, dir: 'ltr', text: x.returnNumber }) : el('a', { href: '#/salInvoice?id=' + (x.creditId === d.id ? x.invoiceId : x.creditId), dir: 'ltr', text: x.creditId === d.id ? x.invoiceNumber : x.creditNumber })) },
      { label: 'sal.col.amount', cls: 'num-col', render: (x) => num(x.amount, AMT) }, { label: 'sal.col.fx', cls: 'num-col', render: (x) => num(x.fx, AMT) },
      { label: 'common.status', render: (x) => (x.reversed ? badge('sal.reversedTag', 'muted') : app.can('customer_receipts.allocate') && !x.returnId ? button('sal.unapply', () => unapply(x), 'btn small') : '') }], rows: d.settlements })) : null,
    d.returns.length || d.notes2.length ? panel('sal.related', el('p', { class: 'inv-links' }, d.returns.map((x) => [el('a', { href: '#/salReturn?id=' + x.id, dir: 'ltr', text: x.number || '#' + x.id }), ' ']),
      d.notes2.map((x) => [el('a', { href: '#/salInvoice?id=' + x.id, dir: 'ltr', text: x.number || '#' + x.id }), ' ']))) : null,
    d.gl.length ? panel('sal.glLines', glTable(d.gl)) : null, historyPanel(d.history));
  }

  // ════════ المردود ════════
  TAYL.views.salReturn = {
    key: 'nav.salReturns', perm: 'sales_returns.view',
    async render(root, app) {
      const d = await api.get(`${B}/returns/${params().get('id')}`);
      const post = wrap(async () => { if (!(await confirm(t('sal.confirmPost')))) return; const r = await api.post(`${B}/returns/${d.id}/post`, { idempotencyKey: ikey() }); toast(t('sal.postedOk', { number: r.number })); go(location.hash); });
      const editable = ['draft', 'approved'].includes(d.status);
      fill(root, pageHead('nav.salReturns', printBtn(app, 'sales_returns.print', 'returns', d.id),
        d.status === 'draft' && app.can('sales_returns.approve') ? button('sal.approve', wrap(async () => { await api.post(`${B}/returns/${d.id}/approve`, {}); go(location.hash); }), 'btn small') : null,
        editable && app.can('sales_returns.post') ? button('sal.post', post, 'btn small primary') : null,
        editable && app.can('sales_returns.create') ? button('sal.cancelDoc', wrap(async () => { await api.post(`${B}/returns/${d.id}/cancel`, {}); go('#/salReturns'); }), 'btn small danger') : null,
        reverseBtn(app, 'sales_returns.reverse', 'returns', d), back('#/salReturns')),
      panel(null, facts([['sal.col.number', ltr(d.number)], ['common.status', st(d.status)], ['sal.col.customer', cus(d.customer)], ['sal.doc.invoice', el('a', { href: '#/salInvoice?id=' + d.invoice.id, dir: 'ltr', text: d.invoice.number })],
        ['sal.col.date', ltr(d.returnDate)], ['sal.reason', d.reason], ['sal.restockWarehouse', d.warehouse ? d.warehouse.code : ''], ['sal.quarantineWarehouse', d.quarantineWarehouse ? d.quarantineWarehouse.code : ''],
        ['sal.col.total', [num(d.total, AMT), ' ', ltr(d.currency)]], ['sal.col.cost', num(d.totalCost, AMT)], ['sal.col.unallocatedCredit', num(d.outstandingCredit, AMT)], ['sal.glNumber', ltr(d.glNumber)],
        ['sal.inventoryDoc', [d.restockDoc, d.quarantineDoc].filter(Boolean).map((x) => [el('a', { href: '#/invDocument?id=' + x.id, dir: 'ltr', text: x.number }), ' '])], ['sal.reversalReason', d.reversalReason]])),
      panel('sal.lines', table({ columns: [{ label: 'sal.col.item', render: (l) => itemText(l) }, { label: 'sal.col.qty', cls: 'num-col', render: (l) => num(l.qty) }, { label: 'sal.col.disposition', render: (l) => t('sal.disp.' + l.disposition) },
        { label: 'sal.col.net', cls: 'num-col', render: (l) => num(l.net, AMT) }, { label: 'sal.col.tax', cls: 'num-col', render: (l) => num(l.tax, AMT) }, { label: 'sal.col.total', cls: 'num-col', render: (l) => num(l.total, AMT) },
        { label: 'sal.col.cost', cls: 'num-col', render: (l) => num(l.cost, AMT) }], rows: d.lines })),
      d.gl.length ? panel('sal.glLines', glTable(d.gl)) : null, historyPanel(d.history));
    },
  };

  // ════════ سند التحصيل وتخصيصه ════════
  TAYL.views.salReceipt = {
    key: 'nav.salReceipts', perm: 'customer_receipts.view',
    async render(root, app) {
      const p = params(); const id = p.get('id');
      const d = id ? await api.get(`${B}/receipts/${id}`) : null;
      if (d && d.status !== 'draft') return viewReceipt(root, app, d);
      const m = await meta();
      const preC = p.get('customerId');
      const h = { customer: cb(S.customer, d ? { id: d.customerId, label: cus(d.customer) } : preC ? cbVal(Number(preC)) : null, 'sal.col.customer'), treasury: cb(S.treasury, d ? cbVal(d.treasuryId, d.treasury && d.treasury.code) : null, 'sal.col.treasury'),
        method: select(m.methods.map((x) => ({ value: x, label: t('sal.method.' + x) })), d ? d.method : 'cash'), pm: cb(S.method, cbVal(d && d.paymentMethodId), 'sal.paymentMethod'), date: dateIn(d ? d.receiptDate : m.today),
        amount: inp(d && d.amount, { dir: 'ltr', inputmode: 'decimal' }), reference: inp(d && d.reference, { dir: 'ltr', maxlength: 60 }), chequeNo: inp(d && d.chequeNo, { dir: 'ltr', maxlength: 40 }),
        chequeBank: inp(d && d.chequeBank, { maxlength: 120 }), chequeDue: dateIn(d && d.chequeDueDate), override: inp(d && d.overrideReason, { maxlength: 500 }), notes: inp(d && d.notes, { maxlength: 1000 }) };
      const allocBox = el('div'); let allocRows = [];
      async function loadOpen() {
        const cid = v0(h.customer);
        if (!cid) { fill(allocBox); return; }
        const r = await api.get(`${B}/invoices?customerId=${cid}&open=1&limit=500`);
        const pre = new Map((d ? d.allocations : []).map((a) => [a.invoiceId, a]));
        const want = Number(p.get('invoiceId'));
        allocRows = r.items.filter((x) => x.kind !== 'credit_note').map((x) => ({ x, amount: el('input', { dir: 'ltr', inputmode: 'decimal', class: 'num', 'aria-label': t('sal.col.amount'), value: pre.has(x.id) ? pre.get(x.id).amount : x.id === want ? x.outstanding : '' }) }));
        fill(allocBox, allocRows.length ? table({ columns: [{ label: 'sal.col.number', render: (y) => ltr(y.x.number) }, { label: 'sal.col.date', render: (y) => ltr(y.x.date) },
          { label: 'sal.col.due', render: (y) => [ltr(y.x.dueDate), y.x.overdue ? badge('sal.overdue', 'bad') : null] }, { label: 'sal.col.currency', render: (y) => ltr(y.x.currency) },
          { label: 'sal.col.outstanding', cls: 'num-col', render: (y) => num(y.x.outstanding, AMT) }, { label: 'sal.col.allocate', render: (y) => y.amount }], rows: allocRows }) : el('p', { class: 'muted', text: t('sal.noOpenInvoices') }));
      }
      h.customer.input.addEventListener('change', wrap(loadOpen));
      let cur0 = d;
      const body = () => ({ customerId: v0(h.customer), treasuryId: v0(h.treasury), receiptDate: h.date.value, method: h.method.value, paymentMethodId: v0(h.pm), amount: txt(h.amount),
        reference: txt(h.reference), chequeNo: txt(h.chequeNo), chequeBank: txt(h.chequeBank), chequeDueDate: h.chequeDue.value || null, overrideReason: txt(h.override), notes: txt(h.notes),
        allocations: allocRows.filter((y) => y.amount.value.trim()).map((y) => ({ invoiceId: y.x.id, amount: y.amount.value.trim() })) });
      const save = async () => { cur0 = cur0 ? await api.put(`${B}/receipts/${cur0.id}`, body()) : await api.post(`${B}/receipts`, body()); history.replaceState(null, '', '#/salReceipt?id=' + cur0.id); toast(t('common.saved')); return cur0; };
      editorShell(root, { titleKey: d ? 'sal.editReceipt' : 'sal.new.receipt', backHref: '#/salReceipts', intro: 'sal.help.receipt',
        head: [field('sal.col.customer', h.customer.node, true), field('sal.col.treasury', h.treasury.node, true, 'sal.treasuryHint'), field('sal.col.method', h.method, true), field('sal.paymentMethod', h.pm.node),
          field('sal.col.date', h.date, true), field('sal.col.amount', h.amount, true), field('sal.col.reference', h.reference), field('sal.chequeNo', h.chequeNo), field('sal.chequeBank', h.chequeBank),
          field('sal.chequeDue', h.chequeDue), field('sal.overrideReason', h.override, false, 'sal.overrideHint'), field('sal.notes', h.notes),
          el('div', { class: 'field full' }, el('button', { type: 'button', class: 'btn small', text: t('sal.loadOpen'), on: { click: wrap(loadOpen) } }))],
        lines: null, extra: panel('sal.allocations', el('p', { class: 'hint', text: t('sal.allocHint') }), allocBox),
        actions: [{ key: 'sal.saveDraft', fn: save },
          app.can('customer_receipts.post') ? { key: 'sal.post', cls: 'btn primary', fn: async () => { const x = await save(); if (!(await confirm(t('sal.confirmPost')))) return; const r = await api.post(`${B}/receipts/${x.id}/post`, { idempotencyKey: ikey() }); toast(t('sal.postedOk', { number: r.number })); go('#/salReceipt?id=' + x.id); } } : null,
          cur0 ? { key: 'sal.cancelDoc', cls: 'btn danger', fn: async () => { await api.post(`${B}/receipts/${cur0.id}/cancel`, {}); go('#/salReceipts'); } } : null] });
      if (d || preC) await loadOpen();
    },
  };
  function viewReceipt(root, app, d) {
    const allocate = async () => {
      const r = await api.get(`${B}/invoices?customerId=${d.customerId}&open=1&limit=500`);
      const rows = r.items.filter((x) => x.kind !== 'credit_note' && x.currency === d.currency).map((x) => ({ x, amount: el('input', { dir: 'ltr', inputmode: 'decimal', class: 'num', 'aria-label': t('sal.col.amount') }) }));
      const alert = el('p', { class: 'form-alert', hidden: true });
      const close = modal({ title: t('sal.allocate'), wide: true, body: el('div', null, el('p', { class: 'muted' }, `${t('sal.col.unallocated')}: `, num(d.unallocated, AMT)),
        table({ columns: [{ label: 'sal.col.number', render: (y) => ltr(y.x.number) }, { label: 'sal.col.due', render: (y) => ltr(y.x.dueDate) }, { label: 'sal.col.outstanding', cls: 'num-col', render: (y) => num(y.x.outstanding, AMT) },
          { label: 'sal.col.allocate', render: (y) => y.amount }], rows }), alert,
        el('div', { class: 'form-actions' }, button('sal.allocate', async () => {
          try { await api.post(`${B}/receipts/${d.id}/allocate`, { allocations: rows.filter((y) => y.amount.value.trim()).map((y) => ({ invoiceId: y.x.id, amount: y.amount.value.trim() })), idempotencyKey: ikey() }); close(); go(location.hash); }
          catch (e) { alert.hidden = false; alert.textContent = errorText(e) + detailText(e); }
        }, 'btn primary'))) });
    };
    fill(root, pageHead('nav.salReceipts', printBtn(app, 'customer_receipts.print', 'receipts', d.id), d.source === 'manual' ? reverseBtn(app, 'customer_receipts.reverse', 'receipts', d) : null,
      d.status === 'posted' && d.unallocated !== '0' && app.can('customer_receipts.allocate') ? button('sal.allocate', wrap(allocate), 'btn small primary') : null, back('#/salReceipts')),
    panel(null, facts([['sal.col.number', ltr(d.number)], ['common.status', st(d.status)], ['sal.col.customer', cus(d.customer)], ['sal.col.treasury', cus(d.treasury)], ['sal.col.date', ltr(d.receiptDate)],
      ['sal.col.method', t('sal.method.' + d.method)], ['sal.col.amount', [num(d.amount, AMT), ' ', ltr(d.currency)]], ['sal.col.totalBase', [num(d.baseAmount, AMT), ' ', ltr(d.baseCurrency)]],
      ['sal.col.unallocated', num(d.unallocated, AMT)], ['sal.col.reference', ltr(d.reference)], ['sal.chequeNo', d.cheque ? `${d.cheque.chequeNo} (${t('trs.cheque.' + d.cheque.status)})` : ''],
      ['sal.glNumber', ltr(d.glNumber)], ['sal.reversalGl', ltr(d.reversalGlNumber)], ['sal.reversalReason', d.reversalReason]])),
    el('p', { class: 'hint', text: t('sal.receiptTreasuryNote') }),
    panel('sal.settlements', table({ columns: [{ label: 'sal.col.date', render: (x) => ltr(x.date) }, { label: 'sal.col.number', render: (x) => el('a', { href: '#/salInvoice?id=' + x.invoiceId, dir: 'ltr', text: x.invoiceNumber }) },
      { label: 'sal.col.amount', cls: 'num-col', render: (x) => num(x.amount, AMT) }, { label: 'sal.col.fx', cls: 'num-col', render: (x) => num(x.fx, AMT) },
      { label: 'common.status', render: (x) => (x.reversed ? badge('sal.reversedTag', 'muted') : app.can('customer_receipts.allocate') && d.status === 'posted' ? button('sal.unapply', () => reasonDialog('sal.unapply', async (v) => { await api.post(`${B}/settlements/${x.id}/reverse`, { ...v, idempotencyKey: ikey() }); go(location.hash); }), 'btn small') : '') }],
    rows: d.settlements })),
    d.gl.length ? panel('sal.glLines', table({ columns: [{ label: 'sal.col.account', render: (g) => el('span', null, el('code', { dir: 'ltr', text: g.accountCode }), ' ' + name({ nameAr: g.accountNameAr, nameEn: g.accountNameEn })) },
      { label: 'sal.col.debit', cls: 'num-col', render: (g) => num(g.debit, AMT) }, { label: 'sal.col.credit', cls: 'num-col', render: (g) => num(g.credit, AMT) }], rows: d.gl })) : null, historyPanel(d.history));
  }

  // ════════ [v1.3.0 A1] رد الرصيد الدائن للعميل نقدًا ════════
  TAYL.views.salRefunds = docList({ key: 'nav.salRefunds', perm: 'customer_refunds.view', path: 'refunds', view: 'salRefund', newRoute: '#/salRefund', newPerm: 'customer_refunds.create',
    statuses: ['draft', 'posted', 'reversed', 'cancelled'], columns: [dateCol, cusCol, { label: 'sal.col.treasury', render: (d) => ltr(d.treasuryCode) },
      { label: 'sal.col.method', render: (d) => t('sal.method.' + d.method) }, { label: 'sal.col.amount', cls: 'num-col', render: (d) => [num(d.amount, AMT), ' ', ltr(d.currency)] }] });
  TAYL.views.salRefund = {
    key: 'nav.salRefunds', perm: 'customer_refunds.view',
    async render(root, app) {
      const p = params(); const id = p.get('id');
      const d = id ? await api.get(`${B}/refunds/${id}`) : null;
      if (d && d.status !== 'draft') return viewRefund(root, app, d);
      const m = await meta();
      const preC = p.get('customerId');
      const h = { customer: cb(S.customer, d ? { id: d.customerId, label: cus(d.customer) } : preC ? cbVal(Number(preC)) : null, 'sal.col.customer'),
        treasury: cb(S.treasury, d ? cbVal(d.treasuryId, d.treasury && d.treasury.code) : null, 'sal.col.treasury'),
        method: select(m.methods.map((x) => ({ value: x, label: t('sal.method.' + x) })), d ? d.method : 'cash'), pm: cb(S.method, cbVal(d && d.paymentMethodId), 'sal.paymentMethod'), date: dateIn(d ? d.refundDate : m.today),
        reason: inp(d && d.reason, { maxlength: 500 }), reference: inp(d && d.reference, { dir: 'ltr', maxlength: 60 }), chequeNo: inp(d && d.chequeNo, { dir: 'ltr', maxlength: 40 }),
        chequeDue: dateIn(d && d.chequeDueDate), override: inp(d && d.overrideReason, { maxlength: 500 }), notes: inp(d && d.notes, { maxlength: 1000 }) };
      const srcBox = el('div'); let srcRows = [];
      async function loadSources() {
        const cid = v0(h.customer);
        if (!cid) { fill(srcBox); return; }
        const r = await api.get(`${B}/customers/${cid}/refundable`);
        const pre = new Map((d ? d.lines : []).map((l) => [`${l.receiptId}|${l.creditId}|${l.returnId}`, l.amount]));
        srcRows = r.items.map((x) => ({ x, amount: el('input', { dir: 'ltr', inputmode: 'decimal', class: 'num', 'aria-label': t('sal.col.amount'), value: pre.get(`${x.receiptId}|${x.creditId}|${x.returnId}`) || '' }) }));
        fill(srcBox, srcRows.length ? table({ columns: [{ label: 'sal.col.kind', render: (y) => t('sal.refundSource.' + y.x.kind) }, { label: 'sal.col.number', render: (y) => ltr(y.x.number) },
          { label: 'sal.col.date', render: (y) => ltr(y.x.date) }, { label: 'sal.col.currency', render: (y) => ltr(y.x.currency) },
          { label: 'sal.col.refundable', cls: 'num-col', render: (y) => num(y.x.remaining, AMT) }, { label: 'sal.col.refundAmount', render: (y) => y.amount }], rows: srcRows }) : el('p', { class: 'muted', text: t('sal.noRefundable') }));
      }
      h.customer.input.addEventListener('change', wrap(loadSources));
      let cur0 = d;
      const body = () => ({ customerId: v0(h.customer), treasuryId: v0(h.treasury), refundDate: h.date.value, method: h.method.value, paymentMethodId: v0(h.pm), reason: txt(h.reason),
        reference: txt(h.reference), chequeNo: txt(h.chequeNo), chequeDueDate: h.chequeDue.value || null, overrideReason: txt(h.override), notes: txt(h.notes),
        lines: srcRows.filter((y) => y.amount.value.trim()).map((y) => ({ receiptId: y.x.receiptId, creditId: y.x.creditId, returnId: y.x.returnId, amount: y.amount.value.trim() })) });
      const save = async () => { cur0 = cur0 ? await api.put(`${B}/refunds/${cur0.id}`, body()) : await api.post(`${B}/refunds`, body()); history.replaceState(null, '', '#/salRefund?id=' + cur0.id); toast(t('common.saved')); return cur0; };
      editorShell(root, { titleKey: d ? 'sal.editRefund' : 'sal.new.refund', backHref: '#/salRefunds', intro: 'sal.help.refund',
        head: [field('sal.col.customer', h.customer.node, true), field('sal.col.treasury', h.treasury.node, true, 'sal.treasuryHint'), field('sal.col.method', h.method, true), field('sal.paymentMethod', h.pm.node),
          field('sal.col.date', h.date, true), field('sal.refundReason', h.reason, true), field('sal.col.reference', h.reference), field('sal.chequeNo', h.chequeNo), field('sal.chequeDue', h.chequeDue),
          field('sal.overrideReason', h.override, false, 'sal.overrideHint'), field('sal.notes', h.notes),
          el('div', { class: 'field full' }, el('button', { type: 'button', class: 'btn small', text: t('sal.loadRefundable'), on: { click: wrap(loadSources) } }))],
        lines: null, extra: panel('sal.refundSources', el('p', { class: 'hint', text: t('sal.refundSourcesHint') }), srcBox),
        actions: [{ key: 'sal.saveDraft', fn: save },
          app.can('customer_refunds.post') ? { key: 'sal.post', cls: 'btn primary', fn: async () => { const x = await save(); if (!(await confirm(t('sal.confirmPost')))) return; await api.post(`${B}/refunds/${x.id}/post`, { idempotencyKey: ikey() }); go('#/salRefund?id=' + x.id); } } : null,
          cur0 ? { key: 'sal.cancelDoc', cls: 'btn danger', fn: async () => { await api.post(`${B}/refunds/${cur0.id}/cancel`, {}); go('#/salRefunds'); } } : null] });
      if (d || preC) await loadSources();
    },
  };
  function viewRefund(root, app, d) {
    fill(root, pageHead('nav.salRefunds', reverseBtn(app, 'customer_refunds.reverse', 'refunds', d), back('#/salRefunds')),
      panel(null, facts([['sal.col.number', ltr(d.number)], ['common.status', st(d.status)], ['sal.col.customer', cus(d.customer)], ['sal.col.treasury', cus(d.treasury)], ['sal.col.date', ltr(d.refundDate)],
        ['sal.col.method', t('sal.method.' + d.method)], ['sal.col.amount', [num(d.amount, AMT), ' ', ltr(d.currency)]], ['sal.col.totalBase', [num(d.baseAmount, AMT), ' ', ltr(d.baseCurrency)]],
        ['sal.refundSourceBase', num(d.sourceBase, AMT)], ['sal.refundReason', d.reason], ['sal.col.reference', ltr(d.reference)], ['sal.chequeNo', ltr(d.chequeNo)], ['sal.reversalReason', d.reversalReason]])),
      el('p', { class: 'hint', text: t('sal.refundTreasuryNote') }),
      panel('sal.refundSources', table({ columns: [{ label: 'sal.col.number', render: (l) => ltr(l.source) }, { label: 'sal.col.amount', cls: 'num-col', render: (l) => num(l.amount, AMT) },
        { label: 'sal.refundSourceBase', cls: 'num-col', render: (l) => num(l.sourceBase, AMT) }], rows: d.lines })),
      d.gl.length ? panel('sal.glLines', table({ columns: [{ label: 'sal.col.account', render: (g) => el('span', null, el('code', { dir: 'ltr', text: g.accountCode }), ' ' + name({ nameAr: g.accountNameAr, nameEn: g.accountNameEn })) },
        { label: 'sal.col.debit', cls: 'num-col', render: (g) => num(g.debit, AMT) }, { label: 'sal.col.credit', cls: 'num-col', render: (g) => num(g.credit, AMT) }], rows: d.gl })) : null, historyPanel(d.history));
  }

  // ════════ من القيد إلى المستند ════════
  TAYL.views.salJournal = {
    key: 'nav.salDashboard', perm: 'sales.view',
    async render(root) {
      const r = await api.get(`${B}/journals/${params().get('id')}`);
      const view = r.kind === 'return' ? 'salReturn' : 'salInvoice';
      history.replaceState(null, '', `#/${view}?id=${r.id}`); go(`#/${view}?id=${r.id}`); fill(root);
    },
  };

  // ════════ مراكز التقارير ════════
  const DOC_ROUTES = { invoice: 'salInvoice', receipt: 'salReceipt', order: 'salOrder', return: 'salReturn', delivery: 'salDelivery', quotation: 'salQuotation' };
  function reportTable(r) {
    const fmt = (c, v) => {
      if (v == null || v === '') return '';
      if (['amount', 'fc'].includes(c.type)) return num(v, AMT);
      if (c.type === 'price') return num(v, PRICE);
      if (['qty', 'num', 'pct'].includes(c.type)) return num(v);
      if (c.type === 'int') return ltr(String(v));
      if (typeof v === 'object' && 'ar' in v) return name({ nameAr: v.ar, nameEn: v.en });
      if (c.i18n) return t(c.i18n + v);
      return c.type === 'date' ? ltr(v) : String(v);
    };
    const cols = r.columns.map((c, i) => ({ label: c.label, labelText: c.labelArgs ? t(c.label, c.labelArgs) : undefined, cls: ['amount', 'fc', 'price', 'qty', 'num', 'pct', 'int'].includes(c.type) ? 'num-col' : null,
      render: (row) => (i === 0 && row.doc && DOC_ROUTES[row.doc.type] ? el('a', { href: `#/${DOC_ROUTES[row.doc.type]}?id=${row.doc.id}` }, fmt(c, row[c.key])) : fmt(c, row[c.key])) }));
    const rows = [...r.rows];
    if (Object.keys(r.totals || {}).length) rows.push({ __total: true, ...Object.fromEntries(r.columns.map((c, i) => [c.key, i === 0 ? t('sal.total') : r.totals[c.key] ?? ''])) });
    return el('div', null, r.notGl ? el('p', { class: 'notice', text: t('sal.notGlNote') }) : null,
      r.reconciled === false ? el('p', { class: 'notice warn', text: t('sal.recon.hasDiff') }) : r.reconciled ? el('p', { class: 'notice', text: t('sal.recon.allOk') }) : null,
      r.otherSources ? el('p', { class: 'notice warn', text: t('sal.recon.otherNote') }) : null, table({ columns: cols, rows }));
  }
  const FILTERS = {
    customers: ['branchId', 'customerType', 'active'], statement: ['customerId', 'from', 'to'], balances: ['asOf', 'branchId', 'customerId'], aging: ['asOf', 'branchId', 'customerId', 'currencyId', 'detail'],
    overdue: ['branchId', 'customerId'], 'over-limit': ['branchId', 'customerId'], receipts: ['branchId', 'customerId', 'treasuryId', 'currencyId', 'from', 'to'], 'debit-credit': ['asOf', 'branchId', 'side'],
    'ar-by-branch': ['asOf', 'branchId'], 'ar-by-currency': ['asOf', 'branchId'], invoices: ['branchId', 'customerId', 'kind', 'currencyId', 'from', 'to'], daily: ['branchId', 'customerId', 'currencyId', 'from', 'to'],
    monthly: ['branchId', 'customerId', 'currencyId', 'from', 'to'], 'by-customer': ['branchId', 'currencyId', 'from', 'to'], 'by-item': ['branchId', 'customerId', 'itemId', 'from', 'to'],
    'by-branch': ['currencyId', 'from', 'to'], 'by-period': ['period', 'branchId', 'customerId', 'from', 'to'], discounts: ['branchId', 'customerId', 'from', 'to'], taxes: ['branchId', 'from', 'to'],
    returns: ['branchId', 'customerId', 'itemId', 'from', 'to'], 'net-sales': ['branchId', 'customerId', 'currencyId', 'from', 'to'], quantities: ['branchId', 'customerId', 'itemId', 'from', 'to'],
    'open-orders': ['branchId', 'customerId', 'itemId'], 'delivery-status': ['branchId', 'customerId', 'itemId'], unpaid: ['state', 'branchId', 'customerId', 'currencyId'],
    unposted: ['branchId', 'customerId', 'from', 'to'], reversed: ['branchId', 'customerId', 'from', 'to'], 'post-approval': ['branchId', 'customerId', 'from', 'to'], 'credit-overrides': ['customerId', 'from', 'to'],
    'unusual-prices': ['branchId', 'customerId', 'itemId', 'from', 'to'], duplicates: ['branchId', 'customerId', 'from', 'to'], reconciliation: ['asOf', 'branchId'],
  };
  function reportsView(navKey, group, perm) {
    return {
      key: navKey, perm,
      async render(root, app) {
        const m = await meta(); const brs = await branches(); const p = params();
        const names = m.reportGroups[group];
        const rs = select(names.map((r) => ({ value: r, label: t('sal.report.' + r) })), names.includes(p.get('report')) ? p.get('report') : names[0], { 'aria-label': t('sal.report'), id: 'sal-report' });
        const ctl = {
          branchId: select([{ value: 'all', label: t('ledger.allBranches') }, ...brs.map((b) => ({ value: String(b.id), label: b.code }))], 'all', { 'aria-label': t('sal.col.branch') }),
          customerId: cb(S.customer, p.get('customerId') ? cbVal(Number(p.get('customerId'))) : null, 'sal.col.customer'), itemId: cb(S.item, null, 'sal.col.item'), treasuryId: cb(S.treasury, null, 'sal.col.treasury'),
          currencyId: cb(S.currency, null, 'sal.currency'), from: dateIn(''), to: dateIn(''), asOf: dateIn(''),
          period: select(['day', 'month', 'quarter', 'year'].map((g) => ({ value: g, label: t('sal.periodBy.' + g) })), 'month', { 'aria-label': t('sal.periodBy.label') }),
          kind: select([{ value: '', label: t('sal.allKinds') }, ...['invoice', 'credit_note', 'debit_note'].map((k) => ({ value: k, label: t('sal.kind.' + k) }))], '', { 'aria-label': t('sal.col.kind') }),
          customerType: select([{ value: '', label: t('sal.allTypes') }, ...TYPES.map((k) => ({ value: k, label: t('sal.ctype.' + k) }))], '', { 'aria-label': t('sal.customerType') }),
          active: select([{ value: '', label: t('common.allStatuses') }, { value: '1', label: t('common.active') }, { value: '0', label: t('common.inactive') }], '', { 'aria-label': t('common.status') }),
          side: select([{ value: '', label: t('sal.side.all') }, ...['debit', 'credit'].map((x) => ({ value: x, label: t('sal.side.' + x) }))], '', { 'aria-label': t('sal.col.side') }),
          state: select([{ value: '', label: t('sal.due.all') }, ...['overdue', 'due_soon', 'not_due'].map((x) => ({ value: x, label: t('sal.due.' + x) }))], '', { 'aria-label': t('sal.col.state') }),
          detail: el('input', { type: 'checkbox', 'aria-label': t('sal.detail') }),
        };
        const labelOf = { from: 'sal.from', to: 'sal.to', asOf: 'sal.asOf', detail: 'sal.detail' };
        const filterBox = el('div', { class: 'filters' }); const out = el('div');
        const node = (k) => (ctl[k].node || ctl[k]);
        const draw = () => fill(filterBox, rs, FILTERS[rs.value].map((k) => (labelOf[k] ? el('label', { class: 'inline' }, t(labelOf[k]), ' ', node(k)) : node(k))), button('sal.show', wrap(run), 'btn small primary'));
        const query = () => { const q = {}; for (const k of FILTERS[rs.value]) { const c = ctl[k]; const v = c.node ? v0(c) : c.type === 'checkbox' ? (c.checked ? '1' : '') : c.value; if (v) q[k] = String(v); } return new URLSearchParams(q).toString(); };
        async function run() {
          const qs = query();
          const r = await api.get(`${B}/reports/${rs.value}?${qs}`);
          const pp = group === 'customers' ? 'customer_reports' : 'sales_reports';
          fill(out, panel(null, el('div', { class: 'form-actions start' },
            app.can(`${pp}.print`) ? button('common.print', () => TAYL.ui.printFrom(`${B}/reports/${rs.value}/print?${qs}&lang=${window.I18N.lang}`), 'btn small') : null,
            app.can(`${pp}.export`) ? button('common.export', () => TAYL.ui.download(`${B}/reports/${rs.value}/export.xlsx?${qs}&lang=${window.I18N.lang}`, `${rs.value}.xlsx`), 'btn small') : null),
          reportTable(r)));
        }
        rs.addEventListener('change', () => { draw(); fill(out); });
        draw();
        fill(root, pageHead(navKey), panel(null, filterBox), out);
        if (rs.value !== 'statement') await run();
      },
    };
  }
  TAYL.views.salCustomerReports = reportsView('nav.salCustomerReports', 'customers', ['customer_reports.view', 'sales_reports.view']);
  TAYL.views.salSalesReports = reportsView('nav.salSalesReports', 'sales', 'sales_reports.view');
  TAYL.views.salControlReports = reportsView('nav.salControlReports', 'control', 'sales_reports.view');

  // ════════ الإعدادات والربط المحاسبي ════════
  TAYL.views.salSettings = {
    key: 'nav.salSettings', perm: ['sales_settings.view', 'sales_settings.manage'],
    async render(root, app) {
      const s = await api.get(`${B}/settings`);
      const can = app.can('sales_settings.manage');
      const accF = (k) => ({ name: k, label: 'sal.set.' + k, type: 'combobox', source: S.account, disabled: !can, value: s[k] ? { id: s[k], label: (s.accounts[k.replace(/Id$/, '')] || {}).code || '#' + s[k] } : null });
      const f1 = form({ fields: [...['arAccountId', 'salesAccountId', 'returnsAccountId', 'discountAccountId', 'gdniAccountId', 'fxGainAccountId', 'fxLossAccountId'].map(accF),
        { name: 'defaultTaxCodeId', label: 'sal.set.defaultTaxCodeId', type: 'combobox', source: S.tax, disabled: !can, value: s.defaultTaxCodeId ? { id: s.defaultTaxCodeId, label: (s.defaultTaxCode || {}).code } : null, hint: 'sal.set.defaultTaxHint' }],
      submitKey: 'common.save', readOnly: !can, async onSubmit(v) { await api.put(`${B}/settings`, v); toast(t('common.saved')); metaCache = null; } });
      const bool = (k) => ({ name: k, label: 'sal.set.' + k, type: 'checkbox', value: s[k], disabled: !can });
      const sel = (k, opts) => ({ name: k, label: 'sal.set.' + k, type: 'select', value: s[k], disabled: !can, options: opts.map((x) => ({ value: x, label: t(`sal.opt.${k}.${x}`) })) });
      const f2 = form({ fields: [
        bool('allowCreditSales'), bool('allowCashSales'), bool('allowDirectInvoices'), bool('allowInvoiceIssue'), bool('allowInvoiceBeforeDelivery'), bool('allowDirectDeliveries'),
        sel('creditPolicy', ['none', 'warn', 'block']), { name: 'overDeliveryPct', label: 'sal.set.overDeliveryPct', dir: 'ltr', value: s.overDeliveryPct, disabled: !can },
        bool('quotationApproval'), bool('orderApproval'), bool('invoiceApproval'), bool('returnApproval'), bool('approverMustDiffer'),
        sel('dueBasis', ['invoice_date', 'end_of_month']), { name: 'defaultCreditDays', label: 'sal.set.defaultCreditDays', type: 'number', min: 0, value: s.defaultCreditDays, disabled: !can },
        { name: 'quotationValidityDays', label: 'sal.set.quotationValidityDays', type: 'number', min: 1, value: s.quotationValidityDays, disabled: !can },
        sel('customerCodeMode', ['manual', 'auto']), { name: 'customerCodePrefix', label: 'sal.set.customerCodePrefix', dir: 'ltr', value: s.customerCodePrefix, disabled: !can },
        sel('duplicateTaxPolicy', ['block', 'warn']), sel('rateType', ['average', 'buy', 'sell']),
        { name: 'priceDeviationPct', label: 'sal.set.priceDeviationPct', dir: 'ltr', value: s.priceDeviationPct, disabled: !can },
        { name: 'agingBuckets', label: 'sal.set.agingBuckets', dir: 'ltr', value: s.agingBuckets.join(','), disabled: !can, hint: 'sal.set.agingHint' },
        { name: 'dueSoonDays', label: 'sal.set.dueSoonDays', type: 'number', min: 1, value: s.dueSoonDays, disabled: !can },
        bool('printShowTaxNumber'), { name: 'printTerms', label: 'sal.set.printTerms', type: 'textarea', value: s.printTerms || '', disabled: !can }, { name: 'printFooter', label: 'sal.set.printFooter', type: 'textarea', value: s.printFooter || '', disabled: !can },
      ], submitKey: 'common.save', readOnly: !can, async onSubmit(v) {
        await api.put(`${B}/settings`, { ...v, agingBuckets: String(v.agingBuckets).split(/[\s,]+/).filter(Boolean).map((x) => Number.parseInt(x, 10)) }); toast(t('common.saved')); metaCache = null;
      } });
      fill(root, pageHead('nav.salSettings', app.can('sales_tax_codes.view') ? el('a', { class: 'btn small', href: '#/salTaxCodes', text: t('nav.salTaxCodes') }) : null),
        s.missing.length ? el('p', { class: 'notice warn', text: t('sal.setupMissing') }) : null,
        panel('sal.accountingSettings', el('p', { class: 'muted', text: t('sal.accountingIntro') }), f1.node), panel('sal.policies', el('p', { class: 'muted', text: t('sal.policiesIntro') }), f2.node));
    },
  };
})();
