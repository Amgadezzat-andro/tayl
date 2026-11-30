'use strict';
/* بيانات اختبارية مشتركة لاختبارات المرحلة 8 (الخزينة والبنوك). ليست بيانات حقيقية. */
const crypto = require('node:crypto');
const { ok } = require('./ledger-helpers');
const { seedPur } = require('./pur-helpers');

const key = () => 'trs-' + crypto.randomUUID();
const C = '/api/cash-bank';
const D0 = '2026-11-01';

/**
 * فوق بيانات المشتريات: حسابات الخزينة (شيكات تحت التحصيل، شيكات صادرة، تحويلات بالطريق، رسوم بنكية، مقبوضات غير مخصصة)،
 * بنك جنيه HQ وخزينة الإسكندرية، سعر دولار 50 من 2026-11-01، والربط المحاسبي. خزينة HQ بلا سحب على المكشوف،
 * وأرصدة افتتاحية بسندات قبض افتتاحية مرحّلة (لا تعديل مباشر للرصيد): خزينة HQ 10,000 وبنك الجنيه 50,000.
 */
async function seedTrs(s) {
  const seed = await seedPur(s);
  const a = s.admin;
  const acc = (b) => a.post('/api/accounts', b).then(ok);
  const g = seed.groups;
  const X = {
    bankEgp: await acc({ code: '1104', nameAr: 'بنك جنيه', nameEn: 'EGP bank', parentId: g.assets.id }),
    cashAlx: await acc({ code: '1105', nameAr: 'خزينة الإسكندرية', nameEn: 'Alexandria cash', parentId: g.assets.id }),
    bankAlx: await acc({ code: '1106', nameAr: 'بنك الإسكندرية', nameEn: 'Alexandria bank', parentId: g.assets.id }),
    chequesIn: await acc({ code: '1310', nameAr: 'شيكات تحت التحصيل', nameEn: 'Cheques under collection', parentId: g.assets.id }),
    transit: await acc({ code: '1320', nameAr: 'تحويلات بالطريق', nameEn: 'Transfers in transit', parentId: g.assets.id }),
    chequesOut: await acc({ code: '2110', nameAr: 'شيكات صادرة مستحقة', nameEn: 'Cheques payable', parentId: g.liab.id }),
    unallocated: await acc({ code: '2120', nameAr: 'مقبوضات غير مخصصة', nameEn: 'Unallocated receipts', parentId: g.liab.id }),
    fees: await acc({ code: '6501', nameAr: 'رسوم بنكية', nameEn: 'Bank fees', parentId: g.expenses.id }),
    interest: await acc({ code: '4301', nameAr: 'فوائد دائنة', nameEn: 'Interest income', parentId: g.revenue.id }),
  };
  ok(await a.post(`/api/currencies/${seed.usd.id}/rates`, { rateType: 'average', effectiveDate: D0, rate: '50' }));
  ok(await a.put(`${C}/settings`, { accounts: { chequesInAccountId: X.chequesIn.id, chequesOutAccountId: X.chequesOut.id, transitAccountId: X.transit.id, bankFeesAccountId: X.fees.id,
    fxGainAccountId: seed.A.fxGain.id, fxLossAccountId: seed.A.fxLoss.id, unallocatedAccountId: X.unallocated.id } }));
  const tr = (b) => a.post('/api/treasuries', b).then(ok);
  const TR = {
    ...seed.TR,
    egp: await tr({ code: 'BANK-EGP', nameAr: 'بنك جنيه', nameEn: 'EGP bank', kind: 'bank', bankName: 'بنك اختبار', accountNumber: '5566778899', branchId: seed.hq.id, currencyId: seed.egp.id, accountId: X.bankEgp.id }),
    alx: await tr({ code: 'CASH-ALX', nameAr: 'خزينة الإسكندرية', nameEn: 'Alexandria cash', kind: 'cash', branchId: seed.alx.id, currencyId: seed.egp.id, accountId: X.cashAlx.id }),
    alxBank: await tr({ code: 'BANK-ALX', nameAr: 'بنك الإسكندرية', nameEn: 'Alexandria bank', kind: 'bank', bankName: 'بنك اختبار', branchId: seed.alx.id, currencyId: seed.egp.id, accountId: X.bankAlx.id }),
  };
  ok(await a.put(`${C}/profiles/${TR.cash.id}`, { allowOverdraft: false }));
  ok(await a.put(`${C}/profiles/${TR.usd.id}`, { allowOverdraft: false }));
  const opening = async (t, amount) => post(s, 'receipt', { treasuryId: t.id, voucherDate: D0, purpose: 'رصيد افتتاحي', method: 'cash', amount, counterAccountId: seed.A.opening.id, isOpening: true });
  await opening(TR.cash, '10000');
  await opening(TR.egp, '50000');
  return { ...seed, X, TR };
}
/** مسودة سند ثم ترحيل؛ يعيد المستند المرحّل. */
async function post(s, kind, body, { client = s.admin, extra = {} } = {}) {
  const v = ok(await client.post(`${C}/${kind}s`, body));
  return ok(await client.post(`${C}/${kind}s/${v.id}/post`, { idempotencyKey: key(), ...extra })).document;
}
async function transfer(s, body, { client = s.admin, receive = false } = {}) {
  const x = ok(await client.post(`${C}/transfers`, body));
  ok(await client.post(`${C}/transfers/${x.id}/approve`, {}));
  let d = ok(await client.post(`${C}/transfers/${x.id}/post`, { idempotencyKey: key() })).document;
  if (receive) d = ok(await client.post(`${C}/transfers/${x.id}/receive`, { idempotencyKey: key() })).document;
  return d;
}
/** رصيد حساب في الأستاذ (مدين − دائن، بالأساسية). */
const gl = (s, accountId) => {
  const r = s.app.db.prepare("SELECT dec_sum(debit) d, dec_sum(credit) c FROM gl_entries WHERE account_id = ? AND source_type <> 'carry_forward'").get(accountId);
  return s.app.services.decimal.canonical(s.app.services.decimal.sub(r.d || '0', r.c || '0'));
};
const book = (s, treasuryId) => s.app.services.cashBank.bookBalance(treasuryId).fc;
const csv = (rows) => Buffer.from(['date,description,reference,amount', ...rows.map((r) => r.join(','))].join('\n'), 'utf8').toString('base64');

module.exports = { seedTrs, post, transfer, gl, book, csv, key, C, D0 };
