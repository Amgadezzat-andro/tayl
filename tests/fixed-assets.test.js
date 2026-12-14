'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');
const { startReady, makeUser, client, ADMIN } = require('./helpers');
const { ok } = require('./ledger-helpers');
const { approvedOrder, B: PB } = require('./pur-helpers');
const { post: trsPost, C } = require('./trs-helpers');
const { seedFa, newAsset, postDoc, acquired, runDep, key, F } = require('./fa-helpers');

const err = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);
const field = (r, f) => r.body && r.body.error && r.body.error.details && r.body.error.details.fields && r.body.error.details.fields[f];
const count = (s, t, where = '1 = 1', ...p) => s.app.db.prepare(`SELECT count(*) c FROM ${t} WHERE ${where}`).get(...p).c;
const integrity = (s) => { const r = s.app.services.ledger.integrity(); assert.equal(r.ok, true, JSON.stringify(r.problems.slice(0, 5))); };
const gl = (s, accountId, branchId) => {
  const r = s.app.db.prepare(`SELECT dec_sum(debit) d, dec_sum(credit) c FROM gl_entries WHERE account_id = ? AND source_type <> 'carry_forward'${branchId ? ' AND branch_id = ?' : ''}`).get(accountId, ...(branchId ? [branchId] : []));
  return s.app.services.decimal.canonical(s.app.services.decimal.sub(r.d || '0', r.c || '0'));
};
const reconOk = async (s) => { const r = ok(await s.admin.get(`${F}/reports/gl-reconciliation`)); assert.equal(r.ok, true, JSON.stringify(r.rows.filter((x) => x.ok !== '✓'))); return r; };
async function boot(t) { const s = await startReady(); t.after(s.stop); return { s, seed: await seedFa(s) }; }
async function runWorkers(argsList) {
  const kids = argsList.map((args) => fork(path.join(__dirname, 'workers', 'http-worker.js'), args.map(String), { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }));
  await Promise.all(kids.map((k) => new Promise((res, rej) => { k.once('message', res); k.once('error', rej); })));
  const results = kids.map((k) => new Promise((res, rej) => { let got = null; k.on('message', (m) => { got = m; }); k.once('exit', (code) => (code === 0 && got ? res(got) : rej(new Error(`worker exited ${code}`)))); }));
  for (const k of kids) k.send('go');
  return Promise.all(results);
}

// ── 1–3: الدليل والتصنيفات ──
test('1-3 asset register: create, unique code, category defaults and account links, no future dates, locked fields after movements, no delete with movements', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  const x = await newAsset(s, seed, { code: 'm-001', nameAr: 'مكبس', nameEn: 'Press', serialNo: 'SN-1', manufacturer: 'ACME', model: 'P1', custodian: 'أحمد', departmentId: seed.L.admin.id });
  assert.equal(x.code, 'M-001'); assert.equal(x.status, 'under_construction'); assert.equal(x.accountingStatus, 'not_capitalized');
  assert.equal(x.assetAccountId, seed.FA.machinery.id); assert.equal(x.accumAccountId, seed.FA.machAccum.id); assert.equal(x.expenseAccountId, seed.FA.depExpense.id);
  assert.equal(x.method, 'straight_line'); assert.equal(x.usefulLifeMonths, 60); assert.equal(x.cost, '0');
  // 2) لا تكرار للكود
  assert.equal(field(await a.post(`${F}/assets`, { code: 'M-001', nameAr: 'x', nameEn: 'x', categoryId: seed.CAT.mach.id, branchId: seed.hq.id }), 'code'), 'DUPLICATE');
  assert.throws(() => s.app.db.prepare("INSERT INTO fa_assets (code, name_ar, name_en, category_id, branch_id, asset_account_id, created_by) VALUES ('M-001', 'x', 'x', ?, ?, ?, 1)").run(seed.CAT.mach.id, seed.hq.id, seed.FA.machinery.id), /UNIQUE/);
  assert.equal(field(await a.post(`${F}/assets`, { code: 'M-002', nameAr: 'x', nameEn: 'x', categoryId: seed.CAT.mach.id, branchId: seed.hq.id, purchaseDate: '2027-01-01' }), 'purchaseDate'), 'FUTURE_DATE');
  // التصنيف: الحسابات من الشجرة القائمة وفئاتها؛ الأرض بلا إهلاك
  assert.equal(field(await a.post(`${F}/categories`, { code: 'BAD', nameAr: 'x', nameEn: 'x', method: 'straight_line', usefulLifeMonths: 12, assetAccountId: seed.FA.depExpense.id, accumAccountId: seed.FA.machAccum.id, expenseAccountId: seed.FA.depExpense.id }), 'assetAccountId'), 'ACCOUNT_CLASS');
  assert.equal(field(await a.post(`${F}/categories`, { code: 'BAD2', nameAr: 'x', nameEn: 'x', method: 'straight_line', assetAccountId: seed.FA.machinery.id }), 'usefulLifeMonths'), 'REQUIRED');
  const land = await newAsset(s, seed, { code: 'L-1', categoryId: seed.CAT.land.id });
  assert.equal(land.method, 'none');
  // 3) بعد الحركات: التصنيف/الحسابات/الفرع ثابتة، والموقع والمسؤول بمستند نقل؛ التقدير بمستند تغيير بعد بدء الإهلاك
  await postDoc(s, 'acquisitions', { assetId: x.id, docDate: '2026-01-01', readyDate: '2026-01-01', amount: '12000', counterAccountId: seed.A.opening.id });
  assert.equal(field(await a.put(`${F}/assets/${x.id}`, { categoryId: seed.CAT.comp.id }), 'categoryId'), 'LOCKED_AFTER_MOVEMENTS');
  assert.equal(field(await a.put(`${F}/assets/${x.id}`, { branchId: seed.alx.id }), 'branchId'), 'USE_TRANSFER');
  assert.equal(field(await a.put(`${F}/assets/${x.id}`, { custodian: 'آخر' }), 'custodian'), 'USE_TRANSFER');
  ok(await a.put(`${F}/assets/${x.id}`, { nameEn: 'Hydraulic press', notes: 'ملاحظة' }));
  assert.throws(() => s.app.db.prepare('DELETE FROM fa_assets WHERE id = ?').run(x.id), /movements/);
  assert.throws(() => s.app.db.prepare('UPDATE fa_assets SET asset_account_id = ? WHERE id = ?').run(seed.FA.vehicles.id, x.id), /fixed/);
  assert.throws(() => s.app.db.prepare("UPDATE fa_txns SET cost = '1' WHERE asset_id = ?").run(x.id), /immutable/);
  ok(await runDep(s, '2026-01'));
  assert.equal(err(await a.put(`${F}/assets/${x.id}`, { usefulLifeMonths: 84 })), 'USE_ESTIMATE_CHANGE');
  assert.throws(() => s.app.db.prepare('UPDATE fa_estimates SET useful_life_months = 84 WHERE asset_id = ?').run(x.id), /estimate change/);
  // إلغاء قبل الرسملة فقط
  const y = await newAsset(s, seed, { code: 'M-003' });
  assert.equal(field(await a.post(`${F}/assets/${y.id}/status`, { status: 'cancelled' }), 'reason'), 'REQUIRED');
  assert.equal(ok(await a.post(`${F}/assets/${y.id}/status`, { status: 'cancelled', reason: 'سُجل بالخطأ' })).status, 'cancelled');
  assert.equal(err(await a.post(`${F}/assets/${x.id}/status`, { status: 'cancelled', reason: 'محاولة' })), 'ASSET_HAS_MOVEMENTS');
  assert.equal(count(s, 'audit_log', "action LIKE 'fa_asset.%'") >= 5, true);
  integrity(s);
});

