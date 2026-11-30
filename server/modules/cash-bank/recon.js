'use strict';
const crypto = require('node:crypto');
const { inTransaction } = require('../../core/db');
const { validator } = require('../../core/validate');
const { readSheet } = require('../../core/xlsx');

/**
 * كشوف الحساب البنكية والتسوية البنكية.
 *  الاستيراد: CSV (فاصل آلي , ; tab) أو Excel ⇒ معاينة كل الصفوف وأخطائها (التاريخ، المبلغ بالمحرك العشري) قبل الحفظ؛ الحفظ فقط بلا أخطاء
 *  وبمطابقة رصيد أول + مجموع الحركات = رصيد آخر المدة. بصمة الملف وبصمة كل حركة تمنعان استيراد الكشف أو حركاته مرتين.
 *  التسوية (جلسة مفتوحة واحدة لكل حساب): اقتراحات آلية (المبلغ والاتجاه والتاريخ ±أيام والمرجع) — لا تُعتمد إلا عند احتمال واحد؛
 *  مطابقة يدوية وجزئية ومجمعة/مقسمة (القاعدة تمنع تجاوز السطر أو الحركة)، استبعاد/تعليق بسبب، مسودة سند لحركة غير مسجلة (لا ترحيل آلي)،
 *  ومقاصة حركات دفتر منعكسة في رصيد أول مدة الكشف بسبب موثق. الاعتماد فقط بلا فرق غير مفسر وبلا سطور غير مطابقة؛ بعده لا تعديل،
 *  وإعادة الفتح بصلاحية وسبب إن كانت فترة تاريخ التسوية مفتوحة.
 */
