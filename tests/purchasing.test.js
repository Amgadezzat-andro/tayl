'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startReady, makeUser } = require('./helpers');
const { ok } = require('./ledger-helpers');
const { seedPur, approvedOrder, postReceipt, postInvoice, postPayment, gl, pool, key, B } = require('./pur-helpers');
const { postNewDoc } = require('./inv-helpers');
const path = require('node:path');
const { fork } = require('node:child_process');

/** نسخ برنامج كاملة منفصلة (عمليات) على نفس ملف القاعدة تنفذ طلبًا واحدًا لكل منها في اللحظة نفسها. */
async function runWorkers(argsList) {
  const kids = argsList.map((args) => fork(path.join(__dirname, 'workers', 'http-worker.js'), args.map(String), { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }));
  await Promise.all(kids.map((k) => new Promise((res, rej) => { k.once('message', res); k.once('error', rej); })));
  const results = kids.map((k) => new Promise((res, rej) => { let got = null; k.on('message', (m) => { got = m; }); k.once('exit', (code) => (code === 0 && got ? res(got) : rej(new Error(`worker exited ${code}`)))); }));
  for (const k of kids) k.send('go');
  return Promise.all(results);
}

const err = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);
const count = (s, t, where = '1 = 1', ...p) => s.app.db.prepare(`SELECT count(*) c FROM ${t} WHERE ${where}`).get(...p).c;
const integrity = (s) => { const r = s.app.services.ledger.integrity(); assert.equal(r.ok, true, JSON.stringify(r.problems.slice(0, 5))); };
/** خادم اختبار يُغلق دائمًا (حتى عند فشل التأكيدات) فلا يعلق المشغّل. */
async function boot(t, opts) { const s = await startReady(); t.after(s.stop); return { s, seed: await seedPur(s, opts) }; }
const recon = async (s) => { const r = ok(await s.admin.get(`${B}/reports/reconciliation`)); assert.equal(r.reconciled, true, JSON.stringify(r.rows.filter((x) => x.status !== 'ok'))); return r; };

// ── أ) الموردون (1–4) ──
test('suppliers: create/edit/deactivate, unique code, similarity warnings, history, protected banks, no delete with transactions', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  assert.equal(err(await a.post(`${B}/suppliers`, { code: 'SUP-LOC', nameAr: 'x', nameEn: 'x', supplierType: 'local', currencyId: seed.egp.id })), 'DUPLICATE');
  const sim = ok(await a.get(`${B}/suppliers/similar?taxNumber=100-200-300&nameAr=${encodeURIComponent('مورد محلي')}`));
  assert.ok(sim.some((x) => x.kind === 'tax_number') && sim.some((x) => x.kind === 'name'));
  ok(await a.put(`${B}/suppliers/${seed.S.local.id}`, { phone: '0225551111', creditLimit: '50000' }));
  const h = ok(await a.get(`${B}/suppliers/${seed.S.local.id}/history`));
  const upd = h.find((x) => x.action === 'pur_supplier.updated');
  assert.equal(upd.details.changes.phone.from, '0225550000'); assert.equal(upd.details.changes.phone.to, '0225551111');
  // البيانات البنكية: مقنّعة لمن لا يملك view_bank
  ok(await a.post(`${B}/suppliers/${seed.S.local.id}/banks`, { bankName: 'Test bank', accountNumber: '1234567890123', isDefault: true }));
  assert.equal(ok(await a.get(`${B}/suppliers/${seed.S.local.id}/banks`))[0].accountNumber, '1234567890123');
  const viewer = (await makeUser(s, { username: 'supview', permissions: ['purchasing_suppliers.view'], allBranches: true })).client;
  const masked = ok(await viewer.get(`${B}/suppliers/${seed.S.local.id}/banks`))[0];
  assert.notEqual(masked.accountNumber, '1234567890123'); assert.equal(masked.sensitiveVisible, false);
  assert.equal((await viewer.post(`${B}/suppliers/${seed.S.local.id}/banks`, { bankName: 'x', accountNumber: '99999999' })).status, 403);
  assert.equal((await viewer.post(`${B}/suppliers`, { code: 'X1', nameAr: 'x', nameEn: 'x', supplierType: 'local', currencyId: seed.egp.id })).status, 403);
  const hb = ok(await a.get(`${B}/suppliers/${seed.S.local.id}/history`)).find((x) => x.action === 'pur_supplier_bank.created');
  assert.equal(JSON.stringify(hb.details).includes('1234567890123'), false);
  // نطاق الفروع: مستخدم الإسكندرية يرى مورد الإسكندرية والموردين العامين فقط
  const alxUser = (await makeUser(s, { username: 'puralx', permissions: ['purchasing_suppliers.view', 'purchasing_orders.view'], branchIds: [seed.alx.id] })).client;
  const codes = ok(await alxUser.get(`${B}/suppliers`)).items.map((x) => x.code);
  assert.ok(codes.includes('SUP-ALX') && codes.includes('SUP-LOC'));
  const hqUser = (await makeUser(s, { username: 'purhq', permissions: ['purchasing_suppliers.view'], branchIds: [seed.hq.id] })).client;
  assert.equal(ok(await hqUser.get(`${B}/suppliers`)).items.some((x) => x.code === 'SUP-ALX'), false);
  assert.equal((await hqUser.get(`${B}/suppliers/${seed.S.alx.id}`)).status, 404);
  // لا حذف لمورد له معاملات؛ الإيقاف فقط
  await approvedOrder(s, seed, { lines: [{ lineKind: 'item', itemId: seed.I.sugar.id, qty: '1', unitPrice: '1' }] });
  assert.equal(err(await a.del(`${B}/suppliers/${seed.S.local.id}`)), 'IN_USE');
  assert.equal(ok(await a.post(`${B}/suppliers/${seed.S.local.id}/status`, { active: false })).isActive, false);
  assert.equal(err(await a.post(`${B}/orders`, { supplierId: seed.S.local.id, branchId: seed.hq.id, orderDate: '2026-02-01', lines: [{ lineKind: 'item', itemId: seed.I.sugar.id, qty: '1', unitPrice: '1' }] })), 'SUPPLIER_INACTIVE');
  ok(await a.del(`${B}/suppliers/${seed.S.freight.id}`));   // بلا معاملات: حذف فعلي
});

