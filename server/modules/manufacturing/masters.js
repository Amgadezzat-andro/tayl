'use strict';
const { inTransaction } = require('../../core/db');
const { validator } = require('../../core/validate');
const { createMasterService } = require('../../core/master');
const { SETTING_ACCOUNTS } = require('./common');

/**
 * البيانات الرئيسية للتصنيع:
 *  - الإعدادات والربط المحاسبي والسياسات (mfg_settings).
 *  - دليل المنتجات الصناعية: ربط صنف المخزون القائم ببيانات التصنيع فقط (الدور، المخزن الافتراضي، حسابات WIP/التكلفة/الفروق،
 *    التكلفة المعيارية وقيمة الاسترداد). الوحدة والتحويلات والمجموعة وطريقة التقييم وحساب المخزون تُقرأ من دليل المخزون (لا تكرار).
 *  - مراكز الإنتاج (مرتبطة بمراكز التكلفة القائمة) ومراحل الإنتاج.
 */
const CODE_RE = /^[A-Z0-9][A-Z0-9._-]{0,29}$/;
const MFG_ROLES = ['finished', 'semi_finished', 'raw_material', 'packaging', 'auxiliary', 'by_product', 'scrap'];
const OH_BASES = ['none', 'labor_hours', 'machine_hours', 'labor_cost_pct', 'output_qty'];
const OP_UNITS = ['hour', 'cycle', 'batch'];

