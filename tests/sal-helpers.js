'use strict';
/* بيانات اختبارية مشتركة لاختبارات المرحلة 10 (العملاء والمبيعات). ليست بيانات حقيقية. */
const crypto = require('node:crypto');
const { ok } = require('./ledger-helpers');
const { seedPur } = require('./pur-helpers');
const { postNewDoc } = require('./inv-helpers');

const key = () => 'sal-' + crypto.randomUUID();
const B = '/api/sales';

/**
 * فوق بيانات المشتريات والمخزون: حسابات المبيعات (عملاء، بضاعة مسلّمة غير مفوترة، ضريبة مخرجات، مردودات، خصم مسموح)،
 * الإعدادات والربط المحاسبي، رمز ضريبة مبيعات 14٪ (قابل للضبط)، عملاء (محلي، بالدولار، فرع الإسكندرية، بحد ائتمان)،
 * ورصيد مخزون افتتاحي حقيقي عبر محرك المخزون (سكر 1000 كجم بتكلفة 10، زجاجات 500 بتكلفة 2، ومخزون بالإسكندرية).
 * الدولار بسعر 48.5 من جدول الأسعار.
 */
async function seedSal(s, { settings = {} } = {}) {
  const seed = await seedPur(s);
  const a = s.admin;
  const acc = (b) => a.post('/api/accounts', b).then(ok);
  const SA = {
    ar: await acc({ code: '1110', nameAr: 'العملاء', nameEn: 'Customers', parentId: seed.groups.assets.id }),
    gdni: await acc({ code: '1205', nameAr: 'بضاعة مسلّمة غير مفوترة', nameEn: 'Goods delivered not invoiced', parentId: seed.groups.assets.id }),
    outVat: await acc({ code: '2110', nameAr: 'ضريبة مخرجات', nameEn: 'Output VAT', parentId: seed.groups.liab.id }),
    returns: await acc({ code: '4103', nameAr: 'مردودات المبيعات', nameEn: 'Sales returns', parentId: seed.groups.revenue.id }),
    discount: await acc({ code: '4104', nameAr: 'خصم مسموح به', nameEn: 'Discount allowed', parentId: seed.groups.revenue.id }),
  };
  ok(await a.put(`${B}/settings`, { arAccountId: SA.ar.id, salesAccountId: seed.acc.sales.id, returnsAccountId: SA.returns.id, discountAccountId: SA.discount.id, gdniAccountId: SA.gdni.id,
    fxGainAccountId: seed.A.fxGain.id, fxLossAccountId: seed.A.fxLoss.id, quotationApproval: false, orderApproval: false, ...settings }));
  const vat = ok(await a.post(`${B}/tax-codes`, { code: 'VAT14', nameAr: 'ضريبة القيمة المضافة 14٪', nameEn: 'VAT 14%', rate: '14', accountId: SA.outVat.id }));
  const cust = (b) => a.post(`${B}/customers`, b).then(ok);
  const CU = {
    local: await cust({ code: 'CUS-LOC', nameAr: 'عميل محلي', nameEn: 'Local customer', customerType: 'company', currencyId: seed.egp.id, paymentTermId: seed.net30.id, taxNumber: '200-300-400', phone: '0227770000', city: 'Cairo' }),
    usd: await cust({ code: 'CUS-USD', nameAr: 'عميل خارجي', nameEn: 'Foreign customer', customerType: 'company', currencyId: seed.usd.id, creditDays: 45 }),
    alx: await cust({ code: 'CUS-ALX', nameAr: 'عميل الإسكندرية', nameEn: 'Alexandria customer', customerType: 'individual', currencyId: seed.egp.id, branchId: seed.alx.id }),
    limited: await cust({ code: 'CUS-LIM', nameAr: 'عميل بحد ائتمان', nameEn: 'Limited customer', customerType: 'company', currencyId: seed.egp.id, creditLimit: '1000' }),
  };
  // رصيد مخزون حقيقي عبر المحرك (إذن إضافة مقابل المستلم غير المفوتر)
  await postNewDoc(s, { docType: 'receipt', warehouseId: seed.W.raw.id, docDate: '2026-01-10', counterAccountId: seed.A.opening.id,
    lines: [{ itemId: seed.I.sugar.id, qty: '1000', unitCost: '10' }, { itemId: seed.I.bottle.id, qty: '500', unitCost: '2' }] });
  await postNewDoc(s, { docType: 'receipt', warehouseId: seed.W.alx.id, docDate: '2026-01-10', counterAccountId: seed.A.opening.id, lines: [{ itemId: seed.I.sugar.id, qty: '200', unitCost: '11' }] });
  return { ...seed, SA, vat, CU };
}

const L = (seed, extra = {}) => ({ itemId: seed.I.sugar.id, qty: '10', unitPrice: '25', taxCodeId: seed.vat.id, ...extra });
async function postInvoice(s, body, client = s.admin) {
  const i = ok(await client.post(`${B}/invoices`, body));
  return ok(await client.post(`${B}/invoices/${i.id}/post`, { idempotencyKey: key() })).document;
}
async function postReceipt(s, body, client = s.admin) {
  const r = ok(await client.post(`${B}/receipts`, body));
  return ok(await client.post(`${B}/receipts/${r.id}/post`, { idempotencyKey: key() })).document;
}
async function approvedOrder(s, seed, body, client = s.admin) {
  const o = ok(await client.post(`${B}/orders`, { customerId: seed.CU.local.id, branchId: seed.hq.id, orderDate: '2026-03-01', warehouseId: seed.W.raw.id, ...body }));
  return ok(await client.post(`${B}/orders/${o.id}/approve`, body.creditReason ? { creditReason: body.creditReason } : {}));
}
/** رصيد حساب في الأستاذ (مدين − دائن) من كل المصادر. */
const gl = (s, accountId, branchId) => {
  const r = s.app.db.prepare(`SELECT dec_sum(debit) d, dec_sum(credit) c FROM gl_entries WHERE account_id = ? AND source_type <> 'carry_forward'${branchId ? ' AND branch_id = ?' : ''}`).get(accountId, ...(branchId ? [branchId] : []));
  return s.app.services.decimal.canonical(s.app.services.decimal.sub(r.d || '0', r.c || '0'));
};
const pool = (s, itemId, whId, batchId = 0) => s.app.db.prepare('SELECT qty, value FROM inv_pools WHERE item_id = ? AND warehouse_id = ? AND batch_key = ?').get(itemId, whId, batchId) || { qty: '0', value: '0' };
const arBal = (s, customerId) => s.app.services.sales.common.customerBalance(customerId);

module.exports = { seedSal, L, postInvoice, postReceipt, approvedOrder, gl, pool, arBal, key, B };