function createRecon(services, B, V) {
  const { db, audit } = services;
  const { fail, need, field, D } = B;
  const stamp = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

  // ── قراءة الملف ──
  function parseCsv(text) {
    const first = text.split(/\r?\n/, 1)[0] || '';
    const delim = [',', ';', '\t'].map((d) => [d, first.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
    const rows = []; let row = []; let cell = ''; let q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
      if (ch === '"') q = true;
      else if (ch === delim) { row.push(cell); cell = ''; }
      else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
      else cell += ch;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
  }
  function readFile(body) {
    const d = validator(body).oneOf('format', ['csv', 'xlsx'], { required: true }).str('fileName', { max: 200 }).done();
    if (typeof body.content !== 'string' || !body.content.length || body.content.length > 12 * 1024 * 1024) throw field('content', 'REQUIRED');
    const buf = Buffer.from(body.content, 'base64');
    let rows;
    if (d.format === 'csv') rows = parseCsv(buf.toString('utf8').replace(/^﻿/, ''));
    else { try { rows = readSheet(buf).map((r) => r.map((c) => (c == null ? '' : String(c)))).filter((r) => r.some((c) => c.trim() !== '')); } catch { throw field('content', 'INVALID_XLSX'); } }
    if (rows.length < 2) throw field('content', 'EMPTY');
    if (rows.length > 20001) throw field('content', 'TOO_MANY_ROWS');
    return { header: rows[0].map((h) => String(h).trim()), rows: rows.slice(1), hash: crypto.createHash('sha256').update(buf).digest('hex'), fileName: d.fileName || null };
  }
  function parseDate(s, fmt) {
    const v = String(s || '').trim();
    let y; let m; let dd;
    if (fmt === 'DD/MM/YYYY' || fmt === 'MM/DD/YYYY') {
      const p = v.split(/[/.-]/); if (p.length !== 3) return null;
      [dd, m, y] = fmt === 'DD/MM/YYYY' ? p : [p[1], p[0], p[2]];
    } else { const p = v.slice(0, 10).split('-'); if (p.length !== 3) return null; [y, m, dd] = p; }
    const iso = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
    const t = Date.parse(iso + 'T00:00:00Z');
    return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === iso ? iso : null;
  }
  function parseAmount(s) {
    let v = String(s ?? '').trim().replace(/\s/g, '');
    if (!v) return null;
    let neg = false;
    if (/^\(.*\)$/.test(v)) { neg = true; v = v.slice(1, -1); }
    if (v.startsWith('-')) { neg = !neg; v = v.slice(1); }
    if (v.includes(',') && v.includes('.')) v = v.replace(/,/g, '');   // فواصل آلاف
    else if (/^\d{1,3}(,\d{3})+$/.test(v)) v = v.replace(/,/g, '');
    if (!/^\d+(\.\d+)?$/.test(v)) return undefined;
    try { const x = D.toStorage(D.parse(v), 'amount'); return D.isZero(x) ? '0' : (neg ? D.canonical(D.neg(x)) : x); } catch { return undefined; }
  }
  /** المعاينة: كل الصفوف بأخطائها حسب ربط الأعمدة؛ لا كتابة. */
  function preview(ctx, body) {
    need(ctx, 'treasury_reconciliation.import');
    const t = B.treasury(ctx, body && body.treasuryId);
    if (t.kind !== 'bank') throw field('treasuryId', 'NOT_A_BANK');
    const f = readFile(body);
    const map = body.mapping || {};
    const col = (k) => (map[k] == null || map[k] === '' ? -1 : (Number.isInteger(map[k]) ? map[k] : f.header.indexOf(String(map[k]))));
    const c = { date: col('date'), description: col('description'), reference: col('reference'), amount: col('amount'), debit: col('debit'), credit: col('credit') };
    if (c.date < 0) throw field('mapping', 'DATE_COLUMN_REQUIRED');
    if (c.amount < 0 && (c.debit < 0 || c.credit < 0)) throw field('mapping', 'AMOUNT_COLUMNS_REQUIRED');
    const fmt = ['YYYY-MM-DD', 'DD/MM/YYYY', 'MM/DD/YYYY'].includes(body.dateFormat) ? body.dateFormat : 'YYYY-MM-DD';
    const seen = new Map();
    const lines = f.rows.map((r, i) => {
      const errors = [];
      const date = parseDate(r[c.date], fmt); if (!date) errors.push('DATE');
      let amount;
      if (c.amount >= 0) amount = parseAmount(r[c.amount]);
      else { const dr = parseAmount(r[c.debit]); const cr = parseAmount(r[c.credit]); amount = dr === undefined || cr === undefined ? undefined : (cr && cr !== '0' ? cr : dr && dr !== '0' ? D.canonical(D.neg(dr)) : '0'); }
      if (amount === undefined || amount === null) errors.push('AMOUNT'); else if (amount === '0') errors.push('ZERO');
      const reference = c.reference >= 0 ? String(r[c.reference] || '').trim().slice(0, 80) || null : null;
      const description = c.description >= 0 ? String(r[c.description] || '').trim().slice(0, 300) || null : null;
      const k = `${date}|${amount}|${reference || ''}|${description || ''}`; const occ = (seen.get(k) || 0) + 1; seen.set(k, occ);
      const hash = crypto.createHash('sha256').update(`${t.id}|${k}|${occ}`).digest('hex');
      const dup = !errors.length && db.prepare('SELECT 1 FROM trs_statement_lines WHERE treasury_id = ? AND line_hash = ?').get(t.id, hash) ? 'ALREADY_IMPORTED' : null;
      if (dup) errors.push(dup);
      return { row: i + 2, date, amount: amount || null, reference, description, hash, errors };
    });
    const ok = lines.every((l) => !l.errors.length);
    const total = ok ? D.canonical(D.sum(lines.map((l) => l.amount))) : null;
    const fileDup = db.prepare('SELECT id FROM trs_statements WHERE treasury_id = ? AND file_hash = ?').get(t.id, f.hash);
    return { header: f.header, lines, ok: ok && !fileDup, fileAlreadyImported: !!fileDup, total, hash: f.hash, fileName: f.fileName,
      periodFrom: ok ? lines.map((l) => l.date).sort()[0] : null, periodTo: ok ? lines.map((l) => l.date).sort().pop() : null };
  }
  function importStatement(ctx, body) {
    need(ctx, 'treasury_reconciliation.import');
    const opening = B.dec(body.openingBalance, 'amount', 'openingBalance', { signed: true });
    const closing = B.dec(body.closingBalance, 'amount', 'closingBalance', { signed: true });
    return B.once(ctx, body.idempotencyKey, 'statement.import', () => {
      const pv = preview(ctx, body);
      if (pv.fileAlreadyImported) fail(409, 'STATEMENT_ALREADY_IMPORTED', 'الكشف نفسه مستورد من قبل');
      const bad = pv.lines.filter((l) => l.errors.length);
      if (bad.length) fail(409, bad.some((l) => l.errors.includes('ALREADY_IMPORTED')) ? 'STATEMENT_LINES_ALREADY_IMPORTED' : 'STATEMENT_INVALID', 'في الكشف أخطاء أو حركات مستوردة من قبل', { rows: bad.slice(0, 50).map((l) => ({ row: l.row, errors: l.errors })) });
      if (!D.eq(D.add(opening, pv.total), closing)) fail(409, 'STATEMENT_BALANCE_MISMATCH', 'رصيد أول المدة + مجموع الحركات ≠ رصيد آخر المدة', { opening, total: pv.total, closing });
      const from = body.periodFrom && B.DATE_RE.test(body.periodFrom) ? body.periodFrom : pv.periodFrom; const to = body.periodTo && B.DATE_RE.test(body.periodTo) ? body.periodTo : pv.periodTo;
      if (pv.lines.some((l) => l.date < from || l.date > to)) throw field('periodTo', 'LINES_OUTSIDE_PERIOD');
      const sid = Number(db.prepare('INSERT INTO trs_statements (treasury_id, period_from, period_to, opening_balance, closing_balance, file_name, file_hash, lines, imported_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(body.treasuryId, from, to, opening, closing, pv.fileName, pv.hash, pv.lines.length, ctx.user.id).lastInsertRowid);
      const ins = db.prepare('INSERT INTO trs_statement_lines (statement_id, treasury_id, line_no, line_date, description, reference, amount, line_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      pv.lines.forEach((l, i) => ins.run(sid, body.treasuryId, i + 1, l.date, l.description, l.reference, l.amount, l.hash));
      audit.fromCtx(ctx, { action: 'treasury.statement_imported', source: 'cash-bank', entityType: 'trs_statement', entityId: sid, details: { treasuryId: body.treasuryId, lines: pv.lines.length, from, to, opening, closing, hash: pv.hash } });
      return { id: sid, lines: pv.lines.length, periodFrom: from, periodTo: to };
    });
  }

  // ── جلسات التسوية ──
  const recRow = (id) => db.prepare('SELECT * FROM trs_recons WHERE id = ?').get(id);
  function recVisible(ctx, id) {
    const r = recRow(id);
    if (!r) fail(404, 'NOT_FOUND', 'غير موجود');
    const t = db.prepare('SELECT * FROM treasuries WHERE id = ?').get(r.treasury_id);
    if (!ctx.access.branchAllowed(t.branch_id)) fail(404, 'NOT_FOUND', 'غير موجود');
    return r;
  }
  const lineMatched = (lid) => db.prepare('SELECT dec_sum(amount) a FROM trs_matches WHERE statement_line_id = ? AND active = 1').get(lid).a || '0';
  const moveCleared = (mid) => D.canonical(D.add(db.prepare('SELECT dec_sum(amount) a FROM trs_matches WHERE move_id = ? AND active = 1').get(mid).a || '0',
    db.prepare('SELECT dec_sum(amount) a FROM trs_clearances WHERE move_id = ? AND active = 1').get(mid).a || '0'));
  const abs = (x) => D.canonical(D.abs(x));
  function refreshLine(lid) {
    const l = db.prepare('SELECT * FROM trs_statement_lines WHERE id = ?').get(lid);
    if (['excluded', 'pending'].includes(l.status)) return;
    const m = lineMatched(lid);
    db.prepare('UPDATE trs_statement_lines SET status = ? WHERE id = ?').run(D.eq(m, abs(l.amount)) ? 'matched' : 'unmatched', lid);
  }
  function create(ctx, body) {
    need(ctx, 'treasury_reconciliation.match');
    const d = validator(body).id('treasuryId', { required: true }).str('asOf', { required: true, pattern: B.DATE_RE }).id('statementId').done();
    return inTransaction(db, () => {
      const t = B.treasury(ctx, d.treasuryId);
      if (t.kind !== 'bank') throw field('treasuryId', 'NOT_A_BANK');
      if (db.prepare("SELECT 1 FROM trs_recons WHERE treasury_id = ? AND status = 'open'").get(t.id)) fail(409, 'RECON_ALREADY_OPEN', 'توجد تسوية مفتوحة لهذا الحساب');
      let bal;
      if (d.statementId != null) {
        const s = db.prepare('SELECT * FROM trs_statements WHERE id = ? AND treasury_id = ?').get(d.statementId, t.id);
        if (!s) throw field('statementId', 'NOT_FOUND');
        bal = s.closing_balance;
      } else bal = B.dec(body.statementBalance, 'amount', 'statementBalance', { signed: true });
      const id = Number(db.prepare('INSERT INTO trs_recons (treasury_id, statement_id, as_of, statement_balance, created_by) VALUES (?, ?, ?, ?, ?)').run(t.id, d.statementId ?? null, d.asOf, bal, ctx.user.id).lastInsertRowid);
      audit.fromCtx(ctx, { action: 'treasury.recon_created', source: 'cash-bank', entityType: 'trs_recon', entityId: id, details: { treasury: t.code, asOf: d.asOf, statementBalance: bal } });
      return id;
    });
  }
  function openRecon(ctx, id) { const r = recVisible(ctx, id); if (r.status !== 'open') fail(409, 'RECON_NOT_OPEN', 'التسوية معتمدة؛ لا تعديل (أعد فتحها بصلاحية وسبب)'); return r; }
  /** المرشحون لسطر كشف: حركات بنفس الاتجاه والمتبقي = مبلغ السطر، بتاريخ ±match_days؛ والمرجع المطابق يُفضَّل. */
  function candidates(r, l) {
    const days = B.settings().match_days;
    const dir = l.amount.startsWith('-') ? 'out' : 'in'; const a = abs(l.amount);
    const lo = new Date(Date.parse(l.line_date + 'T00:00:00Z') - days * 86400000).toISOString().slice(0, 10);
    const hi = new Date(Date.parse(l.line_date + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);
    // مرشح SQL: المبلغ نفسه، أو حركة لها مطابقة/مقاصة جزئية (متبقيها يُحسب بالمحرك العشري)
    const rows = db.prepare(`SELECT m.* FROM trs_moves m WHERE m.treasury_id = ? AND m.direction = ? AND m.move_date BETWEEN ? AND ? AND m.move_date <= ?
      AND (m.amount_fc = ? OR EXISTS (SELECT 1 FROM trs_matches x WHERE x.move_id = m.id AND x.active = 1) OR EXISTS (SELECT 1 FROM trs_clearances c WHERE c.move_id = m.id AND c.active = 1))
      ORDER BY m.move_date, m.id`).all(r.treasury_id, dir, lo, hi, r.as_of, a)
      .filter((m) => D.eq(D.sub(m.amount_fc, moveCleared(m.id)), a));
    const byRef = l.reference ? rows.filter((m) => m.reference && m.reference.trim().toUpperCase() === l.reference.trim().toUpperCase()) : [];
    return byRef.length === 1 ? byRef : rows;
  }
  /** تحديث الاقتراحات: «مقترح» عند احتمال واحد فقط؛ الغامض يبقى غير مطابق مع قائمة الاحتمالات. */
  function suggest(ctx, id) {
    need(ctx, 'treasury_reconciliation.match');
    return inTransaction(db, () => {
      const r = openRecon(ctx, id);
      let suggested = 0; let ambiguous = 0;
      for (const l of db.prepare("SELECT * FROM trs_statement_lines WHERE treasury_id = ? AND status IN ('unmatched', 'suggested') AND line_date <= ?").all(r.treasury_id, r.as_of)) {
        if (!D.isZero(lineMatched(l.id))) continue;
        const c = candidates(r, l);
        if (c.length === 1) { db.prepare("UPDATE trs_statement_lines SET status = 'suggested' WHERE id = ?").run(l.id); suggested++; }
        else { if (c.length > 1) ambiguous++; db.prepare("UPDATE trs_statement_lines SET status = 'unmatched' WHERE id = ?").run(l.id); }
      }
      return { suggested, ambiguous };
    });
  }
  /** قبول الاقتراحات الأحادية فقط (لا اعتماد تلقائي عند الغموض). */
  function acceptSuggestions(ctx, id) {
    need(ctx, 'treasury_reconciliation.match');
    return inTransaction(db, () => {
      const r = openRecon(ctx, id);
      let n = 0;
      for (const l of db.prepare("SELECT * FROM trs_statement_lines WHERE treasury_id = ? AND status = 'suggested'").all(r.treasury_id)) {
        const c = candidates(r, l);
        if (c.length !== 1) { db.prepare("UPDATE trs_statement_lines SET status = 'unmatched' WHERE id = ?").run(l.id); continue; }
        db.prepare("INSERT INTO trs_matches (recon_id, statement_line_id, move_id, amount, kind, created_by) VALUES (?, ?, ?, ?, 'suggested', ?)").run(id, l.id, c[0].id, abs(l.amount), ctx.user.id);
        refreshLine(l.id); n++;
      }
      audit.fromCtx(ctx, { action: 'treasury.recon_suggestions_accepted', source: 'cash-bank', entityType: 'trs_recon', entityId: id, details: { matched: n } });
      return { matched: n };
    });
  }
  /** مطابقة يدوية: سطر واحد ↔ حركة أو أكثر (مجمعة/مقسمة)، بمبالغ جزئية اختيارية؛ القاعدة تمنع تجاوز السطر أو الحركة. */
  function match(ctx, id, body = {}) {
    need(ctx, 'treasury_reconciliation.match');
    const d = validator(body).id('statementLineId', { required: true }).done();
    if (!Array.isArray(body.moves) || !body.moves.length || body.moves.length > 200) throw field('moves', 'REQUIRED');
    return inTransaction(db, () => {
      const r = openRecon(ctx, id);
      const l = db.prepare('SELECT * FROM trs_statement_lines WHERE id = ? AND treasury_id = ?').get(d.statementLineId, r.treasury_id);
      if (!l) throw field('statementLineId', 'NOT_FOUND');
      if (['excluded', 'pending'].includes(l.status)) fail(409, 'LINE_NOT_MATCHABLE', 'السطر مستبعد/معلق؛ أعده أولًا');
      for (const [i, x] of body.moves.entries()) {
        const mid = Number(x && x.moveId);
        const m = db.prepare('SELECT * FROM trs_moves WHERE id = ? AND treasury_id = ?').get(mid, r.treasury_id);
        if (!m) throw field('moves', 'NOT_FOUND', { item: i + 1 });
        if (m.move_date > r.as_of) throw field('moves', 'AFTER_AS_OF', { item: i + 1 });
        const amount = x.amount != null ? B.dec(x.amount, 'amount', 'moves.amount', { positive: true }) : D.canonical(D.min(D.sub(abs(l.amount), lineMatched(l.id)), D.sub(m.amount_fc, moveCleared(m.id))));
        if (!D.gt(amount, '0')) fail(409, 'NOTHING_TO_MATCH', 'لا متبقي للمطابقة', { item: i + 1 });
        try { db.prepare("INSERT INTO trs_matches (recon_id, statement_line_id, move_id, amount, kind, created_by) VALUES (?, ?, ?, ?, 'manual', ?)").run(id, l.id, m.id, amount, ctx.user.id); }
        catch (e) { if (/exceeds|directions differ|another account/.test(e.message)) fail(409, 'MATCH_INVALID', 'المطابقة تتجاوز السطر أو الحركة أو تختلف في الاتجاه', { item: i + 1, reason: e.message }); throw e; }
      }
      refreshLine(l.id);
      audit.fromCtx(ctx, { action: 'treasury.recon_matched', source: 'cash-bank', entityType: 'trs_recon', entityId: id, details: { line: l.id, moves: body.moves } });
      return recon(ctx, id);
    });
  }
  function unmatch(ctx, id, body = {}) {
    need(ctx, 'treasury_reconciliation.match');
    const d = validator(body).id('statementLineId', { required: true }).done();
    return inTransaction(db, () => {
      openRecon(ctx, id);
      const ms = db.prepare('SELECT * FROM trs_matches WHERE statement_line_id = ? AND recon_id = ? AND active = 1').all(d.statementLineId, id);
      if (!ms.length) fail(409, 'NOT_MATCHED', 'السطر غير مطابق في هذه التسوية');
      db.prepare(`UPDATE trs_matches SET active = 0, removed_by = ?, removed_at = ${stamp} WHERE statement_line_id = ? AND recon_id = ? AND active = 1`).run(ctx.user.id, d.statementLineId, id);
      refreshLine(d.statementLineId);
      audit.fromCtx(ctx, { action: 'treasury.recon_unmatched', source: 'cash-bank', entityType: 'trs_recon', entityId: id, details: { line: d.statementLineId, removed: ms.length } });
      return recon(ctx, id);
    });
  }
  const LINE_ACTION = { excluded: 'treasury.recon_line_excluded', pending: 'treasury.recon_line_pending', unmatched: 'treasury.recon_line_unmatched' };
  /** استبعاد سطر بسبب / تعليقه / إعادته. */
  function setLine(ctx, id, body = {}) {
    need(ctx, 'treasury_reconciliation.match');
    const d = validator(body).id('statementLineId', { required: true }).oneOf('status', ['excluded', 'pending', 'unmatched'], { required: true }).str('reason', { min: 3, max: 500, multiline: true }).done();
    return inTransaction(db, () => {
      const r = openRecon(ctx, id);
      const l = db.prepare('SELECT * FROM trs_statement_lines WHERE id = ? AND treasury_id = ?').get(d.statementLineId, r.treasury_id);
      if (!l) throw field('statementLineId', 'NOT_FOUND');
      if (d.status !== 'unmatched' && !d.reason) throw field('reason', 'REQUIRED');
      if (d.status !== 'unmatched' && !D.isZero(lineMatched(l.id))) fail(409, 'LINE_MATCHED', 'فك مطابقة السطر أولًا');
      db.prepare('UPDATE trs_statement_lines SET status = ?, status_reason = ? WHERE id = ?').run(d.status, d.status === 'unmatched' ? null : d.reason, l.id);
      if (d.status === 'unmatched') refreshLine(l.id);
      audit.fromCtx(ctx, { action: LINE_ACTION[d.status], source: 'cash-bank', entityType: 'trs_recon', entityId: id, details: { line: l.id, reason: d.reason ?? null } });
      return recon(ctx, id);
    });
  }
  /** حركة في الكشف غير مسجلة بالنظام ⇒ مسودة سند للمراجعة (لا ترحيل آلي)، والسطر «معلق». */
  function draftFromLine(ctx, id, body = {}) {
    const d = validator(body).id('statementLineId', { required: true }).id('counterAccountId').done();
    return inTransaction(db, () => {
      const r = openRecon(ctx, id);
      const l = db.prepare('SELECT * FROM trs_statement_lines WHERE id = ? AND treasury_id = ?').get(d.statementLineId, r.treasury_id);
      if (!l) throw field('statementLineId', 'NOT_FOUND');
      if (l.draft_voucher_id) fail(409, 'DRAFT_EXISTS', 'للسطر مسودة سند من قبل');
      const kind = l.amount.startsWith('-') ? 'payment' : 'receipt';
      const s = B.settings();
      const counter = d.counterAccountId ?? (kind === 'payment' ? s.bank_fees_account_id : null);
      const vid = V.create(ctx, kind, { treasuryId: r.treasury_id, voucherDate: l.line_date, purpose: (l.description || (kind === 'payment' ? 'رسوم/خصم بنكي من كشف الحساب' : 'إيداع/فائدة من كشف الحساب')).slice(0, 300),
        method: 'transfer', reference: l.reference || undefined, amount: abs(l.amount), ...(counter ? { counterAccountId: counter } : { unallocated: true }), statementLineId: l.id });
      db.prepare("UPDATE trs_statement_lines SET status = 'pending', status_reason = ?, draft_voucher_id = ? WHERE id = ?").run('مسودة سند للمراجعة', vid, l.id);
      audit.fromCtx(ctx, { action: 'treasury.recon_draft_created', source: 'cash-bank', entityType: 'trs_recon', entityId: id, details: { line: l.id, voucherId: vid, kind } });
      return { voucherId: vid, kind };
    });
  }
  function clear(ctx, id, body = {}) {
    need(ctx, 'treasury_reconciliation.match');
    const d = validator(body).id('moveId', { required: true }).str('reason', { required: true, min: 3, max: 500, multiline: true }).done();
    return inTransaction(db, () => {
      const r = openRecon(ctx, id);
      const m = db.prepare('SELECT * FROM trs_moves WHERE id = ? AND treasury_id = ?').get(d.moveId, r.treasury_id);
      if (!m) throw field('moveId', 'NOT_FOUND');
      const rem = D.sub(m.amount_fc, moveCleared(m.id));
      if (!D.gt(rem, '0')) fail(409, 'NOTHING_TO_MATCH', 'الحركة مطابقة بالكامل');
      db.prepare('INSERT INTO trs_clearances (recon_id, move_id, amount, reason, created_by) VALUES (?, ?, ?, ?, ?)').run(id, m.id, D.canonical(rem), d.reason, ctx.user.id);
      audit.fromCtx(ctx, { action: 'treasury.recon_move_cleared', source: 'cash-bank', entityType: 'trs_recon', entityId: id, details: { move: m.id, amount: D.canonical(rem), reason: d.reason } });
      return recon(ctx, id);
    });
  }

  /** تقرير التسوية: رصيد الكشف، الإيداعات بالطريق، المدفوعات/الشيكات المعلقة، الرصيد المعدل، رصيد الدفتر، البنود المفسرة، والفرق غير المفسر. */
  function summary(r) {
    const t = db.prepare('SELECT * FROM treasuries WHERE id = ?').get(r.treasury_id);
    const moves = db.prepare('SELECT * FROM trs_moves WHERE treasury_id = ? AND move_date <= ? ORDER BY move_date, id').all(t.id, r.as_of);
    let dit = '0'; let os = '0'; const openMoves = [];
    for (const m of moves) {
      const rem = D.sub(m.amount_fc, moveCleared(m.id));
      if (!D.gt(rem, '0')) continue;
      openMoves.push({ id: m.id, date: m.move_date, direction: m.direction, amount: m.amount_fc, remaining: D.canonical(rem), reference: m.reference, description: m.description, glNumber: m.gl_number, sourceKind: m.source_kind, sourceId: m.source_id });
      if (m.direction === 'in') dit = D.add(dit, rem); else os = D.add(os, rem);
    }
    const lines = db.prepare('SELECT * FROM trs_statement_lines WHERE treasury_id = ? AND line_date <= ? ORDER BY line_date, id').all(t.id, r.as_of);
    let unmatched = '0'; let excluded = '0'; let unmatchedCount = 0;
    const out = lines.map((l) => {
      const m = lineMatched(l.id);
      const rem = D.canonical(D.sub(abs(l.amount), m));
      const signedRem = l.amount.startsWith('-') ? D.canonical(D.neg(rem)) : rem;
      if (l.status === 'excluded') excluded = D.add(excluded, l.amount);
      else if (D.gt(rem, '0')) { unmatched = D.add(unmatched, signedRem); unmatchedCount++; }
      return { id: l.id, date: l.line_date, description: l.description, reference: l.reference, amount: l.amount, matched: m, remaining: rem, status: l.status, reason: l.status_reason,
        draftVoucherId: l.draft_voucher_id, candidates: l.status !== 'excluded' && D.gt(rem, '0') && D.isZero(m) && r.status === 'open' ? candidates(r, l).map((c) => c.id) : [] };
    });
    const book = B.bookBalance(t.id, r.as_of).fc;
    const adjustedBank = D.canonical(D.sub(D.add(r.statement_balance, dit), os));
    const adjustedBook = D.canonical(D.add(D.add(book, unmatched), excluded));
    const unexplained = D.canonical(D.sub(adjustedBank, adjustedBook));
    return { statementBalance: r.statement_balance, depositsInTransit: D.canonical(dit), outstanding: D.canonical(os), adjustedBank, bookBalance: book, unmatchedStatement: D.canonical(unmatched),
      excludedStatement: D.canonical(excluded), adjustedBook, unexplained, unmatchedLines: unmatchedCount, pendingLines: out.filter((l) => l.status === 'pending').length,
      canApprove: D.isZero(unexplained) && unmatchedCount === 0 && !out.some((l) => l.status === 'pending'), lines: out, openMoves };
  }
  function recon(ctx, id) {
    const r = recVisible(ctx, id);
    const t = db.prepare('SELECT t.id, t.code, t.name_ar nameAr, t.name_en nameEn, c.code currency FROM treasuries t JOIN currencies c ON c.id = t.currency_id WHERE t.id = ?').get(r.treasury_id);
    const sm = r.status === 'approved' ? JSON.parse(r.summary) : summary(r);
    return { id: r.id, status: r.status, treasury: t, treasuryId: r.treasury_id, asOf: r.as_of, statementId: r.statement_id, approvedAt: r.approved_at, reopenReason: r.reopen_reason, ...sm };
  }
  function approve(ctx, id) {
    need(ctx, 'treasury_reconciliation.approve');
    return inTransaction(db, () => {
      const r = openRecon(ctx, id);
      const sm = summary(r);
      if (!sm.canApprove) fail(409, 'RECON_HAS_DIFFERENCES', 'لا تُعتمد التسوية قبل تفسير كل الفروق ومطابقة/استبعاد كل سطور الكشف', { unexplained: sm.unexplained, unmatchedLines: sm.unmatchedLines, pendingLines: sm.pendingLines });
      db.prepare(`UPDATE trs_recons SET status = 'approved', summary = ?, approved_by = ?, approved_at = ${stamp} WHERE id = ?`).run(JSON.stringify(sm), ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'treasury.recon_approved', source: 'cash-bank', entityType: 'trs_recon', entityId: id, details: { asOf: r.as_of, statementBalance: r.statement_balance, bookBalance: sm.bookBalance } });
      return recon(ctx, id);
    });
  }
  function reopen(ctx, id, body = {}) {
    need(ctx, 'treasury_reconciliation.reopen');
    const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).done();
    return inTransaction(db, () => {
      const r = recVisible(ctx, id);
      if (r.status !== 'approved') fail(409, 'RECON_NOT_APPROVED', 'التسوية ليست معتمدة');
      const p = services.fiscal.periodFor(r.as_of);
      if (!p || p.status !== 'open') fail(409, 'PERIOD_NOT_OPEN', 'فترة تاريخ التسوية مغلقة؛ لا إعادة فتح');
      if (db.prepare("SELECT 1 FROM trs_recons WHERE treasury_id = ? AND status = 'open'").get(r.treasury_id)) fail(409, 'RECON_ALREADY_OPEN', 'توجد تسوية مفتوحة أخرى لهذا الحساب');
      if (db.prepare('SELECT 1 FROM trs_recons WHERE treasury_id = ? AND as_of > ? AND id <> ?').get(r.treasury_id, r.as_of, id)) fail(409, 'LATER_RECON_EXISTS', 'توجد تسوية لاحقة؛ لا يُعاد فتح السابقة');
      db.prepare('UPDATE trs_recons SET status = \'open\', summary = NULL, approved_by = NULL, approved_at = NULL, reopen_reason = ?, reopened_by = ?, reopened_at = ' + stamp + ' WHERE id = ?').run(d.reason, ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'treasury.recon_reopened', source: 'cash-bank', entityType: 'trs_recon', entityId: id, details: { reason: d.reason } });
      return recon(ctx, id);
    });
  }
  function list(ctx, q = {}) {
    const ids = ctx.access.allBranches ? null : ctx.access.branchIds();
    const w = []; const p = [];
    if (ids) { w.push(`t.branch_id IN (${ids.map(() => '?').join(',') || 'NULL'})`); p.push(...ids); }
    if (/^\d+$/.test(q.treasuryId || '')) { w.push('r.treasury_id = ?'); p.push(Number(q.treasuryId)); }
    if (q.status) { w.push('r.status = ?'); p.push(String(q.status)); }
    return { items: db.prepare(`SELECT r.*, t.code t_code FROM trs_recons r JOIN treasuries t ON t.id = r.treasury_id ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY r.as_of DESC, r.id DESC LIMIT 500`).all(...p)
      .map((r) => ({ id: r.id, treasuryCode: r.t_code, asOf: r.as_of, statementBalance: r.statement_balance, status: r.status, approvedAt: r.approved_at })) };
  }
  function statements(ctx, q = {}) {
    const t = B.treasury(ctx, Number(q.treasuryId));
    return db.prepare('SELECT * FROM trs_statements WHERE treasury_id = ? ORDER BY period_from DESC').all(t.id).map((s) => ({ id: s.id, periodFrom: s.period_from, periodTo: s.period_to,
      openingBalance: s.opening_balance, closingBalance: s.closing_balance, lines: s.lines, fileName: s.file_name, importedAt: s.imported_at }));
  }
  return { preview, importStatement, create, suggest, acceptSuggestions, match, unmatch, setLine, draftFromLine, clear, recon, approve, reopen, list, statements, summary };
}

module.exports = { createRecon };
