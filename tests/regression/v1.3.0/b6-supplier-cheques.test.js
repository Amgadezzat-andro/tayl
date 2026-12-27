'use strict';
/*
 * v1.3.0 — B6: سداد الموردين بشيك آجل مرتبط بدورة الشيكات الصادرة في الخزينة.
 * الترحيل: الموردين مدين ← شيكات صادرة دائن (البنك لا يتأثر) + الشيك في السجل «مُصدَر»؛ الصرف ينقل الشيكات الصادرة إلى البنك؛
 * العكس قبل الصرف (مُصدَر/مُسلَّم/مقدَّم) يعيد الفواتير مستحقة ويلغي الشيك، وبعد الصرف ممنوع؛ إلغاء الشيك أو عكس سنده من الخزينة ممنوع؛
 * دولار بفرق صرف؛ الصلاحيات والفروع؛ منع التكرار؛ ومطابقة دفتر الموردين (بالقيمة وبالعملة) وتقرير المطابقة وفحص السلامة في كل خطوة.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { startReady, makeUser } = require('../../helpers');
const { ok } = require('../../ledger-helpers');
const { seedTrs, gl, book, key, C: CB } = require('../../trs-helpers');
const { B: PB } = require('../../pur-helpers');

const E = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);
const F = (r) => (r.body && r.body.error && r.body.error.details && r.body.error.details.fields) || {};
const sound = (s, label) => { const r = s.app.services.ledger.integrity(); assert.equal(r.ok, true, `${label}: ${JSON.stringify(r.problems.slice(0, 4))}`); };
const reconOk = async (s, label) => { const r = ok(await s.admin.get(`${PB}/reports/reconciliation`)); assert.equal(r.reconciled, true, `${label}: ${JSON.stringify(r.rows.filter((x) => x.status !== 'ok'))}`); };
const check = async (s, label) => { sound(s, label); await reconOk(s, label); };

async function invoice(s, seed, supplier, amount, no, date = '2026-11-03') {
  const d = ok(await s.admin.post(`${PB}/invoices`, { kind: 'invoice', supplierId: supplier.id, branchId: seed.hq.id, supplierInvoiceNo: no, invoiceDate: date, directReason: 'خدمة',
    lines: [{ lineKind: 'service', description: 'صيانة', qty: '1', unitPrice: amount, accountId: seed.A.freight.id }] }));
  return ok(await s.admin.post(`${PB}/invoices/${d.id}/post`, { idempotencyKey: key() })).document;
}
const outstanding = async (s, id) => ok(await s.admin.get(`${PB}/invoices/${id}`)).outstanding;
const chequeOf = async (s, no) => ok(await s.admin.get(`${CB}/cheques?direction=out`)).items.find((c) => c.chequeNo === no);

test('B6 — شيك آجل لمورد: الترحيل للشيكات الصادرة والسجل، منع الإلغاء/العكس من الخزينة، الصرف للبنك، ومنع العكس بعد الصرف', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedTrs(s); const a = s.admin;
  const inv = await invoice(s, seed, seed.S.local, '1000', 'CHQ-INV-1');
  const bank0 = gl(s, seed.X.bankEgp.id);
  const book0 = book(s, seed.TR.egp.id);
  const body = { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.egp.id, payDate: '2026-11-10', amount: '1000', chequeNo: 'CH-1001', chequeBank: 'بنك اختبار',
    chequeDueDate: '2027-01-15', allocations: [{ invoiceId: inv.id, amount: '1000' }] };
  // تحقق الحقول: الرقم بلا استحقاق، الخزينة النقدية، الاستحقاق قبل تاريخ السداد
  assert.deepEqual(F(await a.post(`${PB}/payments`, { ...body, chequeDueDate: null })), { chequeDueDate: 'REQUIRED' });
  assert.deepEqual(F(await a.post(`${PB}/payments`, { ...body, treasuryId: seed.TR.cash.id })), { chequeNo: 'CHEQUE_NEEDS_BANK' });
  assert.deepEqual(F(await a.post(`${PB}/payments`, { ...body, chequeDueDate: '2026-11-09' })), { chequeDueDate: 'BEFORE_PAY_DATE' });
  const d = ok(await a.post(`${PB}/payments`, body));
  // منع التكرار: نفس المفتاح يعيد النتيجة نفسها، ومفتاح جديد ⇒ مرحّل من قبل
  const k = key();
  const r1 = ok(await a.post(`${PB}/payments/${d.id}/post`, { idempotencyKey: k }));
  assert.equal(ok(await a.post(`${PB}/payments/${d.id}/post`, { idempotencyKey: k })).number, r1.number);
  assert.equal(E(await a.post(`${PB}/payments/${d.id}/post`, { idempotencyKey: key() })), 'ALREADY_POSTED');
  const p = r1.document;
  assert.ok(p.voucherNumber, 'سند صرف داخلي');
  assert.equal(p.cheque.status, 'issued');
  assert.equal(p.chequeNo, 'CH-1001'); assert.equal(p.chequeDueDate, '2027-01-15');
  // الأثر: الموردين 0، شيكات صادرة دائن 1000، البنك والدفتر بلا تغيير، الفاتورة مسددة
  assert.equal(gl(s, seed.A.ap.id), '0');
  assert.equal(gl(s, seed.X.chequesOut.id), '-1000');
  assert.equal(gl(s, seed.X.bankEgp.id), bank0);
  assert.equal(book(s, seed.TR.egp.id), book0);
  assert.equal(await outstanding(s, inv.id), '0');
  assert.equal(s.app.db.prepare('SELECT count(*) n FROM trs_moves WHERE source_kind = ? AND source_id = ?').get('supplier_payment', d.id).n, 0);
  const ch = await chequeOf(s, 'CH-1001');
  assert.equal(ch.status, 'issued'); assert.equal(ch.amount, '1000'); assert.equal(ch.dueDate, '2027-01-15'); assert.equal(ch.voucherNumber, p.voucherNumber);
  await check(s, 'بعد الترحيل');
  // نفس رقم الشيك على نفس البنك ⇒ مكرر
  const inv2 = await invoice(s, seed, seed.S.local, '300', 'CHQ-INV-2');
  const dup = ok(await a.post(`${PB}/payments`, { ...body, amount: '300', allocations: [{ invoiceId: inv2.id, amount: '300' }] }));
  assert.equal(E(await a.post(`${PB}/payments/${dup.id}/post`, { idempotencyKey: key() })), 'DUPLICATE_CHEQUE');
  ok(await a.post(`${PB}/payments/${dup.id}/cancel`, {}));
  // إلغاء الشيك أو عكس سنده من الخزينة ممنوع (يعكس الأستاذ ويترك الفاتورة مسددة)
  assert.equal(E(await a.post(`${CB}/cheques/${ch.id}/cancel`, { reason: 'إلغاء من الخزينة' })), 'SUPPLIER_CHEQUE_USE_PAYMENT');
  assert.equal(E(await a.post(`${CB}/payments/${p.voucherId}/reverse`, { reason: 'عكس من الخزينة' })), 'SUPPLIER_CHEQUE_USE_PAYMENT');
  assert.equal((await chequeOf(s, 'CH-1001')).status, 'issued');
  assert.equal(gl(s, seed.X.chequesOut.id), '-1000');
  await check(s, 'بعد المحاولات المرفوضة');
  // التسليم ثم الصرف: شيكات صادرة ← البنك، وحركة الدفتر عند الصرف
  ok(await a.post(`${CB}/cheques/${ch.id}/deliver`, { idempotencyKey: key() }));
  const kc = key();
  ok(await a.post(`${CB}/cheques/${ch.id}/clear`, { date: '2026-11-30', idempotencyKey: kc }));
  ok(await a.post(`${CB}/cheques/${ch.id}/clear`, { date: '2026-11-30', idempotencyKey: kc }));   // إعادة الطلب بنفس المفتاح لا تكرر القيد
  assert.equal(gl(s, seed.X.chequesOut.id), '0');
  assert.equal(gl(s, seed.X.bankEgp.id), s.app.services.decimal.canonical(s.app.services.decimal.sub(bank0, '1000')));
  assert.equal(book(s, seed.TR.egp.id), s.app.services.decimal.canonical(s.app.services.decimal.sub(book0, '1000')));
  assert.equal(ok(await a.get(`${PB}/payments/${d.id}`)).cheque.status, 'cleared');
  await check(s, 'بعد الصرف');
  // بعد الصرف: عكس الدفعة ممنوع برسالة واضحة
  assert.equal(E(await a.post(`${PB}/payments/${d.id}/reverse`, { reason: 'محاولة بعد الصرف', idempotencyKey: key() })), 'CHEQUE_CLEARED');
  assert.equal(ok(await a.get(`${PB}/payments/${d.id}`)).status, 'posted');
  await check(s, 'بعد رفض العكس');
});

test('B6 — العكس قبل الصرف (مُصدَر ثم مقدَّم/مرتد) يعيد الفواتير مستحقة ويلغي الشيك، مع دفعة مقدمة وخصم مكتسب', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedTrs(s); const a = s.admin;
  const inv = await invoice(s, seed, seed.S.local, '800', 'CHQ-R-1');
  const ap0 = gl(s, seed.A.ap.id);
  // مُصدَر ⇒ عكس
  const d1 = ok(await a.post(`${PB}/payments`, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.egp.id, payDate: '2026-11-10', amount: '900', chequeNo: 'CH-2001',
    chequeDueDate: '2026-12-20', advanceReason: 'مقدم على توريد قادم', allocations: [{ invoiceId: inv.id, amount: '780', discount: '20' }] }));
  const p1 = ok(await a.post(`${PB}/payments/${d1.id}/post`, { idempotencyKey: key() })).document;
  assert.equal(p1.advanceAmount, '120');
  assert.equal(gl(s, seed.A.ap.id), '0'); assert.equal(gl(s, seed.A.advance.id), '120'); assert.equal(gl(s, seed.X.chequesOut.id), '-900'); assert.equal(gl(s, seed.A.discount.id), '-20');
  await check(s, 'شيك بمقدمة وخصم');
  const kr = key();
  ok(await a.post(`${PB}/payments/${d1.id}/reverse`, { reason: 'الشيك لم يُسلَّم', idempotencyKey: kr }));
  ok(await a.post(`${PB}/payments/${d1.id}/reverse`, { reason: 'الشيك لم يُسلَّم', idempotencyKey: kr }));   // منع التكرار
  assert.equal(E(await a.post(`${PB}/payments/${d1.id}/reverse`, { reason: 'مرة ثانية', idempotencyKey: key() })), 'NOT_POSTED');
  const g1 = ok(await a.get(`${PB}/payments/${d1.id}`));
  assert.equal(g1.status, 'reversed'); assert.equal(g1.cheque.status, 'cancelled');
  assert.equal(gl(s, seed.A.ap.id), ap0); assert.equal(gl(s, seed.A.advance.id), '0'); assert.equal(gl(s, seed.X.chequesOut.id), '0'); assert.equal(gl(s, seed.A.discount.id), '0');
  assert.equal(await outstanding(s, inv.id), '800');
  const v1 = s.app.db.prepare('SELECT status FROM trs_vouchers WHERE id = ?').get(g1.voucherId);
  assert.equal(v1.status, 'reversed');
  await check(s, 'بعد العكس (مُصدَر)');
  // رقم الشيك الملغى يُعاد استخدامه؛ شيك مقدَّم للبنك ثم ارتد (رصيد غير كافٍ) ⇒ عكس الدفعة متاح والشيك «ملغى»
  const d2 = ok(await a.post(`${PB}/payments`, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.egp.id, payDate: '2026-11-12', amount: '800', chequeNo: 'CH-2001',
    chequeDueDate: '2026-11-25', allocations: [{ invoiceId: inv.id, amount: '800' }] }));
  const p2 = ok(await a.post(`${PB}/payments/${d2.id}/post`, { idempotencyKey: key() })).document;
  const ch = ok(await a.get(`${CB}/cheques?direction=out&status=issued`)).items.find((c) => c.chequeNo === 'CH-2001');
  assert.equal(ch.voucherNumber, p2.voucherNumber);
  ok(await a.post(`${CB}/cheques/${ch.id}/present`, { idempotencyKey: key() }));
  await check(s, 'مقدَّم');
  ok(await a.post(`${PB}/payments/${d2.id}/reverse`, { reason: 'ارتد الشيك من البنك', idempotencyKey: key() }));
  assert.equal(ok(await a.get(`${PB}/payments/${d2.id}`)).cheque.status, 'cancelled');
  assert.equal(await outstanding(s, inv.id), '800');
  assert.equal(gl(s, seed.X.chequesOut.id), '0'); assert.equal(gl(s, seed.A.ap.id), ap0);
  await check(s, 'بعد العكس (مقدَّم)');
  // السداد النقدي العادي بلا شيك كما هو: يخفض الخزينة مباشرة وله حركة دفتر
  const cashBefore = gl(s, seed.acc.cash.id);
  const d3 = ok(await a.post(`${PB}/payments`, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: '2026-11-13', amount: '800', allocations: [{ invoiceId: inv.id, amount: '800' }] }));
  const p3 = ok(await a.post(`${PB}/payments/${d3.id}/post`, { idempotencyKey: key() })).document;
  assert.equal(p3.voucherId, null); assert.equal(p3.cheque, null);
  assert.equal(gl(s, seed.acc.cash.id), s.app.services.decimal.canonical(s.app.services.decimal.sub(cashBefore, '800')));
  assert.equal(s.app.db.prepare('SELECT count(*) n FROM trs_moves WHERE source_kind = ? AND source_id = ?').get('supplier_payment', d3.id).n, 1);
  await check(s, 'سداد نقدي');
});

test('B6 — شيك دولار لمورد خارجي بسعر مختلف (فرق صرف) والمطابقة بالعملة الأصلية في كل خطوة', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedTrs(s); const a = s.admin;
  const inv = await invoice(s, seed, seed.S.foreign, '100', 'USD-CHQ-1');   // سعر 50 ⇒ 5000
  assert.equal(inv.baseTotal, '5000');
  ok(await a.post(`/api/currencies/${seed.usd.id}/rates`, { rateType: 'average', effectiveDate: '2026-11-10', rate: '52' }));
  const d = ok(await a.post(`${PB}/payments`, { supplierId: seed.S.foreign.id, branchId: seed.hq.id, treasuryId: seed.TR.usd.id, payDate: '2026-11-10', amount: '100', chequeNo: 'USD-77',
    chequeDueDate: '2026-12-31', allocations: [{ invoiceId: inv.id, amount: '100' }] }));
  // لا رصيد في بنك الدولار ولا سحب على المكشوف: الشيك الآجل لا يخفض البنك الآن ⇒ لا فحص متاح عند الترحيل
  const p = ok(await a.post(`${PB}/payments/${d.id}/post`, { idempotencyKey: key() })).document;
  assert.equal(p.baseAmount, '5200');
  assert.equal(gl(s, seed.A.ap.id), '0');
  assert.equal(gl(s, seed.X.chequesOut.id), '-5200');
  assert.equal(gl(s, seed.A.fxLoss.id), '200');
  const fc = s.app.db.prepare('SELECT dec_sum(credit_fc) c FROM trs_gl_lines WHERE role = ? AND currency_id = ?').get('cheques_out', seed.usd.id).c;
  assert.equal(fc, '100');
  await check(s, 'دولار بعد الترحيل');
  const ch = await chequeOf(s, 'USD-77');
  assert.equal(ch.currency, 'USD');
  // الصرف يتطلب المتاح (أو تجاوزًا بسبب) — بنفس سعر الشيك
  assert.equal(E(await a.post(`${CB}/cheques/${ch.id}/clear`, { date: '2026-11-30', idempotencyKey: key() })), 'OVERDRAFT_REASON_REQUIRED');
  ok(await a.post(`${CB}/cheques/${ch.id}/clear`, { date: '2026-11-30', overrideReason: 'تمويل لاحق', idempotencyKey: key() }));
  assert.equal(gl(s, seed.X.chequesOut.id), '0');
  assert.equal(gl(s, seed.acc.bankUsd.id), '-5200');
  await check(s, 'دولار بعد الصرف');
  assert.equal(E(await a.post(`${PB}/payments/${d.id}/reverse`, { reason: 'بعد الصرف', idempotencyKey: key() })), 'CHEQUE_CLEARED');
});

test('B6 — الصلاحيات والفروع: الترحيل بصلاحيات المشتريات وحدها، والصرف بصلاحية الشيكات، والعكس بصلاحيته، ولا وصول لفرع آخر', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedTrs(s); const a = s.admin;
  const inv = await invoice(s, seed, seed.S.local, '500', 'PERM-1');
  const clerk = await makeUser(s, { username: 'pur_clerk', allBranches: true, permissions: ['purchasing_payments.view', 'purchasing_payments.create', 'purchasing_payments.post'] });
  const alxUser = await makeUser(s, { username: 'alx_clerk', branchIds: [seed.alx.id], permissions: ['purchasing_payments.view', 'purchasing_payments.create', 'purchasing_payments.post', 'purchasing_payments.reverse'] });
  const body = { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.egp.id, payDate: '2026-11-10', amount: '500', chequeNo: 'P-1', chequeDueDate: '2026-12-10',
    allocations: [{ invoiceId: inv.id, amount: '500' }] };
  // فرع آخر: لا إنشاء ولا ترحيل ولا عكس لسند فرع الرئيسي
  assert.notEqual((await alxUser.client.post(`${PB}/payments`, body)).status, 200);
  const d = ok(await clerk.client.post(`${PB}/payments`, body));
  assert.equal((await alxUser.client.post(`${PB}/payments/${d.id}/post`, { idempotencyKey: key() })).status, 404);
  // موظف المشتريات بلا صلاحيات الخزينة يرحّل (السند الداخلي يمر بصلاحية الدفعة)
  const p = ok(await clerk.client.post(`${PB}/payments/${d.id}/post`, { idempotencyKey: key() })).document;
  assert.equal(p.cheque.status, 'issued');
  await check(s, 'ترحيل بصلاحية المشتريات');
  // بلا صلاحية العكس ⇒ ممنوع؛ ومستخدم الفرع الآخر لا يرى السند
  assert.equal((await clerk.client.post(`${PB}/payments/${d.id}/reverse`, { reason: 'بلا صلاحية', idempotencyKey: key() })).status, 403);
  assert.equal((await alxUser.client.post(`${PB}/payments/${d.id}/reverse`, { reason: 'فرع آخر', idempotencyKey: key() })).status, 404);
  // الصرف من سجل الشيكات يتطلب صلاحية الشيكات
  const ch = await chequeOf(s, 'P-1');
  assert.equal((await clerk.client.post(`${CB}/cheques/${ch.id}/clear`, { idempotencyKey: key() })).status, 403);
  // مستخدم بصلاحية الخزينة (إلغاء شيك/عكس سند) لا يتجاوز ربط الشيك بدفعة المورد
  const trs = await makeUser(s, { username: 'trs_user', allBranches: true, permissions: ['treasury_cheques.view', 'treasury_cheques.cancel', 'treasury_cheques.clear', 'treasury_payments.reverse', 'treasury_payments.view'] });
  assert.equal(E(await trs.client.post(`${CB}/cheques/${ch.id}/cancel`, { reason: 'إلغاء', idempotencyKey: key() })), 'SUPPLIER_CHEQUE_USE_PAYMENT');
  assert.equal(E(await trs.client.post(`${CB}/payments/${p.voucherId}/reverse`, { reason: 'عكس', idempotencyKey: key() })), 'SUPPLIER_CHEQUE_USE_PAYMENT');
  ok(await a.post(`${PB}/payments/${d.id}/reverse`, { reason: 'تصحيح', idempotencyKey: key() }));
  await check(s, 'بعد العكس');
});
