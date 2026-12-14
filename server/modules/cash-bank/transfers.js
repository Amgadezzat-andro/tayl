'use strict';
const { inTransaction } = require('../../core/db');
const { validator } = require('../../core/validate');

/**
 * التحويلات بين الخزائن والبنوك (نفس العملة أو عملتان).
 *  - بالطريق (السياسة أو فرعان مختلفان): الإرسال: التحويلات بالطريق مدين ← المصدر دائن (+ الرسوم)؛ الاستلام: الوجهة مدين ←
 *    بالطريق دائن (بقيمة الإرسال الأساسية) ± فرق الصرف المحقق. المبلغ لا يظهر في رصيد الوجهة قبل الاستلام.
 *  - مباشر: قيد واحد: الوجهة مدين ← المصدر دائن ± فرق الصرف، والرسوم: مصروف رسوم بنكية مدين ← المصدر دائن.
 *  مسودة ← معتمد ← مرحّل (بالطريق/مكتمل) ← مستلم/مكتمل؛ إلغاء المسودة/المعتمد؛ العكس للمكتمل أو الذي بالطريق (مرآة).
 */
function createTransfers(services, B) {
  const { db, audit } = services;
  const { fail, need, field, D } = B;
  const stamp = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  const row = (id) => db.prepare('SELECT * FROM trs_transfers WHERE id = ?').get(id);
  function visible(ctx, id) {
    const x = row(id);
    if (!x || !(ctx.access.branchAllowed(x.from_branch_id) || ctx.access.branchAllowed(x.to_branch_id))) fail(404, 'NOT_FOUND', 'غير موجود');
    return x;
  }
  function parse(body, partial) {
    const d = validator(body, { partial }).id('fromTreasuryId', { required: !partial }).id('toTreasuryId', { required: !partial })
      .str('transferDate', { required: !partial, pattern: B.DATE_RE }).str('valueDate', { pattern: B.DATE_RE }).str('reference', { max: 60 }).bool('inTransit')
      .str('rateReason', { min: 3, max: 300 }).str('overrideReason', { min: 3, max: 500, multiline: true }).str('notes', { max: 1000, multiline: true }).done();
    if (!partial || body.amount !== undefined) d.amount = B.dec(body.amount, 'amount', 'amount', { positive: true });
    if (body.toAmount != null && body.toAmount !== '') d.toAmount = B.dec(body.toAmount, 'amount', 'toAmount', { positive: true });
    if (body.feeAmount != null && body.feeAmount !== '') d.feeAmount = B.dec(body.feeAmount, 'amount', 'feeAmount');
    return d;
  }
  /** المبالغ والأسعار: نفس العملة ⇒ مبلغ الوجهة = المصدر؛ عملتان ⇒ مبلغ الوجهة إلزامي (السعر المقابل الفعلي)، وكل طرف بسعر الجدول في التاريخ. */
  function compute(ctx, from, to, d, body) {
    const rf = B.rateFor(ctx, from.currency_id, d.transferDate, {});
    const rt = B.rateFor(ctx, to.currency_id, d.transferDate, {});
    const same = from.currency_id === to.currency_id;
    if (same && d.toAmount != null && !D.eq(d.toAmount, d.amount)) throw field('toAmount', 'SAME_CURRENCY_SAME_AMOUNT');
    if (!same && d.toAmount == null) throw field('toAmount', 'REQUIRED');
    void body;
    return { rf, rt, toAmount: same ? d.amount : d.toAmount };
  }
  function create(ctx, body) {
    need(ctx, 'treasury_transfers.create');
    const d = parse(body, false);
    return inTransaction(db, () => {
      if (d.fromTreasuryId === d.toTreasuryId) throw field('toTreasuryId', 'SAME_AS_SOURCE');
      const from = B.treasury(ctx, d.fromTreasuryId, 'fromTreasuryId'); const to = B.treasury(ctx, d.toTreasuryId, 'toTreasuryId');
      const c = compute(ctx, from, to, d, body);
      const inTransit = d.inTransit ?? (B.settings().transfers_in_transit === 1 || from.branch_id !== to.branch_id);
      if (!inTransit && from.branch_id !== to.branch_id) throw field('inTransit', 'CROSS_BRANCH_REQUIRES_TRANSIT');
      const id = Number(db.prepare(`INSERT INTO trs_transfers (from_treasury_id, to_treasury_id, from_branch_id, to_branch_id, transfer_date, value_date, reference, amount, from_rate, from_rate_source,
        to_amount, to_rate, to_rate_source, fee_amount, rate_reason, in_transit, override_reason, notes, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(from.id, to.id, from.branch_id, to.branch_id, d.transferDate, d.valueDate ?? null, d.reference ?? null, d.amount, c.rf.rate, c.rf.rateSource, c.toAmount, c.rt.rate, c.rt.rateSource,
          d.feeAmount ?? '0', d.rateReason ?? null, inTransit ? 1 : 0, d.overrideReason ?? null, d.notes ?? null, ctx.user.id).lastInsertRowid);
      audit.fromCtx(ctx, { action: 'treasury.transfer_created', source: 'cash-bank', entityType: 'trs_transfer', entityId: id, details: { from: from.code, to: to.code, amount: d.amount, toAmount: c.toAmount } });
      return id;
    });
  }
  function update(ctx, id, body) {
    need(ctx, 'treasury_transfers.create');
    const d0 = parse(body, true);
    return inTransaction(db, () => {
      const x = visible(ctx, id);
      if (!['draft', 'approved'].includes(x.status)) fail(409, 'NOT_DRAFT', 'التحويل ليس مسودة');
      const d = { fromTreasuryId: d0.fromTreasuryId ?? x.from_treasury_id, toTreasuryId: d0.toTreasuryId ?? x.to_treasury_id, transferDate: d0.transferDate ?? x.transfer_date,
        amount: d0.amount ?? x.amount, toAmount: 'toAmount' in d0 ? d0.toAmount : (x.to_amount === x.amount ? null : x.to_amount), feeAmount: d0.feeAmount ?? x.fee_amount };
      if (d.fromTreasuryId === d.toTreasuryId) throw field('toTreasuryId', 'SAME_AS_SOURCE');
      const from = B.treasury(ctx, d.fromTreasuryId, 'fromTreasuryId'); const to = B.treasury(ctx, d.toTreasuryId, 'toTreasuryId');
      const c = compute(ctx, from, to, d, body);
      db.prepare(`UPDATE trs_transfers SET from_treasury_id = ?, to_treasury_id = ?, from_branch_id = ?, to_branch_id = ?, transfer_date = ?, value_date = ?, reference = ?, amount = ?, from_rate = ?,
        from_rate_source = ?, to_amount = ?, to_rate = ?, to_rate_source = ?, fee_amount = ?, in_transit = ?, override_reason = ?, notes = ?, status = 'draft', approved_by = NULL, approved_at = NULL,
        updated_at = ${stamp} WHERE id = ?`).run(from.id, to.id, from.branch_id, to.branch_id, d.transferDate, 'valueDate' in d0 ? d0.valueDate : x.value_date, 'reference' in d0 ? d0.reference : x.reference,
        d.amount, c.rf.rate, c.rf.rateSource, c.toAmount, c.rt.rate, c.rt.rateSource, d.feeAmount, 'inTransit' in d0 ? (d0.inTransit ? 1 : 0) : x.in_transit,
        'overrideReason' in d0 ? d0.overrideReason : x.override_reason, 'notes' in d0 ? d0.notes : x.notes, id);
      audit.fromCtx(ctx, { action: 'treasury.transfer_updated', source: 'cash-bank', entityType: 'trs_transfer', entityId: id, details: { fields: Object.keys(d0) } });
      return id;
    });
  }
  function approve(ctx, id) {
    need(ctx, 'treasury_transfers.approve');
    return inTransaction(db, () => {
      const x = visible(ctx, id);
      if (x.status !== 'draft') fail(409, 'NOT_DRAFT', 'التحويل ليس مسودة');
      db.prepare(`UPDATE trs_transfers SET status = 'approved', approved_by = ?, approved_at = ${stamp} WHERE id = ?`).run(ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'treasury.transfer_approved', source: 'cash-bank', entityType: 'trs_transfer', entityId: id });
      return id;
    });
  }
  function cancel(ctx, id, body = {}) {
    need(ctx, 'treasury_transfers.cancel');
    return inTransaction(db, () => {
      const x = visible(ctx, id);
      if (!['draft', 'approved'].includes(x.status)) fail(409, 'INVALID_STATUS', 'لا يُلغى تحويل مرحّل (اعكسه)');
      db.prepare(`UPDATE trs_transfers SET status = 'cancelled', cancelled_by = ?, cancelled_at = ${stamp} WHERE id = ?`).run(ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'treasury.transfer_cancelled', source: 'cash-bank', entityType: 'trs_transfer', entityId: id, details: { reason: body.reason || null } });
      return id;
    });
  }
  const neg = (v) => D.canonical(D.neg(v));
  function post(ctx, id, body = {}) {
    need(ctx, 'treasury_transfers.post');
    return B.once(ctx, body.idempotencyKey, 'transfer.post', () => {
      const x = visible(ctx, id);
      if (x.status !== 'approved') fail(409, x.status === 'draft' ? 'APPROVAL_REQUIRED' : 'INVALID_STATUS', 'التحويل يُرحَّل بعد اعتماده');
      const from = B.treasury(ctx, x.from_treasury_id, 'fromTreasuryId'); const to = B.treasury(ctx, x.to_treasury_id, 'toTreasuryId');
      B.preflight(ctx, x.from_branch_id, x.transfer_date, { reason: body.periodReason || x.override_reason, docLabel: `transfer ${id}` });
      if (!x.in_transit && from.branch_id !== to.branch_id) throw field('inTransit', 'CROSS_BRANCH_REQUIRES_TRANSIT');
      const out = D.canonical(D.add(x.amount, x.fee_amount));
      const overdraft = B.assertAvailable(ctx, from, out, { reason: x.override_reason, docLabel: `transfer ${id}`, date: x.transfer_date });
      const num = B.issueNumber(ctx, 'trs_transfer', x.from_branch_id, x.transfer_date, id);
      const fromDoc = { currency_id: from.currency_id, rate: x.from_rate, rate_source: x.from_rate_source };
      const toDoc = { currency_id: to.currency_id, rate: x.to_rate, rate_source: x.to_rate_source };
      const bOut = B.toBase(x.amount, x.from_rate); const bFee = D.isZero(x.fee_amount) ? '0' : B.toBase(x.fee_amount, x.from_rate);
      const lines = [B.J.fcLine('treasury', from.account_id, fromDoc, neg(x.amount), neg(bOut))];
      if (!D.isZero(x.fee_amount)) lines.push(B.J.fcLine('treasury', from.account_id, fromDoc, neg(x.fee_amount), neg(bFee)), B.J.baseLine('fees', B.settingAcc('bank_fees_account_id', 'fees'), bFee));
      let bIn = null; let fx = '0';
      if (x.in_transit) lines.push(B.J.baseLine('transit', B.settingAcc('transit_account_id', 'transit'), bOut));
      else {
        bIn = B.toBase(x.to_amount, x.to_rate); fx = D.canonical(D.sub(bIn, bOut));
        lines.push(B.J.fcLine('treasury', to.account_id, toDoc, x.to_amount, bIn));
        if (!D.isZero(fx)) lines.push(B.J.baseLine('fx', B.settingAcc(D.gt(fx, '0') ? 'fx_gain_account_id' : 'fx_loss_account_id', 'fx'), neg(fx)));
      }
      const j = B.J.postJournal(ctx, { sourceKind: 'transfer', sourceId: id, branchId: x.from_branch_id, date: x.transfer_date, description: `تحويل ${num.number}: ${from.code} → ${to.code}`, lines });
      // سطر الأستاذ على حساب المصدر = المبلغ + الرسوم (سطر واحد بعد التجميع) ⇒ حركة دفتر واحدة بنفس القيمة؛ الكشف قد يعرضهما سطرين (مطابقة مجمعة)
      B.addMove({ treasuryId: from.id, branchId: from.branch_id, date: x.transfer_date, direction: 'out', currencyId: from.currency_id, amountFc: out, amountBase: D.canonical(D.add(bOut, bFee)), sourceKind: 'transfer_out', sourceId: id,
        glSourceId: j.journalId, glNumber: j.glNumber, reference: x.reference, description: D.isZero(x.fee_amount) ? `→ ${to.code}` : `→ ${to.code} (+ رسوم ${x.fee_amount})` });
      if (!x.in_transit) B.addMove({ treasuryId: to.id, branchId: to.branch_id, date: x.transfer_date, direction: 'in', currencyId: to.currency_id, amountFc: x.to_amount, amountBase: bIn, sourceKind: 'transfer_in', sourceId: id, glSourceId: j.journalId, glNumber: j.glNumber, reference: x.reference, description: `← ${from.code}` });
      db.prepare(`UPDATE trs_transfers SET status = ?, number = ?, series_id = ?, fiscal_year_id = ?, out_journal_id = ?, posted_by = ?, posted_at = ${stamp}${x.in_transit ? '' : ', received_date = transfer_date'} WHERE id = ?`)
        .run(x.in_transit ? 'in_transit' : 'completed', num.number, num.seriesId, num.fiscalYearId, j.journalId, ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'treasury.transfer_posted', source: 'cash-bank', entityType: 'trs_transfer', entityId: id, details: { number: num.number, from: from.code, to: to.code, amount: x.amount,
        toAmount: x.to_amount, fee: x.fee_amount, inTransit: x.in_transit === 1, fx, glNumber: j.glNumber, ...(overdraft ? { overdraft } : {}) } });
      return { id, number: num.number, glNumber: j.glNumber, status: x.in_transit ? 'in_transit' : 'completed' };
    });
  }
  /** الاستلام في الوجهة (التحويل بالطريق) بسعر يوم الإرسال المحفوظ للمبلغ المقابل؛ الفرق فرق صرف محقق. */
  function receive(ctx, id, body = {}) {
    need(ctx, 'treasury_transfers.receive');
    const d = validator(body).str('date', { pattern: B.DATE_RE }).done();
    return B.once(ctx, body.idempotencyKey, 'transfer.receive', () => {
      const x = visible(ctx, id);
      if (x.status !== 'in_transit') fail(409, 'INVALID_STATUS', 'التحويل ليس بالطريق');
      const to = B.treasury(ctx, x.to_treasury_id, 'toTreasuryId');
      const date = d.date || (B.today() > x.transfer_date ? B.today() : x.transfer_date);
      if (date < x.transfer_date) fail(409, 'RECEIVE_DATE', 'تاريخ الاستلام قبل تاريخ الإرسال');
      B.preflight(ctx, to.branch_id, date, { reason: body.periodReason, docLabel: x.number });
      const toDoc = { currency_id: to.currency_id, rate: x.to_rate, rate_source: x.to_rate_source };
      const bOut = B.toBase(x.amount, x.from_rate); const bIn = B.toBase(x.to_amount, x.to_rate); const fx = D.canonical(D.sub(bIn, bOut));
      const lines = [B.J.fcLine('treasury', to.account_id, toDoc, x.to_amount, bIn), B.J.baseLine('transit', B.settingAcc('transit_account_id', 'transit'), neg(bOut))];
      if (!D.isZero(fx)) lines.push(B.J.baseLine('fx', B.settingAcc(D.gt(fx, '0') ? 'fx_gain_account_id' : 'fx_loss_account_id', 'fx'), neg(fx)));
      const j = B.J.postJournal(ctx, { sourceKind: 'transfer', sourceId: id, branchId: to.branch_id, date, description: `استلام تحويل ${x.number}`, lines });
      B.addMove({ treasuryId: to.id, branchId: to.branch_id, date, direction: 'in', currencyId: to.currency_id, amountFc: x.to_amount, amountBase: bIn, sourceKind: 'transfer_in', sourceId: id, glSourceId: j.journalId, glNumber: j.glNumber, reference: x.reference, description: `← ${x.number}` });
      db.prepare(`UPDATE trs_transfers SET status = 'completed', in_journal_id = ?, received_date = ?, received_by = ?, received_at = ${stamp} WHERE id = ?`).run(j.journalId, date, ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'treasury.transfer_received', source: 'cash-bank', entityType: 'trs_transfer', entityId: id, details: { number: x.number, date, fx, glNumber: j.glNumber } });
      return { id, number: x.number, glNumber: j.glNumber, status: 'completed' };
    });
  }
  function reverse(ctx, id, body = {}) {
    need(ctx, 'treasury_transfers.reverse');
    const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).str('date', { pattern: B.DATE_RE }).done();
    return B.once(ctx, body.idempotencyKey, 'transfer.reverse', () => {
      const x = visible(ctx, id);
      if (!['in_transit', 'completed'].includes(x.status)) fail(409, 'NOT_POSTED', 'التحويل غير مرحّل');
      for (const k of ['transfer_out', 'transfer_in', 'transfer_fee']) B.assertUnmatched(k, id);
      const date = d.date || (B.today() > (x.received_date || x.transfer_date) ? B.today() : (x.received_date || x.transfer_date));
      B.preflight(ctx, x.from_branch_id, date, { reason: body.periodReason || d.reason, docLabel: x.number });
      const to = db.prepare('SELECT * FROM treasuries WHERE id = ?').get(x.to_treasury_id);
      if (x.status === 'completed') B.assertAvailable(ctx, to, x.to_amount, { reason: body.overrideReason, docLabel: x.number, date });
      const outs = [];
      if (x.in_journal_id) { const j = B.J.reverseJournal(ctx, x.in_journal_id, { date, description: `عكس استلام ${x.number}` }); outs.push(j); }
      const j = B.J.reverseJournal(ctx, x.out_journal_id, { date, description: `عكس تحويل ${x.number}` }); outs.push(j);
      for (const m of db.prepare("SELECT * FROM trs_moves WHERE source_id = ? AND source_kind IN ('transfer_out', 'transfer_in', 'transfer_fee') AND reverses_move_id IS NULL ORDER BY id").all(id)) {
        const rj = m.gl_source_id === x.in_journal_id ? outs[0] : outs[outs.length - 1];
        B.addMove({ treasuryId: m.treasury_id, branchId: m.branch_id, date, direction: m.direction === 'in' ? 'out' : 'in', currencyId: m.currency_id, amountFc: m.amount_fc, amountBase: m.amount_base,
          sourceKind: 'reversal', sourceId: id, glSourceId: rj.journalId, glNumber: rj.glNumber, reference: m.reference, description: `عكس ${x.number}`, reversesMoveId: m.id });
      }
      db.prepare(`UPDATE trs_transfers SET status = 'reversed', reversal_reason = ?, reversed_by = ?, reversed_at = ${stamp} WHERE id = ?`).run(d.reason, ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'treasury.transfer_reversed', source: 'cash-bank', entityType: 'trs_transfer', entityId: id, details: { number: x.number, reason: d.reason, date } });
      return { id, number: x.number };
    });
  }
  function get(ctx, id) {
    const x = visible(ctx, id);
    const tr = (tid) => db.prepare('SELECT t.id, t.code, t.name_ar nameAr, t.name_en nameEn, t.kind, c.code currency FROM treasuries t JOIN currencies c ON c.id = t.currency_id WHERE t.id = ?').get(tid);
    return { id: x.id, number: x.number, status: x.status, from: tr(x.from_treasury_id), to: tr(x.to_treasury_id), fromTreasuryId: x.from_treasury_id, toTreasuryId: x.to_treasury_id,
      transferDate: x.transfer_date, valueDate: x.value_date, receivedDate: x.received_date, reference: x.reference, amount: x.amount, fromRate: x.from_rate, toAmount: x.to_amount, toRate: x.to_rate,
      feeAmount: x.fee_amount, inTransit: x.in_transit === 1, overrideReason: x.override_reason, notes: x.notes, reversalReason: x.reversal_reason, baseCurrency: B.base().code,
      gl: [...B.J.glOf(x.out_journal_id), ...B.J.glOf(x.in_journal_id)], glNumbers: [B.J.journalNumber(x.out_journal_id), B.J.journalNumber(x.in_journal_id)].filter(Boolean) };
  }
  function list(ctx, q = {}) {
    const w = []; const p = [];
    const ids = ctx.access.allBranches ? null : ctx.access.branchIds();
    if (ids) { w.push(`(x.from_branch_id IN (${ids.map(() => '?').join(',') || 'NULL'}) OR x.to_branch_id IN (${ids.map(() => '?').join(',') || 'NULL'}))`); p.push(...ids, ...ids); }
    if (q.status) { w.push('x.status = ?'); p.push(String(q.status)); }
    if (B.DATE_RE.test(q.from || '')) { w.push('x.transfer_date >= ?'); p.push(q.from); }
    if (B.DATE_RE.test(q.to || '')) { w.push('x.transfer_date <= ?'); p.push(q.to); }
    if (q.q) { w.push("(x.number LIKE ? ESCAPE '\\' OR x.reference LIKE ? ESCAPE '\\')"); const s = '%' + String(q.q).slice(0, 60).replace(/[\\%_]/g, '\\$&') + '%'; p.push(s, s); }
    const rows = db.prepare(`SELECT x.*, f.code f_code, t.code t_code, cf.code f_cur, ct.code t_cur FROM trs_transfers x JOIN treasuries f ON f.id = x.from_treasury_id JOIN treasuries t ON t.id = x.to_treasury_id
      JOIN currencies cf ON cf.id = f.currency_id JOIN currencies ct ON ct.id = t.currency_id ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY x.transfer_date DESC, x.id DESC LIMIT 500`).all(...p);
    return { total: rows.length, items: rows.map((x) => ({ id: x.id, number: x.number, status: x.status, transferDate: x.transfer_date, fromCode: x.f_code, toCode: x.t_code, amount: x.amount,
      fromCurrency: x.f_cur, toAmount: x.to_amount, toCurrency: x.t_cur, feeAmount: x.fee_amount, inTransit: x.in_transit === 1, reference: x.reference })) };
  }
  return { create, update, approve, cancel, post, receive, reverse, get, list };
}

module.exports = { createTransfers };
