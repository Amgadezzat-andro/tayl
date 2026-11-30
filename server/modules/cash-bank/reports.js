'use strict';

/**
 * تقارير الخزينة والبنوك (20 تقريرًا) + لوحة الخزينة.
 *  - المصدر: دفتر الخزينة (trs_moves) المرتبط سطرًا بسطر بالأستاذ، والأستاذ نفسه لأرصدة الحسابات ولكشف القيود الخارجية.
 *  - لا رصيد مخزن ولا Number: كل جمع ورصيد بالمحرك العشري (dec_sum في SQL و services.decimal في JS).
 *  - نطاق الفروع: الخزائن المرئية فقط (ctx.access).
 */
function createReports(services, B, R) {
  const { db } = services;
  const { fail, D } = B;
  const Z = '0';
  const can = (ctx, p) => ctx.access.can(p);

  /** الخزائن المرئية (اختياريًا نوع/خزينة/فرع/عملة). */
  function treasuries(ctx, q = {}, kind = null) {
    const bf = ctx.access.sqlFilter('t.branch_id', q.branchId);
    const w = [bf.sql]; const p = [...bf.params];
    if (kind || ['cash', 'bank'].includes(q.kind)) { w.push('t.kind = ?'); p.push(kind || q.kind); }
    if (/^\d+$/.test(q.treasuryId || '')) { w.push('t.id = ?'); p.push(Number(q.treasuryId)); }
    if (/^\d+$/.test(q.currencyId || '')) { w.push('t.currency_id = ?'); p.push(Number(q.currencyId)); }
    return db.prepare(`SELECT t.*, c.code cur, b.code branch_code FROM treasuries t JOIN currencies c ON c.id = t.currency_id JOIN branches b ON b.id = t.branch_id
      WHERE ${w.join(' AND ')} ORDER BY t.kind, t.code`).all(...p);
  }
  const ids = (ts) => (ts.length ? ts.map((t) => t.id) : [0]);
  const inList = (n) => Array(n).fill('?').join(',');
  const range = (q) => {
    const to = B.DATE_RE.test(q.to || '') ? q.to : B.today();
    const from = B.DATE_RE.test(q.from || '') ? q.from : to.slice(0, 8) + '01';
    if (from > to) fail(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { from: 'AFTER_TO' } });
    return { from, to };
  };
  const tname = (t) => ({ ar: `${t.code} ${t.name_ar}`, en: `${t.code} ${t.name_en}` });
  const col = (key, label, type = 'text', extra = {}) => ({ key, label: 'trs.col.' + label, type, ...extra });

  // 1) الأرصدة: الدفتر، الأستاذ، الفرق، المتاح وحد المكشوف
  function balancesOf(ctx, q, kind) {
    const asOf = B.DATE_RE.test(q.asOf || q.to || '') ? (q.asOf || q.to) : B.today();
    const rows = treasuries(ctx, q, kind).map((t) => {
      const book = B.bookBalance(t.id, asOf); const gl = t.account_id ? B.ledgerBalance(t, asOf) : { fc: Z, base: Z };
      const pr = B.profile(t.id);
      const available = pr.allow_overdraft === 1 ? (pr.overdraft_limit == null ? null : D.canonical(D.add(gl.fc, pr.overdraft_limit))) : gl.fc;
      return { treasury: tname(t), kind: t.kind, currency: t.cur, branch: t.branch_code, book: book.fc, gl: gl.fc, difference: D.canonical(D.sub(gl.fc, book.fc)), glBase: gl.base,
        overdraftLimit: pr.allow_overdraft === 1 ? (pr.overdraft_limit ?? '∞') : null, available: available ?? '∞', isActive: t.is_active === 1 };
    });
    return { meta: { asOf }, columns: [col('treasury', 'treasury'), col('kind', 'kind', 'text', { i18n: 'trs.kind.' }), col('currency', 'currency'), col('branch', 'branch'),
      col('book', 'bookBalance', 'fc'), col('gl', 'glBalance', 'fc'), col('difference', 'externalDiff', 'fc'), col('available', 'available', 'fc'), col('overdraftLimit', 'overdraftLimit', 'fc'), col('glBase', 'baseBalance', 'amount')],
    rows, totals: { glBase: D.canonical(D.sum(rows.map((r) => r.glBase).concat([Z]))) } };
  }
  // 2/3) دفتر الخزينة/البنك: رصيد أول المدة + الحركات + الرصيد الجاري
  function book(kind) {
    return (ctx, q) => {
      const { from, to } = range(q);
      const ts = treasuries(ctx, q, kind);
      if (!/^\d+$/.test(q.treasuryId || '')) fail(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { treasuryId: 'REQUIRED' } });
      const t = ts[0];
      if (!t) fail(404, 'NOT_FOUND', 'غير موجود');
      const open = D.canonical(D.sub(B.bookBalance(t.id, from).fc, db.prepare(`SELECT dec_sum(CASE direction WHEN 'in' THEN amount_fc ELSE '-' || amount_fc END) s FROM trs_moves WHERE treasury_id = ? AND move_date = ?`).get(t.id, from).s || Z));
      let bal = open;
      const rows = [{ date: from, description: { ar: 'رصيد أول المدة', en: 'Opening balance' }, balance: open, currency: t.cur }];
      let tin = Z; let tout = Z;
      for (const m of db.prepare('SELECT * FROM trs_moves WHERE treasury_id = ? AND move_date BETWEEN ? AND ? ORDER BY move_date, id').all(t.id, from, to)) {
        bal = D.canonical(m.direction === 'in' ? D.add(bal, m.amount_fc) : D.sub(bal, m.amount_fc));
        if (m.direction === 'in') tin = D.add(tin, m.amount_fc); else tout = D.add(tout, m.amount_fc);
        rows.push({ date: m.move_date, source: m.source_kind, glNumber: m.gl_number, glSource: m.gl_source_type, reference: m.reference, description: m.description, legacy: m.legacy === 1 ? '✓' : '',
          in: m.direction === 'in' ? m.amount_fc : null, out: m.direction === 'out' ? m.amount_fc : null, balance: bal, currency: t.cur, moveId: m.id });
      }
      const gl = B.ledgerBalance(t, to).fc;
      return { meta: { from, to, currency: t.cur, treasury: tname(t) }, treasury: { id: t.id, code: t.code, currency: t.cur },
        columns: [col('date', 'date'), col('source', 'source', 'text', { i18n: 'trs.src.' }), col('glNumber', 'glNumber'), col('reference', 'reference'), col('description', 'description'),
          col('in', 'in', 'fc'), col('out', 'out', 'fc'), col('balance', 'balance', 'fc'), col('legacy', 'legacy')],
        rows, totals: { in: D.canonical(tin), out: D.canonical(tout), balance: bal }, closing: bal, glBalance: gl, externalDifference: D.canonical(D.sub(gl, bal)) };
    };
  }
  // 4/5) سجلات السندات (وسندات صرف الموردين من المشتريات ضمن الصرف)
  function vouchersReport(kind) {
    return (ctx, q) => {
      const { from, to } = range(q);
      const ts = treasuries(ctx, q); const tid = ids(ts);
      const rows = db.prepare(`SELECT v.*, t.code t_code, c.code cur FROM trs_vouchers v JOIN treasuries t ON t.id = v.treasury_id JOIN currencies c ON c.id = v.currency_id
        WHERE v.kind = ? AND v.status IN ('posted', 'reversed') AND v.voucher_date BETWEEN ? AND ? AND v.treasury_id IN (${inList(tid.length)}) ORDER BY v.voucher_date, v.id`).all(kind, from, to, ...tid)
        .map((v) => ({ date: v.voucher_date, number: v.number, treasury: v.t_code, party: v.party_name, purpose: v.purpose, method: v.method, reference: v.reference || v.cheque_no, status: v.status,
          currency: v.cur, amount: v.amount, base: v.base_amount, source: 'treasury' }));
      if (kind === 'payment') {
        for (const p of db.prepare(`SELECT p.*, t.code t_code, c.code cur, s.name_ar, s.code s_code FROM pur_payments p JOIN treasuries t ON t.id = p.treasury_id JOIN currencies c ON c.id = p.currency_id JOIN pur_suppliers s ON s.id = p.supplier_id
          WHERE p.status IN ('posted', 'reversed') AND p.pay_date BETWEEN ? AND ? AND p.treasury_id IN (${inList(tid.length)}) ORDER BY p.pay_date, p.id`).all(from, to, ...tid)) {
          rows.push({ date: p.pay_date, number: p.number, treasury: p.t_code, party: `${p.s_code} ${p.name_ar}`, purpose: 'سداد مورد', method: 'supplier', reference: p.reference, status: p.status,
            currency: p.cur, amount: p.amount, base: p.base_amount, source: 'purchasing' });
        }
        rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      }
      const live = rows.filter((r) => r.status === 'posted');
      return { meta: { from, to }, columns: [col('date', 'date'), col('number', 'number'), col('treasury', 'treasury'), col('party', 'party'), col('purpose', 'purpose'), col('method', 'method', 'text', { i18n: 'trs.method.' }),
        col('reference', 'reference'), col('status', 'status', 'text', { i18n: 'trs.status.' }), col('source', 'source', 'text', { i18n: 'trs.glsrc.' }), col('amount', 'amount', 'fc'), col('base', 'baseAmount', 'amount')],
      rows, totals: { base: D.canonical(D.sum(live.map((r) => r.base).concat([Z]))) } };
    };
  }
  // 6/7) التحويلات والتحويلات بالطريق
  function transfersReport(onlyTransit) {
    return (ctx, q) => {
      const { from, to } = range(q);
      const ts = treasuries(ctx, q); const tid = ids(ts);
      const w = onlyTransit ? "x.status = 'in_transit'" : "x.status IN ('in_transit', 'completed', 'reversed') AND x.transfer_date BETWEEN ? AND ?";
      const rows = db.prepare(`SELECT x.*, f.code f_code, tt.code t_code, cf.code f_cur, ct.code t_cur FROM trs_transfers x JOIN treasuries f ON f.id = x.from_treasury_id JOIN treasuries tt ON tt.id = x.to_treasury_id
        JOIN currencies cf ON cf.id = f.currency_id JOIN currencies ct ON ct.id = tt.currency_id WHERE ${w} AND (x.from_treasury_id IN (${inList(tid.length)}) OR x.to_treasury_id IN (${inList(tid.length)}))
        ORDER BY x.transfer_date, x.id`).all(...(onlyTransit ? [] : [from, to]), ...tid, ...tid)
        .map((x) => ({ date: x.transfer_date, number: x.number, from: x.f_code, to: x.t_code, status: x.status, amount: x.amount, currency: x.f_cur, toAmount: x.to_amount, toCurrency: x.t_cur,
          fee: x.fee_amount, reference: x.reference, days: onlyTransit ? Math.max(0, Math.round((Date.parse(B.today()) - Date.parse(x.transfer_date)) / 86400000)) : null }));
      return { meta: onlyTransit ? { asOf: B.today() } : { from, to }, columns: [col('date', 'date'), col('number', 'number'), col('from', 'fromTreasury'), col('to', 'toTreasury'),
        col('status', 'status', 'text', { i18n: 'trs.status.' }), col('amount', 'amount', 'fc'), col('toAmount', 'toAmount', 'fc', { curKey: 'toCurrency' }), col('fee', 'fee', 'fc'), col('reference', 'reference'),
        ...(onlyTransit ? [col('days', 'daysInTransit', 'int')] : [])], rows, totals: {} };
    };
  }
  // 8/9/10/11) الشيكات
  function chequesReport(mode) {
    return (ctx, q) => {
      const ts = treasuries(ctx, q); const tid = ids(ts);
      const w = [`c.treasury_id IN (${inList(tid.length)})`]; const p = [...tid];
      if (mode === 'collection') { w.push("c.direction = 'in' AND c.status IN ('received', 'under_collection')"); }
      if (mode === 'out') { w.push("c.direction = 'out'"); if (q.status) { w.push('c.status = ?'); p.push(String(q.status)); } else w.push("c.status IN ('issued', 'delivered', 'presented')"); }
      if (mode === 'due') { w.push("c.status IN ('received', 'under_collection', 'issued', 'delivered', 'presented')"); const to = B.DATE_RE.test(q.to || '') ? q.to : null; if (to) { w.push('coalesce(c.due_date, c.issue_date) <= ?'); p.push(to); } }
      if (mode === 'returned') { w.push("c.status IN ('rejected', 'returned', 'cancelled')"); }
      const rows = db.prepare(`SELECT c.*, t.code t_code, cu.code cur, v.number vno FROM trs_cheques c JOIN treasuries t ON t.id = c.treasury_id JOIN currencies cu ON cu.id = c.currency_id JOIN trs_vouchers v ON v.id = c.voucher_id
        WHERE ${w.join(' AND ')} ORDER BY coalesce(c.due_date, c.issue_date), c.id`).all(...p)
        .map((c) => ({ direction: c.direction, chequeNo: c.cheque_no, bank: c.bank_name, party: c.party_name, treasury: c.t_code, voucher: c.vno, issueDate: c.issue_date, dueDate: c.due_date,
          status: c.status, statusDate: c.status_date, reason: c.status_reason, currency: c.cur, amount: c.amount, base: c.base_amount,
          overdue: c.due_date && c.due_date < B.today() && ['received', 'under_collection', 'issued', 'delivered', 'presented'].includes(c.status) ? '✓' : '' }));
      return { meta: { asOf: B.today() }, columns: [col('direction', 'direction', 'text', { i18n: 'trs.dir.' }), col('chequeNo', 'chequeNo'), col('bank', 'bank'), col('party', 'party'), col('treasury', 'treasury'),
        col('voucher', 'voucher'), col('issueDate', 'issueDate'), col('dueDate', 'dueDate'), col('status', 'status', 'text', { i18n: 'trs.cheque.' }), col('statusDate', 'statusDate'),
        ...(mode === 'returned' ? [col('reason', 'reason')] : []), col('amount', 'amount', 'fc'), col('base', 'baseAmount', 'amount'), col('overdue', 'overdue')],
      rows, totals: { base: D.canonical(D.sum(rows.map((r) => r.base).concat([Z]))) } };
    };
  }
  // 12) سطور كشف غير مطابقة
  function unreconciled(ctx, q) {
    const tid = ids(treasuries(ctx, q, 'bank'));
    const rows = db.prepare(`SELECT l.*, t.code t_code, c.code cur FROM trs_statement_lines l JOIN treasuries t ON t.id = l.treasury_id JOIN currencies c ON c.id = t.currency_id
      WHERE l.treasury_id IN (${inList(tid.length)}) AND l.status IN ('unmatched', 'suggested', 'pending') ORDER BY l.line_date, l.id`).all(...tid)
      .map((l) => ({ date: l.line_date, treasury: l.t_code, description: l.description, reference: l.reference, amount: l.amount, currency: l.cur, status: l.status, reason: l.status_reason }));
    return { meta: { asOf: B.today() }, columns: [col('date', 'date'), col('treasury', 'treasury'), col('description', 'description'), col('reference', 'reference'), col('amount', 'amount', 'fc'),
      col('status', 'status', 'text', { i18n: 'trs.line.' }), col('reason', 'reason')], rows, totals: {} };
  }
  const clearedOf = (mid) => D.add(db.prepare('SELECT dec_sum(amount) a FROM trs_matches WHERE move_id = ? AND active = 1').get(mid).a || Z,
    db.prepare('SELECT dec_sum(amount) a FROM trs_clearances WHERE move_id = ? AND active = 1').get(mid).a || Z);
  // 13) بنود معلقة في الدفتر (إيداعات بالطريق ومدفوعات/شيكات لم تظهر في الكشف)
  function outstanding(ctx, q) {
    const asOf = B.DATE_RE.test(q.asOf || q.to || '') ? (q.asOf || q.to) : B.today();
    const ts = treasuries(ctx, q, 'bank'); const tid = ids(ts);
    const rows = [];
    for (const m of db.prepare(`SELECT m.*, t.code t_code, c.code cur FROM trs_moves m JOIN treasuries t ON t.id = m.treasury_id JOIN currencies c ON c.id = m.currency_id
      WHERE m.treasury_id IN (${inList(tid.length)}) AND m.move_date <= ? ORDER BY m.move_date, m.id`).all(...tid, asOf)) {
      const rem = D.sub(m.amount_fc, clearedOf(m.id));
      if (!D.gt(rem, Z)) continue;
      rows.push({ date: m.move_date, treasury: m.t_code, kind: m.direction === 'in' ? 'deposit_in_transit' : 'outstanding_payment', glNumber: m.gl_number, reference: m.reference, description: m.description,
        amount: D.canonical(rem), currency: m.cur, days: Math.max(0, Math.round((Date.parse(asOf) - Date.parse(m.move_date)) / 86400000)) });
    }
    return { meta: { asOf }, columns: [col('date', 'date'), col('treasury', 'treasury'), col('kind', 'itemKind', 'text', { i18n: 'trs.item.' }), col('glNumber', 'glNumber'), col('reference', 'reference'),
      col('description', 'description'), col('amount', 'amount', 'fc'), col('days', 'age', 'int')], rows, totals: {} };
  }
  // 14) سجل التسويات
  function reconciliations(ctx, q) {
    const tid = ids(treasuries(ctx, q, 'bank'));
    const rows = db.prepare(`SELECT r.*, t.code t_code, c.code cur, u.username approver FROM trs_recons r JOIN treasuries t ON t.id = r.treasury_id JOIN currencies c ON c.id = t.currency_id LEFT JOIN users u ON u.id = r.approved_by
      WHERE r.treasury_id IN (${inList(tid.length)}) ORDER BY r.as_of DESC, r.id DESC`).all(...tid).map((r) => {
      const s = r.status === 'approved' ? JSON.parse(r.summary) : R.summary(r);
      return { asOf: r.as_of, treasury: r.t_code, status: r.status, statementBalance: r.statement_balance, bookBalance: s.bookBalance, depositsInTransit: s.depositsInTransit, outstanding: s.outstanding,
        unexplained: s.unexplained, currency: r.cur, approvedBy: r.approver, approvedAt: r.approved_at, reopenReason: r.reopen_reason };
    });
    return { meta: {}, columns: [col('asOf', 'asOf'), col('treasury', 'treasury'), col('status', 'status', 'text', { i18n: 'trs.recon.' }), col('statementBalance', 'statementBalance', 'fc'),
      col('depositsInTransit', 'depositsInTransit', 'fc'), col('outstanding', 'outstanding', 'fc'), col('bookBalance', 'bookBalance', 'fc'), col('unexplained', 'unexplained', 'fc'),
      col('approvedBy', 'approvedBy'), col('approvedAt', 'approvedAt'), col('reopenReason', 'reopenReason')], rows, totals: {} };
  }
  /** قيود الأستاذ على حسابات الخزائن غير المرتبطة بحركات دفتر (قيود يومية يدوية، أرصدة افتتاحية…) — تُعرض منفصلة. */
  function externalEntries(t, from, to) {
    return db.prepare(`SELECT g.* FROM gl_entries g WHERE g.account_id = ? AND g.currency_id = ? AND g.branch_id = ? AND g.source_type <> 'carry_forward'
      ${from ? 'AND g.posting_date >= ?' : ''} ${to ? 'AND g.posting_date <= ?' : ''}
      AND NOT EXISTS (SELECT 1 FROM trs_moves m WHERE m.treasury_id = ? AND m.gl_source_type = g.source_type AND m.gl_source_id = g.source_id AND m.gl_number = g.doc_number)
      ORDER BY g.posting_date, g.id`).all(t.account_id, t.currency_id, t.branch_id, ...(from ? [from] : []), ...(to ? [to] : []), t.id);
  }
  // 15) مطابقة الدفتر مع الأستاذ
  function bookVsGl(ctx, q) {
    const asOf = B.DATE_RE.test(q.asOf || q.to || '') ? (q.asOf || q.to) : B.today();
    const rows = treasuries(ctx, q).filter((t) => t.account_id).map((t) => {
      const bk = B.bookBalance(t.id, asOf).fc; const gl = B.ledgerBalance(t, asOf).fc;
      const ext = D.canonical(D.sum(externalEntries(t, null, asOf).map((g) => D.sub(g.debit_fc, g.credit_fc)).concat([Z])));
      const unexplained = D.canonical(D.sub(D.sub(gl, bk), ext));
      return { treasury: tname(t), currency: t.cur, book: bk, external: ext, gl, unexplained, ok: D.isZero(unexplained) ? '✓' : '✗' };
    });
    return { meta: { asOf }, ok: rows.every((r) => r.ok === '✓'), columns: [col('treasury', 'treasury'), col('currency', 'currency'), col('book', 'bookBalance', 'fc'), col('external', 'externalEntries', 'fc'),
      col('gl', 'glBalance', 'fc'), col('unexplained', 'unexplained', 'fc'), col('ok', 'ok')], rows, totals: {} };
  }
  // 16) القيود الخارجية على حسابات الخزائن
  function externalGl(ctx, q) {
    const { from, to } = range(q);
    const rows = [];
    for (const t of treasuries(ctx, q).filter((x) => x.account_id)) {
      for (const g of externalEntries(t, from, to)) rows.push({ date: g.posting_date, treasury: t.code, glNumber: g.doc_number, source: g.source_type, kind: g.entry_kind, description: g.description,
        debit: g.debit_fc === '0' ? null : g.debit_fc, credit: g.credit_fc === '0' ? null : g.credit_fc, currency: t.cur });
    }
    rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    return { meta: { from, to }, columns: [col('date', 'date'), col('treasury', 'treasury'), col('glNumber', 'glNumber'), col('source', 'source', 'text', { i18n: 'trs.glsrc.' }),
      col('description', 'description'), col('debit', 'in', 'fc'), col('credit', 'out', 'fc')], rows, totals: {} };
  }
  // 17) التدفق النقدي حسب النشاط (من محرك القوائم المالية نفسه — لا حساب موازٍ)
  function cashFlow(ctx, q) {
    const { from, to } = range(q);
    const cf = services.financialStatements.cashFlow(ctx, { from, to, branch: q.branchId || 'all' });
    const v = (x) => (x && x.values ? x.values[0].value : Z);
    const rows = [{ activity: 'opening', amount: v(cf.openingCash) }];
    for (const s of cf.sections) {
      rows.push({ activity: s.key, amount: v(s) });
      if (s.nonCashAdjustment && !D.isZero(v(s.nonCashAdjustment))) rows.push({ activity: 'nonCashAdjustment', amount: v(s.nonCashAdjustment), indent: 1 });
    }
    rows.push({ activity: 'netChange', amount: v(cf.netChange) }, { activity: 'closing', amount: v(cf.closingCash) });
    return { meta: { from, to }, complete: cf.complete, issues: cf.issues, columns: [col('activity', 'activity', 'text', { i18n: 'trs.cf.' }), col('amount', 'amount', 'amount')], rows, totals: {} };
  }
  // 18) التوقع النقدي: الرصيد الحالي + الشيكات المستحقة الواردة − الصادرة + التحويلات بالطريق الواردة − سندات الصرف المعلقة (بالأساسية)
  function forecast(ctx, q) {
    const days = Math.min(Math.max(Number.parseInt(q.days, 10) || 30, 1), 365);
    const start = B.today();
    const end = new Date(Date.parse(start + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);
    const ts = treasuries(ctx, q); const tid = ids(ts);
    let bal = D.sum(ts.filter((t) => t.account_id).map((t) => B.ledgerBalance(t).base).concat([Z]));
    const ev = [];
    for (const c of db.prepare(`SELECT c.*, t.code t_code FROM trs_cheques c JOIN treasuries t ON t.id = c.treasury_id WHERE c.treasury_id IN (${inList(tid.length)})
      AND c.status IN ('received', 'under_collection', 'issued', 'delivered', 'presented') AND coalesce(c.due_date, c.issue_date) <= ?`).all(...tid, end)) {
      ev.push({ date: c.due_date && c.due_date > start ? c.due_date : start, kind: c.direction === 'in' ? 'cheque_in' : 'cheque_out', reference: c.cheque_no, treasury: c.t_code, amount: c.direction === 'in' ? c.base_amount : D.canonical(D.neg(c.base_amount)) });
    }
    for (const x of db.prepare(`SELECT x.*, t.code t_code FROM trs_transfers x JOIN treasuries t ON t.id = x.to_treasury_id WHERE x.status = 'in_transit' AND x.to_treasury_id IN (${inList(tid.length)})`).all(...tid)) {
      ev.push({ date: start, kind: 'transfer_in_transit', reference: x.number, treasury: x.t_code, amount: B.toBase(x.to_amount, x.to_rate) });
    }
    for (const v of db.prepare(`SELECT v.*, t.code t_code FROM trs_vouchers v JOIN treasuries t ON t.id = v.treasury_id WHERE v.kind = 'payment' AND v.status IN ('draft', 'submitted', 'approved') AND v.treasury_id IN (${inList(tid.length)})`).all(...tid)) {
      ev.push({ date: v.voucher_date > start ? v.voucher_date : start, kind: 'pending_payment', reference: v.purpose, treasury: v.t_code, amount: D.canonical(D.neg(B.toBase(v.amount, v.rate))) });
    }
    ev.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const rows = [{ date: start, kind: 'current', balance: D.canonical(bal) }];
    for (const e of ev) { bal = D.add(bal, e.amount); rows.push({ ...e, balance: D.canonical(bal) }); }
    return { meta: { from: start, to: end }, columns: [col('date', 'date'), col('kind', 'itemKind', 'text', { i18n: 'trs.fc.' }), col('treasury', 'treasury'), col('reference', 'reference'),
      col('amount', 'amount', 'amount'), col('balance', 'projected', 'amount')], rows, totals: {} };
  }
  // 19) السيولة اليومية: لكل يوم وعملة: أول اليوم، داخل، خارج، آخر اليوم
  function dailyLiquidity(ctx, q) {
    const { from, to } = range(q);
    const ts = treasuries(ctx, q); const tid = ids(ts);
    const curs = [...new Set(ts.map((t) => t.cur))];
    const rows = [];
    for (const cur of curs) {
      const tc = ts.filter((t) => t.cur === cur).map((t) => t.id);
      let bal = db.prepare(`SELECT dec_sum(CASE direction WHEN 'in' THEN amount_fc ELSE '-' || amount_fc END) s FROM trs_moves WHERE treasury_id IN (${inList(tc.length)}) AND move_date < ?`).get(...tc, from).s || Z;
      for (const d of db.prepare(`SELECT move_date d, dec_sum(CASE direction WHEN 'in' THEN amount_fc ELSE '0' END) i, dec_sum(CASE direction WHEN 'out' THEN amount_fc ELSE '0' END) o
        FROM trs_moves WHERE treasury_id IN (${inList(tc.length)}) AND move_date BETWEEN ? AND ? GROUP BY move_date ORDER BY move_date`).all(...tc, from, to)) {
        const close = D.canonical(D.sub(D.add(bal, d.i), d.o));
        rows.push({ date: d.d, currency: cur, opening: D.canonical(bal), in: d.i, out: d.o, closing: close });
        bal = close;
      }
    }
    void tid;
    return { meta: { from, to }, columns: [col('date', 'date'), col('currency', 'currency'), col('opening', 'opening', 'fc'), col('in', 'in', 'fc'), col('out', 'out', 'fc'), col('closing', 'closing', 'fc')], rows, totals: {} };
  }
  // 20) تجاوزات الرصيد المتاح المصرح بها (من سجل التدقيق)
  function overdrafts(ctx, q) {
    const { from, to } = range(q);
    const visible = new Set(treasuries(ctx, q).map((t) => String(t.id)));
    const rows = db.prepare(`SELECT * FROM audit_log WHERE action = 'treasury.overdraft_overridden' AND substr(occurred_at, 1, 10) BETWEEN ? AND ? ORDER BY id`).all(from, to)
      .filter((a) => visible.has(String(a.entity_id))).map((a) => { const d = JSON.parse(a.details || '{}'); return { date: a.occurred_at.slice(0, 16).replace('T', ' '), user: a.actor, treasury: d.treasury, document: d.document, available: d.available, requested: d.requested, after: d.after, reason: d.reason }; });
    return { meta: { from, to }, columns: [col('date', 'date'), col('user', 'user'), col('treasury', 'treasury'), col('document', 'document'), col('available', 'available', 'fc'),
      col('requested', 'requested', 'fc'), col('after', 'after', 'fc'), col('reason', 'reason')], rows, totals: {} };
  }

  // 13) الرسوم البنكية: سطور قيود الخزينة على حساب الرسوم (رسوم التحويلات ومسودات الكشف المرحّلة) بالأساسية
  function bankFees(ctx, q) {
    const { from, to } = range(q);
    const fees = B.settings().bank_fees_account_id;
    const bf = ctx.access.sqlFilter('j.branch_id', q.branchId);
    const rows = fees ? db.prepare(`SELECT j.entry_date, j.gl_number, j.description, j.source_kind, l.debit, l.credit FROM trs_gl_lines l JOIN trs_journals j ON j.id = l.journal_id
      WHERE l.account_id = ? AND j.gl_number IS NOT NULL AND j.entry_date BETWEEN ? AND ? AND ${bf.sql} ORDER BY j.entry_date, j.id`).all(fees, from, to, ...bf.params)
      .map((r) => ({ date: r.entry_date, glNumber: r.gl_number, source: r.source_kind, description: r.description, amount: D.canonical(D.sub(r.debit, r.credit)) })) : [];
    return { meta: { from, to }, columns: [col('date', 'date'), col('glNumber', 'glNumber'), col('source', 'source', 'text', { i18n: 'trs.jsrc.' }), col('description', 'description'), col('amount', 'amount', 'amount')],
      rows, totals: { amount: D.canonical(D.sum(rows.map((r) => r.amount).concat([Z]))) } };
  }
  // 14) أرصدة النقدية حسب العملة (خزائن + بنوك) بعملتها وبالأساسية
  function byCurrency(ctx, q) {
    const asOf = B.DATE_RE.test(q.asOf || q.to || '') ? (q.asOf || q.to) : B.today();
    const m = new Map();
    for (const t of treasuries(ctx, q).filter((x) => x.account_id)) {
      const g = B.ledgerBalance(t, asOf);
      const c = m.get(t.cur) || { currency: t.cur, cash: Z, bank: Z, total: Z, base: Z, count: 0 };
      c[t.kind] = D.canonical(D.add(c[t.kind], g.fc)); c.total = D.canonical(D.add(c.total, g.fc)); c.base = D.canonical(D.add(c.base, g.base)); c.count++;
      m.set(t.cur, c);
    }
    const rows = [...m.values()];
    return { meta: { asOf }, columns: [col('currency', 'currency'), col('count', 'accounts', 'int'), col('cash', 'cashBalance', 'fc'), col('bank', 'bankBalance', 'fc'), col('total', 'total', 'fc'), col('base', 'baseBalance', 'amount')],
      rows, totals: { base: D.canonical(D.sum(rows.map((r) => r.base).concat([Z]))) } };
  }
  // 12) الحركات غير المطابقة: سطور كشف بلا مطابقة + حركات دفتر بنكية لم تظهر في الكشف
  function unmatched(ctx, q) {
    const a = unreconciled(ctx, q); const b = outstanding(ctx, q);
    const rows = [...a.rows.map((r) => ({ ...r, side: 'statement' })), ...b.rows.map((r) => ({ date: r.date, treasury: r.treasury, description: r.description, reference: r.reference,
      amount: r.kind === 'outstanding_payment' ? D.canonical(D.neg(r.amount)) : r.amount, currency: r.currency, status: r.kind, side: 'book' }))]
      .sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
    return { meta: { asOf: b.meta.asOf }, columns: [col('side', 'side', 'text', { i18n: 'trs.side.' }), col('date', 'date'), col('treasury', 'treasury'), col('description', 'description'),
      col('reference', 'reference'), col('amount', 'amount', 'fc'), col('status', 'status', 'text', { i18n: 'trs.line.' })], rows, totals: {} };
  }
  // 20) لوحة مؤشرات الخزينة كتقرير قابل للطباعة والتصدير
  function dashboardReport(ctx, q) {
    const d = dashboard(ctx, q);
    const rows = [
      ...d.balances.map((b) => ({ kpi: 'balance', label: b.currency, value: b.base })),
      ...d.cheques.map((c) => ({ kpi: 'cheques_' + c.direction, label: String(c.count), value: c.base })),
      { kpi: 'in_transit', label: String(d.inTransit), value: null }, { kpi: 'pending_payments', label: String(d.pendingPayments), value: null },
      { kpi: 'open_recons', label: String(d.openReconciliations), value: null }, { kpi: 'unmatched_lines', label: String(d.unmatchedLines), value: null },
      ...d.alerts.map((a) => ({ kpi: 'alert', label: `${a.code}${a.treasury ? ' — ' + a.treasury : ''}`, value: null })),
    ];
    return { meta: { asOf: d.today }, columns: [col('kpi', 'kpi', 'text', { i18n: 'trs.kpi.' }), col('label', 'detail'), col('value', 'baseAmount', 'amount')], rows, totals: {} };
  }

  // التقارير العشرون المطلوبة بالترتيب، ثم تقارير مساندة إضافية
  const REPORTS = {
    'cash-balances': (ctx, q) => balancesOf(ctx, q, 'cash'), 'bank-balances': (ctx, q) => balancesOf(ctx, q, 'bank'), 'cash-book': book('cash'), 'bank-book': book('bank'),
    receipts: vouchersReport('receipt'), payments: vouchersReport('payment'), transfers: transfersReport(false), 'cheques-in': chequesReport('collection'),
    'rejected-cheques': chequesReport('returned'), 'cheques-out': chequesReport('out'), reconciliations, unmatched, 'bank-fees': bankFees, 'by-currency': byCurrency,
    'book-vs-gl': bookVsGl, 'external-gl': externalGl, 'cash-flow': cashFlow, forecast, 'daily-liquidity': dailyLiquidity, dashboard: dashboardReport,
    // مساندة
    'in-transit': transfersReport(true), 'cheques-due': chequesReport('due'), outstanding, 'statement-lines': unreconciled, overdrafts,
  };
  function run(ctx, name, q = {}) {
    const fn = REPORTS[name];
    if (!fn) fail(404, 'NOT_FOUND', 'تقرير غير موجود');
    if (!can(ctx, 'treasury_reports.view')) fail(403, 'FORBIDDEN', 'لا تملك صلاحية تنفيذ هذه العملية', { permission: 'treasury_reports.view' });
    const r = fn(ctx, q);
    r.report = name; r.baseCurrency = B.base().code; r.generatedAt = new Date().toISOString();
    const sc = ctx.access.scope(q.branchId && q.branchId !== 'all' ? q.branchId : 'all');
    r.scope = { all: sc.all, branches: sc.all ? [] : db.prepare(`SELECT code FROM branches WHERE id IN (${(sc.ids || []).map(() => '?').join(',') || 'NULL'}) ORDER BY code`).all(...(sc.ids || [])).map((b) => b.code) };
    return r;
  }
  function table(r, lang) {
    const t = (k, v) => services.i18n.t(lang, k, v);
    const fmt = (c, v, row) => {
      if (v == null || v === '') return '';
      if (v === '∞') return '∞';
      if (c.type === 'amount') return D.format(v, 'amount', r.baseCurrency);
      if (c.type === 'fc') return D.format(v, 'amount', row[c.curKey || 'currency'] || r.baseCurrency);
      if (c.type === 'int') return String(v);
      if (v && typeof v === 'object' && 'ar' in v) return lang === 'ar' ? v.ar : v.en;
      if (c.i18n) return t(c.i18n + v);
      return String(v);
    };
    const isNum = (c) => ['amount', 'fc', 'int'].includes(c.type);
    const header = r.columns.map((c) => t(c.label));
    const rows = r.rows.map((row) => r.columns.map((c) => fmt(c, row[c.key], row)));
    const xrows = r.rows.map((row) => r.columns.map((c) => (isNum(c) && row[c.key] != null && row[c.key] !== '' && row[c.key] !== '∞' ? { num: String(row[c.key]) } : fmt(c, row[c.key], row))));
    if (Object.keys(r.totals || {}).length) {
      const cur = r.meta && r.meta.currency;
      rows.push(r.columns.map((c, i) => (i === 0 ? t('trs.total') : r.totals[c.key] != null ? fmt(c, r.totals[c.key], { currency: cur }) : '')));
      xrows.push(r.columns.map((c, i) => (i === 0 ? t('trs.total') : r.totals[c.key] != null ? { num: r.totals[c.key] } : '')));
    }
    const company = services.company.get() || {};
    const m = r.meta || {};
    const meta = [
      `${t('fs.company')}: ${lang === 'ar' ? company.nameAr || company.name_ar || '' : company.nameEn || company.name_en || ''}`,
      `${t('fs.branches')}: ${r.scope.all ? t('ledger.allBranches') : r.scope.branches.join(' / ')}`,
      ...(m.treasury ? [`${t('trs.col.treasury')}: ${lang === 'ar' ? m.treasury.ar : m.treasury.en}`] : []),
      ...(m.from || m.to ? [`${t('fs.period')}: ${m.from || '…'} → ${m.to || '…'}`] : []), ...(m.asOf ? [`${t('fs.asOf')}: ${m.asOf}`] : []),
      `${t('fs.currency')}: ${m.currency || r.baseCurrency}`, `${t('fs.issuedAt')}: ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC`,
    ];
    return { title: t('trs.report.' + r.report), meta, columns: header, rows, xrows };
  }

  /** لوحة الخزينة: أرصدة حسب العملة، الشيكات المستحقة، التحويلات بالطريق، التسويات المفتوحة والتنبيهات. */
  function dashboard(ctx, q = {}) {
    const ts = treasuries(ctx, q); const tid = ids(ts);
    const byCur = new Map(); const alerts = [];
    for (const t of ts.filter((x) => x.account_id)) {
      const gl = B.ledgerBalance(t); const pr = B.profile(t.id);
      const c = byCur.get(t.cur) || { currency: t.cur, cash: Z, bank: Z, base: Z };
      c[t.kind] = D.canonical(D.add(c[t.kind], gl.fc)); c.base = D.canonical(D.add(c.base, gl.base)); byCur.set(t.cur, c);
      if (D.isNegative(gl.fc)) alerts.push({ code: pr.allow_overdraft === 1 ? 'OVERDRAFT_USED' : 'NEGATIVE_BALANCE', treasury: t.code, balance: gl.fc, currency: t.cur });
      const bk = B.bookBalance(t.id).fc;
      if (!D.eq(bk, gl.fc)) alerts.push({ code: 'BOOK_GL_DIFFERENCE', treasury: t.code, book: bk, gl: gl.fc, currency: t.cur });
    }
    const today = B.today();
    const soon = new Date(Date.parse(today + 'T00:00:00Z') + 7 * 86400000).toISOString().slice(0, 10);
    const ch = db.prepare(`SELECT direction, count(*) n, dec_sum(base_amount) b, sum(CASE WHEN due_date < ? THEN 1 ELSE 0 END) overdue FROM trs_cheques WHERE treasury_id IN (${inList(tid.length)})
      AND status IN ('received', 'under_collection', 'issued', 'delivered', 'presented') AND coalesce(due_date, issue_date) <= ? GROUP BY direction`).all(today, ...tid, soon);
    const transit = db.prepare(`SELECT count(*) n FROM trs_transfers WHERE status = 'in_transit' AND (from_treasury_id IN (${inList(tid.length)}) OR to_treasury_id IN (${inList(tid.length)}))`).get(...tid, ...tid).n;
    const pendingPay = db.prepare(`SELECT count(*) n FROM trs_vouchers WHERE kind = 'payment' AND status = 'submitted' AND treasury_id IN (${inList(tid.length)})`).get(...tid).n;
    const openRecons = db.prepare(`SELECT count(*) n FROM trs_recons WHERE status = 'open' AND treasury_id IN (${inList(tid.length)})`).get(...tid).n;
    const unmatched = db.prepare(`SELECT count(*) n FROM trs_statement_lines WHERE status IN ('unmatched', 'suggested', 'pending') AND treasury_id IN (${inList(tid.length)})`).get(...tid).n;
    const lastRecon = db.prepare(`SELECT t.code, max(r.as_of) d FROM treasuries t LEFT JOIN trs_recons r ON r.treasury_id = t.id AND r.status = 'approved' WHERE t.kind = 'bank' AND t.id IN (${inList(tid.length)}) GROUP BY t.id`).all(...tid);
    for (const r of lastRecon) if (!r.d || r.d < new Date(Date.parse(today + 'T00:00:00Z') - 45 * 86400000).toISOString().slice(0, 10)) alerts.push({ code: 'RECON_OVERDUE', treasury: r.code, lastReconciled: r.d });
    const s = B.settings();
    if (!s.cheques_in_account_id || !s.cheques_out_account_id || !s.transit_account_id) alerts.push({ code: 'ACCOUNTING_SETTINGS_MISSING' });
    return { baseCurrency: B.base().code, today, balances: [...byCur.values()], cheques: ch.map((c) => ({ direction: c.direction, count: c.n, base: c.b || Z, overdue: c.overdue })),
      inTransit: transit, pendingPayments: pendingPay, openReconciliations: openRecons, unmatchedLines: unmatched, alerts, treasuries: ts.length };
  }
  return { run, table, dashboard, REPORTS: Object.keys(REPORTS), externalEntries };
}

module.exports = { createReports };
