'use strict';
const { HttpError } = require('../../core/errors');
const { inTransaction } = require('../../core/db');
const { validator } = require('../../core/validate');

/**
 * دفعات الموردين (سندات الصرف) والتسويات.
 * التكامل مع الخزينة: المشروع يعرّف الخزائن والحسابات البنكية فقط (بلا دفتر خزينة/سندات مستقلة)، فلا يُنشأ دفتر موازٍ:
 * أثر الخزينة = سطر دائن على الحساب المحاسبي المرتبط بالخزينة عبر services.ledger.post()، ورصيد الخزينة = رصيد ذلك الحساب.
 * الخزينة: من خدمة الخزائن (assertUsable + نطاق الفرع)، بنفس فرع السند وعملته، ولها حساب محاسبي، ونوعها يناسب طريقة السداد.
 *
 * السداد: دفعة واحدة لعدة فواتير، وعدة دفعات لفاتورة؛ الخصم المكتسب (النقدي) منفصل؛ الجزء غير المخصص دفعة مقدمة موثقة
 * (صلاحية + سبب) — لا سداد زائد صامت. فرق العملة المحقق = نصيب الفاتورة بالأساسي − نصيب السند بالأساسي (حسابا الربح/الخسارة).
 * التسويات اللاحقة: تطبيق دفعة مقدمة أو إشعار دائن على فاتورة (بقيد عند وجود فرق صرف)، وإلغاؤها بعكس موثق.
 *
 * [v1.3.0 B6] السداد بشيك (رقم + تاريخ استحقاق، من حساب بنكي): لا يُخفَّض البنك عند الترحيل. يُرحَّل سند صرف **داخلي** في الخزينة
 * (حساب الموردين للمورد مدين ← شيكات صادرة مستحقة دائن) فيُسجَّل الشيك في سجل الشيكات الصادرة «مُصدَر»، وقيد المشتريات نفسه كما هو
 * مع استبدال سطر الخزينة بسطر دائن على حساب الموردين للمورد (يقابل مدين السند) ⇒ أثر صافٍ: الموردين/المقدمات مدين، شيكات صادرة دائن.
 * دفتر المورد: حركات السداد على الفواتير/المقدمة كما في السداد النقدي + زوج متقابل على حساب الموردين (مدين بقيد الخزينة، دائن بقيد المشتريات)
 * يربط سطري الحساب في الأستاذ بمستنديهما (مطابقة بالقيمة وبالعملة وتقرير المطابقة).
 * الصرف لاحقًا بإجراء «صرف» القائم في سجل الشيكات (شيكات صادرة ← البنك). العكس متاح ما دام الشيك غير مصروف (مُصدَر/مُسلَّم/مقدَّم):
 * يعكس السند الداخلي (الشيك «ملغى») وقيد المشتريات وحركات الدفتر ⇒ تعود الفواتير مستحقة. بعد الصرف: العكس ممنوع (CHEQUE_CLEARED).
 * إلغاء الشيك أو عكس سنده مباشرة من الخزينة ممنوع (SUPPLIER_CHEQUE_USE_PAYMENT): يعكس أثر الأستاذ دون التسويات فيترك الفواتير «مسددة».
 */
