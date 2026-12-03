'use strict';
const { HttpError, DecimalError } = require('../../core/errors');
const { inTransaction } = require('../../core/db');
const { createJournalWriter } = require('../../core/subledger-journal');

/**
 * أدوات مشتركة لوحدة المبيعات والعملاء (لا كتابة مباشرة إلى جداول المخزون أو الأستاذ أو الخزينة):
 *  - منع التكرار (sal_requests)، قراءة القيم العشرية بلا تقريب صامت، سعر الصرف (الجدول أو يدوي بصلاحية وسبب).
 *  - حساب المستند: إجمالي السطر، خصم السطر (نسبة أو مبلغ)، خصم الفاتورة موزعًا على السطور بنسبة صافيها (decimal.allocate)،
 *    الوعاء الضريبي = الإجمالي − الخصمين، الضريبة من رمز ضريبة قابل للضبط (لا نسبة ثابتة)، الصافي — كلها بالمحرك العشري.
 *  - الحسابات: العميل ← الإعدادات؛ أي حساب ناقص ⇒ ACCOUNTING_SETTINGS_MISSING (لا افتراض صامت).
 *  - القيود: sal_journals + sal_gl_lines ثم services.ledger.post() (الكاتب المشترك للوحدات الفرعية).
 *  - الحساب الفرعي للعملاء sal_ar_entries، والبضاعة المسلّمة غير المفوترة sal_gdni_moves.
 */