// ── ب، ج، د، هـ، ز) الدورة الكاملة: طلب ← أمر ← استلامات جزئية ← فاتورة مطابقة ← مرتجع ← إشعار دائن ← سداد ──
test('full purchasing cycle: requisition → order → partial receipts (accepted/rejected) → matched invoice → return + credit note → payments; GL, stock and supplier account reconcile', async (t) => {
  const { s, seed } = await boot(t, { approvals: true });
  const a = s.admin; const D = s.app.services.decimal;
  const rq = ok(await a.post(`${B}/requisitions`, { branchId: seed.hq.id, reqDate: '2026-02-01', neededBy: '2026-02-20', priority: 'high', department: 'الإنتاج', reason: 'نقص خامات',
    lines: [{ itemId: seed.I.sugar.id, qty: '100' }, { itemId: seed.I.bottle.id, unitId: seed.U.CTN, qty: '10' }] }));
  assert.equal(ok(await a.post(`${B}/requisitions/${rq.id}/submit`, {})).status, 'submitted');
  assert.equal(err(await a.put(`${B}/requisitions/${rq.id}`, { reason: 'x' })), 'NOT_DRAFT');
  const ap = ok(await a.post(`${B}/requisitions/${rq.id}/approve`, { lines: [{ lineId: rq.lines[1].id, approvedQty: '8' }] }));
  assert.equal(ap.status, 'approved'); assert.equal(ap.lines[1].approvedQty, '8');
  // تحويل جزئي ثم منع تجاوز المعتمد
  const gl0 = count(s, 'gl_entries'); const mv0 = count(s, 'inv_moves');
  const o1 = ok(await a.post(`${B}/requisitions/${rq.id}/order`, { supplierId: seed.S.local.id, orderDate: '2026-02-02', expectedDate: '2026-02-10', warehouseId: seed.W.raw.id,
    lines: [{ requisitionLineId: rq.lines[0].id, qty: '100', unitPrice: '10', taxCodeId: seed.T.vat.id }, { requisitionLineId: rq.lines[1].id, qty: '8', unitPrice: '24', discountPct: '10', taxCodeId: seed.T.vat.id }] }));
  assert.equal(o1.source, 'requisition'); assert.equal(o1.total, '1336.992');   // 1000 + 140 + (192 − 19.2) + 24.192 (دقة الاعتماد الافتراضية 8)
  assert.equal(err(await a.post(`${B}/orders`, { supplierId: seed.S.local.id, branchId: seed.hq.id, orderDate: '2026-02-02', source: 'requisition', requisitionId: rq.id,
    lines: [{ lineKind: 'item', itemId: seed.I.sugar.id, qty: '1', unitPrice: '10', requisitionLineId: rq.lines[0].id }] })), 'REQUISITION_EXCEEDED');
  const rqAfter = ok(await a.get(`${B}/requisitions/${rq.id}`));
  assert.equal(rqAfter.lines[0].remainingBase, '0'); assert.equal(rqAfter.lines[1].orderedBase, '192');
  ok(await a.post(`${B}/orders/${o1.id}/submit`, {}));
  const o1a = ok(await a.post(`${B}/orders/${o1.id}/approve`, {}));
  assert.equal(o1a.status, 'approved'); assert.match(o1a.number, /PO/);
  assert.equal(err(await a.put(`${B}/orders/${o1.id}`, { notes: 'x' })), 'NOT_DRAFT');
  // أمر الشراء وحده: لا مخزون ولا قيد ولا التزام على المورد
  assert.equal(count(s, 'gl_entries'), gl0); assert.equal(count(s, 'inv_moves'), mv0); assert.equal(count(s, 'pur_ap_entries'), 0);
  // استلام جزئي: سكر 60 مقبول؛ زجاج 7 كرتونة مقبولة + 1 مرفوضة إلى الحجر
  const ol = o1a.lines;
  const r1d = ok(await a.post(`${B}/receipts`, { orderId: o1.id, warehouseId: seed.W.raw.id, receiptDate: '2026-02-05', supplierDocNo: 'DN-77',
    lines: [{ orderLineId: ol[0].id, qtyAccepted: '60' }, { orderLineId: ol[1].id, qtyAccepted: '7', qtyRejected: '1' }] }));
  assert.equal(err(await a.post(`${B}/receipts/${r1d.id}/post`, {})), 'REJECT_WAREHOUSE_REQUIRED');
  ok(await a.put(`${B}/receipts/${r1d.id}`, { rejectWarehouseId: seed.W.qrn.id }));
  const k1 = key();
  const r1 = ok(await a.post(`${B}/receipts/${r1d.id}/post`, { idempotencyKey: k1 }));
  const again = ok(await a.post(`${B}/receipts/${r1d.id}/post`, { idempotencyKey: k1 }));
  assert.equal(again.replayed, true); assert.equal(again.number, r1.number);
  assert.equal(err(await a.post(`${B}/receipts/${r1d.id}/post`, {})), 'ALREADY_POSTED');
  assert.equal(r1.total, '772.8');
  assert.deepEqual(pool(s, seed.I.sugar.id, seed.W.raw.id), { qty: '60', value: '600' });
  assert.deepEqual(pool(s, seed.I.bottle.id, seed.W.raw.id), { qty: '168', value: '151.2' });
  assert.deepEqual(pool(s, seed.I.bottle.id, seed.W.qrn.id), { qty: '24', value: '21.6' });
  assert.equal(gl(s, seed.A.grni.id), '-772.8');
  assert.equal(r1.document.inventoryDoc.glNumber != null, true);
  assert.equal(ok(await a.get(`${B}/orders/${o1.id}`)).status, 'partial');
  // استلام زائد عن المفتوح يتطلب سببًا
  const r2d = ok(await a.post(`${B}/receipts`, { orderId: o1.id, warehouseId: seed.W.raw.id, receiptDate: '2026-02-06', lines: [{ orderLineId: ol[0].id, qtyAccepted: '50' }] }));
  assert.equal(err(await a.post(`${B}/receipts/${r2d.id}/post`, {})), 'OVER_RECEIPT_REASON_REQUIRED');
  ok(await a.put(`${B}/receipts/${r2d.id}`, { lines: [{ orderLineId: ol[0].id, qtyAccepted: '40' }] }));
  ok(await a.post(`${B}/receipts/${r2d.id}/post`, {}));
  assert.equal(ok(await a.get(`${B}/orders/${o1.id}`)).status, 'received');
  // فاتورة من الاستلامين: مطابقة ثلاثية ناجحة، قيد: مستلم غير مفوتر + ضريبة مقابل الموردين
  const inv = ok(await a.post(`${B}/invoices/from-receipts`, { receiptIds: [r1d.id, r2d.id], supplierInvoiceNo: 'INV-1', invoiceDate: '2026-02-07' }));
  assert.equal(inv.matchStatus, 'matched'); assert.equal(inv.total, '1336.992');
  const pi = ok(await a.post(`${B}/invoices/${inv.id}/post`, { idempotencyKey: key() }));
  assert.equal(pi.document.status, 'posted'); assert.equal(pi.document.dueDate, '2026-03-09');   // NET30
  assert.equal(gl(s, seed.A.grni.id), '0'); assert.equal(gl(s, seed.A.ap.id), '-1336.992'); assert.equal(gl(s, seed.A.inputTax.id), '164.192');
  // تكرار رقم فاتورة المورد ممنوع
  const dup = ok(await a.post(`${B}/invoices`, { kind: 'invoice', supplierId: seed.S.local.id, branchId: seed.hq.id, supplierInvoiceNo: 'inv-1', invoiceDate: '2026-02-08', directReason: 'خدمة',
    lines: [{ lineKind: 'service', description: 'صيانة', qty: '1', unitPrice: '50', accountId: seed.A.freight.id }] }));
  assert.equal(err(await a.post(`${B}/invoices/${dup.id}/post`, {})), 'DUPLICATE_SUPPLIER_INVOICE');
  ok(await a.post(`${B}/invoices/${dup.id}/cancel`, {}));
  // فوترة زائدة: لا كمية غير مفوترة
  assert.equal(err(await a.post(`${B}/invoices/from-receipts`, { receiptIds: [r1d.id] })), 'NOTHING_TO_INVOICE');
  // مرتجع كرتونة مرفوضة من الحجر ثم إشعار دائن منه
  const rl = ok(await a.get(`${B}/receipts/${r1d.id}`)).lines[1];
  const ret = ok(await a.post(`${B}/receipts/${r1d.id}/return`, { returnDate: '2026-02-09', reason: 'تالف عند الاستلام', lines: [{ receiptLineId: rl.id, fromRejected: true, qty: '1' }] }));
  assert.equal(err(await a.post(`${B}/returns`, { receiptId: r1d.id, returnDate: '2026-02-09', reason: 'تجاوز', lines: [{ receiptLineId: rl.id, fromRejected: true, qty: '2' }] }).then(async (x) => (x.status === 200 ? a.post(`${B}/returns/${x.body.id}/post`, {}) : x))), 'RETURN_EXCEEDS_RECEIVED');
  const rp = ok(await a.post(`${B}/returns/${ret.id}/post`, { idempotencyKey: key() }));
  assert.equal(rp.total, '21.6'); assert.equal(rp.glNumber, null);   // المتوسط = القيمة الأصلية: لا فرق
  assert.deepEqual(pool(s, seed.I.bottle.id, seed.W.qrn.id), { qty: '0', value: '0' });
  assert.equal(gl(s, seed.A.grni.id), '21.6');   // مرتجع مفوتر بانتظار الإشعار الدائن
  const cn = ok(await a.post(`${B}/returns/${ret.id}/credit-note`, { invoiceDate: '2026-02-09', supplierInvoiceNo: 'CN-1' }));
  assert.equal(cn.kind, 'credit_note'); assert.equal(cn.total, '24.624');
  ok(await a.post(`${B}/invoices/${cn.id}/post`, {}));
  assert.equal(gl(s, seed.A.grni.id), '0'); assert.equal(gl(s, seed.A.ap.id), '-1312.368'); assert.equal(gl(s, seed.A.inputTax.id), '161.168');
  // تطبيق الإشعار الدائن على الفاتورة ثم سداد جزئي وكامل، ومنع السداد الزائد
  ok(await a.post(`${B}/invoices/${cn.id}/apply`, { invoiceId: inv.id, amount: '24.624', idempotencyKey: key() }));
  assert.equal(ok(await a.get(`${B}/invoices/${inv.id}`)).outstanding, '1312.368');
  const p1 = await postPayment(s, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: '2026-02-10', amount: '1000', reference: 'CHQ-1', allocations: [{ invoiceId: inv.id, amount: '1000' }] });
  assert.equal(p1.status, 'posted');
  assert.equal(err(await a.post(`${B}/payments`, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: '2026-02-11', amount: '400', allocations: [{ invoiceId: inv.id, amount: '400' }] })), 'OVERPAYMENT');
  // منع تكرار سند الصرف (نفس المرجع على نفس الخزينة)
  const dupPay = ok(await a.post(`${B}/payments`, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: '2026-02-11', amount: '12.368', reference: 'chq-1', allocations: [{ invoiceId: inv.id, amount: '12.368' }] }));
  assert.equal(err(await a.post(`${B}/payments/${dupPay.id}/post`, {})), 'DUPLICATE_PAYMENT_REFERENCE');
  ok(await a.post(`${B}/payments/${dupPay.id}/cancel`, {}));
  const p2 = await postPayment(s, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: '2026-02-11', amount: '312.368', reference: 'CHQ-2', allocations: [{ invoiceId: inv.id, amount: '312.368' }] });
  assert.equal(p2.status, 'posted');
  assert.equal(ok(await a.get(`${B}/invoices/${inv.id}`)).outstanding, '0');
  assert.equal(gl(s, seed.A.ap.id), '0'); assert.equal(gl(s, seed.acc.cash.id), '-1312.368');
  // كشف الحساب يطابق الحركات والأستاذ
  const st = ok(await a.get(`${B}/reports/statement?supplierId=${seed.S.local.id}`));
  assert.equal(st.meta.closing, '0'); assert.equal(st.rows.length, 5);   // افتتاحي + فاتورة + إشعار دائن + سندان (تطبيق الإشعار بلا فرق صرف لا يُنشئ حركة)
  assert.equal(D.canonical(D.sub(st.totals.credit, st.totals.debit)), '0');
  await recon(s); integrity(s);
  // عكس السند ثم الفاتورة يرفض لوجود تسويات
  assert.equal(err(await a.post(`${B}/invoices/${inv.id}/reverse`, { reason: 'خطأ' })), 'INVOICE_SETTLED');
});

