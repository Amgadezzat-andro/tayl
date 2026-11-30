'use strict';
/*
 * قياس أداء المشتريات (المرحلة 7) — ليس ضمن npm test.
 * يرحّل دورات حقيقية عبر الخدمات نفسها (لا إدراج مباشر): أمر شراء (5 سطور) ← اعتماد ← استلام عبر محرك المخزون ←
 * فاتورة من الاستلام (مطابقة ثلاثية) ← سداد (لنصف الفواتير، بعضها جزئي) — على 300 مورد و200 صنف و3 مخازن.
 * ثم يقيس: بحث الموردين، كشف حساب أكبر مورد، أعمار الديون، المستحقات، المطابقة لفاتورة، الأوامر المفتوحة، مطابقة الأستاذ،
 * لوحة المؤشرات، فحص سلامة الأستاذ (يشمل المخزون والمشتريات)، وأقصى ذاكرة.
 *   node tests/perf/pur-bench.js [cycles=3000]
 */
// [م8] تاريخ «اليوم» ثابت لبيانات القياس المؤرخة في 2026 (لا يعتمد على ساعة الجهاز)
process.env.TAYL_TEST = '1'; process.env.TAYL_TEST_TODAY = process.env.TAYL_TEST_TODAY || '2026-11-30';
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { loadConfig } = require('../../server/core/config');
const { createApp } = require('../../server/app');
const { createLogger } = require('../../server/core/logger');
const { inTransaction } = require('../../server/core/db');

