'use strict';
/* بيانات اختبارية مشتركة لاختبارات المرحلة 9 (الأصول الثابتة). ليست بيانات حقيقية. */
const crypto = require('node:crypto');
const { ok } = require('./ledger-helpers');
const { seedTrs } = require('./trs-helpers');

const key = () => 'fa-' + crypto.randomUUID();
const F = '/api/fixed-assets';

/**
 * فوق بيانات الخزينة: حسابات الأصول (آلات، سيارات، أراضٍ، أجهزة، مجمعات الإهلاك، تحت التنفيذ، مجمع الانخفاض، وسيط الفروع،
 * مدينو بيع الأصول)، مصروف الإهلاك وخسائر الانخفاض وأرباح/خسائر الاستبعاد ومصروف الصيانة، والإعدادات، وأربعة تصنيفات،
 * وإدارة وموقعان.
 */
async function seedFa(s) {
  const seed = await seedTrs(s);
  const a = s.admin;
  const acc = (b) => a.post('/api/accounts', b).then(ok);
  const g = seed.groups;
  const FA = {
    machinery: await acc({ code: '1501', nameAr: 'آلات ومعدات', nameEn: 'Machinery', parentId: g.assets.id }),
    machAccum: await acc({ code: '1502', nameAr: 'مجمع إهلاك الآلات', nameEn: 'Accumulated depreciation - machinery', parentId: g.assets.id }),
    vehicles: await acc({ code: '1503', nameAr: 'سيارات', nameEn: 'Vehicles', parentId: g.assets.id }),
    vehAccum: await acc({ code: '1504', nameAr: 'مجمع إهلاك السيارات', nameEn: 'Accumulated depreciation - vehicles', parentId: g.assets.id }),
    land: await acc({ code: '1505', nameAr: 'أراضٍ', nameEn: 'Land', parentId: g.assets.id }),
    computers: await acc({ code: '1506', nameAr: 'أجهزة كمبيوتر', nameEn: 'Computers', parentId: g.assets.id }),
    compAccum: await acc({ code: '1507', nameAr: 'مجمع إهلاك الأجهزة', nameEn: 'Accumulated depreciation - computers', parentId: g.assets.id }),
    accumImp: await acc({ code: '1508', nameAr: 'مجمع انخفاض القيمة', nameEn: 'Accumulated impairment', parentId: g.assets.id }),
    cip: await acc({ code: '1510', nameAr: 'مشروعات تحت التنفيذ', nameEn: 'Construction in progress', parentId: g.assets.id }),
    interbranch: await acc({ code: '1590', nameAr: 'جاري الفروع', nameEn: 'Inter-branch', parentId: g.assets.id }),
    saleReceivable: await acc({ code: '1595', nameAr: 'مدينو بيع أصول', nameEn: 'Asset sale receivable', parentId: g.assets.id }),
    depExpense: await acc({ code: '6601', nameAr: 'مصروف الإهلاك', nameEn: 'Depreciation expense', parentId: g.expenses.id }),
    impLoss: await acc({ code: '6602', nameAr: 'خسائر انخفاض القيمة', nameEn: 'Impairment losses', parentId: g.expenses.id }),
    maintenance: await acc({ code: '6603', nameAr: 'صيانة وإصلاح', nameEn: 'Repairs and maintenance', parentId: g.expenses.id }),
    disposal: await acc({ code: '4401', nameAr: 'أرباح/خسائر بيع الأصول', nameEn: 'Gain/loss on disposal of assets', parentId: g.revenue.id }),
  };
  ok(await a.put(`${F}/settings`, { accounts: { cipAccountId: FA.cip.id, interbranchAccountId: FA.interbranch.id, disposalClearingAccountId: FA.saleReceivable.id } }));
  const cat = (b) => a.post(`${F}/categories`, b).then(ok);
  const common = { impairmentLossAccountId: FA.impLoss.id, accumImpairmentAccountId: FA.accumImp.id, disposalAccountId: FA.disposal.id, expenseAccountId: FA.depExpense.id };
  const CAT = {
    mach: await cat({ code: 'MACH', nameAr: 'آلات ومعدات', nameEn: 'Machinery', method: 'straight_line', usefulLifeMonths: 60, assetAccountId: FA.machinery.id, accumAccountId: FA.machAccum.id, ...common }),
    veh: await cat({ code: 'VEH', nameAr: 'سيارات', nameEn: 'Vehicles', method: 'reducing_balance', usefulLifeMonths: 48, rate: '40', assetAccountId: FA.vehicles.id, accumAccountId: FA.vehAccum.id, ...common }),
    land: await cat({ code: 'LAND', nameAr: 'أراضٍ', nameEn: 'Land', method: 'none', assetAccountId: FA.land.id, disposalAccountId: FA.disposal.id }),
    comp: await cat({ code: 'COMP', nameAr: 'أجهزة كمبيوتر', nameEn: 'Computers', method: 'straight_line', usefulLifeMonths: 36, salvagePct: '10', assetAccountId: FA.computers.id, accumAccountId: FA.compAccum.id, ...common }),
  };
  const loc = (b) => a.post(`${F}/locations`, b).then(ok);
  const L = {
    admin: await loc({ kind: 'department', code: 'ADM', nameAr: 'الإدارة', nameEn: 'Administration' }),
    plant: await loc({ kind: 'location', code: 'PLANT', nameAr: 'المصنع', nameEn: 'Plant' }),
    office: await loc({ kind: 'location', code: 'OFFICE', nameAr: 'المكتب', nameEn: 'Office' }),
  };
  return { ...seed, FA, CAT, L };
}
/** أصل جديد (مسودة السجل). */
const newAsset = (s, seed, body = {}, client = s.admin) => client.post(`${F}/assets`, { nameAr: 'أصل', nameEn: 'Asset', categoryId: seed.CAT.mach.id, branchId: seed.hq.id, costCenterId: seed.cc1.id, locationId: seed.L.plant.id, ...body }).then(ok);
/** مستند ثم ترحيل؛ يعيد المستند المرحّل. */
async function postDoc(s, seg, body, { client = s.admin, extra = {} } = {}) {
  const d = ok(await client.post(`${F}/${seg}`, body));
  return ok(await client.post(`${F}/${seg}/${d.id}/post`, { idempotencyKey: key(), ...extra })).document;
}
/** أصل مقتنى جاهز للاستخدام. */
async function acquired(s, seed, { code, cost = '12000', date = '2026-01-01', ready = date, category = 'mach', branch = seed.hq, salvage, life, counter = seed.A.opening.id, extra = {} } = {}) {
  const a = await newAsset(s, seed, { code, categoryId: seed.CAT[category].id, branchId: branch.id, purchaseDate: date, ...(salvage ? { salvage } : {}), ...(life ? { usefulLifeMonths: life } : {}), ...extra });
  await postDoc(s, 'acquisitions', { assetId: a.id, docDate: date, readyDate: ready, amount: cost, counterAccountId: counter });
  return ok(await s.admin.get(`${F}/assets/${a.id}`));
}
const runDep = (s, period, body = {}, client = s.admin) => client.post(`${F}/depreciation/runs`, { period, idempotencyKey: key(), ...body });
module.exports = { seedFa, newAsset, postDoc, acquired, runDep, key, F };
