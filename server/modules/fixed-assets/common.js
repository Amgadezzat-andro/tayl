'use strict';
const { HttpError, DecimalError } = require('../../core/errors');
const { inTransaction } = require('../../core/db');
const { createJournalWriter } = require('../../core/subledger-journal');

/**
 * الأساس المشترك لوحدة الأصول الثابتة.
 *  - حالة الأصل (التكلفة، مجمع الإهلاك، انخفاض القيمة، القيمة الدفترية) مشتقة دائمًا من fa_txns — لا رصيد مخزن.
 *  - التقدير الساري (الطريقة، العمر، المعدل، التخريدية) = آخر سجل في fa_estimates بتاريخ سريان ≤ التاريخ.
 *  - كل قيد عبر services.ledger.post() بكاتب القيود الفرعية المشترك (fa_journals/fa_gl_lines، المصدر fixed_assets).
 */
const KEY_RE = /^[A-Za-z0-9_.:-]{8,100}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function createCommon(services) {
  const { db, decimal: D, audit } = services;
  const fail = (status, code, message, details) => { throw new HttpError(status, code, message, details); };
  const need = (ctx, p) => { if (!ctx.access.can(p)) fail(403, 'FORBIDDEN', 'لا تملك صلاحية تنفيذ هذه العملية', { permission: p }); };
  const field = (name, code, extra) => new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { [name]: code }, ...(extra || {}) });
  // العملة الأساسية ثابتة بعد التأسيس (لا تتغير بعد أول قيد) ⇒ تُقرأ مرة لكل معاملة كبيرة بدل كل مبلغ
  let baseMemo = null;
  const base = () => { if (!baseMemo) baseMemo = services.ledger.baseCurrency(); return baseMemo; };
  const amtCode = () => base().code;
  // عبارات متكررة في الدفعات الكبيرة تُحضَّر مرة واحدة
  const memo = new Map();
  const stmt = (sql) => { let x = memo.get(sql); if (!x) { x = db.prepare(sql); memo.set(sql, x); } return x; };
  const today = () => services.ledger.today();
  const settings = () => db.prepare('SELECT * FROM fa_settings WHERE id = 1').get();
  const J = createJournalWriter(services, { journals: 'fa_journals', lines: 'fa_gl_lines', sourceType: 'fixed_assets', seriesDocType: 'fa_gl' });
  const stamp = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  const Z = '0';

  function replay(ctx, key, op) {
    if (key == null) return null;
    if (typeof key !== 'string' || !KEY_RE.test(key)) throw field('idempotencyKey', 'INVALID');
    const r = db.prepare('SELECT * FROM fa_requests WHERE idempotency_key = ?').get(key);
    if (!r) return null;
    if (r.operation !== op || r.user_id !== ctx.user.id) fail(409, 'IDEMPOTENCY_KEY_REUSED', 'مفتاح الطلب مستخدم لعملية أخرى');
    return { ...JSON.parse(r.result), replayed: true };
  }
  /** عملية ذرية بمفتاح طلب اختياري: نفس المفتاح ⇒ نفس النتيجة دون تنفيذ ثانٍ. */
  const once = (ctx, key, op, fn) => inTransaction(db, () => {
    const prior = replay(ctx, key, op); if (prior) return prior;
    const r = fn();
    if (key != null) db.prepare('INSERT INTO fa_requests (idempotency_key, operation, user_id, result) VALUES (?, ?, ?, ?)').run(key, op, ctx.user.id, JSON.stringify(r));
    return r;
  });
  function dec(v, kind, name, { positive = false, allowNull = false } = {}) {
    if (v == null || v === '') { if (allowNull) return null; throw field(name, 'REQUIRED'); }
    if (typeof v !== 'string') throw field(name, typeof v === 'number' ? 'DECIMAL_MUST_BE_STRING' : 'INVALID');
    let x;
    try { x = D.toStorage(D.parse(v), kind); } catch (e) { if (e instanceof DecimalError || e instanceof Error) throw field(name, e.code === 'SCALE_EXCEEDED' ? 'TOO_PRECISE' : 'INVALID'); }
    if (D.isNegative(x)) throw field(name, 'NEGATIVE');
    if (positive && D.isZero(x)) throw field(name, 'MUST_BE_POSITIVE');
    return x;
  }
  const amt = (x) => D.commit(x, 'amount', amtCode());
  const cur = (id) => db.prepare('SELECT * FROM currencies WHERE id = ?').get(id);
  function rateFor(ctx, currencyId, onDate, body = {}) {
    const c = cur(currencyId);
    if (!c) throw field('currencyId', 'NOT_FOUND');
    if (c.id === base().id) return { rate: '1', rateSource: 'base', rateReason: null, code: c.code };
    if (body.rate != null && body.rate !== '') {
      need(ctx, 'fa_assets.override_rate');
      if (!body.rateReason || String(body.rateReason).trim().length < 3) throw field('rateReason', 'REQUIRED');
      return { rate: dec(body.rate, 'fx_rate', 'rate', { positive: true }), rateSource: 'manual', rateReason: String(body.rateReason).trim().slice(0, 300), code: c.code };
    }
    const snap = services.currencies.rateSnapshot(c.code, onDate, 'average');
    return { rate: snap.rate, rateSource: 'table', rateReason: null, code: c.code };
  }
  function settingAcc(col, role) {
    const id = settings()[col];
    if (!id) fail(409, 'ACCOUNTING_SETTINGS_MISSING', 'إعدادات الربط المحاسبي للأصول ناقصة', { role });
    return id;
  }
  /** حساب تفصيلي نشط صالح للترحيل، وليس حساب خزينة (حركة الخزينة تتم بسند خزينة على حساب وسيط). */
  function postable(ctx, id, name) {
    if (id == null) throw field(name, 'REQUIRED');
    try { services.accounts.assertPostable(id, ctx); } catch (e) { if (e.status === 404 || e.status === 400 || e.status === 409) throw field(name, e.code === 'NOT_FOUND' ? 'NOT_FOUND' : 'NOT_POSTABLE'); throw e; }
    if (db.prepare('SELECT 1 FROM treasuries WHERE account_id = ? LIMIT 1').get(id)) throw field(name, 'USE_TREASURY_VOUCHER');
    return id;
  }
  /** قبل أي ترحيل: لا تاريخ مستقبلي، الفترة مفتوحة، نطاق الفرع. */
  function preflight(ctx, branchId, onDate) {
    if (onDate > today()) fail(409, 'FUTURE_DATE', 'تاريخ المستند بعد اليوم', { date: onDate });
    const p = services.fiscal.assertOpen(onDate);
    services.ledger.assertDraftable(ctx, branchId, onDate);
    return p;
  }
  function issueNumber(ctx, docType, branchId, onDate, sourceId) {
    const fy = services.fiscal.assertOpen(onDate).fiscalYearId;
    const series = services.numbering.seriesFor(docType);
    const n = services.numbering.issue({ seriesId: series.id, docType, branchId, fiscalYearId: fy, sourceId, userId: ctx.user.id });
    return { number: n.number, seriesId: series.id, fiscalYearId: fy };
  }

  // ── الأصل وحالته ──
  const assetRow = (id) => db.prepare('SELECT * FROM fa_assets WHERE id = ?').get(id);
  function asset(ctx, id, name = 'assetId') {
    const a = assetRow(id);
    if (!a || !ctx.access.branchAllowed(a.branch_id)) throw field(name, 'NOT_FOUND');
    return a;
  }
  /** الأرصدة حتى تاريخ اختياري: التكلفة، المجمع، الانخفاض، القيمة الدفترية، والإهلاك الافتراضي (لو لم يحدث انخفاض). */
  function state(assetId, asOf = null) {
    const r = db.prepare(`SELECT dec_sum(cost) c, dec_sum(accum) a, dec_sum(impairment) i FROM fa_txns WHERE asset_id = ?${asOf ? ' AND txn_date <= ?' : ''}`).get(assetId, ...(asOf ? [asOf] : []));
    const h = db.prepare(`SELECT dec_sum(l.hypo_amount) h, max(l.to_date) t FROM fa_dep_lines l WHERE l.asset_id = ? AND l.active = 1${asOf ? ' AND l.to_date <= ?' : ''}`).get(assetId, ...(asOf ? [asOf] : []));
    const cost = r.c || Z; const accum = r.a || Z; const imp = r.i || Z;
    return { cost, accum, impairment: imp, nbv: D.canonical(D.sub(D.sub(cost, accum), imp)), hypoAccum: h.h || Z, depreciatedTo: h.t || null };
  }
  /** التقدير الساري في تاريخ (أو الأحدث). */
  function estimate(assetId, onDate = null) {
    return db.prepare(`SELECT * FROM fa_estimates WHERE asset_id = ?${onDate ? ' AND effective_date <= ?' : ''} ORDER BY effective_date DESC, id DESC LIMIT 1`).get(assetId, ...(onDate ? [onDate] : []))
      || db.prepare('SELECT * FROM fa_estimates WHERE asset_id = ? ORDER BY effective_date, id LIMIT 1').get(assetId);
  }
  const accumImpAcc = (a) => a.accum_impairment_account_id || a.accum_account_id;
  /** حركة أصل مرتبطة بقيدها. */
  function addTxn(t) {
    return Number(stmt(`INSERT INTO fa_txns (asset_id, branch_id, txn_date, kind, cost, accum, impairment, doc_id, dep_line_id, transfer_id, gl_source_type, gl_source_id, gl_number, reverses_id, description)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(t.assetId, t.branchId, t.date, t.kind, t.cost || Z, t.accum || Z, t.impairment || Z, t.docId ?? null, t.depLineId ?? null, t.transferId ?? null,
      t.glSourceType || 'fixed_assets', t.glSourceId, t.glNumber, t.reversesId ?? null, t.description ? String(t.description).slice(0, 300) : null).lastInsertRowid);
  }
  /** عكس حركات (مرآة بإشارة معكوسة) مرتبطة بقيد العكس. */
  function reverseTxns(rows, { date, glSourceId, glNumber }) {
    // بالترتيب العكسي (الأحدث أولًا) كي لا يصبح أي رصيد سالبًا أثناء العكس
    for (const t of [...rows].sort((x, y) => y.id - x.id)) {
      const id = addTxn({ assetId: t.asset_id, branchId: t.branch_id, date, kind: 'reversal', cost: D.canonical(D.neg(t.cost)), accum: D.canonical(D.neg(t.accum)), impairment: D.canonical(D.neg(t.impairment)),
        docId: t.doc_id, depLineId: t.dep_line_id, transferId: t.transfer_id, glSourceId, glNumber, reversesId: t.id, description: `عكس ${t.gl_number}` });
      db.prepare('UPDATE fa_txns SET reversed_by = ? WHERE id = ?').run(id, t.id);
    }
  }
  /** لا عكس لعملية إن تلتها حركة أخرى على الأصل نفسه (التصحيح بالترتيب العكسي). */
  function assertLatest(assetIds, afterTxnId, label) {
    if (!assetIds.length) return;
    const r = db.prepare(`SELECT a.code FROM fa_txns t JOIN fa_assets a ON a.id = t.asset_id WHERE t.asset_id IN (${assetIds.map(() => '?').join(',')}) AND t.id > ? AND t.kind <> 'reversal' AND t.reversed_by IS NULL LIMIT 1`).get(...assetIds, afterTxnId);
    if (r) fail(409, 'LATER_ACTIVITY', 'توجد حركة لاحقة على الأصل؛ اعكسها أولًا', { asset: r.code, document: label });
  }
  const neg = (x) => D.canonical(D.neg(x));

  return { fail, need, field, base, today, settings, J, once, dec, amt, cur, rateFor, settingAcc, postable, preflight, issueNumber, assetRow, asset, state, estimate, accumImpAcc,
    addTxn, reverseTxns, assertLatest, neg, audit, D, db, stamp, Z, DATE_RE, stmt };
}

module.exports = { createCommon, DATE_RE };
