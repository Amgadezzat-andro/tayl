'use strict';
/*
 * التشخيص المفصّل لحسابات المراقبة (للقراءة فقط) — يُستدعى على تطبيق مفتوح على **نسخة** من القاعدة (scripts/diagnose-controls.js)
 * أو من الاختبارات. لا يكتب شيئًا ولا يقترح قيود تسوية تلقائية.
 *
 * ثلاث طبقات:
 *  1) المطابقة بالعملة الأساسية لكل (حساب، فرع) — نفس services.ledger.reconcileControls() التي يعتمد عليها فحص السلامة.
 *  2) المطابقة بالعملة الأصلية لكل (حساب، فرع، عملة أجنبية) — services.ledger.reconcileControlsFc() نفسها التي يعتمد عليها فحص السلامة
 *     (العملاء، الموردون، الشيكات، التحويلات بالطريق)، + الخزائن والبنوك بعملاتها (للعلم: القيود الخارجية مسموحة عليها).
 *     لا تُقارن «القيمة الأساسية لكل عملة»: فرق الصرف المحقق يُسجَّل في الدفتر الفرعي بعملة المستند (أصلي 0) وفي الأستاذ بسطر
 *     بالعملة الأساسية — اختلاف تصنيف مشروع؛ فالعملة الأجنبية تُقارن بمبلغها الأصلي فقط، والقيمة الأساسية بإجمالي الحساب (الطبقة 1).
 *  3) لكل فرق: مستندات الأستاذ من مصادر لا تخص الدفتر (قيد يدوي، مستند مخزني يدوي...)، والمطابقة على مستوى المستند حيث يوجد ربط
 *     (العملاء/الموردون: قيد المصدر؛ المخزون: مستند المخزون).
 */

/** مصادر الأستاذ «المملوكة» لكل دفتر (ما عداها على حساب المراقبة = مستند أجنبي يُعرض). */
const OWNED = {
  customers: "(g.source_type = 'sales' OR (g.source_type = 'treasury' AND EXISTS (SELECT 1 FROM sal_ar_entries x WHERE x.gl_source = 'treasury' AND x.journal_id = g.source_id)) OR (g.source_type = 'inventory' AND (SELECT source_module FROM inv_documents WHERE id = g.source_id) = 'sales'))",
  gdni: "(g.source_type = 'sales' OR (g.source_type = 'inventory' AND (SELECT source_module FROM inv_documents WHERE id = g.source_id) = 'sales'))",
  suppliers: "(g.source_type = 'purchasing' OR (g.source_type = 'treasury' AND EXISTS (SELECT 1 FROM pur_ap_entries x WHERE x.gl_source = 'treasury' AND x.journal_id = g.source_id)) OR (g.source_type = 'inventory' AND (SELECT source_module FROM inv_documents WHERE id = g.source_id) = 'purchases'))",
  grni: "(g.source_type = 'purchasing' OR (g.source_type = 'inventory' AND (SELECT source_module FROM inv_documents WHERE id = g.source_id) = 'purchases'))",
  inventory: "(g.source_type = 'inventory')",
  inventory_transit: "(g.source_type = 'inventory')",
  wip: "(g.source_type = 'manufacturing' OR (g.source_type = 'inventory' AND (SELECT source_module FROM inv_documents WHERE id = g.source_id) = 'manufacturing'))",
  treasury_cheques_in: "(g.source_type IN ('treasury', 'treasury_adjustment'))",
  treasury_cheques_out: "(g.source_type IN ('treasury', 'treasury_adjustment'))",
  treasury_transit: "(g.source_type IN ('treasury', 'treasury_adjustment'))",
};
const has = (db, t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);

