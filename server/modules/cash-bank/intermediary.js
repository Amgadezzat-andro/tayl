'use strict';
const { HttpError } = require('../../core/errors');
const { createJournalWriter } = require('../../core/subledger-journal');

/**
 * [v1.2.1 FIX-05] حماية الحسابات الوسيطة للخزينة وإجراء تغييرها الموثق.
 *
 * دفاتر الشيكات والتحويلات بالطريق لا تحفظ الحساب في كل بند؛ كل حركة لاحقة (تحصيل/صرف/رفض/استلام تحويل) تقرأ الحساب من الإعداد
 * الحالي. فتغيير الحساب مع وجود بنود مفتوحة كان يترك رصيدها في الحساب القديم وينشئ رصيدًا معاكسًا في الجديد.
 *
 * القاعدة (في الخادم — لا تتجاوزها الواجهة ولا الاستدعاء المباشر للـ API):
 *   - لا بنود مفتوحة ولا رصيد في الأستاذ على الحساب القديم ⇒ التغيير مسموح ويُسجَّل (من/إلى، السبب، المستخدم، التاريخ).
 *   - غير ذلك ⇒ يُرفض (INTERMEDIARY_HAS_OPEN_ITEMS) إلا بإجراء النقل الموثق: transferBalances = true + سبب ⇒ قيد نقل لكل فرع
 *     (مصدر الأستاذ treasury_adjustment) ينقل رصيد الحساب القديم بكل عملة إلى الجديد بتاريخ اليوم، ثم يُغيَّر الإعداد في المعاملة نفسها.
 *     التاريخ السابق لا يُمس: كل الحركات السابقة تبقى على الحساب القديم، والنقل حركة جديدة موثقة.
 */
const SETTINGS = {
  cheques_in_account_id: { role: 'cheques_in', items: (db) => db.prepare("SELECT count(*) n FROM trs_cheques WHERE direction = 'in' AND status IN ('received', 'under_collection')").get().n },
  cheques_out_account_id: { role: 'cheques_out', items: (db) => db.prepare("SELECT count(*) n FROM trs_cheques WHERE direction = 'out' AND status IN ('issued', 'delivered', 'presented')").get().n },
  transit_account_id: { role: 'transit', items: (db) => db.prepare("SELECT count(*) n FROM trs_transfers WHERE status = 'in_transit'").get().n },
  unallocated_account_id: { role: 'unallocated', items: (db) => db.prepare(`SELECT count(*) n FROM trs_cheques c JOIN trs_vouchers v ON v.id = c.voucher_id
    WHERE v.unallocated = 1 AND c.direction = 'in' AND c.status IN ('received', 'under_collection')`).get().n },
};

