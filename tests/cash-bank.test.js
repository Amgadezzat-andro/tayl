'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');
const { startReady, makeUser } = require('./helpers');
const { ok } = require('./ledger-helpers');
const { approvedOrder, postReceipt, B: PB } = require('./pur-helpers');
const { seedTrs, post, transfer, gl, book, csv, key, C, D0 } = require('./trs-helpers');

const err = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);
const field = (r, f) => r.body && r.body.error && r.body.error.details && r.body.error.details.fields && r.body.error.details.fields[f];
const count = (s, t, where = '1 = 1', ...p) => s.app.db.prepare(`SELECT count(*) c FROM ${t} WHERE ${where}`).get(...p).c;
const integrity = (s) => { const r = s.app.services.ledger.integrity(); assert.equal(r.ok, true, JSON.stringify(r.problems.slice(0, 5))); };
/** نسخ برنامج كاملة منفصلة (عمليات) على نفس ملف القاعدة تنفذ طلبًا واحدًا لكل منها في اللحظة نفسها. */
async function runWorkers(argsList) {
  const kids = argsList.map((args) => fork(path.join(__dirname, 'workers', 'http-worker.js'), args.map(String), { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }));
  await Promise.all(kids.map((k) => new Promise((res, rej) => { k.once('message', res); k.once('error', rej); })));
  const results = kids.map((k) => new Promise((res, rej) => { let got = null; k.on('message', (m) => { got = m; }); k.once('exit', (code) => (code === 0 && got ? res(got) : rej(new Error(`worker exited ${code}`)))); }));
  for (const k of kids) k.send('go');
  return Promise.all(results);
}
async function boot(t) { const s = await startReady(); t.after(s.stop); return { s, seed: await seedTrs(s) }; }
const nov = (d) => `2026-11-${String(d).padStart(2, '0')}`;

// ── 1–3: الدليل ──
test('1-3 directory: treasury/bank with ledger link and profile; no duplicate link, no delete or relink after moves; branch scope and protected bank data', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  // 1) الربط بالأستاذ والملف التشغيلي والرصيد المحسوب
  const p = ok(await a.get(`${C}/profiles/${seed.TR.egp.id}`));
  assert.equal(p.glBalance, '50000'); assert.equal(p.bookBalance, '50000'); assert.equal(p.available, '50000');
  ok(await a.put(`${C}/profiles/${seed.TR.egp.id}`, { swift: 'testegcx', bankBranch: 'فرع التحرير', accountHolder: 'شركة اختبار', allowOverdraft: true, overdraftLimit: '5000' }));
  const p2 = ok(await a.get(`${C}/profiles/${seed.TR.egp.id}`));
  assert.equal(p2.swift, 'TESTEGCX'); assert.equal(p2.available, '55000');
  assert.equal(field(await a.put(`${C}/profiles/${seed.TR.cash.id}`, { swift: 'TESTEGCX' }), 'swift'), 'CASH_NO_BANK_DATA');
  // حساب أستاذ غير أصل/مرتبط من قبل/تجميعي
  assert.equal(err(await a.post('/api/treasuries', { code: 'BANK-X', nameAr: 'x', nameEn: 'x', kind: 'bank', bankName: 'b', branchId: seed.hq.id, currencyId: seed.egp.id, accountId: seed.X.bankEgp.id })), 'ACCOUNT_ALREADY_LINKED');
  assert.equal(err(await a.post('/api/treasuries', { code: 'BANK-Y', nameAr: 'x', nameEn: 'x', kind: 'bank', bankName: 'b', branchId: seed.hq.id, currencyId: seed.egp.id, accountId: seed.X.fees.id })), 'ACCOUNT_NOT_ASSET');
  // 2) منع التكرار والحذف وتغيير الربط بعد الحركات
  assert.notEqual((await a.post('/api/treasuries', { code: 'BANK-EGP', nameAr: 'x', nameEn: 'x', kind: 'bank', bankName: 'b', branchId: seed.hq.id, currencyId: seed.egp.id })).status, 200);
  assert.notEqual((await a.del(`/api/treasuries/${seed.TR.egp.id}`)).status, 200);
  assert.equal(count(s, 'treasuries', 'id = ?', seed.TR.egp.id), 1);
  const spare = ok(await a.post('/api/accounts', { code: '1199', nameAr: 'احتياطي', nameEn: 'Spare', parentId: seed.groups.assets.id }));
  assert.equal(err(await a.put(`/api/treasuries/${seed.TR.egp.id}`, { accountId: spare.id })), 'TREASURY_HAS_MOVES');
  assert.throws(() => s.app.db.prepare('UPDATE treasuries SET account_id = ? WHERE id = ?').run(spare.id, seed.TR.egp.id), /book movements/);
  assert.throws(() => s.app.db.prepare('DELETE FROM treasuries WHERE id = ?').run(seed.TR.egp.id));
  // الإيقاف مسموح ويمنع الحركة
  ok(await a.post(`/api/treasuries/${seed.TR.alxBank.id}/status`, { active: false }));
  assert.equal(err(await a.post(`${C}/receipts`, { treasuryId: seed.TR.alxBank.id, voucherDate: nov(5), purpose: 'قبض', method: 'cash', amount: '10', counterAccountId: seed.acc.otherRev.id })), 'TREASURY_INACTIVE');
  // 3) نطاق الفروع والبيانات الحساسة
  const u = await makeUser(s, { username: 'alxcash', permissions: ['treasury.view', 'treasury_receipts.view', 'treasury_receipts.create', 'treasury_reports.view'], branchIds: [seed.alx.id] });
  const items = ok(await u.client.get(`${C}/profiles`)).items;
  assert.deepEqual(items.map((x) => x.code).sort(), ['BANK-ALX', 'CASH-ALX']);
  assert.equal((await u.client.get(`${C}/profiles/${seed.TR.egp.id}`)).status, 404);
  assert.equal(field(await u.client.post(`${C}/receipts`, { treasuryId: seed.TR.egp.id, voucherDate: nov(5), purpose: 'قبض', method: 'cash', amount: '10', counterAccountId: seed.acc.otherRev.id }), 'treasuryId'), 'NOT_FOUND');
  assert.equal(ok(await u.client.get(`${C}/receipts`)).items.length, 0);
  assert.ok(ok(await u.client.get(`${C}/reports/cash-balances`)).rows.every((r) => r.branch === 'ALX'));
  const v = await makeUser(s, { username: 'hqview', permissions: ['treasury.view'], allBranches: true });
  const pv = ok(await v.client.get(`${C}/profiles/${seed.TR.egp.id}`));
  assert.equal(pv.swift, '••••GCX');
  assert.equal(ok(await v.client.get(`/api/treasuries/${seed.TR.egp.id}`)).accountNumber, '••••8899');
  const audit = s.app.db.prepare("SELECT group_concat(details) d FROM audit_log WHERE entity_type = 'treasury'").get().d;
  assert.ok(!audit.includes('5566778899') && !audit.includes('TESTEGCX'));
});