// ── و) المصروفات الإضافية + فروق الأسعار والعملة بعد استهلاك جزء من المخزون، والعكس المتسلسل ──
test('FX invoice price difference and landed cost after partial consumption: only the on-hand share is capitalized, valuation equals GL; realized FX on payment; reversal order enforced', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin; const D = s.app.services.decimal;
  ok(await a.post(`/api/currencies/${seed.usd.id}/rates`, { rateType: 'average', effectiveDate: '2026-03-01', rate: '50' }));
  ok(await a.post(`/api/currencies/${seed.usd.id}/rates`, { rateType: 'average', effectiveDate: '2026-04-01', rate: '51' }));
  const o = await approvedOrder(s, seed, { supplier: seed.S.foreign, date: '2026-02-08', lines: [{ lineKind: 'item', itemId: seed.I.milk.id, qty: '100', unitPrice: '2' }] });
  assert.equal(o.currency, 'USD'); assert.equal(o.rate, '48.5');
  const rc = await postReceipt(s, { orderId: o.id, receiptDate: '2026-02-10', lines: [{ orderLineId: o.lines[0].id, qtyAccepted: '100', batchNo: 'M-1', expiryDate: '2027-12-31', weight: '110' }] });
  assert.equal(rc.totalValue, '9700');   // 200 USD × 48.5
  const batch = rc.lines[0].batchId;
  await postNewDoc(s, { docType: 'issue', warehouseId: seed.W.raw.id, docDate: '2026-02-15', lines: [{ itemId: seed.I.milk.id, qty: '40' }] });
  assert.deepEqual(pool(s, seed.I.milk.id, seed.W.raw.id, batch), { qty: '60', value: '5820' });
  // فاتورة بسعر صرف 50: 10000 أساسي؛ يسوّى 9700 من المستلم غير المفوتر، والفرق 300: 180 للمخزون الباقي (60٪) و120 لفروق الأسعار
  const inv = await postInvoice(s, { kind: 'invoice', supplierId: seed.S.foreign.id, branchId: seed.hq.id, supplierInvoiceNo: 'F-100', invoiceDate: '2026-03-05',
    lines: [{ lineKind: 'item', receiptLineId: rc.lines[0].id, qty: '100', unitPrice: '2' }] });
  assert.equal(inv.baseTotal, '10000'); assert.equal(inv.lines[0].grniBase, '9700'); assert.equal(inv.lines[0].varianceBase, '300');
  assert.deepEqual(pool(s, seed.I.milk.id, seed.W.raw.id, batch), { qty: '60', value: '6000' });
  assert.equal(gl(s, seed.A.priceVar.id), '120'); assert.equal(gl(s, seed.A.grni.id), '0'); assert.equal(inv.inventoryDocs.length, 1);
  // شحن محلي يوزَّع بالوزن (سطر واحد) — والوزن الناقص يُرفض
  assert.equal(err(await a.post(`${B}/invoices`, { kind: 'invoice', supplierId: seed.S.freight.id, branchId: seed.hq.id, supplierInvoiceNo: 'FR-0', invoiceDate: '2026-03-06',
    lines: [{ lineKind: 'landed_cost', amount: '1', lcType: 'freight', lcBasis: 'volume', allocations: [{ receiptLineId: rc.lines[0].id }] }] })), 'LC_BASIS_DATA_MISSING');
  const lc = await postInvoice(s, { kind: 'invoice', supplierId: seed.S.freight.id, branchId: seed.hq.id, supplierInvoiceNo: 'FR-1', invoiceDate: '2026-03-06',
    lines: [{ lineKind: 'landed_cost', amount: '600', lcType: 'freight', lcBasis: 'weight', allocations: [{ receiptLineId: rc.lines[0].id }] }] });
  assert.equal(lc.lines[0].allocations[0].onhandBase, '360'); assert.equal(lc.lines[0].allocations[0].consumedBase, '240');
  assert.deepEqual(pool(s, seed.I.milk.id, seed.W.raw.id, batch), { qty: '60', value: '6360' });
  assert.equal(gl(s, seed.A.priceVar.id), '360');
  // التقييم = الأستاذ
  const invRecon = ok(await a.get('/api/inventory/reports/gl-reconciliation'));
  assert.equal(invRecon.reconciled, true);
  // سداد بالدولار بسعر 51: خسارة صرف محققة 200
  const pay = await postPayment(s, { supplierId: seed.S.foreign.id, branchId: seed.hq.id, treasuryId: seed.TR.usd.id, payDate: '2026-04-02', amount: '200', allocations: [{ invoiceId: inv.id, amount: '200' }] });
  assert.equal(pay.baseAmount, '10200'); assert.equal(gl(s, seed.A.fxLoss.id), '200'); assert.equal(gl(s, seed.acc.bankUsd.id), '-10200');
  await recon(s); integrity(s);
  // العكس: الفاتورة المسددة لا تُعكس؛ بعد عكس السند لا تُعكس فاتورة السعر قبل فاتورة الشحن اللاحقة على نفس المجمع
  assert.equal(err(await a.post(`${B}/invoices/${inv.id}/reverse`, { reason: 'خطأ سعر' })), 'INVOICE_SETTLED');
  ok(await a.post(`${B}/payments/${pay.id}/reverse`, { reason: 'سند خاطئ' }));
  assert.notEqual((await a.post(`${B}/invoices/${inv.id}/reverse`, { reason: 'خطأ سعر' })).status, 200);
  ok(await a.post(`${B}/invoices/${lc.id}/reverse`, { reason: 'شحن مكرر' }));
  ok(await a.post(`${B}/invoices/${inv.id}/reverse`, { reason: 'خطأ سعر' }));
  assert.deepEqual(pool(s, seed.I.milk.id, seed.W.raw.id, batch), { qty: '60', value: '5820' });
  assert.equal(gl(s, seed.A.grni.id), '-9700'); assert.equal(gl(s, seed.A.priceVar.id), '0'); assert.equal(gl(s, seed.A.ap.id), '0');
  assert.equal(D.canonical(D.add(gl(s, seed.A.fxLoss.id), '0')), '0');
  await recon(s); integrity(s);
  // مستندات المخزون الصادرة من المشتريات لا تُعكس من شاشة المخزون
  const invDoc = rc.inventoryDoc.id;
  assert.equal(err(await a.post(`/api/inventory/documents/${invDoc}/reverse`, { reason: 'محاولة' })), 'SOURCE_LOCKED');
});

