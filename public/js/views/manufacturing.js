'use strict';
/*
 * التصنيع ومحاسبة التكاليف الصناعية (المرحلة 11): لوحة المتابعة، دليل المنتجات الصناعية، قوائم المواد وإصداراتها، المراحل ومراكز الإنتاج،
 * أوامر الإنتاج وتفاصيلها، تخطيط احتياجات المواد، صرف الخامات ومرتجعاتها، العمالة، التكاليف غير المباشرة وتحميلها، WIP، استلام الإنتاج،
 * الثانوي والهالك، حساب التكلفة، الانحرافات، الإعدادات، ومركز التقارير.
 * كل قيمة عشرية نص من الخادم (لا Number في الحساب)، وكل تحقق نهائي في الخادم؛ الأزرار تظهر حسب الحالة والصلاحية فقط.
 */
window.TAYL = window.TAYL || {};
TAYL.views = TAYL.views || {};
(() => {
  const { el, t, fill, panel, pageHead, button, badge, toast, errorText, name, modal, form, table } = TAYL.ui;
  const api = TAYL.api;
  const B = '/api/manufacturing';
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
  const AMT = 2; const UC = 4;
  const detailText = (e) => {
    const d = e && e.details; if (!d) return '';
    const parts = [];
    if (d.line) parts.push(`${t('mfg.col.line')} ${d.line}`);
    for (const k of ['item', 'number', 'document', 'receipt', 'return', 'stage', 'workCenter']) if (d[k]) parts.push(String(d[k]));
    if (d.available) parts.push(`${t('mfg.available')}: ${d.available}`);
    if (d.remaining) parts.push(`${t('mfg.col.remaining')}: ${d.remaining}`);
    if (d.path) parts.push(d.path.join(' → '));
    if (d.issues) parts.push(d.issues.map((x) => x.item).join(', '));
    return parts.length ? ` (${parts.join(' — ')})` : '';
  };
  const wrap = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(errorText(e) + detailText(e), 'bad'); } };
  const select = (opts, value, attrs = {}) => { const s = el('select', attrs, opts.map((o) => el('option', { value: o.value, text: o.label }))); if (value !== undefined && value !== null) s.value = String(value); return s; };
  const src = (p, extra = 'usable=1') => TAYL.combobox.lookupSource(`${B}/${p}`, extra);
  const S = {
    product: src('products'), producible: src('products', 'usable=1&roles=finished,semi_finished'), item: src('ref/items'), account: src('ref/accounts'), cc: src('ref/cost-centers'),
    wc: src('work-centers'), stage: src('stages'), unit: src('ref/units'),
  };
  const cbVal = (id, label) => (id ? { id, label: label || '#' + id } : null);
  const cb = (source, value, labelKey, onChange) => TAYL.combobox.create({ source, value, label: t(labelKey), onChange });
  const v0 = (x) => (x && x.value ? x.value.id : null);
  const dateIn = (v) => el('input', { type: 'date', value: v || '' });
  const TONE = { approved: 'ok', planned: 'ok', in_progress: 'warn', partial: 'warn', completed: 'ok', closed: 'muted', cancelled: 'muted', reversed: 'muted', draft: 'warn', posted: 'ok', inactive: 'muted' };
  const st = (s) => badge('mfg.status.' + s, TONE[s] || 'muted');
  const facts = (pairs) => el('dl', { class: 'facts inv-facts' }, pairs.filter(Boolean).map(([k, v]) => el('div', null, el('dt', { text: t(k) }), el('dd', null, v == null || v === '' ? '—' : v))));
  const ltr = (s) => el('span', { dir: 'ltr', text: s == null ? '' : String(s) });
  const code = (x) => (x ? `${x.code} — ${name(x)}` : '');
  const branches = () => api.get(`${B}/ref/branches`);
  const warehouses = async () => (await api.get(`${B}/ref/warehouses/lookup?usable=1`)).items;
  const whSel = (whs, value, empty = false) => select([...(empty ? [{ value: '', label: '—' }] : []), ...whs.map((w) => ({ value: String(w.id), label: `${w.code} — ${name(w)}` }))], value);
  const back = (href, key = 'mfg.backToList') => el('a', { class: 'btn small', href, text: t(key) });
  const link = (view, id, text) => el('a', { href: `#/${view}?id=${id}`, dir: 'ltr', text });
  const reasonDialog = (titleKey, onSubmit, extraFields = []) => {
    const f = form({ submitKey: titleKey, fields: [{ name: 'reason', label: 'mfg.reason', type: 'textarea', required: true, full: true }, ...extraFields],
      async onSubmit(v) { await onSubmit(v); close(); }, onCancel: () => close() });
    const close = modal({ title: t(titleKey), body: f.node });
  };
  const reverseBtn = (app, perm, url, after) => (app.can(perm) ? button('mfg.reverse', () => reasonDialog('mfg.reverse', async (v) => {
    const r = await api.post(url, { reason: v.reason, ...(v.date ? { date: v.date } : {}), idempotencyKey: ikey() });
    toast(t('mfg.reversedOk', { number: r.number || '' })); after();
  }, [{ name: 'date', label: 'mfg.reverseDate', type: 'date', hint: 'mfg.reverseDateHint' }]), 'btn small danger') : null);
  const historyPanel = (h) => (h && h.length ? panel('mfg.history', table({ columns: [
    { label: 'mfg.col.date', render: (x) => ltr(x.at.slice(0, 16).replace('T', ' ')) }, { label: 'mfg.col.user', render: (x) => x.actor },
    { label: 'mfg.col.action', render: (x) => t('audit.action.' + x.action) }, { label: 'mfg.reason', render: (x) => (x.details && (x.details.reason || x.details.overReason || x.details.rateReason)) || '' },
  ], rows: h })) : null);
  const glTable = (gl) => table({ columns: [
    { label: 'mfg.col.account', render: (g) => el('span', null, el('code', { dir: 'ltr', text: g.accountCode }), ' ' + name({ nameAr: g.accountNameAr, nameEn: g.accountNameEn })) },
    { label: 'mfg.col.role', render: (g) => t('mfg.role.gl.' + g.role) }, { label: 'mfg.col.debit', cls: 'num-col', render: (g) => num(g.debit, AMT) }, { label: 'mfg.col.credit', cls: 'num-col', render: (g) => num(g.credit, AMT) },
  ], rows: gl });
  const printBtn = (app, perm, kind, id) => (app.can(perm) ? button('common.print', () => TAYL.ui.printFrom(`${B}/${kind}/${id}/print?lang=${window.I18N.lang}`), 'btn small') : null);
  const qs = (o) => new URLSearchParams(Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '' && v != null))).toString();
  const barFill = (pct) => { const x = el('span', { class: 'sal-bar-fill' }); x.style.inlineSize = `${pct}%`; return x; };
  // رسم نسبي للعرض فقط (Number هنا للعرض لا للحساب المالي)
  const bars = (rows, key, lab, dp = AMT) => { const max = rows.reduce((m, r) => (r[key] && Math.abs(Number(r[key])) > m ? Math.abs(Number(r[key])) : m), 0) || 1;
    return el('div', { class: 'sal-bars' }, rows.map((r) => el('div', { class: 'sal-bar' }, el('span', { class: 'sal-bar-label', text: lab(r) }), el('span', { class: 'sal-bar-track' }, barFill(Math.max(2, Math.round((Math.abs(Number(r[key])) / max) * 100)))), num(r[key], dp)))); };

  /** محرر سطور بسيط: cols = [{ key, label, type: 'item'|'stage'|'wc'|'dec'|'text'|'select'|'check', options }] */
  function lineEditor(cols, rows = [], { min = 1 } = {}) {
    const body = el('tbody'); const list = [];
    function addRow(v = {}) {
      const r = { inputs: {} };
      const tds = cols.map((c) => {
        let node;
        if (['item', 'stage', 'wc', 'product'].includes(c.type)) { const x = cb({ item: S.item, stage: S.stage, wc: S.wc, product: S.product }[c.type], v[c.key] ? cbVal(v[c.key], v[c.key + 'Label']) : null, c.label); r.inputs[c.key] = () => v0(x); node = x.node; }
        else if (c.type === 'select') { const x = select(c.options(), v[c.key] ?? c.default ?? '', { 'aria-label': t(c.label) }); r.inputs[c.key] = () => x.value || null; node = x; }
        else if (c.type === 'check') { const x = el('input', { type: 'checkbox', 'aria-label': t(c.label) }); x.checked = !!v[c.key]; r.inputs[c.key] = () => x.checked; node = x; }
        else { const x = el('input', { type: 'text', dir: c.type === 'dec' ? 'ltr' : null, inputmode: c.type === 'dec' ? 'decimal' : null, class: c.type === 'dec' ? 'num' : null, 'aria-label': t(c.label), value: v[c.key] ?? '' });
          r.inputs[c.key] = () => (x.value.trim() ? x.value.trim() : null); node = x; }
        return el('td', { class: ['item', 'stage', 'wc', 'product'].includes(c.type) ? 'cb-cell' : null }, node);
      });
      const del = button('mfg.removeLine', () => { if (list.length > min) { list.splice(list.indexOf(r), 1); tr.remove(); } }, 'btn small');
      const tr = el('tr', null, ...tds, el('td', null, del));
      body.append(tr); list.push(r);
    }
    (rows.length ? rows : Array.from({ length: min }, () => ({}))).forEach(addRow);
    const node = el('div', null, el('div', { class: 'table-wrap' }, el('table', { class: 'grid compact' }, el('thead', null, el('tr', null, ...cols.map((c) => el('th', { text: t(c.label) })), el('th'))), body)),
      button('mfg.addLine', () => addRow(), 'btn small'));
    const values = () => list.map((r) => Object.fromEntries(Object.entries(r.inputs).map(([k, f]) => [k, f()]))).filter((x) => Object.values(x).some((v) => v != null && v !== false));
    return { node, values };
  }
  /** قائمة مستندات عامة مع فلاتر الفترة والفرع. */
  function listView({ key, perm, url, columns, actions = () => [], filters = [], intro = null }) {
    return {
      key, perm,
      async render(root, app) {
        const brs = await branches();
        const f = { branchId: select([{ value: '', label: t('ledger.allBranches') }, ...brs.map((b) => ({ value: String(b.id), label: b.code }))], '', { 'aria-label': t('mfg.col.branch') }),
          from: dateIn(''), to: dateIn(''), ...Object.fromEntries(filters.map((x) => [x.name, x.node()])) };
        const out = el('div');
        async function load() {
          const q = { branchId: f.branchId.value, from: f.from.value, to: f.to.value, ...Object.fromEntries(filters.map((x) => [x.name, x.value(f[x.name])])) };
          const r = await api.get(`${url}${url.includes('?') ? '&' : '?'}${qs(q)}`);
          fill(out, table({ columns, rows: r.items }));
        }
        fill(root, pageHead(key, ...actions(app, load)), intro ? el('p', { class: 'muted', text: t(intro) }) : null,
          panel(null, el('div', { class: 'filters' }, f.branchId, el('label', { class: 'inline' }, t('mfg.from'), ' ', f.from), el('label', { class: 'inline' }, t('mfg.to'), ' ', f.to),
            ...filters.map((x) => (f[x.name].node || f[x.name])), button('mfg.show', wrap(load), 'btn small primary'))), out);
        await load();
      },
    };
  }

  // ════════ 1. لوحة المتابعة ════════
  TAYL.views.mfgDashboard = {
    key: 'nav.mfgDashboard', perm: ['manufacturing.view', 'mfg_reports.view'],
    async render(root) {
      const p = params(); const brs = await branches();
      const f = { from: dateIn(p.get('from')), to: dateIn(p.get('to')), branchId: select([{ value: '', label: t('ledger.allBranches') }, ...brs.map((b) => ({ value: String(b.id), label: b.code }))], p.get('branchId') || '', { 'aria-label': t('mfg.col.branch') }),
        product: cb(S.product, null, 'mfg.col.product') };
      const out = el('div');
      const stat = (v, k, href) => el(href ? 'a' : 'div', { class: 'stat', href }, el('span', { class: 'stat-value', dir: 'ltr', text: v }), el('span', { class: 'stat-label', text: t(k) }));
      async function load() {
        const s = await api.get(`${B}/summary?${qs({ from: f.from.value, to: f.to.value, branchId: f.branchId.value, productItemId: v0(f.product) })}`);
        const money = (v) => `${dec(v, AMT)} ${s.baseCurrency}`;
        fill(out, s.setupMissing ? el('p', { class: 'notice warn', text: t('mfg.setupMissing') }) : null,
          el('p', { class: 'muted', text: `${t('mfg.period')}: ${s.from} → ${s.to}` }),
          panel('mfg.kpis', el('div', { class: 'stats' },
            stat(String(s.openOrders), 'mfg.kpi.openOrders', '#/mfgOrders?status=open'), stat(String(s.inProgress), 'mfg.kpi.inProgress', '#/mfgOrders?status=in_progress'),
            stat(String(s.lateOrders), 'mfg.kpi.lateOrders', '#/mfgOrders?status=late'), stat(dec(s.producedQty, 3), 'mfg.kpi.producedQty'), stat(money(s.producedValue), 'mfg.kpi.producedValue'),
            stat(money(s.wipValue), 'mfg.kpi.wipValue', '#/mfgWip'), stat(s.unitCost ? dec(s.unitCost, UC) : '—', 'mfg.kpi.unitCost'), stat(money(s.materialConsumed), 'mfg.kpi.materialConsumed'),
            stat(s.scrapRatio ? dec(s.scrapRatio, 2) + '%' : '—', 'mfg.kpi.scrapRatio'), stat(money(s.abnormalValue), 'mfg.kpi.abnormalValue'), stat(money(s.closedVariance), 'mfg.kpi.closedVariance'))),
          el('div', { class: 'sal-grid' },
            panel('mfg.topProducts', s.topProducts.length ? bars(s.topProducts, 'qty', (r) => r.product, 3) : el('p', { class: 'muted', text: t('common.empty') })),
            panel('mfg.topVariances', s.topVariances.length ? bars(s.topVariances, 'variance', (r) => r.product) : el('p', { class: 'muted', text: t('common.empty') })),
            panel('mfg.byBranch', s.byBranch.length ? bars(s.byBranch, 'value', (r) => r.branch) : el('p', { class: 'muted', text: t('common.empty') })),
            panel('mfg.byCostCenter', s.byCostCenter.length ? bars(s.byCostCenter, 'amount', (r) => r.costCenter) : el('p', { class: 'muted', text: t('common.empty') }))));
      }
      fill(root, pageHead('nav.mfgDashboard'), panel(null, el('div', { class: 'filters' }, el('label', { class: 'inline' }, t('mfg.from'), ' ', f.from), el('label', { class: 'inline' }, t('mfg.to'), ' ', f.to),
        f.branchId, f.product.node, button('mfg.show', wrap(load), 'btn small primary'))), out);
      await load();
    },
  };

  // ════════ 2. دليل المنتجات الصناعية ════════
  TAYL.views.mfgProducts = {
    key: 'nav.mfgProducts', perm: 'mfg_products.view',
    async render(root, app) {
      const m = await meta(); const whs = await warehouses();
      const role = select([{ value: '', label: t('mfg.allRoles') }, ...m.roles.map((r) => ({ value: r, label: t('mfg.prole.' + r) }))], '', { 'aria-label': t('mfg.col.role') });
      const search = el('input', { type: 'search', class: 'search', placeholder: t('common.searchHint'), 'aria-label': t('common.search') });
      const out = el('div');
      const editor = (row) => {
        const f = form({ fields: [
          ...(row ? [] : [{ name: 'itemId', label: 'mfg.col.item', type: 'combobox', source: S.item, required: true, hint: 'mfg.productItemHint' }]),
          { name: 'mfgRole', label: 'mfg.col.role', type: 'select', required: true, value: row ? row.mfgRole : 'finished', options: m.roles.map((r) => ({ value: r, label: t('mfg.prole.' + r) })) },
          { name: 'defaultWarehouseId', label: 'mfg.col.defaultWarehouse', type: 'select', value: row ? row.defaultWarehouseId : '', options: [{ value: '', label: '—' }, ...whs.map((w) => ({ value: String(w.id), label: w.code }))] },
          { name: 'wipAccountId', label: 'mfg.col.wipAccount', type: 'combobox', source: S.account, value: row && row.wipAccountId ? cbVal(row.wipAccountId, row.wipAccount && row.wipAccount.code) : null, hint: 'mfg.inheritHint' },
          { name: 'cogsAccountId', label: 'mfg.col.cogsAccount', type: 'combobox', source: S.account, value: row && row.cogsAccountId ? cbVal(row.cogsAccountId, row.cogsAccount && row.cogsAccount.code) : null },
          { name: 'varianceAccountId', label: 'mfg.col.varianceAccount', type: 'combobox', source: S.account, value: row && row.varianceAccountId ? cbVal(row.varianceAccountId, row.varianceAccount && row.varianceAccount.code) : null },
          { name: 'standardCost', label: 'mfg.col.standardCost', dir: 'ltr', inputmode: 'decimal', value: row ? row.standardCost || '' : '' },
          { name: 'recoveryValue', label: 'mfg.col.recoveryValue', dir: 'ltr', inputmode: 'decimal', value: row ? row.recoveryValue || '' : '', hint: 'mfg.recoveryHint' },
          { name: 'notes', label: 'mfg.notes', type: 'textarea', value: row ? row.notes || '' : '' },
        ], onCancel: () => close(), async onSubmit(v) {
          const body = { ...v, defaultWarehouseId: v.defaultWarehouseId ? Number.parseInt(v.defaultWarehouseId, 10) : null, standardCost: v.standardCost || null, recoveryValue: v.recoveryValue || null };
          if (row) await api.put(`${B}/products/${row.id}`, body); else await api.post(`${B}/products`, body);
          close(); toast(t('common.saved')); load();
        } });
        const close = modal({ title: t(row ? 'mfg.editProduct' : 'mfg.addProduct') + (row ? ` — ${row.code}` : ''), wide: true, body: f.node });
      };
      async function load() {
        const r = await api.get(`${B}/products?${qs({ role: role.value, q: search.value.trim() })}`);
        fill(out, table({ columns: [
          { label: 'mfg.col.code', render: (x) => el('code', { dir: 'ltr', text: x.code }) }, { label: 'mfg.col.name', render: (x) => name(x) }, { label: 'mfg.col.role', render: (x) => t('mfg.prole.' + x.mfgRole) },
          { label: 'mfg.col.unit', render: (x) => ltr(x.baseUnit.code) }, { label: 'mfg.col.conversions', render: (x) => ltr(x.conversions.map((c) => `${c.code}=${c.factor}`).join(', ')) },
          { label: 'mfg.col.group', render: (x) => ltr(x.group ? x.group.code : '') }, { label: 'mfg.col.valuation', render: (x) => t('mfg.valuation.' + x.valuationMethod) },
          { label: 'mfg.col.inventoryAccount', render: (x) => ltr(x.inventoryAccount ? x.inventoryAccount.code : '') }, { label: 'mfg.col.wipAccount', render: (x) => ltr(x.wipAccount ? x.wipAccount.code : '') },
          { label: 'mfg.col.cogsAccount', render: (x) => ltr(x.cogsAccount ? x.cogsAccount.code : '') }, { label: 'mfg.col.varianceAccount', render: (x) => ltr(x.varianceAccount ? x.varianceAccount.code : '') },
          { label: 'mfg.col.standardCost', cls: 'num-col', render: (x) => num(x.standardCost, UC) }, { label: 'mfg.col.activeBom', render: (x) => (x.activeBom ? link('mfgBom', x.activeBom.id, 'v' + x.activeBom.version) : '—') },
          { label: 'common.status', render: (x) => badge(x.isActive ? 'common.active' : 'common.inactive', x.isActive ? 'ok' : 'muted') },
          { label: 'common.actions', cls: 'actions', render: (x) => [app.can('mfg_products.update') ? button('common.edit', () => editor(x), 'btn small') : null,
            app.can('mfg_products.disable') ? button(x.isActive ? 'common.disable' : 'common.enable', wrap(async () => { await api.post(`${B}/products/${x.id}/status`, { active: !x.isActive }); load(); }), 'btn small') : null] },
        ], rows: r.items }));
      }
      role.addEventListener('change', wrap(load)); search.addEventListener('change', wrap(load));
      fill(root, pageHead('nav.mfgProducts', app.can('mfg_products.create') ? button('mfg.addProduct', () => editor(null), 'btn primary') : null,
        app.can('mfg_products.export') ? button('common.export', () => TAYL.ui.download(`${B}/products/export.xlsx?lang=${window.I18N.lang}`, 'mfg-products.xlsx'), 'btn small') : null),
      el('p', { class: 'muted', text: t('mfg.productsIntro') }), panel(null, el('div', { class: 'filters' }, search, role)), out);
      await load();
    },
  };

  // ════════ 5–6. المراحل ومراكز الإنتاج ════════
  TAYL.views.mfgWorkCenters = TAYL.masterView({
    key: 'nav.mfgWorkCenters', resource: 'mfg_work_centers', base: `${B}/work-centers`, exportName: 'mfg-work-centers', addKey: 'mfg.addWorkCenter', editKey: 'mfg.editWorkCenter', intro: 'mfg.workCentersIntro',
    columns: [
      { label: 'mfg.col.code', render: (r) => el('code', { dir: 'ltr', text: r.code }), sortValue: (r) => r.code }, { label: 'common.name', render: (r) => name(r) },
      { label: 'mfg.col.branch', render: (r) => ltr(r.branch ? r.branch.code : '') }, { label: 'mfg.col.costCenter', render: (r) => ltr(r.costCenter ? r.costCenter.code : '') },
      { label: 'mfg.col.laborRate', cls: 'num-col', render: (r) => num(r.laborRate, UC) }, { label: 'mfg.col.machineRate', cls: 'num-col', render: (r) => num(r.machineRate, UC) },
      { label: 'mfg.col.overheadBasis', render: (r) => t('mfg.basis.' + r.overheadBasis) }, { label: 'mfg.col.overheadRate', cls: 'num-col', render: (r) => num(r.overheadRate, UC) },
      { label: 'mfg.col.capacityHours', cls: 'num-col', render: (r) => num(r.capacityHours) }, { label: 'common.status', render: (r) => badge(r.isActive ? 'common.active' : 'common.inactive', r.isActive ? 'ok' : 'muted') },
    ],
    fields: (row, app) => [TAYL.fields.code(row, 30), ...TAYL.fields.names(row, 120),
      { name: 'branchId', label: 'mfg.col.branch', type: 'select', required: true, numeric: true, value: row ? row.branchId : (app.session.branches[0] || {}).id, options: (app.session.branches || []).map((b) => ({ value: String(b.id), label: b.code })) },
      { name: 'costCenterId', label: 'mfg.col.costCenter', type: 'combobox', source: S.cc, value: row && row.costCenterId ? cbVal(row.costCenterId, row.costCenter && row.costCenter.code) : null, hint: 'mfg.costCenterHint' },
      { name: 'laborRate', label: 'mfg.col.laborRate', dir: 'ltr', inputmode: 'decimal', value: row ? row.laborRate : '0' },
      { name: 'machineRate', label: 'mfg.col.machineRate', dir: 'ltr', inputmode: 'decimal', value: row ? row.machineRate : '0' },
      { name: 'overheadBasis', label: 'mfg.col.overheadBasis', type: 'select', value: row ? row.overheadBasis : 'none', options: ['none', 'labor_hours', 'machine_hours', 'labor_cost_pct', 'output_qty'].map((x) => ({ value: x, label: t('mfg.basis.' + x) })), hint: 'mfg.basisHint' },
      { name: 'overheadRate', label: 'mfg.col.overheadRate', dir: 'ltr', inputmode: 'decimal', value: row ? row.overheadRate : '0' },
      { name: 'capacityHours', label: 'mfg.col.capacityHours', dir: 'ltr', inputmode: 'decimal', value: row ? row.capacityHours || '' : '' },
      { name: 'operationUnit', label: 'mfg.col.operationUnit', type: 'select', value: row ? row.operationUnit : 'hour', options: ['hour', 'cycle', 'batch'].map((x) => ({ value: x, label: t('mfg.opunit.' + x) })) },
      TAYL.fields.description(row)],
    toBody: (v) => ({ ...v, capacityHours: v.capacityHours || null }),
  });
  TAYL.views.mfgStages = TAYL.masterView({
    key: 'nav.mfgStages', resource: 'mfg_stages', base: `${B}/stages`, exportName: 'mfg-stages', addKey: 'mfg.addStage', editKey: 'mfg.editStage', intro: 'mfg.stagesIntro',
    columns: [
      { label: 'mfg.col.sortOrder', render: (r) => ltr(String(r.sortOrder)), sortValue: (r) => r.sortOrder }, { label: 'mfg.col.code', render: (r) => el('code', { dir: 'ltr', text: r.code }) },
      { label: 'common.name', render: (r) => name(r) }, { label: 'mfg.col.workCenter', render: (r) => ltr(r.workCenter ? r.workCenter.code : '') },
      { label: 'mfg.col.stdLaborHours', cls: 'num-col', render: (r) => num(r.stdLaborHours) }, { label: 'mfg.col.stdMachineHours', cls: 'num-col', render: (r) => num(r.stdMachineHours) },
      { label: 'common.status', render: (r) => badge(r.isActive ? 'common.active' : 'common.inactive', r.isActive ? 'ok' : 'muted') },
    ],
    fields: (row) => [TAYL.fields.code(row, 30), ...TAYL.fields.names(row, 120),
      { name: 'workCenterId', label: 'mfg.col.workCenter', type: 'combobox', source: S.wc, required: true, value: row ? cbVal(row.workCenterId, row.workCenter && row.workCenter.code) : null },
      { name: 'sortOrder', label: 'mfg.col.sortOrder', type: 'number', min: 0, value: row ? row.sortOrder : 10 },
      { name: 'stdLaborHours', label: 'mfg.col.stdLaborHours', dir: 'ltr', inputmode: 'decimal', value: row ? row.stdLaborHours : '0' },
      { name: 'stdMachineHours', label: 'mfg.col.stdMachineHours', dir: 'ltr', inputmode: 'decimal', value: row ? row.stdMachineHours : '0' }, TAYL.fields.description(row)],
  });

  // ════════ 3. قوائم المواد ════════
  const BOM_LINES = [{ key: 'itemId', label: 'mfg.col.item', type: 'item' }, { key: 'qty', label: 'mfg.col.qty', type: 'dec' }, { key: 'scrapPct', label: 'mfg.col.scrapPct', type: 'dec' },
    { key: 'consumptionPct', label: 'mfg.col.consumptionPct', type: 'dec' }, { key: 'stageId', label: 'mfg.col.stage', type: 'stage' }, { key: 'notes', label: 'mfg.notes', type: 'text' }];
  const BOM_OUTS = [{ key: 'itemId', label: 'mfg.col.item', type: 'item' }, { key: 'kind', label: 'mfg.col.kind', type: 'select', options: () => ['co_product', 'by_product', 'scrap'].map((k) => ({ value: k, label: t('mfg.out.' + k) })) },
    { key: 'qty', label: 'mfg.col.qty', type: 'dec' }, { key: 'costWeight', label: 'mfg.col.costWeight', type: 'dec' }];
  const BOM_OPS = [{ key: 'seq', label: 'mfg.col.seq', type: 'dec' }, { key: 'stageId', label: 'mfg.col.stage', type: 'stage' }, { key: 'workCenterId', label: 'mfg.col.workCenter', type: 'wc' },
    { key: 'laborHours', label: 'mfg.col.laborHours', type: 'dec' }, { key: 'machineHours', label: 'mfg.col.machineHours', type: 'dec' }];
  function bomEditor(row, after) {
    const prod = cb(S.producible, row ? cbVal(row.productItemId, row.product.code) : null, 'mfg.col.product');
    const vf = dateIn(row ? row.validFrom : ''); const vt = dateIn(row ? row.validTo : '');
    const oq = el('input', { dir: 'ltr', inputmode: 'decimal', value: row ? row.outputQty : '1', 'aria-label': t('mfg.col.outputQty') });
    const sp = el('input', { dir: 'ltr', inputmode: 'decimal', value: row ? row.normalSpoilagePct : '0', 'aria-label': t('mfg.col.normalSpoilagePct') });
    const notes = el('textarea', { rows: 2, 'aria-label': t('mfg.notes') }); notes.value = row ? row.notes || '' : '';
    const L = lineEditor(BOM_LINES, row ? row.lines.map((l) => ({ ...l, itemIdLabel: l.item.code, stageIdLabel: l.stage && l.stage.code })) : []);
    const O = lineEditor(BOM_OUTS, row ? row.outputs.map((o) => ({ ...o, itemIdLabel: o.item.code })) : [], { min: 0 });
    const P = lineEditor(BOM_OPS, row ? row.operations.map((o) => ({ ...o, seq: String(o.seq), stageIdLabel: o.stage.code, workCenterIdLabel: o.workCenter.code })) : [], { min: 0 });
    const field = (k, x) => el('div', { class: 'field' }, el('label', { text: t(k) }), x.node || x);
    const save = wrap(async () => {
      const body = { validFrom: vf.value, validTo: vt.value || null, outputQty: oq.value.trim(), normalSpoilagePct: sp.value.trim() || '0', notes: notes.value.trim() || null,
        lines: L.values(), outputs: O.values(), operations: P.values().map((o) => ({ ...o, seq: o.seq ? Number.parseInt(o.seq, 10) : undefined })) };
      const r = row ? await api.put(`${B}/boms/${row.id}`, body) : await api.post(`${B}/boms`, { ...body, productItemId: v0(prod) });
      close(); toast(t('common.saved')); after(r);
    });
    const close = modal({ title: t(row ? 'mfg.editBom' : 'mfg.addBom'), wide: true, body: el('div', null,
      el('div', { class: 'form-grid' }, row ? null : field('mfg.col.product', prod), field('mfg.col.validFrom', vf), field('mfg.col.validTo', vt), field('mfg.col.outputQty', oq), field('mfg.col.normalSpoilagePct', sp)),
      panel('mfg.bomLines', L.node), panel('mfg.bomOutputs', O.node), panel('mfg.bomOperations', P.node), field('mfg.notes', notes),
      el('div', { class: 'form-actions' }, button('common.save', save, 'btn primary'), button('common.cancel', () => close(), 'btn'))) });
  }
  TAYL.views.mfgBoms = {
    key: 'nav.mfgBoms', perm: 'mfg_boms.view',
    async render(root, app) {
      const status = select([{ value: '', label: t('common.allStatuses') }, ...['draft', 'approved', 'inactive'].map((x) => ({ value: x, label: t('mfg.status.' + x) }))], '', { 'aria-label': t('common.status') });
      const search = el('input', { type: 'search', class: 'search', placeholder: t('common.searchHint'), 'aria-label': t('common.search') });
      const out = el('div');
      async function load() {
        const r = await api.get(`${B}/boms?${qs({ status: status.value, q: search.value.trim() })}`);
        fill(out, table({ columns: [
          { label: 'mfg.col.product', render: (b) => link('mfgBom', b.id, b.productCode) }, { label: 'mfg.col.name', render: (b) => name({ nameAr: b.productNameAr, nameEn: b.productNameEn }) },
          { label: 'mfg.col.version', render: (b) => ltr('v' + b.version) }, { label: 'common.status', render: (b) => st(b.status) }, { label: 'mfg.col.validFrom', render: (b) => ltr(b.validFrom) },
          { label: 'mfg.col.validTo', render: (b) => ltr(b.validTo || '—') }, { label: 'mfg.col.outputQty', cls: 'num-col', render: (b) => num(b.outputQty) }, { label: 'mfg.col.lines', render: (b) => ltr(String(b.lines)) },
          { label: 'mfg.col.effective', render: (b) => (b.effective ? badge('mfg.effective', 'ok') : '') },
        ], rows: r.items }));
      }
      status.addEventListener('change', wrap(load)); search.addEventListener('change', wrap(load));
      fill(root, pageHead('nav.mfgBoms', app.can('mfg_boms.create') ? button('mfg.addBom', () => bomEditor(null, (r) => go(`#/mfgBom?id=${r.id}`)), 'btn primary') : null),
        el('p', { class: 'muted', text: t('mfg.bomsIntro') }), panel(null, el('div', { class: 'filters' }, search, status)), out);
      await load();
    },
  };
  // ════════ 4. إصدار الوصفة: التفاصيل والإصدارات والمقارنة والاحتياجات والسجل ════════
  TAYL.views.mfgBom = {
    key: 'nav.mfgBomVersions', perm: 'mfg_boms.view',
    async render(root, app) {
      const id = params().get('id');
      if (!id) { fill(root, pageHead('nav.mfgBomVersions'), el('p', { class: 'muted', text: t('mfg.pickBom') }), back('#/mfgBoms')); return; }
      const b = await api.get(`${B}/boms/${id}`);
      const reload = () => go(`#/mfgBom?id=${b.id}`);
      const cmpSel = select(b.versions.filter((v) => v.id !== b.id).map((v) => ({ value: String(v.id), label: 'v' + v.version + ' — ' + t('mfg.status.' + v.status) })), '', { 'aria-label': t('mfg.compareWith') });
      const cmpOut = el('div'); const reqOut = el('div');
      const rq = el('input', { dir: 'ltr', inputmode: 'decimal', value: b.outputQty, 'aria-label': t('mfg.col.qty') }); const multi = el('input', { type: 'checkbox', 'aria-label': t('mfg.multiLevel') }); multi.checked = true;
      const compare = wrap(async () => {
        if (!cmpSel.value) return;
        const r = await api.get(`${B}/boms/compare?a=${cmpSel.value}&b=${b.id}`);
        fill(cmpOut, table({ columns: [{ label: 'mfg.col.item', render: (x) => code(x.item) }, { label: 'mfg.col.stage', render: (x) => (x.stage ? x.stage.code : '') },
          { label: 'mfg.col.perUnitA', cls: 'num-col', render: (x) => num(x.perUnitA) }, { label: 'mfg.col.perUnitB', cls: 'num-col', render: (x) => num(x.perUnitB) }, { label: 'mfg.col.diff', cls: 'num-col', render: (x) => num(x.perUnitDiff) },
          { label: 'mfg.col.scrapPct', render: (x) => ltr(`${x.scrapA ?? '—'} → ${x.scrapB ?? '—'}`) }, { label: 'mfg.col.change', render: (x) => t('mfg.change.' + x.change) }], rows: r.rows }));
      });
      const reqs = wrap(async () => {
        const r = await api.get(`${B}/boms/${b.id}/requirements?${qs({ qty: rq.value.trim(), multi: multi.checked ? '1' : '' })}`);
        fill(reqOut, facts([['mfg.col.unitCost', num(r.unitCost, UC)], ['mfg.estimatedTotal', num(r.estimatedTotal, AMT)], r.cost.missingPrices.length ? ['mfg.missingPrices', r.cost.missingPrices.join(', ')] : null]),
          table({ columns: [{ label: 'mfg.col.level', render: (x) => ltr(String(x.level)) }, { label: 'mfg.col.item', render: (x) => code(x.item) }, { label: 'mfg.col.parent', render: (x) => x.parent.code },
            { label: 'mfg.col.stage', render: (x) => (x.stage ? x.stage.code : '') }, { label: 'mfg.col.qty', cls: 'num-col', render: (x) => num(x.qty) }, { label: 'mfg.col.semi', render: (x) => (x.hasBom ? badge('mfg.semi', 'warn') : '') }], rows: r.rows }));
      });
      fill(root, pageHead('nav.mfgBomVersions', back('#/mfgBoms'),
        b.status === 'draft' && app.can('mfg_boms.create') ? button('common.edit', () => bomEditor(b, reload), 'btn small') : null,
        b.status === 'draft' && app.can('mfg_boms.approve') ? button('mfg.approve', wrap(async () => { await api.post(`${B}/boms/${b.id}/approve`, {}); toast(t('mfg.approvedOk')); reload(); }), 'btn small primary') : null,
        app.can('mfg_boms.create') ? button('mfg.copyVersion', wrap(async () => { const r = await api.post(`${B}/boms/${b.id}/copy`, {}); toast(t('mfg.copiedOk', { version: r.version })); go(`#/mfgBom?id=${r.id}`); }), 'btn small') : null,
        b.status === 'approved' && app.can('mfg_boms.deactivate') ? button('mfg.deactivate', () => reasonDialog('mfg.deactivate', async (v) => { await api.post(`${B}/boms/${b.id}/deactivate`, { reason: v.reason }); reload(); }), 'btn small danger') : null),
      panel(null, facts([['mfg.col.product', code(b.product)], ['mfg.col.version', ltr('v' + b.version)], ['common.status', st(b.status)], ['mfg.col.validFrom', ltr(b.validFrom)], ['mfg.col.validTo', ltr(b.validTo || '—')],
        ['mfg.col.outputQty', num(b.outputQty)], ['mfg.col.normalSpoilagePct', ltr(b.normalSpoilagePct + '%')], ['mfg.usedBy', ltr(String(b.usedBy))], ['mfg.createdBy', b.createdBy], ['mfg.approvedBy', b.approvedBy],
        b.copiedFrom ? ['mfg.copiedFrom', ltr('v' + b.copiedFrom.version)] : null, b.deactivateReason ? ['mfg.reason', b.deactivateReason] : null])),
      panel('mfg.bomLines', table({ columns: [{ label: 'mfg.col.item', render: (l) => code(l.item) }, { label: 'mfg.col.qty', cls: 'num-col', render: (l) => num(l.qty) }, { label: 'mfg.col.unit', render: (l) => ltr(l.unitCode) },
        { label: 'mfg.col.baseQty', cls: 'num-col', render: (l) => num(l.baseQty) }, { label: 'mfg.col.scrapPct', render: (l) => ltr(l.scrapPct + '%') }, { label: 'mfg.col.consumptionPct', render: (l) => ltr(l.consumptionPct + '%') },
        { label: 'mfg.col.stage', render: (l) => (l.stage ? l.stage.code : '') }, { label: 'mfg.col.semi', render: (l) => (l.hasBom ? badge('mfg.semi', 'warn') : '') }], rows: b.lines })),
      b.outputs.length ? panel('mfg.bomOutputs', table({ columns: [{ label: 'mfg.col.item', render: (o) => code(o.item) }, { label: 'mfg.col.kind', render: (o) => t('mfg.out.' + o.kind) },
        { label: 'mfg.col.qty', cls: 'num-col', render: (o) => num(o.qty) }, { label: 'mfg.col.costWeight', cls: 'num-col', render: (o) => num(o.costWeight) }], rows: b.outputs })) : null,
      b.operations.length ? panel('mfg.bomOperations', table({ columns: [{ label: 'mfg.col.seq', render: (o) => ltr(String(o.seq)) }, { label: 'mfg.col.stage', render: (o) => code(o.stage) },
        { label: 'mfg.col.workCenter', render: (o) => code(o.workCenter) }, { label: 'mfg.col.laborHours', cls: 'num-col', render: (o) => num(o.laborHours) }, { label: 'mfg.col.machineHours', cls: 'num-col', render: (o) => num(o.machineHours) }], rows: b.operations })) : null,
      panel('mfg.versions', table({ columns: [{ label: 'mfg.col.version', render: (v) => link('mfgBom', v.id, 'v' + v.version) }, { label: 'common.status', render: (v) => st(v.status) },
        { label: 'mfg.col.validFrom', render: (v) => ltr(v.validFrom) }, { label: 'mfg.col.validTo', render: (v) => ltr(v.validTo || '—') }], rows: b.versions }),
        b.versions.length > 1 ? el('div', { class: 'filters' }, cmpSel, button('mfg.compare', compare, 'btn small')) : null, cmpOut),
      panel('mfg.requirements', el('div', { class: 'filters' }, el('label', { class: 'inline' }, t('mfg.col.qty'), ' ', rq), el('label', { class: 'inline' }, multi, ' ', t('mfg.multiLevel')), button('mfg.calculate', reqs, 'btn small primary')), reqOut),
      historyPanel(b.history));
    },
  };

  // ════════ 7. أوامر الإنتاج ════════
  async function orderEditor(row, after) {
    const brs = await branches(); const whs = await warehouses();
    const f = form({ fields: [
      { name: 'branchId', label: 'mfg.col.branch', type: 'select', required: true, numeric: true, value: row ? row.branchId : (brs[0] || {}).id, options: brs.map((b) => ({ value: String(b.id), label: b.code })) },
      { name: 'productItemId', label: 'mfg.col.product', type: 'combobox', source: S.producible, required: true, value: row ? cbVal(row.productItemId, row.product.code) : null },
      { name: 'qtyRequired', label: 'mfg.col.qtyRequired', required: true, dir: 'ltr', inputmode: 'decimal', value: row ? row.qtyRequired : '' },
      { name: 'qtyPlanned', label: 'mfg.col.qtyPlanned', dir: 'ltr', inputmode: 'decimal', value: row ? row.qtyPlanned : '', hint: 'mfg.qtyPlannedHint' },
      { name: 'orderDate', label: 'mfg.col.orderDate', type: 'date', required: true, value: row ? row.orderDate : new Date().toISOString().slice(0, 10) },
      { name: 'startDate', label: 'mfg.col.startDate', type: 'date', value: row ? row.startDate : '' }, { name: 'dueDate', label: 'mfg.col.dueDate', type: 'date', value: row ? row.dueDate : '' },
      { name: 'sourceWarehouseId', label: 'mfg.col.sourceWarehouse', type: 'select', required: true, numeric: true, value: row ? row.sourceWarehouseId : '', options: whs.map((w) => ({ value: String(w.id), label: w.code })) },
      { name: 'outputWarehouseId', label: 'mfg.col.outputWarehouse', type: 'select', required: true, numeric: true, value: row ? row.outputWarehouseId : '', options: whs.map((w) => ({ value: String(w.id), label: w.code })) },
      { name: 'costCenterId', label: 'mfg.col.costCenter', type: 'combobox', source: S.cc, value: row && row.costCenterId ? cbVal(row.costCenterId, row.costCenter.code) : null },
      { name: 'priority', label: 'mfg.col.priority', type: 'select', value: row ? row.priority : 'normal', options: ['low', 'normal', 'high', 'urgent'].map((x) => ({ value: x, label: t('mfg.priority.' + x) })) },
      { name: 'noBomReason', label: 'mfg.noBomReason', type: 'textarea', value: row ? row.noBomReason || '' : '', hint: 'mfg.noBomHint' },
      { name: 'notes', label: 'mfg.notes', type: 'textarea', value: row ? row.notes || '' : '' },
    ], onCancel: () => close(), async onSubmit(v) {
      const body = { ...v, qtyPlanned: v.qtyPlanned || null, startDate: v.startDate || null, dueDate: v.dueDate || null, noBomReason: v.noBomReason || null };
      const r = row ? await api.put(`${B}/orders/${row.id}`, body) : await api.post(`${B}/orders`, body);
      close(); toast(t('common.saved')); after(r);
    } });
    const close = modal({ title: t(row ? 'mfg.editOrder' : 'mfg.addOrder'), wide: true, body: f.node });
  }
  TAYL.views.mfgOrders = {
    key: 'nav.mfgOrders', perm: 'mfg_orders.view',
    async render(root, app) {
      const p = params(); const brs = await branches();
      const status = select([{ value: '', label: t('common.allStatuses') }, { value: 'open', label: t('mfg.openOrders') }, { value: 'late', label: t('mfg.lateOrders') },
        ...['draft', 'approved', 'planned', 'in_progress', 'partial', 'completed', 'closed', 'cancelled', 'reversed'].map((x) => ({ value: x, label: t('mfg.status.' + x) }))], p.get('status') || '', { 'aria-label': t('common.status') });
      const br = select([{ value: '', label: t('ledger.allBranches') }, ...brs.map((b) => ({ value: String(b.id), label: b.code }))], '', { 'aria-label': t('mfg.col.branch') });
      const product = cb(S.producible, null, 'mfg.col.product');
      const search = el('input', { type: 'search', class: 'search', placeholder: t('common.searchHint'), 'aria-label': t('common.search') });
      const out = el('div');
      async function load() {
        const r = await api.get(`${B}/orders?${qs({ status: status.value, branchId: br.value, productItemId: v0(product), q: search.value.trim(), limit: '300' })}`);
        fill(out, el('p', { class: 'muted', text: `${t('mfg.count')}: ${r.total}` }), table({ columns: [
          { label: 'mfg.col.number', render: (o) => link('mfgOrder', o.id, o.number || '#' + o.id) }, { label: 'common.status', render: (o) => [st(o.status), o.overdue ? ' ' : null, o.overdue ? badge('mfg.late', 'bad') : null] },
          { label: 'mfg.col.branch', render: (o) => ltr(o.branchCode) }, { label: 'mfg.col.product', render: (o) => `${o.productCode} — ${name({ nameAr: o.productNameAr, nameEn: o.productNameEn })}` },
          { label: 'mfg.col.orderDate', render: (o) => ltr(o.orderDate) }, { label: 'mfg.col.dueDate', render: (o) => ltr(o.dueDate || '') }, { label: 'mfg.col.priority', render: (o) => t('mfg.priority.' + o.priority) },
          { label: 'mfg.col.qtyPlanned', cls: 'num-col', render: (o) => num(o.qtyPlanned) }, { label: 'mfg.col.received', cls: 'num-col', render: (o) => num(o.received) }, { label: 'mfg.col.wip', cls: 'num-col', render: (o) => num(o.wip, AMT) },
        ], rows: r.items }));
      }
      for (const x of [status, br, search]) x.addEventListener('change', wrap(load));
      fill(root, pageHead('nav.mfgOrders', app.can('mfg_orders.create') ? button('mfg.addOrder', wrap(() => orderEditor(null, (r) => go(`#/mfgOrder?id=${r.id}`))), 'btn primary') : null),
        panel(null, el('div', { class: 'filters' }, search, status, br, product.node, button('mfg.show', wrap(load), 'btn small primary'))), out);
      await load();
    },
  };

  // ════════ 8. تفاصيل أمر الإنتاج ════════
  TAYL.views.mfgOrder = {
    key: 'nav.mfgOrderDetail', perm: 'mfg_orders.view',
    async render(root, app) {
      const id = params().get('id');
      if (!id) { go('#/mfgOrders'); return; }
      const o = await api.get(`${B}/orders/${id}`);
      const reload = () => go(`#/mfgOrder?id=${o.id}`);
      const open = ['approved', 'planned', 'in_progress', 'partial', 'completed'].includes(o.status);
      const act = (key, fn, cls = 'btn small') => button(key, wrap(fn), cls);
      const actions = [
        back('#/mfgOrders'), printBtn(app, 'mfg_orders.print', 'orders', o.id),
        o.status === 'draft' && app.can('mfg_orders.create') ? button('common.edit', wrap(() => orderEditor(o, reload)), 'btn small') : null,
        o.status === 'draft' && app.can('mfg_orders.approve') ? act('mfg.approve', async () => { await api.post(`${B}/orders/${o.id}/approve`, {}); toast(t('mfg.approvedOk')); reload(); }, 'btn small primary') : null,
        o.status === 'approved' && app.can('mfg_orders.approve') ? act('mfg.plan', async () => { await api.post(`${B}/orders/${o.id}/plan`, {}); reload(); }) : null,
        open && app.can('mfg_issues.create') ? button('mfg.issueMaterials', () => go(`#/mfgIssues?orderId=${o.id}&new=1`), 'btn small') : null,
        open && app.can('mfg_labor.create') ? button('mfg.recordLabor', () => go(`#/mfgLabor?orderId=${o.id}&new=1`), 'btn small') : null,
        open && app.can('mfg_receipts.create') ? button('mfg.receiveProduction', () => go(`#/mfgReceipts?orderId=${o.id}&new=1`), 'btn small') : null,
        ['completed', 'partial', 'in_progress'].includes(o.status) && app.can('mfg_orders.close') ? button('mfg.close', () => reasonDialog('mfg.close', async (v) => {
          const r = await api.post(`${B}/orders/${o.id}/close`, { reason: v.reason || null, ...(v.date ? { date: v.date } : {}), idempotencyKey: ikey() });
          toast(t('mfg.closedOk', { variance: dec(r.variance, AMT) })); reload();
        }, [{ name: 'date', label: 'mfg.col.date', type: 'date' }]), 'btn small primary') : null,
        o.status === 'closed' && app.can('mfg_orders.reverse') ? button('mfg.reopen', () => reasonDialog('mfg.reopen', async (v) => { await api.post(`${B}/orders/${o.id}/reopen`, { reason: v.reason, idempotencyKey: ikey() }); reload(); }), 'btn small danger') : null,
        !['closed', 'cancelled', 'reversed'].includes(o.status) && app.can('mfg_orders.cancel') ? button('mfg.cancel', () => reasonDialog('mfg.cancel', async (v) => { await api.post(`${B}/orders/${o.id}/cancel`, { reason: v.reason }); reload(); }), 'btn small danger') : null,
        o.status !== 'draft' && app.can('mfg_costing.view') ? button('nav.mfgCosting', () => go(`#/mfgCosting?id=${o.id}`), 'btn small') : null,
        o.status !== 'draft' && app.can('mfg_costing.view') ? button('nav.mfgVariances', () => go(`#/mfgVariances?id=${o.id}`), 'btn small') : null,
      ];
      const docRows = (rows, view) => rows.map((x) => ({ ...x, __view: view }));
      const allDocs = [...docRows(o.issues, 'mfgMaterial'), ...docRows(o.timeEntries.map((x) => ({ ...x, kind: 'time' })), null), ...docRows(o.receipts.map((x) => ({ ...x, kind: 'receipt' })), 'mfgReceipt'),
        ...docRows(o.allocations.map((x) => ({ ...x, kind: 'allocation', value: x.amount })), null), ...docRows(o.transfers.map((x) => ({ ...x, kind: 'transfer', value: x.amount })), null)].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      fill(root, pageHead('nav.mfgOrderDetail', ...actions),
        panel(null, facts([['mfg.col.number', ltr(o.number || '#' + o.id)], ['common.status', [st(o.status), o.overdue ? ' ' : null, o.overdue ? badge('mfg.late', 'bad') : null]], ['mfg.col.product', code(o.product)],
          ['mfg.col.bomVersion', o.bomVersion ? link('mfgBom', o.bomId, 'v' + o.bomVersion) : t('mfg.noBom')], ['mfg.col.qtyRequired', num(o.qtyRequired)], ['mfg.col.qtyPlanned', num(o.qtyPlanned)],
          ['mfg.col.received', num(o.received.good)], ['mfg.col.damaged', num(o.received.damaged)], ['mfg.col.remaining', num(o.remainingQty)], ['mfg.col.orderDate', ltr(o.orderDate)],
          ['mfg.col.startDate', ltr(o.startDate)], ['mfg.col.dueDate', ltr(o.dueDate)], ['mfg.col.branch', ltr(o.branch.code)], ['mfg.col.sourceWarehouse', code(o.sourceWarehouse)],
          ['mfg.col.outputWarehouse', code(o.outputWarehouse)], ['mfg.col.costCenter', o.costCenter ? code(o.costCenter) : '—'], ['mfg.col.wipAccount', o.wipAccount ? code(o.wipAccount) : '—'],
          ['mfg.col.priority', t('mfg.priority.' + o.priority)], ['mfg.col.stdUnitCost', num(o.stdUnitCost, UC)], ['mfg.col.wip', num(o.wip.balance, AMT)], ['mfg.createdBy', o.createdBy], ['mfg.approvedBy', o.approvedBy],
          o.noBomReason ? ['mfg.noBomReason', o.noBomReason] : null, o.closeReason ? ['mfg.reason', o.closeReason] : null, o.status === 'closed' ? ['mfg.col.closeVariance', num(o.closeVariance, AMT)] : null,
          o.cancelReason ? ['mfg.reason', o.cancelReason] : null, o.notes ? ['mfg.notes', o.notes] : null])),
        o.materials.length ? panel('mfg.materials', table({ columns: [{ label: 'mfg.col.item', render: (m) => [code(m.item), m.extra ? ' ' : null, m.extra ? badge('mfg.extra', 'warn') : null] },
          { label: 'mfg.col.stage', render: (m) => (m.stage ? m.stage.code : '') }, { label: 'mfg.col.qtyStd', cls: 'num-col', render: (m) => num(m.stdQty) }, { label: 'mfg.col.issued', cls: 'num-col', render: (m) => num(m.issued) },
          { label: 'mfg.col.returned', cls: 'num-col', render: (m) => num(m.returned) }, { label: 'mfg.col.net', cls: 'num-col', render: (m) => num(m.net) }, { label: 'mfg.col.diff', cls: 'num-col', render: (m) => num(m.diff) },
          { label: 'mfg.col.remaining', cls: 'num-col', render: (m) => num(m.remaining) }, { label: 'mfg.col.stdUnitCost', cls: 'num-col', render: (m) => num(m.stdUnitCost, UC) }, { label: 'mfg.col.value', cls: 'num-col', render: (m) => num(m.netValue, AMT) }], rows: o.materials })) : null,
        o.operations.length ? panel('mfg.operations', table({ columns: [{ label: 'mfg.col.seq', render: (x) => ltr(String(x.seq)) }, { label: 'mfg.col.stage', render: (x) => code(x.stage) }, { label: 'mfg.col.workCenter', render: (x) => code(x.workCenter) },
          { label: 'mfg.col.stdLaborHours', cls: 'num-col', render: (x) => num(x.stdLaborHours) }, { label: 'mfg.col.actualLaborHours', cls: 'num-col', render: (x) => num(x.actualLaborHours) },
          { label: 'mfg.col.stdMachineHours', cls: 'num-col', render: (x) => num(x.stdMachineHours) }, { label: 'mfg.col.actualMachineHours', cls: 'num-col', render: (x) => num(x.actualMachineHours) },
          { label: 'mfg.col.laborCost', cls: 'num-col', render: (x) => num(x.laborCost, AMT) }, { label: 'mfg.col.machineCost', cls: 'num-col', render: (x) => num(x.machineCost, AMT) }, { label: 'mfg.col.overhead', cls: 'num-col', render: (x) => num(x.overhead, AMT) }], rows: o.operations })) : null,
        o.outputs.length ? panel('mfg.outputs', table({ columns: [{ label: 'mfg.col.item', render: (x) => code(x.item) }, { label: 'mfg.col.kind', render: (x) => t('mfg.out.' + x.kind) },
          { label: 'mfg.col.qtyPlanned', cls: 'num-col', render: (x) => num(x.plannedQty) }, { label: 'mfg.col.costWeight', cls: 'num-col', render: (x) => num(x.costWeight) }, { label: 'mfg.col.stdUnitValue', cls: 'num-col', render: (x) => num(x.stdUnitValue, UC) }], rows: o.outputs })) : null,
        o.status !== 'draft' ? panel('mfg.wipPanel', facts(Object.entries(o.wip.byElement).map(([k, v]) => ['mfg.el.' + k, num(v, AMT)]).concat([['mfg.col.balance', num(o.wip.balance, AMT)]])),
          table({ columns: [{ label: 'mfg.col.stage', render: (x) => (x.stage ? code(x.stage) : '—') }, { label: 'mfg.col.balance', cls: 'num-col', render: (x) => num(x.amount, AMT) }], rows: o.wip.byStage })) : null,
        allDocs.length ? panel('mfg.documents', table({ columns: [{ label: 'mfg.col.kind', render: (x) => t('mfg.doc.' + x.kind) }, { label: 'mfg.col.number', render: (x) => (x.__view ? link(x.__view, x.id, x.number || '#' + x.id) : ltr(x.number)) },
          { label: 'common.status', render: (x) => st(x.status) }, { label: 'mfg.col.date', render: (x) => ltr(x.date) },
          { label: 'mfg.col.value', cls: 'num-col', render: (x) => num(x.value ?? x.stockValue ?? (x.laborCost != null ? String(x.laborCost) : null), AMT) }], rows: allDocs })) : null,
        historyPanel(o.history));
    },
  };

  // ════════ 9. تخطيط احتياجات المواد ════════
  TAYL.views.mfgMrp = {
    key: 'nav.mfgMrp', perm: ['mfg_orders.view', 'mfg_reports.view'],
    async render(root) {
      const whs = await warehouses();
      const mode = select([{ value: 'orders', label: t('mfg.mrp.fromOrders') }, { value: 'adhoc', label: t('mfg.mrp.adhoc') }], 'orders', { 'aria-label': t('mfg.mrp.mode') });
      const product = cb(S.producible, null, 'mfg.col.product'); const qty = el('input', { dir: 'ltr', inputmode: 'decimal', 'aria-label': t('mfg.col.qty'), placeholder: t('mfg.col.qty') });
      const wh = whSel(whs, '', false); const multi = el('input', { type: 'checkbox', 'aria-label': t('mfg.multiLevel') }); multi.checked = true; const onlyShort = el('input', { type: 'checkbox', 'aria-label': t('mfg.onlyShortages') });
      const out = el('div');
      const run = wrap(async () => {
        const q = mode.value === 'adhoc' ? { productItemId: v0(product), qty: qty.value.trim(), warehouseId: wh.value, multi: multi.checked ? '1' : '0' } : { multi: multi.checked ? '1' : '0' };
        const r = await api.get(`${B}/mrp?${qs(q)}`);
        const rows = onlyShort.checked ? r.rows.filter((x) => x.shortage !== '0') : r.rows;
        fill(out, el('p', { class: 'notice', text: t('mfg.mrp.planningOnly') }), el('p', { class: 'muted', text: `${t('mfg.asOf')}: ${r.asOf} — ${t('mfg.shortages')}: ${r.shortages}` }),
          table({ columns: [{ label: 'mfg.col.level', render: (x) => ltr(String(x.level)) }, { label: 'mfg.col.item', render: (x) => code(x.item) }, { label: 'mfg.col.warehouse', render: (x) => (x.warehouse ? x.warehouse.code : '') },
            { label: 'mfg.col.required', cls: 'num-col', render: (x) => num(x.required) }, { label: 'mfg.col.onHand', cls: 'num-col', render: (x) => num(x.onHand) }, { label: 'mfg.col.reserved', cls: 'num-col', render: (x) => num(x.reserved) },
            { label: 'mfg.col.available', cls: 'num-col', render: (x) => num(x.available) }, { label: 'mfg.col.shortage', cls: 'num-col', render: (x) => num(x.shortage) }, { label: 'mfg.col.suggested', cls: 'num-col', render: (x) => num(x.suggested) },
            { label: 'mfg.col.action', render: (x) => (x.action === 'none' ? '' : badge('mfg.mrpAction.' + x.action, x.action === 'purchase' ? 'bad' : 'warn')) }, { label: 'mfg.col.sources', render: (x) => ltr(x.sources) }], rows }));
      });
      fill(root, pageHead('nav.mfgMrp'), el('p', { class: 'muted', text: t('mfg.mrpIntro') }),
        panel(null, el('div', { class: 'filters' }, mode, product.node, qty, wh, el('label', { class: 'inline' }, multi, ' ', t('mfg.multiLevel')), el('label', { class: 'inline' }, onlyShort, ' ', t('mfg.onlyShortages')), button('mfg.calculate', run, 'btn small primary'))), out);
      await run();
    },
  };

  // ════════ 10–11. صرف الخامات ومرتجعاتها ════════
  async function materialEditor(kind, orderId, after) {
    const o = orderId ? await api.get(`${B}/orders/${orderId}`) : null;
    const whs = await warehouses();
    const date = dateIn(new Date().toISOString().slice(0, 10));
    const wh = whSel(whs, o ? o.sourceWarehouseId : '', false);
    const over = el('input', { 'aria-label': t('mfg.overReason'), placeholder: t('mfg.overReason') }); const ovr = el('input', { 'aria-label': t('mfg.overrideReason'), placeholder: t('mfg.overrideReason') });
    const issueDocs = kind === 'return' && o ? o.issues.filter((x) => x.kind === 'issue' && x.status === 'posted') : [];
    const retOf = select(issueDocs.map((x) => ({ value: String(x.id), label: x.number })), '', { 'aria-label': t('mfg.returnOf') });
    let L;
    const linesBox = el('div');
    async function buildReturnLines() {
      if (!retOf.value) { fill(linesBox, el('p', { class: 'muted', text: t('mfg.noIssues') })); return; }
      const d = await api.get(`${B}/materials/${retOf.value}`);
      const rows = d.lines.map((l) => ({ refLineId: l.id, item: code(l.item), issued: l.baseQty, returned: l.returned, batchId: l.batchId, qty: el('input', { dir: 'ltr', inputmode: 'decimal', class: 'num', 'aria-label': t('mfg.col.qty') }) }));
      L = { values: () => rows.filter((r) => r.qty.value.trim()).map((r) => ({ refLineId: r.refLineId, qty: r.qty.value.trim(), ...(r.batchId ? { batchId: r.batchId } : {}) })) };
      fill(linesBox, table({ columns: [{ label: 'mfg.col.item', render: (r) => r.item }, { label: 'mfg.col.issued', cls: 'num-col', render: (r) => num(r.issued) }, { label: 'mfg.col.returned', cls: 'num-col', render: (r) => num(r.returned) },
        { label: 'mfg.col.qty', render: (r) => r.qty }], rows }));
      wh.value = String(d.warehouseId);
    }
    if (kind === 'issue') {
      const std = o ? o.materials.filter((m) => !m.extra && m.remaining !== '0').map((m) => ({ itemId: m.itemId, itemIdLabel: m.item.code, qty: m.remaining })) : [];
      L = lineEditor([{ key: 'itemId', label: 'mfg.col.item', type: 'item' }, { key: 'qty', label: 'mfg.col.qty', type: 'dec' }, { key: 'batchId', label: 'mfg.col.batchId', type: 'dec' },
        { key: 'overrideFefo', label: 'mfg.overrideFefo', type: 'check' }], std);
      fill(linesBox, L.node, el('p', { class: 'hint', text: t('mfg.fefoHint') }));
    } else { retOf.addEventListener('change', wrap(buildReturnLines)); }
    const field = (k, x) => el('div', { class: 'field' }, el('label', { text: t(k) }), x);
    const save = (post) => wrap(async () => {
      const lines = L.values().map((l) => ({ ...l, batchId: l.batchId ? Number.parseInt(l.batchId, 10) : undefined }));
      const d = await api.post(`${B}/materials`, { kind, orderId: o.id, warehouseId: Number.parseInt(wh.value, 10), docDate: date.value, ...(kind === 'return' && retOf.value ? { returnOfId: Number.parseInt(retOf.value, 10) } : {}),
        overReason: over.value.trim() || null, overrideReason: ovr.value.trim() || null, lines });
      if (post) await api.post(`${B}/materials/${d.id}/post`, { idempotencyKey: ikey() });
      close(); toast(t(post ? 'mfg.postedOk' : 'common.saved')); after(d);
    });
    const close = modal({ title: t(kind === 'issue' ? 'mfg.newIssue' : 'mfg.newReturn') + (o ? ` — ${o.number}` : ''), wide: true, body: el('div', null,
      el('div', { class: 'form-grid' }, field('mfg.col.date', date), field('mfg.col.warehouse', wh), kind === 'return' ? field('mfg.returnOf', retOf) : null, kind === 'issue' ? field('mfg.overReason', over) : null,
        kind === 'issue' ? field('mfg.overrideReason', ovr) : null), linesBox,
      el('div', { class: 'form-actions' }, button('mfg.saveDraft', save(false), 'btn'), button('mfg.savePost', save(true), 'btn primary'), button('common.cancel', () => close(), 'btn'))) });
    if (kind === 'return') await buildReturnLines();
  }
  const materialList = (kind) => {
    const v = listView({
      key: kind === 'issue' ? 'nav.mfgIssues' : 'nav.mfgReturns', perm: 'mfg_issues.view', url: `${B}/materials?kind=${kind}`, intro: kind === 'issue' ? 'mfg.issuesIntro' : 'mfg.returnsIntro',
      columns: [{ label: 'mfg.col.number', render: (d) => link('mfgMaterial', d.id, d.number || '#' + d.id) }, { label: 'common.status', render: (d) => st(d.status) },
        { label: 'mfg.col.order', render: (d) => link('mfgOrder', d.orderId, d.orderNumber) }, { label: 'mfg.col.warehouse', render: (d) => ltr(d.warehouseCode) }, { label: 'mfg.col.date', render: (d) => ltr(d.docDate) },
        { label: 'mfg.col.value', cls: 'num-col', render: (d) => num(d.totalValue, AMT) }],
      actions: () => [],
    });
    const base = v.render;
    v.render = async (root, app) => {
      await base(root, app);
      const p = params();
      if (p.get('new') === '1' && p.get('orderId') && app.can('mfg_issues.create')) await materialEditor(kind, p.get('orderId'), (d) => go(`#/mfgMaterial?id=${d.id}`)).catch((e) => toast(errorText(e), 'bad'));
      const head = root.querySelector('.page-actions');
      if (app.can('mfg_issues.create')) head.append(el('div', { class: 'filters' }, el('span', { class: 'muted', text: t('mfg.pickOrderHint') }), (() => {
        const ocb = cb(TAYL.combobox.lookupSource(`${B}/ref/open-orders`), null, 'mfg.col.order');
        return el('span', null, ocb.node, button(kind === 'issue' ? 'mfg.newIssue' : 'mfg.newReturn', wrap(() => (v0(ocb) ? materialEditor(kind, v0(ocb), (d) => go(`#/mfgMaterial?id=${d.id}`)) : null)), 'btn small primary'));
      })()));
    };
    return v;
  };
  TAYL.views.mfgIssues = materialList('issue');
  TAYL.views.mfgReturns = materialList('return');
  TAYL.views.mfgMaterial = {
    key: 'nav.mfgIssues', perm: 'mfg_issues.view',
    async render(root, app) {
      const d = await api.get(`${B}/materials/${params().get('id')}`);
      const reload = () => go(`#/mfgMaterial?id=${d.id}`);
      fill(root, pageHead(d.kind === 'issue' ? 'mfg.doc.issue' : 'mfg.doc.return', back(d.kind === 'issue' ? '#/mfgIssues' : '#/mfgReturns'), printBtn(app, 'mfg_issues.print', 'materials', d.id),
        d.status === 'draft' && app.can('mfg_issues.post') ? button('mfg.post', wrap(async () => { await api.post(`${B}/materials/${d.id}/post`, { idempotencyKey: ikey() }); toast(t('mfg.postedOk')); reload(); }), 'btn small primary') : null,
        d.status === 'draft' && app.can('mfg_issues.create') ? button('mfg.cancelDraft', wrap(async () => { await api.post(`${B}/materials/${d.id}/cancel`, {}); reload(); }), 'btn small danger') : null,
        d.status === 'posted' ? reverseBtn(app, 'mfg_issues.reverse', `${B}/materials/${d.id}/reverse`, reload) : null),
      panel(null, facts([['mfg.col.number', ltr(d.number || '#' + d.id)], ['common.status', st(d.status)], ['mfg.col.order', link('mfgOrder', d.orderId, d.orderNumber)], ['mfg.col.product', code(d.product)],
        ['mfg.col.warehouse', code(d.warehouse)], ['mfg.col.date', ltr(d.docDate)], ['mfg.col.stage', d.stage ? code(d.stage) : '—'], d.returnOfNumber ? ['mfg.returnOf', ltr(d.returnOfNumber)] : null,
        ['mfg.col.value', num(d.totalValue, AMT)], d.inventoryDoc ? ['mfg.inventoryDoc', link('invDocument', d.inventoryDoc.id, d.inventoryDoc.number)] : null, d.inventoryDoc ? ['mfg.glNumber', ltr(d.inventoryDoc.glNumber)] : null,
        d.overReason ? ['mfg.overReason', d.overReason] : null, d.overrideReason ? ['mfg.overrideReason', d.overrideReason] : null, d.reversalReason ? ['mfg.reason', d.reversalReason] : null])),
      panel('mfg.lines', table({ columns: [{ label: 'mfg.col.item', render: (l) => code(l.item) }, { label: 'mfg.col.qty', cls: 'num-col', render: (l) => num(l.qty) }, { label: 'mfg.col.unit', render: (l) => ltr(l.unitCode) },
        { label: 'mfg.col.qtyStd', cls: 'num-col', render: (l) => num(l.stdQty) }, { label: 'mfg.col.batch', render: (l) => ltr(l.batchNo || '') }, { label: 'mfg.col.returned', cls: 'num-col', render: (l) => num(l.returned) },
        { label: 'mfg.col.value', cls: 'num-col', render: (l) => num(l.value, AMT) }], rows: d.lines })), historyPanel(d.history));
    },
  };

  // ════════ 12. تسجيل العمالة الصناعية ════════
  async function laborEditor(orderId, after) {
    const o = await api.get(`${B}/orders/${orderId}`);
    const f = form({ fields: [
      { name: 'operationId', label: 'mfg.col.operation', type: 'select', required: true, numeric: true, options: o.operations.map((x) => ({ value: String(x.id), label: `${x.seq} — ${x.stage.code} / ${x.workCenter.code}` })) },
      { name: 'entryDate', label: 'mfg.col.date', type: 'date', required: true, value: new Date().toISOString().slice(0, 10) },
      { name: 'laborHours', label: 'mfg.col.laborHours', dir: 'ltr', inputmode: 'decimal' }, { name: 'laborRate', label: 'mfg.col.laborRate', dir: 'ltr', inputmode: 'decimal', hint: 'mfg.rateHint' },
      { name: 'machineHours', label: 'mfg.col.machineHours', dir: 'ltr', inputmode: 'decimal' }, { name: 'machineRate', label: 'mfg.col.machineRate', dir: 'ltr', inputmode: 'decimal' },
      { name: 'rateReason', label: 'mfg.rateReason', type: 'textarea' }, { name: 'notes', label: 'mfg.notes', type: 'textarea' },
    ], onCancel: () => close(), async onSubmit(v) {
      const r = await api.post(`${B}/time`, { orderId: o.id, ...Object.fromEntries(Object.entries(v).filter(([, x]) => x !== '' && x != null)), idempotencyKey: ikey() });
      close(); toast(t('mfg.postedOkNum', { number: r.number })); after();
    } });
    const close = modal({ title: `${t('mfg.recordLabor')} — ${o.number}`, wide: true, body: el('div', null, el('p', { class: 'muted', text: t('mfg.laborIntro') }), f.node) });
  }
  TAYL.views.mfgLabor = (() => {
    const v = listView({ key: 'nav.mfgLabor', perm: 'mfg_labor.view', url: `${B}/time`, intro: 'mfg.laborIntro',
      columns: [{ label: 'mfg.col.number', render: (x) => ltr(x.number) }, { label: 'common.status', render: (x) => st(x.status) }, { label: 'mfg.col.order', render: (x) => link('mfgOrder', x.orderId, x.orderNumber) },
        { label: 'mfg.col.stage', render: (x) => ltr(x.stageCode || '') }, { label: 'mfg.col.workCenter', render: (x) => ltr(x.workCenterCode) }, { label: 'mfg.col.date', render: (x) => ltr(x.date) },
        { label: 'mfg.col.laborHours', cls: 'num-col', render: (x) => num(x.laborHours) }, { label: 'mfg.col.laborRate', cls: 'num-col', render: (x) => num(x.laborRate, UC) }, { label: 'mfg.col.laborCost', cls: 'num-col', render: (x) => num(x.laborCost, AMT) },
        { label: 'mfg.col.machineHours', cls: 'num-col', render: (x) => num(x.machineHours) }, { label: 'mfg.col.machineCost', cls: 'num-col', render: (x) => num(x.machineCost, AMT) }, { label: 'mfg.col.overhead', cls: 'num-col', render: (x) => num(x.overhead, AMT) },
        { label: 'mfg.glNumber', render: (x) => ltr(x.glNumber || '') }, { label: 'common.actions', render: (x) => (x.status === 'posted' ? reverseBtn(TAYL.app, 'mfg_labor.reverse', `${B}/time/${x.id}/reverse`, () => go(location.hash)) : null) }] });
    const base = v.render;
    v.render = async (root, app) => {
      await base(root, app);
      const p = params();
      if (p.get('new') === '1' && p.get('orderId') && app.can('mfg_labor.create')) await laborEditor(p.get('orderId'), () => go('#/mfgLabor')).catch((e) => toast(errorText(e), 'bad'));
      if (app.can('mfg_labor.create')) {
        const ocb = cb(TAYL.combobox.lookupSource(`${B}/ref/open-orders`), null, 'mfg.col.order');
        root.querySelector('.page-actions').append(el('span', null, ocb.node, button('mfg.recordLabor', wrap(() => (v0(ocb) ? laborEditor(v0(ocb), () => go(location.hash)) : null)), 'btn small primary')));
      }
    };
    return v;
  })();

  // ════════ 13. التكاليف غير المباشرة الفعلية ════════
  TAYL.views.mfgOverhead = (() => {
    const v = listView({ key: 'nav.mfgOverhead', perm: 'mfg_overhead.view', url: `${B}/overhead`, intro: 'mfg.overheadIntro',
      columns: [{ label: 'mfg.col.number', render: (x) => ltr(x.number) }, { label: 'common.status', render: (x) => st(x.status) }, { label: 'mfg.col.date', render: (x) => ltr(x.date) },
        { label: 'mfg.col.category', render: (x) => t('mfg.cat.' + x.category) }, { label: 'mfg.col.workCenter', render: (x) => ltr(x.workCenterCode || '') }, { label: 'mfg.col.costCenter', render: (x) => ltr(x.costCenter ? x.costCenter.code : '') },
        { label: 'mfg.col.account', render: (x) => ltr(x.expenseAccount.code) }, { label: 'mfg.col.counterAccount', render: (x) => ltr(x.counterAccount.code) }, { label: 'mfg.col.amount', cls: 'num-col', render: (x) => num(x.amount, AMT) },
        { label: 'mfg.col.allocation', render: (x) => ltr(x.allocationNumber || '') }, { label: 'mfg.glNumber', render: (x) => ltr(x.glNumber || '') },
        { label: 'common.actions', render: (x) => (x.status === 'posted' && !x.allocationNumber ? reverseBtn(TAYL.app, 'mfg_overhead.reverse', `${B}/overhead/${x.id}/reverse`, () => go(location.hash)) : null) }],
      actions: (app, load) => [app.can('mfg_overhead.create') ? button('mfg.addOverhead', wrap(async () => {
        const m = await meta(); const brs = await branches();
        const f = form({ fields: [
          { name: 'branchId', label: 'mfg.col.branch', type: 'select', required: true, numeric: true, options: brs.map((b) => ({ value: String(b.id), label: b.code })) },
          { name: 'workCenterId', label: 'mfg.col.workCenter', type: 'combobox', source: S.wc }, { name: 'costCenterId', label: 'mfg.col.costCenter', type: 'combobox', source: S.cc },
          { name: 'entryDate', label: 'mfg.col.date', type: 'date', required: true, value: new Date().toISOString().slice(0, 10) },
          { name: 'category', label: 'mfg.col.category', type: 'select', required: true, options: m.categories.map((c) => ({ value: c, label: t('mfg.cat.' + c) })) },
          { name: 'amount', label: 'mfg.col.amount', required: true, dir: 'ltr', inputmode: 'decimal' },
          { name: 'expenseAccountId', label: 'mfg.col.account', type: 'combobox', source: S.account, hint: 'mfg.inheritHint' }, { name: 'counterAccountId', label: 'mfg.col.counterAccount', type: 'combobox', source: S.account, hint: 'mfg.inheritHint' },
          { name: 'description', label: 'mfg.col.description', type: 'textarea' },
        ], onCancel: () => close(), async onSubmit(x) { const r = await api.post(`${B}/overhead`, { ...x, idempotencyKey: ikey() }); close(); toast(t('mfg.postedOkNum', { number: r.number })); load(); } });
        const close = modal({ title: t('mfg.addOverhead'), wide: true, body: f.node });
      }), 'btn primary') : null] });
    return v;
  })();

  // ════════ 14. إعدادات تحميل التكاليف والتوزيع الفعلي ════════
  TAYL.views.mfgAllocations = {
    key: 'nav.mfgAllocations', perm: 'mfg_overhead.view',
    async render(root, app) {
      const m = await meta();
      const wc = cb(S.wc, null, 'mfg.col.workCenter'); const basis = select(m.allocationBases.map((b) => ({ value: b, label: t('mfg.abasis.' + b) })), 'labor_hours', { 'aria-label': t('mfg.col.basis') });
      const from = dateIn(''); const to = dateIn(''); const date = dateIn(new Date().toISOString().slice(0, 10));
      const pvOut = el('div'); const listOut = el('div');
      const body = () => ({ workCenterId: v0(wc), basis: basis.value, periodFrom: from.value, periodTo: to.value, entryDate: date.value });
      const preview = wrap(async () => {
        const r = await api.post(`${B}/allocations/preview`, body());
        fill(pvOut, facts([['mfg.col.total', num(r.total, AMT)], ['mfg.col.totalBasis', num(r.totalBasis)], ['mfg.col.rate', num(r.rate, UC)], ['mfg.actuals', ltr(r.actuals.map((a) => a.number).join(', '))]]),
          table({ columns: [{ label: 'mfg.col.order', render: (x) => link('mfgOrder', x.orderId, x.orderNumber) }, { label: 'mfg.col.basisQty', cls: 'num-col', render: (x) => num(x.basisQty) }, { label: 'mfg.col.amount', cls: 'num-col', render: (x) => num(x.amount, AMT) }], rows: r.lines }),
          r.skipped.length ? el('p', { class: 'notice warn', text: `${t('mfg.skippedOrders')}: ${r.skipped.map((x) => x.orderNumber).join(', ')}` }) : null,
          app.can('mfg_overhead.allocate') && r.lines.length ? button('mfg.allocate', wrap(async () => { const x = await api.post(`${B}/allocations`, { ...body(), idempotencyKey: ikey() }); toast(t('mfg.postedOkNum', { number: x.number })); loadList(); fill(pvOut); }), 'btn primary') : null);
      });
      async function loadList() {
        const r = await api.get(`${B}/allocations`);
        fill(listOut, table({ columns: [{ label: 'mfg.col.number', render: (a) => ltr(a.number) }, { label: 'common.status', render: (a) => st(a.status) }, { label: 'mfg.col.workCenter', render: (a) => ltr(a.workCenterCode) },
          { label: 'mfg.col.basis', render: (a) => t('mfg.abasis.' + a.basis) }, { label: 'mfg.col.period', render: (a) => ltr(`${a.periodFrom} → ${a.periodTo}`) }, { label: 'mfg.col.total', cls: 'num-col', render: (a) => num(a.total, AMT) },
          { label: 'mfg.col.rate', cls: 'num-col', render: (a) => num(a.rate, UC) }, { label: 'mfg.col.orders', render: (a) => a.lines.map((l) => `${l.orderNumber}: ${dec(l.amount, AMT)}`).join(' / ') },
          { label: 'common.actions', render: (a) => (a.status === 'posted' ? reverseBtn(app, 'mfg_overhead.reverse', `${B}/allocations/${a.id}/reverse`, loadList) : null) }], rows: r.items }));
      }
      fill(root, pageHead('nav.mfgAllocations', app.can('mfg_work_centers.view') ? el('a', { class: 'btn small', href: '#/mfgWorkCenters', text: t('mfg.standardRates') }) : null),
        el('p', { class: 'muted', text: t('mfg.allocationsIntro') }),
        panel('mfg.actualAllocation', el('div', { class: 'filters' }, wc.node, basis, el('label', { class: 'inline' }, t('mfg.from'), ' ', from), el('label', { class: 'inline' }, t('mfg.to'), ' ', to),
          el('label', { class: 'inline' }, t('mfg.col.date'), ' ', date), button('mfg.preview', preview, 'btn small primary')), pvOut),
        panel('mfg.allocationRuns', listOut));
      await loadList();
    },
  };

  // ════════ 16–17. استلام الإنتاج، والمنتجات الثانوية والهالك ════════
  async function receiptEditor(orderId, after) {
    const o = await api.get(`${B}/orders/${orderId}`);
    const whs = await warehouses();
    const outs = o.outputs.filter((x) => x.kind !== 'main');
    const date = dateIn(new Date().toISOString().slice(0, 10));
    const fin = el('input', { type: 'checkbox', 'aria-label': t('mfg.isFinal') });
    const over = el('input', { 'aria-label': t('mfg.overReason') });
    const stage = select([{ value: '', label: '—' }, ...o.operations.map((x) => ({ value: String(x.stageId), label: x.stage.code }))], '', { 'aria-label': t('mfg.col.stage') });
    const L = lineEditor([
      { key: 'kind', label: 'mfg.col.kind', type: 'select', options: () => ['main', 'co_product', 'by_product', 'scrap'].map((k) => ({ value: k, label: t('mfg.out.' + k) })) },
      { key: 'itemId', label: 'mfg.col.item', type: 'item' },
      { key: 'quality', label: 'mfg.col.quality', type: 'select', options: () => ['good', 'inspection', 'damaged'].map((k) => ({ value: k, label: t('mfg.quality.' + k) })) },
      { key: 'qty', label: 'mfg.col.qty', type: 'dec' },
      { key: 'warehouseId', label: 'mfg.col.warehouse', type: 'select', options: () => [{ value: '', label: t('mfg.defaultWh') }, ...whs.map((w) => ({ value: String(w.id), label: w.code }))] },
      { key: 'batchNo', label: 'mfg.col.batch', type: 'text' }, { key: 'expiryDate', label: 'mfg.col.expiryDate', type: 'text' },
    ], [{ kind: 'main', quality: 'good', qty: o.remainingQty }, ...outs.map((x) => ({ kind: x.kind, itemId: x.itemId, itemIdLabel: x.item.code, quality: 'good' }))]);
    const pvOut = el('div');
    const body = () => ({ orderId: o.id, receiptDate: date.value, isFinal: fin.checked, stageId: stage.value ? Number.parseInt(stage.value, 10) : null, overReason: over.value.trim() || null,
      lines: L.values().filter((l) => l.qty).map((l) => ({ ...l, itemId: l.kind === 'main' ? undefined : l.itemId, warehouseId: l.quality === 'damaged' || !l.warehouseId ? undefined : Number.parseInt(l.warehouseId, 10), batchNo: l.batchNo || undefined, expiryDate: l.expiryDate || undefined })) });
    const preview = wrap(async () => {
      const r = await api.post(`${B}/receipts/preview`, body());
      fill(pvOut, facts([['mfg.col.wipBefore', num(r.wipBefore, AMT)], ['mfg.col.outputOverhead', num(r.outputOverhead, AMT)], ['mfg.col.relieved', num(r.share, AMT)], ['mfg.col.byproductValue', num(r.byproductValue, AMT)],
        ['mfg.col.jointCost', num(r.joint, AMT)], ['mfg.col.normalSpoilage', num(r.normalSpoilage)], ['mfg.col.abnormal', num(r.abnormal)], ['mfg.col.abnormalValue', num(r.abnormalValue, AMT)],
        ['mfg.col.stockValue', num(r.stockValue, AMT)], ['mfg.col.unitCost', num(r.unitCost, UC)], ['mfg.col.stdUnitCost', num(r.stdUnitCost, UC)], ['mfg.isFinal', t(r.final ? 'common.yes' : 'common.no')]]),
      table({ columns: [{ label: 'mfg.col.item', render: (x) => code(x.item) }, { label: 'mfg.col.kind', render: (x) => t('mfg.out.' + x.kind) }, { label: 'mfg.col.quality', render: (x) => t('mfg.quality.' + x.quality) },
        { label: 'mfg.col.qty', cls: 'num-col', render: (x) => num(x.qty) }, { label: 'mfg.col.value', cls: 'num-col', render: (x) => num(x.value, AMT) }, { label: 'mfg.col.unitCost', cls: 'num-col', render: (x) => num(x.unitCost, UC) }], rows: r.lines }));
    });
    const field = (k, x) => el('div', { class: 'field' }, el('label', { text: t(k) }), x);
    const post = wrap(async () => { const r = await api.post(`${B}/receipts`, { ...body(), idempotencyKey: ikey() }); close(); toast(t('mfg.postedOkNum', { number: r.number })); after(r); });
    const close = modal({ title: `${t('mfg.receiveProduction')} — ${o.number}`, wide: true, body: el('div', null, el('p', { class: 'muted', text: t('mfg.receiptIntro') }),
      el('div', { class: 'form-grid' }, field('mfg.col.date', date), field('mfg.col.stage', stage), field('mfg.overReason', over), el('label', { class: 'inline' }, fin, ' ', t('mfg.isFinal'))),
      L.node, el('div', { class: 'form-actions' }, button('mfg.previewCost', preview, 'btn'), button('mfg.post', post, 'btn primary'), button('common.cancel', () => close(), 'btn')), pvOut) });
  }
  TAYL.views.mfgReceipts = (() => {
    const v = listView({ key: 'nav.mfgReceipts', perm: 'mfg_receipts.view', url: `${B}/receipts`, intro: 'mfg.receiptsIntro',
      columns: [{ label: 'mfg.col.number', render: (x) => link('mfgReceipt', x.id, x.number) }, { label: 'common.status', render: (x) => st(x.status) }, { label: 'mfg.col.order', render: (x) => link('mfgOrder', x.orderId, x.orderNumber) },
        { label: 'mfg.col.product', render: (x) => ltr(x.productCode) }, { label: 'mfg.col.date', render: (x) => ltr(x.date) }, { label: 'mfg.col.goodQty', cls: 'num-col', render: (x) => num(x.goodQty) },
        { label: 'mfg.col.damaged', cls: 'num-col', render: (x) => num(x.damagedQty) }, { label: 'mfg.col.stockValue', cls: 'num-col', render: (x) => num(x.stockValue, AMT) }, { label: 'mfg.col.unitCost', cls: 'num-col', render: (x) => num(x.unitCost, UC) },
        { label: 'mfg.col.stdUnitCost', cls: 'num-col', render: (x) => num(x.stdUnitCost, UC) }, { label: 'mfg.isFinal', render: (x) => (x.isFinal ? badge('mfg.final', 'ok') : '') }] });
    const base = v.render;
    v.render = async (root, app) => {
      await base(root, app);
      const p = params();
      if (p.get('new') === '1' && p.get('orderId') && app.can('mfg_receipts.create')) await receiptEditor(p.get('orderId'), (r) => go(`#/mfgReceipt?id=${r.id}`)).catch((e) => toast(errorText(e), 'bad'));
      if (app.can('mfg_receipts.create')) {
        const ocb = cb(TAYL.combobox.lookupSource(`${B}/ref/open-orders`), null, 'mfg.col.order');
        root.querySelector('.page-actions').append(el('span', null, ocb.node, button('mfg.receiveProduction', wrap(() => (v0(ocb) ? receiptEditor(v0(ocb), (r) => go(`#/mfgReceipt?id=${r.id}`)) : null)), 'btn small primary')));
      }
    };
    return v;
  })();
  TAYL.views.mfgReceipt = {
    key: 'nav.mfgReceipts', perm: 'mfg_receipts.view',
    async render(root, app) {
      const r = await api.get(`${B}/receipts/${params().get('id')}`);
      const reload = () => go(`#/mfgReceipt?id=${r.id}`);
      fill(root, pageHead('mfg.doc.receipt', back('#/mfgReceipts'), printBtn(app, 'mfg_receipts.print', 'receipts', r.id), r.status === 'posted' ? reverseBtn(app, 'mfg_receipts.reverse', `${B}/receipts/${r.id}/reverse`, reload) : null),
        panel(null, facts([['mfg.col.number', ltr(r.number)], ['common.status', st(r.status)], ['mfg.col.order', link('mfgOrder', r.orderId, r.orderNumber)], ['mfg.col.product', code(r.product)], ['mfg.col.date', ltr(r.date)],
          ['mfg.col.stage', r.stage ? code(r.stage) : '—'], ['mfg.isFinal', t(r.isFinal ? 'common.yes' : 'common.no')], ['mfg.col.goodQty', num(r.goodQty)], ['mfg.col.damaged', num(r.damagedQty)],
          ['mfg.col.normalSpoilage', num(r.normalSpoilageQty)], ['mfg.col.abnormal', num(r.abnormalQty)], ['mfg.col.wipBefore', num(r.wipBefore, AMT)], ['mfg.col.outputOverhead', num(r.appliedOverhead, AMT)],
          ['mfg.col.relieved', num(r.relieved, AMT)], ['mfg.col.byproductValue', num(r.byproductValue, AMT)], ['mfg.col.jointCost', num(r.jointCost, AMT)], ['mfg.col.abnormalValue', num(r.abnormalValue, AMT)],
          ['mfg.col.stockValue', num(r.stockValue, AMT)], ['mfg.col.rounding', num(r.rounding, AMT)], ['mfg.col.unitCost', num(r.unitCost, UC)], ['mfg.col.stdUnitCost', num(r.stdUnitCost, UC)],
          r.glNumber ? ['mfg.glNumber', ltr(r.glNumber)] : null, r.overReason ? ['mfg.overReason', r.overReason] : null, r.reversalReason ? ['mfg.reason', r.reversalReason] : null])),
        panel('mfg.lines', table({ columns: [{ label: 'mfg.col.item', render: (l) => code(l.item) }, { label: 'mfg.col.kind', render: (l) => t('mfg.out.' + l.kind) }, { label: 'mfg.col.quality', render: (l) => t('mfg.quality.' + l.quality) },
          { label: 'mfg.col.qty', cls: 'num-col', render: (l) => num(l.qty) }, { label: 'mfg.col.warehouse', render: (l) => (l.warehouse ? l.warehouse.code : '—') }, { label: 'mfg.col.batch', render: (l) => ltr(l.batchNo || '') },
          { label: 'mfg.col.value', cls: 'num-col', render: (l) => num(l.value, AMT) }, { label: 'mfg.col.unitCost', cls: 'num-col', render: (l) => num(l.unitCost, UC) },
          { label: 'mfg.inventoryDoc', render: (l) => (l.inventoryDoc ? link('invDocument', l.inventoryDoc.id, l.inventoryDoc.number) : '') }], rows: r.lines })),
        r.gl.length ? panel('mfg.journal', glTable(r.gl)) : null, historyPanel(r.history));
    },
  };

  // ════════ مراكز التقارير (15 WIP، 17 الثانوي والهالك، 21 المركز) ════════
  const DOC_ROUTES = { order: 'mfgOrder', receipt: 'mfgReceipt', material: 'mfgMaterial' };
  function reportTable(r) {
    const fmt = (c, v) => {
      if (v == null || v === '') return '';
      if (c.type === 'amount') return num(v, AMT);
      if (c.type === 'price') return num(v, UC);
      if (['qty', 'pct'].includes(c.type)) return num(v);
      if (c.type === 'int') return ltr(String(v));
      if (typeof v === 'object' && 'ar' in v) return name({ nameAr: v.ar, nameEn: v.en });
      if (c.i18n) return t(c.i18n + v);
      return c.type === 'date' ? ltr(v) : String(v);
    };
    const cols = r.columns.map((c, i) => ({ label: c.label, cls: ['amount', 'price', 'qty', 'pct', 'int'].includes(c.type) ? 'num-col' : null,
      render: (row) => (i === 0 && row.doc && DOC_ROUTES[row.doc.type] ? el('a', { href: `#/${DOC_ROUTES[row.doc.type]}?id=${row.doc.id}` }, fmt(c, row[c.key]))
        : i === 0 && row.doc && row.doc.orderId ? el('a', { href: `#/mfgOrder?id=${row.doc.orderId}` }, fmt(c, row[c.key])) : fmt(c, row[c.key])) }));
    const rows = [...r.rows];
    if (Object.keys(r.totals || {}).length) rows.push({ ...Object.fromEntries(r.columns.map((c, i) => [c.key, i === 0 ? t('mfg.total') : r.totals[c.key] ?? ''])) });
    return el('div', null, r.notGl ? el('p', { class: 'notice', text: t('mfg.notGlNote') }) : null,
      r.reconciled === false ? el('p', { class: 'notice warn', text: t('mfg.recon.hasDiff') }) : r.reconciled ? el('p', { class: 'notice', text: t('mfg.recon.allOk') }) : null,
      r.otherSources ? el('p', { class: 'notice warn', text: t('mfg.recon.otherNote') }) : null, table({ columns: cols, rows }));
  }
  const FILTERS = { asOf: ['wip', 'requirements', 'shortages', 'reconciliation'], wc: ['labor-cost', 'overhead', 'allocations', 'absorption'], stage: ['by-stage', 'labor-cost', 'finished', 'semi-finished'] };
  function reportsView(navKey, names, intro) {
    return {
      key: navKey, perm: 'mfg_reports.view',
      async render(root, app) {
        const m = await meta(); const brs = await branches(); const p = params();
        const list = names || Object.values(m.reportGroups).flat();
        const rs = select(Object.entries(m.reportGroups).flatMap(([g, rr]) => rr.filter((x) => list.includes(x)).map((x) => ({ value: x, label: `${t('mfg.rgroup.' + g)} — ${t('mfg.report.' + x)}` }))),
          list.includes(p.get('report')) ? p.get('report') : list[0], { 'aria-label': t('mfg.report') });
        const ctl = { branchId: select([{ value: 'all', label: t('ledger.allBranches') }, ...brs.map((b) => ({ value: String(b.id), label: b.code }))], 'all', { 'aria-label': t('mfg.col.branch') }),
          from: dateIn(''), to: dateIn(''), asOf: dateIn(''), productItemId: cb(S.product, null, 'mfg.col.product'), costCenterId: cb(S.cc, null, 'mfg.col.costCenter'),
          workCenterId: cb(S.wc, null, 'mfg.col.workCenter'), stageId: cb(S.stage, null, 'mfg.col.stage'), orderId: el('input', { dir: 'ltr', inputmode: 'numeric', 'aria-label': t('mfg.col.orderId'), placeholder: t('mfg.col.orderId') }) };
        const filterBox = el('div', { class: 'filters' }); const out = el('div');
        const keys = () => ['branchId', ...(FILTERS.asOf.includes(rs.value) ? ['asOf'] : ['from', 'to']), 'productItemId', 'orderId', 'costCenterId', ...(FILTERS.wc.includes(rs.value) ? ['workCenterId'] : []), ...(FILTERS.stage.includes(rs.value) ? ['stageId'] : [])];
        const lab = { from: 'mfg.from', to: 'mfg.to', asOf: 'mfg.asOf' };
        const node = (k) => (ctl[k].node || ctl[k]);
        const draw = () => fill(filterBox, rs, keys().map((k) => (lab[k] ? el('label', { class: 'inline' }, t(lab[k]), ' ', node(k)) : node(k))), button('mfg.show', wrap(run), 'btn small primary'));
        const query = () => { const q = {}; for (const k of keys()) { const c = ctl[k]; const v = c.node ? v0(c) : c.value; if (v) q[k] = String(v); } return new URLSearchParams(q).toString(); };
        async function run() {
          const q = query();
          const r = await api.get(`${B}/reports/${rs.value}?${q}`);
          fill(out, panel(null, el('div', { class: 'form-actions start' },
            app.can('mfg_reports.print') ? button('common.print', () => TAYL.ui.printFrom(`${B}/reports/${rs.value}/print?${q}&lang=${window.I18N.lang}`), 'btn small') : null,
            app.can('mfg_reports.export') ? button('common.export', () => TAYL.ui.download(`${B}/reports/${rs.value}/export.xlsx?${q}&lang=${window.I18N.lang}`, `${rs.value}.xlsx`), 'btn small') : null),
          reportTable(r)));
        }
        rs.addEventListener('change', () => { draw(); fill(out); });
        draw();
        fill(root, pageHead(navKey), intro ? el('p', { class: 'muted', text: t(intro) }) : null, panel(null, filterBox), out);
        await wrap(run)();
      },
    };
  }
  TAYL.views.mfgWip = reportsView('nav.mfgWip', ['wip', 'order-cost', 'reconciliation'], 'mfg.wipIntro');
  TAYL.views.mfgScrap = reportsView('nav.mfgScrap', ['scrap', 'by-products'], 'mfg.scrapIntro');
  TAYL.views.mfgReports = reportsView('nav.mfgReports', null, null);

  // ════════ 18. حساب تكلفة الإنتاج (بطاقة تكلفة الأمر) ════════
  const orderPicker = async (view) => {
    const ocb = cb(TAYL.combobox.lookupSource(`${B}/ref/orders`), null, 'mfg.col.order');
    return el('div', { class: 'filters' }, ocb.node, button('mfg.show', () => (v0(ocb) ? go(`#/${view}?id=${v0(ocb)}`) : null), 'btn small primary'));
  };
  TAYL.views.mfgCosting = {
    key: 'nav.mfgCosting', perm: 'mfg_costing.view',
    async render(root) {
      const id = params().get('id');
      const picker = await orderPicker('mfgCosting');
      if (!id) { fill(root, pageHead('nav.mfgCosting'), el('p', { class: 'muted', text: t('mfg.costingIntro') }), panel(null, picker)); return; }
      const c = await api.get(`${B}/orders/${id}/cost`);
      fill(root, pageHead('nav.mfgCosting', link('mfgOrder', c.orderId, c.orderNumber)), el('p', { class: 'muted', text: t('mfg.costingIntro') }), panel(null, picker),
        panel('mfg.costElements', facts([['mfg.col.product', code(c.product)], ['common.status', st(c.status)], ['mfg.col.qtyPlanned', num(c.qtyPlanned)], ['mfg.col.received', num(c.received.good)],
          ...Object.entries(c.added).map(([k, v]) => ['mfg.el.' + k, num(v, AMT)]), ['mfg.col.total', num(c.totalAdded, AMT)],
          ...Object.entries(c.relieved).map(([k, v]) => ['mfg.rel.' + k, num(v, AMT)]), ['mfg.col.balance', num(c.wipBalance, AMT)],
          ['mfg.col.actualUnitCost', num(c.actualUnitCost, UC)], ['mfg.col.stdUnitCost', num(c.stdUnitCost, UC)], ['mfg.col.stdOfActual', num(c.stdOfActual, AMT)], ['mfg.col.closeVariance', num(c.closeVariance, AMT)]])),
        c.std ? panel('mfg.stdCost', facts([['mfg.el.material', num(c.std.material, AMT)], ['mfg.el.labor', num(c.std.labor, AMT)], ['mfg.el.machine', num(c.std.machine, AMT)], ['mfg.el.overhead', num(c.std.overhead, AMT)],
          ['mfg.col.total', num(c.std.total, AMT)], c.std.missingPrices && c.std.missingPrices.length ? ['mfg.missingPrices', c.std.missingPrices.join(', ')] : null])) : null,
        panel('mfg.byStage', table({ columns: [{ label: 'mfg.col.stage', render: (x) => (x.stage ? code(x.stage) : '—') },
          ...['material', 'labor', 'machine', 'overhead', 'transfer', 'output', 'byproduct', 'abnormal', 'variance'].map((k) => ({ label: 'mfg.el.' + k, cls: 'num-col', render: (x) => num(x.elements[k], AMT) })),
          { label: 'mfg.col.balance', cls: 'num-col', render: (x) => num(x.balance, AMT) }], rows: c.byStage })));
    },
  };
  // ════════ 19. تحليل الانحرافات ════════
  TAYL.views.mfgVariances = {
    key: 'nav.mfgVariances', perm: 'mfg_costing.view',
    async render(root) {
      const id = params().get('id');
      const picker = await orderPicker('mfgVariances');
      if (!id) { fill(root, pageHead('nav.mfgVariances'), el('p', { class: 'muted', text: t('mfg.variancesIntro') }), panel(null, picker)); return; }
      const v = await api.get(`${B}/orders/${id}/variances`);
      fill(root, pageHead('nav.mfgVariances', link('mfgOrder', v.orderId, v.orderNumber)), el('p', { class: 'muted', text: t('mfg.variancesIntro') }), panel(null, picker),
        panel('mfg.varTotals', facts([['mfg.col.product', code(v.product)], ['mfg.col.basis', [num(v.basis), v.basisPlanned ? ' ' : null, v.basisPlanned ? badge('mfg.basisPlanned', 'warn') : null]],
          ...Object.entries(v.totals).map(([k, x]) => ['mfg.col.' + k, num(x, AMT)])]), el('p', { class: 'hint', text: t('mfg.scrapInfoHint') })),
        panel('mfg.varRows', table({ columns: [{ label: 'mfg.col.type', render: (r) => t('mfg.var.' + r.type) }, { label: 'mfg.col.item', render: (r) => (r.item ? code(r.item) : '') },
          { label: 'mfg.col.stage', render: (r) => (r.stage ? r.stage.code : '') }, { label: 'mfg.col.costCenter', render: (r) => (r.costCenter ? r.costCenter.code : '') },
          { label: 'mfg.col.qtyStd', cls: 'num-col', render: (r) => num(r.qtyStd ?? r.hoursStd) }, { label: 'mfg.col.qtyActual', cls: 'num-col', render: (r) => num(r.qtyActual ?? r.hoursActual) },
          { label: 'mfg.col.std', cls: 'num-col', render: (r) => num(r.std, AMT) }, { label: 'mfg.col.actual', cls: 'num-col', render: (r) => num(r.actual, AMT) }, { label: 'mfg.col.diff', cls: 'num-col', render: (r) => num(r.diff, AMT) },
          { label: 'mfg.col.pct', cls: 'num-col', render: (r) => (r.pct == null ? '' : num(r.pct, 2)) }, { label: 'mfg.reason', render: (r) => r.reason || '' }], rows: v.rows.filter((r) => !(r.std === '0' && r.actual === '0')) })));
    },
  };

  // ════════ 20. إعدادات التصنيع والتكاليف ════════
  TAYL.views.mfgSettings = {
    key: 'nav.mfgSettings', perm: ['mfg_settings.view', 'mfg_settings.manage'],
    async render(root, app) {
      const s = await api.get(`${B}/settings`);
      const can = app.can('mfg_settings.manage');
      const accF = (k) => ({ name: k, label: 'mfg.set.' + k, type: 'combobox', source: S.account, disabled: !can, value: s[k] ? { id: s[k], label: (s.accounts[k.replace(/Id$/, '')] || {}).code || '#' + s[k] } : null });
      const f1 = form({ fields: ['wipAccountId', 'laborAppliedAccountId', 'overheadAppliedAccountId', 'overheadExpenseAccountId', 'overheadCounterAccountId', 'abnormalScrapAccountId', 'varianceAccountId'].map(accF),
        submitKey: 'common.save', readOnly: !can, async onSubmit(v) { await api.put(`${B}/settings`, v); toast(t('common.saved')); metaCache = null; } });
      const bool = (k) => ({ name: k, label: 'mfg.set.' + k, type: 'checkbox', value: s[k], disabled: !can });
      const f2 = form({ fields: [bool('orderApproval'), bool('approverMustDiffer'), bool('allowWithoutBom'), bool('allowDuplicateBomLines'),
        { name: 'overIssuePct', label: 'mfg.set.overIssuePct', dir: 'ltr', value: s.overIssuePct, disabled: !can }, { name: 'overReceiptPct', label: 'mfg.set.overReceiptPct', dir: 'ltr', value: s.overReceiptPct, disabled: !can },
        { name: 'stdCostSource', label: 'mfg.set.stdCostSource', type: 'select', value: s.stdCostSource, disabled: !can, options: ['average', 'standard'].map((x) => ({ value: x, label: t('mfg.opt.stdCostSource.' + x) })) }],
      submitKey: 'common.save', readOnly: !can, async onSubmit(v) { await api.put(`${B}/settings`, v); toast(t('common.saved')); metaCache = null; } });
      fill(root, pageHead('nav.mfgSettings'), s.missing.length ? el('p', { class: 'notice warn', text: t('mfg.setupMissing') }) : null,
        panel('mfg.accountingSettings', el('p', { class: 'muted', text: t('mfg.accountingIntro') }), f1.node), panel('mfg.policies', el('p', { class: 'muted', text: t('mfg.policiesIntro') }), f2.node));
    },
  };

  // ── من القيد إلى مستند التصنيع ──
  TAYL.views.mfgJournal = {
    key: 'nav.mfgDashboard', perm: 'manufacturing.view',
    async render(root) {
      const r = await api.get(`${B}/journals/${params().get('id')}`);
      const h = r.kind === 'receipt' ? `#/mfgReceipt?id=${r.id}` : r.orderId ? `#/mfgOrder?id=${r.orderId}` : r.kind === 'allocation' ? '#/mfgAllocations' : '#/mfgOverhead';
      history.replaceState(null, '', h); go(h); fill(root);
    },
  };
})();
