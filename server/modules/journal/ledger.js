'use strict';
const { HttpError, DecimalError } = require('../../core/errors');
const { inTransaction } = require('../../core/db');

/**
 * محرك الترحيل — services.ledger.post(): النقطة المركزية الوحيدة للكتابة في الأستاذ العام (gl_entries).
 *
 * معاملة واحدة (BEGIN IMMEDIATE) تشمل: التحقق، المبالغ الأساسية، إصدار الرقم، حفظ المستند (persist)، الأستاذ، التدقيق.
 * أي فشل ⇒ لا شيء يُحفظ ولا رقم يُستهلك. القاعدة تعيد فحص القواعد نفسها بـ triggers (الدفاع الثاني).
 *
 * لا ثقة بما فُحص عند الحفظ: كل مبلغ وسعر يُقرأ كما هو مخزن ويمر بـ decimal.fromStorage (يرفض غير القانوني)
 * ثم يُتحقق من الموجب والطرف الواحد ودقة الاعتماد — حتى لو دخلت قيمة بتجاوز CHECK (PRAGMA ignore_check_constraints).
 *
 * المبالغ الأساسية: السطور تُجمَّع حسب (العملة، السعر، الطرف)؛ مجموع كل مجموعة يُحوَّل مرة واحدة بسياسة العملة الأساسية
 * ثم يُوزَّع على سطورها بـ decimal.allocate (أكبر الباقي، حتمي). الاتزان بالعملة الأساسية بالضبط بلا هامش؛
 * والقيد بعملة واحدة يتزن بها أيضًا. الفرق الحقيقي لا يُسوّى آليًا: يُرفض الترحيل ويُعرض الفرق.
 *
 * [م4] origin = 'system': مستندات دورة الإقفال السنوي (قيد الإقفال، ترحيل الأرصدة، وعكسهما). سطورها أرصدة محسوبة تحمل
 * مبالغها الأساسية (لا تحويل جديد، كالعكسي)، وتُرحَّل في فترة مفتوحة أو مغلقة (لا مقفلة نهائيًا)، ولا يُشترط اتزانها
 * بعملة أجنبية واحدة (الأرصدة لا تتقابل بالعملة الأجنبية بالضرورة؛ الاتزان بالعملة الأساسية إلزامي دائمًا).
 * guards: وحدات أخرى تسجّل شروطًا إضافية على كل ترحيل (مثل: السنة مُقفلة لهذا الفرع).
 *
 * [م6] origin = 'subledger': قيود الوحدات الفرعية (المخزون). سطورها بالعملة الأساسية بمبالغ محسوبة (لا تحويل)، والحساب
 * تفصيلي نشط ضمن النطاق (حسابات المراقبة مثل المخزون مسموحة: لا يُشترط allow_manual_entry)، وسياسة مركز التكلفة سارية،
 * والفترة مفتوحة، وكل الحراس (السنة المُقفلة للفرع) سارية. قيد عادي دائمًا (لا افتتاحي ولا إقفال).
 * [م7] allowForeign: الوحدة الفرعية (المشتريات) ترسل سطورًا بعملة أجنبية بسعر صرف محفوظ في مستندها ومبلغ أساسي محسوب
 * (لا تحويل جديد هنا)؛ الاتزان بالعملة الأساسية إلزامي، والقيد بعملة واحدة يتزن بها أيضًا. المخزون يبقى بالعملة الأساسية فقط.
 */
const pad2 = (n) => String(n).padStart(2, '0');
/** تاريخ اليوم المحلي للجهاز (للتحقق من التاريخ المستقبلي فقط). */
const localToday = () => { const d = new Date(); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };

