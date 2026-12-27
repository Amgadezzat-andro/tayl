'use strict';
const path = require('node:path');
const { HttpError } = require('../../core/errors');
const { idParam } = require('../../core/validate');
const { writeSheet, sendXlsx } = require('../../core/xlsx');
const { registerMasterRoutes, masterActions } = require('../../core/master');
const { createCommon } = require('./common');
const { createMasters } = require('./masters');
const { createBoms } = require('./boms');
const { createOrders } = require('./orders');
const { createExecution } = require('./execution');
const { createCosting } = require('./costing');
const { createReports } = require('./reports');

/**
 * التصنيع ومحاسبة التكاليف الصناعية (المرحلة 11، الإصدار 1.2.0).
 * طبقة فوق المحركات المعتمدة — لا مصدر حقيقة موازٍ:
 *  - المخزون: services.inventory.documents (إذن صرف/مرتجع/إضافة بمصدر manufacturing ومقابل WIP) — لا محرك مخزون موازٍ.
 *  - الأستاذ: services.ledger.post() (مصدر manufacturing، origin subledger) عبر mfg_journals/mfg_gl_lines للعمالة والتحميل
 *    والهالك غير الطبيعي والتقريب والإقفال؛ وقيود المخزون من محرك المخزون نفسه.
 *  - WIP: دفتر فرعي لكل أمر (mfg_wip_moves) يطابق حساب WIP في الأستاذ (فحص السلامة + تقرير المطابقة).
 * الصلاحيات: resource.action بجزأين؛ لا منح افتراضي لأي دور.
 */