// ── 4–6: القبض والصرف والرصيد المتاح ──
test('4-6 receipts and payments: posting, numbering, GL + book move, unallocated, duplicate reference, approval workflow, available balance and overdraft override', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  // 4) سند قبض نقدي
  const r = await post(s, 'receipt', { treasuryId: seed.TR.cash.id, voucherDate: nov(3), partyType: 'other', partyName: 'عميل نقدي', purpose: 'إيراد خدمات', method: 'cash', amount: '1500', counterAccountId: seed.acc.otherRev.id, reference: 'R-1' });
  assert.match(r.number, /^RCV/); assert.equal(r.status, 'posted'); assert.ok(r.glNumber);
  assert.equal(gl(s, seed.acc.cash.id), '11500'); assert.equal(book(s, seed.TR.cash.id), '11500'); assert.equal(gl(s, seed.acc.otherRev.id), '-1500');
  assert.equal(count(s, 'trs_moves', "source_kind = 'receipt' AND source_id = ?", r.id), 1);
  assert.equal(err(await a.put(`${C}/receipts/${r.id}`, { amount: '1' })), 'NOT_DRAFT');
  assert.throws(() => s.app.db.prepare("UPDATE trs_vouchers SET amount = '1' WHERE id = ?").run(r.id), /frozen|posted/i);
  assert.throws(() => s.app.db.prepare("UPDATE trs_moves SET amount_fc = '1' WHERE source_id = ?").run(r.id), /immutable/);
  // قبض غير مخصص ⇒ حساب المقبوضات غير المخصصة (لا إيراد)
  await post(s, 'receipt', { treasuryId: seed.TR.cash.id, voucherDate: nov(3), purpose: 'تحويل مجهول', method: 'cash', amount: '200', unallocated: true });
  assert.equal(gl(s, seed.X.unallocated.id), '-200');
  // بلا حساب مقابل
  assert.equal(field(await a.post(`${C}/receipts`, { treasuryId: seed.TR.cash.id, voucherDate: nov(3), purpose: 'x x x', method: 'cash', amount: '5' }), 'counterAccountId'), 'REQUIRED');
  assert.equal(field(await a.post(`${C}/receipts`, { treasuryId: seed.TR.cash.id, voucherDate: nov(3), purpose: 'x x x', method: 'cash', amount: '5', counterAccountId: seed.acc.bankUsd.id }), 'counterAccountId'), 'USE_TRANSFER_BETWEEN_TREASURIES');
  assert.equal(field(await a.post(`${C}/receipts`, { treasuryId: seed.TR.cash.id, voucherDate: nov(3), purpose: 'x x x', method: 'cash', amount: 5, counterAccountId: seed.acc.otherRev.id }), 'amount'), 'DECIMAL_MUST_BE_STRING');
  // مرجع مكرر: السياسة «منع» ⇒ يلزم صلاحية + سبب
  const dup = ok(await a.post(`${C}/receipts`, { treasuryId: seed.TR.cash.id, voucherDate: nov(4), purpose: 'إيراد خدمات', method: 'cash', amount: '10', counterAccountId: seed.acc.otherRev.id, reference: 'r-1' }));
  assert.equal(err(await a.post(`${C}/receipts/${dup.id}/post`, {})), 'DUPLICATE_REFERENCE');
  ok(await a.put(`${C}/receipts/${dup.id}`, { overrideReason: 'دفعة ثانية بنفس الإيصال' }));
  ok(await a.post(`${C}/receipts/${dup.id}/post`, {}));
  // 5) سند صرف + اعتماد مطلوب: المنشئ لا يعتمد؛ الترحيل قبل الاعتماد مرفوض
  ok(await a.put(`${C}/settings`, { requirePaymentApproval: true }));
  const clerk = await makeUser(s, { username: 'clerk', permissions: ['treasury_payments.view', 'treasury_payments.create', 'treasury_payments.submit', 'treasury_payments.post', 'treasury_payments.approve'], allBranches: true });
  const pay = ok(await clerk.client.post(`${C}/payments`, { treasuryId: seed.TR.cash.id, voucherDate: nov(5), partyName: 'مؤجر', purpose: 'إيجار نوفمبر', method: 'cash', amount: '3000', counterAccountId: seed.acc.rent.id, costCenterId: seed.cc1.id }));
  assert.equal(err(await clerk.client.post(`${C}/payments/${pay.id}/post`, {})), 'APPROVAL_REQUIRED');
  ok(await clerk.client.post(`${C}/payments/${pay.id}/submit`, {}));
  assert.equal(err(await clerk.client.post(`${C}/payments/${pay.id}/approve`, {})), 'APPROVER_MUST_DIFFER');
  ok(await a.post(`${C}/payments/${pay.id}/approve`, {}));
  const pd = ok(await clerk.client.post(`${C}/payments/${pay.id}/post`, { idempotencyKey: key() })).document;
  assert.match(pd.number, /^PAY/); assert.equal(gl(s, seed.acc.rent.id), '3000'); assert.equal(book(s, seed.TR.cash.id), '8710');
  ok(await a.put(`${C}/settings`, { requirePaymentApproval: false }));
  // 6) الرصيد المتاح: لا تجاوز دون صلاحية؛ مع الصلاحية يلزم سبب؛ يُسجَّل
  const big = ok(await clerk.client.post(`${C}/payments`, { treasuryId: seed.TR.cash.id, voucherDate: nov(6), purpose: 'مصروف كبير', method: 'cash', amount: '9000', counterAccountId: seed.acc.rent.id }));
  const e1 = await clerk.client.post(`${C}/payments/${big.id}/post`, {});
  assert.equal(err(e1), 'INSUFFICIENT_BALANCE'); assert.equal(e1.body.error.details.available, '8710');
  assert.equal(err(await a.post(`${C}/payments/${big.id}/post`, {})), 'OVERDRAFT_REASON_REQUIRED');
  ok(await a.put(`${C}/payments/${big.id}`, { overrideReason: 'سداد عاجل بموافقة المدير' }));
  ok(await a.post(`${C}/payments/${big.id}/post`, {}));
  assert.equal(book(s, seed.TR.cash.id), '-290');
  assert.equal(count(s, 'audit_log', "action = 'treasury.overdraft_overridden'"), 1);
  // سحب على المكشوف بحد لحساب بنكي: داخل الحد مسموح، فوقه مرفوض
  ok(await a.put(`${C}/profiles/${seed.TR.egp.id}`, { allowOverdraft: true, overdraftLimit: '1000' }));
  await post(s, 'payment', { treasuryId: seed.TR.egp.id, voucherDate: nov(6), purpose: 'سداد', method: 'transfer', amount: '50500', counterAccountId: seed.acc.rent.id }, { client: clerk.client });
  const over = ok(await clerk.client.post(`${C}/payments`, { treasuryId: seed.TR.egp.id, voucherDate: nov(6), purpose: 'سداد', method: 'transfer', amount: '501', counterAccountId: seed.acc.rent.id }));
  assert.equal(err(await clerk.client.post(`${C}/payments/${over.id}/post`, {})), 'INSUFFICIENT_BALANCE');
  // عكس سند القبض: قيد مرآة + حركة عكسية؛ لا حذف
  const rv = ok(await a.post(`${C}/receipts/${r.id}/reverse`, { reason: 'خطأ في الطرف', overrideReason: 'عكس رغم الرصيد السالب' }));
  assert.equal(rv.document.status, 'reversed'); assert.ok(rv.document.reversalGlNumber);
  assert.equal(gl(s, seed.acc.otherRev.id), '-10');
  assert.equal(count(s, 'trs_moves', "source_kind = 'reversal' AND source_id = ?", r.id), 1);
  integrity(s);
});

