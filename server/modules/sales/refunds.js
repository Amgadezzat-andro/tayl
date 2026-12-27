'use strict';
const { validator } = require('../../core/validate');

/**
 * [v1.3.0 A1] رد الرصيد الدائن للعميل نقدًا (بعد مرتجع نقدي، أو دفعة زائدة، أو إشعار دائن غير مطبق).
 *
 * نفس نمط تحصيلات العملاء — لا قيد ولا حركة خزينة موازية:
 *   - مصادر الرد: سندات تحصيل غير مخصصة، إشعارات دائنة، مردودات — المتبقي منها (sourceRemaining) بعد التخصيصات والردود السابقة.
 *   - سند صرف **داخلي** في الخزينة (مدين حساب العملاء، دائن الخزينة أو الشيكات الصادرة) بسعر يوم الرد: كل حراس الخزينة (الرصيد بالتاريخ،
 *     التسوية البنكية المعتمدة، الشيكات، السحب على المكشوف) والحارس على حساب العملاء يسمح لأن الاستدعاء داخلي.
 *   - حركة في دفتر العميل (refund، مصدرها قيد الخزينة) بالمبلغ الأصلي والأساسي للسند.
 *   - فرق الصرف بين أساسي السند وأساسي المصدر الأصلي (المسجَّل دائنًا) بقيد مبيعات (settlement) وحركة refund (أصلي 0) — كتسوية التحصيل.
 *   - العكس: عكس السند الداخلي + عكس قيد الفرق + حركات عكس في الدفتر، والمصدر يعود متاحًا. لا عكس لمصدر عليه رد قائم (unapplySource).
 * رقم المستند = رقم سند الخزينة (كتحصيلات العملاء).
 */