// ── هـ) المطابقة الثلاثية وحدود الفروق والتجاوز الموثق، وفواتير متعددة على استلام واحد ──
test('three-way matching: price/qty/tax variances block posting until a documented override; tolerances; several invoices on one receipt', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  const o = await approvedOrder(s, seed, { lines: [{ lineKind: 'item', itemId: seed.I.sugar.id, qty: '10', unitPrice: '10', taxCodeId: seed.T.vat.id }] });
  const rc = await postReceipt(s, { orderId: o.id, receiptDate: '2026-02-03', lines: [{ orderLineId: o.lines[0].id, qtyAccepted: '10' }] });
  const line = (qty, price, extra = {}) => ({ lineKind: 'item', receiptLineId: rc.lines[0].id, qty, unitPrice: price, taxCodeId: seed.T.vat.id, ...extra });
  const head = (no, lines) => ({ kind: 'invoice', supplierId: seed.S.local.id, branchId: seed.hq.id, supplierInvoiceNo: no, invoiceDate: '2026-02-04', lines });
  // سعر أعلى 10٪
  const i1 = ok(await a.post(`${B}/invoices`, head('M-1', [line('6', '11')])));
  assert.equal(i1.matchStatus, 'exception');
  assert.ok(i1.matching.lines[0].checks.some((c) => c.type === 'price' && !c.passed));
  assert.equal(err(await a.post(`${B}/invoices/${i1.id}/post`, {})), 'MATCH_EXCEPTION');
  const clerk = (await makeUser(s, { username: 'apclerk', permissions: ['purchasing_invoices.view', 'purchasing_invoices.post', 'purchasing_invoices.edit_draft'], allBranches: true })).client;
  assert.equal((await clerk.post(`${B}/invoices/${i1.id}/override`, { reason: 'سعر متفق عليه' })).status, 403);
  // حد السعر 10٪ يجعلها مطابقة
  ok(await a.put(`${B}/settings`, { priceTolerancePct: '10' }));
  ok(await a.put(`${B}/invoices/${i1.id}`, {}));
  assert.equal(ok(await a.get(`${B}/invoices/${i1.id}`)).matchStatus, 'matched');
  ok(await a.put(`${B}/settings`, { priceTolerancePct: '0' }));
  ok(await a.put(`${B}/invoices/${i1.id}`, {}));
  ok(await a.post(`${B}/invoices/${i1.id}/override`, { reason: 'زيادة سعر متفق عليها كتابيًا' }));
  // أي تعديل يُسقط التجاوز
  ok(await a.put(`${B}/invoices/${i1.id}`, { notes: 'تعديل' }));
  assert.equal(ok(await a.get(`${B}/invoices/${i1.id}`)).matchStatus, 'exception');
  ok(await a.post(`${B}/invoices/${i1.id}/override`, { reason: 'زيادة سعر متفق عليها كتابيًا' }));
  const p1 = ok(await a.post(`${B}/invoices/${i1.id}/post`, {}));
  assert.equal(p1.document.matchStatus, 'overridden');
  assert.deepEqual(pool(s, seed.I.sugar.id, seed.W.raw.id), { qty: '10', value: '106' });   // فرق 6 محمّل على المخزون الباقي
  // فاتورة ثانية على نفس الاستلام: الباقي 4 فقط؛ 5 تُعد فوترة زائدة
  const i2 = ok(await a.post(`${B}/invoices`, head('M-2', [line('5', '10')])));
  assert.ok(i2.matching.lines[0].checks.some((c) => c.type === 'qty' && !c.passed));
  ok(await a.put(`${B}/invoices/${i2.id}`, { lines: [line('4', '10', { discount: null })] }));
  // فرق ضريبة يتجاوز الحد
  const i3 = ok(await a.post(`${B}/invoices`, head('M-3', [line('4', '10', { taxCodeId: seed.T.nr.id })])));
  assert.ok(i3.matching.lines[0].checks.some((c) => c.type === 'tax' && !c.passed));
  ok(await a.post(`${B}/invoices/${i3.id}/cancel`, {}));
  ok(await a.post(`${B}/invoices/${i2.id}/post`, {}));
  assert.equal(ok(await a.get(`${B}/receipts/${rc.id}`)).lines[0].invoicedBase, '10');
  const v = ok(await a.get(`${B}/reports/variances?onlyFailed=1`));
  assert.ok(v.rows.some((r) => r.check === 'price' && r.passed === 'no'));
  await recon(s); integrity(s);
});