// ── 4–5: الاقتناء والرسملة (مباشر، من المشتريات، من مشروع تحت التنفيذ) ──
test('4-5 capitalization: direct acquisition, from a posted purchase invoice line without a new entry, CIP project costs → capitalization to several assets; no double capitalization', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  // مباشر بعملة أجنبية: السعر محفوظ والأصل بالأساسية
  const x = await newAsset(s, seed, { code: 'V-1', categoryId: seed.CAT.veh.id });
  const d = await postDoc(s, 'acquisitions', { assetId: x.id, docDate: '2026-11-02', readyDate: '2026-11-02', currencyId: seed.usd.id, amount: '200', counterAccountId: seed.A.opening.id });
  assert.equal(d.rate, '50'); assert.equal(d.baseAmount, '10000'); assert.match(d.number, /^FAD/);
  assert.equal(gl(s, seed.FA.vehicles.id), '10000');
  const xa = ok(await a.get(`${F}/assets/${x.id}`));
  assert.equal(xa.status, 'ready'); assert.equal(xa.cost, '10000'); assert.equal(xa.depStartDate, '2026-11-02');
  // لا اقتناء ثانٍ
  assert.equal(err(await a.post(`${F}/acquisitions`, { assetId: x.id, docDate: '2026-11-03', readyDate: '2026-11-03', amount: '5', counterAccountId: seed.A.opening.id })), 'ALREADY_CAPITALIZED');
  // لا حساب خزينة كمقابل (الحركة النقدية بسند خزينة)
  const y0 = await newAsset(s, seed, { code: 'M-T' });
  assert.equal(field(await a.post(`${F}/acquisitions`, { assetId: y0.id, docDate: '2026-11-03', readyDate: '2026-11-03', amount: '5', counterAccountId: seed.X.bankEgp.id }), 'counterAccountId'), 'USE_TREASURY_VOUCHER');
  // من فاتورة مشتريات: سطر خدمة على حساب الأصل ⇒ بلا قيد أصول جديد، والسطر لا يُستخدم مرتين
  const iv = ok(await a.post(`${PB}/invoices`, { kind: 'invoice', supplierId: seed.S.local.id, branchId: seed.hq.id, supplierInvoiceNo: 'FA-INV-1', invoiceDate: '2026-11-05', directReason: 'شراء أصل',
    lines: [{ lineKind: 'service', description: 'ماكينة تعبئة', qty: '1', unitPrice: '24000', accountId: seed.FA.machinery.id }] }));
  const inv = ok(await a.post(`${PB}/invoices/${iv.id}/post`, { idempotencyKey: key() })).document;
  const lines = ok(await a.get(`${F}/ref/purchase-lines`)).items;
  const line = lines.find((l) => l.invoiceId === inv.id);
  assert.ok(line); assert.equal(line.baseAmount, '24000');
  const y = await newAsset(s, seed, { code: 'M-P' });
  const faJ = count(s, 'fa_journals');
  assert.equal(err(await (async () => { const dd = ok(await a.post(`${F}/acquisitions`, { assetId: y.id, docDate: '2026-11-06', readyDate: '2026-11-06', purInvoiceLineId: line.id })); return a.post(`${F}/acquisitions/${dd.id}/post`, {}); })()), 'DATE_MUST_EQUAL_INVOICE');
  const dp = s.app.db.prepare("SELECT id FROM fa_documents WHERE asset_id = ? AND status = 'draft'").get(y.id).id;
  ok(await a.put(`${F}/acquisitions/${dp}`, { docDate: '2026-11-05' }));
  const pd = ok(await a.post(`${F}/acquisitions/${dp}/post`, { idempotencyKey: key() })).document;
  assert.equal(pd.status, 'posted'); assert.equal(pd.glNumber, null); assert.equal(pd.details.purchasingEntry, inv.glNumber);
  assert.equal(count(s, 'fa_journals'), faJ);
  assert.equal(gl(s, seed.FA.machinery.id), '24000');   // مرة واحدة (من المشتريات)
  assert.equal(ok(await a.get(`${F}/assets/${y.id}`)).cost, '24000');
  const y2 = await newAsset(s, seed, { code: 'M-P2' });
  assert.equal(field(await a.post(`${F}/acquisitions`, { assetId: y2.id, docDate: '2026-11-05', readyDate: '2026-11-05', purInvoiceLineId: line.id }), 'purInvoiceLineId'), 'LINE_ALREADY_USED');
  // مشروع تحت التنفيذ: تكلفة يدوية + سطر فاتورة على حساب تحت التنفيذ ⇒ رسملة لأصلين
  const pr = ok(await a.post(`${F}/projects`, { code: 'PRJ-1', nameAr: 'خط إنتاج', nameEn: 'Production line', branchId: seed.hq.id, startDate: '2026-09-01' }));
  assert.equal(pr.cipAccountId, seed.FA.cip.id);
  await postDoc(s, 'project-costs', { projectId: pr.id, docDate: '2026-09-10', amount: '30000', counterAccountId: seed.A.opening.id, reason: 'أعمال مدنية' });
  const iv2 = ok(await a.post(`${PB}/invoices`, { kind: 'invoice', supplierId: seed.S.local.id, branchId: seed.hq.id, supplierInvoiceNo: 'FA-INV-2', invoiceDate: '2026-10-01', directReason: 'معدات المشروع',
    lines: [{ lineKind: 'service', description: 'معدات', qty: '1', unitPrice: '18000', accountId: seed.FA.cip.id }] }));
  const inv2 = ok(await a.post(`${PB}/invoices/${iv2.id}/post`, { idempotencyKey: key() })).document;
  const l2 = ok(await a.get(`${F}/ref/purchase-lines`)).items.find((l) => l.invoiceId === inv2.id);
  await postDoc(s, 'project-costs', { projectId: pr.id, docDate: '2026-10-01', purInvoiceLineId: l2.id });
  let p = ok(await a.get(`${F}/projects/${pr.id}`));
  assert.equal(p.balance, '48000'); assert.equal(gl(s, seed.FA.cip.id), '48000');
  const u1 = await newAsset(s, seed, { code: 'LINE-A', projectId: pr.id }); const u2 = await newAsset(s, seed, { code: 'LINE-B', projectId: pr.id });
  assert.equal(err(await (async () => { const c = ok(await a.post(`${F}/capitalizations`, { projectId: pr.id, docDate: '2026-11-10', readyDate: '2026-11-10', lines: [{ assetId: u1.id, amount: '40000' }, { assetId: u2.id, amount: '9000' }] }));
    return a.post(`${F}/capitalizations/${c.id}/post`, {}); })()), 'CAPITALIZATION_EXCEEDS_BALANCE');
  const capD = s.app.db.prepare("SELECT id FROM fa_documents WHERE kind = 'capitalization' AND status = 'draft'").get().id;
  ok(await a.put(`${F}/capitalizations/${capD}`, { lines: [{ assetId: u1.id, amount: '40000' }, { assetId: u2.id, amount: '8000' }] }));
  const cap = ok(await a.post(`${F}/capitalizations/${capD}/post`, { idempotencyKey: key() })).document;
  assert.equal(cap.status, 'posted');
  p = ok(await a.get(`${F}/projects/${pr.id}`));
  assert.equal(p.balance, '0'); assert.equal(p.status, 'capitalized'); assert.equal(gl(s, seed.FA.cip.id), '0'); assert.equal(gl(s, seed.FA.machinery.id), '72000');
  assert.equal(ok(await a.get(`${F}/assets/${u1.id}`)).status, 'ready');
  // لا رسملة مكررة: المشروع مرسمل، والقاعدة ترفض تجاوز الرصيد
  assert.equal(err(await a.post(`${F}/capitalizations`, { projectId: pr.id, docDate: '2026-11-11', readyDate: '2026-11-11', lines: [{ assetId: u1.id, amount: '1' }] })), 'PROJECT_CLOSED');
  assert.throws(() => s.app.db.prepare("INSERT INTO fa_project_txns (project_id, txn_date, kind, amount, doc_id, gl_source_type, gl_source_id, gl_number) SELECT project_id, txn_date, 'capitalization', '-1', doc_id, gl_source_type, gl_source_id, gl_number FROM fa_project_txns WHERE kind = 'capitalization' LIMIT 1").run(), /exceeds the project balance/);
  // عكس الرسملة يعيد المشروع والأصول تحت الإنشاء
  ok(await a.post(`${F}/capitalizations/${capD}/reverse`, { reason: 'توزيع خاطئ' }));
  assert.equal(ok(await a.get(`${F}/projects/${pr.id}`)).balance, '48000'); assert.equal(ok(await a.get(`${F}/assets/${u1.id}`)).status, 'under_construction');
  assert.equal(gl(s, seed.FA.cip.id), '48000');
  await reconOk(s); integrity(s);
});

