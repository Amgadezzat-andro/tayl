'use strict';
/*
 * المراجعة النهائية لإغلاق TAYL ERP — اختبارات تكامل من البداية للنهاية على قواعد مؤقتة (لا data/tayl.db).
 * بعد كل سلسلة: فحص السلامة كاملًا + المطابقة بالقيمة (أساسي وأصلي) + لا تكرار في الأستاذ + لا حركات يتيمة + لا أرصدة مخزون سالبة/بلا قيمة
 * + ميزان المراجعة والمركز المالي متزنان.
 *  أ) شراء ← استلام ← فاتورة مورد ← سداد؛ بيع ← تسليم ← فاتورة ← تحصيل؛ جرد وتحويل وعكس؛ أمر إنتاج كامل وإقفاله؛ عملات أجنبية؛ فرع آخر؛ مركز تكلفة.
 *  ب) خزينة وبنك: شيك وارد وتحصيله، شيك صادر وصرفه، تحويل بين فرعين، كشف بنك وتسوية معتمدة؛ أصل: اقتناء وإهلاك وتحسين واستبعاد بالبيع.
 *  ج) أرصدة مفتوحة للعملاء والموردين في 2025 ← إقفال الفترات والسنة وترحيل الأرصدة ← تحصيل وسداد في 2026 ← إعادة فتح السنة وإعادة إقفالها.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { startReady } = require('./helpers');
const { ok } = require('./ledger-helpers');
const { diagnose } = require('../scripts/lib/control-diagnostics');

const E = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);
const CTX = { user: { id: 1, isSuperAdmin: true }, access: { allBranches: true, can: () => true, assertBranch() {}, branchAllowed: () => true, branchIds: () => [], scope: () => ({ all: true, ids: null }), sqlFilter: () => ({ sql: '1 = 1', params: [] }) } };

/** الفحوص العامة بعد كل سلسلة. */
function globalChecks(s, label, { asOf = '2026-11-30', from = '2026-01-01' } = {}) {
  const db = s.app.db; const S = s.app.services;
  const r = diagnose(s.app);
  assert.equal(r.summary.integrityOk, true, `${label}: integrity ${JSON.stringify(r.otherIntegrityProblems.slice(0, 3))} ${JSON.stringify(r.differences.slice(0, 2).map((d) => [d.account, d.branch, d.difference, d.sources]))}`);
  assert.equal(r.summary.baseDifferences, 0, `${label}: base differences`);
  assert.equal(r.summary.fcDifferences, 0, `${label}: fc differences ${JSON.stringify(r.fcDifferences)}`);
  assert.equal(db.prepare('SELECT count(*) c FROM (SELECT 1 FROM gl_entries GROUP BY source_type, source_id, source_line_id HAVING count(*) > 1)').get().c, 0, `${label}: duplicate ledger lines`);
  assert.equal(db.prepare("SELECT count(*) c FROM inv_moves m JOIN inv_documents d ON d.id = m.doc_id WHERE d.status <> 'posted'").get().c, 0, `${label}: moves of unposted docs`);
  assert.equal(db.prepare("SELECT count(*) c FROM inv_pools WHERE qty LIKE '-%' OR value LIKE '-%' OR (qty = '0' AND value <> '0') OR (qty <> '0' AND value = '0')").get().c, 0, `${label}: invalid stock pools`);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'trs_moves'").get()) {
    assert.equal(db.prepare("SELECT count(*) c FROM trs_moves m WHERE NOT EXISTS (SELECT 1 FROM gl_entries g WHERE g.source_type = m.gl_source_type AND g.source_id = m.gl_source_id)").get().c, 0, `${label}: orphan treasury moves`);
  }
  const tb = S.ledgerReports.trialBalance(CTX, { from, to: asOf, branch: 'all', level: '15' });
  assert.ok(tb.totals.balanced.all, `${label}: trial balance`);
  const bs = S.financialStatements.balanceSheet(CTX, { asOf });
  assert.ok(bs.balanced, `${label}: balance sheet`);
  return r;
}

