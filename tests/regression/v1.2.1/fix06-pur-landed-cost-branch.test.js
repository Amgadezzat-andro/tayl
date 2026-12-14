'use strict';
/*
 * انحدار v1.2.1 — FIX-06 (P1): تحميل تكاليف شحن من فاتورة فرع (HQ) على استلام فرع آخر (ALX) كان يُقبل ⇒ GRNI ‏+20 في ALX و−20 في HQ
 * (الإجمالي سليم لكن ميزانية كل فرع خاطئة). المطلوب: الاستلام المستفيد من فرع الفاتورة نفسه، ومطابقة كل فرع مستقلة بعد الترحيل.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { startReady } = require('../../helpers');
const { ok } = require('../../ledger-helpers');
const { seedPur, postReceipt, postInvoice, key, B } = require('../../pur-helpers');

const E = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);
const F = (r, f) => r.body && r.body.error && r.body.error.details && r.body.error.details.fields && r.body.error.details.fields[f];
const glBr = (s, accountId, branchId) => {
  const r = s.app.db.prepare("SELECT dec_sum(debit) d, dec_sum(credit) c FROM gl_entries WHERE account_id = ? AND branch_id = ? AND source_type <> 'carry_forward'").get(accountId, branchId);
  return s.app.services.decimal.canonical(s.app.services.decimal.sub(r.d || '0', r.c || '0'));
};
const lc = (seed, branch, allocations, amount = '20') => ({ kind: 'invoice', supplierId: seed.S.freight.id, branchId: branch.id, supplierInvoiceNo: 'LC-' + key().slice(-6), invoiceDate: '2026-02-05',
  lines: [{ lineKind: 'landed_cost', amount, lcType: 'freight', lcBasis: 'value', allocations }] });
async function reconPerBranch(s, seed) {
  for (const b of [seed.hq, seed.alx]) {
    const r = ok(await s.admin.get(`${B}/reports/reconciliation?branchId=${b.id}`));
    assert.equal(r.reconciled, true, `${b.code}: ${JSON.stringify(r.rows.filter((x) => x.status === 'difference'))}`);
  }
  const integ = s.app.services.ledger.integrity();
  assert.equal(integ.ok, true, JSON.stringify(integ.problems.slice(0, 5)));
}

test('FIX-06 — شحن فاتورة HQ على استلام ALX يُرفض (عند الحفظ والترحيل)؛ ونفس الفرع وعدة استلامات تعمل وكل فرع مطابق', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedPur(s); const a = s.admin;
  const rHq = await postReceipt(s, { supplierId: seed.S.local.id, warehouseId: seed.W.raw.id, receiptDate: '2026-02-03', directReason: 'توريد مباشر', lines: [{ lineKind: 'item', itemId: seed.I.sugar.id, qtyAccepted: '10', unitPrice: '10' }] });
  const rHq2 = await postReceipt(s, { supplierId: seed.S.local.id, warehouseId: seed.W.raw.id, receiptDate: '2026-02-03', directReason: 'توريد مباشر', lines: [{ lineKind: 'item', itemId: seed.I.bottle.id, qtyAccepted: '50', unitPrice: '2' }] });
  const rAlx = await postReceipt(s, { supplierId: seed.S.local.id, warehouseId: seed.W.alx.id, receiptDate: '2026-02-03', directReason: 'توريد مباشر', lines: [{ lineKind: 'item', itemId: seed.I.sugar.id, qtyAccepted: '10', unitPrice: '10' }] });
  const grniHq = glBr(s, seed.A.grni.id, seed.hq.id); const grniAlx = glBr(s, seed.A.grni.id, seed.alx.id);

  // فاتورة شحن HQ على استلام ALX ⇒ مرفوضة عند الحفظ
  const bad = await a.post(`${B}/invoices`, lc(seed, seed.hq, [{ receiptLineId: rAlx.lines[0].id }]));
  assert.equal(E(bad), 'VALIDATION'); assert.equal(F(bad, 'allocations'), 'OTHER_BRANCH');
  // ولا تمر بتغيير فرع المسودة بعد ربطها: حارس الترحيل
  const dr = ok(await a.post(`${B}/invoices`, lc(seed, seed.alx, [{ receiptLineId: rAlx.lines[0].id }])));
  s.app.db.prepare('UPDATE pur_invoices SET branch_id = ? WHERE id = ?').run(seed.hq.id, dr.id);   // محاكاة تعديل مباشر للمسودة
  assert.equal(E(await a.post(`${B}/invoices/${dr.id}/post`, { idempotencyKey: key() })), 'RECEIPT_BRANCH_MISMATCH');
  s.app.db.prepare('UPDATE pur_invoices SET branch_id = ? WHERE id = ?').run(seed.alx.id, dr.id);
  assert.equal(glBr(s, seed.A.grni.id, seed.hq.id), grniHq); assert.equal(glBr(s, seed.A.grni.id, seed.alx.id), grniAlx);

  // نفس الفرع (ALX): مقبول، ويزيد مخزون ALX
  ok(await a.post(`${B}/invoices/${dr.id}/post`, { idempotencyKey: key() }));
  // شحن موزع على أكثر من استلام في HQ
  const multi = await postInvoice(s, lc(seed, seed.hq, [{ receiptLineId: rHq.lines[0].id }, { receiptLineId: rHq2.lines[0].id }], '40'));
  assert.equal(multi.status, 'posted');
  await reconPerBranch(s, seed);

  // فاتورة أصناف HQ على سطر استلام ALX ⇒ مرفوضة كذلك
  const it = await a.post(`${B}/invoices`, { kind: 'invoice', supplierId: seed.S.local.id, branchId: seed.hq.id, supplierInvoiceNo: 'IT-X', invoiceDate: '2026-02-06',
    lines: [{ lineKind: 'item', receiptLineId: rAlx.lines[0].id, qty: '10', unitPrice: '10' }] });
  assert.equal(E(it), 'VALIDATION'); assert.equal(F(it, 'lines.1.receiptLineId') || F(it, 'receiptLineId'), 'OTHER_BRANCH');
});
