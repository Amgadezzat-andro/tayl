'use strict';
const { HttpError, DecimalError } = require('../../core/errors');
const { inTransaction } = require('../../core/db');

/**
 * أدوات مشتركة لوحدة المشتريات (لا كتابة مباشرة إلى جداول المخزون أو الأستاذ أو الخزينة):
 *  - منع التكرار (pur_requests)، قراءة القيم العشرية بلا تقريب صامت، سعر الصرف (الجدول أو يدوي بصلاحية وسبب).
 *  - حساب السطر: إجمالي، خصم، صافي، ضريبة (من رمز ضريبة قابل للضبط)، إجمالي مستحق — كلها بالمحرك العشري.
 *  - الحسابات: المورد ← مجموعته ← الإعدادات؛ أي حساب ناقص ⇒ ACCOUNTING_SETTINGS_MISSING (لا افتراض صامت).
 *  - القيود: pur_journals + pur_gl_lines ثم services.ledger.post() (origin subledger، عملات أجنبية بسعر المستند).
 *  - المستلم غير المفوتر لكل سطر استلام (pur_grni_moves) والتحميل على المخزون عبر services.inventory.documents.revalue().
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
  const settings = () => db.prepare('SELECT * FROM pur_settings WHERE id = 1').get();
  const field = (name, code, extra) => new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { [name]: code }, ...(extra || {}) });

  // ── منع التكرار ──
  function replay(ctx, key, op) {
    if (key == null) return null;
    if (typeof key !== 'string' || !KEY_RE.test(key)) throw field('idempotencyKey', 'INVALID');
    const r = db.prepare('SELECT * FROM pur_requests WHERE idempotency_key = ?').get(key);
    if (!r) return null;
    if (r.operation !== op || r.user_id !== ctx.user.id) fail(409, 'IDEMPOTENCY_KEY_REUSED', 'مفتاح الطلب مستخدم لعملية أخرى');
    return { ...JSON.parse(r.result), replayed: true };
  }
  const remember = (ctx, key, op, result) => { if (key != null) db.prepare('INSERT INTO pur_requests (idempotency_key, operation, user_id, result) VALUES (?, ?, ?, ?)').run(key, op, ctx.user.id, JSON.stringify(result)); };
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

  /** سعر الصرف للمستند: العملة الأساسية 1؛ وإلا الساري في تاريخ المستند من جدول الأسعار، أو يدوي بصلاحية وسبب. */
  function rateFor(ctx, currencyId, onDate, body = {}) {
    const c = cur(currencyId);
    if (!c) throw field('currencyId', 'NOT_FOUND');
    if (c.is_active !== 1) fail(409, 'CURRENCY_INACTIVE', 'العملة معطّلة', { currency: c.code });
    const b = base();
    if (c.id === b.id) return { rate: '1', rateId: null, rateSource: 'base', rateReason: null, code: c.code };
    if (body.rate != null && body.rate !== '') {
      need(ctx, 'purchasing.override_rate');
      const rate = dec(body.rate, 'fx_rate', 'rate', { positive: true });
      if (!body.rateReason || String(body.rateReason).trim().length < 3) throw field('rateReason', 'REQUIRED');
      return { rate, rateId: null, rateSource: 'manual', rateReason: String(body.rateReason).trim().slice(0, 300), code: c.code };
    }
    const snap = services.currencies.rateSnapshot(c.code, onDate, settings().rate_type);
    return { rate: snap.rate, rateId: snap.rateId, rateSource: 'table', rateReason: null, code: c.code };
  }
  const toBase = (x, rate) => amt(D.mul(x, rate), base().code);

  /** رمز ضريبة صالح للاستخدام (لقطة النسبة وقابلية الاسترداد تُحفظ في السطر). */
  function taxCode(id, name = 'taxCodeId') {
    if (id == null) return { id: null, rate: '0', recoverable: 1, account_id: null };
    const t = db.prepare('SELECT * FROM pur_tax_codes WHERE id = ?').get(id);
    if (!t) throw field(name, 'NOT_FOUND');
    if (t.is_active !== 1 || t.is_usable !== 1) fail(409, 'TAX_CODE_INACTIVE', 'رمز الضريبة موقوف', { code: t.code });
    return t;
  }
  /** حساب السطر: gross = كمية × سعر، الخصم (نسبة أو مبلغ صريح)، الصافي، الضريبة على الصافي، الإجمالي. بدقة اعتماد العملة. */
  function computeLine({ qty, unitPrice, discountPct = '0', discount = null, taxRate = '0' }, code, n) {
    const gross = amt(D.mul(qty, unitPrice), code);
    const disc = discount != null ? discount : amt(D.div(D.mul(gross, discountPct), '100'), code);
    if (!D.eq(amt(disc, code), disc)) fail(409, 'TOO_PRECISE', 'الخصم أدق من دقة العملة', { line: n });
    if (D.gt(disc, gross)) fail(409, 'DISCOUNT_EXCEEDS', 'الخصم أكبر من قيمة السطر', { line: n });
    const net = D.canonical(D.sub(gross, disc));
    const tax = amt(D.div(D.mul(net, taxRate), '100'), code);
    return { gross, discount: D.canonical(disc), net, tax, total: D.canonical(D.add(net, tax)) };
  }
  function baseQty(qty, factor, item, n) {
    try { return D.toStorage(D.mul(qty, factor), 'quantity'); } catch { fail(409, 'TOO_PRECISE', 'الكمية بوحدة الأساس أدق من دقة التخزين', { item: item ? item.code : null, line: n }); }
    return null;
  }
  const itemRow = (id) => db.prepare('SELECT * FROM inv_items WHERE id = ?').get(id);
  function usableItem(id, n) {
    const it = itemRow(id);
    if (!it) fail(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { itemId: 'NOT_FOUND' }, line: n });
    if (it.is_active !== 1) fail(409, 'ITEM_INACTIVE', 'الصنف موقوف', { item: it.code, line: n });
    return it;
  }
  const factorOf = (item, unitId, n) => { try { return services.inventory.masters.factorOf(item, unitId); } catch (e) { if (e instanceof HttpError) throw new HttpError(e.status, e.code, e.message, { ...(e.details || {}), line: n }); throw e; } };

  // ── الموردون والحسابات ──
  const supplierRow = (id) => db.prepare('SELECT * FROM pur_suppliers WHERE id = ?').get(id);
  function supplierVisible(ctx, s) {
    if (!s) return false;
    if (s.all_branches === 1 || ctx.access.allBranches) return true;
    const ids = ctx.access.branchIds();
    return db.prepare(`SELECT 1 FROM pur_supplier_branches WHERE supplier_id = ? AND branch_id IN (${ids.map(() => '?').join(',') || 'NULL'})`).get(s.id, ...ids) != null;
  }
  function supplierSql(ctx, col = 's.id') {
    if (ctx.access.allBranches) return { sql: '1 = 1', params: [] };
    const ids = ctx.access.branchIds();
    return { sql: `(EXISTS (SELECT 1 FROM pur_suppliers sx WHERE sx.id = ${col} AND sx.all_branches = 1) OR EXISTS (SELECT 1 FROM pur_supplier_branches sb WHERE sb.supplier_id = ${col} AND sb.branch_id IN (${ids.map(() => '?').join(',') || 'NULL'})))`, params: ids };
  }
  /** مورد صالح لمستند في فرع: موجود ومرئي، نشط، ومسموح بالتعامل معه في هذا الفرع. */
  function assertSupplier(ctx, id, branchId) {
    const s = supplierRow(id);
    if (!s || !supplierVisible(ctx, s)) throw field('supplierId', 'NOT_FOUND');
    if (s.is_active !== 1) fail(409, 'SUPPLIER_INACTIVE', 'المورد موقوف', { supplier: s.code });
    if (s.supplier_type === 'miscellaneous' && settings().allow_misc_suppliers !== 1) fail(409, 'MISC_SUPPLIER_DISABLED', 'المورد المتنوع غير مسموح وفق الإعدادات', { supplier: s.code });
    if (branchId != null && s.all_branches !== 1 && !db.prepare('SELECT 1 FROM pur_supplier_branches WHERE supplier_id = ? AND branch_id = ?').get(s.id, branchId)) {
      fail(409, 'SUPPLIER_BRANCH', 'المورد غير مسموح بالتعامل معه في هذا الفرع', { supplier: s.code });
    }
    return s;
  }
  function settingAcc(col, role) {
    const id = settings()[col];
    if (!id) fail(409, 'ACCOUNTING_SETTINGS_MISSING', 'إعدادات الربط المحاسبي للمشتريات ناقصة', { role });
    return id;
  }
  function supplierAcc(s, col, role) {
    if (s[col]) return s[col];
    const g = s.group_id ? db.prepare(`SELECT ${col} a FROM pur_supplier_groups WHERE id = ?`).get(s.group_id) : null;
    if (g && g.a) return g.a;
    return settingAcc(col, role);
  }
  const apAccountOf = (s) => supplierAcc(s, 'ap_account_id', 'ap');
  const advanceAccountOf = (s) => supplierAcc(s, 'advance_account_id', 'advance');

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
  function preflight(ctx, branchId, onDate) {
    if (onDate > today()) fail(409, 'FUTURE_DATE', 'تاريخ المستند بعد اليوم', { date: onDate });
    const p = services.fiscal.assertOpen(onDate);
    services.ledger.assertDraftable(ctx, branchId, onDate);
    return p;
  }

  // ── القيود ──
  /**
   * صافي السطور لكل (حساب، مركز، عملة، سعر): المبلغان (الأصلي والأساسي) بإشارة. سطر صافيه الأصلي صفر وأساسه غير صفر يصبح سطرًا
   * بالعملة الأساسية؛ وإن اختلفت إشارتا الأصلي والأساسي تبقى السطور كما هي (لا دمج يفقد المعنى).
   */
  function netLines(lines) {
    const b = base();
    const groups = new Map();
    for (const l of lines) {
      if (D.isZero(l.debit || '0') && D.isZero(l.credit || '0') && D.isZero(l.debitFc || '0') && D.isZero(l.creditFc || '0')) continue;
      const k = `${l.accountId}|${l.costCenterId || 0}|${l.currencyId}|${l.rate}|${l.rateSource}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(l);
    }
    const out = [];
    for (const g of groups.values()) {
      const fc = D.sum(g.map((l) => D.sub(l.debitFc || '0', l.creditFc || '0')));
      const bs = D.sum(g.map((l) => D.sub(l.debit || '0', l.credit || '0')));
      const f = g[0];
      if (D.isZero(fc) && D.isZero(bs)) continue;
      if (D.isZero(fc)) {
        const a = D.canonical(D.abs(bs));
        out.push({ ...f, currencyId: b.id, rate: '1', rateSource: 'base', debitFc: D.isNegative(bs) ? '0' : a, creditFc: D.isNegative(bs) ? a : '0', debit: D.isNegative(bs) ? '0' : a, credit: D.isNegative(bs) ? a : '0' });
        continue;
      }
      if (D.isZero(bs) || D.isNegative(fc) !== D.isNegative(bs)) { out.push(...g); continue; }
      const af = D.canonical(D.abs(fc)); const ab = D.canonical(D.abs(bs));
      out.push(D.isNegative(fc) ? { ...f, debitFc: '0', creditFc: af, debit: '0', credit: ab } : { ...f, debitFc: af, creditFc: '0', debit: ab, credit: '0' });
    }
    return out;
  }
  /** سطر بالعملة الأساسية (مبلغ بإشارة: موجب مدين). */
  function baseLine(role, accountId, signed, costCenterId = null) {
    const a = D.canonical(D.abs(signed)); const b = base();
    const neg = D.isNegative(signed);
    return { role, accountId, costCenterId, currencyId: b.id, rate: '1', rateSource: 'base', debitFc: neg ? '0' : a, creditFc: neg ? a : '0', debit: neg ? '0' : a, credit: neg ? a : '0' };
  }
  /** سطر بعملة المستند: المبلغ الأصلي والأساسي بإشارة واحدة. */
  function fcLine(role, accountId, doc, fcSigned, baseSigned, costCenterId = null) {
    if (doc.rate_source === 'base') return baseLine(role, accountId, baseSigned, costCenterId);
    const neg = D.isNegative(fcSigned) || (D.isZero(fcSigned) && D.isNegative(baseSigned));
    const f = D.canonical(D.abs(fcSigned)); const a = D.canonical(D.abs(baseSigned));
    if (D.isZero(f)) return baseLine(role, accountId, baseSigned, costCenterId);
    return { role, accountId, costCenterId, currencyId: doc.currency_id, rate: doc.rate, rateSource: doc.rate_source, debitFc: neg ? '0' : f, creditFc: neg ? f : '0', debit: neg ? '0' : a, credit: neg ? a : '0' };
  }
  /** مركز التكلفة حسب سياسة الحساب: لا مركز لحساب لا يقبله؛ المطلوب يجب أن يُمرر. */
  function ccFor(accountId, cc) {
    const a = db.prepare('SELECT cost_center_policy p FROM accounts WHERE id = ?').get(accountId);
    return a && a.p === 'none' ? null : (cc || null);
  }

  /** قيد مشتريات: الرأس والسطور ثم services.ledger.post() في المعاملة نفسها. يعيد { journalId, glNumber } أو null إن لا سطور. */
  function postJournal(ctx, { sourceKind, sourceId, branchId, date: onDate, description, lines, reversesId = null }) {
    const rows = netLines(lines).map((l) => ({ ...l, costCenterId: ccFor(l.accountId, l.costCenterId) }));
    if (!rows.length) return null;
    const jid = Number(db.prepare('INSERT INTO pur_journals (source_kind, source_id, branch_id, entry_date, description, reverses_id, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(sourceKind, sourceId, branchId, onDate, String(description).slice(0, 300), reversesId, ctx.user.id).lastInsertRowid);
    const ins = db.prepare(`INSERT INTO pur_gl_lines (journal_id, line_no, role, account_id, cost_center_id, currency_id, rate, rate_source, debit_fc, credit_fc, debit, credit)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    rows.forEach((l, i) => ins.run(jid, i + 1, l.role, l.accountId, l.costCenterId, l.currencyId, l.rate, l.rateSource, l.debitFc, l.creditFc, l.debit, l.credit));
    const saved = db.prepare('SELECT * FROM pur_gl_lines WHERE journal_id = ? ORDER BY line_no').all(jid);
    const series = services.numbering.seriesFor('pur_gl');
    const r = services.ledger.post(ctx, {
      sourceType: 'purchasing', sourceId: jid, docType: 'pur_gl', seriesId: series.id, entryKind: 'normal', origin: 'subledger', allowForeign: true,
      branchId, date: onDate, description: String(description).slice(0, 300), futureDateConfirmed: false,
      lines: saved.map((l) => ({ lineNo: l.line_no, lineId: l.id, accountId: l.account_id, costCenterId: l.cost_center_id, currencyId: l.currency_id, rate: l.rate,
        rateSource: l.rate_source, rateId: null, debitFc: l.debit_fc, creditFc: l.credit_fc, debit: l.debit, credit: l.credit })),
      persist: (res) => db.prepare('UPDATE pur_journals SET gl_number = ?, gl_total = ?, fiscal_period_id = ? WHERE id = ?').run(res.number, res.totalBase, res.periodId, jid),
    });
    return { journalId: jid, glNumber: r.number };
  }
  /** قيد عكسي مرآة للأصل (نفس العملات والأسعار والمبالغ، الأطراف معكوسة) بتاريخ العكس. */
  function reverseJournal(ctx, journalId, { date: onDate, description }) {
    if (!journalId) return null;
    const j = db.prepare('SELECT * FROM pur_journals WHERE id = ?').get(journalId);
    const ls = db.prepare('SELECT * FROM pur_gl_lines WHERE journal_id = ? ORDER BY line_no').all(journalId);
    return postJournal(ctx, { sourceKind: 'reversal', sourceId: j.id, branchId: j.branch_id, date: onDate, description: description || `عكس ${j.gl_number}`, reversesId: j.id,
      lines: ls.map((l) => ({ role: l.role, accountId: l.account_id, costCenterId: l.cost_center_id, currencyId: l.currency_id, rate: l.rate, rateSource: l.rate_source,
        debitFc: l.credit_fc, creditFc: l.debit_fc, debit: l.credit, credit: l.debit })) });
  }
  const glOf = (journalId) => (journalId ? db.prepare(`SELECT l.*, a.code account_code, a.name_ar account_name_ar, a.name_en account_name_en, c.code currency_code
    FROM pur_gl_lines l JOIN accounts a ON a.id = l.account_id JOIN currencies c ON c.id = l.currency_id WHERE l.journal_id = ? ORDER BY l.line_no`).all(journalId)
    .map((l) => ({ lineNo: l.line_no, role: l.role, accountId: l.account_id, accountCode: l.account_code, accountNameAr: l.account_name_ar, accountNameEn: l.account_name_en,
      costCenterId: l.cost_center_id, currency: l.currency_code, rate: l.rate, debitFc: l.debit_fc, creditFc: l.credit_fc, debit: l.debit, credit: l.credit })) : []);
  const journalNumber = (id) => (id ? (db.prepare('SELECT gl_number FROM pur_journals WHERE id = ?').get(id) || {}).gl_number || null : null);

  // ── حساب المورد الفرعي ──
  function apEntry(e) {
    db.prepare(`INSERT INTO pur_ap_entries (entry_date, due_date, branch_id, supplier_id, ledger, doc_kind, doc_id, doc_number, account_id, currency_id, debit_fc, credit_fc, debit, credit, journal_id, description)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(e.date, e.dueDate || null, e.branchId, e.supplierId, e.ledger || 'ap', e.docKind, e.docId, e.docNumber, e.accountId, e.currencyId,
      e.debitFc || '0', e.creditFc || '0', e.debit || '0', e.credit || '0', e.journalId || null, e.description ? String(e.description).slice(0, 300) : null);
  }
  /** عكس كل حركات مستند في الحساب الفرعي (مرآة) بتاريخ العكس. */
  function reverseApEntries(docKind, docId, { date: onDate, journalId, number }) {
    for (const e of db.prepare('SELECT * FROM pur_ap_entries WHERE doc_kind = ? AND doc_id = ?').all(docKind, docId)) {
      apEntry({ date: onDate, branchId: e.branch_id, supplierId: e.supplier_id, ledger: e.ledger, docKind: 'reversal', docId, docNumber: number || e.doc_number, accountId: e.account_id,
        currencyId: e.currency_id, debitFc: e.credit_fc, creditFc: e.debit_fc, debit: e.credit, credit: e.debit, journalId, description: `عكس ${e.doc_number}` });
    }
  }

  // ── المستلم غير المفوتر لكل سطر استلام ──
  function grniOpen(receiptLineId) {
    const r = db.prepare('SELECT dec_sum(qty) q, dec_sum(value) v FROM pur_grni_moves WHERE receipt_line_id = ?').get(receiptLineId);
    return { qty: r.q || '0', value: r.v || '0' };
  }
  /**
   * حركة على المستلم غير المفوتر (dq بإشارة). القيمة بتكلفة وحدة الاستلام الأصلية، وعندما يعود الرصيد الكمي إلى صفر
   * تُؤخذ القيمة المتبقية بالضبط ⇒ لا بواقي تقريب أبدًا. يعيد القيمة بإشارة.
   */
  function grniMove(rl, kind, docId, onDate, dq, valueOverride = null) {
    if (D.isZero(dq) && valueOverride == null) return '0';
    const o = grniOpen(rl.id);
    const next = D.add(o.qty, dq);
    let dv;
    if (valueOverride != null) dv = valueOverride;
    else if (D.isZero(next)) dv = D.canonical(D.neg(o.value));
    else dv = amt(D.div(D.mul(rl.value || '0', dq), rl.base_qty), base().code);
    db.prepare('INSERT INTO pur_grni_moves (receipt_line_id, doc_kind, doc_id, move_date, qty, value) VALUES (?, ?, ?, ?, ?, ?)').run(rl.id, kind, docId, onDate, D.canonical(dq), D.canonical(dv));
    return D.canonical(dv);
  }
  /** عكس حركات مستند على المستلم غير المفوتر (مرآة). */
  function reverseGrni(kind, docId, onDate, reversalId) {
    for (const m of db.prepare('SELECT * FROM pur_grni_moves WHERE doc_kind = ? AND doc_id = ?').all(kind, docId)) {
      db.prepare("INSERT INTO pur_grni_moves (receipt_line_id, doc_kind, doc_id, move_date, qty, value) VALUES (?, 'reversal', ?, ?, ?, ?)").run(m.receipt_line_id, reversalId, onDate, D.canonical(D.neg(m.qty)), D.canonical(D.neg(m.value)));
    }
  }

  /**
   * التحميل على المخزون (المصروفات الإضافية وفروق الأسعار) لسطر استلام: المبلغ (أساسي بإشارة) يوزَّع على حركات الإضافة للسطر
   * حسب الكمية؛ الجزء المقابل للكمية الباقية في مجمعها يُحمَّل على المخزون بإعادة تقييم عبر محرك المخزون، والباقي (المستهلك/المصروف)
   * يعود للمستدعي ليُقيد على حساب الفروق. لا تعديل لأي حركة تاريخية. يعيد { onhand, consumed, docs }.
   * التاريخ: تاريخ المستند أو آخر حركة على المجمع أيهما أحدث (لا ترحيل بأثر رجعي في المخزون).
   */
  function capitalizePlan(rl, amount) {
    const b = base().code;
    const moves = db.prepare(`SELECT m.* FROM inv_moves m WHERE m.line_id IN (?, ?) AND m.direction = 'in' AND m.reverses_move_id IS NULL ORDER BY m.id`).all(rl.inv_line_id || 0, rl.inv_reject_line_id || 0);
    if (!moves.length || D.isZero(amount)) return { parts: [], onhand: '0', consumed: D.canonical(amount) };
    const shares = D.allocate(amount, moves.map((m) => m.qty), 'amount', b);
    const parts = [];
    let onhand = '0';
    moves.forEach((m, i) => {
      const part = shares[i];
      const p = db.prepare('SELECT qty, value, last_move_id FROM inv_pools WHERE item_id = ? AND warehouse_id = ? AND batch_key = ?').get(m.item_id, m.warehouse_id, m.batch_id || 0) || { qty: '0', value: '0' };
      const pq = D.gt(p.qty, '0') ? p.qty : '0';
      const oq = D.min(pq, m.qty);
      let oh = D.isZero(oq) ? '0' : D.eq(oq, m.qty) ? part : amt(D.div(D.mul(part, oq), m.qty), b);
      if (D.isNegative(D.add(p.value, oh))) oh = D.canonical(D.neg(p.value));
      oh = D.canonical(oh);
      const last = p.last_move_id ? db.prepare('SELECT move_date FROM inv_moves WHERE id = ?').get(p.last_move_id).move_date : null;
      parts.push({ itemId: m.item_id, warehouseId: m.warehouse_id, batchId: m.batch_id, amount: oh, lastDate: last });
      onhand = D.canonical(D.add(onhand, oh));
    });
    return { parts, onhand, consumed: D.canonical(D.sub(amount, onhand)) };
  }
  /** تنفيذ خطط التحميل لعدة سطور: مستند إعادة تقييم واحد لكل مخزن عبر محرك المخزون. يعيد معرفات المستندات وأرقامها. */
  function capitalizeApply(ctx, plans, { date: onDate, ref, reason }) {
    const byWh = new Map();
    for (const pl of plans) for (const x of pl.parts) {
      if (D.isZero(x.amount)) continue;
      if (!byWh.has(x.warehouseId)) byWh.set(x.warehouseId, new Map());
      const m = byWh.get(x.warehouseId); const k = `${x.itemId}|${x.batchId || 0}`;
      const cur0 = m.get(k) || { itemId: x.itemId, batchId: x.batchId, amount: '0', lastDate: x.lastDate };
      cur0.amount = D.canonical(D.add(cur0.amount, x.amount));
      if (x.lastDate && (!cur0.lastDate || x.lastDate > cur0.lastDate)) cur0.lastDate = x.lastDate;
      m.set(k, cur0);
    }
    const docs = [];
    const grni = settingAcc('grni_account_id', 'grni');
    for (const [whId, m] of byWh) {
      const lines = [...m.values()].filter((x) => !D.isZero(x.amount));
      if (!lines.length) continue;
      const d = lines.reduce((acc, x) => (x.lastDate && x.lastDate > acc ? x.lastDate : acc), onDate);
      const r = services.inventory.documents.revalue(ctx, { warehouseId: whId, date: d, reason, externalRef: ref, counterAccountId: grni, sourceModule: 'purchases', lines });
      docs.push({ id: r.id, number: r.number, glNumber: r.glNumber, date: d });
    }
    return docs;
  }

  return {
    fail, can, need, base, today, settings, field, replay, remember, once, dec, date, amt, cur, sumOf, addDays, rateFor, toBase, taxCode, computeLine, baseQty,
    itemRow, usableItem, factorOf, supplierRow, supplierVisible, supplierSql, assertSupplier, settingAcc, apAccountOf, advanceAccountOf, issueNumber, preflight,
    netLines, baseLine, fcLine, postJournal, reverseJournal, glOf, journalNumber, apEntry, reverseApEntries, grniOpen, grniMove, reverseGrni, capitalizePlan, capitalizeApply,
    audit, D, db, DATE_RE,
  };
}

module.exports = { createCommon, DATE_RE };
