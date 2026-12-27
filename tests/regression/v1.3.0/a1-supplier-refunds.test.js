'use strict';
/*
 * v1.3.0 — A1: استرداد نقدية من المورد (كان بلا مسار: اختبار القبول د في 1.2.1).
 * من دفعة مقدمة (كامل/جزئي) ومن إشعار دائن، تجاوز المتاح، دولار بسعر مختلف (فرق صرف) بشيك وارد، العكس، منع عكس المصدر، منع التكرار،
 * الصلاحيات والفروع، ومطابقة دفتر الموردين وتقرير المطابقة وفحص السلامة بالعملتين.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { startReady, makeUser } = require('../../helpers');
const { ok } = require('../../ledger-helpers');
const { seedTrs, key } = require('../../trs-helpers');
const { postReceipt, gl, B: PB } = require('../../pur-helpers');

const E = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);
const sound = (s, label) => { const r = s.app.services.ledger.integrity(); assert.equal(r.ok, true, `${label}: ${JSON.stringify(r.problems.slice(0, 4))}`); };
const reconOk = async (s) => { const r = ok(await s.admin.get(`${PB}/reports/reconciliation`)); assert.equal(r.reconciled, true, JSON.stringify(r.rows.filter((x) => x.status !== 'ok'))); };
async function advance(s, seed, treasury, amount, date = '2026-11-05') {
  const p = ok(await s.admin.post(`${PB}/payments`, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: treasury.id, payDate: date, amount, advanceReason: 'مقدم توريد', allocations: [] }));
  return ok(await s.admin.post(`${PB}/payments/${p.id}/post`, { idempotencyKey: key() })).document;
}
async function refund(s, body, client = s.admin) {
  const d = await client.post(`${PB}/refunds`, body);
  if (d.status !== 200) return d;
  return client.post(`${PB}/refunds/${d.body.id}/post`, { idempotencyKey: key() });
}

test('A1 — استرداد المورد: من دفعة مقدمة جزئي ثم الباقي؛ لا تجاوز؛ لا عكس للدفعة قبل الاسترداد؛ العكس؛ منع التكرار', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedTrs(s); const a = s.admin;
  const p = await advance(s, seed, seed.TR.cash, '500');
  const adv0 = gl(s, seed.A.advance.id);
  assert.equal(adv0, '500');
  const body = (amount, date = '2026-11-10') => ({ supplierId: seed.S.local.id, treasuryId: seed.TR.cash.id, refundDate: date, method: 'cash', reason: 'رد جزء من المقدم', lines: [{ paymentId: p.id, amount }] });
  assert.equal(E(await a.post(`${PB}/refunds`, body('501'))), 'REFUND_EXCEEDS_CREDIT');
  const d = ok(await a.post(`${PB}/refunds`, body('200')));
  const k = key();
  const r1 = ok(await a.post(`${PB}/refunds/${d.id}/post`, { idempotencyKey: k }));
  assert.equal(ok(await a.post(`${PB}/refunds/${d.id}/post`, { idempotencyKey: k })).number, r1.number);
  assert.equal(E(await a.post(`${PB}/refunds/${d.id}/post`, { idempotencyKey: key() })), 'ALREADY_POSTED');
  assert.equal(gl(s, seed.A.advance.id), '300');
  assert.deepEqual(ok(await a.get(`${PB}/suppliers/${seed.S.local.id}/refundable`)).items.map((x) => [x.kind, x.remaining]), [['advance', '300']]);
  sound(s, 'جزئي'); await reconOk(s);
  assert.equal(E(await a.post(`${PB}/payments/${p.id}/reverse`, { reason: 'محاولة', idempotencyKey: key() })), 'SOURCE_HAS_REFUNDS');
  ok(await refund(s, body('300', '2026-11-11')));
  assert.equal(gl(s, seed.A.advance.id), '0');
  assert.deepEqual(ok(await a.get(`${PB}/suppliers/${seed.S.local.id}/refundable`)).items, []);
  sound(s, 'الباقي'); await reconOk(s);
  ok(await a.post(`${PB}/refunds/${d.id}/reverse`, { reason: 'استرداد خاطئ', idempotencyKey: key() }));
  assert.equal(gl(s, seed.A.advance.id), '200');
  sound(s, 'بعد العكس'); await reconOk(s);
});

test('A1 — استرداد المورد: من إشعار دائن بعد مردود (مبلغ مستحق الاسترداد)، ولا عكس للإشعار قبل الاسترداد', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedTrs(s); const a = s.admin;
  const rc = await postReceipt(s, { supplierId: seed.S.local.id, warehouseId: seed.W.raw.id, receiptDate: '2026-11-03', directReason: 'توريد', lines: [{ lineKind: 'item', itemId: seed.I.sugar.id, qtyAccepted: '10', unitPrice: '10' }] });
  const draft = ok(await a.post(`${PB}/invoices/from-receipts`, { receiptIds: [rc.id], invoiceDate: '2026-11-04', supplierInvoiceNo: 'RF-INV' }));
  const inv = ok(await a.post(`${PB}/invoices/${draft.id}/post`, { idempotencyKey: key() })).document;
  // سداد كامل ثم مردود ⇒ الإشعار الدائن رصيد مستحق الاسترداد
  const pay = ok(await a.post(`${PB}/payments`, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: '2026-11-05', amount: inv.total, allocations: [{ invoiceId: inv.id, amount: inv.total }] }));
  ok(await a.post(`${PB}/payments/${pay.id}/post`, { idempotencyKey: key() }));
  const ret = ok(await a.post(`${PB}/receipts/${rc.id}/return`, { returnDate: '2026-11-06', reason: 'غير مطابق', lines: [{ receiptLineId: rc.lines[0].id, qty: '3' }] }));
  ok(await a.post(`${PB}/returns/${ret.id}/post`, { idempotencyKey: key() }));
  const cn = ok(await a.post(`${PB}/returns/${ret.id}/credit-note`, { invoiceDate: '2026-11-06', supplierInvoiceNo: 'CN-RF' }));
  const pcn = ok(await a.post(`${PB}/invoices/${cn.id}/post`, { idempotencyKey: key() })).document;
  const ap0 = gl(s, seed.A.ap.id);
  assert.ok(!ap0.startsWith('-'), `المورد مدين لنا: ${ap0}`);
  const rr = await refund(s, { supplierId: seed.S.local.id, treasuryId: seed.TR.cash.id, refundDate: '2026-11-08', method: 'cash', reason: 'استرداد قيمة المردود', lines: [{ creditId: pcn.id, amount: pcn.total }] });
  assert.equal(rr.status, 200, rr.text);
  assert.equal(gl(s, seed.A.ap.id), '0');
  assert.equal(E(await a.post(`${PB}/invoices/${pcn.id}/reverse`, { reason: 'محاولة', idempotencyKey: key() })), 'SOURCE_HAS_REFUNDS');
  sound(s, 'إشعار دائن'); await reconOk(s);
});

test('A1 — استرداد المورد: دولار بسعر مختلف بشيك وارد (فرق صرف ربح) والمطابقة الأصلية، والصلاحيات والفروع', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedTrs(s); const a = s.admin;
  ok(await a.post(`/api/currencies/${seed.usd.id}/rates`, { rateType: 'average', effectiveDate: '2026-11-10', rate: '52' }));
  const p = ok(await a.post(`${PB}/payments`, { supplierId: seed.S.foreign.id, branchId: seed.hq.id, treasuryId: seed.TR.usd.id, payDate: '2026-11-05', amount: '100', advanceReason: 'مقدم استيراد', allocations: [] }));
  ok(await a.post(`${PB}/payments/${p.id}/post`, { idempotencyKey: key(), overdraftReason: 'اختبار' }));
  const gain0 = gl(s, seed.A.fxGain.id);
  const body = { supplierId: seed.S.foreign.id, treasuryId: seed.TR.usd.id, refundDate: '2026-11-12', method: 'cheque', chequeNo: 'SUP-RF', chequeBank: 'بنك المورد', chequeDueDate: '2026-11-25', reason: 'رد جزء من مقدم الاستيراد', lines: [{ paymentId: p.id, amount: '40' }] };
  const clerk = await makeUser(s, { username: 'prf_clerk', permissions: ['purchasing_refunds.view', 'purchasing_refunds.create', 'purchasing_suppliers.view'], allBranches: true });
  const d = ok(await clerk.client.post(`${PB}/refunds`, body));
  assert.equal(E(await clerk.client.post(`${PB}/refunds/${d.id}/post`, { idempotencyKey: key() })), 'FORBIDDEN');
  const alx = await makeUser(s, { username: 'prf_alx', permissions: ['purchasing_refunds.view', 'purchasing_refunds.create', 'purchasing_refunds.post'], branchIds: [seed.alx.id] });
  assert.equal((await alx.client.get(`${PB}/refunds/${d.id}`)).status, 404);
  const r = ok(await a.post(`${PB}/refunds/${d.id}/post`, { idempotencyKey: key() }));
  assert.equal(r.baseAmount, '2080'); assert.equal(r.fx, '80');   // المقدم 40$ سُجّل بسعر 50 = 2000، الاسترداد بسعر 52
  assert.equal(gl(s, seed.A.fxGain.id), s.app.services.decimal.canonical(s.app.services.decimal.sub(gain0, '80')));
  assert.equal(gl(s, seed.X.chequesIn.id), '2080', 'شيك تحت التحصيل');
  const fc = s.app.services.ledger.reconcileControlsFc().find((x) => x.controls.includes('suppliers') && x.currency === 'USD');
  assert.deepEqual([fc.gl, fc.subledger, fc.ok], ['60', '60', true]);
  sound(s, 'دولار'); await reconOk(s);
  ok(await a.post(`${PB}/refunds/${d.id}/reverse`, { reason: 'إلغاء الشيك', idempotencyKey: key() }));
  assert.equal(gl(s, seed.X.chequesIn.id), '0'); assert.equal(gl(s, seed.A.fxGain.id), gain0);
  sound(s, 'بعد عكس الدولار'); await reconOk(s);
});

test('A1 — استرداد المورد: لا استرداد بتاريخ داخل تسوية بنكية معتمدة (حارس الخزينة يسري على السند الداخلي)، وبعد تاريخها يُقبل', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedTrs(s); const a = s.admin;
  const T = seed.TR.egp.id;
  const p = await advance(s, seed, seed.TR.cash, '500', '2026-11-02');
  const rec = ok(await a.post('/api/cash-bank/reconciliations', { treasuryId: T, asOf: '2026-11-10', statementBalance: '0' }));
  ok(await a.post(`/api/cash-bank/reconciliations/${rec.id}/approve`, {}));
  const body = (date) => ({ supplierId: seed.S.local.id, treasuryId: T, refundDate: date, method: 'transfer', reference: 'RF-' + date, reason: 'استرداد مقدم للبنك', lines: [{ paymentId: p.id, amount: '200' }] });
  assert.equal(E(await refund(s, body('2026-11-08'))), 'TREASURY_RECONCILED_PERIOD');
  assert.equal(s.app.db.prepare("SELECT count(*) c FROM pur_refunds WHERE status = 'posted'").get().c, 0, 'لا شيء رُحّل');
  sound(s, 'بعد الرفض');
  const r = await refund(s, body('2026-11-12'));
  assert.equal(r.status, 200, r.text);
  assert.equal(gl(s, seed.A.advance.id), '300');
  sound(s, 'بعد القبول'); await reconOk(s);
});
