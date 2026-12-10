'use strict';
/* بيانات اختبارية مشتركة لاختبارات المرحلة 11 (التصنيع). ليست بيانات حقيقية. */
const crypto = require('node:crypto');
const { ok } = require('./ledger-helpers');
const { seedSal } = require('./sal-helpers');
const { postNewDoc } = require('./inv-helpers');

const key = () => 'mfg-' + crypto.randomUUID();
const B = '/api/manufacturing';

/**
 * فوق بيانات المبيعات والمشتريات والمخزون (سكر 1000 كجم بتكلفة 10، زجاجات 500 بتكلفة 2 في HQ-RAW):
 * حسابات التصنيع (WIP، عمالة محملة، تكاليف محملة، مصروف كهرباء، مستحقات، هالك غير طبيعي، فروق تكلفة)، الإعدادات،
 * مراكز إنتاج (خلط بمعدل تحميل معياري على ساعات العمل، تعبئة بلا معدل — توزيع فعلي)، مرحلتان، وأصناف صناعية:
 *   شراب SYRUP (نصف مصنع، كجم) = سكر 1 كجم لكل 1 كجم + هالك 2٪، مرحلة الخلط.
 *   عصير JUICE (تام، قطعة) لكل 10 قطع = 5 كجم شراب + 10 زجاجات؛ عمليات: خلط 2 ساعة عمل + 1 ساعة آلة، تعبئة 1 ساعة؛ هالك طبيعي 5٪؛
 *   ناتج ثانوي PULP (لب، كجم) 1 كجم لكل 10 بقيمة استرداد 1.5.
 */
async function seedMfg(s, { settings = {}, approvals = false } = {}) {
  const seed = await seedSal(s);
  const a = s.admin;
  const acc = (b) => a.post('/api/accounts', b).then(ok);
  const MA = {
    wip: await acc({ code: '1210', nameAr: 'إنتاج تحت التشغيل', nameEn: 'Work in process', parentId: seed.groups.assets.id }),
    labor: await acc({ code: '2120', nameAr: 'عمالة صناعية محملة', nameEn: 'Applied direct labor', parentId: seed.groups.liab.id }),
    applied: await acc({ code: '5210', nameAr: 'تكاليف صناعية محملة', nameEn: 'Applied overhead', parentId: seed.groups.cogs.id }),
    power: await acc({ code: '5220', nameAr: 'كهرباء المصنع', nameEn: 'Factory power', parentId: seed.groups.cogs.id }),
    accrued: await acc({ code: '2130', nameAr: 'مصروفات مستحقة', nameEn: 'Accrued expenses', parentId: seed.groups.liab.id }),
    abnormal: await acc({ code: '6210', nameAr: 'خسائر هالك غير طبيعي', nameEn: 'Abnormal spoilage loss', parentId: seed.groups.expenses.id }),
    variance: await acc({ code: '5230', nameAr: 'فروق تكلفة الإنتاج', nameEn: 'Production cost variance', parentId: seed.groups.cogs.id }),
  };
  ok(await a.put(`${B}/settings`, { wipAccountId: MA.wip.id, laborAppliedAccountId: MA.labor.id, overheadAppliedAccountId: MA.applied.id, overheadExpenseAccountId: MA.power.id,
    overheadCounterAccountId: MA.accrued.id, abnormalScrapAccountId: MA.abnormal.id, varianceAccountId: MA.variance.id, orderApproval: approvals, ...settings }));
  const typeId = s.app.db.prepare('SELECT id FROM cost_center_types ORDER BY id LIMIT 1').get().id;
  const ccF = ok(await a.post('/api/cost-centers', { code: 'CC-FAC', nameAr: 'المصنع', nameEn: 'Factory', typeId }));
  const WC = {
    mix: ok(await a.post(`${B}/work-centers`, { code: 'WC-MIX', nameAr: 'مركز الخلط', nameEn: 'Mixing', branchId: seed.hq.id, costCenterId: ccF.id, laborRate: '50', machineRate: '30', overheadBasis: 'labor_hours', overheadRate: '20' })),
    fill: ok(await a.post(`${B}/work-centers`, { code: 'WC-FILL', nameAr: 'مركز التعبئة', nameEn: 'Filling', branchId: seed.hq.id, costCenterId: ccF.id, laborRate: '40', machineRate: '0', overheadBasis: 'none', overheadRate: '0' })),
  };
  const ST = {
    mix: ok(await a.post(`${B}/stages`, { code: 'MIX', nameAr: 'الخلط', nameEn: 'Mixing', workCenterId: WC.mix.id, sortOrder: 10 })),
    fill: ok(await a.post(`${B}/stages`, { code: 'FILL', nameAr: 'التعبئة', nameEn: 'Filling', workCenterId: WC.fill.id, sortOrder: 20 })),
  };
  const item = (b) => a.post('/api/inventory/items', b).then(ok);
  const grp = ok(await a.post('/api/inventory/groups', { code: 'FG', nameAr: 'منتجات', nameEn: 'Products', defaultItemType: 'finished_good' }));
  const I = {
    syrup: await item({ code: 'SYRUP', nameAr: 'شراب', nameEn: 'Syrup', groupId: grp.id, baseUnitId: seed.U.KG, itemType: 'semi_finished' }),
    juice: await item({ code: 'JUICE', nameAr: 'عصير', nameEn: 'Juice', groupId: grp.id, baseUnitId: seed.U.PCS, itemType: 'finished_good' }),
    pulp: await item({ code: 'PULP', nameAr: 'لب', nameEn: 'Pulp', groupId: grp.id, baseUnitId: seed.U.KG, itemType: 'other' }),
  };
  const prod = (b) => a.post(`${B}/products`, b).then(ok);
  const P = {
    syrup: await prod({ itemId: I.syrup.id, mfgRole: 'semi_finished', defaultWarehouseId: seed.W.raw.id }),
    juice: await prod({ itemId: I.juice.id, mfgRole: 'finished', defaultWarehouseId: seed.W.fg.id }),
    pulp: await prod({ itemId: I.pulp.id, mfgRole: 'by_product', defaultWarehouseId: seed.W.fg.id, recoveryValue: '1.5' }),
    sugar: await prod({ itemId: seed.I.sugar.id, mfgRole: 'raw_material' }),
    bottle: await prod({ itemId: seed.I.bottle.id, mfgRole: 'packaging' }),
  };
  const bom = async (body) => { const b = ok(await a.post(`${B}/boms`, body)); return ok(await a.post(`${B}/boms/${b.id}/approve`, {})); };
  const BM = {
    syrup: await bom({ productItemId: I.syrup.id, validFrom: '2026-01-01', outputQty: '1', lines: [{ itemId: seed.I.sugar.id, qty: '1', scrapPct: '2', stageId: ST.mix.id }],
      operations: [{ seq: 10, stageId: ST.mix.id, laborHours: '0.1', machineHours: '0' }] }),
    juice: await bom({ productItemId: I.juice.id, validFrom: '2026-01-01', outputQty: '10', normalSpoilagePct: '5',
      lines: [{ itemId: I.syrup.id, qty: '5', stageId: ST.mix.id }, { itemId: seed.I.bottle.id, qty: '10', stageId: ST.fill.id }],
      outputs: [{ itemId: I.pulp.id, kind: 'by_product', qty: '1' }],
      operations: [{ seq: 10, stageId: ST.mix.id, laborHours: '2', machineHours: '1' }, { seq: 20, stageId: ST.fill.id, laborHours: '1', machineHours: '0' }] }),
  };
  return { ...seed, MA, ccF, WC, ST, I: { ...seed.I, ...I }, P, BM };
}

