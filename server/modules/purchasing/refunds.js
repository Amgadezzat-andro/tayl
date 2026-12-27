'use strict';
const { validator } = require('../../core/validate');

/**
 * [v1.3.0 A1] استرداد نقدية من المورد (دفعة مقدمة غير مستخدمة، أو إشعار دائن غير مطبق = مبلغ مستحق الاسترداد).
 * التصميم المعتمد في docs/REVIEW_1.2.1_REPORT.md §3 — نمط تحصيلات العملاء:
 *   - سند قبض **داخلي** في الخزينة (مدين الخزينة أو شيكات تحت التحصيل، دائن حساب الدفعات المقدمة/الموردين) بسعر يوم الاسترداد —
 *     يمر بكل حراس الخزينة، وحارس حسابات الموردين يسمح لأن الاستدعاء داخلي.
 *   - حركة في دفتر المورد (refund، gl_source = treasury) دائنة بالمبلغ الأصلي وأساسي السند.
 *   - فرق الصرف بين أساسي السند وأساسي المصدر الأصلي بقيد مشتريات (settlement) وحركة refund (gl_source = purchasing).
 *   - العكس: عكس السند الداخلي + قيد الفرق + حركات عكس، والمصدر يعود متاحًا؛ لا عكس لدفعة/إشعار عليه استرداد قائم.
 * رقم المستند = رقم سند الخزينة.
 */