const KEY_RE = /^[A-Za-z0-9_.:-]{8,100}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function createCommon(services) {
  const { db, decimal: D, audit } = services;
  const fail = (status, code, message, details) => { throw new HttpError(status, code, message, details); };
  const can = (ctx, p) => ctx.access.can(p);
  const need = (ctx, p) => { if (!can(ctx, p)) fail(403, 'FORBIDDEN', 'لا تملك صلاحية تنفيذ هذه العملية', { permission: p }); };
  const base = () => services.ledger.baseCurrency();
  const today = () => services.ledger.today();
  const settings = () => db.prepare('SELECT * FROM sal_settings WHERE id = 1').get();
  const field = (name, code, extra) => new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { [name]: code }, ...(extra || {}) });
  const stamp = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

  // ── منع التكرار ──
  function replay(ctx, key, op) {
    if (key == null) return null;
    if (typeof key !== 'string' || !KEY_RE.test(key)) throw field('idempotencyKey', 'INVALID');
    const r = db.prepare('SELECT * FROM sal_requests WHERE idempotency_key = ?').get(key);
    if (!r) return null;
    if (r.operation !== op || r.user_id !== ctx.user.id) fail(409, 'IDEMPOTENCY_KEY_REUSED', 'مفتاح الطلب مستخدم لعملية أخرى');
    return { ...JSON.parse(r.result), replayed: true };
  }
  const remember = (ctx, key, op, result) => { if (key != null) db.prepare('INSERT INTO sal_requests (idempotency_key, operation, user_id, result) VALUES (?, ?, ?, ?)').run(key, op, ctx.user.id, JSON.stringify(result)); };
  /** عملية ذرية بمفتاح منع تكرار: نفس المفتاح ⇒ نفس النتيجة دون تنفيذ ثانٍ. */
  const once = (ctx, key, op, fn) => inTransaction(db, () => { const prior = replay(ctx, key, op); if (prior) return prior; const r = fn(); remember(ctx, key, op, r); return r; });

  // ── القيم ──
  function dec(v, kind, name, { positive = false, allowNull = false } = {}) {
    if (v == null || v === '') { if (allowNull) return null; throw field(name, 'REQUIRED'); }
    if (typeof v !== 'string') throw field(name, typeof v === 'number' ? 'DECIMAL_MUST_BE_STRING' : 'INVALID');
    let x;
    try { x = D.toStorage(D.parse(v), kind); } catch (e) {
      if (e instanceof DecimalError || e instanceof Error) throw field(name, e.code === 'SCALE_EXCEEDED' ? 'TOO_PRECISE' : 'INVALID');
    }
    if (D.isNegative(x)) throw field(name, 'NEGATIVE');
    if (positive && D.isZero(x)) throw field(name, 'MUST_BE_POSITIVE');
    return x;
  }
  const date = (v, name, { required = true } = {}) => {
    if (v == null || v === '') { if (required) throw field(name, 'REQUIRED'); return null; }
    if (typeof v !== 'string' || !DATE_RE.test(v) || Number.isNaN(Date.parse(v + 'T00:00:00Z')) || new Date(v + 'T00:00:00Z').toISOString().slice(0, 10) !== v) throw field(name, 'INVALID');
    return v;
  };
  const amt = (x, code) => D.commit(x, 'amount', code);
  const cur = (id) => db.prepare('SELECT * FROM currencies WHERE id = ?').get(id);
  const sumOf = (rows, k) => D.canonical(D.sum(rows.map((r) => r[k] || '0')));
  const addDays = (s, n) => { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const endOfMonth = (s) => { const d = new Date(s.slice(0, 7) + '-01T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0); return d.toISOString().slice(0, 10); };
  const atLine = (n, fn) => { try { return fn(); } catch (e) { if (e instanceof HttpError) throw new HttpError(e.status, e.code, e.message, { ...(e.details || {}), line: n }); throw e; } };
  const text = (v, max) => (v == null || String(v).trim() === '' ? null : String(v).trim().slice(0, max));

  /** سعر الصرف للمستند: العملة الأساسية 1؛ وإلا الساري في تاريخ المستند من جدول الأسعار، أو يدوي بصلاحية وسبب. */
  function rateFor(ctx, currencyId, onDate, body = {}) {
    const c = cur(currencyId);
    if (!c) throw field('currencyId', 'NOT_FOUND');
    if (c.is_active !== 1) fail(409, 'CURRENCY_INACTIVE', 'العملة معطّلة', { currency: c.code });
    const b = base();
    if (c.id === b.id) return { rate: '1', rateId: null, rateSource: 'base', rateReason: null, code: c.code };
    if (body.rate != null && body.rate !== '') {
      need(ctx, 'sales.override_rate');
      const rate = dec(body.rate, 'fx_rate', 'rate', { positive: true });
      if (!body.rateReason || String(body.rateReason).trim().length < 3) throw field('rateReason', 'REQUIRED');
      return { rate, rateId: null, rateSource: 'manual', rateReason: String(body.rateReason).trim().slice(0, 300), code: c.code };
    }
    const snap = services.currencies.rateSnapshot(c.code, onDate, settings().rate_type);
    return { rate: snap.rate, rateId: snap.rateId, rateSource: 'table', rateReason: null, code: c.code };
  }
  const toBase = (x, rate) => amt(D.mul(x, rate), base().code);

  /** رمز ضريبة مبيعات صالح (النسبة تُحفظ في السطر لقطةً). */
  function taxCode(id, name = 'taxCodeId') {
    if (id == null) return { id: null, rate: '0', account_id: null };
    const t = db.prepare('SELECT * FROM sal_tax_codes WHERE id = ?').get(id);
    if (!t) throw field(name, 'NOT_FOUND');
    if (t.is_active !== 1 || t.is_usable !== 1) fail(409, 'TAX_CODE_INACTIVE', 'رمز الضريبة موقوف', { code: t.code });
    return t;
  }

  /**
   * حساب المستند كاملًا (عرض سعر/أمر/فاتورة/إشعار) بدقة اعتماد العملة:
   *   gross = كمية × سعر؛ خصم السطر = نسبة من gross أو مبلغ صريح؛ بعد خصم السطر = gross − خصم السطر
   *   خصم الفاتورة يوزَّع على السطور بنسبة «بعد خصم السطر» (أكبر الباقي، حتمي) ⇒ مجموعه = المبلغ بالضبط
   *   الوعاء الضريبي (net) = بعد خصم السطر − نصيبه من خصم الفاتورة؛ الضريبة = commit(net × النسبة ÷ 100)؛ total = net + tax
   * lines: [{ qty, unitPrice, discountPct, discount (مبلغ أو null), taxRate }] ⇒ نفس الترتيب مع القيم.
   */
  function computeDoc(lines, headerDiscount, code) {
    const out = lines.map((l, i) => atLine(i + 1, () => {
      const gross = amt(D.mul(l.qty, l.unitPrice), code);
      let disc;
      if (l.discount != null && l.discount !== '' && !D.isZero(l.discount)) {
        disc = l.discount;
        if (!D.eq(amt(disc, code), disc)) fail(409, 'TOO_PRECISE', 'الخصم أدق من دقة العملة');
      } else disc = amt(D.div(D.mul(gross, l.discountPct || '0'), '100'), code);
      if (D.gt(disc, gross)) fail(409, 'DISCOUNT_EXCEEDS', 'الخصم أكبر من قيمة السطر');
      return { gross, discount: D.canonical(disc), after: D.canonical(D.sub(gross, disc)), taxRate: l.taxRate || '0' };
    }));
    const hd = headerDiscount && !D.isZero(headerDiscount) ? headerDiscount : '0';
    if (!D.eq(amt(hd, code), hd)) fail(409, 'TOO_PRECISE', 'خصم الفاتورة أدق من دقة العملة');
    const afterSum = D.sum(out.map((x) => x.after).concat(['0']));
    if (D.gt(hd, afterSum)) fail(409, 'DISCOUNT_EXCEEDS', 'خصم الفاتورة أكبر من صافي السطور', { headerDiscount: hd, lines: D.canonical(afterSum) });
    const shares = D.isZero(hd) ? out.map(() => '0') : D.allocate(hd, out.map((x) => x.after), 'amount', code);
    let g = '0'; let ds = '0'; let n = '0'; let tx = '0'; let tt = '0';
    out.forEach((x, i) => {
      x.headerDiscount = D.canonical(shares[i]);
      x.net = D.canonical(D.sub(x.after, x.headerDiscount));
      x.tax = amt(D.div(D.mul(x.net, x.taxRate), '100'), code);
      x.total = D.canonical(D.add(x.net, x.tax));
      g = D.add(g, x.gross); ds = D.add(ds, D.add(x.discount, x.headerDiscount)); n = D.add(n, x.net); tx = D.add(tx, x.tax); tt = D.add(tt, x.total);
    });
    return { lines: out, totals: { headerDiscount: D.canonical(hd), gross: D.canonical(g), discount: D.canonical(ds), net: D.canonical(n), tax: D.canonical(tx), total: D.canonical(tt) } };
  }
  function baseQty(qty, factor, item, n) {
    try { return D.toStorage(D.mul(qty, factor), 'quantity'); } catch { fail(409, 'TOO_PRECISE', 'الكمية بوحدة الأساس أدق من دقة التخزين', { item: item ? item.code : null, line: n }); }
    return null;
  }
  const itemRow = (id) => db.prepare('SELECT * FROM inv_items WHERE id = ?').get(id);
  /** كمية أساسية ⇒ { unitId, qty } بوحدة السطر إن كانت القسمة منتهية بدقة التخزين، وإلا بوحدة الأساس (لا تقريب صامت). */
  function inUnit(baseQ, factor, unitId, itemId) {
    const q = D.div(baseQ, factor);
    try { const x = D.toStorage(q, 'quantity'); if (D.eq(D.mul(x, factor), baseQ)) return { unitId, qty: D.canonical(x) }; } catch { /* غير منتهية */ }
    return { unitId: itemId ? itemRow(itemId).base_unit_id : unitId, qty: D.canonical(baseQ) };
  }
  function usableItem(id, n) {
    const it = itemRow(id);
    if (!it) fail(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { itemId: 'NOT_FOUND' }, line: n });
    if (it.is_active !== 1) fail(409, 'ITEM_INACTIVE', 'الصنف موقوف', { item: it.code, line: n });
    return it;
  }
  const factorOf = (item, unitId, n) => { try { return services.inventory.masters.factorOf(item, unitId); } catch (e) { if (e instanceof HttpError) throw new HttpError(e.status, e.code, e.message, { ...(e.details || {}), line: n }); throw e; } };

  // ── العملاء والحسابات ──
  const customerRow = (id) => db.prepare('SELECT * FROM sal_customers WHERE id = ?').get(id);
  const customerVisible = (ctx, c) => !!c && (c.branch_id == null || ctx.access.allBranches || ctx.access.branchAllowed(c.branch_id));
  function customerSql(ctx, col = 'c.id') {
    if (ctx.access.allBranches) return { sql: '1 = 1', params: [] };
    const ids = ctx.access.branchIds();
    return { sql: `EXISTS (SELECT 1 FROM sal_customers cx WHERE cx.id = ${col} AND (cx.branch_id IS NULL OR cx.branch_id IN (${ids.map(() => '?').join(',') || 'NULL'})))`, params: ids };
  }
  /** عميل صالح لمستند جديد في فرع: موجود ومرئي، نشط، ومسموح بالتعامل معه في هذا الفرع. */
  function assertCustomer(ctx, id, branchId, { active = true } = {}) {
    const c = customerRow(id);
    if (!c || !customerVisible(ctx, c)) throw field('customerId', 'NOT_FOUND');
    if (active && c.is_active !== 1) fail(409, 'CUSTOMER_INACTIVE', 'العميل موقوف؛ لا يُستخدم في مستند جديد', { customer: c.code });
    if (branchId != null && c.branch_id != null && c.branch_id !== branchId) fail(409, 'CUSTOMER_BRANCH', 'العميل مرتبط بفرع آخر', { customer: c.code });
    return c;
  }
  function settingAcc(col, role) {
    const id = settings()[col];
    if (!id) fail(409, 'ACCOUNTING_SETTINGS_MISSING', 'إعدادات الربط المحاسبي للمبيعات ناقصة', { role });
    return id;
  }
  const customerAcc = (c, col, role) => (c && c[col]) || settingAcc(col, role);
  const arAccountOf = (c) => customerAcc(c, 'ar_account_id', 'ar');
  const salesAccountOf = (c) => customerAcc(c, 'sales_account_id', 'sales');
  const returnsAccountOf = (c) => customerAcc(c, 'returns_account_id', 'returns');
  const discountAccountOf = (c) => customerAcc(c, 'discount_account_id', 'discount');
  /** حسابات المراقبة للعملاء (الإعدادات + المحددة على العملاء): لا يُسمح بسند خزينة عام عليها. */
  const arControlAccounts = () => new Set([settings().ar_account_id, ...db.prepare('SELECT DISTINCT ar_account_id a FROM sal_customers WHERE ar_account_id IS NOT NULL').all().map((r) => r.a)].filter(Boolean));

  /** تاريخ الاستحقاق: المدخل صراحة، وإلا أطول أجل في شرط السداد، وإلا أيام الائتمان للعميل، وإلا الافتراضي — من تاريخ المستند أو نهاية شهره. */
  function dueDateOf(doc, c) {
    if (doc.due_date) return doc.due_date;
    const st = settings();
    const baseDate = st.due_basis === 'end_of_month' ? endOfMonth(doc.invoice_date) : doc.invoice_date;
    if (doc.terms_snapshot) { const s = JSON.parse(doc.terms_snapshot); if (s.lines && s.lines.length) return addDays(baseDate, Math.max(...s.lines.map((l) => l.dueDays))); }
    if (c && c.credit_days != null) return addDays(baseDate, c.credit_days);
    return addDays(baseDate, st.default_credit_days);
  }

  /** رقم المستند من سلسلته (لكل فرع وسنة مالية) داخل المعاملة نفسها. open: الفترة يجب أن تكون مفتوحة (المستندات المرحّلة). */
  function issueNumber(ctx, docType, branchId, onDate, sourceId, { open = false } = {}) {
    let fy;
    if (open) fy = services.fiscal.assertOpen(onDate).fiscalYearId;
    else {
      const p = services.fiscal.periodFor(onDate);
      if (!p) fail(409, 'NO_FISCAL_PERIOD', 'التاريخ لا يقع في أي فترة مالية معرّفة', { date: onDate });
      fy = p.fiscalYearId ?? p.fiscal_year_id;
    }
    const series = services.numbering.seriesFor(docType);
    const n = services.numbering.issue({ seriesId: series.id, docType, branchId, fiscalYearId: fy, sourceId, userId: ctx.user.id });
    return { number: n.number, seriesId: series.id, fiscalYearId: fy };
  }
  /** قبل أي ترحيل: لا تاريخ مستقبلي، الفترة مفتوحة، نطاق الفرع والسنة غير المقفلة للفرع. */
  function preflight(ctx, branchId, onDate) {
    if (onDate > today()) fail(409, 'FUTURE_DATE', 'تاريخ المستند بعد اليوم', { date: onDate });
    const p = services.fiscal.assertOpen(onDate);
    services.ledger.assertDraftable(ctx, branchId, onDate);
    return p;
  }
  function branchOk(ctx, branchId) {
    if (branchId == null) throw field('branchId', 'REQUIRED');
    if (!services.branches.exists(branchId)) throw field('branchId', 'NOT_FOUND');
    ctx.access.assertBranch(branchId);
    return branchId;
  }
  const approverCheck = (ctx, doc) => {
    if (settings().approver_must_differ === 1 && doc.created_by === ctx.user.id) fail(409, 'APPROVER_MUST_DIFFER', 'المعتمِد يجب أن يختلف عن المنشئ');
  };

  // ── القيود (الكاتب المشترك للوحدات الفرعية) ──
  const J = createJournalWriter(services, { journals: 'sal_journals', lines: 'sal_gl_lines', sourceType: 'sales', seriesDocType: 'sal_gl' });

  // ── الحساب الفرعي للعملاء ──
  function arEntry(e) {
    db.prepare(`INSERT INTO sal_ar_entries (entry_date, due_date, branch_id, customer_id, doc_kind, doc_id, doc_number, account_id, currency_id, debit_fc, credit_fc, debit, credit, gl_source, journal_id, description)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(e.date, e.dueDate || null, e.branchId, e.customerId, e.docKind, e.docId, e.docNumber, e.accountId, e.currencyId,
      e.debitFc || '0', e.creditFc || '0', e.debit || '0', e.credit || '0', e.glSource || 'sales', e.journalId, e.description ? String(e.description).slice(0, 300) : null);
  }
  /** عكس كل حركات مستند في الحساب الفرعي (مرآة) بتاريخ العكس، مرتبطة بقيد العكس. */
  function reverseArEntries(docKind, docId, { date: onDate, journalId, glSource = 'sales', number }) {
    for (const e of db.prepare('SELECT * FROM sal_ar_entries WHERE doc_kind = ? AND doc_id = ?').all(docKind, docId)) {
      arEntry({ date: onDate, branchId: e.branch_id, customerId: e.customer_id, docKind: 'reversal', docId, docNumber: number || e.doc_number, accountId: e.account_id,
        currencyId: e.currency_id, debitFc: e.credit_fc, creditFc: e.debit_fc, debit: e.credit, credit: e.debit, glSource, journalId, description: `عكس ${e.doc_number}` });
    }
  }
  /** رصيد العميل بالعملة الأساسية (مدين − دائن) من الحساب الفرعي. */
  function customerBalance(customerId, asOf = null) {
    const r = db.prepare(`SELECT dec_sum(debit) d, dec_sum(credit) c FROM sal_ar_entries WHERE customer_id = ?${asOf ? ' AND entry_date <= ?' : ''}`).get(customerId, ...(asOf ? [asOf] : []));
    return D.canonical(D.sub(r.d || '0', r.c || '0'));
  }

  // ── البضاعة المسلّمة غير المفوترة لكل سطر تسليم ──
  function gdniOpen(lineId) {
    const r = db.prepare('SELECT dec_sum(qty) q, dec_sum(value) v FROM sal_gdni_moves WHERE delivery_line_id = ?').get(lineId);
    return { qty: r.q || '0', value: r.v || '0' };
  }
  /**
   * حركة على البضاعة المسلّمة غير المفوترة (dq بإشارة). القيمة بتكلفة وحدة التسليم الأصلية، وعندما يعود الرصيد الكمي إلى صفر
   * تُؤخذ القيمة المتبقية بالضبط ⇒ لا بواقي تقريب. يعيد القيمة بإشارة.
   */
  function gdniMove(dl, kind, docId, onDate, dq) {
    if (D.isZero(dq)) return '0';
    const o = gdniOpen(dl.id);
    const next = D.add(o.qty, dq);
    let dv;
    if (D.isZero(next)) dv = D.canonical(D.neg(o.value));
    else dv = amt(D.div(D.mul(dl.cost || '0', dq), dl.base_qty), base().code);
    db.prepare('INSERT INTO sal_gdni_moves (delivery_line_id, doc_kind, doc_id, move_date, qty, value) VALUES (?, ?, ?, ?, ?, ?)').run(dl.id, kind, docId, onDate, D.canonical(dq), D.canonical(dv));
    return D.canonical(dv);
  }
  function reverseGdni(kind, docId, onDate, reversalId) {
    for (const m of db.prepare('SELECT * FROM sal_gdni_moves WHERE doc_kind = ? AND doc_id = ?').all(kind, docId)) {
      db.prepare("INSERT INTO sal_gdni_moves (delivery_line_id, doc_kind, doc_id, move_date, qty, value) VALUES (?, 'reversal', ?, ?, ?, ?)").run(m.delivery_line_id, reversalId, onDate, D.canonical(D.neg(m.qty)), D.canonical(D.neg(m.value)));
    }
  }

  /** سجل حركة المستند (التدقيق): الإنشاء والتعديل والاعتماد والترحيل والعكس والإلغاء بالمستخدم والتوقيت والسبب. */
  function history(entityType, id) {
    return db.prepare('SELECT occurred_at, actor, action, details FROM audit_log WHERE entity_type = ? AND entity_id = ? ORDER BY id').all(entityType, String(id))
      .map((r) => ({ at: r.occurred_at, actor: r.actor, action: r.action, details: r.details ? JSON.parse(r.details) : null }));
  }
  const userName = (id) => (id ? (db.prepare('SELECT username FROM users WHERE id = ?').get(id) || {}).username || null : null);
  const accBrief = (id) => (id ? db.prepare('SELECT id, code, name_ar nameAr, name_en nameEn FROM accounts WHERE id = ?').get(id) || null : null);
  const brief = (table, id) => (id ? db.prepare(`SELECT id, code, name_ar nameAr, name_en nameEn FROM ${table} WHERE id = ?`).get(id) || null : null);

  // [م10] سندات الخزينة التي تنشئها المبيعات داخليًا تتجاوز حارس «حساب العملاء» (الحارس يمنع السند العام على حساب مراقبة العملاء)
  let internalTreasury = 0;
  const viaTreasury = (fn) => { internalTreasury += 1; try { return fn(); } finally { internalTreasury -= 1; } };
  const inTreasuryCall = () => internalTreasury > 0;

  return {
    fail, can, need, base, today, settings, field, stamp, replay, remember, once, dec, date, amt, cur, sumOf, addDays, endOfMonth, atLine, text, rateFor, toBase, taxCode,
    computeDoc, baseQty, itemRow, inUnit, usableItem, factorOf, customerRow, customerVisible, customerSql, assertCustomer, settingAcc, customerAcc, arAccountOf, salesAccountOf,
    returnsAccountOf, discountAccountOf, arControlAccounts, dueDateOf, issueNumber, preflight, branchOk, approverCheck, J, arEntry, reverseArEntries, customerBalance,
    gdniOpen, gdniMove, reverseGdni, history, userName, accBrief, brief, viaTreasury, inTreasuryCall, audit, D, db, DATE_RE,
  };
}

module.exports = { createCommon, DATE_RE };