module.exports = {
  name: 'manufacturing',
  version: '1.0.0',
  dependsOn: ['company-setup', 'security', 'fiscal-years', 'chart-accounts', 'cost-centers', 'currencies', 'units', 'numbering', 'journal', 'year-end', 'inventory'],
  migrationsDir: path.join(__dirname, 'migrations'),

  register(router, services) {
    const { db, audit } = services;
    const G = 'manufacturing';
    services.permissions.register('manufacturing', [
      { resource: 'manufacturing', group: G, actions: ['view'] },
      { resource: 'mfg_products', group: G, actions: ['view', 'create', 'update', 'disable', 'print', 'export'] },
      { resource: 'mfg_work_centers', group: G, actions: masterActions() },
      { resource: 'mfg_stages', group: G, actions: masterActions() },
      { resource: 'mfg_boms', group: G, actions: ['view', 'create', 'approve', 'print', 'export'], special: ['deactivate'] },
      { resource: 'mfg_orders', group: G, actions: ['view', 'create', 'approve', 'print'], special: ['close', 'cancel', 'no_bom', 'reverse'] },
      { resource: 'mfg_issues', group: G, actions: ['view', 'create', 'post', 'print'], special: ['reverse', 'over_issue'] },
      { resource: 'mfg_labor', group: G, actions: ['view', 'create'], special: ['reverse'] },
      { resource: 'mfg_overhead', group: G, actions: ['view', 'create'], special: ['allocate', 'reverse'] },
      { resource: 'mfg_receipts', group: G, actions: ['view', 'create', 'print'], special: ['reverse', 'over_receive'] },
      { resource: 'mfg_costing', group: G, actions: ['view', 'approve'] },
      { resource: 'mfg_reports', group: G, actions: ['view', 'print', 'export'] },
      { resource: 'mfg_settings', group: G, actions: ['view'], special: ['manage'] },
    ]);
    const C = createCommon(services);
    const M = createMasters(services, C);
    const BOM = createBoms(services, C);
    const O = createOrders(services, C, BOM);
    const X = createExecution(services, C, BOM, O);
    const K = createCosting(services, C, BOM, O, X);
    const REP = createReports(services, C, BOM, O, X, K);
    services.manufacturing = { common: C, masters: M, boms: BOM, orders: O, execution: X, costing: K, reports: REP };

    // ── حماية البيانات المرتبطة من الحذف ──
    const used = (sql) => (d, x) => !!d.prepare(sql).get(...Array(sql.split('?').length - 1).fill(x));
    services.usage.register('account', 'manufacturing', used(`SELECT 1 FROM mfg_settings WHERE ? IN (wip_account_id, labor_applied_account_id, overhead_applied_account_id, overhead_expense_account_id,
      overhead_counter_account_id, abnormal_scrap_account_id, variance_account_id) UNION ALL SELECT 1 FROM mfg_products WHERE ? IN (wip_account_id, cogs_account_id, variance_account_id)
      UNION ALL SELECT 1 FROM mfg_gl_lines WHERE account_id = ? UNION ALL SELECT 1 FROM mfg_orders WHERE wip_account_id = ? LIMIT 1`));
    services.usage.register('branch', 'manufacturing', used('SELECT 1 FROM mfg_orders WHERE branch_id = ? UNION ALL SELECT 1 FROM mfg_work_centers WHERE branch_id = ? UNION ALL SELECT 1 FROM mfg_overhead_actuals WHERE branch_id = ? LIMIT 1'));
    services.usage.register('cost_center', 'manufacturing', used('SELECT 1 FROM mfg_work_centers WHERE cost_center_id = ? UNION ALL SELECT 1 FROM mfg_orders WHERE cost_center_id = ? UNION ALL SELECT 1 FROM mfg_gl_lines WHERE cost_center_id = ? UNION ALL SELECT 1 FROM mfg_overhead_actuals WHERE cost_center_id = ? LIMIT 1'));
    services.usage.register('unit', 'manufacturing', used('SELECT 1 FROM mfg_bom_lines WHERE unit_id = ? UNION ALL SELECT 1 FROM mfg_material_lines WHERE unit_id = ? LIMIT 1'));
    services.usage.register('inv_item', 'manufacturing', used(`SELECT 1 FROM mfg_products WHERE item_id = ? UNION ALL SELECT 1 FROM mfg_bom_lines WHERE item_id = ? UNION ALL SELECT 1 FROM mfg_boms WHERE product_item_id = ?
      UNION ALL SELECT 1 FROM mfg_bom_outputs WHERE item_id = ? UNION ALL SELECT 1 FROM mfg_orders WHERE product_item_id = ? LIMIT 1`));
    services.usage.register('inv_warehouse', 'manufacturing', used('SELECT 1 FROM mfg_orders WHERE source_warehouse_id = ? OR output_warehouse_id = ? UNION ALL SELECT 1 FROM mfg_products WHERE default_warehouse_id = ? UNION ALL SELECT 1 FROM mfg_material_docs WHERE warehouse_id = ? LIMIT 1'));
    services.usage.register('mfg_work_center', 'manufacturing', used(`SELECT 1 FROM mfg_stages WHERE work_center_id = ? UNION ALL SELECT 1 FROM mfg_bom_operations WHERE work_center_id = ? UNION ALL SELECT 1 FROM mfg_order_operations WHERE work_center_id = ?
      UNION ALL SELECT 1 FROM mfg_time_entries WHERE work_center_id = ? UNION ALL SELECT 1 FROM mfg_overhead_actuals WHERE work_center_id = ? LIMIT 1`));
    services.usage.register('mfg_stage', 'manufacturing', used(`SELECT 1 FROM mfg_bom_lines WHERE stage_id = ? UNION ALL SELECT 1 FROM mfg_bom_operations WHERE stage_id = ? UNION ALL SELECT 1 FROM mfg_order_operations WHERE stage_id = ?
      UNION ALL SELECT 1 FROM mfg_wip_moves WHERE stage_id = ? LIMIT 1`));
    services.fiscal.registerPeriodActivity('manufacturing', (d, periodId) => d.prepare('SELECT count(*) c FROM mfg_journals WHERE fiscal_period_id = ?').get(periodId).c
      + d.prepare("SELECT count(*) c FROM mfg_material_docs WHERE fiscal_period_id = ? AND status <> 'draft'").get(periodId).c);
    // فحص سلامة الأستاذ يشمل التصنيع: كل قيد تصنيع بسطوره في الأستاذ، ودفتر WIP لكل حساب = رصيد الحساب من قيود التصنيع ومستندات المخزون الصادرة عنه
    // [v1.2.1 FIX-07/08] حساب مراقبة الإنتاج تحت التشغيل: دفتر WIP لكل أمر بحساب الأمر وفرعه
    services.ledger.registerControl({ key: 'wip', label: { ar: 'إنتاج تحت التشغيل', en: 'Work in process' },
      includes: (a) => !!db.prepare('SELECT 1 FROM mfg_settings WHERE wip_account_id = ? UNION ALL SELECT 1 FROM mfg_orders WHERE wip_account_id = ? LIMIT 1').get(a, a),
      accounts: () => [...new Set(db.prepare('SELECT DISTINCT wip_account_id a FROM mfg_orders UNION SELECT wip_account_id FROM mfg_settings').all().map((r) => r.a).filter(Boolean))],
      subledger: () => db.prepare('SELECT o.branch_id, o.wip_account_id a, dec_sum(m.amount) v FROM mfg_wip_moves m JOIN mfg_orders o ON o.id = m.order_id GROUP BY o.branch_id, o.wip_account_id').all()
        .map((r) => ({ branchId: r.branch_id, accountId: r.a, amount: r.v })) });
    services.ledger.registerIntegrity(() => {
      const D = services.decimal; const problems = [];
      for (const r of db.prepare(`SELECT j.id, j.gl_number FROM mfg_journals j WHERE j.gl_number IS NOT NULL AND (SELECT count(*) FROM mfg_gl_lines l WHERE l.journal_id = j.id)
          <> (SELECT count(*) FROM gl_entries g WHERE g.source_type = 'manufacturing' AND g.source_id = j.id)`).all()) problems.push({ type: 'MFG_LEDGER_MISMATCH', journalId: r.id, number: r.gl_number });
      const accs = db.prepare('SELECT DISTINCT wip_account_id a FROM mfg_orders WHERE wip_account_id IS NOT NULL').all().map((r) => r.a);
      for (const a of accs) {
        const sub = db.prepare('SELECT dec_sum(m.amount) v FROM mfg_wip_moves m JOIN mfg_orders o ON o.id = m.order_id WHERE o.wip_account_id = ?').get(a).v || '0';
        const gl = db.prepare(`SELECT dec_sum(g.debit) d, dec_sum(g.credit) c FROM gl_entries g WHERE g.account_id = ? AND (g.source_type = 'manufacturing'
          OR (g.source_type = 'inventory' AND (SELECT source_module FROM inv_documents WHERE id = g.source_id) = 'manufacturing'))`).get(a);
        const glv = D.canonical(D.sub(gl.d || '0', gl.c || '0'));
        if (!D.eq(sub, glv)) problems.push({ type: 'MFG_WIP_MISMATCH', accountId: a, subledger: sub, gl: glv });
      }
      for (const r of db.prepare("SELECT d.id, d.number FROM mfg_material_docs d WHERE d.status IN ('posted', 'reversed') AND NOT EXISTS (SELECT 1 FROM inv_documents i WHERE i.id = d.inv_doc_id AND i.status = 'posted' AND i.source_module = 'manufacturing')").all()) {
        problems.push({ type: 'MFG_INVENTORY_LINK', document: r.number });
      }
      return problems;
    });

    const P = (p) => ({ permission: p });
    const B = '/api/manufacturing';
    const anyOf = (ctx, perms) => { if (!perms.some((p) => ctx.access.can(p))) throw new HttpError(403, 'FORBIDDEN', 'لا تملك صلاحية تنفيذ هذه العملية'); };
    const body = async (ctx) => (await ctx.body()) || {};
    const USE = ['manufacturing.view', 'mfg_products.view', 'mfg_boms.view', 'mfg_boms.create', 'mfg_orders.view', 'mfg_orders.create', 'mfg_issues.create', 'mfg_labor.create', 'mfg_overhead.create',
      'mfg_receipts.create', 'mfg_costing.view', 'mfg_reports.view', 'mfg_settings.manage', 'mfg_work_centers.view', 'mfg_stages.view'];
    const use = (ctx) => anyOf(ctx, USE);

    // ── الثوابت والمراجع ──
    router.get(`${B}/meta`, { auth: true }, (ctx) => {
      use(ctx);
      const s = M.getSettings();
      return { baseCurrency: C.base().code, baseCurrencyId: C.base().id, today: C.today(), reports: REP.REPORTS, reportGroups: REP.GROUPS, roles: M.MFG_ROLES, bases: M.OH_BASES,
        categories: X.CATEGORIES, allocationBases: X.ALLOC_BASES, priorities: O.PRIORITIES, settings: { orderApproval: s.orderApproval, allowWithoutBom: s.allowWithoutBom, missing: s.missing } };
    });
    router.get(`${B}/ref/accounts/lookup`, { auth: true }, (ctx) => { use(ctx); return services.accounts.lookup(ctx, ctx.query); });
    router.get(`${B}/ref/cost-centers/lookup`, { auth: true }, (ctx) => { use(ctx); return services.costCenters.lookup(ctx, ctx.query); });
    router.get(`${B}/ref/units/lookup`, { auth: true }, (ctx) => { use(ctx); return services.units.lookup(ctx, ctx.query); });
    router.get(`${B}/ref/items/lookup`, { auth: true }, (ctx) => { use(ctx); return services.inventory.masters.items.lookup(ctx, ctx.query); });
    router.get(`${B}/ref/items/:id/units`, { auth: true }, (ctx) => { use(ctx); return services.inventory.masters.itemUnits(ctx, idParam(ctx.params.id)); });
    router.get(`${B}/ref/warehouses/lookup`, { auth: true }, (ctx) => {
      use(ctx);
      const r = services.inventory.masters.warehouses.lookup(ctx, { ...ctx.query, limit: '50' });
      return { ...r, items: r.items.filter((w) => services.inventory.warehouses.allowed(ctx, { id: w.id, branch_id: w.branchId })) };
    });
    router.get(`${B}/ref/branches`, { auth: true }, (ctx) => {
      use(ctx);
      const f = ctx.access.sqlFilter('id', 'all');
      return db.prepare(`SELECT id, code, name_ar nameAr, name_en nameEn FROM branches WHERE is_active = 1 AND ${f.sql} ORDER BY code`).all(...f.params);
    });
    router.get(`${B}/ref/batches`, { auth: true }, (ctx) => {
      use(ctx);
      const itemId = idParam(ctx.query.itemId); const whId = idParam(ctx.query.warehouseId);
      services.inventory.warehouses.assertWarehouse(ctx, whId);
      return db.prepare(`SELECT x.id, x.batch_no batchNo, x.expiry_date expiryDate, x.status, dec_sum(b.qty) qty FROM inv_balances b JOIN inv_batches x ON x.id = b.batch_key WHERE b.item_id = ? AND b.warehouse_id = ?
        GROUP BY x.id HAVING dec_cmp(dec_sum(b.qty), '0') > 0 ORDER BY x.expiry_date IS NULL, x.expiry_date, x.id`).all(itemId, whId);
    });

    // أوامر الإنتاج للاختيار (combobox): كل الأوامر المعتمدة أو المفتوحة فقط
    const orderLookup = (open) => (ctx) => {
      use(ctx);
      const q = ctx.query; const bf = ctx.access.sqlFilter('o.branch_id', 'all');
      const w = [bf.sql, "o.number IS NOT NULL"]; const p = [...bf.params];
      if (open) { w.push(`o.status IN (${O.OPEN.map(() => '?').join(',')})`); p.push(...O.OPEN); }
      if (q.id) { w.push('o.id = ?'); p.push(idParam(q.id)); }
      if (q.q) { const x = `%${String(q.q).trim().slice(0, 60)}%`; w.push('(o.number LIKE ? OR i.code LIKE ? OR i.name_ar LIKE ? OR i.name_en LIKE ?)'); p.push(x, x, x, x); }
      const limit = Math.min(Number.parseInt(q.limit, 10) || 20, 50); const offset = Math.max(Number.parseInt(q.offset, 10) || 0, 0);
      const rows = db.prepare(`SELECT o.id, o.number, o.status, i.code, i.name_ar, i.name_en FROM mfg_orders o JOIN inv_items i ON i.id = o.product_item_id WHERE ${w.join(' AND ')} ORDER BY o.id DESC LIMIT ? OFFSET ?`).all(...p, limit + 1, offset);
      return { items: rows.slice(0, limit).map((r) => ({ id: r.id, code: r.number, nameAr: `${r.code} ${r.name_ar}`, nameEn: `${r.code} ${r.name_en}`, status: r.status })), hasMore: rows.length > limit };
    };
    router.get(`${B}/ref/orders/lookup`, { auth: true }, orderLookup(false));
    router.get(`${B}/ref/open-orders/lookup`, { auth: true }, orderLookup(true));

    // ── اللوحة والإعدادات ──
    router.get(`${B}/summary`, { auth: true }, (ctx) => { anyOf(ctx, ['manufacturing.view', 'mfg_reports.view']); return REP.summary(ctx, ctx.query); });
    router.get(`${B}/settings`, { auth: true }, (ctx) => { anyOf(ctx, ['mfg_settings.view', 'mfg_settings.manage']); return M.getSettings(); });
    router.put(`${B}/settings`, { auth: true }, async (ctx) => M.saveSettings(ctx, await body(ctx)));

    // ── دليل المنتجات الصناعية ومراكز الإنتاج والمراحل ──
    router.get(`${B}/products`, P('mfg_products.view'), (ctx) => M.listProducts(ctx, ctx.query));
    router.get(`${B}/products/lookup`, { auth: true }, (ctx) => { use(ctx); return M.lookupProducts(ctx, ctx.query); });
    router.get(`${B}/products/export.xlsx`, P('mfg_products.export'), (ctx) => {
      const lang = ctx.query.lang === 'en' ? 'en' : 'ar'; const t = (k) => services.i18n.t(lang, k);
      const rows = M.listProducts(ctx, { limit: '2000' }).items.map((p) => [p.code, lang === 'ar' ? p.nameAr : p.nameEn, t('mfg.role.' + p.mfgRole), p.baseUnit.code, p.group ? p.group.code : '',
        p.inventoryAccount ? p.inventoryAccount.code : '', p.wipAccount ? p.wipAccount.code : '', p.standardCost ? { num: p.standardCost } : '', t(p.isActive ? 'common.active' : 'common.inactive')]);
      audit.fromCtx(ctx, { action: 'mfg_products.exported', source: 'manufacturing', entityType: 'mfg_products', details: { rows: rows.length } });
      sendXlsx(ctx.res, 'mfg-products.xlsx', writeSheet({ sheetName: 'products', header: ['mfg.col.code', 'mfg.col.name', 'mfg.col.role', 'mfg.col.unit', 'mfg.col.group', 'mfg.col.inventoryAccount', 'mfg.col.wipAccount',
        'mfg.col.standardCost', 'common.status'].map(t), rows, rtl: lang === 'ar' }));
    });
    router.get(`${B}/products/:id`, P('mfg_products.view'), (ctx) => M.getProduct(ctx, idParam(ctx.params.id)));
    router.post(`${B}/products`, P('mfg_products.create'), async (ctx) => M.createProduct(ctx, await body(ctx)));
    router.put(`${B}/products/:id`, P('mfg_products.update'), async (ctx) => M.updateProduct(ctx, idParam(ctx.params.id), await body(ctx)));
    router.post(`${B}/products/:id/status`, P('mfg_products.disable'), async (ctx) => {
      const b = await body(ctx);
      if (typeof b.active !== 'boolean') throw new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { active: 'NOT_BOOLEAN' } });
      return M.setProductActive(ctx, idParam(ctx.params.id), b.active);
    });
    registerMasterRoutes(router, M.workCenters, { base: `${B}/work-centers`, resource: 'mfg_work_centers', lookupPerms: USE, exportFile: 'mfg-work-centers' });
    registerMasterRoutes(router, M.stages, { base: `${B}/stages`, resource: 'mfg_stages', lookupPerms: USE, exportFile: 'mfg-stages' });

    // ── قوائم المواد ──
    router.get(`${B}/boms`, P('mfg_boms.view'), (ctx) => BOM.list(ctx, ctx.query));
    router.get(`${B}/boms/compare`, P('mfg_boms.view'), (ctx) => BOM.compare(ctx, idParam(ctx.query.a), idParam(ctx.query.b)));
    router.post(`${B}/boms`, P('mfg_boms.create'), async (ctx) => BOM.get(ctx, BOM.create(ctx, await body(ctx))));
    router.get(`${B}/boms/:id`, P('mfg_boms.view'), (ctx) => BOM.get(ctx, idParam(ctx.params.id)));
    router.put(`${B}/boms/:id`, P('mfg_boms.create'), async (ctx) => BOM.get(ctx, BOM.update(ctx, idParam(ctx.params.id), await body(ctx))));
    router.post(`${B}/boms/:id/approve`, P('mfg_boms.approve'), (ctx) => BOM.get(ctx, BOM.approve(ctx, idParam(ctx.params.id))));
    router.post(`${B}/boms/:id/deactivate`, P('mfg_boms.deactivate'), async (ctx) => BOM.get(ctx, BOM.deactivate(ctx, idParam(ctx.params.id), await body(ctx))));
    router.post(`${B}/boms/:id/copy`, P('mfg_boms.create'), async (ctx) => BOM.get(ctx, BOM.copy(ctx, idParam(ctx.params.id), await body(ctx))));
    router.get(`${B}/boms/:id/requirements`, P('mfg_boms.view'), (ctx) => BOM.requirements(ctx, idParam(ctx.params.id), ctx.query));

    // ── أوامر الإنتاج و MRP ──
    router.get(`${B}/orders`, P('mfg_orders.view'), (ctx) => O.list(ctx, ctx.query));
    router.post(`${B}/orders`, P('mfg_orders.create'), async (ctx) => O.get(ctx, O.create(ctx, await body(ctx))));
    router.get(`${B}/orders/:id`, P('mfg_orders.view'), (ctx) => O.get(ctx, idParam(ctx.params.id)));
    router.put(`${B}/orders/:id`, P('mfg_orders.create'), async (ctx) => O.get(ctx, O.update(ctx, idParam(ctx.params.id), await body(ctx))));
    router.post(`${B}/orders/:id/approve`, P('mfg_orders.approve'), (ctx) => O.get(ctx, O.approve(ctx, idParam(ctx.params.id))));
    router.post(`${B}/orders/:id/plan`, P('mfg_orders.approve'), (ctx) => O.get(ctx, O.plan(ctx, idParam(ctx.params.id))));
    router.post(`${B}/orders/:id/cancel`, P('mfg_orders.cancel'), async (ctx) => O.get(ctx, O.cancel(ctx, idParam(ctx.params.id), await body(ctx))));
    router.post(`${B}/orders/:id/close`, P('mfg_orders.close'), async (ctx) => { const r = K.close(ctx, idParam(ctx.params.id), await body(ctx)); return { ...r, document: O.get(ctx, r.id) }; });
    router.post(`${B}/orders/:id/reopen`, P('mfg_orders.reverse'), async (ctx) => { const r = K.reopen(ctx, idParam(ctx.params.id), await body(ctx)); return { ...r, document: O.get(ctx, r.id) }; });
    router.get(`${B}/orders/:id/variances`, P('mfg_costing.view'), (ctx) => K.variances(ctx, idParam(ctx.params.id)));
    router.get(`${B}/orders/:id/cost`, P('mfg_costing.view'), (ctx) => K.costSheet(ctx, idParam(ctx.params.id), { asOf: ctx.query.asOf ? C.date(ctx.query.asOf, 'asOf') : null }));
    router.get(`${B}/mrp`, { auth: true }, (ctx) => { anyOf(ctx, ['mfg_orders.view', 'mfg_reports.view']); return O.mrp(ctx, ctx.query); });

    // ── صرف الخامات ومرتجعها ──
    router.get(`${B}/materials`, P('mfg_issues.view'), (ctx) => X.listMaterialDocs(ctx, ctx.query));
    router.post(`${B}/materials`, P('mfg_issues.create'), async (ctx) => { const b = await body(ctx); return X.getMaterialDoc(ctx, X.createMaterialDoc(ctx, b.kind === 'return' ? 'return' : 'issue', b)); });
    router.get(`${B}/materials/:id`, P('mfg_issues.view'), (ctx) => X.getMaterialDoc(ctx, idParam(ctx.params.id)));
    router.put(`${B}/materials/:id`, P('mfg_issues.create'), async (ctx) => X.getMaterialDoc(ctx, X.updateMaterialDoc(ctx, idParam(ctx.params.id), await body(ctx))));
    router.post(`${B}/materials/:id/cancel`, P('mfg_issues.create'), (ctx) => X.getMaterialDoc(ctx, X.cancelMaterialDoc(ctx, idParam(ctx.params.id))));
    router.post(`${B}/materials/:id/post`, P('mfg_issues.post'), async (ctx) => { const r = X.postMaterialDoc(ctx, idParam(ctx.params.id), await body(ctx)); return { ...r, document: X.getMaterialDoc(ctx, r.id) }; });
    router.post(`${B}/materials/:id/reverse`, P('mfg_issues.reverse'), async (ctx) => { const r = X.reverseMaterialDoc(ctx, idParam(ctx.params.id), await body(ctx)); return { ...r, document: X.getMaterialDoc(ctx, r.id) }; });

    // ── العمالة والتكاليف غير المباشرة والتوزيع ونقل المراحل ──
    router.get(`${B}/time`, P('mfg_labor.view'), (ctx) => X.listTime(ctx, ctx.query));
    router.post(`${B}/time`, P('mfg_labor.create'), async (ctx) => X.createTime(ctx, await body(ctx)));
    router.post(`${B}/time/:id/reverse`, P('mfg_labor.reverse'), async (ctx) => X.reverseTime(ctx, idParam(ctx.params.id), await body(ctx)));
    router.get(`${B}/overhead`, P('mfg_overhead.view'), (ctx) => X.listOverhead(ctx, ctx.query));
    router.post(`${B}/overhead`, P('mfg_overhead.create'), async (ctx) => X.createOverhead(ctx, await body(ctx)));
    router.post(`${B}/overhead/:id/reverse`, P('mfg_overhead.reverse'), async (ctx) => X.reverseOverhead(ctx, idParam(ctx.params.id), await body(ctx)));
    router.get(`${B}/allocations`, P('mfg_overhead.view'), (ctx) => X.listAllocations(ctx, ctx.query));
    router.post(`${B}/allocations/preview`, P('mfg_overhead.view'), async (ctx) => {
      const p = X.previewAllocation(ctx, await body(ctx));
      return { workCenter: { id: p.wc.id, code: p.wc.code }, basis: p.basis, from: p.from, to: p.to, total: p.total, totalBasis: p.totalBasis, rate: p.rate, lines: p.lines, skipped: p.skipped,
        actuals: p.actuals.map((a) => ({ id: a.id, number: a.number, amount: a.amount, date: a.entry_date })) };
    });
    router.post(`${B}/allocations`, P('mfg_overhead.allocate'), async (ctx) => X.createAllocation(ctx, await body(ctx)));
    router.post(`${B}/allocations/:id/reverse`, P('mfg_overhead.reverse'), async (ctx) => X.reverseAllocation(ctx, idParam(ctx.params.id), await body(ctx)));
    router.post(`${B}/transfers`, P('mfg_receipts.create'), async (ctx) => X.createTransfer(ctx, await body(ctx)));
    router.post(`${B}/transfers/:id/reverse`, P('mfg_receipts.reverse'), async (ctx) => X.reverseTransfer(ctx, idParam(ctx.params.id), await body(ctx)));

    // ── استلام الإنتاج ──
    router.get(`${B}/receipts`, P('mfg_receipts.view'), (ctx) => K.listReceipts(ctx, ctx.query));
    router.post(`${B}/receipts/preview`, P('mfg_receipts.view'), async (ctx) => K.preview(ctx, await body(ctx)));
    router.post(`${B}/receipts`, P('mfg_receipts.create'), async (ctx) => { const r = K.createReceipt(ctx, await body(ctx)); return { ...r, document: K.getReceipt(ctx, r.id) }; });
    router.get(`${B}/receipts/:id`, P('mfg_receipts.view'), (ctx) => K.getReceipt(ctx, idParam(ctx.params.id)));
    router.post(`${B}/receipts/:id/reverse`, P('mfg_receipts.reverse'), async (ctx) => { const r = K.reverseReceipt(ctx, idParam(ctx.params.id), await body(ctx)); return { ...r, document: K.getReceipt(ctx, r.id) }; });

    // ── من القيد إلى المستند المصدر ──
    router.get(`${B}/journals/:id`, { auth: true }, (ctx) => {
      use(ctx);
      let j = db.prepare('SELECT * FROM mfg_journals WHERE id = ?').get(idParam(ctx.params.id));
      for (let i = 0; j && j.source_kind === 'reversal' && i < 5; i++) j = db.prepare('SELECT * FROM mfg_journals WHERE id = ?').get(j.source_id);
      if (!j || !ctx.access.branchAllowed(j.branch_id)) throw new HttpError(404, 'NOT_FOUND', 'غير موجود');
      const orderOf = { time: 'mfg_time_entries', receipt: 'mfg_receipts' }[j.source_kind];
      const orderId = j.source_kind === 'close' ? j.source_id : orderOf ? db.prepare(`SELECT order_id o FROM ${orderOf} WHERE id = ?`).get(j.source_id).o : null;
      return { kind: j.source_kind, id: j.source_id, orderId, glNumber: j.gl_number };
    });

    // ── الطباعة (AR/EN) ──
    const D = services.decimal;
    const printDoc = (kind, perms, getter, build) => router.get(`${B}/${kind}/:id/print`, { auth: true }, (ctx) => {
      anyOf(ctx, [].concat(perms));
      const d = getter(ctx, idParam(ctx.params.id));
      const lang = ctx.query.lang === 'en' ? 'en' : 'ar';
      const t = (k, v) => services.i18n.t(lang, k, v);
      const company = services.company.get() || {};
      const nmx = (o) => (o ? `${o.code || ''} ${lang === 'ar' ? o.nameAr || '' : o.nameEn || ''}`.trim() : '');
      const out = build(d, t, lang, nmx);
      audit.fromCtx(ctx, { action: 'manufacturing.document_printed', source: 'manufacturing', entityType: `mfg_${kind}`, entityId: d.id, details: { number: d.number, lang } });
      return { title: out.title, meta: [`${t('fs.company')}: ${lang === 'ar' ? company.nameAr || '' : company.nameEn || ''}`, ...out.meta, `${t('fs.issuedAt')}: ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC`],
        columns: out.columns.map((c) => t(c)), rows: out.rows };
    });
    const q3 = (x) => D.format(x || '0', 'quantity'); const money = (x) => D.format(x || '0', 'amount', C.base().code); const uc = (x) => (x ? D.format(x, 'unit_cost') : '');
    printDoc('orders', ['mfg_orders.print'], O.get, (d, t, lang, nmx) => ({ title: `${t('mfg.doc.order')} ${d.number || '#' + d.id}`,
      meta: [`${t('mfg.col.product')}: ${nmx(d.product)}`, `${t('mfg.col.status')}: ${t('mfg.status.' + d.status)}`, `${t('mfg.col.qtyPlanned')}: ${q3(d.qtyPlanned)}`, `${t('mfg.col.orderDate')}: ${d.orderDate}`,
        `${t('mfg.col.dueDate')}: ${d.dueDate || ''}`, `${t('mfg.col.bomVersion')}: ${d.bomVersion || '—'}`, `${t('mfg.col.stdUnitCost')}: ${uc(d.stdUnitCost)}`, `${t('mfg.col.wip')}: ${money(d.wip.balance)}`],
      columns: ['mfg.col.item', 'mfg.col.stage', 'mfg.col.qtyStd', 'mfg.col.issued', 'mfg.col.returned', 'mfg.col.net', 'mfg.col.value'],
      rows: d.materials.map((m) => [nmx(m.item), m.stage ? m.stage.code : '', q3(m.stdQty), q3(m.issued), q3(m.returned), q3(m.net), money(m.netValue)]) }));
    printDoc('materials', ['mfg_issues.print'], X.getMaterialDoc, (d, t, lang, nmx) => ({ title: `${t('mfg.doc.' + d.kind)} ${d.number || '#' + d.id}`,
      meta: [`${t('mfg.col.order')}: ${d.orderNumber}`, `${t('mfg.col.warehouse')}: ${nmx(d.warehouse)}`, `${t('mfg.col.date')}: ${d.docDate}`, `${t('mfg.col.status')}: ${t('mfg.status.' + d.status)}`,
        ...(d.inventoryDoc ? [`${t('mfg.inventoryDoc')}: ${d.inventoryDoc.number}`] : []), `${t('mfg.col.value')}: ${money(d.totalValue)}`],
      columns: ['mfg.col.item', 'mfg.col.qty', 'mfg.col.unit', 'mfg.col.batch', 'mfg.col.value'], rows: d.lines.map((l) => [nmx(l.item), q3(l.qty), l.unitCode, l.batchNo || '', money(l.value)]) }));
    printDoc('receipts', ['mfg_receipts.print'], K.getReceipt, (d, t, lang, nmx) => ({ title: `${t('mfg.doc.receipt')} ${d.number}`,
      meta: [`${t('mfg.col.order')}: ${d.orderNumber}`, `${t('mfg.col.product')}: ${nmx(d.product)}`, `${t('mfg.col.date')}: ${d.date}`, `${t('mfg.col.relieved')}: ${money(d.relieved)}`,
        `${t('mfg.col.abnormalValue')}: ${money(d.abnormalValue)}`, `${t('mfg.col.unitCost')}: ${uc(d.unitCost)}`, `${t('mfg.col.stdUnitCost')}: ${uc(d.stdUnitCost)}`],
      columns: ['mfg.col.item', 'mfg.col.kind', 'mfg.col.quality', 'mfg.col.qty', 'mfg.col.warehouse', 'mfg.col.value', 'mfg.col.unitCost'],
      rows: d.lines.map((l) => [nmx(l.item), t('mfg.out.' + l.kind), t('mfg.quality.' + l.quality), q3(l.qty), nmx(l.warehouse), money(l.value), uc(l.unitCost)]) }));

    // ── التقارير ──
    router.get(`${B}/reports/:name`, { auth: true }, (ctx) => REP.run(ctx, ctx.params.name, ctx.query));
    router.get(`${B}/reports/:name/print`, { auth: true }, (ctx) => {
      anyOf(ctx, ['mfg_reports.print']);
      const { xrows, ...d } = REP.table(REP.run(ctx, ctx.params.name, ctx.query), ctx.query.lang === 'en' ? 'en' : 'ar'); void xrows; return d;
    });
    router.get(`${B}/reports/:name/export.xlsx`, { auth: true }, (ctx) => {
      anyOf(ctx, ['mfg_reports.export']);
      const lang = ctx.query.lang === 'en' ? 'en' : 'ar';
      const r = REP.run(ctx, ctx.params.name, ctx.query);
      const d = REP.table(r, lang);
      audit.fromCtx(ctx, { action: 'manufacturing.report_exported', source: 'manufacturing', entityType: 'mfg_report', details: { report: r.report, rows: r.rows.length, query: ctx.query } });
      sendXlsx(ctx.res, `${r.report}.xlsx`, writeSheet({ sheetName: r.report.slice(0, 31), header: d.columns, rows: [[d.title], ...d.meta.map((m) => [m]), [], ...d.xrows], rtl: lang === 'ar' }));
    });
  },
};
