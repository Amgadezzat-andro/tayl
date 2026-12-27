'use strict';
/*
 * v1.3.0 — B7: أعمار الديون (العملاء والموردين) حسب أقساط شرط السداد.
 * كل قسط في شريحته حسب تاريخ استحقاقه، والمسدَّد يُخصم من الأقدم أولًا (FIFO). الفاتورة بلا أقساط أو بتاريخ استحقاق يدوي
 * تبقى بتاريخ استحقاق واحد. الإجماليات لكل طرف والإجمالي العام = الرصيد المفتوح بالضبط.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { startReady } = require('../../helpers');
const { ok } = require('../../ledger-helpers');
const { seedSal, L, B: SB, postInvoice: postSal, postReceipt, arBal } = require('../../sal-helpers');
const { seedPur, postInvoice: postPur, postPayment, B: PB } = require('../../pur-helpers');

const T3 = { code: 'T306090', nameAr: 'ثلاثة أقساط', nameEn: '30/60/90', kind: 'installments', lines: [{ dueDays: 30, percent: '30' }, { dueDays: 60, percent: '30' }, { dueDays: 90, percent: '40' }] };
const pick = (row, keys) => Object.fromEntries(keys.map((k) => [k, row[k]]));
const BK = ['current', 'b0', 'b1', 'b2', 'b3', 'over'];
const sumOf = (s, xs) => s.app.services.decimal.canonical(s.app.services.decimal.sum(xs.concat(['0'])));

test('B7 — أعمار العملاء بالأقساط: 30/60/90 مسدد جزئيًا (FIFO)، قسط واحد بلا تغيير، تاريخ يدوي، نهاية الشهر، والإجماليات = الرصيد', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin;
  const term = ok(await a.post('/api/payment-terms', T3));
  const base = { customerId: seed.CU.local.id, branchId: seed.hq.id, warehouseId: seed.W.raw.id };
  // (المستندات بترتيب زمني: لا ترحيل مخزون بتاريخ أقدم) أساس نهاية الشهر: فاتورة 07-15 ⇒ أساس 07-31 ⇒ أقساط 08-30 / 09-29 / 10-29 (342 / 342 / 456)
  ok(await a.put(`${SB}/settings`, { dueBasis: 'end_of_month' }));
  const eom = await postSal(s, { ...base, invoiceDate: '2026-07-15', paymentTermId: term.id, lines: [L(seed, { qty: '40' })] });
  assert.equal(ok(await a.get(`${SB}/invoices/${eom.id}`)).dueDate, '2026-10-29');
  ok(await a.put(`${SB}/settings`, { dueBasis: 'invoice_date' }));   // تغيير الإعداد لاحقًا لا يغيّر تقسيم الفاتورة المرحّلة
  // 40 × 25 + 14% = 1140 ⇒ أقساط 342 (08-31) / 342 (09-30) / 456 (10-30)
  const inv = await postSal(s, { ...base, invoiceDate: '2026-08-01', paymentTermId: term.id, lines: [L(seed, { qty: '40' })] });
  assert.equal(inv.dueDate || ok(await a.get(`${SB}/invoices/${inv.id}`)).dueDate, '2026-10-30');
  // تاريخ استحقاق يدوي مختلف عن أطول قسط ⇒ بند واحد بتاريخه (غير مستحق بعد)
  const manual = await postSal(s, { ...base, invoiceDate: '2026-08-01', dueDate: '2026-12-15', paymentTermId: term.id, lines: [L(seed, { qty: '20' })] });   // 570
  // تحصيل 400 ⇒ القسط الأول (342) كاملًا و58 من الثاني ⇒ يبقى 284 + 456
  await postReceipt(s, { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, receiptDate: '2026-11-10', method: 'cash', amount: '400', allocations: [{ invoiceId: inv.id, amount: '400' }] });
  // شرط بقسط واحد (NET30): 10 × 25 + 14% = 285 مستحقة 10-31 ⇒ شريحة 1-30
  const single = await postSal(s, { ...base, invoiceDate: '2026-10-01', paymentTermId: seed.net30.id, lines: [L(seed, { qty: '10' })] });

  const ag = ok(await a.get(`${SB}/reports/aging?asOf=2026-11-30`));
  const row = ag.rows.find((r) => r.customer === 'CUS-LOC');
  // 284 (استحقاق 09-30 ⇒ 61 يومًا ⇒ 61-90) و456 (10-30 ⇒ 31 يومًا ⇒ 31-60) و285 (10-31 ⇒ 30 يومًا ⇒ 1-30) و570 غير مستحق
  // + فاتورة نهاية الشهر: 342 (08-30 ⇒ 92 يومًا ⇒ 91-120) و342 (62 يومًا ⇒ 61-90) و456 (32 يومًا ⇒ 31-60)
  assert.deepEqual(pick(row, BK), { current: '570', b0: '285', b1: '912', b2: '626', b3: '342', over: '0' });
  assert.equal(row.total, '2735');
  assert.equal(row.total, arBal(s, seed.CU.local.id), 'إجمالي العميل = رصيده');
  assert.equal(ag.totals.total, '2735');
  assert.equal(sumOf(s, BK.concat(['credits']).map((k) => ag.totals[k])), ag.totals.total, 'مجموع الشرائح = الإجمالي');
  assert.deepEqual(ag.columns.map((c) => c.key), ['customer', 'customerName', ...BK, 'credits', 'total'], 'الأعمدة كما هي');

  // التفصيلي: سطر لكل قسط مفتوح (القسط الأول المسدد لا يظهر)، والبنود الأخرى سطر واحد
  const det = ok(await a.get(`${SB}/reports/aging?asOf=2026-11-30&detail=1`));
  const lines = det.rows.filter((r) => r.doc.id === inv.id).map((r) => pick(r, ['due', 'open', 'openBase', 'bucket', 'days', 'installment']));
  assert.deepEqual(lines, [
    { due: '2026-09-30', open: '284', openBase: '284', bucket: 'b2', days: 61, installment: '2/3' },
    { due: '2026-10-30', open: '456', openBase: '456', bucket: 'b1', days: 31, installment: '3/3' },
  ]);
  assert.deepEqual(det.rows.filter((r) => r.doc.id === single.id).map((r) => pick(r, ['due', 'openBase', 'bucket', 'installment'])), [{ due: '2026-10-31', openBase: '285', bucket: 'b0', installment: null }]);
  assert.deepEqual(det.rows.filter((r) => r.doc.id === manual.id).map((r) => pick(r, ['due', 'openBase', 'bucket', 'installment'])), [{ due: '2026-12-15', openBase: '570', bucket: 'current', installment: null }]);
  assert.equal(det.totals.openBase, '2735');

  // المتأخرات: الأقساط التي حلّ أجلها فقط (لا القسط اليدوي غير المستحق)، وأقدم استحقاق هو القسط الأول لفاتورة نهاية الشهر
  const od = ok(await a.get(`${SB}/reports/overdue`)).rows.find((r) => r.customer === 'CUS-LOC');
  assert.deepEqual(pick(od, ['invoices', 'oldestDue', 'maxDays', 'overdueBase']), { invoices: 3, oldestDue: '2026-08-30', maxDays: 92, overdueBase: '2165' });
  // غير المحصلة: سطر لكل قسط بحالته، والإجمالي = الرصيد
  const up = ok(await a.get(`${SB}/reports/unpaid`));
  assert.deepEqual(up.rows.filter((r) => r.doc.id === inv.id).map((r) => [r.due, r.openBase, r.state]), [['2026-09-30', '284', 'overdue'], ['2026-10-30', '456', 'overdue']]);
  assert.equal(up.totals.openBase, '2735');

  assert.deepEqual(det.rows.filter((r) => r.doc.id === eom.id).map((r) => [r.due, r.openBase, r.bucket]), [['2026-08-30', '342', 'b3'], ['2026-09-29', '342', 'b2'], ['2026-10-29', '456', 'b1']]);
  // التصدير يعمل بالأعمدة نفسها
  const xl = await a.get(`${SB}/reports/aging/export.xlsx?lang=en`);
  assert.equal(xl.status, 200);
});

test('B7 — أعمار الموردين بالأقساط: 30/60/90 مسدد جزئيًا (FIFO)، قسط واحد بلا تغيير، المستحقات ولوحة المتابعة', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedPur(s); const a = s.admin;
  const term = ok(await a.post('/api/payment-terms', T3));
  const svc = (no, amount, date, extra = {}) => postPur(s, { kind: 'invoice', supplierId: seed.S.local.id, branchId: seed.hq.id, supplierInvoiceNo: no, invoiceDate: date, directReason: 'خدمة صيانة',
    lines: [{ lineKind: 'service', description: 'صيانة', qty: '1', unitPrice: amount, accountId: seed.A.freight.id, costCenterId: seed.cc1.id }], ...extra });
  // 1000 ⇒ 300 (08-31) / 300 (09-30) / 400 (10-30)
  const inv = await svc('B7-1', '1000', '2026-08-01', { paymentTermId: term.id });
  assert.equal(ok(await a.get(`${PB}/invoices/${inv.id}`)).dueDate, '2026-10-30');
  // سداد 500 ⇒ القسط الأول كاملًا و200 من الثاني ⇒ يبقى 100 + 400
  await postPayment(s, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: '2026-11-10', amount: '500', allocations: [{ invoiceId: inv.id, amount: '500' }] });
  // شرط المورد الافتراضي NET30 (قسط واحد): 250 مستحقة 10-31
  const single = await svc('B7-2', '250', '2026-10-01');

  const ag = ok(await a.get(`${PB}/reports/aging?asOf=2026-11-30`));
  const row = ag.rows.find((r) => r.supplier === 'SUP-LOC');
  assert.deepEqual(pick(row, BK), { current: '0', b0: '250', b1: '400', b2: '100', b3: '0', over: '0' });
  assert.equal(row.total, '750');
  assert.equal(ag.totals.total, '750');
  assert.equal(sumOf(s, BK.map((k) => ag.totals[k])), ag.totals.total);
  assert.deepEqual(ag.columns.map((c) => c.key), ['supplier', 'supplierName', ...BK, 'total']);
  const det = ok(await a.get(`${PB}/reports/aging?asOf=2026-11-30&detail=1`));
  assert.deepEqual(det.rows.filter((r) => r.doc.id === inv.id).map((r) => pick(r, ['due', 'open', 'openBase', 'bucket', 'installment'])), [
    { due: '2026-09-30', open: '100', openBase: '100', bucket: 'b2', installment: '2/3' },
    { due: '2026-10-30', open: '400', openBase: '400', bucket: 'b1', installment: '3/3' },
  ]);
  assert.deepEqual(det.rows.filter((r) => r.doc.id === single.id).map((r) => pick(r, ['due', 'openBase', 'bucket', 'installment'])), [{ due: '2026-10-31', openBase: '250', bucket: 'b0', installment: null }]);
  assert.equal(det.totals.openBase, '750');

  // المستحقات: سطر لكل قسط بحالته
  const due = ok(await a.get(`${PB}/reports/due`));
  assert.deepEqual(due.rows.filter((r) => r.doc.id === inv.id).map((r) => [r.due, r.openBase, r.state]), [['2026-09-30', '100', 'overdue'], ['2026-10-30', '400', 'overdue']]);
  assert.equal(due.totals.openBase, '750');

  // قسط لم يحلّ بعد: فاتورة 11-01 بـ 900 ⇒ 270 (12-01، خلال أيام "قريب الاستحقاق") / 270 (12-31) / 360 (01-30) ⇒ كلها غير مستحقة
  const fresh = await svc('B7-3', '900', '2026-11-01', { paymentTermId: term.id });
  const det2 = ok(await a.get(`${PB}/reports/aging?asOf=2026-11-30&detail=1`));
  assert.deepEqual(det2.rows.filter((r) => r.doc.id === fresh.id).map((r) => [r.due, r.openBase, r.bucket]), [['2026-12-01', '270', 'current'], ['2026-12-31', '270', 'current'], ['2027-01-30', '360', 'current']]);
  const sum = ok(await a.get(`${PB}/summary`));
  assert.equal(sum.overdue, '750'); assert.equal(sum.overdueCount, 2);
  const xl = await a.get(`${PB}/reports/aging/export.xlsx?lang=ar`);
  assert.equal(xl.status, 200);
});
