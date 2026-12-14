'use strict';
const path = require('node:path');
const { HttpError } = require('../../core/errors');
const { idParam, validator } = require('../../core/validate');
const { writeSheet, sendXlsx } = require('../../core/xlsx');
const { registerMasterRoutes, masterActions } = require('../../core/master');
const { createCommon } = require('./common');
const { createEngine } = require('./engine');
const { createAssets } = require('./assets');
const { createDocuments } = require('./documents');
const { createDepreciation } = require('./depreciation');
const { createTransfers } = require('./transfers');
const { createReports } = require('./reports');

/**
 * الأصول الثابتة (المرحلة 9، الإصدار 1.0.0).
 *  - التكلفة ومجمع الإهلاك وانخفاض القيمة مشتقة من fa_txns المرتبطة سطرًا بسطر بقيود الأستاذ؛ لا رصيد مخزن.
 *  - كل قيد عبر services.ledger.post() (المصدر fixed_assets) بكاتب القيود الفرعية المشترك.
 *  - التكامل: المشتريات (أصل/تكلفة مشروع من سطر فاتورة مرحّلة بلا قيد جديد)، الخزينة (مقابل البيع على حساب وسيط يُحصَّل بسند قبض)،
 *    القوائم المالية (المصدر ضمن التدفقات؛ الإهلاك والانخفاض بنود غير نقدية تلقائيًا)، الأستاذ (مطابقة السجل وفحص السلامة).
 * الصلاحيات: resource.action بجزأين (الجدول في docs/PHASE9_REPORT.md).
 */