const N = Number(process.argv[2] || 3000);
let peakRss = 0;
const sample = () => { peakRss = Math.max(peakRss, process.memoryUsage().rss); };
(async () => {
  const dir = fs.mkdtempSync(path.join(process.env.TAYL_BENCH_DIR || os.tmpdir(), 'tayl-pur-bench-'));
  const app = await createApp({ config: loadConfig({ dataDir: dir, port: 0 }), logger: createLogger({}) });
  const { db, services: S } = app;
  db.prepare("INSERT INTO company (id, name_ar, name_en, base_currency, default_language) VALUES (1, 'شركة قياس', 'Bench Co', 'EGP', 'ar')").run();
  const br = Number(db.prepare("INSERT INTO branches (code, name_ar, name_en, is_main) VALUES ('HQ', 'HQ', 'HQ', 1)").run().lastInsertRowid);
  const userId = Number(db.prepare("INSERT INTO users (username, display_name, password_hash, is_super_admin, all_branches) VALUES ('bench', 'Bench', 'scrypt$bench-not-a-real-hash', 1, 1)").run().lastInsertRowid);
  const ctx = { user: { id: userId, username: 'bench', isSuperAdmin: true }, ip: '127.0.0.1', requestId: 'bench', branchId: br,
    access: { allBranches: true, can: () => true, assertBranch() {}, branchAllowed: () => true, branchIds: () => [br],
      scope: () => ({ all: true, ids: null }), sqlFilter: () => ({ sql: '1 = 1', params: [] }) } };
  S.currencies.ensureBase();
  const egp = S.currencies.byCode('EGP').id;
  const mk = (code, cls, parent, group) => Number(db.prepare(`INSERT INTO accounts (code, name_ar, name_en, parent_id, path, level, class_code, normal_balance, is_group)
    VALUES (?, ?, ?, ?, '', ?, ?, 'debit', ?)`).run(code, code, code, parent, parent ? 2 : 1, cls, group).lastInsertRowid);
  const g = { asset: mk('1', 'asset', null, 1), liability: mk('2', 'liability', null, 1), cogs: mk('5', 'cogs', null, 1), expense: mk('6', 'expense', null, 1) };
  const A = { inv: mk('1201', 'asset', g.asset, 0), cash: mk('1101', 'asset', g.asset, 0), adv: mk('1301', 'asset', g.asset, 0), tax: mk('1302', 'asset', g.asset, 0),
    ap: mk('2101', 'liability', g.liability, 0), grni: mk('2102', 'liability', g.liability, 0), cogs: mk('5101', 'cogs', g.cogs, 0), pv: mk('5102', 'cogs', g.cogs, 0), adj: mk('6201', 'expense', g.expense, 0) };
  for (const a of db.prepare('SELECT id, parent_id FROM accounts').all()) db.prepare('UPDATE accounts SET path = ? WHERE id = ?').run(a.parent_id ? `/${a.parent_id}/${a.id}/` : `/${a.id}/`, a.id);
  const fy = Number(db.prepare("INSERT INTO fiscal_years (code, name_ar, name_en, start_date, end_date, period_type) VALUES ('FY2026', 'FY2026', 'FY2026', '2026-01-01', '2026-12-31', 'monthly')").run().lastInsertRowid);
  for (const p of S.fiscal.generatePeriods('2026-01-01', '2026-12-31', 'monthly')) db.prepare('INSERT INTO fiscal_periods (fiscal_year_id, seq, name_ar, name_en, start_date, end_date) VALUES (?, ?, ?, ?, ?, ?)').run(fy, p.seq, p.nameAr, p.nameEn, p.start, p.end);
  const M = S.inventory.masters; const P = S.purchasing;
  M.saveSettings(ctx, { inventoryAccountId: A.inv, issueAccountId: A.cogs, adjustmentAccountId: A.adj });
  P.suppliers.saveSettings(ctx, { apAccountId: A.ap, advanceAccountId: A.adv, grniAccountId: A.grni, priceVarianceAccountId: A.pv, requisitionApproval: false, orderApproval: false });
  const vat = P.suppliers.taxCodes.create(ctx, { code: 'VAT14', nameAr: 'ض', nameEn: 'VAT', rate: '14', recoverable: true, accountId: A.tax });
  const kg = db.prepare("SELECT id FROM units WHERE code = 'KG'").get().id;
  const grp = M.groups.create(ctx, { code: 'G1', nameAr: 'مجموعة', nameEn: 'Group', defaultItemType: 'raw_material' });
  const items = []; for (let i = 1; i <= 200; i++) items.push(M.items.create(ctx, { code: 'IT' + String(i).padStart(4, '0'), nameAr: 'صنف ' + i, nameEn: 'Item ' + i, groupId: grp.id, baseUnitId: kg }));
  const wh = ['A', 'B', 'C'].map((c) => M.warehouses.create(ctx, { code: 'HQ-' + c, nameAr: c, nameEn: c, branchId: br, whType: 'general' }));
  const sups = []; for (let i = 1; i <= 300; i++) sups.push(P.suppliers.suppliers.create(ctx, { code: 'S' + String(i).padStart(4, '0'), nameAr: 'مورد ' + i, nameEn: 'Supplier ' + i, supplierType: 'local', currencyId: egp, creditDays: 30, phone: '02' + String(1000000 + i), taxNumber: 'TX-' + i }));
  const cash = S.treasuries.create(ctx, { code: 'CASH', nameAr: 'خزينة', nameEn: 'Cash', kind: 'cash', branchId: br, currencyId: egp, accountId: A.cash });
  // [م8] الدفعات تمر بفحص المتاح؛ خزينة القياس بلا رصيد افتتاحي ⇒ سحب على المكشوف دون حد (ملف الحساب)
  if (S.cashBank) db.prepare('INSERT INTO trs_profiles (treasury_id, allow_overdraft) VALUES (?, 1)').run(cash.id);
  const day = (k) => { const d = new Date(Date.UTC(2026, 0, 2) + Math.floor((k / N) * 320) * 86400000); return d.toISOString().slice(0, 10); };
  const t0 = Date.now();
  let k = 0;
  while (k < N) {
    inTransaction(db, () => {
      for (let j = 0; j < 50 && k < N; j++, k++) {
        const date = day(k); const s = sups[k % sups.length]; const w = wh[k % wh.length];
        const oid = P.orders.create(ctx, { supplierId: s.id, branchId: br, warehouseId: w.id, orderDate: date, directReason: 'قياس أداء',
          lines: [0, 1, 2, 3, 4].map((o) => ({ lineKind: 'item', itemId: items[(k * 7 + o * 13) % items.length].id, qty: String(10 + ((k + o) % 40)), unitPrice: `${5 + ((k + o) % 20)}.${(k + o) % 100}`, taxCodeId: vat.id })) });
        P.orders.submit(ctx, oid);
        const rid = P.receipts.fromOrder(ctx, oid, { receiptDate: date });
        P.receipts.post(ctx, rid);
        const iid = P.invoices.fromReceipts(ctx, { receiptIds: [rid], supplierInvoiceNo: 'B-' + k, invoiceDate: date });
        P.invoices.post(ctx, iid);
        if (k % 2 === 0) {
          const inv = P.invoices.row(iid);
          const amount = k % 4 === 0 ? inv.total : S.decimal.canonical(S.decimal.commit(S.decimal.div(inv.total, '2'), 'amount', 'EGP'));
          const pid = P.payments.create(ctx, { supplierId: s.id, branchId: br, treasuryId: cash.id, payDate: date, amount, allocations: [{ invoiceId: iid, amount }] });
          P.payments.post(ctx, pid);
        }
      }
    });
    if (k % 500 === 0) process.stdout.write(`cycles ${k} (${Math.round((Date.now() - t0) / 1000)}s)\n`);
  }
  const postMs = Date.now() - t0;
  global.gc && global.gc();
  peakRss = 0; sample();
  const timer = setInterval(sample, 20);
  const time = (label, fn) => { const a = process.hrtime.bigint(); const r = fn(); sample(); return { label, ms: Math.round(Number(process.hrtime.bigint() - a) / 1e6), r }; };
  const R = P.reports;
  const busy = db.prepare("SELECT supplier_id, count(*) c FROM pur_ap_entries GROUP BY supplier_id ORDER BY c DESC LIMIT 1").get();
  const lastInv = db.prepare("SELECT max(id) id FROM pur_invoices").get().id;
  const timings = [
    time('supplier search (by phone fragment, 300 suppliers)', () => P.suppliers.suppliers.lookup(ctx, { q: '021000', limit: '20' })),
    time(`supplier statement, busiest supplier (${busy.c} entries)`, () => R.run(ctx, 'statement', { supplierId: String(busy.supplier_id) })),
    time('payables aging (all suppliers)', () => R.run(ctx, 'aging', {})),
    time('due and overdue invoices', () => R.run(ctx, 'due', {})),
    time('three-way matching view of one invoice', () => P.invoices.match(ctx, lastInv)),
    time('invoice list (open, first 100)', () => P.invoices.list(ctx, { open: '1', limit: '100' })),
    time('purchases by supplier (all posted invoices)', () => R.run(ctx, 'purchases', { groupBy: 'supplier' })),
    time('supplier accounts / GRNI vs ledger reconciliation', () => R.run(ctx, 'reconciliation', {})),
    time('purchasing dashboard', () => R.summary(ctx)),
    time('full ledger integrity (journal + inventory + purchasing)', () => S.ledger.integrity()),
  ];
  clearInterval(timer);
  const cnt = (t) => db.prepare(`SELECT count(*) c FROM ${t}`).get().c;
  const recon = timings[7].r;
  console.log(JSON.stringify({
    cycles: N, orders: cnt('pur_orders'), orderLines: cnt('pur_order_lines'), receipts: cnt('pur_receipts'), invoices: cnt('pur_invoices'), invoiceLines: cnt('pur_invoice_lines'),
    payments: cnt('pur_payments'), apEntries: cnt('pur_ap_entries'), invMoves: cnt('inv_moves'), glLines: cnt('gl_entries'),
    postSeconds: Math.round(postMs / 1000), cyclesPerSecond: Math.round(N / (postMs / 1000)),
    timings: timings.map(({ label, ms }) => ({ label, ms })),
    checks: { reconciled: recon.reconciled, integrityOk: timings[9].r.ok, agingTotal: timings[2].r.totals.total, apBalance: timings[8].r.apBalance,
      inventoryRecon: S.inventory.reports.run(ctx, 'gl-reconciliation', {}).reconciled },
    peakRssMB: Math.round(peakRss / 1048576), dbSizeMB: Math.round(fs.statSync(path.join(dir, 'tayl.db')).size / 1048576),
  }, null, 2));
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
})().catch((e) => { console.error(e); process.exit(1); });