function createIntermediary(services, B) {
  const { db, decimal: D, audit } = services;
  const J = createJournalWriter(services, { journals: 'trs_acct_journals', lines: 'trs_acct_gl_lines', sourceType: 'treasury_adjustment', seriesDocType: 'trs_account_transfer' });
  const fail = (status, code, message, details) => { throw new HttpError(status, code, message, details); };

  /** أرصدة حساب في الأستاذ لكل (فرع، عملة) — كل المصادر عدا الترحيل الافتتاحي للسنة التالية. */
  function balances(accountId) {
    return db.prepare(`SELECT g.branch_id, b.code branch, g.currency_id, c.code currency, dec_sum(g.debit_fc) dfc, dec_sum(g.credit_fc) cfc, dec_sum(g.debit) d, dec_sum(g.credit) cr
      FROM gl_entries g JOIN branches b ON b.id = g.branch_id JOIN currencies c ON c.id = g.currency_id WHERE g.account_id = ? AND g.source_type <> 'carry_forward'
      GROUP BY g.branch_id, g.currency_id ORDER BY g.branch_id, g.currency_id`).all(accountId)
      .map((r) => ({ branchId: r.branch_id, branch: r.branch, currencyId: r.currency_id, currency: r.currency, fc: D.canonical(D.sub(r.dfc, r.cfc)), base: D.canonical(D.sub(r.d, r.cr)) }))
      .filter((r) => !D.isZero(r.fc) || !D.isZero(r.base));
  }
  function openState(col, accountId) {
    const items = SETTINGS[col].items(db);
    const bals = accountId ? balances(accountId) : [];
    // أي رصيد في أي فرع (ولو كان صافيه عبر الفروع صفرًا، كبواقي التحويل بين فرعين) يبقى على الحساب القديم إن تغيّر دون نقل
    // ⇒ لا تغيير إلا بنقل موثق ينقل رصيد كل فرع
    return { openItems: items, balances: bals, open: items > 0 || bals.length > 0 };
  }

  /** سطر نقل بعملة الرصيد (السعر الضمني = الأساسي ÷ الأصلي، مصدره manual موثق) أو بالأساسية. */
  function line(role, accountId, r, sign) {
    const fc = sign > 0 ? r.fc : D.canonical(D.neg(r.fc)); const bs = sign > 0 ? r.base : D.canonical(D.neg(r.base));
    const base = services.ledger.baseCurrency();
    if (r.currencyId === base.id || D.isZero(r.fc)) return J.baseLine(role, accountId, bs);
    if (D.isZero(r.base) || D.isNegative(r.fc) !== D.isNegative(r.base)) fail(409, 'INTERMEDIARY_TRANSFER_UNSUPPORTED', 'رصيد بعملة أجنبية بإشارتين مختلفتين (أصلي/أساسي)؛ سوِّ فروق العملة أولًا', { currency: r.currency, branch: r.branch });
    const rate = D.commit(D.div(D.abs(r.base), D.abs(r.fc)), 'fx_rate');
    return J.fcLine(role, accountId, { currency_id: r.currencyId, rate, rate_source: 'manual' }, fc, bs);
  }

  /**
   * يُستدعى داخل معاملة تحديث الإعدادات لكل حساب وسيط يتغير. يعيد سجل التغيير (يُكتب بعد نجاح التحديث).
   * opts = { transferBalances, reason }
   */
  function prepareChange(ctx, col, fromId, toId, opts) {
    const st = openState(col, fromId);
    const reason = opts.reason ? String(opts.reason).trim() : '';
    if (!fromId || !st.open) return { col, fromId, toId, st, journals: [], reason: reason || 'تغيير حساب بلا بنود مفتوحة', date: null };
    if (!opts.transferBalances) {
      fail(409, 'INTERMEDIARY_HAS_OPEN_ITEMS', 'لا يمكن تغيير الحساب الوسيط وعليه بنود مفتوحة أو رصيد غير مسوّى؛ سوِّ البنود أولًا أو استخدم «نقل الرصيد الموثق» بسبب', {
        setting: col, openItems: st.openItems, balances: st.balances.map((b) => ({ branch: b.branch, currency: b.currency, amount: b.fc, base: b.base })) });
    }
    if (reason.length < 3) fail(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { reason: 'REQUIRED' } });
    if (!toId) fail(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { [col]: 'REQUIRED_WITH_OPEN_ITEMS' } });
    const date = B.today();
    const role = SETTINGS[col].role;
    const journals = [];
    for (const branchId of [...new Set(st.balances.map((b) => b.branchId))]) {
      const rows = st.balances.filter((b) => b.branchId === branchId);
      B.preflight(ctx, branchId, date, { reason, docLabel: `account transfer ${role}` });
      const lines = [];
      for (const r of rows) lines.push(line('to_account', toId, r, 1), line('from_account', fromId, r, -1));
      const j = J.postJournal(ctx, { sourceKind: 'account_transfer', sourceId: 0, branchId, date, description: `نقل رصيد الحساب الوسيط (${role}) — ${reason}`.slice(0, 300), lines });
      if (j) journals.push(j.glNumber);
    }
    return { col, fromId, toId, st, journals, reason, date };
  }
  /** سجل التغيير + التدقيق (المستخدم، التاريخ، السبب، البنود، القيود). */
  function record(ctx, ch) {
    const acc = (id) => (id ? (db.prepare('SELECT code FROM accounts WHERE id = ?').get(id) || {}).code : null);
    const openItems = { items: ch.st.openItems, balances: ch.st.balances.map((b) => ({ branch: b.branch, currency: b.currency, amount: b.fc, base: b.base })) };
    db.prepare('INSERT INTO trs_account_changes (setting, from_account_id, to_account_id, transfer_date, reason, open_items, journals, changed_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ch.col, ch.fromId ?? null, ch.toId ?? null, ch.date, ch.reason, JSON.stringify(openItems), JSON.stringify(ch.journals), ctx.user.id);
    audit.fromCtx(ctx, { action: ch.journals.length ? 'treasury.intermediary_transferred' : 'treasury.intermediary_changed', source: 'cash-bank', entityType: 'trs_settings', entityId: 1,
      details: { setting: ch.col, from: acc(ch.fromId), to: acc(ch.toId), reason: ch.reason, openItems, journals: ch.journals, date: ch.date } });
  }
  function history() {
    return db.prepare(`SELECT h.*, f.code from_code, t.code to_code, u.username FROM trs_account_changes h LEFT JOIN accounts f ON f.id = h.from_account_id LEFT JOIN accounts t ON t.id = h.to_account_id
      LEFT JOIN users u ON u.id = h.changed_by ORDER BY h.id DESC LIMIT 200`).all()
      .map((r) => ({ id: r.id, setting: r.setting, from: r.from_code, to: r.to_code, date: r.transfer_date, reason: r.reason, openItems: JSON.parse(r.open_items), journals: JSON.parse(r.journals), by: r.username, at: r.changed_at }));
  }
  /** سلامة: كل قيد نقل بسطوره في الأستاذ. */
  function integrity() {
    return db.prepare(`SELECT j.id, j.gl_number FROM trs_acct_journals j WHERE j.gl_number IS NOT NULL AND (SELECT count(*) FROM trs_acct_gl_lines l WHERE l.journal_id = j.id)
      <> (SELECT count(*) FROM gl_entries g WHERE g.source_type = 'treasury_adjustment' AND g.source_id = j.id)`).all().map((r) => ({ type: 'TREASURY_ADJUSTMENT_LEDGER_MISMATCH', journalId: r.id, number: r.gl_number }));
  }
  return { SETTINGS, openState, prepareChange, record, history, integrity, J };
}

module.exports = { createIntermediary, SETTINGS };
