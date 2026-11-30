'use strict';
/* بيانات اختبارية مشتركة لاختبارات المرحلة 7 (المشتريات). ليست بيانات حقيقية. */
const crypto = require('node:crypto');
const { ok } = require('./ledger-helpers');
const { seedInv } = require('./inv-helpers');

const key = () => 'pur-' + crypto.randomUUID();
const B = '/api/purchasing';

/**
 * فوق بيانات المخزون: حسابات المشتريات (دفعات مقدمة، ضريبة مدخلات، فروق أسعار، أرباح/خسائر صرف، خصم مكتسب، شحن)،
 * الإعدادات والربط المحاسبي، رموز ضرائب (قابلة وغير قابلة للاسترداد)، شرط سداد 30 يومًا، مجموعة موردين، موردون (محلي،
 * أجنبي بالدولار، شحن، مورد فرع الإسكندرية فقط)، وخزائن (نقدية HQ، بنك دولار HQ، نقدية ALX).
 */
async function seedPur(s, { approvals = false } = {}) {
  const seed = await seedInv(s);
  const a = s.admin;
  const acc = (b) => a.post('/api/accounts', b).then(ok);
  const A = {
    ...seed.A,
    ap: seed.acc.payable,
    advance: await acc({ code: '1301', nameAr: 'دفعات مقدمة للموردين', nameEn: 'Supplier advances', parentId: seed.groups.assets.id }),
    inputTax: await acc({ code: '1302', nameAr: 'ضريبة مدخلات', nameEn: 'Input tax', parentId: seed.groups.assets.id }),
    priceVar: await acc({ code: '5102', nameAr: 'فروق أسعار المشتريات', nameEn: 'Purchase price variance', parentId: seed.groups.cogs.id }),
    fxGain: await acc({ code: '4201', nameAr: 'أرباح فروق عملة', nameEn: 'FX gains', parentId: seed.groups.revenue.id }),
    fxLoss: await acc({ code: '6301', nameAr: 'خسائر فروق عملة', nameEn: 'FX losses', parentId: seed.groups.expenses.id }),
    discount: await acc({ code: '4202', nameAr: 'خصم مكتسب', nameEn: 'Discounts received', parentId: seed.groups.revenue.id }),
    freight: await acc({ code: '6401', nameAr: 'نقل ومصروفات', nameEn: 'Freight and services', parentId: seed.groups.expenses.id }),
    opening: await acc({ code: '3301', nameAr: 'أرصدة افتتاحية', nameEn: 'Opening balances', parentId: seed.groups.equity.id }),
  };
  ok(await a.put(`${B}/settings`, { apAccountId: A.ap.id, advanceAccountId: A.advance.id, grniAccountId: A.grni.id, priceVarianceAccountId: A.priceVar.id,
    fxGainAccountId: A.fxGain.id, fxLossAccountId: A.fxLoss.id, discountAccountId: A.discount.id, requisitionApproval: approvals, orderApproval: approvals }));
  const T = {
    vat: ok(await a.post(`${B}/tax-codes`, { code: 'VAT14', nameAr: 'ضريبة 14٪', nameEn: 'VAT 14%', rate: '14', recoverable: true, accountId: A.inputTax.id })),
    nr: ok(await a.post(`${B}/tax-codes`, { code: 'NR5', nameAr: 'رسم غير مسترد', nameEn: 'Non-recoverable 5%', rate: '5', recoverable: false })),
  };
  const net30 = ok(await a.post('/api/payment-terms', { code: 'NET30', nameAr: 'آجل 30 يومًا', nameEn: 'Net 30', kind: 'net', netDays: 30 }));
  const grp = ok(await a.post(`${B}/supplier-groups`, { code: 'LOCAL', nameAr: 'موردون محليون', nameEn: 'Local suppliers' }));
  const sup = (b) => a.post(`${B}/suppliers`, b).then(ok);
  const S = {
    local: await sup({ code: 'SUP-LOC', nameAr: 'مورد محلي', nameEn: 'Local supplier', supplierType: 'local', groupId: grp.id, currencyId: seed.egp.id, paymentTermId: net30.id, taxNumber: '100-200-300', phone: '0225550000' }),
    foreign: await sup({ code: 'SUP-USD', nameAr: 'مورد خارجي', nameEn: 'Foreign supplier', supplierType: 'foreign', currencyId: seed.usd.id, creditDays: 60 }),
    freight: await sup({ code: 'SUP-FRT', nameAr: 'شركة شحن', nameEn: 'Freight company', supplierType: 'service_provider', currencyId: seed.egp.id }),
    alx: await sup({ code: 'SUP-ALX', nameAr: 'مورد الإسكندرية', nameEn: 'Alexandria supplier', supplierType: 'local', currencyId: seed.egp.id, allBranches: false, branchIds: [seed.alx.id] }),
  };
  const tr = (b) => a.post('/api/treasuries', b).then(ok);
  const TR = {
    cash: await tr({ code: 'CASH-HQ', nameAr: 'خزينة الرئيسي', nameEn: 'HQ cash', kind: 'cash', branchId: seed.hq.id, currencyId: seed.egp.id, accountId: seed.acc.cash.id }),
    usd: await tr({ code: 'BANK-USD', nameAr: 'بنك دولار', nameEn: 'USD bank', kind: 'bank', bankName: 'Test bank', branchId: seed.hq.id, currencyId: seed.usd.id, accountId: seed.acc.bankUsd.id }),
  };
  // [م8] دفعات الموردين تمر بفحص المتاح في محرك الخزينة؛ اختبارات المرحلة 7 تدفع من خزائن بلا أرصدة افتتاحية،
  // فيُسمح لها بالسحب على المكشوف دون حد (ملف الحساب) — لتبقى أرصدة الأستاذ المتوقعة كما هي.
  if (s.app.services.cashBank) for (const t of Object.values(TR)) ok(await a.put(`/api/cash-bank/profiles/${t.id}`, { allowOverdraft: true }));
  return { ...seed, A, T, net30, grp, S, TR };
}