function createSupplierRefunds(services, C, I, PAY) {
  const { db, decimal: D, audit } = services;
  const fail = C.fail;
  const bad = (n, c) => C.field(n, c);
  const V = () => services.cashBank.vouchers;
  const stamp = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  const METHODS = ['cash', 'transfer', 'cheque', 'deposit', 'card', 'other'];
  const row = (id) => db.prepare('SELECT * FROM pur_refunds WHERE id = ?').get(id);
  const linesOf = (id) => db.prepare('SELECT * FROM pur_refund_lines WHERE refund_id = ? ORDER BY id').all(id);

  function visible(ctx, id) {
    const r = row(id);
    if (!r || !ctx.access.branchAllowed(r.branch_id) || !C.supplierVisible(ctx, C.supplierRow(r.supplier_id))) fail(404, 'NOT_FOUND', 'غير موجود');
    return r;
  }
  /** مصدر سطر: { key, id, remaining (fc/base), account, ledger, number }. */
  function source(l, supplierId, currencyId, i) {
    if ((l.paymentId != null) === (l.creditId != null)) throw bad(`lines.${i}.source`, 'REQUIRED');
    if (l.paymentId != null) {
      const p = db.prepare('SELECT * FROM pur_payments WHERE id = ?').get(Number(l.paymentId));
      if (!p || p.status !== 'posted' || p.supplier_id !== supplierId || D.isZero(p.advance_amount)) throw bad(`lines.${i}.paymentId`, 'NOT_AN_ADVANCE_OF_SUPPLIER');
      if (p.currency_id !== currencyId) throw bad(`lines.${i}.paymentId`, 'CURRENCY_MISMATCH');
      const e = db.prepare("SELECT account_id FROM pur_ap_entries WHERE doc_kind = 'advance' AND doc_id = ? AND ledger = 'advance' ORDER BY id LIMIT 1").get(p.id);
      return { key: 'paymentId', id: p.id, remaining: PAY.advanceRemaining(p), account: e.account_id, ledger: 'advance', number: p.number };
    }
    const cn = db.prepare('SELECT * FROM pur_invoices WHERE id = ?').get(Number(l.creditId));
    if (!cn || cn.status !== 'posted' || cn.kind !== 'credit_note' || cn.supplier_id !== supplierId) throw bad(`lines.${i}.creditId`, 'NOT_A_CREDIT_OF_SUPPLIER');
    if (cn.currency_id !== currencyId) throw bad(`lines.${i}.creditId`, 'CURRENCY_MISMATCH');
    const e = db.prepare("SELECT account_id FROM pur_ap_entries WHERE doc_kind = 'credit_note' AND doc_id = ? ORDER BY id LIMIT 1").get(cn.id);
    if (!e) fail(409, 'SOURCE_WITHOUT_ACCOUNT_ENTRY', 'المصدر بلا حركة في دفتر المورد', { source: cn.number });
    return { key: 'creditId', id: cn.id, remaining: I.outstanding(cn), account: e.account_id, ledger: 'ap', number: cn.number };
  }
  function parse(body, partial) {
    const d = validator(body, { partial }).id('supplierId', { required: !partial }).id('treasuryId', { required: !partial }).str('refundDate', { required: !partial, pattern: C.DATE_RE })
      .oneOf('method', METHODS, { required: !partial }).id('paymentMethodId').str('reference', { max: 60 }).str('chequeNo', { max: 40 }).str('chequeBank', { max: 120 })
      .str('chequeDueDate', { pattern: C.DATE_RE }).str('reason', { required: !partial, min: 3, max: 500, multiline: true }).str('overrideReason', { min: 3, max: 500, multiline: true })
      .str('notes', { max: 1000, multiline: true }).done();
    if (!partial || body.lines !== undefined) {
      if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 200) throw bad('lines', 'REQUIRED');
      d.lines = body.lines.map((l, i) => ({ paymentId: l.paymentId ?? null, creditId: l.creditId ?? null, amount: C.dec(l.amount, 'amount', `lines.${i}.amount`, { positive: true }) }));
    }
    return d;
  }
  function treasuryOf(ctx, id, branchId, currencyId) {
    const t = services.treasuries.assertUsable(id, ctx);
    if (t.branch_id !== branchId) throw bad('treasuryId', 'OTHER_BRANCH');
    if (t.currency_id !== currencyId) throw bad('treasuryId', 'CURRENCY_MISMATCH');
    return t;
  }
  function check(ctx, r, lines) {
    const s = C.assertSupplier(ctx, r.supplier_id, r.branch_id);
    const t = treasuryOf(ctx, r.treasury_id, r.branch_id, r.currency_id);
    if (r.method === 'cheque' && t.kind !== 'bank') throw bad('method', 'CHEQUE_REQUIRES_BANK');
    const seen = new Set();
    const srcs = lines.map((l, i) => {
      const x = source(l, s.id, r.currency_id, i);
      const k = `${x.key}:${x.id}`; if (seen.has(k)) throw bad(`lines.${i}`, 'DUPLICATE'); seen.add(k);
      if (D.gt(l.amount, x.remaining.fc)) fail(409, 'REFUND_EXCEEDS_CREDIT', 'المبلغ يتجاوز الرصيد المتاح للاسترداد من هذا المصدر', { source: x.number, available: x.remaining.fc, requested: l.amount });
      return { ...x, amount: l.amount };
    });
    if (new Set(srcs.map((x) => `${x.account}|${x.ledger}`)).size > 1) fail(409, 'MIXED_AP_ACCOUNTS', 'مصادر الاسترداد على أكثر من حساب؛ أصدر استردادًا لكل حساب (دفعات مقدمة / موردين)');
    return { s, t, srcs, amount: D.canonical(D.sum(srcs.map((x) => x.amount))) };
  }
  function save(ctx, id, body) {
    const partial = id != null;
    const d = parse(body, partial);
    return C.once(ctx, body.idempotencyKey, partial ? 'refund.update' : 'refund.create', () => {
      const cur = partial ? visible(ctx, id) : null;
      if (cur && cur.status !== 'draft') fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
      const t0 = db.prepare('SELECT * FROM treasuries WHERE id = ?').get(d.treasuryId ?? cur.treasury_id);
      if (!t0) throw bad('treasuryId', 'NOT_FOUND');
      const n = { supplier_id: d.supplierId ?? cur.supplier_id, treasury_id: t0.id, branch_id: t0.branch_id, refund_date: d.refundDate ?? cur.refund_date, method: d.method ?? cur.method,
        currency_id: t0.currency_id, payment_method_id: 'paymentMethodId' in d ? d.paymentMethodId ?? null : cur ? cur.payment_method_id : null };
      for (const k of ['reference', 'chequeNo', 'chequeBank', 'chequeDueDate', 'reason', 'overrideReason', 'notes']) {
        const col = k.replace(/[A-Z]/g, (m) => '_' + m.toLowerCase()); n[col] = k in d ? d[k] ?? null : cur ? cur[col] : null;
      }
      const lines = d.lines || linesOf(id).map((l) => ({ paymentId: l.payment_id, creditId: l.credit_id, amount: l.amount }));
      const k = check(ctx, n, lines);
      if (n.method === 'cheque' && !n.cheque_no) throw bad('chequeNo', 'REQUIRED');
      let rid = id;
      if (!partial) {
        rid = Number(db.prepare(`INSERT INTO pur_refunds (branch_id, supplier_id, treasury_id, refund_date, method, payment_method_id, currency_id, amount, reference, cheque_no, cheque_bank, cheque_due_date,
          reason, override_reason, notes, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(n.branch_id, n.supplier_id, n.treasury_id, n.refund_date, n.method, n.payment_method_id,
          n.currency_id, k.amount, n.reference, n.cheque_no, n.cheque_bank, n.cheque_due_date, n.reason, n.override_reason, n.notes, ctx.user.id).lastInsertRowid);
      } else {
        db.prepare(`UPDATE pur_refunds SET branch_id = ?, supplier_id = ?, treasury_id = ?, refund_date = ?, method = ?, payment_method_id = ?, currency_id = ?, amount = ?, reference = ?, cheque_no = ?,
          cheque_bank = ?, cheque_due_date = ?, reason = ?, override_reason = ?, notes = ?, updated_at = ${stamp} WHERE id = ?`).run(n.branch_id, n.supplier_id, n.treasury_id, n.refund_date, n.method,
          n.payment_method_id, n.currency_id, k.amount, n.reference, n.cheque_no, n.cheque_bank, n.cheque_due_date, n.reason, n.override_reason, n.notes, id);
        db.prepare('DELETE FROM pur_refund_lines WHERE refund_id = ?').run(id);
      }
      const ins = db.prepare('INSERT INTO pur_refund_lines (refund_id, payment_id, credit_id, amount) VALUES (?, ?, ?, ?)');
      for (const x of k.srcs) ins.run(rid, x.key === 'paymentId' ? x.id : null, x.key === 'creditId' ? x.id : null, x.amount);
      audit.fromCtx(ctx, { action: partial ? 'purchasing.refund_updated' : 'purchasing.refund_created', source: 'purchasing', entityType: 'pur_refund', entityId: rid, details: { supplier: k.s.code, amount: k.amount } });
      return rid;
    });
  }
  function post(ctx, id, body = {}) {
    C.need(ctx, 'purchasing_refunds.post');
    return C.once(ctx, body.idempotencyKey, 'refund.post', () => {
      const r = visible(ctx, id);
      if (r.status === 'posted') fail(409, 'ALREADY_POSTED', 'المستند مرحّل من قبل', { number: r.number });
      if (r.status !== 'draft') fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
      const lines = linesOf(id).map((l) => ({ id: l.id, paymentId: l.payment_id, creditId: l.credit_id, amount: l.amount }));
      const k = check(ctx, r, lines);
      if (!D.eq(k.amount, r.amount)) fail(409, 'ALLOCATION_CHANGED', 'تغيرت السطور؛ أعد حفظ المستند');
      const acc = k.srcs[0].account; const ledger = k.srcs[0].ledger;
      // نصيب كل سطر من أساسي مصدره الأصلي (عند استنفاد المتبقي يؤخذ أساسه بالضبط)
      const bases = k.srcs.map((x) => (D.eq(x.amount, x.remaining.fc) ? D.canonical(x.remaining.base) : C.amt(D.div(D.mul(x.remaining.base, x.amount), x.remaining.fc), C.base().code)));
      const sourceBase = D.canonical(D.sum(bases));
      const purpose = `استرداد من المورد ${k.s.code} — ${k.s.name_ar}`.slice(0, 300);
      const vbody = { treasuryId: r.treasury_id, voucherDate: r.refund_date, partyType: 'supplier', supplierId: r.supplier_id, partyName: `${k.s.code} — ${k.s.name_ar}`.slice(0, 200), counterAccountId: acc,
        purpose, method: r.method, amount: r.amount, ...(r.payment_method_id ? { paymentMethodId: r.payment_method_id } : {}), ...(r.reference ? { reference: r.reference } : {}),
        ...(r.cheque_no ? { chequeNo: r.cheque_no } : {}), ...(r.cheque_bank ? { chequeBank: r.cheque_bank } : {}), ...(r.cheque_due_date ? { chequeDueDate: r.cheque_due_date } : {}),
        ...(r.override_reason ? { overrideReason: r.override_reason } : {}), ...(body.rate ? { rate: body.rate, rateReason: body.rateReason } : {}) };
      const vid = V().create(ctx, 'receipt', vbody, { internal: true });
      const pv = V().post(ctx, 'receipt', vid, { periodReason: r.override_reason || body.periodReason }, { internal: true });
      const v = db.prepare('SELECT * FROM trs_vouchers WHERE id = ?').get(vid);
      C.apEntry({ date: r.refund_date, branchId: r.branch_id, supplierId: r.supplier_id, ledger, docKind: 'refund', docId: id, docNumber: v.number, accountId: acc, currencyId: r.currency_id,
        creditFc: r.amount, credit: v.base_amount, glSource: 'treasury', journalId: v.journal_id, description: r.reason.slice(0, 300) });
      // فرق الصرف: السند خفّض الحساب بأساسي اليوم والمصدر سُجّل مدينًا بأساسيه الأصلي
      const fx = D.canonical(D.sub(v.base_amount, sourceBase));
      let fxj = null;
      if (!D.isZero(fx)) {
        const gain = D.gt(fx, '0'); const a = D.canonical(D.abs(fx));
        const lines2 = gain ? [C.baseLine(ledger, acc, a), C.baseLine('fx', C.settingAcc('fx_gain_account_id', 'fx'), D.canonical(D.neg(a)))]
          : [C.baseLine('fx', C.settingAcc('fx_loss_account_id', 'fx'), a), C.baseLine(ledger, acc, D.canonical(D.neg(a)))];
        fxj = C.postJournal(ctx, { sourceKind: 'settlement', sourceId: id, branchId: r.branch_id, date: r.refund_date, description: `فرق صرف استرداد ${v.number} — ${k.s.code}`, lines: lines2 });
        C.apEntry({ date: r.refund_date, branchId: r.branch_id, supplierId: r.supplier_id, ledger, docKind: 'refund', docId: id, docNumber: v.number, accountId: acc, currencyId: C.base().id,
          ...(gain ? { debit: a } : { credit: a }), glSource: 'purchasing', journalId: fxj.journalId, description: `فرق صرف ${v.number}` });
      }
      const ul = db.prepare('UPDATE pur_refund_lines SET source_base = ? WHERE id = ?');
      lines.forEach((l, i) => ul.run(bases[i], l.id));
      db.prepare(`UPDATE pur_refunds SET status = 'posted', number = ?, voucher_id = ?, base_amount = ?, source_base = ?, rate = ?, fx_journal_id = ?, posted_by = ?, posted_at = ${stamp} WHERE id = ?`)
        .run(v.number, v.id, v.base_amount, sourceBase, v.rate, fxj ? fxj.journalId : null, ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'purchasing.refund_posted', source: 'purchasing', entityType: 'pur_refund', entityId: id, details: { number: v.number, supplier: k.s.code, amount: r.amount,
        base: v.base_amount, sourceBase, fx, treasury: k.t.code, method: r.method, glNumber: pv.glNumber, sources: k.srcs.map((x) => ({ source: x.number, amount: x.amount })) } });
      return { id, number: v.number, glNumber: pv.glNumber, baseAmount: v.base_amount, fx, voucherId: v.id };
    });
  }
  function reverse(ctx, id, body = {}) {
    C.need(ctx, 'purchasing_refunds.reverse');
    const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).str('date', { pattern: C.DATE_RE }).str('overrideReason', { min: 3, max: 500 }).done();
    return C.once(ctx, body.idempotencyKey, 'refund.reverse', () => {
      const r = visible(ctx, id);
      if (r.status !== 'posted') fail(409, 'NOT_POSTED', 'المستند غير مرحّل');
      const date = d.date || (C.today() > r.refund_date ? C.today() : r.refund_date);
      if (date < r.refund_date) fail(409, 'REVERSAL_DATE', 'تاريخ العكس لا يسبق تاريخ المستند');
      V().reverse(ctx, 'receipt', r.voucher_id, { reason: d.reason, date, ...(d.overrideReason ? { overrideReason: d.overrideReason } : {}) }, { internal: true });
      const v = db.prepare('SELECT * FROM trs_vouchers WHERE id = ?').get(r.voucher_id);
      const fxr = r.fx_journal_id ? C.reverseJournal(ctx, r.fx_journal_id, { date, description: `عكس فرق صرف ${r.number}` }) : null;
      for (const e of db.prepare("SELECT * FROM pur_ap_entries WHERE doc_kind = 'refund' AND doc_id = ? ORDER BY id").all(id)) {
        C.apEntry({ date, branchId: e.branch_id, supplierId: e.supplier_id, ledger: e.ledger, docKind: 'reversal', docId: id, docNumber: e.doc_number, accountId: e.account_id, currencyId: e.currency_id,
          debitFc: e.credit_fc, creditFc: e.debit_fc, debit: e.credit, credit: e.debit, glSource: e.gl_source, journalId: e.gl_source === 'treasury' ? v.reversal_journal_id : fxr.journalId,
          description: `عكس ${r.number}` });
      }
      db.prepare(`UPDATE pur_refunds SET status = 'reversed', reversal_reason = ?, reversal_date = ?, reversed_by = ?, reversed_at = ${stamp} WHERE id = ?`).run(d.reason, date, ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'purchasing.refund_reversed', source: 'purchasing', entityType: 'pur_refund', entityId: id, details: { number: r.number, reason: d.reason, date } });
      return { id, number: r.number };
    });
  }
  function cancel(ctx, id) {
    C.need(ctx, 'purchasing_refunds.create');
    const r = visible(ctx, id);
    if (r.status !== 'draft') fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
    db.prepare(`UPDATE pur_refunds SET status = 'cancelled', updated_at = ${stamp} WHERE id = ?`).run(id);
    audit.fromCtx(ctx, { action: 'purchasing.refund_cancelled', source: 'purchasing', entityType: 'pur_refund', entityId: id, details: {} });
    return id;
  }
  function refundable(ctx, supplierId) {
    const sup = C.supplierRow(supplierId);
    if (!sup || !C.supplierVisible(ctx, sup)) fail(404, 'NOT_FOUND', 'غير موجود');
    const out = [];
    for (const p of db.prepare("SELECT * FROM pur_payments WHERE supplier_id = ? AND status = 'posted' AND advance_amount <> '0'").all(supplierId)) {
      out.push({ kind: 'advance', paymentId: p.id, creditId: null, number: p.number, date: p.pay_date, currencyId: p.currency_id, branchId: p.branch_id, remaining: PAY.advanceRemaining(p).fc });
    }
    for (const c of db.prepare("SELECT * FROM pur_invoices WHERE supplier_id = ? AND status = 'posted' AND kind = 'credit_note'").all(supplierId)) {
      out.push({ kind: 'credit_note', paymentId: null, creditId: c.id, number: c.number, date: c.invoice_date, currencyId: c.currency_id, branchId: c.branch_id, remaining: I.outstanding(c).fc });
    }
    return out.filter((x) => ctx.access.branchAllowed(x.branchId) && D.gt(x.remaining, '0')).map((x) => ({ ...x, currency: C.cur(x.currencyId).code }));
  }
  function get(ctx, id) {
    const r = visible(ctx, id);
    const nm = (t, x) => (x ? (db.prepare(`SELECT number FROM ${t} WHERE id = ?`).get(x) || {}).number : null);
    const brief = (t, x) => (x ? db.prepare(`SELECT id, code, name_ar nameAr, name_en nameEn FROM ${t} WHERE id = ?`).get(x) || null : null);
    return { id: r.id, number: r.number, status: r.status, branchId: r.branch_id, branch: brief('branches', r.branch_id), supplierId: r.supplier_id, supplier: brief('pur_suppliers', r.supplier_id),
      treasuryId: r.treasury_id, treasury: brief('treasuries', r.treasury_id), refundDate: r.refund_date, method: r.method, paymentMethodId: r.payment_method_id, currencyId: r.currency_id,
      currency: C.cur(r.currency_id).code, amount: r.amount, baseAmount: r.base_amount, sourceBase: r.source_base, rate: r.rate, reference: r.reference, chequeNo: r.cheque_no, chequeBank: r.cheque_bank,
      chequeDueDate: r.cheque_due_date, reason: r.reason, overrideReason: r.override_reason, notes: r.notes, voucherId: r.voucher_id, baseCurrency: C.base().code,
      gl: r.voucher_id ? services.cashBank.vouchers.get(ctx, 'receipt', r.voucher_id).gl : [], reversalReason: r.reversal_reason, reversalDate: r.reversal_date,
      lines: linesOf(id).map((l) => ({ id: l.id, paymentId: l.payment_id, creditId: l.credit_id, source: nm('pur_payments', l.payment_id) || nm('pur_invoices', l.credit_id), amount: l.amount, sourceBase: l.source_base })),
      history: db.prepare("SELECT occurred_at at, actor, action FROM audit_log WHERE entity_type = 'pur_refund' AND entity_id = ? ORDER BY id").all(String(id)) };
  }
  function list(ctx, q = {}) {
    const w = []; const p = [];
    const bf = ctx.access.sqlFilter('r.branch_id'); w.push(bf.sql); p.push(...bf.params);
    if (q.status) { w.push('r.status = ?'); p.push(String(q.status)); }
    if (/^\d+$/.test(q.supplierId || '')) { w.push('r.supplier_id = ?'); p.push(Number(q.supplierId)); }
    const limit = /^\d{1,4}$/.test(q.limit || '') ? Math.min(Number(q.limit), 500) : 100;
    if (/^\d{4}-\d{2}-\d{2}$/.test(q.from || '')) { w.push('r.refund_date >= ?'); p.push(q.from); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(q.to || '')) { w.push('r.refund_date <= ?'); p.push(q.to); }
    const items = db.prepare(`SELECT r.*, s.code supplier_code, s.name_ar, s.name_en, t.code treasury_code FROM pur_refunds r JOIN pur_suppliers s ON s.id = r.supplier_id JOIN treasuries t ON t.id = r.treasury_id
      WHERE ${w.join(' AND ')} ORDER BY r.id DESC LIMIT ?`).all(...p, limit).map((r) => ({ id: r.id, number: r.number, status: r.status, refundDate: r.refund_date, supplierCode: r.supplier_code,
      supplierNameAr: r.name_ar, supplierNameEn: r.name_en, treasuryCode: r.treasury_code, reference: r.reference, amount: r.amount, currency: C.cur(r.currency_id).code, method: r.method }));
    return { items, total: items.length };
  }

  return { create: (ctx, b) => { C.need(ctx, 'purchasing_refunds.create'); return save(ctx, null, b); }, update: (ctx, id, b) => { C.need(ctx, 'purchasing_refunds.create'); return save(ctx, id, b); },
    post, reverse, cancel, refundable, get, list, visible, METHODS };
}

module.exports = { createSupplierRefunds };