// ── 6–12: محرك الإهلاك ──
test('6-12 depreciation engine: straight line, reducing balance, salvage floor, start date and partial month, land not depreciated, preview = post, no double depreciation, stops at disposal', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  const m = await acquired(s, seed, { code: 'SL', cost: '12000', date: '2026-01-01' });                                   // 60 شهرًا ⇒ 200/شهر
  const v = await acquired(s, seed, { code: 'RB', cost: '10000', date: '2026-01-01', category: 'veh' });                  // 40% سنويًا
  const c = await acquired(s, seed, { code: 'PC', cost: '3600', date: '2026-01-16', category: 'comp' });                  // 36 شهرًا، تخريد 10%، منتصف الشهر
  const l = await acquired(s, seed, { code: 'LAND', cost: '500000', date: '2026-01-01', category: 'land' });
  assert.equal(ok(await a.get(`${F}/assets/${c.id}`)).salvage, '360');
  // المعاينة لا تكتب ونتيجتها = الترحيل
  const pv = ok(await a.post(`${F}/depreciation/preview`, { period: '2026-01' }));
  assert.equal(count(s, 'fa_dep_lines'), 0);
  const ln = (id) => pv.lines.find((x) => x.assetId === id);
  assert.equal(ln(m.id).amount, '200');                                    // 6) (12000 − 0) ÷ 60
  assert.equal(ln(v.id).amount, '333.33333333');                           // 7) 10000 × 40% ÷ 12
  assert.equal(ln(c.id).amount, '46.4516129');                             // 10) (3600 − 360) ÷ 36 × 16/31 (يومي نسبي من تاريخ الجاهزية)
  assert.equal(ln(c.id).from, '2026-01-16');                               // 9) البداية من تاريخ الجاهزية
  assert.equal(ln(l.id), undefined);                                       // الأرض لا تُهلك
  const r1 = ok(await runDep(s, '2026-01'));
  assert.equal(r1.total, pv.total); assert.equal(r1.assets, 3);
  // 12) لا تكرار: نفس الفترة ⇒ لا شيء؛ والقاعدة ترفض التداخل
  assert.equal(err(await runDep(s, '2026-01')), 'NOTHING_TO_DEPRECIATE');
  assert.throws(() => s.app.db.prepare("INSERT INTO fa_dep_lines (run_id, asset_id, branch_id, from_date, to_date, amount, basis) VALUES (?, ?, ?, '2026-01-20', '2026-01-31', '0', '{}')").run(r1.id, m.id, seed.hq.id), /overlaps/);
  // الأشهر الفائتة تُستدرك في سطر واحد (فبراير+مارس)
  const r3 = ok(await runDep(s, '2026-03'));
  const sl = r3.document.lines.find((x) => x.assetId === m.id);
  assert.equal(sl.from, '2026-02-01'); assert.equal(sl.amount, '400');
  // 8) القيمة التخريدية حد أدنى: الأجهزة لا تنزل عن 360 حتى نهاية عمرها
  const pc = s.app.services.fixedAssets;
  assert.equal(ok(await a.get(`${F}/assets/${c.id}`)).accountingStatus, 'depreciating');
  const sched = ok(await a.get(`${F}/assets/${c.id}/schedule`)).rows;
  const proj = sched.filter((x) => x.kind === 'projected');
  assert.equal(proj[proj.length - 1].nbvAfter, '360');
  assert.equal(proj[proj.length - 1].to, '2029-01-15');                    // نهاية العمر 36 شهرًا من 16 يناير
  // المتناقص لا يتجاوز التخريدية ويُكمل في نهاية العمر
  const vs = ok(await a.get(`${F}/assets/${v.id}/schedule`)).rows.filter((x) => x.kind === 'projected');
  assert.equal(vs[vs.length - 1].nbvAfter, '0'); assert.equal(vs[vs.length - 1].to, '2029-12-31');
  // 11) الاستبعاد يوقف الإهلاك (والإهلاك المستحق حتى تاريخه يُرحَّل معه)
  await postDoc(s, 'disposals', { assetId: m.id, docDate: '2026-04-15', disposalReason: 'scrap' });
  const md = ok(await a.get(`${F}/assets/${m.id}`));
  assert.equal(md.status, 'disposed'); assert.equal(md.cost, '0'); assert.equal(md.depreciatedTo, '2026-04-15');
  const r4 = ok(await runDep(s, '2026-04'));
  assert.ok(!r4.document.lines.some((x) => x.assetId === m.id));
  void pc;
  await reconOk(s); integrity(s);
});

test('9 depreciation conventions: full month and next month start, idle suspension extends life', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  ok(await a.put(`${F}/settings`, { convention: 'full_month' }));
  const x = await acquired(s, seed, { code: 'FM', cost: '6000', date: '2026-03-20' });   // يبدأ أول مارس
  assert.equal(x.depStartDate, '2026-03-01');
  ok(await runDep(s, '2026-03'));
  assert.equal(ok(await a.get(`${F}/assets/${x.id}`)).accum, '100');
  assert.equal(err(await a.put(`${F}/settings`, { convention: 'next_month' })), 'POLICY_LOCKED');
  // الإيقاف: المتوقف لا يُهلك ويمتد العمر
  ok(await a.put(`${F}/settings`, { idlePolicy: 'suspend' }));
  ok(await a.post(`${F}/assets/${x.id}/status`, { status: 'idle', reason: 'توقف خط الإنتاج' }));
  const r = ok(await runDep(s, '2026-05'));
  const line = r.document.lines.find((l) => l.assetId === x.id);
  assert.equal(line.amount, '0'); assert.equal(line.suspended, true);
  ok(await a.post(`${F}/assets/${x.id}/status`, { status: 'active' }));
  ok(await runDep(s, '2026-06'));
  const after = ok(await a.get(`${F}/assets/${x.id}`));
  assert.equal(after.accum, '200');                                      // مارس + يونيو فقط
  const eol = after.schedule.filter((z) => z.kind === 'projected').pop().to;
  assert.equal(eol, '2031-04-30');                                        // 60 شهرًا + شهرا الإيقاف (أبريل–مايو)
  integrity(s);
});

