'use strict';
const { HttpError, DecimalError } = require('../../core/errors');
const { inTransaction } = require('../../core/db');
const { createJournalWriter } = require('../../core/subledger-journal');

/**
 * أدوات مشتركة لوحدة التصنيع (لا كتابة مباشرة إلى جداول المخزون أو الأستاذ):
 *  - منع التكرار (mfg_requests)، قراءة القيم العشرية بلا تقريب صامت، الترقيم لكل فرع/سنة مالية، فحص ما قبل الترحيل.
 *  - الحسابات: إعدادات التصنيع ← المنتج؛ أي حساب ناقص ⇒ ACCOUNTING_SETTINGS_MISSING (لا افتراض صامت ولا ترحيل).
 *  - القيود: mfg_journals + mfg_gl_lines ثم services.ledger.post() (الكاتب المشترك للوحدات الفرعية) — بالعملة الأساسية فقط.
 *  - دفتر WIP لكل أمر: mfg_wip_moves (حركات بإشارة غير قابلة للتعديل)؛ الرصيد = مجموعها، ولا يُصفَّر إلا بتحويل التكلفة أو معالجتها.
 */
const KEY_RE = /^[A-Za-z0-9_.:-]{8,100}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ROLES = {
  wip: ['asset'], labor_applied: ['liability', 'expense', 'cogs'], overhead_applied: ['liability', 'expense', 'cogs'], overhead_expense: ['expense', 'cogs'],
  overhead_counter: ['asset', 'liability'], abnormal: ['expense', 'cogs'], variance: ['expense', 'cogs'], cogs: ['cogs', 'expense'],
};
const SETTING_ACCOUNTS = [['wipAccountId', 'wip_account_id', 'wip'], ['laborAppliedAccountId', 'labor_applied_account_id', 'labor_applied'],
  ['overheadAppliedAccountId', 'overhead_applied_account_id', 'overhead_applied'], ['overheadExpenseAccountId', 'overhead_expense_account_id', 'overhead_expense'],
  ['overheadCounterAccountId', 'overhead_counter_account_id', 'overhead_counter'], ['abnormalScrapAccountId', 'abnormal_scrap_account_id', 'abnormal'],
  ['varianceAccountId', 'variance_account_id', 'variance']];

