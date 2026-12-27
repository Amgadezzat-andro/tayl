'use strict';
const { HttpError } = require('./errors');

/**
 * [م8] كاتب قيود الوحدات الفرعية (مشترك بين المشتريات والخزينة): رأس القيد وسطوره في جداول الوحدة ثم services.ledger.post()
 * (origin subledger، عملات أجنبية بسعر المستند)، والعكس بمرآة كاملة، وصافي السطور لكل (حساب، مركز، عملة، سعر).
 * T = { journals, lines, sourceType, seriesDocType } — أسماء جداول الوحدة ومصدرها في الأستاذ وسلسلة ترقيم قيودها.
 */
function createJournalWriter(services, T) {
  const { db, decimal: D } = services;
  const base = () => services.ledger.baseCurrency();
  void HttpError;
  // ── القيود ──
  /**
   * صافي السطور لكل (حساب، مركز، عملة، سعر): المبلغان (الأصلي والأساسي) بإشارة. سطر صافيه الأصلي صفر وأساسه غير صفر يصبح سطرًا
   * بالعملة الأساسية؛ وإن اختلفت إشارتا الأصلي والأساسي تبقى السطور كما هي (لا دمج يفقد المعنى).
   */
  function netLines(lines) {
    const b = base();
    const groups = new Map();
    for (const l of lines) {
      if (D.isZero(l.debit || '0') && D.isZero(l.credit || '0') && D.isZero(l.debitFc || '0') && D.isZero(l.creditFc || '0')) continue;
      const k = `${l.accountId}|${l.costCenterId || 0}|${l.currencyId}|${l.rate}|${l.rateSource}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(l);
    }
    const out = [];
    for (const g of groups.values()) {
      const fc = D.sum(g.map((l) => D.sub(l.debitFc || '0', l.creditFc || '0')));
      const bs = D.sum(g.map((l) => D.sub(l.debit || '0', l.credit || '0')));
      const f = g[0];
      if (D.isZero(fc) && D.isZero(bs)) continue;
      if (D.isZero(fc)) {
        const a = D.canonical(D.abs(bs));
        out.push({ ...f, currencyId: b.id, rate: '1', rateSource: 'base', debitFc: D.isNegative(bs) ? '0' : a, creditFc: D.isNegative(bs) ? a : '0', debit: D.isNegative(bs) ? '0' : a, credit: D.isNegative(bs) ? a : '0' });
        continue;
      }
      if (D.isZero(bs) || D.isNegative(fc) !== D.isNegative(bs)) { out.push(...g); continue; }
      const af = D.canonical(D.abs(fc)); const ab = D.canonical(D.abs(bs));
      out.push(D.isNegative(fc) ? { ...f, debitFc: '0', creditFc: af, debit: '0', credit: ab } : { ...f, debitFc: af, creditFc: '0', debit: ab, credit: '0' });
    }
    return out;
  }
  /** سطر بالعملة الأساسية (مبلغ بإشارة: موجب مدين). */
  function baseLine(role, accountId, signed, costCenterId = null) {
    const a = D.canonical(D.abs(signed)); const b = base();
    const neg = D.isNegative(signed);
    return { role, accountId, costCenterId, currencyId: b.id, rate: '1', rateSource: 'base', debitFc: neg ? '0' : a, creditFc: neg ? a : '0', debit: neg ? '0' : a, credit: neg ? a : '0' };
  }
  /** سطر بعملة المستند: المبلغ الأصلي والأساسي بإشارة واحدة. */
  function fcLine(role, accountId, doc, fcSigned, baseSigned, costCenterId = null) {
    if (doc.rate_source === 'base') return baseLine(role, accountId, baseSigned, costCenterId);
    const neg = D.isNegative(fcSigned) || (D.isZero(fcSigned) && D.isNegative(baseSigned));
    const f = D.canonical(D.abs(fcSigned)); const a = D.canonical(D.abs(baseSigned));
    if (D.isZero(f)) return baseLine(role, accountId, baseSigned, costCenterId);
    return { role, accountId, costCenterId, currencyId: doc.currency_id, rate: doc.rate, rateSource: doc.rate_source, debitFc: neg ? '0' : f, creditFc: neg ? f : '0', debit: neg ? '0' : a, credit: neg ? a : '0' };
  }
  /** مركز التكلفة حسب سياسة الحساب: لا مركز لحساب لا يقبله؛ المطلوب يجب أن يُمرر. */
  function ccFor(accountId, cc) {
    const a = db.prepare('SELECT cost_center_policy p FROM accounts WHERE id = ?').get(accountId);
    return a && a.p === 'none' ? null : (cc || null);
  }

  /**
   * قيد مشتريات: الرأس والسطور ثم services.ledger.post() في المعاملة نفسها. يعيد { journalId, glNumber } أو null إن لا سطور.
   * [v1.3.0 B6] rawLines: سطور تُضاف كما هي بلا صافي (سطر مقابلة لقيد وحدة أخرى على الحساب نفسه — مثل حساب المورد مقابل سند الشيك —
   * يجب أن يبقى ظاهرًا فلا يذوب في سطور المستند). العكس مرآة حرفية لسطور القيد المحفوظة (وهي صافية أصلًا ⇒ لا تغيير للقيود القائمة).
   */
  function postJournal(ctx, { sourceKind, sourceId, branchId, date: onDate, description, lines, rawLines = [], reversesId = null }) {
    const rows = [...netLines(lines), ...rawLines].map((l) => ({ ...l, costCenterId: ccFor(l.accountId, l.costCenterId) }));
    if (!rows.length) return null;
    const jid = Number(db.prepare(`INSERT INTO ${T.journals} (source_kind, source_id, branch_id, entry_date, description, reverses_id, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(sourceKind, sourceId, branchId, onDate, String(description).slice(0, 300), reversesId, ctx.user.id).lastInsertRowid);
    const ins = db.prepare(`INSERT INTO ${T.lines} (journal_id, line_no, role, account_id, cost_center_id, currency_id, rate, rate_source, debit_fc, credit_fc, debit, credit)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    rows.forEach((l, i) => ins.run(jid, i + 1, l.role, l.accountId, l.costCenterId, l.currencyId, l.rate, l.rateSource, l.debitFc, l.creditFc, l.debit, l.credit));
    const saved = db.prepare(`SELECT * FROM ${T.lines} WHERE journal_id = ? ORDER BY line_no`).all(jid);
    const series = services.numbering.seriesFor(T.seriesDocType);
    const r = services.ledger.post(ctx, {
      sourceType: T.sourceType, sourceId: jid, docType: T.seriesDocType, seriesId: series.id, entryKind: 'normal', origin: 'subledger', allowForeign: true,
      branchId, date: onDate, description: String(description).slice(0, 300), futureDateConfirmed: false,
      lines: saved.map((l) => ({ lineNo: l.line_no, lineId: l.id, accountId: l.account_id, costCenterId: l.cost_center_id, currencyId: l.currency_id, rate: l.rate,
        rateSource: l.rate_source, rateId: null, debitFc: l.debit_fc, creditFc: l.credit_fc, debit: l.debit, credit: l.credit })),
      persist: (res) => db.prepare(`UPDATE ${T.journals} SET gl_number = ?, gl_total = ?, fiscal_period_id = ? WHERE id = ?`).run(res.number, res.totalBase, res.periodId, jid),
    });
    return { journalId: jid, glNumber: r.number };
  }
  /** قيد عكسي مرآة للأصل (نفس العملات والأسعار والمبالغ، الأطراف معكوسة) بتاريخ العكس. */
  function reverseJournal(ctx, journalId, { date: onDate, description }) {
    if (!journalId) return null;
    const j = db.prepare(`SELECT * FROM ${T.journals} WHERE id = ?`).get(journalId);
    const ls = db.prepare(`SELECT * FROM ${T.lines} WHERE journal_id = ? ORDER BY line_no`).all(journalId);
    return postJournal(ctx, { sourceKind: 'reversal', sourceId: j.id, branchId: j.branch_id, date: onDate, description: description || `عكس ${j.gl_number}`, reversesId: j.id, lines: [],
      rawLines: ls.map((l) => ({ role: l.role, accountId: l.account_id, costCenterId: l.cost_center_id, currencyId: l.currency_id, rate: l.rate, rateSource: l.rate_source,
        debitFc: l.credit_fc, creditFc: l.debit_fc, debit: l.credit, credit: l.debit })) });
  }
  const glOf = (journalId) => (journalId ? db.prepare(`SELECT l.*, a.code account_code, a.name_ar account_name_ar, a.name_en account_name_en, c.code currency_code
    FROM ${T.lines} l JOIN accounts a ON a.id = l.account_id JOIN currencies c ON c.id = l.currency_id WHERE l.journal_id = ? ORDER BY l.line_no`).all(journalId)
    .map((l) => ({ lineNo: l.line_no, role: l.role, accountId: l.account_id, accountCode: l.account_code, accountNameAr: l.account_name_ar, accountNameEn: l.account_name_en,
      costCenterId: l.cost_center_id, currency: l.currency_code, rate: l.rate, debitFc: l.debit_fc, creditFc: l.credit_fc, debit: l.debit, credit: l.credit })) : []);
  const journalNumber = (id) => (id ? (db.prepare(`SELECT gl_number FROM ${T.journals} WHERE id = ?`).get(id) || {}).gl_number || null : null);

  return { netLines, baseLine, fcLine, ccFor, postJournal, reverseJournal, glOf, journalNumber };
}

module.exports = { createJournalWriter };