// ── 13–15: الترحيل والعكس وتغيير التقدير ──
test('13-15 posting depreciation by branch and cost center, reversal by mirror entries (latest first, open period only), prospective useful life change', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  const x = await acquired(s, seed, { code: 'HQ-1', cost: '12000', date: '2026-01-01' });
  const y = await acquired(s, seed, { code: 'ALX-1', cost: '6000', date: '2026-01-01', branch: seed.alx, extra: { costCenterId: seed.cc2.id } });
  const r = ok(await runDep(s, '2026-03'));
  assert.equal(r.total, '900'); assert.equal(r.journals.length, 2);         // قيد لكل فرع
  assert.equal(gl(s, seed.FA.depExpense.id, seed.hq.id), '600'); assert.equal(gl(s, seed.FA.depExpense.id, seed.alx.id), '300');
  assert.equal(gl(s, seed.FA.machAccum.id), '-900');
  const cc = s.app.db.prepare('SELECT cost_center_id cc, dec_sum(debit) d FROM gl_entries WHERE account_id = ? GROUP BY 1').all(seed.FA.depExpense.id);
  assert.deepEqual(cc.map((z) => [z.cc, z.d]).sort(), [[seed.cc1.id, '600'], [seed.cc2.id, '300']]);
  const jr = ok(await a.get(`/api/ledger/journal?from=2026-03-31&to=2026-03-31`));
  assert.ok(jr.items.some((e) => e.sourceType === 'fixed_assets' && e.reference === r.number && e.entryType === 'fixed_assets_depreciation'));
  // لا تعديل ولا حذف للدفعة المرحّلة
  assert.throws(() => s.app.db.prepare("UPDATE fa_dep_runs SET total = '1' WHERE id = ?").run(r.id), /immutable/);
  assert.throws(() => s.app.db.prepare('DELETE FROM fa_dep_runs WHERE id = ?').run(r.id));
  // 14) العكس: الأحدث أولًا
  const r2 = ok(await runDep(s, '2026-04'));
  assert.equal(err(await a.post(`${F}/depreciation/runs/${r.id}/reverse`, { reason: 'تجربة' })), 'LATER_ACTIVITY');
  const rv = ok(await a.post(`${F}/depreciation/runs/${r2.id}/reverse`, { reason: 'خطأ في الفترة', idempotencyKey: key() }));
  assert.equal(rv.document.status, 'reversed'); assert.ok(rv.document.lines.every((l) => !l.active));
  assert.equal(gl(s, seed.FA.machAccum.id), '-900');
  const again = ok(await runDep(s, '2026-04'));
  assert.equal(again.total, '300');
  // فترة مقفلة ⇒ لا عكس
  const mar = s.app.db.prepare("SELECT id FROM fiscal_periods WHERE start_date = '2026-03-01'").get().id;
  ok(await a.post(`/api/fiscal-periods/${mar}/close`, { reason: 'إقفال مارس' }));
  ok(await a.post(`${F}/depreciation/runs/${again.id}/reverse`, { reason: 'تمهيد' }));
  assert.match(err(await a.post(`${F}/depreciation/runs/${r.id}/reverse`, { reason: 'في فترة مقفلة' })), /PERIOD/);
  ok(await a.post(`/api/fiscal-periods/${mar}/reopen`, { reason: 'إعادة فتح مارس', confirm: true }));
  // 15) تغيير العمر: للمستقبل فقط؛ الإهلاك التاريخي لا يُعاد
  const ec = await postDoc(s, 'estimate-changes', { assetId: x.id, docDate: '2026-04-01', newLifeMonths: 84, reason: 'تقرير فني بعمر أطول' });
  assert.equal(ec.details.effectiveDate, '2026-04-01');
  const pv = ok(await a.post(`${F}/depreciation/preview`, { period: '2026-04' }));
  // القيمة الدفترية 11400 ÷ الأشهر المتبقية (84 − 3 = 81)
  assert.equal(pv.lines.find((l) => l.assetId === x.id).amount, '140.74074074');
  assert.equal(s.app.db.prepare('SELECT amount FROM fa_dep_lines WHERE asset_id = ? AND run_id = ?').get(x.id, r.id).amount, '600');
  assert.equal(err(await a.post(`${F}/estimate-changes/${ec.id}/reverse`, { reason: 'x x x' })), 'NOT_FOUND');   // لا مسار عكس لتغيير التقدير
  await reconOk(s); integrity(s);
});

// ── 16–18: التحسينات وانخفاض القيمة وعكسه ──
test('16-18 improvements (capital vs maintenance, life extension), impairment and its reversal capped by the no-impairment book value', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  const x = await acquired(s, seed, { code: 'IMP', cost: '12000', date: '2026-01-01' });
  ok(await runDep(s, '2026-06'));                                                       // 6 أشهر ⇒ 1200
  // 16) تحسين رأسمالي في 1 يوليو + تمديد العمر 12 شهرًا ⇒ للمستقبل
  const im = await postDoc(s, 'improvements', { assetId: x.id, docDate: '2026-07-01', capitalize: true, improvementType: 'capacity_increase', amount: '2160', counterAccountId: seed.A.opening.id, lifeExtensionMonths: 12, reason: 'رفع الطاقة' });
  assert.equal(im.status, 'posted');
  let st = ok(await a.get(`${F}/assets/${x.id}`));
  assert.equal(st.cost, '14160'); assert.equal(st.usefulLifeMonths, 72);
  // صيانة تشغيلية: مصروف لا يمس الأصل
  await postDoc(s, 'improvements', { assetId: x.id, docDate: '2026-07-02', capitalize: false, improvementType: 'maintenance', amount: '500', counterAccountId: seed.A.opening.id, expenseAccountId: seed.FA.maintenance.id });
  assert.equal(ok(await a.get(`${F}/assets/${x.id}`)).cost, '14160'); assert.equal(gl(s, seed.FA.maintenance.id), '500');
  // الأشهر التالية: (14160 − 1200) ÷ (72 − 6) = 196.36363636
  const pv = ok(await a.post(`${F}/depreciation/preview`, { period: '2026-07' }));
  assert.equal(pv.lines[0].amount, '196.36363636');
  ok(await runDep(s, '2026-08'));                                                        // يوليو + أغسطس
  st = ok(await a.get(`${F}/assets/${x.id}`));
  assert.equal(st.accum, '1592.72727273');                                           // 1200 + 12960 × 2 ÷ 66
  // 17) انخفاض القيمة: الدفترية 12567.27272727 ⇒ القابلة للاسترداد 10000 ⇒ خسارة 2567.27272727
  const ip = await postDoc(s, 'impairments', { assetId: x.id, docDate: '2026-09-01', recoverableAmount: '10000', reason: 'تراجع الطلب على المنتج', supportingDocs: 'تقرير تقييم 9/2026' });
  assert.equal(ip.details.amount, '2567.27272727'); assert.equal(gl(s, seed.FA.impLoss.id), '2567.27272727'); assert.equal(gl(s, seed.FA.accumImp.id), '-2567.27272727');
  assert.equal(err(await a.post(`${F}/impairments`, { assetId: x.id, docDate: '2026-09-02', recoverableAmount: '10000' }).then(async (r) => (r.status === 200 ? a.post(`${F}/impairments/${r.body.id}/post`, {}) : r))), 'VALIDATION');
  st = ok(await a.get(`${F}/assets/${x.id}`));
  assert.equal(st.nbv, '10000');
  ok(await runDep(s, '2026-10'));                                                       // إهلاك أقل بعد الانخفاض (سبتمبر+أكتوبر)
  st = ok(await a.get(`${F}/assets/${x.id}`));
  // 18) العكس: لا يتجاوز الانخفاض القائم ولا القيمة الدفترية لو لم يحدث انخفاض
  const hypo = s.app.services.fixedAssets.common.state(x.id);
  const hypoNbv = s.app.services.decimal.canonical(s.app.services.decimal.sub(hypo.cost, hypo.hypoAccum));
  const rv = await postDoc(s, 'impairment-reversals', { assetId: x.id, docDate: '2026-11-01', recoverableAmount: '99999', reason: 'تعافي السوق' });
  assert.equal(rv.details.amount, rv.details.cap);
  const after = ok(await a.get(`${F}/assets/${x.id}`));
  assert.equal(after.nbv, hypoNbv);                                                     // لا يتجاوز الدفترية لو لم يحدث انخفاض
  assert.ok(s.app.services.decimal.gt(after.impairment, '0'));                           // جزء من الانخفاض لم يُعكس (استُهلك بالإهلاك الأقل)
  assert.equal(err(await (async () => { const d = ok(await a.post(`${F}/impairment-reversals`, { assetId: x.id, docDate: '2026-11-02', recoverableAmount: '99999', reason: 'مرة أخرى' })); return a.post(`${F}/impairment-reversals/${d.id}/post`, {}); })()), 'NOTHING_TO_REVERSE');
  await reconOk(s); integrity(s);
});

