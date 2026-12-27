'use strict';
/*
 * اختبار الترقية من 1.2.0 إلى 1.2.1 على قاعدة اختبارية (ليس ضمن npm test؛ لا يلمس data/tayl.db أبدًا).
 *  1) بنسخة 1.2.0 الفعلية (مستخرجة من Git، 742e938): قاعدة ببيانات المراحل 1–11 (مخزون، مشتريات، خزينة، مبيعات: فاتورة وتحصيل، تصنيع: دورة كاملة).
 *     بيانات 1.2.0 الاختبارية تُدخل رصيد المخزون الأول بأذون إضافة يدوية مقابل حساب GRNI (مسار كان مسموحًا) ⇒ قاعدة «قديمة» واقعية بها
 *     رصيد على حساب مراقبة بلا حركة في دفتره.
 *  2) بنسخة 1.2.1 على نسخة من القاعدة: نسخة احتياطية تلقائية، ترحيلا الإصدار فقط، بصمة كل جدول سابق بلا تغيير (لا حذف ولا تعديل صامت)،
 *     سلسلة ترقيم واحدة جديدة، لا قيد جديد، الميزانية وميزان المراجعة كما هما، فحص السلامة القديم كله سليم، والمطابقة بالقيمة الجديدة تكشف
 *     (ولا تعدّل) رصيد GRNI القديم بالحساب والفرع والقيمة والمصدر، ثم الحراس الجديدة على القاعدة المرقّاة، وعمليات جديدة سليمة لا تضيف فروقًا،
 *     وإعادة التشغيل بلا ترحيلات.
 * التشغيل:
 *   git archive 742e938 --prefix=v120/ | tar -x -C <dir> && ln -s "$PWD/node_modules" <dir>/v120/node_modules
 *   node tests/upgrade/from-1.2.0.js <dir>/v120 <workdir>
 */
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const OLD = path.resolve(process.argv[2]);
const WORK = path.resolve(process.argv[3]);
const NEW = path.join(__dirname, '..', '..');

const results = [];
const check = (n, pass, extra = '') => { results.push({ n, ok: !!pass }); console.log((pass ? 'PASS ' : 'FAIL ') + n + (extra ? ' — ' + extra : '')); };
const ok = (r) => { if (r.status !== 200) throw new Error(`${r.status} ${r.text}`); return r.body; };
const code = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);
const key = () => 'upg-' + crypto.randomUUID();
function hashes(db) {
  const out = {};
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    const rows = db.prepare(`SELECT * FROM "${name}"`).all().map((r) => JSON.stringify(r)).sort();
    out[name] = { n: rows.length, h: crypto.createHash('sha256').update(rows.join('\n')).digest('hex') };
  }
  return out;
}

