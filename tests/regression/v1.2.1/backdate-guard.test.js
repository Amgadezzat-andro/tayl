'use strict';
/*
 * انحدار v1.2.1 — الحارس الموحد للتواريخ الرجعية (services.backdate): مبني على الأثر المحاسبي لا على قِدم المستند.
 * التصنيع والأصول تغطيهما اختبارات FIX-01 وFIX-03؛ هنا: سلوك الخدمة نفسها، والخزينة (حركة داخل تسوية بنكية معتمدة ترفض، وبعدها تقبل،
 * وبعد إعادة فتح التسوية تقبل)، وأن المستندات القديمة غير المؤثرة لا تُمنع.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { startReady } = require('../../helpers');
const { ok } = require('../../ledger-helpers');
const { seedTrs, key, C } = require('../../trs-helpers');

const E = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);

test('الحارس الموحد: آخر حركة مؤثرة من عدة مصادر، والتاريخ المساوي مقبول افتراضيًا، والتفاصيل تشرح سبب الرفض', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const g = s.app.services.backdate;
  const src = (d, kind) => ({ kind, sql: 'SELECT ? d', params: [d] });
  assert.equal(g.latest([src(null, 'x')]), null);
  assert.deepEqual(g.latest([src('2026-03-01', 'a'), src('2026-05-01', 'b'), src(null, 'c')]), { date: '2026-05-01', kind: 'b' });
  assert.ok(g.assert({ date: '2026-05-01', code: 'X_BACKDATED', message: 'رسالة', sources: [src('2026-05-01', 'b')] }));
  assert.equal(g.assert({ date: '2026-01-01', code: 'X_BACKDATED', message: 'رسالة', sources: [src(null, 'b')] }), null, 'لا حركات مؤثرة ⇒ لا منع');
  assert.throws(() => g.assert({ date: '2026-04-30', code: 'X_BACKDATED', message: 'رسالة', entity: { order: 'MO-1' }, sources: [src('2026-03-01', 'a'), src('2026-05-01', 'b')] }),
    (e) => e.status === 409 && e.code === 'X_BACKDATED' && e.details.lastMovementDate === '2026-05-01' && e.details.lastMovementKind === 'b' && e.details.order === 'MO-1');
  assert.throws(() => g.assert({ date: '2026-05-01', allowEqual: false, code: 'X', message: 'م', sources: [src('2026-05-01', 'b')] }), (e) => e.code === 'X');
});

test('الخزينة: حركة بتاريخ داخل تسوية بنكية معتمدة تُرفض (لكل مسار: سند/تحويل/عكس)، وبعد تاريخها تُقبل، وبعد إعادة فتح التسوية تُقبل', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedTrs(s); const a = s.admin;
  const T = seed.TR.egp.id;   // بنك جنيه برصيد افتتاحي 50,000 في 11/01 (إيداع غير ظاهر في كشف رصيده صفر ⇒ يفسّر الفرق)
  const rec = ok(await a.post(`${C}/reconciliations`, { treasuryId: T, asOf: '2026-11-10', statementBalance: '0' }));
  ok(await a.post(`${C}/reconciliations/${rec.id}/approve`, {}));
  const body = (date, amount = '100') => ({ treasuryId: T, voucherDate: date, purpose: 'رسوم', method: 'transfer', reference: 'R-' + date, amount, counterAccountId: seed.X.fees.id });
  const tryPost = async (b) => { const v = ok(await a.post(`${C}/payments`, b)); return a.post(`${C}/payments/${v.id}/post`, { idempotencyKey: key() }); };
  const bad = await tryPost(body('2026-11-08'));
  assert.equal(E(bad), 'TREASURY_RECONCILED_PERIOD');
  assert.equal(bad.body.error.details.lastMovementDate, '2026-11-10');
  assert.equal(E(await tryPost(body('2026-11-10'))), 'TREASURY_RECONCILED_PERIOD', 'يوم التسوية نفسه ضمنها');
  // تحويل من البنك بتاريخ داخل التسوية
  const x = ok(await a.post(`${C}/transfers`, { fromTreasuryId: T, toTreasuryId: seed.TR.cash.id, transferDate: '2026-11-09', amount: '10', inTransit: false }));
  ok(await a.post(`${C}/transfers/${x.id}/approve`, {}));
  assert.equal(E(await a.post(`${C}/transfers/${x.id}/post`, { idempotencyKey: key() })), 'TREASURY_RECONCILED_PERIOD');
  // بعد تاريخ التسوية: مقبول (المستند القديم غير المؤثر لا يُمنع)
  const okPay = await tryPost(body('2026-11-11'));
  assert.equal(okPay.status, 200, okPay.text);
  // عكسه بتاريخ داخل التسوية مرفوض؛ بتاريخه مقبول
  assert.equal(E(await a.post(`${C}/payments/${okPay.body.document.id}/reverse`, { reason: 'خطأ', date: '2026-11-10', idempotencyKey: key() })), 'REVERSAL_DATE');
  // إعادة فتح التسوية (صلاحية وسبب) ⇒ الحركة الرجعية تُقبل
  ok(await a.post(`${C}/reconciliations/${rec.id}/reopen`, { reason: 'إضافة رسوم بنكية متأخرة' }));
  assert.equal((await tryPost(body('2026-11-08'))).status, 200);
  const integ = s.app.services.ledger.integrity();
  assert.equal(integ.ok, true, JSON.stringify(integ.problems.slice(0, 5)));
});