// ── 7–9: التحويلات ──
test('7-9 transfers: same currency with fees, two currencies with realized FX, in transit across branches (not in destination before receipt)', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  // 7) نفس العملة، مباشر، برسوم
  ok(await a.put(`${C}/settings`, { transfersInTransit: false }));
  assert.equal(field(await a.post(`${C}/transfers`, { fromTreasuryId: seed.TR.egp.id, toTreasuryId: seed.TR.egp.id, transferDate: nov(5), amount: '10' }), 'toTreasuryId'), 'SAME_AS_SOURCE');
  const t1 = ok(await a.post(`${C}/transfers`, { fromTreasuryId: seed.TR.egp.id, toTreasuryId: seed.TR.cash.id, transferDate: nov(5), amount: '2000', feeAmount: '15', reference: 'TRX-1' }));
  assert.equal(err(await a.post(`${C}/transfers/${t1.id}/post`, {})), 'APPROVAL_REQUIRED');
  ok(await a.post(`${C}/transfers/${t1.id}/approve`, {}));
  const d1 = ok(await a.post(`${C}/transfers/${t1.id}/post`, { idempotencyKey: key() })).document;
  assert.equal(d1.status, 'completed'); assert.match(d1.number, /^TRF/);
  assert.equal(book(s, seed.TR.egp.id), '47985'); assert.equal(book(s, seed.TR.cash.id), '12000'); assert.equal(gl(s, seed.X.fees.id), '15');
  assert.equal(gl(s, seed.X.bankEgp.id), '47985');
  // 8) عملتان: 5000 جنيه ⇒ 99 دولار بسعر 50 ⇒ 4950 أساسي ⇒ خسارة صرف محققة 50
  assert.equal(field(await a.post(`${C}/transfers`, { fromTreasuryId: seed.TR.egp.id, toTreasuryId: seed.TR.usd.id, transferDate: nov(6), amount: '5000' }), 'toAmount'), 'REQUIRED');
  const fxBefore = gl(s, seed.A.fxLoss.id);
  await transfer(s, { fromTreasuryId: seed.TR.egp.id, toTreasuryId: seed.TR.usd.id, transferDate: nov(6), amount: '5000', toAmount: '99' });
  assert.equal(book(s, seed.TR.usd.id), '99'); assert.equal(gl(s, seed.acc.bankUsd.id), '4950');
  assert.equal(s.app.services.decimal.canonical(s.app.services.decimal.sub(gl(s, seed.A.fxLoss.id), fxBefore)), '50');
  // 9) فرعان ⇒ بالطريق إلزاميًا؛ لا يظهر في الوجهة قبل الاستلام
  assert.equal(field(await a.post(`${C}/transfers`, { fromTreasuryId: seed.TR.cash.id, toTreasuryId: seed.TR.alx.id, transferDate: nov(7), amount: '3000', inTransit: false }), 'inTransit'), 'CROSS_BRANCH_REQUIRES_TRANSIT');
  ok(await a.put(`${C}/settings`, { transfersInTransit: true }));
  const d3 = await transfer(s, { fromTreasuryId: seed.TR.cash.id, toTreasuryId: seed.TR.alx.id, transferDate: nov(7), amount: '3000' });
  assert.equal(d3.status, 'in_transit');
  assert.equal(book(s, seed.TR.alx.id), '0'); assert.equal(gl(s, seed.X.cashAlx.id), '0'); assert.equal(gl(s, seed.X.transit.id), '3000'); assert.equal(book(s, seed.TR.cash.id), '9000');
  assert.equal(ok(await a.get(`${C}/reports/in-transit`)).rows.length, 1);
  assert.equal(err(await a.post(`${C}/transfers/${d3.id}/receive`, { date: nov(6) })), 'RECEIVE_DATE');
  const rc = ok(await a.post(`${C}/transfers/${d3.id}/receive`, { date: nov(8), idempotencyKey: key() })).document;
  assert.equal(rc.status, 'completed'); assert.equal(book(s, seed.TR.alx.id), '3000'); assert.equal(gl(s, seed.X.transit.id), '0');
  // عكس التحويل المكتمل: قيدان عكسيان وحركات مرآة
  ok(await a.post(`${C}/transfers/${d3.id}/reverse`, { reason: 'تحويل بالخطأ' }));
  assert.equal(book(s, seed.TR.alx.id), '0'); assert.equal(book(s, seed.TR.cash.id), '12000'); assert.equal(gl(s, seed.X.transit.id), '0');
  integrity(s);
});

// ── 10–11: الشيكات ──
test('10-11 cheques: incoming not cash before collection, collect / reject / return by documented entries; outgoing reduces bank only on clearing, cancel reverses', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  const rcv = (no, amount) => post(s, 'receipt', { treasuryId: seed.TR.egp.id, voucherDate: nov(3), partyName: 'عميل', purpose: 'تحصيل بشيك', method: 'cheque', chequeNo: no, chequeBank: 'بنك العميل', chequeDueDate: nov(20), amount, counterAccountId: seed.acc.otherRev.id });
  const c1 = await rcv('IN-1', '4000');
  assert.equal(c1.cheque.status, 'received');
  assert.equal(gl(s, seed.X.chequesIn.id), '4000'); assert.equal(book(s, seed.TR.egp.id), '50000'); assert.equal(gl(s, seed.X.bankEgp.id), '50000');
  assert.equal(count(s, 'trs_moves', "source_kind = 'receipt' AND source_id = ?", c1.id), 0);
  assert.equal(ok(await a.get(`${C}/reports/cheques-in`)).rows.length, 1);
  ok(await a.post(`${C}/cheques/${c1.cheque.id}/deposit`, { date: nov(4) }));
  assert.equal(err(await a.post(`${C}/cheques/${c1.cheque.id}/clear`, {})), 'VALIDATION');
  const col = ok(await a.post(`${C}/cheques/${c1.cheque.id}/collect`, { date: nov(10), idempotencyKey: key() }));
  assert.equal(col.status, 'collected'); assert.ok(col.glNumber);
  assert.equal(gl(s, seed.X.chequesIn.id), '0'); assert.equal(book(s, seed.TR.egp.id), '54000');
  // مرفوض قبل التحصيل ⇒ عكس الأثر على الحساب المقابل بقيد موثق
  const c2 = await rcv('IN-2', '700');
  assert.equal(err(await a.post(`${C}/cheques/${c2.cheque.id}/reject`, {})), 'VALIDATION');
  ok(await a.post(`${C}/cheques/${c2.cheque.id}/reject`, { reason: 'رصيد غير كاف', date: nov(11) }));
  assert.equal(gl(s, seed.X.chequesIn.id), '0'); assert.equal(gl(s, seed.acc.otherRev.id), '-4000'); assert.equal(book(s, seed.TR.egp.id), '54000');
  assert.equal(ok(await a.get(`${C}/receipts/${c2.id}`)).status, 'posted');
  // مرتجع بعد التحصيل ⇒ البنك دائن + حركة خارج
  ok(await a.post(`${C}/cheques/${c1.cheque.id}/return`, { reason: 'ارتد من البنك', date: nov(12) }));
  assert.equal(book(s, seed.TR.egp.id), '50000'); assert.equal(gl(s, seed.acc.otherRev.id), '0');
  assert.equal(ok(await a.get(`${C}/reports/rejected-cheques`)).rows.length, 2);
  assert.throws(() => s.app.db.prepare("UPDATE trs_cheques SET status = 'received' WHERE id = ?").run(c1.cheque.id));
  // 11) شيك صادر: لا يخفض البنك قبل الصرف
  const pay = (no, amount) => post(s, 'payment', { treasuryId: seed.TR.egp.id, voucherDate: nov(13), partyName: 'مورد خدمات', purpose: 'سداد بشيك', method: 'cheque', chequeNo: no, chequeDueDate: nov(25), amount, counterAccountId: seed.acc.rent.id });
  const o1 = await pay('OUT-1', '6000');
  assert.equal(gl(s, seed.X.chequesOut.id), '-6000'); assert.equal(book(s, seed.TR.egp.id), '50000');
  assert.equal(err(await a.post(`${C}/payments`, { treasuryId: seed.TR.cash.id, voucherDate: nov(13), purpose: 'شيك من خزينة', method: 'cheque', chequeNo: 'X', amount: '1', counterAccountId: seed.acc.rent.id })), 'VALIDATION');
  const dupNo = ok(await a.post(`${C}/payments`, { treasuryId: seed.TR.egp.id, voucherDate: nov(13), purpose: 'سداد بشيك', method: 'cheque', chequeNo: 'out-1', amount: '5', counterAccountId: seed.acc.rent.id }));
  assert.equal(err(await a.post(`${C}/payments/${dupNo.id}/post`, {})), 'DUPLICATE_CHEQUE');
  ok(await a.post(`${C}/cheques/${o1.cheque.id}/deliver`, { date: nov(14) }));
  ok(await a.post(`${C}/cheques/${o1.cheque.id}/clear`, { date: nov(16), idempotencyKey: key() }));
  assert.equal(gl(s, seed.X.chequesOut.id), '0'); assert.equal(book(s, seed.TR.egp.id), '44000');
  const o2 = await pay('OUT-2', '900');
  ok(await a.post(`${C}/cheques/${o2.cheque.id}/cancel`, { reason: 'إلغاء الاتفاق', date: nov(17) }));
  assert.equal(gl(s, seed.X.chequesOut.id), '0'); assert.equal(gl(s, seed.acc.rent.id), '6000'); assert.equal(book(s, seed.TR.egp.id), '44000');
  assert.equal(ok(await a.get(`${C}/reports/cheques-out`)).rows.length, 0);
  const list = ok(await a.get(`${C}/cheques?direction=in`)).items;
  assert.ok(list.find((c) => c.chequeNo === 'IN-1').events.length >= 3);
  integrity(s);
});