// ── 19: النقل ──
test('19 transfers: location/custodian without entries, other branch through inter-branch entries in both branches, cost center change books prior depreciation on the old center; no overlap', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  const x = await acquired(s, seed, { code: 'TR-1', cost: '12000', date: '2026-01-01' });
  ok(await runDep(s, '2026-06'));
  // تشغيلي
  const t1 = ok(await a.post(`${F}/transfers`, { assetId: x.id, transferDate: '2026-07-05', toLocationId: seed.L.office.id, toCustodian: 'سارة', reason: 'نقل للمكتب' }));
  assert.equal(err(await a.post(`${F}/transfers`, { assetId: x.id, transferDate: '2026-07-06', toCustodian: 'آخر', reason: 'نقل آخر' })), 'OPEN_TRANSFER');
  const p1 = ok(await a.post(`${F}/transfers/${t1.id}/post`, { idempotencyKey: key() }));
  assert.deepEqual(p1.glNumbers, []);
  let st = ok(await a.get(`${F}/assets/${x.id}`));
  assert.equal(st.locationId, seed.L.office.id); assert.equal(st.custodian, 'سارة');
  // مركز تكلفة آخر: الإهلاك حتى يوم قبل النقل على المركز القديم
  const t2 = ok(await a.post(`${F}/transfers`, { assetId: x.id, transferDate: '2026-07-16', toCostCenterId: seed.cc2.id, reason: 'تغيير الإدارة المستفيدة' }));
  ok(await a.post(`${F}/transfers/${t2.id}/post`, {}));
  const cc1 = s.app.db.prepare('SELECT dec_sum(debit) d FROM gl_entries WHERE account_id = ? AND cost_center_id = ?').get(seed.FA.depExpense.id, seed.cc1.id).d;
  assert.equal(cc1, '1296.77419355');                                                   // 6 أشهر + 15/31 يوليو
  ok(await runDep(s, '2026-07'));
  assert.equal(s.app.db.prepare('SELECT dec_sum(debit) d FROM gl_entries WHERE account_id = ? AND cost_center_id = ?').get(seed.FA.depExpense.id, seed.cc2.id).d, '103.22580645');
  // فرع آخر: قيدان (صادر/وارد) عبر جاري الفروع
  const t3 = ok(await a.post(`${F}/transfers`, { assetId: x.id, transferDate: '2026-08-01', toBranchId: seed.alx.id, reason: 'نقل للإسكندرية' }));
  const p3 = ok(await a.post(`${F}/transfers/${t3.id}/post`, {}));
  assert.equal(p3.glNumbers.length, 2);
  st = ok(await a.get(`${F}/assets/${x.id}`));
  assert.equal(st.branchId, seed.alx.id);
  assert.equal(gl(s, seed.FA.machinery.id, seed.hq.id), '0'); assert.equal(gl(s, seed.FA.machinery.id, seed.alx.id), '12000');
  assert.equal(gl(s, seed.FA.machAccum.id, seed.alx.id), '-1400'); assert.equal(gl(s, seed.FA.interbranch.id), '0');
  assert.equal(gl(s, seed.FA.interbranch.id, seed.hq.id), '10600');
  assert.throws(() => s.app.db.prepare('UPDATE fa_assets SET branch_id = ? WHERE id = ?').run(seed.hq.id, x.id), /transfer document/);
  // الإهلاك التالي في الفرع الجديد
  ok(await runDep(s, '2026-08'));
  assert.equal(gl(s, seed.FA.depExpense.id, seed.alx.id), '200');
  // لا نقل لأصل مستبعد
  await postDoc(s, 'disposals', { assetId: x.id, docDate: '2026-09-01', disposalReason: 'scrap' });
  assert.equal(err(await a.post(`${F}/transfers`, { assetId: x.id, transferDate: '2026-09-02', toCustodian: 'x', reason: 'بعد الاستبعاد' })), 'ASSET_CLOSED');
  await reconOk(s); integrity(s);
});

