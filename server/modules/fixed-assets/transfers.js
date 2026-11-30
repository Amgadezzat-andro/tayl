'use strict';
const { inTransaction } = require('../../core/db');
const { validator } = require('../../core/validate');

/**
 * نقل الأصول (فرع/إدارة/قسم/موقع/مركز تكلفة/عهدة) وجرد الأصول.
 *  النقل التشغيلي (موقع/عهدة/إدارة/قسم) بلا قيد. يتغير الأستاذ فقط عند تغير بُعد محاسبي:
 *   - فرع آخر: الأستاذ قيد لكل فرع ⇒ قيد في الفرع المصدر (الأصل دائن، المجمعان مدين، وسيط الفروع مدين بالصافي) وقيد في
 *     الفرع المستلم بالعكس؛ الوسيط يتصفر بين الفرعين. الإهلاك المستحق حتى النقل يُحمّل على الفرع المصدر أولًا.
 *   - مركز تكلفة آخر: يُرحَّل الإهلاك المستحق حتى النقل على المركز القديم، والإهلاك اللاحق على الجديد (لا قيد للتكلفة نفسها).
 *  لا نقل لأصل مستبعد، ولا نقلان مفتوحان لأصل واحد (فهرس فريد)، ولا نقل بتاريخ يسبق آخر حركة.
 *
 *  الجرد: جلسة بقائمة الأصول المتوقعة (فرع/موقع/تصنيف) ⇒ تسجيل الموجود/غير الموجود/الموقع/المسؤول/الحالة وأصول غير مسجلة ⇒
 *  مراجعة ⇒ اعتماد (المعتمِد غير المنشئ). النتائج لا تعدّل سجل الأصل؛ التصحيح بمستندات مستقلة (نقل، استبعاد…).
 */