// ── 12–18: الكشف والتسوية ──
test('12-18 statement import and reconciliation: preview validation, duplicates blocked, suggestions only when unambiguous, manual / partial / split matching, fee draft, report, approval rules, reopen', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  const T = seed.TR.egp.id;
  // حركات دفتر البنك: الافتتاحي 50000 (1 نوفمبر)، قبض 1200 مرجع DEP-1، صرفان متساويان 300 (غموض)، صرف 2500 سيظهر في الكشف على دفعتين
  await post(s, 'receipt', { treasuryId: T, voucherDate: nov(3), purpose: 'إيداع عميل', method: 'transfer', reference: 'DEP-1', amount: '1200', counterAccountId: seed.acc.otherRev.id });
  await post(s, 'payment', { treasuryId: T, voucherDate: nov(4), purpose: 'صيانة', method: 'transfer', amount: '300', counterAccountId: seed.acc.rent.id });
  await post(s, 'payment', { treasuryId: T, voucherDate: nov(4), purpose: 'صيانة ثانية', method: 'transfer', amount: '300', counterAccountId: seed.acc.rent.id });
  await post(s, 'payment', { treasuryId: T, voucherDate: nov(5), purpose: 'دفعة إيجار', method: 'transfer', reference: 'RENT-11', amount: '2500', counterAccountId: seed.acc.rent.id });
  await post(s, 'payment', { treasuryId: T, voucherDate: nov(20), purpose: 'شيك لم يُصرف بعد', method: 'transfer', amount: '800', counterAccountId: seed.acc.rent.id });
  // 12) المعاينة والتحقق
  const bad = csv([['2026-11-03', 'deposit', 'DEP-1', '1200'], ['2026-13-01', 'x', '', '5'], ['2026-11-04', 'y', '', 'abc']]);
  const pv = ok(await a.post(`${C}/statements/preview`, { treasuryId: T, format: 'csv', content: bad, mapping: { date: 'date', description: 'description', reference: 'reference', amount: 'amount' } }));
  assert.equal(pv.ok, false); assert.deepEqual(pv.lines[1].errors, ['DATE']); assert.deepEqual(pv.lines[2].errors, ['AMOUNT']);
  assert.equal(err(await a.post(`${C}/statements`, { treasuryId: T, format: 'csv', content: bad, mapping: { date: 'date', amount: 'amount' }, openingBalance: '0', closingBalance: '0' })), 'STATEMENT_INVALID');
  assert.equal(field(await a.post(`${C}/statements/preview`, { treasuryId: seed.TR.cash.id, format: 'csv', content: bad, mapping: { date: 'date', amount: 'amount' } }), 'treasuryId'), 'NOT_A_BANK');
  const rows = [['2026-11-03', 'Deposit', 'DEP-1', '1200'], ['2026-11-04', 'Debit', '', '-300'], ['2026-11-04', 'Debit', '', '-300'], ['2026-11-06', 'Rent part 1', 'RENT-11', '-1500'],
    ['2026-11-07', 'Rent part 2', 'RENT-11', '-1000'], ['2026-11-08', 'Bank fee', 'FEE', '-25'], ['2026-11-09', 'Interest', 'INT', '40']];
  const good = csv(rows);
  // رصيد أول المدة 50000 (الافتتاحي منعكس فيه) + المجموع (−1885) = 48115
  assert.equal(err(await a.post(`${C}/statements`, { treasuryId: T, format: 'csv', content: good, mapping: { date: 'date', description: 'description', reference: 'reference', amount: 'amount' }, openingBalance: '50000', closingBalance: '48000' })), 'STATEMENT_BALANCE_MISMATCH');
  const st = ok(await a.post(`${C}/statements`, { treasuryId: T, format: 'csv', content: good, mapping: { date: 'date', description: 'description', reference: 'reference', amount: 'amount' }, openingBalance: '50000', closingBalance: '48115', fileName: 'nov.csv', idempotencyKey: key() }));
  assert.equal(st.lines, 7);
  // 13) منع الاستيراد المكرر: نفس الملف، وملف آخر يكرر حركة
  assert.equal(err(await a.post(`${C}/statements`, { treasuryId: T, format: 'csv', content: good, mapping: { date: 'date', description: 'description', reference: 'reference', amount: 'amount' }, openingBalance: '50000', closingBalance: '48115' })), 'STATEMENT_ALREADY_IMPORTED');
  const overlap = csv([rows[0], ['2026-11-10', 'Other', '', '5']]);
  assert.equal(err(await a.post(`${C}/statements`, { treasuryId: T, format: 'csv', content: overlap, mapping: { date: 'date', description: 'description', reference: 'reference', amount: 'amount' }, openingBalance: '48115', closingBalance: '49320' })), 'STATEMENT_LINES_ALREADY_IMPORTED');
  // الجلسة: واحدة مفتوحة لكل حساب
  const rec = ok(await a.post(`${C}/reconciliations`, { treasuryId: T, asOf: nov(10), statementId: st.id }));
  assert.equal(err(await a.post(`${C}/reconciliations`, { treasuryId: T, asOf: nov(10), statementId: st.id })), 'RECON_ALREADY_OPEN');
  // 14/15) الاقتراحات: الإيداع بالمرجع (احتمال واحد) مقترح؛ الصرفان المتساويان غامضان ⇒ غير مقترحين ولا يُقبلان آليًا
  const sg = ok(await a.post(`${C}/reconciliations/${rec.id}/suggest`, {}));
  assert.equal(sg.suggested, 1); assert.ok(sg.ambiguous >= 2);
  const acc = ok(await a.post(`${C}/reconciliations/${rec.id}/accept`, {}));
  assert.equal(acc.matched, 1);
  let r = acc.document;
  const L = (desc, amount) => r.lines.find((l) => l.description === desc && l.amount === amount && l.status !== 'matched');
  const amb = L('Debit', '-300');
  assert.equal(amb.status, 'unmatched'); assert.equal(amb.candidates.length, 2);
  // يدوية: كل صرف 300 بسطره
  r = ok(await a.post(`${C}/reconciliations/${rec.id}/match`, { statementLineId: amb.id, moves: [{ moveId: amb.candidates[0] }] }));
  const amb2 = L('Debit', '-300');
  r = ok(await a.post(`${C}/reconciliations/${rec.id}/match`, { statementLineId: amb2.id, moves: [{ moveId: amb.candidates[1] }] }));
  // مقسمة/جزئية: صرف 2500 يقابله سطران 1500 و1000
  const rent = s.app.db.prepare("SELECT id FROM trs_moves WHERE treasury_id = ? AND reference = 'RENT-11'").get(T).id;
  const p1 = L('Rent part 1', '-1500');
  // اتجاه مخالف أو تجاوز مرفوض من القاعدة
  const dep = s.app.db.prepare("SELECT id FROM trs_moves WHERE treasury_id = ? AND reference = 'DEP-1'").get(T).id;
  assert.equal(err(await a.post(`${C}/reconciliations/${rec.id}/match`, { statementLineId: p1.id, moves: [{ moveId: dep, amount: '10' }] })), 'MATCH_INVALID');
  assert.equal(err(await a.post(`${C}/reconciliations/${rec.id}/match`, { statementLineId: p1.id, moves: [{ moveId: rent, amount: '1600' }] })), 'MATCH_INVALID');
  r = ok(await a.post(`${C}/reconciliations/${rec.id}/match`, { statementLineId: p1.id, moves: [{ moveId: rent, amount: '1000' }] }));
  assert.equal(r.lines.find((l) => l.id === p1.id).status, 'unmatched');   // جزئي
  r = ok(await a.post(`${C}/reconciliations/${rec.id}/match`, { statementLineId: p1.id, moves: [{ moveId: rent }] }));
  assert.equal(r.lines.find((l) => l.id === p1.id).status, 'matched');
  const p2 = L('Rent part 2', '-1000');
  r = ok(await a.post(`${C}/reconciliations/${rec.id}/match`, { statementLineId: p2.id, moves: [{ moveId: rent }] }));
  assert.equal(r.lines.find((l) => l.id === p2.id).status, 'matched');
  // فك مطابقة ثم إعادتها
  r = ok(await a.post(`${C}/reconciliations/${rec.id}/unmatch`, { statementLineId: p2.id }));
  assert.equal(r.lines.find((l) => l.id === p2.id).status, 'unmatched');
  r = ok(await a.post(`${C}/reconciliations/${rec.id}/match`, { statementLineId: p2.id, moves: [{ moveId: rent }] }));
  // 17/18) التقرير: الرصيد الافتتاحي منعكس في رصيد أول مدة الكشف ⇒ لم يُصف بعد؛ الرسوم والفوائد غير مسجلة ⇒ لا اعتماد
  assert.equal(r.statementBalance, '48115');
  assert.equal(r.depositsInTransit, '50000');   // الافتتاحي (لا يظهر في سطور الكشف)
  assert.equal(err(await a.post(`${C}/reconciliations/${rec.id}/approve`, {})), 'RECON_HAS_DIFFERENCES');
  const opMove = s.app.db.prepare("SELECT id FROM trs_moves WHERE treasury_id = ? AND move_date = ? AND direction = 'in' ORDER BY id LIMIT 1").get(T, D0).id;
  r = ok(await a.post(`${C}/reconciliations/${rec.id}/clear`, { moveId: opMove, reason: 'الرصيد الافتتاحي منعكس في رصيد أول مدة الكشف' }));
  assert.equal(r.depositsInTransit, '0');
  // 16) الرسوم/الفوائد ⇒ مسودات سندات للمراجعة (لا ترحيل آلي) والسطر «معلق»
  const fee = L('Bank fee', '-25');
  const dr = ok(await a.post(`${C}/reconciliations/${rec.id}/draft`, { statementLineId: fee.id }));
  assert.equal(dr.kind, 'payment');
  const fv = ok(await a.get(`${C}/payments/${dr.voucherId}`));
  assert.equal(fv.status, 'draft'); assert.equal(fv.counterAccount.id, seed.X.fees.id); assert.equal(fv.amount, '25');
  assert.equal(err(await a.post(`${C}/reconciliations/${rec.id}/draft`, { statementLineId: fee.id })), 'DRAFT_EXISTS');
  const int = L('Interest', '40');
  const di = ok(await a.post(`${C}/reconciliations/${rec.id}/draft`, { statementLineId: int.id, counterAccountId: seed.X.interest.id }));
  r = ok(await a.get(`${C}/reconciliations/${rec.id}`));
  assert.equal(r.pendingLines, 2); assert.equal(r.canApprove, false);
  assert.equal(r.outstanding, '0');   // صرف 20 نوفمبر بعد تاريخ التسوية ⇒ لا يدخل
  assert.equal(err(await a.post(`${C}/reconciliations/${rec.id}/approve`, {})), 'RECON_HAS_DIFFERENCES');
  // المراجعة ثم الترحيل ⇒ حركتان جديدتان تُطابقان
  ok(await a.post(`${C}/payments/${dr.voucherId}/post`, {}));
  ok(await a.post(`${C}/receipts/${di.voucherId}/post`, {}));
  r = ok(await a.post(`${C}/reconciliations/${rec.id}/suggest`, {})).document;
  r = ok(await a.post(`${C}/reconciliations/${rec.id}/accept`, {})).document;
  assert.equal(r.unmatchedLines, 0, JSON.stringify(r.lines.filter((l) => l.status !== 'matched')));
  assert.equal(r.unexplained, '0'); assert.equal(r.adjustedBank, r.adjustedBook); assert.equal(r.bookBalance, '48115');
  assert.equal(r.canApprove, true);
  const approver = await makeUser(s, { username: 'reconviewer', permissions: ['treasury_reconciliation.view', 'treasury_reconciliation.match'], allBranches: true });
  assert.equal((await approver.client.post(`${C}/reconciliations/${rec.id}/approve`, {})).status, 403);
  const ap = ok(await a.post(`${C}/reconciliations/${rec.id}/approve`, {}));
  assert.equal(ap.status, 'approved');
  // بعد الاعتماد: لا تعديل؛ العكس لحركة مطابقة مرفوض
  assert.equal(err(await a.post(`${C}/reconciliations/${rec.id}/unmatch`, { statementLineId: p2.id })), 'RECON_NOT_OPEN');
  assert.throws(() => s.app.db.prepare('UPDATE trs_matches SET active = 0 WHERE recon_id = ?').run(rec.id), /unmatching an open/);
  const depVoucher = s.app.db.prepare("SELECT id FROM trs_vouchers WHERE reference = 'DEP-1'").get().id;
  assert.equal(err(await a.post(`${C}/receipts/${depVoucher}/reverse`, { reason: 'تجربة عكس' })), 'MOVE_RECONCILED');
  // إعادة الفتح: صلاحية + سبب
  assert.equal((await approver.client.post(`${C}/reconciliations/${rec.id}/reopen`, { reason: 'تصحيح' })).status, 403);
  assert.equal(field(await a.post(`${C}/reconciliations/${rec.id}/reopen`, {}), 'reason'), 'REQUIRED');
  const ro = ok(await a.post(`${C}/reconciliations/${rec.id}/reopen`, { reason: 'مراجعة المدقق' }));
  assert.equal(ro.status, 'open'); assert.equal(ro.reopenReason, 'مراجعة المدقق');
  ok(await a.post(`${C}/reconciliations/${rec.id}/approve`, {}));
  // التقرير المطبوع وسجل التسويات
  const pr = ok(await a.get(`${C}/reconciliations/${rec.id}/print?lang=en`));
  assert.ok(pr.rows.length >= 9 && !JSON.stringify(pr).includes('trs.col.'));
  assert.equal(ok(await a.get(`${C}/reports/reconciliations`)).rows[0].unexplained, '0');
  assert.equal(count(s, 'audit_log', "action LIKE 'treasury.recon_%'") >= 8, true);
  integrity(s);
});

