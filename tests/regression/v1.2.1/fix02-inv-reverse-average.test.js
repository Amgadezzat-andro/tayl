'use strict';
/*
 * انحدار v1.2.1 — FIX-02 (P1): عكس إذن إضافة بعد تغيّر المتوسط المرجح كان يُخرج القيمة الأصلية للإذن فيترك كمية بقيمة صفر.
 * السيناريو: 10@1 ثم 10@3 ثم صرف 5 ثم عكس الإضافة الثانية ⇒ كان: 5 وحدات بقيمة 0.
 * المطلوب: كمية الخروج بالمتوسط الحالي (المتوسط المتبقي لا يتغير)، والفرق بين القيمة الأصلية وقيمة الخروج إلى حساب فروق المخزون،
 * ويبقى المقابل (المستلم غير المفوتر) مُعكوسًا بقيمته الأصلية؛ وحساب المخزون في الأستاذ = قيمة المجمعات.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { startReady } = require('../../helpers');
const { ok } = require('../../ledger-helpers');
const { seedInv, postNewDoc, receipt, issue, pool, glBalance } = require('../../inv-helpers');

const E = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);
const reverse = (s, id, date = '2026-02-20') => s.admin.post(`/api/inventory/documents/${id}/reverse`, { reason: 'تصحيح إذن الإضافة', date });
const poolSum = (s) => s.app.db.prepare('SELECT dec_sum(value) v FROM inv_pools').get().v || '0';
function sound(s, seed) {
  const v = s.app.services.inventory.documents.verify();
  assert.equal(v.ok, true, JSON.stringify(v.problems.slice(0, 3)));
  assert.equal(glBalance(s, seed.A.inventory.id), s.app.services.decimal.canonical(poolSum(s)), 'حساب المخزون = قيمة المجمعات');
  const integ = s.app.services.ledger.integrity();
  assert.equal(integ.ok, true, JSON.stringify(integ.problems.slice(0, 5)));
  for (const p of s.app.db.prepare('SELECT qty, value FROM inv_pools').all()) {
    assert.ok(!(p.qty !== '0' && p.value === '0'), `كمية بلا قيمة: ${JSON.stringify(p)}`);
  }
}
const S = (seed) => seed.I.sugar.id;

test('FIX-02 — عكس إضافة بلا حركات لاحقة: مرآة دقيقة (لا فروق)', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedInv(s);
  await receipt(s, seed, { date: '2026-02-01', lines: [{ itemId: S(seed), qty: '10', unitCost: '1' }] });
  const r2 = await receipt(s, seed, { date: '2026-02-02', lines: [{ itemId: S(seed), qty: '10', unitCost: '3' }] });
  ok(await reverse(s, r2.id));
  assert.deepEqual(pool(s, S(seed), seed.W.raw.id), { qty: '10', value: '10' });
  assert.equal(glBalance(s, seed.A.adjustment.id), '0');
  sound(s, seed);
});

test('FIX-02 — عكس إضافة بعد صرف: الخروج بالمتوسط والفرق لحساب الفروق، لا كمية بقيمة صفر', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedInv(s);
  await receipt(s, seed, { date: '2026-02-01', lines: [{ itemId: S(seed), qty: '10', unitCost: '1' }] });
  const r2 = await receipt(s, seed, { date: '2026-02-02', lines: [{ itemId: S(seed), qty: '10', unitCost: '3' }] });
  await issue(s, seed, { date: '2026-02-03', lines: [{ itemId: S(seed), qty: '5' }] });   // 5 × 2 = 10
  assert.deepEqual(pool(s, S(seed), seed.W.raw.id), { qty: '15', value: '30' });
  const rv = ok(await reverse(s, r2.id));
  assert.ok(rv.number);
  // المتبقي 5 بمتوسط 2 (لا يتغير المتوسط) — وليس 5 بقيمة 0
  assert.deepEqual(pool(s, S(seed), seed.W.raw.id), { qty: '5', value: '10' });
  // المقابل يُعكس بقيمته الأصلية (30) فيعود المستلم غير المفوتر لقيمة الإضافة الأولى، والفرق (10) دائن في حساب الفروق
  assert.equal(glBalance(s, seed.A.grni.id), '-10');
  assert.equal(glBalance(s, seed.A.adjustment.id), '-10');
  // سجل الحركة: المرآة الأصلية محفوظة (30) + زوج إعادة تقييم (خروج 20 بالمتوسط / دخول 30) ⇒ الصافي خروج 10 وحدات بقيمة 20
  const mv = s.app.db.prepare("SELECT m.direction, m.value, m.reverses_move_id r FROM inv_moves m JOIN inv_documents d ON d.id = m.doc_id WHERE d.reverses_id = ? ORDER BY m.id").all(r2.id);
  assert.deepEqual(mv.map((x) => [x.direction, x.value, x.r != null]), [['out', '20', false], ['in', '30', false], ['out', '30', true]]);
  sound(s, seed);
});

test('FIX-02 — عكس إضافة بعد إضافات أخرى، وبعد صرف مُعكوس (لا أثر صافٍ ⇒ مرآة دقيقة)', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedInv(s);
  await receipt(s, seed, { date: '2026-02-01', lines: [{ itemId: S(seed), qty: '10', unitCost: '1' }] });
  const r2 = await receipt(s, seed, { date: '2026-02-02', lines: [{ itemId: S(seed), qty: '10', unitCost: '3' }] });
  await receipt(s, seed, { date: '2026-02-03', lines: [{ itemId: S(seed), qty: '10', unitCost: '5' }] });
  ok(await reverse(s, r2.id));
  assert.deepEqual(pool(s, S(seed), seed.W.raw.id), { qty: '20', value: '60' });   // 90 × 10/30 = 30 = الأصل ⇒ لا فرق
  assert.equal(glBalance(s, seed.A.adjustment.id), '0');
  sound(s, seed);

  // صرف ثم عكسه ثم عكس الإضافة: الحركات اللاحقة ألغت بعضها ⇒ المرآة الدقيقة صحيحة
  const s2 = await startReady(); t.after(s2.stop);
  const seed2 = await seedInv(s2);
  await receipt(s2, seed2, { date: '2026-02-01', lines: [{ itemId: S(seed2), qty: '10', unitCost: '1' }] });
  const q2 = await receipt(s2, seed2, { date: '2026-02-02', lines: [{ itemId: S(seed2), qty: '10', unitCost: '3' }] });
  const is = await issue(s2, seed2, { date: '2026-02-03', lines: [{ itemId: S(seed2), qty: '5' }] });
  ok(await reverse(s2, is.id, '2026-02-04'));
  ok(await reverse(s2, q2.id, '2026-02-05'));
  assert.deepEqual(pool(s2, S(seed2), seed2.W.raw.id), { qty: '10', value: '10' });
  assert.equal(glBalance(s2, seed2.A.adjustment.id), '0');
  sound(s2, seed2);
});

test('FIX-02 — عكس إضافة بعد تحويل مخزني: المصدر بالمتوسط والوجهة لا تتأثر، والمخزون = الأستاذ', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedInv(s);
  await receipt(s, seed, { date: '2026-02-01', lines: [{ itemId: S(seed), qty: '10', unitCost: '1' }] });
  const r2 = await receipt(s, seed, { date: '2026-02-02', lines: [{ itemId: S(seed), qty: '10', unitCost: '3' }] });
  await postNewDoc(s, { docType: 'transfer', warehouseId: seed.W.raw.id, toWarehouseId: seed.W.fg.id, docDate: '2026-02-03', lines: [{ itemId: S(seed), qty: '5' }] });
  ok(await reverse(s, r2.id));
  assert.deepEqual(pool(s, S(seed), seed.W.raw.id), { qty: '5', value: '10' });
  assert.deepEqual(pool(s, S(seed), seed.W.fg.id), { qty: '5', value: '10' });
  assert.equal(glBalance(s, seed.A.adjustment.id), '-10');
  sound(s, seed);
  // لا يكفي الرصيد ⇒ الرفض كما كان
  const r3 = await receipt(s, seed, { date: '2026-02-21', lines: [{ itemId: S(seed), qty: '4', unitCost: '2' }] });
  await issue(s, seed, { date: '2026-02-22', lines: [{ itemId: S(seed), qty: '8' }] });
  assert.equal(E(await reverse(s, r3.id, '2026-02-23')), 'INSUFFICIENT_STOCK');
});