// ── 20–21: الاستبعاد والبيع ──
test('20-21 disposal and sale: depreciation to date first, cost/accumulated/impairment closed, gain or loss to the disposal account (no sales revenue), proceeds collected by a treasury receipt; no double disposal; reversal', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  const x = await acquired(s, seed, { code: 'S-1', cost: '12000', date: '2026-01-01' });
  const y = await acquired(s, seed, { code: 'S-2', cost: '6000', date: '2026-01-01' });
  ok(await runDep(s, '2026-06'));                                                        // 1200
  // الإهلاك بعد تاريخ الاستبعاد ⇒ اعكس أولًا
  const d0 = ok(await a.post(`${F}/disposals`, { assetId: y.id, docDate: '2026-05-10', disposalReason: 'loss' }));
  assert.equal(err(await a.post(`${F}/disposals/${d0.id}/post`, {})), 'DEPRECIATED_BEYOND_DATE');
  ok(await a.post(`${F}/disposals/${d0.id}/cancel`, {}));
  // بيع في 15 يوليو بـ 11500 ومصروفات 200: إهلاك حتى التاريخ 200 × 15/31
  const d = ok(await a.post(`${F}/disposals`, { assetId: x.id, docDate: '2026-07-15', disposalReason: 'sale', proceeds: '11500', sellingExpenses: '200', expensesAccountId: seed.FA.maintenance.id, reason: 'بيع لمورد' }));
  const pvw = ok(await a.get(`${F}/disposals/${d.id}/preview`));
  assert.equal(pvw.depreciationToDate, '96.77419355'); assert.equal(pvw.nbv, '10703.22580645'); assert.equal(pvw.gain, '596.77419355');
  const pd = ok(await a.post(`${F}/disposals/${d.id}/post`, { idempotencyKey: key() })).document;
  assert.equal(pd.details.gain, '596.77419355');
  const st = ok(await a.get(`${F}/assets/${x.id}`));
  assert.equal(st.status, 'sold'); assert.equal(st.cost, '0'); assert.equal(st.nbv, '0');
  assert.equal(gl(s, seed.FA.disposal.id), '-596.77419355');                             // ربح دائن على حساب الاستبعاد
  assert.equal(gl(s, seed.FA.saleReceivable.id), '11500');
  assert.equal(gl(s, seed.acc.sales.id), '0');                                           // لا إيراد مبيعات تلقائي
  // 21) لا استبعاد مرتين، ولا إهلاك بعده
  assert.equal(err(await a.post(`${F}/disposals`, { assetId: x.id, docDate: '2026-07-20', disposalReason: 'scrap' })), 'ASSET_CLOSED');
  assert.throws(() => s.app.db.prepare("INSERT INTO fa_documents (kind, branch_id, doc_date, asset_id, currency_id, created_by) VALUES ('disposal', ?, '2026-07-20', ?, ?, 1)").run(seed.hq.id, x.id, seed.egp.id), /UNIQUE/);
  // الخزينة: تحصيل المقابل بسند قبض على حساب مدينو البيع ⇒ الرصيد صفر
  await trsPost(s, 'receipt', { treasuryId: seed.TR.egp.id, voucherDate: '2026-07-20', purpose: 'تحصيل ثمن بيع أصل', method: 'transfer', amount: '11500', counterAccountId: seed.FA.saleReceivable.id }, { extra: { periodReason: 'تحصيل متأخر التسجيل' } });
  assert.equal(gl(s, seed.FA.saleReceivable.id), '0');
  // خسارة: تكهين بلا مقابل ⇒ خسارة = الدفترية
  ok(await runDep(s, '2026-07'));
  const z = ok(await a.get(`${F}/assets/${y.id}`));
  const sc = await postDoc(s, 'disposals', { assetId: y.id, docDate: '2026-08-01', disposalReason: 'scrap', reason: 'تلف كامل' });
  assert.equal(sc.details.gain, s.app.services.decimal.canonical(s.app.services.decimal.neg(s.app.services.decimal.sub(z.nbv, sc.details.depreciationToDate))));
  // عكس الاستبعاد يعيد الأصل لحالته
  ok(await a.post(`${F}/disposals/${sc.id}/reverse`, { reason: 'تراجع عن التكهين' }));
  assert.equal(ok(await a.get(`${F}/assets/${y.id}`)).status, 'ready');
  const rep = ok(await a.get(`${F}/reports/disposal-gains?from=2026-01-01&to=2026-12-31`));
  assert.equal(rep.rows.find((r) => r.reason === 'sale').gain, '596.77419355');
  await reconOk(s); integrity(s);
});

// ── 22: الجرد ──
test('22 asset count: expected list, found/missing/location/custodian differences, unregistered asset, review and approval by another user, register untouched', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  const x = await acquired(s, seed, { code: 'C-1', date: '2026-01-01', extra: { custodian: 'علي' } });
  const y = await acquired(s, seed, { code: 'C-2', date: '2026-01-01' });
  const z = await acquired(s, seed, { code: 'C-3', date: '2026-01-01' });
  const c = ok(await a.post(`${F}/counts`, { branchId: seed.hq.id, countDate: '2026-11-20' }));
  assert.equal(c.lines.length, 3); assert.ok(c.lines.every((l) => l.result === 'not_counted'));
  const L = (id) => c.lines.find((l) => l.assetId === id).id;
  ok(await a.post(`${F}/counts/${c.id}/lines`, { lineId: L(x.id), found: true }));
  ok(await a.post(`${F}/counts/${c.id}/lines`, { lineId: L(y.id), found: true, foundLocationId: seed.L.office.id, foundCustodian: 'منى' }));
  const r = ok(await a.post(`${F}/counts/${c.id}/lines`, { description: 'طابعة بلا كود', serialNo: 'PR-77', foundLocationId: seed.L.office.id }));
  assert.equal(r.summary.unregistered, 1);
  assert.equal(err(await a.post(`${F}/counts/${c.id}/submit`, {})), 'COUNT_INCOMPLETE');
  const sub = ok(await a.post(`${F}/counts/${c.id}/submit`, { markMissing: true }));
  assert.equal(sub.status, 'review');
  const res = Object.fromEntries(sub.lines.filter((l) => l.assetId).map((l) => [l.assetId, l.result]));
  assert.deepEqual(res, { [x.id]: 'matched', [y.id]: 'location_diff', [z.id]: 'missing' });
  assert.equal(err(await a.post(`${F}/counts/${c.id}/approve`, {})), 'APPROVER_MUST_DIFFER');
  const boss = await makeUser(s, { username: 'faboss', permissions: ['fa_counts.view', 'fa_counts.approve'], allBranches: true });
  ok(await boss.client.post(`${F}/counts/${c.id}/approve`, {}));
  assert.throws(() => s.app.db.prepare("UPDATE fa_count_lines SET result = 'matched' WHERE count_id = ?").run(c.id), /immutable/);
  // السجل لم يتغير
  const ya = ok(await a.get(`${F}/assets/${y.id}`));
  assert.equal(ya.locationId, seed.L.plant.id); assert.equal(ok(await a.get(`${F}/assets/${z.id}`)).status, 'ready');
  const diffs = ok(await a.get(`${F}/reports/count-differences`));
  assert.equal(diffs.rows.length, 3);
});

