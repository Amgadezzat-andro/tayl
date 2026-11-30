'use strict';
/*
 * قياس أداء الخزينة والبنوك (المرحلة 8) — ليس ضمن npm test.
 * يرحّل مستندات حقيقية عبر الخدمات نفسها (لا إدراج مباشر في الأستاذ أو الدفتر): سندات قبض وصرف (نقدي وتحويل)، تحويلات
 * بين الخزائن، شيكات واردة تُحصَّل — على 6 خزائن/بنوك. ثم يستورد كشفًا بنكيًا كبيرًا (CSV) ويقيس: المعاينة والاستيراد،
 * الاقتراح الآلي وقبوله، تقرير التسوية، دفتر البنك، أرصدة الخزائن، مطابقة الدفتر مع الأستاذ، السيولة اليومية، اللوحة،
 * فحص السلامة، وأقصى ذاكرة.
 *   node tests/perf/trs-bench.js [documents=10000]
 */
process.env.TAYL_TEST = '1'; process.env.TAYL_TEST_TODAY = process.env.TAYL_TEST_TODAY || '2026-11-30';
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { loadConfig } = require('../../server/core/config');
const { createApp } = require('../../server/app');
const { createLogger } = require('../../server/core/logger');

const N = Number(process.argv[2] || 10000);
let peakRss = 0;
const sample = () => { peakRss = Math.max(peakRss, process.memoryUsage().rss); };
const timeit = (label, fn) => { const t = process.hrtime.bigint(); const r = fn(); const ms = Number(process.hrtime.bigint() - t) / 1e6; sample(); console.log(`${label.padEnd(44)} ${ms.toFixed(1).padStart(9)} ms`); return r; };
(async () => {
  const dir = fs.mkdtempSync(path.join(process.env.TAYL_BENCH_DIR || os.tmpdir(), 'tayl-trs-bench-'));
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
  const g = { asset: mk('1', 'asset', null, 1), liability: mk('2', 'liability', null, 1), equity: mk('3', 'equity', null, 1), revenue: mk('4', 'revenue', null, 1), expense: mk('6', 'expense', null, 1) };
  const A = { cIn: mk('1310', 'asset', g.asset, 0), transit: mk('1320', 'asset', g.asset, 0), cOut: mk('2110', 'liability', g.liability, 0), unal: mk('2120', 'liability', g.liability, 0),
    opening: mk('3301', 'equity', g.equity, 0), rev: mk('4101', 'revenue', g.revenue, 0), exp: mk('6101', 'expense', g.expense, 0), fees: mk('6501', 'expense', g.expense, 0), fx: mk('6301', 'expense', g.expense, 0) };
  const tAcc = []; for (let i = 1; i <= 6; i++) tAcc.push(mk('110' + i, 'asset', g.asset, 0));
  for (const a of db.prepare('SELECT id, parent_id FROM accounts').all()) db.prepare('UPDATE accounts SET path = ? WHERE id = ?').run(a.parent_id ? `/${a.parent_id}/${a.id}/` : `/${a.id}/`, a.id);
  const fy = Number(db.prepare("INSERT INTO fiscal_years (code, name_ar, name_en, start_date, end_date, period_type) VALUES ('FY2026', 'FY2026', 'FY2026', '2026-01-01', '2026-12-31', 'monthly')").run().lastInsertRowid);
  for (const p of S.fiscal.generatePeriods('2026-01-01', '2026-12-31', 'monthly')) db.prepare('INSERT INTO fiscal_periods (fiscal_year_id, seq, name_ar, name_en, start_date, end_date) VALUES (?, ?, ?, ?, ?, ?)').run(fy, p.seq, p.nameAr, p.nameEn, p.start, p.end);
  db.prepare('UPDATE trs_settings SET cheques_in_account_id = ?, cheques_out_account_id = ?, transit_account_id = ?, bank_fees_account_id = ?, fx_gain_account_id = ?, fx_loss_account_id = ?, unallocated_account_id = ?, transfers_in_transit = 0 WHERE id = 1')
    .run(A.cIn, A.cOut, A.transit, A.fees, A.fx, A.fx, A.unal);
  const T = tAcc.map((acc, i) => S.treasuries.create(ctx, { code: (i < 2 ? 'CASH-' : 'BANK-') + (i + 1), nameAr: 'خ' + i, nameEn: 'T' + i, kind: i < 2 ? 'cash' : 'bank', ...(i < 2 ? {} : { bankName: 'Bench bank' }), branchId: br, currencyId: egp, accountId: acc }));
  const V = S.cashBank.vouchers; const X = S.cashBank.transfers;
  // بيانات الأداء مؤرخة في نوفمبر 2026 (فترة «اليوم»)؛ الأرصدة الافتتاحية بسندات افتتاحية مرحّلة
  for (const t of T) V.post(ctx, 'receipt', V.create(ctx, 'receipt', { treasuryId: t.id, voucherDate: '2026-11-01', purpose: 'افتتاحي', method: 'cash', amount: '100000000', counterAccountId: A.opening, isOpening: true }));
  const day = (k) => `2026-11-${String(1 + Math.floor((k / N) * 29)).padStart(2, '0')}`;
  const bankLines = [];
  const t0 = Date.now();
  let cheques = 0;
  for (let k = 0; k < N; k++) {
    const date = day(k); const t = T[k % T.length]; const amount = String(100 + (k % 977)) + (k % 3 ? '.25' : '');
    const r = k % 10;
    if (r < 4) {
      const id = V.create(ctx, 'receipt', { treasuryId: t.id, voucherDate: date, purpose: 'قبض ' + k, method: t.kind === 'bank' ? 'transfer' : 'cash', reference: t.kind === 'bank' ? 'R' + k : undefined, amount, counterAccountId: A.rev });
      V.post(ctx, 'receipt', id);
      if (t.id === T[2].id) bankLines.push([date, 'Deposit ' + k, 'R' + k, amount]);
    } else if (r < 8) {
      const id = V.create(ctx, 'payment', { treasuryId: t.id, voucherDate: date, purpose: 'صرف ' + k, method: t.kind === 'bank' ? 'transfer' : 'cash', amount, counterAccountId: A.exp });
      V.post(ctx, 'payment', id);
      if (t.id === T[2].id) bankLines.push([date, 'Payment ' + k, '', '-' + amount]);
    } else if (r === 8) {
      const id = X.create(ctx, { fromTreasuryId: t.id, toTreasuryId: T[(k + 1) % T.length].id, transferDate: date, amount, inTransit: false });
      X.approve(ctx, id); X.post(ctx, id);
    } else if (T.indexOf(t) >= 2) {
      const id = V.create(ctx, 'receipt', { treasuryId: t.id, voucherDate: date, purpose: 'شيك ' + k, method: 'cheque', chequeNo: 'C' + k, amount, counterAccountId: A.rev });
      V.post(ctx, 'receipt', id);
      const c = db.prepare('SELECT id FROM trs_cheques WHERE voucher_id = ?').get(id).id;
      V.chequeAction(ctx, c, 'collect', { date });
      cheques++;
    }
    if (k % 500 === 0) sample();
  }
  const secs = (Date.now() - t0) / 1000;
  const moves = db.prepare('SELECT count(*) c FROM trs_moves').get().c;
  const gls = db.prepare('SELECT count(*) c FROM gl_entries').get().c;
  console.log(`posted ${N} documents (${cheques} collected cheques) in ${secs.toFixed(1)} s — ${(N / secs).toFixed(0)} docs/s; book movements ${moves}, ledger lines ${gls}`);
  // كشف بنكي كبير لحساب BANK-3
  const content = Buffer.from(['date,description,reference,amount', ...bankLines.map((l) => l.join(','))].join('\n')).toString('base64');
  const total = S.decimal.canonical(S.decimal.sum(bankLines.map((l) => l[3])));
  const body = { treasuryId: T[2].id, format: 'csv', content, mapping: { date: 'date', description: 'description', reference: 'reference', amount: 'amount' }, openingBalance: '100000000', closingBalance: S.decimal.canonical(S.decimal.add('100000000', total)) };
  const R = S.cashBank.recon; const REP = S.cashBank.reports;
  timeit(`statement preview (${bankLines.length} lines)`, () => R.preview(ctx, body));
  const st = timeit('statement import (hash + duplicate check)', () => R.importStatement(ctx, body));
  const rid = R.create(ctx, { treasuryId: T[2].id, asOf: '2026-11-30', statementId: st.id });
  const opening = db.prepare("SELECT id FROM trs_moves WHERE treasury_id = ? AND move_date = '2026-11-01' ORDER BY id LIMIT 1").get(T[2].id).id;
  R.clear(ctx, rid, { moveId: opening, reason: 'الرصيد الافتتاحي في رصيد أول مدة الكشف' });
  const sg = timeit('auto-suggest', () => R.suggest(ctx, rid));
  const acc = timeit('accept suggestions', () => R.acceptSuggestions(ctx, rid));
  const rr = timeit('reconciliation report', () => R.recon(ctx, rid));
  console.log(`  suggested ${sg.suggested}, ambiguous ${sg.ambiguous}, matched ${acc.matched}; unmatched lines ${rr.unmatchedLines}, open book items ${rr.openMoves.length}`);
  timeit('bank book (one account, month)', () => REP.run(ctx, 'bank-book', { treasuryId: String(T[2].id), from: '2026-11-01', to: '2026-11-30' }));
  timeit('cash & bank balances', () => { REP.run(ctx, 'cash-balances', {}); REP.run(ctx, 'bank-balances', {}); });
  const bv = timeit('book vs ledger (+ external entries)', () => REP.run(ctx, 'book-vs-gl', {}));
  timeit('daily liquidity (month)', () => REP.run(ctx, 'daily-liquidity', { from: '2026-11-01', to: '2026-11-30' }));
  timeit('receipts register (month)', () => REP.run(ctx, 'receipts', { from: '2026-11-01', to: '2026-11-30' }));
  timeit('dashboard', () => REP.dashboard(ctx, {}));
  timeit('voucher list page (100)', () => V.list(ctx, 'receipt', { limit: '100' }));
  const integ = timeit('ledger integrity (incl. treasury)', () => S.ledger.integrity());
  console.log(`book = ledger for all accounts: ${bv.ok}; integrity ok: ${integ.ok}; peak RSS ${(peakRss / 1048576).toFixed(0)} MB`);
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
  if (!bv.ok || !integ.ok) process.exit(1);
})().catch((e) => { console.error(e); process.exit(1); });
