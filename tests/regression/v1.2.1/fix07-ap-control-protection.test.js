'use strict';
/*
 * انحدار v1.2.1 — FIX-07 (P1): سند صرف عام بقيمة 50 على حساب مراقبة الموردين كان يُرحّل بلا أثر في دفتر الموردين، والمطابقة «مطابقة»
 * لأنه يُصنَّف «مصادر أخرى». المطلوب: منع السندات العامة والقيود اليدوية على حسابات مراقبة الموردين في الخادم، دون المساس بالمسارات المعتمدة
 * (فاتورة، سداد، مردود + إشعار دائن، عكس حركة مورد)، والتقرير وفحص السلامة يبقيان مطابقين.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { startReady } = require('../../helpers');
const { ok } = require('../../ledger-helpers');
const { seedTrs, C } = require('../../trs-helpers');
const { postReceipt, postInvoice, postPayment, gl, key, B } = require('../../pur-helpers');

const E = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);
// السند يُرفض عند إنشاء المسودة (حارس الحساب المقابل) أو عند الترحيل
async function voucher(s, kind, body) { const r = await s.admin.post(`${C}/${kind}s`, body); return r.status !== 200 ? r : s.admin.post(`${C}/${kind}s/${r.body.id}/post`, { idempotencyKey: key() }); }
const integ = (s) => { const r = s.app.services.ledger.integrity(); assert.equal(r.ok, true, JSON.stringify(r.problems.slice(0, 5))); };

test('FIX-07 — سند عام وقيد يدوي على حساب الموردين/الدفعات المقدمة/GRNI مرفوضة؛ الفاتورة والسداد والمردود والعكس سليمة ومطابقة', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedTrs(s); const a = s.admin;
  const ap0 = gl(s, seed.A.ap.id);

  // 1) سند صرف عام على حساب الموردين ⇒ مرفوض (كان يُرحّل)
  const r1 = await voucher(s, 'payment', { treasuryId: seed.TR.cash.id, voucherDate: '2026-11-05', purpose: 'دفعة لمورد', method: 'cash', amount: '50', counterAccountId: seed.A.ap.id });
  assert.equal(E(r1), 'USE_SUPPLIER_PAYMENT');
  for (const acc of [seed.A.advance.id, seed.A.grni.id]) {
    const x = await voucher(s, 'payment', { treasuryId: seed.TR.cash.id, voucherDate: '2026-11-05', purpose: 'محاولة', method: 'cash', amount: '10', counterAccountId: acc });
    assert.ok(['USE_SUPPLIER_PAYMENT', 'CONTROL_ACCOUNT_NOT_ALLOWED'].includes(E(x)), E(x));
  }
  // سند قبض عام أيضًا
  assert.equal(E(await voucher(s, 'receipt', { treasuryId: seed.TR.cash.id, voucherDate: '2026-11-05', purpose: 'رد من مورد', method: 'cash', amount: '20', counterAccountId: seed.A.ap.id })), 'USE_SUPPLIER_PAYMENT');

  // 2) قيد يدوي (عادي وافتتاحي) على حساب الموردين ⇒ مرفوض
  for (const entryType of [undefined, 'opening']) {
    const j = ok(await a.post('/api/journal', { branchId: seed.hq.id, entryDate: entryType ? '2025-01-01' : '2026-11-05', ...(entryType ? { entryType } : {}), description: 'تسوية مورد يدوية',
      lines: [{ accountId: seed.A.ap.id, debit: '50' }, { accountId: seed.A.opening.id, credit: '50' }] }));
    assert.equal(E(await a.post(`/api/journal/${j.id}/post`, {})), 'CONTROL_ACCOUNT_MANUAL');
  }
  assert.equal(gl(s, seed.A.ap.id), ap0, 'لا أثر على حساب الموردين');

  // 3) المسارات المعتمدة: استلام ← فاتورة ← مردود + إشعار دائن ← سداد ← عكس السداد
  const rc = await postReceipt(s, { supplierId: seed.S.local.id, warehouseId: seed.W.raw.id, receiptDate: '2026-11-03', directReason: 'توريد مباشر',
    lines: [{ lineKind: 'item', itemId: seed.I.sugar.id, qtyAccepted: '10', unitPrice: '10' }] });
  const draft = ok(await a.post(`${B}/invoices/from-receipts`, { receiptIds: [rc.id], invoiceDate: '2026-11-04', supplierInvoiceNo: 'F7-1' }));
  const inv = ok(await a.post(`${B}/invoices/${draft.id}/post`, { idempotencyKey: key() })).document;
  const ret = ok(await a.post(`${B}/receipts/${rc.id}/return`, { returnDate: '2026-11-05', reason: 'غير مطابق', lines: [{ receiptLineId: rc.lines[0].id, qty: '2' }] }));
  ok(await a.post(`${B}/returns/${ret.id}/post`, { idempotencyKey: key() }));
  const cn = ok(await a.post(`${B}/returns/${ret.id}/credit-note`, { invoiceDate: '2026-11-05', supplierInvoiceNo: 'CN-F7' }));
  ok(await a.post(`${B}/invoices/${cn.id}/post`, { idempotencyKey: key() }));
  const pay = await postPayment(s, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: '2026-11-06', amount: '30', allocations: [{ invoiceId: inv.id, amount: '30' }] });
  ok(await a.post(`${B}/payments/${pay.id}/reverse`, { reason: 'سداد خاطئ', idempotencyKey: key() }));
  const rec = ok(await a.get(`${B}/reports/reconciliation`));
  assert.equal(rec.reconciled, true, JSON.stringify(rec.rows.filter((x) => x.status !== 'ok')));
  integ(s);
  void postInvoice;
});