module.exports = {
  name: 'fixed-assets',
  version: '1.0.0',
  dependsOn: ['company-setup', 'security', 'fiscal-years', 'chart-accounts', 'cost-centers', 'currencies', 'numbering', 'journal', 'year-end', 'financial-statements', 'treasury', 'purchasing', 'cash-bank'],
  migrationsDir: path.join(__dirname, 'migrations'),

  register(router, services) {
    const { db, audit } = services;
    const G = 'fixed_assets';
    services.permissions.register('fixed-assets', [
      { resource: 'fa_assets', group: G, actions: ['view', 'create', 'update', 'disable', 'approve', 'print', 'export'], special: ['capitalize', 'reverse', 'change_estimate', 'cancel', 'override_rate'] },
      { resource: 'fa_categories', group: G, actions: masterActions() },
      { resource: 'fa_locations', group: G, actions: masterActions() },
      { resource: 'fa_projects', group: G, actions: ['view', 'create', 'update', 'approve', 'post'], special: ['capitalize', 'reverse'] },
      { resource: 'fa_depreciation', group: G, actions: ['view', 'post', 'print', 'export'], special: ['run', 'reverse'] },
      { resource: 'fa_improvements', group: G, actions: ['view', 'create', 'approve', 'post'], special: ['reverse'] },
      { resource: 'fa_impairments', group: G, actions: ['view', 'create', 'approve', 'post'], special: ['reverse'] },
      { resource: 'fa_transfers', group: G, actions: ['view', 'create', 'approve', 'post'], special: ['cancel'] },
      { resource: 'fa_disposals', group: G, actions: ['view', 'create', 'approve', 'post'], special: ['reverse'] },
      { resource: 'fa_counts', group: G, actions: ['view', 'create', 'approve'], special: ['count'] },
      { resource: 'fa_reports', group: G, actions: ['view', 'print', 'export'] },
      { resource: 'fa_settings', group: G, actions: ['view'], special: ['manage'] },
    ]);
    const C = createCommon(services);
    const E = createEngine(services, C);
    const A = createAssets(services, C, E);
    const DOC = createDocuments(services, C, E);
    const DEP = createDepreciation(services, C, E);
    const TR = createTransfers(services, C, E);
    const REP = createReports(services, C, E);
    services.fixedAssets = { common: C, engine: E, assets: A, documents: DOC, depreciation: DEP, transfers: TR, reports: REP };

    // ── حماية البيانات المرتبطة ──
    const used = (sql) => (d, x) => !!d.prepare(sql).get(...Array(sql.split('?').length - 1).fill(x));
    services.usage.register('account', 'fixed-assets', used(`SELECT 1 FROM fa_settings WHERE ? IN (cip_account_id, interbranch_account_id, disposal_clearing_account_id)
      UNION ALL SELECT 1 FROM fa_categories WHERE ? IN (asset_account_id, accum_account_id, expense_account_id, impairment_loss_account_id, accum_impairment_account_id, disposal_account_id)
      UNION ALL SELECT 1 FROM fa_assets WHERE ? IN (asset_account_id, accum_account_id, expense_account_id) UNION ALL SELECT 1 FROM fa_gl_lines WHERE account_id = ? UNION ALL SELECT 1 FROM fa_projects WHERE cip_account_id = ? LIMIT 1`));
    services.usage.register('branch', 'fixed-assets', used('SELECT 1 FROM fa_assets WHERE branch_id = ? UNION ALL SELECT 1 FROM fa_journals WHERE branch_id = ? LIMIT 1'));
    services.usage.register('cost_center', 'fixed-assets', used('SELECT 1 FROM fa_assets WHERE cost_center_id = ? UNION ALL SELECT 1 FROM fa_gl_lines WHERE cost_center_id = ? LIMIT 1'));
    services.usage.register('fa_category', 'fixed-assets', used('SELECT 1 FROM fa_assets WHERE category_id = ? LIMIT 1'));
    services.usage.register('fa_location', 'fixed-assets', used('SELECT 1 FROM fa_assets WHERE ? IN (location_id, department_id, section_id) UNION ALL SELECT 1 FROM fa_transfers WHERE ? IN (to_location_id, from_location_id) LIMIT 1'));
    services.usage.register('pur_supplier', 'fixed-assets', used('SELECT 1 FROM fa_assets WHERE supplier_id = ? LIMIT 1'));
    services.fiscal.registerPeriodActivity('fixed-assets', (d, periodId) => d.prepare('SELECT count(*) c FROM fa_journals WHERE fiscal_period_id = ?').get(periodId).c);

    // فحص السلامة: كل قيد أصول بكل سطوره في الأستاذ؛ سطور الأصل/المجمع/الانخفاض في كل قيد = حركات الأصول لذلك القيد؛ تحت التنفيذ = حركات المشروعات؛
    // ولا إهلاك فعال متداخل ولا أصل مستبعد بتكلفة متبقية.
    // [v1.2.1] حسابات الأصول ليست ضمن المراقبة الصارمة: تصميم المرحلة 9 يقبل التسويات الخارجية ويعرضها منفصلة في تقرير «السجل مقابل الأستاذ»،
    // وقيود الأصول نفسها تطابق السجل لكل قيد (FIXED_ASSETS_REGISTER_MISMATCH). مستندات الأصول لا تقابل حسابات مراقبة الدفاتر الأخرى (FIX-07).
    services.ledger.registerIntegrity(() => {
      const D = services.decimal; const problems = [];
      for (const r of db.prepare(`SELECT j.id, j.gl_number FROM fa_journals j WHERE j.gl_number IS NOT NULL AND (SELECT count(*) FROM fa_gl_lines l WHERE l.journal_id = j.id)
          <> (SELECT count(*) FROM gl_entries g WHERE g.source_type = 'fixed_assets' AND g.source_id = j.id)`).all()) problems.push({ type: 'FIXED_ASSETS_LEDGER_MISMATCH', journalId: r.id, number: r.gl_number });
      const glBy = new Map();
      for (const r of db.prepare(`SELECT l.journal_id j, l.role, dec_sum(l.debit) d, dec_sum(l.credit) c FROM fa_gl_lines l WHERE l.role IN ('asset', 'accum', 'accum_impairment', 'cip') GROUP BY 1, 2`).all()) glBy.set(`${r.j}|${r.role}`, D.sub(r.d, r.c));
      const txBy = new Map();
      for (const r of db.prepare(`SELECT t.gl_source_id j, dec_sum(t.cost) c, dec_sum(t.accum) a, dec_sum(t.impairment) i
          FROM fa_txns t WHERE t.gl_source_type = 'fixed_assets' GROUP BY 1`).all()) txBy.set(r.j, r);
      for (const [j, t] of txBy) {
        const g = (role) => glBy.get(`${j}|${role}`) || '0';
        const okCost = D.eq(g('asset'), t.c);
        const accGl = D.neg(D.add(g('accum'), g('accum_impairment')));
        const okAcc = D.eq(accGl, D.add(t.a, t.i));
        if (!okCost || !okAcc) problems.push({ type: 'FIXED_ASSETS_REGISTER_MISMATCH', journalId: j, cost: { gl: D.canonical(g('asset')), register: t.c }, accum: { gl: D.canonical(accGl), register: D.canonical(D.add(t.a, t.i)) } });
      }
      for (const r of db.prepare(`SELECT t.gl_source_id j, dec_sum(t.amount) s FROM fa_project_txns t WHERE t.gl_source_type = 'fixed_assets' GROUP BY 1`).all()) {
        const g = glBy.get(`${r.j}|cip`) || '0';
        if (!D.eq(g, r.s)) problems.push({ type: 'FIXED_ASSETS_CIP_MISMATCH', journalId: r.j, gl: D.canonical(g), register: r.s });
      }
      for (const r of db.prepare(`SELECT a.code FROM fa_assets a WHERE a.status IN ('disposed', 'sold') AND (SELECT dec_sum(cost) FROM fa_txns WHERE asset_id = a.id) <> '0'`).all()) problems.push({ type: 'FIXED_ASSETS_DISPOSED_WITH_COST', asset: r.code });
      for (const r of db.prepare(`SELECT l.asset_id FROM fa_dep_lines l JOIN fa_dep_lines m ON m.asset_id = l.asset_id AND m.id > l.id AND m.active = 1 AND l.active = 1 AND m.from_date <= l.to_date AND m.to_date >= l.from_date LIMIT 5`).all()) problems.push({ type: 'FIXED_ASSETS_DEPRECIATION_OVERLAP', assetId: r.asset_id });
      return problems;
    });

    const P = (p) => ({ permission: p });
    const BASE = '/api/fixed-assets';
    const anyOf = (ctx, perms) => { if (!perms.some((p) => ctx.access.can(p))) throw new HttpError(403, 'FORBIDDEN', 'لا تملك صلاحية تنفيذ هذه العملية'); };
    const body = async (ctx) => (await ctx.body()) || {};
    const USE = ['fa_assets.view', 'fa_assets.create', 'fa_projects.view', 'fa_depreciation.view', 'fa_improvements.create', 'fa_impairments.create', 'fa_transfers.create', 'fa_disposals.create',
      'fa_counts.view', 'fa_reports.view', 'fa_settings.manage', 'fa_categories.view'];
    const use = (ctx) => anyOf(ctx, USE);

    // ── المراجع ──
    router.get(`${BASE}/meta`, { auth: true }, (ctx) => {
      use(ctx); const s = C.settings();
      return { baseCurrency: C.base().code, baseCurrencyId: C.base().id, today: C.today(), reports: REP.REPORTS, statuses: A.STATUSES, methods: A.METHODS, disposalReasons: DOC.REASONS, improvementTypes: DOC.IMP_TYPES,
        settings: { convention: s.convention, idlePolicy: s.idle_policy, requireApproval: s.require_approval === 1 } };
    });
    for (const [p, svc] of [['accounts', () => services.accounts], ['cost-centers', () => services.costCenters], ['currencies', () => services.currencies], ['suppliers', () => services.purchasing.suppliers.suppliers]]) {
      router.get(`${BASE}/ref/${p}/lookup`, { auth: true }, (ctx) => { use(ctx); return svc().lookup(ctx, ctx.query); });
    }
    router.get(`${BASE}/ref/branches`, { auth: true }, (ctx) => {
      use(ctx); const f = ctx.access.sqlFilter('id', 'all');
      return db.prepare(`SELECT id, code, name_ar nameAr, name_en nameEn FROM branches WHERE is_active = 1 AND ${f.sql} ORDER BY code`).all(...f.params);
    });
    /** سطور فواتير المشتريات المرحّلة على حساب أصل/تحت التنفيذ وغير المستخدمة بعد (للاقتناء من المشتريات). */
    router.get(`${BASE}/ref/purchase-lines`, { auth: true }, (ctx) => {
      anyOf(ctx, ['fa_assets.create', 'fa_projects.create', 'fa_improvements.create']);
      const bf = ctx.access.sqlFilter('i.branch_id', ctx.query.branchId);
      const accs = [...new Set([...db.prepare('SELECT asset_account_id a FROM fa_categories UNION SELECT cip_account_id FROM fa_projects UNION SELECT cip_account_id FROM fa_settings WHERE cip_account_id IS NOT NULL').all().map((r) => r.a)])];
      if (!accs.length) return { items: [] };
      const acc = /^\d+$/.test(ctx.query.accountId || '') ? [Number(ctx.query.accountId)] : accs;
      return { items: db.prepare(`SELECT l.id, l.line_no lineNo, l.description, l.base_amount baseAmount, l.account_id accountId, a.code accountCode, i.id invoiceId, i.number invoiceNumber, i.invoice_date invoiceDate,
          i.supplier_invoice_no supplierInvoiceNo, s.code supplierCode, i.branch_id branchId FROM pur_invoice_lines l JOIN pur_invoices i ON i.id = l.invoice_id JOIN accounts a ON a.id = l.account_id JOIN pur_suppliers s ON s.id = i.supplier_id
        WHERE ${bf.sql} AND i.status = 'posted' AND i.kind IN ('invoice', 'debit_note') AND l.line_kind = 'service' AND l.account_id IN (${acc.map(() => '?').join(',')})
          AND NOT EXISTS (SELECT 1 FROM fa_documents d WHERE d.pur_invoice_line_id = l.id AND d.status NOT IN ('cancelled', 'reversed')) ORDER BY i.invoice_date DESC LIMIT 200`).all(...bf.params, ...acc) };
    });

    // ── اللوحة والإعدادات ──
    router.get(`${BASE}/dashboard`, { auth: true }, (ctx) => { anyOf(ctx, ['fa_assets.view', 'fa_reports.view']); return REP.dashboard(ctx, ctx.query); });
    const ACC = { cipAccountId: 'cip_account_id', interbranchAccountId: 'interbranch_account_id', disposalClearingAccountId: 'disposal_clearing_account_id' };
    const settingsOut = () => {
      const s = C.settings(); const acc = (id) => (id ? db.prepare('SELECT id, code, name_ar nameAr, name_en nameEn FROM accounts WHERE id = ?').get(id) : null);
      return { convention: s.convention, idlePolicy: s.idle_policy, requireApproval: s.require_approval === 1, accounts: Object.fromEntries(Object.entries(ACC).map(([k, c]) => [k, s[c] ?? null])),
        accountLabels: Object.fromEntries(Object.entries(ACC).map(([k, c]) => [k, acc(s[c])])), depreciationStarted: !!db.prepare('SELECT 1 FROM fa_dep_lines LIMIT 1').get() };
    };
    router.get(`${BASE}/settings`, { auth: true }, (ctx) => { anyOf(ctx, ['fa_settings.view', 'fa_settings.manage']); return settingsOut(); });
    router.put(`${BASE}/settings`, P('fa_settings.manage'), async (ctx) => {
      const b = await body(ctx); const before = C.settings();
      const d = validator(b, { partial: true }).oneOf('convention', ['daily', 'full_month', 'next_month']).oneOf('idlePolicy', ['continue', 'suspend']).bool('requireApproval').done();
      const sets = []; const p = [];
      if ('convention' in d && d.convention !== before.convention) {
        // تغيير الاصطلاح بعد بدء الإهلاك يغيّر أساس حساب لم يُرحَّل بعد للأصول القائمة: ممنوع (سياسة محاسبية ثابتة)
        if (db.prepare('SELECT 1 FROM fa_dep_lines LIMIT 1').get()) throw new HttpError(409, 'POLICY_LOCKED', 'بدأ الإهلاك؛ لا يتغير اصطلاح بداية الإهلاك');
        sets.push('convention = ?'); p.push(d.convention);
      }
      if ('idlePolicy' in d) { sets.push('idle_policy = ?'); p.push(d.idlePolicy); }
      if ('requireApproval' in d) { sets.push('require_approval = ?'); p.push(d.requireApproval ? 1 : 0); }
      if (b.accounts && typeof b.accounts === 'object') {
        for (const [k, c] of Object.entries(ACC)) {
          if (!(k in b.accounts)) continue;
          const v = b.accounts[k] === '' || b.accounts[k] == null ? null : Number(b.accounts[k]);
          if (v != null) {
            if (!Number.isSafeInteger(v)) throw new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { [k]: 'INVALID' } });
            services.accounts.assertPostable(v);
            if (db.prepare('SELECT 1 FROM treasuries WHERE account_id = ?').get(v)) throw new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { [k]: 'TREASURY_ACCOUNT' } });
          }
          sets.push(`${c} = ?`); p.push(v);
        }
      }
      if (sets.length) db.prepare(`UPDATE fa_settings SET ${sets.join(', ')}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = 1`).run(...p);
      const after = C.settings();
      const changed = Object.keys(after).filter((k) => k !== 'updated_at' && after[k] !== before[k]);
      if (changed.length) audit.fromCtx(ctx, { action: 'fa_settings.updated', source: 'fixed-assets', entityType: 'fa_settings', entityId: 1, details: Object.fromEntries(changed.map((k) => [k, { from: before[k], to: after[k] }])) });
      return settingsOut();
    });

    // ── التصنيفات والمواقع ──
    registerMasterRoutes(router, A.categories, { base: `${BASE}/categories`, resource: 'fa_categories', lookupPerms: USE, exportFile: 'asset-categories' });
    registerMasterRoutes(router, A.locations, { base: `${BASE}/locations`, resource: 'fa_locations', lookupPerms: USE, exportFile: 'asset-locations' });

    // ── الأصول ──
    router.get(`${BASE}/assets`, P('fa_assets.view'), (ctx) => A.list(ctx, ctx.query));
    router.get(`${BASE}/assets/lookup`, { auth: true }, (ctx) => { use(ctx); return A.lookup(ctx, ctx.query); });
    router.get(`${BASE}/assets/export.xlsx`, P('fa_assets.export'), (ctx) => {
      const r = REP.run(ctx, 'register', ctx.query); const d = REP.table(r, ctx.query.lang === 'en' ? 'en' : 'ar');
      audit.fromCtx(ctx, { action: 'fa_asset.exported', source: 'fixed-assets', entityType: 'fa_asset', details: { rows: r.rows.length } });
      sendXlsx(ctx.res, 'fixed-assets.xlsx', writeSheet({ sheetName: 'assets', header: d.columns, rows: d.xrows, rtl: ctx.query.lang !== 'en' }));
    });
    router.post(`${BASE}/assets`, P('fa_assets.create'), async (ctx) => A.get(ctx, A.create(ctx, await body(ctx))));
    router.get(`${BASE}/assets/:id`, P('fa_assets.view'), (ctx) => A.get(ctx, idParam(ctx.params.id)));
    router.put(`${BASE}/assets/:id`, P('fa_assets.update'), async (ctx) => A.get(ctx, A.update(ctx, idParam(ctx.params.id), await body(ctx))));
    router.post(`${BASE}/assets/:id/status`, { auth: true }, async (ctx) => A.get(ctx, A.setStatus(ctx, idParam(ctx.params.id), await body(ctx))));
    router.get(`${BASE}/assets/:id/schedule`, P('fa_assets.view'), (ctx) => A.schedule(ctx, idParam(ctx.params.id)));

    // ── المشروعات تحت التنفيذ ──
    router.get(`${BASE}/projects`, P('fa_projects.view'), (ctx) => A.projectList(ctx, ctx.query));
    router.get(`${BASE}/projects/lookup`, { auth: true }, (ctx) => { use(ctx); return { items: A.projectList(ctx, { q: ctx.query.q, status: ctx.query.id ? undefined : 'open' }).items.filter((p) => !ctx.query.id || String(p.id) === String(ctx.query.id)).map((p) => ({ id: p.id, code: p.code, nameAr: p.nameAr, nameEn: p.nameEn })) }; });
    router.post(`${BASE}/projects`, P('fa_projects.create'), async (ctx) => A.projectGet(ctx, A.projectSave(ctx, null, await body(ctx))));
    router.get(`${BASE}/projects/:id`, P('fa_projects.view'), (ctx) => A.projectGet(ctx, idParam(ctx.params.id)));
    router.put(`${BASE}/projects/:id`, P('fa_projects.update'), async (ctx) => A.projectGet(ctx, A.projectSave(ctx, idParam(ctx.params.id), await body(ctx))));
    router.post(`${BASE}/projects/:id/cancel`, P('fa_projects.update'), async (ctx) => A.projectGet(ctx, A.projectCancel(ctx, idParam(ctx.params.id), await body(ctx))));

    // ── المستندات (لكل نوع مسار) ──
    const ROUTE = { acquisition: 'acquisitions', project_cost: 'project-costs', capitalization: 'capitalizations', improvement: 'improvements', impairment: 'impairments', impairment_reversal: 'impairment-reversals',
      estimate_change: 'estimate-changes', disposal: 'disposals' };
    for (const [kind, seg] of Object.entries(ROUTE)) {
      const B = `${BASE}/${seg}`; const perm = DOC.PERMS[kind];
      router.get(B, P(perm.view), (ctx) => DOC.list(ctx, kind, ctx.query));
      router.post(B, P(perm.create), async (ctx) => DOC.get(ctx, kind, DOC.create(ctx, kind, await body(ctx))));
      router.get(`${B}/:id`, P(perm.view), (ctx) => DOC.get(ctx, kind, idParam(ctx.params.id)));
      router.get(`${B}/:id/preview`, P(perm.view), (ctx) => DOC.preview(ctx, kind, idParam(ctx.params.id)));
      router.put(`${B}/:id`, P(perm.create), async (ctx) => DOC.get(ctx, kind, DOC.update(ctx, kind, idParam(ctx.params.id), await body(ctx))));
      router.post(`${B}/:id/cancel`, P(perm.create), (ctx) => DOC.get(ctx, kind, DOC.cancel(ctx, kind, idParam(ctx.params.id))));
      router.post(`${B}/:id/submit`, P(perm.create), (ctx) => DOC.get(ctx, kind, DOC.submit(ctx, kind, idParam(ctx.params.id))));
      router.post(`${B}/:id/approve`, P(perm.approve), (ctx) => DOC.get(ctx, kind, DOC.approve(ctx, kind, idParam(ctx.params.id))));
      router.post(`${B}/:id/post`, P(perm.post), async (ctx) => { const id = idParam(ctx.params.id); const r = DOC.post(ctx, kind, id, await body(ctx)); return { ...r, document: DOC.get(ctx, kind, id) }; });
      if (perm.reverse) router.post(`${B}/:id/reverse`, P(perm.reverse), async (ctx) => { const id = idParam(ctx.params.id); const r = DOC.reverse(ctx, kind, id, await body(ctx)); return { ...r, document: DOC.get(ctx, kind, id) }; });
      router.get(`${B}/:id/print`, P(perm.view), (ctx) => {
        const v = DOC.get(ctx, kind, idParam(ctx.params.id));
        const lang = ctx.query.lang === 'en' ? 'en' : 'ar';
        const t = (k, x) => services.i18n.t(lang, k, x);
        const D = services.decimal; const f = (x) => (x == null ? '' : D.format(x, 'amount', v.baseCurrency));
        const company = services.company.get() || {};
        const nm = (o) => (o ? `${o.code} ${lang === 'ar' ? o.nameAr : o.nameEn}` : '');
        const det = v.details || {};
        return { title: `${t('fa.doc.' + kind)} ${v.number || t('fa.dstatus.draft')}`,
          meta: [`${t('fs.company')}: ${lang === 'ar' ? company.nameAr || '' : company.nameEn || ''}`, `${t('fa.col.date')}: ${v.docDate}`, ...(v.asset ? [`${t('fa.col.asset')}: ${nm(v.asset)}`] : []),
            ...(v.project ? [`${t('fa.col.project')}: ${nm(v.project)}`] : []), `${t('fa.col.status')}: ${t('fa.dstatus.' + v.status)}`, ...(v.reason ? [`${t('fa.col.reason')}: ${v.reason}`] : []),
            ...(det.nbv != null ? [`${t('fa.col.nbv')}: ${f(det.nbv)}`] : []), ...(det.gain != null ? [`${t('fa.col.gain')}: ${f(det.gain)}`] : []),
            ...(v.glNumber ? [`${t('fa.col.glNumber')}: ${v.glNumber}`] : []), `${t('fs.issuedAt')}: ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC`],
          columns: [t('fa.col.account'), t('fa.col.debit'), t('fa.col.credit')],
          rows: v.gl.map((l) => [`${l.accountCode} ${lang === 'ar' ? l.accountNameAr : l.accountNameEn}`, f(l.debit), f(l.credit)]) };
      });
    }

    // ── الإهلاك ──
    router.post(`${BASE}/depreciation/preview`, P('fa_depreciation.run'), async (ctx) => DEP.preview(ctx, await body(ctx)));
    router.post(`${BASE}/depreciation/runs`, P('fa_depreciation.post'), async (ctx) => { const r = DEP.post(ctx, await body(ctx)); return { ...r, document: DEP.get(ctx, r.id) }; });
    router.get(`${BASE}/depreciation/runs`, P('fa_depreciation.view'), (ctx) => DEP.list(ctx, ctx.query));
    router.get(`${BASE}/depreciation/runs/:id`, P('fa_depreciation.view'), (ctx) => DEP.get(ctx, idParam(ctx.params.id), ctx.query));
    router.post(`${BASE}/depreciation/runs/:id/reverse`, P('fa_depreciation.reverse'), async (ctx) => { const id = idParam(ctx.params.id); const r = DEP.reverse(ctx, id, await body(ctx)); return { ...r, document: DEP.get(ctx, id) }; });

    // ── النقل والجرد ──
    router.get(`${BASE}/transfers`, P('fa_transfers.view'), (ctx) => TR.list(ctx, ctx.query));
    router.post(`${BASE}/transfers`, P('fa_transfers.create'), async (ctx) => TR.get(ctx, TR.create(ctx, await body(ctx))));
    router.get(`${BASE}/transfers/:id`, P('fa_transfers.view'), (ctx) => TR.get(ctx, idParam(ctx.params.id)));
    router.put(`${BASE}/transfers/:id`, P('fa_transfers.create'), async (ctx) => TR.get(ctx, TR.update(ctx, idParam(ctx.params.id), await body(ctx))));
    for (const [a, to] of [['submit', 'submitted'], ['approve', 'approved'], ['cancel', 'cancelled']]) router.post(`${BASE}/transfers/:id/${a}`, { auth: true }, (ctx) => TR.get(ctx, TR.transition(ctx, idParam(ctx.params.id), to)));
    router.post(`${BASE}/transfers/:id/post`, P('fa_transfers.post'), async (ctx) => { const id = idParam(ctx.params.id); const r = TR.post(ctx, id, await body(ctx)); return { ...r, document: TR.get(ctx, id) }; });
    router.get(`${BASE}/counts`, P('fa_counts.view'), (ctx) => TR.countList(ctx, ctx.query));
    router.post(`${BASE}/counts`, P('fa_counts.create'), async (ctx) => TR.countGet(ctx, TR.countCreate(ctx, await body(ctx))));
    router.get(`${BASE}/counts/:id`, P('fa_counts.view'), (ctx) => TR.countGet(ctx, idParam(ctx.params.id)));
    router.post(`${BASE}/counts/:id/lines`, P('fa_counts.count'), async (ctx) => TR.countRecord(ctx, idParam(ctx.params.id), await body(ctx)));
    for (const a of ['submit', 'reopen', 'approve', 'cancel']) router.post(`${BASE}/counts/:id/${a}`, { auth: true }, async (ctx) => TR.countAction(ctx, idParam(ctx.params.id), a, await body(ctx)));

    // ── من القيد إلى المستند ──
    router.get(`${BASE}/journals/:id`, { auth: true }, (ctx) => {
      use(ctx);
      let j = db.prepare('SELECT * FROM fa_journals WHERE id = ?').get(idParam(ctx.params.id));
      for (let i = 0; j && j.source_kind === 'reversal' && i < 5; i++) j = db.prepare('SELECT * FROM fa_journals WHERE id = ?').get(j.source_id);
      if (!j || !ctx.access.branchAllowed(j.branch_id)) throw new HttpError(404, 'NOT_FOUND', 'غير موجود');
      if (j.source_kind === 'document') { const d = db.prepare('SELECT kind FROM fa_documents WHERE id = ?').get(j.source_id); return { kind: d.kind, route: ROUTE[d.kind], id: j.source_id, glNumber: j.gl_number }; }
      return { kind: j.source_kind, id: j.source_id, glNumber: j.gl_number };
    });

    // ── التقارير ──
    router.get(`${BASE}/reports/:name`, P('fa_reports.view'), (ctx) => REP.run(ctx, ctx.params.name, ctx.query));
    router.get(`${BASE}/reports/:name/print`, P('fa_reports.print'), (ctx) => { const { xrows, ...d } = REP.table(REP.run(ctx, ctx.params.name, ctx.query), ctx.query.lang === 'en' ? 'en' : 'ar'); void xrows; return d; });
    router.get(`${BASE}/reports/:name/export.xlsx`, P('fa_reports.export'), (ctx) => {
      const lang = ctx.query.lang === 'en' ? 'en' : 'ar';
      const r = REP.run(ctx, ctx.params.name, ctx.query); const d = REP.table(r, lang);
      audit.fromCtx(ctx, { action: 'fa_report.exported', source: 'fixed-assets', entityType: 'fa_report', details: { report: r.report, rows: r.rows.length, query: ctx.query } });
      sendXlsx(ctx.res, `${r.report}.xlsx`, writeSheet({ sheetName: r.report.slice(0, 31), header: d.columns, rows: [[d.title], ...d.meta.map((m) => [m]), [], ...d.xrows], rtl: lang === 'ar' }));
    });
  },
};