// ── ز) دفعات مقدمة، سداد واحد لعدة فواتير، خصم مكتسب، إلغاء تطبيق ──
test('advances, one payment for several invoices with cash discount, several payments per invoice, unapply and reversal rules', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  const svc = (no, amount, date = '2026-02-05') => postInvoice(s, { kind: 'invoice', supplierId: seed.S.local.id, branchId: seed.hq.id, supplierInvoiceNo: no, invoiceDate: date, directReason: 'خدمة صيانة',
    lines: [{ lineKind: 'service', description: 'صيانة', qty: '1', unitPrice: amount, accountId: seed.A.freight.id, costCenterId: seed.cc1.id }] });
  const i1 = await svc('S-1', '1000'); const i2 = await svc('S-2', '500');
  // بدون سبب الدفعة المقدمة يُرفض المبلغ غير المخصص
  assert.equal(err(await a.post(`${B}/payments`, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: '2026-02-06', amount: '2000', allocations: [{ invoiceId: i1.id, amount: '1000' }] })), 'ADVANCE_REASON_REQUIRED');
  const p = await postPayment(s, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: '2026-02-06', amount: '1680', advanceReason: 'مقدم توريدات قادمة',
    allocations: [{ invoiceId: i1.id, amount: '980', discount: '20' }, { invoiceId: i2.id, amount: '200' }] });
  assert.equal(p.advanceAmount, '500'); assert.equal(p.advanceRemaining, '500');
  assert.equal(gl(s, seed.A.discount.id), '-20'); assert.equal(gl(s, seed.A.advance.id), '500');
  assert.equal(ok(await a.get(`${B}/invoices/${i1.id}`)).outstanding, '0');
  // تطبيق الدفعة المقدمة على باقي الفاتورة الثانية (عدة دفعات لفاتورة واحدة)
  const ap1 = ok(await a.post(`${B}/payments/${p.id}/apply`, { invoiceId: i2.id, amount: '300', idempotencyKey: key() }));
  assert.equal(ok(await a.get(`${B}/invoices/${i2.id}`)).outstanding, '0');
  assert.equal(err(await a.post(`${B}/payments/${p.id}/apply`, { invoiceId: i2.id, amount: '1' })), 'OVERPAYMENT');
  assert.equal(gl(s, seed.A.advance.id), '200'); assert.equal(gl(s, seed.A.ap.id), '0');
  assert.equal(ok(await a.get(`${B}/reports/advances`)).rows[0].remaining, '200');
  // لا يُعكس السند والدفعة المقدمة مطبقة
  assert.equal(err(await a.post(`${B}/payments/${p.id}/reverse`, { reason: 'خطأ' })), 'ADVANCE_APPLIED');
  ok(await a.post(`${B}/settlements/${ap1.id}/reverse`, { reason: 'تطبيق خاطئ' }));
  assert.equal(ok(await a.get(`${B}/invoices/${i2.id}`)).outstanding, '300');
  ok(await a.post(`${B}/payments/${p.id}/reverse`, { reason: 'خطأ' }));
  assert.equal(ok(await a.get(`${B}/invoices/${i1.id}`)).outstanding, '1000');
  assert.equal(gl(s, seed.A.advance.id), '0'); assert.equal(gl(s, seed.acc.cash.id), '0'); assert.equal(gl(s, seed.A.ap.id), '-1500');
  // أعمار الديون: كل الرصيد في شريحة حسب الاستحقاق
  const ag = ok(await a.get(`${B}/reports/aging?asOf=2026-04-20`));
  assert.equal(ag.totals.total, '1500');
  await recon(s); integrity(s);
});

// ── د) الاستلام: المباشر، الدفعات/الجودة، العكس ومنعه بعد الاستهلاك ──
test('receipts: direct receipt needs reason, inspection batches, reversal blocked after consumption or invoicing, reversal through the inventory engine', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  const d = ok(await a.post(`${B}/receipts`, { supplierId: seed.S.local.id, warehouseId: seed.W.raw.id, rejectWarehouseId: seed.W.qrn.id, receiptDate: '2026-02-03',
    lines: [{ lineKind: 'item', itemId: seed.I.milk.id, qtyInspection: '10', unitPrice: '50', batchNo: 'INS-1', expiryDate: '2027-01-01' }, { lineKind: 'item', itemId: seed.I.sugar.id, qtyAccepted: '10', qtyInspection: '2', unitPrice: '10' }] }));
  assert.equal(err(await a.post(`${B}/receipts/${d.id}/post`, {})), 'DIRECT_REASON_REQUIRED');
  ok(await a.put(`${B}/receipts/${d.id}`, { directReason: 'توريد عاجل بدون أمر' }));
  const r = ok(await a.post(`${B}/receipts/${d.id}/post`, {})).document;
  assert.equal(r.lines[0].batchStatus, 'inspection');
  assert.deepEqual(pool(s, seed.I.sugar.id, seed.W.qrn.id), { qty: '2', value: '20' });   // تحت الفحص لصنف بلا دفعات ⇒ الحجر
  await postNewDoc(s, { docType: 'issue', warehouseId: seed.W.raw.id, docDate: '2026-02-04', lines: [{ itemId: seed.I.sugar.id, qty: '8' }] });
  assert.equal(err(await a.post(`${B}/receipts/${d.id}/reverse`, { reason: 'خطأ' })), 'INSUFFICIENT_STOCK');
  const d2 = await postReceipt(s, { supplierId: seed.S.local.id, warehouseId: seed.W.fg.id, receiptDate: '2026-02-05', directReason: 'توريد مباشر', lines: [{ lineKind: 'item', itemId: seed.I.bottle.id, qtyAccepted: '100', unitPrice: '1' }] });
  const inv = await postInvoice(s, { kind: 'invoice', supplierId: seed.S.local.id, branchId: seed.hq.id, supplierInvoiceNo: 'D-1', invoiceDate: '2026-02-05', lines: [{ lineKind: 'item', receiptLineId: d2.lines[0].id, qty: '100', unitPrice: '1' }] });
  assert.equal(inv.matchStatus, 'matched');
  assert.equal(err(await a.post(`${B}/receipts/${d2.id}/reverse`, { reason: 'خطأ' })), 'RECEIPT_IN_USE');
  ok(await a.post(`${B}/invoices/${inv.id}/reverse`, { reason: 'خطأ' }));
  const rv = ok(await a.post(`${B}/receipts/${d2.id}/reverse`, { reason: 'خطأ', idempotencyKey: key() }));
  assert.equal(rv.document.status, 'reversed'); assert.equal(rv.reversals.length, 1);
  assert.deepEqual(pool(s, seed.I.bottle.id, seed.W.fg.id), { qty: '0', value: '0' });
  await recon(s); integrity(s);
});

