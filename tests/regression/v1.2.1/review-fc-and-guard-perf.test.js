'use strict';
/*
 * انحدار مراجعة اعتماد 1.2.1:
 *  1) المطابقة بالعملة الأصلية داخل ledger.integrity(): شيك بالدولار يُحصَّل ثم يُنقل رصيد الحساب الوسيط بالنقل الموثق ⇒ لا إنذار كاذب،
 *     والطبقة الأصلية تغطي الشيكات بالدولار فعلًا. (العملاء/الموردون والقصور السابق: tests/review-1.2.1.test.js)
 *  2) حارس حسابات المراقبة المفهرس: إجابة controlOf (السؤال المفهرس لكل دفتر) = إجابة القائمة الكاملة لكل حساب في الدليل،
 *     فتحسين الأداء لم يغيّر الحماية.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { startReady } = require('../../helpers');
const { ok } = require('../../ledger-helpers');
const { seedTrs, post, key, C } = require('../../trs-helpers');
const { seedMfg, approvedOrder, postMaterial, key: mkey, B: MB } = require('../../mfg-helpers');

test('مراجعة — شيك بالدولار: تحصيل ثم نقل موثق للحساب الوسيط ⇒ المطابقة الأصلية سليمة وتغطي الشيكات', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedTrs(s); const a = s.admin;
  // بنك دولاري للشيكات (الخزينة الدولارية في البيانات الاختبارية نقدية)
  const acc = ok(await a.post('/api/accounts', { code: '1197', nameAr: 'بنك دولار', nameEn: 'USD bank', parentId: seed.groups.assets.id }));
  const usdBank = ok(await a.post('/api/treasuries', { code: 'BANK-USD2', nameAr: 'بنك دولار', nameEn: 'USD bank', kind: 'bank', bankName: 'بنك', branchId: seed.hq.id, currencyId: seed.usd.id, accountId: acc.id }));
  const v = await post(s, 'receipt', { treasuryId: usdBank.id, voucherDate: '2026-11-03', partyName: 'عميل', purpose: 'شيك دولار', method: 'cheque', chequeNo: 'USD-CH', chequeBank: 'بنك',
    chequeDueDate: '2026-11-20', amount: '100', counterAccountId: seed.X.interest.id });
  const chq = ok(await a.get(`${C}/receipts/${v.id}`)).cheque;
  let fc = s.app.services.ledger.reconcileControlsFc();
  assert.ok(fc.some((x) => x.controls.includes('treasury_cheques_in') && x.currency === 'USD' && x.gl === '100'), JSON.stringify(fc));
  assert.equal(s.app.services.ledger.integrity().ok, true);
  // نقل موثق لحساب الشيكات وعليه شيك دولاري مفتوح، ثم التحصيل على الحساب الجديد
  const n = ok(await a.post('/api/accounts', { code: '1397', nameAr: 'شيكات جديد', nameEn: 'Cheques new', parentId: seed.groups.assets.id }));
  ok(await a.put(`${C}/settings`, { accounts: { chequesInAccountId: n.id }, transferBalances: true, changeReason: 'نقل حساب الشيكات بالدولار' }));
  let integ = s.app.services.ledger.integrity();
  assert.equal(integ.ok, true, JSON.stringify(integ.problems));
  ok(await a.post(`${C}/cheques/${chq.id}/collect`, { date: '2026-11-21', idempotencyKey: key() }));
  integ = s.app.services.ledger.integrity();
  assert.equal(integ.ok, true, JSON.stringify(integ.problems));
  fc = s.app.services.ledger.reconcileControlsFc();
  assert.ok(fc.every((x) => x.ok));
});

test('مراجعة — controlOf المفهرس = القائمة الكاملة لكل حساب في الدليل (بعد حركات في كل الدفاتر)', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedMfg(s); const a = s.admin;
  const o = await approvedOrder(s, seed, { productItemId: seed.I.syrup.id, qtyRequired: '10', outputWarehouseId: seed.W.raw.id });
  await postMaterial(s, { orderId: o.id, docDate: '2026-11-05', fromStandard: true });
  ok(await a.post(`${MB}/receipts`, { orderId: o.id, receiptDate: '2026-11-06', isFinal: true, lines: [{ qty: '10' }], idempotencyKey: mkey() }));
  const L = s.app.services.ledger;
  const map = L.controlMap();
  const ids = s.app.db.prepare('SELECT id FROM accounts').all().map((r) => r.id);
  for (const id of ids) assert.deepEqual([...L.controlOf(id)].sort(), [...(map.get(id) || [])].sort(), `account ${id}`);
  assert.ok(ids.filter((id) => L.controlOf(id).length).length >= 5, 'حسابات مراقبة فعلية ضمن الفحص');
  assert.deepEqual(L.controlOf(null), []);
});
