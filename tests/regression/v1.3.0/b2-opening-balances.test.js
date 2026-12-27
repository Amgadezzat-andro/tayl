'use strict';
/*
 * v1.3.0 — B2: إجراء الأرصدة الافتتاحية لشركة جديدة على قاعدة بيانات جديدة (docs/OPENING_BALANCES_PROCEDURE.md).
 * يبدأ من تأسيس عارٍ (بلا سلسلة بيانات الاختبار): سنة مالية، فرعان، عملة أجنبية، مراكز تكلفة، دليل حسابات وربط محاسبي،
 * ثم الأرصدة الافتتاحية بالمسارات القائمة فقط — كل رصيد فرعي مقابل حساب «أرصدة افتتاحية» (حقوق ملكية، ليس حساب مراقبة):
 *   الخزائن/البنوك ← سند قبض افتتاحي | العملاء ← فاتورة مبيعات افتتاحية | الموردون ← فاتورة مورد افتتاحية |
 *   المخزون ← مستند رصيد أول المدة | الأصول ← مستند اقتناء بمجمع إهلاك افتتاحي | الباقي ← القيد الافتتاحي (لكل فرع).
 * التحقق: ميزان المراجعة متزن، سلامة الأستاذ (ومنها مطابقة حسابات المراقبة بالقيمة وبالعملة الأصلية)، مطابقة العملاء
 * والموردين، فحص المخزون، أعمار الديون بتواريخ الاستحقاق الأصلية، سجل الأصول، وحساب الأرصدة الافتتاحية = صفر لكل فرع.
 * ثم عملية عادية لكل مجال والسلامة باقية. والفجوات الموثقة (انظر نهاية الملف) مختبرة كما هي.
 * «اليوم» = 2026-01-31 (شهر بدء التشغيل) — ساعة ثابتة من إعداد الاختبار، لا من ساعة الجهاز.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startReady } = require('../../helpers');
const { ok } = require('../../ledger-helpers');

const GO_LIVE = '2026-01-01';
const TODAY = '2026-01-31';
const SB = '/api/sales'; const PB = '/api/purchasing'; const CB = '/api/cash-bank'; const FB = '/api/fixed-assets';
const key = () => 'b2-' + crypto.randomUUID();
const E = (r) => (r.body && r.body.error ? `${r.body.error.code}${r.body.error.details && r.body.error.details.fields ? ' ' + JSON.stringify(r.body.error.details.fields) : ''}` : `HTTP ${r.status}`);

test('B2 — الأرصدة الافتتاحية لشركة جديدة: كل المجالات، المطابقات، ثم عملية عادية لكل مجال', async (t) => {
  const s = await startReady({ config: { fixedToday: TODAY } }); t.after(s.stop);
  const a = s.admin; const D = s.app.services.decimal;
  const sound = (label) => { const r = s.app.services.ledger.integrity(); assert.equal(r.ok, true, `${label}: ${JSON.stringify(r.problems.slice(0, 5))}`); };
  const glBal = (accountId, branchId) => {
    const r = s.app.db.prepare(`SELECT dec_sum(debit) d, dec_sum(credit) c FROM gl_entries WHERE account_id = ? AND source_type <> 'carry_forward'${branchId ? ' AND branch_id = ?' : ''}`).get(accountId, ...(branchId ? [branchId] : []));
    return D.canonical(D.sub(r.d || '0', r.c || '0'));
  };

  // ── الخطوة 1: البيانات الأساسية — سنة مالية، فرعان، عملة أجنبية وسعرها، مراكز تكلفة ──
  ok(await a.post('/api/fiscal-years', { code: 'FY2026', nameAr: 'سنة 2026', nameEn: 'FY 2026', startDate: GO_LIVE, endDate: '2026-12-31', periodType: 'monthly' }));
  const branches = ok(await a.get('/api/branches'));
  const hq = (Array.isArray(branches) ? branches : branches.items).find((b) => b.code === 'HQ');
  const alx = ok(await a.post('/api/branches', { code: 'ALX', nameAr: 'فرع الإسكندرية', nameEn: 'Alexandria' }));
  const egp = (await a.get('/api/currencies')).body.items.find((c) => c.isBase);
  const usd = ok(await a.post('/api/currencies', { code: 'USD', nameAr: 'دولار', nameEn: 'US dollar', displayDecimals: 2 }));
  ok(await a.post(`/api/currencies/${usd.id}/rates`, { rateType: 'average', effectiveDate: GO_LIVE, rate: '50' }));
  const ccType = s.app.db.prepare('SELECT id FROM cost_center_types ORDER BY id LIMIT 1').get().id;
  const CC = {
    admin: ok(await a.post('/api/cost-centers', { code: 'CC-ADM', nameAr: 'الإدارة', nameEn: 'Administration', typeId: ccType })),
    prod: ok(await a.post('/api/cost-centers', { code: 'CC-PRD', nameAr: 'الإنتاج', nameEn: 'Production', typeId: ccType })),
  };

  // ── الخطوة 2: دليل الحسابات، وحساب «أرصدة افتتاحية» (حقوق ملكية) هو الحساب المقابل لكل الأرصدة الفرعية ──
  const acc = (b) => a.post('/api/accounts', b).then(ok);
  const g = {
    assets: await acc({ code: '1', nameAr: 'الأصول', nameEn: 'Assets', classCode: 'asset', isGroup: true }),
    liab: await acc({ code: '2', nameAr: 'الالتزامات', nameEn: 'Liabilities', classCode: 'liability', isGroup: true }),
    equity: await acc({ code: '3', nameAr: 'حقوق الملكية', nameEn: 'Equity', classCode: 'equity', isGroup: true }),
    revenue: await acc({ code: '4', nameAr: 'الإيرادات', nameEn: 'Revenue', classCode: 'revenue', isGroup: true }),
    cogs: await acc({ code: '5', nameAr: 'تكلفة المبيعات', nameEn: 'COGS', classCode: 'cogs', isGroup: true }),
    exp: await acc({ code: '6', nameAr: 'المصروفات', nameEn: 'Expenses', classCode: 'expense', isGroup: true }),
  };
  const types = Object.fromEntries(s.app.db.prepare('SELECT code, id FROM account_types').all().map((r) => [r.code, r.id]));
  const A = {
    cashHq: await acc({ code: '1101', nameAr: 'خزينة الرئيسي', nameEn: 'HQ cash', parentId: g.assets.id }),
    bankUsd: await acc({ code: '1102', nameAr: 'بنك دولار', nameEn: 'USD bank', parentId: g.assets.id }),
    cashAlx: await acc({ code: '1103', nameAr: 'خزينة الإسكندرية', nameEn: 'Alexandria cash', parentId: g.assets.id }),
    ar: await acc({ code: '1110', nameAr: 'العملاء', nameEn: 'Customers', parentId: g.assets.id }),
    inventory: await acc({ code: '1201', nameAr: 'المخزون', nameEn: 'Inventory', parentId: g.assets.id }),
    transit: await acc({ code: '1202', nameAr: 'مخزون بالطريق', nameEn: 'Goods in transit', parentId: g.assets.id }),
    gdni: await acc({ code: '1205', nameAr: 'بضاعة مسلّمة غير مفوترة', nameEn: 'GDNI', parentId: g.assets.id }),
    advance: await acc({ code: '1301', nameAr: 'دفعات مقدمة للموردين', nameEn: 'Supplier advances', parentId: g.assets.id }),
    prepaid: await acc({ code: '1350', nameAr: 'مصروفات مدفوعة مقدمًا', nameEn: 'Prepaid expenses', parentId: g.assets.id }),
    chequesIn: await acc({ code: '1310', nameAr: 'شيكات تحت التحصيل', nameEn: 'Cheques under collection', parentId: g.assets.id }),
    trsTransit: await acc({ code: '1320', nameAr: 'تحويلات بالطريق', nameEn: 'Transfers in transit', parentId: g.assets.id }),
    machinery: await acc({ code: '1501', nameAr: 'آلات ومعدات', nameEn: 'Machinery', parentId: g.assets.id }),
    machAccum: await acc({ code: '1502', nameAr: 'مجمع إهلاك الآلات', nameEn: 'Accumulated depreciation', parentId: g.assets.id }),
    cip: await acc({ code: '1510', nameAr: 'مشروعات تحت التنفيذ', nameEn: 'CIP', parentId: g.assets.id }),
    interbranch: await acc({ code: '1590', nameAr: 'جاري الفروع', nameEn: 'Inter-branch', parentId: g.assets.id }),
    faSale: await acc({ code: '1595', nameAr: 'مدينو بيع أصول', nameEn: 'Asset sale receivable', parentId: g.assets.id }),
    ap: await acc({ code: '2101', nameAr: 'الموردون', nameEn: 'Suppliers', parentId: g.liab.id }),
    grni: await acc({ code: '2102', nameAr: 'مشتريات مستلمة غير مفوترة', nameEn: 'GRNI', parentId: g.liab.id }),
    chequesOut: await acc({ code: '2110', nameAr: 'شيكات صادرة', nameEn: 'Cheques payable', parentId: g.liab.id }),
    unallocated: await acc({ code: '2120', nameAr: 'مقبوضات غير مخصصة', nameEn: 'Unallocated receipts', parentId: g.liab.id }),
    loan: await acc({ code: '2201', nameAr: 'قرض بنكي', nameEn: 'Bank loan', parentId: g.liab.id }),
    capital: await acc({ code: '3101', nameAr: 'رأس المال', nameEn: 'Capital', parentId: g.equity.id, typeId: types.CAPITAL }),
    retained: await acc({ code: '3201', nameAr: 'أرباح محتجزة', nameEn: 'Retained earnings', parentId: g.equity.id, typeId: types.RETAINED }),
    opening: await acc({ code: '3901', nameAr: 'أرصدة افتتاحية', nameEn: 'Opening balances', parentId: g.equity.id }),
    sales: await acc({ code: '4101', nameAr: 'المبيعات', nameEn: 'Sales', parentId: g.revenue.id }),
    salesReturns: await acc({ code: '4103', nameAr: 'مردودات المبيعات', nameEn: 'Sales returns', parentId: g.revenue.id }),
    discAllowed: await acc({ code: '4104', nameAr: 'خصم مسموح به', nameEn: 'Discount allowed', parentId: g.revenue.id }),
    fxGain: await acc({ code: '4201', nameAr: 'أرباح فروق عملة', nameEn: 'FX gains', parentId: g.revenue.id }),
    discReceived: await acc({ code: '4202', nameAr: 'خصم مكتسب', nameEn: 'Discounts received', parentId: g.revenue.id }),
    disposal: await acc({ code: '4401', nameAr: 'أرباح/خسائر بيع أصول', nameEn: 'Disposal gain/loss', parentId: g.revenue.id }),
    cogs: await acc({ code: '5101', nameAr: 'تكلفة البضاعة', nameEn: 'Cost of goods', parentId: g.cogs.id }),
    priceVar: await acc({ code: '5102', nameAr: 'فروق أسعار المشتريات', nameEn: 'Purchase price variance', parentId: g.cogs.id }),
    rent: await acc({ code: '6101', nameAr: 'إيجار', nameEn: 'Rent', parentId: g.exp.id }),
    invDiff: await acc({ code: '6201', nameAr: 'فروق المخزون', nameEn: 'Inventory differences', parentId: g.exp.id }),
    fxLoss: await acc({ code: '6301', nameAr: 'خسائر فروق عملة', nameEn: 'FX losses', parentId: g.exp.id }),
    bankFees: await acc({ code: '6501', nameAr: 'رسوم بنكية', nameEn: 'Bank fees', parentId: g.exp.id }),
    depExp: await acc({ code: '6601', nameAr: 'مصروف الإهلاك', nameEn: 'Depreciation expense', parentId: g.exp.id }),
    impLoss: await acc({ code: '6602', nameAr: 'خسائر انخفاض القيمة', nameEn: 'Impairment losses', parentId: g.exp.id }),
    accumImp: await acc({ code: '1508', nameAr: 'مجمع انخفاض القيمة', nameEn: 'Accumulated impairment', parentId: g.assets.id }),
  };

  // ── الخطوة 3: الربط المحاسبي لكل وحدة (قبل أي مستند) ──
  ok(await a.put('/api/inventory/settings', { inventoryAccountId: A.inventory.id, issueAccountId: A.cogs.id, adjustmentAccountId: A.invDiff.id, transitAccountId: A.transit.id }));
  ok(await a.put(`${PB}/settings`, { apAccountId: A.ap.id, advanceAccountId: A.advance.id, grniAccountId: A.grni.id, priceVarianceAccountId: A.priceVar.id,
    fxGainAccountId: A.fxGain.id, fxLossAccountId: A.fxLoss.id, discountAccountId: A.discReceived.id, requisitionApproval: false, orderApproval: false }));
  ok(await a.put(`${SB}/settings`, { arAccountId: A.ar.id, salesAccountId: A.sales.id, returnsAccountId: A.salesReturns.id, discountAccountId: A.discAllowed.id, gdniAccountId: A.gdni.id,
    fxGainAccountId: A.fxGain.id, fxLossAccountId: A.fxLoss.id, quotationApproval: false, orderApproval: false }));
  ok(await a.put(`${CB}/settings`, { accounts: { chequesInAccountId: A.chequesIn.id, chequesOutAccountId: A.chequesOut.id, transitAccountId: A.trsTransit.id, bankFeesAccountId: A.bankFees.id,
    fxGainAccountId: A.fxGain.id, fxLossAccountId: A.fxLoss.id, unallocatedAccountId: A.unallocated.id } }));
  ok(await a.put(`${FB}/settings`, { accounts: { cipAccountId: A.cip.id, interbranchAccountId: A.interbranch.id, disposalClearingAccountId: A.faSale.id } }));

  // ── الخطوة 4: البيانات الرئيسية — مخازن وأصناف، خزائن، عملاء، موردون، تصنيف أصول ──
  const U = Object.fromEntries(s.app.db.prepare('SELECT code, id FROM units').all().map((r) => [r.code, r.id]));
  const grp = ok(await a.post('/api/inventory/groups', { code: 'RAW', nameAr: 'خامات', nameEn: 'Raw materials', defaultItemType: 'raw_material' }));
  const I = {
    sugar: ok(await a.post('/api/inventory/items', { code: 'SUGAR', nameAr: 'سكر', nameEn: 'Sugar', groupId: grp.id, baseUnitId: U.KG })),
    bottle: ok(await a.post('/api/inventory/items', { code: 'BOTTLE', nameAr: 'زجاجة', nameEn: 'Bottle', groupId: grp.id, baseUnitId: U.PCS })),
  };
  const W = {
    hq: ok(await a.post('/api/inventory/warehouses', { code: 'HQ-MAIN', nameAr: 'مخزن الرئيسي', nameEn: 'HQ store', branchId: hq.id, whType: 'general' })),
    alx: ok(await a.post('/api/inventory/warehouses', { code: 'ALX-MAIN', nameAr: 'مخزن الإسكندرية', nameEn: 'Alexandria store', branchId: alx.id, whType: 'general' })),
  };
  const tr = (b) => a.post('/api/treasuries', b).then(ok);
  const TR = {
    cashHq: await tr({ code: 'CASH-HQ', nameAr: 'خزينة الرئيسي', nameEn: 'HQ cash', kind: 'cash', branchId: hq.id, currencyId: egp.id, accountId: A.cashHq.id }),
    bankUsd: await tr({ code: 'BANK-USD', nameAr: 'بنك دولار', nameEn: 'USD bank', kind: 'bank', bankName: 'بنك اختبار', branchId: hq.id, currencyId: usd.id, accountId: A.bankUsd.id }),
    cashAlx: await tr({ code: 'CASH-ALX', nameAr: 'خزينة الإسكندرية', nameEn: 'Alexandria cash', kind: 'cash', branchId: alx.id, currencyId: egp.id, accountId: A.cashAlx.id }),
  };
  const cust = (b) => a.post(`${SB}/customers`, b).then(ok);
  const CU = {
    local: await cust({ code: 'CUS-LOC', nameAr: 'عميل محلي', nameEn: 'Local customer', customerType: 'company', currencyId: egp.id }),
    usd: await cust({ code: 'CUS-USD', nameAr: 'عميل خارجي', nameEn: 'Foreign customer', customerType: 'company', currencyId: usd.id }),
    alx: await cust({ code: 'CUS-ALX', nameAr: 'عميل الإسكندرية', nameEn: 'Alexandria customer', customerType: 'individual', currencyId: egp.id, branchId: alx.id }),
  };
  const sup = (b) => a.post(`${PB}/suppliers`, b).then(ok);
  const SU = {
    local: await sup({ code: 'SUP-LOC', nameAr: 'مورد محلي', nameEn: 'Local supplier', supplierType: 'local', currencyId: egp.id }),
    usd: await sup({ code: 'SUP-USD', nameAr: 'مورد خارجي', nameEn: 'Foreign supplier', supplierType: 'foreign', currencyId: usd.id }),
    alx: await sup({ code: 'SUP-ALX', nameAr: 'مورد الإسكندرية', nameEn: 'Alexandria supplier', supplierType: 'local', currencyId: egp.id, allBranches: false, branchIds: [alx.id] }),
  };
  const cat = ok(await a.post(`${FB}/categories`, { code: 'MACH', nameAr: 'آلات ومعدات', nameEn: 'Machinery', method: 'straight_line', usefulLifeMonths: 60,
    assetAccountId: A.machinery.id, accumAccountId: A.machAccum.id, expenseAccountId: A.depExp.id, impairmentLossAccountId: A.impLoss.id, accumImpairmentAccountId: A.accumImp.id, disposalAccountId: A.disposal.id }));
  sound('بعد الإعداد');

  // ── الخطوة 5: الخزائن والبنوك — سند قبض افتتاحي (نقدي) مقابل «أرصدة افتتاحية» ──
  const voucher = async (kind, body) => { const v = ok(await a.post(`${CB}/${kind}s`, body)); return ok(await a.post(`${CB}/${kind}s/${v.id}/post`, { idempotencyKey: key() })).document; };
  const openTrs = (t, amount) => voucher('receipt', { treasuryId: t.id, voucherDate: GO_LIVE, purpose: 'رصيد افتتاحي', method: 'cash', amount, counterAccountId: A.opening.id, isOpening: true });
  await openTrs(TR.cashHq, '20000');
  await openTrs(TR.bankUsd, '1000');   // 1000 $ × 50 = 50,000
  await openTrs(TR.cashAlx, '5000');
  assert.equal(s.app.services.cashBank.bookBalance(TR.bankUsd.id).fc, '1000');
  assert.equal(glBal(A.bankUsd.id), '50000');
  sound('بعد أرصدة الخزائن');

  // ── الخطوة 6: العملاء — فاتورة مبيعات افتتاحية لكل فاتورة مفتوحة، بتاريخ استحقاقها الأصلي ورقمها الأصلي في «مرجع العميل» ──
  const openSal = async (customer, branch, dueDate, ref, amount) => {
    const i = ok(await a.post(`${SB}/invoices`, { isOpening: true, customerId: customer.id, branchId: branch.id, invoiceDate: GO_LIVE, dueDate, customerRef: ref,
      lines: [{ description: `رصيد افتتاحي — ${ref}`, qty: '1', unitPrice: amount, accountId: A.opening.id }] }));
    return ok(await a.post(`${SB}/invoices/${i.id}/post`, { idempotencyKey: key() })).document;
  };
  const SI = {
    loc1: await openSal(CU.local, hq, '2026-02-15', 'OLD-S-101', '30000'),
    loc2: await openSal(CU.local, hq, '2026-01-25', 'OLD-S-102', '12000'),
    usd: await openSal(CU.usd, hq, '2026-03-01', 'OLD-S-201', '400'),     // 400 $ × 50 = 20,000
    alx: await openSal(CU.alx, alx, '2026-02-05', 'OLD-S-301', '8000'),
  };
  assert.equal(SI.usd.baseTotal, '20000');
  assert.equal(glBal(A.ar.id), '70000');
  sound('بعد أرصدة العملاء');

  // ── الخطوة 7: الموردون — فاتورة مورد افتتاحية (سطر «رصيد افتتاحي») بسبب موثق ──
  const openPur = async (supplier, branch, dueDate, no, amount) => {
    const i = ok(await a.post(`${PB}/invoices`, { kind: 'invoice', isOpening: true, supplierId: supplier.id, branchId: branch.id, supplierInvoiceNo: no, invoiceDate: GO_LIVE, dueDate,
      directReason: 'رصيد افتتاحي منقول من النظام السابق', lines: [{ lineKind: 'opening', description: `رصيد افتتاحي — ${no}`, amount, accountId: A.opening.id }] }));
    return ok(await a.post(`${PB}/invoices/${i.id}/post`, { idempotencyKey: key() })).document;
  };
  const PI = {
    loc: await openPur(SU.local, hq, '2026-02-10', 'SUP-INV-55', '18000'),
    usd: await openPur(SU.usd, hq, '2026-02-28', 'SUP-INV-77', '200'),     // 200 $ × 50 = 10,000
    alx: await openPur(SU.alx, alx, '2026-01-31', 'SUP-INV-88', '3000'),
  };
  assert.equal(glBal(A.ap.id), '-31000');
  sound('بعد أرصدة الموردين');

  // ── الخطوة 8: المخزون — مستند «رصيد أول المدة» لكل مخزن، بالحساب المقابل «أرصدة افتتاحية» (يرحّل القيد) ──
  const invDoc = async (body) => { const d = ok(await a.post('/api/inventory/documents', body)); return ok(await a.post(`/api/inventory/documents/${d.id}/post`, {})); };
  await invDoc({ docType: 'opening', warehouseId: W.hq.id, docDate: GO_LIVE, counterAccountId: A.opening.id,
    lines: [{ itemId: I.sugar.id, qty: '1000', unitCost: '10' }, { itemId: I.bottle.id, qty: '500', unitCost: '2' }] });   // 11,000
  await invDoc({ docType: 'opening', warehouseId: W.alx.id, docDate: GO_LIVE, counterAccountId: A.opening.id, lines: [{ itemId: I.sugar.id, qty: '200', unitCost: '11' }] });   // 2,200
  assert.equal(glBal(A.inventory.id, hq.id), '11000');
  assert.equal(glBal(A.inventory.id, alx.id), '2200');
  // رصيد افتتاحي ثانٍ لنفس الصنف والمخزن مرفوض (لا ازدواج)
  const dupOpen = ok(await a.post('/api/inventory/documents', { docType: 'opening', warehouseId: W.hq.id, docDate: GO_LIVE, counterAccountId: A.opening.id, lines: [{ itemId: I.sugar.id, qty: '1', unitCost: '10' }] }));
  assert.equal(E(await a.post(`/api/inventory/documents/${dupOpen.id}/post`, {})), 'OPENING_EXISTS');
  ok(await a.post(`/api/inventory/documents/${dupOpen.id}/cancel`, {}));
  sound('بعد أرصدة المخزون');

  // ── الخطوة 9: الأصول الثابتة — أصل + مستند اقتناء بتاريخ بدء التشغيل وتاريخ جاهزية أصلي، ومجمع إهلاك افتتاحي ──
  const asset = ok(await a.post(`${FB}/assets`, { code: 'FA-001', nameAr: 'خط تعبئة', nameEn: 'Filling line', categoryId: cat.id, branchId: hq.id, costCenterId: CC.prod.id, purchaseDate: '2024-01-01' }));
  const acq = ok(await a.post(`${FB}/acquisitions`, { assetId: asset.id, docDate: GO_LIVE, readyDate: '2024-01-01', amount: '120000', openingAccum: '48000', counterAccountId: A.opening.id }));
  ok(await a.post(`${FB}/acquisitions/${acq.id}/post`, { idempotencyKey: key() }));
  assert.equal(glBal(A.machinery.id), '120000');
  assert.equal(glBal(A.machAccum.id), '-48000');
  sound('بعد أرصدة الأصول');

  // ── الخطوة 10: القيد الافتتاحي (لكل فرع) — الأرصدة غير الفرعية، ويُقفل حساب «أرصدة افتتاحية» إلى صفر ──
  // HQ: من الأرصدة الفرعية «أرصدة افتتاحية» دائن 187,000 (خزائن 70,000 + عملاء 62,000 + مخزون 11,000 + أصول صافي 72,000 − موردون 28,000)
  assert.equal(glBal(A.opening.id, hq.id), '-187000');
  assert.equal(glBal(A.opening.id, alx.id), '-12200');   // 5,000 + 8,000 + 2,200 − 3,000
  // حسابات المراقبة (العملاء/الموردون/المخزون...) لا تدخل القيد الافتتاحي: العملاء مرفوض
  const bad = ok(await a.post('/api/journal', { entryType: 'opening', branchId: hq.id, entryDate: GO_LIVE, description: 'خطأ: عملاء في القيد الافتتاحي',
    lines: [{ accountId: A.ar.id, debit: '100' }, { accountId: A.opening.id, credit: '100' }] }));
  assert.equal(E(await a.post(`/api/journal/${bad.id}/post`, {})), 'CONTROL_ACCOUNT_MANUAL');
  ok(await a.del(`/api/journal/${bad.id}`));
  const openingJe = async (branch, lines) => { const d = ok(await a.post('/api/journal', { entryType: 'opening', branchId: branch.id, entryDate: GO_LIVE, description: 'القيد الافتتاحي', lines })); return ok(await a.post(`/api/journal/${d.id}/post`, {})); };
  await openingJe(hq, [
    { accountId: A.opening.id, debit: '187000' },
    { accountId: A.prepaid.id, debit: '6000', costCenterId: CC.admin.id },
    { accountId: A.loan.id, credit: '25000' },
    { accountId: A.capital.id, credit: '150000' },
    { accountId: A.retained.id, credit: '18000' },
  ]);
  await openingJe(alx, [{ accountId: A.opening.id, debit: '12200' }, { accountId: A.capital.id, credit: '12200' }]);
  // قيد افتتاحي ثانٍ لنفس الفرع مرفوض
  const second = await a.post('/api/journal', { entryType: 'opening', branchId: hq.id, entryDate: GO_LIVE, description: 'مكرر', lines: [{ accountId: A.prepaid.id, debit: '1' }, { accountId: A.opening.id, credit: '1' }] });
  const secondPost = second.status === 200 ? await a.post(`/api/journal/${second.body.id}/post`, {}) : second;
  assert.equal(E(secondPost), 'OPENING_EXISTS', 'قيد افتتاحي ثانٍ لنفس الفرع');

  // ── الخطوة 11: التحقق النهائي ──
  assert.equal(glBal(A.opening.id, hq.id), '0', 'حساب الأرصدة الافتتاحية = صفر (HQ)');
  assert.equal(glBal(A.opening.id, alx.id), '0', 'حساب الأرصدة الافتتاحية = صفر (ALX)');
  const tb = ok(await a.get(`/api/ledger/trial-balance?from=${GO_LIVE}&to=${TODAY}`));
  assert.equal(tb.totals.balanced.all, true, 'ميزان المراجعة متزن');
  assert.equal(tb.totals.closingDebit, '284200');   // إجمالي الأرصدة المدينة: خزائن 75,000 + عملاء 70,000 + مخزون 13,200 + آلات 120,000 + مقدم 6,000
  sound('بعد كل الأرصدة الافتتاحية');
  const salRec = ok(await a.get(`${SB}/reports/reconciliation`));
  assert.equal(salRec.reconciled, true, JSON.stringify(salRec.rows));
  const purRec = ok(await a.get(`${PB}/reports/reconciliation`));
  assert.equal(purRec.reconciled, true, JSON.stringify(purRec.rows));
  const ver = ok(await a.get('/api/inventory/verify'));
  assert.equal(ver.ok, true, JSON.stringify(ver.problems));
  const ctl = ok(await a.get('/api/ledger/control-reconciliation'));
  assert.equal(ctl.ok, true, JSON.stringify(ctl.rows.filter((r) => !r.ok)));
  assert.ok(ctl.fcRows.length >= 2, 'مطابقة بالعملة الأصلية للعملاء والموردين بالدولار');
  // أعمار الديون: الفواتير المفتوحة بتواريخ استحقاقها الأصلية
  const sag = ok(await a.get(`${SB}/reports/aging?asOf=${TODAY}&detail=1`));
  const sDue = Object.fromEntries(sag.rows.map((r) => [r.number, r]));
  assert.equal(sDue[SI.loc1.number].due, '2026-02-15');
  assert.equal(sDue[SI.loc2.number].due, '2026-01-25');
  assert.equal(sDue[SI.loc2.number].bucket, 'b0');   // متأخرة 6 أيام في 01-31
  assert.equal(sDue[SI.usd.number].due, '2026-03-01');
  assert.equal(sDue[SI.usd.number].open, '400');
  assert.equal(sDue[SI.alx.number].due, '2026-02-05');
  assert.equal(sag.totals.openBase, '70000');
  const pag = ok(await a.get(`${PB}/reports/aging?asOf=${TODAY}&detail=1`));
  const pDue = Object.fromEntries(pag.rows.map((r) => [r.number, r]));
  assert.equal(pDue[PI.loc.number].due, '2026-02-10');
  assert.equal(pDue[PI.usd.number].due, '2026-02-28');
  assert.equal(pDue[PI.usd.number].open, '200');
  assert.equal(pDue[PI.alx.number].due, '2026-01-31');
  assert.equal(pag.totals.openBase, '31000');
  // سجل الأصول: التكلفة والمجمع الافتتاحي والصافي
  const reg = ok(await a.get(`${FB}/reports/register?asOf=${GO_LIVE}`));
  const fa = reg.rows.find((r) => r.code === 'FA-001');
  assert.equal(fa.cost, '120000'); assert.equal(fa.accum, '48000'); assert.equal(fa.nbv, '72000');

  // ── الخطوة 12: عملية عادية لكل مجال، والسلامة باقية ──
  // مبيعات: تحصيل فاتورة افتتاحية (محلي) جزئيًا + تحصيل العميل الخارجي بسعر مختلف (فرق صرف محقق)
  const receipt = async (body) => { const r = ok(await a.post(`${SB}/receipts`, body)); return ok(await a.post(`${SB}/receipts/${r.id}/post`, { idempotencyKey: key() })).document; };
  await receipt({ customerId: CU.local.id, treasuryId: TR.cashHq.id, receiptDate: '2026-01-20', method: 'cash', amount: '12000', allocations: [{ invoiceId: SI.loc2.id, amount: '12000' }] });
  ok(await a.post(`/api/currencies/${usd.id}/rates`, { rateType: 'average', effectiveDate: '2026-01-15', rate: '52' }));
  await receipt({ customerId: CU.usd.id, treasuryId: TR.bankUsd.id, receiptDate: '2026-01-21', method: 'transfer', reference: 'SWIFT-1', amount: '100', allocations: [{ invoiceId: SI.usd.id, amount: '100' }] });
  // مشتريات: سداد فاتورة مورد افتتاحية
  const pay = ok(await a.post(`${PB}/payments`, { supplierId: SU.local.id, branchId: hq.id, treasuryId: TR.cashHq.id, payDate: '2026-01-22', amount: '8000', allocations: [{ invoiceId: PI.loc.id, amount: '8000' }] }));
  ok(await a.post(`${PB}/payments/${pay.id}/post`, { idempotencyKey: key() }));
  // مخزون: صرف من المخزون الافتتاحي
  await invDoc({ docType: 'issue', warehouseId: W.hq.id, docDate: '2026-01-23', lines: [{ itemId: I.sugar.id, qty: '100' }] });
  // خزينة: سند صرف عام (مصروف بمركز تكلفة)
  await voucher('payment', { treasuryId: TR.cashAlx.id, voucherDate: '2026-01-24', partyName: 'مالك العقار', purpose: 'إيجار يناير', method: 'cash', amount: '1500', counterAccountId: A.rent.id, costCenterId: CC.admin.id });
  // أستاذ: قيد يومية عادي (استهلاك جزء من المصروف المقدم)
  const je = ok(await a.post('/api/journal', { branchId: hq.id, entryDate: '2026-01-25', description: 'إيجار مقدم مستهلك', lines: [{ accountId: A.rent.id, debit: '2000', costCenterId: CC.admin.id }, { accountId: A.prepaid.id, credit: '2000' }] }));
  ok(await a.post(`/api/journal/${je.id}/post`, {}));
  // أصول: إهلاك يناير — بعد المجمع الافتتاحي (لا إهلاك مكرر لما قبل بدء التشغيل): (120,000 − 48,000) ÷ 36 شهرًا = 2,000
  const run = ok(await a.post(`${FB}/depreciation/runs`, { period: '2026-01', idempotencyKey: key() }));
  assert.ok(run);
  assert.equal(glBal(A.depExp.id), '2000');
  const reg2 = ok(await a.get(`${FB}/reports/register?asOf=${TODAY}`)).rows.find((r) => r.code === 'FA-001');
  assert.equal(reg2.accum, '50000'); assert.equal(reg2.nbv, '70000');

  sound('بعد العمليات العادية');
  assert.equal(ok(await a.get(`/api/ledger/trial-balance?from=${GO_LIVE}&to=${TODAY}`)).totals.balanced.all, true);
  assert.equal(ok(await a.get(`${SB}/reports/reconciliation`)).reconciled, true);
  assert.equal(ok(await a.get(`${PB}/reports/reconciliation`)).reconciled, true);
  assert.equal(ok(await a.get('/api/inventory/verify')).ok, true);
  assert.equal(s.app.services.cashBank.bookBalance(TR.bankUsd.id).fc, '1100');
  const sag2 = ok(await a.get(`${SB}/reports/aging?asOf=${TODAY}&detail=1`));
  assert.ok(!sag2.rows.some((r) => r.number === SI.loc2.number), 'الفاتورة المحصلة خرجت من الأعمار');
  assert.equal(sag2.rows.find((r) => r.number === SI.usd.number).open, '300');
  assert.ok(!D.isZero(glBal(A.fxGain.id)), 'فرق صرف محقق على تحصيل الرصيد الافتتاحي بالدولار');
});

/*
 * الفجوات الموثقة (docs/OPENING_BALANCES_PROCEDURE.md — «الفجوات المعروفة»): السلوك الحالي مثبت كما هو، دون ميزة جديدة.
 *  1) [أُغلق جزئيًا في 1.3.0] فاتورة العميل الافتتاحية صارت تقبل استحقاقها الأصلي السابق (كالمشتريات)؛ ويبقى: لا تاريخ فاتورة قبل أول سنة مالية (NO_FISCAL_PERIOD).
 *  2) سند الخزينة الافتتاحي قبض نقدي فقط (OPENING_RECEIPT_CASH_ONLY) ⇒ لا رصيد افتتاحي دائن (سحب على المكشوف).
 *  3) مجمع الإهلاك الافتتاحي بالعملة الأساسية فقط (BASE_CURRENCY_ONLY).
 *  4) لا رصيد مدين افتتاحي لمورد (دفعة مقدمة): الافتتاحي «فاتورة» فقط (INVOICE_ONLY) والقيد الافتتاحي على حساب مراقبة مرفوض.
 *  (الرصيد الدائن الافتتاحي للعميل متاح بإشعار دائن افتتاحي — مثبت هنا أيضًا.)
 */
