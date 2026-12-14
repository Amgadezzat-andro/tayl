'use strict';
const { HttpError, DecimalError } = require('../../core/errors');
const { inTransaction } = require('../../core/db');
const { createJournalWriter } = require('../../core/subledger-journal');

/**
 * الأساس المشترك لوحدة الخزينة والبنوك + دفتر الخزينة/البنك.
 *  - الدفتر (trs_moves): حركة لكل أثر على رصيد خزينة/بنك، مرتبطة بسطر قيدها في الأستاذ (trigger يتحقق من المصدر والرقم والحساب
 *    والاتجاه والمبلغين). لا رصيد مخزن: الرصيد = مجموع الحركات. الأستاذ يبقى مصدر الحقيقة المحاسبي.
 *  - المتاح للصرف = رصيد حساب الخزينة في الأستاذ (كل المصادر: يشمل الأرصدة الافتتاحية بقيود يدوية) بعملة الخزينة وفرعها،
 *    والسحب على المكشوف حسب ملف الحساب؛ أي تجاوز = treasury.override_overdraft + سبب + تدقيق.
 *  - recordExternal: لوحدات أخرى (دفعات الموردين) — حركة دفتر مرتبطة بقيد الوحدة نفسه، بلا قيد خزينة جديد (لا ازدواج).
 */