(async () => {
  fs.rmSync(WORK, { recursive: true, force: true });
  const oldDir = path.join(WORK, 'v120-data'); const newDir = path.join(WORK, 'v121-data');
  fs.mkdirSync(oldDir, { recursive: true });
  process.env.TAYL_TEST = '1'; process.env.TAYL_TEST_TODAY = '2026-11-30';

  // ── 1) بيانات 1.2.0 (المراحل 1–11) ──
  const H0 = require(path.join(OLD, 'tests/helpers'));
  const S0 = require(path.join(OLD, 'tests/sal-helpers'));
  const M0 = require(path.join(OLD, 'tests/mfg-helpers'));
  const s0 = await H0.startReady({ config: { dataDir: oldDir } });
  const seed = await M0.seedMfg(s0);
  const a0 = s0.admin;
  const inv0 = await S0.postInvoice(s0, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-11-02', warehouseId: seed.W.raw.id, lines: [S0.L(seed, { qty: '20' })] });
  await S0.postReceipt(s0, { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, receiptDate: '2026-11-03', method: 'transfer', reference: 'UPG-120', amount: '200', allocations: [{ invoiceId: inv0.id, amount: '200' }] });
  const o0 = await M0.approvedOrder(s0, seed, { productItemId: seed.I.syrup.id, qtyRequired: '10', outputWarehouseId: seed.W.raw.id });
  await M0.postMaterial(s0, { orderId: o0.id, docDate: '2026-11-04', fromStandard: true });
  ok(await a0.post(`${M0.B}/receipts`, { orderId: o0.id, receiptDate: '2026-11-05', isFinal: true, lines: [{ qty: '10' }], idempotencyKey: key() }));
  const version0 = (await (await fetch(s0.base + '/api/system/info')).json()).version;
  const ctx0 = { user: { id: 1, isSuperAdmin: true }, access: { allBranches: true, can: () => true, assertBranch() {}, branchAllowed: () => true, branchIds: () => [], scope: () => ({ all: true, ids: null }), sqlFilter: () => ({ sql: '1 = 1', params: [] }) } };
  const bs0 = s0.app.services.financialStatements.balanceSheet(ctx0, { asOf: '2026-11-30' });
  const glCount0 = s0.app.db.prepare('SELECT count(*) c FROM gl_entries').get().c;
  const moves0 = s0.app.db.prepare('SELECT count(*) c FROM inv_moves').get().c;
  const tb0 = JSON.stringify(s0.app.services.ledgerReports.trialBalance(ctx0, { from: '2026-01-01', to: '2026-11-30', branch: 'all', level: '15' }).rows.map((r) => [r.code, r.closing.net]));
  const integ0 = s0.app.services.ledger.integrity();
  await s0.app.close();
  check('v1.2.0 database seeded with phases 1–11 data (inventory, purchasing, treasury, sales invoice + receipt, production cycle)', version0 === '1.2.0' && integ0.ok, `${version0} integrity(v1.2.0)=${integ0.ok}`);

  // ── 2) الترقية بنسخة 1.2.1 ──
  fs.mkdirSync(newDir, { recursive: true });
  fs.copyFileSync(path.join(oldDir, 'tayl.db'), path.join(newDir, 'tayl.db'));
  const Database = require(path.join(NEW, 'node_modules/better-sqlite3'));
  const raw0 = new Database(path.join(newDir, 'tayl.db'), { readonly: true });
  const before = hashes(raw0);
  const series0 = raw0.prepare('SELECT * FROM document_series ORDER BY id').all();
  const migs0 = raw0.prepare('SELECT module, id FROM schema_migrations').all().map((m) => `${m.module}/${m.id}`);
  const tables0 = raw0.prepare("SELECT count(*) c FROM sqlite_master WHERE type = 'table'").get().c;
  raw0.close();
  const H1 = require(path.join(NEW, 'tests/helpers'));
  const { loadConfig } = require(path.join(NEW, 'server/core/config'));
  const { createApp } = require(path.join(NEW, 'server/app'));
  const app = await createApp({ config: loadConfig({ dataDir: newDir, port: 0 }), logger: H1.silent });
  const { port } = await app.listen();
  const base = `http://127.0.0.1:${port}`;
  const migs1 = app.db.prepare('SELECT module, id FROM schema_migrations').all().map((m) => `${m.module}/${m.id}`);
  const added = migs1.filter((m) => !migs0.includes(m));
  check('only the v1.2.1 migrations are applied (inventory indexes, intermediary transfers, ledger source)', JSON.stringify([...added].sort()) === JSON.stringify(['cash-bank/0002_intermediary_account_transfers', 'inventory/0003_control_account_indexes', 'manufacturing/0002_ledger_source_treasury_adjustment']), added.join(','));
  const backups = fs.existsSync(path.join(newDir, 'backups')) ? fs.readdirSync(path.join(newDir, 'backups')).filter((f) => f.endsWith('.db')) : [];
  check('automatic backup taken before migrating (opens with the old tables and ledger)', backups.length >= 1 && (() => {
    const b = new Database(path.join(newDir, 'backups', backups[0]), { readonly: true });
    const n = b.prepare("SELECT count(*) c FROM sqlite_master WHERE type = 'table'").get().c; const g = b.prepare('SELECT count(*) c FROM gl_entries').get().c; b.close(); return n === tables0 && g === glCount0;
  })(), backups.join(','));
  const after = hashes(app.db);
  const changed = Object.keys(before).filter((t) => t !== 'schema_migrations' && t !== 'document_series' && before[t].h !== after[t].h);
  check(`all ${Object.keys(before).length - 2} previous tables unchanged (row-level sha256): no deletion, no silent rebalancing`, changed.length === 0, changed.join(','));
  const newTables = Object.keys(after).filter((t) => !before[t]).sort();
  check('new tables: trs_account_changes, trs_acct_journals, trs_acct_gl_lines only', JSON.stringify(newTables) === JSON.stringify(['trs_account_changes', 'trs_acct_gl_lines', 'trs_acct_journals']), newTables.join(','));
  const series1 = app.db.prepare('SELECT * FROM document_series ORDER BY id').all();
  check('document series: previous rows identical, 1 series added (TAJ)', JSON.stringify(series1.slice(0, series0.length)) === JSON.stringify(series0) && series1.length === series0.length + 1 && series1[series1.length - 1].code === 'TAJ');
  check('no ledger entry and no stock movement added by the upgrade', app.db.prepare('SELECT count(*) c FROM gl_entries').get().c === glCount0 && app.db.prepare('SELECT count(*) c FROM inv_moves').get().c === moves0);
  const trig = app.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'gl_entries_insert_rules'").get().sql;
  check('ledger trigger: all previous sources kept + treasury_adjustment', ['journal', 'year_closing', 'carry_forward', 'inventory', 'purchasing', 'treasury', 'fixed_assets', 'sales', 'manufacturing', 'treasury_adjustment'].every((x) => trig.includes(`'${x}'`)));
  const bs1 = app.services.financialStatements.balanceSheet(ctx0, { asOf: '2026-11-30' });
  const tb1 = JSON.stringify(app.services.ledgerReports.trialBalance(ctx0, { from: '2026-01-01', to: '2026-11-30', branch: 'all', level: '15' }).rows.map((r) => [r.code, r.closing.net]));
  check('balance sheet and trial balance identical after upgrade', bs1.balanced && bs1.totalAssets.values[0].value === bs0.totalAssets.values[0].value && tb1 === tb0);
  const integ1 = app.services.ledger.integrity();
  const legacy = integ1.problems.filter((p) => p.type === 'CONTROL_ACCOUNT_MISMATCH');
  const other = integ1.problems.filter((p) => p.type !== 'CONTROL_ACCOUNT_MISMATCH');
  check('all previous integrity checks still pass on the upgraded data', other.length === 0, JSON.stringify(other.slice(0, 3)));
  check('value reconciliation reports (does not alter) the v1.2.0 manual stock receipts on GRNI: per branch, value and source',
    legacy.length === 2 && legacy.every((p) => p.controls.includes('grni') && p.subledger === '0' && p.sources.inventory === p.gl)
      && legacy.find((p) => p.branch === 'HQ').difference === '-11000' && legacy.find((p) => p.branch === 'ALX').difference === '-2200', JSON.stringify(legacy));

  // ── 3) الحراس الجديدة وعمليات جديدة على القاعدة المرقّاة ──
  const c = H1.client(base);
  ok(await c.login(H1.ADMIN.username, H1.ADMIN.password));
  const j = ok(await c.post('/api/journal', { branchId: seed.hq.id, entryDate: '2026-11-20', description: 'محاولة', lines: [{ accountId: seed.SA.ar.id, debit: '10' }, { accountId: seed.A.opening.id, credit: '10' }] }));
  check('FIX-07: manual journal on a control account (customers) is rejected', code(await c.post(`/api/journal/${j.id}/post`, {})) === 'CONTROL_ACCOUNT_MANUAL');
  const o = ok(await c.post(`${M0.B}/orders`, { branchId: seed.hq.id, productItemId: seed.I.syrup.id, qtyRequired: '5', orderDate: '2026-11-20', sourceWarehouseId: seed.W.raw.id, outputWarehouseId: seed.W.raw.id, costCenterId: seed.ccF.id }));
  if (o.status === 'draft') ok(await c.post(`${M0.B}/orders/${o.id}/approve`, {}));
  const iss = ok(await c.post(`${M0.B}/materials`, { orderId: o.id, docDate: '2026-11-22', fromStandard: true }));
  ok(await c.post(`${M0.B}/materials/${iss.id}/post`, { idempotencyKey: key() }));
  check('FIX-01: backdated final receipt rejected on the upgraded database', code(await c.post(`${M0.B}/receipts`, { orderId: o.id, receiptDate: '2026-11-21', isFinal: true, lines: [{ qty: '5' }], idempotencyKey: key() })) === 'MFG_BACKDATED_RECEIPT');
  const rc = await c.post(`${M0.B}/receipts`, { orderId: o.id, receiptDate: '2026-11-23', isFinal: true, lines: [{ qty: '5' }], idempotencyKey: key() });
  check('chronologically correct receipt succeeds and WIP = 0', rc.status === 200 && app.services.manufacturing.common.wipBalance(o.id) === '0', rc.text);
  const inv1 = await c.post('/api/sales/invoices', { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-11-24', warehouseId: seed.W.raw.id, lines: [{ itemId: seed.I.sugar.id, qty: '2', unitPrice: '25', taxCodeId: seed.vat.id }] });
  const invP = inv1.status === 200 ? await c.post(`/api/sales/invoices/${inv1.body.id}/post`, { idempotencyKey: key() }) : inv1;
  check('new sales invoice posts normally', invP.status === 200, invP.text);
  const integ2 = app.services.ledger.integrity();
  check('new operations add no new integrity problem (only the reported legacy GRNI items remain)', integ2.problems.length === legacy.length && integ2.problems.every((p) => p.type === 'CONTROL_ACCOUNT_MISMATCH' && p.controls.includes('grni')),
    JSON.stringify(integ2.problems.filter((p) => !(p.controls || []).includes('grni')).slice(0, 3)));
  const rec = ok(await c.get('/api/ledger/control-reconciliation'));
  check('control reconciliation API shows ledger, subledger, difference, branch, currency and sources', rec.ok === false && rec.differences === 2 && rec.rows.every((r) => 'gl' in r && 'subledger' in r && 'difference' in r && r.branch && r.currency && r.sources));
  check('inventory valuation = movements (engine verify)', app.services.inventory.documents.verify().ok);
  await app.close();
  const app2 = await createApp({ config: loadConfig({ dataDir: newDir, port: 0 }), logger: H1.silent });
  check('restart applies no migration (re-run is safe)', app2.db.prepare('SELECT count(*) c FROM schema_migrations').get().c === migs1.length);
  await app2.close();
  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