function createPayments(services, C, I) {
  const { db, audit } = services;
  const { fail, need, D } = C;
  const bad = (name, code, extra) => new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { [name]: code }, ...(extra || {}) });
  const stamp = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  const userName = (id) => (id ? (db.prepare('SELECT username FROM users WHERE id = ?').get(id) || {}).username || null : null);
  const payRow = (id) => db.prepare('SELECT * FROM pur_payments WHERE id = ?').get(id);
  function payVisible(ctx, id) {
    const p = payRow(id);
    if (!p || !ctx.access.branchAllowed(p.branch_id) || !C.supplierVisible(ctx, C.supplierRow(p.supplier_id))) fail(404, 'NOT_FOUND', 'غير موجود');
    return p;
  }
  /** نصيب مبلغ من الرصيد المتبقي (أصلي/أساسي): عند استنفاد المتبقي يؤخذ أساسه بالضبط ⇒ لا بواقي تقريب. */
  const shareOf = (remFc, remBase, x) => (D.eq(x, remFc) ? D.canonical(remBase) : C.amt(D.div(D.mul(remBase, x), remFc), C.base().code));
  function fxLines(fx) {
    if (D.isZero(fx)) return [];
    return D.gt(fx, '0') ? [C.baseLine('fx', C.settingAcc('fx_gain_account_id', 'fx'), D.canonical(D.neg(fx)))] : [C.baseLine('fx', C.settingAcc('fx_loss_account_id', 'fx'), D.canonical(D.neg(fx)))];
  }
  function treasuryOk(ctx, id, branchId, currencyId, methodId) {
    const t = services.treasuries.assertUsable(id, ctx);
    if (t.branch_id !== branchId) throw bad('treasuryId', 'OTHER_BRANCH');
    if (currencyId != null && t.currency_id !== currencyId) throw bad('treasuryId', 'CURRENCY_MISMATCH');
    if (methodId != null) {
      const m = services.paymentMethods.assertUsable(methodId, ctx);
      if (m.treasury_kind && m.treasury_kind !== t.kind) throw bad('paymentMethodId', 'TREASURY_KIND_MISMATCH');
    }
    return t;
  }
  function parse(body, partial) {
    const d = validator(body, { partial }).id('supplierId', { required: !partial }).id('branchId', { required: !partial }).id('treasuryId', { required: !partial }).id('paymentMethodId')
      .str('payDate', { required: !partial, pattern: C.DATE_RE }).str('advanceReason', { min: 3, max: 500, multiline: true }).str('reference', { max: 60 })
      .str('notes', { max: 1000, multiline: true }).str('chequeNo', { max: 40 }).str('chequeBank', { max: 120 }).str('chequeDueDate', { pattern: C.DATE_RE }).done();
    if (!partial || body.amount !== undefined) d.amount = C.dec(body.amount, 'amount', 'amount', { positive: true });
    if (!partial || body.allocations !== undefined) {
      const a = body.allocations ?? [];
      if (!Array.isArray(a) || a.length > 500) throw bad('allocations', 'INVALID');
      d.allocations = a.map((x, i) => {
        const y = validator(x).id('invoiceId', { required: true }).done();
        const amount = C.dec(x.amount ?? '0', 'amount', 'amount'); const discount = C.dec(x.discount ?? '0', 'amount', 'discount');
        if (D.isZero(amount) && D.isZero(discount)) throw bad('allocations', 'ZERO', { allocation: i + 1 });
        return { invoiceId: y.invoiceId, amount, discount };
      });
      if (new Set(d.allocations.map((x) => x.invoiceId)).size !== d.allocations.length) throw bad('allocations', 'DUPLICATE');
    }
    return d;
  }
  /** [v1.3.0 B6] حقول الشيك: الرقم والاستحقاق معًا، من حساب بنكي، والاستحقاق لا يسبق تاريخ السداد، وطريقة الدفع (إن وُجدت) من نوع شيك. */
  function chequeOk(ctx, n, t) {
    if (n.cheque_no == null && n.cheque_due_date == null) { if (n.cheque_bank != null) throw bad('chequeNo', 'REQUIRED'); return false; }
    if (n.cheque_no == null) throw bad('chequeNo', 'REQUIRED');
    if (n.cheque_due_date == null) throw bad('chequeDueDate', 'REQUIRED');
    if (t.kind !== 'bank') throw bad('chequeNo', 'CHEQUE_NEEDS_BANK');
    if (n.cheque_due_date < n.pay_date) throw bad('chequeDueDate', 'BEFORE_PAY_DATE');
    if (n.payment_method_id != null) {
      const m = services.paymentMethods.assertUsable(n.payment_method_id, ctx);
      if (m.kind && m.kind !== 'cheque') throw bad('paymentMethodId', 'NOT_CHEQUE_METHOD');
    }
    return true;
  }
  function checkAllocations(p, allocs) {
    const code = C.cur(p.currency_id).code;
    let sum = '0';
    for (const a of allocs) {
      const inv = I.invoices.row(a.invoiceId);
      if (!inv || inv.supplier_id !== p.supplier_id || inv.status !== 'posted' || !['invoice', 'debit_note'].includes(inv.kind)) fail(409, 'ALLOCATION_INVALID', 'التخصيص لفاتورة/إشعار مدين مرحّل لنفس المورد فقط', { invoiceId: a.invoiceId });
      if (inv.currency_id !== p.currency_id) fail(409, 'ALLOCATION_CURRENCY', 'عملة السند تختلف عن عملة الفاتورة', { invoice: inv.number });
      for (const k of ['amount', 'discount']) if (!D.eq(C.amt(a[k], code), a[k])) fail(409, 'TOO_PRECISE', 'أدق من دقة العملة', { invoice: inv.number });
      const o = I.outstanding(inv);
      if (D.gt(D.add(a.amount, a.discount), o.fc)) fail(409, 'OVERPAYMENT', 'السداد يتجاوز المستحق على الفاتورة', { invoice: inv.number, outstanding: o.fc, requested: D.canonical(D.add(a.amount, a.discount)) });
      if (!D.isZero(a.discount)) C.settingAcc('discount_account_id', 'discount');
      sum = D.add(sum, a.amount);
    }
    if (D.gt(sum, p.amount)) fail(409, 'ALLOCATION_EXCEEDS_PAYMENT', 'مجموع التخصيصات أكبر من مبلغ السند', { amount: p.amount, allocated: D.canonical(sum) });
    return D.canonical(D.sub(p.amount, sum));
  }
  function writeAllocations(id, allocs) {
    db.prepare('DELETE FROM pur_payment_lines WHERE payment_id = ?').run(id);
    const ins = db.prepare('INSERT INTO pur_payment_lines (payment_id, invoice_id, amount, discount) VALUES (?, ?, ?, ?)');
    for (const a of allocs) ins.run(id, a.invoiceId, a.amount, a.discount);
  }

  /**
   * [v1.3.0 B6] سند الصرف الداخلي للشيك: حساب الموردين للمورد مدين ← شيكات صادرة دائن، وسجل الشيك «مُصدَر» (القيد والسجل في الخزينة).
   * بسعر الدفعة نفسه (أساسي السند = أساسي الدفعة)، وبلا دورة اعتماد سندات الصرف (ترحيل الدفعة بصلاحيتها هو الاعتماد).
   * ثم زوج حركات دفتر المورد على حساب الموردين: مدين بقيد الخزينة، دائن بقيد المشتريات (سطر المقابلة).
   */
  function issueCheque(ctx, p, s, t, number, PB, apAcc, j, body) {
    const V = services.cashBank.vouchers;
    const party = `${s.code} — ${s.name_ar}`.slice(0, 200);
    const vid = V.create(ctx, 'payment', { treasuryId: t.id, voucherDate: p.pay_date, partyType: 'supplier', supplierId: s.id, partyName: party, counterAccountId: apAcc,
      purpose: `سداد مورد ${number} — ${party}`.slice(0, 300), method: 'cheque', amount: p.amount, chequeNo: p.cheque_no, ...(p.cheque_bank ? { chequeBank: p.cheque_bank } : {}),
      chequeDueDate: p.cheque_due_date, ...(p.payment_method_id ? { paymentMethodId: p.payment_method_id } : {}) },
    { internal: true, rate: { rate: p.rate, rateId: p.rate_id, rateSource: p.rate_source, rateReason: p.rate_reason } });
    const r = V.post(ctx, 'payment', vid, { ...(body.periodReason ? { periodReason: body.periodReason } : {}) }, { internal: true, skipApproval: true });
    const v = db.prepare('SELECT * FROM trs_vouchers WHERE id = ?').get(vid);
    if (!D.eq(v.base_amount, PB)) fail(409, 'RATE_MISMATCH', 'أساسي سند الشيك يختلف عن أساسي الدفعة', { voucher: v.base_amount, payment: PB });
    const e = { date: p.pay_date, branchId: p.branch_id, supplierId: s.id, ledger: 'ap', docKind: 'payment', docId: p.id, docNumber: number, accountId: apAcc, currencyId: p.currency_id };
    C.apEntry({ ...e, debitFc: p.amount, debit: PB, glSource: 'treasury', journalId: v.journal_id, description: `شيك ${p.cheque_no} — ${v.number}` });
    C.apEntry({ ...e, creditFc: p.amount, credit: PB, journalId: j.journalId, description: `شيك ${p.cheque_no} — ${v.number}` });
    return { id: vid, number: v.number, glNumber: r.glNumber };
  }
  function chequeInfo(p) {
    if (!p.voucher_id) return { voucherId: null, voucherNumber: null, cheque: null };
    const v = db.prepare('SELECT number FROM trs_vouchers WHERE id = ?').get(p.voucher_id);
    const c = db.prepare('SELECT id, status, status_date statusDate, due_date dueDate, cheque_no chequeNo FROM trs_cheques WHERE voucher_id = ?').get(p.voucher_id) || null;
    return { voucherId: p.voucher_id, voucherNumber: v ? v.number : null, cheque: c };
  }
  /** [v1.3.0 B6] حراس الخزينة لشيكات الدفعات: لا إلغاء للشيك ولا عكس مباشر لسنده — العكس من دفعة المورد (يعيد الفواتير مستحقة). */
  const linkedPayment = (voucherId) => db.prepare('SELECT number FROM pur_payments WHERE voucher_id = ?').get(voucherId);
  const chequeHooks = {
    onCheque(ctx, { action, voucher }) {
      if (action !== 'cancel' || !voucher) return;
      const p = linkedPayment(voucher.id);
      if (p) fail(409, 'SUPPLIER_CHEQUE_USE_PAYMENT', 'الشيك صادر لسداد مورد؛ ألغِه بعكس دفعة المورد (تعود الفواتير مستحقة)', { payment: p.number });
    },
    reverseGuard(ctx, kind, v) {
      if (kind !== 'payment') return;
      const p = linkedPayment(v.id);
      if (p) fail(409, 'SUPPLIER_CHEQUE_USE_PAYMENT', 'السند صادر لسداد مورد بشيك؛ يُعكس من دفعة المورد', { payment: p.number });
    },
  };

  const payments = {
    create(ctx, body) {
      need(ctx, 'purchasing_payments.create');
      const d = parse(body, false);
      return inTransaction(db, () => {
        ctx.access.assertBranch(d.branchId);
        const s = C.assertSupplier(ctx, d.supplierId, d.branchId);
        const t = treasuryOk(ctx, d.treasuryId, d.branchId, null, d.paymentMethodId);
        chequeOk(ctx, { cheque_no: d.chequeNo ?? null, cheque_bank: d.chequeBank ?? null, cheque_due_date: d.chequeDueDate ?? null, pay_date: d.payDate, payment_method_id: d.paymentMethodId ?? null }, t);
        const rate = C.rateFor(ctx, t.currency_id, d.payDate, body);
        const row = { supplier_id: s.id, currency_id: t.currency_id, amount: d.amount };
        const adv = checkAllocations(row, d.allocations);
        if (!D.isZero(adv) && !d.advanceReason) fail(409, 'ADVANCE_REASON_REQUIRED', 'المبلغ غير المخصص دفعة مقدمة: السبب إلزامي (لا سداد زائد صامت)', { unallocated: adv });
        const id = Number(db.prepare(`INSERT INTO pur_payments (branch_id, supplier_id, treasury_id, payment_method_id, pay_date, currency_id, rate, rate_id, rate_source, rate_reason, amount, advance_amount,
          advance_reason, reference, notes, created_by, cheque_no, cheque_bank, cheque_due_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(d.branchId, s.id, t.id, d.paymentMethodId ?? null, d.payDate, t.currency_id,
          rate.rate, rate.rateId, rate.rateSource, rate.rateReason, d.amount, adv, D.isZero(adv) ? null : d.advanceReason ?? null, d.reference ?? null, d.notes ?? null, ctx.user.id,
          d.chequeNo ?? null, d.chequeBank ?? null, d.chequeDueDate ?? null).lastInsertRowid);
        writeAllocations(id, d.allocations);
        audit.fromCtx(ctx, { action: 'purchasing.payment_created', source: 'purchasing', entityType: 'pur_payment', entityId: id, details: { supplier: s.code, amount: d.amount, allocations: d.allocations.length, advance: adv, ...(d.chequeNo ? { cheque: d.chequeNo, due: d.chequeDueDate } : {}) } });
        return id;
      });
    },
    update(ctx, id, body) {
      need(ctx, 'purchasing_payments.create');
      const d = parse(body, true);
      return inTransaction(db, () => {
        const p = payVisible(ctx, id);
        if (p.status !== 'draft') fail(409, 'NOT_DRAFT', 'السند ليس مسودة؛ المرحّل يُعكس');
        const n = { supplier_id: d.supplierId ?? p.supplier_id, branch_id: d.branchId ?? p.branch_id, treasury_id: d.treasuryId ?? p.treasury_id, pay_date: d.payDate ?? p.pay_date,
          payment_method_id: 'paymentMethodId' in d ? d.paymentMethodId : p.payment_method_id, amount: d.amount ?? p.amount };
        ctx.access.assertBranch(n.branch_id);
        C.assertSupplier(ctx, n.supplier_id, n.branch_id);
        const t = treasuryOk(ctx, n.treasury_id, n.branch_id, null, n.payment_method_id);
        for (const [k, c] of [['chequeNo', 'cheque_no'], ['chequeBank', 'cheque_bank'], ['chequeDueDate', 'cheque_due_date']]) n[c] = k in d ? d[k] : p[c];
        chequeOk(ctx, n, t);
        const rate = C.rateFor(ctx, t.currency_id, n.pay_date, body);
        const allocs = d.allocations ?? db.prepare('SELECT invoice_id invoiceId, amount, discount FROM pur_payment_lines WHERE payment_id = ?').all(id);
        const adv = checkAllocations({ supplier_id: n.supplier_id, currency_id: t.currency_id, amount: n.amount }, allocs);
        const reason = 'advanceReason' in d ? d.advanceReason : p.advance_reason;
        if (!D.isZero(adv) && !reason) fail(409, 'ADVANCE_REASON_REQUIRED', 'المبلغ غير المخصص دفعة مقدمة: السبب إلزامي', { unallocated: adv });
        db.prepare(`UPDATE pur_payments SET supplier_id = ?, branch_id = ?, treasury_id = ?, payment_method_id = ?, pay_date = ?, currency_id = ?, rate = ?, rate_id = ?, rate_source = ?, rate_reason = ?,
          amount = ?, advance_amount = ?, advance_reason = ?, reference = ?, notes = ?, cheque_no = ?, cheque_bank = ?, cheque_due_date = ?, updated_at = ${stamp} WHERE id = ?`)
          .run(n.supplier_id, n.branch_id, t.id, n.payment_method_id, n.pay_date, t.currency_id, rate.rate, rate.rateId, rate.rateSource, rate.rateReason, n.amount, adv,
            D.isZero(adv) ? null : reason, 'reference' in d ? d.reference : p.reference, 'notes' in d ? d.notes : p.notes, n.cheque_no, n.cheque_bank, n.cheque_due_date, id);
        writeAllocations(id, allocs);
        audit.fromCtx(ctx, { action: 'purchasing.payment_updated', source: 'purchasing', entityType: 'pur_payment', entityId: id, details: { fields: Object.keys(d) } });
        return id;
      });
    },
    cancel(ctx, id) {
      need(ctx, 'purchasing_payments.create');
      return inTransaction(db, () => {
        const p = payVisible(ctx, id);
        if (p.status !== 'draft') fail(409, 'NOT_DRAFT', 'السند ليس مسودة');
        db.prepare(`UPDATE pur_payments SET status = 'cancelled', cancelled_by = ?, cancelled_at = ${stamp} WHERE id = ?`).run(ctx.user.id, id);
        return id;
      });
    },
    post(ctx, id, body = {}) {
      need(ctx, 'purchasing_payments.post');
      return C.once(ctx, body.idempotencyKey, 'payment.post', () => {
        const p = payVisible(ctx, id);
        if (p.status === 'posted') fail(409, 'ALREADY_POSTED', 'السند مرحّل من قبل', { number: p.number });
        if (p.status !== 'draft') fail(409, 'NOT_DRAFT', 'السند ليس مسودة');
        const s = C.assertSupplier(ctx, p.supplier_id, p.branch_id);
        const t = treasuryOk(ctx, p.treasury_id, p.branch_id, p.currency_id, p.payment_method_id);
        if (!t.account_id) fail(409, 'TREASURY_ACCOUNT_MISSING', 'الخزينة غير مرتبطة بحساب محاسبي', { treasury: t.code });
        C.preflight(ctx, p.branch_id, p.pay_date);
        const cheque = chequeOk(ctx, p, t);   // [v1.3.0 B6] الشيك لا يخفض البنك الآن ⇒ لا فحص متاح (يُفحص عند الصرف)
        if (cheque && !services.cashBank) fail(409, 'TREASURY_MODULE_REQUIRED', 'السداد بشيك يتطلب وحدة الخزينة والبنوك');
        // المرحلة 8: الصرف يمر بمحرك الخزينة — التحقق من المتاح/السحب على المكشوف (تجاوز بصلاحية وسبب)
        if (services.cashBank && !cheque) services.cashBank.assertAvailable(ctx, t, p.amount, { reason: body.overdraftReason, docLabel: `pur_payment:${id}`, date: p.pay_date });
        if (p.reference) {
          const dup = db.prepare("SELECT number FROM pur_payments WHERE treasury_id = ? AND status = 'posted' AND upper(trim(reference)) = upper(trim(?)) AND id <> ?").get(p.treasury_id, p.reference, id);
          if (dup) fail(409, 'DUPLICATE_PAYMENT_REFERENCE', 'مرجع السند (رقم الشيك/التحويل) مستخدم من قبل على نفس الخزينة', { existing: dup.number });
        }
        const allocs = db.prepare('SELECT invoice_id invoiceId, amount, discount FROM pur_payment_lines WHERE payment_id = ? ORDER BY id').all(id);
        const adv = checkAllocations(p, allocs);
        if (!D.eq(adv, p.advance_amount)) fail(409, 'ALLOCATION_CHANGED', 'تغيرت التخصيصات؛ أعد حفظ السند');
        if (!D.isZero(adv)) { need(ctx, 'purchasing_payments.advance'); if (!p.advance_reason) fail(409, 'ADVANCE_REASON_REQUIRED', 'سبب الدفعة المقدمة إلزامي'); }
        for (const a of allocs) { const inv = I.invoices.row(a.invoiceId); if (p.pay_date < inv.invoice_date) fail(409, 'PAYMENT_BEFORE_INVOICE', 'تاريخ السند قبل تاريخ الفاتورة؛ استخدم دفعة مقدمة ثم سوّها', { invoice: inv.number }); }
        const num = C.issueNumber(ctx, 'pur_payment', p.branch_id, p.pay_date, id, { open: true });
        const PB = C.toBase(p.amount, p.rate);
        const weights = [...allocs.map((a) => a.amount), adv];
        const parts = D.allocate(PB, weights, 'amount', C.base().code);
        const gl = []; const sets = []; let fxTotal = '0';
        const apAcc = C.apAccountOf(s);
        allocs.forEach((a, i) => {
          const inv = I.invoices.row(a.invoiceId);
          const o = I.outstanding(inv);
          const x = D.canonical(D.add(a.amount, a.discount));
          const sInv = shareOf(o.fc, o.base, x);
          const dBase = D.isZero(a.discount) ? '0' : C.toBase(a.discount, p.rate);
          const src = D.canonical(D.add(parts[i], dBase));
          const fx = D.canonical(D.sub(sInv, src));
          gl.push(C.fcLine('ap', inv.ap_account_id || apAcc, inv, x, sInv));
          if (!D.isZero(a.discount)) gl.push(C.fcLine('discount', C.settingAcc('discount_account_id', 'discount'), p, D.canonical(D.neg(a.discount)), D.canonical(D.neg(dBase))));
          fxTotal = D.canonical(D.add(fxTotal, fx));
          sets.push({ inv, a, x, sInv, src, fx });
        });
        const advBase = parts[parts.length - 1];
        if (!D.isZero(adv)) gl.push(C.fcLine('advance', C.advanceAccountOf(s), p, adv, advBase));
        // [v1.3.0 B6] بشيك: سطر الخزينة يصير دائنًا على حساب الموردين للمورد (يقابل مدين سند الصرف الداخلي)
        //   (سطر مقابلة بلا صافي: لا يذوب في سطور الفواتير على الحساب نفسه)
        const raw = cheque ? [C.fcLine('ap', apAcc, p, D.canonical(D.neg(p.amount)), D.canonical(D.neg(PB)))] : [];
        if (!cheque) gl.push(C.fcLine('treasury', t.account_id, p, D.canonical(D.neg(p.amount)), D.canonical(D.neg(PB))));
        gl.push(...fxLines(fxTotal));
        const j = C.postJournal(ctx, { sourceKind: 'payment', sourceId: id, branchId: p.branch_id, date: p.pay_date, description: `سند صرف مورد ${num.number} — ${s.code}${cheque ? ` — شيك ${p.cheque_no}` : ''}`, lines: gl, rawLines: raw });
        let v = null;
        if (cheque) v = issueCheque(ctx, p, s, t, num.number, PB, apAcc, j, body);
        // حركة دفتر الخزينة مرتبطة بقيد المشتريات نفسه (لا قيد خزينة إضافي ⇒ لا ازدواج)
        else if (services.cashBank) services.cashBank.recordExternal(ctx, { treasuryId: t.id, date: p.pay_date, direction: 'out', amountFc: p.amount, amountBase: PB, sourceKind: 'supplier_payment', sourceId: id,
          glSourceType: 'purchasing', glSourceId: j.journalId, glNumber: j.glNumber, reference: p.reference, description: `سند صرف مورد ${num.number} — ${s.code}` });
        db.prepare(`UPDATE pur_payments SET status = 'posted', number = ?, series_id = ?, fiscal_year_id = ?, fiscal_period_id = ?, base_amount = ?, journal_id = ?, voucher_id = ?, posted_by = ?, posted_at = ${stamp} WHERE id = ?`)
          .run(num.number, num.seriesId, num.fiscalYearId, services.fiscal.assertOpen(p.pay_date).id, PB, j.journalId, v ? v.id : null, ctx.user.id, id);
        for (const x of sets) {
          db.prepare(`INSERT INTO pur_settlements (settle_date, branch_id, supplier_id, kind, payment_id, invoice_id, currency_id, amount, discount, invoice_base, source_base, fx_base, journal_id, created_by)
            VALUES (?, ?, ?, 'payment', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(p.pay_date, p.branch_id, s.id, id, x.inv.id, p.currency_id, x.a.amount, x.a.discount, x.sInv, x.src, x.fx, j.journalId, ctx.user.id);
          C.apEntry({ date: p.pay_date, branchId: p.branch_id, supplierId: s.id, ledger: 'ap', docKind: 'payment', docId: id, docNumber: num.number, accountId: x.inv.ap_account_id || apAcc,
            currencyId: p.currency_id, debitFc: x.x, debit: x.sInv, journalId: j.journalId, description: x.inv.number });
        }
        if (!D.isZero(adv)) C.apEntry({ date: p.pay_date, branchId: p.branch_id, supplierId: s.id, ledger: 'advance', docKind: 'advance', docId: id, docNumber: num.number,
          accountId: C.advanceAccountOf(s), currencyId: p.currency_id, debitFc: adv, debit: advBase, journalId: j.journalId, description: p.advance_reason });
        audit.fromCtx(ctx, { action: 'purchasing.payment_posted', source: 'purchasing', entityType: 'pur_payment', entityId: id, details: { number: num.number, supplier: s.code, treasury: t.code,
          amount: p.amount, currency: C.cur(p.currency_id).code, rate: p.rate, base: PB, advance: adv, fx: fxTotal, glNumber: j.glNumber, invoices: sets.map((x) => ({ invoice: x.inv.number, amount: x.a.amount, discount: x.a.discount })),
          ...(v ? { cheque: p.cheque_no, chequeDue: p.cheque_due_date, voucher: v.number, voucherGlNumber: v.glNumber } : {}) } });
        return { id, number: num.number, glNumber: j.glNumber, baseAmount: PB, advance: adv, fx: fxTotal, ...(v ? { voucherId: v.id, voucherNumber: v.number } : {}) };
      });
    },
    reverse(ctx, id, body = {}) {
      need(ctx, 'purchasing_payments.reverse');
      const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).str('date', { pattern: C.DATE_RE }).done();
      return C.once(ctx, body.idempotencyKey, 'payment.reverse', () => {
        const p = payVisible(ctx, id);
        if (p.status !== 'posted') fail(409, 'NOT_POSTED', 'السند غير مرحّل');
        if (db.prepare("SELECT 1 FROM pur_settlements WHERE payment_id = ? AND kind = 'advance' AND reversed = 0").get(id)) fail(409, 'ADVANCE_APPLIED', 'الدفعة المقدمة مطبقة على فواتير؛ ألغِ التطبيق أولًا');
        const rf = db.prepare("SELECT f.number FROM pur_refund_lines l JOIN pur_refunds f ON f.id = l.refund_id WHERE l.payment_id = ? AND f.status = 'posted' LIMIT 1").get(id);
        if (rf) fail(409, 'SOURCE_HAS_REFUNDS', 'استُرد من هذه الدفعة المقدمة مبلغ نقدًا؛ اعكس مستند الاسترداد أولًا', { refund: rf.number });   // [v1.3.0 A1]
        const ch = p.voucher_id ? db.prepare('SELECT * FROM trs_cheques WHERE voucher_id = ?').get(p.voucher_id) : null;
        if (ch && ch.status === 'cleared') fail(409, 'CHEQUE_CLEARED', 'شيك السداد صُرف من البنك؛ لا يُعكس السند — صحّح بمستند جديد (إشعار مدين/استرداد)', { cheque: ch.cheque_no, date: ch.status_date });
        if (ch && !['issued', 'delivered', 'presented'].includes(ch.status)) fail(409, 'CHEQUE_IN_PROCESS', 'حالة الشيك لا تسمح بالعكس', { cheque: ch.cheque_no, status: ch.status });
        const date = d.date || (C.today() > p.pay_date ? C.today() : p.pay_date);
        if (date < p.pay_date) fail(409, 'REVERSAL_DATE', 'تاريخ العكس لا يسبق تاريخ السند');
        C.preflight(ctx, p.branch_id, date);
        if (services.cashBank && !p.voucher_id) services.cashBank.assertUnmatched('supplier_payment', id);
        const j = C.reverseJournal(ctx, p.journal_id, { date, description: `عكس سند صرف ${p.number}` });
        if (p.voucher_id) {
          // [v1.3.0 B6] عكس سند الصرف الداخلي (الشيك «ملغى» بحدث موثق) ثم حركات الدفتر مرآةً كلٌّ بقيد عكسه (خزينة/مشتريات)
          services.cashBank.vouchers.reverse(ctx, 'payment', p.voucher_id, { reason: d.reason, date, ...(body.periodReason ? { periodReason: body.periodReason } : {}) }, { internal: true });
          const v = db.prepare('SELECT reversal_journal_id FROM trs_vouchers WHERE id = ?').get(p.voucher_id);
          for (const e of db.prepare("SELECT * FROM pur_ap_entries WHERE doc_kind IN ('payment', 'advance') AND doc_id = ? ORDER BY id").all(id)) {
            C.apEntry({ date, branchId: e.branch_id, supplierId: e.supplier_id, ledger: e.ledger, docKind: 'reversal', docId: id, docNumber: p.number, accountId: e.account_id, currencyId: e.currency_id,
              debitFc: e.credit_fc, creditFc: e.debit_fc, debit: e.credit, credit: e.debit, glSource: e.gl_source, journalId: e.gl_source === 'treasury' ? v.reversal_journal_id : j.journalId,
              description: `عكس ${e.doc_number}` });
          }
        } else if (services.cashBank) services.cashBank.reverseMoves('supplier_payment', id, { date, glSourceType: 'purchasing', glSourceId: j.journalId, glNumber: j.glNumber, description: `عكس سند صرف ${p.number}` });
        db.prepare(`UPDATE pur_settlements SET reversed = 1, reversal_reason = ?, reversal_journal_id = ?, reversed_by = ?, reversed_at = ${stamp} WHERE payment_id = ? AND kind = 'payment' AND reversed = 0`)
          .run(d.reason, j.journalId, ctx.user.id, id);
        if (!p.voucher_id) {
          C.reverseApEntries('payment', id, { date, journalId: j.journalId, number: p.number });
          C.reverseApEntries('advance', id, { date, journalId: j.journalId, number: p.number });
        }
        db.prepare(`UPDATE pur_payments SET status = 'reversed', reversal_reason = ?, reversal_journal_id = ?, reversed_by = ?, reversed_at = ${stamp} WHERE id = ?`).run(d.reason, j.journalId, ctx.user.id, id);
        audit.fromCtx(ctx, { action: 'purchasing.payment_reversed', source: 'purchasing', entityType: 'pur_payment', entityId: id, details: { number: p.number, reason: d.reason, date, glNumber: j.glNumber } });
        return { id, number: p.number, glNumber: j.glNumber };
      });
    },
    get(ctx, id) {
      const p = payVisible(ctx, id);
      const s = C.supplierRow(p.supplier_id);
      const t = db.prepare('SELECT id, code, name_ar nameAr, name_en nameEn, kind, account_id accountId FROM treasuries WHERE id = ?').get(p.treasury_id);
      const adv = advanceRemaining(p);
      return { id: p.id, number: p.number, status: p.status, branchId: p.branch_id, supplierId: s.id, supplier: { id: s.id, code: s.code, nameAr: s.name_ar, nameEn: s.name_en }, treasury: t,
        treasuryId: p.treasury_id, paymentMethodId: p.payment_method_id, payDate: p.pay_date, currencyId: p.currency_id, currency: C.cur(p.currency_id).code, rate: p.rate, rateSource: p.rate_source,
        amount: p.amount, advanceAmount: p.advance_amount, advanceReason: p.advance_reason, advanceRemaining: p.status === 'posted' ? adv.fc : null, baseAmount: p.base_amount, baseCurrency: C.base().code,
        reference: p.reference, notes: p.notes, chequeNo: p.cheque_no, chequeBank: p.cheque_bank, chequeDueDate: p.cheque_due_date, ...chequeInfo(p), glNumber: C.journalNumber(p.journal_id), reversalGlNumber: C.journalNumber(p.reversal_journal_id), gl: C.glOf(p.journal_id),
        reversalReason: p.reversal_reason, postedBy: userName(p.posted_by), postedAt: p.posted_at,
        allocations: db.prepare('SELECT l.*, i.number, i.supplier_invoice_no, i.total, i.due_date FROM pur_payment_lines l JOIN pur_invoices i ON i.id = l.invoice_id WHERE l.payment_id = ? ORDER BY l.id').all(id)
          .map((l) => ({ invoiceId: l.invoice_id, number: l.number, supplierInvoiceNo: l.supplier_invoice_no, invoiceTotal: l.total, dueDate: l.due_date, amount: l.amount, discount: l.discount })),
        settlements: db.prepare('SELECT st.*, i.number invoice_number FROM pur_settlements st JOIN pur_invoices i ON i.id = st.invoice_id WHERE st.payment_id = ? ORDER BY st.id').all(id)
          .map((x) => ({ id: x.id, number: x.number, kind: x.kind, date: x.settle_date, invoiceId: x.invoice_id, invoiceNumber: x.invoice_number, amount: x.amount, discount: x.discount, fx: x.fx_base, reversed: x.reversed === 1 })) };
    },
    list(ctx, q = {}) {
      const w = []; const p = [];
      const bf = ctx.access.sqlFilter('p.branch_id', q.branchId); w.push(bf.sql); p.push(...bf.params);
      const sf = C.supplierSql(ctx, 'p.supplier_id'); w.push(sf.sql); p.push(...sf.params);
      if (q.status) { w.push('p.status = ?'); p.push(String(q.status)); }
      if (/^\d+$/.test(q.supplierId || '')) { w.push('p.supplier_id = ?'); p.push(Number(q.supplierId)); }
      if (/^\d+$/.test(q.treasuryId || '')) { w.push('p.treasury_id = ?'); p.push(Number(q.treasuryId)); }
      if (C.DATE_RE.test(q.from || '')) { w.push('p.pay_date >= ?'); p.push(q.from); }
      if (C.DATE_RE.test(q.to || '')) { w.push('p.pay_date <= ?'); p.push(q.to); }
      if (q.q) { w.push("(p.number LIKE ? ESCAPE '\\' OR p.reference LIKE ? ESCAPE '\\' OR s.code LIKE ? ESCAPE '\\')"); const x = '%' + String(q.q).slice(0, 60).replace(/[\\%_]/g, '\\$&') + '%'; p.push(x, x, x); }
      const limit = Math.min(Number.parseInt(q.limit, 10) || 100, 500); const offset = Math.max(Number.parseInt(q.offset, 10) || 0, 0);
      const total = db.prepare(`SELECT count(*) c FROM pur_payments p JOIN pur_suppliers s ON s.id = p.supplier_id WHERE ${w.join(' AND ')}`).get(...p).c;
      const rows = db.prepare(`SELECT p.*, s.code supplier_code, s.name_ar, s.name_en, t.code treasury_code, c.code currency_code FROM pur_payments p JOIN pur_suppliers s ON s.id = p.supplier_id
        JOIN treasuries t ON t.id = p.treasury_id JOIN currencies c ON c.id = p.currency_id WHERE ${w.join(' AND ')} ORDER BY p.pay_date DESC, p.id DESC LIMIT ? OFFSET ?`).all(...p, limit, offset);
      return { total, limit, offset, items: rows.map((x) => ({ id: x.id, number: x.number, status: x.status, payDate: x.pay_date, supplierCode: x.supplier_code, supplierNameAr: x.name_ar,
        supplierNameEn: x.name_en, treasuryCode: x.treasury_code, currency: x.currency_code, amount: x.amount, advanceAmount: x.advance_amount, reference: x.reference,
        chequeNo: x.cheque_no, chequeDueDate: x.cheque_due_date })) };
    },
  };

  // ── التسويات اللاحقة ──
  function advanceRemaining(p) {
    const base0 = db.prepare("SELECT dec_sum(debit) d FROM pur_ap_entries WHERE doc_kind = 'advance' AND doc_id = ? AND ledger = 'advance'").get(p.id).d || '0';
    const u = db.prepare("SELECT dec_sum(amount) a, dec_sum(source_base) b FROM pur_settlements WHERE payment_id = ? AND kind = 'advance' AND reversed = 0").get(p.id);
    // [v1.3.0 A1] والمسترد نقدًا من الدفعة المقدمة
    const r = db.prepare("SELECT dec_sum(l.amount) a, dec_sum(l.source_base) b FROM pur_refund_lines l JOIN pur_refunds f ON f.id = l.refund_id WHERE l.payment_id = ? AND f.status = 'posted'").get(p.id);
    return { fc: D.canonical(D.sub(D.sub(p.advance_amount, u.a || '0'), r.a || '0')), base: D.canonical(D.sub(D.sub(base0, u.b || '0'), r.b || '0')) };
  }
  function settleCommon(ctx, invoiceId, amount, onDate, sourceDate) {
    const inv = I.invoices.row(invoiceId);
    if (!inv || inv.status !== 'posted' || !['invoice', 'debit_note'].includes(inv.kind)) throw bad('invoiceId', 'NOT_A_POSTED_INVOICE');
    if (!ctx.access.branchAllowed(inv.branch_id)) throw bad('invoiceId', 'NOT_FOUND');
    const o = I.outstanding(inv);
    if (D.gt(amount, o.fc)) fail(409, 'OVERPAYMENT', 'المبلغ يتجاوز المستحق على الفاتورة', { invoice: inv.number, outstanding: o.fc });
    const date = onDate || [C.today(), inv.invoice_date, sourceDate].sort().pop();
    if (date < inv.invoice_date || date < sourceDate) fail(409, 'SETTLEMENT_DATE', 'تاريخ التسوية قبل تاريخ أحد المستندين');
    return { inv, o, date };
  }
  /** تطبيق دفعة مقدمة على فاتورة: مدين الموردين بنصيب الفاتورة، دائن الدفعات المقدمة بنصيب السند، والفرق فرق صرف. */
  function applyAdvance(ctx, paymentId, body = {}) {
    need(ctx, 'purchasing_payments.post');
    const d = validator(body).id('invoiceId', { required: true }).str('date', { pattern: C.DATE_RE }).done();
    const amount = C.dec(body.amount, 'amount', 'amount', { positive: true });
    return C.once(ctx, body.idempotencyKey, 'settlement.advance', () => {
      const p = payVisible(ctx, paymentId);
      if (p.status !== 'posted') fail(409, 'NOT_POSTED', 'السند غير مرحّل');
      const rem = advanceRemaining(p);
      if (D.gt(amount, rem.fc)) fail(409, 'ADVANCE_EXCEEDED', 'المبلغ أكبر من المتبقي من الدفعة المقدمة', { remaining: rem.fc });
      const { inv, o, date } = settleCommon(ctx, d.invoiceId, amount, d.date, p.pay_date);
      if (inv.supplier_id !== p.supplier_id || inv.currency_id !== p.currency_id) fail(409, 'ALLOCATION_INVALID', 'الفاتورة لمورد/عملة أخرى');
      C.preflight(ctx, p.branch_id, date);
      const s = C.supplierRow(p.supplier_id);
      const sInv = shareOf(o.fc, o.base, amount); const src = shareOf(rem.fc, rem.base, amount); const fx = D.canonical(D.sub(sInv, src));
      const num = C.issueNumber(ctx, 'pur_settlement', p.branch_id, date, paymentId, { open: true });
      const j = C.postJournal(ctx, { sourceKind: 'settlement', sourceId: paymentId, branchId: p.branch_id, date, description: `تسوية دفعة مقدمة ${p.number} مع ${inv.number}`,
        lines: [C.fcLine('ap', inv.ap_account_id, inv, amount, sInv), C.fcLine('advance', C.advanceAccountOf(s), p, D.canonical(D.neg(amount)), D.canonical(D.neg(src))), ...fxLines(fx)] });
      const sid = Number(db.prepare(`INSERT INTO pur_settlements (number, settle_date, branch_id, supplier_id, kind, payment_id, invoice_id, currency_id, amount, invoice_base, source_base, fx_base, journal_id, created_by)
        VALUES (?, ?, ?, ?, 'advance', ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(num.number, date, p.branch_id, s.id, paymentId, inv.id, p.currency_id, amount, sInv, src, fx, j.journalId, ctx.user.id).lastInsertRowid);
      C.apEntry({ date, branchId: p.branch_id, supplierId: s.id, ledger: 'ap', docKind: 'settlement', docId: sid, docNumber: num.number, accountId: inv.ap_account_id, currencyId: p.currency_id, debitFc: amount, debit: sInv, journalId: j.journalId, description: inv.number });
      C.apEntry({ date, branchId: p.branch_id, supplierId: s.id, ledger: 'advance', docKind: 'settlement', docId: sid, docNumber: num.number, accountId: C.advanceAccountOf(s), currencyId: p.currency_id, creditFc: amount, credit: src, journalId: j.journalId, description: p.number });
      audit.fromCtx(ctx, { action: 'purchasing.advance_applied', source: 'purchasing', entityType: 'pur_settlement', entityId: sid, details: { number: num.number, payment: p.number, invoice: inv.number, amount, fx, glNumber: j.glNumber } });
      return { id: sid, number: num.number, glNumber: j.glNumber, fx };
    });
  }
  /** تطبيق إشعار دائن على فاتورة: لا قيد إلا لفرق الصرف (نصيب الفاتورة − نصيب الإشعار بالعملة الأساسية). */
  function applyCredit(ctx, creditId, body = {}) {
    need(ctx, 'purchasing_invoices.post');
    const d = validator(body).id('invoiceId', { required: true }).str('date', { pattern: C.DATE_RE }).done();
    const amount = C.dec(body.amount, 'amount', 'amount', { positive: true });
    return C.once(ctx, body.idempotencyKey, 'settlement.credit', () => {
      const cn = I.invoices.visible(ctx, creditId);
      if (cn.kind !== 'credit_note' || cn.status !== 'posted') fail(409, 'NOT_A_POSTED_CREDIT_NOTE', 'المصدر ليس إشعارًا دائنًا مرحّلًا');
      const rem = I.outstanding(cn);
      if (D.gt(amount, rem.fc)) fail(409, 'CREDIT_EXCEEDED', 'المبلغ أكبر من المتبقي من الإشعار الدائن', { remaining: rem.fc });
      const { inv, o, date } = settleCommon(ctx, d.invoiceId, amount, d.date, cn.invoice_date);
      if (inv.supplier_id !== cn.supplier_id || inv.currency_id !== cn.currency_id) fail(409, 'ALLOCATION_INVALID', 'الفاتورة لمورد/عملة أخرى');
      C.preflight(ctx, cn.branch_id, date);
      const sInv = shareOf(o.fc, o.base, amount); const src = shareOf(rem.fc, rem.base, amount); const fx = D.canonical(D.sub(sInv, src));
      const num = C.issueNumber(ctx, 'pur_settlement', cn.branch_id, date, creditId, { open: true });
      let j = null;
      if (!D.isZero(fx)) j = C.postJournal(ctx, { sourceKind: 'settlement', sourceId: creditId, branchId: cn.branch_id, date, description: `فرق صرف تسوية ${cn.number} مع ${inv.number}`,
        lines: [C.baseLine('ap', inv.ap_account_id, fx), ...fxLines(fx)] });
      const sid = Number(db.prepare(`INSERT INTO pur_settlements (number, settle_date, branch_id, supplier_id, kind, credit_id, invoice_id, currency_id, amount, invoice_base, source_base, fx_base, journal_id, created_by)
        VALUES (?, ?, ?, ?, 'credit', ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(num.number, date, cn.branch_id, cn.supplier_id, creditId, inv.id, cn.currency_id, amount, sInv, src, fx, j ? j.journalId : null, ctx.user.id).lastInsertRowid);
      if (j) C.apEntry({ date, branchId: cn.branch_id, supplierId: cn.supplier_id, ledger: 'ap', docKind: 'fx', docId: sid, docNumber: num.number, accountId: inv.ap_account_id, currencyId: C.base().id,
        ...(D.gt(fx, '0') ? { debit: fx } : { credit: D.canonical(D.neg(fx)) }), journalId: j.journalId, description: `${cn.number} → ${inv.number}` });
      audit.fromCtx(ctx, { action: 'purchasing.credit_applied', source: 'purchasing', entityType: 'pur_settlement', entityId: sid, details: { number: num.number, credit: cn.number, invoice: inv.number, amount, fx, glNumber: j ? j.glNumber : null } });
      return { id: sid, number: num.number, glNumber: j ? j.glNumber : null, fx };
    });
  }
  /** إلغاء تسوية لاحقة (دفعة مقدمة/إشعار دائن) بعكس موثق؛ تسويات السند نفسه تُلغى بعكس السند. */
  function unapply(ctx, settlementId, body = {}) {
    need(ctx, 'purchasing_payments.reverse');
    const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).str('date', { pattern: C.DATE_RE }).done();
    return C.once(ctx, body.idempotencyKey, 'settlement.reverse', () => {
      const x = db.prepare('SELECT * FROM pur_settlements WHERE id = ?').get(settlementId);
      if (!x || !ctx.access.branchAllowed(x.branch_id)) fail(404, 'NOT_FOUND', 'غير موجود');
      if (x.reversed === 1) fail(409, 'ALREADY_REVERSED', 'التسوية ملغاة من قبل');
      if (x.kind === 'payment') fail(409, 'REVERSE_THE_PAYMENT', 'تسوية السند تُلغى بعكس السند نفسه');
      const date = d.date || (C.today() > x.settle_date ? C.today() : x.settle_date);
      C.preflight(ctx, x.branch_id, date);
      const j = x.journal_id ? C.reverseJournal(ctx, x.journal_id, { date, description: `إلغاء تسوية ${x.number}` }) : null;
      C.reverseApEntries('settlement', x.id, { date, journalId: j ? j.journalId : null, number: x.number });
      C.reverseApEntries('fx', x.id, { date, journalId: j ? j.journalId : null, number: x.number });
      db.prepare(`UPDATE pur_settlements SET reversed = 1, reversal_reason = ?, reversal_journal_id = ?, reversed_by = ?, reversed_at = ${stamp} WHERE id = ?`).run(d.reason, j ? j.journalId : null, ctx.user.id, x.id);
      audit.fromCtx(ctx, { action: 'purchasing.settlement_reversed', source: 'purchasing', entityType: 'pur_settlement', entityId: x.id, details: { number: x.number, reason: d.reason, date } });
      return { id: x.id, number: x.number };
    });
  }

  return { payments, applyAdvance, applyCredit, unapply, advanceRemaining, chequeHooks };
}

module.exports = { createPayments };