test('إغلاق أ — دورات المشتريات والمبيعات والمخزون والتصنيع والعملات والفروع ومراكز التكلفة متكاملة ومطابقة', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const { seedMfg, approvedOrder: mfgOrder, postMaterial, key, B: MB } = require('./mfg-helpers');
  const { L, approvedOrder: salOrder, B: SB } = require('./sal-helpers');
  const { postReceipt: purReceipt, B: PB } = require('./pur-helpers');
  const { post: journal } = require('./year-end-helpers');
  const seed = await seedMfg(s); const a = s.admin;

  // ── المشتريات: استلام ← فاتورة من الاستلام ← سداد ──
  const rc = await purReceipt(s, { supplierId: seed.S.local.id, warehouseId: seed.W.raw.id, receiptDate: '2026-11-02', directReason: 'توريد', lines: [{ lineKind: 'item', itemId: seed.I.sugar.id, qtyAccepted: '50', unitPrice: '10' }] });
  const pd = ok(await a.post(`${PB}/invoices/from-receipts`, { receiptIds: [rc.id], invoiceDate: '2026-11-03', supplierInvoiceNo: 'ACC-P1' }));
  const pinv = ok(await a.post(`${PB}/invoices/${pd.id}/post`, { idempotencyKey: key() })).document;
  const pay = ok(await a.post(`${PB}/payments`, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: '2026-11-04', amount: pinv.total, allocations: [{ invoiceId: pinv.id, amount: pinv.total }] }));
  ok(await a.post(`${PB}/payments/${pay.id}/post`, { idempotencyKey: key(), overdraftReason: 'اختبار القبول' }));
  assert.equal(ok(await a.get(`${PB}/invoices/${pinv.id}`)).outstanding, '0');
  assert.equal(ok(await a.get(`${PB}/reports/reconciliation`)).reconciled, true);

  // ── المبيعات: أمر ← تسليم ← فاتورة من التسليم ← تحصيل ──
  const so = await salOrder(s, seed, { orderDate: '2026-11-05', lines: [L(seed, { qty: '20' })] });
  const dl = ok(await a.post(`${SB}/orders/${so.id}/delivery`, { warehouseId: seed.W.raw.id, deliveryDate: '2026-11-06' }));
  ok(await a.put(`${SB}/deliveries/${dl.id}`, { lines: [{ orderLineId: so.lines[0].id, qty: '20' }] }));
  ok(await a.post(`${SB}/deliveries/${dl.id}/post`, { idempotencyKey: key() }));
  const sinv = ok(await a.post(`${SB}/invoices/${ok(await a.post(`${SB}/deliveries/${dl.id}/invoice`, { invoiceDate: '2026-11-07' })).id}/post`, { idempotencyKey: key() })).document;
  const rcp = ok(await a.post(`${SB}/receipts`, { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, receiptDate: '2026-11-08', method: 'cash', amount: sinv.total, allocations: [{ invoiceId: sinv.id, amount: sinv.total }] }));
  ok(await a.post(`${SB}/receipts/${rcp.id}/post`, { idempotencyKey: key() }));
  assert.equal(ok(await a.get(`${SB}/invoices/${sinv.id}`)).outstanding, '0');
  assert.equal(ok(await a.get(`${SB}/reports/reconciliation`)).reconciled, true);

  // ── المخزون: جرد بعجز في الإسكندرية، تحويل داخلي ثم عكسه ──
  const cnt = ok(await a.post('/api/inventory/counts', { warehouseId: seed.W.alx.id, countDate: '2026-11-10' }));
  const cl = ok(await a.get(`/api/inventory/counts/${cnt.id}`)).lines;
  for (const l of cl) ok(await a.post(`/api/inventory/counts/${cnt.id}/entries`, { lineId: l.id, qty: l.itemId === seed.I.sugar.id ? '197' : l.systemQty }));
  ok(await a.post(`/api/inventory/counts/${cnt.id}/submit`, {}));
  ok(await a.post(`/api/inventory/counts/${cnt.id}/approve`, {}));
  ok(await a.post(`/api/inventory/counts/${cnt.id}/post`, { idempotencyKey: key() }));
  const tr = ok(await a.post('/api/inventory/documents', { docType: 'transfer', warehouseId: seed.W.raw.id, toWarehouseId: seed.W.fg.id, docDate: '2026-11-11', lines: [{ itemId: seed.I.bottle.id, qty: '5' }] }));
  ok(await a.post(`/api/inventory/documents/${tr.id}/post`, { idempotencyKey: key() }));
  ok(await a.post(`/api/inventory/documents/${tr.id}/reverse`, { reason: 'تحويل خاطئ', date: '2026-11-12' }));
  assert.equal(ok(await a.get('/api/inventory/reports/gl-reconciliation')).reconciled, true);

  // ── التصنيع: أمر ← صرف ← عمالة ← استلام نهائي ← إقفال ──
  const mo = await mfgOrder(s, seed, { productItemId: seed.I.syrup.id, qtyRequired: '10', outputWarehouseId: seed.W.raw.id, orderDate: '2026-11-12' });
  await postMaterial(s, { orderId: mo.id, docDate: '2026-11-13', fromStandard: true });
  ok(await a.post(`${MB}/time`, { orderId: mo.id, operationId: mo.operations[0].id, entryDate: '2026-11-13', laborHours: '2', idempotencyKey: key() }));
  ok(await a.post(`${MB}/receipts`, { orderId: mo.id, receiptDate: '2026-11-14', isFinal: true, lines: [{ qty: '10' }], idempotencyKey: key() }));
  ok(await a.post(`${MB}/orders/${mo.id}/close`, { date: '2026-11-15', idempotencyKey: key() }));
  assert.equal(s.app.services.manufacturing.common.wipBalance(mo.id), '0');
  assert.equal(ok(await a.get(`${MB}/reports/reconciliation`)).reconciled, true);

  // ── عملات أجنبية: بيع وتحصيل بالدولار وشراء خدمة وسداد بالدولار بأسعار مختلفة ──
  ok(await a.post(`/api/currencies/${seed.usd.id}/rates`, { rateType: 'average', effectiveDate: '2026-11-01', rate: '50' }));
  ok(await a.post(`/api/currencies/${seed.usd.id}/rates`, { rateType: 'average', effectiveDate: '2026-11-16', rate: '52' }));
  const ui = ok(await a.post(`${SB}/invoices`, { customerId: seed.CU.usd.id, branchId: seed.hq.id, invoiceDate: '2026-11-15', warehouseId: seed.W.raw.id, lines: [{ itemId: seed.I.sugar.id, qty: '10', unitPrice: '2' }] }));
  const up = ok(await a.post(`${SB}/invoices/${ui.id}/post`, { idempotencyKey: key() })).document;
  const ur = ok(await a.post(`${SB}/receipts`, { customerId: seed.CU.usd.id, treasuryId: seed.TR.usd.id, receiptDate: '2026-11-17', method: 'transfer', reference: 'ACC-USD', amount: '20', allocations: [{ invoiceId: up.id, amount: '20' }] }));
  ok(await a.post(`${SB}/receipts/${ur.id}/post`, { idempotencyKey: key() }));
  const pi = ok(await a.post(`${PB}/invoices`, { kind: 'invoice', supplierId: seed.S.foreign.id, branchId: seed.hq.id, supplierInvoiceNo: 'ACC-USD-S', invoiceDate: '2026-11-15', directReason: 'خدمة',
    lines: [{ lineKind: 'service', description: 'خدمة', qty: '1', unitPrice: '10', accountId: seed.A.freight.id }] }));
  const pp = ok(await a.post(`${PB}/invoices/${pi.id}/post`, { idempotencyKey: key() })).document;
  const upay = ok(await a.post(`${PB}/payments`, { supplierId: seed.S.foreign.id, branchId: seed.hq.id, treasuryId: seed.TR.usd.id, payDate: '2026-11-18', amount: '5', allocations: [{ invoiceId: pp.id, amount: '5' }] }));
  ok(await a.post(`${PB}/payments/${upay.id}/post`, { idempotencyKey: key() }));
  assert.ok(s.app.db.prepare("SELECT 1 FROM sal_ar_entries WHERE doc_kind = 'fx'").get(), 'فرق صرف محقق للعملاء');

  // ── فرع الإسكندرية ومركز تكلفة ──
  const ai = ok(await a.post(`${SB}/invoices`, { customerId: seed.CU.alx.id, branchId: seed.alx.id, invoiceDate: '2026-11-19', warehouseId: seed.W.alx.id, lines: [L(seed, { qty: '3' })] }));
  ok(await a.post(`${SB}/invoices/${ai.id}/post`, { idempotencyKey: key() }));
  await journal(s, seed, '2026-11-19', [{ accountId: seed.acc.rent.id, debit: '100', costCenterId: seed.cc1.id }, { accountId: seed.A.opening.id, credit: '100' }]);
  const isr = s.app.services.financialStatements.incomeStatement(CTX, { from: '2026-11-01', to: '2026-11-30', costCenterId: seed.cc1.id });
  assert.ok(isr, 'قائمة دخل مركز التكلفة');

  globalChecks(s, 'أ');
});

