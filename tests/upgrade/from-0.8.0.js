'use strict';
/*
 * اختبار الترقية من 0.8.0 إلى 0.9.0 على قاعدة اختبارية (ليس ضمن npm test؛ لا يلمس data/tayl.db أبدًا).
 *  1) بنسخة 0.8.0 الفعلية (مستخرجة من Git): قاعدة ببيانات المراحل 1–7، منها دفعات موردين فعلية مرحّلة (جنيه ودولار)
 *     ودفعة معكوسة — كانت تُقيد مباشرة على حساب الخزينة دون دفتر.
 *  2) بنسخة 0.9.0 على نسخة من القاعدة: نسخة احتياطية تلقائية، الترحيلان الجديدان فقط، كل جدول سابق بلا تغيير
 *     (سلاسل الترقيم: السابقة كما هي + 4)، لا قيد أستاذ جديد، حركات legacy مرتبطة بالقيود الأصلية دون مضاعفة،
 *     الدفتر = الأستاذ، سلامة الأستاذ/المخزون/المشتريات/الخزينة، ثم دفعة جديدة عبر محرك الخزينة (حركة واحدة بلا قيد إضافي)،
 *     وعكس دفعة تاريخية (حركة عكس مرتبطة بقيد العكس)، وإعادة التشغيل بلا ترحيلات.
 * التشغيل:
 *   git archive ec5d402 --prefix=v080/ | tar -x -C <dir> && ln -s "$PWD/node_modules" <dir>/v080/node_modules
 *   node tests/upgrade/from-0.8.0.js <dir>/v080 <workdir>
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
  const oldDir = path.join(WORK, 'v080-data'); const newDir = path.join(WORK, 'v090-data');
  fs.mkdirSync(oldDir, { recursive: true });

  // ── 1) بيانات 0.8.0 (المراحل 1–7) بدفعات موردين فعلية ──
  process.env.TAYL_TEST = '1'; process.env.TAYL_TEST_TODAY = '2026-11-30';
  const H0 = require(path.join(OLD, 'tests/helpers'));
  const P0 = require(path.join(OLD, 'tests/pur-helpers'));
  const s0 = await H0.startReady({ config: { dataDir: oldDir } });
  const seed = await P0.seedPur(s0);
  const a0 = s0.admin;
  const o = await P0.approvedOrder(s0, seed, { lines: [{ itemId: seed.I.sugar.id, qty: '100', unitPrice: '10' }], date: '2026-02-01' });
  const rc = await P0.postReceipt(s0, { orderId: o.id, receiptDate: '2026-02-02', lines: o.lines.map((l) => ({ orderLineId: l.id, qtyAccepted: '100' })) });
  const iv = ok(await a0.post(`${P0.B}/invoices/from-receipts`, { receiptIds: [rc.id], supplierInvoiceNo: 'UPG-800', invoiceDate: '2026-02-03' }));
  const inv = ok(await a0.post(`${P0.B}/invoices/${iv.id}/post`, {})).document;
  const p1 = await P0.postPayment(s0, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: '2026-02-10', amount: '300', reference: 'OLD-1', allocations: [{ invoiceId: inv.id, amount: '300' }] });
  const p2 = await P0.postPayment(s0, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: '2026-02-11', amount: '200', allocations: [{ invoiceId: inv.id, amount: '200' }] });
  ok(await a0.post(`${P0.B}/payments/${p2.id}/reverse`, { reason: 'دفعة خاطئة قبل الترقية', date: '2026-02-12' }));
  const p3 = await P0.postPayment(s0, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: '2026-02-13', amount: '150', allocations: [{ invoiceId: inv.id, amount: '150' }] });
  const ivu = await P0.postInvoice(s0, { kind: 'invoice', supplierId: seed.S.foreign.id, branchId: seed.hq.id, supplierInvoiceNo: 'UPG-USD', invoiceDate: '2026-03-01', directReason: 'خدمة',
    lines: [{ lineKind: 'service', accountId: seed.A.freight.id, description: 'شحن', qty: '1', unitPrice: '400' }] });
  const pu = await P0.postPayment(s0, { supplierId: seed.S.foreign.id, branchId: seed.hq.id, treasuryId: seed.TR.usd.id, payDate: '2026-03-02', amount: '100', allocations: [{ invoiceId: ivu.id, amount: '100' }] });
  const version0 = (await (await fetch(s0.base + '/api/system/info')).json()).version;
  const ctx0 = { user: { id: 1, isSuperAdmin: true }, access: { allBranches: true, can: () => true, assertBranch() {}, branchAllowed: () => true, branchIds: () => [], scope: () => ({ all: true, ids: null }), sqlFilter: () => ({ sql: '1 = 1', params: [] }) } };
  const bs0 = s0.app.services.financialStatements.balanceSheet(ctx0, { asOf: '2026-03-31' });
  const glCount0 = s0.app.db.prepare('SELECT count(*) c FROM gl_entries').get().c;
  await s0.app.close();
  check('v0.8.0 database seeded: 4 posted supplier payments (EGP + USD) and 1 reversed', version0 === '0.8.0', version0);

  // ── 2) الترقية بنسخة 0.9.0 على نسخة من القاعدة ──
  fs.mkdirSync(newDir, { recursive: true });
  fs.copyFileSync(path.join(oldDir, 'tayl.db'), path.join(newDir, 'tayl.db'));
  const Database = require(path.join(NEW, 'node_modules/better-sqlite3'));
  const raw0 = new Database(path.join(newDir, 'tayl.db'), { readonly: true });
  const before = hashes(raw0);
  const series0 = raw0.prepare('SELECT * FROM document_series ORDER BY id').all();
  const migs0 = raw0.prepare('SELECT module, id FROM schema_migrations').all().map((m) => `${m.module}/${m.id}`);
  raw0.close();
  delete require.cache[require.resolve(path.join(NEW, 'server/core/config'))];
  const H1 = require(path.join(NEW, 'tests/helpers'));
  const { loadConfig } = require(path.join(NEW, 'server/core/config'));
  const { createApp } = require(path.join(NEW, 'server/app'));
  const app = await createApp({ config: loadConfig({ dataDir: newDir, port: 0 }), logger: H1.silent });
  const { port } = await app.listen();
  const base = `http://127.0.0.1:${port}`;
  const migs1 = app.db.prepare('SELECT module, id FROM schema_migrations').all().map((m) => `${m.module}/${m.id}`);
  const added = migs1.filter((m) => !migs0.includes(m));
  check('only the two phase-8 migrations are applied', JSON.stringify([...added].sort()) === JSON.stringify(['cash-bank/0001_cash_bank', 'inventory/0002_count_post_date']), added.join(','));
  const backups = fs.existsSync(path.join(newDir, 'backups')) ? fs.readdirSync(path.join(newDir, 'backups')).filter((f) => f.endsWith('.db')) : [];
  check('automatic backup taken before migrating', backups.length >= 1, backups.join(','));
  const after = hashes(app.db);
  const changed = Object.keys(before).filter((t) => t !== 'schema_migrations' && t !== 'document_series' && before[t].h !== after[t].h);
  check(`all ${Object.keys(before).length - 2} previous tables unchanged (row-level sha256), gl_entries included`, changed.length === 0, changed.join(','));
  const series1 = app.db.prepare('SELECT * FROM document_series ORDER BY id').all();
  check('document series: previous rows identical, 4 treasury series added', JSON.stringify(series1.slice(0, series0.length)) === JSON.stringify(series0) && series1.length === series0.length + 4);
  check('no ledger entry was added or re-posted by the upgrade', app.db.prepare('SELECT count(*) c FROM gl_entries').get().c === glCount0 && app.db.prepare('SELECT count(*) c FROM trs_journals').get().c === 0);
  const legacy = app.db.prepare('SELECT * FROM trs_moves WHERE legacy = 1 ORDER BY id').all();
  const legacyOut = legacy.filter((m) => m.source_kind === 'supplier_payment');
  const legacyRev = legacy.filter((m) => m.source_kind === 'reversal');
  check('legacy book movements: one per historical payment (4), one mirror for the reversed payment, linked to the original purchasing entries',
    legacyOut.length === 4 && legacyRev.length === 1 && legacyRev[0].source_id === p2.id && legacy.every((m) => m.gl_source_type === 'purchasing'),
    `${legacyOut.length} out / ${legacyRev.length} reversal`);
  const pj = app.db.prepare('SELECT gl_number FROM pur_journals WHERE id = (SELECT journal_id FROM pur_payments WHERE id = ?)').get(p1.id).gl_number;
  check('legacy movement carries the original entry number, amount and date', legacyOut.some((m) => m.source_id === p1.id && m.gl_number === pj && m.amount_fc === '300' && m.move_date === '2026-02-10'));
  const bs1 = app.services.financialStatements.balanceSheet(ctx0, { asOf: '2026-03-31' });
  check('balance sheet identical after upgrade', bs1.balanced && bs1.totalAssets.values[0].value === bs0.totalAssets.values[0].value);
  check('ledger + inventory + purchasing + treasury integrity ok after upgrade', app.services.ledger.integrity().ok, JSON.stringify(app.services.ledger.integrity().problems.slice(0, 3)));

  // ── 3) العمل على القاعدة المرقّاة ──
  const c = H1.client(base);
  ok(await c.login(H1.ADMIN.username, H1.ADMIN.password));
  const bv = ok(await c.get('/api/cash-bank/reports/book-vs-gl'));
  const cashRow = bv.rows.find((r) => r.treasury.en.startsWith('CASH-HQ'));
  check('book vs ledger: cash box book = ledger (-450), no unexplained difference', bv.ok && cashRow.book === '-450' && cashRow.gl === '-450' && cashRow.unexplained === '0', JSON.stringify(cashRow));
  // إعداد الربط ثم رصيد افتتاحي بسند مرحّل، ودفعة مورد جديدة عبر محرك الخزينة
  const acc = (b) => c.post('/api/accounts', b).then(ok);
  const unalloc = await acc({ code: '2120', nameAr: 'مقبوضات غير مخصصة', nameEn: 'Unallocated', parentId: seed.groups.liab.id });
  ok(await c.put('/api/cash-bank/settings', { accounts: { unallocatedAccountId: unalloc.id } }));
  const r = ok(await c.post('/api/cash-bank/receipts', { treasuryId: seed.TR.cash.id, voucherDate: '2026-11-02', purpose: 'رصيد افتتاحي بعد الترقية', method: 'cash', amount: '5000', counterAccountId: seed.A.opening.id, isOpening: true }));
  ok(await c.post(`/api/cash-bank/receipts/${r.id}/post`, {}));
  const trsJ = app.db.prepare('SELECT count(*) c FROM trs_journals').get().c;
  const iv2 = await (async () => { const x = ok(await c.post(`${P0.B}/invoices`, { kind: 'invoice', supplierId: seed.S.local.id, branchId: seed.hq.id, supplierInvoiceNo: 'UPG-NEW', invoiceDate: '2026-11-03', directReason: 'خدمة',
    lines: [{ lineKind: 'service', accountId: seed.A.freight.id, description: 'شحن', qty: '1', unitPrice: '1000' }] })); return ok(await c.post(`${P0.B}/invoices/${x.id}/post`, {})).document; })();
  const np = ok(await c.post(`${P0.B}/payments`, { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: '2026-11-05', amount: '1000', allocations: [{ invoiceId: iv2.id, amount: '1000' }] }));
  ok(await c.post(`${P0.B}/payments/${np.id}/post`, { idempotencyKey: 'upg-' + crypto.randomUUID() }));
  const nm = app.db.prepare("SELECT * FROM trs_moves WHERE source_kind = 'supplier_payment' AND source_id = ?").all(np.id);
  check('new supplier payment goes through the treasury engine: one book movement on the purchasing entry, no extra treasury entry', nm.length === 1 && nm[0].legacy === 0 && nm[0].gl_source_type === 'purchasing'
    && app.db.prepare('SELECT count(*) c FROM trs_journals').get().c === trsJ);
  // عكس دفعة تاريخية بعد الترقية ⇒ حركة عكس واحدة مرتبطة بقيد العكس
  ok(await c.post(`${P0.B}/payments/${p3.id}/reverse`, { reason: 'عكس دفعة تاريخية بعد الترقية', date: '2026-11-06' }));
  const rv = app.db.prepare("SELECT * FROM trs_moves WHERE source_kind = 'reversal' AND source_id = ? AND legacy = 0").all(p3.id);
  check('reversing a legacy payment adds one mirror movement linked to the reversal entry (no double)', rv.length === 1 && rv[0].direction === 'in' && rv[0].amount_fc === '150');
  const bk = ok(await c.get(`/api/cash-bank/reports/cash-book?treasuryId=${seed.TR.cash.id}&from=2026-01-01&to=2026-11-30`));
  check('cash book shows legacy movements flagged, closing = ledger', bk.rows.filter((x) => x.legacy === '✓').length === 4 && bk.closing === bk.glBalance && bk.closing === '3700', `${bk.closing} / ${bk.glBalance}`);
  const usdRow = ok(await c.get('/api/cash-bank/reports/book-vs-gl')).rows.find((x) => x.treasury.en.startsWith('BANK-USD'));
  check('USD bank legacy movement in currency and base', usdRow.book === '-100' && usdRow.unexplained === '0', JSON.stringify(usdRow));
  check('integrity ok after post-upgrade activity', app.services.ledger.integrity().ok);
  await app.close();
  const app2 = await createApp({ config: loadConfig({ dataDir: newDir, port: 0 }), logger: H1.silent });
  check('restart applies no migration and adds no legacy movement', app2.db.prepare('SELECT count(*) c FROM schema_migrations').get().c === migs1.length
    && app2.db.prepare('SELECT count(*) c FROM trs_moves WHERE legacy = 1').get().c === 5);
  await app2.close();
  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