// ── 23 + التكامل: المطابقة مع الأستاذ والقوائم المالية ──
test('23 register vs ledger with external entries shown separately; financial statements: balance sheet balanced, depreciation as non-cash item, disposal gain in profit; reports AR/EN and Excel numeric cells', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  const x = await acquired(s, seed, { code: 'R-1', cost: '12000', date: '2026-01-01' });
  await acquired(s, seed, { code: 'R-2', cost: '3600', date: '2026-02-01', category: 'comp' });
  ok(await runDep(s, '2026-06'));
  await postDoc(s, 'disposals', { assetId: x.id, docDate: '2026-07-10', disposalReason: 'sale', proceeds: '12000' });
  // قيد يومية يدوي على حساب أصل ⇒ قيد خارجي (لا يُخفى ولا يُعتبر من السجل)
  const j = ok(await a.post('/api/journal', { branchId: seed.hq.id, entryDate: '2026-08-01', description: 'تسوية يدوية على حساب الأجهزة', lines: [{ accountId: seed.FA.computers.id, debit: '50' }, { accountId: seed.A.opening.id, credit: '50' }] }));
  ok(await a.post(`/api/journal/${j.id}/post`, {}));
  const rec = ok(await a.get(`${F}/reports/gl-reconciliation`));
  const comp = rec.rows.find((r) => r.account === '1506');
  assert.equal(comp.register, '3600'); assert.equal(comp.external, '50'); assert.equal(comp.gl, '3650'); assert.equal(comp.unexplained, '0'); assert.equal(rec.ok, true);
  // القوائم المالية بالمحرك القائم
  const ctx = { user: { id: 1, isSuperAdmin: true }, access: { allBranches: true, can: () => true, assertBranch() {}, branchAllowed: () => true, branchIds: () => [], scope: () => ({ all: true, ids: null }), sqlFilter: () => ({ sql: '1 = 1', params: [] }) } };
  const FS = s.app.services.financialStatements;
  const bs = FS.balanceSheet(ctx, { asOf: '2026-11-30' });
  assert.equal(bs.balanced, true); assert.equal(bs.reconciliation.ok, true);
  const is = FS.incomeStatement(ctx, { from: '2026-01-01', to: '2026-11-30' });
  assert.ok(JSON.stringify(is).includes('6601'));
  const cf = FS.cashFlow(ctx, { from: '2026-01-01', to: '2026-11-30' });
  assert.equal(cf.reconciliation.ok, true);
  const op = cf.sections.find((z) => z.key === 'operating');
  assert.ok(op.nonCashAdjustment && s.app.services.decimal.gt(op.nonCashAdjustment.values[0].value, '0'));   // الإهلاك والربح يُعادان كبنود غير نقدية
  const tb = s.app.services.ledgerReports.trialBalance(ctx, { from: '2026-01-01', to: '2026-11-30', branch: 'all', level: '15' });
  assert.ok(tb.rows.some((r) => r.code === '1502'));
  // كل التقارير: تعمل، طباعة AR/EN بلا مفاتيح، وExcel بخلايا رقمية
  const meta = ok(await a.get(`${F}/meta`));
  assert.equal(meta.reports.length, 28);
  const { readSheet } = require('../server/core/xlsx');
  for (const name of meta.reports) {
    const q = `from=2026-01-01&to=2026-11-30${name === 'asset-history' ? `&assetId=${x.id}` : ''}`;
    const r = ok(await a.get(`${F}/reports/${name}?${q}`));
    assert.ok(Array.isArray(r.rows), name);
    for (const lang of ['ar', 'en']) {
      const p = ok(await a.get(`${F}/reports/${name}/print?${q}&lang=${lang}`));
      assert.ok(!/\bfa\.[a-z]+\.[A-Za-z_-]+/.test(JSON.stringify(p)), `${name}/${lang}: ${JSON.stringify(p).match(/fa\.[a-z]+\.[A-Za-z_-]+/)}`);
    }
    const xr = await fetch(`${s.base}${F}/reports/${name}/export.xlsx?${q}`, { headers: { cookie: a.state.cookie } });
    assert.equal(xr.status, 200, name); readSheet(Buffer.from(await xr.arrayBuffer()));
  }
  const reg = await fetch(`${s.base}${F}/reports/register/export.xlsx?asOf=2026-11-30`, { headers: { cookie: a.state.cookie } });
  const sheet = require('../server/core/xlsx/zip').readZip(Buffer.from(await reg.arrayBuffer())).read('xl/worksheets/sheet1.xml').toString('utf8');
  assert.match(sheet, /<v>3600<\/v>/);
  const mv = ok(await a.get(`${F}/reports/movement?from=2026-01-01&to=2026-11-30`));
  const mach = mv.rows.find((r) => r.category === 'MACH');
  assert.equal(mach.additions, '12000'); assert.equal(mach.disposalsCost, '-12000'); assert.equal(mach.closeCost, '0'); assert.equal(mach.closeAccum, '0');
  const dash = ok(await a.get(`${F}/dashboard?from=2026-01-01&to=2026-11-30`));
  assert.equal(dash.kpis.cost, '3600'); assert.equal(dash.kpis.disposals, '12000');
  const dp = ok(await a.get(`${F}/acquisitions/${s.app.db.prepare("SELECT id FROM fa_documents WHERE kind = 'acquisition' LIMIT 1").get().id}/print?lang=en`));
  assert.ok(dp.title.startsWith('Asset acquisition'));
  integrity(s);
});

// ── 24–26: الصلاحيات ونطاق الفروع، الفترات المقفلة، التزامن وidempotency ──
test('24-26 permissions and branch scope, closed periods, idempotency and concurrent posting', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  const x = await acquired(s, seed, { code: 'P-1', cost: '12000', date: '2026-01-01' });
  const y = await acquired(s, seed, { code: 'P-ALX', cost: '6000', date: '2026-01-01', branch: seed.alx });
  // 24) الفصل بين الإنشاء والترحيل والعكس، ونطاق الفروع
  const clerk = await makeUser(s, { username: 'faclerk', permissions: ['fa_assets.view', 'fa_assets.create', 'fa_disposals.view', 'fa_disposals.create', 'fa_depreciation.view', 'fa_depreciation.run'], branchIds: [seed.alx.id] });
  assert.deepEqual(ok(await clerk.client.get(`${F}/assets`)).items.map((z) => z.code), ['P-ALX']);
  assert.equal((await clerk.client.get(`${F}/assets/${x.id}`)).status, 400);
  const d = ok(await clerk.client.post(`${F}/disposals`, { assetId: y.id, docDate: '2026-06-01', disposalReason: 'scrap' }));
  assert.equal((await clerk.client.post(`${F}/disposals/${d.id}/post`, {})).status, 403);
  assert.equal((await clerk.client.post(`${F}/depreciation/runs`, { period: '2026-01' })).status, 403);
  const pv = ok(await clerk.client.post(`${F}/depreciation/preview`, { period: '2026-01' }));
  assert.deepEqual(pv.lines.map((l) => l.code), ['P-ALX']);
  assert.equal((await clerk.client.put(`${F}/settings`, { requireApproval: true })).status, 403);
  // الاعتماد: المنشئ لا يعتمد مستنده
  ok(await a.put(`${F}/settings`, { requireApproval: true }));
  assert.equal(err(await a.post(`${F}/disposals/${d.id}/post`, {})), 'APPROVAL_REQUIRED');
  ok(await clerk.client.post(`${F}/disposals/${d.id}/submit`, {}));
  const appr = await makeUser(s, { username: 'faappr', permissions: ['fa_disposals.view', 'fa_disposals.approve', 'fa_disposals.create'], allBranches: true });
  ok(await appr.client.post(`${F}/disposals/${d.id}/approve`, {}));
  ok(await a.post(`${F}/disposals/${d.id}/post`, {}));
  ok(await a.put(`${F}/settings`, { requireApproval: false }));
  // الصلاحيات الحساسة لا تُمنح لأي دور افتراضيًا
  assert.deepEqual(s.app.db.prepare("SELECT rp.permission FROM role_permissions rp JOIN roles r ON r.id = rp.role_id WHERE rp.permission LIKE 'fa\\_%' ESCAPE '\\' AND r.name_en NOT LIKE 'Role %'").all(), []);
  // 25) الفترة المقفلة
  const feb = s.app.db.prepare("SELECT id FROM fiscal_periods WHERE start_date = '2026-02-01'").get().id;
  ok(await a.post(`/api/fiscal-periods/${feb}/close`, { reason: 'إقفال فبراير' }));
  assert.match(err(await runDep(s, '2026-02')), /PERIOD/);
  const im = ok(await a.post(`${F}/improvements`, { assetId: x.id, docDate: '2026-02-10', capitalize: true, amount: '100', counterAccountId: seed.A.opening.id }));
  assert.match(err(await a.post(`${F}/improvements/${im.id}/post`, {})), /PERIOD/);
  ok(await a.post(`/api/fiscal-periods/${feb}/reopen`, { reason: 'فتح', confirm: true }));
  assert.equal(err(await runDep(s, '2026-12')), 'FUTURE_PERIOD');
  // 26) idempotency: نفس المفتاح ⇒ نفس النتيجة؛ ترحيل متزامن لنفس الفترة ⇒ دفعة واحدة
  const k = key();
  const r1 = ok(await runDep(s, '2026-03', { idempotencyKey: k }));
  const r2 = ok(await runDep(s, '2026-03', { idempotencyKey: k }));
  assert.equal(r1.id, r2.id); assert.equal(r2.replayed, true);
  const res = await Promise.all([1, 2, 3, 4].map(() => runDep(s, '2026-05')));
  assert.equal(res.filter((r) => r.status === 200).length, 1);
  assert.ok(res.filter((r) => r.status !== 200).every((r) => err(r) === 'NOTHING_TO_DEPRECIATE'));
  // عمليات برنامج مستقلة: نفس الفترة من 4 نسخ ⇒ دفعة واحدة؛ نفس الأصل يُستبعد مرة واحدة
  const st = a.state;
  const out = await runWorkers([0, 1, 2, 3].map(() => [s.dir, 'request', JSON.stringify({ path: `${F}/depreciation/runs`, body: { period: '2026-07', idempotencyKey: key() } }), st.cookie, st.csrf]));
  assert.equal(out.flatMap((o) => o.results).filter((r) => r.status === 200).length, 1);
  const ds = [];
  for (let i = 0; i < 3; i++) {
    const r = await a.post(`${F}/disposals`, { assetId: x.id, docDate: '2026-08-01', disposalReason: 'scrap' });
    if (r.status === 200) ds.push(r.body.id);
  }
  assert.equal(ds.length, 1);                                                             // فهرس فريد: استبعاد فعال واحد
  const out2 = await runWorkers([0, 1, 2].map(() => [s.dir, 'request', JSON.stringify({ path: `${F}/disposals/${ds[0]}/post`, body: { idempotencyKey: key() } }), st.cookie, st.csrf]));
  assert.equal(out2.flatMap((o) => o.results).filter((r) => r.status === 200).length, 1);
  assert.equal(count(s, 'fa_txns', "kind = 'disposal' AND asset_id = ?", x.id), 1);
  // لا INSERT مباشر إلى gl_entries في كود الوحدة
  for (const f of fs.readdirSync(path.join(__dirname, '../server/modules/fixed-assets')).filter((n) => n.endsWith('.js'))) {
    assert.ok(!/INSERT\s+INTO\s+gl_entries/i.test(fs.readFileSync(path.join(__dirname, '../server/modules/fixed-assets', f), 'utf8')), f);
  }
  assert.throws(() => s.app.db.prepare("INSERT INTO fa_txns (asset_id, branch_id, txn_date, kind, cost, gl_source_type, gl_source_id, gl_number) VALUES (?, ?, '2026-01-01', 'acquisition', '5', 'fixed_assets', 999, 'NOPE')").run(x.id, seed.hq.id), /posted ledger entry/);
  await reconOk(s); integrity(s);
});

