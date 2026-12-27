'use strict';
/*
 * اختبار الترقية من 1.2.1 إلى 1.3.0 على قاعدة اختبارية (ليس ضمن npm test؛ لا يلمس data/tayl.db أبدًا).
 *  1) بنسخة 1.2.1 الفعلية (مستخرجة من Git، 897a2b6): قاعدة ببيانات المراحل 1–12 (مخزون، مشتريات ودفعة مقدمة لمورد، خزينة،
 *     مبيعات: فاتورة وتحصيل زائد غير مخصص، تصنيع: دورة كاملة).
 *  2) بنسخة 1.3.0 على نسخة من القاعدة: نسخة احتياطية تلقائية (محمية من الحذف الدوري)، ترحيلات الإصدار فقط، بصمة كل جدول سابق بلا تغيير
 *     عدا جدولي الدفترين الفرعيين اللذين أُعيد بناؤهما (نفس الصفوف حرفيًا؛ pur_ap_entries + عمود gl_source = 'purchasing')، لا قيد جديد،
 *     الميزانية وميزان المراجعة كما هما، فحص السلامة سليم، ثم رد مبلغ لعميل واسترداد من مورد على البيانات القديمة، وإعادة التشغيل بلا ترحيلات.
 * التشغيل:
 *   git archive 897a2b6 --prefix=v121/ | tar -x -C <dir> && ln -s "$PWD/node_modules" <dir>/v121/node_modules
 *   node tests/upgrade/from-1.2.1.js <dir>/v121 <workdir>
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
const hashRows = (rows) => crypto.createHash('sha256').update(rows.map((r) => JSON.stringify(r)).sort().join('\n')).digest('hex');
function hashes(db) {
  const out = {};
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    const rows = db.prepare(`SELECT * FROM "${name}"`).all();
    out[name] = { n: rows.length, h: hashRows(rows) };
  }
  return out;
}

(async () => {
  fs.rmSync(WORK, { recursive: true, force: true });
  const oldDir = path.join(WORK, 'v121-data'); const newDir = path.join(WORK, 'v130-data');
  fs.mkdirSync(oldDir, { recursive: true });
  process.env.TAYL_TEST = '1'; process.env.TAYL_TEST_TODAY = '2026-11-30';

  // ── 1) بيانات 1.2.1 ──
  const H0 = require(path.join(OLD, 'tests/helpers'));
  const S0 = require(path.join(OLD, 'tests/sal-helpers'));
  const M0 = require(path.join(OLD, 'tests/mfg-helpers'));
  const s0 = await H0.startReady({ config: { dataDir: oldDir } });
  const seed = await M0.seedMfg(s0);
  const a0 = s0.admin;
  const inv0 = await S0.postInvoice(s0, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-11-02', warehouseId: seed.W.raw.id, lines: [S0.L(seed, { qty: '20' })] });
  await S0.postReceipt(s0, { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, receiptDate: '2026-11-03', method: 'transfer', reference: 'UPG-121', amount: '200', allocations: [{ invoiceId: inv0.id, amount: '200' }] });
  const over = await S0.postReceipt(s0, { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, receiptDate: '2026-11-04', method: 'cash', amount: '300' });
  const adv = ok(await a0.post('/api/purchasing/payments', { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: '2026-11-05', amount: '400', advanceReason: 'مقدم توريد', allocations: [] }));
  ok(await a0.post(`/api/purchasing/payments/${adv.id}/post`, { idempotencyKey: key() }));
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
  check('v1.2.1 database seeded (inventory, purchasing advance, treasury, sales invoice + unallocated receipt, production cycle), integrity ok', version0 === '1.2.1' && integ0.ok, `${version0} integrity=${integ0.ok} ${JSON.stringify(integ0.problems.slice(0, 2))}`);

  // ── 2) الترقية بنسخة 1.3.0 ──
  fs.mkdirSync(newDir, { recursive: true });
  fs.copyFileSync(path.join(oldDir, 'tayl.db'), path.join(newDir, 'tayl.db'));
  const Database = require(path.join(NEW, 'node_modules/better-sqlite3'));
  const raw0 = new Database(path.join(newDir, 'tayl.db'), { readonly: true });
  const before = hashes(raw0);
  const ap0 = raw0.prepare('SELECT * FROM pur_ap_entries').all();
  const series0 = raw0.prepare('SELECT * FROM document_series ORDER BY id').all();
  const migs0 = raw0.prepare('SELECT module, id FROM schema_migrations').all().map((m) => `${m.module}/${m.id}`);
  raw0.close();
  const H1 = require(path.join(NEW, 'tests/helpers'));
  const { loadConfig } = require(path.join(NEW, 'server/core/config'));
  const { createApp } = require(path.join(NEW, 'server/app'));
  const backup = require(path.join(NEW, 'server/core/backup'));
  const app = await createApp({ config: loadConfig({ dataDir: newDir, port: 0 }), logger: H1.silent });
  const { port } = await app.listen();
  const base = `http://127.0.0.1:${port}`;
  const migs1 = app.db.prepare('SELECT module, id FROM schema_migrations').all().map((m) => `${m.module}/${m.id}`);
  const added = migs1.filter((m) => !migs0.includes(m)).sort();
  const expected = ['inventory/0003_control_account_indexes', 'purchasing/0002_supplier_refunds', 'purchasing/0003_supplier_payment_cheques', 'sales/0002_customer_refunds'];
  check('only the v1.3.0 migrations are applied', JSON.stringify(added) === JSON.stringify(expected), added.join(','));
  const backups = fs.existsSync(path.join(newDir, 'backups')) ? fs.readdirSync(path.join(newDir, 'backups')).filter((f) => f.endsWith('.db')) : [];
  check('automatic pre-migration backup taken and protected from pruning (B3)', backups.length >= 1 && backups.every((f) => backup.isPreMigration(f)), backups.join(','));
  const after = hashes(app.db);
  const rebuilt = ['pur_ap_entries', 'sal_ar_entries', 'pur_payments'];
  const changed = Object.keys(before).filter((t) => !['schema_migrations', 'document_series', ...rebuilt].includes(t) && before[t].h !== after[t].h);
  check(`all ${Object.keys(before).length - 5} other previous tables unchanged (row-level sha256)`, changed.length === 0, changed.join(','));
  check('sal_ar_entries rebuilt with identical rows', before.sal_ar_entries.h === after.sal_ar_entries.h && before.sal_ar_entries.n === after.sal_ar_entries.n);
  const ap1 = app.db.prepare('SELECT * FROM pur_ap_entries').all();
  check('pur_ap_entries rebuilt: identical rows + gl_source = purchasing on every old row',
    ap1.length === ap0.length && ap1.every((r) => r.gl_source === 'purchasing') && hashRows(ap1.map(({ gl_source, ...r }) => r)) === hashRows(ap0), `${ap0.length}→${ap1.length}`);
  const pay0 = before.pur_payments; const pay1 = app.db.prepare('SELECT * FROM pur_payments').all();
  check('pur_payments: identical rows + new cheque columns empty (B6)', pay1.length === pay0.n && pay1.every((r) => r.cheque_no === null && r.voucher_id === null)
    && hashRows(pay1.map(({ cheque_no, cheque_bank, cheque_due_date, voucher_id, ...r }) => r)) === pay0.h);
  const newTables = Object.keys(after).filter((t) => !before[t]).sort();
  check('new tables: pur_refunds, pur_refund_lines, sal_refunds, sal_refund_lines only', JSON.stringify(newTables) === JSON.stringify(['pur_refund_lines', 'pur_refunds', 'sal_refund_lines', 'sal_refunds']), newTables.join(','));
  const series1 = app.db.prepare('SELECT * FROM document_series ORDER BY id').all();
  check('document series unchanged (refunds take the treasury voucher number)', JSON.stringify(series1) === JSON.stringify(series0));
  check('no ledger entry and no stock movement added by the upgrade', app.db.prepare('SELECT count(*) c FROM gl_entries').get().c === glCount0 && app.db.prepare('SELECT count(*) c FROM inv_moves').get().c === moves0);
  const bs1 = app.services.financialStatements.balanceSheet(ctx0, { asOf: '2026-11-30' });
  const tb1 = JSON.stringify(app.services.ledgerReports.trialBalance(ctx0, { from: '2026-01-01', to: '2026-11-30', branch: 'all', level: '15' }).rows.map((r) => [r.code, r.closing.net]));
  check('balance sheet and trial balance identical after upgrade', bs1.balanced && bs1.totalAssets.values[0].value === bs0.totalAssets.values[0].value && tb1 === tb0);
  const integ1 = app.services.ledger.integrity();
  check('integrity (incl. value + foreign-currency control reconciliation) ok on upgraded data', integ1.ok, JSON.stringify(integ1.problems.slice(0, 3)));

  // ── 3) مستندات 1.3.0 على البيانات القديمة ──
  const c = H1.client(base);
  ok(await c.login(H1.ADMIN.username, H1.ADMIN.password));
  const rf = await c.post('/api/sales/refunds', { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, refundDate: '2026-11-20', method: 'cash', reason: 'دفعة زائدة قبل الترقية', lines: [{ receiptId: over.id, amount: '300' }] });
  const rfp = rf.status === 200 ? await c.post(`/api/sales/refunds/${rf.body.id}/post`, { idempotencyKey: key() }) : rf;
  check('customer refund of a pre-upgrade unallocated receipt posts', rfp.status === 200, rfp.text);
  const sr = await c.post('/api/purchasing/refunds', { supplierId: seed.S.local.id, treasuryId: seed.TR.cash.id, refundDate: '2026-11-21', method: 'cash', reason: 'استرداد مقدم قبل الترقية', lines: [{ paymentId: adv.id, amount: '150' }] });
  const srp = sr.status === 200 ? await c.post(`/api/purchasing/refunds/${sr.body.id}/post`, { idempotencyKey: key() }) : sr;
  check('supplier refund of a pre-upgrade advance posts', srp.status === 200, srp.text);
  const rev = await c.post(`/api/purchasing/payments/${adv.id}/reverse`, { reason: 'محاولة', idempotencyKey: key() });
  check('pre-upgrade advance with a refund cannot be reversed (SOURCE_HAS_REFUNDS)', rev.body && rev.body.error && rev.body.error.code === 'SOURCE_HAS_REFUNDS', rev.text);
  // إعداد بعد الترقية: حساب شيكات صادرة وبنك بالجنيه (بيانات 1.2.1 الاختبارية بلا بنك محلي)
  const chqAcc = ok(await c.post('/api/accounts', { code: '2119', nameAr: 'شيكات صادرة', nameEn: 'Cheques payable', parentId: seed.groups.liab.id }));
  ok(await c.put('/api/cash-bank/settings', { accounts: { chequesOutAccountId: chqAcc.id } }));
  const bankAcc = ok(await c.post('/api/accounts', { code: '1109', nameAr: 'بنك محلي', nameEn: 'Local bank', parentId: seed.groups.assets.id }));
  const bank = ok(await c.post('/api/treasuries', { code: 'BANK-EGP', nameAr: 'بنك محلي', nameEn: 'Local bank', kind: 'bank', bankName: 'Test bank', branchId: seed.hq.id, currencyId: seed.egp.id, accountId: bankAcc.id }));
  const chq = await c.post('/api/purchasing/payments', { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: bank.id, payDate: '2026-11-22', amount: '100', advanceReason: 'مقدم بشيك', allocations: [], chequeNo: 'UPG-CHQ-1', chequeDueDate: '2026-12-15' });
  const chqP = chq.status === 200 ? await c.post(`/api/purchasing/payments/${chq.body.id}/post`, { idempotencyKey: key() }) : chq;
  check('deferred supplier cheque payment posts on upgraded data (B6)', chqP.status === 200, chqP.text);
  const integ2 = app.services.ledger.integrity();
  check('integrity ok after the new documents', integ2.ok, JSON.stringify(integ2.problems.slice(0, 3)));
  const salRec = ok(await c.get('/api/sales/reports/reconciliation'));
  const purRec = ok(await c.get('/api/purchasing/reports/reconciliation'));
  check('sales and purchasing subledger↔GL reconciliation reports reconciled', salRec.reconciled && purRec.reconciled);
  check('inventory valuation = movements (engine verify)', app.services.inventory.documents.verify().ok);
  await app.close();
  const app2 = await createApp({ config: loadConfig({ dataDir: newDir, port: 0 }), logger: H1.silent });
  check('restart applies no migration (re-run is safe)', app2.db.prepare('SELECT count(*) c FROM schema_migrations').get().c === migs1.length);
  await app2.close();
  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
