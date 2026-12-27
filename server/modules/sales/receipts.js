'use strict';
const { inTransaction } = require('../../core/db');
const { validator } = require('../../core/validate');

/**
 * تحصيلات العملاء وتسويات حساباتهم.
 *  - سند التحصيل طبقة عميل فوق سند القبض القائم في الخزينة: عند الترحيل يُنشأ سند قبض ويُرحَّل عبر خدمة الخزينة نفسها
 *    (الخزينة/البنك مدين ← حساب العملاء دائن، وحركة الدفتر، والشيكات تحت التحصيل) — لا قيد تحصيل موازٍ هنا.
 *    المبيعات تسجّل فقط حركة الحساب الفرعي للعميل مرتبطة بقيد الخزينة، والتخصيصات على الفواتير.
 *  - التخصيص: فاتورة واحدة أو عدة فواتير، جزئي أو كامل؛ الزائد يبقى رصيدًا دائنًا غير مخصص يُخصَّص لاحقًا.
 *    لا تخصيص يتجاوز المستحق أو المتاح، ولا تخصيص بين عملتين (الخدمة + trigger).
 *  - فرق العملة المحقق = نصيب الفاتورة بالأساسي − نصيب السند بالأساسي ⇒ قيد مبيعات على العملاء وحساب أرباح/خسائر الصرف.
 *  - العكس: يلغي تخصيصاته (تعود الفواتير مستحقة) ثم يعكس سند القبض في الخزينة. ارتداد/رفض الشيك يعيد فتح المديونية.
 */
const METHODS = ['cash', 'transfer', 'cheque', 'deposit', 'card', 'other'];