function createCommon(services) {
  const { db, decimal: D, audit } = services;
  const fail = (status, code, message, details) => { throw new HttpError(status, code, message, details); };
  const can = (ctx, p) => ctx.access.can(p);
  const need = (ctx, p) => { if (!can(ctx, p)) fail(403, 'FORBIDDEN', 'لا تملك صلاحية تنفيذ هذه العملية', { permission: p }); };
  const base = () => services.ledger.baseCurrency();
  const today = () => services.ledger.today();
  const settings = () => db.prepare('SELECT * FROM mfg_settings WHERE id = 1').get();
  const field = (name, code, extra) => new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { [name]: code }, ...(extra || {}) });
  const stamp = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

  // ── منع التكرار ──
  function replay(ctx, key, op) {
    if (key == null) return null;
    if (typeof key !== 'string' || !KEY_RE.test(key)) throw field('idempotencyKey', 'INVALID');
    const r = db.prepare('SELECT * FROM mfg_requests WHERE idempotency_key = ?').get(key);
    if (!r) return null;
    if (r.operation !== op || r.user_id !== ctx.user.id) fail(409, 'IDEMPOTENCY_KEY_REUSED', 'مفتاح الطلب مستخدم لعملية أخرى');
    return { ...JSON.parse(r.result), replayed: true };
  }
  const remember = (ctx, key, op, result) => { if (key != null) db.prepare('INSERT INTO mfg_requests (idempotency_key, operation, user_id, result) VALUES (?, ?, ?, ?)').run(key, op, ctx.user.id, JSON.stringify(result)); };
  /** عملية ذرية (BEGIN IMMEDIATE) بمفتاح منع تكرار: نفس المفتاح ⇒ نفس النتيجة دون تنفيذ ثانٍ. */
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
  const pct = (v, name, { max = '100', allowNull = false, dflt = null } = {}) => {
    if ((v == null || v === '') && dflt != null) return dflt;
    const x = dec(v, 'rate', name, { allowNull });
    if (x != null && max != null && D.gt(x, max)) throw field(name, 'OUT_OF_RANGE');
    return x;
  };
  const date = (v, name, { required = true } = {}) => {
    if (v == null || v === '') { if (required) throw field(name, 'REQUIRED'); return null; }
    if (typeof v !== 'string' || !DATE_RE.test(v) || Number.isNaN(Date.parse(v + 'T00:00:00Z')) || new Date(v + 'T00:00:00Z').toISOString().slice(0, 10) !== v) throw field(name, 'INVALID');
    return v;
  };
  const text = (v, max, { min = 0, name = 'notes' } = {}) => {
    if (v == null || String(v).trim() === '') return null;
    const s = String(v).trim();
    if (s.length < min) throw field(name, 'TOO_SHORT');
    return s.slice(0, max);
  };
  const reason = (v, name = 'reason', { required = true } = {}) => {
    const s = v == null ? '' : String(v).trim();
    if (!s) { if (required) throw field(name, 'REQUIRED'); return null; }
    if (s.length < 3) throw field(name, 'TOO_SHORT');
    return s.slice(0, 500);
  };
  const idOf = (v, name, { required = true } = {}) => {
    if (v == null || v === '') { if (required) throw field(name, 'REQUIRED'); return null; }
    const n = typeof v === 'number' ? v : /^\d{1,15}$/.test(String(v)) ? Number(v) : NaN;
    if (!Number.isSafeInteger(n) || n < 1) throw field(name, 'INVALID');
    return n;
  };
  const amt = (x) => D.commit(x, 'amount', base().code);
  const qtyc = (x) => D.commit(x, 'quantity');
  const ucost = (v, q) => (D.isZero(q) ? '0' : D.commit(D.div(v, q), 'unit_cost'));
  const add = (a, b) => D.canonical(D.add(a || '0', b || '0'));
  const sub = (a, b) => D.canonical(D.sub(a || '0', b || '0'));
  const neg = (a) => D.canonical(D.neg(a || '0'));
  const sumOf = (rows, k) => D.canonical(D.sum(rows.map((r) => (k ? r[k] : r) || '0').concat(['0'])));
  const atLine = (n, fn) => { try { return fn(); } catch (e) { if (e instanceof HttpError) throw new HttpError(e.status, e.code, e.message, { ...(e.details || {}), line: n }); throw e; } };

  // ── المراجع ──
  const itemRow = (id) => db.prepare('SELECT * FROM inv_items WHERE id = ?').get(id);
  const productRow = (itemId) => db.prepare('SELECT * FROM mfg_products WHERE item_id = ?').get(itemId);
  const whRow = (id) => db.prepare('SELECT * FROM inv_warehouses WHERE id = ?').get(id);
  const stageRow = (id) => db.prepare('SELECT * FROM mfg_stages WHERE id = ?').get(id);
  const wcRow = (id) => db.prepare('SELECT * FROM mfg_work_centers WHERE id = ?').get(id);
  function usableItem(id, name = 'itemId') {
    const it = itemRow(id);
    if (!it) throw field(name, 'NOT_FOUND');
    if (it.is_active !== 1) fail(409, 'ITEM_INACTIVE', 'الصنف موقوف', { item: it.code });
    if (it.is_stock !== 1) fail(409, 'ITEM_NOT_STOCK', 'الصنف غير مخزني ولا يقبل حركات مخزنية', { item: it.code });
    return it;
  }
  const factorOf = (item, unitId) => services.inventory.masters.factorOf(item, unitId);
  function toBase(qty, factor, item) {
    try { return D.toStorage(D.mul(qty, factor), 'quantity'); } catch { fail(409, 'TOO_PRECISE', 'الكمية بوحدة الأساس أدق من دقة التخزين', { item: item ? item.code : null }); }
    return null;
  }
  function warehouse(ctx, id, name = 'warehouseId') {
    if (id == null) throw field(name, 'REQUIRED');
    return services.inventory.warehouses.assertWarehouse(ctx, id, { active: true, field: name });
  }
  function branchOk(ctx, branchId) {
    if (branchId == null) throw field('branchId', 'REQUIRED');
    if (!services.branches.exists(branchId)) throw field('branchId', 'NOT_FOUND');
    ctx.access.assertBranch(branchId);
    return branchId;
  }

  // ── الحسابات ──
  function checkAccount(id, role, name) {
    const a = db.prepare('SELECT id, code, class_code, is_group, is_active FROM accounts WHERE id = ?').get(id);
    if (!a) throw field(name, 'NOT_FOUND');
    if (a.is_group === 1) fail(409, 'ACCOUNT_NOT_DETAIL', 'الحساب تجميعي؛ اختر حسابًا تفصيليًا', { field: name, account: a.code });
    if (a.is_active !== 1) fail(409, 'ACCOUNT_INACTIVE', 'الحساب معطّل', { field: name, account: a.code });
    if (!ROLES[role].includes(a.class_code)) fail(409, 'ACCOUNT_CLASS_NOT_ALLOWED', 'تصنيف الحساب لا يناسب هذا الدور', { field: name, account: a.code, role, allowed: ROLES[role] });
    return a;
  }
  function settingAcc(col, role) {
    const id = settings()[col];
    if (!id) fail(409, 'ACCOUNTING_SETTINGS_MISSING', 'إعدادات الربط المحاسبي للتصنيع ناقصة', { role });
    return id;
  }
  /** حساب الإنتاج تحت التشغيل للمنتج: المنتج الصناعي ← الإعدادات. */
  const wipAccountFor = (itemId) => { const p = productRow(itemId); return (p && p.wip_account_id) || settingAcc('wip_account_id', 'wip'); };
  const varianceAccountFor = (itemId) => { const p = productRow(itemId); return (p && p.variance_account_id) || settingAcc('variance_account_id', 'variance'); };
  const accBrief = (id) => (id ? db.prepare('SELECT id, code, name_ar nameAr, name_en nameEn FROM accounts WHERE id = ?').get(id) || null : null);
  const brief = (table, id) => (id ? db.prepare(`SELECT id, code, name_ar nameAr, name_en nameEn FROM ${table} WHERE id = ?`).get(id) || null : null);

  // ── الترقيم والفترات ──
  function issueNumber(ctx, docType, branchId, onDate, sourceId, { open = true } = {}) {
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

  // ── القيود (الكاتب المشترك للوحدات الفرعية؛ بالعملة الأساسية) ──
  const J = createJournalWriter(services, { journals: 'mfg_journals', lines: 'mfg_gl_lines', sourceType: 'manufacturing', seriesDocType: 'mfg_gl' });
  /** سطر قيد بالعملة الأساسية (مبلغ موجب؛ side = 'debit'|'credit'). */
  const line = (role, accountId, side, amount, costCenterId = null) => J.baseLine(role, accountId, side === 'debit' ? amount : neg(amount), costCenterId);

  // ── دفتر WIP ──
  function wipMove(m) {
    if (D.isZero(m.amount) && D.isZero(m.qty || '0')) return null;
    return Number(db.prepare(`INSERT INTO mfg_wip_moves (order_id, move_date, stage_id, element, source_kind, source_id, amount, qty) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(m.orderId, m.date, m.stageId || null, m.element, m.sourceKind, m.sourceId, D.canonical(m.amount), D.canonical(m.qty || '0')).lastInsertRowid);
  }
  /** عكس كل حركات WIP لمستند (مرآة بتاريخ العكس). */
  function reverseWip(sourceKind, sourceId, onDate) {
    const rows = db.prepare('SELECT * FROM mfg_wip_moves WHERE source_kind = ? AND source_id = ? AND reverses_id IS NULL AND NOT EXISTS (SELECT 1 FROM mfg_wip_moves r WHERE r.reverses_id = mfg_wip_moves.id)').all(sourceKind, sourceId);
    for (const m of rows) {
      db.prepare(`INSERT INTO mfg_wip_moves (order_id, move_date, stage_id, element, source_kind, source_id, amount, qty, reverses_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(m.order_id, onDate, m.stage_id, m.element, m.source_kind, m.source_id, neg(m.amount), neg(m.qty), m.id);
    }
    // [v1.2.1 FIX-01] العكس لا يترك رصيد WIP سالبًا (مثل عكس صرف بعد استلام نهائي استهلكه)
    for (const oid of new Set(rows.map((m) => m.order_id))) assertWipNonNegative(oid, onDate);
    return rows.length;
  }
  /** رصيد WIP للأمر (اختياريًا حتى تاريخ، ولمرحلة). */
  function wipBalance(orderId, { asOf = null, stageId } = {}) {
    const w = ['order_id = ?']; const p = [orderId];
    if (asOf) { w.push('move_date <= ?'); p.push(asOf); }
    if (stageId !== undefined) { w.push('stage_id IS ?'); p.push(stageId); }
    return db.prepare(`SELECT dec_sum(amount) a FROM mfg_wip_moves WHERE ${w.join(' AND ')}`).get(...p).a || '0';
  }

  // ── [v1.2.1 FIX-01] حارس التاريخ الرجعي للتصنيع (حسب الأثر على تكلفة WIP) ──
  /**
   * الاستلام يستهلك رصيد WIP المتاح في تاريخه: لا استلام بتاريخ يسبق أي حركة WIP على الأمر (صرف/مرتجع/عمالة/توزيع/استلام سابق/عكس)،
   * وإلا حُسبت تكلفته من حركات لاحقة لتاريخه وأصبح رصيد WIP التاريخي سالبًا.
   */
  function assertReceiptDate(o, date) {
    services.backdate.assert({ date, code: 'MFG_BACKDATED_RECEIPT', entity: { order: o.number },
      message: 'تاريخ الاستلام يسبق آخر حركة على أمر الإنتاج (صرف/عمالة/توزيع/استلام)؛ تكلفة الاستلام تُحسب من الحركات المتاحة في تاريخه فقط — استخدم تاريخًا لا يسبق آخر حركة',
      sources: [{ kind: 'wip_move', sql: 'SELECT max(move_date) d FROM mfg_wip_moves WHERE order_id = ?', params: [o.id] }] });
  }
  /** المدخلات (صرف/مرتجع/عمالة/توزيع) لا تسبق استلامًا مرحّلًا على الأمر: الاستلام احتسب تكلفته من رصيد WIP في تاريخه. */
  function assertInputDate(o, date) {
    services.backdate.assert({ date, code: 'MFG_BACKDATED_INPUT', entity: { order: o.number },
      message: 'تاريخ الحركة يسبق استلام إنتاج مرحّلًا على الأمر؛ احتُسبت تكلفة ذلك الاستلام من رصيد WIP في تاريخه — استخدم تاريخًا لا يسبق آخر استلام أو اعكس الاستلام أولًا',
      sources: [{ kind: 'mfg_receipt', sql: "SELECT max(receipt_date) d FROM mfg_receipts WHERE order_id = ? AND status = 'posted'", params: [o.id] }] });
  }
  /** رصيد WIP للأمر في نهاية كل يوم من fromDate فصاعدًا لا يصبح سالبًا (شبكة أمان بعد أي حركة سالبة/عكس). */
  function assertWipNonNegative(orderId, fromDate) {
    let bal = '0'; let day = null;
    const check = () => { if (day && day >= fromDate && D.isNegative(bal)) fail(409, 'MFG_WIP_NEGATIVE', 'العملية تجعل رصيد الإنتاج تحت التشغيل للأمر سالبًا في تاريخ لاحق؛ اعكس الاستلامات اللاحقة أولًا', { date: day, balance: D.canonical(bal) }); };
    for (const m of db.prepare('SELECT move_date, amount FROM mfg_wip_moves WHERE order_id = ? ORDER BY move_date, id').iterate(orderId)) {
      if (day !== null && m.move_date !== day) check();
      day = m.move_date; bal = D.add(bal, m.amount);
    }
    check();
  }

  /** سجل حركة المستند (التدقيق). */
  function history(entityType, id) {
    return db.prepare('SELECT occurred_at, actor, action, details FROM audit_log WHERE entity_type = ? AND entity_id = ? ORDER BY id').all(entityType, String(id))
      .map((r) => ({ at: r.occurred_at, actor: r.actor, action: r.action, details: r.details ? JSON.parse(r.details) : null }));
  }
  const userName = (id) => (id ? (db.prepare('SELECT username FROM users WHERE id = ?').get(id) || {}).username || null : null);
  /** تاريخ عكس افتراضي: اليوم إن كان بعد تاريخ المستند، وإلا تاريخه؛ ولا يسبق الأصل. */
  function reversalDate(v, original) {
    const d = v ? date(v, 'date') : (today() > original ? today() : original);
    if (d < original) fail(409, 'REVERSAL_DATE', 'تاريخ العكس لا يسبق تاريخ المستند الأصلي', { original });
    return d;
  }

  return {
    fail, can, need, base, today, settings, field, stamp, replay, remember, once, dec, pct, date, text, reason, idOf, amt, qtyc, ucost, add, sub, neg, sumOf, atLine,
    itemRow, productRow, whRow, stageRow, wcRow, usableItem, factorOf, toBase, warehouse, branchOk, checkAccount, settingAcc, wipAccountFor, varianceAccountFor,
    accBrief, brief, issueNumber, preflight, J, line, wipMove, reverseWip, wipBalance, assertReceiptDate, assertInputDate, assertWipNonNegative, history, userName, reversalDate, audit, D, db, DATE_RE, SETTING_ACCOUNTS, ROLES,
  };
}

module.exports = { createCommon, DATE_RE, SETTING_ACCOUNTS };