function createLedger(services, { today = localToday } = {}) {
  const { db, decimal: D, audit } = services;
  const fail = (status, code, message, details) => { throw new HttpError(status, code, message, details); };
  const guards = [];
  const integrityChecks = [];
  const controls = [];   // [v1.2.1 FIX-07/08] حسابات المراقبة ودفاترها الفرعية

  // ── [v1.2.1 FIX-07/08] سجل حسابات المراقبة ──
  /**
   * كل وحدة لها دفتر فرعي تسجّل: { key, label: { ar, en }, accounts(): [accountId], subledger(): [{ branchId, accountId, amount }], allowOpening?,
   *   includes?(accountId) — سؤال مفهرس سريع بنفس معنى accounts().includes (للحراس في كل مستند)،
   *   subledgerFc?() — [{ branchId, accountId, currencyId, amount }] بالمبلغ الأصلي للعملات الأجنبية فقط، للدفاتر التي تحفظه }
   * amount بالعملة الأساسية بإشارة الأستاذ (موجب = مدين). الحساب الواحد قد يخدم أكثر من دفتر (يُجمع ما يخصه من كل دفتر).
   */
  function registerControl(c) {
    if (!c || typeof c.key !== 'string' || typeof c.accounts !== 'function' || typeof c.subledger !== 'function') throw new Error('registerControl: { key, accounts(), subledger() }');
    if (controls.some((x) => x.key === c.key)) throw new Error(`حساب مراقبة مكرر: ${c.key}`);
    controls.push(c);
  }
  /** خريطة الحساب ← مفاتيح الدفاتر الفرعية التي يراقبها (الإعدادات الحالية). */
  function controlMap() {
    const m = new Map();
    for (const c of controls) for (const a of c.accounts()) if (a != null) { if (!m.has(a)) m.set(a, []); if (!m.get(a).includes(c.key)) m.get(a).push(c.key); }
    return m;
  }
  /**
   * [v1.2.1 §5] حماية إعداد حساب مراقبة لا يُحفظ حسابه في كل بند من دفتره (GRNI/GDNI): لا تغيير مع رصيد مفتوح في الدفتر أو رصيد على الحساب
   * القديم في أي فرع — وإلا بقي الرصيد التاريخي على القديم وطابق الدفتر الجديد بفرق. التغيير المسموح يُدقَّق (من/إلى/المستخدم).
   */
  function assertControlSettingChange(ctx, { setting, from, to, openValue = '0', source }) {
    if (from == null || from === to) return;
    const bal = db.prepare("SELECT b.code branch, dec_sum(g.debit) d, dec_sum(g.credit) c FROM gl_entries g JOIN branches b ON b.id = g.branch_id WHERE g.account_id = ? AND g.source_type <> 'carry_forward' GROUP BY g.branch_id").all(from)
      .map((r) => ({ branch: r.branch, balance: D.canonical(D.sub(r.d, r.c)) })).filter((r) => !D.isZero(r.balance));
    if (!D.isZero(openValue) || bal.length) {
      fail(409, 'SETTING_LOCKED_OPEN_ITEMS', 'لا يمكن تغيير هذا الحساب وعليه رصيد مفتوح في دفتره الفرعي أو في الأستاذ؛ سوِّ البنود المفتوحة أولًا (فوترة/عكس) ثم غيّر الحساب', { setting, openValue: D.canonical(openValue), balances: bal });
    }
    const code = (id) => (id ? (db.prepare('SELECT code FROM accounts WHERE id = ?').get(id) || {}).code : null);
    audit.fromCtx(ctx, { action: 'ledger.control_setting_changed', source: source || 'journal', entityType: 'setting', entityId: setting, details: { setting, from: code(from), to: code(to) } });
  }
  /**
   * الدفاتر الفرعية التي يراقبها الحساب (أو [] إن لم يكن حساب مراقبة). [v1.2.1 مراجعة] يُستدعى مع كل سطر قيد يدوي وكل مستند مخزني/خزينة،
   * فلا يبني القائمة كاملة: كل دفتر يجيب بسؤال مفهرس لحساب واحد (includes) إن وفّره، وإلا تُستخدم accounts().
   */
  const controlOf = (accountId) => {
    if (accountId == null) return [];
    const out = [];
    for (const c of controls) if (c.includes ? c.includes(accountId) : c.accounts().includes(accountId)) out.push(c.key);
    return out;
  };
  /**
   * [v1.2.1 مراجعة] المطابقة بالعملة الأصلية لكل (حساب، فرع، عملة أجنبية) للدفاتر التي تحفظ المبلغ الأصلي (subledgerFc).
   * لا تُقارن «القيمة الأساسية لكل عملة»: فرق الصرف المحقق يُسجَّل في الدفتر بعملة المستند (أصلي 0) وفي الأستاذ بسطر بالعملة الأساسية —
   * اختلاف تصنيف مشروع؛ القيمة الأساسية تُطابَق بإجمالي الحساب في reconcileControls، والعملة الأجنبية بمبلغها الأصلي هنا.
   */
  function reconcileControlsFc() {
    const fcControls = controls.filter((c) => typeof c.subledgerFc === 'function');
    if (!fcControls.length) return [];
    const base = baseCurrency();
    const rows = new Map();
    const row = (a, b, c) => { const k = `${a}|${b}|${c}`; if (!rows.has(k)) rows.set(k, { accountId: a, branchId: b, currencyId: c, controls: [], gl: '0', subledger: '0' }); return rows.get(k); };
    const accs = new Set();
    for (const c of fcControls) {
      for (const a of c.accounts()) if (a != null) accs.add(a);
      for (const r of c.subledgerFc()) {
        if (r.currencyId === base.id) continue;
        const x = row(r.accountId, r.branchId, r.currencyId); accs.add(r.accountId);
        x.subledger = D.canonical(D.add(x.subledger, r.amount)); if (!x.controls.includes(c.key)) x.controls.push(c.key);
      }
    }
    const ids = [...accs];
    if (ids.length) {
      for (const r of db.prepare(`SELECT account_id, branch_id, currency_id, dec_sum(debit_fc) d, dec_sum(credit_fc) c FROM gl_entries WHERE account_id IN (${ids.map(() => '?').join(',')})
          AND currency_id <> ? AND source_type <> 'carry_forward' GROUP BY 1, 2, 3`).all(...ids, base.id)) {
        const x = row(r.account_id, r.branch_id, r.currency_id); x.gl = D.canonical(D.add(x.gl, D.sub(r.d, r.c)));
      }
    }
    const map = controlMap();
    const acc = db.prepare('SELECT code FROM accounts WHERE id = ?'); const br = db.prepare('SELECT code FROM branches WHERE id = ?'); const cur = db.prepare('SELECT code FROM currencies WHERE id = ?');
    return [...rows.values()].map((x) => {
      const difference = D.canonical(D.sub(x.gl, x.subledger));
      return { controls: x.controls.length ? x.controls : (map.get(x.accountId) || []), accountId: x.accountId, account: (acc.get(x.accountId) || {}).code, branchId: x.branchId,
        branch: (br.get(x.branchId) || {}).code, currencyId: x.currencyId, currency: (cur.get(x.currencyId) || {}).code, gl: x.gl, subledger: x.subledger, difference, ok: D.isZero(difference) };
    }).sort((p, q) => String(p.account).localeCompare(String(q.account)) || String(p.branch).localeCompare(String(q.branch)) || String(p.currency).localeCompare(String(q.currency)));
  }
  /**
   * مطابقة كل حساب مراقبة مع دفاتره الفرعية بالقيمة — لكل (حساب، فرع) بالعملة الأساسية، كل مصادر الأستاذ عدا الترحيل الافتتاحي للسنة التالية
   * (carry_forward تكرار للأرصدة). لا تُعتبر الحركات «من مصادر أخرى» سليمة: أي فرق = عدم مطابقة، مع تفصيل الأستاذ حسب المصدر لتحديد سبب الفرق.
   */
  function reconcileControls({ branchIds = null } = {}) {
    const map = controlMap();
    const ids = [...map.keys()];
    if (!ids.length) return [];
    const rows = new Map();
    const key = (b, a) => `${b}|${a}`;
    const row = (b, a) => { const k = key(b, a); if (!rows.has(k)) rows.set(k, { branchId: b, accountId: a, controls: map.get(a) || [], gl: '0', subledger: '0', sources: {} }); return rows.get(k); };
    for (const c of controls) {
      for (const r of c.subledger()) {
        if (r.amount == null || D.isZero(r.amount)) { if (r.accountId != null) row(r.branchId, r.accountId); continue; }
        const x = row(r.branchId, r.accountId);
        x.subledger = D.canonical(D.add(x.subledger, r.amount));
        if (!x.controls.includes(c.key)) x.controls.push(c.key);
      }
    }
    const ph = ids.map(() => '?').join(',');
    for (const r of db.prepare(`SELECT branch_id, account_id, source_type, dec_sum(debit) d, dec_sum(credit) c FROM gl_entries WHERE account_id IN (${ph}) AND source_type <> 'carry_forward'
        GROUP BY branch_id, account_id, source_type`).all(...ids)) {
      const x = row(r.branch_id, r.account_id);
      const v = D.sub(r.d, r.c);
      x.gl = D.canonical(D.add(x.gl, v));
      x.sources[r.source_type] = D.canonical(D.add(x.sources[r.source_type] || '0', v));
    }
    const base = baseCurrency();
    const acc = db.prepare('SELECT code, name_ar, name_en FROM accounts WHERE id = ?');
    const br = db.prepare('SELECT code FROM branches WHERE id = ?');
    return [...rows.values()].filter((x) => !branchIds || branchIds.includes(x.branchId)).map((x) => {
      const a = acc.get(x.accountId) || {}; const difference = D.canonical(D.sub(x.gl, x.subledger));
      return { controls: x.controls, accountId: x.accountId, account: a.code, accountName: { ar: a.name_ar, en: a.name_en }, branchId: x.branchId, branch: (br.get(x.branchId) || {}).code,
        currency: base.code, gl: x.gl, subledger: x.subledger, difference, sources: x.sources, ok: D.isZero(difference) };
    }).sort((p, q) => String(p.account).localeCompare(String(q.account)) || String(p.branch).localeCompare(String(q.branch)));
  }

  function baseCurrency() {
    services.currencies.ensureBase();
    const code = services.currencies.baseCode();
    const row = code ? services.currencies.byCode(code) : null;
    if (!row) fail(409, 'NO_BASE_CURRENCY', 'العملة الأساسية غير معرّفة');
    return row;
  }

  /** قيمة مخزنة: الشكل القانوني فقط، غير سالبة، وبدقة الاعتماد لعملتها (لا تقريب صامت). */
  function stored(text, kind, currency, where) {
    let v;
    try {
      if (typeof text !== 'string') throw new DecimalError('CORRUPT_VALUE', 'not text');
      v = D.fromStorage(text, kind);
    } catch (e) {
      if (e instanceof DecimalError) fail(409, 'INVALID_AMOUNT', 'قيمة عشرية غير صالحة في السطر', { ...where, reason: e.code });
      throw e;
    }
    if (D.isNegative(v)) fail(409, 'INVALID_AMOUNT', 'قيمة سالبة في السطر', { ...where, reason: 'NEGATIVE' });
    if (kind === 'amount' && !D.eq(D.commit(v, 'amount', currency), v)) fail(409, 'TOO_PRECISE', 'خانات عشرية أكثر من دقة اعتماد العملة', where);
    return v;
  }

  /** يغلف أخطاء الخدمات القائمة (assertPostable/assertUsable) برقم السطر. */
  function atLine(lineNo, fn) {
    try { return fn(); } catch (e) {
      if (e instanceof HttpError) throw new HttpError(e.status, e.code, e.message, { ...(e.details || {}), line: lineNo });
      throw e;
    }
  }

  /**
   * القيد العكسي (origin = 'reversal') معفى فقط مما قد يتغير بعد ترحيل الأصل: الحساب/المركز/العملة نشط،
   * allow_manual_entry، سياسة مركز التكلفة الحالية، وسريان سطر السعر (السعر منسوخ من الأصل). لا إعفاء من:
   * الحساب تفصيلي، الفترة مفتوحة، نطاق الفرع، الاتزان، وصحة القيم.
   */
  function checkLine(ctx, doc, l, base, origin) {
    const where = { line: l.lineNo };
    if (origin === 'reversal' || origin === 'system') return checkReversalLine(doc, l, base, where);
    if (origin === 'subledger') {
      const acc = atLine(l.lineNo, () => services.accounts.assertPostable(l.accountId, ctx));
      if (acc.cost_center_policy === 'required' && l.costCenterId == null) fail(409, 'COST_CENTER_REQUIRED', 'مركز التكلفة إلزامي لهذا الحساب', { ...where, account: acc.code });
      if (acc.cost_center_policy === 'none' && l.costCenterId != null) fail(409, 'COST_CENTER_NOT_ALLOWED', 'هذا الحساب لا يقبل مركز تكلفة', { ...where, account: acc.code });
      if (l.costCenterId != null) {
        const cc = atLine(l.lineNo, () => services.costCenters.assertUsable(l.costCenterId, ctx));
        if (cc.branch_id != null && cc.branch_id !== doc.branchId) fail(409, 'COST_CENTER_BRANCH', 'مركز التكلفة يتبع فرعًا آخر', { ...where, costCenter: cc.code });
      }
      if (!doc.allowForeign && (l.currencyId !== base.id || l.rateSource !== 'base')) fail(409, 'RATE_SOURCE_INVALID', 'قيد الوحدة الفرعية بالعملة الأساسية فقط', where);
      if (doc.allowForeign && !['base', 'table', 'manual'].includes(l.rateSource)) fail(409, 'RATE_SOURCE_INVALID', 'مصدر سعر غير صالح', where);
      return checkReversalLine(doc, l, base, where);
    }
    // الحساب: تفصيلي نشط (خدمة دليل الحسابات نفسها)، ويقبل القيد اليدوي/الافتتاحي
    const acc = atLine(l.lineNo, () => services.accounts.assertPostable(l.accountId, ctx));
    if (acc.allow_manual_entry !== 1) fail(409, 'MANUAL_ENTRY_NOT_ALLOWED', 'الحساب حساب مراقبة لا يقبل قيدًا يدويًا', { ...where, account: acc.code });
    // [v1.2.1 FIX-07] حساب مراقبة لدفتر فرعي (العملاء/الموردين/المخزون/GRNI/WIP/الشيكات...) لا يقبل قيدًا يدويًا ولا افتتاحيًا — أيًّا كان العلم
    // الاستثناء: دفتر يمثّل رصيده الافتتاحي بمستند بلا قيد (المخزون: مستند افتتاحي بلا حساب مقابل) يقبل القيد الافتتاحي فقط، والمطابقة بالقيمة تكشف أي فرق
    const ctl = controlOf(l.accountId).filter((k) => !(origin === 'opening' && (controls.find((c) => c.key === k) || {}).allowOpening));
    if (ctl.length) fail(409, 'CONTROL_ACCOUNT_MANUAL', 'الحساب حساب مراقبة لدفتر فرعي؛ لا يُرحَّل عليه قيد يدوي/افتتاحي — استخدم مستند الوحدة المختصة (فاتورة/سند/مستند مخزني)', { ...where, account: acc.code, controls: ctl });
    // مركز التكلفة: سياسة الحساب، نشط وتفصيلي وضمن النطاق، وفرعه (إن وُجد) = فرع القيد
    if (acc.cost_center_policy === 'required' && l.costCenterId == null) fail(409, 'COST_CENTER_REQUIRED', 'مركز التكلفة إلزامي لهذا الحساب', { ...where, account: acc.code });
    if (acc.cost_center_policy === 'none' && l.costCenterId != null) fail(409, 'COST_CENTER_NOT_ALLOWED', 'هذا الحساب لا يقبل مركز تكلفة', { ...where, account: acc.code });
    if (l.costCenterId != null) {
      const cc = atLine(l.lineNo, () => services.costCenters.assertUsable(l.costCenterId, ctx));
      if (cc.branch_id != null && cc.branch_id !== doc.branchId) fail(409, 'COST_CENTER_BRANCH', 'مركز التكلفة يتبع فرعًا آخر', { ...where, costCenter: cc.code });
    }
    // العملة والسعر
    const cur = services.currencies.byId(l.currencyId);
    if (!cur) fail(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { currencyId: 'NOT_FOUND' }, ...where });
    if (cur.is_active !== 1) fail(409, 'CURRENCY_INACTIVE', 'العملة معطّلة', { ...where, currency: cur.code });
    const rate = stored(l.rate, 'fx_rate', null, { ...where, field: 'rate' });
    if (!D.gt(rate, '0')) fail(409, 'INVALID_AMOUNT', 'سعر الصرف يجب أن يكون موجبًا', { ...where, field: 'rate' });
    const isBase = cur.id === base.id;
    if (isBase !== (l.rateSource === 'base')) fail(409, 'RATE_SOURCE_INVALID', 'مصدر السعر لا يطابق العملة', { ...where, rateSource: l.rateSource });
    if (l.rateSource === 'base' && l.rate !== '1') fail(409, 'RATE_SOURCE_INVALID', 'سعر العملة الأساسية 1 دائمًا', where);
    if (l.rateSource === 'table') {
      // السعر لحظة الترحيل = الساري في تاريخ القيد (رأس سلسلته غير الملغى) بنفس قيمته
      const x = db.prepare('SELECT * FROM exchange_rates WHERE id = ?').get(l.rateId);
      let snap = null;
      if (x && x.currency_id === cur.id) {
        try { snap = services.currencies.rateSnapshot(cur.code, doc.date, x.rate_type); } catch (e) { if (!(e instanceof HttpError)) throw e; }
      }
      if (!snap || snap.rateId !== l.rateId || snap.rate !== l.rate) fail(409, 'RATE_NOT_CURRENT', 'سعر الصرف لم يعد الساري في تاريخ القيد؛ حدّث السطر', { ...where, currency: cur.code, current: snap ? snap.rate : null });
    }
    if (l.rateSource === 'manual') {
      if (!ctx.access.can('journal.override_rate')) fail(403, 'RATE_OVERRIDE_FORBIDDEN', 'السعر اليدوي يتطلب صلاحية تعديل السعر', where);
      if (!l.rateReason || l.rateSetBy == null || !l.rateSetAt) fail(409, 'RATE_SOURCE_INVALID', 'السعر اليدوي بلا سبب أو بلا من أدخله', where);
    }
    // المبالغ: طرف واحد بالضبط، موجب، بدقة عملة السطر
    const debit = stored(l.debitFc, 'amount', cur.code, { ...where, field: 'debit' });
    const credit = stored(l.creditFc, 'amount', cur.code, { ...where, field: 'credit' });
    if (D.isZero(debit) === D.isZero(credit)) fail(409, 'LINE_SIDE', 'السطر يجب أن يكون مدينًا أو دائنًا (طرف واحد بمبلغ موجب)', where);
    return { ...l, currencyCode: cur.code, rateText: l.rate, rate, side: D.isZero(credit) ? 'debit' : 'credit', amount: D.isZero(credit) ? debit : credit };
  }

  /** سطر عكسي أو سطر نظام: مبالغه الأساسية محفوظة (لا تحويل جديد). القاعدة تتحقق من المطابقة التامة (C1–C4). */
  function checkReversalLine(doc, l, base, where) {
    const acc = db.prepare('SELECT id, code, is_group FROM accounts WHERE id = ?').get(l.accountId);
    if (!acc) fail(409, 'NOT_USABLE', 'الحساب غير موجود', { ...where, reason: 'NOT_FOUND' });
    if (acc.is_group === 1) fail(409, 'NOT_USABLE', 'لا يُستخدم الحساب التجميعي في الحركات', { ...where, reason: 'GROUP' });
    const cur = db.prepare('SELECT id, code FROM currencies WHERE id = ?').get(l.currencyId);
    if (!cur) fail(409, 'NOT_USABLE', 'العملة غير موجودة', { ...where, reason: 'NOT_FOUND' });
    const rate = stored(l.rate, 'fx_rate', null, { ...where, field: 'rate' });
    if (!D.gt(rate, '0') || (cur.id === base.id) !== (l.rateSource === 'base')) fail(409, 'RATE_SOURCE_INVALID', 'مصدر السعر لا يطابق العملة', where);
    const debit = stored(l.debitFc, 'amount', cur.code, { ...where, field: 'debit' });
    const credit = stored(l.creditFc, 'amount', cur.code, { ...where, field: 'credit' });
    const bd = stored(l.debit, 'amount', base.code, { ...where, field: 'baseDebit' });
    const bc = stored(l.credit, 'amount', base.code, { ...where, field: 'baseCredit' });
    if (D.isZero(debit) === D.isZero(credit) || D.isZero(bd) !== D.isZero(debit) || D.isZero(bc) !== D.isZero(credit)) fail(409, 'LINE_SIDE', 'سطر غير صالح: المبلغ الأصلي والأساسي في طرف واحد موجب', where);
    const side = D.isZero(credit) ? 'debit' : 'credit';
    return { ...l, currencyCode: cur.code, rateText: l.rate, rate, side, amount: side === 'debit' ? debit : credit, base: D.canonical(side === 'debit' ? bd : bc) };
  }

  /**
   * المبالغ الأساسية لكل سطر بالتحويل الجماعي + التوزيع الحتمي. الدالة نفسها تخدم المعاينة (strict = false:
   * السطر الصفري يُعلَّم baseZero بدل الرفض) والترحيل، فلا تختلف المعاينة عن الترحيل أبدًا.
   * lines: [{ lineNo, currencyId, currencyCode, rate (Decimal), side, amount (Decimal) }]
   */
  function baseAmounts(lines, base, { strict = true } = {}) {
    const groups = new Map();
    for (const l of lines) {
      const k = `${l.currencyId}|${D.canonical(l.rate)}|${l.side}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(l);
    }
    for (const g of groups.values()) {
      const total = D.sum(g.map((l) => l.amount));
      const totalBase = D.commit(D.mul(total, g[0].rate), 'amount', base.code);
      const parts = D.allocate(totalBase, g.map((l) => l.amount), 'amount', base.code);
      g.forEach((l, i) => {
        if (D.isZero(parts[i])) {
          if (strict) fail(409, 'BASE_AMOUNT_ZERO', 'المبلغ بالعملة الأساسية لهذا السطر صفر بعد التحويل؛ ادمجه أو عدّل المبلغ', { line: l.lineNo, amount: D.canonical(l.amount), currency: l.currencyCode });
          l.baseZero = true;
        }
        l.base = parts[i];
      });
    }
  }

  /** مستندات النظام: الفترة التي تحوي التاريخ، مفتوحة أو مغلقة (المقفلة نهائيًا لا تتغير أبدًا). */
  function systemPeriod(date) {
    const p = services.fiscal.periodFor(date);
    if (!p) fail(409, 'NO_FISCAL_PERIOD', 'التاريخ لا يقع في أي فترة مالية معرّفة', { date });
    if (p.status === 'locked') fail(409, 'PERIOD_LOCKED', 'الفترة مقفلة نهائيًا', { date, period: p.id });
    return p;
  }

  /**
   * doc = { sourceType, sourceId, docType, seriesId, entryKind: 'normal'|'opening'|'closing', origin: 'manual'|'opening'|'reversal'|'system',
   *         branchId, date, description, futureDateConfirmed, lines: [{ lineNo, lineId, accountId, costCenterId,
   *         currencyId, rate, rateSource, rateId, rateReason, rateSetBy, rateSetAt, debitFc, creditFc, description }],
   *         persist(result) — يكتب المستند في جداوله داخل المعاملة نفسها قبل الأستاذ }
   */
  function post(ctx, doc) {
    return inTransaction(db, () => {
      if (!['manual', 'opening', 'reversal', 'system', 'subledger'].includes(doc.origin)) fail(409, 'ENTRY_TYPE_NOT_SUPPORTED', 'نوع الترحيل غير مدعوم');
      if (doc.origin === 'subledger' && doc.entryKind !== 'normal') fail(409, 'ENTRY_TYPE_NOT_SUPPORTED', 'قيد الوحدة الفرعية قيد عادي فقط');
      if (doc.entryKind === 'closing' && doc.origin !== 'system') fail(409, 'ENTRY_TYPE_NOT_SUPPORTED', 'قيد الإقفال يُنشأ من دورة الإقفال السنوي فقط');
      const base = baseCurrency();
      // الفرع
      const br = db.prepare('SELECT * FROM branches WHERE id = ?').get(doc.branchId);
      if (!br) fail(404, 'NOT_FOUND', 'الفرع غير موجود');
      ctx.access.assertBranch(br.id);
      if (br.is_active !== 1) fail(409, 'BRANCH_INACTIVE', 'الفرع معطّل');
      // التاريخ والفترة والسنة
      if (doc.date > today() && !doc.futureDateConfirmed) fail(409, 'FUTURE_DATE_NOT_CONFIRMED', 'تاريخ القيد بعد اليوم؛ يلزم تأكيد صريح', { date: doc.date });
      const period = doc.origin === 'system' ? systemPeriod(doc.date) : services.fiscal.assertOpen(doc.date);
      const year = db.prepare('SELECT * FROM fiscal_years WHERE id = ?').get(period.fiscalYearId);
      for (const g of guards) g(ctx, doc);
      if (doc.origin === 'opening') {
        const first = db.prepare('SELECT min(start_date) d FROM fiscal_years').get().d;
        if (doc.date !== first) fail(409, 'OPENING_DATE', 'القيد الافتتاحي بتاريخ أول يوم من أول سنة مالية فقط', { required: first });
      }
      if (!Array.isArray(doc.lines) || doc.lines.length < 2) fail(409, 'TOO_FEW_LINES', 'القيد يحتاج سطرين على الأقل');

      const lines = doc.lines.map((l) => checkLine(ctx, doc, l, base, doc.origin));
      if (!['reversal', 'system', 'subledger'].includes(doc.origin)) baseAmounts(lines, base);   // العكسي والنظام والوحدات الفرعية تحمل المبالغ الأساسية
      const dr = lines.filter((l) => l.side === 'debit');
      const cr = lines.filter((l) => l.side === 'credit');
      const bal = D.balance(dr.map((l) => l.base), cr.map((l) => l.base));
      if (!bal.balanced) fail(409, 'UNBALANCED', 'القيد غير متزن بالعملة الأساسية', { totalDebit: bal.totalDebit, totalCredit: bal.totalCredit, difference: bal.difference, currency: base.code });
      const currencies = [...new Set(lines.map((l) => l.currencyCode))];
      if (currencies.length === 1 && doc.origin !== 'system') {
        const fc = D.balance(dr.map((l) => l.amount), cr.map((l) => l.amount));
        if (!fc.balanced) fail(409, 'UNBALANCED', 'القيد غير متزن بعملته', { totalDebit: fc.totalDebit, totalCredit: fc.totalCredit, difference: fc.difference, currency: currencies[0] });
      }

      // الرقم: داخل المعاملة نفسها، فيُلغى مع أي فشل لاحق
      const num = services.numbering.issue({ seriesId: doc.seriesId, docType: doc.docType, branchId: br.id, fiscalYearId: year.id, sourceId: doc.sourceId, userId: ctx.user.id });
      const decimalSnapshot = JSON.stringify({
        amount: Object.fromEntries([...new Set([base.code, ...currencies])].map((c) => [c, D.snapshot('amount', c)])),
        fx_rate: D.snapshot('fx_rate'),
      });
      const postedAt = new Date().toISOString();
      const result = {
        number: num.number, seq: num.seq, periodId: period.id, fiscalYearId: year.id, totalBase: bal.totalDebit,
        isMultiCurrency: currencies.length > 1, decimalSnapshot, postedAt, baseCurrency: base.code,
        lines: lines.map((l) => ({ lineId: l.lineId, lineNo: l.lineNo, debit: l.side === 'debit' ? l.base : '0', credit: l.side === 'credit' ? l.base : '0' })),
      };
      doc.persist(result);

      const ins = db.prepare(`INSERT INTO gl_entries (source_type, source_id, source_line_id, doc_number, entry_kind, posting_date, fiscal_period_id, fiscal_year_id,
        branch_id, account_id, cost_center_id, currency_id, rate, rate_source, debit_fc, credit_fc, debit, credit, description, posted_by, posted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      lines.forEach((l, i) => {
        const b = result.lines[i];
        ins.run(doc.sourceType, doc.sourceId, l.lineId, num.number, doc.entryKind, doc.date, period.id, year.id, br.id, l.accountId, l.costCenterId ?? null,
          l.currencyId, l.rateText, l.rateSource, l.debitFc, l.creditFc, b.debit, b.credit, l.description ?? doc.description, ctx.user.id, postedAt);
      });
      audit.fromCtx(ctx, { action: 'ledger.posted', source: 'journal', entityType: doc.sourceType, entityId: doc.sourceId, details: {
        number: num.number, date: doc.date, branch: br.code, kind: doc.entryKind, totalBase: bal.totalDebit, baseCurrency: base.code, currencies,
        lines: lines.map((l, i) => ({ line: l.lineNo, account: l.accountId, costCenter: l.costCenterId ?? null, currency: l.currencyCode, rate: l.rateText,
          rateSource: l.rateSource, ...(l.rateSource === 'manual' ? { rateReason: l.rateReason, rateSetBy: l.rateSetBy, rateSetAt: l.rateSetAt } : {}),
          debitFc: l.debitFc, creditFc: l.creditFc, debit: result.lines[i].debit, credit: result.lines[i].credit })),
      } });
      return result;
    });
  }

  /**
   * فحص سلامة الأستاذ (كشف، لا منع): كل قيم الأستاذ قانونية، كل مستند مرحّل متزن فيه، الأستاذ يطابق سطور القيود،
   * ولا فجوات ولا تكرار في الأرقام الصادرة، والعدادات = آخر رقم صادر.
   */
  function integrity() {
    const problems = [];
    for (const r of db.prepare('SELECT id, debit_fc, credit_fc, debit, credit, rate FROM gl_entries').iterate()) {
      try { for (const k of ['debit_fc', 'credit_fc', 'debit', 'credit']) D.fromStorage(r[k], 'amount'); D.fromStorage(r.rate, 'fx_rate'); } catch { problems.push({ type: 'CORRUPT_VALUE', glId: r.id }); }
    }
    for (const r of db.prepare(`SELECT source_type, source_id, doc_number FROM gl_entries GROUP BY source_type, source_id
        HAVING dec_cmp(dec_sum(debit), dec_sum(credit)) <> 0`).all()) problems.push({ type: 'UNBALANCED_SOURCE', ...r });
    for (const r of db.prepare(`SELECT e.id, e.number FROM journal_entries e WHERE e.status = 'posted' AND (
        (SELECT count(*) FROM journal_lines l WHERE l.entry_id = e.id) <> (SELECT count(*) FROM gl_entries g WHERE g.source_type = 'journal' AND g.source_id = e.id))`).all()) {
      problems.push({ type: 'LEDGER_MISMATCH', entryId: r.id, number: r.number });
    }
    for (const r of db.prepare("SELECT id FROM journal_entries WHERE status = 'draft' AND entry_type = 'reversal'").all()) problems.push({ type: 'DRAFT_REVERSAL', entryId: r.id });
    for (const r of db.prepare(`SELECT c.series_id, c.branch_key, c.year_key, c.last_value, count(n.id) n, max(n.seq) mx
        FROM document_counters c LEFT JOIN issued_numbers n ON n.series_id = c.series_id AND n.branch_key = c.branch_key AND n.year_key = c.year_key
        GROUP BY c.series_id, c.branch_key, c.year_key`).all()) {
      if (r.n !== r.last_value || r.mx !== r.last_value) problems.push({ type: 'NUMBERING_GAP', ...r });
    }
    for (const fn of integrityChecks) problems.push(...fn());
    // [v1.2.1 FIX-08] مطابقة الدفاتر الفرعية مع حسابات المراقبة بالقيمة (لا بعدد السطور)
    for (const r of reconcileControls()) {
      if (!r.ok) problems.push({ type: 'CONTROL_ACCOUNT_MISMATCH', controls: r.controls, account: r.account, branch: r.branch, currency: r.currency, gl: r.gl, subledger: r.subledger, difference: r.difference, sources: r.sources });
    }
    // [v1.2.1 مراجعة] وبالعملة الأصلية لكل عملة أجنبية (فرق صافيه الأساسي صفر لا يُخفى)
    for (const r of reconcileControlsFc()) {
      if (!r.ok) problems.push({ type: 'CONTROL_ACCOUNT_FC_MISMATCH', controls: r.controls, account: r.account, branch: r.branch, currency: r.currency, gl: r.gl, subledger: r.subledger, difference: r.difference });
    }
    return { ok: problems.length === 0, problems };
  }

  return {
    post, integrity, baseCurrency, baseAmounts, today,
    registerGuard: (fn) => guards.push(fn),
    /** المسودة: نفس حراس الترحيل على الفرع والتاريخ (مثل: السنة مُقفلة لهذا الفرع) فلا تُنشأ مسودة لا يمكن ترحيلها. */
    assertDraftable: (ctx, branchId, date) => { for (const g of guards) g(ctx, { origin: 'manual', branchId, date }); },
    registerIntegrity: (fn) => integrityChecks.push(fn),
    registerControl, controlOf, controlMap, reconcileControls, reconcileControlsFc, assertControlSettingChange,
  };
}

module.exports = { createLedger, localToday };
