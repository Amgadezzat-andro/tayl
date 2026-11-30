'use strict';

/**
 * تقارير الأصول الثابتة (27) + لوحة المؤشرات + مطابقة السجل مع الأستاذ.
 *  - المصدر: حركات الأصول fa_txns (المرتبطة سطرًا بقيودها) وسطور الإهلاك والمستندات؛ والأستاذ نفسه للمطابقة والقيود الخارجية.
 *  - كل جمع بالمحرك العشري (dec_sum / services.decimal) — لا Number. نطاق الفروع من ctx.access.
 */
function createReports(services, C, E) {
  const { db } = services;
  const { fail, D } = C;
  const Z = '0';
  const col = (key, label, type = 'text', extra = {}) => ({ key, label: 'fa.col.' + label, type, ...extra });
  const range = (q) => {
    const to = C.DATE_RE.test(q.to || '') ? q.to : C.today();
    const from = C.DATE_RE.test(q.from || '') ? q.from : to.slice(0, 4) + '-01-01';
    if (from > to) fail(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { from: 'AFTER_TO' } });
    return { from, to };
  };
  const asOfOf = (q) => (C.DATE_RE.test(q.asOf || q.to || '') ? (q.asOf || q.to) : C.today());
  const sum = (rows, k) => D.canonical(D.sum(rows.map((r) => r[k] || Z).concat([Z])));
  const nm = (ar, en) => ({ ar, en });

  /** فلتر الأصول المشترك (فرع، تصنيف، حالة، مركز تكلفة، موقع، عهدة، بحث). */
  function assetFilter(ctx, q, alias = 'a') {
    const bf = ctx.access.sqlFilter(`${alias}.branch_id`, q.branchId);
    const w = [bf.sql]; const p = [...bf.params];
    for (const [k, c] of [['categoryId', 'category_id'], ['costCenterId', 'cost_center_id'], ['locationId', 'location_id'], ['departmentId', 'department_id'], ['assetId', 'id']]) {
      if (/^\d+$/.test(q[k] || '')) { w.push(`${alias}.${c} = ?`); p.push(Number(q[k])); }
    }
    if (q.status) { const ss = String(q.status).split(',').filter((s) => /^[a-z_]+$/.test(s)); if (ss.length) { w.push(`${alias}.status IN (${ss.map(() => '?').join(',')})`); p.push(...ss); } }
    if (q.custodian) { w.push(`${alias}.custodian = ?`); p.push(String(q.custodian)); }
    if (q.q) { const x = '%' + String(q.q).slice(0, 60).replace(/[\\%_]/g, '\\$&') + '%'; w.push(`(${alias}.code LIKE ? ESCAPE '\\' OR ${alias}.name_ar LIKE ? ESCAPE '\\' OR ${alias}.name_en LIKE ? ESCAPE '\\' OR ${alias}.serial_no LIKE ? ESCAPE '\\')`); p.push(x, x, x, x); }
    return { sql: w.join(' AND '), params: p };
  }
  /** أرصدة كل أصل حتى تاريخ (استعلام واحد مجمّع). */
  function balances(ctx, q, asOf) {
    const f = assetFilter(ctx, q);
    const rows = db.prepare(`SELECT a.*, c.code c_code, c.name_ar c_ar, c.name_en c_en, b.code b_code, l.code l_code, l.name_ar l_ar, l.name_en l_en, cc.code cc_code, cc.name_ar cc_ar, cc.name_en cc_en,
        t.cost, t.accum, t.imp FROM fa_assets a JOIN fa_categories c ON c.id = a.category_id JOIN branches b ON b.id = a.branch_id LEFT JOIN fa_locations l ON l.id = a.location_id
        LEFT JOIN cost_centers cc ON cc.id = a.cost_center_id
        LEFT JOIN (SELECT asset_id, dec_sum(cost) cost, dec_sum(accum) accum, dec_sum(impairment) imp FROM fa_txns WHERE txn_date <= ? GROUP BY asset_id) t ON t.asset_id = a.id
        WHERE ${f.sql} ORDER BY a.code`).all(asOf, ...f.params);
    return rows.map((a) => {
      const cost = a.cost || Z; const accum = a.accum || Z; const imp = a.imp || Z;
      return { a, id: a.id, code: a.code, name: nm(a.name_ar, a.name_en), category: a.c_code, categoryName: nm(a.c_ar, a.c_en), branch: a.b_code, location: a.l_code, locationName: a.l_code ? nm(a.l_ar, a.l_en) : null,
        costCenter: a.cc_code, costCenterName: a.cc_code ? nm(a.cc_ar, a.cc_en) : null, custodian: a.custodian, status: a.status, readyDate: a.ready_date, cost, accum, impairment: imp,
        nbv: D.canonical(D.sub(D.sub(cost, accum), imp)), doc: { type: 'asset', id: a.id } };
    });
  }
  const VAL = [col('cost', 'cost', 'amount'), col('accum', 'accum', 'amount'), col('impairment', 'impairment', 'amount'), col('nbv', 'nbv', 'amount')];
  const totals = (rows) => ({ cost: sum(rows, 'cost'), accum: sum(rows, 'accum'), impairment: sum(rows, 'impairment'), nbv: sum(rows, 'nbv') });
  const live = (rows) => rows.filter((r) => !['cancelled'].includes(r.status) && !(['disposed', 'sold'].includes(r.status) && D.isZero(r.cost)));

  // 1 سجل الأصول — 12 القيمة الدفترية
  function register(ctx, q) {
    const asOf = asOfOf(q); const rows = live(balances(ctx, q, asOf));
    return { meta: { asOf }, columns: [col('code', 'code'), col('name', 'name'), col('category', 'category'), col('branch', 'branch'), col('location', 'location'), col('custodian', 'custodian'),
      col('status', 'status', 'text', { i18n: 'fa.status.' }), col('readyDate', 'readyDate'), ...VAL], rows, totals: totals(rows) };
  }
  function nbvReport(ctx, q) {
    const asOf = asOfOf(q); const rows = live(balances(ctx, q, asOf)).filter((r) => !D.isZero(r.cost));
    return { meta: { asOf }, columns: [col('code', 'code'), col('name', 'name'), col('category', 'category'), col('branch', 'branch'), ...VAL], rows, totals: totals(rows) };
  }
  // 2–6 التجميعات
  function grouped(key, label, nameKey) {
    return (ctx, q) => {
      const asOf = asOfOf(q); const m = new Map();
      for (const r of live(balances(ctx, q, asOf))) {
        const k = r[key] || '—';
        const g = m.get(k) || { group: k, groupName: r[nameKey] || null, count: 0, cost: Z, accum: Z, impairment: Z, nbv: Z };
        g.count++; for (const f of ['cost', 'accum', 'impairment', 'nbv']) g[f] = D.canonical(D.add(g[f], r[f]));
        m.set(k, g);
      }
      const rows = [...m.values()].sort((x, y) => (x.group < y.group ? -1 : 1));
      return { meta: { asOf }, columns: [col('group', label), col('groupName', 'name'), col('count', 'count', 'int'), ...VAL], rows, totals: { count: rows.reduce((n, r) => n + r.count, 0), ...totals(rows) } };
    };
  }
  /** حركات الفترة حسب النوع (صافية من العكس: الحركة المعكوسة لا تظهر، والعكس نفسه لا يظهر). */
  function txnsIn(ctx, q, kinds) {
    const { from, to } = range(q); const f = assetFilter(ctx, q);
    return { from, to, rows: db.prepare(`SELECT t.*, a.code, a.name_ar, a.name_en, c.code c_code, d.number doc_number, d.kind doc_kind FROM fa_txns t JOIN fa_assets a ON a.id = t.asset_id JOIN fa_categories c ON c.id = a.category_id
      LEFT JOIN fa_documents d ON d.id = t.doc_id WHERE ${f.sql} AND t.txn_date BETWEEN ? AND ? AND t.kind IN (${kinds.map(() => '?').join(',')}) AND t.reversed_by IS NULL ORDER BY t.txn_date, t.id`).all(...f.params, from, to, ...kinds) };
  }
  // 7 الإضافات
  function additions(ctx, q) {
    const r = txnsIn(ctx, q, ['acquisition', 'capitalization', 'improvement']);
    const rows = r.rows.map((t) => ({ date: t.txn_date, code: t.code, name: nm(t.name_ar, t.name_en), category: t.c_code, kind: t.kind, document: t.doc_number, glNumber: t.gl_number, source: t.gl_source_type, cost: t.cost, doc: t.doc_id ? { type: 'document', id: t.doc_id } : null }));
    return { meta: { from: r.from, to: r.to }, columns: [col('date', 'date'), col('code', 'code'), col('name', 'name'), col('category', 'category'), col('kind', 'kind', 'text', { i18n: 'fa.txn.' }), col('document', 'document'),
      col('glNumber', 'glNumber'), col('source', 'source', 'text', { i18n: 'fa.src.' }), col('cost', 'cost', 'amount')], rows, totals: { cost: sum(rows, 'cost') } };
  }
  /** مستندات مرحّلة في الفترة. */
  function docsIn(ctx, q, kinds) {
    const { from, to } = range(q); const f = assetFilter(ctx, q);
    return { from, to, rows: db.prepare(`SELECT d.*, a.code, a.name_ar, a.name_en, c.code c_code FROM fa_documents d JOIN fa_assets a ON a.id = d.asset_id JOIN fa_categories c ON c.id = a.category_id
      WHERE ${f.sql} AND d.kind IN (${kinds.map(() => '?').join(',')}) AND d.status = 'posted' AND d.doc_date BETWEEN ? AND ? ORDER BY d.doc_date, d.id`).all(...f.params, ...kinds, from, to)
      .map((d) => ({ ...d, det: d.details ? JSON.parse(d.details) : {} })) };
  }
  // 8 الاستبعادات — 22 أرباح وخسائر الاستبعاد
  function disposals(ctx, q) {
    const r = docsIn(ctx, q, ['disposal']);
    const rows = r.rows.map((d) => ({ date: d.doc_date, number: d.number, code: d.code, name: nm(d.name_ar, d.name_en), reason: d.disposal_reason, cost: d.det.cost, accum: d.det.accum, impairment: d.det.impairment,
      nbv: d.det.nbv, proceeds: d.det.proceeds, sellingExpenses: d.det.sellingExpenses, gain: d.det.gain, doc: { type: 'document', id: d.id } }));
    return { meta: { from: r.from, to: r.to }, columns: [col('date', 'date'), col('number', 'document'), col('code', 'code'), col('name', 'name'), col('reason', 'reason', 'text', { i18n: 'fa.reason.' }),
      ...VAL, col('proceeds', 'proceeds', 'amount'), col('sellingExpenses', 'sellingExpenses', 'amount'), col('gain', 'gain', 'amount')], rows,
    totals: { ...totals(rows), proceeds: sum(rows, 'proceeds'), sellingExpenses: sum(rows, 'sellingExpenses'), gain: sum(rows, 'gain') } };
  }
  function disposalGains(ctx, q) {
    const r = disposals(ctx, q); const m = new Map();
    for (const x of r.rows) { const g = m.get(x.reason) || { reason: x.reason, count: 0, nbv: Z, proceeds: Z, gain: Z }; g.count++; for (const k of ['nbv', 'proceeds', 'gain']) g[k] = D.canonical(D.add(g[k], x[k] || Z)); m.set(x.reason, g); }
    const rows = [...m.values()];
    return { meta: r.meta, columns: [col('reason', 'reason', 'text', { i18n: 'fa.reason.' }), col('count', 'count', 'int'), col('nbv', 'nbv', 'amount'), col('proceeds', 'proceeds', 'amount'), col('gain', 'gain', 'amount')],
      rows, totals: { count: rows.reduce((n, x) => n + x.count, 0), nbv: sum(rows, 'nbv'), proceeds: sum(rows, 'proceeds'), gain: sum(rows, 'gain') } };
  }
  /** سطور الإهلاك الفعالة في الفترة (حسب تاريخ نهاية السطر). */
  function depLines(ctx, q) {
    const { from, to } = range(q); const f = assetFilter(ctx, q);
    return { from, to, rows: db.prepare(`SELECT l.*, a.code, a.name_ar, a.name_en, c.code c_code, c.name_ar c_ar, c.name_en c_en, cc.code cc_code, cc.name_ar cc_ar, cc.name_en cc_en, r.number run_number, d.number doc_number, j.gl_number
      FROM fa_dep_lines l JOIN fa_assets a ON a.id = l.asset_id JOIN fa_categories c ON c.id = a.category_id LEFT JOIN cost_centers cc ON cc.id = l.cost_center_id LEFT JOIN fa_dep_runs r ON r.id = l.run_id
      LEFT JOIN fa_documents d ON d.id = l.doc_id LEFT JOIN fa_journals j ON j.id = l.journal_id WHERE ${f.sql} AND l.active = 1 AND l.to_date BETWEEN ? AND ? AND l.amount <> '0'
      AND NOT (l.basis LIKE '%"opening":true%') ORDER BY l.to_date, a.code`).all(...f.params, from, to) };
  }
  // 9 جدول الإهلاك التفصيلي
  function schedule(ctx, q) {
    const r = depLines(ctx, q);
    const rows = r.rows.map((l) => ({ code: l.code, name: nm(l.name_ar, l.name_en), from: l.from_date, to: l.to_date, method: JSON.parse(l.basis).method, nbvStart: JSON.parse(l.basis).nbvStart, amount: l.amount,
      document: l.run_number || l.doc_number, glNumber: l.gl_number, doc: { type: 'asset', id: l.asset_id } }));
    return { meta: { from: r.from, to: r.to }, columns: [col('code', 'code'), col('name', 'name'), col('from', 'from'), col('to', 'to'), col('method', 'method', 'text', { i18n: 'fa.method.' }),
      col('nbvStart', 'nbvStart', 'amount'), col('amount', 'depreciation', 'amount'), col('document', 'document'), col('glNumber', 'glNumber')], rows, totals: { amount: sum(rows, 'amount') } };
  }
  // 10 مجمع الإهلاك
  function accumReport(ctx, q) {
    const asOf = asOfOf(q); const rows = live(balances(ctx, q, asOf)).filter((r) => !D.isZero(r.accum) || !D.isZero(r.impairment));
    return { meta: { asOf }, columns: [col('code', 'code'), col('name', 'name'), col('category', 'category'), col('cost', 'cost', 'amount'), col('accum', 'accum', 'amount'), col('impairment', 'impairment', 'amount')],
      rows, totals: { cost: sum(rows, 'cost'), accum: sum(rows, 'accum'), impairment: sum(rows, 'impairment') } };
  }
  // 11 مصروف الإهلاك حسب الفترة
  function expenseByPeriod(ctx, q) {
    const r = depLines(ctx, q); const m = new Map();
    for (const l of r.rows) { const k = `${l.to_date.slice(0, 7)}|${l.c_code}`; const g = m.get(k) || { period: l.to_date.slice(0, 7), category: l.c_code, categoryName: nm(l.c_ar, l.c_en), assets: 0, amount: Z }; g.assets++; g.amount = D.canonical(D.add(g.amount, l.amount)); m.set(k, g); }
    const rows = [...m.values()].sort((x, y) => (x.period + x.category < y.period + y.category ? -1 : 1));
    return { meta: { from: r.from, to: r.to }, columns: [col('period', 'period'), col('category', 'category'), col('categoryName', 'name'), col('assets', 'count', 'int'), col('amount', 'depreciation', 'amount')], rows, totals: { amount: sum(rows, 'amount') } };
  }
  // 27 تحليل الإهلاك حسب مركز التكلفة
  function depByCostCenter(ctx, q) {
    const r = depLines(ctx, q); const m = new Map();
    for (const l of r.rows) { const k = l.cc_code || '—'; const g = m.get(k) || { costCenter: k, name: l.cc_code ? nm(l.cc_ar, l.cc_en) : null, assets: new Set(), amount: Z }; g.assets.add(l.asset_id); g.amount = D.canonical(D.add(g.amount, l.amount)); m.set(k, g); }
    const rows = [...m.values()].map((g) => ({ ...g, assets: g.assets.size }));
    return { meta: { from: r.from, to: r.to }, columns: [col('costCenter', 'costCenter'), col('name', 'name'), col('assets', 'count', 'int'), col('amount', 'depreciation', 'amount')], rows, totals: { amount: sum(rows, 'amount') } };
  }
  // 13 الأصول تحت الإنشاء — 14 المشروعات
  function underConstruction(ctx, q) {
    const rows = balances(ctx, { ...q, status: 'under_construction' }, C.today()).map((r) => ({ ...r, project: r.a.project_id ? (db.prepare('SELECT code FROM fa_projects WHERE id = ?').get(r.a.project_id) || {}).code : null }));
    return { meta: { asOf: C.today() }, columns: [col('code', 'code'), col('name', 'name'), col('category', 'category'), col('branch', 'branch'), col('project', 'project'), col('cost', 'cost', 'amount')], rows, totals: { cost: sum(rows, 'cost') } };
  }
  function projects(ctx, q) {
    const asOf = asOfOf(q); const bf = ctx.access.sqlFilter('p.branch_id', q.branchId);
    const rows = db.prepare(`SELECT p.*, b.code b_code, a.code acc_code, (SELECT dec_sum(amount) FROM fa_project_txns t WHERE t.project_id = p.id AND t.txn_date <= ? AND (t.kind = 'cost' OR (t.kind = 'reversal' AND t.amount GLOB '-*' AND (SELECT kind FROM fa_project_txns o WHERE o.id = t.reverses_id) = 'cost'))) costs,
        (SELECT dec_sum(amount) FROM fa_project_txns t WHERE t.project_id = p.id AND t.txn_date <= ? AND (t.kind = 'capitalization' OR (t.kind = 'reversal' AND (SELECT kind FROM fa_project_txns o WHERE o.id = t.reverses_id) = 'capitalization'))) caps,
        (SELECT dec_sum(amount) FROM fa_project_txns t WHERE t.project_id = p.id AND t.txn_date <= ?) bal
      FROM fa_projects p JOIN branches b ON b.id = p.branch_id JOIN accounts a ON a.id = p.cip_account_id WHERE ${bf.sql} ${q.status ? 'AND p.status = ?' : ''} ORDER BY p.code`).all(asOf, asOf, asOf, ...bf.params, ...(q.status ? [String(q.status)] : []))
      .map((p) => ({ code: p.code, name: nm(p.name_ar, p.name_en), branch: p.b_code, startDate: p.start_date, account: p.acc_code, status: p.status, costs: p.costs || Z, capitalized: D.canonical(D.neg(p.caps || Z)), balance: p.bal || Z, doc: { type: 'project', id: p.id } }));
    return { meta: { asOf }, columns: [col('code', 'code'), col('name', 'name'), col('branch', 'branch'), col('startDate', 'startDate'), col('account', 'account'), col('status', 'status', 'text', { i18n: 'fa.pstatus.' }),
      col('costs', 'costs', 'amount'), col('capitalized', 'capitalized', 'amount'), col('balance', 'balance', 'amount')], rows, totals: { costs: sum(rows, 'costs'), capitalized: sum(rows, 'capitalized'), balance: sum(rows, 'balance') } };
  }
  // 15 التحسينات — 16 الانخفاض
  function improvements(ctx, q) {
    const r = docsIn(ctx, q, ['improvement']);
    const rows = r.rows.map((d) => ({ date: d.doc_date, number: d.number, code: d.code, name: nm(d.name_ar, d.name_en), type: d.improvement_type || (d.capitalize ? 'improvement' : 'maintenance'),
      treatment: d.capitalize === 1 ? 'capital' : 'expense', amount: d.base_amount, extension: d.life_extension_months, doc: { type: 'document', id: d.id } }));
    return { meta: { from: r.from, to: r.to }, columns: [col('date', 'date'), col('number', 'document'), col('code', 'code'), col('name', 'name'), col('type', 'kind', 'text', { i18n: 'fa.imptype.' }),
      col('treatment', 'treatment', 'text', { i18n: 'fa.treatment.' }), col('amount', 'amount', 'amount'), col('extension', 'lifeExtension', 'int')], rows,
    totals: { amount: sum(rows, 'amount') } };
  }
  function impairments(ctx, q) {
    const r = docsIn(ctx, q, ['impairment', 'impairment_reversal']);
    const rows = r.rows.map((d) => ({ date: d.doc_date, number: d.number, code: d.code, name: nm(d.name_ar, d.name_en), kind: d.kind, nbvBefore: d.det.nbvBefore, recoverable: d.det.recoverable,
      amount: d.kind === 'impairment' ? d.det.amount : D.canonical(D.neg(d.det.amount || Z)), reason: d.reason, doc: { type: 'document', id: d.id } }));
    return { meta: { from: r.from, to: r.to }, columns: [col('date', 'date'), col('number', 'document'), col('code', 'code'), col('name', 'name'), col('kind', 'kind', 'text', { i18n: 'fa.doc.' }),
      col('nbvBefore', 'nbvBefore', 'amount'), col('recoverable', 'recoverable', 'amount'), col('amount', 'impairment', 'amount'), col('reason', 'reason')], rows, totals: { amount: sum(rows, 'amount') } };
  }
  // 17 حركة الأصل التاريخية
  function history(ctx, q) {
    if (!/^\d+$/.test(q.assetId || '')) fail(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { assetId: 'REQUIRED' } });
    const a = C.asset(ctx, Number(q.assetId));
    let c = Z; let acc = Z; let imp = Z;
    const rows = db.prepare(`SELECT t.*, d.number doc_number, r.number run_number, x.number transfer_number FROM fa_txns t LEFT JOIN fa_documents d ON d.id = t.doc_id LEFT JOIN fa_dep_lines l ON l.id = t.dep_line_id
      LEFT JOIN fa_dep_runs r ON r.id = l.run_id LEFT JOIN fa_transfers x ON x.id = t.transfer_id WHERE t.asset_id = ? ORDER BY t.txn_date, t.id`).all(a.id).map((t) => {
      c = D.canonical(D.add(c, t.cost)); acc = D.canonical(D.add(acc, t.accum)); imp = D.canonical(D.add(imp, t.impairment));
      return { date: t.txn_date, kind: t.kind, document: t.doc_number || t.run_number || t.transfer_number, glNumber: t.gl_number, cost: t.cost, accum: t.accum, impairment: t.impairment, nbv: D.canonical(D.sub(D.sub(c, acc), imp)) };
    });
    return { meta: { asset: nm(`${a.code} ${a.name_ar}`, `${a.code} ${a.name_en}`) }, columns: [col('date', 'date'), col('kind', 'kind', 'text', { i18n: 'fa.txn.' }), col('document', 'document'), col('glNumber', 'glNumber'),
      col('cost', 'cost', 'amount'), col('accum', 'accum', 'amount'), col('impairment', 'impairment', 'amount'), col('nbv', 'nbvAfter', 'amount')], rows, totals: {} };
  }
  /** الأصول بحالة وتقدير (للتقارير 18–21). */
  function withEstimates(ctx, q) {
    const asOf = asOfOf(q);
    return { asOf, rows: live(balances(ctx, q, asOf)).filter((r) => ['ready', 'active', 'idle'].includes(r.status)).map((r) => { const e = C.estimate(r.id); return { ...r, est: e, endOfLife: e ? E.endOfLife(r.a, e, 0) : null, salvage: e ? e.salvage : Z }; }) };
  }
  const EST_COLS = [col('code', 'code'), col('name', 'name'), col('category', 'category'), col('readyDate', 'readyDate'), col('endOfLife', 'endOfLife'), col('cost', 'cost', 'amount'), col('salvage', 'salvage', 'amount'), col('nbv', 'nbv', 'amount')];
  function atSalvage(ctx, q) { const r = withEstimates(ctx, q); const rows = r.rows.filter((x) => x.est && x.est.method !== 'none' && !D.isZero(x.cost) && !D.gt(x.nbv, x.salvage)); return { meta: { asOf: r.asOf }, columns: EST_COLS, rows, totals: totals(rows) }; }
  function endOfLife(ctx, q) { const r = withEstimates(ctx, q); const rows = r.rows.filter((x) => x.endOfLife && x.endOfLife <= r.asOf); return { meta: { asOf: r.asOf }, columns: EST_COLS, rows, totals: totals(rows) }; }
  function idle(ctx, q) { const r = withEstimates(ctx, { ...q, status: 'idle' }); return { meta: { asOf: r.asOf }, columns: EST_COLS, rows: r.rows, totals: totals(r.rows) }; }
  function notStarted(ctx, q) {
    const r = withEstimates(ctx, q);
    const started = new Set(db.prepare('SELECT DISTINCT asset_id FROM fa_dep_lines WHERE active = 1').all().map((x) => x.asset_id));
    const rows = r.rows.filter((x) => !started.has(x.id) && !D.isZero(x.cost));
    return { meta: { asOf: r.asOf }, columns: [...EST_COLS.slice(0, 4), col('depStartDate', 'depStartDate'), col('method', 'method', 'text', { i18n: 'fa.method.' }), col('cost', 'cost', 'amount')],
      rows: rows.map((x) => ({ ...x, depStartDate: x.a.dep_start_date, method: x.est ? x.est.method : null })), totals: { cost: sum(rows, 'cost') } };
  }
  // 23 الجرد — 24 فروق الجرد
  function counts(ctx, q) {
    const bf = ctx.access.sqlFilter('c.branch_id', q.branchId);
    const rows = db.prepare(`SELECT c.*, b.code b_code FROM fa_counts c JOIN branches b ON b.id = c.branch_id WHERE ${bf.sql} ORDER BY c.count_date DESC`).all(...bf.params).map((c) => {
      const s = {}; for (const l of db.prepare('SELECT result, count(*) n FROM fa_count_lines WHERE count_id = ? GROUP BY result').all(c.id)) s[l.result] = l.n;
      return { number: c.number, date: c.count_date, branch: c.b_code, status: c.status, matched: s.matched || 0, missing: s.missing || 0, locationDiff: s.location_diff || 0,
        custodianDiff: s.custodian_diff || 0, statusDiff: s.status_diff || 0, unregistered: s.unregistered || 0, review: s.needs_review || 0, notCounted: s.not_counted || 0, doc: { type: 'count', id: c.id } };
    });
    return { meta: {}, columns: [col('number', 'document'), col('date', 'date'), col('branch', 'branch'), col('status', 'status', 'text', { i18n: 'fa.cstatus.' }), col('matched', 'matched', 'int'), col('missing', 'missing', 'int'),
      col('locationDiff', 'locationDiff', 'int'), col('custodianDiff', 'custodianDiff', 'int'), col('statusDiff', 'statusDiff', 'int'), col('unregistered', 'unregistered', 'int'), col('review', 'needsReview', 'int'), col('notCounted', 'notCounted', 'int')], rows, totals: {} };
  }
  function countDiffs(ctx, q) {
    const bf = ctx.access.sqlFilter('c.branch_id', q.branchId);
    const rows = db.prepare(`SELECT l.*, c.number, c.count_date, a.code, a.name_ar, a.name_en, el.code el, fl.code fl FROM fa_count_lines l JOIN fa_counts c ON c.id = l.count_id LEFT JOIN fa_assets a ON a.id = l.asset_id
      LEFT JOIN fa_locations el ON el.id = l.expected_location_id LEFT JOIN fa_locations fl ON fl.id = l.found_location_id
      WHERE ${bf.sql} AND l.result NOT IN ('matched', 'not_counted') ${/^\d+$/.test(q.countId || '') ? 'AND c.id = ?' : ''} ORDER BY c.count_date DESC, a.code`).all(...bf.params, ...(/^\d+$/.test(q.countId || '') ? [Number(q.countId)] : []))
      .map((l) => ({ count: l.number, date: l.count_date, code: l.code || '—', name: l.code ? nm(l.name_ar, l.name_en) : l.description, result: l.result, expectedLocation: l.el, foundLocation: l.fl,
        expectedCustodian: l.expected_custodian, foundCustodian: l.found_custodian, notes: l.notes }));
    return { meta: {}, columns: [col('count', 'document'), col('date', 'date'), col('code', 'code'), col('name', 'name'), col('result', 'result', 'text', { i18n: 'fa.result.' }), col('expectedLocation', 'expectedLocation'),
      col('foundLocation', 'foundLocation'), col('expectedCustodian', 'expectedCustodian'), col('foundCustodian', 'foundCustodian'), col('notes', 'notes')], rows, totals: {} };
  }
  // 25 مطابقة سجل الأصول مع الأستاذ
  function glReconciliation(ctx, q) {
    const asOf = asOfOf(q);
    const bf = ctx.access.sqlFilter('t.branch_id', q.branchId);
    const gbf = ctx.access.sqlFilter('g.branch_id', q.branchId);
    const reg = new Map(); const add = (acc, role, v) => { if (!acc) return; const k = `${acc}`; const r = reg.get(k) || { accountId: acc, roles: new Set(), register: Z }; r.roles.add(role); r.register = D.canonical(D.add(r.register, v)); reg.set(k, r); };
    for (const r of db.prepare(`SELECT a.asset_account_id aa, a.accum_account_id ac, coalesce(a.accum_impairment_account_id, a.accum_account_id) ai, dec_sum(t.cost) c, dec_sum(t.accum) d, dec_sum(t.impairment) i
      FROM fa_txns t JOIN fa_assets a ON a.id = t.asset_id WHERE t.txn_date <= ? AND ${bf.sql} GROUP BY 1, 2, 3`).all(asOf, ...bf.params)) {
      add(r.aa, 'asset', r.c || Z); add(r.ac, 'accum', D.canonical(D.neg(r.d || Z))); add(r.ai, 'accum_impairment', D.canonical(D.neg(r.i || Z)));
    }
    const pbf = ctx.access.sqlFilter('p.branch_id', q.branchId);
    for (const r of db.prepare(`SELECT p.cip_account_id acc, dec_sum(t.amount) s FROM fa_project_txns t JOIN fa_projects p ON p.id = t.project_id WHERE t.txn_date <= ? AND ${pbf.sql} GROUP BY 1`).all(asOf, ...pbf.params)) add(r.acc, 'cip', r.s || Z);
    for (const c of db.prepare('SELECT asset_account_id a, accum_account_id b, accum_impairment_account_id c FROM fa_categories').all()) { add(c.a, 'asset', Z); add(c.b, 'accum', Z); add(c.c, 'accum_impairment', Z); }
    const s = C.settings(); if (s.cip_account_id) add(s.cip_account_id, 'cip', Z);
    // سطور مشتريات مرتبطة بالسجل (اقتناء/تكلفة مشروع من فاتورة): جزء من السجل لا قيود خارجية
    const linked = new Set(db.prepare("SELECT gl_source_id id FROM fa_txns WHERE gl_source_type = 'purchasing' UNION SELECT gl_source_id FROM fa_project_txns WHERE gl_source_type = 'purchasing'").all().map((x) => x.id));
    const rows = [...reg.values()].map((r) => {
      const a = db.prepare('SELECT code, name_ar, name_en FROM accounts WHERE id = ?').get(r.accountId);
      const g = db.prepare(`SELECT g.source_type st, g.source_id sid, dec_sum(g.debit) d, dec_sum(g.credit) c FROM gl_entries g WHERE g.account_id = ? AND g.posting_date <= ? AND g.source_type <> 'carry_forward' AND ${gbf.sql} GROUP BY 1, 2`).all(r.accountId, asOf, ...gbf.params);
      let gl = D.parse(Z); let ext = D.parse(Z);
      for (const x of g) { const v = D.sub(x.d || Z, x.c || Z); gl = D.add(gl, v); if (!(x.st === 'fixed_assets' || (x.st === 'purchasing' && linked.has(x.sid)))) ext = D.add(ext, v); }
      const unexplained = D.canonical(D.sub(D.sub(gl, r.register), ext));
      return { account: a.code, name: nm(a.name_ar, a.name_en), role: [...r.roles].join(', '), register: r.register, gl: D.canonical(gl), external: D.canonical(ext), unexplained, ok: D.isZero(unexplained) ? '✓' : '✗' };
    }).sort((x, y) => (x.account < y.account ? -1 : 1));
    return { meta: { asOf }, ok: rows.every((r) => r.ok === '✓'), columns: [col('account', 'account'), col('name', 'name'), col('role', 'role'), col('register', 'register', 'amount'), col('external', 'external', 'amount'),
      col('gl', 'gl', 'amount'), col('unexplained', 'unexplained', 'amount'), col('ok', 'ok')], rows, totals: {} };
  }
  // 26 حركة تكلفة الأصول ومجمع الإهلاك (رصيد أول + إضافات − استبعادات ± نقل = رصيد آخر)
  function movement(ctx, q) {
    const { from, to } = range(q); const f = assetFilter(ctx, q);
    const before = new Map(); const during = new Map();
    const pick = (m, k) => { if (!m.has(k)) m.set(k, {}); return m.get(k); };
    for (const r of db.prepare(`SELECT a.category_id cat, dec_sum(t.cost) c, dec_sum(t.accum) d, dec_sum(t.impairment) i FROM fa_txns t JOIN fa_assets a ON a.id = t.asset_id WHERE ${f.sql} AND t.txn_date < ? GROUP BY 1`).all(...f.params, from)) before.set(r.cat, r);
    const kindOf = (t) => (t.kind === 'reversal' ? t.orig : t.kind);
    for (const t of db.prepare(`SELECT a.category_id cat, t.kind, o.kind orig, t.cost, t.accum, t.impairment FROM fa_txns t JOIN fa_assets a ON a.id = t.asset_id LEFT JOIN fa_txns o ON o.id = t.reverses_id
      WHERE ${f.sql} AND t.txn_date BETWEEN ? AND ?`).all(...f.params, from, to)) {
      const g = pick(during, t.cat); const k = kindOf(t);
      const bucket = ['acquisition', 'capitalization', 'improvement'].includes(k) ? 'add' : k === 'disposal' ? 'disp' : ['transfer_in', 'transfer_out'].includes(k) ? 'trf' : k === 'depreciation' ? 'dep' : 'imp';
      for (const [f2, v] of [['c', t.cost], ['a', t.accum], ['i', t.impairment]]) g[`${bucket}_${f2}`] = D.canonical(D.add(g[`${bucket}_${f2}`] || Z, v));
    }
    const cats = new Set([...before.keys(), ...during.keys()]);
    const rows = [...cats].map((cat) => {
      const c = db.prepare('SELECT code, name_ar, name_en FROM fa_categories WHERE id = ?').get(cat); const b = before.get(cat) || {}; const g = during.get(cat) || {};
      const v = (k) => g[k] || Z;
      const openCost = b.c || Z; const openAcc = D.canonical(D.add(b.d || Z, b.i || Z));
      const closeCost = D.canonical([v('add_c'), v('disp_c'), v('trf_c'), v('dep_c'), v('imp_c')].reduce((s, x) => D.add(s, x), D.parse(openCost)));
      const accMoves = (p) => D.canonical(D.add(v(`${p}_a`), v(`${p}_i`)));
      const closeAcc = D.canonical(['add', 'disp', 'trf', 'dep', 'imp'].reduce((s, p) => D.add(s, accMoves(p)), D.parse(openAcc)));
      return { category: c.code, name: nm(c.name_ar, c.name_en), openCost, additions: v('add_c'), disposalsCost: v('disp_c'), transfersCost: v('trf_c'), closeCost,
        openAccum: openAcc, depreciation: accMoves('dep'), impairment: accMoves('imp'), disposalsAccum: accMoves('disp'), transfersAccum: accMoves('trf'), closeAccum: closeAcc, nbv: D.canonical(D.sub(closeCost, closeAcc)) };
    }).sort((x, y) => (x.category < y.category ? -1 : 1));
    const keys = ['openCost', 'additions', 'disposalsCost', 'transfersCost', 'closeCost', 'openAccum', 'depreciation', 'impairment', 'disposalsAccum', 'transfersAccum', 'closeAccum', 'nbv'];
    return { meta: { from, to }, columns: [col('category', 'category'), col('name', 'name'), ...keys.map((k) => col(k, k, 'amount'))], rows, totals: Object.fromEntries(keys.map((k) => [k, sum(rows, k)])) };
  }
  /** اللوحة كتقرير (للطباعة والتصدير). */
  function dashboardReport(ctx, q) {
    const d = dashboard(ctx, q);
    const COUNTS = ['assets', 'idle', 'needsReview'];
    const rows = Object.entries(d.kpis).map(([k, v]) => ({ kpi: k, amount: COUNTS.includes(k) ? null : v, count: COUNTS.includes(k) ? Number.parseInt(v, 10) : null }));
    return { meta: { from: d.from, to: d.to }, columns: [col('kpi', 'kpi', 'text', { i18n: 'fa.kpi.' }), col('amount', 'amount', 'amount'), col('count', 'count', 'int')], rows, totals: {} };
  }

  const REPORTS = {
    register, 'by-category': grouped('category', 'category', 'categoryName'), 'by-branch': grouped('branch', 'branch', null), 'by-location': grouped('location', 'location', 'locationName'),
    'by-cost-center': grouped('costCenter', 'costCenter', 'costCenterName'), 'by-custodian': grouped('custodian', 'custodian', null), additions, disposals, 'depreciation-schedule': schedule,
    'accumulated-depreciation': accumReport, 'depreciation-expense': expenseByPeriod, 'net-book-value': nbvReport, 'under-construction': underConstruction, projects, improvements, impairments,
    'asset-history': history, 'at-salvage': atSalvage, 'end-of-life': endOfLife, idle, 'not-started': notStarted, 'disposal-gains': disposalGains, counts, 'count-differences': countDiffs,
    'gl-reconciliation': glReconciliation, movement, 'depreciation-by-cost-center': depByCostCenter, dashboard: dashboardReport,
  };
  function run(ctx, name, q = {}) {
    const fn = REPORTS[name];
    if (!fn) fail(404, 'NOT_FOUND', 'تقرير غير موجود');
    if (!ctx.access.can('fa_reports.view')) fail(403, 'FORBIDDEN', 'لا تملك صلاحية تنفيذ هذه العملية', { permission: 'fa_reports.view' });
    const r = fn(ctx, q);
    r.rows = r.rows.map(({ a, est, ...x }) => { void a; void est; return x; });
    r.report = name; r.baseCurrency = C.base().code; r.generatedAt = new Date().toISOString();
    const sc = ctx.access.scope(q.branchId && q.branchId !== 'all' ? q.branchId : 'all');
    r.scope = { all: sc.all, branches: sc.all ? [] : db.prepare(`SELECT code FROM branches WHERE id IN (${(sc.ids || []).map(() => '?').join(',') || 'NULL'}) ORDER BY code`).all(...(sc.ids || [])).map((b) => b.code) };
    return r;
  }
  function table(r, lang) {
    const t = (k, v) => services.i18n.t(lang, k, v);
    const fmt = (c, v) => {
      if (v == null || v === '') return '';
      if (c.type === 'amount') return D.format(v, 'amount', r.baseCurrency);
      if (c.type === 'int') return String(v);
      if (v && typeof v === 'object' && 'ar' in v) return lang === 'ar' ? v.ar : v.en;
      if (c.i18n) return t(c.i18n + v);
      return String(v);
    };
    const isNum = (c) => ['amount', 'int'].includes(c.type);
    const header = r.columns.map((c) => t(c.label));
    const rows = r.rows.map((row) => r.columns.map((c) => fmt(c, row[c.key])));
    const xrows = r.rows.map((row) => r.columns.map((c) => (isNum(c) && row[c.key] != null && row[c.key] !== '' ? { num: String(row[c.key]) } : fmt(c, row[c.key]))));
    if (Object.keys(r.totals || {}).length) {
      rows.push(r.columns.map((c, i) => (i === 0 ? t('fa.total') : r.totals[c.key] != null ? fmt(c, r.totals[c.key]) : '')));
      xrows.push(r.columns.map((c, i) => (i === 0 ? t('fa.total') : r.totals[c.key] != null ? { num: String(r.totals[c.key]) } : '')));
    }
    const company = services.company.get() || {};
    const m = r.meta || {};
    const meta = [
      `${t('fs.company')}: ${lang === 'ar' ? company.nameAr || company.name_ar || '' : company.nameEn || company.name_en || ''}`,
      `${t('fs.branches')}: ${r.scope.all ? t('ledger.allBranches') : r.scope.branches.join(' / ')}`,
      ...(m.asset ? [`${t('fa.col.asset')}: ${lang === 'ar' ? m.asset.ar : m.asset.en}`] : []),
      ...(m.from || m.to ? [`${t('fs.period')}: ${m.from || '…'} → ${m.to || '…'}`] : []), ...(m.asOf ? [`${t('fs.asOf')}: ${m.asOf}`] : []),
      `${t('fs.currency')}: ${r.baseCurrency}`, `${t('fs.issuedAt')}: ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC`,
    ];
    return { title: t('fa.report.' + r.report), meta, columns: header, rows, xrows };
  }

  /** لوحة المؤشرات: من قاعدة البيانات الفعلية. */
  function dashboard(ctx, q = {}) {
    const { from, to } = range(q);
    const all = live(balances(ctx, q, to));
    const t = totals(all);
    const adds = additions(ctx, { ...q, from, to });
    const disp = disposals(ctx, { ...q, from, to });
    const dep = depLines(ctx, { ...q, from, to });
    const proj = projects(ctx, { ...q, asOf: to, status: 'open' });
    const uc = all.filter((r) => r.status === 'under_construction');
    const bf = ctx.access.sqlFilter('c.branch_id');
    const review = db.prepare(`SELECT count(*) n FROM fa_count_lines l JOIN fa_counts c ON c.id = l.count_id WHERE ${bf.sql} AND c.status IN ('open', 'review') AND l.result IN ('missing', 'needs_review', 'unregistered', 'location_diff', 'custodian_diff', 'status_diff')`).get(...bf.params).n;
    const runs = db.prepare('SELECT r.id, r.number, r.period, r.status, r.assets, r.total, r.created_at createdAt FROM fa_dep_runs r ORDER BY r.id DESC LIMIT 5').all();
    const lastDocs = db.prepare(`SELECT d.id, d.kind, d.number, d.doc_date docDate, d.status FROM fa_documents d WHERE d.status IN ('posted', 'reversed') AND ${ctx.access.sqlFilter('d.branch_id').sql} ORDER BY d.posted_at DESC, d.id DESC LIMIT 5`).all(...ctx.access.sqlFilter('d.branch_id').params);
    const s = C.settings();
    const alerts = [];
    if (!s.cip_account_id || !s.interbranch_account_id || !s.disposal_clearing_account_id) alerts.push({ code: 'ACCOUNTING_SETTINGS_MISSING' });
    const notDep = all.filter((r) => ['ready', 'active', 'idle'].includes(r.status) && r.a.dep_start_date && r.a.dep_start_date <= to && !D.isZero(r.cost));
    const lastTo = new Map(db.prepare('SELECT asset_id, max(to_date) t FROM fa_dep_lines WHERE active = 1 GROUP BY asset_id').all().map((x) => [x.asset_id, x.t]));
    const behind = notDep.filter((r) => { const e = C.estimate(r.id); return e && e.method !== 'none' && D.gt(r.nbv, e.salvage) && (lastTo.get(r.id) || '') < E.addDays(E.monthStart(to), -1); }).length;
    if (behind) alerts.push({ code: 'DEPRECIATION_BEHIND', count: behind });
    return { baseCurrency: C.base().code, from, to,
      kpis: { cost: t.cost, accum: t.accum, impairment: t.impairment, nbv: t.nbv, additions: adds.totals.cost, disposals: disp.totals.cost || Z, depreciation: sum(dep.rows, 'amount'),
        underConstruction: D.canonical(D.add(sum(uc, 'cost'), proj.totals.balance)), assets: String(all.filter((r) => !['disposed', 'sold'].includes(r.status)).length),
        idle: String(all.filter((r) => r.status === 'idle').length), needsReview: String(review) },
      counts: { byStatus: Object.fromEntries(['under_construction', 'ready', 'active', 'idle', 'disposed', 'sold'].map((st) => [st, all.filter((r) => r.status === st).length])) },
      runs, lastDocs, alerts };
  }
  return { run, table, dashboard, REPORTS: Object.keys(REPORTS), glReconciliation };
}

module.exports = { createReports };
