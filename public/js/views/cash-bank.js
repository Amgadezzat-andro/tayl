'use strict';
/*
 * الخزينة والبنوك (المرحلة 8): لوحة الخزينة، دليل البنوك والحسابات (الملف التشغيلي والأرصدة المحسوبة)، سندات القبض والصرف،
 * التحويلات، الشيكات الواردة والصادرة، كشوف الحساب والتسويات البنكية، دفتر الخزينة/البنك، أرصدة السيولة، التقارير، والإعدادات.
 * كل قيمة عشرية نص من الخادم (لا Number)، وكل تحقق نهائي في الخادم؛ الأزرار تظهر حسب الحالة والصلاحية، ولا تعديل لمستند مرحّل.
 * عقد الاختيارات (الإصلاح 2): قيمة كل combobox في النماذج معرّف أولي، والاسم يُستكمل من الخادم عند إعادة الفتح.
 */
window.TAYL = window.TAYL || {};
TAYL.views = TAYL.views || {};
(() => {
  const { el, t, fill, panel, pageHead, button, badge, toast, errorText, name, modal, confirm, form, table } = TAYL.ui;
  const api = TAYL.api;
  const C = '/api/cash-bank';
  const params = () => new URLSearchParams((location.hash.split('?')[1]) || '');
  const go = (h) => { if (location.hash === h) window.dispatchEvent(new HashChangeEvent('hashchange')); else location.hash = h; };
  const ikey = () => 'ui-' + crypto.randomUUID();
  let metaCache = null;
  const meta = async () => { if (!metaCache) metaCache = await api.get(`${C}/meta`); return metaCache; };

  /** عرض نص عشري بفواصل الآلاف وتقريب نصي للعرض فقط — بلا Number. */
  function dec(s, dp = 2) {
    if (s === null || s === undefined || s === '') return '';
    if (s === '∞') return '∞';
    const neg = String(s).startsWith('-');
    let [i, f = ''] = String(neg ? String(s).slice(1) : s).split('.');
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
    i = i.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const out = f ? `${i}.${f}` : i;
    return (neg && /[1-9]/.test(out) ? '-' : '') + out;
  }
  const num = (s) => el('span', { class: 'num', dir: 'ltr', text: dec(s) });
  const ltr = (s) => el('span', { dir: 'ltr', text: s == null ? '' : String(s) });
  const wrap = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(errorText(e) + detail(e), 'bad'); } };
  const detail = (e) => {
    const d = e && e.details;
    if (!d) return '';
    const parts = [];
    if (d.available !== undefined) parts.push(`${t('trs.col.available')}: ${dec(d.available)}`);
    if (d.requested !== undefined) parts.push(`${t('trs.col.requested')}: ${dec(d.requested)}`);
    if (d.existing) parts.push(d.existing);
    if (d.unexplained !== undefined) parts.push(`${t('trs.col.unexplained')}: ${dec(d.unexplained)}`);
    if (d.rows) parts.push(d.rows.map((r) => `${r.row}: ${r.errors.map((x) => t('trs.rowErr.' + x)).join('/')}`).join(', '));
    return parts.length ? ` (${parts.join(' — ')})` : '';
  };
  const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '' && v !== null && v !== undefined));
  const select = (opts, value, attrs = {}) => { const s = el('select', attrs, opts.map((o) => el('option', { value: o.value, text: o.label }))); if (value !== undefined && value !== null) s.value = String(value); return s; };
  const src = (path, extra = 'usable=1') => TAYL.combobox.lookupSource(`${C}/${path}`, extra);
  const S = { treasury: src('ref/treasuries'), account: src('ref/accounts'), cc: src('ref/cost-centers'), method: src('ref/payment-methods'), supplier: src('ref/suppliers') };
  const cbVal = (id, label) => (id ? { id, label: label || '#' + id } : null);
  const TONE = { posted: 'ok', completed: 'ok', collected: 'ok', cleared: 'ok', matched: 'ok', approved: 'ok', draft: 'warn', submitted: 'warn', in_transit: 'warn', received: 'warn',
    under_collection: 'warn', issued: 'warn', delivered: 'warn', presented: 'warn', suggested: 'warn', pending: 'warn', open: 'warn', unmatched: 'bad', rejected: 'bad', returned: 'bad',
    reversed: 'muted', cancelled: 'muted', excluded: 'muted' };
  const st = (prefix, s) => badge(prefix + s, TONE[s] || 'muted');
  const facts = (pairs) => el('dl', { class: 'facts inv-facts' }, pairs.filter(Boolean).map(([k, v]) => el('div', null, el('dt', { text: t(k) }), el('dd', null, v == null || v === '' ? '—' : v))));
  const tcode = (x) => (x ? `${x.code} — ${name(x)}` : '');
  const docLabel = (d) => d.number || `${t('trs.status.draft')} #${d.id}`;
  const reasonDialog = (titleKey, onSubmit, extra = []) => {
    const f = form({ submitKey: titleKey, fields: [{ name: 'reason', label: 'trs.reason', type: 'textarea', required: true, full: true }, ...extra],
      async onSubmit(v) { await onSubmit(v); close(); }, onCancel: () => close() });
    const close = modal({ title: t(titleKey), body: f.node });
  };
  const glTable = (gl) => table({ columns: [
    { label: 'trs.col.account', render: (g) => el('span', null, el('code', { dir: 'ltr', text: g.accountCode }), ' ' + name({ nameAr: g.accountNameAr, nameEn: g.accountNameEn })) },
    { label: 'trs.col.role', render: (g) => t('trs.role.' + g.role) },
    { label: 'trs.col.currency', render: (g) => ltr(`${g.currency}${g.rate !== '1' ? ' @' + g.rate : ''}`) },
    { label: 'trs.col.debitFc', cls: 'num-col', render: (g) => num(g.debitFc) }, { label: 'trs.col.creditFc', cls: 'num-col', render: (g) => num(g.creditFc) },
    { label: 'trs.col.debit', cls: 'num-col', render: (g) => num(g.debit) }, { label: 'trs.col.credit', cls: 'num-col', render: (g) => num(g.credit) },
  ], rows: gl });
  /** خطأ يتطلب سببًا (تجاوز الرصيد/المرجع/الفترة) ⇒ نافذة سبب ثم إعادة المحاولة بالحقل المناسب. */
  async function withOverride(run, { reasonField = 'overrideReason' } = {}) {
    try { return await run({}); } catch (e) {
      const map = { OVERDRAFT_REASON_REQUIRED: reasonField, DUPLICATE_REFERENCE: reasonField, PERIOD_DATE_REASON_REQUIRED: 'periodReason' };
      const k = e && map[e.code];
      if (!k) throw e;
      return new Promise((resolve, reject) => reasonDialog('trs.overrideTitle.' + e.code, async (v) => { try { resolve(await run({ [k]: v.reason })); } catch (x) { reject(x); throw x; } }));
    }
  }

  // ════════ لوحة الخزينة ════════
  TAYL.views.trsDashboard = {
    key: 'nav.trsDashboard', perm: ['treasury.view', 'treasury_reports.view'],
    async render(root, app) {
      const d = await api.get(`${C}/dashboard`);
      const stat = (v, k, href) => el(href ? 'a' : 'div', { class: 'stat', href }, el('span', { class: 'stat-value', dir: 'ltr', text: v }), el('span', { class: 'stat-label', text: t(k) }));
      const chq = (dir) => d.cheques.find((c) => c.direction === dir) || { count: 0, base: '0', overdue: 0 };
      const quick = [
        app.can('treasury_receipts.create') ? button('trs.new.receipt', () => go('#/trsReceipt'), 'btn small') : null,
        app.can('treasury_payments.create') ? button('trs.new.payment', () => go('#/trsPayment'), 'btn small') : null,
        app.can('treasury_transfers.create') ? button('trs.new.transfer', () => go('#/trsTransfer'), 'btn small') : null,
        app.can('treasury_reconciliation.import') ? button('trs.importStatement', () => go('#/trsReconciliations?import=1'), 'btn small') : null,
      ].filter(Boolean);
      fill(root, pageHead('nav.trsDashboard', button('keys.button', () => TAYL.keys.help(), 'btn small')),
        panel('trs.balancesByCurrency', d.balances.length ? table({ columns: [{ label: 'trs.col.currency', render: (b) => ltr(b.currency) }, { label: 'trs.col.cashBalance', cls: 'num-col', render: (b) => num(b.cash) },
          { label: 'trs.col.bankBalance', cls: 'num-col', render: (b) => num(b.bank) }, { label: 'trs.col.baseBalance', cls: 'num-col', render: (b) => [num(b.base), ' ', ltr(d.baseCurrency)] }], rows: d.balances }) : el('p', { class: 'muted', text: t('trs.noBalances') })),
        panel('trs.kpis', el('div', { class: 'stats' },
          stat(`${chq('in').count} / ${dec(chq('in').base)}`, 'trs.kpi.cheques_in', '#/trsChequesIn'), stat(`${chq('out').count} / ${dec(chq('out').base)}`, 'trs.kpi.cheques_out', '#/trsChequesOut'),
          stat(String(d.inTransit), 'trs.kpi.in_transit', '#/trsTransfers?status=in_transit'), stat(String(d.pendingPayments), 'trs.kpi.pending_payments', '#/trsPayments?status=submitted'),
          stat(String(d.openReconciliations), 'trs.kpi.open_recons', '#/trsReconciliations'), stat(String(d.unmatchedLines), 'trs.kpi.unmatched_lines', '#/trsReports?report=unmatched'))),
        d.alerts.length ? panel('trs.alerts', el('ul', { class: 'alerts' }, d.alerts.map((a) => el('li', { class: 'notice warn' }, t('trs.alert.' + a.code), a.treasury ? [' — ', ltr(a.treasury)] : null)))) : null,
        quick.length ? panel('trs.quick', el('div', { class: 'form-actions start' }, quick)) : null);
    },
  };

  // ════════ دليل البنوك والحسابات (الملف التشغيلي + الأرصدة المحسوبة) ════════
  TAYL.views.trsBanks = {
    key: 'nav.trsBanks', perm: 'treasury.view',
    async render(root, app) {
      const kind = select([{ value: '', label: t('trs.allKinds') }, { value: 'bank', label: t('trs.kind.bank') }, { value: 'cash', label: t('trs.kind.cash') }], params().has('kind') ? params().get('kind') : 'bank', { 'aria-label': t('trs.col.kind') });
      const holder = el('div');
      async function load() {
        const r = await api.get(`${C}/profiles`);
        const rows = r.items.filter((x) => !kind.value || x.kind === kind.value);
        fill(holder, table({ columns: [
          { label: 'trs.col.treasury', render: (x) => ltr(x.code) }, { label: 'trs.col.kind', render: (x) => t('trs.kind.' + x.kind) },
          { label: 'trs.col.custodian', render: (x) => (x.custodian ? x.custodian.username : '') }, { label: 'trs.col.swift', render: (x) => ltr(x.swift) },
          { label: 'trs.col.bookBalance', cls: 'num-col', render: (x) => num(x.bookBalance) }, { label: 'trs.col.glBalance', cls: 'num-col', render: (x) => num(x.glBalance) },
          { label: 'trs.col.available', cls: 'num-col', render: (x) => (x.available == null ? '∞' : num(x.available)) },
          { label: 'trs.col.overdraftLimit', cls: 'num-col', render: (x) => (x.allowOverdraft ? (x.overdraftLimit == null ? '∞' : num(x.overdraftLimit)) : '—') },
          { label: 'trs.col.lastReconciled', render: (x) => ltr(x.lastReconciled) },
          { label: 'common.actions', render: (x) => [
            el('a', { class: 'btn small', href: `#/${x.kind === 'bank' ? 'trsBankBook' : 'trsCashBook'}?treasuryId=${x.treasuryId}`, text: t('trs.book') }),
            app.can('treasury.update') ? button('common.edit', () => editProfile(x, load), 'btn small') : null] },
        ], rows }));
      }
      kind.addEventListener('change', wrap(load));
      fill(root, pageHead('nav.trsBanks', app.can('treasury.view') ? el('a', { class: 'btn small', href: '#/treasury', text: t('trs.manageDefinitions') }) : null),
        el('p', { class: 'muted', text: t('trs.help.directory') }), panel(null, el('div', { class: 'filters' }, kind), holder));
      await load();
    },
  };
  async function editProfile(x, done) {
    const users = await api.get(`${C}/ref/users`).catch(() => []);
    const f = form({ submitKey: 'common.save', fields: [
      { name: 'custodianUserId', label: 'trs.col.custodian', type: 'select', numeric: true, value: x.custodianUserId ?? '', options: [{ value: '', label: '—' }, ...users.map((u) => ({ value: String(u.id), label: u.username }))] },
      ...(x.kind === 'bank' ? [{ name: 'bankBranch', label: 'trs.bankBranch', value: x.bankBranch }, { name: 'accountHolder', label: 'trs.accountHolder', value: x.accountHolder },
        { name: 'swift', label: 'trs.col.swift', dir: 'ltr', value: x.swift && !x.swift.startsWith('••') ? x.swift : '', hint: 'trs.swiftHint' }] : []),
      { name: 'allowOverdraft', label: 'trs.allowOverdraft', type: 'checkbox', value: x.allowOverdraft },
      { name: 'overdraftLimit', label: 'trs.col.overdraftLimit', dir: 'ltr', value: x.overdraftLimit || '', hint: 'trs.overdraftHint', showIf: (v) => v.allowOverdraft },
      { name: 'notes', label: 'trs.notes', type: 'textarea', value: x.notes },
    ], async onSubmit(v) { const b = { ...v }; if (b.swift === '') delete b.swift; if (b.custodianUserId === null) b.custodianUserId = null; await api.put(`${C}/profiles/${x.treasuryId}`, b); close(); toast(t('common.saved')); await done(); }, onCancel: () => close() });
    const close = modal({ title: `${t('trs.profile')} — ${x.code}`, body: f.node });
  }

  // ════════ السندات ════════
  const METHODS = ['cash', 'transfer', 'cheque', 'deposit', 'card', 'other'];
  function voucherList(kind) {
    const res = kind === 'receipt' ? 'treasury_receipts' : 'treasury_payments';
    const view = kind === 'receipt' ? 'trsReceipt' : 'trsPayment';
    return {
      key: kind === 'receipt' ? 'nav.trsReceipts' : 'nav.trsPayments', perm: res + '.view',
      async render(root, app) {
        const p = params();
        const f = {
          q: el('input', { type: 'search', id: 'page-search', placeholder: t('trs.searchDocs'), 'aria-label': t('common.search') }),
          status: select([{ value: '', label: t('common.allStatuses') }, ...['draft', ...(kind === 'payment' ? ['submitted', 'approved'] : []), 'posted', 'reversed', 'cancelled'].map((s) => ({ value: s, label: t('trs.status.' + s) }))], p.get('status') || '', { 'aria-label': t('common.status') }),
          method: select([{ value: '', label: t('trs.allMethods') }, ...METHODS.map((m) => ({ value: m, label: t('trs.method.' + m) }))], '', { 'aria-label': t('trs.col.method') }),
          from: el('input', { type: 'date', 'aria-label': t('trs.from') }), to: el('input', { type: 'date', 'aria-label': t('trs.to') }),
        };
        const holder = el('div'); let offset = 0;
        async function load() {
          const q = clean({ q: f.q.value, status: f.status.value, method: f.method.value, from: f.from.value, to: f.to.value, offset: String(offset), limit: '100' });
          const r = await api.get(`${C}/${kind}s?${new URLSearchParams(q)}`);
          fill(holder, table({ columns: [{ label: 'trs.col.number', render: (d) => el('a', { href: `#/${view}?id=${d.id}`, dir: 'ltr', text: docLabel(d) }) },
            { label: 'trs.col.date', render: (d) => ltr(d.voucherDate) }, { label: 'trs.col.treasury', render: (d) => ltr(d.treasuryCode) }, { label: 'trs.col.party', render: (d) => d.partyName || '' },
            { label: 'trs.col.purpose', render: (d) => [d.purpose, d.isOpening ? [' ', badge('trs.opening', '')] : null] }, { label: 'trs.col.method', render: (d) => t('trs.method.' + d.method) },
            { label: 'trs.col.reference', render: (d) => ltr(d.reference) }, { label: 'trs.col.amount', cls: 'num-col', render: (d) => [num(d.amount), ' ', ltr(d.currency)] },
            { label: 'common.status', render: (d) => st('trs.status.', d.status) }], rows: r.items }),
          el('div', { class: 'form-actions start' }, el('span', { class: 'muted', text: t('master.count', { n: r.total }) }),
            offset > 0 ? button('trs.prev', wrap(async () => { offset = Math.max(0, offset - 100); await load(); }), 'btn small') : null,
            offset + 100 < r.total ? button('trs.next', wrap(async () => { offset += 100; await load(); }), 'btn small') : null));
        }
        for (const k of ['status', 'method', 'from', 'to']) f[k].addEventListener('change', wrap(async () => { offset = 0; await load(); }));
        f.q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); offset = 0; wrap(load)(); } });
        const canNew = app.can(res + '.create');
        TAYL.keys.setPage([canNew ? { combo: 'Ctrl+N', alt: 'Alt+N', labelKey: 'keys.new', run: () => go('#/' + view) } : null, { combo: 'Ctrl+F', labelKey: 'keys.search', run: () => f.q.focus() }]);
        fill(root, pageHead(kind === 'receipt' ? 'nav.trsReceipts' : 'nav.trsPayments', canNew ? button('trs.new.' + kind, () => go('#/' + view), 'btn primary') : null, button('keys.button', () => TAYL.keys.help(), 'btn small')),
          panel(null, el('div', { class: 'filters' }, f.q, f.status, f.method, f.from, f.to), holder));
        await load();
      },
    };
  }
  TAYL.views.trsReceipts = voucherList('receipt');
  TAYL.views.trsPayments = voucherList('payment');

  function voucherEditor(kind) {
    const res = kind === 'receipt' ? 'treasury_receipts' : 'treasury_payments';
    const listRoute = kind === 'receipt' ? '#/trsReceipts' : '#/trsPayments';
    const self = kind === 'receipt' ? 'trsReceipt' : 'trsPayment';
    return {
      key: kind === 'receipt' ? 'nav.trsReceipts' : 'nav.trsPayments', perm: res + '.view',
      async render(root, app) {
        const id = params().get('id');
        const d = id ? await api.get(`${C}/${kind}s/${id}`) : null;
        if (d && !['draft', 'submitted', 'approved'].includes(d.status)) return viewVoucher(root, app, kind, d);
        const m = await meta();
        let cur = d;
        const editable = !d || d.status === 'draft' || d.status === 'submitted';
        const f = form({ submitKey: 'trs.saveDraft', readOnly: !app.can(res + '.create') || !editable, fields: [
          { name: 'treasuryId', label: 'trs.col.treasury', type: 'combobox', source: S.treasury, required: true, value: d ? cbVal(d.treasuryId, tcode(d.treasury)) : null },
          { name: 'voucherDate', label: 'trs.col.date', type: 'date', required: true, value: d ? d.voucherDate : m.today },
          { name: 'method', label: 'trs.col.method', type: 'select', required: true, value: d ? d.method : 'cash', options: METHODS.map((x) => ({ value: x, label: t('trs.method.' + x) })) },
          { name: 'amount', label: 'trs.col.amount', dir: 'ltr', inputmode: 'decimal', required: true, value: d ? d.amount : '' },
          { name: 'partyType', label: 'trs.partyType', type: 'select', value: d ? d.partyType : 'other', options: m.parties.map((x) => ({ value: x, label: t('trs.party.' + x) })) },
          { name: 'partyName', label: 'trs.col.party', value: d ? d.partyName : '' },
          { name: 'purpose', label: 'trs.col.purpose', required: true, value: d ? d.purpose : '', full: true },
          ...(kind === 'receipt' ? [{ name: 'unallocated', label: 'trs.unallocated', type: 'checkbox', value: d ? d.unallocated : false, hint: 'trs.unallocatedHint' }] : []),
          { name: 'counterAccountId', label: 'trs.counterAccount', type: 'combobox', source: S.account, value: d ? cbVal(d.counterAccountId, d.counterAccount && d.counterAccount.code) : null, showIf: (v) => !v.unallocated, hint: 'trs.counterHint' },
          { name: 'costCenterId', label: 'trs.costCenter', type: 'combobox', source: S.cc, value: d ? cbVal(d.costCenterId) : null },
          { name: 'paymentMethodId', label: 'trs.paymentMethod', type: 'combobox', source: S.method, value: d ? cbVal(d.paymentMethodId) : null },
          { name: 'reference', label: 'trs.col.reference', dir: 'ltr', value: d ? d.reference : '', hint: 'trs.referenceHint' },
          { name: 'chequeNo', label: 'trs.col.chequeNo', dir: 'ltr', value: d ? d.chequeNo : '', showIf: (v) => v.method === 'cheque' },
          { name: 'chequeBank', label: 'trs.col.bank', value: d ? d.chequeBank : '', showIf: (v) => v.method === 'cheque' },
          { name: 'chequeDueDate', label: 'trs.col.dueDate', type: 'date', value: d ? d.chequeDueDate : '', showIf: (v) => v.method === 'cheque' },
          ...(kind === 'receipt' && app.can('treasury_receipts.opening') ? [{ name: 'isOpening', label: 'trs.openingVoucher', type: 'checkbox', value: d ? d.isOpening : false, hint: 'trs.openingHint' }] : []),
          ...(app.can('treasury.override_rate') ? [{ name: 'rate', label: 'trs.manualRate', dir: 'ltr', value: '' }, { name: 'rateReason', label: 'trs.rateReason', value: '' }] : []),
          { name: 'overrideReason', label: 'trs.overrideReason', value: d ? d.overrideReason : '', hint: 'trs.overrideHint' },
          { name: 'notes', label: 'trs.notes', type: 'textarea', value: d ? d.notes : '' },
        ], async onSubmit(v) { await save(v); } });
        async function save(v = f.values()) {
          const b = clean(v);
          if (!b.unallocated) b.unallocated = false;
          cur = cur ? await api.put(`${C}/${kind}s/${cur.id}`, b) : await api.post(`${C}/${kind}s`, b);
          history.replaceState(null, '', `#/${self}?id=${cur.id}`); toast(t('common.saved'));
          return cur;
        }
        const act = (key, fn, cls = 'btn small') => button(key, wrap(fn), cls);
        const actions = [
          cur && cur.status === 'draft' && kind === 'payment' && app.can('treasury_payments.submit') ? act('trs.submit', async () => { await save(); await api.post(`${C}/payments/${cur.id}/submit`, {}); go(`#/${self}?id=${cur.id}`); }) : null,
          cur && cur.status === 'submitted' && app.can('treasury_payments.approve') ? act('trs.approve', async () => { await api.post(`${C}/payments/${cur.id}/approve`, {}); go(`#/${self}?id=${cur.id}`); }) : null,
          app.can(res + '.post') ? act('trs.post', async () => {
            const x = cur && cur.status === 'approved' ? cur : await save();
            if (!(await confirm(t('trs.confirmPost')))) return;
            const r = await withOverride(async (extra) => {
              if (extra.overrideReason) await api.put(`${C}/${kind}s/${x.id}`, { overrideReason: extra.overrideReason });
              return api.post(`${C}/${kind}s/${x.id}/post`, { idempotencyKey: ikey(), ...(extra.periodReason ? { periodReason: extra.periodReason } : {}) });
            });
            toast(t('trs.postedOk', { number: r.number })); go(`#/${self}?id=${x.id}`);
          }, 'btn primary') : null,
          cur && app.can(res + '.create') ? act('trs.cancelDoc', async () => { if (!(await confirm(t('trs.confirmCancel')))) return; await api.post(`${C}/${kind}s/${cur.id}/cancel`, {}); go(listRoute); }, 'btn danger') : null,
        ].filter(Boolean);
        fill(root, pageHead(d ? (kind === 'receipt' ? 'trs.editReceipt' : 'trs.editPayment') : 'trs.new.' + kind, el('a', { class: 'btn small', href: listRoute, text: t('trs.backToList') })),
          el('p', { class: 'muted', text: t('trs.help.' + kind) }),
          d ? panel(null, facts([['common.status', st('trs.status.', d.status)], ['trs.createdBy', d.createdBy], ['trs.approvedBy', d.approvedBy]])) : null,
          panel(null, f.node, el('div', { class: 'form-actions start' }, actions)));
        TAYL.keys.setPage([{ combo: 'Ctrl+S', labelKey: 'keys.save', run: wrap(() => save()) }]);
      },
    };
  }
  TAYL.views.trsReceipt = voucherEditor('receipt');
  TAYL.views.trsPayment = voucherEditor('payment');
  function viewVoucher(root, app, kind, d) {
    const res = kind === 'receipt' ? 'treasury_receipts' : 'treasury_payments';
    const reverse = d.status === 'posted' && app.can(res + '.reverse') ? button('trs.reverse', () => reasonDialog('trs.reverse', async (v) => {
      await withOverride((extra) => api.post(`${C}/${kind}s/${d.id}/reverse`, { ...v, ...extra, idempotencyKey: ikey() }));
      toast(t('trs.reversedOk')); go(location.hash);
    }, [{ name: 'date', label: 'trs.reversalDate', type: 'date' }]), 'btn small danger') : null;
    fill(root, pageHead(kind === 'receipt' ? 'nav.trsReceipts' : 'nav.trsPayments',
      app.can(res + '.print') ? button('common.print', () => TAYL.ui.printFrom(`${C}/${kind}s/${d.id}/print?lang=${window.I18N.lang}`), 'btn small') : null, reverse,
      el('a', { class: 'btn small', href: kind === 'receipt' ? '#/trsReceipts' : '#/trsPayments', text: t('trs.backToList') })),
    panel(null, facts([['trs.col.number', ltr(d.number)], ['common.status', st('trs.status.', d.status)], ['trs.col.treasury', tcode(d.treasury)], ['trs.col.date', ltr(d.voucherDate)],
      ['trs.col.party', d.partyName], ['trs.col.purpose', d.purpose], ['trs.col.method', t('trs.method.' + d.method)], ['trs.col.reference', ltr(d.reference)],
      ['trs.col.amount', [num(d.amount), ' ', ltr(d.currency)]], ['trs.col.rate', ltr(d.rate)], ['trs.col.baseAmount', [num(d.baseAmount), ' ', ltr(d.baseCurrency)]],
      ['trs.counterAccount', d.counterAccount ? `${d.counterAccount.code} — ${name(d.counterAccount)}` : (d.unallocated ? t('trs.unallocated') : '')],
      d.cheque ? ['trs.col.chequeNo', [ltr(d.cheque.chequeNo), ' ', st('trs.cheque.', d.cheque.status)]] : null,
      ['trs.col.glNumber', ltr(d.glNumber)], ['trs.reversalGl', ltr(d.reversalGlNumber)], ['trs.reversalReason', d.reversalReason], ['trs.postedBy', d.postedBy]])),
    d.gl.length ? panel('trs.glLines', glTable(d.gl)) : null);
  }

  // ════════ التحويلات ════════
  TAYL.views.trsTransfers = {
    key: 'nav.trsTransfers', perm: 'treasury_transfers.view',
    async render(root, app) {
      const status = select([{ value: '', label: t('common.allStatuses') }, ...['draft', 'approved', 'in_transit', 'completed', 'cancelled', 'reversed'].map((s) => ({ value: s, label: t('trs.status.' + s) }))], params().get('status') || '', { 'aria-label': t('common.status') });
      const holder = el('div');
      async function load() {
        const r = await api.get(`${C}/transfers?${new URLSearchParams(clean({ status: status.value }))}`);
        fill(holder, table({ columns: [{ label: 'trs.col.number', render: (x) => el('a', { href: `#/trsTransfer?id=${x.id}`, dir: 'ltr', text: docLabel(x) }) }, { label: 'trs.col.date', render: (x) => ltr(x.transferDate) },
          { label: 'trs.col.fromTreasury', render: (x) => ltr(x.fromCode) }, { label: 'trs.col.toTreasury', render: (x) => ltr(x.toCode) }, { label: 'trs.col.amount', cls: 'num-col', render: (x) => num(x.amount) },
          { label: 'trs.col.toAmount', cls: 'num-col', render: (x) => num(x.toAmount) }, { label: 'common.status', render: (x) => st('trs.status.', x.status) }], rows: r.items }));
      }
      status.addEventListener('change', wrap(load));
      fill(root, pageHead('nav.trsTransfers', app.can('treasury_transfers.create') ? button('trs.new.transfer', () => go('#/trsTransfer'), 'btn primary') : null),
        el('p', { class: 'muted', text: t('trs.help.transfer') }), panel(null, el('div', { class: 'filters' }, status), holder));
      await load();
    },
  };
  TAYL.views.trsTransfer = {
    key: 'nav.trsTransfers', perm: 'treasury_transfers.view',
    async render(root, app) {
      const id = params().get('id');
      const d = id ? await api.get(`${C}/transfers/${id}`) : null;
      const m = await meta();
      const act = (key, fn, cls = 'btn small') => button(key, wrap(fn), cls);
      const reload = () => go(`#/trsTransfer?id=${d.id}`);
      if (d && d.status !== 'draft') {
        fill(root, pageHead('nav.trsTransfers',
          d.status === 'approved' && app.can('treasury_transfers.post') ? act('trs.post', async () => { if (!(await confirm(t('trs.confirmPost')))) return; await withOverride(async (extra) => { if (extra.overrideReason) await api.put(`${C}/transfers/${d.id}`, { overrideReason: extra.overrideReason }); return api.post(`${C}/transfers/${d.id}/post`, { idempotencyKey: ikey(), ...extra }); }); reload(); }, 'btn primary') : null,
          d.status === 'in_transit' && app.can('treasury_transfers.receive') ? act('trs.receive', async () => { await withOverride((extra) => api.post(`${C}/transfers/${d.id}/receive`, { idempotencyKey: ikey(), ...extra })); reload(); }, 'btn primary') : null,
          d.status === 'approved' && app.can('treasury_transfers.cancel') ? act('trs.cancelDoc', async () => { await api.post(`${C}/transfers/${d.id}/cancel`, {}); reload(); }, 'btn danger') : null,
          ['in_transit', 'completed'].includes(d.status) && app.can('treasury_transfers.reverse') ? button('trs.reverse', () => reasonDialog('trs.reverse', async (v) => { await withOverride((extra) => api.post(`${C}/transfers/${d.id}/reverse`, { ...v, ...extra, idempotencyKey: ikey() })); reload(); }), 'btn small danger') : null,
          el('a', { class: 'btn small', href: '#/trsTransfers', text: t('trs.backToList') })),
        panel(null, facts([['trs.col.number', ltr(d.number)], ['common.status', st('trs.status.', d.status)], ['trs.col.fromTreasury', tcode(d.from)], ['trs.col.toTreasury', tcode(d.to)],
          ['trs.col.date', ltr(d.transferDate)], ['trs.valueDate', ltr(d.valueDate)], ['trs.col.amount', num(d.amount)], ['trs.col.toAmount', num(d.toAmount)], ['trs.col.fee', num(d.feeAmount)],
          ['trs.inTransit', t(d.inTransit ? 'common.yes' : 'common.no')], ['trs.receivedDate', ltr(d.receivedDate)], ['trs.col.reference', ltr(d.reference)],
          ['trs.col.glNumber', ltr((d.glNumbers || []).join(' / '))], ['trs.reversalReason', d.reversalReason]])),
        (d.gl || []).length ? panel('trs.glLines', glTable(d.gl)) : null);
        return;
      }
      let cur = d;
      const f = form({ submitKey: 'trs.saveDraft', readOnly: !app.can('treasury_transfers.create'), fields: [
        { name: 'fromTreasuryId', label: 'trs.col.fromTreasury', type: 'combobox', source: S.treasury, required: true, value: d ? cbVal(d.fromTreasuryId, tcode(d.from)) : null },
        { name: 'toTreasuryId', label: 'trs.col.toTreasury', type: 'combobox', source: S.treasury, required: true, value: d ? cbVal(d.toTreasuryId, tcode(d.to)) : null },
        { name: 'transferDate', label: 'trs.col.date', type: 'date', required: true, value: d ? d.transferDate : m.today },
        { name: 'valueDate', label: 'trs.valueDate', type: 'date', value: d ? d.valueDate : '' },
        { name: 'amount', label: 'trs.col.amount', dir: 'ltr', inputmode: 'decimal', required: true, value: d ? d.amount : '' },
        { name: 'toAmount', label: 'trs.col.toAmount', dir: 'ltr', inputmode: 'decimal', value: d && d.toAmount !== d.amount ? d.toAmount : '', hint: 'trs.toAmountHint' },
        { name: 'feeAmount', label: 'trs.col.fee', dir: 'ltr', inputmode: 'decimal', value: d && d.feeAmount !== '0' ? d.feeAmount : '' },
        { name: 'inTransit', label: 'trs.inTransit', type: 'checkbox', value: d ? d.inTransit : m.settings.transfersInTransit, hint: 'trs.inTransitHint' },
        { name: 'reference', label: 'trs.col.reference', dir: 'ltr', value: d ? d.reference : '' },
        { name: 'overrideReason', label: 'trs.overrideReason', value: d ? d.overrideReason : '', hint: 'trs.overrideHint' },
        { name: 'notes', label: 'trs.notes', type: 'textarea', value: d ? d.notes : '' },
      ], async onSubmit(v) { await save(v); } });
      async function save(v = f.values()) { const b = clean(v); b.inTransit = !!v.inTransit; cur = cur ? await api.put(`${C}/transfers/${cur.id}`, b) : await api.post(`${C}/transfers`, b); history.replaceState(null, '', '#/trsTransfer?id=' + cur.id); toast(t('common.saved')); return cur; }
      fill(root, pageHead(d ? 'trs.editTransfer' : 'trs.new.transfer', el('a', { class: 'btn small', href: '#/trsTransfers', text: t('trs.backToList') })), el('p', { class: 'muted', text: t('trs.help.transfer') }),
        panel(null, f.node, el('div', { class: 'form-actions start' },
          app.can('treasury_transfers.approve') ? act('trs.approve', async () => { const x = await save(); await api.post(`${C}/transfers/${x.id}/approve`, {}); go('#/trsTransfer?id=' + x.id); }, 'btn primary') : null,
          cur && app.can('treasury_transfers.cancel') ? act('trs.cancelDoc', async () => { await api.post(`${C}/transfers/${cur.id}/cancel`, {}); go('#/trsTransfers'); }, 'btn danger') : null)));
    },
  };

  // ════════ الشيكات ════════
  function chequeList(direction) {
    return {
      key: direction === 'in' ? 'nav.trsChequesIn' : 'nav.trsChequesOut', perm: 'treasury_cheques.view',
      async render(root, app) {
        const m = await meta();
        const status = select([{ value: '', label: t('common.allStatuses') }, ...(direction === 'in' ? ['received', 'under_collection', 'collected', 'rejected', 'returned'] : ['issued', 'delivered', 'presented', 'cleared', 'cancelled'])
          .map((s) => ({ value: s, label: t('trs.cheque.' + s) }))], '', { 'aria-label': t('common.status') });
        const q = el('input', { type: 'search', placeholder: t('trs.searchCheques'), 'aria-label': t('common.search') });
        const holder = el('div');
        const PERM = { deposit: 'collect', collect: 'collect', reject: 'reject', return: 'reject', deliver: 'clear', present: 'clear', clear: 'clear', cancel: 'cancel' };
        const NEEDS_REASON = ['reject', 'return', 'cancel'];
        const FROM = { deposit: ['received'], collect: ['received', 'under_collection'], reject: ['received', 'under_collection'], return: ['collected'], deliver: ['issued'], present: ['issued', 'delivered'], clear: ['issued', 'delivered', 'presented'], cancel: ['issued', 'delivered', 'presented'] };
        async function run(c, action) {
          const done = () => { toast(t('trs.chequeDone.' + action)); return app.refresh ? app.refresh() : load(); };
          const dateField = { name: 'date', label: 'trs.col.date', type: 'date', value: m.today };
          if (NEEDS_REASON.includes(action)) return reasonDialog('trs.chq.' + action, async (v) => { await withOverride((x) => api.post(`${C}/cheques/${c.id}/${action}`, { ...v, ...x, idempotencyKey: ikey() })); await done(); }, [dateField]);
          const f = form({ submitKey: 'trs.chq.' + action, fields: [dateField], async onSubmit(v) { await withOverride((x) => api.post(`${C}/cheques/${c.id}/${action}`, { ...v, ...x, idempotencyKey: ikey() })); close(); await done(); }, onCancel: () => close() });
          const close = modal({ title: `${t('trs.chq.' + action)} — ${c.chequeNo}`, body: f.node });
        }
        async function load() {
          const r = await api.get(`${C}/cheques?${new URLSearchParams(clean({ direction, status: status.value, q: q.value }))}`);
          fill(holder, table({ columns: [{ label: 'trs.col.chequeNo', render: (c) => ltr(c.chequeNo) }, { label: 'trs.col.voucher', render: (c) => el('a', { href: `#/${direction === 'in' ? 'trsReceipt' : 'trsPayment'}?id=${c.voucherId}`, dir: 'ltr', text: c.voucherNumber }) },
            { label: 'trs.col.party', render: (c) => c.partyName || '' }, { label: 'trs.col.bank', render: (c) => c.bankName || '' }, { label: 'trs.col.treasury', render: (c) => ltr(c.treasuryCode) },
            { label: 'trs.col.dueDate', render: (c) => [ltr(c.dueDate), c.overdue ? [' ', badge('trs.overdue', 'bad')] : null] }, { label: 'trs.col.amount', cls: 'num-col', render: (c) => [num(c.amount), ' ', ltr(c.currency)] },
            { label: 'common.status', render: (c) => st('trs.cheque.', c.status) },
            { label: 'common.actions', render: (c) => (m.chequeActions[direction] || []).filter((a) => FROM[a].includes(c.status) && app.can('treasury_cheques.' + PERM[a])).map((a) => button('trs.chq.' + a, wrap(() => run(c, a)), NEEDS_REASON.includes(a) ? 'btn small danger' : 'btn small')) }],
          rows: r.items }));
        }
        status.addEventListener('change', wrap(load));
        q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); wrap(load)(); } });
        fill(root, pageHead(direction === 'in' ? 'nav.trsChequesIn' : 'nav.trsChequesOut'), el('p', { class: 'muted', text: t(direction === 'in' ? 'trs.help.chequesin' : 'trs.help.chequesout') }), panel(null, el('div', { class: 'filters' }, q, status), holder));
        await load();
      },
    };
  }
  TAYL.views.trsChequesIn = chequeList('in');
  TAYL.views.trsChequesOut = chequeList('out');

  // ════════ كشوف الحساب والتسويات ════════
  TAYL.views.trsReconciliations = {
    key: 'nav.trsReconciliations', perm: 'treasury_reconciliation.view',
    async render(root, app) {
      const m = await meta();
      const holder = el('div');
      async function load() {
        const r = await api.get(`${C}/reconciliations`);
        fill(holder, table({ columns: [{ label: 'trs.col.asOf', render: (x) => el('a', { href: `#/trsReconciliation?id=${x.id}`, dir: 'ltr', text: x.asOf }) }, { label: 'trs.col.treasury', render: (x) => ltr(x.treasuryCode) },
          { label: 'trs.col.statementBalance', cls: 'num-col', render: (x) => num(x.statementBalance) }, { label: 'common.status', render: (x) => st('trs.recon.', x.status) }, { label: 'trs.col.approvedAt', render: (x) => ltr(x.approvedAt ? x.approvedAt.slice(0, 16).replace('T', ' ') : '') }], rows: r.items }));
      }
      function importDialog() {
        let pv = null;
        const out = el('div');
        const fileIn = el('input', { type: 'file', accept: '.csv,.xlsx', 'aria-label': t('trs.statementFile') });
        const f = form({ submitKey: 'trs.importStatement', fields: [
          { name: 'treasuryId', label: 'trs.col.treasury', type: 'combobox', source: TAYL.combobox.lookupSource(`${C}/ref/treasuries`, 'usable=1&kind=bank'), required: true },
          { name: 'file', label: 'trs.statementFile', type: 'custom', render: () => ({ node: fileIn, value: () => null }) },
          { name: 'dateFormat', label: 'trs.dateFormat', type: 'select', value: 'YYYY-MM-DD', options: ['YYYY-MM-DD', 'DD/MM/YYYY', 'MM/DD/YYYY'].map((x) => ({ value: x, label: x })) },
          { name: 'colDate', label: 'trs.map.date', value: 'date', dir: 'ltr' }, { name: 'colDescription', label: 'trs.map.description', value: 'description', dir: 'ltr' },
          { name: 'colReference', label: 'trs.map.reference', value: 'reference', dir: 'ltr' }, { name: 'colAmount', label: 'trs.map.amount', value: 'amount', dir: 'ltr', hint: 'trs.map.amountHint' },
          { name: 'colDebit', label: 'trs.map.debit', value: '', dir: 'ltr' }, { name: 'colCredit', label: 'trs.map.credit', value: '', dir: 'ltr' },
          { name: 'openingBalance', label: 'trs.openingBalance', dir: 'ltr', required: true }, { name: 'closingBalance', label: 'trs.closingBalance', dir: 'ltr', required: true },
        ], async onSubmit(v) {
          const body = await bodyOf(v);
          if (!pv || !pv.ok) { pv = await api.post(`${C}/statements/preview`, body); showPreview(); if (!pv.ok) return; if (!(await confirm(t('trs.confirmImport', { n: pv.lines.length })))) return; }
          const r = await api.post(`${C}/statements`, { ...body, openingBalance: v.openingBalance, closingBalance: v.closingBalance, idempotencyKey: ikey() });
          toast(t('trs.importedOk', { n: r.lines })); close(); await load();
        }, onCancel: () => close() });
        async function bodyOf(v) {
          const file = fileIn.files && fileIn.files[0];
          if (!file) throw Object.assign(new Error(t('trs.chooseFile')), { code: 'VALIDATION' });
          const content = await TAYL.ui.readFileBase64(file);
          return { treasuryId: v.treasuryId, format: /\.xlsx$/i.test(file.name) ? 'xlsx' : 'csv', content, fileName: file.name, dateFormat: v.dateFormat,
            mapping: clean({ date: v.colDate, description: v.colDescription, reference: v.colReference, amount: v.colAmount, debit: v.colDebit, credit: v.colCredit }) };
        }
        function showPreview() {
          fill(out, pv.fileAlreadyImported ? el('p', { class: 'notice warn', text: t('err.STATEMENT_ALREADY_IMPORTED') }) : null,
            el('p', { class: pv.ok ? 'notice' : 'notice warn', text: pv.ok ? t('trs.previewOk', { n: pv.lines.length, total: dec(pv.total) }) : t('trs.previewErrors') }),
            table({ columns: [{ label: 'trs.col.row', render: (l) => ltr(l.row) }, { label: 'trs.col.date', render: (l) => ltr(l.date) }, { label: 'trs.col.description', render: (l) => l.description || '' },
              { label: 'trs.col.reference', render: (l) => ltr(l.reference) }, { label: 'trs.col.amount', cls: 'num-col', render: (l) => num(l.amount) },
              { label: 'trs.col.errors', render: (l) => l.errors.map((x) => badge('trs.rowErr.' + x, 'bad')) }], rows: pv.lines.slice(0, 200) }));
        }
        fileIn.addEventListener('change', () => { pv = null; fill(out); });
        const close = modal({ title: t('trs.importStatement'), body: el('div', null, el('p', { class: 'muted', text: t('trs.help.import') }), f.node, out) });
      }
      function newRecon() {
        const f = form({ submitKey: 'trs.newRecon', fields: [
          { name: 'treasuryId', label: 'trs.col.treasury', type: 'combobox', source: TAYL.combobox.lookupSource(`${C}/ref/treasuries`, 'usable=1&kind=bank'), required: true,
            onChange: wrap(async (v) => { const sel = f.node.querySelector('select[name="statementId"]'); if (!sel || !v) return; const sts = await api.get(`${C}/statements?treasuryId=${v.id}`); sel.replaceChildren(el('option', { value: '', text: '—' }), ...sts.map((x) => el('option', { value: String(x.id), text: `${x.periodFrom} → ${x.periodTo} (${dec(x.closingBalance)})` }))); }) },
          { name: 'statementId', label: 'trs.statement', type: 'select', numeric: true, options: [{ value: '', label: '—' }] },
          { name: 'asOf', label: 'trs.col.asOf', type: 'date', required: true, value: m.today },
          { name: 'statementBalance', label: 'trs.col.statementBalance', dir: 'ltr', hint: 'trs.statementBalanceHint' },
        ], async onSubmit(v) { const r = await api.post(`${C}/reconciliations`, clean(v)); close(); go(`#/trsReconciliation?id=${r.id}`); }, onCancel: () => close() });
        const close = modal({ title: t('trs.newRecon'), body: f.node });
      }
      fill(root, pageHead('nav.trsReconciliations', app.can('treasury_reconciliation.import') ? button('trs.importStatement', importDialog, 'btn') : null,
        app.can('treasury_reconciliation.match') ? button('trs.newRecon', newRecon, 'btn primary') : null), el('p', { class: 'muted', text: t('trs.help.recon') }), panel(null, holder));
      await load();
      if (params().get('import') === '1' && app.can('treasury_reconciliation.import')) importDialog();
    },
  };
  TAYL.views.trsReconciliation = {
    key: 'nav.trsReconciliations', perm: 'treasury_reconciliation.view',
    async render(root, app) {
      const id = params().get('id');
      const r = await api.get(`${C}/reconciliations/${id}`);
      const open = r.status === 'open'; const canMatch = open && app.can('treasury_reconciliation.match');
      const post = (path, body = {}) => wrap(async () => { await api.post(`${C}/reconciliations/${id}/${path}`, body); await app.refresh(); });
      const selected = new Set();
      const moveSel = (mv) => el('input', { type: 'checkbox', 'aria-label': t('trs.select'), on: { change: (e) => { if (e.target.checked) selected.add(mv.id); else selected.delete(mv.id); } } });
      const lineActions = (l) => (!canMatch ? '' : [
        l.status !== 'matched' && l.status !== 'excluded' ? button('trs.matchSelected', wrap(async () => {
          if (!selected.size && !l.candidates.length) { toast(t('trs.selectMoves'), 'bad'); return; }
          await api.post(`${C}/reconciliations/${id}/match`, { statementLineId: l.id, moves: (selected.size ? [...selected] : l.candidates.slice(0, 1)).map((x) => ({ moveId: x })) }); await app.refresh();
        }), 'btn small') : null,
        l.matched !== '0' ? button('trs.unmatch', post('unmatch', { statementLineId: l.id }), 'btn small') : null,
        l.status === 'unmatched' && l.matched === '0' ? button('trs.exclude', () => reasonDialog('trs.exclude', async (v) => { await api.post(`${C}/reconciliations/${id}/line`, { statementLineId: l.id, status: 'excluded', reason: v.reason }); await app.refresh(); }), 'btn small') : null,
        l.status === 'unmatched' && l.matched === '0' && !l.draftVoucherId ? button('trs.createDraft', () => {
          const f = form({ submitKey: 'trs.createDraft', fields: [{ name: 'counterAccountId', label: 'trs.counterAccount', type: 'combobox', source: S.account, hint: 'trs.draftHint' }],
            async onSubmit(v) { const x = await api.post(`${C}/reconciliations/${id}/draft`, { statementLineId: l.id, ...clean(v) }); close(); toast(t('trs.draftCreated')); go(`#/${x.kind === 'receipt' ? 'trsReceipt' : 'trsPayment'}?id=${x.voucherId}`); }, onCancel: () => close() });
          const close = modal({ title: t('trs.createDraft'), body: f.node });
        }, 'btn small') : null,
        l.draftVoucherId ? el('a', { class: 'btn small', href: `#/${String(l.amount).startsWith('-') ? 'trsPayment' : 'trsReceipt'}?id=${l.draftVoucherId}`, text: t('trs.openDraft') }) : null,
        ['excluded', 'pending'].includes(l.status) ? button('trs.restore', post('line', { statementLineId: l.id, status: 'unmatched' }), 'btn small') : null,
      ]);
      fill(root, pageHead('nav.trsReconciliations',
        canMatch ? button('trs.suggest', post('suggest'), 'btn small') : null, canMatch ? button('trs.acceptSuggestions', post('accept'), 'btn small') : null,
        open && app.can('treasury_reconciliation.approve') ? button('trs.approveRecon', wrap(async () => { if (!(await confirm(t('trs.confirmApproveRecon')))) return; await api.post(`${C}/reconciliations/${id}/approve`, {}); await app.refresh(); }), 'btn primary') : null,
        !open && app.can('treasury_reconciliation.reopen') ? button('trs.reopen', () => reasonDialog('trs.reopen', async (v) => { await api.post(`${C}/reconciliations/${id}/reopen`, v); await app.refresh(); }), 'btn small danger') : null,
        app.can('treasury_reconciliation.print') ? button('common.print', () => TAYL.ui.printFrom(`${C}/reconciliations/${id}/print?lang=${window.I18N.lang}`), 'btn small') : null,
        el('a', { class: 'btn small', href: '#/trsReconciliations', text: t('trs.backToList') })),
      panel(null, facts([['trs.col.treasury', ltr(`${r.treasury.code} (${r.treasury.currency})`)], ['trs.col.asOf', ltr(r.asOf)], ['common.status', st('trs.recon.', r.status)],
        ['trs.col.statementBalance', num(r.statementBalance)], ['trs.col.depositsInTransit', num(r.depositsInTransit)], ['trs.col.outstanding', num(r.outstanding)], ['trs.col.adjustedBank', num(r.adjustedBank)],
        ['trs.col.bookBalance', num(r.bookBalance)], ['trs.col.unmatchedStatement', num(r.unmatchedStatement)], ['trs.col.excludedStatement', num(r.excludedStatement)], ['trs.col.adjustedBook', num(r.adjustedBook)],
        ['trs.col.unexplained', el('strong', { class: r.unexplained === '0' ? 'ok' : 'bad' }, num(r.unexplained))], ['trs.reopenReason', r.reopenReason]]),
      el('p', { class: r.canApprove ? 'notice' : 'notice warn', text: t(r.canApprove ? 'trs.canApprove' : 'trs.cannotApprove', { n: r.unmatchedLines, p: r.pendingLines }) })),
      panel('trs.statementLines', table({ columns: [{ label: 'trs.col.date', render: (l) => ltr(l.date) }, { label: 'trs.col.description', render: (l) => l.description || '' }, { label: 'trs.col.reference', render: (l) => ltr(l.reference) },
        { label: 'trs.col.amount', cls: 'num-col', render: (l) => num(l.amount) }, { label: 'trs.col.matched', cls: 'num-col', render: (l) => num(l.matched) },
        { label: 'common.status', render: (l) => [st('trs.line.', l.status), l.reason ? el('small', { class: 'muted', text: ' ' + l.reason }) : null, l.candidates.length > 1 ? el('small', { class: 'muted', text: ' ' + t('trs.ambiguous', { n: l.candidates.length }) }) : null] },
        { label: 'common.actions', render: lineActions }], rows: r.lines })),
      panel('trs.openMoves', el('p', { class: 'muted', text: t('trs.openMovesHelp') }), table({ columns: [canMatch ? { label: 'trs.select', render: moveSel } : null, { label: 'trs.col.date', render: (mv) => ltr(mv.date) },
        { label: 'trs.col.glNumber', render: (mv) => ltr(mv.glNumber) }, { label: 'trs.col.source', render: (mv) => t('trs.src.' + mv.sourceKind) }, { label: 'trs.col.reference', render: (mv) => ltr(mv.reference) },
        { label: 'trs.col.description', render: (mv) => mv.description || '' }, { label: 'trs.col.in', cls: 'num-col', render: (mv) => (mv.direction === 'in' ? num(mv.remaining) : '') },
        { label: 'trs.col.out', cls: 'num-col', render: (mv) => (mv.direction === 'out' ? num(mv.remaining) : '') },
        canMatch ? { label: 'common.actions', render: (mv) => button('trs.clearMove', () => reasonDialog('trs.clearMove', async (v) => { await api.post(`${C}/reconciliations/${id}/clear`, { moveId: mv.id, reason: v.reason }); await app.refresh(); }), 'btn small') } : null].filter(Boolean),
      rows: r.openMoves || [] })));
    },
  };

  // ════════ الدفاتر والسيولة والتقارير ════════
  function reportTable(r) {
    const fmt = (c, v) => {
      if (v == null || v === '') return '';
      if (v === '∞') return '∞';
      if (['amount', 'fc'].includes(c.type)) return num(v);
      if (c.type === 'int') return ltr(String(v));
      if (typeof v === 'object' && 'ar' in v) return name({ nameAr: v.ar, nameEn: v.en });
      if (c.i18n) return t(c.i18n + v);
      return /^\d{4}-\d{2}-\d{2}/.test(String(v)) ? ltr(v) : String(v);
    };
    const cols = r.columns.map((c, i) => ({ label: c.label, cls: ['amount', 'fc', 'int'].includes(c.type) ? 'num-col' : null,
      render: (row) => (row.__total && i === 0 ? el('strong', { text: t('trs.total') })
        : c.key === 'glNumber' && row.glNumber ? el('a', { href: `#/journalRegister?number=${encodeURIComponent(row.glNumber)}`, dir: 'ltr', text: row.glNumber }) : fmt(c, row[c.key])) }));
    const rows = [...r.rows];
    if (Object.keys(r.totals || {}).length) rows.push({ __total: true, currency: r.meta && r.meta.currency, ...Object.fromEntries(r.columns.map((c, i) => [c.key, i === 0 ? '' : r.totals[c.key] ?? ''])) });
    return el('div', null, r.ok === false ? el('p', { class: 'notice warn', text: t('trs.bookGlDiff') }) : null, r.complete === false ? el('p', { class: 'notice warn', text: t('trs.cfIncomplete') }) : null,
      r.externalDifference && r.externalDifference !== '0' ? el('p', { class: 'notice warn', text: t('trs.externalNote', { amount: dec(r.externalDifference) }) }) : null, table({ columns: cols, rows }));
  }
  const FILTERS = {
    'cash-balances': ['branchId', 'asOf'], 'bank-balances': ['branchId', 'asOf'], 'cash-book': ['treasuryId', 'from', 'to'], 'bank-book': ['treasuryId', 'from', 'to'], receipts: ['branchId', 'treasuryId', 'from', 'to'],
    payments: ['branchId', 'treasuryId', 'from', 'to'], transfers: ['branchId', 'treasuryId', 'from', 'to'], 'cheques-in': ['branchId', 'treasuryId'], 'rejected-cheques': ['branchId', 'treasuryId'],
    'cheques-out': ['branchId', 'treasuryId'], reconciliations: ['treasuryId'], unmatched: ['treasuryId', 'asOf'], 'bank-fees': ['branchId', 'from', 'to'], 'by-currency': ['branchId', 'asOf'],
    'book-vs-gl': ['branchId', 'asOf'], 'external-gl': ['branchId', 'treasuryId', 'from', 'to'], 'cash-flow': ['branchId', 'from', 'to'], forecast: ['branchId', 'days'], 'daily-liquidity': ['branchId', 'from', 'to'],
    dashboard: ['branchId'], 'in-transit': ['branchId'], 'cheques-due': ['branchId', 'to'], outstanding: ['treasuryId', 'asOf'], 'statement-lines': ['treasuryId'], overdrafts: ['from', 'to'],
  };
  function reportScreen({ key, perm, fixed, title }) {
    return {
      key, perm,
      async render(root, app) {
        const m = await meta(); const p = params();
        const brs = await api.get('/api/branches').then((x) => (Array.isArray(x) ? x : x.items)).catch(() => []);
        const reportSel = select((fixed || m.reports).map((r) => ({ value: r, label: t('trs.report.' + r) })), p.get('report') || (fixed ? fixed[0] : 'cash-balances'), { 'aria-label': t('trs.report'), id: 'trs-report' });
        const kindArg = fixed && /book$/.test(fixed[0]) ? (fixed[0] === 'cash-book' ? 'kind=cash' : 'kind=bank') : '';
        const ctl = {
          branchId: select([{ value: 'all', label: t('ledger.allBranches') }, ...brs.map((b) => ({ value: String(b.id), label: b.code }))], 'all', { 'aria-label': t('trs.col.branch') }),
          treasuryId: TAYL.combobox.create({ source: TAYL.combobox.lookupSource(`${C}/ref/treasuries`, kindArg), value: p.get('treasuryId') ? cbVal(Number(p.get('treasuryId'))) : null, label: t('trs.col.treasury') }),
          from: el('input', { type: 'date', 'aria-label': t('trs.from'), value: p.get('from') || m.today.slice(0, 8) + '01' }), to: el('input', { type: 'date', 'aria-label': t('trs.to'), value: p.get('to') || m.today }),
          asOf: el('input', { type: 'date', 'aria-label': t('trs.col.asOf'), value: m.today }), days: el('input', { type: 'number', min: 1, max: 365, value: '30', 'aria-label': t('trs.days') }),
        };
        const labelOf = { from: 'trs.from', to: 'trs.to', asOf: 'trs.col.asOf', days: 'trs.days' };
        const filterBox = el('div', { class: 'filters' }); const out = el('div');
        const node = (k) => (ctl[k].node || ctl[k]);
        function drawFilters() { fill(filterBox, fixed && fixed.length === 1 ? null : reportSel, FILTERS[reportSel.value].map((k) => (labelOf[k] ? el('label', { class: 'inline' }, t(labelOf[k]), ' ', node(k)) : node(k))), button('trs.show', wrap(run), 'btn small primary')); }
        function query() {
          const q = {};
          for (const k of FILTERS[reportSel.value]) { const c = ctl[k]; const v = c.input ? (c.value ? c.value.id : '') : c.value; if (v) q[k] = String(v); }
          return new URLSearchParams(q).toString();
        }
        async function run() {
          const qs = query();
          const r = await api.get(`${C}/reports/${reportSel.value}?${qs}`);
          fill(out, panel(null, el('div', { class: 'form-actions start' },
            app.can('treasury_reports.print') ? button('common.print', () => TAYL.ui.printFrom(`${C}/reports/${reportSel.value}/print?${qs}&lang=${window.I18N.lang}`), 'btn small') : null,
            app.can('treasury_reports.export') ? button('common.export', () => TAYL.ui.download(`${C}/reports/${reportSel.value}/export.xlsx?${qs}&lang=${window.I18N.lang}`, `${reportSel.value}.xlsx`), 'btn small') : null),
          reportTable(r)));
        }
        reportSel.addEventListener('change', () => { drawFilters(); fill(out); });
        drawFilters();
        fill(root, pageHead(title || key), panel(null, filterBox), out);
        if (!/book$/.test(reportSel.value) || p.get('treasuryId')) await run();
      },
    };
  }
  TAYL.views.trsCashBook = reportScreen({ key: 'nav.trsCashBook', perm: 'treasury_reports.view', fixed: ['cash-book'] });
  TAYL.views.trsBankBook = reportScreen({ key: 'nav.trsBankBook', perm: 'treasury_reports.view', fixed: ['bank-book'] });
  TAYL.views.trsLiquidity = reportScreen({ key: 'nav.trsLiquidity', perm: 'treasury_reports.view', fixed: ['by-currency', 'cash-balances', 'bank-balances', 'daily-liquidity', 'forecast'] });
  TAYL.views.trsReports = reportScreen({ key: 'nav.trsReports', perm: 'treasury_reports.view' });

  // من القيد إلى مستند الخزينة
  TAYL.views.trsJournal = {
    key: 'nav.trsDashboard', perm: ['treasury_reports.view', 'treasury_receipts.view', 'treasury_payments.view', 'treasury_transfers.view', 'treasury_cheques.view'],
    async render(root) {
      const r = await api.get(`${C}/journals/${params().get('id')}`);
      const view = { receipt: 'trsReceipt', payment: 'trsPayment', transfer: 'trsTransfer' }[r.kind] || 'trsDashboard';
      history.replaceState(null, '', `#/${view}?id=${r.id}`);
      go(`#/${view}?id=${r.id}`);
      fill(root);
    },
  };

  // ════════ الإعدادات والربط المحاسبي ════════
  TAYL.views.trsSettings = {
    key: 'nav.trsSettings', perm: ['treasury_settings.view', 'treasury_accounting_settings.view', 'treasury_settings.manage', 'treasury_accounting_settings.manage'],
    async render(root, app) {
      const s = await api.get(`${C}/settings`);
      const canAcc = app.can('treasury_accounting_settings.manage'); const canPol = app.can('treasury_settings.manage');
      const accF = (k) => ({ name: k, label: 'trs.set.' + k, type: 'combobox', source: S.account, disabled: !canAcc, value: s.accounts[k] ? cbVal(s.accounts[k], s.accountLabels[k] && s.accountLabels[k].code) : null });
      // [v1.2.1 FIX-05] تغيير حساب وسيط عليه بنود/أرصدة مفتوحة يتطلب نقلًا موثقًا (قيد نقل + سبب) — الخادم يرفض غير ذلك
      const f1 = form({ fields: [...Object.keys(s.accounts).map(accF),
        { name: 'transferBalances', label: 'trs.settings.transferBalances', type: 'checkbox', value: false, disabled: !canAcc },
        { name: 'changeReason', label: 'trs.settings.changeReason', type: 'text', maxlength: 500, disabled: !canAcc }],
      submitKey: 'common.save', readOnly: !canAcc, async onSubmit(v) {
        const { transferBalances, changeReason, ...accounts } = v;
        const r = await api.put(`${C}/settings`, { accounts, ...(transferBalances ? { transferBalances: true } : {}), ...(changeReason ? { changeReason } : {}) });
        toast(t('common.saved') + (r.accountChanges && r.accountChanges.some((x) => x.journals.length) ? ' — ' + r.accountChanges.flatMap((x) => x.journals).join(', ') : ''));
        metaCache = null;
      } });
      const f2 = form({ fields: [
        { name: 'requirePaymentApproval', label: 'trs.set.requirePaymentApproval', type: 'checkbox', value: s.requirePaymentApproval, disabled: !canPol },
        { name: 'transfersInTransit', label: 'trs.set.transfersInTransit', type: 'checkbox', value: s.transfersInTransit, disabled: !canPol },
        { name: 'duplicateReferencePolicy', label: 'trs.set.duplicateReferencePolicy', type: 'select', value: s.duplicateReferencePolicy, disabled: !canPol, options: ['block', 'warn'].map((x) => ({ value: x, label: t('trs.dup.' + x) })) },
        { name: 'rateType', label: 'trs.set.rateType', type: 'select', value: s.rateType, disabled: !canPol, options: ['average', 'buy', 'sell'].map((x) => ({ value: x, label: t('currency.rateType.' + x) })) },
        { name: 'matchDays', label: 'trs.set.matchDays', type: 'number', min: 0, max: 90, value: s.matchDays, disabled: !canPol },
      ], submitKey: 'common.save', readOnly: !canPol, async onSubmit(v) { await api.put(`${C}/settings`, v); toast(t('common.saved')); metaCache = null; } });
      fill(root, pageHead('nav.trsSettings'), panel('trs.accountingSettings', el('p', { class: 'muted', text: t('trs.accountingIntro') }), f1.node), panel('trs.policies', el('p', { class: 'muted', text: t('trs.policiesIntro') }), f2.node));
    },
  };
})();
