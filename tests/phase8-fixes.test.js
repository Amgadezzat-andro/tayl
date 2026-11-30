'use strict';
/* إصلاحات 0.7.0 الستة ضمن المرحلة 8 (0.9.0): كل إصلاح باختبار يثبت الحالة المبلّغ عنها والحالات المجاورة. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startReady, tmpDir } = require('./helpers');
const { ok } = require('./ledger-helpers');
const { seedFs } = require('./fs-helpers');
const { post } = require('./year-end-helpers');
const { seedInv, receipt } = require('./inv-helpers');
const { loadConfig } = require('../server/core/config');

const err = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);

// ── (1) الإعداد الأول: الاختبارات لا تعتمد على ساعة الجهاز، والساعة الثابتة لا تتسرب للتشغيل العادي ──
test('fix 1: test clock is fixed for test runs only; never from config.json; npm test uses the cross-platform launcher', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ fixedToday: '2020-01-01' }));
  const saved = { t: process.env.TAYL_TEST, d: process.env.TAYL_TEST_TODAY };
  try {
    delete process.env.TAYL_TEST;
    assert.equal(loadConfig({ dataDir: dir }).fixedToday, undefined);            // config.json لا يغيّر الساعة
    process.env.TAYL_TEST_TODAY = '2026-11-30';
    assert.equal(loadConfig({ dataDir: dir }).fixedToday, undefined);            // بدون TAYL_TEST لا أثر
    process.env.TAYL_TEST = '1';
    assert.equal(loadConfig({ dataDir: dir }).fixedToday, '2026-11-30');
    assert.throws(() => loadConfig({ dataDir: dir, fixedToday: '2026-13-45x' }), /fixedToday/);
  } finally {
    if (saved.t === undefined) delete process.env.TAYL_TEST; else process.env.TAYL_TEST = saved.t;
    if (saved.d === undefined) delete process.env.TAYL_TEST_TODAY; else process.env.TAYL_TEST_TODAY = saved.d;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.test, 'node scripts/run-tests.js');
  const bat = fs.readFileSync(path.join(__dirname, '..', 'INSTALL.bat'), 'utf8');
  assert.match(bat, /\r\n/); assert.match(bat, /run-tests\.js --log/); assert.match(bat, /if errorlevel 1/);
});

// ── (2) عقد القيمة الموحد للقوائم: المعرّف يُحل إلى عرضه، وضمن النطاق ──
test('fix 2: lookup by id resolves saved selections (also inactive), respects scope; numeric ids round-trip and leading-zero codes stay text', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedInv(s);
  const a = s.admin;
  const g = ok(await a.post('/api/inventory/groups', { code: '007', nameAr: 'مجموعة 007', nameEn: 'Group 007', defaultItemType: 'supplies' }));
  const it = ok(await a.post('/api/inventory/items', { code: '000123', nameAr: 'صنف', nameEn: 'Item', groupId: g.id, baseUnitId: seed.U.PCS }));
  assert.equal(it.code, '000123'); assert.equal(it.groupId, g.id);
  // حفظ ثم إعادة فتح ثم تعديل ثم إعادة حفظ: القيم كما هي
  const re = ok(await a.put(`/api/inventory/items/${it.id}`, { nameEn: 'Item 2' }));
  assert.equal(re.groupId, g.id); assert.equal(re.baseUnitId, seed.U.PCS);
  const r = ok(await a.get(`/api/inventory/groups/lookup?id=${g.id}`));
  assert.equal(r.items.length, 1); assert.equal(r.items[0].code, '007');
  ok(await a.post(`/api/inventory/items/${it.id}/status`, { active: false }));
  assert.equal(ok(await a.get(`/api/inventory/items/lookup?id=${it.id}`)).items[0].code, '000123');   // الموقوف يُعرض بقيمته المحفوظة
  assert.equal(ok(await a.get(`/api/inventory/items/lookup?id=${it.id}&usable=1`)).items.length, 1);
  assert.equal(ok(await a.get('/api/accounts/lookup?id=999999')).items.length, 0);
  // إعدادات حسابات المخزون والجرد بمجموعة: المعرّف الرقمي يُحفظ ويعود كما هو
  ok(await a.put('/api/inventory/settings', { adjustmentAccountId: seed.A.consumables.id }));
  assert.equal(ok(await a.get('/api/inventory/settings')).adjustmentAccount.id, seed.A.consumables.id);
  const c = ok(await a.post('/api/inventory/counts', { warehouseId: seed.W.raw.id, groupId: seed.G.food.id, countDate: '2026-02-04' }));
  assert.equal(ok(await a.get(`/api/inventory/counts/${c.id}`)).groupId, seed.G.food.id);
  // الواجهة: لا قراءة لخاصية .id من قيمة نموذج (المعرّف نفسه هو القيمة)
  for (const f of fs.readdirSync(path.join(__dirname, '..', 'public/js/views'))) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/views', f), 'utf8');
    assert.doesNotMatch(src, /\bv\.(groupId|itemId|accountId|unitId)\.id\b|v\[k\]\.id\b/, f);
  }
});

// ── (3) توزيع أنشطة التدفقات النقدية: العمليات غير النقدية خارج الأقسام ──
test('fix 3: cash flow — non-cash inventory opening vs capital does not distort activities; real investing and financing flows still shown', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedFs(s);
  const a = s.admin; const A = seed.acc;
  const types = Object.fromEntries(s.app.db.prepare('SELECT code, id FROM account_types').all().map((r) => [r.code, r.id]));
  const inv = ok(await a.post('/api/accounts', { code: '1401', nameAr: 'المخزون', nameEn: 'Inventory', parentId: seed.groups.assets.id, typeId: types.INVENTORY }));
  ok(await a.put('/api/inventory/settings', { inventoryAccountId: inv.id, issueAccountId: A.cogs.id }));
  const g = ok(await a.post('/api/inventory/groups', { code: 'G', nameAr: 'مجموعة', nameEn: 'Group', defaultItemType: 'raw_material' }));
  const kg = s.app.db.prepare("SELECT id FROM units WHERE code = 'KG'").get().id;
  const item = ok(await a.post('/api/inventory/items', { code: 'CF1', nameAr: 'صنف', nameEn: 'Item', groupId: g.id, baseUnitId: kg }));
  const w = ok(await a.post('/api/inventory/warehouses', { code: 'CFW', nameAr: 'مخزن', nameEn: 'Store', branchId: seed.hq.id, whType: 'general' }));
  // الحالة المبلغ عنها (2026): افتتاح مخزون 2000 مقابل رأس المال (غير نقدي) + إيراد نقدي 3000 + مصروف نقدي 1000
  const op = ok(await a.post('/api/inventory/documents', { docType: 'opening', warehouseId: w.id, docDate: '2026-01-02', counterAccountId: A.capital.id, lines: [{ itemId: item.id, qty: '100', unitCost: '20' }] }));
  ok(await a.post(`/api/inventory/documents/${op.id}/post`, {}));
  await post(s, seed, '2026-02-01', [{ accountId: A.cash.id, debit: '3000' }, { accountId: A.sales.id, credit: '3000' }]);
  await post(s, seed, '2026-02-02', [{ accountId: A.rent.id, debit: '1000', costCenterId: seed.cc1.id }, { accountId: A.cash.id, credit: '1000' }]);
  const cf = ok(await a.get('/api/financial-statements/cash-flow?from=2026-01-01&to=2026-06-30'));
  const sec = (k) => (cf.sections.find((x) => x.key === k) || { values: [{ value: '0' }] }).values[0].value;
  assert.equal(sec('operating'), '2000'); assert.equal(sec('investing'), '0'); assert.equal(sec('financing'), '0');
  assert.equal(cf.netChange.values[0].value, '2000'); assert.equal(cf.netIncome.values[0].value, '2000');
  assert.equal(cf.reconciliation.ok, true);
  const nc = Object.fromEntries(cf.nonCash.map((x) => [x.code, x.values[0].value]));
  assert.equal(nc['1401'], '-2000'); assert.equal(nc['3101'], '2000');
  // تدفقات استثمارية وتمويلية نقدية حقيقية لا تُخفى، وإهلاك غير نقدي يُعاد في التشغيل
  const accDep = ok(await a.post('/api/accounts', { code: '1302', nameAr: 'مجمع الإهلاك', nameEn: 'Accumulated depreciation', parentId: seed.groups.assets.id, typeId: types.ACCUM_DEPR }));
  const depExp = ok(await a.post('/api/accounts', { code: '6301', nameAr: 'إهلاك', nameEn: 'Depreciation', parentId: seed.groups.expenses.id, typeId: types.DEPR_EXP }));
  await post(s, seed, '2026-07-01', [{ accountId: A.fixed.id, debit: '500' }, { accountId: A.cash.id, credit: '500' }]);
  await post(s, seed, '2026-07-02', [{ accountId: A.cash.id, debit: '700' }, { accountId: A.loan.id, credit: '700' }]);
  await post(s, seed, '2026-07-03', [{ accountId: depExp.id, debit: '50', ...(s.app.db.prepare('SELECT cost_center_policy p FROM accounts WHERE id = ?').get(depExp.id).p === 'required' ? { costCenterId: seed.cc1.id } : {}) }, { accountId: accDep.id, credit: '50' }]);
  const cf2 = ok(await a.get('/api/financial-statements/cash-flow?from=2026-07-01&to=2026-07-31'));
  const sec2 = (k) => (cf2.sections.find((x) => x.key === k) || { values: [{ value: '0' }] }).values[0].value;
  assert.equal(sec2('investing'), '-500'); assert.equal(sec2('financing'), '700'); assert.equal(sec2('operating'), '0');
  assert.equal(cf2.netIncome.values[0].value, '-50');
  assert.equal(cf2.sections.find((x) => x.key === 'operating').nonCashAdjustment.values[0].value, '50');
  assert.equal(cf2.netChange.values[0].value, '200'); assert.equal(cf2.reconciliation.ok, true);
  const bs = ok(await a.get('/api/financial-statements/balance-sheet?asOf=2026-12-31'));
  assert.equal(bs.balanced, true);
});

// ── (5) تاريخ ترحيل فروق الجرد ──
test('fix 5: count adjustment date — defaults to the session date, later movements move it forward with a reason, change needs setting + permission, never before session/closed period', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedInv(s);
  const a = s.admin;
  await receipt(s, seed, { date: '2026-02-01', lines: [{ itemId: seed.I.sugar.id, qty: '100', unitCost: '5' }, { itemId: seed.I.bottle.id, qty: '50', unitCost: '1' }] });
  const run = async (countDate, qty, item = seed.I.sugar) => {
    const c = ok(await a.post('/api/inventory/counts', { warehouseId: seed.W.raw.id, countDate }));
    const line = c.lines.find((l) => l.itemId === item.id);
    ok(await a.post(`/api/inventory/counts/${c.id}/entries`, { lineId: line.id, qty }));
    for (const l of c.lines.filter((x) => x.id !== line.id)) ok(await a.post(`/api/inventory/counts/${c.id}/entries`, { lineId: l.id, qty: l.systemQty }));
    ok(await a.post(`/api/inventory/counts/${c.id}/submit`, {}));
    ok(await a.post(`/api/inventory/counts/${c.id}/approve`, {}));
    return c;
  };
  // الافتراضي: تاريخ الجلسة، في المستند والقيد وحركة المخزون
  const c1 = await run('2026-02-05', '98');
  const pv = ok(await a.get(`/api/inventory/counts/${c1.id}/post-preview`));
  assert.deepEqual([pv.countDate, pv.defaultDate, pv.reason, pv.canChangeDate], ['2026-02-05', '2026-02-05', 'COUNT_DATE', false]);
  const p1 = ok(await a.post(`/api/inventory/counts/${c1.id}/post`, {}));
  assert.equal(p1.postDate, '2026-02-05');
  const doc = s.app.db.prepare('SELECT doc_date, gl_number FROM inv_documents WHERE count_id = ?').get(c1.id);
  assert.equal(doc.doc_date, '2026-02-05');
  assert.equal(s.app.db.prepare('SELECT DISTINCT posting_date d FROM gl_entries WHERE doc_number = ?').get(doc.gl_number).d, '2026-02-05');
  assert.equal(s.app.db.prepare('SELECT DISTINCT move_date d FROM inv_moves m JOIN inv_documents x ON x.id = m.doc_id WHERE x.count_id = ?').get(c1.id).d, '2026-02-05');
  // حركة لاحقة على الصنف: الافتراضي تاريخ آخر حركة مع السبب
  const c2 = await run('2026-02-06', '95');
  await receipt(s, seed, { date: '2026-02-10', lines: [{ itemId: seed.I.sugar.id, qty: '1', unitCost: '5' }] });
  const pv2 = ok(await a.get(`/api/inventory/counts/${c2.id}/post-preview`));
  assert.deepEqual([pv2.defaultDate, pv2.reason], ['2026-02-10', 'LATER_MOVEMENTS']);
  // تغيير التاريخ: معطّل في الإعدادات ⇒ مرفوض، ثم بالإعداد دون صلاحية ⇒ 403، ثم قبل الجلسة/آخر حركة ⇒ مرفوض
  assert.equal(err(await a.post(`/api/inventory/counts/${c2.id}/post`, { date: '2026-02-12' })), 'COUNT_DATE_CHANGE_DISABLED');
  ok(await a.put('/api/inventory/settings', { countPostDateEditable: true }));
  const { makeUser } = require('./helpers');
  const poster = (await makeUser(s, { username: 'cntpost', permissions: ['inventory_counts.view', 'inventory_counts.post'], allBranches: true })).client;
  assert.equal((await poster.post(`/api/inventory/counts/${c2.id}/post`, { date: '2026-02-12' })).status, 403);
  assert.equal(err(await a.post(`/api/inventory/counts/${c2.id}/post`, { date: '2026-02-09' })), 'BACKDATED_MOVEMENT');
  const p2 = ok(await a.post(`/api/inventory/counts/${c2.id}/post`, { date: '2026-02-12' }));
  assert.equal(p2.postDate, '2026-02-12');
  const au = s.app.db.prepare("SELECT details FROM audit_log WHERE action = 'inventory.count_posted' ORDER BY id DESC LIMIT 1").get();
  assert.equal(JSON.parse(au.details).dateChanged, true);
  // فترة مقفلة: لا ترحيل ولا استخدام تاريخ التنفيذ بصمت
  const c3 = await run('2026-03-02', '30', seed.I.bottle);
  const mar = s.app.db.prepare("SELECT id FROM fiscal_periods WHERE start_date = '2026-03-01'").get().id;
  ok(await a.post(`/api/fiscal-periods/${mar}/close`, { reason: 'إقفال مارس' }));
  const pv3 = ok(await a.get(`/api/inventory/counts/${c3.id}/post-preview`));
  assert.equal(pv3.periodOpen, false);
  assert.notEqual((await a.post(`/api/inventory/counts/${c3.id}/post`, {})).status, 200);
  assert.equal(ok(await a.get(`/api/inventory/counts/${c3.id}`)).status, 'approved');
});
