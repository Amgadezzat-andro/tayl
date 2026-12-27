'use strict';
/*
 * مراجعة اعتماد 1.2.1 (قبل التشغيل الفعلي):
 *  أ) المطابقة بالعملات الأجنبية: هل يكتشف الفحص اختلاف دفاتر العملات إذا تطابق الإجمالي بالعملة الأساسية؟
 *     - مسارات حقيقية بالدولار بأسعار مختلفة (فرق صرف محقق للعملاء والموردين) ⇒ لا فروق كاذبة في الطبقتين.
 *     - حساب عليه +100 دولار وصافيه بالعملة الأساسية صفر ⇒ فحص السلامة (أساسي فقط) لا يراه، والمطابقة بالعملة الأصلية تكشفه.
 *  ب) أداة الفحص التشخيصي scripts/diagnose-controls.js: قراءة فقط (بصمة النسخة الاحتياطية لا تتغير)، تكشف الفروق ومستنداتها،
 *     وترفض قاعدة التشغيل.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { startReady } = require('./helpers');
const { ok } = require('./ledger-helpers');
const { seedSal, B: SB, key } = require('./sal-helpers');
const { B: PB } = require('./pur-helpers');
const { diagnose } = require('../scripts/lib/control-diagnostics');

const ROOT = path.join(__dirname, '..');
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

async function usdFlows(s, seed) {
  const a = s.admin;
  ok(await a.post(`/api/currencies/${seed.usd.id}/rates`, { rateType: 'average', effectiveDate: '2026-11-01', rate: '50' }));
  ok(await a.post(`/api/currencies/${seed.usd.id}/rates`, { rateType: 'average', effectiveDate: '2026-11-10', rate: '52' }));
  // بيع بالدولار بسعر 50 ثم تحصيل بسعر 52 ⇒ فرق صرف محقق (سطر بالعملة الأساسية على حساب العملاء)
  const si = ok(await a.post(`${SB}/invoices`, { customerId: seed.CU.usd.id, branchId: seed.hq.id, invoiceDate: '2026-11-02', warehouseId: seed.W.raw.id,
    lines: [{ itemId: seed.I.sugar.id, qty: '10', unitPrice: '2' }] }));
  const sp = ok(await a.post(`${SB}/invoices/${si.id}/post`, { idempotencyKey: key() })).document;
  const rc = ok(await a.post(`${SB}/receipts`, { customerId: seed.CU.usd.id, treasuryId: seed.TR.usd.id, receiptDate: '2026-11-12', method: 'transfer', reference: 'USD-1', amount: '20',
    allocations: [{ invoiceId: sp.id, amount: '20' }] }));
  ok(await a.post(`${SB}/receipts/${rc.id}/post`, { idempotencyKey: key() }));
  // شراء خدمة بالدولار بسعر 50 ثم سداد بسعر 52 ⇒ فرق صرف للموردين
  const pi = ok(await a.post(`${PB}/invoices`, { kind: 'invoice', supplierId: seed.S.foreign.id, branchId: seed.hq.id, supplierInvoiceNo: 'USD-SRV-1', invoiceDate: '2026-11-03', directReason: 'خدمة',
    lines: [{ lineKind: 'service', description: 'استشارات', qty: '1', unitPrice: '10', accountId: seed.A.freight.id }] }));
  const pp = ok(await a.post(`${PB}/invoices/${pi.id}/post`, { idempotencyKey: key() })).document;
  const pay = ok(await a.post(`${PB}/payments`, { supplierId: seed.S.foreign.id, branchId: seed.hq.id, treasuryId: seed.TR.usd.id, payDate: '2026-11-13', amount: '5', allocations: [{ invoiceId: pp.id, amount: '5' }] }));
  ok(await a.post(`${PB}/payments/${pay.id}/post`, { idempotencyKey: key() }));
  return { sp, pp };
}

test('مراجعة 1.2.1 — العملات: مسارات دولار بأسعار مختلفة ⇒ لا فروق كاذبة بالعملة الأساسية ولا بالأصلية', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s);
  await usdFlows(s, seed);
  // فرق الصرف موجود فعلًا (فالاختبار يغطي الحالة المهمة): حركة fx في دفتر العملاء، وسطر بالعملة الأساسية على حساب العملاء
  assert.ok(s.app.db.prepare("SELECT 1 FROM sal_ar_entries WHERE doc_kind = 'fx'").get(), 'فرق صرف للعملاء');
  const r = diagnose(s.app);
  assert.equal(r.summary.integrityOk, true, JSON.stringify(r.differences.slice(0, 2)));
  assert.equal(r.summary.baseDifferences, 0);
  assert.equal(r.summary.fcDifferences, 0, JSON.stringify(r.fcDifferences));
  const fc = s.app.services.ledger.reconcileControlsFc();
  assert.ok(fc.some((x) => x.controls.includes('customers') && x.currency === 'USD') && fc.some((x) => x.controls.includes('suppliers') && x.currency === 'USD'), 'الدفتران بالدولار ضمن المطابقة الأصلية في فحص السلامة');
  assert.ok(fc.every((x) => x.ok), JSON.stringify(fc));
});

test('مراجعة 1.2.1 — العملات: +100 دولار مع صافي أساسي صفر يكشفه فحص السلامة (المطابقة بالعملة الأصلية داخل integrity)', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin;
  ok(await a.post(`/api/currencies/${seed.usd.id}/rates`, { rateType: 'average', effectiveDate: '2026-11-01', rate: '50' }));
  const x = ok(await a.post('/api/accounts', { code: '1114', nameAr: 'عملاء بالدولار (قديم)', nameEn: 'USD customers (legacy)', parentId: seed.groups.assets.id }));
  // قيد قديم (قبل اعتماد الحساب حساب مراقبة): مدين 100 دولار = 5,000 جنيه، دائن 5,000 جنيه — على الحساب نفسه
  const j = ok(await a.post('/api/journal', { branchId: seed.hq.id, entryDate: '2026-11-05', description: 'قيد قديم بالعملات', lines: [
    { accountId: x.id, currencyId: seed.usd.id, debit: '100' }, { accountId: x.id, credit: '5000' }] }));
  ok(await a.post(`/api/journal/${j.id}/post`, {}));
  ok(await a.put(`${SB}/customers/${seed.CU.usd.id}`, { arAccountId: x.id }));
  // الطبقة الأساسية وحدها: الأستاذ 0 = الدفتر 0 (لا فرق أساسي) — والطبقة الأصلية: الأستاذ +100 دولار مقابل دفتر 0
  const integ = s.app.services.ledger.integrity();
  assert.equal(integ.ok, false, 'فحص السلامة يكشف الحالة الآن (كان سليمًا قبل الإصلاح)');
  assert.ok(!integ.problems.some((p) => p.type === 'CONTROL_ACCOUNT_MISMATCH'), 'لا فرق بالعملة الأساسية');
  const p = integ.problems.find((x) => x.type === 'CONTROL_ACCOUNT_FC_MISMATCH');
  assert.deepEqual([p.controls, p.account, p.branch, p.currency, p.gl, p.subledger, p.difference], [['customers'], '1114', 'HQ', 'USD', '100', '0', '100']);
  // أداة التشخيص تعرض الفرق نفسه
  const r = diagnose(s.app);
  assert.equal(r.summary.fcDifferences, 1, JSON.stringify(r.fcDifferences));
  assert.equal(r.fcDifferences[0].difference, '100');
});

test('مراجعة 1.2.1 — أداة الفحص التشخيصي: قراءة فقط على نسخة احتياطية، تكشف الفرق ومستنده، وترفض قاعدة التشغيل', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin;
  const x = ok(await a.post('/api/accounts', { code: '1115', nameAr: 'عملاء قدامى', nameEn: 'Old customers', parentId: seed.groups.assets.id }));
  const j = ok(await a.post('/api/journal', { branchId: seed.hq.id, entryDate: '2026-11-05', description: 'رصيد يدوي قديم', lines: [{ accountId: x.id, debit: '750' }, { accountId: seed.A.opening.id, credit: '750' }] }));
  ok(await a.post(`/api/journal/${j.id}/post`, {}));
  ok(await a.put(`${SB}/customers/${seed.CU.local.id}`, { arAccountId: x.id }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tayl-diag-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const backup = path.join(dir, 'company-backup.db');
  await s.app.db.backup(backup);
  const before = sha(backup);
  const env = { ...process.env, TAYL_TEST: '1', TAYL_TEST_TODAY: '2026-11-30' };
  const run = spawnSync(process.execPath, [path.join(ROOT, 'scripts/diagnose-controls.js'), backup, '--out', path.join(dir, 'out')], { env, encoding: 'utf8' });
  assert.equal(run.status, 2, run.stderr + run.stdout);   // 2 = توجد فروق
  assert.equal(sha(backup), before, 'النسخة الاحتياطية لم تتغير');
  const res = JSON.parse(fs.readFileSync(path.join(dir, 'out', 'diagnostics.json'), 'utf8'));
  assert.equal(res.meta.backupUnchanged, true);
  const d = res.differences.find((y) => y.account === '1115');
  assert.ok(d && d.difference === '750' && d.branch === 'HQ' && d.currency === 'EGP' && d.sources.journal === '750');
  assert.equal(d.foreignDocuments[0].sourceDocument, ok(await a.get(`/api/journal/${j.id}`)).number);
  const md = fs.readFileSync(path.join(dir, 'out', 'report.md'), 'utf8');
  assert.match(md, /فروق بالعملة الأساسية/); assert.match(md, /1115/);
  assert.ok(fs.readFileSync(path.join(dir, 'out', 'differences.csv'), 'utf8').includes('1115'));
  // قاعدة التشغيل مرفوضة (TAYL_DATA_DIR يشير إلى مجلد بيانات وهمي)
  const liveDir = path.join(dir, 'live'); fs.mkdirSync(liveDir); fs.copyFileSync(backup, path.join(liveDir, 'tayl.db'));
  const liveSha = sha(path.join(liveDir, 'tayl.db'));
  const refused = spawnSync(process.execPath, [path.join(ROOT, 'scripts/diagnose-controls.js'), path.join(liveDir, 'tayl.db'), '--out', path.join(dir, 'out2')], { env: { ...env, TAYL_DATA_DIR: liveDir }, encoding: 'utf8' });
  assert.equal(refused.status, 1); assert.match(refused.stderr, /قاعدة التشغيل/);
  assert.equal(sha(path.join(liveDir, 'tayl.db')), liveSha);
  assert.ok(!fs.existsSync(path.join(dir, 'out2')));
});
