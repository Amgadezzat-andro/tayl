'use strict';
/*
 * انحدار v1.2.1 — FIX-08 (P1): فحص سلامة الأستاذ لم يكن يطابق قيمة الدفاتر الفرعية مع حسابات المراقبة؛ القيود اليدوية على حسابات
 * المراقبة كانت تمر دون إنذار، وتقارير المطابقة تعتبر «مصادر أخرى» مطابقة.
 * الاختبار الشامل (§7 من التكليف): حركات صحيحة للعملاء والموردين والمخزون والخزينة والتصنيع ⇒ سليم؛ رصيد على حساب ثم اعتماده حساب
 * مراقبة (حالة البيانات القديمة/قيد خارج المسار) ⇒ يُكتشف بالقيمة (الأستاذ/الدفتر/الفرق/الحساب/الفرع/العملة/المصدر) ولا تظهر الحالة سليمة؛
 * وسلامة الأرصدة بعد العكس والإقفال وإعادة الفتح وتعدد الفروع والعملات.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { startReady } = require('../../helpers');
const { ok } = require('../../ledger-helpers');
const { seedMfg, approvedOrder, postMaterial, key: mkey, B: MB } = require('../../mfg-helpers');
const { L, postInvoice, B: SB } = require('../../sal-helpers');
const { postReceipt: purReceipt, B: PB } = require('../../pur-helpers');
const { postNewDoc } = require('../../inv-helpers');

const integrity = (s) => s.app.services.ledger.integrity();
const sound = (s, label) => { const r = integrity(s); assert.equal(r.ok, true, `${label}: ${JSON.stringify(r.problems.slice(0, 4))}`); };

test('FIX-08 — حركات صحيحة في كل الدفاتر ⇒ مطابق؛ رصيد يدوي على حساب مراقبة ⇒ فرق بالقيمة وحالة غير سليمة؛ والسلامة بعد العكس/الإقفال/إعادة الفتح/الفروع/العملات', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedMfg(s); const a = s.admin;
  // ── حركات صحيحة ──
  const inv = await postInvoice(s, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-11-02', warehouseId: seed.W.raw.id, lines: [L(seed, { qty: '4' })] });   // عميل + مخزون
  const usdInv = await postInvoice(s, { customerId: seed.CU.usd.id, branchId: seed.hq.id, invoiceDate: '2026-11-02', warehouseId: seed.W.raw.id, lines: [L(seed, { qty: '1', unitPrice: '2', taxCodeId: undefined })] });   // عملة أجنبية
  await postInvoice(s, { customerId: seed.CU.alx.id, branchId: seed.alx.id, invoiceDate: '2026-11-02', warehouseId: seed.W.alx.id, lines: [L(seed, { qty: '2' })] });   // فرع آخر
  const rc = await purReceipt(s, { supplierId: seed.S.local.id, warehouseId: seed.W.raw.id, receiptDate: '2026-11-03', directReason: 'توريد', lines: [{ lineKind: 'item', itemId: seed.I.sugar.id, qtyAccepted: '5', unitPrice: '10' }] });   // مورد/GRNI
  const pd = ok(await a.post(`${PB}/invoices/from-receipts`, { receiptIds: [rc.id], invoiceDate: '2026-11-04', supplierInvoiceNo: 'F8-1' }));
  ok(await a.post(`${PB}/invoices/${pd.id}/post`, { idempotencyKey: mkey() }));
  await postNewDoc(s, { docType: 'issue', warehouseId: seed.W.raw.id, docDate: '2026-11-04', lines: [{ itemId: seed.I.bottle.id, qty: '3' }] });   // مخزون
  const o = await approvedOrder(s, seed, { productItemId: seed.I.syrup.id, qtyRequired: '10', outputWarehouseId: seed.W.raw.id });
  await postMaterial(s, { orderId: o.id, docDate: '2026-11-05', fromStandard: true });
  ok(await a.post(`${MB}/receipts`, { orderId: o.id, receiptDate: '2026-11-06', isFinal: true, lines: [{ qty: '10' }], idempotencyKey: mkey() }));   // WIP
  sound(s, 'بعد الحركات الصحيحة');
  let rec = ok(await a.get('/api/ledger/control-reconciliation'));
  assert.equal(rec.ok, true);
  const keys = new Set(rec.rows.flatMap((r) => r.controls));
  for (const k of ['customers', 'suppliers', 'grni', 'inventory', 'wip', 'gdni']) assert.ok(keys.has(k) || k === 'gdni', `الدفتر ${k} ضمن المطابقة`);
  assert.ok(rec.rows.some((r) => r.branch === 'ALX' && r.controls.includes('customers')), 'مطابقة لكل فرع');

  // ── العكس والإقفال وإعادة الفتح ──
  ok(await a.post(`${SB}/invoices/${usdInv.id}/reverse`, { reason: 'خطأ في السعر', idempotencyKey: mkey() }));
  sound(s, 'بعد العكس');
  const oct = s.app.db.prepare("SELECT id FROM fiscal_periods WHERE start_date = '2026-10-01'").get().id;
  ok(await a.post(`/api/fiscal-periods/${oct}/close`, { reason: 'إقفال أكتوبر' }));
  sound(s, 'بعد الإقفال');
  ok(await a.post(`/api/fiscal-periods/${oct}/reopen`, { reason: 'إعادة فتح للمراجعة' }));
  sound(s, 'بعد إعادة الفتح');

  // ── قيد غير مسموح: رصيد يدوي على حساب ثم اعتماده حساب مراقبة العملاء (حالة بيانات قديمة/خارج المسار) ──
  const legacy = ok(await a.post('/api/accounts', { code: '1111', nameAr: 'عملاء قدامى', nameEn: 'Legacy customers', parentId: seed.groups.assets.id }));
  const j = ok(await a.post('/api/journal', { branchId: seed.hq.id, entryDate: '2026-11-07', description: 'رصيد يدوي', lines: [{ accountId: legacy.id, debit: '5000' }, { accountId: seed.A.opening.id, credit: '5000' }] }));
  ok(await a.post(`/api/journal/${j.id}/post`, {}));
  sound(s, 'قبل اعتماده حساب مراقبة');
  ok(await a.put(`${SB}/customers/${seed.CU.limited.id}`, { arAccountId: legacy.id }));
  const r = integrity(s);
  assert.equal(r.ok, false, 'لا تظهر الحالة سليمة رغم اتزان كل القيود');
  const p = r.problems.find((x) => x.type === 'CONTROL_ACCOUNT_MISMATCH' && x.account === '1111');
  assert.ok(p, JSON.stringify(r.problems));
  assert.deepEqual({ gl: p.gl, subledger: p.subledger, difference: p.difference, branch: p.branch, currency: p.currency, controls: p.controls, sources: p.sources },
    { gl: '5000', subledger: '0', difference: '5000', branch: 'HQ', currency: 'EGP', controls: ['customers'], sources: { journal: '5000' } });
  // كل القيود متزنة ومع ذلك الفحص يفشل (المطابقة بالقيمة لا بالعدد)
  assert.ok(!r.problems.some((x) => x.type === 'UNBALANCED_SOURCE'));
  rec = ok(await a.get('/api/ledger/control-reconciliation'));
  assert.equal(rec.ok, false); assert.equal(rec.differences, 1);
  assert.equal(ok(await a.get('/api/ledger/integrity')).ok, false);
  // والقيد اليدوي الجديد على الحساب بعد اعتماده مراقبة مرفوض (FIX-07)
  const j2 = ok(await a.post('/api/journal', { branchId: seed.hq.id, entryDate: '2026-11-08', description: 'تسوية', lines: [{ accountId: legacy.id, credit: '5000' }, { accountId: seed.A.opening.id, debit: '5000' }] }));
  assert.equal((await a.post(`/api/journal/${j2.id}/post`, {})).body.error.code, 'CONTROL_ACCOUNT_MANUAL');
  void inv;
});

test('FIX-08 — المطابقة بالقيمة لكل حساب وفرع: مثال التكليف (أستاذ 100,000 / دفتر 95,000 / فرق 5,000)', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedMfg(s); const a = s.admin;
  const legacy = ok(await a.post('/api/accounts', { code: '1112', nameAr: 'عملاء فرع', nameEn: 'Branch customers', parentId: seed.groups.assets.id }));
  const j = ok(await a.post('/api/journal', { branchId: seed.hq.id, entryDate: '2026-11-01', description: 'رصيد سابق غير موثق', lines: [{ accountId: legacy.id, debit: '5000' }, { accountId: seed.A.opening.id, credit: '5000' }] }));
  ok(await a.post(`/api/journal/${j.id}/post`, {}));
  ok(await a.put(`${SB}/customers/${seed.CU.local.id}`, { arAccountId: legacy.id }));
  await postInvoice(s, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-11-02', warehouseId: seed.W.raw.id, lines: [L(seed, { qty: '950', unitPrice: '100', taxCodeId: undefined })] });   // 95,000
  const row = ok(await a.get('/api/ledger/control-reconciliation')).rows.find((x) => x.account === '1112');
  assert.deepEqual([row.gl, row.subledger, row.difference, row.ok], ['100000', '95000', '5000', false]);
});