test('12 statement import from Excel (xlsx) with debit/credit columns and DD/MM/YYYY dates', async (t) => {
  const { s, seed } = await boot(t);
  const { writeSheet } = require('../server/core/xlsx');
  const buf = writeSheet({ sheetName: 'stmt', header: ['Date', 'Narrative', 'Ref', 'Debit', 'Credit'], rows: [['03/11/2026', 'Deposit', 'D1', '', '1,250.50'], ['04/11/2026', 'Charge', 'C1', '12.5', '']] });
  const body = { treasuryId: seed.TR.egp.id, format: 'xlsx', content: Buffer.from(buf).toString('base64'), dateFormat: 'DD/MM/YYYY', mapping: { date: 'Date', description: 'Narrative', reference: 'Ref', debit: 'Debit', credit: 'Credit' } };
  const pv = ok(await s.admin.post(`${C}/statements/preview`, body));
  assert.equal(pv.ok, true, JSON.stringify(pv.lines)); assert.equal(pv.lines[0].amount, '1250.5'); assert.equal(pv.lines[1].amount, '-12.5'); assert.equal(pv.lines[0].date, '2026-11-03');
  const st = ok(await s.admin.post(`${C}/statements`, { ...body, openingBalance: '100', closingBalance: '1338' }));
  assert.equal(st.lines, 2);
});

