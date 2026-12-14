'use strict';
const { inTransaction } = require('../../core/db');
const { validator } = require('../../core/validate');

/**
 * مستندات الأصول الثابتة — مسودة ← (مقدم ← معتمد عند تفعيل الاعتماد) ← مرحّل ← معكوس. لا تعديل بعد الترحيل (خدمة + trigger).
 *  اقتناء:          الأصل مدين ← الحساب المقابل دائن؛ أو من سطر فاتورة مشتريات مرحّلة على حساب الأصل ⇒ بلا قيد جديد (الحركة مرتبطة بقيد المشتريات).
 *  تكلفة مشروع:     تحت التنفيذ مدين ← المقابل دائن؛ أو من سطر فاتورة على حساب تحت التنفيذ ⇒ بلا قيد جديد.
 *  رسملة:          الأصول الناتجة مدين (توزيع) ← تحت التنفيذ دائن؛ لا تتجاوز رصيد المشروع (trigger) ⇒ لا رسملة مكررة.
 *  تحسين رأسمالي:  الأصل مدين ← المقابل دائن (+ تمديد العمر للمستقبل)؛ مصروف تشغيلي: حساب المصروف مدين ← المقابل دائن دون مساس بالأصل.
 *  انخفاض قيمة:    خسائر الانخفاض مدين ← مجمع الانخفاض دائن؛ وعكسه بحد الانخفاض القائم والقيمة الدفترية لو لم يحدث انخفاض.
 *  تغيير تقدير:    سجل تقدير جديد يسري للمستقبل؛ لا قيد (عدا إهلاك مستحق قبله).
 *  استبعاد/بيع:    مقابل البيع + المجمع + الانخفاض مدين ← الأصل بالتكلفة دائن؛ والفرق ربح/خسارة الاستبعاد؛ ومصروفات البيع على حساب الاستبعاد.
 *  كل مستند يحدث أثرًا بعد تاريخ آخر إهلاك يرحّل أولًا الإهلاك المستحق حتى تاريخه في القيد نفسه (لا استبعاد قبل معالجة الإهلاك).
 */
const KINDS = ['acquisition', 'project_cost', 'capitalization', 'improvement', 'impairment', 'impairment_reversal', 'estimate_change', 'disposal'];
const PERMS = {
  acquisition: { view: 'fa_assets.view', create: 'fa_assets.create', approve: 'fa_assets.approve', post: 'fa_assets.capitalize', reverse: 'fa_assets.reverse' },
  project_cost: { view: 'fa_projects.view', create: 'fa_projects.create', approve: 'fa_projects.approve', post: 'fa_projects.post', reverse: 'fa_projects.reverse' },
  capitalization: { view: 'fa_projects.view', create: 'fa_projects.create', approve: 'fa_projects.approve', post: 'fa_projects.capitalize', reverse: 'fa_projects.reverse' },
  improvement: { view: 'fa_improvements.view', create: 'fa_improvements.create', approve: 'fa_improvements.approve', post: 'fa_improvements.post', reverse: 'fa_improvements.reverse' },
  impairment: { view: 'fa_impairments.view', create: 'fa_impairments.create', approve: 'fa_impairments.approve', post: 'fa_impairments.post', reverse: 'fa_impairments.reverse' },
  impairment_reversal: { view: 'fa_impairments.view', create: 'fa_impairments.create', approve: 'fa_impairments.approve', post: 'fa_impairments.post', reverse: 'fa_impairments.reverse' },
  estimate_change: { view: 'fa_assets.view', create: 'fa_assets.change_estimate', approve: 'fa_assets.approve', post: 'fa_assets.change_estimate', reverse: null },
  disposal: { view: 'fa_disposals.view', create: 'fa_disposals.create', approve: 'fa_disposals.approve', post: 'fa_disposals.post', reverse: 'fa_disposals.reverse' },
};
const REASONS = ['sale', 'damage', 'loss', 'scrap', 'donation', 'other'];
const IMP_TYPES = ['addition', 'improvement', 'component_replacement', 'life_extension', 'capacity_increase', 'maintenance'];

