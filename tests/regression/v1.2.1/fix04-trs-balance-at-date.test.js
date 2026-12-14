'use strict';
/*
 * انحدار v1.2.1 — FIX-04 (P1): الرصيد المتاح للخزينة كان يُفحص على الإجمالي الحالي لا على تاريخ المستند.
 * السيناريو: رصيد 10,000؛ قبض 5,000 في 25 نوفمبر؛ صرف 12,000 بتاريخ 10 نوفمبر ⇒ كان يُقبل (الرصيد في 10/11 = −2,000).
 * المطلوب: المتاح = أقل رصيد من تاريخ المستند فصاعدًا (القبض اللاحق لا يغطي صرفًا سابقًا، والصرف الرجعي لا يجعل رصيدًا لاحقًا سالبًا)،
 * لكل خزينة بعملتها وفرعها، مع احترام السحب على المكشوف، وعلى السندات والتحويلات ودفعات الموردين وصرف الشيكات.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { startReady } = require('../../helpers');
const { ok } = require('../../ledger-helpers');
const { seedTrs, post, transfer, key, C } = require('../../trs-helpers');

const E0 = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);
// المدير العام يملك صلاحية تجاوز المكشوف ⇒ يُطلب منه سبب بدل الرفض النهائي؛ كلاهما منع للترحيل بنفس تفاصيل المتاح
const E = (r) => (E0(r) === 'OVERDRAFT_REASON_REQUIRED' ? 'INSUFFICIENT_BALANCE' : E0(r));
const pay = (seed, treasury, date, amount) => ({ treasuryId: treasury.id, voucherDate: date, purpose: 'مصروف', method: 'cash', amount, counterAccountId: seed.X.fees.id });
const rec = (seed, treasury, date, amount) => ({ treasuryId: treasury.id, voucherDate: date, purpose: 'إيراد', method: 'cash', amount, counterAccountId: seed.X.interest.id });
async function tryPost(s, kind, body) {
  const v = ok(await s.admin.post(`${C}/${kind}s`, body));
  return s.admin.post(`${C}/${kind}s/${v.id}/post`, { idempotencyKey: key() });
}

test('FIX-04 — صرف بتاريخ سابق يتجاوز الرصيد في تاريخه يُرفض رغم قبض لاحق؛ والصرف الصحيح بتاريخ سابق مقبول', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedTrs(s);
  await post(s, 'receipt', rec(seed, seed.TR.cash, '2026-11-25', '5000'));     // الرصيد الحالي 15,000
  const bad = await tryPost(s, 'payment', pay(seed, seed.TR.cash, '2026-11-10', '12000'));
  assert.equal(E(bad), 'INSUFFICIENT_BALANCE');
  assert.equal(bad.body.error.details.available, '10000');
  assert.equal(bad.body.error.details.asOf, '2026-11-10');
  // صرف صحيح بتاريخ سابق
  const good = await tryPost(s, 'payment', pay(seed, seed.TR.cash, '2026-11-10', '9000'));
  assert.equal(good.status, 200, good.text);
  const integ = s.app.services.ledger.integrity();
  assert.equal(integ.ok, true, JSON.stringify(integ.problems.slice(0, 5)));
});

test('FIX-04 — صرف رجعي لا يجعل رصيدًا لاحقًا سالبًا، وعدة حركات في نفس اليوم', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedTrs(s);
  await post(s, 'payment', pay(seed, seed.TR.cash, '2026-11-20', '8000'));     // 10,000 ⇒ 2,000 في 20/11
  // 4,000 في 10/11: الرصيد في 10/11 = 6,000 لكن في 20/11 = −2,000 ⇒ يُرفض
  const bad = await tryPost(s, 'payment', pay(seed, seed.TR.cash, '2026-11-10', '4000'));
  assert.equal(E(bad), 'INSUFFICIENT_BALANCE');
  assert.equal(bad.body.error.details.available, '2000');
  // نفس اليوم: 1,500 ثم 600 في 21/11 (المتاح 2,000) ⇒ الثاني يُرفض
  assert.equal((await tryPost(s, 'payment', pay(seed, seed.TR.cash, '2026-11-21', '1500'))).status, 200);
  assert.equal(E(await tryPost(s, 'payment', pay(seed, seed.TR.cash, '2026-11-21', '600'))), 'INSUFFICIENT_BALANCE');
  assert.equal((await tryPost(s, 'payment', pay(seed, seed.TR.cash, '2026-11-21', '500'))).status, 200);
});

test('FIX-04 — التحويلات بين الخزائن والعملات المختلفة تُفحص بالرصيد في تاريخها', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedTrs(s);
  await post(s, 'receipt', rec(seed, seed.TR.cash, '2026-11-25', '5000'));
  const x = ok(await s.admin.post(`${C}/transfers`, { fromTreasuryId: seed.TR.cash.id, toTreasuryId: seed.TR.alx.id, transferDate: '2026-11-10', amount: '12000' }));
  ok(await s.admin.post(`${C}/transfers/${x.id}/approve`, {}));
  assert.equal(E(await s.admin.post(`${C}/transfers/${x.id}/post`, { idempotencyKey: key() })), 'INSUFFICIENT_BALANCE');
  await transfer(s, { fromTreasuryId: seed.TR.cash.id, toTreasuryId: seed.TR.alx.id, transferDate: '2026-11-10', amount: '3000' });
  // الدولار: قبض 100 في 20/11، صرف 50 بتاريخ 10/11 ⇒ لا رصيد دولاري في 10/11
  await post(s, 'receipt', rec(seed, seed.TR.usd, '2026-11-20', '100'));
  const usd = await tryPost(s, 'payment', pay(seed, seed.TR.usd, '2026-11-10', '50'));
  assert.equal(E(usd), 'INSUFFICIENT_BALANCE');
  assert.equal((await tryPost(s, 'payment', pay(seed, seed.TR.usd, '2026-11-21', '50'))).status, 200);
  // السحب على المكشوف المسموح يُحترم بالتاريخ أيضًا (حد 1,000)
  ok(await s.admin.put(`${C}/profiles/${seed.TR.alx.id}`, { allowOverdraft: true, overdraftLimit: '1000' }));
  // (التحويل إلى الإسكندرية بين فرعين بالطريق ولم يُستلم ⇒ رصيدها في 11/11 صفر)
  assert.equal((await tryPost(s, 'payment', pay(seed, seed.TR.alx, '2026-11-11', '800'))).status, 200);     // 0 − 800 = −800 ضمن الحد
  assert.equal(E(await tryPost(s, 'payment', pay(seed, seed.TR.alx, '2026-11-11', '300'))), 'INSUFFICIENT_BALANCE');
  const integ = s.app.services.ledger.integrity();
  assert.equal(integ.ok, true, JSON.stringify(integ.problems.slice(0, 5)));
});