function createMasters(services, C) {
  const { db, decimal: D, audit } = services;
  const { fail, field } = C;

  // ── الإعدادات ──
  function getSettings() {
    const s = C.settings();
    const out = {
      overIssuePct: s.over_issue_pct, overReceiptPct: s.over_receipt_pct, orderApproval: s.order_approval === 1, approverMustDiffer: s.approver_must_differ === 1,
      allowWithoutBom: s.allow_without_bom === 1, allowDuplicateBomLines: s.allow_duplicate_bom_lines === 1, stdCostSource: s.std_cost_source, accounts: {}, missing: [],
    };
    for (const [api, col] of SETTING_ACCOUNTS) { out[api] = s[col]; out.accounts[api.replace(/Id$/, '')] = C.accBrief(s[col]); }
    for (const [api, col] of SETTING_ACCOUNTS.filter((x) => ['wip_account_id', 'labor_applied_account_id', 'overhead_applied_account_id', 'variance_account_id'].includes(x[1]))) if (!s[col]) out.missing.push(api);
    return out;
  }
  function saveSettings(ctx, body) {
    C.need(ctx, 'mfg_settings.manage');
    const d = validator(body || {}, { partial: true }).bool('orderApproval').bool('approverMustDiffer').bool('allowWithoutBom').bool('allowDuplicateBomLines')
      .oneOf('stdCostSource', ['average', 'standard']).done();
    return inTransaction(db, () => {
      const before = C.settings();
      const sets = []; const params = []; const changes = {};
      const put = (col, v) => { if (before[col] !== v) { sets.push(`${col} = ?`); params.push(v); changes[col] = { from: before[col], to: v }; } };
      for (const [api, col, role] of SETTING_ACCOUNTS) {
        if (!(api in (body || {}))) continue;
        const v = body[api] == null || body[api] === '' ? null : C.idOf(body[api], api);
        if (v != null) C.checkAccount(v, role, api);
        put(col, v);
      }
      for (const [api, col] of [['orderApproval', 'order_approval'], ['approverMustDiffer', 'approver_must_differ'], ['allowWithoutBom', 'allow_without_bom'], ['allowDuplicateBomLines', 'allow_duplicate_bom_lines']]) {
        if (api in d) put(col, d[api] ? 1 : 0);
      }
      if (body && 'overIssuePct' in body) put('over_issue_pct', C.pct(body.overIssuePct, 'overIssuePct', { max: '1000' }));
      if (body && 'overReceiptPct' in body) put('over_receipt_pct', C.pct(body.overReceiptPct, 'overReceiptPct', { max: '1000' }));
      if ('stdCostSource' in d) put('std_cost_source', d.stdCostSource);
      if (sets.length) {
        db.prepare(`UPDATE mfg_settings SET ${sets.join(', ')}, updated_at = ${C.stamp} WHERE id = 1`).run(...params);
        audit.fromCtx(ctx, { action: 'manufacturing.settings_changed', source: 'manufacturing', entityType: 'mfg_settings', entityId: 1, details: { changes } });
      }
      return getSettings();
    });
  }

  // ── دليل المنتجات الصناعية ──
  const ACC_COLS = [['wipAccountId', 'wip_account_id', 'wip'], ['cogsAccountId', 'cogs_account_id', 'cogs'], ['varianceAccountId', 'variance_account_id', 'variance']];
  function presentProduct(r) {
    const it = C.itemRow(r.item_id);
    const unit = db.prepare('SELECT id, code, name_ar nameAr, name_en nameEn FROM units WHERE id = ?').get(it.base_unit_id);
    const grp = db.prepare('SELECT id, code, name_ar nameAr, name_en nameEn FROM inv_groups WHERE id = ?').get(it.group_id);
    const conv = db.prepare('SELECT u.code, x.factor FROM inv_item_units x JOIN units u ON u.id = x.unit_id WHERE x.item_id = ? AND x.is_active = 1 ORDER BY u.code').all(it.id);
    const invAcc = services.inventory.masters.accountFor(it, 'inventory');
    const bom = db.prepare("SELECT id, version FROM mfg_boms WHERE product_item_id = ? AND status = 'approved' ORDER BY version DESC LIMIT 1").get(it.id);
    return {
      id: r.id, itemId: it.id, code: it.code, nameAr: it.name_ar, nameEn: it.name_en, itemType: it.item_type, mfgRole: r.mfg_role, baseUnit: unit, conversions: conv, group: grp,
      valuationMethod: it.valuation_method, trackBatches: it.track_batches === 1, trackExpiry: it.track_expiry === 1, trackSerials: it.track_serials === 1,
      defaultWarehouseId: r.default_warehouse_id, defaultWarehouse: C.brief('inv_warehouses', r.default_warehouse_id), inventoryAccount: C.accBrief(invAcc),
      wipAccountId: r.wip_account_id, wipAccount: C.accBrief(r.wip_account_id || C.settings().wip_account_id), wipAccountInherited: !r.wip_account_id,
      cogsAccountId: r.cogs_account_id, cogsAccount: C.accBrief(r.cogs_account_id || services.inventory.masters.accountFor(it, 'issue')),
      varianceAccountId: r.variance_account_id, varianceAccount: C.accBrief(r.variance_account_id || C.settings().variance_account_id),
      standardCost: r.standard_cost, recoveryValue: r.recovery_value, notes: r.notes, isActive: r.is_active === 1 && it.is_active === 1, activeBom: bom || null,
    };
  }
  function listProducts(ctx, q = {}) {
    const w = ['1 = 1']; const p = [];
    if (q.role) { w.push('m.mfg_role = ?'); p.push(String(q.role)); }
    if (q.active === '1') w.push('m.is_active = 1 AND i.is_active = 1');
    if (q.active === '0') w.push('(m.is_active = 0 OR i.is_active = 0)');
    if (q.q) { const s = `%${String(q.q).trim().slice(0, 60)}%`; w.push('(i.code LIKE ? OR i.name_ar LIKE ? OR i.name_en LIKE ? OR i.barcode = ?)'); p.push(s, s, s, String(q.q).trim()); }
    const limit = Math.min(Number.parseInt(q.limit, 10) || 200, 2000);
    const rows = db.prepare(`SELECT m.* FROM mfg_products m JOIN inv_items i ON i.id = m.item_id WHERE ${w.join(' AND ')} ORDER BY i.code LIMIT ?`).all(...p, limit);
    return { items: rows.map(presentProduct), total: db.prepare(`SELECT count(*) n FROM mfg_products m JOIN inv_items i ON i.id = m.item_id WHERE ${w.join(' AND ')}`).get(...p).n };
  }
  function lookupProducts(ctx, q = {}) {
    if (q.id) {   // حلّ معرّف محفوظ (معرّف الصنف) إلى عرضه
      const r = C.productRow(C.idOf(q.id, 'id'));
      return { items: r ? [presentProduct(r)].map((x) => ({ id: x.itemId, productId: x.id, code: x.code, nameAr: x.nameAr, nameEn: x.nameEn, isActive: x.isActive, mfgRole: x.mfgRole })) : [], hasMore: false };
    }
    const r = listProducts(ctx, { ...q, active: q.usable === '1' ? '1' : q.active, limit: q.limit || '30' });
    const roles = q.roles ? String(q.roles).split(',') : null;
    return { items: r.items.filter((x) => !roles || roles.includes(x.mfgRole)).map((x) => ({ id: x.itemId, productId: x.id, code: x.code, nameAr: x.nameAr, nameEn: x.nameEn, isActive: x.isActive, mfgRole: x.mfgRole })), hasMore: false };
  }
  const productById = (id) => db.prepare('SELECT * FROM mfg_products WHERE id = ?').get(id);
  function getProduct(ctx, id) { const r = productById(id); if (!r) fail(404, 'NOT_FOUND', 'غير موجود'); return presentProduct(r); }
  function parseProduct(body, { partial }) {
    const d = validator(body || {}, { partial }).id('itemId', { required: !partial }).oneOf('mfgRole', MFG_ROLES, { required: !partial }).id('defaultWarehouseId')
      .id('wipAccountId').id('cogsAccountId').id('varianceAccountId').str('notes', { max: 1000, multiline: true }).done();
    for (const k of ['standardCost', 'recoveryValue']) if (body && k in body) d[k] = C.dec(body[k], 'unit_cost', k, { allowNull: true });
    return d;
  }
  function checkProduct(ctx, d) {
    if (d.defaultWarehouseId != null) C.warehouse(ctx, d.defaultWarehouseId, 'defaultWarehouseId');
    for (const [api, , role] of ACC_COLS) if (d[api] != null) C.checkAccount(d[api], role, api);
  }
  function createProduct(ctx, body) {
    C.need(ctx, 'mfg_products.create');
    const d = parseProduct(body, { partial: false });
    return inTransaction(db, () => {
      const it = C.usableItem(d.itemId);
      if (C.productRow(it.id)) fail(409, 'PRODUCT_EXISTS', 'الصنف معرّف بالفعل في دليل المنتجات الصناعية', { item: it.code });
      checkProduct(ctx, d);
      const id = Number(db.prepare(`INSERT INTO mfg_products (item_id, mfg_role, default_warehouse_id, wip_account_id, cogs_account_id, variance_account_id, standard_cost, recovery_value, notes, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(it.id, d.mfgRole, d.defaultWarehouseId ?? null, d.wipAccountId ?? null, d.cogsAccountId ?? null, d.varianceAccountId ?? null,
        d.standardCost ?? null, d.recoveryValue ?? null, d.notes ?? null, ctx.user.id).lastInsertRowid);
      audit.fromCtx(ctx, { action: 'manufacturing.product_created', source: 'manufacturing', entityType: 'mfg_product', entityId: id, details: { item: it.code, role: d.mfgRole } });
      return getProduct(ctx, id);
    });
  }
  function updateProduct(ctx, id, body) {
    C.need(ctx, 'mfg_products.update');
    const d = parseProduct(body, { partial: true });
    return inTransaction(db, () => {
      const r = productById(id);
      if (!r) fail(404, 'NOT_FOUND', 'غير موجود');
      if (d.itemId != null && d.itemId !== r.item_id) fail(409, 'ITEM_LOCKED', 'الصنف المرتبط لا يتغير؛ عطّل الربط وأنشئ ربطًا جديدًا');
      checkProduct(ctx, d);
      // حساب WIP لا يتغير لمنتج له أوامر مفتوحة (لقطة الأمر تحمل حسابه، والتغيير يربك المطابقة)
      if ('wipAccountId' in d && d.wipAccountId !== r.wip_account_id && db.prepare("SELECT 1 FROM mfg_orders WHERE product_item_id = ? AND status IN ('approved', 'planned', 'in_progress', 'partial', 'completed') LIMIT 1").get(r.item_id)) {
        fail(409, 'PRODUCT_HAS_OPEN_ORDERS', 'للمنتج أوامر إنتاج مفتوحة؛ أغلقها قبل تغيير حساب الإنتاج تحت التشغيل');
      }
      const map = { mfgRole: 'mfg_role', defaultWarehouseId: 'default_warehouse_id', wipAccountId: 'wip_account_id', cogsAccountId: 'cogs_account_id', varianceAccountId: 'variance_account_id',
        standardCost: 'standard_cost', recoveryValue: 'recovery_value', notes: 'notes' };
      const sets = []; const params = []; const changes = {};
      for (const [k, col] of Object.entries(map)) if (k in d && d[k] !== r[col]) { sets.push(`${col} = ?`); params.push(d[k] ?? null); changes[k] = { from: r[col], to: d[k] ?? null }; }
      if (sets.length) {
        db.prepare(`UPDATE mfg_products SET ${sets.join(', ')}, updated_at = ${C.stamp} WHERE id = ?`).run(...params, id);
        audit.fromCtx(ctx, { action: 'manufacturing.product_updated', source: 'manufacturing', entityType: 'mfg_product', entityId: id, details: { item: C.itemRow(r.item_id).code, changes } });
      }
      return getProduct(ctx, id);
    });
  }
  function setProductActive(ctx, id, active) {
    C.need(ctx, 'mfg_products.disable');
    return inTransaction(db, () => {
      const r = productById(id);
      if (!r) fail(404, 'NOT_FOUND', 'غير موجود');
      db.prepare(`UPDATE mfg_products SET is_active = ?, updated_at = ${C.stamp} WHERE id = ?`).run(active ? 1 : 0, id);
      audit.fromCtx(ctx, { action: active ? 'manufacturing.product_activated' : 'manufacturing.product_deactivated', source: 'manufacturing', entityType: 'mfg_product', entityId: id, details: { item: C.itemRow(r.item_id).code } });
      return getProduct(ctx, id);
    });
  }

  // ── مراكز الإنتاج ──
  const workCenters = createMasterService(services, {
    entity: 'mfg_work_center', table: 'mfg_work_centers', source: 'manufacturing', titleKey: 'nav.mfgWorkCenters', scope: { api: 'branchId', col: 'branch_id', nullable: false },
    columns: [['code', 'code'], ['nameAr', 'name_ar'], ['nameEn', 'name_en'], ['branchId', 'branch_id'], ['costCenterId', 'cost_center_id'], ['laborRate', 'labor_rate'], ['machineRate', 'machine_rate'],
      ['overheadBasis', 'overhead_basis'], ['overheadRate', 'overhead_rate'], ['capacityHours', 'capacity_hours'], ['operationUnit', 'operation_unit'], ['description', 'description']],
    validate(body, { partial }) {
      const d = validator(body, { partial }).str('code', { required: true, upper: true, pattern: CODE_RE, max: 30 }).str('nameAr', { required: true, max: 120 }).str('nameEn', { required: true, max: 120 })
        .id('branchId', { required: true }).id('costCenterId').oneOf('overheadBasis', OH_BASES).oneOf('operationUnit', OP_UNITS).str('description', { max: 500, multiline: true }).done();
      for (const k of ['laborRate', 'machineRate', 'overheadRate']) if (body && k in body) d[k] = C.dec(body[k] === '' || body[k] == null ? '0' : body[k], 'unit_cost', k);
      if (body && 'capacityHours' in body) d.capacityHours = C.dec(body.capacityHours, 'quantity', 'capacityHours', { allowNull: true });
      return d;
    },
    beforeSave(ctx, d, before) {
      if (d.costCenterId != null) services.costCenters.assertUsable(d.costCenterId, ctx);
      const basis = d.overheadBasis ?? (before ? before.overhead_basis : 'none');
      const rate = d.overheadRate ?? (before ? before.overhead_rate : '0');
      if (basis === 'none' && !D.isZero(rate)) throw field('overheadRate', 'NOT_APPLICABLE');
      if (basis === 'labor_cost_pct' && D.gt(rate, '1000')) throw field('overheadRate', 'OUT_OF_RANGE');
      if (before && 'branchId' in d && d.branchId !== before.branch_id && db.prepare('SELECT 1 FROM mfg_time_entries WHERE work_center_id = ? LIMIT 1').get(before.id)) fail(409, 'IN_USE', 'لا يتغير فرع مركز مستخدم');
    },
    toApi: (r) => ({ id: r.id, code: r.code, nameAr: r.name_ar, nameEn: r.name_en, branchId: r.branch_id, branch: C.brief('branches', r.branch_id), costCenterId: r.cost_center_id,
      costCenter: C.brief('cost_centers', r.cost_center_id), laborRate: r.labor_rate, machineRate: r.machine_rate, overheadBasis: r.overhead_basis, overheadRate: r.overhead_rate,
      capacityHours: r.capacity_hours, operationUnit: r.operation_unit, description: r.description, isActive: r.is_active === 1 }),
    lookupExtra: (r) => ({ branchId: r.branch_id, laborRate: r.labor_rate, machineRate: r.machine_rate, overheadBasis: r.overhead_basis }),
    exportColumns: [
      { label: 'mfg.col.code', value: (r) => r.code }, { label: 'common.nameAr', value: (r) => r.nameAr }, { label: 'common.nameEn', value: (r) => r.nameEn },
      { label: 'mfg.col.branch', value: (r) => (r.branch ? r.branch.code : '') }, { label: 'mfg.col.costCenter', value: (r) => (r.costCenter ? r.costCenter.code : '') },
      { label: 'mfg.col.laborRate', value: (r) => r.laborRate }, { label: 'mfg.col.machineRate', value: (r) => r.machineRate },
      { label: 'mfg.col.overheadBasis', value: (r, t) => t('mfg.basis.' + r.overheadBasis) }, { label: 'mfg.col.overheadRate', value: (r) => r.overheadRate },
      { label: 'common.status', value: (r, t) => t(r.isActive ? 'common.active' : 'common.inactive') },
    ],
  });

  // ── مراحل الإنتاج ──
  const stages = createMasterService(services, {
    entity: 'mfg_stage', table: 'mfg_stages', source: 'manufacturing', titleKey: 'nav.mfgStages', orderBy: 'sort_order, code',
    columns: [['code', 'code'], ['nameAr', 'name_ar'], ['nameEn', 'name_en'], ['workCenterId', 'work_center_id'], ['sortOrder', 'sort_order'], ['stdLaborHours', 'std_labor_hours'],
      ['stdMachineHours', 'std_machine_hours'], ['description', 'description']],
    validate(body, { partial }) {
      const d = validator(body, { partial }).str('code', { required: true, upper: true, pattern: CODE_RE, max: 30 }).str('nameAr', { required: true, max: 120 }).str('nameEn', { required: true, max: 120 })
        .id('workCenterId', { required: true }).int('sortOrder', { min: 0, max: 9999 }).str('description', { max: 500, multiline: true }).done();
      for (const k of ['stdLaborHours', 'stdMachineHours']) if (body && k in body) d[k] = C.dec(body[k] === '' || body[k] == null ? '0' : body[k], 'quantity', k);
      return d;
    },
    beforeSave(ctx, d) {
      if (d.workCenterId != null) { const w = C.wcRow(d.workCenterId); if (!w) throw field('workCenterId', 'NOT_FOUND'); if (w.is_active !== 1) fail(409, 'WORK_CENTER_INACTIVE', 'مركز الإنتاج موقوف'); }
    },
    toApi: (r) => ({ id: r.id, code: r.code, nameAr: r.name_ar, nameEn: r.name_en, workCenterId: r.work_center_id, workCenter: C.brief('mfg_work_centers', r.work_center_id), sortOrder: r.sort_order,
      stdLaborHours: r.std_labor_hours, stdMachineHours: r.std_machine_hours, description: r.description, isActive: r.is_active === 1 }),
    lookupExtra: (r) => ({ workCenterId: r.work_center_id, sortOrder: r.sort_order }),
    exportColumns: [
      { label: 'mfg.col.code', value: (r) => r.code }, { label: 'common.nameAr', value: (r) => r.nameAr }, { label: 'common.nameEn', value: (r) => r.nameEn },
      { label: 'mfg.col.workCenter', value: (r) => (r.workCenter ? r.workCenter.code : '') }, { label: 'mfg.col.sortOrder', value: (r) => String(r.sortOrder) },
      { label: 'mfg.col.stdLaborHours', value: (r) => r.stdLaborHours }, { label: 'mfg.col.stdMachineHours', value: (r) => r.stdMachineHours },
      { label: 'common.status', value: (r, t) => t(r.isActive ? 'common.active' : 'common.inactive') },
    ],
  });

  return { getSettings, saveSettings, listProducts, lookupProducts, getProduct, createProduct, updateProduct, setProductActive, workCenters, stages, MFG_ROLES, OH_BASES, OP_UNITS };
}

module.exports = { createMasters, MFG_ROLES, OH_BASES };