test('إغلاق ب — الخزينة والبنوك والشيكات والتحويلات والتسوية البنكية، ودورة حياة أصل ثابت', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const { seedFa, acquired, runDep, postDoc, F } = require('./fa-helpers');
  const { post: voucher, transfer, csv, key, C } = require('./trs-helpers');
  const seed = await seedFa(s); const a = s.admin;
  const T = seed.TR.egp.id;

  // شيك وارد ← تحصيل؛ شيك صادر ← صرف
  const vin = await voucher(s, 'receipt', { treasuryId: T, voucherDate: '2026-11-03', partyName: 'عميل', purpose: 'شيك', method: 'cheque', chequeNo: 'ACC-IN', chequeBank: 'بنك', chequeDueDate: '2026-11-20', amount: '1000', counterAccountId: seed.X.interest.id });
  const chIn = ok(await a.get(`${C}/receipts/${vin.id}`)).cheque;
  ok(await a.post(`${C}/cheques/${chIn.id}/collect`, { date: '2026-11-21', idempotencyKey: key() }));
  const vout = await voucher(s, 'payment', { treasuryId: T, voucherDate: '2026-11-04', partyName: 'مورد خدمات', purpose: 'شيك', method: 'cheque', chequeNo: 'ACC-OUT', chequeDueDate: '2026-11-15', amount: '300', counterAccountId: seed.X.fees.id });
  const chOut = ok(await a.get(`${C}/payments/${vout.id}`)).cheque;
  ok(await a.post(`${C}/cheques/${chOut.id}/clear`, { date: '2026-11-22', idempotencyKey: key() }));
  // تحويل بين فرعين بالطريق ثم استلامه
  const x = await transfer(s, { fromTreasuryId: seed.TR.cash.id, toTreasuryId: seed.TR.alx.id, transferDate: '2026-11-05', amount: '500' });
  ok(await a.post(`${C}/transfers/${x.id}/receive`, { idempotencyKey: key(), date: '2026-11-06' }));
  // كشف بنك ← مطابقة ← اعتماد التسوية
  const content = csv([['2026-11-01', 'رصيد افتتاحي', 'OPEN', '50000'], ['2026-11-21', 'تحصيل شيك', 'ACC-IN', '1000'], ['2026-11-22', 'صرف شيك', 'ACC-OUT', '-300']]);
  const st = ok(await a.post(`${C}/statements`, { treasuryId: T, format: 'csv', content, mapping: { date: 'date', description: 'description', reference: 'reference', amount: 'amount' }, openingBalance: '0', closingBalance: '50700', fileName: 'acc.csv' }));
  const rec = ok(await a.post(`${C}/reconciliations`, { treasuryId: T, asOf: '2026-11-30', statementId: st.id }));
  ok(await a.post(`${C}/reconciliations/${rec.id}/suggest`, {}));
  ok(await a.post(`${C}/reconciliations/${rec.id}/accept`, {}));
  const acc = ok(await a.get(`${C}/reconciliations/${rec.id}`));
  assert.equal(acc.unmatchedLines, 0, JSON.stringify({ unexplained: acc.unexplained, unmatched: acc.unmatchedLines }));
  const ap = await a.post(`${C}/reconciliations/${rec.id}/approve`, {});
  assert.equal(ap.status, 200, ap.text);
  assert.equal(ok(await a.get(`${C}/reports/book-vs-gl`)).rows.every((r) => r.unexplained === '0'), true);

  // أصل: اقتناء ← إهلاك ← تحسين ← استبعاد بالبيع
  const asset = await acquired(s, seed, { code: 'ACC-FA', cost: '12000', date: '2026-01-01' });
  ok(await runDep(s, '2026-10'));
  await postDoc(s, 'improvements', { assetId: asset.id, docDate: '2026-11-01', capitalize: true, improvementType: 'capacity_increase', amount: '1200', counterAccountId: seed.A.opening.id, reason: 'تحسين' });
  const d = ok(await a.post(`${F}/disposals`, { assetId: asset.id, docDate: '2026-11-25', disposalReason: 'sale', proceeds: '9000', reason: 'بيع' }));
  ok(await a.post(`${F}/disposals/${d.id}/post`, { idempotencyKey: key() }));
  const fa = ok(await a.get(`${F}/assets/${asset.id}`));
  assert.equal(fa.status, 'sold'); assert.equal(fa.cost, '0');
  assert.equal(ok(await a.get(`${F}/reports/gl-reconciliation`)).ok, true);

  globalChecks(s, 'ب');
});