// ── 19–21: الدفتر والأستاذ والمشتريات ──
test('19-21 book vs ledger with external entries shown separately; supplier payments through the treasury engine without duplicate entries', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  // 20) قيد يومية يدوي على حساب البنك ⇒ قيد خارجي (لا يُخفى ولا يُعتبر حركة نظامية)
  const j = ok(await a.post('/api/journal', { branchId: seed.hq.id, entryDate: nov(9), description: 'إيداع مباشر بقيد يدوي', lines: [
    { accountId: seed.X.bankEgp.id, debit: '700' }, { accountId: seed.acc.capital.id, credit: '700' }] }));
  ok(await a.post(`/api/journal/${j.id}/post`, {}));
  const bv = ok(await a.get(`${C}/reports/book-vs-gl`));
  const row = bv.rows.find((r) => r.treasury.en.startsWith('BANK-EGP'));
  assert.equal(row.book, '50000'); assert.equal(row.external, '700'); assert.equal(row.gl, '50700'); assert.equal(row.unexplained, '0'); assert.equal(bv.ok, true);
  const ext = ok(await a.get(`${C}/reports/external-gl?from=${nov(1)}&to=${nov(30)}`));
  assert.equal(ext.rows.length, 1); assert.equal(ext.rows[0].source, 'journal'); assert.equal(ext.rows[0].debit, '700');
  const bk = ok(await a.get(`${C}/reports/bank-book?treasuryId=${seed.TR.egp.id}&from=${nov(1)}&to=${nov(30)}`));
  assert.equal(bk.closing, '50000'); assert.equal(bk.glBalance, '50700'); assert.equal(bk.externalDifference, '700');
  // المتاح للصرف = رصيد الأستاذ (يشمل القيد الخارجي)
  assert.equal(ok(await a.get(`${C}/profiles/${seed.TR.egp.id}`)).available, '50700');
  // 21) دفعة مورد من البنك: قيد مشتريات واحد، حركة دفتر واحدة مرتبطة به، بلا قيد خزينة
  const o = await approvedOrder(s, seed, { lines: [{ itemId: seed.I.sugar.id, qty: '10', unitPrice: '100' }], date: nov(2) });
  const rc = await postReceipt(s, { orderId: o.id, receiptDate: nov(3), lines: o.lines.map((l) => ({ orderLineId: l.id, qtyAccepted: '10' })) });
  const iv = ok(await a.post(`${PB}/invoices/from-receipts`, { receiptIds: [rc.id], supplierInvoiceNo: 'S-900', invoiceDate: nov(4) }));
  const inv = ok(await a.post(`${PB}/invoices/${iv.id}/post`, { idempotencyKey: key() })).document;
  const trsJ = count(s, 'trs_journals');
  const pay = ok(await a.post(`${PB}/payments`, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.egp.id, payDate: nov(10), amount: '1000', reference: 'TT-77', allocations: [{ invoiceId: inv.id, amount: '1000' }] }));
  const pp = ok(await a.post(`${PB}/payments/${pay.id}/post`, { idempotencyKey: key() })).document;
  assert.equal(count(s, 'trs_journals'), trsJ);
  const mv = s.app.db.prepare("SELECT * FROM trs_moves WHERE source_kind = 'supplier_payment' AND source_id = ?").all(pay.id);
  assert.equal(mv.length, 1); assert.equal(mv[0].gl_source_type, 'purchasing'); assert.equal(mv[0].gl_number, pp.glNumber); assert.equal(mv[0].amount_fc, '1000'); assert.equal(mv[0].legacy, 0);
  assert.equal(count(s, 'gl_entries', 'account_id = ?', seed.X.bankEgp.id), 3);   // افتتاحي + يدوي + دفعة (سطر واحد)
  assert.equal(book(s, seed.TR.egp.id), '49000'); assert.equal(gl(s, seed.X.bankEgp.id), '49700');
  // تكرار الترحيل بنفس المفتاح لا يكرر شيئًا
  assert.equal(err(await a.post(`${PB}/payments/${pay.id}/post`, { idempotencyKey: key() })), 'ALREADY_POSTED');
  assert.equal(count(s, 'trs_moves', "source_kind = 'supplier_payment'"), 1);
  // تظهر في تقرير المدفوعات بمصدر المشتريات
  const pr = ok(await a.get(`${C}/reports/payments?from=${nov(1)}&to=${nov(30)}`));
  assert.equal(pr.rows.filter((r) => r.source === 'purchasing').length, 1);
  // الرصيد المتاح يطبق على دفعات الموردين أيضًا
  const pay2 = ok(await a.post(`${PB}/payments`, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: nov(10), amount: '20000', advanceReason: 'مقدم كبير', allocations: [] }));
  const clerk = await makeUser(s, { username: 'apclerk', permissions: ['purchasing_payments.view', 'purchasing_payments.post', 'purchasing_payments.advance', 'purchasing_suppliers.view'], allBranches: true });
  assert.equal(err(await clerk.client.post(`${PB}/payments/${pay2.id}/post`, {})), 'INSUFFICIENT_BALANCE');
  // العكس: حركة مرآة مرتبطة بقيد العكس
  ok(await a.post(`${PB}/payments/${pay.id}/reverse`, { reason: 'سداد بالخطأ' }));
  assert.equal(count(s, 'trs_moves', "source_kind = 'reversal' AND gl_source_type = 'purchasing' AND source_id = ?", pay.id), 1);
  assert.equal(book(s, seed.TR.egp.id), '50000');
  integrity(s);
});

