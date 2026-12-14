'use strict';
/*
 * انحدار v1.2.1 — ملاحظات المراجعة النهائية للكود قبل التسليم:
 *  1) سبب تغيير الحساب الوسيط القصير/الطويل ⇒ خطأ تحقق 400 (لا خطأ قاعدة 500).
 *  2) تغيير حساب «بضاعة بالطريق» في المخزون بعد تحويل بين فرعين لا يُنشئ فرقًا وهميًا (السطور منسوبة لحسابها).
 *  3) عكس إضافة بالمتوسط على حساب مخزون «مركز التكلفة إلزامي» ينجح (سطر الفرق يحمل المركز).
 *  4) تصحيح البيانات القديمة: قيد يدوي سابق على حساب صار حساب مراقبة يُصحَّح بعكسه (العكس مسموح) فتعود السلامة.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { startReady } = require('../../helpers');
const { ok } = require('../../ledger-helpers');
const { seedTrs, C } = require('../../trs-helpers');
const { seedInv, postNewDoc, receipt, issue, pool, key } = require('../../inv-helpers');
const { seedSal, B: SB } = require('../../sal-helpers');

const E = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);
const sound = (s) => { const r = s.app.services.ledger.integrity(); assert.equal(r.ok, true, JSON.stringify(r.problems.slice(0, 4))); };

test('مراجعة 1 — سبب تغيير الحساب الوسيط يُتحقق منه (3–500) بخطأ 400', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedTrs(s); const a = s.admin;
  const n = ok(await a.post('/api/accounts', { code: '1396', nameAr: 'وسيط', nameEn: 'Intermediary', parentId: seed.groups.assets.id }));
  const short = await a.put(`${C}/settings`, { accounts: { chequesOutAccountId: n.id }, changeReason: 'ok' });
  assert.equal(short.status, 400); assert.equal(short.body.error.details.fields.changeReason, 'TOO_SHORT');
  const long = await a.put(`${C}/settings`, { accounts: { chequesOutAccountId: n.id }, changeReason: 'x'.repeat(501), transferBalances: true });
  assert.equal(long.status, 400); assert.equal(long.body.error.details.fields.changeReason, 'TOO_LONG');
  assert.equal(ok(await a.get(`${C}/settings`)).accounts.chequesOutAccountId, seed.X.chequesOut.id);
});

test('مراجعة 2 — تغيير حساب بضاعة بالطريق بعد تحويل بين فرعين لا ينشئ فرقًا وهميًا', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedInv(s); const a = s.admin;
  await receipt(s, seed, { date: '2026-03-01', lines: [{ itemId: seed.I.sugar.id, qty: '50', unitCost: '10' }] });
  await postNewDoc(s, { docType: 'transfer_out', warehouseId: seed.W.raw.id, toWarehouseId: seed.W.alx.id, docDate: '2026-03-02', lines: [{ itemId: seed.I.sugar.id, qty: '40' }] });
  const tl = ok(await a.get('/api/inventory/transfers')).rows[0];
  ok(await a.post(`/api/inventory/transfers/${tl.transferId}/receive`, { date: '2026-03-03', lines: [{ transferLineId: tl.transferLineId, qty: '40' }], idempotencyKey: key() }));
  sound(s);
  const t2 = ok(await a.post('/api/accounts', { code: '1209', nameAr: 'بالطريق 2', nameEn: 'Transit 2', parentId: seed.groups.assets.id }));
  ok(await a.put('/api/inventory/settings', { transitAccountId: t2.id }));
  sound(s);
});

test('مراجعة 3 — عكس إضافة بالمتوسط على حساب مخزون بمركز تكلفة إلزامي ينجح', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedInv(s); const a = s.admin;
  ok(await a.put(`/api/accounts/${seed.A.inventory.id}`, { costCenterPolicy: 'required' }));
  ok(await a.put(`/api/accounts/${seed.A.adjustment.id}`, { costCenterPolicy: 'required' }));
  const cc = seed.cc1.id;
  await postNewDoc(s, { docType: 'receipt', warehouseId: seed.W.raw.id, docDate: '2026-02-01', counterAccountId: seed.A.grni.id, costCenterId: cc, lines: [{ itemId: seed.I.sugar.id, qty: '10', unitCost: '1' }] });
  const r2 = await postNewDoc(s, { docType: 'receipt', warehouseId: seed.W.raw.id, docDate: '2026-02-02', counterAccountId: seed.A.grni.id, costCenterId: cc, lines: [{ itemId: seed.I.sugar.id, qty: '10', unitCost: '3' }] });
  await issue(s, seed, { date: '2026-02-03', lines: [{ itemId: seed.I.sugar.id, qty: '5' }], extra: { costCenterId: cc } });
  const rv = await a.post(`/api/inventory/documents/${r2.id}/reverse`, { reason: 'تصحيح', date: '2026-02-20' });
  assert.equal(rv.status, 200, rv.text);
  assert.deepEqual(pool(s, seed.I.sugar.id, seed.W.raw.id), { qty: '5', value: '10' });
  sound(s);
});

test('مراجعة 4 — قيد يدوي قديم على حساب صار حساب مراقبة يُصحَّح بعكسه (العكس مسموح) فتعود السلامة', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin;
  const legacy = ok(await a.post('/api/accounts', { code: '1113', nameAr: 'عملاء سابقون', nameEn: 'Old customers', parentId: seed.groups.assets.id }));
  const j = ok(await a.post('/api/journal', { branchId: seed.hq.id, entryDate: '2026-11-01', description: 'رصيد سابق', lines: [{ accountId: legacy.id, debit: '700' }, { accountId: seed.A.opening.id, credit: '700' }] }));
  ok(await a.post(`/api/journal/${j.id}/post`, {}));
  ok(await a.put(`${SB}/customers/${seed.CU.local.id}`, { arAccountId: legacy.id }));
  assert.equal(s.app.services.ledger.integrity().ok, false);
  // القيد اليدوي المصحِّح ممنوع، لكن عكس القيد الأصلي مسموح
  const fix = ok(await a.post('/api/journal', { branchId: seed.hq.id, entryDate: '2026-11-02', description: 'تصحيح', lines: [{ accountId: legacy.id, credit: '700' }, { accountId: seed.A.opening.id, debit: '700' }] }));
  assert.equal(E(await a.post(`/api/journal/${fix.id}/post`, {})), 'CONTROL_ACCOUNT_MANUAL');
  ok(await a.post(`/api/journal/${j.id}/reverse`, { reason: 'رصيد غير موثق في دفتر العملاء — يُدخل كفاتورة افتتاحية', date: '2026-11-02' }));
  sound(s);
});
