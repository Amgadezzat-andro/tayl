'use strict';
const { validator } = require('../../core/validate');

/**
 * دفعات الإهلاك الشهرية.
 *  - المعاينة: نفس الحساب دون كتابة (الإجمالي، وتفاصيل كل أصل وأساس الحساب، والحسابات المتأثرة).
 *  - الترحيل: دفعة واحدة لكل الأصول المؤهلة حتى نهاية الشهر (ما فات من أشهر يُستدرك في السطر نفسه)، قيد لكل فرع
 *    (مصروف الإهلاك بمركز تكلفة الأصل مدين ← مجمع الإهلاك دائن) عبر services.ledger.post()، وسطر لكل أصل وحركة مرتبطة بالقيد.
 *  - لا تكرار: trigger يرفض أي سطر يتداخل مع إهلاك فعال للأصل؛ ونفس مفتاح الطلب يعيد النتيجة نفسها.
 *  - العكس: بقيود مرآة بتاريخ القيود الأصلية (الفترة المقفلة ترفض العكس)، وفقط إن لم تتلُ الدفعة حركة على أي من أصولها.
 */
function createDepreciation(services, C, E) {
  const { db, audit } = services;
  const { fail, need, field, D } = C;
  const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

  function parse(body) {
    const d = validator(body).str('period', { required: true, pattern: PERIOD_RE }).id('branchId').id('categoryId').done();
    d.periodEnd = E.monthEnd(d.period + '-01');
    if (Array.isArray(body.assetIds)) d.assetIds = body.assetIds.map(Number).filter((x) => Number.isSafeInteger(x) && x > 0).slice(0, 50000);
    return d;
  }
  /** الخطة: كل الأصول المؤهلة ضمن نطاق الفروع بحالتها وتقديرها محمّلة دفعة واحدة (أداء الدفعات الكبيرة). */
  function planAll(ctx, d) {
    const bf = ctx.access.sqlFilter('a.branch_id', d.branchId ? String(d.branchId) : undefined);
    const w = [bf.sql, "a.status IN ('ready', 'active', 'idle')", 'a.dep_start_date IS NOT NULL', 'a.dep_start_date <= ?']; const p = [...bf.params, d.periodEnd];
    if (d.categoryId) { w.push('a.category_id = ?'); p.push(d.categoryId); }
    if (d.assetIds && d.assetIds.length) { w.push(`a.id IN (${d.assetIds.map(() => '?').join(',')})`); p.push(...d.assetIds); }
    const assets = db.prepare(`SELECT a.* FROM fa_assets a WHERE ${w.join(' AND ')} ORDER BY a.branch_id, a.code`).all(...p);
    if (!assets.length) return { assets, plans: [] };
    db.exec('CREATE TEMP TABLE IF NOT EXISTS fa_tmp_ids (id INTEGER PRIMARY KEY)'); db.exec('DELETE FROM fa_tmp_ids');
    const ins = db.prepare('INSERT INTO fa_tmp_ids (id) VALUES (?)'); for (const a of assets) ins.run(a.id);
    const sums = new Map(db.prepare('SELECT asset_id, dec_sum(cost) c, dec_sum(accum) a, dec_sum(impairment) i FROM fa_txns WHERE asset_id IN (SELECT id FROM fa_tmp_ids) GROUP BY asset_id').all().map((r) => [r.asset_id, r]));
    const deps = new Map(db.prepare('SELECT asset_id, max(to_date) t, dec_sum(hypo_amount) h FROM fa_dep_lines WHERE active = 1 AND asset_id IN (SELECT id FROM fa_tmp_ids) GROUP BY asset_id').all().map((r) => [r.asset_id, r]));
    const susp = new Map();
    for (const r of db.prepare('SELECT asset_id, from_date f, to_date t FROM fa_dep_lines WHERE active = 1 AND suspended = 1 AND asset_id IN (SELECT id FROM fa_tmp_ids)').all()) susp.set(r.asset_id, (susp.get(r.asset_id) || 0) + E.daysBetween(r.f, r.t));
    const ests = new Map();
    for (const e of db.prepare('SELECT * FROM fa_estimates WHERE asset_id IN (SELECT id FROM fa_tmp_ids) ORDER BY asset_id, effective_date, id').all()) { if (!ests.has(e.asset_id)) ests.set(e.asset_id, []); ests.get(e.asset_id).push(e); }
    db.exec('DELETE FROM fa_tmp_ids');
    const policy = C.settings();
    const plans = [];
    for (const a of assets) {
      const s = sums.get(a.id) || {}; const dp = deps.get(a.id) || {};
      const cost = s.c || '0'; const accum = s.a || '0'; const imp = s.i || '0';
      const st = { cost, accum, impairment: imp, nbv: D.canonical(D.sub(D.sub(cost, accum), imp)), hypoAccum: dp.h || '0', depreciatedTo: dp.t || null };
      const start = st.depreciatedTo ? E.addDays(st.depreciatedTo, 1) : a.dep_start_date;
      const list = ests.get(a.id) || [];
      const est = list.filter((e) => e.effective_date <= start).pop() || list[0];
      const line = E.plan(a, d.periodEnd, { st, est, policy, suspendedDays: susp.get(a.id) || 0 });
      if (line) plans.push({ asset: a, line, st });
    }
    return { assets, plans };
  }
  function preview(ctx, body = {}) {
    need(ctx, 'fa_depreciation.run');
    const d = parse(body);
    const { assets, plans } = planAll(ctx, d);
    const total = D.canonical(D.sum(plans.map((x) => x.line.amount).concat(['0'])));
    const byAccount = new Map();
    for (const x of plans) {
      if (D.isZero(x.line.amount)) continue;
      for (const [k, acc] of [['expense', x.asset.expense_account_id], ['accum', x.asset.accum_account_id]]) {
        const key = `${k}|${acc}|${x.asset.branch_id}`;
        byAccount.set(key, D.canonical(D.add(byAccount.get(key) || '0', x.line.amount)));
      }
    }
    const accounts = [...byAccount.entries()].map(([k, v]) => { const [role, acc, br] = k.split('|'); const a = db.prepare('SELECT code, name_ar nameAr, name_en nameEn FROM accounts WHERE id = ?').get(Number(acc));
      return { role, accountId: Number(acc), code: a.code, nameAr: a.nameAr, nameEn: a.nameEn, branchId: Number(br), debit: role === 'expense' ? v : '0', credit: role === 'accum' ? v : '0' }; });
    const limit = Math.min(Number.parseInt(body.limit, 10) || 500, 5000);
    return { period: d.period, periodEnd: d.periodEnd, eligible: assets.length, assets: plans.length, total, accounts, baseCurrency: C.base().code, truncated: plans.length > limit,
      lines: plans.slice(0, limit).map((x) => ({ assetId: x.asset.id, code: x.asset.code, nameAr: x.asset.name_ar, nameEn: x.asset.name_en, branchId: x.asset.branch_id, from: x.line.from, to: x.line.to,
        amount: x.line.amount, suspended: !!x.line.suspended, nbvBefore: x.st.nbv, nbvAfter: D.canonical(D.sub(x.st.nbv, x.line.amount)), basis: x.line.basis })) };
  }
  function post(ctx, body = {}) {
    need(ctx, 'fa_depreciation.post');
    const d = parse(body);
    return C.once(ctx, body.idempotencyKey, 'fa.depreciation.post', () => {
      if (d.periodEnd > C.today()) fail(409, 'FUTURE_PERIOD', 'لا إهلاك لفترة لم تنتهِ بعد', { periodEnd: d.periodEnd });
      const { plans } = planAll(ctx, d);
      if (!plans.length) fail(409, 'NOTHING_TO_DEPRECIATE', 'لا أصول مستحقة للإهلاك في الفترة (أو أُهلكت من قبل)');
      const branches = [...new Set(plans.map((x) => x.asset.branch_id))];
      for (const b of branches) C.preflight(ctx, b, d.periodEnd);
      const total = D.canonical(D.sum(plans.map((x) => x.line.amount).concat(['0'])));
      // المعرّف يُحجز داخل المعاملة الفورية (الترقيم يربط الرقم بمصدره)
      const runId = db.prepare('SELECT coalesce(max(id), 0) + 1 n FROM fa_dep_runs').get().n;
      const num = C.issueNumber(ctx, 'fa_depreciation', d.branchId || branches[0], d.periodEnd, runId);
      db.prepare('INSERT INTO fa_dep_runs (id, number, series_id, period, period_end, branch_id, category_id, assets, total, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(runId, num.number, num.seriesId, d.period, d.periodEnd, d.branchId ?? null, d.categoryId ?? null, plans.length, total, ctx.user.id);
      const journals = [];
      for (const b of branches) {
        const mine = plans.filter((x) => x.asset.branch_id === b);
        const gl = mine.flatMap((x) => E.glFor(x.asset, x.line));
        const j = gl.length ? C.J.postJournal(ctx, { sourceKind: 'depreciation', sourceId: runId, branchId: b, date: d.periodEnd, description: `إهلاك ${d.period} — ${num.number}`, lines: gl }) : null;
        const journal = j ? { ...j, date: d.periodEnd } : { journalId: null, glNumber: null, date: d.periodEnd };
        for (const x of mine) E.record(x.asset, x.line, { runId, journal });
        if (j) journals.push(j.glNumber);
      }
      audit.fromCtx(ctx, { action: 'fa_depreciation.posted', source: 'fixed-assets', entityType: 'fa_dep_run', entityId: runId, details: { number: num.number, period: d.period, assets: plans.length, total, journals } });
      return { id: runId, number: num.number, period: d.period, assets: plans.length, total, journals };
    });
  }
  function reverse(ctx, id, body = {}) {
    need(ctx, 'fa_depreciation.reverse');
    const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).done();
    return C.once(ctx, body.idempotencyKey, 'fa.depreciation.reverse', () => {
      const r = db.prepare('SELECT * FROM fa_dep_runs WHERE id = ?').get(id);
      if (!r) fail(404, 'NOT_FOUND', 'غير موجود');
      if (r.status !== 'posted') fail(409, 'NOT_POSTED', 'الدفعة معكوسة من قبل');
      const lines = db.prepare('SELECT * FROM fa_dep_lines WHERE run_id = ? AND active = 1').all(id);
      for (const l of lines) if (!ctx.access.branchAllowed(l.branch_id)) fail(403, 'BRANCH_SCOPE_EXCEEDED', 'الدفعة تشمل فروعًا خارج نطاقك');
      const txns = db.prepare('SELECT t.* FROM fa_txns t JOIN fa_dep_lines l ON l.id = t.dep_line_id WHERE l.run_id = ? AND t.kind = \'depreciation\' AND t.reversed_by IS NULL').all(id);
      const maxId = txns.length ? Math.max(...txns.map((t) => t.id)) : 0;
      C.assertLatest([...new Set(lines.map((l) => l.asset_id))], maxId, r.number);
      for (const l of lines) if (db.prepare('SELECT 1 FROM fa_dep_lines WHERE asset_id = ? AND active = 1 AND to_date > ? LIMIT 1').get(l.asset_id, l.to_date)) fail(409, 'LATER_ACTIVITY', 'للأصل إهلاك لاحق؛ اعكس الدفعة الأحدث أولًا');
      const journals = db.prepare("SELECT * FROM fa_journals WHERE source_kind = 'depreciation' AND source_id = ? AND reverses_id IS NULL ORDER BY id").all(id);
      const map = new Map();
      for (const j of journals) {
        C.preflight(ctx, j.branch_id, j.entry_date);   // الفترة المقفلة ترفض العكس
        const rj = C.J.reverseJournal(ctx, j.id, { date: j.entry_date, description: `عكس ${r.number}: ${d.reason}`.slice(0, 300) });
        map.set(j.id, { ...rj, date: j.entry_date });
      }
      for (const t of txns) { const rj = map.get(t.gl_source_id); C.reverseTxns([t], { date: rj.date, glSourceId: rj.journalId, glNumber: rj.glNumber }); }
      db.prepare('UPDATE fa_dep_lines SET active = 0 WHERE run_id = ? AND active = 1').run(id);
      db.prepare(`UPDATE fa_dep_runs SET status = 'reversed', reversal_reason = ?, reversal_date = ?, reversed_by = ?, reversed_at = ${C.stamp} WHERE id = ?`).run(d.reason, r.period_end, ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'fa_depreciation.reversed', source: 'fixed-assets', entityType: 'fa_dep_run', entityId: id, details: { number: r.number, reason: d.reason, journals: [...map.values()].map((x) => x.glNumber) } });
      return { id, number: r.number, status: 'reversed' };
    });
  }
  function get(ctx, id, q = {}) {
    const r = db.prepare('SELECT * FROM fa_dep_runs WHERE id = ?').get(id);
    if (!r) fail(404, 'NOT_FOUND', 'غير موجود');
    const bf = ctx.access.sqlFilter('l.branch_id');
    const limit = Math.min(Number.parseInt(q.limit, 10) || 500, 5000); const offset = Math.max(Number.parseInt(q.offset, 10) || 0, 0);
    const lines = db.prepare(`SELECT l.*, a.code, a.name_ar, a.name_en FROM fa_dep_lines l JOIN fa_assets a ON a.id = l.asset_id WHERE l.run_id = ? AND ${bf.sql} ORDER BY a.code LIMIT ? OFFSET ?`).all(id, ...bf.params, limit, offset)
      .map((l) => ({ assetId: l.asset_id, code: l.code, nameAr: l.name_ar, nameEn: l.name_en, from: l.from_date, to: l.to_date, amount: l.amount, active: l.active === 1, suspended: l.suspended === 1, basis: JSON.parse(l.basis) }));
    const journals = db.prepare("SELECT j.id, j.gl_number glNumber, j.entry_date date, j.branch_id branchId, j.reverses_id reversesId FROM fa_journals j WHERE (j.source_kind = 'depreciation' AND j.source_id = ?) OR j.reverses_id IN (SELECT id FROM fa_journals WHERE source_kind = 'depreciation' AND source_id = ?) ORDER BY j.id").all(id, id);
    return { id: r.id, number: r.number, period: r.period, periodEnd: r.period_end, status: r.status, assets: r.assets, total: r.total, branchId: r.branch_id, categoryId: r.category_id,
      reversalReason: r.reversal_reason, createdAt: r.created_at, createdBy: (db.prepare('SELECT username FROM users WHERE id = ?').get(r.created_by) || {}).username, lines, journals,
      gl: journals.filter((j) => !j.reversesId).flatMap((j) => C.J.glOf(j.id)), baseCurrency: C.base().code };
  }
  function list(ctx, q = {}) {
    const w = ['1 = 1']; const p = [];
    if (q.status) { w.push('status = ?'); p.push(String(q.status)); }
    if (/^\d{4}$/.test(q.year || '')) { w.push('period LIKE ?'); p.push(q.year + '-%'); }
    return { items: db.prepare(`SELECT r.*, u.username FROM fa_dep_runs r LEFT JOIN users u ON u.id = r.created_by WHERE ${w.join(' AND ')} ORDER BY r.period DESC, r.id DESC LIMIT 500`).all(...p)
      .map((r) => ({ id: r.id, number: r.number, period: r.period, status: r.status, assets: r.assets, total: r.total, createdBy: r.username, createdAt: r.created_at })) };
  }
  void field;
  return { preview, post, reverse, get, list };
}

module.exports = { createDepreciation };