// ── 23–24: التزامن والفترات ──
test('23-24 idempotency and concurrency on balance/reference; closed periods, backdating needs override + reason, reversal dates', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  // نفس المفتاح ⇒ نفس النتيجة، بلا ترحيل ثانٍ
  const v = ok(await a.post(`${C}/payments`, { treasuryId: seed.TR.cash.id, voucherDate: nov(5), purpose: 'مصروف', method: 'cash', amount: '100', counterAccountId: seed.acc.rent.id }));
  const k = key();
  const r1 = ok(await a.post(`${C}/payments/${v.id}/post`, { idempotencyKey: k }));
  const r2 = ok(await a.post(`${C}/payments/${v.id}/post`, { idempotencyKey: k }));
  assert.equal(r1.glNumber, r2.glNumber); assert.equal(r2.replayed, true);
  assert.equal(err(await a.post(`${C}/payments/${v.id}/post`, { idempotencyKey: key() })), 'ALREADY_POSTED');
  // ترحيلات متزامنة تستنزف الرصيد: لا يتجاوز أي منها المتاح (9900)
  const ids = [];
  for (let i = 0; i < 8; i++) ids.push(ok(await a.post(`${C}/payments`, { treasuryId: seed.TR.cash.id, voucherDate: nov(6), purpose: 'سحب ' + i, method: 'cash', amount: '1500', counterAccountId: seed.acc.rent.id })).id);
  const clerk = await makeUser(s, { username: 'runner', permissions: ['treasury_payments.view', 'treasury_payments.post', 'treasury_receipts.view', 'treasury_receipts.post'], allBranches: true });
  const res = await Promise.all(ids.map((id) => clerk.client.post(`${C}/payments/${id}/post`, { idempotencyKey: key() })));
  assert.equal(res.filter((r) => r.status === 200).length, 6);
  assert.ok(res.filter((r) => r.status !== 200).every((r) => err(r) === 'INSUFFICIENT_BALANCE'));
  assert.equal(book(s, seed.TR.cash.id), '900');
  // نفس المرجع متزامنًا ⇒ ترحيل واحد
  const refs = [];
  for (let i = 0; i < 4; i++) refs.push(ok(await a.post(`${C}/receipts`, { treasuryId: seed.TR.egp.id, voucherDate: nov(7), purpose: 'إيداع', method: 'transfer', reference: 'SAME-REF', amount: '10', counterAccountId: seed.acc.otherRev.id })).id);
  const rr = await Promise.all(refs.map((id) => clerk.client.post(`${C}/receipts/${id}/post`, {})));
  assert.equal(count(s, 'trs_vouchers', "reference = 'SAME-REF' AND status = 'posted'"), 1);
  void rr;
  // تأريخ رجعي في فترة سابقة: صلاحية + سبب
  const old = ok(await a.post(`${C}/receipts`, { treasuryId: seed.TR.egp.id, voucherDate: '2026-10-15', purpose: 'إيداع أكتوبر', method: 'transfer', amount: '50', counterAccountId: seed.acc.otherRev.id }));
  const poster = await makeUser(s, { username: 'poster', permissions: ['treasury_receipts.view', 'treasury_receipts.post'], allBranches: true });
  assert.equal(err(await poster.client.post(`${C}/receipts/${old.id}/post`, {})), 'BACKDATED_PERIOD');
  assert.equal(err(await a.post(`${C}/receipts/${old.id}/post`, {})), 'PERIOD_DATE_REASON_REQUIRED');
  ok(await a.post(`${C}/receipts/${old.id}/post`, { periodReason: 'إيداع متأخر التسجيل' }));
  assert.equal(count(s, 'audit_log', "action = 'treasury.period_date_overridden'"), 1);
  // فترة مقفلة ⇒ لا ترحيل حتى مع الصلاحية
  const sep = s.app.db.prepare("SELECT id FROM fiscal_periods WHERE start_date = '2026-09-01'").get().id;
  ok(await a.post(`/api/fiscal-periods/${sep}/close`, { reason: 'إقفال سبتمبر' }));
  const inClosed = ok(await a.post(`${C}/receipts`, { treasuryId: seed.TR.egp.id, voucherDate: '2026-09-15', purpose: 'إيداع سبتمبر', method: 'transfer', amount: '50', counterAccountId: seed.acc.otherRev.id }));
  assert.match(err(await a.post(`${C}/receipts/${inClosed.id}/post`, { periodReason: 'محاولة' })), /PERIOD/);
  // العكس لا يسبق تاريخ المستند
  const r3 = await post(s, 'receipt', { treasuryId: seed.TR.egp.id, voucherDate: nov(20), purpose: 'إيداع', method: 'transfer', amount: '70', counterAccountId: seed.acc.otherRev.id });
  assert.equal(err(await a.post(`${C}/receipts/${r3.id}/reverse`, { reason: 'خطأ', date: nov(19) })), 'REVERSAL_DATE');
  ok(await a.post(`${C}/receipts/${r3.id}/reverse`, { reason: 'خطأ', date: nov(21) }));
  integrity(s);
});

// ── 25–28: التقارير والصلاحيات والسلامة ──
test('25-28 reports AR/EN print + Excel numeric cells for all reports; permissions; no direct gl_entries writes; integrity covers treasury', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  await post(s, 'receipt', { treasuryId: seed.TR.cash.id, voucherDate: nov(3), purpose: 'إيراد', method: 'cash', amount: '1000', counterAccountId: seed.acc.otherRev.id });
  await post(s, 'receipt', { treasuryId: seed.TR.egp.id, voucherDate: nov(3), purpose: 'شيك', method: 'cheque', chequeNo: 'Q1', chequeDueDate: nov(28), amount: '300', counterAccountId: seed.acc.otherRev.id });
  await transfer(s, { fromTreasuryId: seed.TR.egp.id, toTreasuryId: seed.TR.cash.id, transferDate: nov(4), amount: '500', feeAmount: '5', inTransit: false });
  const meta = ok(await a.get(`${C}/meta`));
  const REQUIRED = ['cash-balances', 'bank-balances', 'cash-book', 'bank-book', 'receipts', 'payments', 'transfers', 'cheques-in', 'rejected-cheques', 'cheques-out', 'reconciliations', 'unmatched',
    'bank-fees', 'by-currency', 'book-vs-gl', 'external-gl', 'cash-flow', 'forecast', 'daily-liquidity', 'dashboard'];
  assert.deepEqual(meta.reports.slice(0, 20), REQUIRED);
  const { readSheet } = require('../server/core/xlsx');
  for (const name of meta.reports) {
    const q = `from=${nov(1)}&to=${nov(30)}${/book$/.test(name) ? `&treasuryId=${name === 'cash-book' ? seed.TR.cash.id : seed.TR.egp.id}` : ''}`;
    const r = ok(await a.get(`${C}/reports/${name}?${q}`));
    assert.ok(Array.isArray(r.rows), name);
    for (const lang of ['ar', 'en']) {
      const p = ok(await a.get(`${C}/reports/${name}/print?${q}&lang=${lang}`));
      assert.ok(!/\btrs\.(col|report|kind|src|status|method|cheque|item|cf|fc|kpi|line|side|jsrc|glsrc|dir|recon)\./.test(JSON.stringify(p)), `${name}/${lang}: ${JSON.stringify(p).match(/trs\.[a-z]+\.[A-Za-z_]+/)}`);
    }
    const x = await fetch(`${s.base}${C}/reports/${name}/export.xlsx?${q}`, { headers: { cookie: a.state.cookie } });
    assert.equal(x.status, 200, name);
    readSheet(Buffer.from(await x.arrayBuffer()));
  }
  const fees = ok(await a.get(`${C}/reports/bank-fees?from=${nov(1)}&to=${nov(30)}`));
  assert.equal(fees.totals.amount, '5');
  const cb = ok(await a.get(`${C}/reports/cash-book?treasuryId=${seed.TR.cash.id}&from=${nov(1)}&to=${nov(30)}`));
  assert.equal(cb.closing, '11500'); assert.equal(cb.rows[0].balance, '0');
  const xb = await fetch(`${s.base}${C}/reports/cash-book/export.xlsx?treasuryId=${seed.TR.cash.id}&from=${nov(1)}&to=${nov(30)}`, { headers: { cookie: a.state.cookie } });
  const zip = Buffer.from(await xb.arrayBuffer());
  const sheet = require('../server/core/xlsx/zip').readZip(zip).read('xl/worksheets/sheet1.xml').toString('utf8');
  assert.match(sheet, /<c [^>]*><v>11500<\/v><\/c>/);
  const dash = ok(await a.get(`${C}/dashboard`));
  assert.ok(dash.balances.length >= 1 && dash.cheques.find((c) => c.direction === 'in'));
  const vp = ok(await a.get(`${C}/receipts/${s.app.db.prepare("SELECT id FROM trs_vouchers WHERE purpose = 'إيراد'").get().id}/print?lang=en`));
  assert.ok(vp.title.startsWith('Receipt voucher'));
  // كل سلسلة ترقيم وكل نوع قيد خزينة لها ترجمة باللغتين
  const L = (n) => JSON.parse(fs.readFileSync(path.join(__dirname, '../public/locales', n + '.json'), 'utf8'));
  const ar = L('ar'); const en = L('en');
  for (const { doc_type: d } of s.app.db.prepare('SELECT DISTINCT doc_type FROM document_series').all()) assert.ok(ar['series.doc.' + d] && en['series.doc.' + d], 'series.doc.' + d);
  for (const k of ['receipt', 'payment', 'transfer', 'cheque', 'reversal']) assert.ok(ar['journal.type.treasury_' + k] && en['journal.type.treasury_' + k]);
  // 26) الصلاحيات: إنشاء ≠ ترحيل ≠ عكس؛ الشيكات والتسوية والتقارير والإعدادات
  const u = await makeUser(s, { username: 'maker', permissions: ['treasury_receipts.view', 'treasury_receipts.create'], allBranches: true });
  const d = ok(await u.client.post(`${C}/receipts`, { treasuryId: seed.TR.cash.id, voucherDate: nov(5), purpose: 'قبض', method: 'cash', amount: '5', counterAccountId: seed.acc.otherRev.id }));
  assert.equal((await u.client.post(`${C}/receipts/${d.id}/post`, {})).status, 403);
  assert.equal(err(await u.client.post(`${C}/receipts`, { treasuryId: seed.TR.egp.id, voucherDate: nov(5), purpose: 'قبض', method: 'cheque', chequeNo: 'Z', amount: '5', counterAccountId: seed.acc.otherRev.id })), 'FORBIDDEN');
  assert.equal(err(await u.client.post(`${C}/receipts`, { treasuryId: seed.TR.cash.id, voucherDate: nov(5), purpose: 'قبض', method: 'cash', amount: '5', counterAccountId: seed.A.opening.id, isOpening: true })), 'FORBIDDEN');
  assert.equal((await u.client.get(`${C}/payments`)).status, 403);
  assert.equal((await u.client.get(`${C}/reports/cash-balances`)).status, 403);
  assert.equal((await u.client.put(`${C}/settings`, { requirePaymentApproval: true })).status, 403);
  const setOnly = await makeUser(s, { username: 'setter', permissions: ['treasury_settings.manage'], allBranches: true });
  assert.equal((await setOnly.client.put(`${C}/settings`, { accounts: { bankFeesAccountId: seed.acc.rent.id } })).status, 403);
  ok(await setOnly.client.put(`${C}/settings`, { matchDays: 5 }));
  const chq = s.app.db.prepare('SELECT id FROM trs_cheques LIMIT 1').get().id;
  assert.equal((await u.client.post(`${C}/cheques/${chq}/collect`, {})).status, 403);
  // الصلاحيات الحساسة غير ممنوحة افتراضيًا لأي دور غير المدير العام
  const roles = s.app.db.prepare("SELECT r.name_en, rp.permission FROM role_permissions rp JOIN roles r ON r.id = rp.role_id WHERE rp.permission LIKE 'treasury.override_%'").all();
  assert.deepEqual(roles, []);
  // CSRF وحقن البحث
  const raw = await fetch(`${s.base}${C}/receipts`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: a.state.cookie }, body: '{}' });
  assert.equal(raw.status, 403);
  assert.equal(ok(await a.get(`${C}/receipts?q=${encodeURIComponent("x' OR 1=1 --")}`)).items.length, 0);
  // 27) لا INSERT مباشر إلى gl_entries في كود الخزينة، والقاعدة ترفض قيدًا بلا مستند
  for (const f of fs.readdirSync(path.join(__dirname, '../server/modules/cash-bank')).filter((x) => x.endsWith('.js'))) {
    assert.ok(!/INSERT\s+INTO\s+gl_entries/i.test(fs.readFileSync(path.join(__dirname, '../server/modules/cash-bank', f), 'utf8')), f);
  }
  assert.throws(() => s.app.db.prepare(`INSERT INTO gl_entries (source_type, source_id, source_line_id, doc_type, doc_number, branch_id, fiscal_year_id, fiscal_period_id, posting_date, entry_kind, account_id, currency_id, rate, rate_source, debit_fc, credit_fc, debit, credit, posted_by)
    SELECT 'treasury', 999, 1, 'trs_gl', 'X', branch_id, fiscal_year_id, fiscal_period_id, posting_date, 'normal', account_id, currency_id, rate, rate_source, debit_fc, credit_fc, debit, credit, posted_by FROM gl_entries LIMIT 1`).run());
  assert.throws(() => s.app.db.prepare("INSERT INTO trs_moves (treasury_id, branch_id, move_date, direction, currency_id, amount_fc, amount_base, source_kind, source_id, gl_source_type, gl_source_id, gl_number) VALUES (?, ?, ?, 'in', ?, '5', '5', 'receipt', 1, 'treasury', 1, 'NOPE')")
    .run(seed.TR.cash.id, seed.hq.id, nov(3), seed.egp.id), /follow a posted ledger line/);
  // 28) فحص السلامة يشمل الخزينة: كسر متعمد يُكتشف
  integrity(s);
  s.app.db.exec('DROP TRIGGER trs_moves_no_delete');
  s.app.db.prepare("DELETE FROM trs_moves WHERE source_kind = 'receipt' AND id = (SELECT min(id) FROM trs_moves WHERE source_kind = 'receipt')").run();
  const bad = s.app.services.ledger.integrity();
  assert.equal(bad.ok, false); assert.ok(bad.problems.some((p) => p.type === 'TREASURY_BOOK_MISSING'));
});

