'use strict';
/*
 * انحدار v1.2.1 — FIX-05 (P1): تغيير حسابات الوسيط (شيكات/تحويلات بالطريق) أثناء وجود بنود مفتوحة كان يترك رصيدًا في الحساب القديم
 * (1,000) ورصيدًا معاكسًا في الجديد (−1,000) بعد التحصيل، وفحص السلامة يقول «سليم».
 * المطلوب: المنع في الخادم (وليس الواجهة فقط) عند وجود بنود مفتوحة/رصيد، أو نقل موثق للرصيد بقيد وسبب وسجل؛ والسماح بلا بنود.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { startReady, makeUser } = require('../../helpers');
const { ok } = require('../../ledger-helpers');
const { seedTrs, post, transfer, gl, key, C } = require('../../trs-helpers');

const E = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);
const acc = (s, seed, code) => s.admin.post('/api/accounts', { code, nameAr: 'حساب وسيط ' + code, nameEn: 'Intermediary ' + code, parentId: seed.groups.assets.id }).then(ok);
const integ = (s) => { const r = s.app.services.ledger.integrity(); assert.equal(r.ok, true, JSON.stringify(r.problems.slice(0, 5))); };

test('FIX-05 — تغيير الحساب دون حركات مسموح ويُسجَّل؛ ومن مستخدم بلا صلاحية يُرفض', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedTrs(s);
  const n1 = await acc(s, seed, '1391');
  const r = ok(await s.admin.put(`${C}/settings`, { accounts: { chequesOutAccountId: n1.id }, changeReason: 'إعادة تنظيم الدليل' }));
  assert.equal(r.accounts.chequesOutAccountId, n1.id);
  const h = ok(await s.admin.get(`${C}/settings/account-changes`)).items;
  assert.equal(h[0].setting, 'cheques_out_account_id'); assert.equal(h[0].to, '1391'); assert.equal(h[0].by, 'admin'); assert.deepEqual(h[0].journals, []);
  const clerk = await makeUser(s, { username: 'trsclerk', permissions: ['treasury.view', 'treasury_settings.manage'], allBranches: true });
  assert.equal(E(await clerk.client.put(`${C}/settings`, { accounts: { chequesOutAccountId: seed.X.chequesOut.id } })), 'FORBIDDEN');
});

test('FIX-05 — شيك مفتوح: التغيير المباشر من API يُرفض؛ النقل الموثق ينقل الرصيد بقيد ويبقى كل حساب مطابقًا بعد التحصيل', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedTrs(s); const a = s.admin;
  const v = await post(s, 'receipt', { treasuryId: seed.TR.egp.id, voucherDate: '2026-11-03', partyName: 'عميل', purpose: 'تحصيل بشيك', method: 'cheque', chequeNo: 'CH-1', chequeBank: 'بنك',
    chequeDueDate: '2026-11-20', amount: '1000', counterAccountId: seed.X.interest.id });
  const cheque = ok(await a.get(`${C}/receipts/${v.id}`)).cheque;
  assert.equal(gl(s, seed.X.chequesIn.id), '1000');
  const n = await acc(s, seed, '1392');
  const bad = await a.put(`${C}/settings`, { accounts: { chequesInAccountId: n.id } });
  assert.equal(E(bad), 'INTERMEDIARY_HAS_OPEN_ITEMS');
  assert.equal(bad.body.error.details.openItems, 1);
  assert.equal(ok(await a.get(`${C}/settings`)).accounts.chequesInAccountId, seed.X.chequesIn.id, 'لم يتغير');
  // النقل الموثق بلا سبب ⇒ مرفوض؛ بسبب ⇒ قيد نقل + تغيير + سجل
  assert.equal(E(await a.put(`${C}/settings`, { accounts: { chequesInAccountId: n.id }, transferBalances: true })), 'VALIDATION');
  const r = ok(await a.put(`${C}/settings`, { accounts: { chequesInAccountId: n.id }, transferBalances: true, changeReason: 'فصل حساب شيكات البنك الجديد' }));
  assert.equal(r.accountChanges[0].journals.length, 1);
  assert.equal(gl(s, seed.X.chequesIn.id), '0'); assert.equal(gl(s, n.id), '1000');
  const h = ok(await a.get(`${C}/settings/account-changes`)).items[0];
  assert.equal(h.reason, 'فصل حساب شيكات البنك الجديد'); assert.equal(h.openItems.items, 1); assert.equal(h.journals.length, 1);
  assert.ok(s.app.db.prepare("SELECT 1 FROM audit_log WHERE action = 'treasury.intermediary_transferred'").get());
  // التحصيل بعد التغيير يقفل البند على الحساب الجديد: لا رصيد متبقٍ في أي من الحسابين
  ok(await a.post(`${C}/cheques/${cheque.id}/collect`, { date: '2026-11-21', idempotencyKey: key() }));
  assert.equal(gl(s, seed.X.chequesIn.id), '0'); assert.equal(gl(s, n.id), '0');
  integ(s);
});

test('FIX-05 — تحويل بالطريق يمنع تغيير حساب التحويلات؛ بعد الاستلام تبقى بواقي بين الفرعين فلا تغيير إلا بنقل موثق', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedTrs(s); const a = s.admin;
  const x = await transfer(s, { fromTreasuryId: seed.TR.cash.id, toTreasuryId: seed.TR.alx.id, transferDate: '2026-11-07', amount: '300' });
  assert.equal(x.status, 'in_transit'); assert.equal(gl(s, seed.X.transit.id), '300');
  const n = await acc(s, seed, '1393');
  const blocked = await a.put(`${C}/settings`, { accounts: { transitAccountId: n.id } });
  assert.equal(E(blocked), 'INTERMEDIARY_HAS_OPEN_ITEMS'); assert.equal(blocked.body.error.details.openItems, 1);
  // تسوية البند (الاستلام): الإجمالي صفر لكن HQ ‏+300 وALX ‏−300 ⇒ ما زال يلزم نقل موثق لكل فرع
  ok(await a.post(`${C}/transfers/${x.id}/receive`, { idempotencyKey: key(), date: '2026-11-08' }));
  assert.equal(gl(s, seed.X.transit.id), '0');
  const still = await a.put(`${C}/settings`, { accounts: { transitAccountId: n.id } });
  assert.equal(E(still), 'INTERMEDIARY_HAS_OPEN_ITEMS'); assert.equal(still.body.error.details.openItems, 0);
  const r = ok(await a.put(`${C}/settings`, { accounts: { transitAccountId: n.id }, transferBalances: true, changeReason: 'نقل بواقي التحويلات بين الفروع' }));
  assert.equal(r.accountChanges[0].journals.length, 2, 'قيد لكل فرع');
  const y = await transfer(s, { fromTreasuryId: seed.TR.cash.id, toTreasuryId: seed.TR.alx.id, transferDate: '2026-11-09', amount: '100' });
  ok(await a.post(`${C}/transfers/${y.id}/receive`, { idempotencyKey: key(), date: '2026-11-10' }));
  assert.equal(gl(s, n.id), '0'); assert.equal(gl(s, seed.X.transit.id), '0');
  integ(s);
});

test('FIX-05 — بعد تسوية كل البنود (تحصيل الشيك في نفس الفرع) يُسمح بالتغيير بلا نقل', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedTrs(s); const a = s.admin;
  const v = await post(s, 'receipt', { treasuryId: seed.TR.egp.id, voucherDate: '2026-11-03', partyName: 'عميل', purpose: 'تحصيل بشيك', method: 'cheque', chequeNo: 'CH-2', chequeBank: 'بنك',
    chequeDueDate: '2026-11-05', amount: '700', counterAccountId: seed.X.interest.id });
  ok(await a.post(`${C}/cheques/${ok(await a.get(`${C}/receipts/${v.id}`)).cheque.id}/collect`, { date: '2026-11-06', idempotencyKey: key() }));
  const n = await acc(s, seed, '1394');
  const r = ok(await a.put(`${C}/settings`, { accounts: { chequesInAccountId: n.id }, changeReason: 'بعد تحصيل كل الشيكات' }));
  assert.equal(r.accounts.chequesInAccountId, n.id);
  integ(s);
});
