'use strict';
const { HttpError } = require('../../core/errors');
const { inTransaction } = require('../../core/db');
const { validator } = require('../../core/validate');

/**
 * سندات القبض والصرف والشيكات.
 *  قبض: الخزينة/البنك مدين ← الحساب المقابل (أو حساب المقبوضات غير المخصصة) دائن، وحركة «داخل» في الدفتر.
 *  قبض بشيك: شيكات تحت التحصيل مدين (لا نقدية متاحة)، وسجل شيك وارد «مستلم»؛ التحصيل لاحقًا: البنك ← شيكات تحت التحصيل + حركة.
 *  صرف: المقابل مدين ← الخزينة/البنك دائن + حركة «خارج» بعد التحقق من المتاح (أو تجاوز مصرح بسبب).
 *  صرف بشيك: المقابل ← شيكات صادرة مستحقة (رصيد البنك لا يتأثر)؛ الصرف من البنك عند «مصروف» بعد التحقق من المتاح.
 *  رفض/إلغاء الشيك يعكس أثره بقيد موثق دون حذف السند. كل قيد عبر services.ledger.post().
 */
const PARTY = ['customer', 'supplier', 'employee', 'other'];
const METHODS = ['cash', 'transfer', 'cheque', 'deposit', 'card', 'other'];