test('B2 — الفجوات الموثقة في مسار الأرصدة الافتتاحية (السلوك الحالي كما هو)', async (t) => {
  const s = await startReady({ config: { fixedToday: TODAY } }); t.after(s.stop);
  const a = s.admin;
  ok(await a.post('/api/fiscal-years', { code: 'FY2026', nameAr: 'سنة 2026', nameEn: 'FY 2026', startDate: GO_LIVE, endDate: '2026-12-31', periodType: 'monthly' }));
  const hq = s.app.db.prepare("SELECT id FROM branches WHERE code = 'HQ'").get();
  const egp = (await a.get('/api/currencies')).body.items.find((c) => c.isBase);
  const usd = ok(await a.post('/api/currencies', { code: 'USD', nameAr: 'دولار', nameEn: 'US dollar', displayDecimals: 2 }));
  ok(await a.post(`/api/currencies/${usd.id}/rates`, { rateType: 'average', effectiveDate: GO_LIVE, rate: '50' }));
  const acc = (b) => a.post('/api/accounts', b).then(ok);
  const assets = await acc({ code: '1', nameAr: 'الأصول', nameEn: 'Assets', classCode: 'asset', isGroup: true });
  const liab = await acc({ code: '2', nameAr: 'الالتزامات', nameEn: 'Liabilities', classCode: 'liability', isGroup: true });
  const equity = await acc({ code: '3', nameAr: 'حقوق الملكية', nameEn: 'Equity', classCode: 'equity', isGroup: true });
  const revenue = await acc({ code: '4', nameAr: 'الإيرادات', nameEn: 'Revenue', classCode: 'revenue', isGroup: true });
  const expenses = await acc({ code: '6', nameAr: 'المصروفات', nameEn: 'Expenses', classCode: 'expense', isGroup: true });
  const A = {
    ar: await acc({ code: '1110', nameAr: 'العملاء', nameEn: 'Customers', parentId: assets.id }),
    bankUsd: await acc({ code: '1102', nameAr: 'بنك دولار', nameEn: 'USD bank', parentId: assets.id }),
    machinery: await acc({ code: '1501', nameAr: 'آلات', nameEn: 'Machinery', parentId: assets.id }),
    machAccum: await acc({ code: '1502', nameAr: 'مجمع إهلاك', nameEn: 'Accum', parentId: assets.id }),
    ap: await acc({ code: '2101', nameAr: 'الموردون', nameEn: 'Suppliers', parentId: liab.id }),
    advance: await acc({ code: '1301', nameAr: 'دفعات مقدمة', nameEn: 'Advances', parentId: assets.id }),
    grni: await acc({ code: '2102', nameAr: 'مستلم غير مفوتر', nameEn: 'GRNI', parentId: liab.id }),
    overdraft: await acc({ code: '2150', nameAr: 'سحب على المكشوف', nameEn: 'Overdraft', parentId: liab.id }),
    opening: await acc({ code: '3901', nameAr: 'أرصدة افتتاحية', nameEn: 'Opening balances', parentId: equity.id }),
    sales: await acc({ code: '4101', nameAr: 'المبيعات', nameEn: 'Sales', parentId: revenue.id }),
    depExp: await acc({ code: '6601', nameAr: 'إهلاك', nameEn: 'Depreciation', parentId: expenses.id }),
  };
  ok(await a.put(`${SB}/settings`, { arAccountId: A.ar.id, salesAccountId: A.sales.id }));
  ok(await a.put(`${PB}/settings`, { apAccountId: A.ap.id, advanceAccountId: A.advance.id, grniAccountId: A.grni.id }));
  const cu = ok(await a.post(`${SB}/customers`, { code: 'CUS-1', nameAr: 'عميل', nameEn: 'Customer', customerType: 'company', currencyId: egp.id }));
  const su = ok(await a.post(`${PB}/suppliers`, { code: 'SUP-1', nameAr: 'مورد', nameEn: 'Supplier', supplierType: 'local', currencyId: egp.id }));

  // فجوة 1: فاتورة عميل افتتاحية متأخرة السداد عند بدء التشغيل لا تحمل تاريخ استحقاقها الأصلي (السابق لتاريخ الفاتورة)
  const late = await a.post(`${SB}/invoices`, { isOpening: true, customerId: cu.id, branchId: hq.id, invoiceDate: GO_LIVE, dueDate: '2025-12-10', customerRef: 'OLD-1',
    lines: [{ description: 'رصيد افتتاحي', qty: '1', unitPrice: '1000', accountId: A.opening.id }] });
  // [1.3.0 — أُغلقت] الفاتورة الافتتاحية تقبل استحقاقها الأصلي السابق وتظهر متأخرة بعمرها الحقيقي (الفاتورة العادية ما زالت ترفضه)
  assert.equal(late.status, 200, late.text);
  const lp = ok(await a.post(`${SB}/invoices/${late.body.id}/post`, { idempotencyKey: key() })).document;
  const lrow = ok(await a.get(`${SB}/reports/aging?asOf=${TODAY}&detail=1`)).rows.find((r) => r.number === lp.number);
  assert.ok(lrow, 'الفاتورة الافتتاحية في الأعمار'); assert.equal(lrow.due || lrow.dueDate, '2025-12-10');
  const normal = await a.post(`${SB}/invoices`, { customerId: cu.id, branchId: hq.id, invoiceDate: GO_LIVE, dueDate: '2025-12-10',
    lines: [{ description: 'خدمة', qty: '1', unitPrice: '10', accountId: A.sales.id }] });
  assert.match(E(normal), /dueDate.*BEFORE_INVOICE/);
  //   ...والفاتورة لا تُؤرَّخ بتاريخها الأصلي قبل أول سنة مالية
  const old = await a.post(`${SB}/invoices`, { isOpening: true, customerId: cu.id, branchId: hq.id, invoiceDate: '2025-11-10', customerRef: 'OLD-1',
    lines: [{ description: 'رصيد افتتاحي', qty: '1', unitPrice: '1000', accountId: A.opening.id }] });
  const oldPost = old.status === 200 ? await a.post(`${SB}/invoices/${old.body.id}/post`, { idempotencyKey: key() }) : old;
  assert.notEqual(oldPost.status, 200);
  assert.match(E(oldPost), /NO_FISCAL_PERIOD/);
  // في المقابل فاتورة المورد الافتتاحية تقبل تاريخ استحقاق أصلي سابق (لا تحقق BEFORE_INVOICE في المشتريات) فتظهر متأخرة بعمرها الحقيقي
  const pi = ok(await a.post(`${PB}/invoices`, { kind: 'invoice', isOpening: true, supplierId: su.id, branchId: hq.id, supplierInvoiceNo: 'S-OLD-1', invoiceDate: GO_LIVE, dueDate: '2025-12-20',
    directReason: 'رصيد افتتاحي', lines: [{ lineKind: 'opening', description: 'رصيد افتتاحي', amount: '500', accountId: A.opening.id }] }));
  const pp = ok(await a.post(`${PB}/invoices/${pi.id}/post`, { idempotencyKey: key() })).document;
  const row = ok(await a.get(`${PB}/reports/aging?asOf=${TODAY}&detail=1`)).rows.find((r) => r.number === pp.number);
  assert.equal(row.due, '2025-12-20'); assert.equal(row.days, 42);

  // رصيد دائن افتتاحي لعميل (دفعة مقدمة منه): متاح بإشعار دائن افتتاحي
  const cn = ok(await a.post(`${SB}/invoices`, { kind: 'credit_note', isOpening: true, customerId: cu.id, branchId: hq.id, invoiceDate: GO_LIVE, reason: 'دفعة مقدمة من العميل قبل بدء التشغيل',
    lines: [{ description: 'رصيد دائن افتتاحي', qty: '1', unitPrice: '300', accountId: A.opening.id }] }));
  ok(await a.post(`${SB}/invoices/${cn.id}/post`, { idempotencyKey: key() }));
  assert.equal(s.app.services.sales.common.customerBalance(cu.id), '700');   // فاتورة افتتاحية 1000 (الفجوة 1 أُغلقت) − إشعار دائن افتتاحي 300
  // فجوة 4: لا رصيد مدين افتتاحي لمورد (دفعة مقدمة له): الافتتاحي فاتورة فقط، وحساب الدفعات المقدمة حساب مراقبة لا يقبل القيد الافتتاحي
  const dn = await a.post(`${PB}/invoices`, { kind: 'debit_note', isOpening: true, supplierId: su.id, branchId: hq.id, invoiceDate: GO_LIVE, directReason: 'دفعة مقدمة',
    lines: [{ lineKind: 'opening', description: 'دفعة مقدمة', amount: '100', accountId: A.opening.id }] });
  assert.match(E(dn), /isOpening.*INVOICE_ONLY/);
  const adv = ok(await a.post('/api/journal', { entryType: 'opening', branchId: hq.id, entryDate: GO_LIVE, description: 'دفعة مقدمة لمورد', lines: [{ accountId: A.advance.id, debit: '100' }, { accountId: A.opening.id, credit: '100' }] }));
  assert.equal(E(await a.post(`/api/journal/${adv.id}/post`, {})), 'CONTROL_ACCOUNT_MANUAL');
  ok(await a.del(`/api/journal/${adv.id}`));

  // فجوة 2: سند الخزينة الافتتاحي قبض فقط ⇒ لا رصيد افتتاحي دائن (سحب على المكشوف) لبنك
  const bank = ok(await a.post('/api/treasuries', { code: 'BANK-USD', nameAr: 'بنك', nameEn: 'Bank', kind: 'bank', bankName: 'بنك', branchId: hq.id, currencyId: usd.id, accountId: A.bankUsd.id }));
  const neg = await a.post(`${CB}/payments`, { treasuryId: bank.id, voucherDate: GO_LIVE, partyName: 'x', purpose: 'رصيد افتتاحي دائن', method: 'cash', amount: '10', counterAccountId: A.opening.id, isOpening: true });
  const negPost = neg.status === 200 ? await a.post(`${CB}/payments/${neg.body.id}/post`, { idempotencyKey: key() }) : neg;
  assert.notEqual(negPost.status, 200);
  assert.match(E(negPost), /OPENING_RECEIPT_CASH_ONLY/);

  // فجوة 3: مجمع الإهلاك الافتتاحي بالعملة الأساسية فقط
  const cat = ok(await a.post(`${FB}/categories`, { code: 'MACH', nameAr: 'آلات', nameEn: 'Machinery', method: 'straight_line', usefulLifeMonths: 60, assetAccountId: A.machinery.id, accumAccountId: A.machAccum.id, expenseAccountId: A.depExp.id }));
  const asset = ok(await a.post(`${FB}/assets`, { code: 'FA-USD', nameAr: 'أصل', nameEn: 'Asset', categoryId: cat.id, branchId: hq.id, purchaseDate: '2024-01-01' }));
  const acq = await a.post(`${FB}/acquisitions`, { assetId: asset.id, docDate: GO_LIVE, readyDate: '2024-01-01', currencyId: usd.id, amount: '1000', openingAccum: '10000', counterAccountId: A.opening.id });
  const acqPost = acq.status === 200 ? await a.post(`${FB}/acquisitions/${acq.body.id}/post`, { idempotencyKey: key() }) : acq;
  assert.notEqual(acqPost.status, 200);
  assert.match(E(acqPost), /BASE_CURRENCY_ONLY/);
  const r = s.app.services.ledger.integrity(); assert.equal(r.ok, true, JSON.stringify(r.problems.slice(0, 5)));
});
