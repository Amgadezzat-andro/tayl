'use strict';
/*
 * اختبار الترقية من 1.0.0 إلى 1.1.0 على قاعدة اختبارية (ليس ضمن npm test؛ لا يلمس data/tayl.db أبدًا).
 *  1) بنسخة 1.0.0 الفعلية (مستخرجة من Git): قاعدة ببيانات المراحل 1–9 (مخزون، مشتريات ودفعات موردين، سندات خزينة منها
 *     قبض من «عميل» على حساب ذمم مدينة بالطريقة القديمة، تحويل، شيك، أصل ثابت وإهلاك).
 *  2) بنسخة 1.1.0 على نسخة من القاعدة: نسخة احتياطية تلقائية، ترحيل المبيعات وحده، بصمة كل جدول سابق بلا تغيير (منها gl_entries
 *     والمخزون والخزينة والمشتريات والأصول)، سلاسل الترقيم السابقة كما هي + 8، لا قيد جديد، الميزانية وميزان المراجعة كما هما،
 *     سلامة الأستاذ، ثم دورة مبيعات كاملة (عميل ← أمر ← تسليم ← فاتورة ← مردود ← تحصيل) ومطابقة دفتر العملاء مع الأستاذ
 *     (القبض القديم يظهر في «مصادر أخرى» ولا يُخفى)، والقوائم المالية، وإعادة التشغيل بلا ترحيلات.
 * التشغيل:
 *   git archive a66222e --prefix=v100/ | tar -x -C <dir> && ln -s "$PWD/node_modules" <dir>/v100/node_modules
 *   node tests/upgrade/from-1.0.0.js <dir>/v100 <workdir>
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
  const oldDir = path.join(WORK, 'v100-data'); const newDir = path.join(WORK, 'v110-data');
  fs.mkdirSync(oldDir, { recursive: true });
  process.env.TAYL_TEST = '1'; process.env.TAYL_TEST_TODAY = '2026-11-30';

  // ── 1) بيانات 1.0.0 (المراحل 1–9) ──
  const H0 = require(path.join(OLD, 'tests/helpers'));
  const F0 = require(path.join(OLD, 'tests/fa-helpers'));
  const T0 = require(path.join(OLD, 'tests/trs-helpers'));
  const I0 = require(path.join(OLD, 'tests/inv-helpers'));
  const s0 = await H0.startReady({ config: { dataDir: oldDir } });
  const seed = await F0.seedFa(s0);
  const a0 = s0.admin;
  const legacyAr = ok(await a0.post('/api/accounts', { code: '1210', nameAr: 'عملاء (قبل المرحلة 10)', nameEn: 'Customers (pre-phase 10)', parentId: seed.groups.assets.id }));
  // قيد يومي يدوي بإيراد آجل على الذمم ثم قبض من «عميل» على الحساب نفسه (الطريقة الوحيدة قبل وحدة المبيعات)
  const je = ok(await a0.post('/api/journal', { branchId: seed.hq.id, entryDate: '2026-10-01', description: 'مبيعات آجلة قبل وحدة المبيعات', lines: [{ accountId: legacyAr.id, debit: '3000' }, { accountId: seed.acc.sales.id, credit: '3000' }] }));
  ok(await a0.post(`/api/journal/${je.id}/post`, {}));
  await T0.post(s0, 'receipt', { treasuryId: seed.TR.egp.id, voucherDate: '2026-11-03', partyType: 'customer', partyName: 'عميل قديم', purpose: 'تحصيل', method: 'transfer', reference: 'UPG-CUS', amount: '1000', counterAccountId: legacyAr.id });
  await I0.postNewDoc(s0, { docType: 'receipt', warehouseId: seed.W.raw.id, docDate: '2026-02-01', counterAccountId: seed.A.grni.id, lines: [{ itemId: seed.I.sugar.id, qty: '500', unitCost: '10' }] });
  await F0.acquired(s0, seed, { code: 'UPG-A1', cost: '12000', date: '2026-01-01' });
  const version0 = (await (await fetch(s0.base + '/api/system/info')).json()).version;
  const ctx0 = { user: { id: 1, isSuperAdmin: true }, access: { allBranches: true, can: () => true, assertBranch() {}, branchAllowed: () => true, branchIds: () => [], scope: () => ({ all: true, ids: null }), sqlFilter: () => ({ sql: '1 = 1', params: [] }) } };
  const bs0 = s0.app.services.financialStatements.balanceSheet(ctx0, { asOf: '2026-11-30' });
  const glCount0 = s0.app.db.prepare('SELECT count(*) c FROM gl_entries').get().c;
  const tb0 = JSON.stringify(s0.app.services.ledgerReports.trialBalance(ctx0, { from: '2026-01-01', to: '2026-11-30', branch: 'all', level: '15' }).rows.map((r) => [r.code, r.closing.net]));
  await s0.app.close();
  check('v1.0.0 database seeded with phases 1–9 data (inventory, purchasing, treasury incl. a legacy customer receipt, fixed asset)', version0 === '1.0.0', version0);

  // ── 2) الترقية بنسخة 1.1.0 ──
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
  check('only the sales migration is applied', JSON.stringify(added) === JSON.stringify(['sales/0001_sales']), added.join(','));
  const backups = fs.existsSync(path.join(newDir, 'backups')) ? fs.readdirSync(path.join(newDir, 'backups')).filter((f) => f.endsWith('.db')) : [];
  check('automatic backup taken before migrating (and it opens as a valid database with the old tables)', backups.length >= 1 && (() => {
    const b = new Database(path.join(newDir, 'backups', backups[0]), { readonly: true });
    const n = b.prepare("SELECT count(*) c FROM sqlite_master WHERE type = 'table'").get().c; const g = b.prepare('SELECT count(*) c FROM gl_entries').get().c; b.close(); return n === tables0 && g === glCount0;
  })(), backups.join(','));
  const after = hashes(app.db);
  const changed = Object.keys(before).filter((t) => t !== 'schema_migrations' && t !== 'document_series' && before[t].h !== after[t].h);
  check(`all ${Object.keys(before).length - 2} previous tables unchanged (row-level sha256): ledger, inventory, purchasing, treasury, fixed assets`, changed.length === 0, changed.join(','));
  const newTables = Object.keys(after).filter((t) => !before[t]);
  check('new tables are the sales tables only (21)', newTables.every((t) => t.startsWith('sal_')) && newTables.length === 21, `${newTables.length}: ${newTables.join(',')}`);
  const series1 = app.db.prepare('SELECT * FROM document_series ORDER BY id').all();
  check('document series: previous rows identical, 8 sales series added', JSON.stringify(series1.slice(0, series0.length)) === JSON.stringify(series0) && series1.length === series0.length + 8);
  check('no ledger entry added; historical ledger lines untouched', app.db.prepare('SELECT count(*) c FROM gl_entries').get().c === glCount0);
  const bs1 = app.services.financialStatements.balanceSheet(ctx0, { asOf: '2026-11-30' });
  const tb1 = JSON.stringify(app.services.ledgerReports.trialBalance(ctx0, { from: '2026-01-01', to: '2026-11-30', branch: 'all', level: '15' }).rows.map((r) => [r.code, r.closing.net]));
  check('balance sheet and trial balance identical after upgrade', bs1.balanced && bs1.totalAssets.values[0].value === bs0.totalAssets.values[0].value && tb1 === tb0);
  check('ledger + inventory + purchasing + treasury + fixed assets (+ sales) integrity ok after upgrade', app.services.ledger.integrity().ok, JSON.stringify(app.services.ledger.integrity().problems.slice(0, 3)));

  // ── 3) دورة مبيعات على القاعدة المرقّاة ──
  const c = H1.client(base);
  ok(await c.login(H1.ADMIN.username, H1.ADMIN.password));
  const B = '/api/sales';
  const acc = (b) => c.post('/api/accounts', b).then(ok);
  const g = seed.groups;
  const gdni = await acc({ code: '1206', nameAr: 'بضاعة مسلّمة غير مفوترة', nameEn: 'Goods delivered not invoiced', parentId: g.assets.id });
  const outVat = await acc({ code: '2130', nameAr: 'ضريبة مخرجات', nameEn: 'Output VAT', parentId: g.liab.id });
  const ret = await acc({ code: '4105', nameAr: 'مردودات المبيعات', nameEn: 'Sales returns', parentId: g.revenue.id });
  const disc = await acc({ code: '4106', nameAr: 'خصم مسموح به', nameEn: 'Discount allowed', parentId: g.revenue.id });
  ok(await c.put(`${B}/settings`, { arAccountId: legacyAr.id, salesAccountId: seed.acc.sales.id, returnsAccountId: ret.id, discountAccountId: disc.id, gdniAccountId: gdni.id, orderApproval: false }));
  const vat = ok(await c.post(`${B}/tax-codes`, { code: 'VAT14', nameAr: 'ضريبة 14٪', nameEn: 'VAT 14%', rate: '14', accountId: outVat.id }));
  const cus = ok(await c.post(`${B}/customers`, { code: 'UPG-C1', nameAr: 'عميل بعد الترقية', nameEn: 'Post-upgrade customer', customerType: 'company', currencyId: seed.egp.id }));
  const o = ok(await c.post(`${B}/orders`, { customerId: cus.id, branchId: seed.hq.id, orderDate: '2026-11-10', warehouseId: seed.W.raw.id, lines: [{ itemId: seed.I.sugar.id, qty: '100', unitPrice: '25', taxCodeId: vat.id }] }));
  ok(await c.post(`${B}/orders/${o.id}/approve`, {}));
  const d = ok(await c.post(`${B}/orders/${o.id}/delivery`, { warehouseId: seed.W.raw.id, deliveryDate: '2026-11-11' }));
  ok(await c.post(`${B}/deliveries/${d.id}/post`, {}));
  const inv = ok(await c.post(`${B}/invoices/${ok(await c.post(`${B}/deliveries/${d.id}/invoice`, { invoiceDate: '2026-11-12' })).id}/post`, {})).document;
  const r = ok(await c.post(`${B}/invoices/${inv.id}/return`, { returnDate: '2026-11-13', reason: 'عيب', warehouseId: seed.W.raw.id, lines: [{ invoiceLineId: inv.lines[0].id, qty: '10' }] }));
  ok(await c.post(`${B}/returns/${r.id}/post`, {}));
  const rc = ok(await c.post(`${B}/receipts`, { customerId: cus.id, treasuryId: seed.TR.egp.id, receiptDate: '2026-11-14', method: 'transfer', reference: 'UPG-R1', amount: '1000', allocations: [{ invoiceId: inv.id, amount: '1000' }] }));
  ok(await c.post(`${B}/receipts/${rc.id}/post`, {}));
  const iv = ok(await c.get(`${B}/invoices/${inv.id}`));
  check('sales cycle on the upgraded database (order → delivery → invoice → return → receipt)', iv.total === '2850' && iv.outstanding === '1565' && iv.totalCost === '1000', `${iv.total} / ${iv.outstanding} / ${iv.totalCost}`);
  const recon = ok(await c.get(`${B}/reports/reconciliation`));
  const arRow = recon.rows.find((x) => x.account === '1210');
  check('customer subledger = ledger; pre-upgrade entries on the same account shown under "other sources" (not hidden)', recon.reconciled === true && arRow && arRow.glOther === '2000' && arRow.subledger === '1565',
    JSON.stringify(arRow));
  check('treasury: book = ledger after the customer receipt (one voucher, no parallel journal)', ok(await c.get('/api/cash-bank/reports/book-vs-gl')).ok === true
    && app.db.prepare("SELECT count(*) n FROM trs_vouchers WHERE party_type = 'customer' AND status = 'posted'").get().n === 2);
  const bs2 = app.services.financialStatements.balanceSheet(ctx0, { asOf: '2026-11-30' });
  const cf = app.services.financialStatements.cashFlow(ctx0, { from: '2026-01-01', to: '2026-11-30' });
  check('balance sheet balanced and cash flow proof holds with sales entries', bs2.balanced && bs2.reconciliation.ok && cf.reconciliation.ok);
  check('integrity ok after sales postings; fixed assets and purchasing untouched', app.services.ledger.integrity().ok && hashes(app.db).fa_txns.h === before.fa_txns.h && hashes(app.db).pur_payments.h === before.pur_payments.h);
  await app.close();
  const app2 = await createApp({ config: loadConfig({ dataDir: newDir, port: 0 }), logger: H1.silent });
  check('restart applies no migration (re-run is safe) and integrity holds', app2.db.prepare('SELECT count(*) c FROM schema_migrations').get().c === migs1.length && app2.services.ledger.integrity().ok);
  await app2.close();
  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