function diagnose(app, { maxDocs = 200 } = {}) {
  const { db, services: S } = app;
  const D = S.decimal;
  const base = S.ledger.baseCurrency();
  const cur = (id) => (db.prepare('SELECT code FROM currencies WHERE id = ?').get(id) || {}).code;
  const acc = (id) => db.prepare('SELECT code, name_ar, name_en FROM accounts WHERE id = ?').get(id) || {};
  const br = (id) => (db.prepare('SELECT code FROM branches WHERE id = ?').get(id) || {}).code;
  const t0 = Date.now();

  // ── 1) العملة الأساسية ──
  const baseRows = S.ledger.reconcileControls();
  const integrity = S.ledger.integrity();

  // ── 3) مستندات الأستاذ غير المملوكة + المطابقة على مستوى المستند ──
  const differences = baseRows.filter((r) => !r.ok).map((r) => {
    const owned = r.controls.map((k) => OWNED[k]).filter(Boolean);
    const foreignSql = owned.length ? `NOT (${owned.join(' OR ')})` : '1 = 1';
    const foreignDocs = db.prepare(`SELECT g.source_type, g.source_id, g.doc_number, min(g.posting_date) date, dec_sum(g.debit) d, dec_sum(g.credit) c
      FROM gl_entries g WHERE g.account_id = ? AND g.branch_id = ? AND g.source_type <> 'carry_forward' AND ${foreignSql}
      GROUP BY g.source_type, g.source_id, g.doc_number ORDER BY date, g.doc_number LIMIT ?`).all(r.accountId, r.branchId, maxDocs)
      .map((x) => ({ source: x.source_type, sourceId: x.source_id, document: x.doc_number, date: x.date, amount: D.canonical(D.sub(x.d, x.c)), ...sourceDoc(db, x) }));
    return { ...r, foreignDocuments: foreignDocs, documentMismatches: documentLevel(db, D, r) };
  });

  // ── 2) العملة الأصلية لكل عملة أجنبية — نفس مطابقة فحص السلامة (ledger.reconcileControlsFc) + الخزائن للعلم ──
  const fcRows = [...S.ledger.reconcileControlsFc().map((x) => ({ ...x, kind: x.controls.join('|') })), ...fcReconcile(db, D, base, S).filter((x) => x.informational)];
  const fcDifferences = fcRows.filter((x) => !x.ok).map((x) => ({ ...x, account: x.account || acc(x.accountId).code, branch: x.branch || br(x.branchId), currency: x.currency || cur(x.currencyId) }));

  // ── معلومات: حسابات الخزائن والأصول (ليست مراقبة صارمة؛ القيود الخارجية مسموحة بالتصميم) ──
  const external = externalEntries(db, D);

  return {
    generatedAt: new Date().toISOString(), baseCurrency: base.code, durationMs: Date.now() - t0,
    summary: {
      controlRows: baseRows.length, baseDifferences: differences.length, fcRows: fcRows.length, fcDifferences: fcDifferences.length,
      integrityOk: integrity.ok, integrityProblems: integrity.problems.length,
      otherIntegrityProblems: integrity.problems.filter((p) => p.type !== 'CONTROL_ACCOUNT_MISMATCH').length,
      externalTreasuryRows: external.treasury.filter((x) => !D.isZero(x.external)).length, externalFixedAssetRows: external.fixedAssets.filter((x) => !D.isZero(x.external)).length,
    },
    differences, fcDifferences,
    otherIntegrityProblems: integrity.problems.filter((p) => p.type !== 'CONTROL_ACCOUNT_MISMATCH'),
    external,
  };
}

/** رقم المستند المصدر (للمستخدم) خلف قيد الأستاذ حيث يمكن استنتاجه. */
function sourceDoc(db, x) {
  try {
    if (x.source_type === 'journal') { const e = db.prepare('SELECT number, entry_type, description FROM journal_entries WHERE id = ?').get(x.source_id); return e ? { sourceDocument: e.number, kind: `journal:${e.entry_type}`, description: e.description } : {}; }
    if (x.source_type === 'inventory') { const d = db.prepare('SELECT number, doc_type, source_module, reason FROM inv_documents WHERE id = ?').get(x.source_id); return d ? { sourceDocument: d.number, kind: `inventory:${d.doc_type}:${d.source_module}`, description: d.reason } : {}; }
    const T = { treasury: 'trs_journals', purchasing: 'pur_journals', sales: 'sal_journals', manufacturing: 'mfg_journals', fixed_assets: 'fa_journals', treasury_adjustment: 'trs_acct_journals' }[x.source_type];
    if (T && has(db, T)) { const j = db.prepare(`SELECT source_kind, description FROM ${T} WHERE id = ?`).get(x.source_id); return j ? { kind: `${x.source_type}:${j.source_kind}`, description: j.description } : {}; }
  } catch { /* معلومات إضافية فقط */ }
  return {};
}