// ── 23: تزامن بين عمليات مستقلة ──
test('23 multi-process concurrency: 6 program instances draining one cash box ⇒ never below the available balance; same reference ⇒ one posting; one cheque collected once', { timeout: 120000 }, async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  const ids = [];
  for (let i = 0; i < 6; i++) ids.push(ok(await a.post(`${C}/payments`, { treasuryId: seed.TR.cash.id, voucherDate: nov(6), purpose: 'سحب ' + i, method: 'cash', amount: '3000', counterAccountId: seed.acc.rent.id })).id);
  const clerk = await makeUser(s, { username: 'mpclerk', permissions: ['treasury_payments.view', 'treasury_payments.post', 'treasury_receipts.view', 'treasury_receipts.post', 'treasury_cheques.view', 'treasury_cheques.collect'], allBranches: true });
  const st = clerk.client.state;
  const out = await runWorkers(ids.map((id) => [s.dir, 'request', JSON.stringify({ path: `${C}/payments/${id}/post`, body: { idempotencyKey: key() } }), st.cookie, st.csrf]));
  const res = out.flatMap((o) => o.results);
  assert.equal(res.filter((r) => r.status === 200).length, 3, JSON.stringify(res.map((r) => r.code)));
  assert.ok(res.filter((r) => r.status !== 200).every((r) => r.code === 'INSUFFICIENT_BALANCE'));
  assert.equal(book(s, seed.TR.cash.id), '1000'); assert.equal(gl(s, seed.acc.cash.id), '1000');
  const refs = [];
  for (let i = 0; i < 5; i++) refs.push(ok(await a.post(`${C}/receipts`, { treasuryId: seed.TR.egp.id, voucherDate: nov(7), purpose: 'إيداع', method: 'transfer', reference: 'MP-REF', amount: '10', counterAccountId: seed.acc.otherRev.id })).id);
  const out2 = await runWorkers(refs.map((id) => [s.dir, 'request', JSON.stringify({ path: `${C}/receipts/${id}/post`, body: { idempotencyKey: key() } }), st.cookie, st.csrf]));
  const res2 = out2.flatMap((o) => o.results);
  assert.equal(res2.filter((r) => r.status === 200).length, 1, JSON.stringify(res2.map((r) => r.code)));
  assert.ok(res2.filter((r) => r.status !== 200).every((r) => ['DUPLICATE_REFERENCE', 'FORBIDDEN'].includes(r.code)));
  const chq = await post(s, 'receipt', { treasuryId: seed.TR.egp.id, voucherDate: nov(8), purpose: 'شيك', method: 'cheque', chequeNo: 'MP-C', amount: '900', counterAccountId: seed.acc.otherRev.id });
  const out3 = await runWorkers([0, 1, 2, 3].map(() => [s.dir, 'request', JSON.stringify({ path: `${C}/cheques/${chq.cheque.id}/collect`, body: { date: nov(9), idempotencyKey: key() } }), st.cookie, st.csrf]));
  const res3 = out3.flatMap((o) => o.results);
  assert.equal(res3.filter((r) => r.status === 200).length, 1, JSON.stringify(res3.map((r) => r.code)));
  assert.equal(count(s, 'trs_moves', "source_kind = 'cheque_collect' AND source_id = ?", chq.cheque.id), 1);
  integrity(s);
});