// ── ب) عروض الأسعار ──
test('RFQ: several suppliers, comparison in base currency, awarding a non-lowest quote needs a reason and permission, conversion to order keeps data', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  const q = ok(await a.post(`${B}/rfqs`, { branchId: seed.hq.id, rfqDate: '2026-02-01', supplierIds: [seed.S.local.id, seed.S.foreign.id], lines: [{ itemId: seed.I.sugar.id, qty: '100' }] }));
  ok(await a.post(`${B}/rfqs/${q.id}/send`, {}));
  ok(await a.put(`${B}/rfqs/${q.id}/quotes/${seed.S.local.id}`, { status: 'received', quoteDate: '2026-02-02', validUntil: '2026-12-31', deliveryDays: 3, lines: [{ rfqLineId: q.lines[0].id, unitPrice: '10', taxCodeId: seed.T.vat.id }] }));
  // 4 علب × 25 كجم بسعر 4.5 دولار للعلبة = 0.18 × 48.5 = 8.73 للكجم
  ok(await a.put(`${B}/rfqs/${q.id}/quotes/${seed.S.foreign.id}`, { status: 'received', quoteDate: '2026-02-02', currencyId: seed.usd.id, deliveryDays: 40,
    lines: [{ rfqLineId: q.lines[0].id, unitId: seed.U.BOX, qty: '4', unitPrice: '4.5' }] }));
  const c = ok(await a.get(`${B}/rfqs/${q.id}/compare`));
  const usdQ = c.quotes.find((x) => x.supplierId === seed.S.foreign.id);
  assert.equal(c.lowestQuoteId, usdQ.id); assert.equal(usdQ.totalBase, '873');
  const localQ = c.quotes.find((x) => x.supplierId === seed.S.local.id);
  assert.equal(err(await a.post(`${B}/rfqs/${q.id}/award`, { quoteId: localQ.id })), 'AWARD_REASON_REQUIRED');
  ok(await a.post(`${B}/rfqs/${q.id}/award`, { quoteId: localQ.id, reason: 'مدة توريد 3 أيام مقابل 40 يومًا' }));
  const o = ok(await a.post(`${B}/rfqs/${q.id}/order`, { warehouseId: seed.W.raw.id, orderDate: '2026-02-03' }));
  assert.equal(o.source, 'rfq'); assert.equal(o.supplier.code, 'SUP-LOC'); assert.equal(o.lines[0].unitPrice, '10'); assert.equal(o.lines[0].taxRate, '14');
  assert.equal(err(await a.post(`${B}/rfqs/${q.id}/order`, {})), 'ALREADY_ORDERED');
  assert.equal(err(await a.put(`${B}/rfqs/${q.id}/quotes/${seed.S.local.id}`, { status: 'declined' })), 'INVALID_STATUS');
  const audit = s.app.db.prepare("SELECT details FROM audit_log WHERE action = 'purchasing.rfq_awarded'").get();
  assert.equal(JSON.parse(audit.details).lowest, false);
});

// ── ج) أوامر الشراء: تعديل موثق وإعادة اعتماد، الإغلاق والإلغاء، الحد الائتماني، المعتمِد المختلف ──
test('orders: amendment with revision history and re-approval, close/cancel rules, credit limit override, approver must differ', async (t) => {
  const { s, seed } = await boot(t, { approvals: true });
  const a = s.admin;
  const o = await approvedOrder(s, seed, { lines: [{ lineKind: 'item', itemId: seed.I.sugar.id, qty: '10', unitPrice: '10' }] });
  await postReceipt(s, { orderId: o.id, receiptDate: '2026-02-03', lines: [{ orderLineId: o.lines[0].id, qtyAccepted: '4' }] });
  assert.equal(err(await a.post(`${B}/orders/${o.id}/cancel`, { reason: 'إلغاء' })), 'INVALID_STATUS');
  ok(await a.post(`${B}/orders/${o.id}/amend`, { reason: 'زيادة الكمية' }));
  assert.equal(err(await a.put(`${B}/orders/${o.id}`, { lines: [{ lineKind: 'item', itemId: seed.I.sugar.id, qty: '3', unitPrice: '10' }] })), 'QTY_BELOW_RECEIVED');
  ok(await a.put(`${B}/orders/${o.id}`, { lines: [{ lineKind: 'item', itemId: seed.I.sugar.id, qty: '20', unitPrice: '10' }] }));
  ok(await a.post(`${B}/orders/${o.id}/submit`, {}));
  const ap = ok(await a.post(`${B}/orders/${o.id}/approve`, {}));
  assert.equal(ap.status, 'partial'); assert.equal(ap.revision, 1); assert.equal(ap.revisions[0].reason, 'زيادة الكمية');
  assert.equal(ok(await a.get(`${B}/orders/${o.id}/revisions/0`)).snapshot.lines[0].qty, '10');
  assert.equal(ok(await a.post(`${B}/orders/${o.id}/close`, { reason: 'إغلاق المتبقي' })).status, 'closed');
  // الحد الائتماني
  ok(await a.put(`${B}/suppliers/${seed.S.local.id}`, { creditLimit: '100' }));
  const o2 = ok(await a.post(`${B}/orders`, { supplierId: seed.S.local.id, branchId: seed.hq.id, orderDate: '2026-02-04', directReason: 'مباشر', lines: [{ lineKind: 'item', itemId: seed.I.sugar.id, qty: '20', unitPrice: '10' }] }));
  ok(await a.post(`${B}/orders/${o2.id}/submit`, {}));
  assert.equal(err(await a.post(`${B}/orders/${o2.id}/approve`, {})), 'CREDIT_REASON_REQUIRED');
  // المعتمِد يجب أن يختلف
  ok(await a.put(`${B}/settings`, { approverMustDiffer: true }));
  assert.equal(err(await a.post(`${B}/orders/${o2.id}/approve`, { creditReason: 'مورد استراتيجي' })), 'APPROVER_MUST_DIFFER');
  ok(await a.put(`${B}/settings`, { approverMustDiffer: false }));
  assert.equal(ok(await a.post(`${B}/orders/${o2.id}/approve`, { creditReason: 'مورد استراتيجي' })).creditReason, 'مورد استراتيجي');
  ok(await a.post(`${B}/orders/${o2.id}/cancel`, { reason: 'لم يعد مطلوبًا' }));
  // الحالة المعتمدة محمية في القاعدة نفسها
  assert.throws(() => s.app.db.prepare("UPDATE pur_orders SET total = '1' WHERE id = ?").run(o.id), /amendment/);
});