const KEY_RE = /^[A-Za-z0-9_.:-]{8,100}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function createBook(services) {
  const { db, decimal: D, audit } = services;
  const fail = (status, code, message, details) => { throw new HttpError(status, code, message, details); };
  const need = (ctx, p) => { if (!ctx.access.can(p)) fail(403, 'FORBIDDEN', 'لا تملك صلاحية تنفيذ هذه العملية', { permission: p }); };
  const field = (name, code, extra) => new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { [name]: code }, ...(extra || {}) });
  const base = () => services.ledger.baseCurrency();
  const today = () => services.ledger.today();
  const settings = () => db.prepare('SELECT * FROM trs_settings WHERE id = 1').get();
  const J = createJournalWriter(services, { journals: 'trs_journals', lines: 'trs_gl_lines', sourceType: 'treasury', seriesDocType: 'trs_gl' });

  function replay(ctx, key, op) {
    if (key == null) return null;
    if (typeof key !== 'string' || !KEY_RE.test(key)) throw field('idempotencyKey', 'INVALID');
    const r = db.prepare('SELECT * FROM trs_requests WHERE idempotency_key = ?').get(key);
    if (!r) return null;
    if (r.operation !== op || r.user_id !== ctx.user.id) fail(409, 'IDEMPOTENCY_KEY_REUSED', 'مفتاح الطلب مستخدم لعملية أخرى');
    return { ...JSON.parse(r.result), replayed: true };
  }
  const once = (ctx, key, op, fn) => inTransaction(db, () => {
    const prior = replay(ctx, key, op); if (prior) return prior;
    const r = fn();
    if (key != null) db.prepare('INSERT INTO trs_requests (idempotency_key, operation, user_id, result) VALUES (?, ?, ?, ?)').run(key, op, ctx.user.id, JSON.stringify(r));
    return r;
  });
  function dec(v, kind, name, { positive = false, allowNull = false, signed = false } = {}) {
    if (v == null || v === '') { if (allowNull) return null; throw field(name, 'REQUIRED'); }
    if (typeof v !== 'string') throw field(name, typeof v === 'number' ? 'DECIMAL_MUST_BE_STRING' : 'INVALID');
    let x;
    try { x = D.toStorage(D.parse(v), kind); } catch (e) { if (e instanceof DecimalError || e instanceof Error) throw field(name, e.code === 'SCALE_EXCEEDED' ? 'TOO_PRECISE' : 'INVALID'); }
    if (!signed && D.isNegative(x)) throw field(name, 'NEGATIVE');
    if (positive && D.isZero(x)) throw field(name, 'MUST_BE_POSITIVE');
    return x;
  }
  const amt = (x, code) => D.commit(x, 'amount', code);
  const cur = (id) => db.prepare('SELECT * FROM currencies WHERE id = ?').get(id);
  const toBase = (x, rate) => amt(D.mul(x, rate), base().code);
  function rateFor(ctx, currencyId, onDate, body = {}) {
    const c = cur(currencyId);
    if (!c) throw field('currencyId', 'NOT_FOUND');
    if (c.id === base().id) return { rate: '1', rateId: null, rateSource: 'base', rateReason: null, code: c.code };
    if (body.rate != null && body.rate !== '') {
      need(ctx, 'treasury.override_rate');
      if (!body.rateReason || String(body.rateReason).trim().length < 3) throw field('rateReason', 'REQUIRED');
      return { rate: dec(body.rate, 'fx_rate', 'rate', { positive: true }), rateId: null, rateSource: 'manual', rateReason: String(body.rateReason).trim().slice(0, 300), code: c.code };
    }
    const snap = services.currencies.rateSnapshot(c.code, onDate, settings().rate_type);
    return { rate: snap.rate, rateId: snap.rateId, rateSource: 'table', rateReason: null, code: c.code };
  }
  function settingAcc(col, role) {
    const id = settings()[col];
    if (!id) fail(409, 'ACCOUNTING_SETTINGS_MISSING', 'إعدادات الربط المحاسبي للخزينة ناقصة', { role });
    return id;
  }
  /** خزينة/بنك صالح للحركة: مرئي ضمن نطاق الفرع، نشط وقابل للاستخدام، وله حساب محاسبي. */
  function treasury(ctx, id, name = 'treasuryId') {
    const t = db.prepare('SELECT * FROM treasuries WHERE id = ?').get(id);
    if (!t || !ctx.access.branchAllowed(t.branch_id)) throw field(name, 'NOT_FOUND');
    if (t.is_active !== 1 || t.is_usable !== 1) fail(409, 'TREASURY_INACTIVE', 'الخزينة/الحساب موقوف', { treasury: t.code });
    if (!t.account_id) fail(409, 'TREASURY_ACCOUNT_MISSING', 'الخزينة غير مرتبطة بحساب محاسبي', { treasury: t.code });
    ctx.access.assertBranch(t.branch_id);
    return t;
  }
  const profile = (id) => db.prepare('SELECT * FROM trs_profiles WHERE treasury_id = ?').get(id) || { allow_overdraft: 0, overdraft_limit: null };
  /**
   * قبل أي ترحيل: لا تاريخ مستقبلي، الفترة مفتوحة، نطاق الفرع. الترحيل بتاريخ في فترة سابقة لفترة اليوم (تأريخ رجعي)
   * يتطلب treasury.override_period_date + سببًا، ويُسجَّل في التدقيق.
   */
  function preflight(ctx, branchId, onDate, { reason = null, docLabel = null } = {}) {
    if (onDate > today()) fail(409, 'FUTURE_DATE', 'تاريخ المستند بعد اليوم', { date: onDate });
    const p = services.fiscal.assertOpen(onDate);
    services.ledger.assertDraftable(ctx, branchId, onDate);
    const cur = services.fiscal.periodFor(today());
    if (cur && onDate < cur.startDate) {
      if (!ctx.access.can('treasury.override_period_date')) fail(409, 'BACKDATED_PERIOD', 'التاريخ في فترة سابقة لفترة اليوم؛ يتطلب صلاحية التجاوز وسببًا', { date: onDate, permission: 'treasury.override_period_date' });
      if (!reason || String(reason).trim().length < 3) fail(409, 'PERIOD_DATE_REASON_REQUIRED', 'التأريخ في فترة سابقة يتطلب سببًا', { date: onDate });
      audit.fromCtx(ctx, { action: 'treasury.period_date_overridden', source: 'cash-bank', entityType: 'trs_document', details: { date: onDate, today: today(), reason: String(reason).trim(), document: docLabel } });
    }
    return p;
  }
  function issueNumber(ctx, docType, branchId, onDate, sourceId) {
    const fy = services.fiscal.assertOpen(onDate).fiscalYearId;
    const series = services.numbering.seriesFor(docType);
    const n = services.numbering.issue({ seriesId: series.id, docType, branchId, fiscalYearId: fy, sourceId, userId: ctx.user.id });
    return { number: n.number, seriesId: series.id, fiscalYearId: fy };
  }

  // ── الأرصدة ──
  /** رصيد الدفتر (بعملة الحساب وبالأساسية) حتى تاريخ اختياري. */
  function bookBalance(treasuryId, asOf = null) {
    const r = db.prepare(`SELECT dec_sum(CASE direction WHEN 'in' THEN amount_fc ELSE '-' || amount_fc END) fc, dec_sum(CASE direction WHEN 'in' THEN amount_base ELSE '-' || amount_base END) b
      FROM trs_moves WHERE treasury_id = ?${asOf ? ' AND move_date <= ?' : ''}`).get(treasuryId, ...(asOf ? [asOf] : []));
    return { fc: r.fc || '0', base: r.b || '0' };
  }
  /** رصيد حساب الخزينة في الأستاذ بعملتها وفرعها (كل المصادر) — أساس المتاح للصرف. */
  function ledgerBalance(t, asOf = null) {
    const r = db.prepare(`SELECT dec_sum(debit_fc) d, dec_sum(credit_fc) c, dec_sum(debit) bd, dec_sum(credit) bc FROM gl_entries WHERE account_id = ? AND currency_id = ? AND branch_id = ?
      AND source_type <> 'carry_forward'${asOf ? ' AND posting_date <= ?' : ''}`).get(t.account_id, t.currency_id, t.branch_id, ...(asOf ? [asOf] : []));
    return { fc: D.canonical(D.sub(r.d || '0', r.c || '0')), base: D.canonical(D.sub(r.bd || '0', r.bc || '0')) };
  }
  /**
   * التحقق من المتاح قبل أي خروج: الرصيد − المبلغ ≥ −حد المكشوف المسموح (0 إن لم يُسمح). التجاوز بصلاحية وسبب فقط، ويُسجَّل.
   * يعيد معلومات التجاوز (للتدقيق) أو null.
   */
  /**
   * [v1.2.1 FIX-04] المتاح في تاريخ: أقل رصيد للحساب (بعملة الخزينة وفرعها، كل المصادر) من التاريخ فصاعدًا — الرصيد حتى نهاية يوم المستند
   * (حركات نفس اليوم المرحّلة محسوبة) ثم الرصيد بعد كل يوم لاحق. فلا يغطي قبضٌ لاحق صرفًا سابقًا، ولا يجعل صرفٌ رجعي رصيدًا لاحقًا سالبًا.
   */
  function availableAt(t, date) {
    if (!date) return ledgerBalance(t).fc;
    let bal = ledgerBalance(t, date).fc; let min = bal;
    for (const r of db.prepare(`SELECT posting_date, dec_sum(debit_fc) d, dec_sum(credit_fc) c FROM gl_entries WHERE account_id = ? AND currency_id = ? AND branch_id = ?
        AND source_type <> 'carry_forward' AND posting_date > ? GROUP BY posting_date ORDER BY posting_date`).iterate(t.account_id, t.currency_id, t.branch_id, date)) {
      bal = D.canonical(D.add(bal, D.sub(r.d || '0', r.c || '0')));
      if (D.lt(bal, min)) min = bal;
    }
    return D.canonical(min);
  }
  function assertAvailable(ctx, t, amount, { reason = null, docLabel = null, date = null } = {}) {
    const bal = availableAt(t, date);
    const pr = profile(t.id);
    const floor = pr.allow_overdraft === 1 ? (pr.overdraft_limit == null ? null : D.canonical(D.neg(pr.overdraft_limit))) : '0';
    const after = D.canonical(D.sub(bal, amount));
    if (floor === null || D.gte(after, floor)) return null;
    const asOf = date ? { asOf: date } : {};
    if (!ctx.access.can('treasury.override_overdraft')) fail(409, 'INSUFFICIENT_BALANCE', 'المبلغ يتجاوز الرصيد المتاح للخزينة/البنك في تاريخ المستند (والتواريخ اللاحقة)', { treasury: t.code, available: bal, requested: D.canonical(amount), limit: pr.overdraft_limit, ...asOf });
    if (!reason || String(reason).trim().length < 3) fail(409, 'OVERDRAFT_REASON_REQUIRED', 'تجاوز الرصيد المتاح يتطلب سببًا', { treasury: t.code, available: bal, requested: D.canonical(amount), ...asOf });
    const info = { treasury: t.code, available: bal, requested: D.canonical(amount), after, reason: String(reason).trim(), document: docLabel, ...asOf };
    audit.fromCtx(ctx, { action: 'treasury.overdraft_overridden', source: 'cash-bank', entityType: 'treasury', entityId: t.id, details: info });
    return info;
  }

  // ── الدفتر ──
  /**
   * [v1.2.1] حارس التاريخ الرجعي للخزينة (حسب الأثر): حركة دفتر بتاريخ داخل تسوية بنكية معتمدة تغيّر رصيدًا دفتريًا سبقت مطابقته واعتماده
   * ⇒ تُرفض (أعد فتح التسوية بصلاحية وسبب، أو استخدم تاريخًا لاحقًا). كل حركات الدفتر (السندات، الشيكات، التحويلات، دفعات الموردين،
   * العكوس) تمر من addMove فلا يتجاوزها مسار. الرصيد التاريخي نفسه تحرسه assertAvailable بالتاريخ.
   */
  function assertNotReconciled(treasuryId, date) {
    services.backdate.assert({ date, allowEqual: false, code: 'TREASURY_RECONCILED_PERIOD',
      message: 'تاريخ الحركة يقع داخل تسوية بنكية معتمدة لهذا الحساب؛ أعد فتح التسوية أولًا أو استخدم تاريخًا لاحقًا لتاريخها',
      entity: { treasury: (db.prepare('SELECT code FROM treasuries WHERE id = ?').get(treasuryId) || {}).code },
      sources: [{ kind: 'approved_reconciliation', sql: "SELECT max(as_of) d FROM trs_recons WHERE treasury_id = ? AND status = 'approved'", params: [treasuryId] }] });
  }
  function addMove(m) {
    assertNotReconciled(m.treasuryId, m.date);
    return Number(db.prepare(`INSERT INTO trs_moves (treasury_id, branch_id, move_date, direction, currency_id, amount_fc, amount_base, source_kind, source_id, gl_source_type, gl_source_id, gl_number,
      reference, description, reverses_move_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(m.treasuryId, m.branchId, m.date, m.direction, m.currencyId, m.amountFc, m.amountBase,
      m.sourceKind, m.sourceId, m.glSourceType || 'treasury', m.glSourceId, m.glNumber, m.reference ?? null, m.description ? String(m.description).slice(0, 300) : null, m.reversesMoveId ?? null).lastInsertRowid);
  }
  /** حركة دفتر من وحدة أخرى مرتبطة بقيدها (مثل دفعة مورد) — بلا قيد خزينة جديد. */
  function recordExternal(ctx, m) {
    const t = db.prepare('SELECT * FROM treasuries WHERE id = ?').get(m.treasuryId);
    return addMove({ ...m, branchId: t.branch_id, currencyId: t.currency_id });
  }
  /** عكس حركات مصدر بمرآة مرتبطة بقيد العكس. */
  function reverseMoves(sourceKind, sourceId, { date, glSourceType = 'treasury', glSourceId, glNumber, description }) {
    for (const m of db.prepare('SELECT * FROM trs_moves WHERE source_kind = ? AND source_id = ? AND reverses_move_id IS NULL ORDER BY id').all(sourceKind, sourceId)) {
      if (db.prepare('SELECT 1 FROM trs_moves WHERE reverses_move_id = ?').get(m.id)) continue;
      addMove({ treasuryId: m.treasury_id, branchId: m.branch_id, date, direction: m.direction === 'in' ? 'out' : 'in', currencyId: m.currency_id, amountFc: m.amount_fc, amountBase: m.amount_base,
        sourceKind: 'reversal', sourceId, glSourceType, glSourceId, glNumber, reference: m.reference, description: description || `عكس ${m.gl_number}`, reversesMoveId: m.id });
    }
  }
  /** لا تُعكس حركة دخلت في تسوية بنكية معتمدة أو مطابقة فعالة (التصحيح بمستند جديد أو فك المطابقة أولًا). */
  function assertUnmatched(sourceKind, sourceId) {
    const m = db.prepare(`SELECT 1 FROM trs_matches x JOIN trs_moves m ON m.id = x.move_id WHERE m.source_kind = ? AND m.source_id = ? AND x.active = 1 LIMIT 1`).get(sourceKind, sourceId);
    if (m) fail(409, 'MOVE_RECONCILED', 'الحركة مطابقة في تسوية بنكية؛ فك المطابقة أولًا (أو صحح بمستند جديد إن كانت التسوية معتمدة)');
  }

  return { fail, need, field, base, today, settings, J, once, dec, amt, cur, toBase, rateFor, settingAcc, treasury, profile, preflight, issueNumber,
    bookBalance, ledgerBalance, availableAt, assertAvailable, assertNotReconciled, addMove, recordExternal, reverseMoves, assertUnmatched, audit, D, db, DATE_RE };
}

module.exports = { createBook, DATE_RE };