test('إغلاق ج — أرصدة مفتوحة ← إقفال الفترات والسنة وترحيل الأرصدة ← تحصيل وسداد ← إعادة الفتح وإعادة الإقفال', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const { seedSal, B: SB, key } = require('./sal-helpers');
  const { B: PB } = require('./pur-helpers');
  const { setRetained, closePeriods, closeYear } = require('./year-end-helpers');
  const seed = await seedSal(s); const a = s.admin;
  const y25 = s.app.db.prepare("SELECT id FROM fiscal_years WHERE start_date = '2025-01-01'").get().id;
  // عميل ومورد بأرصدة مفتوحة في 2025 (خدمة بلا مخزون)
  const si = ok(await a.post(`${SB}/invoices`, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2025-12-10', lines: [{ itemId: seed.I.service.id, qty: '1', unitPrice: '1000' }] }));
  const sinv = ok(await a.post(`${SB}/invoices/${si.id}/post`, { idempotencyKey: key() })).document;
  const pi = ok(await a.post(`${PB}/invoices`, { kind: 'invoice', supplierId: seed.S.local.id, branchId: seed.hq.id, supplierInvoiceNo: 'ACC-2025', invoiceDate: '2025-12-11', directReason: 'خدمة',
    lines: [{ lineKind: 'service', description: 'صيانة', qty: '1', unitPrice: '400', accountId: seed.A.freight.id }] }));
  const pinv = ok(await a.post(`${PB}/invoices/${pi.id}/post`, { idempotencyKey: key() })).document;
  globalChecks(s, 'ج قبل الإقفال', { asOf: '2025-12-31', from: '2025-01-01' });
  // إقفال 2025 مع ترحيل الأرصدة
  await setRetained(s, seed);
  await closePeriods(s, y25);
  const cy = await closeYear(s, y25, { carryForward: true });
  assert.equal(cy.status, 200, cy.text);
  globalChecks(s, 'ج بعد الإقفال والترحيل', { asOf: '2025-12-31', from: '2025-01-01' });
  globalChecks(s, 'ج 2026 بعد الترحيل');
  // تحصيل وسداد الأرصدة المرحّلة في 2026
  const rc = ok(await a.post(`${SB}/receipts`, { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, receiptDate: '2026-11-08', method: 'cash', amount: sinv.total, allocations: [{ invoiceId: sinv.id, amount: sinv.total }] }));
  ok(await a.post(`${SB}/receipts/${rc.id}/post`, { idempotencyKey: key() }));
  const pay = ok(await a.post(`${PB}/payments`, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: '2026-11-09', amount: pinv.total, allocations: [{ invoiceId: pinv.id, amount: pinv.total }] }));
  ok(await a.post(`${PB}/payments/${pay.id}/post`, { idempotencyKey: key(), overdraftReason: 'اختبار القبول' }));
  globalChecks(s, 'ج بعد التحصيل والسداد');
  // إعادة فتح 2025 (مع إلغاء الترحيل) ثم إعادة الإقفال — للسنة التالية حركات ⇒ يلزم تأكيد صريح (رفض مقصود بدونه)
  assert.equal(E(await a.post('/api/year-end/reopen', { fiscalYearId: y25, branchId: seed.hq.id, reason: 'مراجعة قبل الإغلاق', includeCarryForward: true, idempotencyKey: key(), confirm: true })), 'NEXT_YEAR_HAS_ACTIVITY');
  const ro = await a.post('/api/year-end/reopen', { fiscalYearId: y25, branchId: seed.hq.id, reason: 'مراجعة قبل الإغلاق', includeCarryForward: true, confirmNextYearActivity: true, idempotencyKey: key(), confirm: true });
  assert.equal(ro.status, 200, ro.text);
  globalChecks(s, 'ج بعد إعادة الفتح', { asOf: '2025-12-31', from: '2025-01-01' });
  const cy2 = await closeYear(s, y25, { branchIds: [seed.hq.id], carryForward: true });
  assert.equal(cy2.status, 200, cy2.text);
  globalChecks(s, 'ج بعد إعادة الإقفال');
  void E;
});