/** أمر شراء معتمد. */
async function approvedOrder(s, seed, { supplier = seed.S.local, branch = seed.hq, wh = seed.W.raw, date = '2026-02-01', lines, extra = {} }, client = s.admin) {
  const o = ok(await client.post(`${B}/orders`, { supplierId: supplier.id, branchId: branch.id, warehouseId: wh.id, orderDate: date, directReason: 'شراء مباشر للاختبار', lines, ...extra }));
  ok(await client.post(`${B}/orders/${o.id}/submit`, {}));
  const st = ok(await client.get(`${B}/orders/${o.id}`));
  return st.status === 'approved' ? st : ok(await client.post(`${B}/orders/${o.id}/approve`, {}));
}
async function postReceipt(s, body, client = s.admin) {
  const r = ok(await client.post(`${B}/receipts`, body));
  return ok(await client.post(`${B}/receipts/${r.id}/post`, { idempotencyKey: key() })).document;
}
async function postInvoice(s, body, client = s.admin) {
  const i = ok(await client.post(`${B}/invoices`, body));
  return ok(await client.post(`${B}/invoices/${i.id}/post`, { idempotencyKey: key() })).document;
}
async function postPayment(s, body, client = s.admin) {
  const p = ok(await client.post(`${B}/payments`, body));
  return ok(await client.post(`${B}/payments/${p.id}/post`, { idempotencyKey: key() })).document;
}
/** رصيد حساب في الأستاذ (مدين − دائن) من كل المصادر. */
const gl = (s, accountId) => {
  const r = s.app.db.prepare("SELECT dec_sum(debit) d, dec_sum(credit) c FROM gl_entries WHERE account_id = ? AND source_type <> 'carry_forward'").get(accountId);
  return s.app.services.decimal.canonical(s.app.services.decimal.sub(r.d || '0', r.c || '0'));
};
const pool = (s, itemId, whId, batchId = 0) => s.app.db.prepare('SELECT qty, value FROM inv_pools WHERE item_id = ? AND warehouse_id = ? AND batch_key = ?').get(itemId, whId, batchId) || { qty: '0', value: '0' };

module.exports = { seedPur, approvedOrder, postReceipt, postInvoice, postPayment, gl, pool, key, B };
