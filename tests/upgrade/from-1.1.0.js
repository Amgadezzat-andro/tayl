'use strict';
/*
 * اختبار الترقية من 1.1.0 إلى 1.2.0 على قاعدة اختبارية (ليس ضمن npm test؛ لا يلمس data/tayl.db أبدًا).
 *  1) بنسخة 1.1.0 الفعلية (مستخرجة من Git): قاعدة ببيانات المراحل 1–10 (مخزون، مشتريات، خزينة، أصول، ومبيعات: فاتورة مرحّلة وتسليم وتحصيل).
 *  2) بنسخة 1.2.0 على نسخة من القاعدة: نسخة احتياطية تلقائية، ترحيل التصنيع وحده، بصمة كل جدول سابق بلا تغيير (منها gl_entries
 *     وحركات المخزون والمبيعات)، سلاسل الترقيم السابقة كما هي + 9، لا قيد جديد، الميزانية وميزان المراجعة كما هما، سلامة الأستاذ والمخزون،
 *     ثم دورة إنتاج كاملة (منتج ← وصفة ← أمر ← صرف ← عمالة ← استلام ← إقفال) ومطابقة WIP مع الأستاذ، وإعادة التشغيل بلا ترحيلات.
 * التشغيل:
 *   git archive 2b00e20 --prefix=v110/ | tar -x -C <dir> && ln -s "$PWD/node_modules" <dir>/v110/node_modules
 *   node tests/upgrade/from-1.1.0.js <dir>/v110 <workdir>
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
  const oldDir = path.join(WORK, 'v110-data'); const newDir = path.join(WORK, 'v120-data');
  fs.mkdirSync(oldDir, { recursive: true });
  process.env.TAYL_TEST = '1'; process.env.TAYL_TEST_TODAY = '2026-11-30';

  // ── 1) بيانات 1.1.0 (المراحل 1–10) ──
  const H0 = require(path.join(OLD, 'tests/helpers'));
  const S0 = require(path.join(OLD, 'tests/sal-helpers'));
  const s0 = await H0.startReady({ config: { dataDir: oldDir } });
  const seed = await S0.seedSal(s0);
  const inv0 = await S0.postInvoice(s0, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-11-02', warehouseId: seed.W.raw.id, lines: [S0.L(seed, { qty: '20' })] });
  await S0.postReceipt(s0, { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, receiptDate: '2026-11-03', method: 'transfer', reference: 'UPG-110', amount: '200', allocations: [{ invoiceId: inv0.id, amount: '200' }] });
  const version0 = (await (await fetch(s0.base + '/api/system/info')).json()).version;
  const ctx0 = { user: { id: 1, isSuperAdmin: true }, access: { allBranches: true, can: () => true, assertBranch() {}, branchAllowed: () => true, branchIds: () => [], scope: () => ({ all: true, ids: null }), sqlFilter: () => ({ sql: '1 = 1', params: [] }) } };
  const bs0 = s0.app.services.financialStatements.balanceSheet(ctx0, { asOf: '2026-11-30' });
  const glCount0 = s0.app.db.prepare('SELECT count(*) c FROM gl_entries').get().c;
  const moves0 = s0.app.db.prepare('SELECT count(*) c FROM inv_moves').get().c;
  const tb0 = JSON.stringify(s0.app.services.ledgerReports.trialBalance(ctx0, { from: '2026-01-01', to: '2026-11-30', branch: 'all', level: '15' }).rows.map((r) => [r.code, r.closing.net]));
  await s0.app.close();
  check('v1.1.0 database seeded with phases 1–10 data (inventory, purchasing, treasury, sales invoice + delivery + receipt)', version0 === '1.1.0', version0);

  // ── 2) الترقية بنسخة 1.2.0 ──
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
  check('only the manufacturing migration is applied', JSON.stringify(added) === JSON.stringify(['manufacturing/0001_manufacturing']), added.join(','));
  const backups = fs.existsSync(path.join(newDir, 'backups')) ? fs.readdirSync(path.join(newDir, 'backups')).filter((f) => f.endsWith('.db')) : [];
  check('automatic backup taken before migrating (opens with the old tables and ledger)', backups.length >= 1 && (() => {
    const b = new Database(path.join(newDir, 'backups', backups[0]), { readonly: true });
    const n = b.prepare("SELECT count(*) c FROM sqlite_master WHERE type = 'table'").get().c; const g = b.prepare('SELECT count(*) c FROM gl_entries').get().c; b.close(); return n === tables0 && g === glCount0;
  })(), backups.join(','));
  const after = hashes(app.db);
  const changed = Object.keys(before).filter((t) => t !== 'schema_migrations' && t !== 'document_series' && before[t].h !== after[t].h);
  check(`all ${Object.keys(before).length - 2} previous tables unchanged (row-level sha256): ledger, inventory moves, purchasing, treasury, fixed assets, sales`, changed.length === 0, changed.join(','));
  const newTables = Object.keys(after).filter((t) => !before[t]);
  check('new tables are the manufacturing tables only (mfg_*, 25)', newTables.every((t) => t.startsWith('mfg_')) && newTables.length === 25, `${newTables.length}`);
  const series1 = app.db.prepare('SELECT * FROM document_series ORDER BY id').all();
  check('document series: previous rows identical, 9 manufacturing series added', JSON.stringify(series1.slice(0, series0.length)) === JSON.stringify(series0) && series1.length === series0.length + 9);
  check('no ledger entry and no stock movement added', app.db.prepare('SELECT count(*) c FROM gl_entries').get().c === glCount0 && app.db.prepare('SELECT count(*) c FROM inv_moves').get().c === moves0);
  const bs1 = app.services.financialStatements.balanceSheet(ctx0, { asOf: '2026-11-30' });
  const tb1 = JSON.stringify(app.services.ledgerReports.trialBalance(ctx0, { from: '2026-01-01', to: '2026-11-30', branch: 'all', level: '15' }).rows.map((r) => [r.code, r.closing.net]));
  check('balance sheet and trial balance identical after upgrade', bs1.balanced && bs1.totalAssets.values[0].value === bs0.totalAssets.values[0].value && tb1 === tb0);
  check('ledger + inventory + sales (+ manufacturing) integrity ok after upgrade', app.services.ledger.integrity().ok, JSON.stringify(app.services.ledger.integrity().problems.slice(0, 3)));

  // ── 3) دورة إنتاج كاملة على القاعدة المرقّاة ──
  const c = H1.client(base);
  ok(await c.login(H1.ADMIN.username, H1.ADMIN.password));
  const B = '/api/manufacturing';
  const g = seed.groups;
  const acc = (b) => c.post('/api/accounts', b).then(ok);
  const wipA = await acc({ code: '1290', nameAr: 'إنتاج تحت التشغيل', nameEn: 'WIP', parentId: g.assets.id });
  const labA = await acc({ code: '2190', nameAr: 'عمالة محملة', nameEn: 'Applied labor', parentId: g.liab.id });
  const ohA = await acc({ code: '5290', nameAr: 'تكاليف محملة', nameEn: 'Applied overhead', parentId: g.cogs.id });
  const varA = await acc({ code: '5291', nameAr: 'فروق التكلفة', nameEn: 'Cost variance', parentId: g.cogs.id });
  ok(await c.put(`${B}/settings`, { wipAccountId: wipA.id, laborAppliedAccountId: labA.id, overheadAppliedAccountId: ohA.id, varianceAccountId: varA.id, orderApproval: false }));
  const wc = ok(await c.post(`${B}/work-centers`, { code: 'UPG-WC', nameAr: 'مركز', nameEn: 'Center', branchId: seed.hq.id, laborRate: '40', overheadBasis: 'labor_hours', overheadRate: '10' }));
  const stg = ok(await c.post(`${B}/stages`, { code: 'UPG-S', nameAr: 'مرحلة', nameEn: 'Stage', workCenterId: wc.id }));
  const grp = ok(await c.post('/api/inventory/groups', { code: 'UPG-FG', nameAr: 'منتجات', nameEn: 'Products', defaultItemType: 'finished_good' }));
  const kg = app.db.prepare("SELECT id FROM units WHERE code = 'KG'").get().id;
  const it = ok(await c.post('/api/inventory/items', { code: 'UPG-JAM', nameAr: 'مربى', nameEn: 'Jam', groupId: grp.id, baseUnitId: kg, itemType: 'finished_good' }));
  ok(await c.post(`${B}/products`, { itemId: it.id, mfgRole: 'finished', defaultWarehouseId: seed.W.fg.id }));
  const bom = ok(await c.post(`${B}/boms`, { productItemId: it.id, validFrom: '2026-11-01', outputQty: '1', lines: [{ itemId: seed.I.sugar.id, qty: '2' }], operations: [{ seq: 10, stageId: stg.id, laborHours: '0.5' }] }));
  ok(await c.post(`${B}/boms/${bom.id}/approve`, {}));
  const o = ok(await c.post(`${B}/orders`, { branchId: seed.hq.id, productItemId: it.id, qtyRequired: '10', orderDate: '2026-11-20', sourceWarehouseId: seed.W.raw.id, outputWarehouseId: seed.W.fg.id }));
  const iss = ok(await c.post(`${B}/materials`, { orderId: o.id, docDate: '2026-11-20', fromStandard: true }));
  const ip = ok(await c.post(`${B}/materials/${iss.id}/post`, { idempotencyKey: key() }));
  ok(await c.post(`${B}/time`, { orderId: o.id, operationId: o.operations[0].id, entryDate: '2026-11-20', laborHours: '5', idempotencyKey: key() }));
  const rc = ok(await c.post(`${B}/receipts`, { orderId: o.id, receiptDate: '2026-11-21', isFinal: true, lines: [{ qty: '10' }], idempotencyKey: key() }));
  const cl = ok(await c.post(`${B}/orders/${o.id}/close`, { idempotencyKey: key() }));
  // سكر 20 كجم × 10 = 200 + عمالة 5×40 = 200 + تحميل 5×10 = 50 ⇒ 450 ⇒ 45 للكيلو
  check('production cycle on the upgraded database (BOM → order → issue → labor → receipt → close)', ip.value === '200' && rc.stockValue === '450' && rc.unitCost === '45' && cl.document.status === 'closed',
    `${ip.value} / ${rc.stockValue} / ${rc.unitCost} / ${cl.document.status}`);
  const recon = ok(await c.get(`${B}/reports/reconciliation`));
  check('WIP subledger = ledger after the cycle (zero balance)', recon.reconciled === true && recon.rows.every((r) => r.gl === '0' && r.subledger === '0'), JSON.stringify(recon.rows));
  check('inventory valuation = ledger (engine verify)', app.services.inventory.documents.verify().ok);
  const bs2 = app.services.financialStatements.balanceSheet(ctx0, { asOf: '2026-11-30' });
  const cf = app.services.financialStatements.cashFlow(ctx0, { from: '2026-01-01', to: '2026-11-30' });
  check('balance sheet balanced and cash flow proof holds with manufacturing entries', bs2.balanced && bs2.reconciliation.ok && cf.reconciliation.ok);
  const h2 = hashes(app.db);
  check('integrity ok after manufacturing postings; sales, purchasing and fixed assets untouched', app.services.ledger.integrity().ok && h2.sal_invoices.h === before.sal_invoices.h
    && h2.pur_payments.h === before.pur_payments.h && h2.fa_txns.h === before.fa_txns.h);
  await app.close();
  const app2 = await createApp({ config: loadConfig({ dataDir: newDir, port: 0 }), logger: H1.silent });
  check('restart applies no migration (re-run is safe) and integrity holds', app2.db.prepare('SELECT count(*) c FROM schema_migrations').get().c === migs1.length && app2.services.ledger.integrity().ok);
  await app2.close();
  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