function createVouchers(services, B) {
  const { db, audit } = services;
  const { fail, need, field, D } = B;
  const stamp = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  const row = (id) => db.prepare('SELECT * FROM trs_vouchers WHERE id = ?').get(id);
  const userName = (id) => (id ? (db.prepare('SELECT username FROM users WHERE id = ?').get(id) || {}).username || null : null);
  function visible(ctx, id, kind) {
    const v = row(id);
    if (!v || (kind && v.kind !== kind) || !ctx.access.branchAllowed(v.branch_id)) fail(404, 'NOT_FOUND', 'غير موجود');
    return v;
  }
  const perm = (kind, action) => `treasury_${kind === 'receipt' ? 'receipts' : 'payments'}.${action}`;
  // [م10] امتداد متوافق للوحدات الأخرى (المبيعات): opts.internal = الوحدة المستدعية تحققت من صلاحياتها (مثل محرك المخزون)،
  // وحراس الحساب المقابل (يمنعون سندًا عامًا على حساب مراقبة لوحدة فرعية)، ومستمعو أحداث الشيكات (رفض/ارتداد يعيد فتح رصيد العميل).
  const counterGuards = [];
  const chequeListeners = [];
  const reverseGuards = [];   // [v1.3.0 B6] حراس العكس المباشر: سند داخلي لوحدة أخرى يُعكس من مستندها لا من الخزينة
  const needIf = (ctx, opts, p) => { if (!opts.internal) need(ctx, p); };

  function parse(body, partial) {
    const d = validator(body, { partial }).id('treasuryId', { required: !partial }).str('voucherDate', { required: !partial, pattern: B.DATE_RE })
      .oneOf('partyType', PARTY).str('partyName', { max: 200 }).id('supplierId').id('counterAccountId').bool('unallocated').id('costCenterId')
      .str('purpose', { required: !partial, min: 3, max: 300, multiline: true }).oneOf('method', METHODS, { required: !partial }).id('paymentMethodId')
      .str('reference', { max: 60 }).str('chequeNo', { max: 40 }).str('chequeBank', { max: 120 }).str('chequeDueDate', { pattern: B.DATE_RE })
      .str('overrideReason', { min: 3, max: 500, multiline: true }).bool('isOpening').str('notes', { max: 1000, multiline: true }).done();
    if (!partial || body.amount !== undefined) d.amount = B.dec(body.amount, 'amount', 'amount', { positive: true });
    return d;
  }
  /** التحقق المشترك (حفظ وترحيل): الخزينة، الحساب المقابل والصلاحية، الطرف، طريقة الدفع والشيك. */
  function validate(ctx, kind, v, opts = {}) {
    const t = B.treasury(ctx, v.treasury_id);
    if (v.method === 'cheque') {
      if (!v.cheque_no) throw field('chequeNo', 'REQUIRED');
      if (kind === 'payment' && t.kind !== 'bank') throw field('method', 'CHEQUE_NEEDS_BANK');
    }
    if (v.unallocated && kind !== 'receipt') throw field('unallocated', 'RECEIPT_ONLY');
    if (v.is_opening) {
      need(ctx, 'treasury_receipts.opening');
      if (kind !== 'receipt' || v.method === 'cheque') throw field('isOpening', 'OPENING_RECEIPT_CASH_ONLY');
      if (!v.counter_account_id) throw field('counterAccountId', 'REQUIRED');
    }
    if (v.counter_account_id != null) {
      const a = services.accounts.assertPostable(v.counter_account_id, ctx);
      if (v.counter_account_id === t.account_id) throw field('counterAccountId', 'SAME_AS_TREASURY');
      const used = db.prepare('SELECT 1 FROM treasuries WHERE account_id = ? LIMIT 1').get(v.counter_account_id);
      if (used) throw field('counterAccountId', 'USE_TRANSFER_BETWEEN_TREASURIES');
      void a;
    } else if (!v.unallocated) throw field('counterAccountId', 'REQUIRED');
    if (v.supplier_id != null) {
      const s = db.prepare('SELECT * FROM pur_suppliers WHERE id = ?').get(v.supplier_id);
      if (!s || !services.purchasing.common.supplierVisible(ctx, s)) throw field('supplierId', 'NOT_FOUND');
      if (v.party_type !== 'supplier') throw field('partyType', 'SUPPLIER_EXPECTED');
      // دفعات الموردين على الفواتير تمر عبر سند دفعة المورد (بالتخصيصات) لا عبر الصرف العام
      if (kind === 'payment' && !opts.internal && v.counter_account_id && [services.purchasing.common.apAccountOf(s), services.purchasing.common.settings().advance_account_id].includes(v.counter_account_id)) {
        fail(409, 'USE_SUPPLIER_PAYMENT', 'سداد المورد على حسابه يتم من «دفعات الموردين» (بالتخصيص على الفواتير)، لا من الصرف العام');
      }
    }
    if (v.cost_center_id != null) services.costCenters.assertUsable(v.cost_center_id, ctx);
    if (v.payment_method_id != null) services.paymentMethods.assertUsable(v.payment_method_id, ctx);
    for (const g of counterGuards) g(ctx, kind, v, opts);
    return t;
  }
  function create(ctx, kind, body, opts = {}) {
    needIf(ctx, opts, perm(kind, 'create'));
    const d = parse(body, false);
    if (d.method === 'cheque') needIf(ctx, opts, 'treasury_cheques.create');
    return inTransaction(db, () => {
      const t = B.treasury(ctx, d.treasuryId);
      // [v1.3.0 B6] الاستدعاء الداخلي قد يمرر سعر مستنده (حُدد بصلاحيات وحدته) ليطابق أساسي السند أساسي المستند بالضبط
      const rate = opts.internal && opts.rate ? { ...opts.rate, code: B.cur(t.currency_id).code } : B.rateFor(ctx, t.currency_id, d.voucherDate, body);
      const v = { treasury_id: t.id, method: d.method, cheque_no: d.chequeNo ?? null, unallocated: d.unallocated ? 1 : 0, counter_account_id: d.counterAccountId ?? null,
        supplier_id: d.supplierId ?? null, party_type: d.partyType || (d.supplierId ? 'supplier' : 'other'), cost_center_id: d.costCenterId ?? null, payment_method_id: d.paymentMethodId ?? null, is_opening: d.isOpening ? 1 : 0 };
      validate(ctx, kind, v, opts);
      if (!B.D.eq(B.amt(d.amount, rate.code), d.amount)) throw field('amount', 'TOO_PRECISE');
      const id = Number(db.prepare(`INSERT INTO trs_vouchers (kind, is_opening, branch_id, treasury_id, voucher_date, party_type, party_name, supplier_id, counter_account_id, unallocated, cost_center_id,
        purpose, method, payment_method_id, reference, cheque_no, cheque_bank, cheque_due_date, currency_id, rate, rate_id, rate_source, rate_reason, amount, override_reason, statement_line_id, notes, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(kind, v.is_opening, t.branch_id, t.id, d.voucherDate, v.party_type, d.partyName ?? null,
        v.supplier_id, v.counter_account_id, v.unallocated, v.cost_center_id, d.purpose, d.method, v.payment_method_id, d.reference ?? null, d.chequeNo ?? null, d.chequeBank ?? null,
        d.chequeDueDate ?? null, t.currency_id, rate.rate, rate.rateId, rate.rateSource, rate.rateReason, d.amount, d.overrideReason ?? null, body.statementLineId ?? null, d.notes ?? null, ctx.user.id).lastInsertRowid);
      audit.fromCtx(ctx, { action: `treasury.${kind}_created`, source: 'cash-bank', entityType: 'trs_voucher', entityId: id, details: { treasury: t.code, amount: d.amount, method: d.method } });
      return id;
    });
  }
  function update(ctx, kind, id, body) {
    need(ctx, perm(kind, 'create'));
    const d = parse(body, true);
    return inTransaction(db, () => {
      const o = visible(ctx, id, kind);
      if (!['draft', 'submitted'].includes(o.status)) fail(409, 'NOT_DRAFT', 'السند ليس مسودة؛ المرحّل يُعكس');
      const map = { treasuryId: 'treasury_id', voucherDate: 'voucher_date', partyType: 'party_type', partyName: 'party_name', supplierId: 'supplier_id', counterAccountId: 'counter_account_id',
        costCenterId: 'cost_center_id', purpose: 'purpose', method: 'method', paymentMethodId: 'payment_method_id', reference: 'reference', chequeNo: 'cheque_no', chequeBank: 'cheque_bank',
        chequeDueDate: 'cheque_due_date', overrideReason: 'override_reason', notes: 'notes', amount: 'amount' };
      const n = { ...o };
      for (const [k, c] of Object.entries(map)) if (k in d) n[c] = d[k] ?? null;
      if ('unallocated' in d) n.unallocated = d.unallocated ? 1 : 0;
      if ('isOpening' in d) n.is_opening = d.isOpening ? 1 : 0;
      const t = validate(ctx, kind, n);
      const rate = B.rateFor(ctx, t.currency_id, n.voucher_date, body);
      db.prepare(`UPDATE trs_vouchers SET treasury_id = ?, branch_id = ?, voucher_date = ?, party_type = ?, party_name = ?, supplier_id = ?, counter_account_id = ?, unallocated = ?, cost_center_id = ?,
        purpose = ?, method = ?, payment_method_id = ?, reference = ?, cheque_no = ?, cheque_bank = ?, cheque_due_date = ?, currency_id = ?, rate = ?, rate_id = ?, rate_source = ?, rate_reason = ?,
        amount = ?, override_reason = ?, is_opening = ?, notes = ?, status = 'draft', submitted_by = NULL, submitted_at = NULL, approved_by = NULL, approved_at = NULL, updated_at = ${stamp} WHERE id = ?`)
        .run(t.id, t.branch_id, n.voucher_date, n.party_type, n.party_name, n.supplier_id, n.counter_account_id, n.unallocated, n.cost_center_id, n.purpose, n.method, n.payment_method_id, n.reference,
          n.cheque_no, n.cheque_bank, n.cheque_due_date, t.currency_id, rate.rate, rate.rateId, rate.rateSource, rate.rateReason, n.amount, n.override_reason, n.is_opening, n.notes, id);
      audit.fromCtx(ctx, { action: `treasury.${kind}_updated`, source: 'cash-bank', entityType: 'trs_voucher', entityId: id, details: { fields: Object.keys(d) } });
      return id;
    });
  }
  function cancel(ctx, kind, id) {
    need(ctx, perm(kind, 'create'));
    return inTransaction(db, () => {
      const o = visible(ctx, id, kind);
      if (!['draft', 'submitted', 'approved'].includes(o.status)) fail(409, 'NOT_DRAFT', 'السند ليس مسودة');
      db.prepare(`UPDATE trs_vouchers SET status = 'cancelled', cancelled_by = ?, cancelled_at = ${stamp} WHERE id = ?`).run(ctx.user.id, id);
      audit.fromCtx(ctx, { action: `treasury.${kind}_cancelled`, source: 'cash-bank', entityType: 'trs_voucher', entityId: id });
      return id;
    });
  }
  /** اعتماد سند الصرف عند تفعيل «اعتماد سندات الصرف» (لا محرك موافقات في المشروع؛ صلاحية مستقلة، والمعتمِد غير المنشئ). */
  function submit(ctx, id) {
    need(ctx, 'treasury_payments.create');
    return inTransaction(db, () => {
      const o = visible(ctx, id, 'payment');
      if (o.status !== 'draft') fail(409, 'NOT_DRAFT', 'السند ليس مسودة');
      db.prepare(`UPDATE trs_vouchers SET status = 'submitted', submitted_by = ?, submitted_at = ${stamp} WHERE id = ?`).run(ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'treasury.payment_submitted', source: 'cash-bank', entityType: 'trs_voucher', entityId: id });
      return id;
    });
  }
  function approve(ctx, id) {
    need(ctx, 'treasury_payments.approve');
    return inTransaction(db, () => {
      const o = visible(ctx, id, 'payment');
      if (o.status !== 'submitted') fail(409, 'INVALID_STATUS', 'السند ليس مقدمًا للاعتماد');
      if (o.created_by === ctx.user.id || o.submitted_by === ctx.user.id) fail(409, 'APPROVER_MUST_DIFFER', 'المعتمِد يجب أن يختلف عن المنشئ/المقدّم');
      db.prepare(`UPDATE trs_vouchers SET status = 'approved', approved_by = ?, approved_at = ${stamp} WHERE id = ?`).run(ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'treasury.payment_approved', source: 'cash-bank', entityType: 'trs_voucher', entityId: id, details: { amount: o.amount } });
      return id;
    });
  }

  function post(ctx, kind, id, body = {}, opts = {}) {
    needIf(ctx, opts, perm(kind, 'post'));
    return B.once(ctx, body.idempotencyKey, `${kind}.post`, () => {
      const v = visible(ctx, id, kind);
      if (v.status === 'posted') fail(409, 'ALREADY_POSTED', 'السند مرحّل من قبل', { number: v.number });
      if (!['draft', 'submitted', 'approved'].includes(v.status)) fail(409, 'NOT_DRAFT', 'السند ليس مسودة');
      if (kind === 'payment' && !(opts.internal && opts.skipApproval) && B.settings().require_payment_approval === 1 && v.status !== 'approved') fail(409, 'APPROVAL_REQUIRED', 'سند الصرف يتطلب اعتمادًا قبل الترحيل');
      const t = validate(ctx, kind, v, opts);
      B.preflight(ctx, v.branch_id, v.voucher_date, { reason: body.periodReason || v.override_reason, docLabel: `${kind} ${id}` });
      // المرجع المكرر (رقم التحويل/الإيداع) لنفس الخزينة والنوع
      if (v.reference) {
        const dup = db.prepare("SELECT number FROM trs_vouchers WHERE treasury_id = ? AND kind = ? AND status = 'posted' AND upper(trim(reference)) = upper(trim(?)) AND id <> ? LIMIT 1").get(v.treasury_id, kind, v.reference, id);
        if (dup) {
          if (B.settings().duplicate_reference_policy === 'block') need(ctx, 'treasury.override_duplicate');
          if (!v.override_reason) fail(409, 'DUPLICATE_REFERENCE', 'المرجع مستخدم من قبل على نفس الخزينة', { existing: dup.number });
          audit.fromCtx(ctx, { action: 'treasury.duplicate_reference_accepted', source: 'cash-bank', entityType: 'trs_voucher', entityId: id, details: { existing: dup.number, reason: v.override_reason } });
        }
      }
      if (v.method === 'cheque' && kind === 'payment' && db.prepare("SELECT 1 FROM trs_cheques WHERE treasury_id = ? AND direction = 'out' AND upper(trim(cheque_no)) = upper(trim(?)) AND status <> 'cancelled'").get(t.id, v.cheque_no)) {
        fail(409, 'DUPLICATE_CHEQUE', 'رقم الشيك مستخدم من قبل على نفس الحساب البنكي');
      }
      const overdraft = kind === 'payment' && v.method !== 'cheque' ? B.assertAvailable(ctx, t, v.amount, { reason: v.override_reason, docLabel: `voucher ${id}`, date: v.voucher_date }) : null;
      const num = B.issueNumber(ctx, kind === 'receipt' ? 'trs_receipt' : 'trs_payment', v.branch_id, v.voucher_date, id);
      const baseAmt = B.toBase(v.amount, v.rate);
      const counter = v.unallocated ? B.settingAcc('unallocated_account_id', 'unallocated') : v.counter_account_id;
      const cheque = v.method === 'cheque';
      const cash = cheque ? B.settingAcc(kind === 'receipt' ? 'cheques_in_account_id' : 'cheques_out_account_id', kind === 'receipt' ? 'cheques_in' : 'cheques_out') : t.account_id;
      const sg = kind === 'receipt' ? 1 : -1;
      const neg = (x) => D.canonical(D.neg(x));
      const lines = [
        B.J.fcLine(cheque ? (kind === 'receipt' ? 'cheques_in' : 'cheques_out') : 'treasury', cash, v, sg > 0 ? v.amount : neg(v.amount), sg > 0 ? baseAmt : neg(baseAmt)),
        B.J.fcLine(v.is_opening ? 'opening' : v.unallocated ? 'unallocated' : 'counter', counter, v, sg > 0 ? neg(v.amount) : v.amount, sg > 0 ? neg(baseAmt) : baseAmt, v.cost_center_id),
      ];
      const j = B.J.postJournal(ctx, { sourceKind: kind, sourceId: id, branchId: v.branch_id, date: v.voucher_date, description: `${kind === 'receipt' ? 'سند قبض' : 'سند صرف'} ${num.number} — ${v.purpose}`, lines });
      const period = services.fiscal.assertOpen(v.voucher_date);
      db.prepare(`UPDATE trs_vouchers SET status = 'posted', number = ?, series_id = ?, fiscal_year_id = ?, fiscal_period_id = ?, base_amount = ?, journal_id = ?, posted_by = ?, posted_at = ${stamp} WHERE id = ?`)
        .run(num.number, num.seriesId, num.fiscalYearId, period.id, baseAmt, j.journalId, ctx.user.id, id);
      if (cheque) {
        db.prepare(`INSERT INTO trs_cheques (direction, cheque_no, bank_name, party_name, treasury_id, branch_id, voucher_id, currency_id, amount, base_amount, rate, rate_source, issue_date, due_date, status, status_date)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(kind === 'receipt' ? 'in' : 'out', v.cheque_no, v.cheque_bank, v.party_name, t.id, v.branch_id, id, v.currency_id, v.amount, baseAmt,
          v.rate, v.rate_source, v.voucher_date, v.cheque_due_date, kind === 'receipt' ? 'received' : 'issued', v.voucher_date);
      } else {
        B.addMove({ treasuryId: t.id, branchId: v.branch_id, date: v.voucher_date, direction: kind === 'receipt' ? 'in' : 'out', currencyId: v.currency_id, amountFc: v.amount, amountBase: baseAmt,
          sourceKind: kind, sourceId: id, glSourceId: j.journalId, glNumber: j.glNumber, reference: v.reference, description: v.purpose });
      }
      if (v.statement_line_id) db.prepare("UPDATE trs_statement_lines SET status = CASE WHEN status = 'pending' THEN 'unmatched' ELSE status END WHERE id = ?").run(v.statement_line_id);
      audit.fromCtx(ctx, { action: `treasury.${kind}_posted`, source: 'cash-bank', entityType: 'trs_voucher', entityId: id, details: { number: num.number, treasury: t.code, amount: v.amount,
        currency: B.cur(v.currency_id).code, rate: v.rate, base: baseAmt, glNumber: j.glNumber, method: v.method, ...(overdraft ? { overdraft } : {}) } });
      return { id, number: num.number, glNumber: j.glNumber, baseAmount: baseAmt };
    });
  }
  function reverse(ctx, kind, id, body = {}, opts = {}) {
    needIf(ctx, opts, perm(kind, 'reverse'));
    const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).str('date', { pattern: B.DATE_RE }).done();
    return B.once(ctx, body.idempotencyKey, `${kind}.reverse`, () => {
      const v = visible(ctx, id, kind);
      if (v.status !== 'posted') fail(409, 'NOT_POSTED', 'السند غير مرحّل');
      const ch = db.prepare('SELECT * FROM trs_cheques WHERE voucher_id = ?').get(id);
      if (!opts.internal) for (const g of reverseGuards) g(ctx, kind, v);
      // [v1.3.0 B6] الاستدعاء الداخلي (عكس دفعة مورد بشيك) يقبل الشيك «المقدَّم» غير المصروف أيضًا (ارتداد/إلغاء قبل الصرف)
      if (ch && !['received', 'issued', 'delivered', ...(opts.internal && ch.direction === 'out' ? ['presented'] : [])].includes(ch.status)) fail(409, 'CHEQUE_IN_PROCESS', 'الشيك في مرحلة تحصيل/صرف؛ عالجه من سجل الشيكات (رفض/إلغاء)');
      B.assertUnmatched(kind, id);
      const date = d.date || (B.today() > v.voucher_date ? B.today() : v.voucher_date);
      if (date < v.voucher_date) fail(409, 'REVERSAL_DATE', 'تاريخ العكس لا يسبق تاريخ السند');
      B.preflight(ctx, v.branch_id, date, { reason: body.periodReason || d.reason, docLabel: v.number });
      const t = db.prepare('SELECT * FROM treasuries WHERE id = ?').get(v.treasury_id);
      if (kind === 'receipt' && !ch) B.assertAvailable(ctx, t, v.amount, { reason: body.overrideReason, docLabel: v.number, date });
      const j = B.J.reverseJournal(ctx, v.journal_id, { date, description: `عكس ${v.number}` });
      B.reverseMoves(kind, id, { date, glSourceId: j.journalId, glNumber: j.glNumber });
      if (ch) {
        db.prepare("UPDATE trs_cheques SET status = ?, status_date = ?, status_reason = ? WHERE id = ?").run(ch.direction === 'in' ? 'rejected' : 'cancelled', date, `عكس السند: ${d.reason}`.slice(0, 500), ch.id);
        db.prepare('INSERT INTO trs_cheque_events (cheque_id, from_status, to_status, event_date, journal_id, reason, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)').run(ch.id, ch.status, ch.direction === 'in' ? 'rejected' : 'cancelled', date, j.journalId, d.reason, ctx.user.id);
      }
      db.prepare(`UPDATE trs_vouchers SET status = 'reversed', reversal_reason = ?, reversal_journal_id = ?, reversed_by = ?, reversed_at = ${stamp} WHERE id = ?`).run(d.reason, j.journalId, ctx.user.id, id);
      audit.fromCtx(ctx, { action: `treasury.${kind}_reversed`, source: 'cash-bank', entityType: 'trs_voucher', entityId: id, details: { number: v.number, reason: d.reason, date, glNumber: j.glNumber } });
      return { id, number: v.number, glNumber: j.glNumber };
    });
  }
  function get(ctx, kind, id) {
    const v = visible(ctx, id, kind);
    const t = db.prepare('SELECT id, code, name_ar nameAr, name_en nameEn, kind FROM treasuries WHERE id = ?').get(v.treasury_id);
    const acc = (x) => (x ? db.prepare('SELECT id, code, name_ar nameAr, name_en nameEn FROM accounts WHERE id = ?').get(x) : null);
    const ch = db.prepare('SELECT id, status, cheque_no chequeNo, due_date dueDate FROM trs_cheques WHERE voucher_id = ?').get(id) || null;
    return { id: v.id, kind: v.kind, isOpening: v.is_opening === 1, number: v.number, status: v.status, branchId: v.branch_id, treasuryId: v.treasury_id, treasury: t, voucherDate: v.voucher_date,
      partyType: v.party_type, partyName: v.party_name, supplierId: v.supplier_id, counterAccountId: v.counter_account_id, counterAccount: acc(v.counter_account_id), unallocated: v.unallocated === 1,
      costCenterId: v.cost_center_id, purpose: v.purpose, method: v.method, paymentMethodId: v.payment_method_id, reference: v.reference, chequeNo: v.cheque_no, chequeBank: v.cheque_bank,
      chequeDueDate: v.cheque_due_date, currencyId: v.currency_id, currency: B.cur(v.currency_id).code, rate: v.rate, rateSource: v.rate_source, amount: v.amount, baseAmount: v.base_amount,
      baseCurrency: B.base().code, overrideReason: v.override_reason, notes: v.notes, statementLineId: v.statement_line_id, cheque: ch, glNumber: B.J.journalNumber(v.journal_id),
      reversalGlNumber: B.J.journalNumber(v.reversal_journal_id), gl: B.J.glOf(v.journal_id), reversalReason: v.reversal_reason, createdBy: userName(v.created_by), approvedBy: userName(v.approved_by),
      postedBy: userName(v.posted_by), postedAt: v.posted_at };
  }
  function list(ctx, kind, q = {}) {
    const w = ['v.kind = ?']; const p = [kind];
    const bf = ctx.access.sqlFilter('v.branch_id', q.branchId); w.push(bf.sql); p.push(...bf.params);
    if (q.status) { w.push('v.status = ?'); p.push(String(q.status)); }
    if (/^\d+$/.test(q.treasuryId || '')) { w.push('v.treasury_id = ?'); p.push(Number(q.treasuryId)); }
    if (METHODS.includes(q.method)) { w.push('v.method = ?'); p.push(q.method); }
    if (B.DATE_RE.test(q.from || '')) { w.push('v.voucher_date >= ?'); p.push(q.from); }
    if (B.DATE_RE.test(q.to || '')) { w.push('v.voucher_date <= ?'); p.push(q.to); }
    if (q.q) { w.push("(v.number LIKE ? ESCAPE '\\' OR v.reference LIKE ? ESCAPE '\\' OR v.party_name LIKE ? ESCAPE '\\' OR v.purpose LIKE ? ESCAPE '\\')"); const x = '%' + String(q.q).slice(0, 60).replace(/[\\%_]/g, '\\$&') + '%'; p.push(x, x, x, x); }
    const limit = Math.min(Number.parseInt(q.limit, 10) || 100, 500); const offset = Math.max(Number.parseInt(q.offset, 10) || 0, 0);
    const total = db.prepare(`SELECT count(*) c FROM trs_vouchers v WHERE ${w.join(' AND ')}`).get(...p).c;
    const rows = db.prepare(`SELECT v.*, t.code t_code, c.code cur FROM trs_vouchers v JOIN treasuries t ON t.id = v.treasury_id JOIN currencies c ON c.id = v.currency_id
      WHERE ${w.join(' AND ')} ORDER BY v.voucher_date DESC, v.id DESC LIMIT ? OFFSET ?`).all(...p, limit, offset);
    return { total, limit, offset, items: rows.map((v) => ({ id: v.id, number: v.number, status: v.status, voucherDate: v.voucher_date, treasuryCode: v.t_code, partyName: v.party_name,
      purpose: v.purpose, method: v.method, reference: v.reference, currency: v.cur, amount: v.amount, isOpening: v.is_opening === 1 })) };
  }

  // ════════ الشيكات ════════
  const chRow = (id) => db.prepare('SELECT * FROM trs_cheques WHERE id = ?').get(id);
  function chVisible(ctx, id) { const c = chRow(id); if (!c || !ctx.access.branchAllowed(c.branch_id)) fail(404, 'NOT_FOUND', 'غير موجود'); return c; }
  const ACTIONS = {
    in: { deposit: ['received', 'under_collection', 'collect'], collect: ['received|under_collection', 'collected', 'collect'], reject: ['received|under_collection', 'rejected', 'reject'], return: ['collected', 'returned', 'reject'] },
    out: { deliver: ['issued', 'delivered', 'clear'], present: ['issued|delivered', 'presented', 'clear'], clear: ['issued|delivered|presented', 'cleared', 'clear'], cancel: ['issued|delivered|presented', 'cancelled', 'cancel'] },
  };
  /** انتقال حالة شيك: التحصيل/الصرف ينشئ قيد الخزينة وحركة الدفتر، والرفض/الإلغاء يعكس أثر السند بقيد موثق، والإيداع/التسليم حالة فقط. */
  function chequeAction(ctx, id, action, body = {}) {
    const d = validator(body).str('date', { pattern: B.DATE_RE }).str('reason', { min: 3, max: 500, multiline: true }).str('overrideReason', { min: 3, max: 500 }).done();
    return B.once(ctx, body.idempotencyKey, `cheque.${action}`, () => {
      const c = chVisible(ctx, id);
      const spec = (ACTIONS[c.direction] || {})[action];
      if (!spec) fail(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { action: 'NOT_ALLOWED' } });
      need(ctx, `treasury_cheques.${spec[2]}`);
      if (!spec[0].split('|').includes(c.status)) fail(409, 'INVALID_STATUS', 'الإجراء غير متاح لحالة الشيك الحالية', { status: c.status });
      const v = row(c.voucher_id);
      const date = d.date || B.today();
      if (date < c.issue_date) fail(409, 'CHEQUE_DATE', 'التاريخ قبل تاريخ الشيك');
      if (['reject', 'return', 'cancel'].includes(action) && !d.reason) throw field('reason', 'REQUIRED');
      const t = db.prepare('SELECT * FROM treasuries WHERE id = ?').get(c.treasury_id);
      let j = null;
      const neg = (x) => D.canonical(D.neg(x));
      const doc = { currency_id: c.currency_id, rate: c.rate, rate_source: c.rate_source };
      const counter = v.unallocated ? B.settingAcc('unallocated_account_id', 'unallocated') : v.counter_account_id;
      if (['collect', 'clear', 'reject', 'return', 'cancel'].includes(action)) {
        B.preflight(ctx, c.branch_id, date, { reason: body.periodReason || d.reason, docLabel: `cheque ${c.cheque_no}` });
        let lines; let move = null;
        if (action === 'collect') {
          lines = [B.J.fcLine('treasury', t.account_id, doc, c.amount, c.base_amount), B.J.fcLine('cheques_in', B.settingAcc('cheques_in_account_id', 'cheques_in'), doc, neg(c.amount), neg(c.base_amount))];
          move = { direction: 'in', kind: 'cheque_collect' };
        } else if (action === 'clear') {
          B.assertAvailable(ctx, t, c.amount, { reason: d.overrideReason, docLabel: `cheque ${c.cheque_no}`, date });
          lines = [B.J.fcLine('cheques_out', B.settingAcc('cheques_out_account_id', 'cheques_out'), doc, c.amount, c.base_amount), B.J.fcLine('treasury', t.account_id, doc, neg(c.amount), neg(c.base_amount))];
          move = { direction: 'out', kind: 'cheque_clear' };
        } else if (action === 'reject') {   // قبل التحصيل: عكس أثر السند (المقابل مدين، شيكات تحت التحصيل دائن)
          lines = [B.J.fcLine('counter', counter, doc, c.amount, c.base_amount, v.cost_center_id), B.J.fcLine('cheques_in', B.settingAcc('cheques_in_account_id', 'cheques_in'), doc, neg(c.amount), neg(c.base_amount))];
        } else if (action === 'return') {   // بعد التحصيل: رده البنك ⇒ المقابل مدين، البنك دائن + حركة خارج
          lines = [B.J.fcLine('counter', counter, doc, c.amount, c.base_amount, v.cost_center_id), B.J.fcLine('treasury', t.account_id, doc, neg(c.amount), neg(c.base_amount))];
          move = { direction: 'out', kind: 'cheque_return' };
        } else {                             // إلغاء صادر قبل الصرف: الشيكات الصادرة مدين، المقابل دائن
          lines = [B.J.fcLine('cheques_out', B.settingAcc('cheques_out_account_id', 'cheques_out'), doc, c.amount, c.base_amount), B.J.fcLine('counter', counter, doc, neg(c.amount), neg(c.base_amount), v.cost_center_id)];
        }
        j = B.J.postJournal(ctx, { sourceKind: 'cheque', sourceId: c.id, branchId: c.branch_id, date, description: `شيك ${c.cheque_no} — ${action}`, lines });
        if (move) B.addMove({ treasuryId: t.id, branchId: c.branch_id, date, direction: move.direction, currencyId: c.currency_id, amountFc: c.amount, amountBase: c.base_amount,
          sourceKind: move.kind, sourceId: c.id, glSourceId: j.journalId, glNumber: j.glNumber, reference: c.cheque_no, description: `${c.direction === 'in' ? 'تحصيل' : 'صرف'} شيك ${c.cheque_no}` });
      }
      db.prepare('UPDATE trs_cheques SET status = ?, status_date = ?, status_reason = ? WHERE id = ?').run(spec[1], date, d.reason ?? null, c.id);
      db.prepare('INSERT INTO trs_cheque_events (cheque_id, from_status, to_status, event_date, journal_id, reason, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)').run(c.id, c.status, spec[1], date, j ? j.journalId : null, d.reason ?? null, ctx.user.id);
      for (const fn of chequeListeners) fn(ctx, { action, cheque: c, voucher: v, journal: j, date, reason: d.reason ?? null });   // [م10] في المعاملة نفسها
      audit.fromCtx(ctx, { action: `treasury.cheque_${action}`, source: 'cash-bank', entityType: 'trs_cheque', entityId: c.id, details: { cheque: c.cheque_no, from: c.status, to: spec[1], date, reason: d.reason ?? null, glNumber: j ? j.glNumber : null } });
      return { id: c.id, status: spec[1], glNumber: j ? j.glNumber : null };
    });
  }
  function chequeList(ctx, q = {}) {
    const w = []; const p = [];
    const bf = ctx.access.sqlFilter('c.branch_id', q.branchId); w.push(bf.sql); p.push(...bf.params);
    if (['in', 'out'].includes(q.direction)) { w.push('c.direction = ?'); p.push(q.direction); }
    if (q.status) { w.push('c.status = ?'); p.push(String(q.status)); }
    if (/^\d+$/.test(q.treasuryId || '')) { w.push('c.treasury_id = ?'); p.push(Number(q.treasuryId)); }
    if (q.q) { w.push("(c.cheque_no LIKE ? ESCAPE '\\' OR c.party_name LIKE ? ESCAPE '\\')"); const x = '%' + String(q.q).slice(0, 60).replace(/[\\%_]/g, '\\$&') + '%'; p.push(x, x); }
    const rows = db.prepare(`SELECT c.*, t.code t_code, cu.code cur, v.number voucher_number FROM trs_cheques c JOIN treasuries t ON t.id = c.treasury_id JOIN currencies cu ON cu.id = c.currency_id
      JOIN trs_vouchers v ON v.id = c.voucher_id WHERE ${w.join(' AND ')} ORDER BY coalesce(c.due_date, c.issue_date), c.id LIMIT 1000`).all(...p);
    return { items: rows.map((c) => ({ id: c.id, direction: c.direction, chequeNo: c.cheque_no, bankName: c.bank_name, partyName: c.party_name, treasuryCode: c.t_code, currency: c.cur, amount: c.amount,
      issueDate: c.issue_date, dueDate: c.due_date, status: c.status, statusDate: c.status_date, statusReason: c.status_reason, voucherId: c.voucher_id, voucherNumber: c.voucher_number,
      overdue: !!(c.due_date && c.due_date < B.today() && ['received', 'under_collection', 'issued', 'delivered', 'presented'].includes(c.status)),
      events: db.prepare('SELECT e.*, j.gl_number FROM trs_cheque_events e LEFT JOIN trs_journals j ON j.id = e.journal_id WHERE e.cheque_id = ? ORDER BY e.id').all(c.id)
        .map((e) => ({ from: e.from_status, to: e.to_status, date: e.event_date, glNumber: e.gl_number, reason: e.reason })) })) };
  }

  return { create, update, cancel, submit, approve, post, reverse, get, list, chequeAction, chequeList, row, PARTY, METHODS, ACTIONS,
    addCounterGuard: (fn) => counterGuards.push(fn), onChequeEvent: (fn) => chequeListeners.push(fn), addReverseGuard: (fn) => reverseGuards.push(fn) };
}

module.exports = { createVouchers };