function createRefunds(services, C, RC) {
  const { db, decimal: D, audit } = services;
  const fail = C.fail;
  const bad = (n, c) => C.field(n, c);
  const V = () => services.cashBank.vouchers;
  const row = (id) => db.prepare('SELECT * FROM sal_refunds WHERE id = ?').get(id);
  const linesOf = (id) => db.prepare('SELECT * FROM sal_refund_lines WHERE refund_id = ? ORDER BY id').all(id);
  const KIND = { receiptId: ['receipt_id', 'receipt', 'receipt'], creditId: ['credit_id', 'credit', 'credit_note'], returnId: ['return_id', 'return', 'return'] };

  function visible(ctx, id) {
    const r = row(id);
    if (!r || !ctx.access.branchAllowed(r.branch_id) || !C.customerVisible(ctx, C.customerRow(r.customer_id))) fail(404, 'NOT_FOUND', 'غير موجود');
    return r;
  }
  /** مصدر سطر: { key, id, col, src, remaining, account } بعد التحقق من العميل والعملة والحالة. */
  function source(l, customerId, currencyId, i) {
    const key = Object.keys(KIND).find((k) => l[k] != null);
    if (!key || Object.keys(KIND).filter((k) => l[k] != null).length !== 1) throw bad(`lines.${i}.source`, 'REQUIRED');
    const [col, srcKind, entryKind] = KIND[key];
    const id = Number(l[key]);
    const tbl = { receipt: 'sal_receipts', credit: 'sal_invoices', return: 'sal_returns' }[srcKind];
    const s0 = db.prepare(`SELECT * FROM ${tbl} WHERE id = ?`).get(id);
    if (!s0 || s0.status !== 'posted' || s0.customer_id !== customerId || (srcKind === 'credit' && s0.kind !== 'credit_note')) throw bad(`lines.${i}.${key}`, 'NOT_A_CREDIT_OF_CUSTOMER');
    if (s0.currency_id !== currencyId) throw bad(`lines.${i}.${key}`, 'CURRENCY_MISMATCH');
    const src = RC.srcOf[srcKind](id);
    const remaining = RC.sourceRemaining({ [key]: id });
    const acc = db.prepare('SELECT account_id FROM sal_ar_entries WHERE doc_kind = ? AND doc_id = ? ORDER BY id LIMIT 1').get(entryKind, id);
    if (!acc) fail(409, 'SOURCE_WITHOUT_ACCOUNT_ENTRY', 'المصدر بلا حركة في دفتر العميل', { source: s0.number });
    return { key, id, col, src, remaining, account: acc.account_id, number: s0.number };
  }
  function parse(body, partial) {
    const d = validator(body, { partial }).id('customerId', { required: !partial }).id('treasuryId', { required: !partial }).str('refundDate', { required: !partial, pattern: C.DATE_RE })
      .oneOf('method', RC.METHODS, { required: !partial }).id('paymentMethodId').str('reference', { max: 60 }).str('chequeNo', { max: 40 }).str('chequeBank', { max: 120 })
      .str('chequeDueDate', { pattern: C.DATE_RE }).str('reason', { required: !partial, min: 3, max: 500, multiline: true }).str('overrideReason', { min: 3, max: 500, multiline: true })
      .str('notes', { max: 1000, multiline: true }).done();
    if (!partial || body.lines !== undefined) {
      if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 200) throw bad('lines', 'REQUIRED');
      d.lines = body.lines.map((l, i) => ({ receiptId: l.receiptId ?? null, creditId: l.creditId ?? null, returnId: l.returnId ?? null, amount: C.dec(l.amount, 'amount', `lines.${i}.amount`, { positive: true }) }));
    }
    return d;
  }
  /** التحقق المشترك (الحفظ والترحيل): العميل والخزينة والمصادر والمتبقي والحساب الواحد. */
  function check(ctx, r, lines) {
    const c = C.assertCustomer(ctx, r.customer_id, r.branch_id);
    const t = RC.treasuryOf(ctx, r.treasury_id);
    if (t.branch_id !== r.branch_id) throw bad('treasuryId', 'OTHER_BRANCH');
    if (r.method === 'cheque' && t.kind !== 'bank') throw bad('method', 'CHEQUE_REQUIRES_BANK');
    const seen = new Set();
    const srcs = lines.map((l, i) => {
      const s = source(l, c.id, t.currency_id, i);
      const k = `${s.key}:${s.id}`; if (seen.has(k)) throw bad(`lines.${i}`, 'DUPLICATE'); seen.add(k);
      if (D.gt(l.amount, s.remaining)) fail(409, 'REFUND_EXCEEDS_CREDIT', 'المبلغ يتجاوز الرصيد الدائن المتاح للرد من هذا المصدر', { source: s.number, available: s.remaining, requested: l.amount });
      return { ...s, amount: l.amount };
    });
    if (new Set(srcs.map((s) => s.account)).size > 1) fail(409, 'MIXED_AR_ACCOUNTS', 'مصادر الرد على أكثر من حساب عملاء؛ أصدر ردًا لكل حساب');
    return { c, t, srcs, amount: D.canonical(D.sum(srcs.map((s) => s.amount))) };
  }
  function save(ctx, id, body) {
    const partial = id != null;
    const d = parse(body, partial);
    return C.once(ctx, body.idempotencyKey, partial ? 'refund.update' : 'refund.create', () => {
      const cur = partial ? visible(ctx, id) : null;
      if (cur && cur.status !== 'draft') fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
      const t = db.prepare('SELECT * FROM treasuries WHERE id = ?').get(d.treasuryId ?? cur.treasury_id);
      if (!t) throw bad('treasuryId', 'NOT_FOUND');
      const n = { customer_id: d.customerId ?? cur.customer_id, treasury_id: t.id, branch_id: t.branch_id, refund_date: d.refundDate ?? cur.refund_date, method: d.method ?? cur.method,
        currency_id: t.currency_id, payment_method_id: 'paymentMethodId' in d ? d.paymentMethodId ?? null : cur ? cur.payment_method_id : null };
      for (const k of ['reference', 'chequeNo', 'chequeBank', 'chequeDueDate', 'reason', 'overrideReason', 'notes']) {
        const col = k.replace(/[A-Z]/g, (m) => '_' + m.toLowerCase()); n[col] = k in d ? d[k] ?? null : cur ? cur[col] : null;
      }
      const lines = d.lines || linesOf(id).map((l) => ({ receiptId: l.receipt_id, creditId: l.credit_id, returnId: l.return_id, amount: l.amount }));
      const k = check(ctx, n, lines);
      if (n.method === 'cheque' && !n.cheque_no) throw bad('chequeNo', 'REQUIRED');
      let rid = id;
      if (!partial) {
        rid = Number(db.prepare(`INSERT INTO sal_refunds (branch_id, customer_id, treasury_id, refund_date, method, payment_method_id, currency_id, amount, reference, cheque_no, cheque_bank, cheque_due_date,
          reason, override_reason, notes, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(n.branch_id, n.customer_id, n.treasury_id, n.refund_date, n.method, n.payment_method_id,
          n.currency_id, k.amount, n.reference, n.cheque_no, n.cheque_bank, n.cheque_due_date, n.reason, n.override_reason, n.notes, ctx.user.id).lastInsertRowid);
      } else {
        db.prepare(`UPDATE sal_refunds SET branch_id = ?, customer_id = ?, treasury_id = ?, refund_date = ?, method = ?, payment_method_id = ?, currency_id = ?, amount = ?, reference = ?, cheque_no = ?,
          cheque_bank = ?, cheque_due_date = ?, reason = ?, override_reason = ?, notes = ?, updated_at = ${C.stamp} WHERE id = ?`).run(n.branch_id, n.customer_id, n.treasury_id, n.refund_date, n.method,
          n.payment_method_id, n.currency_id, k.amount, n.reference, n.cheque_no, n.cheque_bank, n.cheque_due_date, n.reason, n.override_reason, n.notes, id);
        db.prepare('DELETE FROM sal_refund_lines WHERE refund_id = ?').run(id);
      }
      const ins = db.prepare('INSERT INTO sal_refund_lines (refund_id, receipt_id, credit_id, return_id, amount) VALUES (?, ?, ?, ?, ?)');
      for (const s of k.srcs) ins.run(rid, s.key === 'receiptId' ? s.id : null, s.key === 'creditId' ? s.id : null, s.key === 'returnId' ? s.id : null, s.amount);
      audit.fromCtx(ctx, { action: partial ? 'sales.refund_updated' : 'sales.refund_created', source: 'sales', entityType: 'sal_refund', entityId: rid, details: { customer: k.c.code, amount: k.amount } });
      return rid;
    });
  }
  function post(ctx, id, body = {}) {
    C.need(ctx, 'customer_refunds.post');
    return C.once(ctx, body.idempotencyKey, 'refund.post', () => {
      const r = visible(ctx, id);
      if (r.status === 'posted') fail(409, 'ALREADY_POSTED', 'المستند مرحّل من قبل', { number: r.number });
      if (r.status !== 'draft') fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
      const lines = linesOf(id).map((l) => ({ id: l.id, receiptId: l.receipt_id, creditId: l.credit_id, returnId: l.return_id, amount: l.amount }));
      const k = check(ctx, r, lines);
      if (!D.eq(k.amount, r.amount)) fail(409, 'ALLOCATION_CHANGED', 'تغيرت السطور؛ أعد حفظ المستند');
      const arAcc = k.srcs[0].account;
      const b = C.base().code;
      // نصيب كل سطر من أساسي مصدره الأصلي (الأخير من المصدر يأخذ المتبقي بالضبط) — نفس قاعدة التسوية
      const bases = k.srcs.map((s) => {
        const baseRem = RC.sourceBaseRemaining(s.src, s.src.total, s.src.baseTotal, s.col, s.id);
        return D.eq(s.amount, s.remaining) ? baseRem : C.amt(D.div(D.mul(s.src.baseTotal, s.amount), s.src.total), b);
      });
      const sourceBase = D.canonical(D.sum(bases));
      // سند الصرف الداخلي في الخزينة (القيد والدفتر والشيك هناك)
      const purpose = `رد مبلغ للعميل ${k.c.code} — ${k.c.name_ar}`.slice(0, 300);
      const vbody = { treasuryId: r.treasury_id, voucherDate: r.refund_date, partyType: 'customer', partyName: `${k.c.code} — ${k.c.name_ar}`.slice(0, 200), counterAccountId: arAcc, purpose,
        method: r.method, amount: r.amount, ...(r.payment_method_id ? { paymentMethodId: r.payment_method_id } : {}), ...(r.reference ? { reference: r.reference } : {}),
        ...(r.cheque_no ? { chequeNo: r.cheque_no } : {}), ...(r.cheque_due_date ? { chequeDueDate: r.cheque_due_date } : {}),
        ...(r.override_reason ? { overrideReason: r.override_reason } : {}), ...(body.rate ? { rate: body.rate, rateReason: body.rateReason } : {}) };
      const res = C.viaTreasury(() => {
        const vid = V().create(ctx, 'payment', vbody, { internal: true });
        const p = V().post(ctx, 'payment', vid, { periodReason: r.override_reason || body.periodReason, overrideReason: body.overdraftReason || r.override_reason }, { internal: true });
        return { vid, ...p };
      });
      const v = db.prepare('SELECT * FROM trs_vouchers WHERE id = ?').get(res.vid);
      C.arEntry({ date: r.refund_date, branchId: r.branch_id, customerId: r.customer_id, docKind: 'refund', docId: id, docNumber: v.number, accountId: arAcc, currencyId: r.currency_id,
        debitFc: r.amount, debit: v.base_amount, glSource: 'treasury', journalId: v.journal_id, description: r.reason.slice(0, 300) });
      // فرق الصرف: السند خفّض الحساب بأساسي اليوم والمصدر سُجّل بأساسيه الأصلي
      const fx = D.canonical(D.sub(v.base_amount, sourceBase));
      let fxj = null;
      if (!D.isZero(fx)) {
        const loss = D.gt(fx, '0'); const a = D.canonical(D.abs(fx));
        const jl = loss ? [C.J.baseLine('fx', C.settingAcc('fx_loss_account_id', 'fx_loss'), a), C.J.baseLine('ar', arAcc, D.canonical(D.neg(a)))]
          : [C.J.baseLine('ar', arAcc, a), C.J.baseLine('fx', C.settingAcc('fx_gain_account_id', 'fx_gain'), D.canonical(D.neg(a)))];
        fxj = C.J.postJournal(ctx, { sourceKind: 'settlement', sourceId: id, branchId: r.branch_id, date: r.refund_date, description: `فرق صرف رد ${v.number} — ${k.c.code}`, lines: jl });
        C.arEntry({ date: r.refund_date, branchId: r.branch_id, customerId: r.customer_id, docKind: 'refund', docId: id, docNumber: v.number, accountId: arAcc, currencyId: r.currency_id,
          ...(loss ? { credit: a } : { debit: a }), glSource: 'sales', journalId: fxj.journalId, description: `فرق صرف ${v.number}` });
      }
      const ul = db.prepare('UPDATE sal_refund_lines SET source_base = ? WHERE id = ?');
      lines.forEach((l, i) => ul.run(bases[i], l.id));
      db.prepare(`UPDATE sal_refunds SET status = 'posted', number = ?, voucher_id = ?, base_amount = ?, source_base = ?, rate = ?, ar_account_id = ?, fx_journal_id = ?, posted_by = ?, posted_at = ${C.stamp} WHERE id = ?`)
        .run(v.number, v.id, v.base_amount, sourceBase, v.rate, arAcc, fxj ? fxj.journalId : null, ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'sales.refund_posted', source: 'sales', entityType: 'sal_refund', entityId: id, details: { number: v.number, customer: k.c.code, amount: r.amount,
        base: v.base_amount, sourceBase, fx, treasury: k.t.code, method: r.method, glNumber: res.glNumber, sources: k.srcs.map((s) => ({ source: s.number, amount: s.amount })) } });
      return { id, number: v.number, glNumber: res.glNumber, baseAmount: v.base_amount, fx, voucherId: v.id };
    });
  }
  function reverse(ctx, id, body = {}) {
    C.need(ctx, 'customer_refunds.reverse');
    const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).str('date', { pattern: C.DATE_RE }).str('overrideReason', { min: 3, max: 500 }).done();
    return C.once(ctx, body.idempotencyKey, 'refund.reverse', () => {
      const r = visible(ctx, id);
      if (r.status !== 'posted') fail(409, 'NOT_POSTED', 'المستند غير مرحّل');
      const date = d.date || (C.today() > r.refund_date ? C.today() : r.refund_date);
      if (date < r.refund_date) fail(409, 'REVERSAL_DATE', 'تاريخ العكس لا يسبق تاريخ المستند');
      C.viaTreasury(() => V().reverse(ctx, 'payment', r.voucher_id, { reason: d.reason, date, ...(d.overrideReason ? { overrideReason: d.overrideReason } : {}) }, { internal: true }));
      const v = db.prepare('SELECT * FROM trs_vouchers WHERE id = ?').get(r.voucher_id);
      const fxr = r.fx_journal_id ? C.J.reverseJournal(ctx, r.fx_journal_id, { date, description: `عكس فرق صرف ${r.number}` }) : null;
      // مرآة كل حركة رد في الدفتر بقيد عكسها (السند أو الفرق)
      for (const e of db.prepare("SELECT * FROM sal_ar_entries WHERE doc_kind = 'refund' AND doc_id = ? ORDER BY id").all(id)) {
        C.arEntry({ date, branchId: e.branch_id, customerId: e.customer_id, docKind: 'reversal', docId: id, docNumber: e.doc_number, accountId: e.account_id, currencyId: e.currency_id,
          debitFc: e.credit_fc, creditFc: e.debit_fc, debit: e.credit, credit: e.debit, glSource: e.gl_source, journalId: e.gl_source === 'treasury' ? v.reversal_journal_id : fxr.journalId,
          description: `عكس ${r.number}` });
      }
      db.prepare(`UPDATE sal_refunds SET status = 'reversed', reversal_reason = ?, reversal_date = ?, reversed_by = ?, reversed_at = ${C.stamp} WHERE id = ?`).run(d.reason, date, ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'sales.refund_reversed', source: 'sales', entityType: 'sal_refund', entityId: id, details: { number: r.number, reason: d.reason, date } });
      return { id, number: r.number };
    });
  }
  function cancel(ctx, id) {
    C.need(ctx, 'customer_refunds.create');
    const r = visible(ctx, id);
    if (r.status !== 'draft') fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
    db.prepare(`UPDATE sal_refunds SET status = 'cancelled', updated_at = ${C.stamp} WHERE id = ?`).run(id);
    audit.fromCtx(ctx, { action: 'sales.refund_cancelled', source: 'sales', entityType: 'sal_refund', entityId: id, details: {} });
    return id;
  }
  /** الأرصدة الدائنة القابلة للرد لعميل (المصادر بمتبقيها) بعملة اختيارية. */
  function refundable(ctx, customerId) {
    const c = C.customerRow(customerId);
    if (!c || !C.customerVisible(ctx, c)) fail(404, 'NOT_FOUND', 'غير موجود');
    const out = [];
    for (const r of db.prepare("SELECT id, number, receipt_date d, currency_id, branch_id FROM sal_receipts WHERE customer_id = ? AND status = 'posted'").all(customerId)) out.push({ kind: 'receipt', receiptId: r.id, ...r });
    for (const r of db.prepare("SELECT id, number, invoice_date d, currency_id, branch_id FROM sal_invoices WHERE customer_id = ? AND status = 'posted' AND kind = 'credit_note'").all(customerId)) out.push({ kind: 'credit_note', creditId: r.id, ...r });
    for (const r of db.prepare("SELECT id, number, return_date d, currency_id, branch_id FROM sal_returns WHERE customer_id = ? AND status = 'posted'").all(customerId)) out.push({ kind: 'return', returnId: r.id, ...r });
    return out.filter((x) => ctx.access.branchAllowed(x.branch_id)).map((x) => ({ kind: x.kind, receiptId: x.receiptId ?? null, creditId: x.creditId ?? null, returnId: x.returnId ?? null, number: x.number,
      date: x.d, currency: C.cur(x.currency_id).code, currencyId: x.currency_id, branchId: x.branch_id,
      remaining: RC.sourceRemaining({ receiptId: x.receiptId, creditId: x.creditId, returnId: x.returnId }) })).filter((x) => D.gt(x.remaining, '0'));
  }
  function get(ctx, id) {
    const r = visible(ctx, id);
    const v = r.voucher_id ? db.prepare('SELECT * FROM trs_vouchers WHERE id = ?').get(r.voucher_id) : null;
    const nm = (t, x) => (x ? (db.prepare(`SELECT number FROM ${t} WHERE id = ?`).get(x) || {}).number : null);
    return { id: r.id, number: r.number, status: r.status, branchId: r.branch_id, branch: C.brief('branches', r.branch_id), customerId: r.customer_id, customer: C.brief('sal_customers', r.customer_id),
      treasuryId: r.treasury_id, treasury: C.brief('treasuries', r.treasury_id), refundDate: r.refund_date, method: r.method, paymentMethodId: r.payment_method_id, currencyId: r.currency_id,
      currency: C.cur(r.currency_id).code, amount: r.amount, baseAmount: r.base_amount, sourceBase: r.source_base, rate: r.rate, reference: r.reference, chequeNo: r.cheque_no, chequeBank: r.cheque_bank,
      chequeDueDate: r.cheque_due_date, reason: r.reason, overrideReason: r.override_reason, notes: r.notes, voucherId: r.voucher_id, baseCurrency: C.base().code,
      gl: v ? services.cashBank.vouchers.get(ctx, 'payment', v.id).gl : [], reversalReason: r.reversal_reason, reversalDate: r.reversal_date,
      lines: linesOf(id).map((l) => ({ id: l.id, receiptId: l.receipt_id, creditId: l.credit_id, returnId: l.return_id, source: nm('sal_receipts', l.receipt_id) || nm('sal_invoices', l.credit_id) || nm('sal_returns', l.return_id),
        amount: l.amount, sourceBase: l.source_base })), history: C.history('sal_refund', id) };
  }
  function list(ctx, q = {}) {
    const w = []; const p = [];
    const bf = ctx.access.sqlFilter('r.branch_id'); w.push(bf.sql); p.push(...bf.params);
    if (q.status) { w.push('r.status = ?'); p.push(String(q.status)); }
    if (/^\d+$/.test(q.customerId || '')) { w.push('r.customer_id = ?'); p.push(Number(q.customerId)); }
    const limit = /^\d{1,4}$/.test(q.limit || '') ? Math.min(Number(q.limit), 500) : 100;
    if (/^\d{4}-\d{2}-\d{2}$/.test(q.from || '')) { w.push('r.refund_date >= ?'); p.push(q.from); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(q.to || '')) { w.push('r.refund_date <= ?'); p.push(q.to); }
    if (q.q) { w.push("(r.number LIKE ? ESCAPE '\\' OR c.code LIKE ? ESCAPE '\\' OR c.name_ar LIKE ? ESCAPE '\\')"); const x = '%' + String(q.q).slice(0, 60).replace(/[\\%_]/g, '\\$&') + '%'; p.push(x, x, x); }
    const items = db.prepare(`SELECT r.*, c.code customer_code, c.name_ar, c.name_en, t.code treasury_code FROM sal_refunds r JOIN sal_customers c ON c.id = r.customer_id JOIN treasuries t ON t.id = r.treasury_id
      WHERE ${w.join(' AND ')} ORDER BY r.id DESC LIMIT ?`).all(...p, limit).map((r) => ({ id: r.id, number: r.number, status: r.status, date: r.refund_date, customerCode: r.customer_code,
      customerNameAr: r.name_ar, customerNameEn: r.name_en, treasuryCode: r.treasury_code, amount: r.amount, currency: C.cur(r.currency_id).code, method: r.method }));
    return { items, total: items.length };
  }

  return { create: (ctx, b) => { C.need(ctx, 'customer_refunds.create'); return save(ctx, null, b); }, update: (ctx, id, b) => { C.need(ctx, 'customer_refunds.create'); return save(ctx, id, b); },
    post, reverse, cancel, refundable, get, list, visible };
}

module.exports = { createRefunds };