// ── 27: سلامة البيانات بعد إعادة التشغيل ──
test('27 data integrity after restart: same balances, no migration re-applied, integrity checks detect tampering', async (t) => {
  const { startApp } = require('./helpers');
  const s = await startApp(); let stopped = false; t.after(async () => { if (!stopped) await s.stop(); });
  const adm = client(s.base);
  ok(await adm.post('/api/setup', require('./helpers').setupPayload())); ok(await adm.login(ADMIN.username, ADMIN.password));
  const s1 = { ...s, admin: adm };
  const seed = await seedFa(s1);
  const x = await acquired(s1, seed, { code: 'RS-1', cost: '12000', date: '2026-01-01' });
  ok(await runDep(s1, '2026-06'));
  const before = ok(await adm.get(`${F}/assets/${x.id}`));
  const migs = s.app.db.prepare('SELECT count(*) c FROM schema_migrations').get().c;
  await s.app.close();
  const { loadConfig } = require('../server/core/config');
  const { createApp } = require('../server/app');
  const app2 = await createApp({ config: s.config, logger: require('./helpers').silent });
  t.after(async () => { await app2.close(); require('./helpers').rmDir(s.dir); stopped = true; });
  stopped = true;
  void loadConfig;
  assert.equal(app2.db.prepare('SELECT count(*) c FROM schema_migrations').get().c, migs);
  const st = app2.services.fixedAssets.common.state(x.id);
  assert.equal(st.accum, before.accum); assert.equal(st.cost, '12000');
  assert.equal(app2.services.ledger.integrity().ok, true);
  // عبث متعمد بسجل الحركات يكشفه فحص السلامة
  app2.db.exec('DROP TRIGGER fa_txns_update_rules');
  app2.db.prepare("UPDATE fa_txns SET accum = '1' WHERE kind = 'depreciation'").run();
  const bad = app2.services.ledger.integrity();
  assert.equal(bad.ok, false); assert.ok(bad.problems.some((p) => p.type === 'FIXED_ASSETS_REGISTER_MISMATCH'));
});

// ── تكامل الخزينة والمشتريات (بلا ازدواج) ──
test('integration: purchasing order → service invoice on the asset account → asset without duplicate entry; supplier paid through treasury; disposal proceeds through treasury receipt', async (t) => {
  const { s, seed } = await boot(t);
  const a = s.admin;
  const o = await approvedOrder(s, seed, { date: '2026-11-01', lines: [{ lineKind: 'service', description: 'جهاز كمبيوتر', qty: '2', unitPrice: '1800', accountId: seed.FA.computers.id }] });
  void o;
  const iv = ok(await a.post(`${PB}/invoices`, { kind: 'invoice', supplierId: seed.S.local.id, branchId: seed.hq.id, supplierInvoiceNo: 'PC-77', invoiceDate: '2026-11-03', directReason: 'أجهزة',
    lines: [{ lineKind: 'service', description: 'جهاز 1', qty: '1', unitPrice: '1800', accountId: seed.FA.computers.id }, { lineKind: 'service', description: 'جهاز 2', qty: '1', unitPrice: '1800', accountId: seed.FA.computers.id }] }));
  const inv = ok(await a.post(`${PB}/invoices/${iv.id}/post`, { idempotencyKey: key() })).document;
  const lines = ok(await a.get(`${F}/ref/purchase-lines?accountId=${seed.FA.computers.id}`)).items;
  assert.equal(lines.length, 2);
  for (const [i, l] of lines.entries()) {
    const as = await newAsset(s, seed, { code: `PC-${i + 1}`, categoryId: seed.CAT.comp.id, supplierId: seed.S.local.id, invoiceNo: 'PC-77' });
    await postDoc(s, 'acquisitions', { assetId: as.id, docDate: '2026-11-03', readyDate: '2026-11-03', purInvoiceLineId: l.id });
  }
  assert.equal(gl(s, seed.FA.computers.id), '3600');
  assert.equal(count(s, 'fa_journals'), 0);
  // السداد عبر الخزينة (حركة دفتر واحدة على قيد المشتريات)
  const pay = ok(await a.post(`${PB}/payments`, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.egp.id, payDate: '2026-11-04', amount: '3600', allocations: [{ invoiceId: inv.id, amount: '3600' }] }));
  ok(await a.post(`${PB}/payments/${pay.id}/post`, { idempotencyKey: key() }));
  assert.equal(count(s, 'trs_moves', "source_kind = 'supplier_payment' AND source_id = ?", pay.id), 1);
  await reconOk(s);
  // مقابل البيع بالدولار يُحصَّل في بنك الدولار بسعر المستند
  const pc1 = s.app.db.prepare("SELECT id FROM fa_assets WHERE code = 'PC-1'").get().id;
  const dd = await postDoc(s, 'disposals', { assetId: pc1, docDate: '2026-11-20', disposalReason: 'sale', currencyId: seed.usd.id, proceeds: '40' });
  assert.equal(dd.details.proceeds, '2000');
  assert.equal(gl(s, seed.FA.saleReceivable.id), '2000');
  await trsPost(s, 'receipt', { treasuryId: seed.TR.usd.id, voucherDate: '2026-11-25', purpose: 'ثمن جهاز', method: 'transfer', amount: '40', counterAccountId: seed.FA.saleReceivable.id });
  assert.equal(gl(s, seed.FA.saleReceivable.id), '0');
  const ledger = ok(await a.get(`/api/ledger/journal?from=2026-11-20&to=2026-11-20`));
  assert.ok(ledger.items.some((e) => e.sourceType === 'fixed_assets' && e.reference === dd.number));
  void C;
  integrity(s);
});