test('إغلاق د — استرداد دفعة المورد: الطرق الالتفافية ممنوعة، ومستند الاسترداد (v1.3.0) يقفل الرصيد ومطابق', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const { seedTrs, C, key } = require('./trs-helpers');
  const seed = await seedTrs(s); const a = s.admin;
  // المورد: دفعة مقدمة 500 ثم محاولة استردادها
  const pay = ok(await a.post('/api/purchasing/payments', { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: '2026-11-05', amount: '500', advanceReason: 'مقدم توريد', allocations: [] }));
  ok(await a.post(`/api/purchasing/payments/${pay.id}/post`, { idempotencyKey: key() }));
  const sv = await a.post(`${C}/receipts`, { treasuryId: seed.TR.cash.id, voucherDate: '2026-11-10', purpose: 'استرداد مقدم', method: 'cash', amount: '200', counterAccountId: seed.A.advance.id });
  assert.equal(E(sv), 'USE_SUPPLIER_PAYMENT', 'السند العام على حساب المورد ممنوع (FIX-07)');
  const sj = ok(await a.post('/api/journal', { branchId: seed.hq.id, entryDate: '2026-11-10', description: 'استرداد', lines: [{ accountId: seed.acc.cash.id, debit: '200' }, { accountId: seed.A.advance.id, credit: '200' }] }));
  assert.equal(E(await a.post(`/api/journal/${sj.id}/post`, {})), 'CONTROL_ACCOUNT_MANUAL', 'القيد اليدوي ممنوع (FIX-07)');
  const rd = ok(await a.post('/api/purchasing/refunds', { supplierId: seed.S.local.id, treasuryId: seed.TR.cash.id, refundDate: '2026-11-10', method: 'cash', reason: 'استرداد مقدم', lines: [{ paymentId: pay.id, amount: '500' }] }));
  ok(await a.post(`/api/purchasing/refunds/${rd.id}/post`, { idempotencyKey: key() }));
  assert.deepEqual(ok(await a.get(`/api/purchasing/suppliers/${seed.S.local.id}/refundable`)).items, [], 'المقدم مسترد بالكامل');
  globalChecks(s, 'د بعد الاسترداد');
});

