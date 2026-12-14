'use strict';
/*
 * انحدار v1.2.1 — FIX-03 (P1): هبوط قيمة/تحسين رأسمالي بتاريخ رجعي بعد تشغيل إهلاك لاحق كان يُقبل ويُقاس على قيمة أكتوبر،
 * ولا يُعاد احتساب إهلاك الأشهر بين تاريخ المستند وآخر إهلاك.
 * المطلوب: رفض المستند الذي يغيّر قيمة الأصل بتاريخ يسبق آخر إهلاك/حركة مؤثرة، مع قبول المستندات الصحيحة زمنيًا،
 * وعدم تكرار قيود الإهلاك، وتطابق المجمع والقيمة الدفترية مع الأستاذ.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { startReady } = require('../../helpers');
const { ok } = require('../../ledger-helpers');
const { seedFa, acquired, runDep, key, F } = require('../../fa-helpers');

const E = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);
const draftPost = async (s, seg, body) => { const d = ok(await s.admin.post(`${F}/${seg}`, body)); return { id: d.id, res: await s.admin.post(`${F}/${seg}/${d.id}/post`, { idempotencyKey: key() }) }; };
const gl = (s, accountId) => {
  const r = s.app.db.prepare("SELECT dec_sum(debit) d, dec_sum(credit) c FROM gl_entries WHERE account_id = ? AND source_type <> 'carry_forward'").get(accountId);
  return s.app.services.decimal.canonical(s.app.services.decimal.sub(r.d || '0', r.c || '0'));
};
function sound(s) {
  const integ = s.app.services.ledger.integrity();
  assert.equal(integ.ok, true, JSON.stringify(integ.problems.slice(0, 5)));
}

test('FIX-03 — هبوط قيمة بتاريخ يسبق آخر إهلاك يُرفض (ولا قيد)، وبعد آخر إهلاك يُقبل', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedFa(s); const a = s.admin;
  const x = await acquired(s, seed, { code: 'FX3', cost: '12000', date: '2026-01-01' });
  ok(await runDep(s, '2026-10'));   // يناير–أكتوبر
  const before = ok(await a.get(`${F}/assets/${x.id}`));
  const journals = s.app.db.prepare('SELECT count(*) n FROM fa_journals').get().n;
  const bad = await draftPost(s, 'impairments', { assetId: x.id, docDate: '2026-03-01', recoverableAmount: '5000', reason: 'تراجع الطلب' });
  assert.equal(bad.res.status, 409);
  assert.equal(E(bad.res), 'FA_BACKDATED_VALUE_CHANGE');
  assert.equal(bad.res.body.error.details.lastMovementDate, '2026-10-31');
  assert.match(bad.res.body.error.message, /[؀-ۿ]/);
  const after = ok(await a.get(`${F}/assets/${x.id}`));
  assert.deepEqual([after.nbv, after.accum, after.impairment], [before.nbv, before.accum, before.impairment]);
  assert.equal(s.app.db.prepare('SELECT count(*) n FROM fa_journals').get().n, journals, 'لا قيد');
  assert.equal(gl(s, seed.FA.impLoss.id), '0');
  // بعد آخر إهلاك (نوفمبر): مقبول، ويقاس على الدفترية بعد إهلاك نوفمبر حتى تاريخه دون تكرار
  const good = await draftPost(s, 'impairments', { assetId: x.id, docDate: '2026-11-15', recoverableAmount: '5000', reason: 'تراجع الطلب' });
  assert.equal(good.res.status, 200, good.res.text);
  const lines = s.app.db.prepare('SELECT from_date, to_date FROM fa_dep_lines WHERE asset_id = ? AND active = 1 ORDER BY from_date').all(x.id);
  for (let i = 1; i < lines.length; i++) assert.ok(lines[i].from_date > lines[i - 1].to_date, 'لا إهلاك متداخل/مكرر');
  sound(s);
});

test('FIX-03 — تحسين رأسمالي وعكس هبوط بتاريخ رجعي يُرفضان؛ والصيانة (مصروف لا يمس القيمة) بتاريخ قديم مقبولة', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedFa(s); const a = s.admin;
  const x = await acquired(s, seed, { code: 'FX3B', cost: '12000', date: '2026-01-01' });
  ok(await runDep(s, '2026-06'));
  const imp = await draftPost(s, 'impairments', { assetId: x.id, docDate: '2026-07-01', recoverableAmount: '8000', reason: 'تراجع الطلب' });
  assert.equal(imp.res.status, 200, imp.res.text);
  ok(await runDep(s, '2026-10'));
  const cost0 = ok(await a.get(`${F}/assets/${x.id}`)).cost;
  const im = await draftPost(s, 'improvements', { assetId: x.id, docDate: '2026-04-01', capitalize: true, improvementType: 'capacity_increase', amount: '1000', counterAccountId: seed.A.opening.id, reason: 'رفع الطاقة' });
  assert.equal(E(im.res), 'FA_BACKDATED_VALUE_CHANGE');
  assert.equal(ok(await a.get(`${F}/assets/${x.id}`)).cost, cost0);
  const rv = await draftPost(s, 'impairment-reversals', { assetId: x.id, docDate: '2026-08-01', recoverableAmount: '99999', reason: 'تعافي السوق' });
  assert.equal(E(rv.res), 'FA_BACKDATED_VALUE_CHANGE');
  // صيانة تشغيلية بتاريخ قديم: لا تغيّر قيمة الأصل ⇒ لا يمنعها الحارس
  const mt = await draftPost(s, 'improvements', { assetId: x.id, docDate: '2026-04-02', capitalize: false, improvementType: 'maintenance', amount: '300', counterAccountId: seed.A.opening.id, expenseAccountId: seed.FA.maintenance.id });
  assert.equal(mt.res.status, 200, mt.res.text);
  // تحسين صحيح زمنيًا
  const ok2 = await draftPost(s, 'improvements', { assetId: x.id, docDate: '2026-11-01', capitalize: true, improvementType: 'capacity_increase', amount: '1000', counterAccountId: seed.A.opening.id, reason: 'رفع الطاقة' });
  assert.equal(ok2.res.status, 200, ok2.res.text);
  sound(s);
});