/** أمر إنتاج معتمد (الاعتماد التلقائي حسب الإعداد، أو صريح). */
async function approvedOrder(s, seed, body = {}, client = s.admin) {
  const o = ok(await client.post(`${B}/orders`, { branchId: seed.hq.id, productItemId: seed.I.juice.id, qtyRequired: '100', orderDate: '2026-11-01', sourceWarehouseId: seed.W.raw.id,
    outputWarehouseId: seed.W.fg.id, costCenterId: seed.ccF.id, ...body }));
  if (o.status === 'draft') return ok(await client.post(`${B}/orders/${o.id}/approve`, {}));
  return o;
}
async function postMaterial(s, body, client = s.admin) {
  const d = ok(await client.post(`${B}/materials`, body));
  return ok(await client.post(`${B}/materials/${d.id}/post`, { idempotencyKey: key() }));
}
const gl = (s, accountId, branchId) => {
  const r = s.app.db.prepare(`SELECT dec_sum(debit) d, dec_sum(credit) c FROM gl_entries WHERE account_id = ? AND source_type <> 'carry_forward'${branchId ? ' AND branch_id = ?' : ''}`).get(accountId, ...(branchId ? [branchId] : []));
  return s.app.services.decimal.canonical(s.app.services.decimal.sub(r.d || '0', r.c || '0'));
};
const pool = (s, itemId, whId, batchId = 0) => s.app.db.prepare('SELECT qty, value FROM inv_pools WHERE item_id = ? AND warehouse_id = ? AND batch_key = ?').get(itemId, whId, batchId) || { qty: '0', value: '0' };
const wip = (s, orderId) => s.app.services.manufacturing.common.wipBalance(orderId);

module.exports = { seedMfg, approvedOrder, postMaterial, gl, pool, wip, key, B, postNewDoc };