test('إغلاق هـ — بيع نقدي ثم مرتجع كامل: الطرق الالتفافية ممنوعة، ومستند رد العميل (v1.3.0) يقفل الرصيد الدائن', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const { seedSal, L, B: SB, key, arBal } = require('./sal-helpers');
  const seed = await seedSal(s); const a = s.admin;
  const inv = ok(await a.post(`${SB}/invoices`, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-11-01', saleType: 'cash', cashTreasuryId: seed.TR.cash.id, warehouseId: seed.W.raw.id, lines: [L(seed, { qty: '2' })] }));
  const pinv = ok(await a.post(`${SB}/invoices/${inv.id}/post`, { idempotencyKey: key() })).document;
  const rt = ok(await a.post(`${SB}/returns`, { invoiceId: pinv.id, returnDate: '2026-11-03', reason: 'إرجاع', warehouseId: seed.W.raw.id, lines: [{ invoiceLineId: pinv.lines[0].id, qty: '2' }] }));
  ok(await a.post(`${SB}/returns/${rt.id}/post`, { idempotencyKey: key() }));
  const bal = arBal(s, seed.CU.local.id);
  assert.ok(bal.startsWith('-'), `رصيد دائن للعميل: ${bal}`);
  const v = await a.post('/api/cash-bank/payments', { treasuryId: seed.TR.cash.id, voucherDate: '2026-11-04', purpose: 'رد مبلغ للعميل', method: 'cash', amount: bal.slice(1), counterAccountId: seed.SA.ar.id });
  assert.equal(E(v), 'USE_CUSTOMER_RECEIPT', 'السند العام على حساب العملاء ممنوع');
  const j = ok(await a.post('/api/journal', { branchId: seed.hq.id, entryDate: '2026-11-04', description: 'رد', lines: [{ accountId: seed.SA.ar.id, debit: bal.slice(1) }, { accountId: seed.A.opening.id, credit: bal.slice(1) }] }));
  assert.equal(E(await a.post(`/api/journal/${j.id}/post`, {})), 'CONTROL_ACCOUNT_MANUAL');
  const rd = ok(await a.post(`${SB}/refunds`, { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, refundDate: '2026-11-04', method: 'cash', reason: 'رد قيمة المرتجع', lines: [{ returnId: rt.id, amount: bal.slice(1) }] }));
  ok(await a.post(`${SB}/refunds/${rd.id}/post`, { idempotencyKey: key() }));
  assert.equal(arBal(s, seed.CU.local.id), '0', 'الرصيد الدائن رُدّ');
  globalChecks(s, 'هـ بعد الرد');
});
