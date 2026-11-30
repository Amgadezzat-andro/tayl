'use strict';
/*
 * الأصول الثابتة (المرحلة 9): اللوحة، دليل الأصول وتصنيفاتها، تسجيل أصل، الأصول تحت الإنشاء، المشروعات تحت التنفيذ، الرسملة،
 * جدول الإهلاك، تشغيل الإهلاك وسجل الدفعات، التحسينات، انخفاض القيمة، النقل، الاستبعاد والبيع، الجرد، حركة الأصل، التقارير، والإعدادات.
 * كل قيمة عشرية نص من الخادم (لا Number)، وكل تحقق نهائي في الخادم؛ الأزرار حسب الحالة والصلاحية، ولا تعديل لمستند مرحّل.
 * عقد الاختيارات: قيمة كل combobox معرّف أولي، والاسم يُستكمل من الخادم عند إعادة الفتح.
 */
window.TAYL = window.TAYL || {};
TAYL.views = TAYL.views || {};
(() => {
  const { el, t, fill, panel, pageHead, button, badge, toast, errorText, name, modal, confirm, form, table } = TAYL.ui;
  const api = TAYL.api;
  const F = '/api/fixed-assets';
  const params = () => new URLSearchParams((location.hash.split('?')[1]) || '');
  const go = (h) => { if (location.hash === h) window.dispatchEvent(new HashChangeEvent('hashchange')); else location.hash = h; };
  const ikey = () => 'ui-' + crypto.randomUUID();
  let metaCache = null;
  const meta = async () => { if (!metaCache) metaCache = await api.get(`${F}/meta`); return metaCache; };
  function dec(s, dp = 2) {
    if (s === null || s === undefined || s === '') return '';
    const neg = String(s).startsWith('-');
    let [i, f = ''] = String(neg ? String(s).slice(1) : s).split('.');
    if (f.length > dp) {
      const up = f.charCodeAt(dp) >= 53;
      const digits = (i + f.slice(0, dp)).split('');
      if (up) { let k = digits.length - 1; for (; k >= 0; k--) { if (digits[k] === '9') digits[k] = '0'; else { digits[k] = String.fromCharCode(digits[k].charCodeAt(0) + 1); break; } } if (k < 0) digits.unshift('1'); }
      const all = digits.join(''); i = all.slice(0, all.length - dp) || '0'; f = all.slice(all.length - dp);
    } else f = f.padEnd(dp, '0');
    i = i.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const out = f ? `${i}.${f}` : i;
    return (neg && /[1-9]/.test(out) ? '-' : '') + out;
  }
  const num = (s) => el('span', { class: 'num', dir: 'ltr', text: dec(s) });
  const ltr = (s) => el('span', { dir: 'ltr', text: s == null ? '' : String(s) });
  const wrap = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(errorText(e) + detail(e), 'bad'); } };
  const detail = (e) => {
    const d = e && e.details; if (!d) return '';
    const parts = [];
    for (const k of ['asset', 'document', 'number']) if (d[k]) parts.push(d[k]);
    if (d.nbv) parts.push(`${t('fa.col.nbv')}: ${dec(d.nbv)}`);
    if (d.depreciatedTo) parts.push(`${t('fa.col.depreciatedTo')}: ${d.depreciatedTo}`);
    if (d.balance) parts.push(`${t('fa.col.balance')}: ${dec(d.balance)}`);
    if (d.pending) parts.push(String(d.pending));
    return parts.length ? ` (${parts.join(' — ')})` : '';
  };
  const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '' && v !== null && v !== undefined));
  const select = (opts, value, attrs = {}) => { const s = el('select', attrs, opts.map((o) => el('option', { value: o.value, text: o.label }))); if (value !== undefined && value !== null) s.value = String(value); return s; };
  const src = (path, extra = 'usable=1') => TAYL.combobox.lookupSource(`${F}/${path}`, extra);
  const S = { account: src('ref/accounts'), cc: src('ref/cost-centers'), currency: src('ref/currencies', 'active=1'), supplier: src('ref/suppliers'), asset: src('assets', 'usable=1'),
    allAssets: src('assets', ''), category: src('categories'), location: src('locations', 'usable=1&kind=location'), department: src('locations', 'usable=1&kind=department'),
    section: src('locations', 'usable=1&kind=section'), project: src('projects', '') };
  const cbVal = (id, label) => (id ? { id, label: label || '#' + id } : null);
  const TONE = { posted: 'ok', active: 'ok', ready: 'ok', approved: 'ok', matched: 'ok', capitalized: 'ok', open: 'warn', draft: 'warn', submitted: 'warn', review: 'warn', under_construction: 'warn',
    idle: 'warn', not_counted: 'warn', location_diff: 'warn', custodian_diff: 'warn', status_diff: 'warn', needs_review: 'warn', missing: 'bad', unregistered: 'bad', reversed: 'muted', cancelled: 'muted', disposed: 'muted', sold: 'muted' };
  const st = (prefix, s) => badge(prefix + s, TONE[s] || 'muted');
  const facts = (pairs) => el('dl', { class: 'facts inv-facts' }, pairs.filter(Boolean).map(([k, v]) => el('div', null, el('dt', { text: t(k) }), el('dd', null, v == null || v === '' ? '—' : v))));
  const code = (x) => (x ? `${x.code} — ${name(x)}` : '');
  const reasonDialog = (titleKey, onSubmit, extra = []) => {
    const f = form({ submitKey: titleKey, fields: [{ name: 'reason', label: 'fa.col.reason', type: 'textarea', required: true, full: true }, ...extra],
      async onSubmit(v) { await onSubmit(v); close(); }, onCancel: () => close() });
    const close = modal({ title: t(titleKey), body: f.node });
  };
  const glTable = (gl) => table({ columns: [
    { label: 'fa.col.account', render: (g) => el('span', null, el('code', { dir: 'ltr', text: g.accountCode }), ' ' + name({ nameAr: g.accountNameAr, nameEn: g.accountNameEn })) },
    { label: 'fa.col.role', render: (g) => t('fa.role.' + g.role) },
    { label: 'fa.col.debit', cls: 'num-col', render: (g) => num(g.debit) }, { label: 'fa.col.credit', cls: 'num-col', render: (g) => num(g.credit) }], rows: gl });
  const SEG = { acquisition: 'acquisitions', project_cost: 'project-costs', capitalization: 'capitalizations', improvement: 'improvements', impairment: 'impairments', impairment_reversal: 'impairment-reversals',
    estimate_change: 'estimate-changes', disposal: 'disposals' };
  const DOC_PERM = { acquisition: 'fa_assets', project_cost: 'fa_projects', capitalization: 'fa_projects', improvement: 'fa_improvements', impairment: 'fa_impairments', impairment_reversal: 'fa_impairments', estimate_change: 'fa_assets', disposal: 'fa_disposals' };
  const VALS = [{ label: 'fa.col.cost', cls: 'num-col', render: (r) => num(r.cost) }, { label: 'fa.col.accum', cls: 'num-col', render: (r) => num(r.accum) }, { label: 'fa.col.nbv', cls: 'num-col', render: (r) => num(r.nbv) }];

  // ════════ اللوحة ════════
  TAYL.views.faDashboard = {
    key: 'nav.faDashboard', perm: ['fa_assets.view', 'fa_reports.view'],
    async render(root, app) {
      const d = await api.get(`${F}/dashboard`);
      const stat = (v, k, href, isAmount = true) => el(href ? 'a' : 'div', { class: 'stat', href }, el('span', { class: 'stat-value', dir: 'ltr', text: isAmount ? `${dec(v)} ${d.baseCurrency}` : v }), el('span', { class: 'stat-label', text: t(k) }));
      const k = d.kpis;
      const quick = [
        app.can('fa_assets.create') ? button('fa.new.asset', () => go('#/faNewAsset'), 'btn small') : null,
        app.can('fa_depreciation.run') ? button('nav.faDepRun', () => go('#/faDepRun'), 'btn small') : null,
        app.can('fa_disposals.create') ? button('fa.new.disposal', () => go('#/faDoc?kind=disposal'), 'btn small') : null,
        app.can('fa_counts.create') ? button('fa.new.count', () => go('#/faCounts'), 'btn small') : null,
      ].filter(Boolean);
      fill(root, pageHead('nav.faDashboard', button('keys.button', () => TAYL.keys.help(), 'btn small')),
        el('p', { class: 'muted', text: t('fa.periodOf', { from: d.from, to: d.to }) }),
        panel('fa.kpis', el('div', { class: 'stats' }, stat(k.cost, 'fa.kpi.cost', '#/faReports?report=register'), stat(k.accum, 'fa.kpi.accum', '#/faReports?report=accumulated-depreciation'),
          stat(k.nbv, 'fa.kpi.nbv', '#/faReports?report=net-book-value'), stat(k.additions, 'fa.kpi.additions', '#/faReports?report=additions'), stat(k.disposals, 'fa.kpi.disposals', '#/faReports?report=disposals'),
          stat(k.depreciation, 'fa.kpi.depreciation', '#/faReports?report=depreciation-expense'), stat(k.underConstruction, 'fa.kpi.underConstruction', '#/faProjects'),
          stat(k.assets, 'fa.kpi.assets', '#/faAssets', false), stat(k.idle, 'fa.kpi.idle', '#/faReports?report=idle', false), stat(k.needsReview, 'fa.kpi.needsReview', '#/faCounts', false))),
        d.alerts.length ? panel('fa.alerts', el('ul', { class: 'alerts' }, d.alerts.map((a) => el('li', { class: 'notice warn', text: t('fa.alert.' + a.code, { n: a.count || '' }) })))) : null,
        panel('fa.lastRuns', d.runs.length ? table({ columns: [{ label: 'fa.col.document', render: (r) => el('a', { href: `#/faRun?id=${r.id}`, dir: 'ltr', text: r.number }) }, { label: 'fa.col.period', render: (r) => ltr(r.period) },
          { label: 'fa.col.count', render: (r) => ltr(r.assets) }, { label: 'fa.col.depreciation', cls: 'num-col', render: (r) => num(r.total) }, { label: 'common.status', render: (r) => st('fa.dstatus.', r.status) }], rows: d.runs }) : el('p', { class: 'muted', text: t('fa.noRuns') })),
        panel('fa.lastDocs', d.lastDocs.length ? table({ columns: [{ label: 'fa.col.document', render: (r) => el('a', { href: `#/faDoc?kind=${r.kind}&id=${r.id}`, dir: 'ltr', text: r.number }) },
          { label: 'fa.col.kind', render: (r) => t('fa.doc.' + r.kind) }, { label: 'fa.col.date', render: (r) => ltr(r.docDate) }, { label: 'common.status', render: (r) => st('fa.dstatus.', r.status) }], rows: d.lastDocs }) : el('p', { class: 'muted', text: t('fa.noDocs') })),
        quick.length ? panel('fa.quick', el('div', { class: 'form-actions start' }, quick)) : null);
    },
  };

  // ════════ دليل الأصول ════════
  function assetList({ key, preset = {} }) {
    return {
      key, perm: 'fa_assets.view',
      async render(root, app) {
        const m = await meta(); const p = params();
        const f = {
          q: el('input', { type: 'search', id: 'page-search', placeholder: t('fa.searchAssets'), 'aria-label': t('common.search'), value: p.get('q') || '' }),
          status: select([{ value: '', label: t('common.allStatuses') }, ...m.statuses.map((s) => ({ value: s, label: t('fa.status.' + s) }))], preset.status || p.get('status') || '', { 'aria-label': t('common.status'), disabled: !!preset.status }),
          category: TAYL.combobox.create({ source: S.category, value: null, label: t('fa.col.category') }),
          sort: select(['code', 'name', 'date', 'status', 'category'].map((x) => ({ value: x, label: t('fa.sort.' + x) })), 'code', { 'aria-label': t('fa.sortBy') }),
        };
        const holder = el('div'); let offset = 0;
        async function load() {
          const q = clean({ q: f.q.value.trim(), status: f.status.value, categoryId: f.category.value ? f.category.value.id : '', sort: f.sort.value, offset: String(offset), limit: '100' });
          const r = await api.get(`${F}/assets?${new URLSearchParams(q)}`);
          fill(holder, table({ columns: [{ label: 'fa.col.code', render: (a) => el('a', { href: `#/faAsset?id=${a.id}`, dir: 'ltr', text: a.code }) }, { label: 'fa.col.name', render: (a) => name(a) },
            { label: 'fa.col.category', render: (a) => ltr(a.categoryCode) }, { label: 'fa.col.branch', render: (a) => ltr(a.branchCode) }, { label: 'fa.col.location', render: (a) => ltr(a.locationCode) },
            { label: 'fa.col.custodian', render: (a) => a.custodian || '' }, ...VALS, { label: 'common.status', render: (a) => st('fa.status.', a.status) }], rows: r.items }),
          el('div', { class: 'form-actions start' }, el('span', { class: 'muted', text: t('master.count', { n: r.total }) }),
            offset > 0 ? button('fa.prev', wrap(async () => { offset = Math.max(0, offset - 100); await load(); }), 'btn small') : null,
            offset + 100 < r.total ? button('fa.next', wrap(async () => { offset += 100; await load(); }), 'btn small') : null));
        }
        for (const k of ['status', 'sort']) f[k].addEventListener('change', wrap(async () => { offset = 0; await load(); }));
        f.category.input.addEventListener('change', wrap(async () => { offset = 0; await load(); }));
        f.q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); offset = 0; wrap(load)(); } });
        const canNew = app.can('fa_assets.create');
        TAYL.keys.setPage([canNew ? { combo: 'Ctrl+N', alt: 'Alt+N', labelKey: 'keys.new', run: () => go('#/faNewAsset') } : null, { combo: 'Ctrl+F', labelKey: 'keys.search', run: () => f.q.focus() }]);
        fill(root, pageHead(key, canNew ? button('fa.new.asset', () => go('#/faNewAsset'), 'btn primary') : null,
          app.can('fa_assets.export') ? button('common.export', () => TAYL.ui.download(`${F}/assets/export.xlsx?lang=${window.I18N.lang}`, 'fixed-assets.xlsx'), 'btn small') : null),
        panel(null, el('div', { class: 'filters' }, f.q, f.status, f.category.node, f.sort), holder));
        await load();
      },
    };
  }
  TAYL.views.faAssets = assetList({ key: 'nav.faAssets' });
  TAYL.views.faUnderConstruction = assetList({ key: 'nav.faUnderConstruction', preset: { status: 'under_construction' } });

  // ════════ التصنيفات والمواقع ════════
  const accF = (n, label, row, req = false) => ({ name: n, label, type: 'combobox', source: S.account, required: req, value: cbVal(row && row[n]) });
  TAYL.views.faCategories = TAYL.masterView({
    key: 'nav.faCategories', resource: 'fa_categories', base: `${F}/categories`, exportName: 'asset-categories', addKey: 'fa.addCategory', editKey: 'fa.editCategory', intro: 'fa.help.categories',
    columns: [{ label: 'fa.col.code', render: (r) => el('code', { dir: 'ltr', text: r.code }) }, { label: 'fa.col.name', render: (r) => name(r) }, { label: 'fa.col.method', render: (r) => t('fa.method.' + r.method) },
      { label: 'fa.col.life', render: (r) => ltr(r.usefulLifeMonths || '') }, { label: 'fa.col.rate', render: (r) => ltr(r.rate || '') }, { label: 'fa.col.assetAccount', render: (r) => ltr(r.assetAccount ? r.assetAccount.code : '') },
      { label: 'fa.col.count', render: (r) => ltr(r.assets) }, { label: 'common.status', render: (r) => badge(r.isActive ? 'common.active' : 'common.inactive', r.isActive ? 'ok' : 'muted') }],
    fields: (row) => [TAYL.fields.code(row, 30), ...TAYL.fields.names(row, 120),
      { name: 'method', label: 'fa.col.method', type: 'select', required: true, value: row ? row.method : 'straight_line', options: ['straight_line', 'reducing_balance', 'none'].map((x) => ({ value: x, label: t('fa.method.' + x) })) },
      { name: 'usefulLifeMonths', label: 'fa.col.lifeMonths', type: 'number', min: 1, max: 1200, value: row ? row.usefulLifeMonths : '', showIf: (v) => v.method !== 'none' },
      { name: 'rate', label: 'fa.col.ratePct', dir: 'ltr', value: row ? row.rate : '', showIf: (v) => v.method === 'reducing_balance' },
      { name: 'salvagePct', label: 'fa.col.salvagePct', dir: 'ltr', value: row ? row.salvagePct : '', showIf: (v) => v.method !== 'none' },
      accF('assetAccountId', 'fa.col.assetAccount', row, true), accF('accumAccountId', 'fa.col.accumAccount', row), accF('expenseAccountId', 'fa.col.expenseAccount', row),
      accF('impairmentLossAccountId', 'fa.col.impairmentLossAccount', row), accF('accumImpairmentAccountId', 'fa.col.accumImpairmentAccount', row), accF('disposalAccountId', 'fa.col.disposalAccount', row),
      TAYL.fields.description(row)],
    toBody: (v) => ({ ...v, rate: v.rate || null, salvagePct: v.salvagePct || null }),
  });
  TAYL.views.faLocations = TAYL.masterView({
    key: 'nav.faLocations', resource: 'fa_locations', base: `${F}/locations`, exportName: 'asset-locations', addKey: 'fa.addLocation', editKey: 'fa.editLocation',
    filters: [{ name: 'kind', label: 'fa.col.kind', options: () => ['department', 'section', 'location'].map((x) => ({ value: x, label: t('fa.loc.' + x) })) }],
    columns: [{ label: 'fa.col.kind', render: (r) => t('fa.loc.' + r.kind) }, { label: 'fa.col.code', render: (r) => el('code', { dir: 'ltr', text: r.code }) }, { label: 'fa.col.name', render: (r) => name(r) },
      { label: 'common.status', render: (r) => badge(r.isActive ? 'common.active' : 'common.inactive', r.isActive ? 'ok' : 'muted') }],
    fields: (row) => [{ name: 'kind', label: 'fa.col.kind', type: 'select', required: true, value: row ? row.kind : 'location', options: ['department', 'section', 'location'].map((x) => ({ value: x, label: t('fa.loc.' + x) })) },
      TAYL.fields.code(row, 30), ...TAYL.fields.names(row, 120), TAYL.fields.description(row)],
  });

  // ════════ تسجيل/عرض أصل ════════
  async function branches() { return api.get(`${F}/ref/branches`); }
  function assetForm(app, a, brs, m, onSaved) {
    const ro = a && ['disposed', 'sold', 'cancelled'].includes(a.status);
    const started = a && a.depreciationStarted;
    const moved = a && a.cost !== '0';
    return form({ submitKey: 'common.save', readOnly: ro || !(a ? app.can('fa_assets.update') : app.can('fa_assets.create')), fields: [
      { name: 'code', label: 'fa.col.code', required: true, dir: 'ltr', value: a ? a.code : '', maxlength: 40 },
      { name: 'nameAr', label: 'common.nameAr', required: true, value: a ? a.nameAr : '' }, { name: 'nameEn', label: 'common.nameEn', required: true, value: a ? a.nameEn : '' },
      { name: 'categoryId', label: 'fa.col.category', type: 'combobox', source: S.category, required: true, disabled: moved, value: a ? cbVal(a.categoryId, code(a.category)) : null },
      { name: 'branchId', label: 'fa.col.branch', type: 'select', numeric: true, required: true, disabled: moved, value: a ? a.branchId : (app.session.branch ? app.session.branch.id : brs[0] && brs[0].id), options: brs.map((b) => ({ value: String(b.id), label: `${b.code} — ${name(b)}` })) },
      { name: 'parentId', label: 'fa.col.parent', type: 'combobox', source: S.allAssets, value: a ? cbVal(a.parentId) : null },
      { name: 'departmentId', label: 'fa.col.department', type: 'combobox', source: S.department, disabled: moved, value: a ? cbVal(a.departmentId) : null },
      { name: 'sectionId', label: 'fa.col.section', type: 'combobox', source: S.section, disabled: moved, value: a ? cbVal(a.sectionId) : null },
      { name: 'locationId', label: 'fa.col.location', type: 'combobox', source: S.location, disabled: moved, value: a ? cbVal(a.locationId) : null },
      { name: 'costCenterId', label: 'fa.col.costCenter', type: 'combobox', source: S.cc, disabled: moved, value: a ? cbVal(a.costCenterId) : null },
      { name: 'custodian', label: 'fa.col.custodian', value: a ? a.custodian : '', disabled: moved, hint: moved ? 'fa.useTransferHint' : null },
      { name: 'serialNo', label: 'fa.col.serialNo', dir: 'ltr', value: a ? a.serialNo : '' }, { name: 'manufacturer', label: 'fa.col.manufacturer', value: a ? a.manufacturer : '' },
      { name: 'model', label: 'fa.col.model', value: a ? a.model : '' }, { name: 'purchaseDate', label: 'fa.col.purchaseDate', type: 'date', value: a ? a.purchaseDate : m.today },
      { name: 'receiptDate', label: 'fa.col.receiptDate', type: 'date', value: a ? a.receiptDate : '' },
      { name: 'supplierId', label: 'fa.col.supplier', type: 'combobox', source: S.supplier, value: a ? cbVal(a.supplierId) : null }, { name: 'invoiceNo', label: 'fa.col.invoiceNo', dir: 'ltr', value: a ? a.invoiceNo : '' },
      { name: 'projectId', label: 'fa.col.project', type: 'combobox', source: S.project, value: a ? cbVal(a.projectId) : null, disabled: moved },
      { name: 'method', label: 'fa.col.method', type: 'select', value: a ? a.method : '', disabled: started, hint: started ? 'fa.useEstimateChange' : 'fa.methodHint', options: [{ value: '', label: t('fa.fromCategory') }, ...m.methods.map((x) => ({ value: x, label: t('fa.method.' + x) }))] },
      { name: 'usefulLifeMonths', label: 'fa.col.lifeMonths', type: 'number', min: 1, max: 1200, value: a ? a.usefulLifeMonths : '', disabled: started },
      { name: 'rate', label: 'fa.col.ratePct', dir: 'ltr', value: a ? a.rate : '', disabled: started }, { name: 'salvage', label: 'fa.col.salvage', dir: 'ltr', value: a ? a.salvage : '', disabled: started },
      { name: 'description', label: 'fa.col.description', type: 'textarea', value: a ? a.description : '' }, { name: 'notes', label: 'fa.col.notes', type: 'textarea', value: a ? a.notes : '' },
    ], async onSubmit(v) {
      const b = clean(v);
      for (const k of ['method', 'usefulLifeMonths', 'rate', 'salvage']) if (started) delete b[k];
      if (moved) for (const k of ['categoryId', 'branchId', 'departmentId', 'sectionId', 'locationId', 'costCenterId', 'custodian', 'projectId']) delete b[k];
      const saved = a ? await api.put(`${F}/assets/${a.id}`, b) : await api.post(`${F}/assets`, b);
      toast(t('common.saved')); onSaved(saved);
    } });
  }
  TAYL.views.faNewAsset = {
    key: 'nav.faNewAsset', perm: 'fa_assets.create',
    async render(root, app) {
      const m = await meta(); const brs = await branches();
      const f = assetForm(app, null, brs, m, (a) => go('#/faAsset?id=' + a.id));
      fill(root, pageHead('nav.faNewAsset', el('a', { class: 'btn small', href: '#/faAssets', text: t('fa.backToList') })), el('p', { class: 'muted', text: t('fa.help.newAsset') }), panel(null, f.node));
    },
  };
  TAYL.views.faAsset = {
    key: 'nav.faAssets', perm: 'fa_assets.view',
    async render(root, app) {
      const id = params().get('id');
      const a = await api.get(`${F}/assets/${id}`);
      const m = await meta(); const brs = await branches();
      const open = ['ready', 'active', 'idle'].includes(a.status);
      const status = (to) => (to === 'idle' || to === 'cancelled' ? () => reasonDialog('fa.setStatus.' + to, async (v) => { await api.post(`${F}/assets/${a.id}/status`, { status: to, ...v }); await app.refresh(); })
        : wrap(async () => { await api.post(`${F}/assets/${a.id}/status`, { status: to }); await app.refresh(); }));
      const actions = [
        a.status === 'under_construction' && a.cost === '0' && app.can('fa_assets.create') ? button('fa.acquire', () => go(`#/faDoc?kind=acquisition&assetId=${a.id}`), 'btn primary') : null,
        open && app.can('fa_improvements.create') ? button('fa.new.improvement', () => go(`#/faDoc?kind=improvement&assetId=${a.id}`), 'btn small') : null,
        open && app.can('fa_impairments.create') ? button('fa.new.impairment', () => go(`#/faDoc?kind=impairment&assetId=${a.id}`), 'btn small') : null,
        open && app.can('fa_assets.change_estimate') ? button('fa.new.estimate_change', () => go(`#/faDoc?kind=estimate_change&assetId=${a.id}`), 'btn small') : null,
        !['disposed', 'sold', 'cancelled'].includes(a.status) && app.can('fa_transfers.create') ? button('fa.new.transfer', () => go(`#/faTransfer?assetId=${a.id}`), 'btn small') : null,
        open && app.can('fa_disposals.create') ? button('fa.new.disposal', () => go(`#/faDoc?kind=disposal&assetId=${a.id}`), 'btn small danger') : null,
        ['ready', 'idle'].includes(a.status) && app.can('fa_assets.disable') ? button('fa.setStatus.active', status('active'), 'btn small') : null,
        ['ready', 'active'].includes(a.status) && app.can('fa_assets.disable') ? button('fa.setStatus.idle', status('idle'), 'btn small') : null,
        ['under_construction', 'ready'].includes(a.status) && a.cost === '0' && app.can('fa_assets.cancel') ? button('fa.setStatus.cancelled', status('cancelled'), 'btn small danger') : null,
      ].filter(Boolean);
      const f = assetForm(app, a, brs, m, () => app.refresh());
      fill(root, pageHead('nav.faAssets', el('a', { class: 'btn small', href: '#/faAssets', text: t('fa.backToList') })),
        panel(null, facts([['fa.col.code', ltr(a.code)], ['fa.col.name', name(a)], ['common.status', st('fa.status.', a.status)], ['fa.col.accountingStatus', t('fa.astatus.' + a.accountingStatus)],
          ['fa.col.cost', [num(a.cost), ' ', ltr(a.baseCurrency)]], ['fa.col.accum', num(a.accum)], ['fa.col.impairment', num(a.impairment)], ['fa.col.nbv', num(a.nbv)],
          ['fa.col.readyDate', ltr(a.readyDate)], ['fa.col.depStartDate', ltr(a.depStartDate)], ['fa.col.depreciatedTo', ltr(a.depreciatedTo)], ['fa.col.endOfLife', ltr(a.endOfLife)],
          ['fa.col.method', a.method ? t('fa.method.' + a.method) : ''], ['fa.col.lifeMonths', ltr(a.usefulLifeMonths)], ['fa.col.salvage', num(a.salvage)], ['fa.col.acquisitionRef', ltr(a.acquisitionRef)]]),
        actions.length ? el('div', { class: 'form-actions start' }, actions) : null),
        panel('fa.assetData', f.node),
        panel('fa.history', table({ columns: [{ label: 'fa.col.date', render: (h) => ltr(h.date) }, { label: 'fa.col.kind', render: (h) => [t('fa.txn.' + h.kind), h.reversed ? [' ', badge('fa.reversedTag', 'muted')] : null] },
          { label: 'fa.col.document', render: (h) => (h.docId ? el('a', { href: `#/faDoc?kind=${h.docKind}&id=${h.docId}`, dir: 'ltr', text: h.document }) : ltr(h.document)) },
          { label: 'fa.col.glNumber', render: (h) => el('a', { href: `#/journalRegister?number=${encodeURIComponent(h.glNumber)}`, dir: 'ltr', text: h.glNumber }) },
          { label: 'fa.col.cost', cls: 'num-col', render: (h) => num(h.cost) }, { label: 'fa.col.accum', cls: 'num-col', render: (h) => num(h.accum) }, { label: 'fa.col.impairment', cls: 'num-col', render: (h) => num(h.impairment) }], rows: a.history })),
        panel('fa.estimates', table({ columns: [{ label: 'fa.col.effectiveDate', render: (e) => ltr(e.effectiveDate) }, { label: 'fa.col.method', render: (e) => t('fa.method.' + e.method) },
          { label: 'fa.col.lifeMonths', render: (e) => ltr(e.usefulLifeMonths) }, { label: 'fa.col.rate', render: (e) => ltr(e.rate) }, { label: 'fa.col.salvage', cls: 'num-col', render: (e) => num(e.salvage) },
          { label: 'fa.col.document', render: (e) => ltr(e.document) }], rows: a.estimates })),
        panel('nav.faSchedule', scheduleTable(a.schedule)));
    },
  };
  const scheduleTable = (rows) => table({ columns: [{ label: 'fa.col.kind', render: (r) => badge('fa.sched.' + r.kind, r.kind === 'posted' ? 'ok' : 'muted') }, { label: 'fa.col.from', render: (r) => ltr(r.from) },
    { label: 'fa.col.to', render: (r) => ltr(r.to) }, { label: 'fa.col.depreciation', cls: 'num-col', render: (r) => [num(r.amount), r.active === false ? [' ', badge('fa.reversedTag', 'muted')] : null, r.suspended ? [' ', badge('fa.suspended', 'warn')] : null] },
    { label: 'fa.col.document', render: (r) => ltr(r.document || '') }, { label: 'fa.col.glNumber', render: (r) => ltr(r.glNumber || '') }], rows });

  // ════════ المستندات (لكل نوع) ════════
  function docList(kind, key) {
    return {
      key, perm: `${DOC_PERM[kind]}.view`,
      async render(root, app) {
        const statusSel = select([{ value: '', label: t('common.allStatuses') }, ...['draft', 'submitted', 'approved', 'posted', 'reversed', 'cancelled'].map((s) => ({ value: s, label: t('fa.dstatus.' + s) }))], '', { 'aria-label': t('common.status') });
        const q = el('input', { type: 'search', id: 'page-search', placeholder: t('fa.searchDocs'), 'aria-label': t('common.search') });
        const holder = el('div');
        async function load() {
          const r = await api.get(`${F}/${SEG[kind]}?${new URLSearchParams(clean({ status: statusSel.value, q: q.value.trim() }))}`);
          fill(holder, table({ columns: [{ label: 'fa.col.document', render: (d) => el('a', { href: `#/faDoc?kind=${d.kind}&id=${d.id}`, dir: 'ltr', text: d.number || `${t('fa.dstatus.draft')} #${d.id}` }) },
            { label: 'fa.col.kind', render: (d) => t('fa.doc.' + d.kind) }, { label: 'fa.col.date', render: (d) => ltr(d.docDate) }, { label: 'fa.col.asset', render: (d) => ltr(d.assetCode || d.projectCode || '') },
            { label: 'fa.col.amount', cls: 'num-col', render: (d) => num(d.baseAmount || d.amount) }, { label: 'common.status', render: (d) => st('fa.dstatus.', d.status) }], rows: r.items }),
          el('p', { class: 'muted', text: t('master.count', { n: r.total }) }));
        }
        statusSel.addEventListener('change', wrap(load));
        q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); wrap(load)(); } });
        const can = app.can(`${DOC_PERM[kind]}.create`);
        fill(root, pageHead(key, can ? button('fa.new.' + kind, () => go(`#/faDoc?kind=${kind}`), 'btn primary') : null, kind === 'impairment' && can ? button('fa.new.impairment_reversal', () => go('#/faDoc?kind=impairment_reversal'), 'btn') : null),
          el('p', { class: 'muted', text: t('fa.help.' + kind) }), panel(null, el('div', { class: 'filters' }, q, statusSel), holder));
        await load();
      },
    };
  }
  TAYL.views.faImprovements = docList('improvement', 'nav.faImprovements');
  TAYL.views.faImpairments = docList('impairment', 'nav.faImpairments');
  TAYL.views.faDisposals = docList('disposal', 'nav.faDisposals');
  TAYL.views.faCapitalization = docList('capitalization', 'nav.faCapitalization');

  /** محرر سطور الرسملة: أصل + مبلغ لكل سطر. */
  function capLines(initial) {
    const rows = [];
    const box = el('div', { class: 'cap-lines' });
    const add = (l) => {
      const cb = TAYL.combobox.create({ source: TAYL.combobox.lookupSource(`${F}/assets`, 'usable=1&status=under_construction'), value: l ? cbVal(l.assetId, l.code) : null, label: t('fa.col.asset') });
      const amt = el('input', { dir: 'ltr', inputmode: 'decimal', class: 'num', 'aria-label': t('fa.col.amount'), value: l ? l.amount : '' });
      const r = { cb, amt, node: el('div', { class: 'filters' }, cb.node, amt, button('common.delete', () => { rows.splice(rows.indexOf(r), 1); r.node.remove(); }, 'btn small')) };
      rows.push(r); box.append(r.node);
    };
    (initial && initial.length ? initial : [null]).forEach(add);
    return { node: el('div', null, box, button('fa.addLine', () => add(null), 'btn small')), value: () => rows.filter((r) => r.cb.value && r.amt.value.trim()).map((r) => ({ assetId: r.cb.value.id, amount: r.amt.value.trim() })) };
  }
  function docFields(kind, d, m, p) {
    const asset = { name: 'assetId', label: 'fa.col.asset', type: 'combobox', source: S.asset, required: true, value: d ? cbVal(d.assetId, d.asset && code(d.asset)) : (p.get('assetId') ? cbVal(Number(p.get('assetId'))) : null) };
    const project = { name: 'projectId', label: 'fa.col.project', type: 'combobox', source: S.project, required: true, value: d ? cbVal(d.projectId, d.project && code(d.project)) : (p.get('projectId') ? cbVal(Number(p.get('projectId'))) : null) };
    const date = { name: 'docDate', label: 'fa.col.date', type: 'date', required: true, value: d ? d.docDate : m.today };
    const money = [{ name: 'currencyId', label: 'fa.col.currency', type: 'combobox', source: S.currency, value: d ? cbVal(d.currencyId, d.currency) : cbVal(m.baseCurrencyId, m.baseCurrency) },
      { name: 'amount', label: 'fa.col.amount', dir: 'ltr', inputmode: 'decimal', value: d ? d.amount : '' }];
    const counter = { name: 'counterAccountId', label: 'fa.col.counterAccount', type: 'combobox', source: S.account, value: d ? cbVal(d.counterAccountId, d.counterAccount && d.counterAccount.code) : null, hint: 'fa.counterHint' };
    const purLine = { name: 'purInvoiceLineId', label: 'fa.col.purchaseLine', type: 'custom', render: () => purLineSelect(d) };
    const reason = { name: 'reason', label: 'fa.col.reason', type: 'textarea', value: d ? d.reason : '' };
    const notes = { name: 'notes', label: 'fa.col.notes', type: 'textarea', value: d ? d.notes : '' };
    switch (kind) {
      case 'acquisition': return [asset, date, { name: 'readyDate', label: 'fa.col.readyDate', type: 'date', required: true, value: d ? d.readyDate : m.today }, ...money, counter, purLine,
        { name: 'supplierId', label: 'fa.col.supplier', type: 'combobox', source: S.supplier, value: d ? cbVal(d.supplierId) : null }, { name: 'invoiceNo', label: 'fa.col.invoiceNo', dir: 'ltr', value: d ? d.invoiceNo : '' },
        { name: 'openingAccum', label: 'fa.col.openingAccum', dir: 'ltr', value: d && d.details ? d.details.openingAccum || '' : '', hint: 'fa.openingHint' }, notes];
      case 'project_cost': return [project, date, ...money, counter, purLine, reason];
      case 'capitalization': return [project, date, { name: 'readyDate', label: 'fa.col.readyDate', type: 'date', required: true, value: d ? d.readyDate : m.today },
        { name: 'lines', label: 'fa.col.lines', type: 'custom', render: () => capLines(d ? d.lines : []) }, notes];
      case 'improvement': return [asset, date, { name: 'capitalize', label: 'fa.col.capitalize', type: 'checkbox', value: d ? d.capitalize !== false : true, hint: 'fa.capitalizeHint' },
        { name: 'improvementType', label: 'fa.col.improvementType', type: 'select', value: d ? d.improvementType : 'improvement', options: m.improvementTypes.map((x) => ({ value: x, label: t('fa.imptype.' + x) })) },
        ...money, counter, { name: 'expenseAccountId', label: 'fa.col.maintenanceAccount', type: 'combobox', source: S.account, value: d ? cbVal(d.expenseAccountId) : null, showIf: (v) => !v.capitalize },
        { name: 'lifeExtensionMonths', label: 'fa.col.lifeExtension', type: 'number', min: 0, max: 1200, value: d ? d.lifeExtensionMonths : '', showIf: (v) => v.capitalize }, purLine, reason];
      case 'impairment': case 'impairment_reversal': return [asset, date, { name: 'recoverableAmount', label: 'fa.col.recoverable', dir: 'ltr', required: true, value: d ? d.recoverableAmount : '', hint: 'fa.recoverableHint' },
        { ...reason, required: true }, { name: 'supportingDocs', label: 'fa.col.supportingDocs', value: d ? d.supportingDocs : '' }, { name: 'costCenterId', label: 'fa.col.costCenter', type: 'combobox', source: S.cc, value: d ? cbVal(d.costCenterId) : null }];
      case 'estimate_change': return [asset, date, { name: 'newMethod', label: 'fa.col.newMethod', type: 'select', value: d ? d.newMethod || '' : '', options: [{ value: '', label: t('fa.unchanged') }, ...m.methods.map((x) => ({ value: x, label: t('fa.method.' + x) }))] },
        { name: 'newLifeMonths', label: 'fa.col.newLife', type: 'number', min: 1, max: 1200, value: d ? d.newLifeMonths : '' }, { name: 'newRate', label: 'fa.col.newRate', dir: 'ltr', value: d ? d.newRate : '' },
        { name: 'newSalvage', label: 'fa.col.newSalvage', dir: 'ltr', value: d ? d.newSalvage : '' }, { ...reason, required: true }];
      case 'disposal': return [asset, date, { name: 'disposalReason', label: 'fa.col.reason', type: 'select', required: true, value: d ? d.disposalReason : 'sale', options: m.disposalReasons.map((x) => ({ value: x, label: t('fa.reason.' + x) })) },
        { name: 'currencyId', label: 'fa.col.currency', type: 'combobox', source: S.currency, value: d ? cbVal(d.currencyId, d.currency) : cbVal(m.baseCurrencyId, m.baseCurrency) },
        { name: 'proceeds', label: 'fa.col.proceeds', dir: 'ltr', value: d ? d.proceeds : '' }, { name: 'proceedsAccountId', label: 'fa.col.proceedsAccount', type: 'combobox', source: S.account, value: d ? cbVal(d.proceedsAccountId, d.proceedsAccount && d.proceedsAccount.code) : null, hint: 'fa.proceedsHint' },
        { name: 'sellingExpenses', label: 'fa.col.sellingExpenses', dir: 'ltr', value: d ? d.sellingExpenses : '' }, { name: 'expensesAccountId', label: 'fa.col.expensesAccount', type: 'combobox', source: S.account, value: d ? cbVal(d.expensesAccountId) : null },
        { name: 'reason', label: 'fa.col.notes', type: 'textarea', value: d ? d.reason : '' }, { name: 'supportingDocs', label: 'fa.col.supportingDocs', value: d ? d.supportingDocs : '' }];
      default: return [];
    }
  }
  function purLineSelect(d) {
    const s = el('select', { 'aria-label': t('fa.col.purchaseLine') }, [el('option', { value: '', text: t('fa.noPurchaseLine') })]);
    if (d && d.purLine) s.append(el('option', { value: String(d.purLine.id), text: `${d.purLine.invoiceNumber} / ${d.purLine.lineNo} — ${dec(d.purLine.baseAmount)}` }));
    api.get(`${F}/ref/purchase-lines`).then((r) => { for (const l of r.items) s.append(el('option', { value: String(l.id), text: `${l.invoiceNumber} / ${l.lineNo} — ${l.accountCode} — ${l.description || ''} — ${dec(l.baseAmount)}` })); if (d && d.purInvoiceLineId) s.value = String(d.purInvoiceLineId); }).catch(() => {});
    return { node: s, value: () => (s.value ? Number(s.value) : null) };
  }
  TAYL.views.faDoc = {
    key: 'nav.faDashboard', perm: ['fa_assets.view', 'fa_projects.view', 'fa_improvements.view', 'fa_impairments.view', 'fa_disposals.view'],
    async render(root, app) {
      const p = params(); const kind = p.get('kind'); const id = p.get('id');
      if (!SEG[kind]) { go('#/faDashboard'); return; }
      const base = `${F}/${SEG[kind]}`; const R = DOC_PERM[kind];
      const d = id ? await api.get(`${base}/${id}`) : null;
      const m = await meta();
      const self = (x) => `#/faDoc?kind=${kind}&id=${x}`;
      const act = (key, fn, cls = 'btn small') => button(key, wrap(fn), cls);
      if (d && !['draft', 'submitted', 'approved'].includes(d.status)) {
        const det = d.details || {};
        fill(root, pageHead('fa.doc.' + kind, app.can(`${R}.view`) ? button('common.print', () => TAYL.ui.printFrom(`${base}/${d.id}/print?lang=${window.I18N.lang}`), 'btn small') : null,
          d.status === 'posted' && kind !== 'estimate_change' && app.can(kind === 'acquisition' ? 'fa_assets.reverse' : `${R}.reverse`) ? button('fa.reverse', () => reasonDialog('fa.reverse', async (v) => { await api.post(`${base}/${d.id}/reverse`, { ...v, idempotencyKey: ikey() }); toast(t('fa.reversedOk')); await app.refresh(); },
            [{ name: 'date', label: 'fa.col.reversalDate', type: 'date' }]), 'btn small danger') : null,
          d.assetId ? el('a', { class: 'btn small', href: `#/faAsset?id=${d.assetId}`, text: t('fa.openAsset') }) : null),
        panel(null, facts([['fa.col.document', ltr(d.number)], ['common.status', st('fa.dstatus.', d.status)], ['fa.col.date', ltr(d.docDate)], d.asset ? ['fa.col.asset', code(d.asset)] : null, d.project ? ['fa.col.project', code(d.project)] : null,
          d.amount !== '0' ? ['fa.col.amount', [num(d.amount), ' ', ltr(d.currency)]] : null, d.baseAmount ? ['fa.col.baseAmount', [num(d.baseAmount), ' ', ltr(d.baseCurrency)]] : null,
          d.purLine ? ['fa.col.purchaseLine', ltr(`${d.purLine.invoiceNumber} / ${d.purLine.lineNo}`)] : null, det.purchasingEntry ? ['fa.col.glNumber', ltr(det.purchasingEntry)] : null,
          det.depreciationToDate ? ['fa.col.depToDate', num(det.depreciationToDate)] : null, det.nbv != null ? ['fa.col.nbv', num(det.nbv)] : null, det.nbvBefore != null ? ['fa.col.nbvBefore', num(det.nbvBefore)] : null,
          det.amount != null ? ['fa.col.impairment', num(det.amount)] : null, det.gain != null ? ['fa.col.gain', num(det.gain)] : null, det.proceeds != null ? ['fa.col.proceeds', num(det.proceeds)] : null,
          det.effectiveDate ? ['fa.col.effectiveDate', ltr(det.effectiveDate)] : null, d.disposalReason ? ['fa.col.reason', t('fa.reason.' + d.disposalReason)] : null, d.reason ? ['fa.col.notes', d.reason] : null,
          ['fa.col.glNumber', ltr(d.glNumber)], ['fa.col.reversalGl', ltr(d.reversalGlNumber)], ['fa.col.reversalReason', d.reversalReason], ['fa.col.createdBy', d.createdBy], ['fa.col.approvedBy', d.approvedBy], ['fa.col.postedBy', d.postedBy]])),
        d.lines.length ? panel('fa.col.lines', table({ columns: [{ label: 'fa.col.asset', render: (l) => el('a', { href: `#/faAsset?id=${l.assetId}`, dir: 'ltr', text: l.code }) }, { label: 'fa.col.name', render: (l) => name(l) },
          { label: 'fa.col.amount', cls: 'num-col', render: (l) => num(l.amount) }], rows: d.lines })) : null,
        d.gl.length ? panel('fa.glLines', glTable(d.gl)) : null);
        return;
      }
      let cur = d;
      const extraLines = { lines: null };
      const f = form({ submitKey: 'fa.saveDraft', readOnly: !app.can(`${R}.create`) && !(kind === 'acquisition' && app.can('fa_assets.create')) && !(kind === 'estimate_change' && app.can('fa_assets.change_estimate')), fields: docFields(kind, d, m, p),
        async onSubmit(v) { const wasNew = !cur; await save(v); if (wasNew) go(self(cur.id)); else await wrap(preview)(); } });
      async function save(v = f.values()) {
        const b = clean(v);
        if (kind === 'improvement') b.capitalize = !!v.capitalize;
        if (b.lines !== undefined && !b.lines.length) delete b.lines;
        cur = cur ? await api.put(`${base}/${cur.id}`, b) : await api.post(base, b);
        history.replaceState(null, '', self(cur.id)); toast(t('common.saved'));
        return cur;
      }
      void extraLines;
      const pv = el('div');
      async function preview() {
        if (!cur || !['improvement', 'impairment', 'impairment_reversal', 'estimate_change', 'disposal'].includes(kind)) return;
        const r = await api.get(`${base}/${cur.id}/preview`);
        fill(pv, panel('fa.preview', facts([r.depreciationPeriod ? ['fa.col.depToDate', [num(r.depreciationToDate), ' (', ltr(`${r.depreciationPeriod.from} → ${r.depreciationPeriod.to}`), ')']] : ['fa.col.depToDate', num('0')],
          ['fa.col.cost', num(r.cost)], ['fa.col.accum', num(r.accum)], ['fa.col.impairment', num(r.impairment)], ['fa.col.nbv', num(r.nbv)],
          r.gain != null ? ['fa.col.gain', num(r.gain)] : null, r.impairmentAmount != null ? ['fa.col.impairment', num(r.impairmentAmount)] : null, r.error ? ['fa.col.notes', t('err.' + r.error)] : null])));
      }
      const actions = [
        cur && cur.status === 'draft' && m.settings.requireApproval ? act('fa.submit', async () => { await save(); await api.post(`${base}/${cur.id}/submit`, {}); go(self(cur.id)); }) : null,
        cur && cur.status === 'submitted' && app.can(`${R}.approve`) ? act('fa.approve', async () => { await api.post(`${base}/${cur.id}/approve`, {}); go(self(cur.id)); }) : null,
        app.can(DOC_POST[kind]) ? act('fa.post', async () => {
          const x = cur && cur.status === 'approved' ? cur : await save();
          if (!(await confirm(t('fa.confirmPost')))) return;
          const r = await api.post(`${base}/${x.id}/post`, { idempotencyKey: ikey() });
          toast(t('fa.postedOk', { number: r.number })); go(self(x.id));
        }, 'btn primary') : null,
        cur ? act('fa.preview', preview) : null,
        cur ? act('fa.cancelDoc', async () => { if (!(await confirm(t('fa.confirmCancel')))) return; await api.post(`${base}/${cur.id}/cancel`, {}); go('#/faDashboard'); }, 'btn danger') : null,
      ].filter(Boolean);
      fill(root, pageHead(d ? 'fa.doc.' + kind : 'fa.new.' + kind, d && d.assetId ? el('a', { class: 'btn small', href: `#/faAsset?id=${d.assetId}`, text: t('fa.openAsset') }) : null),
        el('p', { class: 'muted', text: t('fa.help.' + kind) }), d ? panel(null, facts([['common.status', st('fa.dstatus.', d.status)], ['fa.col.createdBy', d.createdBy]])) : null,
        panel(null, f.node, el('div', { class: 'form-actions start' }, actions)), pv);
      TAYL.keys.setPage([{ combo: 'Ctrl+S', labelKey: 'keys.save', run: wrap(() => save()) }]);
      if (cur) await wrap(preview)();
    },
  };
  const DOC_POST = { acquisition: 'fa_assets.capitalize', project_cost: 'fa_projects.post', capitalization: 'fa_projects.capitalize', improvement: 'fa_improvements.post', impairment: 'fa_impairments.post',
    impairment_reversal: 'fa_impairments.post', estimate_change: 'fa_assets.change_estimate', disposal: 'fa_disposals.post' };

  // ════════ المشروعات تحت التنفيذ ════════
  TAYL.views.faProjects = {
    key: 'nav.faProjects', perm: 'fa_projects.view',
    async render(root, app) {
      const holder = el('div');
      const brs = await branches(); const m = await meta();
      async function load() {
        const r = await api.get(`${F}/projects`);
        fill(holder, table({ columns: [{ label: 'fa.col.code', render: (x) => el('a', { href: `#/faProject?id=${x.id}`, dir: 'ltr', text: x.code }) }, { label: 'fa.col.name', render: (x) => name(x) },
          { label: 'fa.col.branch', render: (x) => ltr(x.branchCode) }, { label: 'fa.col.startDate', render: (x) => ltr(x.startDate) }, { label: 'fa.col.balance', cls: 'num-col', render: (x) => num(x.balance) },
          { label: 'common.status', render: (x) => st('fa.pstatus.', x.status) }], rows: r.items }));
      }
      const newProject = () => {
        const f = form({ submitKey: 'common.save', fields: [TAYL.fields.code(null, 30), ...TAYL.fields.names(null, 120),
          { name: 'branchId', label: 'fa.col.branch', type: 'select', numeric: true, required: true, value: brs[0] && brs[0].id, options: brs.map((b) => ({ value: String(b.id), label: `${b.code} — ${name(b)}` })) },
          { name: 'startDate', label: 'fa.col.startDate', type: 'date', required: true, value: m.today }, { name: 'costCenterId', label: 'fa.col.costCenter', type: 'combobox', source: S.cc },
          { name: 'cipAccountId', label: 'fa.col.cipAccount', type: 'combobox', source: S.account, hint: 'fa.cipHint' }, TAYL.fields.description(null)],
        async onSubmit(v) { const p = await api.post(`${F}/projects`, clean(v)); close(); go(`#/faProject?id=${p.id}`); }, onCancel: () => close() });
        const close = modal({ title: t('fa.new.project'), body: f.node });
      };
      fill(root, pageHead('nav.faProjects', app.can('fa_projects.create') ? button('fa.new.project', newProject, 'btn primary') : null), el('p', { class: 'muted', text: t('fa.help.projects') }), panel(null, holder));
      await load();
    },
  };
  TAYL.views.faProject = {
    key: 'nav.faProjects', perm: 'fa_projects.view',
    async render(root, app) {
      const p = await api.get(`${F}/projects/${params().get('id')}`);
      const open = p.status === 'open';
      fill(root, pageHead('nav.faProjects', open && app.can('fa_projects.create') ? button('fa.new.project_cost', () => go(`#/faDoc?kind=project_cost&projectId=${p.id}`), 'btn small') : null,
        open && app.can('fa_projects.create') ? button('fa.new.capitalization', () => go(`#/faDoc?kind=capitalization&projectId=${p.id}`), 'btn primary') : null,
        open && app.can('fa_assets.create') ? button('fa.new.asset', () => go(`#/faNewAsset`), 'btn small') : null,
        open && app.can('fa_projects.update') ? button('fa.cancelProject', () => reasonDialog('fa.cancelProject', async (v) => { await api.post(`${F}/projects/${p.id}/cancel`, v); await app.refresh(); }), 'btn small danger') : null,
        el('a', { class: 'btn small', href: '#/faProjects', text: t('fa.backToList') })),
      panel(null, facts([['fa.col.code', ltr(p.code)], ['fa.col.name', name(p)], ['common.status', st('fa.pstatus.', p.status)], ['fa.col.startDate', ltr(p.startDate)], ['fa.col.cipAccount', p.cipAccount ? code(p.cipAccount) : ''],
        ['fa.col.costs', num(p.costs)], ['fa.col.capitalized', num(p.capitalized)], ['fa.col.balance', [num(p.balance), ' ', ltr(p.baseCurrency)]]])),
      panel('fa.projectTxns', table({ columns: [{ label: 'fa.col.date', render: (x) => ltr(x.date) }, { label: 'fa.col.kind', render: (x) => [t('fa.ptxn.' + x.kind), x.fromPurchase ? [' ', badge('fa.fromPurchase', '')] : null] },
        { label: 'fa.col.document', render: (x) => el('a', { href: `#/faDoc?kind=${x.kind === 'capitalization' ? 'capitalization' : 'project_cost'}&id=${x.docId}`, dir: 'ltr', text: x.document }) },
        { label: 'fa.col.glNumber', render: (x) => ltr(x.glNumber) }, { label: 'fa.col.amount', cls: 'num-col', render: (x) => num(x.amount) }, { label: 'fa.col.description', render: (x) => x.description || '' }], rows: p.txns })),
      panel('fa.projectAssets', table({ columns: [{ label: 'fa.col.code', render: (a) => el('a', { href: `#/faAsset?id=${a.id}`, dir: 'ltr', text: a.code }) }, { label: 'fa.col.name', render: (a) => name(a) },
        { label: 'common.status', render: (a) => st('fa.status.', a.status) }], rows: p.assets })));
    },
  };

  // ════════ الإهلاك ════════
  TAYL.views.faSchedule = {
    key: 'nav.faSchedule', perm: 'fa_assets.view',
    async render(root) {
      const cb = TAYL.combobox.create({ source: S.allAssets, value: params().get('assetId') ? cbVal(Number(params().get('assetId'))) : null, label: t('fa.col.asset') });
      const out = el('div');
      const show = wrap(async () => { if (!cb.value) return; const r = await api.get(`${F}/assets/${cb.value.id}/schedule`); fill(out, panel(null, scheduleTable(r.rows))); });
      cb.input.addEventListener('change', show);
      fill(root, pageHead('nav.faSchedule'), el('p', { class: 'muted', text: t('fa.help.schedule') }), panel(null, el('div', { class: 'filters' }, cb.node, button('fa.show', show, 'btn small primary'))), out);
      if (cb.value) await show();
    },
  };
  TAYL.views.faDepRun = {
    key: 'nav.faDepRun', perm: 'fa_depreciation.run',
    async render(root, app) {
      const m = await meta(); const brs = await branches();
      const prev = new Date(Date.parse(m.today.slice(0, 8) + '01T00:00:00Z') - 86400000).toISOString().slice(0, 7);
      const period = el('input', { type: 'month', value: m.today.slice(8) === String(new Date(Date.UTC(Number(m.today.slice(0, 4)), Number(m.today.slice(5, 7)), 0)).getUTCDate()) ? m.today.slice(0, 7) : prev, 'aria-label': t('fa.col.period') });
      const branch = select([{ value: '', label: t('ledger.allBranches') }, ...brs.map((b) => ({ value: String(b.id), label: b.code }))], '', { 'aria-label': t('fa.col.branch') });
      const category = TAYL.combobox.create({ source: S.category, value: null, label: t('fa.col.category') });
      const out = el('div');
      const body = () => clean({ period: period.value, branchId: branch.value ? Number(branch.value) : '', categoryId: category.value ? category.value.id : '' });
      const doPreview = wrap(async () => {
        const r = await api.post(`${F}/depreciation/preview`, body());
        fill(out, panel('fa.preview', facts([['fa.col.period', ltr(`${r.period} (${r.periodEnd})`)], ['fa.col.eligible', ltr(r.eligible)], ['fa.col.count', ltr(r.assets)], ['fa.col.depreciation', [num(r.total), ' ', ltr(r.baseCurrency)]]]),
          table({ columns: [{ label: 'fa.col.role', render: (x) => t('fa.role.' + x.role) }, { label: 'fa.col.account', render: (x) => `${x.code} — ${name(x)}` }, { label: 'fa.col.debit', cls: 'num-col', render: (x) => num(x.debit) }, { label: 'fa.col.credit', cls: 'num-col', render: (x) => num(x.credit) }], rows: r.accounts }),
          table({ columns: [{ label: 'fa.col.code', render: (x) => el('a', { href: `#/faAsset?id=${x.assetId}`, dir: 'ltr', text: x.code }) }, { label: 'fa.col.name', render: (x) => name(x) }, { label: 'fa.col.from', render: (x) => ltr(x.from) },
            { label: 'fa.col.to', render: (x) => ltr(x.to) }, { label: 'fa.col.method', render: (x) => t('fa.method.' + x.basis.method) }, { label: 'fa.col.nbvStart', cls: 'num-col', render: (x) => num(x.nbvBefore) },
            { label: 'fa.col.depreciation', cls: 'num-col', render: (x) => [num(x.amount), x.suspended ? [' ', badge('fa.suspended', 'warn')] : null] }, { label: 'fa.col.nbvAfter', cls: 'num-col', render: (x) => num(x.nbvAfter) }], rows: r.lines }),
          r.truncated ? el('p', { class: 'muted', text: t('fa.truncated') }) : null,
          app.can('fa_depreciation.post') && r.assets ? el('div', { class: 'form-actions start' }, button('fa.postRun', wrap(async () => {
            if (!(await confirm(t('fa.confirmRun', { n: r.assets, total: dec(r.total) })))) return;
            const x = await api.post(`${F}/depreciation/runs`, { ...body(), idempotencyKey: ikey() });
            toast(t('fa.postedOk', { number: x.number })); go(`#/faRun?id=${x.id}`);
          }), 'btn primary')) : null));
      });
      fill(root, pageHead('nav.faDepRun'), el('p', { class: 'muted', text: t('fa.help.depRun') }), panel(null, el('div', { class: 'filters' }, period, branch, category.node, button('fa.preview', doPreview, 'btn small primary'))), out);
    },
  };
  TAYL.views.faDepRuns = {
    key: 'nav.faDepRuns', perm: 'fa_depreciation.view',
    async render(root) {
      const r = await api.get(`${F}/depreciation/runs`);
      fill(root, pageHead('nav.faDepRuns'), panel(null, table({ columns: [{ label: 'fa.col.document', render: (x) => el('a', { href: `#/faRun?id=${x.id}`, dir: 'ltr', text: x.number }) }, { label: 'fa.col.period', render: (x) => ltr(x.period) },
        { label: 'fa.col.count', render: (x) => ltr(x.assets) }, { label: 'fa.col.depreciation', cls: 'num-col', render: (x) => num(x.total) }, { label: 'fa.col.createdBy', render: (x) => x.createdBy || '' },
        { label: 'common.status', render: (x) => st('fa.dstatus.', x.status) }], rows: r.items })));
    },
  };
  TAYL.views.faRun = {
    key: 'nav.faDepRuns', perm: 'fa_depreciation.view',
    async render(root, app) {
      const r = await api.get(`${F}/depreciation/runs/${params().get('id')}`);
      fill(root, pageHead('nav.faDepRuns', r.status === 'posted' && app.can('fa_depreciation.reverse') ? button('fa.reverse', () => reasonDialog('fa.reverse', async (v) => { await api.post(`${F}/depreciation/runs/${r.id}/reverse`, { ...v, idempotencyKey: ikey() }); toast(t('fa.reversedOk')); await app.refresh(); }), 'btn small danger') : null,
        el('a', { class: 'btn small', href: '#/faDepRuns', text: t('fa.backToList') })),
      panel(null, facts([['fa.col.document', ltr(r.number)], ['common.status', st('fa.dstatus.', r.status)], ['fa.col.period', ltr(`${r.period} (${r.periodEnd})`)], ['fa.col.count', ltr(r.assets)],
        ['fa.col.depreciation', [num(r.total), ' ', ltr(r.baseCurrency)]], ['fa.col.glNumber', el('span', null, r.journals.map((j) => el('a', { href: `#/journalRegister?number=${encodeURIComponent(j.glNumber)}`, dir: 'ltr', text: j.glNumber + ' ' })))],
        ['fa.col.reversalReason', r.reversalReason], ['fa.col.createdBy', r.createdBy]])),
      r.gl.length ? panel('fa.glLines', glTable(r.gl)) : null,
      panel('fa.col.lines', table({ columns: [{ label: 'fa.col.code', render: (x) => el('a', { href: `#/faAsset?id=${x.assetId}`, dir: 'ltr', text: x.code }) }, { label: 'fa.col.name', render: (x) => name(x) },
        { label: 'fa.col.from', render: (x) => ltr(x.from) }, { label: 'fa.col.to', render: (x) => ltr(x.to) }, { label: 'fa.col.nbvStart', cls: 'num-col', render: (x) => num(x.basis.nbvStart) },
        { label: 'fa.col.depreciation', cls: 'num-col', render: (x) => [num(x.amount), x.active ? null : [' ', badge('fa.reversedTag', 'muted')]] }], rows: r.lines })));
    },
  };

  // ════════ النقل ════════
  TAYL.views.faTransfers = {
    key: 'nav.faTransfers', perm: 'fa_transfers.view',
    async render(root, app) {
      const r = await api.get(`${F}/transfers`);
      fill(root, pageHead('nav.faTransfers', app.can('fa_transfers.create') ? button('fa.new.transfer', () => go('#/faTransfer'), 'btn primary') : null), el('p', { class: 'muted', text: t('fa.help.transfer') }),
        panel(null, table({ columns: [{ label: 'fa.col.document', render: (x) => el('a', { href: `#/faTransfer?id=${x.id}`, dir: 'ltr', text: x.number || `${t('fa.dstatus.draft')} #${x.id}` }) },
          { label: 'fa.col.date', render: (x) => ltr(x.transferDate) }, { label: 'fa.col.asset', render: (x) => ltr(x.assetCode) }, { label: 'fa.col.fromBranch', render: (x) => ltr(x.fromBranch) }, { label: 'fa.col.toBranch', render: (x) => ltr(x.toBranch) },
          { label: 'fa.col.toCustodian', render: (x) => x.toCustodian || '' }, { label: 'common.status', render: (x) => st('fa.dstatus.', x.status) }], rows: r.items })));
    },
  };
  TAYL.views.faTransfer = {
    key: 'nav.faTransfers', perm: 'fa_transfers.view',
    async render(root, app) {
      const p = params(); const id = p.get('id');
      const x = id ? await api.get(`${F}/transfers/${id}`) : null;
      const m = await meta(); const brs = await branches();
      const self = (i) => `#/faTransfer?id=${i}`;
      const act = (key, fn, cls = 'btn small') => button(key, wrap(fn), cls);
      if (x && ['posted', 'cancelled'].includes(x.status)) {
        const side = (s) => [s.branch ? s.branch.code : '', s.department ? s.department.code : '', s.section ? s.section.code : '', s.location ? s.location.code : '', s.costCenter ? s.costCenter.code : '', s.custodian || ''].filter(Boolean).join(' / ');
        fill(root, pageHead('nav.faTransfers', el('a', { class: 'btn small', href: '#/faTransfers', text: t('fa.backToList') })),
          panel(null, facts([['fa.col.document', ltr(x.number)], ['common.status', st('fa.dstatus.', x.status)], ['fa.col.asset', code(x.asset)], ['fa.col.date', ltr(x.transferDate)], ['fa.col.from', side(x.from)], ['fa.col.to', side(x.to)],
            ['fa.col.reason', x.reason], ['fa.col.requestedBy', x.requestedBy], ['fa.col.approvedBy', x.approvedBy], ['fa.col.glNumber', ltr(x.glNumbers.join(' / '))]])), x.gl.length ? panel('fa.glLines', glTable(x.gl)) : null);
        return;
      }
      let cur = x;
      const f = form({ submitKey: 'fa.saveDraft', fields: [
        { name: 'assetId', label: 'fa.col.asset', type: 'combobox', source: S.asset, required: true, disabled: !!x, value: x ? cbVal(x.assetId, code(x.asset)) : (p.get('assetId') ? cbVal(Number(p.get('assetId'))) : null) },
        { name: 'transferDate', label: 'fa.col.date', type: 'date', required: true, value: x ? x.transferDate : m.today },
        { name: 'toBranchId', label: 'fa.col.toBranch', type: 'select', numeric: true, value: x ? x.toBranchId : '', options: [{ value: '', label: t('fa.unchanged') }, ...brs.map((b) => ({ value: String(b.id), label: `${b.code} — ${name(b)}` }))] },
        { name: 'toDepartmentId', label: 'fa.col.department', type: 'combobox', source: S.department, value: x ? cbVal(x.toDepartmentId) : null },
        { name: 'toSectionId', label: 'fa.col.section', type: 'combobox', source: S.section, value: x ? cbVal(x.toSectionId) : null },
        { name: 'toLocationId', label: 'fa.col.location', type: 'combobox', source: S.location, value: x ? cbVal(x.toLocationId) : null },
        { name: 'toCostCenterId', label: 'fa.col.costCenter', type: 'combobox', source: S.cc, value: x ? cbVal(x.toCostCenterId) : null },
        { name: 'toCustodian', label: 'fa.col.toCustodian', value: x ? x.toCustodian : '' }, { name: 'reason', label: 'fa.col.reason', type: 'textarea', required: true, value: x ? x.reason : '' },
      ], async onSubmit(v) { const wasNew = !cur; await save(v); if (wasNew) go(self(cur.id)); } });
      async function save(v = f.values()) {
        const b = clean(v); if (cur) delete b.assetId;
        cur = cur ? await api.put(`${F}/transfers/${cur.id}`, b) : await api.post(`${F}/transfers`, b);
        history.replaceState(null, '', self(cur.id)); toast(t('common.saved')); return cur;
      }
      fill(root, pageHead(x ? 'fa.editTransfer' : 'fa.new.transfer', el('a', { class: 'btn small', href: '#/faTransfers', text: t('fa.backToList') })), el('p', { class: 'muted', text: t('fa.help.transfer') }),
        x ? panel(null, facts([['common.status', st('fa.dstatus.', x.status)], ['fa.col.requestedBy', x.requestedBy]])) : null,
        panel(null, f.node, el('div', { class: 'form-actions start' },
          cur && cur.status === 'draft' && m.settings.requireApproval ? act('fa.submit', async () => { await save(); await api.post(`${F}/transfers/${cur.id}/submit`, {}); go(self(cur.id)); }) : null,
          cur && cur.status === 'submitted' && app.can('fa_transfers.approve') ? act('fa.approve', async () => { await api.post(`${F}/transfers/${cur.id}/approve`, {}); go(self(cur.id)); }) : null,
          app.can('fa_transfers.post') ? act('fa.post', async () => { const y = cur && cur.status === 'approved' ? cur : await save(); if (!(await confirm(t('fa.confirmPost')))) return; const r = await api.post(`${F}/transfers/${y.id}/post`, { idempotencyKey: ikey() }); toast(t('fa.postedOk', { number: r.number })); go(self(y.id)); }, 'btn primary') : null,
          cur && app.can('fa_transfers.cancel') ? act('fa.cancelDoc', async () => { await api.post(`${F}/transfers/${cur.id}/cancel`, {}); go('#/faTransfers'); }, 'btn danger') : null)));
    },
  };

  // ════════ الجرد ════════
  TAYL.views.faCounts = {
    key: 'nav.faCounts', perm: 'fa_counts.view',
    async render(root, app) {
      const r = await api.get(`${F}/counts`); const brs = await branches(); const m = await meta();
      const newCount = () => {
        const f = form({ submitKey: 'fa.new.count', fields: [{ name: 'branchId', label: 'fa.col.branch', type: 'select', numeric: true, required: true, value: brs[0] && brs[0].id, options: brs.map((b) => ({ value: String(b.id), label: `${b.code} — ${name(b)}` })) },
          { name: 'locationId', label: 'fa.col.location', type: 'combobox', source: S.location }, { name: 'categoryId', label: 'fa.col.category', type: 'combobox', source: S.category },
          { name: 'countDate', label: 'fa.col.date', type: 'date', required: true, value: m.today }, { name: 'notes', label: 'fa.col.notes', type: 'textarea' }],
        async onSubmit(v) { const c = await api.post(`${F}/counts`, clean(v)); close(); go(`#/faCount?id=${c.id}`); }, onCancel: () => close() });
        const close = modal({ title: t('fa.new.count'), body: f.node });
      };
      fill(root, pageHead('nav.faCounts', app.can('fa_counts.create') ? button('fa.new.count', newCount, 'btn primary') : null), el('p', { class: 'muted', text: t('fa.help.count') }),
        panel(null, table({ columns: [{ label: 'fa.col.document', render: (c) => el('a', { href: `#/faCount?id=${c.id}`, dir: 'ltr', text: c.number }) }, { label: 'fa.col.date', render: (c) => ltr(c.countDate) },
          { label: 'fa.col.branch', render: (c) => ltr(c.branchCode) }, { label: 'fa.col.count', render: (c) => ltr(c.lines) }, { label: 'fa.col.differences', render: (c) => ltr(c.differences) },
          { label: 'common.status', render: (c) => st('fa.cstatus.', c.status) }], rows: r.items })));
    },
  };
  TAYL.views.faCount = {
    key: 'nav.faCounts', perm: 'fa_counts.view',
    async render(root, app) {
      const c = await api.get(`${F}/counts/${params().get('id')}`);
      const open = c.status === 'open' && app.can('fa_counts.count');
      let busy = false;
      const step = (fn) => async () => { if (busy) return; busy = true; try { await fn(); await app.refresh(); } catch (e) { toast(errorText(e) + detail(e), 'bad'); } finally { busy = false; } };
      const rec = (l, found) => step(() => api.post(`${F}/counts/${c.id}/lines`, { lineId: l.id, found }));
      const editLine = (l) => {
        const f = form({ submitKey: 'common.save', fields: [{ name: 'found', label: 'fa.col.found', type: 'checkbox', value: l.found !== false }, { name: 'foundLocationId', label: 'fa.col.foundLocation', type: 'combobox', source: S.location, value: cbVal(l.foundLocationId) },
          { name: 'foundCustodian', label: 'fa.col.foundCustodian', value: l.foundCustodian || '' }, { name: 'foundCondition', label: 'fa.col.condition', type: 'select', value: l.foundCondition || '', options: [{ value: '', label: '—' }, ...['good', 'damaged', 'idle', 'needs_repair'].map((x) => ({ value: x, label: t('fa.cond.' + x) }))] },
          { name: 'needsReview', label: 'fa.result.needs_review', type: 'checkbox', value: l.result === 'needs_review' }, { name: 'notes', label: 'fa.col.notes', type: 'textarea', value: l.notes || '' }],
        async onSubmit(v) { await api.post(`${F}/counts/${c.id}/lines`, { lineId: l.id, ...clean(v), found: !!v.found, needsReview: !!v.needsReview }); close(); await app.refresh(); }, onCancel: () => close() });
        const close = modal({ title: `${l.code} — ${name(l)}`, body: f.node });
      };
      const addUnregistered = () => {
        const f = form({ submitKey: 'fa.addUnregistered', fields: [{ name: 'description', label: 'fa.col.description', required: true }, { name: 'serialNo', label: 'fa.col.serialNo', dir: 'ltr' },
          { name: 'foundLocationId', label: 'fa.col.foundLocation', type: 'combobox', source: S.location }, { name: 'foundCustodian', label: 'fa.col.foundCustodian' }, { name: 'notes', label: 'fa.col.notes', type: 'textarea' }],
        async onSubmit(v) { await api.post(`${F}/counts/${c.id}/lines`, clean(v)); close(); await app.refresh(); }, onCancel: () => close() });
        const close = modal({ title: t('fa.addUnregistered'), body: f.node });
      };
      fill(root, pageHead('nav.faCounts',
        open ? button('fa.addUnregistered', addUnregistered, 'btn small') : null,
        open ? button('fa.submitCount', step(async () => { const pend = c.lines.filter((l) => l.result === 'not_counted').length; if (pend && !(await confirm(t('fa.confirmMissing', { n: pend })))) return; await api.post(`${F}/counts/${c.id}/submit`, { markMissing: true }); }), 'btn primary') : null,
        c.status === 'review' && app.can('fa_counts.approve') ? button('fa.reopenCount', step(() => api.post(`${F}/counts/${c.id}/reopen`, {})), 'btn small') : null,
        c.status === 'review' && app.can('fa_counts.approve') ? button('fa.approveCount', step(() => api.post(`${F}/counts/${c.id}/approve`, {})), 'btn primary') : null,
        el('a', { class: 'btn small', href: '#/faCounts', text: t('fa.backToList') })),
      el('p', { class: 'muted', text: t('fa.help.countNoChange') }),
      panel(null, facts([['fa.col.document', ltr(c.number)], ['common.status', st('fa.cstatus.', c.status)], ['fa.col.date', ltr(c.countDate)], ['fa.col.createdBy', c.createdBy], ['fa.col.approvedBy', c.approvedBy],
        ...Object.entries(c.summary).map(([k, v]) => ['fa.result.' + k, ltr(v)])])),
      panel(null, table({ columns: [{ label: 'fa.col.code', render: (l) => (l.assetId ? el('a', { href: `#/faAsset?id=${l.assetId}`, dir: 'ltr', text: l.code }) : badge('fa.result.unregistered', 'bad')) },
        { label: 'fa.col.name', render: (l) => (l.assetId ? name(l) : l.description) }, { label: 'fa.col.expectedLocation', render: (l) => ltr(l.expectedLocation) }, { label: 'fa.col.foundLocation', render: (l) => ltr(l.foundLocation) },
        { label: 'fa.col.expectedCustodian', render: (l) => l.expectedCustodian || '' }, { label: 'fa.col.foundCustodian', render: (l) => l.foundCustodian || '' },
        { label: 'fa.col.result', render: (l) => st('fa.result.', l.result) },
        { label: 'common.actions', render: (l) => (open && l.assetId ? [button('fa.found', rec(l, true), 'btn small'), button('fa.missing', rec(l, false), 'btn small'), button('common.edit', () => editLine(l), 'btn small')] : '') }], rows: c.lines })));
    },
  };

  // ════════ التقارير وحركة الأصل ════════
  function reportTable(r) {
    const fmt = (c, v) => {
      if (v == null || v === '') return '';
      if (c.type === 'amount') return num(v);
      if (c.type === 'int') return ltr(String(v));
      if (typeof v === 'object' && 'ar' in v) return name({ nameAr: v.ar, nameEn: v.en });
      if (c.i18n) return t(c.i18n + v);
      return /^\d{4}-\d{2}-\d{2}/.test(String(v)) ? ltr(v) : String(v);
    };
    const link = (row) => (row.doc ? { asset: `#/faAsset?id=${row.doc.id}`, document: `#/faDoc?kind=${row.kind || ''}&id=${row.doc.id}`, project: `#/faProject?id=${row.doc.id}`, count: `#/faCount?id=${row.doc.id}` }[row.doc.type] : null);
    const cols = r.columns.map((c, i) => ({ label: c.label, cls: ['amount', 'int'].includes(c.type) ? 'num-col' : null,
      render: (row) => (row.__total && i === 0 ? el('strong', { text: t('fa.total') })
        : c.key === 'glNumber' && row.glNumber ? el('a', { href: `#/journalRegister?number=${encodeURIComponent(row.glNumber)}`, dir: 'ltr', text: row.glNumber })
          : i === 0 && link(row) && row.doc.type !== 'document' ? el('a', { href: link(row) }, fmt(c, row[c.key])) : fmt(c, row[c.key])) }));
    const rows = [...r.rows];
    if (Object.keys(r.totals || {}).length) rows.push({ __total: true, ...Object.fromEntries(r.columns.map((c, i) => [c.key, i === 0 ? '' : r.totals[c.key] ?? ''])) });
    return el('div', null, r.ok === false ? el('p', { class: 'notice warn', text: t('fa.reconDiff') }) : r.ok === true ? el('p', { class: 'notice', text: t('fa.reconOk') }) : null, table({ columns: cols, rows }));
  }
  const FILTERS = (name) => {
    if (['additions', 'disposals', 'depreciation-schedule', 'depreciation-expense', 'improvements', 'impairments', 'disposal-gains', 'movement', 'depreciation-by-cost-center'].includes(name)) return ['branchId', 'categoryId', 'costCenterId', 'q', 'from', 'to'];
    if (name === 'asset-history') return ['assetId'];
    if (['counts', 'count-differences', 'projects', 'under-construction'].includes(name)) return ['branchId'];
    if (name === 'gl-reconciliation') return ['branchId', 'asOf'];
    if (name === 'dashboard') return ['branchId', 'from', 'to'];
    return ['branchId', 'categoryId', 'costCenterId', 'status', 'q', 'asOf'];
  };
  function reportScreen({ key, fixed }) {
    return {
      key, perm: 'fa_reports.view',
      async render(root, app) {
        const m = await meta(); const p = params(); const brs = await branches();
        const reportSel = select((fixed || m.reports).map((r) => ({ value: r, label: t('fa.report.' + r) })), p.get('report') || (fixed ? fixed[0] : 'register'), { 'aria-label': t('fa.report'), id: 'fa-report' });
        const ctl = {
          branchId: select([{ value: 'all', label: t('ledger.allBranches') }, ...brs.map((b) => ({ value: String(b.id), label: b.code }))], 'all', { 'aria-label': t('fa.col.branch') }),
          categoryId: TAYL.combobox.create({ source: S.category, value: null, label: t('fa.col.category') }), costCenterId: TAYL.combobox.create({ source: S.cc, value: null, label: t('fa.col.costCenter') }),
          assetId: TAYL.combobox.create({ source: S.allAssets, value: p.get('assetId') ? cbVal(Number(p.get('assetId'))) : null, label: t('fa.col.asset') }),
          status: select([{ value: '', label: t('common.allStatuses') }, ...m.statuses.map((s) => ({ value: s, label: t('fa.status.' + s) }))], '', { 'aria-label': t('common.status') }),
          q: el('input', { type: 'search', placeholder: t('fa.searchAssets'), 'aria-label': t('common.search') }),
          from: el('input', { type: 'date', 'aria-label': t('fa.col.from'), value: m.today.slice(0, 4) + '-01-01' }), to: el('input', { type: 'date', 'aria-label': t('fa.col.to'), value: m.today }),
          asOf: el('input', { type: 'date', 'aria-label': t('fa.col.asOf'), value: m.today }),
        };
        const labelOf = { from: 'fa.col.from', to: 'fa.col.to', asOf: 'fa.col.asOf' };
        const filterBox = el('div', { class: 'filters' }); const out = el('div');
        const node = (k) => (ctl[k].node || ctl[k]);
        function drawFilters() { fill(filterBox, fixed && fixed.length === 1 ? null : reportSel, FILTERS(reportSel.value).map((k) => (labelOf[k] ? el('label', { class: 'inline' }, t(labelOf[k]), ' ', node(k)) : node(k))), button('fa.show', wrap(run), 'btn small primary')); }
        function query() { const q = {}; for (const k of FILTERS(reportSel.value)) { const c = ctl[k]; const v = c.input ? (c.value ? c.value.id : '') : c.value; if (v) q[k] = String(v); } return new URLSearchParams(q).toString(); }
        async function run() {
          const qs = query();
          const r = await api.get(`${F}/reports/${reportSel.value}?${qs}`);
          fill(out, panel(null, el('div', { class: 'form-actions start' },
            app.can('fa_reports.print') ? button('common.print', () => TAYL.ui.printFrom(`${F}/reports/${reportSel.value}/print?${qs}&lang=${window.I18N.lang}`), 'btn small') : null,
            app.can('fa_reports.export') ? button('common.export', () => TAYL.ui.download(`${F}/reports/${reportSel.value}/export.xlsx?${qs}&lang=${window.I18N.lang}`, `${reportSel.value}.xlsx`), 'btn small') : null), reportTable(r)));
        }
        reportSel.addEventListener('change', () => { drawFilters(); fill(out); });
        drawFilters();
        fill(root, pageHead(key), panel(null, filterBox), out);
        if (reportSel.value !== 'asset-history' || ctl.assetId.value) await wrap(run)();
      },
    };
  }
  TAYL.views.faReports = reportScreen({ key: 'nav.faReports' });
  TAYL.views.faHistory = reportScreen({ key: 'nav.faHistory', fixed: ['asset-history'] });

  // من القيد إلى مستند الأصول
  TAYL.views.faJournal = {
    key: 'nav.faDashboard', perm: ['fa_assets.view', 'fa_reports.view'],
    async render(root) {
      const r = await api.get(`${F}/journals/${params().get('id')}`);
      const h = r.kind === 'depreciation' ? `#/faRun?id=${r.id}` : r.kind === 'transfer' ? `#/faTransfer?id=${r.id}` : `#/faDoc?kind=${r.kind}&id=${r.id}`;
      history.replaceState(null, '', h); go(h); fill(root);
    },
  };

  // ════════ الإعدادات ════════
  TAYL.views.faSettings = {
    key: 'nav.faSettings', perm: ['fa_settings.view', 'fa_settings.manage'],
    async render(root, app) {
      const s = await api.get(`${F}/settings`);
      const can = app.can('fa_settings.manage');
      const f1 = form({ readOnly: !can, submitKey: 'common.save', fields: Object.keys(s.accounts).map((k) => ({ name: k, label: 'fa.set.' + k, type: 'combobox', source: S.account, value: s.accounts[k] ? cbVal(s.accounts[k], s.accountLabels[k] && s.accountLabels[k].code) : null })),
        async onSubmit(v) { await api.put(`${F}/settings`, { accounts: v }); toast(t('common.saved')); metaCache = null; } });
      const f2 = form({ readOnly: !can, submitKey: 'common.save', fields: [
        { name: 'convention', label: 'fa.set.convention', type: 'select', value: s.convention, disabled: s.depreciationStarted, hint: s.depreciationStarted ? 'fa.set.conventionLocked' : 'fa.set.conventionHint', options: ['daily', 'full_month', 'next_month'].map((x) => ({ value: x, label: t('fa.conv.' + x) })) },
        { name: 'idlePolicy', label: 'fa.set.idlePolicy', type: 'select', value: s.idlePolicy, options: ['continue', 'suspend'].map((x) => ({ value: x, label: t('fa.idle.' + x) })), hint: 'fa.set.idleHint' },
        { name: 'requireApproval', label: 'fa.set.requireApproval', type: 'checkbox', value: s.requireApproval }],
      async onSubmit(v) { const b = { ...v }; if (s.depreciationStarted) delete b.convention; await api.put(`${F}/settings`, b); toast(t('common.saved')); metaCache = null; } });
      fill(root, pageHead('nav.faSettings', app.can('fa_categories.view') ? el('a', { class: 'btn small', href: '#/faCategories', text: t('nav.faCategories') }) : null,
        app.can('fa_locations.view') ? el('a', { class: 'btn small', href: '#/faLocations', text: t('nav.faLocations') }) : null),
      panel('fa.accountingSettings', el('p', { class: 'muted', text: t('fa.accountingIntro') }), f1.node), panel('fa.policies', el('p', { class: 'muted', text: t('fa.policiesIntro') }), f2.node));
    },
  };
})();
