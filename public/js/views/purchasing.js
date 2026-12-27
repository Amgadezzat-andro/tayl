'use strict';
/*
 * المشتريات والموردون والحسابات الدائنة (المرحلة 7): لوحة المشتريات، الموردون ومجموعاتهم والبيانات البنكية، طلبات الشراء،
 * عروض الأسعار والمقارنة والترسية، أوامر الشراء (اعتماد/تعديل موثق/إغلاق)، الاستلامات (مقبول/تحت الفحص/مرفوض)، الفواتير
 * والإشعارات والمطابقة الثلاثية والمصروفات الإضافية، المرتجعات، حسابات الموردين وكشوفها، السداد والتسويات، التقارير، والإعدادات.
 * كل قيمة عشرية نص من الخادم (لا Number)، وكل تحقق نهائي في الخادم؛ الأزرار تظهر حسب الحالة والصلاحية فقط.
 */
window.TAYL = window.TAYL || {};
TAYL.views = TAYL.views || {};
(() => {
  const { el, t, fill, panel, pageHead, button, badge, toast, errorText, name, modal, confirm, form, table } = TAYL.ui;
  const api = TAYL.api;
  const B = '/api/purchasing';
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
        if (up) {
          let k = digits.length - 1;
          for (; k >= 0; k--) { if (digits[k] === '9') digits[k] = '0'; else { digits[k] = String.fromCharCode(digits[k].charCodeAt(0) + 1); break; } }
          if (k < 0) digits.unshift('1');
        }
        const all = digits.join('');
        i = all.slice(0, all.length - dp) || '0'; f = all.slice(all.length - dp);
      } else f = f.padEnd(dp, '0');
    }
    i = i.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const out = f ? `${i}.${f}` : i;
    return (neg && /[1-9]/.test(out) ? '-' : '') + out;
  }
  const num = (s, dp = null) => el('span', { class: 'num', dir: 'ltr', text: dec(s, dp) });
  const AMT = 2; const PRICE = 4;
  const wrap = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(errorText(e) + detailText(e), 'bad'); } };
  const detailText = (e) => {
    const d = e && e.details;
    if (!d) return '';
    const parts = [];
    if (d.line) parts.push(`${t('pur.col.line')} ${d.line}`);
    if (d.item) parts.push(d.item);
    if (d.invoice) parts.push(d.invoice);
    if (d.document) parts.push(d.document);
    if (d.exceptions) parts.push(d.exceptions.map((x) => `${t('pur.col.line')} ${x.line}: ${t('pur.check.' + x.type)}`).join(', '));
    return parts.length ? ` (${parts.join(' — ')})` : '';
  };
  const select = (opts, value, attrs = {}) => { const s = el('select', attrs, opts.map((o) => el('option', { value: o.value, text: o.label }))); if (value !== undefined && value !== null) s.value = String(value); return s; };
  const field = (key, input, req = false, hint = null) => el('div', { class: 'field' }, el('label', { class: req ? 'req' : null, text: t(key) }), input, hint ? el('p', { class: 'hint', text: t(hint) }) : null);
  const src = (path, extra = 'usable=1') => TAYL.combobox.lookupSource(`${B}/${path}`, extra);
  const S = {
    supplier: src('suppliers'), item: src('ref/items'), unit: src('ref/units'), account: src('ref/accounts'), cc: src('ref/cost-centers'), tax: src('tax-codes'),
    treasury: src('ref/treasuries'), term: src('ref/payment-terms'), method: src('ref/payment-methods'), currency: src('ref/currencies', 'active=1'), group: src('supplier-groups'),
  };
  const cbVal = (id, label) => (id ? { id, label: label || '#' + id } : null);
  const docLabel = (d) => d.number || `${t('pur.status.draft')} #${d.id}`;
  const STATUS_TONE = { posted: 'ok', approved: 'ok', received: 'ok', matched: 'ok', awarded: 'ok', confirmed: 'ok', draft: 'warn', submitted: 'warn', under_review: 'warn', sent: 'warn', partial: 'warn', pending: 'warn', exception: 'bad', rejected: 'bad', overridden: 'warn' };
  const st = (prefix, s) => badge(prefix + s, STATUS_TONE[s] || 'muted');
  const facts = (pairs) => el('dl', { class: 'facts inv-facts' }, pairs.filter(Boolean).map(([k, v]) => el('div', null, el('dt', { text: t(k) }), el('dd', null, v == null || v === '' ? '—' : v))));
  const ltr = (s) => el('span', { dir: 'ltr', text: s == null ? '' : String(s) });
  const sup = (x) => (x ? `${x.code} — ${name(x)}` : '');
  const itemText = (l) => (l.itemCode ? `${l.itemCode} — ${name({ nameAr: l.itemNameAr, nameEn: l.itemNameEn })}` : l.description || '');
  async function branches() { return api.get(`${B}/ref/branches`); }
  async function warehouses() { return (await api.get(`${B}/ref/warehouses/lookup?usable=1`)).items; }
  const reasonDialog = (titleKey, onSubmit, extraFields = []) => {
    const f = form({ submitKey: titleKey, fields: [{ name: 'reason', label: 'pur.reason', type: 'textarea', required: true, full: true }, ...extraFields],
      async onSubmit(v) { await onSubmit(v); close(); }, onCancel: () => close() });
    const close = modal({ title: t(titleKey), body: f.node });
  };
  const glTable = (gl) => table({ columns: [
    { label: 'pur.col.account', render: (g) => el('span', null, el('code', { dir: 'ltr', text: g.accountCode }), ' ' + name({ nameAr: g.accountNameAr, nameEn: g.accountNameEn })) },
    { label: 'pur.col.role', render: (g) => t('pur.role.' + g.role) },
    { label: 'pur.col.currency', render: (g) => ltr(`${g.currency} ${g.rate !== '1' ? '@' + g.rate : ''}`) },
    { label: 'pur.col.debitFc', cls: 'num-col', render: (g) => num(g.debitFc, AMT) }, { label: 'pur.col.creditFc', cls: 'num-col', render: (g) => num(g.creditFc, AMT) },
    { label: 'pur.col.debit', cls: 'num-col', render: (g) => num(g.debit, AMT) }, { label: 'pur.col.credit', cls: 'num-col', render: (g) => num(g.credit, AMT) },
  ], rows: gl });
  const printBtn = (app, perm, kind, id) => (app.can(perm) ? button('common.print', () => TAYL.ui.printFrom(`${B}/${kind}/${id}/print?lang=${window.I18N.lang}`), 'btn small') : null);

  // ════════ لوحة المشتريات ════════
  TAYL.views.purDashboard = {
    key: 'nav.purDashboard', perm: 'purchasing.view',
    async render(root, app) {
      const s = await api.get(`${B}/summary`);
      const stat = (v, k, href) => el(href ? 'a' : 'div', { class: 'stat', href }, el('span', { class: 'stat-value', dir: 'ltr', text: v }), el('span', { class: 'stat-label', text: t(k) }));
      const money = (v) => `${dec(v, AMT)} ${s.baseCurrency}`;
      const quick = [
        app.can('purchasing_requisitions.create') ? button('pur.new.requisition', () => go('#/purRequisition'), 'btn small') : null,
        app.can('purchasing_orders.create') ? button('pur.new.order', () => go('#/purOrder'), 'btn small') : null,
        app.can('purchasing_receipts.create') ? button('pur.new.receipt', () => go('#/purReceipt'), 'btn small') : null,
        app.can('purchasing_invoices.create') ? button('pur.new.invoice', () => go('#/purInvoice?kind=invoice'), 'btn small') : null,
        app.can('purchasing_payments.create') ? button('pur.new.payment', () => go('#/purPayment'), 'btn small') : null,
      ].filter(Boolean);
      fill(root, pageHead('nav.purDashboard', button('keys.button', () => TAYL.keys.help(), 'btn small')),
        panel('pur.kpis', el('div', { class: 'stats' },
          stat(String(s.requisitionsPending), 'pur.kpi.requisitionsPending', '#/purRequisitions'), stat(String(s.ordersPending), 'pur.kpi.ordersPending', '#/purOrders'),
          stat(String(s.openOrders), 'pur.kpi.openOrders', '#/purOrders'), stat(String(s.lateOrders), 'pur.kpi.lateOrders', '#/purReports?report=receipt-status'),
          stat(String(s.draftReceipts), 'pur.kpi.draftReceipts', '#/purReceipts'), stat(String(s.draftInvoices), 'pur.kpi.draftInvoices', '#/purInvoices'),
          stat(String(s.invoiceExceptions), 'pur.kpi.invoiceExceptions', '#/purMatching'),
          s.apBalance !== undefined ? [stat(money(s.apBalance), 'pur.kpi.apBalance', '#/purAccounts'), stat(`${money(s.overdue)} (${s.overdueCount})`, 'pur.kpi.overdue', '#/purReports?report=due'),
            stat(`${money(s.dueSoon)} (${s.dueSoonCount})`, 'pur.kpi.dueSoon', '#/purReports?report=due'), stat(money(s.advances), 'pur.kpi.advances', '#/purReports?report=advances'),
            stat(money(s.grni), 'pur.kpi.grni', '#/purReports?report=reconciliation'), stat(money(s.commitments), 'pur.kpi.commitments', '#/purReports?report=commitments'),
            stat(money(s.paymentsThisMonth), 'pur.kpi.paymentsThisMonth', '#/purPayments')] : null)),
        quick.length ? panel('pur.quick', el('div', { class: 'form-actions start' }, quick)) : null);
    },
  };

  // ════════ الموردون ومجموعاتهم ورموز الضرائب ════════
  const TYPES = ['company', 'individual', 'local', 'foreign', 'service_provider', 'miscellaneous'];
  async function banksDialog(r, app) {
    const box = el('div');
    async function load() {
      const rows = await api.get(`${B}/suppliers/${r.id}/banks`);
      const can = app.can('purchasing_suppliers.manage_bank');
      fill(box, rows.length && !rows[0].sensitiveVisible ? el('p', { class: 'notice warn', text: t('pur.bankMasked') }) : null,
        table({ columns: [
          { label: 'pur.bankName', render: (b) => b.bankName }, { label: 'pur.accountNumber', render: (b) => ltr(b.accountNumber) }, { label: 'pur.iban', render: (b) => ltr(b.iban) },
          { label: 'pur.swift', render: (b) => ltr(b.swift) }, { label: 'pur.default', render: (b) => (b.isDefault ? badge('common.yes', 'ok') : '') },
          { label: 'common.status', render: (b) => badge(b.isActive ? 'common.active' : 'common.inactive', b.isActive ? 'ok' : 'muted') },
          { label: 'common.actions', render: (b) => (can ? button(b.isActive ? 'common.disable' : 'common.enable', wrap(async () => { await api.put(`${B}/suppliers/${r.id}/banks/${b.id}`, { isActive: !b.isActive }); load(); }), 'btn small') : null) },
        ], rows }),
        can ? form({ submitKey: 'pur.addBank', fields: [
          { name: 'bankName', label: 'pur.bankName', required: true }, { name: 'accountName', label: 'pur.accountName' },
          { name: 'accountNumber', label: 'pur.accountNumber', dir: 'ltr' }, { name: 'iban', label: 'pur.iban', dir: 'ltr' }, { name: 'swift', label: 'pur.swift', dir: 'ltr' },
          { name: 'isDefault', label: 'pur.default', type: 'checkbox' },
        ], async onSubmit(v) { await api.post(`${B}/suppliers/${r.id}/banks`, { ...v, accountNumber: v.accountNumber || null, iban: v.iban || null, swift: v.swift || null, accountName: v.accountName || null }); toast(t('common.saved')); load(); } }).node : null);
    }
    modal({ title: `${t('pur.banks')} — ${r.code}`, wide: true, body: box });
    await load();
  }
  async function historyDialog(r) {
    const rows = await api.get(`${B}/suppliers/${r.id}/history`);
    const ch = (d) => (d && d.changes ? Object.entries(d.changes).map(([k, v]) => `${k}: ${v.from ?? '—'} → ${v.to ?? '—'}`).join(' | ') : d && d.fields ? d.fields.join(', ') : '');
    modal({ title: `${t('pur.history')} — ${r.code}`, wide: true, body: table({ columns: [
      { label: 'pur.col.date', render: (x) => ltr(x.at.slice(0, 16).replace('T', ' ')) }, { label: 'pur.col.user', render: (x) => x.actor },
      { label: 'pur.col.action', render: (x) => t('audit.action.' + x.action) }, { label: 'pur.col.changes', render: (x) => el('small', { dir: 'ltr', text: ch(x.details) }) },
    ], rows }) });
  }
  TAYL.views.purSuppliers = TAYL.masterView({
    key: 'nav.purSuppliers', resource: 'purchasing_suppliers', base: `${B}/suppliers`, exportName: 'suppliers', addKey: 'pur.addSupplier', editKey: 'pur.editSupplier', intro: 'pur.suppliersIntro',
    columns: [
      { label: 'pur.code', render: (r) => el('code', { dir: 'ltr', text: r.code }), sortValue: (r) => r.code },
      { label: 'common.name', render: (r) => name(r) }, { label: 'pur.supplierType', render: (r) => t('pur.stype.' + r.supplierType) },
      { label: 'pur.phone', render: (r) => ltr(r.phone) }, { label: 'pur.taxNumber', render: (r) => ltr(r.taxNumber) }, { label: 'pur.currency', render: (r) => ltr(r.currencyCode) },
      { label: 'common.status', render: (r) => badge(r.isActive ? 'common.active' : 'common.inactive', r.isActive ? 'ok' : 'muted') },
    ],
    filters: [{ name: 'supplierType', label: 'pur.supplierType', options: () => TYPES.map((c) => ({ value: c, label: t('pur.stype.' + c) })) }],
    rowActions: (r, app) => [
      button('pur.banks', wrap(() => banksDialog(r, app)), 'btn small'), button('pur.history', wrap(() => historyDialog(r)), 'btn small'),
      app.can('purchasing_supplier_accounts.view') ? button('pur.account', () => go('#/purAccounts?supplierId=' + r.id), 'btn small') : null,
    ],
    fields: (row, app) => [
      TAYL.fields.code(row, 30), ...TAYL.fields.names(row, 200),
      { name: 'legalName', label: 'pur.legalName', value: row && row.legalName },
      { name: 'supplierType', label: 'pur.supplierType', type: 'select', required: true, value: row ? row.supplierType : 'company', options: TYPES.map((c) => ({ value: c, label: t('pur.stype.' + c) })) },
      { name: 'groupId', label: 'pur.group', type: 'combobox', source: S.group, value: cbVal(row && row.groupId) },
      { name: 'currencyId', label: 'pur.currency', type: 'combobox', required: true, source: S.currency, value: cbVal(row && row.currencyId, row && row.currencyCode) },
      { name: 'paymentTermId', label: 'pur.paymentTerm', type: 'combobox', source: S.term, value: cbVal(row && row.paymentTermId) },
      { name: 'creditDays', label: 'pur.creditDays', type: 'number', min: 0, value: row && row.creditDays },
      { name: 'creditLimit', label: 'pur.creditLimit', dir: 'ltr', inputmode: 'decimal', value: row && row.creditLimit, hint: 'pur.creditLimitHint' },
      { name: 'phone', label: 'pur.phone', dir: 'ltr', value: row && row.phone }, { name: 'email', label: 'pur.email', dir: 'ltr', value: row && row.email },
      { name: 'contactPerson', label: 'pur.contactPerson', value: row && row.contactPerson }, { name: 'city', label: 'pur.city', value: row && row.city },
      { name: 'country', label: 'pur.country', value: row && row.country }, { name: 'address', label: 'pur.address', type: 'textarea', value: row && row.address },
      { name: 'taxNumber', label: 'pur.taxNumber', dir: 'ltr', value: row && row.taxNumber, hint: 'pur.similarHint' }, { name: 'registrationNo', label: 'pur.registrationNo', dir: 'ltr', value: row && row.registrationNo },
      { name: 'einvoiceId', label: 'pur.einvoiceId', dir: 'ltr', value: row && row.einvoiceId }, { name: 'classification', label: 'pur.classification', value: row && row.classification },
      ...(app.can('purchasing_accounting_settings.manage') ? [
        { name: 'apAccountId', label: 'pur.apAccount', type: 'combobox', source: S.account, value: cbVal(row && row.apAccountId), hint: 'pur.inheritHint' },
        { name: 'advanceAccountId', label: 'pur.advanceAccount', type: 'combobox', source: S.account, value: cbVal(row && row.advanceAccountId) }] : []),
      { name: 'allBranches', label: 'pur.allBranches', type: 'checkbox', value: row ? row.allBranches : true },
      { name: 'branchIds', label: 'pur.branches', type: 'checks', numeric: true, value: row ? row.branchIds : [], options: (app.session.branches || []).map((b) => ({ value: String(b.id), label: b.code, checked: row && row.branchIds.includes(b.id) })) },
      { name: 'notes', label: 'pur.notes', type: 'textarea', value: row && row.notes },
    ],
    toBody: (v) => { const o = { ...v }; for (const k of ['creditLimit', 'phone', 'email', 'taxNumber', 'legalName', 'contactPerson', 'city', 'country', 'address', 'registrationNo', 'einvoiceId', 'classification', 'notes']) if (o[k] === '') o[k] = null; return o; },
    top: (app) => el('p', { class: 'muted', text: t('pur.similarNote') }),
  });
  TAYL.views.purSupplierGroups = TAYL.masterView({
    key: 'nav.purSupplierGroups', resource: 'purchasing_supplier_groups', base: `${B}/supplier-groups`, exportName: 'supplier-groups', addKey: 'pur.addGroup', editKey: 'pur.editGroup',
    columns: [{ label: 'pur.code', render: (r) => el('code', { dir: 'ltr', text: r.code }) }, { label: 'common.name', render: (r) => name(r) },
      { label: 'pur.apAccount', render: (r) => ltr(r.apAccount ? r.apAccount.code : '') }, { label: 'common.status', render: (r) => badge(r.isActive ? 'common.active' : 'common.inactive', r.isActive ? 'ok' : 'muted') }],
    fields: (row) => [TAYL.fields.code(row, 30), ...TAYL.fields.names(row, 120),
      { name: 'apAccountId', label: 'pur.apAccount', type: 'combobox', source: S.account, value: cbVal(row && row.apAccountId, row && row.apAccount && row.apAccount.code) },
      { name: 'advanceAccountId', label: 'pur.advanceAccount', type: 'combobox', source: S.account, value: cbVal(row && row.advanceAccountId, row && row.advanceAccount && row.advanceAccount.code) },
      TAYL.fields.description(row)],
  });
  TAYL.views.purTaxCodes = TAYL.masterView({
    key: 'nav.purTaxCodes', resource: 'purchasing_tax_codes', base: `${B}/tax-codes`, exportName: 'tax-codes', addKey: 'pur.addTax', editKey: 'pur.editTax', intro: 'pur.taxIntro',
    columns: [{ label: 'pur.code', render: (r) => el('code', { dir: 'ltr', text: r.code }) }, { label: 'common.name', render: (r) => name(r) }, { label: 'pur.taxRate', render: (r) => ltr(r.rate + '%') },
      { label: 'pur.recoverable', render: (r) => t(r.recoverable ? 'common.yes' : 'common.no') }, { label: 'pur.account', render: (r) => ltr(r.account ? r.account.code : '') },
      { label: 'common.status', render: (r) => badge(r.isActive ? 'common.active' : 'common.inactive', r.isActive ? 'ok' : 'muted') }],
    fields: (row) => [TAYL.fields.code(row, 30), ...TAYL.fields.names(row, 120),
      { name: 'rate', label: 'pur.taxRate', required: true, dir: 'ltr', inputmode: 'decimal', value: row ? row.rate : '' },
      { name: 'recoverable', label: 'pur.recoverable', type: 'checkbox', value: row ? row.recoverable : true },
      { name: 'accountId', label: 'pur.taxAccount', type: 'combobox', source: S.account, value: cbVal(row && row.accountId, row && row.account && row.account.code) },
      TAYL.fields.description(row)],
  });

  // ════════ قوائم المستندات ════════
  function docList({ key, perm, path, view, statuses, statusPrefix, columns, newRoute, newPerm, extraFilters = [], kind }) {
    return {
      key, perm,
      async render(root, app) {
        const f = {
          q: el('input', { type: 'search', id: 'page-search', placeholder: t('pur.searchDocs'), 'aria-label': t('common.search') }),
          status: select([{ value: '', label: t('common.allStatuses') }, ...statuses.map((s) => ({ value: s, label: t(statusPrefix + s) }))], '', { 'aria-label': t('common.status') }),
          from: el('input', { type: 'date', 'aria-label': t('pur.from') }), to: el('input', { type: 'date', 'aria-label': t('pur.to') }),
        };
        const xf = extraFilters.map((x) => ({ ...x, node: x.make() }));
        const holder = el('div');
        async function load() {
          const q = { q: f.q.value, status: f.status.value, from: f.from.value, to: f.to.value, ...(kind ? { kind } : {}) };
          for (const x of xf) q[x.name] = x.node.value;
          const r = await api.get(`${B}/${path}?${new URLSearchParams(Object.fromEntries(Object.entries(q).filter(([, v]) => v)))}`);
          fill(holder, table({ columns: [{ label: 'pur.col.number', render: (d) => el('a', { href: `#/${view}?id=${d.id}`, dir: 'ltr', text: docLabel(d) }) }, ...columns,
            { label: 'common.status', render: (d) => st(statusPrefix, d.status) }], rows: r.items }), el('p', { class: 'muted', text: t('master.count', { n: r.total ?? r.items.length }) }));
        }
        for (const k of ['status', 'from', 'to']) f[k].addEventListener('change', wrap(load));
        for (const x of xf) x.node.addEventListener('change', wrap(load));
        f.q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); wrap(load)(); } });
        const canNew = newRoute && app.can(newPerm);
        TAYL.keys.setPage([canNew ? { combo: 'Ctrl+N', alt: 'Alt+N', labelKey: 'keys.new', run: () => go(newRoute) } : null, { combo: 'Ctrl+F', labelKey: 'keys.search', run: () => f.q.focus() }]);
        fill(root, pageHead(key, canNew ? button('pur.new', () => go(newRoute), 'btn primary') : null, button('keys.button', () => TAYL.keys.help(), 'btn small')),
          panel(null, el('div', { class: 'filters' }, f.q, f.status, f.from, f.to, xf.map((x) => x.node)), holder));
        await load();
      },
    };
  }
  const supCol = { label: 'pur.col.supplier', render: (d) => `${d.supplierCode} — ${name({ nameAr: d.supplierNameAr, nameEn: d.supplierNameEn })}` };
  TAYL.views.purRequisitions = docList({ key: 'nav.purRequisitions', perm: 'purchasing_requisitions.view', path: 'requisitions', view: 'purRequisition', statusPrefix: 'pur.rq.',
    statuses: ['draft', 'submitted', 'under_review', 'approved', 'rejected', 'closed', 'cancelled'], newRoute: '#/purRequisition', newPerm: 'purchasing_requisitions.create',
    columns: [{ label: 'pur.col.date', render: (d) => ltr(d.reqDate) }, { label: 'pur.col.neededBy', render: (d) => [ltr(d.neededBy), d.late ? badge('pur.late', 'bad') : null] },
      { label: 'pur.col.branch', render: (d) => ltr(d.branchCode) }, { label: 'pur.col.priority', render: (d) => t('pur.priority.' + d.priority) }, { label: 'pur.col.lines', render: (d) => String(d.lines) }] });
  TAYL.views.purRfqs = docList({ key: 'nav.purRfqs', perm: 'purchasing_rfq.view', path: 'rfqs', view: 'purRfq', statusPrefix: 'pur.rfq.', statuses: ['draft', 'sent', 'awarded', 'closed', 'cancelled'],
    newRoute: '#/purRfq', newPerm: 'purchasing_rfq.create',
    columns: [{ label: 'pur.col.date', render: (d) => ltr(d.rfqDate) }, { label: 'pur.col.branch', render: (d) => ltr(d.branchCode) }, { label: 'pur.col.quotes', render: (d) => `${d.received}/${d.suppliers}` }] });
  TAYL.views.purOrders = docList({ key: 'nav.purOrders', perm: 'purchasing_orders.view', path: 'orders', view: 'purOrder', statusPrefix: 'pur.po.',
    statuses: ['draft', 'submitted', 'approved', 'confirmed', 'partial', 'received', 'closed', 'cancelled'], newRoute: '#/purOrder', newPerm: 'purchasing_orders.create',
    columns: [{ label: 'pur.col.date', render: (d) => ltr(d.orderDate) }, { label: 'pur.col.expected', render: (d) => [ltr(d.expectedDate), d.late ? badge('pur.late', 'bad') : null] }, supCol,
      { label: 'pur.col.total', cls: 'num-col', render: (d) => [num(d.total, AMT), ' ', ltr(d.currency)] }, { label: 'pur.col.revision', render: (d) => (d.revision ? String(d.revision) : '') }] });
  TAYL.views.purReceipts = docList({ key: 'nav.purReceipts', perm: 'purchasing_receipts.view', path: 'receipts', view: 'purReceipt', statusPrefix: 'pur.status.',
    statuses: ['draft', 'posted', 'reversed', 'cancelled'], newRoute: '#/purReceipt', newPerm: 'purchasing_receipts.create',
    columns: [{ label: 'pur.col.date', render: (d) => ltr(d.receiptDate) }, supCol, { label: 'pur.doc.order', render: (d) => ltr(d.orderNumber || t('pur.direct')) },
      { label: 'pur.col.warehouse', render: (d) => ltr(d.warehouseCode) }, { label: 'pur.col.value', cls: 'num-col', render: (d) => num(d.totalValue, AMT) }] });
  const invCols = [{ label: 'pur.col.kind', render: (d) => [t('pur.kind.' + d.kind), d.isOpening ? badge('pur.opening', '') : null] }, { label: 'pur.col.date', render: (d) => ltr(d.invoiceDate) }, supCol,
    { label: 'pur.supplierInvoiceNo', render: (d) => ltr(d.supplierInvoiceNo) }, { label: 'pur.col.total', cls: 'num-col', render: (d) => [num(d.total, AMT), ' ', ltr(d.currency)] },
    { label: 'pur.col.outstanding', cls: 'num-col', render: (d) => num(d.outstanding, AMT) }, { label: 'pur.col.match', render: (d) => (d.matchStatus !== 'na' ? st('pur.match.', d.matchStatus) : '') }];
  const kindFilter = { name: 'kind', make: () => select([{ value: '', label: t('pur.allKinds') }, ...['invoice', 'debit_note', 'credit_note'].map((k) => ({ value: k, label: t('pur.kind.' + k) }))], '', { 'aria-label': t('pur.col.kind') }) };
  TAYL.views.purInvoices = docList({ key: 'nav.purInvoices', perm: 'purchasing_invoices.view', path: 'invoices', view: 'purInvoice', statusPrefix: 'pur.status.',
    statuses: ['draft', 'posted', 'reversed', 'cancelled'], newRoute: '#/purInvoice?kind=invoice', newPerm: 'purchasing_invoices.create', columns: invCols, extraFilters: [kindFilter] });
  TAYL.views.purReturns = docList({ key: 'nav.purReturns', perm: 'purchasing_returns.view', path: 'returns', view: 'purReturn', statusPrefix: 'pur.status.', statuses: ['draft', 'posted', 'reversed', 'cancelled'],
    columns: [{ label: 'pur.col.date', render: (d) => ltr(d.returnDate) }, supCol, { label: 'pur.doc.receipt', render: (d) => ltr(d.receiptNumber) },
      { label: 'pur.col.value', cls: 'num-col', render: (d) => num(d.totalValue, AMT) }, { label: 'pur.reason', render: (d) => d.reason }] });
  TAYL.views.purPayments = docList({ key: 'nav.purPayments', perm: 'purchasing_payments.view', path: 'payments', view: 'purPayment', statusPrefix: 'pur.status.', statuses: ['draft', 'posted', 'reversed', 'cancelled'],
    newRoute: '#/purPayment', newPerm: 'purchasing_payments.create',
    columns: [{ label: 'pur.col.date', render: (d) => ltr(d.payDate) }, supCol, { label: 'pur.col.treasury', render: (d) => ltr(d.treasuryCode) }, { label: 'pur.col.reference', render: (d) => ltr(d.reference) },
      { label: 'pur.col.amount', cls: 'num-col', render: (d) => [num(d.amount, AMT), ' ', ltr(d.currency)] }, { label: 'pur.col.advance', cls: 'num-col', render: (d) => num(d.advanceAmount, AMT) }] });
  TAYL.views.purMatching = docList({ key: 'nav.purMatching', perm: 'purchasing_matching.view', path: 'invoices', view: 'purInvoice', statusPrefix: 'pur.status.', statuses: ['draft', 'posted'], kind: 'invoice',
    columns: invCols, extraFilters: [{ name: 'matchStatus', make: () => select([{ value: '', label: t('pur.allMatch') }, ...['pending', 'exception', 'overridden', 'matched'].map((k) => ({ value: k, label: t('pur.match.' + k) }))], 'exception', { 'aria-label': t('pur.col.match') }) }] });

  // ════════ محرر السطور العام ════════
  /**
   * cols: [{ key, label, type: 'item'|'unit'|'dec'|'text'|'account'|'cc'|'tax'|'select'|'date'|'check'|'ro', options, required }]
   * يعيد { node, add(values), read() } — القراءة ترسل النصوص كما هي (الخادم يتحقق ويحسب).
   */
  function linesEditor(cols, { onItem } = {}) {
    const body = el('tbody'); const rows = [];
    function add(v = {}) {
      const r = { inputs: {} };
      const cells = cols.map((c) => {
        let input;
        if (c.type === 'item') { const cb = TAYL.combobox.create({ source: S.item, value: v.itemId ? { id: v.itemId, label: itemText(v) } : null, label: t(c.label), onChange: () => refreshUnits() }); input = cb; r.inputs[c.key] = { value: () => (cb.value ? cb.value.id : null), node: cb.node, cb }; }
        else if (['account', 'cc', 'tax'].includes(c.type)) { const cb = TAYL.combobox.create({ source: S[c.type], value: cbVal(v[c.key], v[c.key + 'Label']), label: t(c.label) }); r.inputs[c.key] = { value: () => (cb.value ? cb.value.id : null), node: cb.node }; }
        else if (c.type === 'unit') { input = el('select', { 'aria-label': t(c.label) }); r.inputs[c.key] = { value: () => Number.parseInt(input.value, 10) || null, node: input, sel: input }; }
        else if (c.type === 'select') { input = select(c.options(), v[c.key] ?? c.default ?? '', { 'aria-label': t(c.label) }); r.inputs[c.key] = { value: () => input.value || null, node: input }; }
        else if (c.type === 'check') { input = el('input', { type: 'checkbox', 'aria-label': t(c.label) }); input.checked = !!v[c.key]; r.inputs[c.key] = { value: () => input.checked, node: input }; }
        else if (c.type === 'ro') { input = el('span', { class: 'muted' }, c.render ? c.render(v) : String(v[c.key] ?? '')); r.inputs[c.key] = { value: () => v[c.key] ?? null, node: input, ro: true }; }
        else { input = el('input', { type: c.type === 'date' ? 'date' : 'text', dir: c.type === 'dec' ? 'ltr' : null, inputmode: c.type === 'dec' ? 'decimal' : null, class: c.type === 'dec' ? 'num' : null, 'aria-label': t(c.label), value: v[c.key] && v[c.key] !== '0' ? v[c.key] : (c.type === 'dec' && v[c.key] === '0' && c.keepZero ? '0' : '') }); r.inputs[c.key] = { value: () => input.value.trim() || null, node: input }; }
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
      r.refreshUnits = refreshUnits;
      const remove = el('button', { type: 'button', class: 'btn small icon danger', title: t('journal.removeLine'), 'aria-label': t('journal.removeLine'), text: '×', on: { click: () => { rows.splice(rows.indexOf(r), 1); tr.remove(); } } });
      const tr = el('tr', null, cells, el('td', null, remove));
      r.v = v;
      rows.push(r); body.append(tr);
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

  /** هيكل المحرر: رأس + سطور + أزرار (حفظ، إجراءات)، والأخطاء بجوار الأزرار. */
  function editorShell(root, { titleKey, backHref, intro, head, lines, actions, extra }) {
    const alert = el('p', { class: 'form-alert', role: 'alert', hidden: true });
    const showErr = (e) => { alert.hidden = false; alert.textContent = errorText(e) + detailText(e); };
    const run = (fn) => async () => { alert.hidden = true; try { await fn(); } catch (e) { showErr(e); } };
    TAYL.keys.setPage([{ combo: 'Alt+L', alt: 'Insert', labelKey: 'journal.addLine', run: () => lines.add() }, actions[0] ? { combo: 'Ctrl+S', labelKey: 'keys.save', run: run(actions[0].fn) } : null]);
    fill(root, pageHead(titleKey, button('keys.button', () => TAYL.keys.help(), 'btn small'), el('a', { class: 'btn small', href: backHref, text: t('pur.backToList') })),
      intro ? el('p', { class: 'muted', text: t(intro) }) : null,
      panel(null, el('div', { class: 'form-grid' }, head), lines ? [lines.node, el('div', { class: 'form-actions start' }, button('journal.addLine', () => lines.add(), 'btn small'))] : null, extra || null, alert,
        el('div', { class: 'form-actions' }, actions.filter(Boolean).map((a) => button(a.key, run(a.fn), a.cls || 'btn')))));
  }
  const inp = (v, attrs = {}) => el('input', { value: v ?? '', ...attrs });
  const dateIn = (v) => el('input', { type: 'date', value: v || '' });
  const cb = (source, value, labelKey) => TAYL.combobox.create({ source, value, label: t(labelKey) });
  const v0 = (x) => (x && x.value ? x.value.id : null);
  const txt = (x) => (x.value.trim() ? x.value.trim() : null);

  // ════════ طلب الشراء ════════
  TAYL.views.purRequisition = {
    key: 'nav.purRequisitions', perm: 'purchasing_requisitions.view',
    async render(root, app) {
      const id = params().get('id');
      const d = id ? await api.get(`${B}/requisitions/${id}`) : null;
      if (d && d.status !== 'draft') return viewRequisition(root, app, d);
      const m = await meta(); const brs = await branches(); const whs = await warehouses();
      const cur = app.session.branch ? app.session.branch.id : (brs[0] && brs[0].id);
      const h = { branchId: select(brs.map((b) => ({ value: String(b.id), label: `${b.code} — ${name(b)}` })), d ? d.branchId : cur), reqDate: dateIn(d ? d.reqDate : m.today), neededBy: dateIn(d && d.neededBy),
        priority: select(['low', 'normal', 'high', 'urgent'].map((p) => ({ value: p, label: t('pur.priority.' + p) })), d ? d.priority : 'normal'), department: inp(d && d.department, { maxlength: 120 }),
        warehouseId: select([{ value: '', label: '—' }, ...whs.map((w) => ({ value: String(w.id), label: `${w.code} — ${name(w)}` }))], d && d.warehouseId), reason: inp(d && d.reason, { maxlength: 500 }),
        cc: cb(S.cc, cbVal(d && d.costCenterId), 'pur.costCenter') };
      const lines = linesEditor([{ key: 'itemId', label: 'pur.col.item', type: 'item' }, { key: 'description', label: 'pur.col.description', type: 'text' }, { key: 'unitId', label: 'pur.col.unit', type: 'unit' },
        { key: 'qty', label: 'pur.col.qty', type: 'dec', required: true }, { key: 'spec', label: 'pur.col.spec', type: 'text' }]);
      if (d) d.lines.forEach((l) => lines.add(l)); else lines.add();
      let cur0 = d;
      const body = () => ({ branchId: Number(h.branchId.value), reqDate: h.reqDate.value, neededBy: h.neededBy.value || null, priority: h.priority.value, department: txt(h.department),
        warehouseId: Number.parseInt(h.warehouseId.value, 10) || null, reason: txt(h.reason), costCenterId: v0(h.cc), lines: lines.read() });
      const save = async () => { cur0 = cur0 ? await api.put(`${B}/requisitions/${cur0.id}`, body()) : await api.post(`${B}/requisitions`, body()); history.replaceState(null, '', '#/purRequisition?id=' + cur0.id); toast(t('common.saved')); return cur0; };
      editorShell(root, { titleKey: d ? 'pur.editRequisition' : 'pur.new.requisition', backHref: '#/purRequisitions', intro: 'pur.help.requisition',
        head: [field('pur.col.branch', h.branchId, true), field('pur.col.date', h.reqDate, true), field('pur.col.neededBy', h.neededBy), field('pur.col.priority', h.priority),
          field('pur.department', h.department), field('pur.col.warehouse', h.warehouseId), field('pur.costCenter', h.cc.node), field('pur.reason', h.reason)],
        lines, actions: [{ key: 'pur.saveDraft', fn: save },
          app.can('purchasing_requisitions.submit') ? { key: 'pur.submit', cls: 'btn primary', fn: async () => { const x = await save(); await api.post(`${B}/requisitions/${x.id}/submit`, {}); go('#/purRequisition?id=' + x.id); } } : null,
          cur0 && app.can('purchasing_requisitions.cancel') ? { key: 'pur.cancelDoc', cls: 'btn danger', fn: () => reasonDialog('pur.cancelDoc', async (v) => { await api.post(`${B}/requisitions/${cur0.id}/cancel`, v); go('#/purRequisitions'); }) } : null] });
    },
  };
  function viewRequisition(root, app, d) {
    const act = (path, b = {}) => wrap(async () => { await api.post(`${B}/requisitions/${d.id}/${path}`, b); go('#/purRequisition?id=' + d.id); });
    const pending = ['submitted', 'under_review'].includes(d.status);
    fill(root, pageHead('nav.purRequisitions',
      printBtn(app, 'purchasing_requisitions.print', 'requisitions', d.id),
      d.status === 'submitted' && app.can('purchasing_requisitions.approve') ? button('pur.review', act('review'), 'btn small') : null,
      pending && app.can('purchasing_requisitions.approve') ? button('pur.approve', act('approve'), 'btn small primary') : null,
      pending && app.can('purchasing_requisitions.reject') ? button('pur.reject', () => reasonDialog('pur.reject', async (v) => { await api.post(`${B}/requisitions/${d.id}/reject`, v); go('#/purRequisition?id=' + d.id); }), 'btn small danger') : null,
      d.status === 'approved' && app.can('purchasing_orders.create') ? button('pur.toOrder', () => orderFromRequisition(d), 'btn small primary') : null,
      d.status === 'approved' && app.can('purchasing_rfq.create') ? button('pur.toRfq', wrap(async () => { const r = await api.post(`${B}/requisitions/${d.id}/rfq`, {}); go('#/purRfq?id=' + r.id); }), 'btn small') : null,
      d.status === 'approved' && app.can('purchasing_requisitions.cancel') ? button('pur.close', () => reasonDialog('pur.close', async (v) => { await api.post(`${B}/requisitions/${d.id}/close`, v); go('#/purRequisition?id=' + d.id); }), 'btn small') : null,
      pending && app.can('purchasing_requisitions.cancel') ? button('pur.cancelDoc', () => reasonDialog('pur.cancelDoc', async (v) => { await api.post(`${B}/requisitions/${d.id}/cancel`, v); go('#/purRequisition?id=' + d.id); }), 'btn small danger') : null,
      el('a', { class: 'btn small', href: '#/purRequisitions', text: t('pur.backToList') })),
    panel(null, facts([['pur.col.number', ltr(d.number)], ['common.status', st('pur.rq.', d.status)], ['pur.col.branch', d.branch ? d.branch.code : ''], ['pur.col.date', ltr(d.reqDate)],
      ['pur.col.neededBy', [ltr(d.neededBy), d.late ? badge('pur.late', 'bad') : null]], ['pur.col.priority', t('pur.priority.' + d.priority)], ['pur.department', d.department], ['pur.reason', d.reason],
      ['pur.statusReason', d.statusReason], ['pur.decidedBy', d.decidedBy]])),
    panel('pur.lines', table({ columns: [
      { label: 'pur.col.item', render: (l) => itemText(l) }, { label: 'pur.col.unit', render: (l) => ltr(l.unitCode) }, { label: 'pur.col.qty', cls: 'num-col', render: (l) => num(l.qty) },
      { label: 'pur.col.approved', cls: 'num-col', render: (l) => num(l.approvedQty) }, { label: 'pur.col.orderedBase', cls: 'num-col', render: (l) => num(l.orderedBase) },
      { label: 'pur.col.receivedBase', cls: 'num-col', render: (l) => num(l.receivedBase) }, { label: 'pur.col.remainingBase', cls: 'num-col', render: (l) => num(l.remainingBase) },
    ], rows: d.lines })));
  }
  function orderFromRequisition(d) {
    const f = form({ submitKey: 'pur.toOrder', fields: [{ name: 'supplierId', label: 'pur.col.supplier', type: 'combobox', required: true, source: S.supplier },
      { name: 'orderDate', label: 'pur.col.date', type: 'date', required: true, value: new Date().toISOString().slice(0, 10) }],
    async onSubmit(v) { const o = await api.post(`${B}/requisitions/${d.id}/order`, v); close(); go('#/purOrder?id=' + o.id); }, onCancel: () => close() });
    const close = modal({ title: t('pur.toOrder'), body: el('div', null, el('p', { class: 'muted', text: t('pur.toOrderHint') }), f.node) });
  }

  // ════════ أمر الشراء ════════
  const orderLineCols = [
    { key: 'lineKind', label: 'pur.col.lineKind', type: 'select', options: () => ['item', 'service'].map((k) => ({ value: k, label: t('pur.line.' + k) })), default: 'item' },
    { key: 'itemId', label: 'pur.col.item', type: 'item' }, { key: 'description', label: 'pur.col.description', type: 'text' }, { key: 'unitId', label: 'pur.col.unit', type: 'unit' },
    { key: 'qty', label: 'pur.col.qty', type: 'dec', required: true }, { key: 'unitPrice', label: 'pur.col.unitPrice', type: 'dec', required: true, keepZero: true },
    { key: 'discountPct', label: 'pur.col.discountPct', type: 'dec' }, { key: 'taxCodeId', label: 'pur.col.taxCode', type: 'tax' }, { key: 'accountId', label: 'pur.col.account', type: 'account' },
    { key: 'costCenterId', label: 'pur.costCenter', type: 'cc' },
  ];
  TAYL.views.purOrder = {
    key: 'nav.purOrders', perm: 'purchasing_orders.view',
    async render(root, app) {
      const id = params().get('id');
      const d = id ? await api.get(`${B}/orders/${id}`) : null;
      if (d && d.status !== 'draft') return viewOrder(root, app, d);
      const m = await meta(); const brs = await branches(); const whs = await warehouses();
      const curB = app.session.branch ? app.session.branch.id : (brs[0] && brs[0].id);
      const h = { supplier: cb(S.supplier, d ? { id: d.supplierId, label: sup(d.supplier) } : null, 'pur.col.supplier'), branchId: select(brs.map((b) => ({ value: String(b.id), label: `${b.code} — ${name(b)}` })), d ? d.branchId : curB),
        warehouseId: select([{ value: '', label: '—' }, ...whs.filter((w) => w.whType !== 'quarantine').map((w) => ({ value: String(w.id), label: `${w.code} — ${name(w)}` }))],
          d ? d.warehouseId : ((whs.find((w) => w.branchId === curB && w.whType !== 'quarantine') || {}).id)), orderDate: dateIn(d ? d.orderDate : m.today),
        expectedDate: dateIn(d && d.expectedDate), currency: cb(S.currency, d ? { id: d.currencyId, label: d.currency } : null, 'pur.currency'), term: cb(S.term, cbVal(d && d.paymentTermId), 'pur.paymentTerm'),
        deliveryPlace: inp(d && d.deliveryPlace, { maxlength: 200 }), deliveryTerms: inp(d && d.deliveryTerms, { maxlength: 300 }), directReason: inp(d && d.directReason, { maxlength: 500 }),
        rate: inp('', { dir: 'ltr', inputmode: 'decimal' }), rateReason: inp('', { maxlength: 300 }), notes: el('textarea', { rows: 2, maxlength: 1000 }) };
      if (d && d.notes) h.notes.value = d.notes;
      const lines = linesEditor(orderLineCols);
      if (d) d.lines.forEach((l) => lines.add(l)); else lines.add();
      let cur0 = d;
      const body = () => ({ supplierId: v0(h.supplier), branchId: Number(h.branchId.value), warehouseId: Number.parseInt(h.warehouseId.value, 10) || null, orderDate: h.orderDate.value,
        expectedDate: h.expectedDate.value || null, currencyId: v0(h.currency), paymentTermId: v0(h.term), deliveryPlace: txt(h.deliveryPlace), deliveryTerms: txt(h.deliveryTerms),
        directReason: txt(h.directReason), notes: txt(h.notes), ...(txt(h.rate) ? { rate: txt(h.rate), rateReason: txt(h.rateReason) } : {}), lines: lines.read() });
      const save = async () => { cur0 = cur0 ? await api.put(`${B}/orders/${cur0.id}`, body()) : await api.post(`${B}/orders`, body()); history.replaceState(null, '', '#/purOrder?id=' + cur0.id); toast(t('common.saved')); return cur0; };
      editorShell(root, { titleKey: d ? (d.revision ? 'pur.amendOrder' : 'pur.editOrder') : 'pur.new.order', backHref: '#/purOrders', intro: 'pur.help.order',
        head: [field('pur.col.supplier', h.supplier.node, true), field('pur.col.branch', h.branchId, true), field('pur.col.warehouse', h.warehouseId), field('pur.col.date', h.orderDate, true),
          field('pur.col.expected', h.expectedDate), field('pur.currency', h.currency.node, false, 'pur.currencyHint'), field('pur.paymentTerm', h.term.node), field('pur.deliveryPlace', h.deliveryPlace),
          field('pur.deliveryTerms', h.deliveryTerms), field('pur.directReason', h.directReason, false, 'pur.directHint'),
          app.can('purchasing.override_rate') ? [field('pur.manualRate', h.rate), field('pur.rateReason', h.rateReason)] : null, el('div', { class: 'field full' }, el('label', { text: t('pur.notes') }), h.notes)],
        lines, actions: [{ key: 'pur.saveDraft', fn: save },
          app.can('purchasing_orders.submit') ? { key: 'pur.submit', cls: 'btn primary', fn: async () => { const x = await save(); await api.post(`${B}/orders/${x.id}/submit`, {}); go('#/purOrder?id=' + x.id); } } : null,
          cur0 && app.can('purchasing_orders.cancel') ? { key: 'pur.cancelDoc', cls: 'btn danger', fn: () => reasonDialog('pur.cancelDoc', async (v) => { await api.post(`${B}/orders/${cur0.id}/cancel`, v); go('#/purOrders'); }) } : null] });
    },
  };
  function viewOrder(root, app, d) {
    const act = (path, needReason, extra = []) => () => {
      const run = async (b) => { await api.post(`${B}/orders/${d.id}/${path}`, b); go('#/purOrder?id=' + d.id); };
      if (needReason) reasonDialog('pur.act.' + path, run, extra); else wrap(() => run({}))();
    };
    const approve = () => {
      const f = form({ submitKey: 'pur.approve', fields: [{ name: 'creditReason', label: 'pur.creditReason', type: 'textarea', full: true, hint: 'pur.creditReasonHint' }],
        async onSubmit(v) { await api.post(`${B}/orders/${d.id}/approve`, v.creditReason ? v : {}); close(); go('#/purOrder?id=' + d.id); }, onCancel: () => close() });
      const close = modal({ title: t('pur.approve'), body: f.node });
    };
    const open = ['approved', 'confirmed', 'partial'].includes(d.status);
    fill(root, pageHead('nav.purOrders',
      printBtn(app, 'purchasing_orders.print', 'orders', d.id),
      d.status === 'submitted' && app.can('purchasing_orders.approve') ? [button('pur.approve', approve, 'btn small primary'), button('pur.returnDraft', act('reject', true), 'btn small')] : null,
      d.status === 'approved' && app.can('purchasing_orders.confirm') ? button('pur.confirm', act('confirm'), 'btn small') : null,
      open && app.can('purchasing_receipts.create') ? button('pur.receive', wrap(async () => { const r = await api.post(`${B}/orders/${d.id}/receipt`, {}); go('#/purReceipt?id=' + r.id); }), 'btn small primary') : null,
      open && app.can('purchasing_orders.amend') ? button('pur.amend', act('amend', true), 'btn small') : null,
      [...['approved', 'confirmed', 'partial', 'received']].includes(d.status) && app.can('purchasing_orders.close') ? button('pur.close', act('close', true), 'btn small') : null,
      ['submitted', 'approved', 'confirmed'].includes(d.status) && app.can('purchasing_orders.cancel') ? button('pur.cancelDoc', act('cancel', true), 'btn small danger') : null,
      el('a', { class: 'btn small', href: '#/purOrders', text: t('pur.backToList') })),
    panel(null, facts([['pur.col.number', ltr(d.number)], ['common.status', st('pur.po.', d.status)], ['pur.col.revision', String(d.revision)], ['pur.col.supplier', sup(d.supplier)],
      ['pur.col.date', ltr(d.orderDate)], ['pur.col.expected', [ltr(d.expectedDate), d.late ? badge('pur.late', 'bad') : null]], ['pur.col.warehouse', d.warehouse ? d.warehouse.code : ''],
      ['pur.currency', ltr(`${d.currency} @ ${d.rate} (${t('pur.rateSource.' + d.rateSource)})`)], ['pur.col.total', [num(d.total, AMT), ' ', ltr(d.currency)]],
      ['pur.col.totalBase', [num(d.totalBase, AMT), ' ', ltr(d.baseCurrency)]], ['pur.source', t('pur.src.' + d.source)], ['pur.directReason', d.directReason], ['pur.creditReason', d.creditReason],
      ['pur.statusReason', d.statusReason], ['pur.approvedBy', d.approvedBy], ['pur.deliveryTerms', d.deliveryTerms]])),
    panel('pur.lines', table({ columns: [
      { label: 'pur.col.item', render: (l) => itemText(l) }, { label: 'pur.col.unit', render: (l) => ltr(l.unitCode) }, { label: 'pur.col.qty', cls: 'num-col', render: (l) => num(l.qty) },
      { label: 'pur.col.unitPrice', cls: 'num-col', render: (l) => num(l.unitPrice, PRICE) }, { label: 'pur.col.discount', cls: 'num-col', render: (l) => num(l.discount, AMT) },
      { label: 'pur.col.tax', cls: 'num-col', render: (l) => num(l.tax, AMT) }, { label: 'pur.col.total', cls: 'num-col', render: (l) => num(l.total, AMT) },
      { label: 'pur.col.receivedBase', cls: 'num-col', render: (l) => num(l.receivedBase) }, { label: 'pur.col.rejected', cls: 'num-col', render: (l) => num(l.rejectedBase) },
      { label: 'pur.col.returned', cls: 'num-col', render: (l) => num(l.returnedBase) }, { label: 'pur.col.invoiced', cls: 'num-col', render: (l) => num(l.invoicedBase) },
      { label: 'pur.col.remainingBase', cls: 'num-col', render: (l) => num(l.remainingBase) },
    ], rows: d.lines })),
    d.receipts.length || d.invoices.length ? panel('pur.related', el('p', { class: 'inv-links' },
      d.receipts.map((r) => [el('a', { href: '#/purReceipt?id=' + r.id, dir: 'ltr', text: r.number || '#' + r.id }), ' ']),
      d.invoices.map((r) => [el('a', { href: '#/purInvoice?id=' + r.id, dir: 'ltr', text: r.number || '#' + r.id }), ' ']))) : null,
    d.revisions.length ? panel('pur.revisions', table({ columns: [{ label: 'pur.col.revision', render: (r) => String(r.revision) }, { label: 'pur.reason', render: (r) => r.reason },
      { label: 'pur.col.user', render: (r) => r.by }, { label: 'pur.col.date', render: (r) => ltr(r.at.slice(0, 16).replace('T', ' ')) }], rows: d.revisions })) : null);
  }

  // ════════ الاستلام ════════
  TAYL.views.purReceipt = {
    key: 'nav.purReceipts', perm: 'purchasing_receipts.view',
    async render(root, app) {
      const id = params().get('id');
      const d = id ? await api.get(`${B}/receipts/${id}`) : null;
      if (d && d.status !== 'draft') return viewReceipt(root, app, d);
      const m = await meta(); const whs = await warehouses();
      const h = { supplier: cb(S.supplier, d ? { id: d.supplierId, label: sup(d.supplier) } : null, 'pur.col.supplier'),
        warehouseId: select(whs.filter((w) => w.whType !== 'quarantine').map((w) => ({ value: String(w.id), label: `${w.code} — ${name(w)}` })), d && d.warehouseId),
        rejectWarehouseId: select([{ value: '', label: '—' }, ...whs.filter((w) => w.whType === 'quarantine').map((w) => ({ value: String(w.id), label: `${w.code} — ${name(w)}` }))], d && d.rejectWarehouseId),
        receiptDate: dateIn(d ? d.receiptDate : m.today), supplierDocNo: inp(d && d.supplierDocNo, { dir: 'ltr', maxlength: 60 }), directReason: inp(d && d.directReason, { maxlength: 500 }),
        overReason: inp(d && d.overReason, { maxlength: 500 }) };
      const fromOrder = d && d.orderId;
      const cols = [
        ...(fromOrder ? [{ key: 'orderLineId', label: 'pur.col.item', type: 'ro', render: (v) => itemText(v) }] : [{ key: 'itemId', label: 'pur.col.item', type: 'item' }, { key: 'unitId', label: 'pur.col.unit', type: 'unit' },
          { key: 'unitPrice', label: 'pur.col.unitPrice', type: 'dec', keepZero: true }]),
        { key: 'qtyAccepted', label: 'pur.col.accepted', type: 'dec' }, { key: 'qtyInspection', label: 'pur.col.inspection', type: 'dec' }, { key: 'qtyRejected', label: 'pur.col.rejected', type: 'dec' },
        { key: 'batchNo', label: 'pur.col.batch', type: 'text' }, { key: 'expiryDate', label: 'pur.col.expiry', type: 'date' }, { key: 'weight', label: 'pur.col.weight', type: 'dec' }, { key: 'volume', label: 'pur.col.volume', type: 'dec' },
      ];
      const lines = linesEditor(cols);
      if (d) d.lines.forEach((l) => lines.add({ ...l, keep: fromOrder ? { orderLineId: l.orderLineId } : { lineKind: 'item' } })); else lines.add({ keep: { lineKind: 'item' } });
      let cur0 = d;
      const body = () => ({ ...(fromOrder ? { orderId: d.orderId } : { supplierId: v0(h.supplier) }), warehouseId: Number(h.warehouseId.value), rejectWarehouseId: Number.parseInt(h.rejectWarehouseId.value, 10) || null,
        receiptDate: h.receiptDate.value, supplierDocNo: txt(h.supplierDocNo), directReason: txt(h.directReason), overReason: txt(h.overReason), lines: lines.read() });
      const save = async () => { cur0 = cur0 ? await api.put(`${B}/receipts/${cur0.id}`, body()) : await api.post(`${B}/receipts`, body()); history.replaceState(null, '', '#/purReceipt?id=' + cur0.id); toast(t('common.saved')); return cur0; };
      editorShell(root, { titleKey: d ? 'pur.editReceipt' : 'pur.new.receipt', backHref: '#/purReceipts', intro: fromOrder ? 'pur.help.receiptOrder' : 'pur.help.receiptDirect',
        head: [fromOrder ? field('pur.doc.order', ltr(d.order.number)) : field('pur.col.supplier', h.supplier.node, true), field('pur.col.warehouse', h.warehouseId, true),
          field('pur.rejectWarehouse', h.rejectWarehouseId, false, 'pur.rejectHint'), field('pur.col.date', h.receiptDate, true), field('pur.supplierDocNo', h.supplierDocNo),
          fromOrder ? field('pur.overReason', h.overReason, false, 'pur.overHint') : field('pur.directReason', h.directReason, true)],
        lines, actions: [{ key: 'pur.saveDraft', fn: save },
          app.can('purchasing_receipts.post') ? { key: 'pur.post', cls: 'btn primary', fn: async () => { const x = await save(); if (!(await confirm(t('pur.confirmPost')))) return; const r = await api.post(`${B}/receipts/${x.id}/post`, { idempotencyKey: ikey() }); toast(t('pur.postedOk', { number: r.number })); go('#/purReceipt?id=' + x.id); } } : null,
          cur0 ? { key: 'pur.cancelDoc', cls: 'btn danger', fn: async () => { await api.post(`${B}/receipts/${cur0.id}/cancel`, {}); go('#/purReceipts'); } } : null] });
    },
  };
  const reverseBtn = (app, perm, kind, d) => (d.status === 'posted' && app.can(perm) ? button('pur.reverse', () => reasonDialog('pur.reverse', async (v) => {
    const r = await api.post(`${B}/${kind}/${d.id}/reverse`, { reason: v.reason, ...(v.date ? { date: v.date } : {}), idempotencyKey: ikey() });
    toast(t('pur.reversedOk', { number: r.number })); go(location.hash);
  }, [{ name: 'date', label: 'pur.reverseDate', type: 'date', hint: 'pur.reverseDateHint' }]), 'btn small danger') : null);
  function viewReceipt(root, app, d) {
    fill(root, pageHead('nav.purReceipts', printBtn(app, 'purchasing_receipts.print', 'receipts', d.id), reverseBtn(app, 'purchasing_receipts.reverse', 'receipts', d),
      d.status === 'posted' && app.can('purchasing_invoices.create') ? button('pur.toInvoice', wrap(async () => { const r = await api.post(`${B}/invoices/from-receipts`, { receiptIds: [d.id] }); go('#/purInvoice?id=' + r.id); }), 'btn small primary') : null,
      d.status === 'posted' && app.can('purchasing_returns.create') ? button('pur.toReturn', () => returnDialog(d), 'btn small') : null,
      el('a', { class: 'btn small', href: '#/purReceipts', text: t('pur.backToList') })),
    panel(null, facts([['pur.col.number', ltr(d.number)], ['common.status', st('pur.status.', d.status)], ['pur.col.supplier', sup(d.supplier)], ['pur.doc.order', d.order ? el('a', { href: '#/purOrder?id=' + d.order.id, dir: 'ltr', text: d.order.number }) : t('pur.direct')],
      ['pur.col.date', ltr(d.receiptDate)], ['pur.col.warehouse', d.warehouse ? d.warehouse.code : ''], ['pur.rejectWarehouse', d.rejectWarehouse ? d.rejectWarehouse.code : ''], ['pur.supplierDocNo', ltr(d.supplierDocNo)],
      ['pur.currency', ltr(`${d.currency} @ ${d.rate}`)], ['pur.col.value', [num(d.totalValue, AMT), ' ', ltr(d.baseCurrency)]], ['pur.directReason', d.directReason], ['pur.overReason', d.overReason],
      ['pur.inventoryDoc', [d.inventoryDoc, d.rejectDoc].filter(Boolean).map((x) => [el('a', { href: '#/invDocument?id=' + x.id, dir: 'ltr', text: `${x.number} / ${x.glNumber || ''}` }), ' '])],
      ['pur.reversalReason', d.reversalReason]])),
    panel('pur.lines', table({ columns: [
      { label: 'pur.col.item', render: (l) => itemText(l) }, { label: 'pur.col.unit', render: (l) => ltr(l.unitCode) }, { label: 'pur.col.accepted', cls: 'num-col', render: (l) => num(l.qtyAccepted) },
      { label: 'pur.col.inspection', cls: 'num-col', render: (l) => num(l.qtyInspection) }, { label: 'pur.col.rejected', cls: 'num-col', render: (l) => num(l.qtyRejected) },
      { label: 'pur.col.batch', render: (l) => ltr([l.batchNo, l.expiryDate, l.batchStatus ? t('inv.q.' + l.batchStatus) : null].filter(Boolean).join(' · ')) },
      { label: 'pur.col.unitCost', cls: 'num-col', render: (l) => num(l.unitCost, PRICE) }, { label: 'pur.col.value', cls: 'num-col', render: (l) => num(l.value, AMT) },
      { label: 'pur.col.returned', cls: 'num-col', render: (l) => num(l.returnedBase) }, { label: 'pur.col.invoiced', cls: 'num-col', render: (l) => num(l.invoicedBase) },
      { label: 'pur.col.grni', cls: 'num-col', render: (l) => num(l.grniValue, AMT) },
    ], rows: d.lines })));
  }
  function returnDialog(d) {
    const items = d.lines.filter((l) => l.lineKind === 'item');
    const rows = items.map((l) => ({ l, qty: el('input', { dir: 'ltr', inputmode: 'decimal', class: 'num', 'aria-label': t('pur.col.qty') }), rej: el('input', { type: 'checkbox', 'aria-label': t('pur.fromRejected') }) }));
    const reason = el('textarea', { rows: 2, maxlength: 500 }); const date = el('input', { type: 'date', value: new Date().toISOString().slice(0, 10) });
    const alert = el('p', { class: 'form-alert', hidden: true });
    const close = modal({ title: t('pur.toReturn'), wide: true, body: el('div', null, el('div', { class: 'form-grid' }, field('pur.col.date', date, true), el('div', { class: 'field full' }, el('label', { class: 'req', text: t('pur.reason') }), reason)),
      table({ columns: [{ label: 'pur.col.item', render: (x) => itemText(x.l) }, { label: 'pur.col.accepted', cls: 'num-col', render: (x) => num(x.l.qtyAccepted) }, { label: 'pur.col.rejected', cls: 'num-col', render: (x) => num(x.l.qtyRejected) },
        { label: 'pur.col.qty', render: (x) => x.qty }, { label: 'pur.fromRejected', render: (x) => x.rej }], rows }), alert,
      el('div', { class: 'form-actions' }, button('pur.saveDraft', async () => {
        try {
          const r = await api.post(`${B}/receipts/${d.id}/return`, { returnDate: date.value, reason: reason.value.trim(), lines: rows.filter((x) => x.qty.value.trim()).map((x) => ({ receiptLineId: x.l.id, qty: x.qty.value.trim(), fromRejected: x.rej.checked })) });
          close(); go('#/purReturn?id=' + r.id);
        } catch (e) { alert.hidden = false; alert.textContent = errorText(e) + detailText(e); }
      }, 'btn primary'))) });
  }

  // ════════ المرتجع ════════
  TAYL.views.purReturn = {
    key: 'nav.purReturns', perm: 'purchasing_returns.view',
    async render(root, app) {
      const d = await api.get(`${B}/returns/${params().get('id')}`);
      const post = wrap(async () => { if (!(await confirm(t('pur.confirmPost')))) return; const r = await api.post(`${B}/returns/${d.id}/post`, { idempotencyKey: ikey() }); toast(t('pur.postedOk', { number: r.number })); go(location.hash); });
      fill(root, pageHead('nav.purReturns', printBtn(app, 'purchasing_returns.print', 'returns', d.id),
        d.status === 'draft' && app.can('purchasing_returns.post') ? button('pur.post', post, 'btn small primary') : null,
        d.status === 'draft' ? button('pur.cancelDoc', wrap(async () => { await api.post(`${B}/returns/${d.id}/cancel`, {}); go('#/purReturns'); }), 'btn small danger') : null,
        reverseBtn(app, 'purchasing_returns.reverse', 'returns', d),
        d.status === 'posted' && app.can('purchasing_invoices.create') ? button('pur.toCreditNote', wrap(async () => { const r = await api.post(`${B}/returns/${d.id}/credit-note`, {}); go('#/purInvoice?id=' + r.id); }), 'btn small primary') : null,
        el('a', { class: 'btn small', href: '#/purReturns', text: t('pur.backToList') })),
      panel(null, facts([['pur.col.number', ltr(d.number)], ['common.status', st('pur.status.', d.status)], ['pur.col.supplier', sup(d.supplier)], ['pur.doc.receipt', el('a', { href: '#/purReceipt?id=' + d.receipt.id, dir: 'ltr', text: d.receipt.number })],
        ['pur.col.date', ltr(d.returnDate)], ['pur.reason', d.reason], ['pur.col.value', [num(d.totalValue, AMT), ' ', ltr(d.baseCurrency)]], ['pur.glNumber', ltr(d.glNumber)],
        ['pur.creditNotes', d.creditNotes.map((x) => [el('a', { href: '#/purInvoice?id=' + x.id, dir: 'ltr', text: x.number || '#' + x.id }), ' '])]])),
      panel('pur.lines', table({ columns: [{ label: 'pur.col.item', render: (l) => itemText(l) }, { label: 'pur.col.unit', render: (l) => ltr(l.unitCode) }, { label: 'pur.col.qty', cls: 'num-col', render: (l) => num(l.qty) },
        { label: 'pur.fromRejected', render: (l) => (l.fromRejected ? t('common.yes') : '') }, { label: 'pur.col.receiptValue', cls: 'num-col', render: (l) => num(l.grniBase, AMT) },
        { label: 'pur.col.stockValue', cls: 'num-col', render: (l) => num(l.stockValue, AMT) }, { label: 'pur.col.credited', cls: 'num-col', render: (l) => num(l.creditedBase) }], rows: d.lines })),
      d.gl.length ? panel('pur.glLines', glTable(d.gl)) : null);
    },
  };

  // ════════ الفاتورة / الإشعارات ════════
  const LINE_KINDS = { invoice: ['item', 'service', 'landed_cost'], debit_note: ['service', 'price', 'landed_cost'], credit_note: ['item', 'service', 'price'] };
  TAYL.views.purInvoice = {
    key: 'nav.purInvoices', perm: 'purchasing_invoices.view',
    async render(root, app) {
      const p = params(); const id = p.get('id');
      const d = id ? await api.get(`${B}/invoices/${id}`) : null;
      if (d && d.status !== 'draft') return viewInvoice(root, app, d);
      const m = await meta(); const brs = await branches();
      const kind = d ? d.kind : (p.get('kind') || 'invoice');
      const curB = app.session.branch ? app.session.branch.id : (brs[0] && brs[0].id);
      const h = { supplier: cb(S.supplier, d ? { id: d.supplierId, label: sup(d.supplier) } : null, 'pur.col.supplier'), branchId: select(brs.map((b) => ({ value: String(b.id), label: `${b.code} — ${name(b)}` })), d ? d.branchId : curB),
        supplierInvoiceNo: inp(d && d.supplierInvoiceNo, { dir: 'ltr', maxlength: 60 }), invoiceDate: dateIn(d ? d.invoiceDate : m.today), dueDate: dateIn(d && d.dueDate),
        currency: cb(S.currency, d ? { id: d.currencyId, label: d.currency } : null, 'pur.currency'), term: cb(S.term, cbVal(d && d.paymentTermId), 'pur.paymentTerm'), cc: cb(S.cc, cbVal(d && d.costCenterId), 'pur.costCenter'),
        directReason: inp(d && d.directReason, { maxlength: 500 }), duplicateReason: inp(d && d.duplicateReason, { maxlength: 500 }), rate: inp('', { dir: 'ltr', inputmode: 'decimal' }), rateReason: inp('', { maxlength: 300 }),
        isOpening: el('input', { type: 'checkbox' }) };
      h.isOpening.checked = !!(d && d.isOpening);
      const cols = [
        { key: 'lineKind', label: 'pur.col.lineKind', type: 'select', options: () => [...LINE_KINDS[kind], ...(kind === 'invoice' ? ['opening'] : [])].map((k) => ({ value: k, label: t('pur.line.' + k) })), default: LINE_KINDS[kind][0] },
        { key: 'receiptLineId', label: 'pur.col.receiptLine', type: 'dec' }, { key: 'itemId', label: 'pur.col.item', type: 'item' }, { key: 'description', label: 'pur.col.description', type: 'text' },
        { key: 'unitId', label: 'pur.col.unit', type: 'unit' }, { key: 'qty', label: 'pur.col.qty', type: 'dec' }, { key: 'unitPrice', label: 'pur.col.unitPrice', type: 'dec', keepZero: true },
        { key: 'amount', label: 'pur.col.amount', type: 'dec' }, { key: 'discountPct', label: 'pur.col.discountPct', type: 'dec' }, { key: 'taxCodeId', label: 'pur.col.taxCode', type: 'tax' },
        { key: 'accountId', label: 'pur.col.account', type: 'account' }, { key: 'costCenterId', label: 'pur.costCenter', type: 'cc' },
        { key: 'lcType', label: 'pur.col.lcType', type: 'select', options: () => [{ value: '', label: '—' }, ...m.lcTypes.map((x) => ({ value: x, label: t('pur.lc.' + x) }))] },
        { key: 'lcBasis', label: 'pur.col.lcBasis', type: 'select', options: () => [{ value: '', label: '—' }, ...m.lcBases.map((x) => ({ value: x, label: t('pur.basis.' + x) }))] },
        { key: 'allocTo', label: 'pur.col.allocTo', type: 'text' },
      ];
      const lines = linesEditor(cols);
      const toRow = (l) => ({ ...l, receiptLineId: l.receiptLineId && !l.returnLineId ? String(l.receiptLineId) : '', amount: ['price', 'landed_cost', 'opening'].includes(l.lineKind) ? l.gross : '',
        qty: ['item', 'service'].includes(l.lineKind) ? l.qty : '', allocTo: l.allocations ? l.allocations.map((a) => a.receiptLineId + (l.lcBasis === 'manual' ? ':' + a.amount : '')).join(',') : '',
        keep: l.returnLineId ? { returnLineId: l.returnLineId } : {} });
      if (d) d.lines.forEach((l) => lines.add(toRow(l))); else lines.add();
      const readLines = () => lines.read().map((o) => {
        const x = { ...o };
        if (x.receiptLineId) x.receiptLineId = Number.parseInt(x.receiptLineId, 10); else delete x.receiptLineId;
        if (x.returnLineId) delete x.receiptLineId;
        if (x.allocTo) { x.allocations = x.allocTo.split(/[\s,;]+/).filter(Boolean).map((s) => { const [r, a] = s.split(':'); return { receiptLineId: Number.parseInt(r, 10), ...(a ? { amount: a } : {}) }; }); }
        delete x.allocTo;
        return x;
      });
      let cur0 = d;
      const out = el('div');
      const body = () => ({ kind, isOpening: h.isOpening.checked, supplierId: v0(h.supplier), branchId: Number(h.branchId.value), supplierInvoiceNo: txt(h.supplierInvoiceNo), invoiceDate: h.invoiceDate.value,
        dueDate: h.dueDate.value || null, currencyId: v0(h.currency), paymentTermId: v0(h.term), costCenterId: v0(h.cc), directReason: txt(h.directReason), duplicateReason: txt(h.duplicateReason),
        ...(txt(h.rate) ? { rate: txt(h.rate), rateReason: txt(h.rateReason) } : {}), lines: readLines() });
      const showMatch = (x) => fill(out, x && x.matching && x.matching.lines.length ? panel('pur.matching', matchTable(x.matching)) : null, x ? panel('pur.totals', facts([['pur.col.gross', num(x.gross, AMT)], ['pur.col.discount', num(x.discount, AMT)], ['pur.col.tax', num(x.tax, AMT)], ['pur.col.total', [num(x.total, AMT), ' ', ltr(x.currency)]], ['pur.col.match', st('pur.match.', x.matchStatus)]])) : null);
      const save = async () => { const { kind: k0, ...rest } = body(); void k0; cur0 = cur0 ? await api.put(`${B}/invoices/${cur0.id}`, rest) : await api.post(`${B}/invoices`, body()); history.replaceState(null, '', '#/purInvoice?id=' + cur0.id); toast(t('common.saved')); showMatch(cur0); return cur0; };
      editorShell(root, { titleKey: d ? 'pur.editInvoice' : 'pur.new.' + kind, backHref: '#/purInvoices', intro: 'pur.help.' + kind,
        head: [field('pur.col.supplier', h.supplier.node, true), field('pur.col.branch', h.branchId, true), field('pur.supplierInvoiceNo', h.supplierInvoiceNo, kind === 'invoice'),
          field('pur.col.date', h.invoiceDate, true), field('pur.col.due', h.dueDate, false, 'pur.dueHint'), field('pur.currency', h.currency.node), field('pur.paymentTerm', h.term.node), field('pur.costCenter', h.cc.node),
          field('pur.directReason', h.directReason, false, 'pur.directInvoiceHint'), field('pur.duplicateReason', h.duplicateReason, false, 'pur.duplicateHint'),
          kind === 'invoice' && app.can('purchasing_invoices.direct') ? field('pur.openingInvoice', h.isOpening, false, 'pur.openingHint') : null,
          app.can('purchasing.override_rate') ? [field('pur.manualRate', h.rate), field('pur.rateReason', h.rateReason)] : null],
        lines, extra: [el('p', { class: 'hint', text: t('pur.linesHint') }), out],
        actions: [{ key: 'pur.saveDraft', fn: save },
          app.can('purchasing_matching.override') && kind === 'invoice' ? { key: 'pur.overrideMatch', fn: async () => { const x = await save(); reasonDialog('pur.overrideMatch', async (v) => { cur0 = await api.post(`${B}/invoices/${x.id}/override`, v); showMatch(cur0); toast(t('common.saved')); }); } } : null,
          app.can('purchasing_invoices.post') ? { key: 'pur.post', cls: 'btn primary', fn: async () => { const x = await save(); if (!(await confirm(t('pur.confirmPost')))) return; const r = await api.post(`${B}/invoices/${x.id}/post`, { idempotencyKey: ikey() }); toast(t('pur.postedOk', { number: r.number })); go('#/purInvoice?id=' + x.id); } } : null,
          cur0 ? { key: 'pur.cancelDoc', cls: 'btn danger', fn: async () => { await api.post(`${B}/invoices/${cur0.id}/cancel`, {}); go('#/purInvoices'); } } : null] });
      showMatch(d);
    },
  };
  function matchTable(mv) {
    const chk = (l, type) => { const c = l.checks.find((x) => x.type === type); return c ? el('span', { class: c.passed ? 'ok-text' : 'bad-text', dir: 'ltr', text: `${c.passed ? '✓' : '✗'} ${dec(c.difference, 4)}` }) : ''; };
    return table({ columns: [
      { label: 'pur.col.line', render: (l) => String(l.lineNo) }, { label: 'pur.col.item', render: (l) => itemText(l) },
      { label: 'pur.col.ordered', cls: 'num-col', render: (l) => (l.order ? num(l.order.qty) : '') }, { label: 'pur.col.orderPrice', cls: 'num-col', render: (l) => (l.order ? num(l.order.unitPrice, PRICE) : '') },
      { label: 'pur.col.receivedNet', cls: 'num-col', render: (l) => (l.receipt ? num(l.receipt.received) : '') }, { label: 'pur.col.returned', cls: 'num-col', render: (l) => (l.receipt ? num(l.receipt.returned) : '') },
      { label: 'pur.col.invoicedBefore', cls: 'num-col', render: (l) => (l.receipt ? num(l.receipt.invoicedBefore) : '') }, { label: 'pur.col.qty', cls: 'num-col', render: (l) => num(l.invoice.qty) },
      { label: 'pur.col.unitPrice', cls: 'num-col', render: (l) => num(l.invoice.unitPrice, PRICE) },
      { label: 'pur.check.qty', render: (l) => chk(l, 'qty') }, { label: 'pur.check.price', render: (l) => chk(l, 'price') }, { label: 'pur.check.tax', render: (l) => chk(l, 'tax') },
    ], rows: mv.lines });
  }
  function viewInvoice(root, app, d) {
    const apply = () => {
      const f = form({ submitKey: 'pur.apply', fields: [{ name: 'invoiceId', label: 'pur.col.invoiceId', type: 'number', required: true }, { name: 'amount', label: 'pur.col.amount', dir: 'ltr', required: true, value: d.outstanding }],
        async onSubmit(v) { await api.post(`${B}/invoices/${d.id}/apply`, { ...v, idempotencyKey: ikey() }); close(); go(location.hash); }, onCancel: () => close() });
      const close = modal({ title: t('pur.applyCredit'), body: f.node });
    };
    const unapply = (x) => reasonDialog('pur.unapply', async (v) => { await api.post(`${B}/settlements/${x.id}/reverse`, { ...v, idempotencyKey: ikey() }); go(location.hash); });
    fill(root, pageHead('nav.purInvoices', printBtn(app, 'purchasing_invoices.print', 'invoices', d.id), reverseBtn(app, 'purchasing_invoices.reverse', 'invoices', d),
      d.status === 'posted' && d.kind === 'credit_note' && d.outstanding !== '0' && app.can('purchasing_invoices.post') ? button('pur.applyCredit', apply, 'btn small') : null,
      d.status === 'posted' && d.kind !== 'credit_note' && d.outstanding !== '0' && app.can('purchasing_payments.create') ? button('pur.pay', () => go(`#/purPayment?supplierId=${d.supplierId}&invoiceId=${d.id}`), 'btn small primary') : null,
      el('a', { class: 'btn small', href: '#/purInvoices', text: t('pur.backToList') })),
    panel(null, facts([['pur.col.number', ltr(d.number)], ['pur.col.kind', t('pur.kind.' + d.kind)], ['common.status', st('pur.status.', d.status)], ['pur.col.supplier', sup(d.supplier)],
      ['pur.supplierInvoiceNo', ltr(d.supplierInvoiceNo)], ['pur.col.date', ltr(d.invoiceDate)], ['pur.col.due', ltr(d.dueDate)], ['pur.currency', ltr(`${d.currency} @ ${d.rate} (${t('pur.rateSource.' + d.rateSource)})`)],
      ['pur.col.total', [num(d.total, AMT), ' ', ltr(d.currency)]], ['pur.col.totalBase', [num(d.baseTotal, AMT), ' ', ltr(d.baseCurrency)]], ['pur.col.outstanding', num(d.outstanding, AMT)],
      ['pur.col.match', d.matchStatus !== 'na' ? st('pur.match.', d.matchStatus) : '—'], ['pur.overrideReason', d.overrideReason], ['pur.directReason', d.directReason], ['pur.duplicateReason', d.duplicateReason],
      ['pur.glNumber', ltr(d.glNumber)], ['pur.reversalGl', ltr(d.reversalGlNumber)], ['pur.reversalReason', d.reversalReason],
      ['pur.inventoryDoc', d.inventoryDocs.map((x) => [el('a', { href: '#/invDocument?id=' + x.id, dir: 'ltr', text: x.number }), ' '])]])),
    panel('pur.lines', table({ columns: [
      { label: 'pur.col.lineKind', render: (l) => t('pur.line.' + l.lineKind) }, { label: 'pur.col.item', render: (l) => itemText(l) },
      { label: 'pur.doc.receipt', render: (l) => (l.receipt ? el('a', { href: '#/purReceipt?id=' + l.receipt.id, dir: 'ltr', text: `${l.receipt.number}/${l.receipt.lineNo}` }) : '') },
      { label: 'pur.col.qty', cls: 'num-col', render: (l) => num(l.qty) }, { label: 'pur.col.unitPrice', cls: 'num-col', render: (l) => num(l.unitPrice, PRICE) },
      { label: 'pur.col.net', cls: 'num-col', render: (l) => num(l.net, AMT) }, { label: 'pur.col.tax', cls: 'num-col', render: (l) => num(l.tax, AMT) }, { label: 'pur.col.total', cls: 'num-col', render: (l) => num(l.total, AMT) },
      { label: 'pur.col.grni', cls: 'num-col', render: (l) => num(l.grniBase, AMT) }, { label: 'pur.col.variance', cls: 'num-col', render: (l) => num(l.varianceBase, AMT) },
    ], rows: d.lines })),
    d.lines.some((l) => l.allocations) ? panel('pur.allocations', table({ columns: [
      { label: 'pur.doc.receipt', render: (a) => ltr(`${a.receiptNumber}/${a.receiptLineNo}`) }, { label: 'pur.col.item', render: (a) => ltr(a.itemCode) }, { label: 'pur.col.basisValue', cls: 'num-col', render: (a) => num(a.basisValue) },
      { label: 'pur.col.amount', cls: 'num-col', render: (a) => num(a.amount, AMT) }, { label: 'pur.col.amountBase', cls: 'num-col', render: (a) => num(a.amountBase, AMT) },
      { label: 'pur.col.onhandBase', cls: 'num-col', render: (a) => num(a.onhandBase, AMT) }, { label: 'pur.col.consumedBase', cls: 'num-col', render: (a) => num(a.consumedBase, AMT) },
    ], rows: d.lines.flatMap((l) => l.allocations || []) })) : null,
    d.matching && d.matching.lines.length ? panel('pur.matching', matchTable(d.matching)) : null,
    d.settlements.length ? panel('pur.settlements', table({ columns: [
      { label: 'pur.col.kind', render: (x) => t('pur.set.' + x.kind) }, { label: 'pur.col.date', render: (x) => ltr(x.date) },
      { label: 'pur.col.source', render: (x) => (x.paymentId ? el('a', { href: '#/purPayment?id=' + x.paymentId, dir: 'ltr', text: x.paymentNumber }) : x.creditId ? el('a', { href: '#/purInvoice?id=' + (x.creditId === d.id ? x.invoiceId : x.creditId), dir: 'ltr', text: x.creditNumber }) : '') },
      { label: 'pur.col.amount', cls: 'num-col', render: (x) => num(x.amount, AMT) }, { label: 'pur.col.discount', cls: 'num-col', render: (x) => num(x.discount, AMT) }, { label: 'pur.col.fx', cls: 'num-col', render: (x) => num(x.fx, AMT) },
      { label: 'common.status', render: (x) => (x.reversed ? badge('pur.reversedTag', 'muted') : x.kind !== 'payment' && app.can('purchasing_payments.reverse') ? button('pur.unapply', () => unapply(x), 'btn small') : '') },
    ], rows: d.settlements })) : null,
    d.gl.length ? panel('pur.glLines', glTable(d.gl)) : null);
  }

  // ════════ سند الصرف ════════
  // ════════ [v1.3.0 A1] استرداد نقدية من المورد ════════
  TAYL.views.purRefunds = docList({ key: 'nav.purRefunds', perm: 'purchasing_refunds.view', path: 'refunds', view: 'purRefund', statusPrefix: 'pur.status.', statuses: ['draft', 'posted', 'reversed', 'cancelled'],
    newRoute: '#/purRefund', newPerm: 'purchasing_refunds.create',
    columns: [{ label: 'pur.col.date', render: (d) => ltr(d.refundDate) }, supCol, { label: 'pur.col.treasury', render: (d) => ltr(d.treasuryCode) }, { label: 'pur.col.reference', render: (d) => ltr(d.reference) },
      { label: 'pur.col.amount', cls: 'num-col', render: (d) => [num(d.amount, AMT), ' ', ltr(d.currency)] }] });
  TAYL.views.purRefund = {
    key: 'nav.purRefunds', perm: 'purchasing_refunds.view',
    async render(root, app) {
      const p = params(); const id = p.get('id');
      const d = id ? await api.get(`${B}/refunds/${id}`) : null;
      if (d && d.status !== 'draft') return viewRefund(root, app, d);
      const m = await meta();
      const preSup = p.get('supplierId');
      const METHODS = ['cash', 'transfer', 'cheque', 'deposit', 'card', 'other'];
      const h = { supplier: cb(S.supplier, d ? { id: d.supplierId, label: sup(d.supplier) } : preSup ? cbVal(Number(preSup)) : null, 'pur.col.supplier'),
        treasury: cb(S.treasury, d ? { id: d.treasuryId, label: sup(d.treasury) } : null, 'pur.col.treasury'),
        method: el('select', { 'aria-label': t('pur.refundMethod') }, METHODS.map((x) => el('option', { value: x, text: t('pur.refundMethodOpt.' + x) }))),
        pm: cb(S.method, cbVal(d && d.paymentMethodId), 'pur.paymentMethod'), date: dateIn(d ? d.refundDate : m.today), reason: inp(d && d.reason, { maxlength: 500 }),
        reference: inp(d && d.reference, { dir: 'ltr', maxlength: 60 }), chequeNo: inp(d && d.chequeNo, { dir: 'ltr', maxlength: 40 }), chequeBank: inp(d && d.chequeBank, { maxlength: 120 }),
        chequeDue: dateIn(d && d.chequeDueDate), override: inp(d && d.overrideReason, { maxlength: 500 }), notes: inp(d && d.notes, { maxlength: 1000 }) };
      h.method.value = d ? d.method : 'cash';
      const srcBox = el('div'); let srcRows = [];
      async function loadSources() {
        const sid = v0(h.supplier);
        if (!sid) { fill(srcBox); return; }
        const r = await api.get(`${B}/suppliers/${sid}/refundable`);
        const pre = new Map((d ? d.lines : []).map((l) => [`${l.paymentId}|${l.creditId}`, l.amount]));
        srcRows = r.items.map((x) => ({ x, amount: el('input', { dir: 'ltr', inputmode: 'decimal', class: 'num', 'aria-label': t('pur.col.amount'), value: pre.get(`${x.paymentId}|${x.creditId}`) || '' }) }));
        fill(srcBox, srcRows.length ? table({ columns: [{ label: 'pur.col.kind', render: (y) => t('pur.refundSource.' + y.x.kind) }, { label: 'pur.col.number', render: (y) => ltr(y.x.number) },
          { label: 'pur.col.date', render: (y) => ltr(y.x.date) }, { label: 'pur.col.currency', render: (y) => ltr(y.x.currency) },
          { label: 'pur.col.refundable', cls: 'num-col', render: (y) => num(y.x.remaining, AMT) }, { label: 'pur.col.refundAmount', render: (y) => y.amount }], rows: srcRows }) : el('p', { class: 'muted', text: t('pur.noRefundable') }));
      }
      h.supplier.input.addEventListener('change', wrap(loadSources));
      let cur0 = d;
      const body = () => ({ supplierId: v0(h.supplier), treasuryId: v0(h.treasury), refundDate: h.date.value, method: h.method.value, paymentMethodId: v0(h.pm), reason: txt(h.reason),
        reference: txt(h.reference), chequeNo: txt(h.chequeNo), chequeBank: txt(h.chequeBank), chequeDueDate: h.chequeDue.value || null, overrideReason: txt(h.override), notes: txt(h.notes),
        lines: srcRows.filter((y) => y.amount.value.trim()).map((y) => ({ paymentId: y.x.paymentId, creditId: y.x.creditId, amount: y.amount.value.trim() })) });
      const save = async () => { cur0 = cur0 ? await api.put(`${B}/refunds/${cur0.id}`, body()) : await api.post(`${B}/refunds`, body()); history.replaceState(null, '', '#/purRefund?id=' + cur0.id); toast(t('common.saved')); return cur0; };
      editorShell(root, { titleKey: d ? 'pur.editRefund' : 'pur.new.refund', backHref: '#/purRefunds', intro: 'pur.help.refund',
        head: [field('pur.col.supplier', h.supplier.node, true), field('pur.col.treasury', h.treasury.node, true, 'pur.treasuryHint'), field('pur.refundMethod', h.method, true), field('pur.paymentMethod', h.pm.node),
          field('pur.col.date', h.date, true), field('pur.refundReason', h.reason, true), field('pur.col.reference', h.reference), field('pur.chequeNo', h.chequeNo), field('pur.chequeBank', h.chequeBank),
          field('pur.chequeDue', h.chequeDue), field('pur.overrideReason', h.override), field('pur.notes', h.notes),
          el('div', { class: 'field full' }, el('button', { type: 'button', class: 'btn small', text: t('pur.loadRefundable'), on: { click: wrap(loadSources) } }))],
        lines: null, extra: panel('pur.refundSources', el('p', { class: 'hint', text: t('pur.refundSourcesHint') }), srcBox),
        actions: [{ key: 'pur.saveDraft', fn: save },
          app.can('purchasing_refunds.post') ? { key: 'pur.post', cls: 'btn primary', fn: async () => { const x = await save(); if (!(await confirm(t('pur.confirmPost')))) return; await api.post(`${B}/refunds/${x.id}/post`, { idempotencyKey: ikey() }); go('#/purRefund?id=' + x.id); } } : null,
          cur0 ? { key: 'pur.cancelDoc', cls: 'btn danger', fn: async () => { await api.post(`${B}/refunds/${cur0.id}/cancel`, {}); go('#/purRefunds'); } } : null] });
      if (d || preSup) await loadSources();
    },
  };
  function viewRefund(root, app, d) {
    fill(root, pageHead('nav.purRefunds', reverseBtn(app, 'purchasing_refunds.reverse', 'refunds', d), el('a', { class: 'btn small', href: '#/purRefunds', text: t('pur.backToList') })),
      panel(null, facts([['pur.col.number', ltr(d.number)], ['common.status', st('pur.status.', d.status)], ['pur.col.supplier', sup(d.supplier)], ['pur.col.treasury', sup(d.treasury)], ['pur.col.date', ltr(d.refundDate)],
        ['pur.refundMethod', t('pur.refundMethodOpt.' + d.method)], ['pur.col.amount', [num(d.amount, AMT), ' ', ltr(d.currency)]], ['pur.col.totalBase', [num(d.baseAmount, AMT), ' ', ltr(d.baseCurrency)]],
        ['pur.refundSourceBase', num(d.sourceBase, AMT)], ['pur.refundReason', d.reason], ['pur.col.reference', ltr(d.reference)], ['pur.chequeNo', ltr(d.chequeNo)], ['pur.reversalReason', d.reversalReason]])),
      el('p', { class: 'hint', text: t('pur.refundTreasuryNote') }),
      panel('pur.refundSources', table({ columns: [{ label: 'pur.col.number', render: (l) => ltr(l.source) }, { label: 'pur.col.amount', cls: 'num-col', render: (l) => num(l.amount, AMT) },
        { label: 'pur.refundSourceBase', cls: 'num-col', render: (l) => num(l.sourceBase, AMT) }], rows: d.lines })),
      d.gl.length ? panel('pur.glLines', glTable(d.gl)) : null);
  }

  TAYL.views.purPayment = {
    key: 'nav.purPayments', perm: 'purchasing_payments.view',
    async render(root, app) {
      const p = params(); const id = p.get('id');
      const d = id ? await api.get(`${B}/payments/${id}`) : null;
      if (d && d.status !== 'draft') return viewPayment(root, app, d);
      const m = await meta(); const brs = await branches();
      const curB = app.session.branch ? app.session.branch.id : (brs[0] && brs[0].id);
      const preSup = p.get('supplierId');
      const h = { supplier: cb(S.supplier, d ? { id: d.supplierId, label: sup(d.supplier) } : preSup ? cbVal(Number(preSup)) : null, 'pur.col.supplier'),
        branchId: select(brs.map((b) => ({ value: String(b.id), label: `${b.code} — ${name(b)}` })), d ? d.branchId : curB), treasury: cb(S.treasury, d ? { id: d.treasuryId, label: sup(d.treasury) } : null, 'pur.col.treasury'),
        method: cb(S.method, cbVal(d && d.paymentMethodId), 'pur.paymentMethod'), payDate: dateIn(d ? d.payDate : m.today), amount: inp(d && d.amount, { dir: 'ltr', inputmode: 'decimal' }),
        reference: inp(d && d.reference, { dir: 'ltr', maxlength: 60 }), advanceReason: inp(d && d.advanceReason, { maxlength: 500 }), rate: inp('', { dir: 'ltr', inputmode: 'decimal' }), rateReason: inp('', { maxlength: 300 }),
        chequeNo: inp(d && d.chequeNo, { dir: 'ltr', maxlength: 40 }), chequeBank: inp(d && d.chequeBank, { maxlength: 120 }), chequeDue: dateIn(d && d.chequeDueDate) };
      const allocBox = el('div'); let allocRows = [];
      async function loadOpen() {
        const sid = v0(h.supplier);
        if (!sid) { fill(allocBox); return; }
        const r = await api.get(`${B}/invoices?supplierId=${sid}&open=1&limit=500`);
        const pre = new Map((d ? d.allocations : []).map((a) => [a.invoiceId, a]));
        const want = Number(p.get('invoiceId'));
        allocRows = r.items.filter((x) => x.kind !== 'credit_note').map((x) => ({ x, amount: el('input', { dir: 'ltr', inputmode: 'decimal', class: 'num', 'aria-label': t('pur.col.amount'), value: pre.has(x.id) ? pre.get(x.id).amount : x.id === want ? x.outstanding : '' }),
          discount: el('input', { dir: 'ltr', inputmode: 'decimal', class: 'num', 'aria-label': t('pur.col.discount'), value: pre.has(x.id) && pre.get(x.id).discount !== '0' ? pre.get(x.id).discount : '' }) }));
        fill(allocBox, allocRows.length ? table({ columns: [{ label: 'pur.col.number', render: (y) => ltr(y.x.number) }, { label: 'pur.supplierInvoiceNo', render: (y) => ltr(y.x.supplierInvoiceNo) },
          { label: 'pur.col.due', render: (y) => ltr(y.x.dueDate) }, { label: 'pur.col.currency', render: (y) => ltr(y.x.currency) }, { label: 'pur.col.outstanding', cls: 'num-col', render: (y) => num(y.x.outstanding, AMT) },
          { label: 'pur.col.amount', render: (y) => y.amount }, { label: 'pur.col.discount', render: (y) => y.discount }], rows: allocRows }) : el('p', { class: 'muted', text: t('pur.noOpenInvoices') }));
      }
      h.supplier.input.addEventListener('change', wrap(loadOpen));
      let cur0 = d;
      const body = () => ({ supplierId: v0(h.supplier), branchId: Number(h.branchId.value), treasuryId: v0(h.treasury), paymentMethodId: v0(h.method), payDate: h.payDate.value, amount: txt(h.amount),
        reference: txt(h.reference), advanceReason: txt(h.advanceReason), ...(txt(h.rate) ? { rate: txt(h.rate), rateReason: txt(h.rateReason) } : {}),
        chequeNo: txt(h.chequeNo), chequeBank: txt(h.chequeBank), chequeDueDate: h.chequeDue.value || null,
        allocations: allocRows.filter((y) => y.amount.value.trim() || y.discount.value.trim()).map((y) => ({ invoiceId: y.x.id, amount: y.amount.value.trim() || '0', discount: y.discount.value.trim() || '0' })) });
      const save = async () => { cur0 = cur0 ? await api.put(`${B}/payments/${cur0.id}`, body()) : await api.post(`${B}/payments`, body()); history.replaceState(null, '', '#/purPayment?id=' + cur0.id); toast(t('common.saved')); return cur0; };
      editorShell(root, { titleKey: d ? 'pur.editPayment' : 'pur.new.payment', backHref: '#/purPayments', intro: 'pur.help.payment',
        head: [field('pur.col.supplier', h.supplier.node, true), field('pur.col.branch', h.branchId, true), field('pur.col.treasury', h.treasury.node, true, 'pur.treasuryHint'), field('pur.paymentMethod', h.method.node),
          field('pur.col.date', h.payDate, true), field('pur.col.amount', h.amount, true), field('pur.col.reference', h.reference, false, 'pur.referenceHint'), field('pur.advanceReason', h.advanceReason, false, 'pur.advanceHint'),
          field('pur.chequeNo', h.chequeNo, false, 'pur.chequePaymentHint'), field('pur.chequeBank', h.chequeBank), field('pur.chequeDue', h.chequeDue),
          app.can('purchasing.override_rate') ? [field('pur.manualRate', h.rate), field('pur.rateReason', h.rateReason)] : null,
          el('div', { class: 'field full' }, el('button', { type: 'button', class: 'btn small', text: t('pur.loadOpen'), on: { click: wrap(loadOpen) } }))],
        lines: null, extra: panel('pur.allocations', allocBox),
        actions: [{ key: 'pur.saveDraft', fn: save },
          app.can('purchasing_payments.post') ? { key: 'pur.post', cls: 'btn primary', fn: async () => { const x = await save(); if (!(await confirm(t('pur.confirmPost')))) return; const r = await api.post(`${B}/payments/${x.id}/post`, { idempotencyKey: ikey() }); toast(t('pur.postedOk', { number: r.number })); go('#/purPayment?id=' + x.id); } } : null,
          cur0 ? { key: 'pur.cancelDoc', cls: 'btn danger', fn: async () => { await api.post(`${B}/payments/${cur0.id}/cancel`, {}); go('#/purPayments'); } } : null] });
      if (d || preSup) await loadOpen();
    },
  };
  function viewPayment(root, app, d) {
    const applyAdv = () => {
      const f = form({ submitKey: 'pur.apply', fields: [{ name: 'invoiceId', label: 'pur.col.invoiceId', type: 'number', required: true }, { name: 'amount', label: 'pur.col.amount', dir: 'ltr', required: true, value: d.advanceRemaining }],
        async onSubmit(v) { await api.post(`${B}/payments/${d.id}/apply`, { ...v, idempotencyKey: ikey() }); close(); go(location.hash); }, onCancel: () => close() });
      const close = modal({ title: t('pur.applyAdvance'), body: f.node });
    };
    fill(root, pageHead('nav.purPayments', printBtn(app, 'purchasing_payments.print', 'payments', d.id), reverseBtn(app, 'purchasing_payments.reverse', 'payments', d),
      d.status === 'posted' && d.advanceRemaining && d.advanceRemaining !== '0' && app.can('purchasing_payments.post') ? button('pur.applyAdvance', applyAdv, 'btn small primary') : null,
      el('a', { class: 'btn small', href: '#/purPayments', text: t('pur.backToList') })),
    panel(null, facts([['pur.col.number', ltr(d.number)], ['common.status', st('pur.status.', d.status)], ['pur.col.supplier', sup(d.supplier)], ['pur.col.treasury', sup(d.treasury)], ['pur.col.date', ltr(d.payDate)],
      ['pur.col.amount', [num(d.amount, AMT), ' ', ltr(d.currency)]], ['pur.currency', ltr(`${d.currency} @ ${d.rate}`)], ['pur.col.totalBase', [num(d.baseAmount, AMT), ' ', ltr(d.baseCurrency)]],
      ['pur.col.advance', num(d.advanceAmount, AMT)], ['pur.advanceRemaining', num(d.advanceRemaining, AMT)], ['pur.advanceReason', d.advanceReason], ['pur.col.reference', ltr(d.reference)],
      ...(d.chequeNo ? [['pur.chequeNo', ltr(d.chequeNo)], ['pur.chequeBank', d.chequeBank], ['pur.chequeDue', ltr(d.chequeDueDate)], ['pur.chequeVoucher', ltr(d.voucherNumber)],
        ['pur.chequeStatus', d.cheque ? t('trs.cheque.' + d.cheque.status) : null]] : []),
      ['pur.glNumber', ltr(d.glNumber)], ['pur.reversalGl', ltr(d.reversalGlNumber)], ['pur.reversalReason', d.reversalReason]])),
    panel('pur.settlements', table({ columns: [{ label: 'pur.col.kind', render: (x) => t('pur.set.' + x.kind) }, { label: 'pur.col.date', render: (x) => ltr(x.date) },
      { label: 'pur.col.number', render: (x) => el('a', { href: '#/purInvoice?id=' + x.invoiceId, dir: 'ltr', text: x.invoiceNumber }) }, { label: 'pur.col.amount', cls: 'num-col', render: (x) => num(x.amount, AMT) },
      { label: 'pur.col.discount', cls: 'num-col', render: (x) => num(x.discount, AMT) }, { label: 'pur.col.fx', cls: 'num-col', render: (x) => num(x.fx, AMT) },
      { label: 'common.status', render: (x) => (x.reversed ? badge('pur.reversedTag', 'muted') : x.kind === 'advance' && app.can('purchasing_payments.reverse') ? button('pur.unapply', () => reasonDialog('pur.unapply', async (v) => { await api.post(`${B}/settlements/${x.id}/reverse`, { ...v, idempotencyKey: ikey() }); go(location.hash); }), 'btn small') : '') }],
    rows: d.settlements })),
    d.gl.length ? panel('pur.glLines', glTable(d.gl)) : null);
  }

  // ════════ عروض الأسعار ════════
  TAYL.views.purRfq = {
    key: 'nav.purRfqs', perm: 'purchasing_rfq.view',
    async render(root, app) {
      const id = params().get('id');
      if (!id) {
        const m = await meta(); const brs = await branches();
        const h = { branchId: select(brs.map((b) => ({ value: String(b.id), label: `${b.code} — ${name(b)}` }))), rfqDate: dateIn(m.today), respondBy: dateIn(''), deliveryTerms: inp('', { maxlength: 300 }) };
        const supBox = el('div'); const sups = [];
        const addSup = () => { const c = cb(S.supplier, null, 'pur.col.supplier'); sups.push(c); supBox.append(el('div', { class: 'field' }, c.node)); };
        addSup(); addSup();
        const lines = linesEditor([{ key: 'itemId', label: 'pur.col.item', type: 'item' }, { key: 'description', label: 'pur.col.description', type: 'text' }, { key: 'unitId', label: 'pur.col.unit', type: 'unit' }, { key: 'qty', label: 'pur.col.qty', type: 'dec', required: true }, { key: 'spec', label: 'pur.col.spec', type: 'text' }]);
        lines.add();
        editorShell(root, { titleKey: 'pur.new.rfq', backHref: '#/purRfqs', intro: 'pur.help.rfq',
          head: [field('pur.col.branch', h.branchId, true), field('pur.col.date', h.rfqDate, true), field('pur.respondBy', h.respondBy), field('pur.deliveryTerms', h.deliveryTerms),
            el('div', { class: 'field full' }, el('label', { text: t('pur.invitedSuppliers') }), supBox, el('button', { type: 'button', class: 'btn small', text: t('pur.addSupplierRow'), on: { click: addSup } }))],
          lines, actions: [{ key: 'pur.saveDraft', fn: async () => {
            const r = await api.post(`${B}/rfqs`, { branchId: Number(h.branchId.value), rfqDate: h.rfqDate.value, respondBy: h.respondBy.value || null, deliveryTerms: txt(h.deliveryTerms), supplierIds: sups.map(v0).filter(Boolean), lines: lines.read() });
            go('#/purRfq?id=' + r.id);
          } }] });
        return;
      }
      const d = await api.get(`${B}/rfqs/${id}`);
      const c = d.comparison;
      const act = (path, b = {}) => wrap(async () => { await api.post(`${B}/rfqs/${d.id}/${path}`, b); go(location.hash); });
      const quoteDialog = (q) => {
        const rows = d.lines.map((l) => { const ql = q.lines ? q.lines.find((x) => x.rfqLineId === l.id && x.quoted) : null; return { l, price: el('input', { dir: 'ltr', class: 'num', inputmode: 'decimal', 'aria-label': t('pur.col.unitPrice'), value: ql ? ql.unitPrice : '' }),
          disc: el('input', { dir: 'ltr', class: 'num', inputmode: 'decimal', 'aria-label': t('pur.col.discountPct'), value: ql && ql.discountPct !== '0' ? ql.discountPct : '' }), tax: TAYL.combobox.create({ source: S.tax, label: t('pur.col.taxCode') }),
          lead: el('input', { type: 'number', min: 0, 'aria-label': t('pur.col.leadDays'), value: ql && ql.leadDays != null ? String(ql.leadDays) : '' }) }; });
        const h = { status: select(['received', 'declined'].map((s) => ({ value: s, label: t('pur.qs.' + s) })), q.status === 'declined' ? 'declined' : 'received'), quoteRef: inp(q.quoteRef, { dir: 'ltr' }),
          quoteDate: dateIn(q.quoteDate || d.rfqDate), validUntil: dateIn(q.validUntil), currency: cb(S.currency, null, 'pur.currency'), deliveryDays: el('input', { type: 'number', min: 0, value: q.deliveryDays ?? '' }),
          deliveryTerms: inp(q.deliveryTerms), qualityNotes: inp(q.qualityNotes) };
        const alert = el('p', { class: 'form-alert', hidden: true });
        const close = modal({ title: `${t('pur.quote')} — ${q.supplierCode}`, wide: true, body: el('div', null,
          el('div', { class: 'form-grid' }, field('common.status', h.status), field('pur.quoteRef', h.quoteRef), field('pur.col.date', h.quoteDate), field('pur.validUntil', h.validUntil),
            field('pur.currency', h.currency.node, false, 'pur.quoteCurrencyHint'), field('pur.deliveryDays', h.deliveryDays), field('pur.deliveryTerms', h.deliveryTerms), field('pur.qualityNotes', h.qualityNotes)),
          table({ columns: [{ label: 'pur.col.item', render: (x) => itemText(x.l) }, { label: 'pur.col.qty', render: (x) => [num(x.l.qty), ' ', ltr(x.l.unitCode)] }, { label: 'pur.col.unitPrice', render: (x) => x.price },
            { label: 'pur.col.discountPct', render: (x) => x.disc }, { label: 'pur.col.taxCode', render: (x) => x.tax.node }, { label: 'pur.col.leadDays', render: (x) => x.lead }], rows }), alert,
          el('div', { class: 'form-actions' }, button('common.save', async () => {
            try {
              await api.put(`${B}/rfqs/${d.id}/quotes/${q.supplierId}`, { status: h.status.value, quoteRef: txt(h.quoteRef), quoteDate: h.quoteDate.value || null, validUntil: h.validUntil.value || null,
                currencyId: v0(h.currency) || undefined, deliveryDays: h.deliveryDays.value === '' ? null : Number.parseInt(h.deliveryDays.value, 10), deliveryTerms: txt(h.deliveryTerms), qualityNotes: txt(h.qualityNotes),
                lines: rows.filter((x) => x.price.value.trim()).map((x) => ({ rfqLineId: x.l.id, unitPrice: x.price.value.trim(), discountPct: x.disc.value.trim() || '0', taxCodeId: v0(x.tax), leadDays: x.lead.value === '' ? null : Number.parseInt(x.lead.value, 10) })) });
              close(); go(location.hash);
            } catch (e) { alert.hidden = false; alert.textContent = errorText(e) + detailText(e); }
          }, 'btn primary'))) });
      };
      const award = (q) => reasonDialog('pur.award', async (v) => { await api.post(`${B}/rfqs/${d.id}/award`, { quoteId: q.id, ...(v.reason ? { reason: v.reason } : {}) }); go(location.hash); });
      fill(root, pageHead('nav.purRfqs',
        d.status === 'draft' && app.can('purchasing_rfq.edit') ? button('pur.send', act('send'), 'btn small primary') : null,
        d.status === 'awarded' && !d.order && app.can('purchasing_orders.create') ? button('pur.toOrder', act('order', {}), 'btn small primary') : null,
        d.order ? el('a', { class: 'btn small', href: '#/purOrder?id=' + d.order.id, text: `${t('pur.doc.order')} ${d.order.number || ''}` }) : null,
        ['draft', 'sent'].includes(d.status) && app.can('purchasing_rfq.edit') ? button('pur.cancelDoc', () => reasonDialog('pur.cancelDoc', async (v) => { await api.post(`${B}/rfqs/${d.id}/cancel`, v); go(location.hash); }), 'btn small danger') : null,
        el('a', { class: 'btn small', href: '#/purRfqs', text: t('pur.backToList') })),
      panel(null, facts([['pur.col.number', ltr(d.number)], ['common.status', st('pur.rfq.', d.status)], ['pur.col.date', ltr(d.rfqDate)], ['pur.respondBy', ltr(d.respondBy)], ['pur.awardReason', d.awardReason], ['pur.awardedBy', d.awardedBy]])),
      panel('pur.lines', table({ columns: [{ label: 'pur.col.item', render: (l) => itemText(l) }, { label: 'pur.col.unit', render: (l) => ltr(l.unitCode) }, { label: 'pur.col.qty', cls: 'num-col', render: (l) => num(l.qty) }], rows: d.lines })),
      panel('pur.comparison', el('p', { class: 'muted', text: t('pur.comparisonHint', { cur: c.baseCurrency }) }), table({ columns: [
        { label: 'pur.col.supplier', render: (q) => [q.supplierCode, q.lowest ? [' ', badge('pur.lowest', 'ok')] : null, c.rfq.awardedQuoteId === q.id ? [' ', badge('pur.awarded', 'ok')] : null] },
        { label: 'common.status', render: (q) => t('pur.qs.' + q.status) }, { label: 'pur.col.currency', render: (q) => ltr(q.currency) },
        { label: 'pur.col.total', cls: 'num-col', render: (q) => num(q.total, AMT) }, { label: 'pur.col.costBase', cls: 'num-col', render: (q) => num(q.totalBase, AMT) },
        ...c.lines.map((l, i) => ({ label: 'pur.col.unitCostLine', labelText: `${l.itemCode || l.description}`, cls: 'num-col', render: (q) => (q.lines && q.lines[i].quoted ? [num(q.lines[i].costPerBaseUnitBase, PRICE), l.lowestQuoteId === q.id ? ' ★' : ''] : '—') })),
        { label: 'pur.deliveryDays', render: (q) => ltr(q.leadDays ?? q.deliveryDays) }, { label: 'pur.validUntil', render: (q) => [ltr(q.validUntil), q.expired ? badge('pur.expired', 'bad') : null] },
        { label: 'pur.deliveryTerms', render: (q) => q.deliveryTerms || '' }, { label: 'pur.qualityNotes', render: (q) => q.qualityNotes || '' },
        { label: 'common.actions', render: (q) => [d.status === 'sent' && app.can('purchasing_rfq.edit') ? button('pur.enterQuote', () => quoteDialog(q), 'btn small') : null,
          d.status === 'sent' && q.status === 'received' && q.complete && app.can('purchasing_rfq.award') ? button('pur.award', () => award(q), 'btn small primary') : null] },
      ], rows: c.quotes })));
    },
  };

  // ════════ من القيد إلى المستند ════════
  TAYL.views.purJournal = {
    key: 'nav.purDashboard', perm: 'purchasing.view',
    async render(root) {
      const r = await api.get(`${B}/journals/${params().get('id')}`);
      const view = { invoice: 'purInvoice', payment: 'purPayment', return: 'purReturn' }[r.kind] || 'purDashboard';
      history.replaceState(null, '', `#/${view}?id=${r.id}`);
      go(`#/${view}?id=${r.id}`);
      fill(root);
    },
  };

  // ════════ المصروفات الإضافية (عرض + إنشاء) ════════
  TAYL.views.purLandedCosts = {
    key: 'nav.purLandedCosts', perm: 'purchasing_landed_cost.view',
    async render(root, app) {
      const r = await api.get(`${B}/reports/landed-costs`);
      fill(root, pageHead('nav.purLandedCosts', app.can('purchasing_landed_cost.create') ? button('pur.new.landed', () => go('#/purInvoice?kind=invoice&lc=1'), 'btn primary') : null),
        el('p', { class: 'muted', text: t('pur.landedIntro') }), panel(null, reportTable(r)));
    },
  };

  // ════════ حسابات الموردين ════════
  TAYL.views.purAccounts = {
    key: 'nav.purAccounts', perm: 'purchasing_supplier_accounts.view',
    async render(root, app) {
      const p = params();
      const supCb = cb(S.supplier, p.get('supplierId') ? cbVal(Number(p.get('supplierId'))) : null, 'pur.col.supplier');
      const from = dateIn(''); const to = dateIn('');
      const ledger = select(['ap', 'advance'].map((x) => ({ value: x, label: t('pur.ledger.' + x) })), 'ap');
      const out = el('div');
      async function load() {
        const sid = v0(supCb);
        if (!sid) { fill(out, el('p', { class: 'muted', text: t('pur.pickSupplier') })); return; }
        const [acc, stmt] = await Promise.all([api.get(`${B}/suppliers/${sid}/account`), api.get(`${B}/reports/statement?${new URLSearchParams({ supplierId: sid, ledger: ledger.value, ...(from.value ? { from: from.value } : {}), ...(to.value ? { to: to.value } : {}) })}`)]);
        const qs = `supplierId=${sid}&ledger=${ledger.value}${from.value ? '&from=' + from.value : ''}${to.value ? '&to=' + to.value : ''}&lang=${window.I18N.lang}`;
        fill(out,
          panel('pur.balances', table({ columns: [{ label: 'pur.col.ledger', render: (b) => t('pur.ledger.' + b.ledger) }, { label: 'pur.col.currency', render: (b) => ltr(b.currency) },
            { label: 'pur.col.balanceFc', cls: 'num-col', render: (b) => num(b.balanceFc, AMT) }, { label: 'pur.col.balance', cls: 'num-col', render: (b) => num(b.balance, AMT) }], rows: acc.balances }),
          facts([['pur.exposure', [num(acc.exposure.total, AMT), ' ', ltr(acc.baseCurrency)]], ['pur.openOrdersValue', num(acc.exposure.openOrders, AMT)]])),
          panel('pur.openInvoices', table({ columns: [{ label: 'pur.col.number', render: (x) => el('a', { href: '#/purInvoice?id=' + x.id, dir: 'ltr', text: x.number }) }, { label: 'pur.col.date', render: (x) => ltr(x.invoiceDate) },
            { label: 'pur.col.due', render: (x) => ltr(x.dueDate) }, { label: 'pur.col.total', cls: 'num-col', render: (x) => num(x.total, AMT) }, { label: 'pur.col.outstanding', cls: 'num-col', render: (x) => num(x.outstanding, AMT) },
            { label: 'pur.col.currency', render: (x) => ltr(x.currency) }], rows: acc.openInvoices })),
          panel('pur.report.statement', el('div', { class: 'form-actions start' },
            app.can('purchasing_reports.print') ? button('common.print', () => TAYL.ui.printFrom(`${B}/reports/statement/print?${qs}`), 'btn small') : null,
            app.can('purchasing_reports.export') ? button('common.export', () => TAYL.ui.download(`${B}/reports/statement/export.xlsx?${qs}`, 'statement.xlsx'), 'btn small') : null), reportTable(stmt)));
      }
      for (const x of [from, to, ledger]) x.addEventListener('change', wrap(load));
      supCb.input.addEventListener('change', wrap(load));
      fill(root, pageHead('nav.purAccounts'), el('p', { class: 'muted', text: t('pur.accountsIntro') }),
        panel(null, el('div', { class: 'filters' }, supCb.node, ledger, from, to, button('pur.show', wrap(load), 'btn small primary'))), out);
      await load();
    },
  };

  // ════════ مركز التقارير ════════
  const DOC_ROUTES = { invoice: 'purInvoice', payment: 'purPayment', order: 'purOrder', requisition: 'purRequisition', return: 'purReturn', receipt: 'purReceipt' };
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
    const cols = r.columns.map((c, i) => ({ label: c.label, labelArgs: c.labelArgs, cls: ['amount', 'fc', 'price', 'qty', 'num', 'pct', 'int'].includes(c.type) ? 'num-col' : null,
      render: (row) => (i === 0 && row.doc && DOC_ROUTES[row.doc.type] ? el('a', { href: `#/${DOC_ROUTES[row.doc.type]}?id=${row.doc.id}` }, fmt(c, row[c.key])) : fmt(c, row[c.key])) }));
    const rows = [...r.rows];
    if (Object.keys(r.totals || {}).length) rows.push({ __total: true, ...Object.fromEntries(r.columns.map((c, i) => [c.key, i === 0 ? t('pur.total') : r.totals[c.key] ?? ''])) });
    return el('div', null, r.notGl ? el('p', { class: 'notice', text: t('pur.notGlNote') }) : null, r.reconciled === false ? el('p', { class: 'notice warn', text: t('pur.recon.hasDiff') }) : r.reconciled ? el('p', { class: 'notice', text: t('pur.recon.allOk') }) : null, r.otherSources ? el('p', { class: 'notice warn', text: t('pur.recon.otherNote') }) : null,
      table({ columns: cols.map((c) => ({ ...c, labelText: c.labelArgs ? t(c.label, c.labelArgs) : undefined })), rows }));
  }
  const FILTERS = {
    'open-requisitions': ['branchId', 'late'], 'open-orders': ['branchId', 'supplierId', 'itemId'], 'supplier-performance': ['branchId', 'supplierId', 'from', 'to'], 'rfq-comparison': ['rfqId'],
    'price-history': ['itemId', 'supplierId', 'from', 'to'], purchases: ['groupBy', 'branchId', 'supplierId', 'itemId', 'from', 'to'], 'receipt-status': ['branchId', 'supplierId', 'itemId'],
    variances: ['branchId', 'supplierId', 'from', 'to'], unmatched: ['branchId', 'supplierId'], aging: ['asOf', 'branchId', 'supplierId', 'detail'], due: ['state', 'branchId', 'supplierId'],
    statement: ['supplierId', 'from', 'to'], advances: ['branchId', 'supplierId'], payments: ['branchId', 'supplierId', 'treasuryId', 'from', 'to'], returns: ['branchId', 'supplierId', 'from', 'to'],
    'landed-costs': ['branchId', 'supplierId', 'itemId', 'from', 'to'], expenses: ['branchId', 'supplierId', 'costCenterId', 'from', 'to'], reconciliation: ['asOf', 'branchId'], commitments: ['branchId', 'supplierId'],
  };
  TAYL.views.purReports = {
    key: 'nav.purReports', perm: ['purchasing_reports.view', 'purchasing_supplier_accounts.view'],
    async render(root, app) {
      const m = await meta(); const brs = await branches(); const p = params();
      const reportSel = select(m.reports.map((r) => ({ value: r, label: t('pur.report.' + r) })), p.get('report') || 'open-orders', { 'aria-label': t('pur.report'), id: 'pur-report' });
      const ctl = {
        branchId: select([{ value: 'all', label: t('ledger.allBranches') }, ...brs.map((b) => ({ value: String(b.id), label: b.code }))], 'all', { 'aria-label': t('pur.col.branch') }),
        supplierId: cb(S.supplier, null, 'pur.col.supplier'), itemId: cb(S.item, null, 'pur.col.item'), costCenterId: cb(S.cc, null, 'pur.costCenter'), treasuryId: cb(S.treasury, null, 'pur.col.treasury'),
        from: dateIn(''), to: dateIn(''), asOf: dateIn(''), rfqId: el('input', { type: 'number', min: 1, 'aria-label': t('pur.rfqId') }),
        groupBy: select(['supplier', 'item', 'branch', 'month'].map((g) => ({ value: g, label: t('pur.groupBy.' + g) })), 'supplier', { 'aria-label': t('pur.groupBy.label') }),
        state: select([{ value: '', label: t('pur.due.all') }, ...['overdue', 'due_soon', 'not_due'].map((x) => ({ value: x, label: t('pur.due.' + x) }))], '', { 'aria-label': t('pur.col.state') }),
        late: el('input', { type: 'checkbox', 'aria-label': t('pur.lateOnly') }), detail: el('input', { type: 'checkbox', 'aria-label': t('pur.detail') }),
      };
      const labelOf = { from: 'pur.from', to: 'pur.to', asOf: 'pur.asOf', late: 'pur.lateOnly', detail: 'pur.detail', rfqId: 'pur.rfqId' };
      const filterBox = el('div', { class: 'filters' }); const out = el('div');
      const node = (k) => (ctl[k].node || ctl[k]);
      function drawFilters() { fill(filterBox, reportSel, FILTERS[reportSel.value].map((k) => (labelOf[k] ? el('label', { class: 'inline' }, t(labelOf[k]), ' ', node(k)) : node(k))), button('pur.show', wrap(run), 'btn small primary')); }
      function query() {
        const q = {};
        for (const k of FILTERS[reportSel.value]) {
          const c = ctl[k];
          const v = c.cb || c.node ? v0(c) : c.type === 'checkbox' ? (c.checked ? '1' : '') : c.value;
          if (v) q[k] = String(v);
        }
        return new URLSearchParams(q).toString();
      }
      async function run() {
        const r = await api.get(`${B}/reports/${reportSel.value}?${query()}`);
        const qs = query();
        fill(out, panel(null, el('div', { class: 'form-actions start' },
          app.can('purchasing_reports.print') ? button('common.print', () => TAYL.ui.printFrom(`${B}/reports/${reportSel.value}/print?${qs}&lang=${window.I18N.lang}`), 'btn small') : null,
          app.can('purchasing_reports.export') ? button('common.export', () => TAYL.ui.download(`${B}/reports/${reportSel.value}/export.xlsx?${qs}&lang=${window.I18N.lang}`, `${reportSel.value}.xlsx`), 'btn small') : null),
        reportTable(r)));
      }
      reportSel.addEventListener('change', () => { drawFilters(); fill(out); });
      drawFilters();
      fill(root, pageHead('nav.purReports'), panel(null, filterBox), out);
      if (!['rfq-comparison', 'price-history', 'statement'].includes(reportSel.value)) await run();
    },
  };

  // ════════ الإعدادات والربط المحاسبي ════════
  TAYL.views.purSettings = {
    key: 'nav.purSettings', perm: ['purchasing_settings.view', 'purchasing_accounting_settings.view', 'purchasing_settings.manage', 'purchasing_accounting_settings.manage'],
    async render(root, app) {
      const s = await api.get(`${B}/settings`);
      const canAcc = app.can('purchasing_accounting_settings.manage'); const canPol = app.can('purchasing_settings.manage');
      const accF = (k) => ({ name: k, label: 'pur.set.' + k, type: 'combobox', source: S.account, disabled: !canAcc, value: s[k] ? { id: s[k], label: (s.accounts[k.replace(/Id$/, '')] || {}).code || '#' + s[k] } : null });
      const accFields = ['apAccountId', 'advanceAccountId', 'grniAccountId', 'priceVarianceAccountId', 'fxGainAccountId', 'fxLossAccountId', 'discountAccountId'].map(accF);
      const polFields = [
        ...['requisitionApproval', 'orderApproval', 'approverMustDiffer', 'allowDirectOrders', 'allowDirectReceipts', 'allowDirectInvoices', 'allowMiscSuppliers'].map((k) => ({ name: k, label: 'pur.set.' + k, type: 'checkbox', value: s[k], disabled: !canPol })),
        ...['qtyTolerancePct', 'priceTolerancePct', 'taxToleranceAmount', 'overReceiptPct'].map((k) => ({ name: k, label: 'pur.set.' + k, dir: 'ltr', value: s[k], disabled: !canPol })),
        { name: 'duplicateInvoicePolicy', label: 'pur.set.duplicateInvoicePolicy', type: 'select', value: s.duplicateInvoicePolicy, disabled: !canPol, options: ['block', 'warn'].map((x) => ({ value: x, label: t('pur.dup.' + x) })) },
        { name: 'rateType', label: 'pur.set.rateType', type: 'select', value: s.rateType, disabled: !canPol, options: ['average', 'buy', 'sell'].map((x) => ({ value: x, label: t('currency.rateType.' + x) })) },
        { name: 'agingBuckets', label: 'pur.set.agingBuckets', dir: 'ltr', value: s.agingBuckets.join(','), disabled: !canPol, hint: 'pur.set.agingHint' },
        { name: 'dueSoonDays', label: 'pur.set.dueSoonDays', type: 'number', min: 1, value: s.dueSoonDays, disabled: !canPol },
      ];
      const f1 = form({ fields: accFields, submitKey: 'common.save', readOnly: !canAcc, async onSubmit(v) { await api.put(`${B}/settings`, v); toast(t('common.saved')); } });
      const f2 = form({ fields: polFields, submitKey: 'common.save', readOnly: !canPol, async onSubmit(v) {
        await api.put(`${B}/settings`, { ...v, agingBuckets: String(v.agingBuckets).split(/[\s,]+/).filter(Boolean).map((x) => Number.parseInt(x, 10)) }); toast(t('common.saved')); metaCache = null;
      } });
      fill(root, pageHead('nav.purSettings', app.can('purchasing_tax_codes.view') ? el('a', { class: 'btn small', href: '#/purTaxCodes', text: t('nav.purTaxCodes') }) : null),
        panel('pur.accountingSettings', el('p', { class: 'muted', text: t('pur.accountingIntro') }), f1.node), panel('pur.policies', el('p', { class: 'muted', text: t('pur.policiesIntro') }), f2.node));
    },
  };
})();
