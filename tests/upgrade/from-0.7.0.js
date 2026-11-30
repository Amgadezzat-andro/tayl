'use strict';
/*
 * اختبار الترقية من 0.7.0 إلى 0.8.0 على قاعدة اختبارية (ليس ضمن npm test؛ لا يلمس data/tayl.db أبدًا).
 *  1) بنسخة 0.7.0 الفعلية (مستخرجة من Git): قاعدة ببيانات المراحل 1–6 (سنوات، دليل حسابات، عملات، قيود، مخازن وأصناف،
 *     أذون إضافة وصرف وتحويل بقيودها، دفعات وصلاحيات).
 *  2) بنسخة 0.8.0: نسخة من تلك القاعدة ⇒ نسخة احتياطية تلقائية، ترحيل المشتريات وحده، بصمة كل جدول سابق دون تغيير
 *     (سلاسل الترقيم: الصفوف السابقة كما هي + 11 سلسلة)، التقييم والأستاذ والقوائم المالية كما كانت، سلامة الأستاذ والمخزون،
 *     ثم دورة مشتريات كاملة (أمر ← استلام عبر محرك المخزون ← فاتورة ← سداد) على القاعدة المرقّاة ومطابقتها، وإعادة التشغيل بلا ترحيلات.
 * التشغيل:
 *   git archive 7d139c1 --prefix=v070/ | tar -x -C <dir> && ln -s "$PWD/node_modules" <dir>/v070/node_modules
 *   node tests/upgrade/from-0.7.0.js <dir>/v070 <workdir>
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
  const oldDir = path.join(WORK, 'v070-data'); const newDir = path.join(WORK, 'v080-data');
  fs.mkdirSync(oldDir, { recursive: true });

  // ── 1) بيانات 0.7.0 (المراحل 1–6) ──
  const H0 = require(path.join(OLD, 'tests/helpers'));
  const I0 = require(path.join(OLD, 'tests/inv-helpers'));
  const s0 = await H0.startReady({ config: { dataDir: oldDir } });
  const seed = await I0.seedInv(s0);
  await I0.receipt(s0, seed, { date: '2026-02-01', lines: [{ itemId: seed.I.sugar.id, qty: '100', unitCost: '10' }, { itemId: seed.I.milk.id, qty: '20', unitCost: '50', batchNo: 'UPG-B1', expiryDate: '2027-01-01' }] });
  await I0.issue(s0, seed, { date: '2026-02-05', lines: [{ itemId: seed.I.sugar.id, qty: '30' }] });
  await I0.postNewDoc(s0, { docType: 'transfer_out', warehouseId: seed.W.raw.id, toWarehouseId: seed.W.alx.id, docDate: '2026-02-06', lines: [{ itemId: seed.I.sugar.id, qty: '10' }] });
  const version0 = (await (await fetch(s0.base + '/api/system/info')).json()).version;
  const ctx0 = { user: { id: 1, isSuperAdmin: true }, access: { allBranches: true, can: () => true, assertBranch() {}, branchAllowed: () => true, branchIds: () => [], scope: () => ({ all: true, ids: null }), sqlFilter: () => ({ sql: '1 = 1', params: [] }) } };
  const bs0 = s0.app.services.financialStatements.balanceSheet(ctx0, { asOf: '2026-02-28' });
  const val0 = s0.app.services.inventory.reports.run(ctx0, 'valuation', {}).totals.value;
  await s0.app.close();
  check('v0.7.0 database seeded with phases 1–6 data (inventory receipts, issues, branch transfer)', version0 === '0.7.0', version0);

  // ── 2) الترقية بنسخة 0.8.0 على نسخة من القاعدة ──
  fs.mkdirSync(newDir, { recursive: true });
  fs.copyFileSync(path.join(oldDir, 'tayl.db'), path.join(newDir, 'tayl.db'));
  const Database = require(path.join(NEW, 'node_modules/better-sqlite3'));
  const raw0 = new Database(path.join(newDir, 'tayl.db'), { readonly: true });
  const before = hashes(raw0);
  const series0 = raw0.prepare('SELECT * FROM document_series ORDER BY id').all();
  const migs0 = raw0.prepare('SELECT module, id FROM schema_migrations').all().map((m) => `${m.module}/${m.id}`);
  raw0.close();
  const H1 = require(path.join(NEW, 'tests/helpers'));
  const { loadConfig } = require(path.join(NEW, 'server/core/config'));
  const { createApp } = require(path.join(NEW, 'server/app'));
  const app = await createApp({ config: loadConfig({ dataDir: newDir, port: 0 }), logger: H1.silent });
  const { port } = await app.listen();
  const base = `http://127.0.0.1:${port}`;
  const migs1 = app.db.prepare('SELECT module, id FROM schema_migrations').all().map((m) => `${m.module}/${m.id}`);
  check('only the purchasing migration is applied', JSON.stringify(migs1.filter((m) => !migs0.includes(m))) === JSON.stringify(['purchasing/0001_purchasing']), migs1.filter((m) => !migs0.includes(m)).join(','));
  const backups = fs.existsSync(path.join(newDir, 'backups')) ? fs.readdirSync(path.join(newDir, 'backups')).filter((f) => f.endsWith('.db')) : [];
  check('automatic backup taken before migrating', backups.length >= 1, backups.join(','));
  const after = hashes(app.db);
  const changed = Object.keys(before).filter((t) => t !== 'schema_migrations' && t !== 'document_series' && before[t].h !== after[t].h);
  check(`all ${Object.keys(before).length - 2} previous tables unchanged (row-level sha256)`, changed.length === 0, changed.join(','));
  const series1 = app.db.prepare('SELECT * FROM document_series ORDER BY id').all();
  check('document series: previous rows identical, 11 purchasing series added', JSON.stringify(series1.slice(0, series0.length)) === JSON.stringify(series0) && series1.length === series0.length + 11);
  const bs1 = app.services.financialStatements.balanceSheet(ctx0, { asOf: '2026-02-28' });
  check('balance sheet identical after upgrade (balanced, reconciled)', bs1.balanced && bs1.reconciliation.ok && bs1.totalAssets.values[0].value === bs0.totalAssets.values[0].value);
  check('inventory valuation identical after upgrade', app.services.inventory.reports.run(ctx0, 'valuation', {}).totals.value === val0, val0);
  check('ledger + inventory integrity ok after upgrade', app.services.ledger.integrity().ok);

  // ── 3) دورة مشتريات على القاعدة المرقّاة ──
  const c = H1.client(base);
  ok(await c.login(H1.ADMIN.username, H1.ADMIN.password));
  const acc = (b) => c.post('/api/accounts', b).then(ok);
  const advance = await acc({ code: '1301', nameAr: 'دفعات مقدمة', nameEn: 'Advances', parentId: seed.groups.assets.id });
  const priceVar = await acc({ code: '5102', nameAr: 'فروق أسعار', nameEn: 'Price variance', parentId: seed.groups.cogs.id });
  ok(await c.put('/api/purchasing/settings', { apAccountId: seed.acc.payable.id, advanceAccountId: advance.id, grniAccountId: seed.A.grni.id, priceVarianceAccountId: priceVar.id, requisitionApproval: false, orderApproval: false }));
  const sup = ok(await c.post('/api/purchasing/suppliers', { code: 'UPG-SUP', nameAr: 'مورد', nameEn: 'Supplier', supplierType: 'local', currencyId: seed.egp.id }));
  const tr = ok(await c.post('/api/treasuries', { code: 'UPG-CASH', nameAr: 'خزينة', nameEn: 'Cash', kind: 'cash', branchId: seed.hq.id, currencyId: seed.egp.id, accountId: seed.acc.cash.id }));
  const o = ok(await c.post('/api/purchasing/orders', { supplierId: sup.id, branchId: seed.hq.id, warehouseId: seed.W.raw.id, orderDate: '2026-02-10', directReason: 'اختبار الترقية',
    lines: [{ lineKind: 'item', itemId: seed.I.sugar.id, qty: '50', unitPrice: '12' }] }));
  const oa = ok(await c.post(`/api/purchasing/orders/${o.id}/submit`, {}));
  const rc = ok(await c.post(`/api/purchasing/orders/${o.id}/receipt`, { receiptDate: '2026-02-11' }));
  const rp = ok(await c.post(`/api/purchasing/receipts/${rc.id}/post`, {}));
  const inv = ok(await c.post('/api/purchasing/invoices/from-receipts', { receiptIds: [rc.id], supplierInvoiceNo: 'UPG-1', invoiceDate: '2026-02-12' }));
  const ip = ok(await c.post(`/api/purchasing/invoices/${inv.id}/post`, {}));
  const pp = ok(await c.post('/api/purchasing/payments', { supplierId: sup.id, branchId: seed.hq.id, treasuryId: tr.id, payDate: '2026-02-13', amount: '600', allocations: [{ invoiceId: inv.id, amount: '600' }] }));
  ok(await c.post(`/api/purchasing/payments/${pp.id}/post`, {}));
  check('purchasing cycle on the upgraded database (order → receipt via inventory engine → invoice → payment)', oa.status === 'approved' && rp.total === '600' && ip.document.status === 'posted' && ok(await c.get(`/api/purchasing/invoices/${inv.id}`)).outstanding === '0');
  const recon = ok(await c.get('/api/purchasing/reports/reconciliation'));
  const invRecon = ok(await c.get('/api/inventory/reports/gl-reconciliation'));
  check('supplier accounts, GRNI and inventory reconcile with the ledger after the cycle', recon.reconciled === true && invRecon.reconciled === true, JSON.stringify(recon.rows));
  const grniRow = recon.rows.find((r) => r.role === 'grni');
  check('pre-upgrade direct inventory receipts on the GRNI account are shown separately as other sources (2000), not hidden', recon.otherSources === true && grniRow.glOther === '2000' && grniRow.difference === '0', JSON.stringify(grniRow));
  const bs2 = app.services.financialStatements.balanceSheet(ctx0, { asOf: '2026-02-28' });
  const cf = app.services.financialStatements.cashFlow(ctx0, { from: '2026-01-01', to: '2026-02-28' });
  check('balance sheet still balanced and reconciled; cash flow proof holds with purchasing entries', bs2.balanced && bs2.reconciliation.ok && cf.reconciliation.ok);
  check('ledger integrity ok after purchasing postings', app.services.ledger.integrity().ok);
  await app.close();
  const app2 = await createApp({ config: loadConfig({ dataDir: newDir, port: 0 }), logger: H1.silent });
  check('restart applies no migration', app2.db.prepare('SELECT count(*) c FROM schema_migrations').get().c === migs1.length);
  await app2.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
