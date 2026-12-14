'use strict';
/*
 * انحدار v1.2.1 — FIX-01 (P0): استلام إنتاج تام بتاريخ أسبق من حركات صرف لاحقة كان يسحب تكلفة فترة لاحقة ويترك WIP سالبًا تاريخيًا.
 * السيناريو: أمر 10 يناير، صرف خامات 10 نوفمبر، استلام نهائي 15 أكتوبر ⇒ يُرفض. ثم الترتيب الزمني الصحيح ⇒ ينجح، وWIP صفر، والسلامة سليمة.
 * وأيضًا: لا صرف/عمالة بتاريخ يسبق استلامًا مرحّلًا، ولا عكس مدخلات بعد استلام نهائي يترك WIP سالبًا.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { startReady } = require('../../helpers');
const { ok } = require('../../ledger-helpers');
const { seedMfg, approvedOrder, postMaterial, wip, key, B } = require('../../mfg-helpers');

const E = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);
const wipGlAsOf = (s, accountId, asOf) => {
  const r = s.app.db.prepare("SELECT dec_sum(debit) d, dec_sum(credit) c FROM gl_entries WHERE account_id = ? AND posting_date <= ? AND source_type <> 'carry_forward'").get(accountId, asOf);
  return s.app.services.decimal.canonical(s.app.services.decimal.sub(r.d || '0', r.c || '0'));
};

test('FIX-01 — الاستلام النهائي بتاريخ يسبق صرفًا مرحّلًا يُرفض برسالة واضحة، والترتيب الصحيح ينجح', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedMfg(s); const a = s.admin;
  const o = await approvedOrder(s, seed, { productItemId: seed.I.syrup.id, qtyRequired: '50', outputWarehouseId: seed.W.raw.id, orderDate: '2026-01-10' });
  await postMaterial(s, { orderId: o.id, docDate: '2026-11-10', fromStandard: true });
  const wipBefore = wip(s, o.id);
  assert.ok(s.app.services.decimal.gt(wipBefore, '0'));

  // السيناريو الخاطئ: استلام نهائي 15 أكتوبر
  const bad = await a.post(`${B}/receipts`, { orderId: o.id, receiptDate: '2026-10-15', isFinal: true, lines: [{ qty: '50' }], idempotencyKey: key() });
  assert.equal(bad.status, 409, 'يجب رفض الاستلام بتاريخ رجعي');
  assert.equal(E(bad), 'MFG_BACKDATED_RECEIPT');
  assert.equal(bad.body.error.details.lastMovementDate, '2026-11-10');
  assert.match(bad.body.error.message, /[؀-ۿ]/, 'رسالة عربية');
  // لا أثر: WIP كما هو، ولا رصيد سالب في الأستاذ في 31 أكتوبر
  assert.equal(wip(s, o.id), wipBefore);
  assert.equal(wipGlAsOf(s, seed.MA.wip.id, '2026-10-31'), '0');
  // المعاينة أيضًا ترفض (لا تكلفة محسوبة من حركات لاحقة)
  assert.equal(E(await a.post(`${B}/receipts/preview`, { orderId: o.id, receiptDate: '2026-10-15', isFinal: true, lines: [{ qty: '50' }] })), 'MFG_BACKDATED_RECEIPT');

  // الترتيب الصحيح: الاستلام بعد الصرف
  const good = ok(await a.post(`${B}/receipts`, { orderId: o.id, receiptDate: '2026-11-12', isFinal: true, lines: [{ qty: '50' }], idempotencyKey: key() }));
  assert.equal(good.relieved, wipBefore);
  assert.equal(wip(s, o.id), '0');
  assert.equal(wipGlAsOf(s, seed.MA.wip.id, '2026-11-12'), '0');
  const integ = s.app.services.ledger.integrity();
  assert.equal(integ.ok, true, JSON.stringify(integ.problems.slice(0, 5)));
});

test('FIX-01 — مدخلات بتاريخ يسبق استلامًا مرحّلًا تُرفض، وعكس المدخلات بعد استلام نهائي لا يترك WIP سالبًا، والتواريخ الصحيحة مقبولة', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedMfg(s); const a = s.admin;
  const o = await approvedOrder(s, seed, { productItemId: seed.I.syrup.id, qtyRequired: '50', outputWarehouseId: seed.W.raw.id });
  const iss = await postMaterial(s, { orderId: o.id, docDate: '2026-11-02', fromStandard: true });
  // عمالة بنفس يوم الصرف وبعده مقبولة (لا تمس شيئًا محسوبًا)
  ok(await a.post(`${B}/time`, { orderId: o.id, operationId: o.operations[0].id, entryDate: '2026-11-03', laborHours: '2', idempotencyKey: key() }));
  ok(await a.post(`${B}/receipts`, { orderId: o.id, receiptDate: '2026-11-05', lines: [{ qty: '20' }], idempotencyKey: key() }));   // جزئي
  // عمالة بتاريخ يسبق الاستلام الجزئي ⇒ تغيّر تكلفة استلام محسوبة ⇒ ترفض
  const t1 = await a.post(`${B}/time`, { orderId: o.id, operationId: o.operations[0].id, entryDate: '2026-11-04', laborHours: '1', idempotencyKey: key() });
  assert.equal(E(t1), 'MFG_BACKDATED_INPUT');
  assert.equal(t1.body.error.details.lastMovementDate, '2026-11-05');
  // بعد الاستلام مقبولة
  ok(await a.post(`${B}/time`, { orderId: o.id, operationId: o.operations[0].id, entryDate: '2026-11-06', laborHours: '1', idempotencyKey: key() }));
  ok(await a.post(`${B}/receipts`, { orderId: o.id, receiptDate: '2026-11-07', isFinal: true, lines: [{ qty: '30' }], idempotencyKey: key() }));
  assert.equal(wip(s, o.id), '0');
  // عكس الصرف بعد الاستلام النهائي ⇒ WIP سالب ⇒ يُرفض (يُعكس الاستلام أولًا)
  const rv = await a.post(`${B}/materials/${iss.id}/reverse`, { reason: 'تصحيح', idempotencyKey: key() });
  assert.equal(E(rv), 'MFG_WIP_NEGATIVE');
  assert.equal(wip(s, o.id), '0');
  const integ = s.app.services.ledger.integrity();
  assert.equal(integ.ok, true, JSON.stringify(integ.problems.slice(0, 5)));
});
