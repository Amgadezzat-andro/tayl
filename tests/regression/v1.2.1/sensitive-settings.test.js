'use strict';
/*
 * انحدار v1.2.1 — حماية الإعدادات المحاسبية الحساسة (§5): لا تعديل لإعداد يغيّر نتائج أو أرصدة سابقة عند وجود أرصدة/بنود مفتوحة متأثرة،
 * في الخادم (لا تجاوز عبر API)، برسالة واضحة، مع تدقيق التغيير المسموح. (الحسابات الوسيطة للخزينة ونقلها الموثق: FIX-05.)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { startReady } = require('../../helpers');
const { ok } = require('../../ledger-helpers');
const { seedSal, L, approvedOrder, key, B: SB } = require('../../sal-helpers');
const { postReceipt, B: PB } = require('../../pur-helpers');

const E = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);
const acc = (s, seed, code, parent = 'assets') => s.admin.post('/api/accounts', { code, nameAr: 'حساب ' + code, nameEn: 'Account ' + code, parentId: seed.groups[parent].id }).then(ok);

test('سياسة الدقة: قبل أي قيد تتغير؛ بعد القيود لا تتغير دقة الحفظ/التقريب للأنواع المستخدمة، ودقة العرض مسموحة', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const a = s.admin;
  const rows0 = ok(await a.get('/api/precision')).rows;
  const amountRow = rows0.find((r) => r.kind === 'amount' && r.currency === '');
  const withAmount = (patch) => rows0.map((r) => (r === amountRow ? { ...r, ...patch } : r));
  assert.equal((await a.put('/api/precision', { rows: withAmount({ commitScale: 6 }) })).status, 200, 'لا قيود بعد');
  await seedSal(s);   // قيود مرحّلة
  const rows1 = ok(await a.get('/api/precision')).rows;
  const amt1 = rows1.find((r) => r.kind === 'amount' && r.currency === '');
  const bad = await a.put('/api/precision', { rows: rows1.map((r) => (r === amt1 ? { ...r, commitScale: 4 } : r)) });
  assert.equal(E(bad), 'PRECISION_LOCKED'); assert.ok(bad.body.error.details.changes.some((c) => c.kind === 'amount'));
  assert.equal(E(await a.put('/api/precision', { rows: rows1.map((r) => (r === amt1 ? { ...r, rounding: amt1.rounding === 'HALF_UP' ? 'HALF_EVEN' : 'HALF_UP' } : r)) })), 'PRECISION_LOCKED');
  // دقة العرض مسموحة
  assert.equal((await a.put('/api/precision', { rows: rows1.map((r) => (r === amt1 ? { ...r, displayScale: amt1.displayScale === 2 ? 3 : 2 } : r)) })).status, 200);
});

test('مركز التكلفة المستخدم لا يُنقل إلى فرع آخر (يجوز جعله عامًا)، وغير المستخدم يُنقل', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin;
  // cc1 مستخدم في قيود (بيانات الاختبار)؛ ننشئ حركة مؤكدة عليه
  const typeId = s.app.db.prepare('SELECT id FROM cost_center_types ORDER BY id LIMIT 1').get().id;
  const cc = ok(await a.post('/api/cost-centers', { code: 'CC-HQ1', nameAr: 'مركز HQ', nameEn: 'HQ center', typeId, branchId: seed.hq.id }));
  const j = ok(await a.post('/api/journal', { branchId: seed.hq.id, entryDate: '2026-11-02', description: 'مصروف', lines: [{ accountId: seed.acc.rent.id, debit: '10', costCenterId: cc.id }, { accountId: seed.A.opening.id, credit: '10' }] }));
  ok(await a.post(`/api/journal/${j.id}/post`, {}));
  const bad = await a.put(`/api/cost-centers/${cc.id}`, { branchId: seed.alx.id });
  assert.equal(E(bad), 'COST_CENTER_BRANCH_LOCKED');
  assert.equal((await a.put(`/api/cost-centers/${cc.id}`, { branchId: null })).status, 200, 'جعله عامًا مسموح');
  const fresh = ok(await a.post('/api/cost-centers', { code: 'CC-NEW', nameAr: 'مركز جديد', nameEn: 'New center', typeId, branchId: seed.hq.id }));
  assert.equal((await a.put(`/api/cost-centers/${fresh.id}`, { branchId: seed.alx.id })).status, 200, 'غير المستخدم يُنقل');
});

test('حسابا GRNI وGDNI: بلا بنود يتغيران ويُدقَّقان؛ مع بنود مفتوحة أو رصيد لا يتغيران', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin;
  // بلا بنود مفتوحة ولا رصيد: التغيير مسموح ومسجل في التدقيق
  const g2 = await acc(s, seed, '2199', 'liab');
  ok(await a.put(`${PB}/settings`, { grniAccountId: g2.id }));
  assert.ok(s.app.db.prepare("SELECT 1 FROM audit_log WHERE action = 'ledger.control_setting_changed'").get());
  // استلام غير مفوتر ⇒ GRNI مفتوح ⇒ لا تغيير (ولا عودة للحساب السابق)
  await postReceipt(s, { supplierId: seed.S.local.id, warehouseId: seed.W.raw.id, receiptDate: '2026-11-03', directReason: 'توريد', lines: [{ lineKind: 'item', itemId: seed.I.sugar.id, qtyAccepted: '2', unitPrice: '10' }] });
  const bad = await a.put(`${PB}/settings`, { grniAccountId: seed.A.grni.id });
  assert.equal(E(bad), 'SETTING_LOCKED_OPEN_ITEMS'); assert.equal(bad.body.error.details.openValue, '20');
  assert.equal(ok(await a.get(`${PB}/settings`)).accounts.grniAccountId ?? ok(await a.get(`${PB}/settings`)).grniAccountId, g2.id);
  // GDNI: تسليم غير مفوتر ⇒ لا تغيير
  const d2 = await acc(s, seed, '1299');
  const o = await approvedOrder(s, seed, { orderDate: '2026-11-02', lines: [L(seed, { qty: '2' })] });
  const d = ok(await a.post(`${SB}/orders/${o.id}/delivery`, { warehouseId: seed.W.raw.id, deliveryDate: '2026-11-03' }));
  ok(await a.put(`${SB}/deliveries/${d.id}`, { lines: [{ orderLineId: o.lines[0].id, qty: '2' }] }));
  ok(await a.post(`${SB}/deliveries/${d.id}/post`, { idempotencyKey: key() }));
  assert.equal(E(await a.put(`${SB}/settings`, { gdniAccountId: d2.id })), 'SETTING_LOCKED_OPEN_ITEMS');
  const integ = s.app.services.ledger.integrity();
  assert.equal(integ.ok, true, JSON.stringify(integ.problems.slice(0, 5)));
});