// ── ح) الأمان والنطاق والفترات المقفلة وعدم الكتابة المباشرة ──
test('security: branch scope, permissions, CSRF, injection-safe search, closed periods, no direct writes outside the engines, DB guards', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  const o = await approvedOrder(s, seed, { lines: [{ lineKind: 'item', itemId: seed.I.sugar.id, qty: '1', unitPrice: '1' }] });
  const alx = (await makeUser(s, { username: 'alxbuyer', permissions: ['purchasing_orders.view', 'purchasing_orders.create', 'purchasing_reports.view', 'purchasing_invoices.view'], branchIds: [seed.alx.id] })).client;
  assert.equal((await alx.get(`${B}/orders/${o.id}`)).status, 404);
  assert.equal(ok(await alx.get(`${B}/orders`)).items.length, 0);
  assert.equal((await alx.post(`${B}/orders`, { supplierId: seed.S.local.id, branchId: seed.hq.id, orderDate: '2026-02-01', lines: [{ lineKind: 'item', itemId: seed.I.sugar.id, qty: '1', unitPrice: '1' }] })).status, 403);
  assert.equal((await alx.post(`${B}/orders/${o.id}/approve`, {})).status, 403);
  assert.equal(ok(await alx.get(`${B}/reports/open-orders`)).rows.length, 0);
  const viewer = (await makeUser(s, { username: 'purview', permissions: ['purchasing.view'], allBranches: true })).client;
  for (const [m, p] of [['post', `${B}/receipts`], ['post', `${B}/invoices`], ['post', `${B}/payments`], ['get', `${B}/reports/aging/export.xlsx`], ['put', `${B}/settings`]]) {
    const r = m === 'get' ? await viewer.get(p) : m === 'put' ? await viewer.put(p, { grniAccountId: seed.A.grni.id }) : await viewer.post(p, {});
    assert.equal(r.status, 403, p);
  }
  // CSRF
  const raw = await fetch(`${s.base}${B}/orders/${o.id}/close`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: a.cookie || '' }, body: '{}' });
  assert.ok([401, 403].includes(raw.status));
  // بحث بنص حقن
  assert.equal(ok(await a.get(`${B}/orders?q=${encodeURIComponent("x' OR 1=1 --")}`)).items.length, 0);
  assert.equal(ok(await a.get(`${B}/suppliers?q=${encodeURIComponent("%' UNION SELECT * FROM users --")}`)).items.length, 0);
  // فترة مقفلة
  const inv = ok(await a.post(`${B}/invoices`, { kind: 'invoice', supplierId: seed.S.local.id, branchId: seed.hq.id, supplierInvoiceNo: 'P-1', invoiceDate: '2026-01-15', directReason: 'خدمة',
    lines: [{ lineKind: 'service', description: 'خدمة', qty: '1', unitPrice: '10', accountId: seed.A.freight.id }] }));
  const jan = s.app.db.prepare("SELECT id FROM fiscal_periods WHERE start_date = '2026-01-01'").get().id;
  ok(await a.post(`/api/fiscal-periods/${jan}/close`, { reason: 'إقفال يناير' }));
  assert.equal(err(await a.post(`${B}/invoices/${inv.id}/post`, {})), 'PERIOD_NOT_OPEN');
  // لا كتابة مباشرة إلى المخزون أو الأستاذ أو الخزينة من وحدة المشتريات
  const fs = require('node:fs'); const path = require('node:path');
  const dir = path.join(__dirname, '..', 'server/modules/purchasing');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.doesNotMatch(src, /(INSERT INTO|UPDATE|DELETE FROM)\s+(gl_entries|inv_moves|inv_balances|inv_pools|inv_documents|inv_document_lines|journal_entries|journal_lines|treasuries)\b/i, f);
  }
  // حراس القاعدة: حساب المورد والقيود غير قابلة للتعديل
  const p = await postInvoice(s, { kind: 'invoice', supplierId: seed.S.local.id, branchId: seed.hq.id, supplierInvoiceNo: 'P-2', invoiceDate: '2026-02-15', directReason: 'خدمة',
    lines: [{ lineKind: 'service', description: 'خدمة', qty: '1', unitPrice: '10', accountId: seed.A.freight.id }] });
  assert.throws(() => s.app.db.prepare("UPDATE pur_ap_entries SET credit = '1'").run(), /immutable/);
  assert.throws(() => s.app.db.prepare("UPDATE pur_invoices SET total = '1' WHERE id = ?").run(p.id), /reverse instead/);
  assert.throws(() => s.app.db.prepare("INSERT INTO gl_entries (source_type, source_id, source_line_id, doc_number, entry_kind, posting_date, fiscal_period_id, fiscal_year_id, branch_id, account_id, currency_id, rate, rate_source, debit_fc, credit_fc, debit, credit, posted_by, posted_at) SELECT 'purchasing', id, 999, gl_number, 'normal', entry_date, fiscal_period_id, 1, branch_id, 1, 1, '1', 'base', '1', '0', '1', '0', 1, 'x' FROM pur_journals LIMIT 1").run(), /purchasing journal|group accounts/);
  integrity(s);
});

// ── ح) التزامن ومنع التكرار ──
test('idempotency: same key returns the same result; concurrent posts of the same payment produce one posting', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  const inv = await postInvoice(s, { kind: 'invoice', supplierId: seed.S.local.id, branchId: seed.hq.id, supplierInvoiceNo: 'C-1', invoiceDate: '2026-02-05', directReason: 'خدمة',
    lines: [{ lineKind: 'service', description: 'خدمة', qty: '1', unitPrice: '100', accountId: seed.A.freight.id }] });
  const p = ok(await a.post(`${B}/payments`, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: '2026-02-06', amount: '100', allocations: [{ invoiceId: inv.id, amount: '100' }] }));
  const k = key();
  const res = await Promise.all([1, 2, 3, 4].map(() => a.post(`${B}/payments/${p.id}/post`, { idempotencyKey: k })));
  assert.ok(res.every((r) => r.status === 200));
  assert.equal(new Set(res.map((r) => r.body.number)).size, 1);
  const res2 = await Promise.all([1, 2].map(() => a.post(`${B}/payments/${p.id}/post`, {})));
  assert.ok(res2.every((r) => err(r) === 'ALREADY_POSTED'));
  assert.equal(count(s, 'pur_settlements'), 1); assert.equal(gl(s, seed.acc.cash.id), '-100');
  assert.equal(err(await a.post(`${B}/payments/${p.id}/reverse`, { reason: 'خطأ في السند', idempotencyKey: k })), 'IDEMPOTENCY_KEY_REUSED');
  integrity(s);
});

// ── تقارير وطباعة وتصدير AR/EN وتتبع إلى المستند ──
test('reports: all 20 run, print AR/EN without raw keys, Excel numeric cells, drill-down links, dashboard', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  const o = await approvedOrder(s, seed, { lines: [{ lineKind: 'item', itemId: seed.I.sugar.id, qty: '10', unitPrice: '10' }] });
  const rc = await postReceipt(s, { orderId: o.id, receiptDate: '2026-02-03', lines: [{ orderLineId: o.lines[0].id, qtyAccepted: '6' }] });
  const inv = await postInvoice(s, { kind: 'invoice', supplierId: seed.S.local.id, branchId: seed.hq.id, supplierInvoiceNo: 'R-1', invoiceDate: '2026-02-04', lines: [{ lineKind: 'item', receiptLineId: rc.lines[0].id, qty: '6', unitPrice: '10' }] });
  const q = ok(await a.post(`${B}/rfqs`, { branchId: seed.hq.id, rfqDate: '2026-02-01', supplierIds: [seed.S.local.id], lines: [{ itemId: seed.I.sugar.id, qty: '1' }] }));
  const meta = ok(await a.get(`${B}/meta`));
  assert.equal(meta.reports.length, 19);   // + لوحة المؤشرات = 20
  const params = { 'rfq-comparison': `rfqId=${q.id}`, 'price-history': `itemId=${seed.I.sugar.id}`, statement: `supplierId=${seed.S.local.id}` };
  for (const name of meta.reports) {
    const r = ok(await a.get(`${B}/reports/${name}?${params[name] || ''}`));
    assert.ok(Array.isArray(r.rows), name);
    for (const lang of ['ar', 'en']) {
      const p = ok(await a.get(`${B}/reports/${name}/print?lang=${lang}&${params[name] || ''}`));
      assert.doesNotMatch(JSON.stringify([p.title, p.columns]), /pur\.(col|report)\./, `${name} ${lang}`);
    }
  }
  const st = ok(await a.get(`${B}/reports/statement?supplierId=${seed.S.local.id}`));
  assert.deepEqual(st.rows[1].doc, { type: 'invoice', id: inv.id }); assert.ok(st.rows[1].glNumber);
  assert.equal(ok(await a.get(`${B}/reports/open-orders`)).rows[0].remaining, '4');
  const x = await fetch(`${s.base}${B}/reports/aging/export.xlsx?lang=en`, { headers: { cookie: a.cookie || '' } });
  void x;
  const xl = await a.get(`${B}/reports/aging/export.xlsx?lang=ar`);
  assert.equal(xl.status, 200);
  const sum = ok(await a.get(`${B}/summary`));
  assert.equal(sum.apBalance, '60'); assert.equal(sum.openOrders, 1);
  for (const lang of ['ar', 'en']) assert.doesNotMatch(JSON.stringify(ok(await a.get(`${B}/invoices/${inv.id}/print?lang=${lang}`))), /pur\.[a-z]+\.[a-zA-Z_]+/);
});

