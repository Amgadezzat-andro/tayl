'use strict';
/*
 * قياس أداء الأصول الثابتة (المرحلة 9) — ليس ضمن npm test.
 * ينشئ أصولًا ويرسملها عبر الخدمات نفسها (لا إدراج مباشر في الأستاذ أو الحركات) على 3 فروع و4 تصنيفات (قسط ثابت/متناقص)،
 * ثم يشغّل دفعات إهلاك شهرية (كل دفعة تشمل كل الأصول) حتى 100,000 سطر إهلاك، ويقيس: المعاينة والترحيل والعكس، التقارير،
 * البحث والفلاتر، مطابقة السجل مع الأستاذ، اللوحة، فحص السلامة، عدد الاستعلامات، وأقصى ذاكرة.
 *   node tests/perf/fa-bench.js [assets=10000] [months=10]
 */
process.env.TAYL_TEST = '1'; process.env.TAYL_TEST_TODAY = process.env.TAYL_TEST_TODAY || '2026-11-30';
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { loadConfig } = require('../../server/core/config');
const { createApp } = require('../../server/app');
const { createLogger } = require('../../server/core/logger');
const { inTransaction } = require('../../server/core/db');

const N = Number(process.argv[2] || 10000);
const MONTHS = Number(process.argv[3] || 10);
let peakRss = 0;
const sample = () => { peakRss = Math.max(peakRss, process.memoryUsage().rss); };
(async () => {
  const dir = fs.mkdtempSync(path.join(process.env.TAYL_BENCH_DIR || os.tmpdir(), 'tayl-fa-bench-'));
  const app = await createApp({ config: loadConfig({ dataDir: dir, port: 0 }), logger: createLogger({}) });
  const { db, services: S } = app;
  // عدّاد الاستعلامات (تحضير العبارات) لقياس الاستعلامات لكل عملية
  let queries = 0; const prep = db.prepare.bind(db); db.prepare = (sql) => { queries++; return prep(sql); };
  const timeit = (label, fn) => { const q0 = queries; const t = process.hrtime.bigint(); const r = fn(); const ms = Number(process.hrtime.bigint() - t) / 1e6; sample(); console.log(`${label.padEnd(46)} ${ms.toFixed(1).padStart(10)} ms  ${String(queries - q0).padStart(8)} q`); return r; };
  db.prepare("INSERT INTO company (id, name_ar, name_en, base_currency, default_language) VALUES (1, 'شركة قياس', 'Bench Co', 'EGP', 'ar')").run();
  const brs = ['HQ', 'B2', 'B3'].map((c, i) => Number(db.prepare('INSERT INTO branches (code, name_ar, name_en, is_main) VALUES (?, ?, ?, ?)').run(c, c, c, i === 0 ? 1 : 0).lastInsertRowid));
  const userId = Number(db.prepare("INSERT INTO users (username, display_name, password_hash, is_super_admin, all_branches) VALUES ('bench', 'Bench', 'scrypt$bench-not-a-real-hash', 1, 1)").run().lastInsertRowid);
  const ctx = { user: { id: userId, username: 'bench', isSuperAdmin: true }, ip: '127.0.0.1', requestId: 'bench', branchId: brs[0],
    access: { allBranches: true, can: () => true, assertBranch() {}, branchAllowed: () => true, branchIds: () => brs, scope: () => ({ all: true, ids: null }), sqlFilter: () => ({ sql: '1 = 1', params: [] }) } };
  S.currencies.ensureBase();
  const mk = (code, cls, parent, group) => Number(db.prepare(`INSERT INTO accounts (code, name_ar, name_en, parent_id, path, level, class_code, normal_balance, is_group) VALUES (?, ?, ?, ?, '', ?, ?, 'debit', ?)`).run(code, code, code, parent, parent ? 2 : 1, cls, group).lastInsertRowid);
  const g = { asset: mk('1', 'asset', null, 1), equity: mk('3', 'equity', null, 1), revenue: mk('4', 'revenue', null, 1), expense: mk('6', 'expense', null, 1) };
  const A = { mach: mk('1501', 'asset', g.asset, 0), machAcc: mk('1502', 'asset', g.asset, 0), veh: mk('1503', 'asset', g.asset, 0), vehAcc: mk('1504', 'asset', g.asset, 0), opening: mk('3301', 'equity', g.equity, 0),
    dep: mk('6601', 'expense', g.expense, 0), disp: mk('4401', 'revenue', g.revenue, 0), recv: mk('1595', 'asset', g.asset, 0) };
  for (const a of db.prepare('SELECT id, parent_id FROM accounts').all()) db.prepare('UPDATE accounts SET path = ? WHERE id = ?').run(a.parent_id ? `/${a.parent_id}/${a.id}/` : `/${a.id}/`, a.id);
  const fy = Number(db.prepare("INSERT INTO fiscal_years (code, name_ar, name_en, start_date, end_date, period_type) VALUES ('FY2026', 'FY2026', 'FY2026', '2026-01-01', '2026-12-31', 'monthly')").run().lastInsertRowid);
  for (const p of S.fiscal.generatePeriods('2026-01-01', '2026-12-31', 'monthly')) db.prepare('INSERT INTO fiscal_periods (fiscal_year_id, seq, name_ar, name_en, start_date, end_date) VALUES (?, ?, ?, ?, ?, ?)').run(fy, p.seq, p.nameAr, p.nameEn, p.start, p.end);
  db.prepare('UPDATE fa_settings SET disposal_clearing_account_id = ? WHERE id = 1').run(A.recv);
  const FA = S.fixedAssets;
  const cats = [
    FA.assets.categories.create(ctx, { code: 'MACH', nameAr: 'آلات', nameEn: 'Machinery', method: 'straight_line', usefulLifeMonths: 60, assetAccountId: A.mach, accumAccountId: A.machAcc, expenseAccountId: A.dep, disposalAccountId: A.disp }),
    FA.assets.categories.create(ctx, { code: 'COMP', nameAr: 'أجهزة', nameEn: 'Computers', method: 'straight_line', usefulLifeMonths: 36, salvagePct: '10', assetAccountId: A.mach, accumAccountId: A.machAcc, expenseAccountId: A.dep, disposalAccountId: A.disp }),
    FA.assets.categories.create(ctx, { code: 'VEH', nameAr: 'سيارات', nameEn: 'Vehicles', method: 'reducing_balance', usefulLifeMonths: 48, rate: '35', assetAccountId: A.veh, accumAccountId: A.vehAcc, expenseAccountId: A.dep, disposalAccountId: A.disp }),
    FA.assets.categories.create(ctx, { code: 'FURN', nameAr: 'أثاث', nameEn: 'Furniture', method: 'straight_line', usefulLifeMonths: 120, assetAccountId: A.mach, accumAccountId: A.machAcc, expenseAccountId: A.dep, disposalAccountId: A.disp }),
  ];
  const t0 = Date.now();
  let k = 0;
  while (k < N) {
    inTransaction(db, () => {
      for (let j = 0; j < 200 && k < N; j++, k++) {
        const id = FA.assets.create(ctx, { code: 'A' + String(k + 1).padStart(6, '0'), nameAr: 'أصل ' + k, nameEn: 'Asset ' + k, categoryId: cats[k % 4].id, branchId: brs[k % 3], serialNo: 'SN' + k, custodian: 'C' + (k % 50) });
        const d = FA.documents.create(ctx, 'acquisition', { assetId: id, docDate: '2026-01-01', readyDate: `2026-01-${String(1 + (k % 28)).padStart(2, '0')}`, amount: String(1000 + (k % 997)) + '.5', counterAccountId: A.opening });
        FA.documents.post(ctx, 'acquisition', d);
      }
    });
    sample();
  }
  const secs = (Date.now() - t0) / 1000;
  console.log(`registered and capitalized ${N} assets in ${secs.toFixed(1)} s — ${(N / secs).toFixed(0)} assets/s (each: asset + document + journal through ledger.post)`);
  // ── دفعات الإهلاك ──
  const periods = []; for (let m = 1; m <= MONTHS; m++) periods.push(`2026-${String(m).padStart(2, '0')}`);
  timeit(`depreciation preview (${periods[0]}, ${N} assets)`, () => FA.depreciation.preview(ctx, { period: periods[0], limit: '50' }));
  let total = 0;
  for (const p of periods) {
    const r = timeit(`depreciation run ${p} (post)`, () => FA.depreciation.post(ctx, { period: p }));
    total += r.assets;
  }
  const lines = db.prepare('SELECT count(*) c FROM fa_dep_lines WHERE active = 1').get().c;
  console.log(`depreciation lines: ${lines} (${total} posted); ledger lines: ${db.prepare('SELECT count(*) c FROM gl_entries').get().c}`);
  const last = db.prepare("SELECT id FROM fa_dep_runs WHERE status = 'posted' ORDER BY id DESC LIMIT 1").get().id;
  timeit('reverse last run (mirror entries)', () => FA.depreciation.reverse(ctx, last, { reason: 'قياس العكس' }));
  timeit('re-post last period', () => FA.depreciation.post(ctx, { period: periods[periods.length - 1] }));
  // ── التقارير والبحث ──
  const R = FA.reports;
  for (const [name, q] of [['register', {}], ['by-category', {}], ['by-branch', {}], ['net-book-value', { categoryId: String(cats[2].id) }], ['depreciation-expense', { from: '2026-01-01', to: '2026-11-30' }],
    ['depreciation-schedule', { from: '2026-10-01', to: '2026-10-31' }], ['movement', { from: '2026-01-01', to: '2026-11-30' }], ['gl-reconciliation', {}], ['depreciation-by-cost-center', { from: '2026-01-01', to: '2026-11-30' }], ['at-salvage', {}]]) {
    const r = timeit(`report ${name}`, () => R.run(ctx, name, q));
    if (name === 'gl-reconciliation') console.log(`  register = ledger: ${r.ok}`);
  }
  timeit('asset list page (search "A0099", sorted)', () => FA.assets.list(ctx, { q: 'A0099', sort: 'name', limit: '100' }));
  timeit('asset list page (category + branch filter)', () => FA.assets.list(ctx, { categoryId: String(cats[1].id), branchId: String(brs[1]), limit: '100' }));
  timeit('asset card (full: history + schedule)', () => FA.assets.get(ctx, db.prepare('SELECT id FROM fa_assets ORDER BY id LIMIT 1').get().id));
  timeit('dashboard', () => R.dashboard(ctx, { from: '2026-01-01', to: '2026-11-30' }));
  const integ = timeit('ledger integrity (incl. fixed assets)', () => S.ledger.integrity());
  console.log(`integrity ok: ${integ.ok}; peak RSS ${(peakRss / 1048576).toFixed(0)} MB; db ${(fs.statSync(path.join(dir, 'tayl.db')).size / 1048576).toFixed(0)} MB`);
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
  if (!integ.ok) process.exit(1);
})().catch((e) => { console.error(e); process.exit(1); });
