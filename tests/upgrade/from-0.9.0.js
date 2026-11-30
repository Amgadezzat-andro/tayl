'use strict';
/*
 * اختبار الترقية من 0.9.0 إلى 1.0.0 على قاعدة اختبارية (ليس ضمن npm test؛ لا يلمس data/tayl.db أبدًا).
 *  1) بنسخة 0.9.0 الفعلية (مستخرجة من Git): قاعدة ببيانات المراحل 1–8 (قيود، مخزون، مشتريات ودفعات موردين، سندات خزينة،
 *     تحويلات، شيكات، كشف بنكي وتسوية معتمدة).
 *  2) بنسخة 1.0.0 على نسخة من القاعدة: نسخة احتياطية تلقائية، ترحيل الأصول وحده، بصمة كل جدول سابق بلا تغيير (منها gl_entries
 *     وحركات الخزينة والمشتريات)، سلاسل الترقيم السابقة كما هي + 5، لا قيد أستاذ جديد، سلامة الأستاذ والمخزون والمشتريات والخزينة،
 *     ثم دورة أصول كاملة (اقتناء ← إهلاك ← استبعاد) ومطابقة السجل مع الأستاذ، وإعادة التشغيل بلا ترحيلات.
 * التشغيل:
 *   git archive 9b5a0ca --prefix=v090/ | tar -x -C <dir> && ln -s "$PWD/node_modules" <dir>/v090/node_modules
 *   node tests/upgrade/from-0.9.0.js <dir>/v090 <workdir>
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
  const oldDir = path.join(WORK, 'v090-data'); const newDir = path.join(WORK, 'v100-data');
  fs.mkdirSync(oldDir, { recursive: true });
  process.env.TAYL_TEST = '1'; process.env.TAYL_TEST_TODAY = '2026-11-30';

  // ── 1) بيانات 0.9.0 (المراحل 1–8) ──
  const H0 = require(path.join(OLD, 'tests/helpers'));
  const T0 = require(path.join(OLD, 'tests/trs-helpers'));
  const s0 = await H0.startReady({ config: { dataDir: oldDir } });
  const seed = await T0.seedTrs(s0);
  const a0 = s0.admin;
  await T0.post(s0, 'receipt', { treasuryId: seed.TR.egp.id, voucherDate: '2026-11-03', purpose: 'إيداع', method: 'transfer', reference: 'UPG-DEP', amount: '1200', counterAccountId: seed.acc.otherRev.id });
  await T0.post(s0, 'payment', { treasuryId: seed.TR.cash.id, voucherDate: '2026-11-04', purpose: 'مصروف', method: 'cash', amount: '300', counterAccountId: seed.acc.rent.id });
  await T0.transfer(s0, { fromTreasuryId: seed.TR.egp.id, toTreasuryId: seed.TR.usd.id, transferDate: '2026-11-05', amount: '5000', toAmount: '100' });
  await T0.post(s0, 'receipt', { treasuryId: seed.TR.egp.id, voucherDate: '2026-11-06', purpose: 'شيك', method: 'cheque', chequeNo: 'UPG-C1', amount: '700', counterAccountId: seed.acc.otherRev.id });
  const iv = ok(await a0.post(`${T0.C.replace('cash-bank', 'purchasing')}/invoices`, { kind: 'invoice', supplierId: seed.S.local.id, branchId: seed.hq.id, supplierInvoiceNo: 'UPG-9', invoiceDate: '2026-11-07', directReason: 'خدمة',
    lines: [{ lineKind: 'service', description: 'خدمة', qty: '1', unitPrice: '900', accountId: seed.A.freight.id }] }));
  const inv = ok(await a0.post(`/api/purchasing/invoices/${iv.id}/post`, {})).document;
  const pay = ok(await a0.post('/api/purchasing/payments', { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.egp.id, payDate: '2026-11-08', amount: '900', allocations: [{ invoiceId: inv.id, amount: '900' }] }));
  ok(await a0.post(`/api/purchasing/payments/${pay.id}/post`, {}));
  const st = ok(await a0.post('/api/cash-bank/statements', { treasuryId: seed.TR.egp.id, format: 'csv', content: T0.csv([['2026-11-03', 'Deposit', 'UPG-DEP', '1200']]), mapping: { date: 'date', description: 'description', reference: 'reference', amount: 'amount' }, openingBalance: '50000', closingBalance: '51200' }));
  const rec = ok(await a0.post('/api/cash-bank/reconciliations', { treasuryId: seed.TR.egp.id, asOf: '2026-11-03', statementId: st.id }));
  ok(await a0.post(`/api/cash-bank/reconciliations/${rec.id}/suggest`, {})); ok(await a0.post(`/api/cash-bank/reconciliations/${rec.id}/accept`, {}));
  const opMove = s0.app.db.prepare("SELECT id FROM trs_moves WHERE treasury_id = ? ORDER BY id LIMIT 1").get(seed.TR.egp.id).id;
  ok(await a0.post(`/api/cash-bank/reconciliations/${rec.id}/clear`, { moveId: opMove, reason: 'الافتتاحي في رصيد أول المدة' }));
  ok(await a0.post(`/api/cash-bank/reconciliations/${rec.id}/approve`, {}));
  const version0 = (await (await fetch(s0.base + '/api/system/info')).json()).version;
  const ctx0 = { user: { id: 1, isSuperAdmin: true }, access: { allBranches: true, can: () => true, assertBranch() {}, branchAllowed: () => true, branchIds: () => [], scope: () => ({ all: true, ids: null }), sqlFilter: () => ({ sql: '1 = 1', params: [] }) } };
  const bs0 = s0.app.services.financialStatements.balanceSheet(ctx0, { asOf: '2026-11-30' });
  const glCount0 = s0.app.db.prepare('SELECT count(*) c FROM gl_entries').get().c;
  const tb0 = JSON.stringify(s0.app.services.ledgerReports.trialBalance(ctx0, { from: '2026-01-01', to: '2026-11-30', branch: 'all', level: '15' }).rows.map((r) => [r.code, r.closing.net]));
  await s0.app.close();
  check('v0.9.0 database seeded with phases 1–8 data (treasury vouchers, transfer, cheque, supplier payment, approved bank reconciliation)', version0 === '0.9.0', version0);

  // ── 2) الترقية بنسخة 1.0.0 ──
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
  check('only the fixed-assets migration is applied', JSON.stringify(added) === JSON.stringify(['fixed-assets/0001_fixed_assets']), added.join(','));
  const backups = fs.existsSync(path.join(newDir, 'backups')) ? fs.readdirSync(path.join(newDir, 'backups')).filter((f) => f.endsWith('.db')) : [];
  check('automatic backup taken before migrating (and it opens as a valid database with the old tables)', backups.length >= 1 && (() => {
    const b = new Database(path.join(newDir, 'backups', backups[0]), { readonly: true });
    const n = b.prepare("SELECT count(*) c FROM sqlite_master WHERE type = 'table'").get().c; const g = b.prepare('SELECT count(*) c FROM gl_entries').get().c; b.close(); return n === tables0 && g === glCount0;
  })(), backups.join(','));
  const after = hashes(app.db);
  const changed = Object.keys(before).filter((t) => t !== 'schema_migrations' && t !== 'document_series' && before[t].h !== after[t].h);
  check(`all ${Object.keys(before).length - 2} previous tables unchanged (row-level sha256): ledger, treasury, purchasing, inventory`, changed.length === 0, changed.join(','));
  const newTables = Object.keys(after).filter((t) => !before[t]);
  check('new tables are the fixed-asset tables only (18)', newTables.every((t) => t.startsWith('fa_')) && newTables.length === 18, newTables.join(','));
  const series1 = app.db.prepare('SELECT * FROM document_series ORDER BY id').all();
  check('document series: previous rows identical, 5 fixed-asset series added', JSON.stringify(series1.slice(0, series0.length)) === JSON.stringify(series0) && series1.length === series0.length + 5);
  check('no ledger entry added; historical ledger lines untouched', app.db.prepare('SELECT count(*) c FROM gl_entries').get().c === glCount0);
  const bs1 = app.services.financialStatements.balanceSheet(ctx0, { asOf: '2026-11-30' });
  const tb1 = JSON.stringify(app.services.ledgerReports.trialBalance(ctx0, { from: '2026-01-01', to: '2026-11-30', branch: 'all', level: '15' }).rows.map((r) => [r.code, r.closing.net]));
  check('balance sheet and trial balance identical after upgrade', bs1.balanced && bs1.totalAssets.values[0].value === bs0.totalAssets.values[0].value && tb1 === tb0);
  check('ledger + inventory + purchasing + treasury (+ fixed assets) integrity ok after upgrade', app.services.ledger.integrity().ok, JSON.stringify(app.services.ledger.integrity().problems.slice(0, 3)));

  // ── 3) دورة أصول على القاعدة المرقّاة ──
  const c = H1.client(base);
  ok(await c.login(H1.ADMIN.username, H1.ADMIN.password));
  const bvg = ok(await c.get('/api/cash-bank/reports/book-vs-gl'));
  check('treasury: book = ledger after upgrade; approved reconciliation intact', bvg.ok === true && ok(await c.get(`/api/cash-bank/reconciliations/${rec.id}`)).status === 'approved');
  const acc = (b) => c.post('/api/accounts', b).then(ok);
  const g = seed.groups;
  const machinery = await acc({ code: '1501', nameAr: 'آلات', nameEn: 'Machinery', parentId: g.assets.id });
  const accum = await acc({ code: '1502', nameAr: 'مجمع إهلاك', nameEn: 'Accumulated depreciation', parentId: g.assets.id });
  const exp = await acc({ code: '6601', nameAr: 'مصروف إهلاك', nameEn: 'Depreciation', parentId: g.expenses.id });
  const disp = await acc({ code: '4401', nameAr: 'أرباح بيع أصول', nameEn: 'Disposal gain', parentId: g.revenue.id });
  const recv = await acc({ code: '1595', nameAr: 'مدينو بيع أصول', nameEn: 'Asset sale receivable', parentId: g.assets.id });
  ok(await c.put('/api/fixed-assets/settings', { accounts: { disposalClearingAccountId: recv.id } }));
  const cat = ok(await c.post('/api/fixed-assets/categories', { code: 'MACH', nameAr: 'آلات', nameEn: 'Machinery', method: 'straight_line', usefulLifeMonths: 60, assetAccountId: machinery.id, accumAccountId: accum.id, expenseAccountId: exp.id, disposalAccountId: disp.id }));
  const asset = ok(await c.post('/api/fixed-assets/assets', { code: 'UPG-M1', nameAr: 'آلة', nameEn: 'Machine', categoryId: cat.id, branchId: seed.hq.id }));
  const ad = ok(await c.post('/api/fixed-assets/acquisitions', { assetId: asset.id, docDate: '2026-01-01', readyDate: '2026-01-01', amount: '12000', counterAccountId: seed.A.opening.id }));
  ok(await c.post(`/api/fixed-assets/acquisitions/${ad.id}/post`, {}));
  const run = ok(await c.post('/api/fixed-assets/depreciation/runs', { period: '2026-10' }));
  const dd = ok(await c.post('/api/fixed-assets/disposals', { assetId: asset.id, docDate: '2026-11-15', disposalReason: 'sale', proceeds: '10500' }));
  const dp = ok(await c.post(`/api/fixed-assets/disposals/${dd.id}/post`, {})).document;
  const recon = ok(await c.get('/api/fixed-assets/reports/gl-reconciliation'));
  check('fixed-asset cycle on the upgraded database (acquire → depreciate 10 months → sell) and register = ledger', run.total === '2000' && dp.details.depreciationToDate === '100' && recon.ok === true,
    `${run.total} / ${dp.details.gain} / ${recon.ok}`);
  const bs2 = app.services.financialStatements.balanceSheet(ctx0, { asOf: '2026-11-30' });
  const cf = app.services.financialStatements.cashFlow(ctx0, { from: '2026-01-01', to: '2026-11-30' });
  check('balance sheet balanced and cash flow proof holds with fixed-asset entries', bs2.balanced && bs2.reconciliation.ok && cf.reconciliation.ok);
  check('integrity ok after fixed-asset postings; treasury and purchasing untouched', app.services.ledger.integrity().ok && hashes(app.db).trs_moves.h === before.trs_moves.h && hashes(app.db).pur_payments.h === before.pur_payments.h);
  await app.close();
  const app2 = await createApp({ config: loadConfig({ dataDir: newDir, port: 0 }), logger: H1.silent });
  check('restart applies no migration (re-run is safe) and integrity holds', app2.db.prepare('SELECT count(*) c FROM schema_migrations').get().c === migs1.length && app2.services.ledger.integrity().ok);
  await app2.close();
  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