/** مطابقة على مستوى المستند حيث يوجد ربط مباشر بين حركة الدفتر وقيد الأستاذ. */
function documentLevel(db, D, r) {
  const out = [];
  const cmp = (glSql, subSql, params) => {
    const g = new Map(db.prepare(glSql).all(...params).map((x) => [x.k, x]));
    const s = new Map(db.prepare(subSql).all(...params).map((x) => [x.k, x]));
    for (const k of new Set([...g.keys(), ...s.keys()])) {
      const gv = g.has(k) ? D.sub(g.get(k).d, g.get(k).c) : '0'; const sv = s.has(k) ? D.sub(s.get(k).d, s.get(k).c) : '0';
      if (!D.eq(gv, sv)) out.push({ key: k, document: (g.get(k) || s.get(k)).n, gl: D.canonical(gv), subledger: D.canonical(sv), difference: D.canonical(D.sub(gv, sv)) });
    }
  };
  const p = [r.accountId, r.branchId];
  if (r.controls.includes('customers') && has(db, 'sal_ar_entries')) {
    cmp(`SELECT g.source_type || ':' || g.source_id k, max(g.doc_number) n, dec_sum(g.debit) d, dec_sum(g.credit) c FROM gl_entries g WHERE g.account_id = ? AND g.branch_id = ? AND g.source_type IN ('sales', 'treasury') GROUP BY 1`,
      "SELECT e.gl_source || ':' || e.journal_id k, max(e.doc_number) n, dec_sum(e.debit) d, dec_sum(e.credit) c FROM sal_ar_entries e WHERE e.account_id = ? AND e.branch_id = ? GROUP BY 1", p);
  }
  if (r.controls.includes('suppliers') && has(db, 'pur_ap_entries')) {
    cmp(`SELECT g.source_type || ':' || g.source_id k, max(g.doc_number) n, dec_sum(g.debit) d, dec_sum(g.credit) c FROM gl_entries g WHERE g.account_id = ? AND g.branch_id = ? AND g.source_type IN ('purchasing', 'treasury') GROUP BY 1`,
      "SELECT e.gl_source || ':' || e.journal_id k, max(e.doc_number) n, dec_sum(e.debit) d, dec_sum(e.credit) c FROM pur_ap_entries e WHERE e.account_id = ? AND e.branch_id = ? GROUP BY 1", p);
  }
  if (r.controls.includes('inventory') && has(db, 'inv_moves')) {
    cmp(`SELECT 'inventory:' || g.source_id k, max(g.doc_number) n, dec_sum(g.debit) d, dec_sum(g.credit) c FROM gl_entries g WHERE g.account_id = ? AND g.branch_id = ? AND g.source_type = 'inventory' GROUP BY 1`,
      `SELECT 'inventory:' || m.doc_id k, (SELECT number FROM inv_documents WHERE id = m.doc_id) n, dec_sum(CASE m.direction WHEN 'in' THEN m.value ELSE '0' END) d, dec_sum(CASE m.direction WHEN 'out' THEN m.value ELSE '0' END) c
        FROM inv_moves m WHERE m.inventory_account_id = ? AND m.branch_id = ? GROUP BY 1`, p);
  }
  return out.slice(0, 200);
}

/** المطابقة بالمبلغ الأصلي لكل عملة أجنبية. */
function fcReconcile(db, D, base, S) {
  const rows = new Map();
  const row = (kind, a, b, c) => { const k = `${kind}|${a}|${b}|${c}`; if (!rows.has(k)) rows.set(k, { kind, accountId: a, branchId: b, currencyId: c, gl: '0', subledger: '0' }); return rows.get(k); };
  const glFc = (ids) => (ids.length ? db.prepare(`SELECT account_id a, branch_id b, currency_id c, dec_sum(debit_fc) d, dec_sum(credit_fc) cr FROM gl_entries
    WHERE account_id IN (${ids.map(() => '?').join(',')}) AND currency_id <> ? AND source_type <> 'carry_forward' GROUP BY 1, 2, 3`).all(...ids, base.id) : []);
  const addGl = (kind, ids) => { for (const r of glFc(ids)) { const x = row(kind, r.a, r.b, r.c); x.gl = D.canonical(D.add(x.gl, D.sub(r.d, r.cr))); } };
  // العملاء والموردون: حساب كل حركة
  for (const [kind, t] of [['customers', 'sal_ar_entries'], ['suppliers', 'pur_ap_entries']]) {
    if (!has(db, t)) continue;
    const sub = db.prepare(`SELECT account_id a, branch_id b, currency_id c, dec_sum(debit_fc) d, dec_sum(credit_fc) cr FROM ${t} WHERE currency_id <> ? GROUP BY 1, 2, 3`).all(base.id);
    for (const r of sub) { const x = row(kind, r.a, r.b, r.c); x.subledger = D.canonical(D.add(x.subledger, D.sub(r.d, r.cr))); }
    const ids = S.ledger.controlMap ? [...S.ledger.controlMap().entries()].filter(([, ks]) => ks.includes(kind)).map(([id]) => id) : [];
    addGl(kind, [...new Set([...ids, ...sub.map((r) => r.a)])]);
  }
  // الشيكات والتحويلات بالطريق: سطور قيود الخزينة بدورها، منسوبة لحساب الإعداد الحالي
  if (has(db, 'trs_gl_lines')) {
    const s = db.prepare('SELECT * FROM trs_settings WHERE id = 1').get() || {};
    for (const [role, col] of [['cheques_in', 'cheques_in_account_id'], ['cheques_out', 'cheques_out_account_id'], ['transit', 'transit_account_id']]) {
      if (!s[col]) continue;
      for (const r of db.prepare('SELECT j.branch_id b, l.currency_id c, dec_sum(l.debit_fc) d, dec_sum(l.credit_fc) cr FROM trs_gl_lines l JOIN trs_journals j ON j.id = l.journal_id WHERE l.role = ? AND l.currency_id <> ? GROUP BY 1, 2').all(role, base.id)) {
        const x = row(`treasury_${role}`, s[col], r.b, r.c); x.subledger = D.canonical(D.add(x.subledger, D.sub(r.d, r.cr)));
      }
      addGl(`treasury_${role}`, [s[col]]);
    }
  }
  // الخزائن والبنوك بعملاتها (معلومة: القيود الخارجية مسموحة، فالفرق هنا = قيود خارجية بالعملة الأجنبية)
  if (has(db, 'trs_moves')) {
    const tr = db.prepare('SELECT id, account_id, branch_id, currency_id FROM treasuries WHERE account_id IS NOT NULL AND currency_id <> ?').all(base.id);
    for (const t of tr) {
      const m = db.prepare("SELECT dec_sum(CASE direction WHEN 'in' THEN amount_fc ELSE '-' || amount_fc END) v FROM trs_moves WHERE treasury_id = ?").get(t.id).v || '0';
      const x = row('treasury_account', t.account_id, t.branch_id, t.currency_id); x.subledger = D.canonical(D.add(x.subledger, m));
      const g = db.prepare("SELECT dec_sum(debit_fc) d, dec_sum(credit_fc) c FROM gl_entries WHERE account_id = ? AND branch_id = ? AND currency_id = ? AND source_type <> 'carry_forward'").get(t.account_id, t.branch_id, t.currency_id);
      x.gl = D.canonical(D.sub(g.d || '0', g.c || '0')); x.informational = true;
    }
  }
  return [...rows.values()].map((x) => ({ ...x, difference: D.canonical(D.sub(x.gl, x.subledger)), ok: D.eq(x.gl, x.subledger) || !!x.informational }));
}