function createReceipts(services, C, X) {
  const { db, audit } = services;
  const { fail, need, D } = C;
  const bad = (n, c) => C.field(n, c);
  const V = () => services.cashBank.vouchers;
  const row = (id) => db.prepare('SELECT * FROM sal_receipts WHERE id = ?').get(id);
  function visible(ctx, id) {
    const r = row(id);
    if (!r || !ctx.access.branchAllowed(r.branch_id) || !C.customerVisible(ctx, C.customerRow(r.customer_id))) fail(404, 'NOT_FOUND', 'غير موجود');
    return r;
  }

  // ── أرصدة المصادر والتسويات ──
  const settled = (col, id) => db.prepare(`SELECT dec_sum(amount) a FROM sal_settlements WHERE ${col} = ? AND reversed = 0`).get(id).a || '0';
  /** [v1.3.0 A1] المردود نقدًا للعميل من مصدر دائن (سطور رد مرحّلة غير معكوسة) — بالعملة الأصلية والأساسية. */
  const refunded = (col, id) => db.prepare(`SELECT dec_sum(l.amount) a, dec_sum(l.source_base) b FROM sal_refund_lines l JOIN sal_refunds f ON f.id = l.refund_id
    WHERE l.${col} = ? AND f.status = 'posted'`).get(id);
  /** المتبقي غير المخصص من مصدر دائن (سند تحصيل، إشعار دائن، مردود) — بعد التخصيصات والردود النقدية. */
  function sourceRemaining({ receiptId, creditId, returnId }) {
    const used = (col, id) => D.add(settled(col, id), refunded(col, id).a || '0');
    if (receiptId) { const r = row(receiptId); return r && r.status === 'posted' ? D.canonical(D.sub(r.amount, used('receipt_id', receiptId))) : '0'; }
    if (creditId) { const i = db.prepare('SELECT * FROM sal_invoices WHERE id = ?').get(creditId); return i && i.status === 'posted' ? D.canonical(D.sub(i.total, used('credit_id', creditId))) : '0'; }
    const r = db.prepare('SELECT * FROM sal_returns WHERE id = ?').get(returnId);
    return r && r.status === 'posted' ? D.canonical(D.sub(r.total, used('return_id', returnId))) : '0';
  }
  const sourceBaseRemaining = (src, total, baseTotal, col, id) => D.canonical(D.sub(D.sub(baseTotal, db.prepare(`SELECT dec_sum(source_base) a FROM sal_settlements WHERE ${col} = ? AND reversed = 0`).get(id).a || '0'),
    refunded(col, id).b || '0'));
  function settlementsOf({ invoiceId, receiptId, creditId, returnId }) {
    const [col, id] = invoiceId ? ['invoice_id', invoiceId] : receiptId ? ['receipt_id', receiptId] : creditId ? ['credit_id', creditId] : ['return_id', returnId];
    return db.prepare(`SELECT s.*, i.number invoice_number, r.number receipt_number, cn.number credit_number, rt.number return_number, j.gl_number FROM sal_settlements s
      JOIN sal_invoices i ON i.id = s.invoice_id LEFT JOIN sal_receipts r ON r.id = s.receipt_id LEFT JOIN sal_invoices cn ON cn.id = s.credit_id LEFT JOIN sal_returns rt ON rt.id = s.return_id
      LEFT JOIN sal_journals j ON j.id = s.journal_id WHERE s.${col} = ? ORDER BY s.id`).all(id).map((s) => ({ id: s.id, kind: s.kind, date: s.settle_date, invoiceId: s.invoice_id,
      invoiceNumber: s.invoice_number, receiptId: s.receipt_id, receiptNumber: s.receipt_number, creditId: s.credit_id, creditNumber: s.credit_number, returnId: s.return_id, returnNumber: s.return_number,
      amount: s.amount, invoiceBase: s.invoice_base, sourceBase: s.source_base, fx: s.fx_base, glNumber: s.gl_number, reversed: s.reversed === 1, reversalReason: s.reversal_reason }));
  }

  /**
   * تسوية مبلغ من مصدر دائن على فاتورة/إشعار مدين: نصيب كل طرف بالأساسي (بالنسبة، والأخير يأخذ المتبقي بالضبط)،
   * والفرق فرق صرف محقق بقيد مبيعات. يعيد معرّف التسوية.
   */
  function settle(ctx, { kind, src, invoiceId, amount, date }) {
    const inv = db.prepare('SELECT * FROM sal_invoices WHERE id = ?').get(invoiceId);
    if (!inv || inv.status !== 'posted' || !['invoice', 'debit_note'].includes(inv.kind)) throw bad('invoiceId', 'NOT_OPEN_INVOICE');
    if (inv.customer_id !== src.customer_id) fail(409, 'ALLOCATION_CUSTOMER', 'المستند لعميل آخر');
    if (inv.currency_id !== src.currency_id) fail(409, 'ALLOCATION_CURRENCY', 'لا تخصيص بين عملتين مختلفتين', { invoice: inv.number });
    if (!D.eq(C.amt(amount, C.cur(inv.currency_id).code), amount)) throw bad('amount', 'TOO_PRECISE');
    const open = D.sub(inv.total, settled('invoice_id', inv.id));
    if (D.gt(amount, open)) fail(409, 'ALLOCATION_EXCEEDS_OUTSTANDING', 'المبلغ يتجاوز مستحق الفاتورة', { invoice: inv.number, outstanding: D.canonical(open), requested: amount });
    const col = kind === 'receipt' ? 'receipt_id' : src.kindCol;
    const srcRem = D.sub(src.total, settled(col, src.id));
    if (D.gt(amount, srcRem)) fail(409, 'ALLOCATION_EXCEEDS_AVAILABLE', 'المبلغ يتجاوز المتاح غير المخصص', { available: D.canonical(srcRem), requested: amount });
    const b = C.base().code;
    const invBaseDone = db.prepare('SELECT dec_sum(invoice_base) a FROM sal_settlements WHERE invoice_id = ? AND reversed = 0').get(inv.id).a || '0';
    const invoiceBase = D.eq(amount, open) ? D.canonical(D.sub(inv.base_total, invBaseDone)) : C.amt(D.div(D.mul(inv.base_total, amount), inv.total), b);
    const srcBaseRem = sourceBaseRemaining(src, src.total, src.baseTotal, col, src.id);
    const sourceBase = D.eq(amount, srcRem) ? srcBaseRem : C.amt(D.div(D.mul(src.baseTotal, amount), src.total), b);
    const fx = D.canonical(D.sub(sourceBase, invoiceBase));            // موجب = ربح (العملاء دائن بأكثر مما سُجل مدينًا)
    let journalId = null;
    if (!D.isZero(fx)) {
      const c = C.customerRow(inv.customer_id);
      const arAcc = inv.ar_account_id;
      const gain = D.gt(fx, '0');
      const a = D.canonical(D.abs(fx));
      const lines = gain ? [C.J.baseLine('ar', arAcc, a), C.J.baseLine('fx', C.settingAcc('fx_gain_account_id', 'fx_gain'), D.canonical(D.neg(a)))]
        : [C.J.baseLine('fx', C.settingAcc('fx_loss_account_id', 'fx_loss'), a), C.J.baseLine('ar', arAcc, D.canonical(D.neg(a)))];
      const j = C.J.postJournal(ctx, { sourceKind: 'settlement', sourceId: inv.id, branchId: inv.branch_id, date, description: `فرق صرف تسوية ${inv.number} — ${c.code}`, lines });
      journalId = j.journalId;
      C.arEntry({ date, branchId: inv.branch_id, customerId: c.id, docKind: 'fx', docId: inv.id, docNumber: inv.number, accountId: arAcc, currencyId: inv.currency_id,
        ...(gain ? { debit: a } : { credit: a }), journalId: j.journalId, description: `فرق صرف ${src.number || ''}`.trim() });
    }
    const sid = Number(db.prepare(`INSERT INTO sal_settlements (settle_date, branch_id, customer_id, kind, receipt_id, credit_id, return_id, invoice_id, currency_id, amount, invoice_base, source_base, fx_base, journal_id, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(date, inv.branch_id, inv.customer_id, kind, kind === 'receipt' ? src.id : null, col === 'credit_id' ? src.id : null,
      col === 'return_id' ? src.id : null, inv.id, inv.currency_id, amount, invoiceBase, sourceBase, fx, journalId, ctx.user.id).lastInsertRowid);
    audit.fromCtx(ctx, { action: 'sales.settlement_created', source: 'sales', entityType: 'sal_settlement', entityId: sid, details: { invoice: inv.number, source: src.number, kind, amount, fx } });
    return sid;
  }
  /** إلغاء تسوية بسبب موثق: تعود الفاتورة مستحقة، وقيد فرق الصرف (إن وُجد) يُعكس بمرآة. */
  function unsettle(ctx, sid, { reason, date }) {
    const s = db.prepare('SELECT * FROM sal_settlements WHERE id = ?').get(sid);
    if (!s || s.reversed === 1) return;
    let rj = null;
    if (s.journal_id) {
      const j = C.J.reverseJournal(ctx, s.journal_id, { date, description: `عكس فرق صرف تسوية #${sid}` });
      rj = j.journalId;
      const inv = db.prepare('SELECT * FROM sal_invoices WHERE id = ?').get(s.invoice_id);
      const a = D.canonical(D.abs(s.fx_base));
      C.arEntry({ date, branchId: s.branch_id, customerId: s.customer_id, docKind: 'reversal', docId: s.invoice_id, docNumber: inv.number, accountId: inv.ar_account_id, currencyId: s.currency_id,
        ...(D.gt(s.fx_base, '0') ? { credit: a } : { debit: a }), journalId: j.journalId, description: `عكس فرق صرف تسوية #${sid}` });
    }
    db.prepare(`UPDATE sal_settlements SET reversed = 1, reversal_reason = ?, reversal_journal_id = ?, reversed_on = ?, reversed_by = ?, reversed_at = ${C.stamp} WHERE id = ?`).run(String(reason).slice(0, 500), rj, date, ctx.user.id, sid);
    audit.fromCtx(ctx, { action: 'sales.settlement_reversed', source: 'sales', entityType: 'sal_settlement', entityId: sid, details: { invoiceId: s.invoice_id, amount: s.amount, reason } });
  }
  const srcOf = { receipt: (id) => { const r = row(id); return { ...r, total: r.amount, baseTotal: r.base_amount, kindCol: 'receipt_id' }; },
    credit: (id) => { const i = db.prepare('SELECT * FROM sal_invoices WHERE id = ?').get(id); return { ...i, baseTotal: i.base_total, kindCol: 'credit_id' }; },
    return: (id) => { const r = db.prepare('SELECT * FROM sal_returns WHERE id = ?').get(id); return { ...r, baseTotal: r.base_total, kindCol: 'return_id' }; } };
  /** تخصيص تلقائي لدائن (مردود/إشعار دائن) على مستحق الفاتورة الأصلية؛ الباقي يبقى رصيدًا دائنًا. */
  function autoApply(ctx, { kind, id, invoiceId, date }) {
    const src = kind === 'return' ? srcOf.return(id) : srcOf.credit(id);
    const inv = db.prepare('SELECT * FROM sal_invoices WHERE id = ?').get(invoiceId);
    if (!inv || inv.status !== 'posted' || inv.currency_id !== src.currency_id) return null;
    const open = D.sub(inv.total, settled('invoice_id', inv.id));
    const amount = D.canonical(D.min(open, src.total));
    if (!D.gt(amount, '0')) return null;
    settle(ctx, { kind: 'credit', src, invoiceId: inv.id, amount, date });
    return { invoice: inv.number, amount };
  }
  function unapplySource(ctx, { receiptId, creditId, returnId, reason, date }) {
    const col = receiptId ? 'receipt_id' : creditId ? 'credit_id' : 'return_id';
    // [v1.3.0 A1] لا عكس لمصدر رُدّ منه مبلغ نقدًا (وإلا بقي رد بلا مصدر): يُعكس الرد أولًا
    const rf = db.prepare(`SELECT f.number FROM sal_refund_lines l JOIN sal_refunds f ON f.id = l.refund_id WHERE l.${col} = ? AND f.status = 'posted' LIMIT 1`).get(receiptId || creditId || returnId);
    if (rf) fail(409, 'SOURCE_HAS_REFUNDS', 'رُدّ من هذا الرصيد مبلغ للعميل نقدًا؛ اعكس مستند الرد أولًا', { refund: rf.number });
    for (const s of db.prepare(`SELECT id FROM sal_settlements WHERE ${col} = ? AND reversed = 0`).all(receiptId || creditId || returnId)) unsettle(ctx, s.id, { reason, date });
  }

  // ── سند التحصيل ──
  function parse(body, partial) {
    const d = validator(body, { partial }).id('customerId', { required: !partial }).id('treasuryId', { required: !partial }).str('receiptDate', { required: !partial, pattern: C.DATE_RE })
      .oneOf('method', METHODS, { required: !partial }).id('paymentMethodId').str('reference', { max: 60 }).str('chequeNo', { max: 40 }).str('chequeBank', { max: 120 })
      .str('chequeDueDate', { pattern: C.DATE_RE }).str('overrideReason', { min: 3, max: 500, multiline: true }).str('notes', { max: 1000, multiline: true }).done();
    if (!partial || body.amount !== undefined) d.amount = C.dec(body.amount, 'amount', 'amount', { positive: true });
    if (body.allocations !== undefined) {
      if (!Array.isArray(body.allocations) || body.allocations.length > 500) throw bad('allocations', 'INVALID');
      d.allocations = body.allocations.map((a, i) => C.atLine(i + 1, () => {
        const v = validator(a || {}).id('invoiceId', { required: true }).decimal('amount', { required: true }).done();
        v.amount = C.dec(v.amount, 'amount', 'amount', { positive: true });
        return v;
      }));
      if (new Set(d.allocations.map((a) => a.invoiceId)).size !== d.allocations.length) throw bad('allocations', 'DUPLICATE_INVOICE');
    }
    return d;
  }
  function treasuryOf(ctx, id) {
    const t = db.prepare('SELECT * FROM treasuries WHERE id = ?').get(id);
    if (!t || !ctx.access.branchAllowed(t.branch_id)) throw bad('treasuryId', 'NOT_FOUND');
    if (t.is_active !== 1) fail(409, 'TREASURY_INACTIVE', 'الخزينة/الحساب موقوف', { treasury: t.code });
    return t;
  }
  function save(ctx, id, body, { source = 'manual', invoiceId = null } = {}) {
    const partial = id != null;
    const d = parse(body, partial);
    return inTransaction(db, () => {
      const o = partial ? visible(ctx, id) : null;
      if (o && o.status !== 'draft') fail(409, 'NOT_DRAFT', 'السند ليس مسودة؛ المرحّل يُعكس');
      const pick = (k, col) => (k in d ? d[k] : o ? o[col] : null);
      const t = treasuryOf(ctx, pick('treasuryId', 'treasury_id'));
      C.branchOk(ctx, t.branch_id);
      const c = C.assertCustomer(ctx, pick('customerId', 'customer_id'), t.branch_id);
      const date = pick('receiptDate', 'receipt_date');
      services.ledger.assertDraftable(ctx, t.branch_id, date);
      const amount = pick('amount', 'amount');
      if (!D.eq(C.amt(amount, C.cur(t.currency_id).code), amount)) throw bad('amount', 'TOO_PRECISE');
      const method = pick('method', 'method');
      if (method === 'cheque' && !pick('chequeNo', 'cheque_no')) throw bad('chequeNo', 'REQUIRED');
      const head = { branch_id: t.branch_id, customer_id: c.id, treasury_id: t.id, receipt_date: date, method, payment_method_id: pick('paymentMethodId', 'payment_method_id'), currency_id: t.currency_id,
        amount, reference: pick('reference', 'reference'), cheque_no: pick('chequeNo', 'cheque_no'), cheque_bank: pick('chequeBank', 'cheque_bank'), cheque_due_date: pick('chequeDueDate', 'cheque_due_date'),
        override_reason: pick('overrideReason', 'override_reason'), notes: pick('notes', 'notes'), source: o ? o.source : source };
      if (head.payment_method_id != null) services.paymentMethods.assertUsable(head.payment_method_id, ctx);
      let docId = id;
      if (o) {
        const cols = Object.keys(head);
        db.prepare(`UPDATE sal_receipts SET ${cols.map((k) => `${k} = ?`).join(', ')}, updated_by = ?, updated_at = ${C.stamp} WHERE id = ?`).run(...cols.map((k) => head[k]), ctx.user.id, id);
      } else {
        const cols = [...Object.keys(head), 'created_by', 'updated_by'];
        docId = Number(db.prepare(`INSERT INTO sal_receipts (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...Object.values(head), ctx.user.id, ctx.user.id).lastInsertRowid);
      }
      if (d.allocations) {
        if (d.allocations.length) need(ctx, 'customer_receipts.allocate');
        db.prepare('DELETE FROM sal_receipt_lines WHERE receipt_id = ?').run(docId);
        let sum = '0';
        for (const a of d.allocations) {
          const inv = db.prepare('SELECT * FROM sal_invoices WHERE id = ?').get(a.invoiceId);
          if (!inv || inv.customer_id !== c.id || !['invoice', 'debit_note'].includes(inv.kind) || (inv.status !== 'posted' && inv.id !== invoiceId)) throw bad('invoiceId', 'NOT_OPEN_INVOICE');
          if (inv.currency_id !== t.currency_id) fail(409, 'ALLOCATION_CURRENCY', 'لا تخصيص بين عملتين مختلفتين', { invoice: inv.number });
          sum = D.add(sum, a.amount);
          db.prepare('INSERT INTO sal_receipt_lines (receipt_id, invoice_id, amount) VALUES (?, ?, ?)').run(docId, a.invoiceId, a.amount);
        }
        if (D.gt(sum, amount)) fail(409, 'ALLOCATION_EXCEEDS_AVAILABLE', 'مجموع التخصيص يتجاوز مبلغ السند', { amount, allocated: D.canonical(sum) });
      }
      audit.fromCtx(ctx, { action: o ? 'sales.receipt_updated' : 'sales.receipt_created', source: 'sales', entityType: 'sal_receipt', entityId: docId, details: { customer: c.code, treasury: t.code, amount, method } });
      return docId;
    });
  }
  function cancel(ctx, id) {
    need(ctx, 'customer_receipts.create');
    return inTransaction(db, () => {
      const r = visible(ctx, id);
      if (r.status !== 'draft') fail(409, 'NOT_DRAFT', 'السند ليس مسودة');
      db.prepare(`UPDATE sal_receipts SET status = 'cancelled', updated_by = ?, updated_at = ${C.stamp} WHERE id = ?`).run(ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'sales.receipt_cancelled', source: 'sales', entityType: 'sal_receipt', entityId: id });
      return id;
    });
  }
  /** الترحيل داخل معاملة قائمة (يستخدمه البيع النقدي أيضًا). */
  function postInner(ctx, id, body = {}) {
    const r = row(id);
    if (r.status === 'posted') fail(409, 'ALREADY_POSTED', 'السند مرحّل من قبل', { number: r.number });
    if (r.status !== 'draft') fail(409, 'NOT_DRAFT', 'السند ليس مسودة');
    const c = C.assertCustomer(ctx, r.customer_id, r.branch_id);
    const t = treasuryOf(ctx, r.treasury_id);
    if (t.currency_id !== r.currency_id) fail(409, 'TREASURY_CURRENCY', 'عملة الخزينة تغيرت منذ الحفظ');
    const arAcc = C.arAccountOf(c);
    const allocs = db.prepare('SELECT * FROM sal_receipt_lines WHERE receipt_id = ? ORDER BY id').all(id);
    if (allocs.length && r.source === 'manual') need(ctx, 'customer_receipts.allocate');
    // سند القبض في الخزينة (القيد والدفتر والشيك هناك) — بلا قيد مبيعات موازٍ
    const purpose = `تحصيل من العميل ${c.code} — ${c.name_ar}`.slice(0, 300);
    const vbody = { treasuryId: t.id, voucherDate: r.receipt_date, partyType: 'customer', partyName: `${c.code} — ${c.name_ar}`.slice(0, 200), counterAccountId: arAcc, purpose, method: r.method,
      amount: r.amount, ...(r.payment_method_id ? { paymentMethodId: r.payment_method_id } : {}), ...(r.reference ? { reference: r.reference } : {}), ...(r.cheque_no ? { chequeNo: r.cheque_no } : {}),
      ...(r.cheque_bank ? { chequeBank: r.cheque_bank } : {}), ...(r.cheque_due_date ? { chequeDueDate: r.cheque_due_date } : {}), ...(r.override_reason ? { overrideReason: r.override_reason } : {}),
      ...(r.notes ? { notes: r.notes } : {}), ...(body.rate ? { rate: body.rate, rateReason: body.rateReason } : {}) };
    const res = C.viaTreasury(() => {
      const vid = V().create(ctx, 'receipt', vbody, { internal: true });
      const p = V().post(ctx, 'receipt', vid, { periodReason: r.override_reason || body.periodReason }, { internal: true });
      return { vid, ...p };
    });
    const v = db.prepare('SELECT * FROM trs_vouchers WHERE id = ?').get(res.vid);
    C.arEntry({ date: r.receipt_date, branchId: r.branch_id, customerId: c.id, docKind: 'receipt', docId: id, docNumber: v.number, accountId: arAcc, currencyId: r.currency_id,
      creditFc: r.amount, credit: v.base_amount, glSource: 'treasury', journalId: v.journal_id, description: r.reference || null });
    db.prepare(`UPDATE sal_receipts SET status = 'posted', number = ?, voucher_id = ?, base_amount = ?, rate = ?, ar_account_id = ?, posted_by = ?, posted_at = ${C.stamp} WHERE id = ?`)
      .run(v.number, v.id, v.base_amount, v.rate, arAcc, ctx.user.id, id);
    const src = srcOf.receipt(id);
    const applied = [];
    for (const a of allocs) { settle(ctx, { kind: 'receipt', src, invoiceId: a.invoice_id, amount: a.amount, date: r.receipt_date }); applied.push({ invoiceId: a.invoice_id, amount: a.amount }); }
    const unallocated = sourceRemaining({ receiptId: id });
    audit.fromCtx(ctx, { action: 'sales.receipt_posted', source: 'sales', entityType: 'sal_receipt', entityId: id, details: { number: v.number, customer: c.code, amount: r.amount,
      base: v.base_amount, treasury: t.code, method: r.method, glNumber: res.glNumber, allocated: applied, unallocated } });
    return { id, number: v.number, glNumber: res.glNumber, baseAmount: v.base_amount, unallocated, voucherId: v.id };
  }
  function post(ctx, id, body = {}) {
    need(ctx, 'customer_receipts.post');
    return C.once(ctx, body.idempotencyKey, 'receipt.post', () => { visible(ctx, id); return postInner(ctx, id, body); });
  }
  /** تخصيص المتاح من سند مرحّل لاحقًا على فاتورة أو أكثر. */
  function allocate(ctx, id, body = {}) {
    need(ctx, 'customer_receipts.allocate');
    const d = parse({ allocations: body.allocations }, true);
    const date = body.date ? C.date(body.date, 'date') : C.today();
    return C.once(ctx, body.idempotencyKey, 'receipt.allocate', () => {
      const r = visible(ctx, id);
      if (r.status !== 'posted') fail(409, 'NOT_POSTED', 'السند غير مرحّل');
      if (!d.allocations || !d.allocations.length) throw bad('allocations', 'REQUIRED');
      C.preflight(ctx, r.branch_id, date);
      const src = srcOf.receipt(id);
      const out = d.allocations.map((a) => settle(ctx, { kind: 'receipt', src, invoiceId: a.invoiceId, amount: a.amount, date }));
      return { id, settlements: out, unallocated: sourceRemaining({ receiptId: id }) };
    });
  }
  /** تطبيق دائن إشعار/مردود مرحّل على فاتورة أخرى للعميل نفسه. */
  function applyCredit(ctx, body = {}) {
    need(ctx, 'customer_receipts.allocate');
    const v = validator(body).id('creditId').id('returnId').id('invoiceId', { required: true }).decimal('amount', { required: true }).str('date', { pattern: C.DATE_RE }).done();
    const amount = C.dec(v.amount, 'amount', 'amount', { positive: true });
    if (!v.creditId === !v.returnId) throw bad('creditId', 'REQUIRED');
    return C.once(ctx, body.idempotencyKey, 'credit.apply', () => {
      const src = v.creditId ? srcOf.credit(v.creditId) : srcOf.return(v.returnId);
      if (!src || src.status !== 'posted' || (v.creditId && src.kind !== 'credit_note')) throw bad(v.creditId ? 'creditId' : 'returnId', 'NOT_POSTED');
      if (!ctx.access.branchAllowed(src.branch_id)) fail(404, 'NOT_FOUND', 'غير موجود');
      const date = v.date || C.today();
      C.preflight(ctx, src.branch_id, date);
      const sid = settle(ctx, { kind: 'credit', src, invoiceId: v.invoiceId, amount, date });
      return { settlementId: sid };
    });
  }
  function unapply(ctx, sid, body = {}) {
    need(ctx, 'customer_receipts.allocate');
    const v = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).done();
    return C.once(ctx, body.idempotencyKey, 'settlement.reverse', () => {
      const s = db.prepare('SELECT * FROM sal_settlements WHERE id = ?').get(sid);
      if (!s || !ctx.access.branchAllowed(s.branch_id)) fail(404, 'NOT_FOUND', 'غير موجود');
      if (s.reversed === 1) fail(409, 'ALREADY_REVERSED', 'التسوية ملغاة من قبل');
      const date = C.today() > s.settle_date ? C.today() : s.settle_date;
      if (s.journal_id) C.preflight(ctx, s.branch_id, date);
      unsettle(ctx, sid, { reason: v.reason, date });
      return { id: sid, reversed: true };
    });
  }
  function reverseCore(ctx, r, { reason, date, overrideReason }) {
    if (r.status !== 'posted') fail(409, 'NOT_POSTED', 'السند غير مرحّل');
    const d = date || (C.today() > r.receipt_date ? C.today() : r.receipt_date);
    if (d < r.receipt_date) fail(409, 'REVERSAL_DATE', 'تاريخ العكس لا يسبق تاريخ السند');
    unapplySource(ctx, { receiptId: r.id, reason, date: d });
    C.viaTreasury(() => V().reverse(ctx, 'receipt', r.voucher_id, { reason, date: d, ...(overrideReason ? { overrideReason } : {}) }, { internal: true }));
    const v = db.prepare('SELECT * FROM trs_vouchers WHERE id = ?').get(r.voucher_id);
    C.arEntry({ date: d, branchId: r.branch_id, customerId: r.customer_id, docKind: 'reversal', docId: r.id, docNumber: r.number, accountId: r.ar_account_id, currencyId: r.currency_id,
      debitFc: r.amount, debit: r.base_amount, glSource: 'treasury', journalId: v.reversal_journal_id, description: `عكس ${r.number}` });
    db.prepare(`UPDATE sal_receipts SET status = 'reversed', reversal_reason = ?, reversed_by = ?, reversed_at = ${C.stamp} WHERE id = ?`).run(reason, ctx.user.id, r.id);
    audit.fromCtx(ctx, { action: 'sales.receipt_reversed', source: 'sales', entityType: 'sal_receipt', entityId: r.id, details: { number: r.number, reason, date: d } });
    return { id: r.id, number: r.number };
  }
  function reverse(ctx, id, body = {}) {
    need(ctx, 'customer_receipts.reverse');
    const v = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).str('date', { pattern: C.DATE_RE }).str('overrideReason', { min: 3, max: 500 }).done();
    return C.once(ctx, body.idempotencyKey, 'receipt.reverse', () => {
      const r = visible(ctx, id);
      if (r.source === 'cash_invoice') fail(409, 'CASH_RECEIPT_LOCKED', 'سند تحصيل فاتورة نقدية؛ يُعكس بعكس الفاتورة');
      return reverseCore(ctx, r, v);
    });
  }
  const reverseInternal = (ctx, id, opts) => reverseCore(ctx, row(id), opts);
  /** البيع النقدي: سند تحصيل واحد بالمبلغ عبر الخزينة، مخصص للفاتورة نفسها. */
  function cashForInvoice(ctx, inv, { overrideReason } = {}) {
    const rid = save(ctx, null, { customerId: inv.customer_id, treasuryId: inv.cash_treasury_id, receiptDate: inv.invoice_date, method: 'cash', amount: inv.total,
      reference: inv.number.slice(0, 60), ...(overrideReason ? { overrideReason } : {}) }, { source: 'cash_invoice', invoiceId: inv.id });
    db.prepare('INSERT INTO sal_receipt_lines (receipt_id, invoice_id, amount) VALUES (?, ?, ?)').run(rid, inv.id, inv.total);
    const r = postInner(ctx, rid, {});
    db.prepare('UPDATE sal_invoices SET cash_receipt_id = ? WHERE id = ?').run(rid, inv.id);
    return { id: rid, number: r.number };
  }

  // ── الشيك المرتد/المرفوض: إعادة فتح مديونية العميل مرتبطة بقيد الخزينة نفسه ──
  function onCheque(ctx, { action, voucher, journal, date, reason }) {
    if (!['reject', 'return'].includes(action) || !journal) return;
    const r = db.prepare('SELECT * FROM sal_receipts WHERE voucher_id = ?').get(voucher.id);
    if (!r || r.status !== 'posted') return;
    unapplySource(ctx, { receiptId: r.id, reason: `شيك ${action === 'reject' ? 'مرفوض' : 'مرتد'}: ${reason || ''}`.trim(), date });
    C.arEntry({ date, branchId: r.branch_id, customerId: r.customer_id, docKind: 'bounce', docId: r.id, docNumber: r.number, accountId: r.ar_account_id, currencyId: r.currency_id,
      debitFc: r.amount, debit: r.base_amount, glSource: 'treasury', journalId: journal.journalId, description: `${action === 'reject' ? 'رفض' : 'ارتداد'} شيك ${r.cheque_no || ''}`.trim() });
    db.prepare(`UPDATE sal_receipts SET status = 'bounced', reversal_reason = ?, reversed_by = ?, reversed_at = ${C.stamp} WHERE id = ?`).run((reason || 'cheque').padEnd(3, '.').slice(0, 500), ctx.user.id, r.id);
    audit.fromCtx(ctx, { action: 'sales.receipt_bounced', source: 'sales', entityType: 'sal_receipt', entityId: r.id, details: { number: r.number, cheque: r.cheque_no, action, reason } });
  }
  /** حارس الخزينة: لا سند قبض/صرف عام على حساب مراقبة العملاء (التحصيل من «تحصيلات العملاء» بالتخصيص). */
  function counterGuard(ctx, kind, v) {
    if (C.inTreasuryCall() || v.counter_account_id == null) return;
    if (C.arControlAccounts().has(v.counter_account_id)) fail(409, 'USE_CUSTOMER_RECEIPT', 'التحصيل من العميل على حسابه يتم من «تحصيلات العملاء» (بالتخصيص على الفواتير)، لا من سند عام');
  }

  function get(ctx, id) {
    const r = visible(ctx, id);
    const v = r.voucher_id ? db.prepare('SELECT * FROM trs_vouchers WHERE id = ?').get(r.voucher_id) : null;
    const ch = r.voucher_id ? db.prepare('SELECT id, status, cheque_no chequeNo, due_date dueDate FROM trs_cheques WHERE voucher_id = ?').get(r.voucher_id) || null : null;
    const trsJ = (jid) => (jid ? (db.prepare('SELECT gl_number FROM trs_journals WHERE id = ?').get(jid) || {}).gl_number || null : null);
    return { id: r.id, number: r.number, status: r.status, source: r.source, branchId: r.branch_id, branch: C.brief('branches', r.branch_id), customerId: r.customer_id, customer: C.brief('sal_customers', r.customer_id),
      treasuryId: r.treasury_id, treasury: C.brief('treasuries', r.treasury_id), receiptDate: r.receipt_date, method: r.method, paymentMethodId: r.payment_method_id, currencyId: r.currency_id,
      currency: C.cur(r.currency_id).code, amount: r.amount, baseAmount: r.base_amount, rate: r.rate, baseCurrency: C.base().code, reference: r.reference, chequeNo: r.cheque_no, chequeBank: r.cheque_bank,
      chequeDueDate: r.cheque_due_date, overrideReason: r.override_reason, notes: r.notes, voucherId: r.voucher_id, cheque: ch, glNumber: v ? trsJ(v.journal_id) : null,
      reversalGlNumber: v ? trsJ(v.reversal_journal_id) : null, gl: v ? services.cashBank.vouchers.get(ctx, 'receipt', v.id).gl : [], unallocated: sourceRemaining({ receiptId: id }),
      allocations: db.prepare('SELECT l.*, i.number, i.total, i.due_date FROM sal_receipt_lines l JOIN sal_invoices i ON i.id = l.invoice_id WHERE l.receipt_id = ?').all(id)
        .map((a) => ({ invoiceId: a.invoice_id, number: a.number, amount: a.amount, total: a.total, dueDate: a.due_date })),
      settlements: settlementsOf({ receiptId: id }), reversalReason: r.reversal_reason, createdBy: C.userName(r.created_by), postedBy: C.userName(r.posted_by), postedAt: r.posted_at, history: C.history('sal_receipt', id) };
  }
  function list(ctx, q = {}) {
    const w = []; const p = [];
    const bf = ctx.access.sqlFilter('r.branch_id', q.branchId); w.push(bf.sql); p.push(...bf.params);
    const cf = C.customerSql(ctx, 'r.customer_id'); w.push(cf.sql); p.push(...cf.params);
    if (/^\d+$/.test(q.customerId || '')) { w.push('r.customer_id = ?'); p.push(Number(q.customerId)); }
    if (/^\d+$/.test(q.treasuryId || '')) { w.push('r.treasury_id = ?'); p.push(Number(q.treasuryId)); }
    if (['draft', 'posted', 'reversed', 'bounced', 'cancelled'].includes(q.status)) { w.push('r.status = ?'); p.push(q.status); }
    if (METHODS.includes(q.method)) { w.push('r.method = ?'); p.push(q.method); }
    if (C.DATE_RE.test(q.from || '')) { w.push('r.receipt_date >= ?'); p.push(q.from); }
    if (C.DATE_RE.test(q.to || '')) { w.push('r.receipt_date <= ?'); p.push(q.to); }
    if (q.q) { const x = '%' + String(q.q).slice(0, 60).replace(/[\\%_]/g, '\\$&') + '%'; w.push("(r.number LIKE ? ESCAPE '\\' OR r.reference LIKE ? ESCAPE '\\' OR c.code LIKE ? ESCAPE '\\' OR c.name_ar LIKE ? ESCAPE '\\' OR c.name_en LIKE ? ESCAPE '\\')"); p.push(x, x, x, x, x); }
    const limit = Math.min(Number.parseInt(q.limit, 10) || 100, 1000); const offset = Math.max(Number.parseInt(q.offset, 10) || 0, 0);
    const from = 'sal_receipts r JOIN sal_customers c ON c.id = r.customer_id JOIN treasuries t ON t.id = r.treasury_id JOIN currencies cu ON cu.id = r.currency_id';
    const total = db.prepare(`SELECT count(*) n FROM ${from} WHERE ${w.join(' AND ')}`).get(...p).n;
    let items = db.prepare(`SELECT r.*, c.code c_code, c.name_ar c_ar, c.name_en c_en, t.code t_code, cu.code cur FROM ${from} WHERE ${w.join(' AND ')} ORDER BY r.receipt_date DESC, r.id DESC LIMIT ? OFFSET ?`)
      .all(...p, limit, offset).map((r) => ({ id: r.id, number: r.number, status: r.status, date: r.receipt_date, customerId: r.customer_id, customerCode: r.c_code, customerNameAr: r.c_ar, customerNameEn: r.c_en,
        treasuryCode: r.t_code, method: r.method, currency: r.cur, amount: r.amount, reference: r.reference, source: r.source, unallocated: sourceRemaining({ receiptId: r.id }) }));
    if (q.unallocated === '1') items = items.filter((x) => D.gt(x.unallocated, '0'));
    return { total, limit, offset, items };
  }

  return { create: (ctx, b) => { need(ctx, 'customer_receipts.create'); return save(ctx, null, b); }, update: (ctx, id, b) => { need(ctx, 'customer_receipts.create'); return save(ctx, id, b); },
    cancel, post, allocate, applyCredit, unapply, reverse, reverseInternal, cashForInvoice, autoApply, unapplySource, sourceRemaining, settlementsOf, onCheque, counterGuard, get, list, visible, METHODS,
    srcOf, sourceBaseRemaining, treasuryOf };
}

module.exports = { createReceipts };
