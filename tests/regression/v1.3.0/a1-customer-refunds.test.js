'use strict';
/*
 * v1.3.0 — A1: رد الرصيد الدائن للعميل نقدًا (كان بلا مسار: اختبار القبول هـ في 1.2.1).
 * كامل وجزئي، تجاوز المتاح، عملة أجنبية بسعر مختلف (فرق صرف)، شيك، العكس، منع التكرار، الصلاحيات والفروع، منع عكس المصدر،
 * والمطابقة بالعملة الأساسية والأصلية بعد كل خطوة.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { startReady, makeUser } = require('../../helpers');
const { ok } = require('../../ledger-helpers');
const { seedSal, L, B: SB, key, arBal, gl } = require('../../sal-helpers');

const E = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);
const sound = (s, label) => { const r = s.app.services.ledger.integrity(); assert.equal(r.ok, true, `${label}: ${JSON.stringify(r.problems.slice(0, 4))}`); };
const reconOk = async (s) => { const r = ok(await s.admin.get(`${SB}/reports/reconciliation`)); assert.equal(r.reconciled, true, JSON.stringify(r.rows.filter((x) => x.status !== 'ok'))); };
async function refund(s, body, client = s.admin) {
  const d = await client.post(`${SB}/refunds`, body);
  if (d.status !== 200) return d;
  return client.post(`${SB}/refunds/${d.body.id}/post`, { idempotencyKey: key() });
}

test('A1 — رد العميل: مرتجع بيع نقدي ⇒ رد كامل؛ لا تجاوز؛ لا عكس للمصدر قبل الرد؛ العكس يعيد الرصيد؛ منع التكرار', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin;
  const inv = ok(await a.post(`${SB}/invoices`, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-11-01', saleType: 'cash', cashTreasuryId: seed.TR.cash.id, warehouseId: seed.W.raw.id, lines: [L(seed, { qty: '2' })] }));
  const pinv = ok(await a.post(`${SB}/invoices/${inv.id}/post`, { idempotencyKey: key() })).document;
  const rt = ok(await a.post(`${SB}/returns`, { invoiceId: pinv.id, returnDate: '2026-11-03', reason: 'إرجاع', warehouseId: seed.W.raw.id, lines: [{ invoiceLineId: pinv.lines[0].id, qty: '2' }] }));
  ok(await a.post(`${SB}/returns/${rt.id}/post`, { idempotencyKey: key() }));
  assert.equal(arBal(s, seed.CU.local.id), '-57');
  const src = ok(await a.get(`${SB}/customers/${seed.CU.local.id}/refundable`)).items;
  assert.deepEqual(src.map((x) => [x.kind, x.remaining]), [['return', '57']]);
  const cash0 = gl(s, seed.acc.cash.id);
  // تجاوز المتاح ⇒ مرفوض عند الحفظ
  assert.equal(E(await a.post(`${SB}/refunds`, { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, refundDate: '2026-11-04', method: 'cash', reason: 'رد قيمة المرتجع', lines: [{ returnId: rt.id, amount: '58' }] })), 'REFUND_EXCEEDS_CREDIT');
  const d = ok(await a.post(`${SB}/refunds`, { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, refundDate: '2026-11-04', method: 'cash', reason: 'رد قيمة المرتجع', lines: [{ returnId: rt.id, amount: '57' }] }));
  const k = key();
  const p1 = ok(await a.post(`${SB}/refunds/${d.id}/post`, { idempotencyKey: k }));
  const p2 = ok(await a.post(`${SB}/refunds/${d.id}/post`, { idempotencyKey: k }));
  assert.equal(p1.number, p2.number, 'نفس المفتاح ⇒ نفس النتيجة');
  assert.equal(E(await a.post(`${SB}/refunds/${d.id}/post`, { idempotencyKey: key() })), 'ALREADY_POSTED');
  assert.equal(arBal(s, seed.CU.local.id), '0');
  assert.equal(gl(s, seed.acc.cash.id), s.app.services.decimal.canonical(s.app.services.decimal.sub(cash0, '57')));
  assert.equal(s.app.db.prepare("SELECT count(*) c FROM trs_vouchers WHERE kind = 'payment' AND number = ?").get(p1.number).c, 1);
  sound(s, 'بعد الرد'); await reconOk(s);
  assert.deepEqual(ok(await a.get(`${SB}/customers/${seed.CU.local.id}/refundable`)).items, []);
  assert.equal(E(await refund(s, { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, refundDate: '2026-11-05', method: 'cash', reason: 'رد مكرر', lines: [{ returnId: rt.id, amount: '1' }] })), 'REFUND_EXCEEDS_CREDIT');
  // لا عكس للمردود (المصدر) وعليه رد قائم
  assert.equal(E(await a.post(`${SB}/returns/${rt.id}/reverse`, { reason: 'محاولة', idempotencyKey: key() })), 'SOURCE_HAS_REFUNDS');
  // عكس الرد ⇒ الرصيد الدائن يعود والمصدر متاح
  ok(await a.post(`${SB}/refunds/${d.id}/reverse`, { reason: 'رد خاطئ', idempotencyKey: key() }));
  assert.equal(arBal(s, seed.CU.local.id), '-57');
  assert.equal(gl(s, seed.acc.cash.id), cash0);
  assert.equal(ok(await a.get(`${SB}/customers/${seed.CU.local.id}/refundable`)).items[0].remaining, '57');
  sound(s, 'بعد عكس الرد'); await reconOk(s);
});

test('A1 — رد العميل: جزئي من دفعة زائدة، وبالدولار بسعر مختلف (فرق صرف محقق) وبشيك صادر، والمطابقة بالعملتين', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin;
  // جزئي: تحصيل 1000 غير مخصص ⇒ رد 300 ⇒ يبقى 700
  const rc = ok(await a.post(`${SB}/receipts`, { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, receiptDate: '2026-11-02', method: 'cash', amount: '1000' }));
  ok(await a.post(`${SB}/receipts/${rc.id}/post`, { idempotencyKey: key() }));
  ok(await refund(s, { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, refundDate: '2026-11-03', method: 'cash', reason: 'دفعة زائدة', lines: [{ receiptId: rc.id, amount: '300' }] }));
  assert.equal(arBal(s, seed.CU.local.id), '-700');
  assert.equal(ok(await a.get(`${SB}/customers/${seed.CU.local.id}/refundable`)).items[0].remaining, '700');
  // لا عكس للتحصيل وعليه رد
  assert.equal(E(await a.post(`${SB}/receipts/${rc.id}/reverse`, { reason: 'محاولة', idempotencyKey: key() })), 'SOURCE_HAS_REFUNDS');
  sound(s, 'جزئي');
  // دولار: تحصيل 100$ بسعر 50 ⇒ رد 40$ بشيك بسعر 52 ⇒ خسارة صرف 80
  const chqOut = ok(await a.post('/api/accounts', { code: '2111', nameAr: 'شيكات صادرة', nameEn: 'Cheques payable', parentId: seed.groups.liab.id }));
  ok(await a.put('/api/cash-bank/settings', { accounts: { chequesOutAccountId: chqOut.id } }));
  ok(await a.post(`/api/currencies/${seed.usd.id}/rates`, { rateType: 'average', effectiveDate: '2026-11-01', rate: '50' }));
  ok(await a.post(`/api/currencies/${seed.usd.id}/rates`, { rateType: 'average', effectiveDate: '2026-11-10', rate: '52' }));
  const ur = ok(await a.post(`${SB}/receipts`, { customerId: seed.CU.usd.id, treasuryId: seed.TR.usd.id, receiptDate: '2026-11-05', method: 'transfer', reference: 'USD-IN', amount: '100' }));
  ok(await a.post(`${SB}/receipts/${ur.id}/post`, { idempotencyKey: key() }));
  const fxLoss0 = gl(s, seed.A.fxLoss.id);
  const rr = await refund(s, { customerId: seed.CU.usd.id, treasuryId: seed.TR.usd.id, refundDate: '2026-11-12', method: 'cheque', chequeNo: 'RF-1', chequeDueDate: '2026-11-20', reason: 'رد جزء من دفعة دولار', lines: [{ receiptId: ur.id, amount: '40' }] });
  assert.equal(rr.status, 200, rr.text);
  assert.equal(rr.body.baseAmount, '2080'); assert.equal(rr.body.fx, '80');
  assert.equal(gl(s, seed.A.fxLoss.id), s.app.services.decimal.canonical(s.app.services.decimal.add(fxLoss0, '80')));
  assert.equal(gl(s, chqOut.id), '-2080', 'الشيك الصادر قبل صرفه');
  const fc = s.app.services.ledger.reconcileControlsFc().find((x) => x.controls.includes('customers') && x.currency === 'USD');
  assert.deepEqual([fc.gl, fc.subledger, fc.ok], ['-60', '-60', true]);
  sound(s, 'دولار وشيك'); await reconOk(s);
  // صرف الشيك ثم العكس ممنوع (الشيك في مرحلة صرف) — قبل الصرف: عكس الرد يعيد كل شيء
  ok(await a.post(`${SB}/refunds/${rr.body.id}/reverse`, { reason: 'إلغاء الشيك', idempotencyKey: key() }));
  assert.equal(gl(s, chqOut.id), '0'); assert.equal(gl(s, seed.A.fxLoss.id), fxLoss0);
  sound(s, 'بعد عكس رد الدولار'); await reconOk(s);
});

test('A1 — رد العميل: الصلاحيات ونطاق الفرع والخزينة من فرع آخر', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin;
  const rc = ok(await a.post(`${SB}/receipts`, { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, receiptDate: '2026-11-02', method: 'cash', amount: '500' }));
  ok(await a.post(`${SB}/receipts/${rc.id}/post`, { idempotencyKey: key() }));
  const body = { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, refundDate: '2026-11-03', method: 'cash', reason: 'رد مبلغ', lines: [{ receiptId: rc.id, amount: '100' }] };
  const clerk = await makeUser(s, { username: 'rf_clerk', permissions: ['customer_refunds.view', 'customer_refunds.create', 'customers.view'], allBranches: true });
  const d = ok(await clerk.client.post(`${SB}/refunds`, body));
  assert.equal(E(await clerk.client.post(`${SB}/refunds/${d.id}/post`, { idempotencyKey: key() })), 'FORBIDDEN');
  const alx = await makeUser(s, { username: 'rf_alx', permissions: ['customer_refunds.view', 'customer_refunds.create', 'customer_refunds.post', 'customers.view'], branchIds: [seed.alx.id] });
  assert.equal((await alx.client.get(`${SB}/refunds/${d.id}`)).status, 404, 'مستند فرع آخر غير مرئي');
  assert.notEqual((await alx.client.post(`${SB}/refunds`, body)).status, 200, 'لا رد من خزينة/عميل فرع آخر');
  assert.equal(E(await a.post(`${SB}/refunds`, { ...body, reason: 'ab' })), 'VALIDATION');
  ok(await a.post(`${SB}/refunds/${d.id}/post`, { idempotencyKey: key() }));
  sound(s, 'صلاحيات');
});