function createDocuments(services, C, E) {
  const { db, audit } = services;
  const { fail, need, field, D } = C;
  const row = (id) => db.prepare('SELECT * FROM fa_documents WHERE id = ?').get(id);
  const userName = (id) => (id ? (db.prepare('SELECT username FROM users WHERE id = ?').get(id) || {}).username || null : null);
  function visible(ctx, id, kind) {
    const d = row(id);
    if (!d || (kind && d.kind !== kind) || !ctx.access.branchAllowed(d.branch_id)) fail(404, 'NOT_FOUND', 'غير موجود');
    return d;
  }

  // ── المدخلات ──
  function parse(kind, body, partial) {
    const v = validator(body, { partial }).str('docDate', { required: !partial, pattern: C.DATE_RE }).id('assetId').id('projectId').id('currencyId').id('counterAccountId').id('costCenterId')
      .id('purInvoiceLineId').str('readyDate', { pattern: C.DATE_RE }).id('supplierId').str('invoiceNo', { max: 60 }).str('reason', { max: 1000, multiline: true }).str('supportingDocs', { max: 500 })
      .str('notes', { max: 1000, multiline: true }).bool('capitalize').oneOf('improvementType', IMP_TYPES).int('lifeExtensionMonths', { min: 0, max: 1200 }).id('expenseAccountId')
      .oneOf('newMethod', ['straight_line', 'reducing_balance', 'none']).int('newLifeMonths', { min: 1, max: 1200 }).oneOf('disposalReason', REASONS).id('proceedsAccountId').id('expensesAccountId')
      .str('rateReason', { min: 3, max: 300 }).done();
    for (const k of ['amount', 'recoverableAmount', 'proceeds', 'sellingExpenses', 'newSalvage', 'openingAccum']) if (body[k] !== undefined && body[k] !== '' && body[k] !== null) v[k] = C.dec(body[k], 'amount', k);
    if (body.newRate !== undefined && body.newRate !== '' && body.newRate !== null) v.newRate = C.dec(body.newRate, 'rate', 'newRate', { positive: true });
    if (Array.isArray(body.lines)) {
      if (body.lines.length > 200) throw field('lines', 'TOO_MANY');
      v.lines = body.lines.map((l, i) => {
        const id = Number(l && l.assetId);
        if (!Number.isSafeInteger(id) || id < 1) throw field('lines', 'INVALID', { line: i + 1 });
        return { assetId: id, amount: C.dec(l.amount, 'amount', 'lines.amount', { positive: true }) };
      });
    }
    for (const k of ['docDate', 'readyDate']) if (v[k] && v[k] > C.today()) throw field(k, 'FUTURE_DATE');
    if (!partial) {
      if (['acquisition', 'improvement', 'impairment', 'impairment_reversal', 'estimate_change', 'disposal'].includes(kind) && v.assetId == null) throw field('assetId', 'REQUIRED');
      if (['project_cost', 'capitalization'].includes(kind) && v.projectId == null) throw field('projectId', 'REQUIRED');
    }
    return v;
  }
  /** التحقق المشترك (حفظ وترحيل) — يعيد الأصل/المشروع وسطر المشتريات. */
  function validate(ctx, kind, d) {
    const out = {};
    if (d.asset_id != null) {
      out.asset = C.asset(ctx, d.asset_id);
      if (['disposed', 'sold', 'cancelled'].includes(out.asset.status)) fail(409, 'ASSET_CLOSED', 'الأصل مستبعد/ملغى', { asset: out.asset.code });
      if (kind === 'acquisition' && out.asset.status !== 'under_construction') fail(409, 'ALREADY_CAPITALIZED', 'الأصل مرسمل من قبل', { asset: out.asset.code });
      if (kind === 'disposal') {
        const other = db.prepare("SELECT number, id FROM fa_documents WHERE kind = 'disposal' AND asset_id = ? AND status NOT IN ('cancelled', 'reversed') AND id IS NOT ?").get(out.asset.id, d.id ?? null);
        if (other) fail(409, 'DISPOSAL_EXISTS', 'للأصل مستند استبعاد قائم', { document: other.number || `#${other.id}` });
      }
      if (['improvement', 'impairment', 'impairment_reversal', 'estimate_change', 'disposal'].includes(kind) && !['ready', 'active', 'idle'].includes(out.asset.status)) fail(409, 'ASSET_NOT_IN_SERVICE', 'الأصل غير مرسمل/غير جاهز', { asset: out.asset.code });
    }
    if (d.project_id != null) {
      out.project = db.prepare('SELECT * FROM fa_projects WHERE id = ?').get(d.project_id);
      if (!out.project || !ctx.access.branchAllowed(out.project.branch_id)) throw field('projectId', 'NOT_FOUND');
      if (out.project.status !== 'open') fail(409, 'PROJECT_CLOSED', 'المشروع مرسمل/ملغى');
    }
    if (d.pur_invoice_line_id != null) {
      const l = db.prepare(`SELECT l.*, i.status inv_status, i.kind inv_kind, i.branch_id inv_branch, i.invoice_date, i.number inv_number, i.journal_id, j.gl_number, i.supplier_id, i.supplier_invoice_no
        FROM pur_invoice_lines l JOIN pur_invoices i ON i.id = l.invoice_id LEFT JOIN pur_journals j ON j.id = i.journal_id WHERE l.id = ?`).get(d.pur_invoice_line_id);
      if (!l || !ctx.access.branchAllowed(l.inv_branch)) throw field('purInvoiceLineId', 'NOT_FOUND');
      if (l.inv_status !== 'posted' || !['invoice', 'debit_note'].includes(l.inv_kind) || l.line_kind !== 'service' || !l.base_amount || !l.gl_number) throw field('purInvoiceLineId', 'NOT_A_POSTED_SERVICE_LINE');
      const target = kind === 'project_cost' ? out.project && out.project.cip_account_id : out.asset && out.asset.asset_account_id;
      if (l.account_id !== target) throw field('purInvoiceLineId', 'ACCOUNT_MISMATCH');
      if (l.inv_branch !== (out.asset ? out.asset.branch_id : out.project.branch_id)) throw field('purInvoiceLineId', 'OTHER_BRANCH');
      if (!['acquisition', 'project_cost', 'improvement'].includes(kind) || (kind === 'improvement' && d.capitalize !== 1)) throw field('purInvoiceLineId', 'NOT_ALLOWED');
      const usedBy = db.prepare("SELECT number, id FROM fa_documents WHERE pur_invoice_line_id = ? AND status NOT IN ('cancelled', 'reversed') AND id IS NOT ?").get(l.id, d.id ?? null);
      if (usedBy) throw field('purInvoiceLineId', 'LINE_ALREADY_USED', { document: usedBy.number || `#${usedBy.id}` });
      out.purLine = l;
    } else if (['acquisition', 'project_cost'].includes(kind) || (kind === 'improvement')) {
      if (d.counter_account_id != null) {
        C.postable(ctx, d.counter_account_id, 'counterAccountId');
        // [v1.2.1 FIX-07] الحساب المقابل لا يكون حساب مراقبة لدفتر فرعي (مثل حساب الموردين: الشراء الآجل للأصل يمر بفاتورة مشتريات مرتبطة)
        if (services.ledger.controlOf(d.counter_account_id).length) throw field('counterAccountId', 'CONTROL_ACCOUNT');
      }
    }
    if (kind === 'improvement' && d.capitalize === 0 && d.expense_account_id != null) C.postable(ctx, d.expense_account_id, 'expenseAccountId');
    if (kind === 'disposal') {
      if (d.proceeds_account_id != null) C.postable(ctx, d.proceeds_account_id, 'proceedsAccountId');
      if (d.expenses_account_id != null) C.postable(ctx, d.expenses_account_id, 'expensesAccountId');
      // [v1.2.1 FIX-07] لا حساب مراقبة لدفتر فرعي (العملاء/الموردين...) كحساب متحصلات أو مصروفات بيع: يتحصل من العميل بفاتورة/سند مختص
      for (const [col, f] of [['proceeds_account_id', 'proceedsAccountId'], ['expenses_account_id', 'expensesAccountId']]) {
        if (d[col] != null && services.ledger.controlOf(d[col]).length) throw field(f, 'CONTROL_ACCOUNT');
      }
    }
    return out;
  }
  const COLS = { docDate: 'doc_date', assetId: 'asset_id', projectId: 'project_id', currencyId: 'currency_id', amount: 'amount', counterAccountId: 'counter_account_id', costCenterId: 'cost_center_id',
    purInvoiceLineId: 'pur_invoice_line_id', improvementType: 'improvement_type', lifeExtensionMonths: 'life_extension_months', newMethod: 'new_method', newLifeMonths: 'new_life_months', newRate: 'new_rate',
    newSalvage: 'new_salvage', recoverableAmount: 'recoverable_amount', disposalReason: 'disposal_reason', proceeds: 'proceeds', sellingExpenses: 'selling_expenses', proceedsAccountId: 'proceeds_account_id',
    expensesAccountId: 'expenses_account_id', readyDate: 'ready_date', supplierId: 'supplier_id', invoiceNo: 'invoice_no', reason: 'reason', supportingDocs: 'supporting_docs', notes: 'notes', rateReason: 'rate_reason' };
  function materialize(kind, d, prev = {}) {
    const n = { ...prev };
    for (const [k, col] of Object.entries(COLS)) if (k in d) n[col] = d[k] ?? null;
    if ('capitalize' in d) n.capitalize = d.capitalize ? 1 : 0;
    if ('expenseAccountId' in d) n.expense_account_id = d.expenseAccountId ?? null;
    if (n.currency_id == null) n.currency_id = C.base().id;
    if (n.amount == null) n.amount = '0';
    if (kind === 'improvement' && n.capitalize == null) n.capitalize = 1;
    if (d.lines) n._lines = d.lines;
    if (d.openingAccum !== undefined) n._openingAccum = d.openingAccum;
    return n;
  }
  function details(n) { return { ...(n.details ? JSON.parse(n.details) : {}), ...(n._openingAccum !== undefined ? { openingAccum: n._openingAccum } : {}) }; }

  function create(ctx, kind, body) {
    if (!KINDS.includes(kind)) fail(404, 'NOT_FOUND', 'نوع مستند غير معروف');
    need(ctx, PERMS[kind].create);
    const d = parse(kind, body, false);
    return inTransaction(db, () => {
      const n = materialize(kind, d);
      const o = validate(ctx, kind, n);
      const branchId = o.asset ? o.asset.branch_id : o.project.branch_id;
      ctx.access.assertBranch(branchId);
      const rate = C.rateFor(ctx, n.currency_id, n.doc_date, body);
      const id = Number(db.prepare(`INSERT INTO fa_documents (kind, branch_id, doc_date, asset_id, project_id, currency_id, rate, rate_source, rate_reason, amount, counter_account_id, cost_center_id, pur_invoice_line_id,
        capitalize, improvement_type, life_extension_months, expense_account_id, new_method, new_life_months, new_rate, new_salvage, recoverable_amount, disposal_reason, proceeds, selling_expenses,
        proceeds_account_id, expenses_account_id, ready_date, supplier_id, invoice_no, reason, supporting_docs, notes, details, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(kind, branchId, n.doc_date, n.asset_id ?? null, n.project_id ?? null, n.currency_id,
        rate.rate, rate.rateSource, rate.rateReason, n.amount, n.counter_account_id ?? null, n.cost_center_id ?? null, n.pur_invoice_line_id ?? null, n.capitalize ?? null, n.improvement_type ?? null,
        n.life_extension_months ?? null, n.expense_account_id ?? null, n.new_method ?? null, n.new_life_months ?? null, n.new_rate ?? null, n.new_salvage ?? null, n.recoverable_amount ?? null,
        n.disposal_reason ?? null, n.proceeds ?? null, n.selling_expenses ?? null, n.proceeds_account_id ?? null, n.expenses_account_id ?? null, n.ready_date ?? null, n.supplier_id ?? null,
        n.invoice_no ?? null, n.reason ?? null, n.supporting_docs ?? null, n.notes ?? null, JSON.stringify(details(n)), ctx.user.id).lastInsertRowid);
      if (n._lines) saveLines(ctx, id, n);
      audit.fromCtx(ctx, { action: `fa_document.${kind}_created`, source: 'fixed-assets', entityType: 'fa_document', entityId: id, details: { asset: o.asset ? o.asset.code : null, project: o.project ? o.project.code : null, amount: n.amount } });
      return id;
    });
  }
  function saveLines(ctx, id, n) {
    db.prepare('DELETE FROM fa_cap_lines WHERE doc_id = ?').run(id);
    const seen = new Set();
    for (const [i, l] of n._lines.entries()) {
      if (seen.has(l.assetId)) throw field('lines', 'DUPLICATE_ASSET', { line: i + 1 });
      seen.add(l.assetId);
      const a = C.asset(ctx, l.assetId, 'lines');
      if (a.status !== 'under_construction') fail(409, 'ALREADY_CAPITALIZED', 'الأصل مرسمل من قبل', { asset: a.code });
      if (a.project_id != null && a.project_id !== n.project_id) throw field('lines', 'OTHER_PROJECT', { line: i + 1 });
      if (a.branch_id !== db.prepare('SELECT branch_id FROM fa_projects WHERE id = ?').get(n.project_id).branch_id) throw field('lines', 'OTHER_BRANCH', { line: i + 1 });
      db.prepare('INSERT INTO fa_cap_lines (doc_id, asset_id, amount) VALUES (?, ?, ?)').run(id, l.assetId, l.amount);
    }
  }
  function update(ctx, kind, id, body) {
    need(ctx, PERMS[kind].create);
    const d = parse(kind, body, true);
    return inTransaction(db, () => {
      const o0 = visible(ctx, id, kind);
      if (!['draft', 'submitted'].includes(o0.status)) fail(409, 'NOT_DRAFT', 'المستند ليس مسودة؛ المرحّل يُعكس');
      const n = materialize(kind, d, o0);
      validate(ctx, kind, n);
      const rate = C.rateFor(ctx, n.currency_id, n.doc_date, body);
      const sets = Object.values(COLS).concat(['capitalize', 'expense_account_id', 'currency_id']).filter((c, i, a) => a.indexOf(c) === i);
      db.prepare(`UPDATE fa_documents SET ${sets.map((c) => `${c} = ?`).join(', ')}, rate = ?, rate_source = ?, details = ?, status = 'draft', submitted_by = NULL, submitted_at = NULL, approved_by = NULL, approved_at = NULL,
        updated_at = ${C.stamp} WHERE id = ?`).run(...sets.map((c) => n[c] ?? null), rate.rate, rate.rateSource, JSON.stringify(details(n)), id);
      if (n._lines) saveLines(ctx, id, n);
      audit.fromCtx(ctx, { action: `fa_document.${kind}_updated`, source: 'fixed-assets', entityType: 'fa_document', entityId: id, details: { fields: Object.keys(d) } });
      return id;
    });
  }
  function cancel(ctx, kind, id) {
    need(ctx, PERMS[kind].create);
    return inTransaction(db, () => {
      const o = visible(ctx, id, kind);
      if (!['draft', 'submitted', 'approved'].includes(o.status)) fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
      db.prepare(`UPDATE fa_documents SET status = 'cancelled', cancelled_by = ?, cancelled_at = ${C.stamp} WHERE id = ?`).run(ctx.user.id, id);
      audit.fromCtx(ctx, { action: `fa_document.${kind}_cancelled`, source: 'fixed-assets', entityType: 'fa_document', entityId: id });
      return id;
    });
  }
  function submit(ctx, kind, id) {
    need(ctx, PERMS[kind].create);
    return inTransaction(db, () => {
      const o = visible(ctx, id, kind);
      if (o.status !== 'draft') fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
      db.prepare(`UPDATE fa_documents SET status = 'submitted', submitted_by = ?, submitted_at = ${C.stamp} WHERE id = ?`).run(ctx.user.id, id);
      audit.fromCtx(ctx, { action: `fa_document.${kind}_submitted`, source: 'fixed-assets', entityType: 'fa_document', entityId: id });
      return id;
    });
  }
  function approve(ctx, kind, id) {
    need(ctx, PERMS[kind].approve);
    return inTransaction(db, () => {
      const o = visible(ctx, id, kind);
      if (o.status !== 'submitted') fail(409, 'INVALID_STATUS', 'المستند ليس مقدمًا للاعتماد');
      if (o.created_by === ctx.user.id || o.submitted_by === ctx.user.id) fail(409, 'APPROVER_MUST_DIFFER', 'المعتمِد يجب أن يختلف عن المنشئ/المقدّم');
      db.prepare(`UPDATE fa_documents SET status = 'approved', approved_by = ?, approved_at = ${C.stamp} WHERE id = ?`).run(ctx.user.id, id);
      audit.fromCtx(ctx, { action: `fa_document.${kind}_approved`, source: 'fixed-assets', entityType: 'fa_document', entityId: id });
      return id;
    });
  }

  // ── الترحيل ──
  const toBase = (x, rate) => C.amt(D.mul(x, rate));
  /** يرحّل قيد المستند (سطور المستند + إهلاك مستحق قبله) ثم يسجل الحركات. */
  function postWith(ctx, v, { lines, depPlans = [], description }) {
    const gl = [...lines];
    for (const p of depPlans) gl.push(...E.glFor(p.asset, p.line));
    if (!gl.length) return null;
    const j = C.J.postJournal(ctx, { sourceKind: 'document', sourceId: v.id, branchId: v.branch_id, date: v.doc_date, description, lines: gl });
    const journal = { ...j, date: v.doc_date };
    for (const p of depPlans) E.record(p.asset, p.line, { docId: v.id, journal });
    return journal;
  }
  /**
   * [v1.2.1 FIX-03] حارس التاريخ الرجعي للأصول: المستند الذي يغيّر قيمة الأصل (تحسين رأسمالي/انخفاض/عكس انخفاض/استبعاد) لا يسبق
   * آخر إهلاك فعّال (وإلا قيس على قيمة لاحقة لتاريخه ولم يُعَد احتساب إهلاك الفترات بينهما) ولا آخر حركة قائمة على الأصل.
   * الحل المعتمد هو المنع (لا إعادة احتساب تاريخية): الطريق الصحيح هو عكس دفعات الإهلاك اللاحقة ثم ترحيل المستند.
   */
  function assertValueChangeDate(a, docDate, purpose) {
    const msg = 'تاريخ المستند يسبق آخر إهلاك/حركة مرحّلة على الأصل؛ المستند يغيّر قيمة الأصل وسيُقاس على قيمة لاحقة لتاريخه دون إعادة احتساب الإهلاك — اعكس دفعات الإهلاك اللاحقة أولًا أو استخدم تاريخًا لاحقًا';
    // الاستبعاد: فحص الإهلاك اللاحق قائم في catchUp (DEPRECIATED_BEYOND_DATE)؛ هنا الحركات اللاحقة الأخرى (تحسين/انخفاض/نقل) فقط
    if (purpose !== 'disposal') {
      const cut = E.cutoff(docDate, C.settings().convention, 'change');
      services.backdate.assert({ date: cut, code: 'FA_BACKDATED_VALUE_CHANGE', message: msg, entity: { asset: a.code, docDate },
        sources: [{ kind: 'depreciation', sql: 'SELECT max(to_date) d FROM fa_dep_lines WHERE asset_id = ? AND active = 1', params: [a.id] }] });
    }
    services.backdate.assert({ date: docDate, code: 'FA_BACKDATED_VALUE_CHANGE', message: msg, entity: { asset: a.code, docDate },
      sources: [{ kind: 'asset_txn', sql: "SELECT max(txn_date) d FROM fa_txns WHERE asset_id = ? AND kind NOT IN ('reversal', 'depreciation') AND reversed_by IS NULL", params: [a.id] }] });
  }
  function depBefore(a, onDate, purpose) {
    const line = E.catchUp(a, onDate, purpose);
    return line ? [{ asset: a, line }] : [];
  }
  function setReady(a, readyDate, ctx) {
    const s = C.settings();
    const depStart = E.startFor(readyDate, s.convention);
    db.prepare(`UPDATE fa_assets SET status = 'ready', ready_date = ?, dep_start_date = ?, updated_at = ${C.stamp} WHERE id = ?`).run(readyDate, depStart, a.id);
    // التقدير الأولي يسري من بداية الإهلاك؛ والتخريدية من نسبة التصنيف إن لم تُحدد
    const e = db.prepare('SELECT * FROM fa_estimates WHERE asset_id = ? ORDER BY id LIMIT 1').get(a.id);
    const c = db.prepare('SELECT * FROM fa_categories WHERE id = ?').get(a.category_id);
    const cost = C.state(a.id).cost;
    let salvage = e.salvage;
    if (D.isZero(salvage) && c.salvage_pct) salvage = C.amt(D.div(D.mul(cost, c.salvage_pct), '100'));
    if (D.gte(salvage, cost) && !D.isZero(cost) && e.method !== 'none') fail(409, 'SALVAGE_EXCEEDS_COST', 'القيمة التخريدية لا تبلغ التكلفة', { salvage, cost });
    db.prepare('UPDATE fa_estimates SET effective_date = ?, salvage = ? WHERE id = ?').run(depStart, salvage, e.id);
    void ctx;
  }
  function post(ctx, kind, id, body = {}) {
    need(ctx, PERMS[kind].post);
    return C.once(ctx, body.idempotencyKey, `fa.${kind}.post`, () => {
      const v = visible(ctx, id, kind);
      if (v.status === 'posted') fail(409, 'ALREADY_POSTED', 'المستند مرحّل من قبل', { number: v.number });
      if (!['draft', 'submitted', 'approved'].includes(v.status)) fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
      if (C.settings().require_approval === 1 && v.status !== 'approved') fail(409, 'APPROVAL_REQUIRED', 'المستند يتطلب اعتمادًا قبل الترحيل');
      const o = validate(ctx, kind, v);
      C.preflight(ctx, v.branch_id, v.doc_date);
      const a = o.asset;
      const num = C.issueNumber(ctx, 'fa_document', v.branch_id, v.doc_date, id);
      v.number = num.number;
      const amountBase = kind === 'capitalization' ? null : (o.purLine ? o.purLine.base_amount : toBase(v.amount, v.rate));
      const doc = { currency_id: v.currency_id, rate: v.rate, rate_source: v.rate_source };
      const counter = () => { if (v.counter_account_id == null) throw field('counterAccountId', 'REQUIRED'); return v.counter_account_id; };
      const txn = (journal, t) => C.addTxn({ branchId: a ? a.branch_id : v.branch_id, date: journal.date, docId: id, glSourceType: journal.glSourceType || 'fixed_assets', glSourceId: journal.journalId, glNumber: journal.glNumber, ...t });
      const purJournal = () => ({ journalId: o.purLine.journal_id, glNumber: o.purLine.gl_number, date: o.purLine.invoice_date, glSourceType: 'purchasing' });
      const label = `${num.number}`;
      let journal = null; const extra = {};
      if (o.purLine && v.doc_date !== o.purLine.invoice_date) fail(409, 'DATE_MUST_EQUAL_INVOICE', 'تاريخ المستند = تاريخ فاتورة المشتريات المرتبطة', { invoiceDate: o.purLine.invoice_date });

      if (kind === 'acquisition') {
        if (!D.gt(amountBase, '0')) throw field('amount', 'MUST_BE_POSITIVE');
        if (!v.ready_date) throw field('readyDate', 'REQUIRED');
        const opening = details(v).openingAccum;
        if (o.purLine) journal = purJournal();
        else {
          const gl = [C.J.baseLine('asset', a.asset_account_id, amountBase)];
          if (opening && D.gt(opening, '0')) {
            if (!D.lt(opening, amountBase)) throw field('openingAccum', 'EXCEEDS_COST');
            if (v.currency_id !== C.base().id) throw field('openingAccum', 'BASE_CURRENCY_ONLY');
            // أصل منقول من نظام سابق: التكلفة مدين، المجمع الافتتاحي دائن، والصافي على حساب الأرصدة الافتتاحية
            gl.push(C.J.baseLine('accum', a.accum_account_id, C.neg(opening)));
            gl.push(C.J.baseLine('counter', counter(), C.neg(D.canonical(D.sub(amountBase, opening)))));
          } else gl.push(C.J.fcLine('counter', counter(), doc, C.neg(v.amount), C.neg(amountBase), v.cost_center_id));
          journal = postWith(ctx, v, { lines: gl, description: `اقتناء أصل ${a.code} — ${label}` });
        }
        txn(journal, { assetId: a.id, kind: 'acquisition', cost: amountBase, description: label });
        if (v.supplier_id || v.invoice_no) db.prepare('UPDATE fa_assets SET supplier_id = coalesce(?, supplier_id), invoice_no = coalesce(?, invoice_no), acquisition_ref = ? WHERE id = ?').run(v.supplier_id, v.invoice_no, num.number, a.id);
        else db.prepare('UPDATE fa_assets SET acquisition_ref = ? WHERE id = ?').run(num.number, a.id);
        setReady(a, v.ready_date, ctx);
        if (opening && D.gt(opening, '0') && !o.purLine) {
          // مجمع إهلاك افتتاحي (أصل منقول من نظام سابق): سطر إهلاك موثق حتى تاريخ المستند ⇒ لا إهلاك مكرر للفترة نفسها
          const a2 = C.assetRow(a.id);
          const to = E.addDays(v.doc_date, -1);
          if (to < a2.dep_start_date) throw field('openingAccum', 'BEFORE_DEPRECIATION_START');
          const lid = Number(db.prepare(`INSERT INTO fa_dep_lines (doc_id, asset_id, branch_id, cost_center_id, from_date, to_date, amount, hypo_amount, basis, journal_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, a.id, a.branch_id, a.cost_center_id, a2.dep_start_date, to, opening, opening, JSON.stringify({ opening: true }), journal.journalId).lastInsertRowid);
          txn(journal, { assetId: a.id, kind: 'depreciation', accum: opening, depLineId: lid, description: 'opening accumulated depreciation' });
        }
        extra.cost = amountBase;
      } else if (kind === 'project_cost') {
        if (!D.gt(amountBase, '0')) throw field('amount', 'MUST_BE_POSITIVE');
        const p = o.project;
        journal = o.purLine ? purJournal() : postWith(ctx, v, { lines: [C.J.baseLine('cip', p.cip_account_id, amountBase, p.cost_center_id), C.J.fcLine('counter', counter(), doc, C.neg(v.amount), C.neg(amountBase), v.cost_center_id)],
          description: `تكلفة مشروع ${p.code} — ${label}` });
        db.prepare('INSERT INTO fa_project_txns (project_id, txn_date, kind, amount, doc_id, gl_source_type, gl_source_id, gl_number, description) VALUES (?, ?, \'cost\', ?, ?, ?, ?, ?, ?)')
          .run(p.id, journal.date, amountBase, id, journal.glSourceType || 'fixed_assets', journal.journalId, journal.glNumber, (v.reason || v.notes || label).slice(0, 300));
        extra.cost = amountBase;
      } else if (kind === 'capitalization') {
        const p = o.project;
        const ls = db.prepare('SELECT * FROM fa_cap_lines WHERE doc_id = ? ORDER BY id').all(id);
        if (!ls.length) throw field('lines', 'REQUIRED');
        if (!v.ready_date) throw field('readyDate', 'REQUIRED');
        if (v.ready_date < p.start_date) throw field('readyDate', 'BEFORE_PROJECT_START');
        const total = D.canonical(D.sum(ls.map((l) => l.amount)));
        const bal = db.prepare('SELECT dec_sum(amount) s FROM fa_project_txns WHERE project_id = ?').get(p.id).s || '0';
        if (D.gt(total, bal)) fail(409, 'CAPITALIZATION_EXCEEDS_BALANCE', 'الرسملة تتجاوز رصيد المشروع', { balance: bal, total });
        const assets = ls.map((l) => { const x = C.asset(ctx, l.asset_id, 'lines'); if (x.status !== 'under_construction') fail(409, 'ALREADY_CAPITALIZED', 'الأصل مرسمل من قبل', { asset: x.code }); return x; });
        const gl = ls.map((l, i) => C.J.baseLine('asset', assets[i].asset_account_id, l.amount));
        gl.push(C.J.baseLine('cip', p.cip_account_id, C.neg(total), p.cost_center_id));
        journal = postWith(ctx, v, { lines: gl, description: `رسملة مشروع ${p.code} — ${label}` });
        db.prepare('INSERT INTO fa_project_txns (project_id, txn_date, kind, amount, doc_id, gl_source_type, gl_source_id, gl_number, description) VALUES (?, ?, \'capitalization\', ?, ?, \'fixed_assets\', ?, ?, ?)')
          .run(p.id, journal.date, C.neg(total), id, journal.journalId, journal.glNumber, label);
        ls.forEach((l, i) => {
          C.addTxn({ assetId: assets[i].id, branchId: assets[i].branch_id, date: journal.date, kind: 'capitalization', cost: l.amount, docId: id, glSourceId: journal.journalId, glNumber: journal.glNumber, description: label });
          db.prepare('UPDATE fa_assets SET project_id = ?, acquisition_ref = ? WHERE id = ?').run(p.id, num.number, assets[i].id);
          setReady(assets[i], v.ready_date, ctx);
        });
        if (D.eq(total, bal) && body.closeProject !== false) db.prepare(`UPDATE fa_projects SET status = 'capitalized', updated_at = ${C.stamp} WHERE id = ?`).run(p.id);
        extra.cost = total;
      } else if (kind === 'improvement') {
        if (!D.gt(amountBase, '0')) throw field('amount', 'MUST_BE_POSITIVE');
        if (v.capitalize === 1) {
          assertValueChangeDate(a, v.doc_date, 'change');
          const dep = depBefore(a, v.doc_date, 'change');
          if (o.purLine) {
            journal = dep.length ? postWith(ctx, v, { lines: [], depPlans: dep, description: `إهلاك حتى تحسين ${a.code} — ${label}` }) : null;
            const pj = purJournal();
            txn(pj, { assetId: a.id, kind: 'improvement', cost: amountBase, description: label });
            journal = journal || pj;
          } else {
            journal = postWith(ctx, v, { lines: [C.J.baseLine('asset', a.asset_account_id, amountBase), C.J.fcLine('counter', counter(), doc, C.neg(v.amount), C.neg(amountBase), v.cost_center_id)], depPlans: dep,
              description: `تحسين رأسمالي ${a.code} — ${label}` });
            txn(journal, { assetId: a.id, kind: 'improvement', cost: amountBase, description: label });
          }
          if (v.life_extension_months) {
            const e = C.estimate(a.id);
            const st = C.state(a.id);
            const eff = E.addDays(E.cutoff(v.doc_date, C.settings().convention, 'change'), 1);
            db.prepare('INSERT INTO fa_estimates (asset_id, effective_date, method, useful_life_months, rate, salvage, doc_id, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
              .run(a.id, st.depreciatedTo && st.depreciatedTo >= eff ? E.addDays(st.depreciatedTo, 1) : eff, e.method, e.useful_life_months ? e.useful_life_months + v.life_extension_months : null, e.rate, e.salvage, id, ctx.user.id);
          }
        } else {
          // مصروف تشغيلي (صيانة): لا يغيّر تكلفة الأصل ولا قيمته الدفترية
          if (v.expense_account_id == null) throw field('expenseAccountId', 'REQUIRED');
          journal = postWith(ctx, v, { lines: [C.J.baseLine('maintenance', v.expense_account_id, amountBase, v.cost_center_id ?? a.cost_center_id), C.J.fcLine('counter', counter(), doc, C.neg(v.amount), C.neg(amountBase))],
            description: `مصروف صيانة ${a.code} — ${label}` });
        }
        extra.cost = v.capitalize === 1 ? amountBase : '0';
      } else if (kind === 'impairment' || kind === 'impairment_reversal') {
        if (v.recoverable_amount == null) throw field('recoverableAmount', 'REQUIRED');
        if (!v.reason || v.reason.trim().length < 3) throw field('reason', 'REQUIRED');
        if (!a.impairment_loss_account_id) fail(409, 'ACCOUNTING_SETTINGS_MISSING', 'حساب خسائر انخفاض القيمة غير محدد للأصل/التصنيف', { role: 'impairment_loss' });
        assertValueChangeDate(a, v.doc_date, 'change');
        const dep = depBefore(a, v.doc_date, 'change');
        const st = C.state(a.id);
        const nbvAfterDep = D.canonical(D.sub(st.nbv, D.sum(dep.map((x) => x.line.amount).concat(['0']))));
        const hypoNbv = D.canonical(D.sub(st.cost, D.add(st.hypoAccum, D.sum(dep.map((x) => x.line.hypo).concat(['0'])))));
        let amount;
        if (kind === 'impairment') {
          amount = D.canonical(D.sub(nbvAfterDep, v.recoverable_amount));
          if (!D.gt(amount, '0')) fail(409, 'NO_IMPAIRMENT', 'القيمة القابلة للاسترداد لا تقل عن القيمة الدفترية', { nbv: nbvAfterDep, recoverable: v.recoverable_amount });
        } else {
          // العكس: حتى القيمة القابلة للاسترداد، ولا يتجاوز الانخفاض القائم ولا القيمة الدفترية لو لم يحدث انخفاض
          const cap = D.min(st.impairment, D.sub(hypoNbv, nbvAfterDep));
          amount = D.canonical(D.min(D.sub(v.recoverable_amount, nbvAfterDep), cap));
          if (!D.gt(amount, '0')) fail(409, 'NOTHING_TO_REVERSE', 'لا انخفاض قابل للعكس ضمن الحدود', { nbv: nbvAfterDep, recoverable: v.recoverable_amount, impairment: st.impairment, hypotheticalNbv: hypoNbv });
          extra.cap = D.canonical(cap);
        }
        const sign = kind === 'impairment' ? 1 : -1;
        const gl = [C.J.baseLine('impairment_loss', a.impairment_loss_account_id, sign > 0 ? amount : C.neg(amount), v.cost_center_id ?? a.cost_center_id),
          C.J.baseLine('accum_impairment', C.accumImpAcc(a), sign > 0 ? C.neg(amount) : amount)];
        journal = postWith(ctx, v, { lines: gl, depPlans: dep, description: `${kind === 'impairment' ? 'انخفاض قيمة' : 'عكس انخفاض قيمة'} ${a.code} — ${label}` });
        txn(journal, { assetId: a.id, kind, impairment: sign > 0 ? amount : C.neg(amount), description: v.reason.slice(0, 300) });
        Object.assign(extra, { nbvBefore: nbvAfterDep, recoverable: v.recoverable_amount, amount, hypotheticalNbv: hypoNbv });
      } else if (kind === 'estimate_change') {
        if (v.new_method == null && v.new_life_months == null && v.new_rate == null && v.new_salvage == null) throw field('newLifeMonths', 'REQUIRED');
        if (!v.reason || v.reason.trim().length < 3) throw field('reason', 'REQUIRED');
        const dep = depBefore(a, v.doc_date, 'change');
        if (dep.length) journal = postWith(ctx, v, { lines: [], depPlans: dep, description: `إهلاك حتى تغيير تقدير ${a.code} — ${label}` });
        const e = C.estimate(a.id);
        const st = C.state(a.id);
        const method = v.new_method || e.method; const life = v.new_life_months ?? e.useful_life_months; const rate = v.new_rate ?? e.rate; const salvage = v.new_salvage ?? e.salvage;
        if (method !== 'none' && !life) throw field('newLifeMonths', 'REQUIRED');
        if (method === 'reducing_balance' && !rate) throw field('newRate', 'REQUIRED');
        if (D.gt(salvage, st.nbv)) throw field('newSalvage', 'EXCEEDS_NBV');
        const eff0 = E.addDays(E.cutoff(v.doc_date, C.settings().convention, 'change'), 1);
        const eff = st.depreciatedTo && st.depreciatedTo >= eff0 ? E.addDays(st.depreciatedTo, 1) : eff0;
        db.prepare('INSERT INTO fa_estimates (asset_id, effective_date, method, useful_life_months, rate, salvage, doc_id, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(a.id, eff, method, method === 'none' ? null : life, method === 'reducing_balance' ? rate : null, salvage, id, ctx.user.id);
        Object.assign(extra, { before: { method: e.method, life: e.useful_life_months, rate: e.rate, salvage: e.salvage }, after: { method, life, rate, salvage }, effectiveDate: eff });
      } else if (kind === 'disposal') {
        if (!v.disposal_reason) throw field('disposalReason', 'REQUIRED');
        if (db.prepare("SELECT 1 FROM fa_transfers WHERE asset_id = ? AND status IN ('draft', 'submitted', 'approved')").get(a.id)) fail(409, 'OPEN_TRANSFER', 'للأصل مستند نقل مفتوح');
        const proceeds = v.proceeds || '0'; const expenses = v.selling_expenses || '0';
        if (v.disposal_reason === 'sale' && !D.gt(proceeds, '0')) throw field('proceeds', 'REQUIRED');
        if (!a.disposal_account_id) fail(409, 'ACCOUNTING_SETTINGS_MISSING', 'حساب أرباح/خسائر الاستبعاد غير محدد', { role: 'disposal' });
        assertValueChangeDate(a, v.doc_date, 'disposal');   // [v1.2.1] لا استبعاد بتاريخ يسبق تحسينًا/انخفاضًا/نقلًا لاحقًا
        const dep = depBefore(a, v.doc_date, 'disposal');
        const st = C.state(a.id);
        const depAmt = D.sum(dep.map((x) => x.line.amount).concat(['0']));
        const accum = D.canonical(D.add(st.accum, depAmt)); const imp = st.impairment; const cost = st.cost;
        const nbv = D.canonical(D.sub(D.sub(cost, accum), imp));
        const proceedsBase = toBase(proceeds, v.rate); const expensesBase = toBase(expenses, v.rate);
        const gain = D.canonical(D.sub(D.sub(proceedsBase, expensesBase), nbv));
        const gl = [C.J.baseLine('asset', a.asset_account_id, C.neg(cost))];
        if (!D.isZero(accum)) gl.push(C.J.baseLine('accum', a.accum_account_id, accum));
        if (!D.isZero(imp)) gl.push(C.J.baseLine('accum_impairment', C.accumImpAcc(a), imp));
        if (D.gt(proceeds, '0')) gl.push(C.J.fcLine('proceeds', v.proceeds_account_id ?? C.settingAcc('disposal_clearing_account_id', 'disposal_clearing'), doc, proceeds, proceedsBase));
        if (D.gt(expenses, '0')) {
          if (v.expenses_account_id == null) throw field('expensesAccountId', 'REQUIRED');
          gl.push(C.J.fcLine('selling_expenses', v.expenses_account_id, doc, C.neg(expenses), C.neg(expensesBase)));
        }
        // الربح دائن/الخسارة مدين على حساب الاستبعاد (لا إيراد مبيعات تلقائي)
        gl.push(C.J.baseLine('disposal', a.disposal_account_id, C.neg(gain), v.cost_center_id ?? a.cost_center_id));
        journal = postWith(ctx, v, { lines: gl, depPlans: dep, description: `استبعاد أصل ${a.code} (${v.disposal_reason}) — ${label}` });
        txn(journal, { assetId: a.id, kind: 'disposal', cost: C.neg(cost), accum: C.neg(accum), impairment: C.neg(imp), description: v.disposal_reason });
        db.prepare(`UPDATE fa_assets SET status = ?, updated_at = ${C.stamp} WHERE id = ?`).run(v.disposal_reason === 'sale' ? 'sold' : 'disposed', a.id);
        Object.assign(extra, { prevStatus: a.status, cost, accum, impairment: imp, nbv, proceeds: proceedsBase, sellingExpenses: expensesBase, gain, depreciationToDate: D.canonical(depAmt) });
      }
      const period = services.fiscal.assertOpen(v.doc_date);
      void period;
      db.prepare(`UPDATE fa_documents SET status = 'posted', number = ?, series_id = ?, fiscal_year_id = ?, base_amount = ?, journal_id = ?, details = ?, posted_by = ?, posted_at = ${C.stamp} WHERE id = ?`)
        .run(num.number, num.seriesId, num.fiscalYearId, extra.cost ?? amountBase ?? null, journal && journal.glSourceType !== 'purchasing' ? journal.journalId : null,
          JSON.stringify({ ...details(v), ...extra, ...(journal && journal.glSourceType === 'purchasing' ? { purchasingEntry: journal.glNumber } : {}) }), ctx.user.id, id);
      audit.fromCtx(ctx, { action: `fa_document.${kind}_posted`, source: 'fixed-assets', entityType: 'fa_document', entityId: id, details: { number: num.number, asset: a ? a.code : null, project: o.project ? o.project.code : null,
        glNumber: journal ? journal.glNumber : null, ...extra } });
      return { id, number: num.number, glNumber: journal ? journal.glNumber : null, ...extra };
    });
  }

  // ── العكس ──
  function reverse(ctx, kind, id, body = {}) {
    if (!PERMS[kind].reverse) fail(409, 'NOT_REVERSIBLE', 'تغيير التقدير لا يُعكس؛ أصدر تغييرًا جديدًا');
    need(ctx, PERMS[kind].reverse);
    const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).str('date', { pattern: C.DATE_RE }).done();
    return C.once(ctx, body.idempotencyKey, `fa.${kind}.reverse`, () => {
      const v = visible(ctx, id, kind);
      if (v.status !== 'posted') fail(409, 'NOT_POSTED', 'المستند غير مرحّل');
      const txns = db.prepare('SELECT * FROM fa_txns WHERE doc_id = ? AND kind <> \'reversal\' AND reversed_by IS NULL ORDER BY id').all(id);
      const assetIds = [...new Set(txns.map((t) => t.asset_id))];
      const firstTxn = txns.length ? txns[0].id : 0;
      C.assertLatest(assetIds, txns.length ? Math.max(...txns.map((t) => t.id)) : firstTxn, v.number);
      if (kind === 'capitalization' || kind === 'acquisition') {
        for (const aid of assetIds) if (db.prepare('SELECT 1 FROM fa_dep_lines WHERE asset_id = ? AND active = 1 AND doc_id IS NOT ? LIMIT 1').get(aid, id)) fail(409, 'LATER_ACTIVITY', 'بدأ إهلاك الأصل؛ اعكس دفعات الإهلاك أولًا');
      }
      if (kind === 'project_cost') {
        const bal = db.prepare('SELECT dec_sum(amount) s FROM fa_project_txns WHERE project_id = ?').get(v.project_id).s || '0';
        if (D.lt(bal, v.base_amount)) fail(409, 'COST_ALREADY_CAPITALIZED', 'التكلفة رُسملت؛ اعكس الرسملة أولًا');
      }
      const date = d.date || (C.today() > v.doc_date ? C.today() : v.doc_date);
      if (date < v.doc_date) fail(409, 'REVERSAL_DATE', 'تاريخ العكس لا يسبق تاريخ المستند');
      C.preflight(ctx, v.branch_id, date);
      const j = v.journal_id ? C.J.reverseJournal(ctx, v.journal_id, { date, description: `عكس ${v.number}` }) : null;
      db.prepare(`UPDATE fa_documents SET status = 'reversed', reversal_journal_id = ?, reversal_reason = ?, reversed_by = ?, reversed_at = ${C.stamp} WHERE id = ?`).run(j ? j.journalId : null, d.reason, ctx.user.id, id);
      // حالة الأصل تعود قبل حركات العكس (الاستبعاد) — المستند معكوس الآن فلا يمنعها الـ trigger
      const det = v.details ? JSON.parse(v.details) : {};
      if (kind === 'disposal') db.prepare(`UPDATE fa_assets SET status = ?, updated_at = ${C.stamp} WHERE id = ?`).run(det.prevStatus || 'active', v.asset_id);
      const own = txns.filter((t) => t.gl_source_type === 'fixed_assets'); const pur = txns.filter((t) => t.gl_source_type === 'purchasing');
      if (own.length) C.reverseTxns(own, { date: j.date || date, glSourceId: j.journalId, glNumber: j.glNumber });
      // حركة مرتبطة بقيد مشتريات: تُفك بمرآة على القيد نفسه (لا قيد جديد؛ سطر الفاتورة يعود متاحًا)
      for (const t of pur) C.reverseTxns([t], { date: t.txn_date, glSourceId: t.gl_source_id, glNumber: t.gl_number });
      db.prepare('UPDATE fa_dep_lines SET active = 0 WHERE doc_id = ? AND active = 1').run(id);
      for (const pt of db.prepare('SELECT * FROM fa_project_txns WHERE doc_id = ? AND kind <> \'reversal\'').all(id)) {
        const rj = pt.gl_source_type === 'purchasing' ? { journalId: pt.gl_source_id, glNumber: pt.gl_number, date: pt.txn_date, src: 'purchasing' } : { journalId: j.journalId, glNumber: j.glNumber, date, src: 'fixed_assets' };
        db.prepare('INSERT INTO fa_project_txns (project_id, txn_date, kind, amount, doc_id, gl_source_type, gl_source_id, gl_number, description, reverses_id) VALUES (?, ?, \'reversal\', ?, ?, ?, ?, ?, ?, ?)')
          .run(pt.project_id, rj.date, C.neg(pt.amount), id, rj.src, rj.journalId, rj.glNumber, `عكس ${v.number}`, pt.id);
      }
      if (kind === 'capitalization') {
        db.prepare(`UPDATE fa_projects SET status = 'open', updated_at = ${C.stamp} WHERE id = ? AND status = 'capitalized'`).run(v.project_id);
        for (const aid of assetIds) db.prepare(`UPDATE fa_assets SET status = 'under_construction', ready_date = NULL, dep_start_date = NULL, updated_at = ${C.stamp} WHERE id = ?`).run(aid);
      }
      if (kind === 'acquisition') db.prepare(`UPDATE fa_assets SET status = 'under_construction', ready_date = NULL, dep_start_date = NULL, updated_at = ${C.stamp} WHERE id = ?`).run(v.asset_id);
      if (kind === 'improvement') {
        const ext = db.prepare('SELECT * FROM fa_estimates WHERE doc_id = ?').get(id);
        if (ext) { const prev = db.prepare('SELECT * FROM fa_estimates WHERE asset_id = ? AND id < ? ORDER BY id DESC LIMIT 1').get(v.asset_id, ext.id);
          db.prepare('INSERT INTO fa_estimates (asset_id, effective_date, method, useful_life_months, rate, salvage, doc_id, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(v.asset_id, ext.effective_date, prev.method, prev.useful_life_months, prev.rate, prev.salvage, id, ctx.user.id); }
      }
      audit.fromCtx(ctx, { action: `fa_document.${kind}_reversed`, source: 'fixed-assets', entityType: 'fa_document', entityId: id, details: { number: v.number, reason: d.reason, date, glNumber: j ? j.glNumber : null } });
      return { id, number: v.number, glNumber: j ? j.glNumber : null };
    });
  }

  // ── معاينة (قبل الترحيل): نفس الحساب دون كتابة ──
  function preview(ctx, kind, id) {
    const v = visible(ctx, id, kind);
    const a = v.asset_id ? C.asset(ctx, v.asset_id) : null;
    const out = { kind, number: v.number, status: v.status };
    if (a && ['improvement', 'impairment', 'impairment_reversal', 'estimate_change', 'disposal'].includes(kind) && ['ready', 'active', 'idle'].includes(a.status)) {
      let line = null; let err = null;
      try { line = E.catchUp(a, v.doc_date, kind === 'disposal' ? 'disposal' : 'change'); } catch (e) { err = e.code; }
      const st = C.state(a.id);
      const depAmt = line ? line.amount : '0';
      const nbv = D.canonical(D.sub(st.nbv, depAmt));
      Object.assign(out, { depreciationToDate: depAmt, depreciationPeriod: line ? { from: line.from, to: line.to } : null, error: err, cost: st.cost, accum: D.canonical(D.add(st.accum, depAmt)), impairment: st.impairment, nbv });
      if (kind === 'disposal') {
        const pb = toBase(v.proceeds || '0', v.rate); const eb = toBase(v.selling_expenses || '0', v.rate);
        out.gain = D.canonical(D.sub(D.sub(pb, eb), nbv)); out.proceeds = pb; out.sellingExpenses = eb;
      }
      if (kind === 'impairment' && v.recoverable_amount) out.impairmentAmount = D.canonical(D.sub(nbv, v.recoverable_amount));
    }
    return out;
  }

  function get(ctx, kind, id) {
    const v = visible(ctx, id, kind);
    const acc = (x) => (x ? db.prepare('SELECT id, code, name_ar nameAr, name_en nameEn FROM accounts WHERE id = ?').get(x) : null);
    const a = v.asset_id ? db.prepare('SELECT id, code, name_ar nameAr, name_en nameEn, status FROM fa_assets WHERE id = ?').get(v.asset_id) : null;
    const p = v.project_id ? db.prepare('SELECT id, code, name_ar nameAr, name_en nameEn, status FROM fa_projects WHERE id = ?').get(v.project_id) : null;
    const pl = v.pur_invoice_line_id ? db.prepare('SELECT l.id, l.line_no lineNo, l.description, l.base_amount baseAmount, i.id invoiceId, i.number invoiceNumber FROM pur_invoice_lines l JOIN pur_invoices i ON i.id = l.invoice_id WHERE l.id = ?').get(v.pur_invoice_line_id) : null;
    return { id: v.id, kind: v.kind, number: v.number, status: v.status, branchId: v.branch_id, docDate: v.doc_date, assetId: v.asset_id, asset: a, projectId: v.project_id, project: p,
      currencyId: v.currency_id, currency: C.cur(v.currency_id).code, rate: v.rate, rateSource: v.rate_source, amount: v.amount, baseAmount: v.base_amount, baseCurrency: C.base().code,
      counterAccountId: v.counter_account_id, counterAccount: acc(v.counter_account_id), costCenterId: v.cost_center_id, purInvoiceLineId: v.pur_invoice_line_id, purLine: pl,
      capitalize: v.capitalize == null ? null : v.capitalize === 1, improvementType: v.improvement_type, lifeExtensionMonths: v.life_extension_months, expenseAccountId: v.expense_account_id,
      newMethod: v.new_method, newLifeMonths: v.new_life_months, newRate: v.new_rate, newSalvage: v.new_salvage, recoverableAmount: v.recoverable_amount, disposalReason: v.disposal_reason,
      proceeds: v.proceeds, sellingExpenses: v.selling_expenses, proceedsAccountId: v.proceeds_account_id, proceedsAccount: acc(v.proceeds_account_id), expensesAccountId: v.expenses_account_id,
      readyDate: v.ready_date, supplierId: v.supplier_id, invoiceNo: v.invoice_no, reason: v.reason, supportingDocs: v.supporting_docs, notes: v.notes, details: v.details ? JSON.parse(v.details) : {},
      lines: db.prepare('SELECT l.asset_id assetId, l.amount, a.code, a.name_ar nameAr, a.name_en nameEn FROM fa_cap_lines l JOIN fa_assets a ON a.id = l.asset_id WHERE l.doc_id = ? ORDER BY l.id').all(id),
      glNumber: C.J.journalNumber(v.journal_id), reversalGlNumber: C.J.journalNumber(v.reversal_journal_id), gl: C.J.glOf(v.journal_id), journalId: v.journal_id, reversalReason: v.reversal_reason,
      createdBy: userName(v.created_by), submittedBy: userName(v.submitted_by), approvedBy: userName(v.approved_by), postedBy: userName(v.posted_by), postedAt: v.posted_at, createdAt: v.created_at };
  }
  function list(ctx, kind, q = {}) {
    const kinds = kind === 'impairment' ? ['impairment', 'impairment_reversal'] : kind === 'acquisition' && q.all ? KINDS : [kind];
    const w = [`d.kind IN (${kinds.map(() => '?').join(',')})`]; const p = [...kinds];
    const bf = ctx.access.sqlFilter('d.branch_id', q.branchId); w.push(bf.sql); p.push(...bf.params);
    if (q.status) { w.push('d.status = ?'); p.push(String(q.status)); }
    if (/^\d+$/.test(q.assetId || '')) { w.push('d.asset_id = ?'); p.push(Number(q.assetId)); }
    if (/^\d+$/.test(q.projectId || '')) { w.push('d.project_id = ?'); p.push(Number(q.projectId)); }
    if (C.DATE_RE.test(q.from || '')) { w.push('d.doc_date >= ?'); p.push(q.from); }
    if (C.DATE_RE.test(q.to || '')) { w.push('d.doc_date <= ?'); p.push(q.to); }
    if (q.q) { const x = '%' + String(q.q).slice(0, 60).replace(/[\\%_]/g, '\\$&') + '%'; w.push("(d.number LIKE ? ESCAPE '\\' OR a.code LIKE ? ESCAPE '\\' OR a.name_ar LIKE ? ESCAPE '\\' OR pr.code LIKE ? ESCAPE '\\')"); p.push(x, x, x, x); }
    const limit = Math.min(Number.parseInt(q.limit, 10) || 100, 500); const offset = Math.max(Number.parseInt(q.offset, 10) || 0, 0);
    const from = `FROM fa_documents d LEFT JOIN fa_assets a ON a.id = d.asset_id LEFT JOIN fa_projects pr ON pr.id = d.project_id WHERE ${w.join(' AND ')}`;
    const total = db.prepare(`SELECT count(*) c ${from}`).get(...p).c;
    const rows = db.prepare(`SELECT d.*, a.code a_code, a.name_ar a_ar, a.name_en a_en, pr.code p_code ${from} ORDER BY d.doc_date DESC, d.id DESC LIMIT ? OFFSET ?`).all(...p, limit, offset);
    return { total, limit, offset, items: rows.map((d) => ({ id: d.id, kind: d.kind, number: d.number, status: d.status, docDate: d.doc_date, assetCode: d.a_code, assetNameAr: d.a_ar, assetNameEn: d.a_en,
      projectCode: d.p_code, amount: d.amount, baseAmount: d.base_amount, capitalize: d.capitalize, disposalReason: d.disposal_reason, details: d.details ? JSON.parse(d.details) : {} })) };
  }
  return { create, update, cancel, submit, approve, post, reverse, preview, get, list, KINDS, PERMS, REASONS, IMP_TYPES };
}

module.exports = { createDocuments };
