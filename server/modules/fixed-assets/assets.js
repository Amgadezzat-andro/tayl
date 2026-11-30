'use strict';
const { HttpError } = require('../../core/errors');
const { inTransaction } = require('../../core/db');
const { validator } = require('../../core/validate');
const { createMasterService } = require('../../core/master');

/**
 * دليل الأصول وتصنيفاتها والمواقع والمشروعات تحت التنفيذ.
 *  - التصنيف يحمل الافتراضيات (العمر، الطريقة، المعدل، نسبة التخريد) والحسابات المرتبطة بشجرة الحسابات القائمة.
 *  - الأصل: بيانات وصفية وتشغيلية؛ التكلفة والمجمع من الحركات فقط، والتقدير من fa_estimates (يُعدَّل مباشرة قبل بدء الإهلاك فقط).
 *  - لا تاريخ مستقبلي، لا حذف لأصل له حركات، والحالات تتبع قواعد الانتقال (خدمة + trigger).
 */
const CODE_RE = /^[A-Z0-9][A-Z0-9._/-]{0,39}$/;
const STATUSES = ['under_construction', 'ready', 'active', 'idle', 'disposed', 'sold', 'cancelled'];
const METHODS = ['straight_line', 'reducing_balance', 'none'];

function createAssets(services, C, E) {
  const { db, audit } = services;
  const { fail, need, field, D } = C;
  const acc = (id) => (id ? db.prepare('SELECT id, code, name_ar nameAr, name_en nameEn, class_code classCode FROM accounts WHERE id = ?').get(id) : null);
  const accOk = (id, name, cls) => {
    if (id == null) return;
    services.accounts.assertPostable(id);
    const a = acc(id);
    if (cls && !cls.includes(a.classCode)) throw new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { [name]: 'ACCOUNT_CLASS' } });
    if (db.prepare('SELECT 1 FROM treasuries WHERE account_id = ? LIMIT 1').get(id)) throw new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { [name]: 'TREASURY_ACCOUNT' } });
  };

  // ── التصنيفات ──
  const categories = createMasterService(services, {
    entity: 'fa_category', table: 'fa_categories', source: 'fixed-assets', titleKey: 'nav.faCategories',
    columns: [['code', 'code'], ['nameAr', 'name_ar'], ['nameEn', 'name_en'], ['method', 'method'], ['usefulLifeMonths', 'useful_life_months'], ['rate', 'rate'], ['salvagePct', 'salvage_pct'],
      ['assetAccountId', 'asset_account_id'], ['accumAccountId', 'accum_account_id'], ['expenseAccountId', 'expense_account_id'], ['impairmentLossAccountId', 'impairment_loss_account_id'],
      ['accumImpairmentAccountId', 'accum_impairment_account_id'], ['disposalAccountId', 'disposal_account_id'], ['description', 'description']],
    validate(body, { partial }) {
      const d = validator(body, { partial }).str('code', { required: true, upper: true, pattern: CODE_RE, max: 30 }).str('nameAr', { required: true, max: 200 }).str('nameEn', { required: true, max: 200 })
        .oneOf('method', METHODS, { required: true }).int('usefulLifeMonths', { min: 1, max: 1200 }).id('assetAccountId', { required: true }).id('accumAccountId').id('expenseAccountId')
        .id('impairmentLossAccountId').id('accumImpairmentAccountId').id('disposalAccountId').str('description', { max: 500, multiline: true }).done();
      if ('rate' in body) d.rate = body.rate === '' || body.rate == null ? null : C.dec(body.rate, 'rate', 'rate', { positive: true });
      if ('salvagePct' in body) d.salvagePct = body.salvagePct === '' || body.salvagePct == null ? null : C.dec(body.salvagePct, 'rate', 'salvagePct');
      if (d.salvagePct && D.gte(d.salvagePct, '100')) throw field('salvagePct', 'OUT_OF_RANGE');
      if (d.rate && D.gt(d.rate, '100')) throw field('rate', 'OUT_OF_RANGE');
      return d;
    },
    beforeSave(ctx, d, before) {
      const v = (k, col) => (k in d ? d[k] : before ? before[col] : null);
      const method = v('method', 'method');
      if (method !== 'none') {
        for (const [k, col] of [['usefulLifeMonths', 'useful_life_months'], ['accumAccountId', 'accum_account_id'], ['expenseAccountId', 'expense_account_id']]) if (v(k, col) == null) throw field(k, 'REQUIRED');
      }
      if (method === 'reducing_balance' && v('rate', 'rate') == null) throw field('rate', 'REQUIRED');
      accOk(d.assetAccountId, 'assetAccountId', ['asset']); accOk(d.accumAccountId, 'accumAccountId', ['asset']); accOk(d.accumImpairmentAccountId, 'accumImpairmentAccountId', ['asset']);
      accOk(d.expenseAccountId, 'expenseAccountId', ['expense', 'cogs']); accOk(d.impairmentLossAccountId, 'impairmentLossAccountId', ['expense', 'cogs']); accOk(d.disposalAccountId, 'disposalAccountId', ['expense', 'revenue', 'cogs']);
    },
    toApi: (r) => ({ id: r.id, code: r.code, nameAr: r.name_ar, nameEn: r.name_en, method: r.method, usefulLifeMonths: r.useful_life_months, rate: r.rate, salvagePct: r.salvage_pct,
      assetAccountId: r.asset_account_id, accumAccountId: r.accum_account_id, expenseAccountId: r.expense_account_id, impairmentLossAccountId: r.impairment_loss_account_id,
      accumImpairmentAccountId: r.accum_impairment_account_id, disposalAccountId: r.disposal_account_id, assetAccount: acc(r.asset_account_id), accumAccount: acc(r.accum_account_id),
      expenseAccount: acc(r.expense_account_id), isActive: r.is_active === 1, description: r.description, assets: db.prepare('SELECT count(*) c FROM fa_assets WHERE category_id = ?').get(r.id).c }),
    lookupExtra: (r) => ({ method: r.method, usefulLifeMonths: r.useful_life_months }),
    exportColumns: [{ label: 'fa.col.code', value: (r) => r.code }, { label: 'common.nameAr', value: (r) => r.nameAr }, { label: 'common.nameEn', value: (r) => r.nameEn },
      { label: 'fa.col.method', value: (r, t) => t('fa.method.' + r.method) }, { label: 'fa.col.life', value: (r) => r.usefulLifeMonths }, { label: 'fa.col.rate', value: (r) => r.rate },
      { label: 'fa.col.assetAccount', value: (r) => (r.assetAccount || {}).code }, { label: 'fa.col.accumAccount', value: (r) => (r.accumAccount || {}).code }, { label: 'fa.col.expenseAccount', value: (r) => (r.expenseAccount || {}).code }],
  });

  // ── الإدارات والأقسام والمواقع ──
  const locations = createMasterService(services, {
    entity: 'fa_location', table: 'fa_locations', source: 'fixed-assets', titleKey: 'nav.faLocations',
    columns: [['kind', 'kind'], ['code', 'code'], ['nameAr', 'name_ar'], ['nameEn', 'name_en'], ['branchId', 'branch_id'], ['description', 'description']],
    validate(body, { partial }) {
      return validator(body, { partial }).oneOf('kind', ['department', 'section', 'location'], { required: true }).str('code', { required: true, upper: true, pattern: CODE_RE, max: 30 })
        .str('nameAr', { required: true, max: 200 }).str('nameEn', { required: true, max: 200 }).id('branchId').str('description', { max: 500, multiline: true }).done();
    },
    toApi: (r) => ({ id: r.id, kind: r.kind, code: r.code, nameAr: r.name_ar, nameEn: r.name_en, branchId: r.branch_id, isActive: r.is_active === 1, description: r.description }),
    filters: { kind: (v) => (['department', 'section', 'location'].includes(v) ? { sql: 'kind = ?', params: [v] } : null) },
    lookupExtra: (r) => ({ kind: r.kind, branchId: r.branch_id }),
    exportColumns: [{ label: 'fa.col.kind', value: (r, t) => t('fa.loc.' + r.kind) }, { label: 'fa.col.code', value: (r) => r.code }, { label: 'common.nameAr', value: (r) => r.nameAr }, { label: 'common.nameEn', value: (r) => r.nameEn }],
  });

  // ── الأصول ──
  const loc = (id) => (id ? db.prepare('SELECT id, kind, code, name_ar nameAr, name_en nameEn FROM fa_locations WHERE id = ?').get(id) : null);
  const cat = (id) => db.prepare('SELECT * FROM fa_categories WHERE id = ?').get(id);
  function parse(body, partial) {
    const d = validator(body, { partial }).str('code', { required: !partial, upper: true, pattern: CODE_RE, max: 40 }).str('nameAr', { required: !partial, max: 200 }).str('nameEn', { required: !partial, max: 200 })
      .str('description', { max: 1000, multiline: true }).id('categoryId', { required: !partial }).id('parentId').str('serialNo', { max: 100 }).str('manufacturer', { max: 120 }).str('model', { max: 120 })
      .str('purchaseDate', { pattern: C.DATE_RE }).str('receiptDate', { pattern: C.DATE_RE }).id('branchId', { required: !partial }).id('departmentId').id('sectionId').id('locationId')
      .id('costCenterId').str('custodian', { max: 120 }).id('custodianUserId').id('supplierId').str('invoiceNo', { max: 60 }).str('acquisitionRef', { max: 60 }).id('projectId')
      .id('assetAccountId').id('accumAccountId').id('expenseAccountId').id('impairmentLossAccountId').id('accumImpairmentAccountId').id('disposalAccountId').str('notes', { max: 1000, multiline: true })
      .oneOf('method', METHODS).int('usefulLifeMonths', { min: 1, max: 1200 }).done();
    if ('rate' in body) d.rate = body.rate === '' || body.rate == null ? null : C.dec(body.rate, 'rate', 'rate', { positive: true });
    if ('salvage' in body) d.salvage = body.salvage === '' || body.salvage == null ? null : C.dec(body.salvage, 'amount', 'salvage');
    for (const k of ['purchaseDate', 'receiptDate']) if (d[k] && d[k] > C.today()) throw field(k, 'FUTURE_DATE');
    return d;
  }
  const COLS = { code: 'code', nameAr: 'name_ar', nameEn: 'name_en', description: 'description', categoryId: 'category_id', parentId: 'parent_id', serialNo: 'serial_no', manufacturer: 'manufacturer',
    model: 'model', purchaseDate: 'purchase_date', receiptDate: 'receipt_date', branchId: 'branch_id', departmentId: 'department_id', sectionId: 'section_id', locationId: 'location_id',
    costCenterId: 'cost_center_id', custodian: 'custodian', custodianUserId: 'custodian_user_id', supplierId: 'supplier_id', invoiceNo: 'invoice_no', acquisitionRef: 'acquisition_ref',
    projectId: 'project_id', assetAccountId: 'asset_account_id', accumAccountId: 'accum_account_id', expenseAccountId: 'expense_account_id', impairmentLossAccountId: 'impairment_loss_account_id',
    accumImpairmentAccountId: 'accum_impairment_account_id', disposalAccountId: 'disposal_account_id', notes: 'notes' };
  function checkRefs(ctx, n) {
    const c = cat(n.category_id);
    if (!c) throw field('categoryId', 'NOT_FOUND');
    if (!services.branches.isActive(n.branch_id)) throw field('branchId', 'BRANCH_INACTIVE');
    ctx.access.assertBranch(n.branch_id);
    for (const [k, kind] of [['department_id', 'department'], ['section_id', 'section'], ['location_id', 'location']]) {
      if (n[k] != null) { const l = loc(n[k]); if (!l || l.kind !== kind) throw field(k.replace(/_id$/, 'Id').replace(/_(\w)/g, (m, x) => x.toUpperCase()), 'NOT_FOUND'); }
    }
    if (n.parent_id != null) { const p = C.assetRow(n.parent_id); if (!p || p.id === n.id) throw field('parentId', 'NOT_FOUND'); }
    if (n.cost_center_id != null) services.costCenters.assertUsable(n.cost_center_id, ctx);
    if (n.supplier_id != null && !db.prepare('SELECT 1 FROM pur_suppliers WHERE id = ?').get(n.supplier_id)) throw field('supplierId', 'NOT_FOUND');
    if (n.project_id != null) { const p = db.prepare('SELECT * FROM fa_projects WHERE id = ?').get(n.project_id); if (!p || p.status !== 'open') throw field('projectId', 'NOT_FOUND'); }
    accOk(n.asset_account_id, 'assetAccountId', ['asset']);
    if (c.method !== 'none') { accOk(n.accum_account_id, 'accumAccountId', ['asset']); accOk(n.expense_account_id, 'expenseAccountId', ['expense', 'cogs']); }
    return c;
  }
  function create(ctx, body) {
    need(ctx, 'fa_assets.create');
    const d = parse(body, false);
    return inTransaction(db, () => {
      const c = cat(d.categoryId);
      if (!c) throw field('categoryId', 'NOT_FOUND');
      if (c.is_active !== 1) fail(409, 'CATEGORY_INACTIVE', 'التصنيف موقوف');
      const n = {};
      for (const [k, col] of Object.entries(COLS)) n[col] = d[k] ?? null;
      // الحسابات من التصنيف ما لم تُحدد
      for (const col of ['asset_account_id', 'accum_account_id', 'expense_account_id', 'impairment_loss_account_id', 'accum_impairment_account_id', 'disposal_account_id']) if (n[col] == null) n[col] = c[col];
      checkRefs(ctx, n);
      if (db.prepare('SELECT 1 FROM fa_assets WHERE code = ?').get(n.code)) throw field('code', 'DUPLICATE');
      const cols = Object.keys(n);
      const id = Number(db.prepare(`INSERT INTO fa_assets (${cols.join(', ')}, status, created_by) VALUES (${cols.map(() => '?').join(', ')}, 'under_construction', ?)`).run(...cols.map((k) => n[k]), ctx.user.id).lastInsertRowid);
      // التقدير الأولي: من الأصل أو التصنيف (يُعدَّل مباشرة حتى بدء الإهلاك)
      const method = d.method || c.method;
      const life = d.usefulLifeMonths ?? c.useful_life_months;
      const rate = d.rate !== undefined ? d.rate : c.rate;
      if (method !== 'none' && !life) throw field('usefulLifeMonths', 'REQUIRED');
      if (method === 'reducing_balance' && !rate) throw field('rate', 'REQUIRED');
      db.prepare('INSERT INTO fa_estimates (asset_id, effective_date, method, useful_life_months, rate, salvage, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, d.purchaseDate || C.today(), method, method === 'none' ? null : life, method === 'reducing_balance' ? rate : null, d.salvage ?? '0', ctx.user.id);
      audit.fromCtx(ctx, { action: 'fa_asset.created', source: 'fixed-assets', entityType: 'fa_asset', entityId: id, details: { code: n.code, category: c.code, branchId: n.branch_id, method, life } });
      return id;
    });
  }
  function update(ctx, id, body) {
    need(ctx, 'fa_assets.update');
    const d = parse(body, true);
    return inTransaction(db, () => {
      const a = C.asset(ctx, id, 'id');
      if (['disposed', 'sold', 'cancelled'].includes(a.status)) fail(409, 'ASSET_CLOSED', 'الأصل مستبعد/ملغى؛ لا تعديل');
      const hasTxns = !!db.prepare('SELECT 1 FROM fa_txns WHERE asset_id = ? LIMIT 1').get(id);
      if (hasTxns) {
        for (const k of ['categoryId', 'branchId', 'assetAccountId', 'accumAccountId', 'expenseAccountId', 'impairmentLossAccountId', 'accumImpairmentAccountId', 'disposalAccountId']) {
          if (k in d && d[k] !== a[COLS[k]]) throw field(k, k === 'branchId' ? 'USE_TRANSFER' : 'LOCKED_AFTER_MOVEMENTS');
        }
        for (const k of ['departmentId', 'sectionId', 'locationId', 'costCenterId', 'custodian']) if (k in d && d[k] !== a[COLS[k]]) throw field(k, 'USE_TRANSFER');
      }
      const n = { ...a };
      const changed = [];
      for (const [k, col] of Object.entries(COLS)) if (k in d && d[k] !== a[col]) { n[col] = d[k] ?? null; changed.push(k); }
      checkRefs(ctx, n);
      if (n.code !== a.code && db.prepare('SELECT 1 FROM fa_assets WHERE code = ? AND id <> ?').get(n.code, id)) throw field('code', 'DUPLICATE');
      if (changed.length) db.prepare(`UPDATE fa_assets SET ${changed.map((k) => `${COLS[k]} = ?`).join(', ')}, updated_at = ${C.stamp} WHERE id = ?`).run(...changed.map((k) => n[COLS[k]]), id);
      // التقدير: مباشرة قبل بدء الإهلاك فقط؛ بعده بمستند «تغيير تقدير»
      const estKeys = ['method', 'usefulLifeMonths', 'rate', 'salvage'].filter((k) => k in d);
      if (estKeys.length) {
        if (db.prepare('SELECT 1 FROM fa_dep_lines WHERE asset_id = ? AND active = 1 LIMIT 1').get(id)) fail(409, 'USE_ESTIMATE_CHANGE', 'بدأ الإهلاك؛ غيّر التقدير بمستند تغيير تقدير معتمد');
        const e = db.prepare('SELECT * FROM fa_estimates WHERE asset_id = ? ORDER BY id DESC LIMIT 1').get(id);
        const method = d.method || e.method; const life = 'usefulLifeMonths' in d ? d.usefulLifeMonths : e.useful_life_months;
        const rate = 'rate' in d ? d.rate : e.rate; const salvage = 'salvage' in d ? (d.salvage ?? '0') : e.salvage;
        if (method !== 'none' && !life) throw field('usefulLifeMonths', 'REQUIRED');
        if (method === 'reducing_balance' && !rate) throw field('rate', 'REQUIRED');
        if (D.gt(salvage, '0') && hasTxns && D.gte(salvage, C.state(id).cost)) throw field('salvage', 'EXCEEDS_COST');
        db.prepare('UPDATE fa_estimates SET method = ?, useful_life_months = ?, rate = ?, salvage = ? WHERE id = ?').run(method, method === 'none' ? null : life, method === 'reducing_balance' ? rate : null, salvage, e.id);
        changed.push(...estKeys);
      }
      if (changed.length) audit.fromCtx(ctx, { action: 'fa_asset.updated', source: 'fixed-assets', entityType: 'fa_asset', entityId: id, details: { code: a.code, fields: changed, values: Object.fromEntries(changed.map((k) => [k, d[k] ?? null])) } });
      return id;
    });
  }
  /** الحالة التشغيلية: جاهز ← نشط، نشط ↔ متوقف مؤقتًا؛ والإلغاء قبل الرسملة. */
  function setStatus(ctx, id, body = {}) {
    const d = validator(body).oneOf('status', ['active', 'idle', 'cancelled'], { required: true }).str('reason', { min: 3, max: 500, multiline: true }).str('date', { pattern: C.DATE_RE }).done();
    need(ctx, d.status === 'cancelled' ? 'fa_assets.cancel' : 'fa_assets.disable');
    return inTransaction(db, () => {
      const a = C.asset(ctx, id, 'id');
      ctx.access.assertBranch(a.branch_id);
      const allowed = { active: ['ready', 'idle'], idle: ['ready', 'active'], cancelled: ['under_construction', 'ready'] }[d.status];
      if (!allowed.includes(a.status)) fail(409, 'INVALID_STATUS', 'الانتقال غير متاح لحالة الأصل', { status: a.status });
      if ((d.status === 'idle' || d.status === 'cancelled') && !d.reason) throw field('reason', 'REQUIRED');
      if (d.status === 'cancelled' && db.prepare('SELECT 1 FROM fa_txns WHERE asset_id = ? AND reversed_by IS NULL AND kind <> \'reversal\' LIMIT 1').get(id)) fail(409, 'ASSET_HAS_MOVEMENTS', 'للأصل حركات مرحّلة؛ اعكسها قبل الإلغاء');
      // التوقف مع سياسة الإيقاف: يُهلك المستحق حتى قبل التوقف أولًا (من دفعة الإهلاك التالية) — لا تغيير محاسبي هنا
      db.prepare(`UPDATE fa_assets SET status = ?, updated_at = ${C.stamp} WHERE id = ?`).run(d.status, id);
      audit.fromCtx(ctx, { action: 'fa_asset.status_changed', source: 'fixed-assets', entityType: 'fa_asset', entityId: id, details: { code: a.code, from: a.status, to: d.status, reason: d.reason ?? null } });
      return id;
    });
  }
  const accountingStatus = (a, st, est) => {
    if (['disposed', 'sold'].includes(a.status)) return 'disposed';
    if (a.status === 'cancelled') return 'cancelled';
    if (D.isZero(st.cost)) return 'not_capitalized';
    if (est && est.method !== 'none' && !D.gt(st.nbv, est.salvage)) return 'fully_depreciated';
    if (!st.depreciatedTo) return est && est.method === 'none' ? 'not_depreciable' : 'not_started';
    return 'depreciating';
  };
  function present(ctx, a, { full = false } = {}) {
    const st = C.state(a.id); const est = C.estimate(a.id);
    const c = cat(a.category_id);
    const out = { id: a.id, code: a.code, nameAr: a.name_ar, nameEn: a.name_en, description: a.description, categoryId: a.category_id, category: { id: c.id, code: c.code, nameAr: c.name_ar, nameEn: c.name_en },
      parentId: a.parent_id, serialNo: a.serial_no, manufacturer: a.manufacturer, model: a.model, purchaseDate: a.purchase_date, receiptDate: a.receipt_date, readyDate: a.ready_date,
      depStartDate: a.dep_start_date, branchId: a.branch_id, branchCode: (db.prepare('SELECT code FROM branches WHERE id = ?').get(a.branch_id) || {}).code, departmentId: a.department_id, sectionId: a.section_id,
      locationId: a.location_id, location: loc(a.location_id), department: loc(a.department_id), section: loc(a.section_id), costCenterId: a.cost_center_id, custodian: a.custodian,
      custodianUserId: a.custodian_user_id, supplierId: a.supplier_id, invoiceNo: a.invoice_no, acquisitionRef: a.acquisition_ref, projectId: a.project_id,
      assetAccountId: a.asset_account_id, accumAccountId: a.accum_account_id, expenseAccountId: a.expense_account_id, impairmentLossAccountId: a.impairment_loss_account_id,
      accumImpairmentAccountId: a.accum_impairment_account_id, disposalAccountId: a.disposal_account_id, status: a.status, notes: a.notes, baseCurrency: C.base().code,
      cost: st.cost, accum: st.accum, impairment: st.impairment, nbv: st.nbv, depreciatedTo: st.depreciatedTo, accountingStatus: accountingStatus(a, st, est),
      method: est ? est.method : null, usefulLifeMonths: est ? est.useful_life_months : null, rate: est ? est.rate : null, salvage: est ? est.salvage : '0',
      endOfLife: est ? E.endOfLife(a, est, 0) : null, depreciationStarted: !!st.depreciatedTo };
    if (full) {
      const A = (id) => acc(id);
      out.accounts = { asset: A(a.asset_account_id), accum: A(a.accum_account_id), expense: A(a.expense_account_id), impairmentLoss: A(a.impairment_loss_account_id), accumImpairment: A(C.accumImpAcc(a)), disposal: A(a.disposal_account_id) };
      out.estimates = db.prepare('SELECT e.*, d.number doc_number FROM fa_estimates e LEFT JOIN fa_documents d ON d.id = e.doc_id WHERE e.asset_id = ? ORDER BY e.effective_date, e.id').all(a.id)
        .map((e) => ({ id: e.id, effectiveDate: e.effective_date, method: e.method, usefulLifeMonths: e.useful_life_months, rate: e.rate, salvage: e.salvage, document: e.doc_number }));
      out.components = db.prepare('SELECT id, code, name_ar nameAr, name_en nameEn, status FROM fa_assets WHERE parent_id = ? ORDER BY code').all(a.id);
      out.history = history(ctx, a.id);
      out.schedule = schedule(ctx, a.id).rows;
    }
    return out;
  }
  function get(ctx, id) { return present(ctx, C.asset(ctx, id, 'id'), { full: true }); }
  /** حركة الأصل التاريخية: كل حركة مالية بقيدها + النقل والتغييرات. */
  function history(ctx, id) {
    return db.prepare(`SELECT t.*, d.number doc_number, d.kind doc_kind, r.number run_number, x.number transfer_number FROM fa_txns t LEFT JOIN fa_documents d ON d.id = t.doc_id
      LEFT JOIN fa_dep_lines l ON l.id = t.dep_line_id LEFT JOIN fa_dep_runs r ON r.id = l.run_id LEFT JOIN fa_transfers x ON x.id = t.transfer_id WHERE t.asset_id = ? ORDER BY t.txn_date, t.id`).all(id)
      .map((t) => ({ id: t.id, date: t.txn_date, kind: t.kind, cost: t.cost, accum: t.accum, impairment: t.impairment, glNumber: t.gl_number, glSourceType: t.gl_source_type, glSourceId: t.gl_source_id,
        document: t.doc_number || t.run_number || t.transfer_number, docKind: t.doc_kind, docId: t.doc_id, reversed: !!t.reversed_by, description: t.description }));
  }
  /** جدول الإهلاك: الفعلي المرحّل + المتوقع حتى نهاية العمر بالتقدير الحالي (للعرض فقط). */
  function schedule(ctx, id, { horizon = 600 } = {}) {
    const a = C.asset(ctx, id, 'id');
    const rows = db.prepare('SELECT l.*, r.number run_number, d.number doc_number, j.gl_number FROM fa_dep_lines l LEFT JOIN fa_dep_runs r ON r.id = l.run_id LEFT JOIN fa_documents d ON d.id = l.doc_id LEFT JOIN fa_journals j ON j.id = l.journal_id WHERE l.asset_id = ? ORDER BY l.from_date, l.id').all(id)
      .map((l) => ({ kind: 'posted', from: l.from_date, to: l.to_date, amount: l.amount, active: l.active === 1, suspended: l.suspended === 1, document: l.run_number || l.doc_number, glNumber: l.gl_number, basis: JSON.parse(l.basis) }));
    let st = C.state(id);
    const est = C.estimate(id);
    if (['ready', 'active', 'idle'].includes(a.status) && a.dep_start_date && est && est.method !== 'none') {
      let nbv = st.nbv; let hyp = D.canonical(D.sub(st.cost, st.hypoAccum)); let to = st.depreciatedTo;
      const eol = E.endOfLife(a, est, E.suspendedDaysOf(id));
      for (let i = 0; i < horizon && D.gt(nbv, est.salvage); i++) {
        const from = to ? E.addDays(to, 1) : a.dep_start_date;
        const end = eol && eol < E.monthEnd(from) ? eol : E.monthEnd(from);
        const amount = E.amountFor(est.method, nbv, est.salvage, est.rate, from, end, eol);
        if (D.isZero(amount)) break;
        nbv = D.canonical(D.sub(nbv, amount)); hyp = D.canonical(D.sub(hyp, E.amountFor(est.method, hyp, est.salvage, est.rate, from, end, eol)));
        rows.push({ kind: 'projected', from, to: end, amount, nbvAfter: nbv });
        to = end;
      }
    }
    return { asset: { id: a.id, code: a.code }, rows };
  }
  function list(ctx, q = {}) {
    const bf = ctx.access.sqlFilter('a.branch_id', q.branchId);
    const w = [bf.sql]; const p = [...bf.params];
    if (q.status) { const ss = String(q.status).split(',').filter((x) => STATUSES.includes(x)); if (ss.length) { w.push(`a.status IN (${ss.map(() => '?').join(',')})`); p.push(...ss); } }
    for (const [k, col] of [['categoryId', 'category_id'], ['locationId', 'location_id'], ['departmentId', 'department_id'], ['costCenterId', 'cost_center_id'], ['projectId', 'project_id'], ['parentId', 'parent_id']]) {
      if (/^\d+$/.test(q[k] || '')) { w.push(`a.${col} = ?`); p.push(Number(q[k])); }
    }
    if (q.custodian) { w.push('a.custodian = ?'); p.push(String(q.custodian)); }
    if (q.q) { const x = '%' + String(q.q).slice(0, 60).replace(/[\\%_]/g, '\\$&') + '%'; w.push("(a.code LIKE ? ESCAPE '\\' OR a.name_ar LIKE ? ESCAPE '\\' OR a.name_en LIKE ? ESCAPE '\\' OR a.serial_no LIKE ? ESCAPE '\\' OR a.custodian LIKE ? ESCAPE '\\')"); p.push(x, x, x, x, x); }
    const SORT = { code: 'a.code', name: 'a.name_ar', date: 'a.purchase_date', status: 'a.status', category: 'c.code' };
    const order = `${SORT[q.sort] || 'a.code'} ${q.dir === 'desc' ? 'DESC' : 'ASC'}, a.id`;
    const limit = Math.min(Number.parseInt(q.limit, 10) || 100, 1000); const offset = Math.max(Number.parseInt(q.offset, 10) || 0, 0);
    const total = db.prepare(`SELECT count(*) c FROM fa_assets a WHERE ${w.join(' AND ')}`).get(...p).c;
    const rows = db.prepare(`SELECT a.*, c.code c_code, b.code b_code, l.code l_code FROM fa_assets a JOIN fa_categories c ON c.id = a.category_id JOIN branches b ON b.id = a.branch_id LEFT JOIN fa_locations l ON l.id = a.location_id
      WHERE ${w.join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...p, limit, offset);
    const ids = rows.map((r) => r.id);
    const sums = new Map(ids.length ? db.prepare(`SELECT asset_id, dec_sum(cost) c, dec_sum(accum) a, dec_sum(impairment) i FROM fa_txns WHERE asset_id IN (${ids.map(() => '?').join(',')}) GROUP BY asset_id`).all(...ids).map((r) => [r.asset_id, r]) : []);
    return { total, limit, offset, items: rows.map((a) => {
      const s = sums.get(a.id) || {}; const cost = s.c || '0'; const accum = s.a || '0'; const imp = s.i || '0';
      return { id: a.id, code: a.code, nameAr: a.name_ar, nameEn: a.name_en, categoryCode: a.c_code, branchCode: a.b_code, locationCode: a.l_code, custodian: a.custodian, status: a.status,
        purchaseDate: a.purchase_date, readyDate: a.ready_date, cost, accum, impairment: imp, nbv: D.canonical(D.sub(D.sub(cost, accum), imp)), serialNo: a.serial_no };
    }) };
  }
  function lookup(ctx, q = {}) {
    if (/^\d+$/.test(q.id || '')) { const a = C.assetRow(Number(q.id)); return { items: a && ctx.access.branchAllowed(a.branch_id) ? [{ id: a.id, code: a.code, nameAr: a.name_ar, nameEn: a.name_en, status: a.status }] : [] }; }
    const r = list(ctx, { q: q.q, status: q.status || (q.usable === '1' ? 'under_construction,ready,active,idle' : ''), limit: q.limit || '30', branchId: q.branchId, projectId: q.projectId });
    return { items: r.items.map((a) => ({ id: a.id, code: a.code, nameAr: a.nameAr, nameEn: a.nameEn, status: a.status })) };
  }

  // ── المشروعات تحت التنفيذ ──
  const projRow = (id) => db.prepare('SELECT * FROM fa_projects WHERE id = ?').get(id);
  function projVisible(ctx, id) { const p = projRow(id); if (!p || !ctx.access.branchAllowed(p.branch_id)) fail(404, 'NOT_FOUND', 'غير موجود'); return p; }
  const projBalance = (id) => db.prepare('SELECT dec_sum(amount) s FROM fa_project_txns WHERE project_id = ?').get(id).s || '0';
  function projectSave(ctx, id, body) {
    need(ctx, id ? 'fa_projects.update' : 'fa_projects.create');
    const d = validator(body, { partial: !!id }).str('code', { required: !id, upper: true, pattern: CODE_RE, max: 30 }).str('nameAr', { required: !id, max: 200 }).str('nameEn', { required: !id, max: 200 })
      .id('branchId', { required: !id }).id('costCenterId').id('cipAccountId').str('startDate', { required: !id, pattern: C.DATE_RE }).str('description', { max: 500, multiline: true }).done();
    return inTransaction(db, () => {
      const p = id ? projVisible(ctx, id) : null;
      if (p && p.status !== 'open') fail(409, 'PROJECT_CLOSED', 'المشروع مرسمل/ملغى');
      const n = { code: d.code ?? p?.code, name_ar: d.nameAr ?? p?.name_ar, name_en: d.nameEn ?? p?.name_en, branch_id: d.branchId ?? p?.branch_id, cost_center_id: 'costCenterId' in d ? d.costCenterId : p?.cost_center_id ?? null,
        cip_account_id: d.cipAccountId ?? p?.cip_account_id ?? C.settingAcc('cip_account_id', 'cip'), start_date: d.startDate ?? p?.start_date, description: 'description' in d ? d.description : p?.description ?? null };
      if (n.start_date > C.today()) throw field('startDate', 'FUTURE_DATE');
      ctx.access.assertBranch(n.branch_id);
      accOk(n.cip_account_id, 'cipAccountId', ['asset']);
      if (db.prepare('SELECT 1 FROM fa_projects WHERE code = ? AND id IS NOT ?').get(n.code, id ?? null)) throw field('code', 'DUPLICATE');
      if (p && db.prepare('SELECT 1 FROM fa_project_txns WHERE project_id = ? LIMIT 1').get(id) && (n.branch_id !== p.branch_id || n.cip_account_id !== p.cip_account_id)) fail(409, 'PROJECT_HAS_COSTS', 'للمشروع تكاليف؛ الفرع والحساب ثابتان');
      let pid = id;
      if (p) db.prepare(`UPDATE fa_projects SET code = ?, name_ar = ?, name_en = ?, branch_id = ?, cost_center_id = ?, cip_account_id = ?, start_date = ?, description = ?, updated_at = ${C.stamp} WHERE id = ?`)
        .run(n.code, n.name_ar, n.name_en, n.branch_id, n.cost_center_id, n.cip_account_id, n.start_date, n.description, id);
      else pid = Number(db.prepare('INSERT INTO fa_projects (code, name_ar, name_en, branch_id, cost_center_id, cip_account_id, start_date, description, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(n.code, n.name_ar, n.name_en, n.branch_id, n.cost_center_id, n.cip_account_id, n.start_date, n.description, ctx.user.id).lastInsertRowid);
      audit.fromCtx(ctx, { action: p ? 'fa_project.updated' : 'fa_project.created', source: 'fixed-assets', entityType: 'fa_project', entityId: pid, details: { code: n.code } });
      return pid;
    });
  }
  function projectCancel(ctx, id, body = {}) {
    need(ctx, 'fa_projects.update');
    const d = validator(body).str('reason', { required: true, min: 3, max: 500 }).done();
    return inTransaction(db, () => {
      const p = projVisible(ctx, id);
      if (p.status !== 'open') fail(409, 'PROJECT_CLOSED', 'المشروع مرسمل/ملغى');
      if (!D.isZero(projBalance(id))) fail(409, 'PROJECT_HAS_BALANCE', 'للمشروع رصيد تكاليف؛ رسمله أو اعكس التكاليف أولًا');
      db.prepare(`UPDATE fa_projects SET status = 'cancelled', updated_at = ${C.stamp} WHERE id = ?`).run(id);
      audit.fromCtx(ctx, { action: 'fa_project.cancelled', source: 'fixed-assets', entityType: 'fa_project', entityId: id, details: { code: p.code, reason: d.reason } });
      return id;
    });
  }
  function projectGet(ctx, id) {
    const p = projVisible(ctx, id);
    const txns = db.prepare('SELECT t.*, d.number, d.kind, d.pur_invoice_line_id FROM fa_project_txns t JOIN fa_documents d ON d.id = t.doc_id WHERE t.project_id = ? ORDER BY t.txn_date, t.id').all(id)
      .map((t) => ({ date: t.txn_date, kind: t.kind, amount: t.amount, document: t.number, docId: t.doc_id, docKind: t.kind, glNumber: t.gl_number, glSourceType: t.gl_source_type, description: t.description, fromPurchase: !!t.pur_invoice_line_id }));
    const assets = db.prepare('SELECT id, code, name_ar nameAr, name_en nameEn, status FROM fa_assets WHERE project_id = ? ORDER BY code').all(id);
    return { id: p.id, code: p.code, nameAr: p.name_ar, nameEn: p.name_en, branchId: p.branch_id, costCenterId: p.cost_center_id, cipAccountId: p.cip_account_id, cipAccount: acc(p.cip_account_id),
      startDate: p.start_date, status: p.status, description: p.description, balance: projBalance(id),
      costs: D.canonical(D.sum(txns.filter((t) => t.kind === 'cost' || (t.kind === 'reversal' && D.isNegative(t.amount))).map((t) => t.amount).concat(['0']))),
      capitalized: D.canonical(D.neg(D.sum(txns.filter((t) => t.kind === 'capitalization').map((t) => t.amount).concat(['0'])))), txns, assets, baseCurrency: C.base().code };
  }
  function projectList(ctx, q = {}) {
    const bf = ctx.access.sqlFilter('p.branch_id', q.branchId);
    const w = [bf.sql]; const p = [...bf.params];
    if (q.status) { w.push('p.status = ?'); p.push(String(q.status)); }
    if (q.q) { const x = '%' + String(q.q).slice(0, 60).replace(/[\\%_]/g, '\\$&') + '%'; w.push("(p.code LIKE ? ESCAPE '\\' OR p.name_ar LIKE ? ESCAPE '\\' OR p.name_en LIKE ? ESCAPE '\\')"); p.push(x, x, x); }
    return { items: db.prepare(`SELECT p.*, b.code b_code, (SELECT dec_sum(amount) FROM fa_project_txns t WHERE t.project_id = p.id) bal FROM fa_projects p JOIN branches b ON b.id = p.branch_id WHERE ${w.join(' AND ')} ORDER BY p.code LIMIT 1000`).all(...p)
      .map((r) => ({ id: r.id, code: r.code, nameAr: r.name_ar, nameEn: r.name_en, branchCode: r.b_code, startDate: r.start_date, status: r.status, balance: r.bal || '0' })) };
  }
  return { categories, locations, create, update, setStatus, get, list, lookup, history, schedule, present, projectSave, projectCancel, projectGet, projectList, projBalance, projVisible, STATUSES, METHODS };
}

module.exports = { createAssets };