function createTransfers(services, C, E) {
  const { db, audit } = services;
  const { fail, need, field, D } = C;
  const row = (id) => db.prepare('SELECT * FROM fa_transfers WHERE id = ?').get(id);
  function visible(ctx, id) {
    const x = row(id);
    if (!x || !(ctx.access.branchAllowed(x.from_branch_id) || ctx.access.branchAllowed(x.to_branch_id))) fail(404, 'NOT_FOUND', 'غير موجود');
    return x;
  }
  const locOk = (id, kind, name) => { if (id == null) return; const l = db.prepare('SELECT * FROM fa_locations WHERE id = ?').get(id); if (!l || l.kind !== kind || l.is_active !== 1) throw field(name, 'NOT_FOUND'); };
  function parse(body, partial) {
    const d = validator(body, { partial }).id('assetId', { required: !partial }).str('transferDate', { required: !partial, pattern: C.DATE_RE }).id('toBranchId').id('toDepartmentId').id('toSectionId')
      .id('toLocationId').id('toCostCenterId').str('toCustodian', { max: 120 }).str('reason', { required: !partial, min: 3, max: 500, multiline: true }).done();
    if (d.transferDate && d.transferDate > C.today()) throw field('transferDate', 'FUTURE_DATE');
    return d;
  }
  function create(ctx, body) {
    need(ctx, 'fa_transfers.create');
    const d = parse(body, false);
    return inTransaction(db, () => {
      const a = C.asset(ctx, d.assetId);
      if (['disposed', 'sold', 'cancelled'].includes(a.status)) fail(409, 'ASSET_CLOSED', 'لا نقل لأصل مستبعد/ملغى');
      if (db.prepare("SELECT 1 FROM fa_transfers WHERE asset_id = ? AND status IN ('draft', 'submitted', 'approved', 'posting')").get(a.id)) fail(409, 'OPEN_TRANSFER', 'للأصل مستند نقل مفتوح');
      const n = { to_branch_id: d.toBranchId ?? a.branch_id, to_department_id: 'toDepartmentId' in d ? d.toDepartmentId : a.department_id, to_section_id: 'toSectionId' in d ? d.toSectionId : a.section_id,
        to_location_id: 'toLocationId' in d ? d.toLocationId : a.location_id, to_cost_center_id: 'toCostCenterId' in d ? d.toCostCenterId : a.cost_center_id, to_custodian: 'toCustodian' in d ? d.toCustodian : a.custodian };
      check(ctx, a, n);
      const id = Number(db.prepare(`INSERT INTO fa_transfers (asset_id, transfer_date, from_branch_id, to_branch_id, from_department_id, to_department_id, from_section_id, to_section_id, from_location_id, to_location_id,
        from_cost_center_id, to_cost_center_id, from_custodian, to_custodian, reason, requested_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(a.id, d.transferDate, a.branch_id, n.to_branch_id,
        a.department_id, n.to_department_id, a.section_id, n.to_section_id, a.location_id, n.to_location_id, a.cost_center_id, n.to_cost_center_id, a.custodian, n.to_custodian, d.reason, ctx.user.id).lastInsertRowid);
      audit.fromCtx(ctx, { action: 'fa_transfer.created', source: 'fixed-assets', entityType: 'fa_transfer', entityId: id, details: { asset: a.code, to: n } });
      return id;
    });
  }
  function check(ctx, a, n) {
    if (n.to_branch_id !== a.branch_id) { if (!services.branches.isActive(n.to_branch_id)) throw field('toBranchId', 'BRANCH_INACTIVE'); ctx.access.assertBranch(n.to_branch_id); }
    locOk(n.to_department_id, 'department', 'toDepartmentId'); locOk(n.to_section_id, 'section', 'toSectionId'); locOk(n.to_location_id, 'location', 'toLocationId');
    if (n.to_cost_center_id != null && n.to_cost_center_id !== a.cost_center_id) services.costCenters.assertUsable(n.to_cost_center_id, ctx);
    const same = n.to_branch_id === a.branch_id && n.to_department_id === a.department_id && n.to_section_id === a.section_id && n.to_location_id === a.location_id
      && n.to_cost_center_id === a.cost_center_id && (n.to_custodian || null) === (a.custodian || null);
    if (same) fail(409, 'NOTHING_TO_TRANSFER', 'لا تغيير في الموقع أو المسؤول أو الأبعاد');
  }
  function update(ctx, id, body) {
    need(ctx, 'fa_transfers.create');
    const d = parse(body, true);
    return inTransaction(db, () => {
      const x = visible(ctx, id);
      if (!['draft', 'submitted'].includes(x.status)) fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
      const a = C.assetRow(x.asset_id);
      const map = { transferDate: 'transfer_date', toBranchId: 'to_branch_id', toDepartmentId: 'to_department_id', toSectionId: 'to_section_id', toLocationId: 'to_location_id', toCostCenterId: 'to_cost_center_id', toCustodian: 'to_custodian', reason: 'reason' };
      const n = { ...x }; for (const [k, c] of Object.entries(map)) if (k in d) n[c] = d[k] ?? null;
      if (n.to_branch_id == null) n.to_branch_id = a.branch_id;
      check(ctx, a, n);
      db.prepare(`UPDATE fa_transfers SET ${Object.values(map).map((c) => `${c} = ?`).join(', ')}, status = 'draft', submitted_by = NULL, approved_by = NULL, updated_at = ${C.stamp} WHERE id = ?`).run(...Object.values(map).map((c) => n[c]), id);
      return id;
    });
  }
  function transition(ctx, id, to) {
    const perm = { submitted: 'fa_transfers.create', approved: 'fa_transfers.approve', cancelled: 'fa_transfers.cancel' }[to];
    need(ctx, perm);
    return inTransaction(db, () => {
      const x = visible(ctx, id);
      const from = { submitted: ['draft'], approved: ['submitted'], cancelled: ['draft', 'submitted', 'approved'] }[to];
      if (!from.includes(x.status)) fail(409, 'INVALID_STATUS', 'الإجراء غير متاح لحالة المستند');
      if (to === 'approved' && x.requested_by === ctx.user.id) fail(409, 'APPROVER_MUST_DIFFER', 'المعتمِد يجب أن يختلف عن مقدم الطلب');
      const col = { submitted: 'submitted', approved: 'approved', cancelled: 'cancelled' }[to];
      db.prepare(`UPDATE fa_transfers SET status = ?, ${col}_by = ?, ${col}_at = ${C.stamp} WHERE id = ?`).run(to, ctx.user.id, id);
      audit.fromCtx(ctx, { action: `fa_transfer.${to}`, source: 'fixed-assets', entityType: 'fa_transfer', entityId: id });
      return id;
    });
  }
  function post(ctx, id, body = {}) {
    need(ctx, 'fa_transfers.post');
    return C.once(ctx, body.idempotencyKey, 'fa.transfer.post', () => {
      const x = visible(ctx, id);
      if (x.status === 'posted') fail(409, 'ALREADY_POSTED', 'المستند مرحّل من قبل');
      if (!['draft', 'submitted', 'approved'].includes(x.status)) fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
      if (C.settings().require_approval === 1 && x.status !== 'approved') fail(409, 'APPROVAL_REQUIRED', 'النقل يتطلب اعتمادًا قبل الترحيل');
      const a = C.assetRow(x.asset_id);
      if (['disposed', 'sold', 'cancelled'].includes(a.status)) fail(409, 'ASSET_CLOSED', 'لا نقل لأصل مستبعد/ملغى');
      if (a.branch_id !== x.from_branch_id) fail(409, 'ASSET_CHANGED', 'تغير فرع الأصل بعد إنشاء المستند');
      ctx.access.assertBranch(x.from_branch_id); ctx.access.assertBranch(x.to_branch_id);
      const last = db.prepare('SELECT max(txn_date) d FROM fa_txns WHERE asset_id = ?').get(a.id).d;
      if (last && x.transfer_date < last) fail(409, 'BEFORE_LAST_MOVEMENT', 'تاريخ النقل يسبق آخر حركة على الأصل', { lastMovement: last });
      const num = C.issueNumber(ctx, 'fa_transfer', x.from_branch_id, x.transfer_date, id);
      db.prepare("UPDATE fa_transfers SET status = 'posting', number = ?, series_id = ? WHERE id = ?").run(num.number, num.seriesId, id);
      const branchChange = x.to_branch_id !== x.from_branch_id;
      const ccChange = x.to_cost_center_id !== x.from_cost_center_id;
      let outJ = null; let inJ = null;
      const capitalized = !D.isZero(C.state(a.id).cost);
      if (capitalized && (branchChange || ccChange)) {
        C.preflight(ctx, x.from_branch_id, x.transfer_date);
        const dep = ['ready', 'active', 'idle'].includes(a.status) ? E.catchUp(a, x.transfer_date, 'change') : null;
        const gl = dep ? E.glFor(a, dep) : [];
        let st = C.state(a.id);
        const depAmt = dep ? dep.amount : '0';
        const accum = D.canonical(D.add(st.accum, depAmt));
        if (branchChange) {
          C.preflight(ctx, x.to_branch_id, x.transfer_date);
          const nbv = D.canonical(D.sub(D.sub(st.cost, accum), st.impairment));
          gl.push(C.J.baseLine('asset', a.asset_account_id, C.neg(st.cost)));
          if (!D.isZero(accum)) gl.push(C.J.baseLine('accum', a.accum_account_id, accum));
          if (!D.isZero(st.impairment)) gl.push(C.J.baseLine('accum_impairment', C.accumImpAcc(a), st.impairment));
          if (!D.isZero(nbv)) gl.push(C.J.baseLine('interbranch', C.settingAcc('interbranch_account_id', 'interbranch'), nbv));
          const inGl = [C.J.baseLine('asset', a.asset_account_id, st.cost)];
          if (!D.isZero(accum)) inGl.push(C.J.baseLine('accum', a.accum_account_id, C.neg(accum)));
          if (!D.isZero(st.impairment)) inGl.push(C.J.baseLine('accum_impairment', C.accumImpAcc(a), C.neg(st.impairment)));
          if (!D.isZero(nbv)) inGl.push(C.J.baseLine('interbranch', C.settingAcc('interbranch_account_id', 'interbranch'), C.neg(nbv)));
          outJ = C.J.postJournal(ctx, { sourceKind: 'transfer', sourceId: id, branchId: x.from_branch_id, date: x.transfer_date, description: `نقل أصل ${a.code} (صادر) — ${num.number}`, lines: gl });
          const jo = { ...outJ, date: x.transfer_date };
          if (dep) E.record(a, dep, { transferId: id, journal: jo });
          st = C.state(a.id);
          C.addTxn({ assetId: a.id, branchId: x.from_branch_id, date: x.transfer_date, kind: 'transfer_out', cost: C.neg(st.cost), accum: C.neg(st.accum), impairment: C.neg(st.impairment), transferId: id,
            glSourceId: outJ.journalId, glNumber: outJ.glNumber, description: num.number });
          inJ = C.J.postJournal(ctx, { sourceKind: 'transfer', sourceId: id, branchId: x.to_branch_id, date: x.transfer_date, description: `نقل أصل ${a.code} (وارد) — ${num.number}`, lines: inGl });
          db.prepare('UPDATE fa_assets SET branch_id = ? WHERE id = ?').run(x.to_branch_id, a.id);
          C.addTxn({ assetId: a.id, branchId: x.to_branch_id, date: x.transfer_date, kind: 'transfer_in', cost: st.cost, accum: st.accum, impairment: st.impairment, transferId: id,
            glSourceId: inJ.journalId, glNumber: inJ.glNumber, description: num.number });
        } else if (dep && gl.length) {
          outJ = C.J.postJournal(ctx, { sourceKind: 'transfer', sourceId: id, branchId: x.from_branch_id, date: x.transfer_date, description: `إهلاك حتى نقل ${a.code} — ${num.number}`, lines: gl });
          E.record(a, dep, { transferId: id, journal: { ...outJ, date: x.transfer_date } });
        }
      } else if (branchChange) db.prepare('UPDATE fa_assets SET branch_id = ? WHERE id = ?').run(x.to_branch_id, a.id);
      db.prepare(`UPDATE fa_assets SET department_id = ?, section_id = ?, location_id = ?, cost_center_id = ?, custodian = ?, updated_at = ${C.stamp} WHERE id = ?`)
        .run(x.to_department_id, x.to_section_id, x.to_location_id, x.to_cost_center_id, x.to_custodian, a.id);
      db.prepare(`UPDATE fa_transfers SET status = 'posted', out_journal_id = ?, in_journal_id = ?, posted_by = ?, posted_at = ${C.stamp} WHERE id = ?`).run(outJ ? outJ.journalId : null, inJ ? inJ.journalId : null, ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'fa_transfer.posted', source: 'fixed-assets', entityType: 'fa_transfer', entityId: id, details: { number: num.number, asset: a.code, branchChange, ccChange,
        glNumbers: [outJ && outJ.glNumber, inJ && inJ.glNumber].filter(Boolean) } });
      return { id, number: num.number, glNumbers: [outJ && outJ.glNumber, inJ && inJ.glNumber].filter(Boolean) };
    });
  }
  const loc = (id) => (id ? db.prepare('SELECT id, code, name_ar nameAr, name_en nameEn FROM fa_locations WHERE id = ?').get(id) : null);
  const br = (id) => db.prepare('SELECT id, code, name_ar nameAr, name_en nameEn FROM branches WHERE id = ?').get(id);
  const cc = (id) => (id ? db.prepare('SELECT id, code, name_ar nameAr, name_en nameEn FROM cost_centers WHERE id = ?').get(id) : null);
  const user = (id) => (id ? (db.prepare('SELECT username FROM users WHERE id = ?').get(id) || {}).username : null);
  function get(ctx, id) {
    const x = visible(ctx, id);
    const a = db.prepare('SELECT id, code, name_ar nameAr, name_en nameEn, status FROM fa_assets WHERE id = ?').get(x.asset_id);
    return { id: x.id, number: x.number, status: x.status, assetId: x.asset_id, asset: a, transferDate: x.transfer_date, reason: x.reason,
      from: { branch: br(x.from_branch_id), department: loc(x.from_department_id), section: loc(x.from_section_id), location: loc(x.from_location_id), costCenter: cc(x.from_cost_center_id), custodian: x.from_custodian },
      to: { branch: br(x.to_branch_id), department: loc(x.to_department_id), section: loc(x.to_section_id), location: loc(x.to_location_id), costCenter: cc(x.to_cost_center_id), custodian: x.to_custodian },
      toBranchId: x.to_branch_id, toDepartmentId: x.to_department_id, toSectionId: x.to_section_id, toLocationId: x.to_location_id, toCostCenterId: x.to_cost_center_id, toCustodian: x.to_custodian,
      requestedBy: user(x.requested_by), approvedBy: user(x.approved_by), postedBy: user(x.posted_by), postedAt: x.posted_at,
      glNumbers: [C.J.journalNumber(x.out_journal_id), C.J.journalNumber(x.in_journal_id)].filter(Boolean), gl: [...C.J.glOf(x.out_journal_id), ...C.J.glOf(x.in_journal_id)] };
  }
  function list(ctx, q = {}) {
    const bf = ctx.access.sqlFilter('x.from_branch_id', q.branchId);
    const w = [bf.sql]; const p = [...bf.params];
    if (q.status) { w.push('x.status = ?'); p.push(String(q.status)); }
    if (/^\d+$/.test(q.assetId || '')) { w.push('x.asset_id = ?'); p.push(Number(q.assetId)); }
    return { items: db.prepare(`SELECT x.*, a.code, a.name_ar, a.name_en, fb.code fb, tb.code tb FROM fa_transfers x JOIN fa_assets a ON a.id = x.asset_id JOIN branches fb ON fb.id = x.from_branch_id JOIN branches tb ON tb.id = x.to_branch_id
      WHERE ${w.join(' AND ')} ORDER BY x.transfer_date DESC, x.id DESC LIMIT 500`).all(...p).map((x) => ({ id: x.id, number: x.number, status: x.status, transferDate: x.transfer_date, assetCode: x.code,
      assetNameAr: x.name_ar, assetNameEn: x.name_en, fromBranch: x.fb, toBranch: x.tb, fromCustodian: x.from_custodian, toCustodian: x.to_custodian, reason: x.reason })) };
  }

  // ════════ الجرد ════════
  const cRow = (id) => db.prepare('SELECT * FROM fa_counts WHERE id = ?').get(id);
  function cVisible(ctx, id) { const c = cRow(id); if (!c || !ctx.access.branchAllowed(c.branch_id)) fail(404, 'NOT_FOUND', 'غير موجود'); return c; }
  function countCreate(ctx, body) {
    need(ctx, 'fa_counts.create');
    const d = validator(body).id('branchId', { required: true }).id('locationId').id('categoryId').str('countDate', { required: true, pattern: C.DATE_RE }).str('notes', { max: 1000, multiline: true }).done();
    if (d.countDate > C.today()) throw field('countDate', 'FUTURE_DATE');
    return inTransaction(db, () => {
      ctx.access.assertBranch(d.branchId);
      if (d.locationId != null) locOk(d.locationId, 'location', 'locationId');
      const id = db.prepare('SELECT coalesce(max(id), 0) + 1 n FROM fa_counts').get().n;
      const num = C.issueNumber(ctx, 'fa_count', d.branchId, d.countDate, id);
      db.prepare('INSERT INTO fa_counts (id, number, branch_id, location_id, category_id, count_date, notes, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, num.number, d.branchId, d.locationId ?? null, d.categoryId ?? null, d.countDate, d.notes ?? null, ctx.user.id);
      const w = ["branch_id = ?", "status IN ('under_construction', 'ready', 'active', 'idle')"]; const p = [d.branchId];
      if (d.locationId) { w.push('location_id = ?'); p.push(d.locationId); }
      if (d.categoryId) { w.push('category_id = ?'); p.push(d.categoryId); }
      const ins = db.prepare('INSERT INTO fa_count_lines (count_id, asset_id, expected_location_id, expected_custodian, expected_status) VALUES (?, ?, ?, ?, ?)');
      let n = 0;
      for (const a of db.prepare(`SELECT id, location_id, custodian, status FROM fa_assets WHERE ${w.join(' AND ')} ORDER BY code`).all(...p)) { ins.run(id, a.id, a.location_id, a.custodian, a.status); n++; }
      audit.fromCtx(ctx, { action: 'fa_count.created', source: 'fixed-assets', entityType: 'fa_count', entityId: id, details: { number: num.number, expected: n } });
      return id;
    });
  }
  function resultOf(l, v) {
    if (v.needsReview) return 'needs_review';
    if (l.asset_id == null) return 'unregistered';
    if (v.found === 0) return 'missing';
    if (v.found_location_id != null && v.found_location_id !== l.expected_location_id) return 'location_diff';
    if (v.found_custodian != null && (v.found_custodian || '') !== (l.expected_custodian || '')) return 'custodian_diff';
    if (v.found_condition && ((v.found_condition === 'idle') !== (l.expected_status === 'idle') || ['damaged', 'needs_repair'].includes(v.found_condition))) return 'status_diff';
    return 'matched';
  }
  function countRecord(ctx, id, body) {
    need(ctx, 'fa_counts.count');
    const d = validator(body).id('lineId').bool('found').id('foundLocationId').str('foundCustodian', { max: 120 }).oneOf('foundCondition', ['good', 'damaged', 'idle', 'needs_repair'])
      .str('description', { max: 300 }).str('serialNo', { max: 100 }).str('notes', { max: 500, multiline: true }).bool('needsReview').done();
    return inTransaction(db, () => {
      const c = cVisible(ctx, id);
      if (c.status !== 'open') fail(409, 'COUNT_NOT_OPEN', 'جلسة الجرد ليست مفتوحة');
      if (d.foundLocationId != null) locOk(d.foundLocationId, 'location', 'foundLocationId');
      if (d.lineId == null) {   // أصل موجود غير مسجل
        if (!d.description) throw field('description', 'REQUIRED');
        db.prepare(`INSERT INTO fa_count_lines (count_id, found, found_location_id, found_custodian, found_condition, description, serial_no, result, notes, counted_by, counted_at) VALUES (?, 1, ?, ?, ?, ?, ?, 'unregistered', ?, ?, ${C.stamp})`)
          .run(id, d.foundLocationId ?? null, d.foundCustodian ?? null, d.foundCondition ?? null, d.description, d.serialNo ?? null, d.notes ?? null, ctx.user.id);
        return countGet(ctx, id);
      }
      const l = db.prepare('SELECT * FROM fa_count_lines WHERE id = ? AND count_id = ?').get(d.lineId, id);
      if (!l) throw field('lineId', 'NOT_FOUND');
      if (d.found == null) throw field('found', 'REQUIRED');
      const v = { found: d.found ? 1 : 0, found_location_id: d.foundLocationId ?? null, found_custodian: d.foundCustodian ?? null, found_condition: d.foundCondition ?? null, needsReview: d.needsReview };
      db.prepare(`UPDATE fa_count_lines SET found = ?, found_location_id = ?, found_custodian = ?, found_condition = ?, result = ?, notes = ?, counted_by = ?, counted_at = ${C.stamp} WHERE id = ?`)
        .run(v.found, v.found_location_id, v.found_custodian, v.found_condition, resultOf(l, v), d.notes ?? null, ctx.user.id, l.id);
      return countGet(ctx, id);
    });
  }
  function countAction(ctx, id, action, body = {}) {
    const perm = { submit: 'fa_counts.count', reopen: 'fa_counts.approve', approve: 'fa_counts.approve', cancel: 'fa_counts.create' }[action];
    if (!perm) fail(404, 'NOT_FOUND', 'غير موجود');
    need(ctx, perm);
    return inTransaction(db, () => {
      const c = cVisible(ctx, id);
      const spec = { submit: ['open', 'review'], reopen: ['review', 'open'], approve: ['review', 'approved'], cancel: ['open', 'cancelled'] }[action];
      if (c.status !== spec[0]) fail(409, 'INVALID_STATUS', 'الإجراء غير متاح لحالة الجرد', { status: c.status });
      if (action === 'submit') {
        const pending = db.prepare("SELECT count(*) n FROM fa_count_lines WHERE count_id = ? AND result = 'not_counted'").get(id).n;
        if (pending && body.markMissing !== true) fail(409, 'COUNT_INCOMPLETE', 'أصول لم تُجرد بعد', { pending });
        if (pending) db.prepare(`UPDATE fa_count_lines SET found = 0, result = 'missing', counted_by = ?, counted_at = ${C.stamp} WHERE count_id = ? AND result = 'not_counted'`).run(ctx.user.id, id);
        db.prepare(`UPDATE fa_counts SET status = 'review', submitted_by = ?, submitted_at = ${C.stamp} WHERE id = ?`).run(ctx.user.id, id);
      } else if (action === 'approve') {
        if (c.created_by === ctx.user.id) fail(409, 'APPROVER_MUST_DIFFER', 'المعتمِد يجب أن يختلف عن منشئ الجرد');
        db.prepare(`UPDATE fa_counts SET status = 'approved', approved_by = ?, approved_at = ${C.stamp} WHERE id = ?`).run(ctx.user.id, id);
      } else db.prepare('UPDATE fa_counts SET status = ? WHERE id = ?').run(spec[1], id);
      audit.fromCtx(ctx, { action: `fa_count.${action}`, source: 'fixed-assets', entityType: 'fa_count', entityId: id, details: { number: c.number } });
      return countGet(ctx, id);
    });
  }
  function countGet(ctx, id) {
    const c = cVisible(ctx, id);
    const lines = db.prepare(`SELECT l.*, a.code, a.name_ar, a.name_en, el.code el_code, fl.code fl_code FROM fa_count_lines l LEFT JOIN fa_assets a ON a.id = l.asset_id
      LEFT JOIN fa_locations el ON el.id = l.expected_location_id LEFT JOIN fa_locations fl ON fl.id = l.found_location_id WHERE l.count_id = ? ORDER BY a.code IS NULL, a.code, l.id`).all(id)
      .map((l) => ({ id: l.id, assetId: l.asset_id, code: l.code, nameAr: l.name_ar, nameEn: l.name_en, description: l.description, serialNo: l.serial_no, expectedLocation: l.el_code, expectedCustodian: l.expected_custodian,
        expectedStatus: l.expected_status, found: l.found == null ? null : l.found === 1, foundLocation: l.fl_code, foundLocationId: l.found_location_id, foundCustodian: l.found_custodian, foundCondition: l.found_condition,
        result: l.result, notes: l.notes }));
    const summary = {}; for (const l of lines) summary[l.result] = (summary[l.result] || 0) + 1;
    return { id: c.id, number: c.number, status: c.status, branchId: c.branch_id, locationId: c.location_id, categoryId: c.category_id, countDate: c.count_date, notes: c.notes, lines, summary,
      createdBy: user(c.created_by), approvedBy: user(c.approved_by) };
  }
  function countList(ctx, q = {}) {
    const bf = ctx.access.sqlFilter('c.branch_id', q.branchId);
    return { items: db.prepare(`SELECT c.*, b.code b_code, (SELECT count(*) FROM fa_count_lines WHERE count_id = c.id) n, (SELECT count(*) FROM fa_count_lines WHERE count_id = c.id AND result NOT IN ('matched', 'not_counted')) diffs
      FROM fa_counts c JOIN branches b ON b.id = c.branch_id WHERE ${bf.sql} ORDER BY c.count_date DESC, c.id DESC LIMIT 500`).all(...bf.params)
      .map((c) => ({ id: c.id, number: c.number, status: c.status, branchCode: c.b_code, countDate: c.count_date, lines: c.n, differences: c.diffs })) };
  }
  return { create, update, transition, post, get, list, countCreate, countRecord, countAction, countGet, countList };
}

module.exports = { createTransfers };