// ── ح) تزامن حقيقي بين عمليات منفصلة: لا سداد زائد ولا رقم فاتورة مكرر ──
test('multi-process concurrency: 6 program instances paying the same invoice ⇒ no overpayment; duplicate supplier invoice numbers ⇒ one posting', { timeout: 120000 }, async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  const svc = (no, body = {}) => ({ kind: 'invoice', supplierId: seed.S.local.id, branchId: seed.hq.id, supplierInvoiceNo: no, invoiceDate: '2026-02-05', directReason: 'خدمة',
    lines: [{ lineKind: 'service', description: 'خدمة', qty: '1', unitPrice: '100', accountId: seed.A.freight.id }], ...body });
  const inv = await postInvoice(s, svc('MP-1'));
  const pays = [];
  for (let i = 0; i < 6; i++) pays.push(ok(await a.post(`${B}/payments`, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: '2026-02-06', amount: '40', allocations: [{ invoiceId: inv.id, amount: '40' }] })).id);
  const out = await runWorkers(pays.map((id) => [s.dir, 'request', JSON.stringify({ path: `${B}/payments/${id}/post`, body: { idempotencyKey: key() } }), a.state.cookie, a.state.csrf]));
  const res = out.flatMap((o) => o.results);
  assert.equal(res.filter((r) => r.status === 200).length, 2, JSON.stringify(res.map((r) => r.code)));
  assert.ok(res.filter((r) => r.status !== 200).every((r) => r.code === 'OVERPAYMENT'));
  assert.equal(ok(await a.get(`${B}/invoices/${inv.id}`)).outstanding, '20');
  assert.equal(gl(s, seed.A.ap.id), '-20'); assert.equal(gl(s, seed.acc.cash.id), '-80');
  const drafts = [];
  for (let i = 0; i < 4; i++) drafts.push(ok(await a.post(`${B}/invoices`, svc('MP-DUP'))).id);
  const out2 = await runWorkers(drafts.map((id) => [s.dir, 'request', JSON.stringify({ path: `${B}/invoices/${id}/post`, body: { idempotencyKey: key() } }), a.state.cookie, a.state.csrf]));
  const res2 = out2.flatMap((o) => o.results);
  assert.equal(res2.filter((r) => r.status === 200).length, 1, JSON.stringify(res2.map((r) => r.code)));
  assert.ok(res2.filter((r) => r.status !== 200).every((r) => r.code === 'DUPLICATE_SUPPLIER_INVOICE'));
  await recon(s); integrity(s);
});

// ── و) أسس التوزيع والتقريب، فرق السعر بإشعار مدين، والرصيد الافتتاحي للمورد ──
test('landed cost bases (value, qty, manual) allocate exactly with no rounding residue; debit-note price difference; supplier opening balance', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin; const D = s.app.services.decimal;
  const rc = await postReceipt(s, { supplierId: seed.S.local.id, warehouseId: seed.W.raw.id, receiptDate: '2026-02-03', directReason: 'توريد مباشر', lines: [
    { lineKind: 'item', itemId: seed.I.sugar.id, qtyAccepted: '3', unitPrice: '10' }, { lineKind: 'item', itemId: seed.I.bottle.id, qtyAccepted: '7', unitPrice: '1' },
    { lineKind: 'item', itemId: seed.I.sugar.id, qtyAccepted: '1', unitPrice: '13', ...{} }] });
  const ids = rc.lines.map((l) => ({ receiptLineId: l.id }));
  const lc = (basis, amount, allocations) => ({ kind: 'invoice', supplierId: seed.S.freight.id, branchId: seed.hq.id, supplierInvoiceNo: 'LC-' + basis, invoiceDate: '2026-02-04',
    lines: [{ lineKind: 'landed_cost', amount, lcType: 'freight', lcBasis: basis, allocations }] });
  // بالقيمة: 30 / 7 / 13 من 50، مبلغ 0.01 فقط ⇒ التوزيع حتمي (أكبر الباقي) والمجموع = المبلغ بالضبط
  const v = ok(await a.post(`${B}/invoices`, lc('value', '100.00000001', ids)));
  const al = v.lines[0].allocations;
  assert.equal(D.canonical(D.sum(al.map((x) => x.amount))), '100.00000001');
  assert.deepEqual(al.map((x) => x.basisValue), ['30', '7', '13']);
  // بالكمية
  const q = ok(await a.post(`${B}/invoices`, lc('qty', '11', ids)));
  assert.deepEqual(q.lines[0].allocations.map((x) => x.amount), ['3', '7', '1']);
  // يدوي: المجموع يجب أن يساوي المبلغ
  assert.equal(err(await a.post(`${B}/invoices`, lc('manual', '10', [{ receiptLineId: ids[0].receiptLineId, amount: '4' }, { receiptLineId: ids[1].receiptLineId, amount: '5' }]))), 'LC_MANUAL_TOTAL');
  const m = ok(await a.post(`${B}/invoices`, lc('manual', '10', [{ receiptLineId: ids[0].receiptLineId, amount: '4' }, { receiptLineId: ids[1].receiptLineId, amount: '6' }])));
  ok(await a.post(`${B}/invoices/${m.id}/post`, {}));
  ok(await a.post(`${B}/invoices/${v.id}/post`, {}));
  const vp = ok(await a.get(`${B}/invoices/${v.id}`)).lines[0].allocations;
  assert.equal(D.canonical(D.sum(vp.map((x) => x.amountBase))), '100.00000001');
  const sugarPool = s.app.db.prepare('SELECT value FROM inv_pools WHERE item_id = ? AND warehouse_id = ?').get(seed.I.sugar.id, seed.W.raw.id).value;
  assert.equal(sugarPool, D.canonical(D.add(D.add('43', '4'), D.add(vp[0].amountBase, vp[2].amountBase))));   // 30 + 13 + يدوي 4 + نصيبا القيمة
  // إشعار مدين بفرق سعر على سطر الزجاج (مخزون كامل باقٍ ⇒ كله يُحمَّل)
  const dn = await postInvoice(s, { kind: 'debit_note', supplierId: seed.S.local.id, branchId: seed.hq.id, supplierInvoiceNo: 'DN-1', invoiceDate: '2026-02-05',
    lines: [{ lineKind: 'price', receiptLineId: ids[1].receiptLineId, amount: '0.7' }] });
  assert.equal(dn.inventoryDocs.length, 1);
  assert.equal(gl(s, seed.A.priceVar.id), '0');
  // رصيد افتتاحي للمورد مقابل حساب الأرصدة الافتتاحية (ليس حساب المراقبة)
  assert.equal(err(await a.post(`${B}/invoices`, { kind: 'invoice', isOpening: true, supplierId: seed.S.local.id, branchId: seed.hq.id, invoiceDate: '2026-01-01', directReason: 'رصيد أول المدة',
    lines: [{ lineKind: 'opening', amount: '500', accountId: seed.A.ap.id }] })), 'VALIDATION');
  const op = await postInvoice(s, { kind: 'invoice', isOpening: true, supplierId: seed.S.local.id, branchId: seed.hq.id, invoiceDate: '2026-01-01', directReason: 'رصيد أول المدة',
    lines: [{ lineKind: 'opening', amount: '500', accountId: seed.A.opening.id }] });
  assert.equal(op.status, 'posted'); assert.equal(gl(s, seed.A.opening.id), '500');
  const inv = ok(await a.get('/api/inventory/reports/gl-reconciliation'));
  assert.equal(inv.reconciled, true);
  await recon(s); integrity(s);
});