/** القيود الخارجية على حسابات الخزائن والأصول (مسموحة بتصميم المرحلتين 8 و9) — تُعرض للمراجعة، لا تُعتبر فرقًا. */
function externalEntries(db, D) {
  const out = { treasury: [], fixedAssets: [] };
  if (has(db, 'trs_moves')) {
    for (const t of db.prepare('SELECT id, code, account_id, branch_id FROM treasuries WHERE account_id IS NOT NULL').all()) {
      const book = db.prepare("SELECT dec_sum(CASE direction WHEN 'in' THEN amount_base ELSE '-' || amount_base END) v FROM trs_moves WHERE treasury_id = ?").get(t.id).v || '0';
      const g = db.prepare("SELECT dec_sum(debit) d, dec_sum(credit) c FROM gl_entries WHERE account_id = ? AND branch_id = ? AND source_type <> 'carry_forward'").get(t.account_id, t.branch_id);
      const gl = D.canonical(D.sub(g.d || '0', g.c || '0'));
      out.treasury.push({ treasury: t.code, gl, book: D.canonical(book), external: D.canonical(D.sub(gl, book)) });
    }
  }
  if (has(db, 'fa_txns')) {
    const accs = db.prepare('SELECT asset_account_id a FROM fa_assets UNION SELECT accum_account_id FROM fa_assets UNION SELECT accum_impairment_account_id FROM fa_assets').all().map((r) => r.a).filter(Boolean);
    for (const a of accs) {
      const reg = db.prepare(`SELECT dec_sum(CASE WHEN x.asset_account_id = ? THEN t.cost ELSE '0' END) c,
          dec_sum(CASE WHEN x.accum_account_id = ? THEN t.accum ELSE '0' END) ac, dec_sum(CASE WHEN coalesce(x.accum_impairment_account_id, x.accum_account_id) = ? THEN t.impairment ELSE '0' END) im
        FROM fa_txns t JOIN fa_assets x ON x.id = t.asset_id`).get(a, a, a);
      const register = D.canonical(D.sub(reg.c || '0', D.add(reg.ac || '0', reg.im || '0')));
      const g = db.prepare("SELECT dec_sum(debit) d, dec_sum(credit) c FROM gl_entries WHERE account_id = ? AND source_type <> 'carry_forward'").get(a);
      const gl = D.canonical(D.sub(g.d || '0', g.c || '0'));
      out.fixedAssets.push({ account: (db.prepare('SELECT code FROM accounts WHERE id = ?').get(a) || {}).code, gl, register, external: D.canonical(D.sub(gl, register)) });
    }
  }
  return out;
}

module.exports = { diagnose, fcReconcile, OWNED };
