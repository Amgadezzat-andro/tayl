'use strict';
const { inTransaction } = require('../../core/db');
const { validator } = require('../../core/validate');

/**
 * قوائم المواد (الوصفات) بإصدارات:
 *  - المسودة وحدها تُعدَّل (trigger يمنع تعديل سطور المعتمد)؛ الاعتماد يفحص الدورات والصلاحية؛ النسخ ينشئ إصدارًا جديدًا مسودة.
 *  - السريان: معتمد، valid_from ≤ التاريخ ≤ valid_to (أو مفتوح)، والأعلى إصدارًا عند التداخل ممنوع (الاعتماد يقفل الإصدار السابق المفتوح تلقائيًا).
 *  - الكمية الفعلية لكل مادة = الكمية بوحدة الأساس × نسبة الاستهلاك ÷ 100 × (1 + نسبة الهالك ÷ 100) × الكمية المطلوبة ÷ كمية الناتج
 *    (الضرب أولًا والقسمة أخيرًا ثم الاعتماد بدقة الكميات).
 *  - منع الدورات: المنتج لا يدخل في إنتاج نفسه مباشرة أو عبر منتجات نصف مصنعة (كل الإصدارات غير الموقوفة).
 */
const KINDS = ['co_product', 'by_product', 'scrap'];
const MAX_DEPTH = 12;

function createBoms(services, C) {
  const { db, decimal: D, audit } = services;
  const { fail, field } = C;
  const bomRow = (id) => db.prepare('SELECT * FROM mfg_boms WHERE id = ?').get(id);
  const linesOf = (id) => db.prepare('SELECT * FROM mfg_bom_lines WHERE bom_id = ? ORDER BY line_no').all(id);
  const outputsOf = (id) => db.prepare('SELECT * FROM mfg_bom_outputs WHERE bom_id = ? ORDER BY line_no').all(id);
  const opsOf = (id) => db.prepare('SELECT * FROM mfg_bom_operations WHERE bom_id = ? ORDER BY seq').all(id);

  // ── الإدخال ──
  function parse(body, { partial }) {
    const b = body || {};
    const d = validator(b, { partial }).id('productItemId', { required: !partial }).str('notes', { max: 1000, multiline: true }).done();
    if (!partial || 'validFrom' in b) d.validFrom = C.date(b.validFrom, 'validFrom');
    if ('validTo' in b) d.validTo = C.date(b.validTo, 'validTo', { required: false });
    if (!partial || 'outputQty' in b) d.outputQty = C.dec(b.outputQty, 'quantity', 'outputQty', { positive: true });
    if ('normalSpoilagePct' in b) d.normalSpoilagePct = C.pct(b.normalSpoilagePct, 'normalSpoilagePct', { dflt: '0' });
    if (!partial || 'lines' in b) {
      if (!Array.isArray(b.lines) || b.lines.length < 1 || b.lines.length > 1000) throw field('lines', 'INVALID');
      d.lines = b.lines.map((l, i) => C.atLine(i + 1, () => {
        const x = validator(l || {}).id('itemId', { required: true }).id('unitId').id('stageId').str('notes', { max: 300 }).done();
        x.qty = C.dec(l.qty, 'quantity', 'qty', { positive: true });
        x.scrapPct = C.pct(l.scrapPct, 'scrapPct', { dflt: '0', max: '1000' });
        x.consumptionPct = C.pct(l.consumptionPct, 'consumptionPct', { dflt: '100', max: '1000' });
        if (D.isZero(x.consumptionPct)) throw field('consumptionPct', 'MUST_BE_POSITIVE');
        return x;
      }));
    }
    if (!partial || 'outputs' in b) {
      const arr = b.outputs == null ? [] : b.outputs;
      if (!Array.isArray(arr) || arr.length > 50) throw field('outputs', 'INVALID');
      d.outputs = arr.map((o, i) => C.atLine(i + 1, () => {
        const x = validator(o || {}).id('itemId', { required: true }).oneOf('kind', KINDS, { required: true }).str('notes', { max: 300 }).done();
        x.qty = C.dec(o.qty, 'quantity', 'qty', { positive: true });
        x.costWeight = o.costWeight == null || o.costWeight === '' ? '1' : C.dec(o.costWeight, 'unit_cost', 'costWeight', { positive: true });
        return x;
      }));
    }
    if (!partial || 'operations' in b) {
      const arr = b.operations == null ? [] : b.operations;
      if (!Array.isArray(arr) || arr.length > 100) throw field('operations', 'INVALID');
      d.operations = arr.map((o, i) => C.atLine(i + 1, () => {
        const x = validator(o || {}).int('seq', { min: 1, max: 999 }).id('stageId', { required: true }).id('workCenterId').str('notes', { max: 300 }).done();
        x.seq = x.seq ?? (i + 1) * 10;
        x.laborHours = o.laborHours == null || o.laborHours === '' ? '0' : C.dec(o.laborHours, 'quantity', 'laborHours');
        x.machineHours = o.machineHours == null || o.machineHours === '' ? '0' : C.dec(o.machineHours, 'quantity', 'machineHours');
        return x;
      }));
    }
    return d;
  }
  function checkProduct(itemId) {
    const it = C.usableItem(itemId, 'productItemId');
    const p = C.productRow(it.id);
    if (!p) fail(409, 'NOT_MFG_PRODUCT', 'الصنف غير معرّف في دليل المنتجات الصناعية', { item: it.code });
    if (p.is_active !== 1) fail(409, 'PRODUCT_INACTIVE', 'المنتج الصناعي موقوف', { item: it.code });
    if (!['finished', 'semi_finished'].includes(p.mfg_role)) fail(409, 'NOT_PRODUCIBLE', 'دور المنتج لا يسمح بقائمة مواد (منتج تام أو نصف مصنع فقط)', { item: it.code, role: p.mfg_role });
    return it;
  }
  /** تحقق المحتوى وتجهيز السطور (الكمية بوحدة الأساس)، ومنع التكرار والدورات المباشرة. */
  function prepare(ctx, productId, d) {
    const st = C.settings();
    const lines = d.lines.map((l, i) => C.atLine(i + 1, () => {
      const it = C.usableItem(l.itemId);
      if (it.id === productId) fail(409, 'BOM_CYCLE', 'المنتج لا يدخل في إنتاج نفسه', { item: it.code });
      const unitId = l.unitId ?? it.base_unit_id;
      const factor = C.factorOf(it, unitId);
      if (l.stageId != null) { const s = C.stageRow(l.stageId); if (!s) throw field('stageId', 'NOT_FOUND'); }
      return { ...l, item: it, unitId, factor, baseQty: C.toBase(l.qty, factor, it) };
    }));
    if (st.allow_duplicate_bom_lines !== 1) {
      const seen = new Map();
      lines.forEach((l, i) => { const k = `${l.item.id}|${l.stageId || 0}`; if (seen.has(k)) fail(409, 'BOM_DUPLICATE_LINE', 'المادة مكررة في الوصفة لنفس المرحلة؛ اجمع الكمية في سطر واحد', { item: l.item.code, line: i + 1, first: seen.get(k) }); seen.set(k, i + 1); });
    }
    const outputs = d.outputs.map((o, i) => C.atLine(i + 1, () => {
      const it = C.usableItem(o.itemId);
      if (it.id === productId) fail(409, 'BOM_OUTPUT_IS_PRODUCT', 'الناتج الرئيسي لا يُكرر كناتج ثانوي', { item: it.code });
      return { ...o, item: it };
    }));
    const ops = d.operations.map((o, i) => C.atLine(i + 1, () => {
      const s = C.stageRow(o.stageId);
      if (!s) throw field('stageId', 'NOT_FOUND');
      if (s.is_active !== 1) fail(409, 'STAGE_INACTIVE', 'المرحلة موقوفة', { stage: s.code });
      const wcId = o.workCenterId ?? s.work_center_id;
      const wc = C.wcRow(wcId);
      if (!wc) throw field('workCenterId', 'NOT_FOUND');
      if (wc.is_active !== 1) fail(409, 'WORK_CENTER_INACTIVE', 'مركز الإنتاج موقوف', { workCenter: wc.code });
      return { ...o, workCenterId: wcId };
    }));
    if (new Set(ops.map((o) => o.seq)).size !== ops.length) throw field('operations', 'DUPLICATE_SEQ');
    return { lines, outputs, ops };
  }
  function writeContent(id, c) {
    db.prepare('DELETE FROM mfg_bom_lines WHERE bom_id = ?').run(id);
    db.prepare('DELETE FROM mfg_bom_outputs WHERE bom_id = ?').run(id);
    db.prepare('DELETE FROM mfg_bom_operations WHERE bom_id = ?').run(id);
    const il = db.prepare('INSERT INTO mfg_bom_lines (bom_id, line_no, item_id, stage_id, qty, unit_id, factor, base_qty, scrap_pct, consumption_pct, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    c.lines.forEach((l, i) => il.run(id, i + 1, l.item.id, l.stageId ?? null, l.qty, l.unitId, l.factor, l.baseQty, l.scrapPct, l.consumptionPct, l.notes ?? null));
    const io = db.prepare('INSERT INTO mfg_bom_outputs (bom_id, line_no, item_id, kind, qty, cost_weight, notes) VALUES (?, ?, ?, ?, ?, ?, ?)');
    c.outputs.forEach((o, i) => io.run(id, i + 1, o.item.id, o.kind, o.qty, o.costWeight, o.notes ?? null));
    const ip = db.prepare('INSERT INTO mfg_bom_operations (bom_id, seq, stage_id, work_center_id, labor_hours, machine_hours, notes) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const o of c.ops) ip.run(id, o.seq, o.stageId, o.workCenterId, o.laborHours, o.machineHours, o.notes ?? null);
  }

  // ── منع الدورات (كل الإصدارات غير الموقوفة؛ مع استبدال محتوى المسودة الجارية) ──
  function assertNoCycle(productId, componentIds, exceptBomId = null) {
    const edges = (itemId) => db.prepare(`SELECT DISTINCT l.item_id FROM mfg_bom_lines l JOIN mfg_boms b ON b.id = l.bom_id WHERE b.product_item_id = ? AND b.status <> 'inactive' AND b.id IS NOT ?`)
      .all(itemId, exceptBomId).map((r) => r.item_id);
    const stack = componentIds.map((c) => [c, [productId, c]]);
    const seen = new Set();
    while (stack.length) {
      const [node, path] = stack.pop();
      if (node === productId) fail(409, 'BOM_CYCLE', 'دورة غير منطقية في الوصفات: المنتج يدخل في إنتاج نفسه بصورة غير مباشرة', { path: path.map((x) => C.itemRow(x).code) });
      if (seen.has(node) || path.length > MAX_DEPTH + 1) continue;
      seen.add(node);
      for (const n of edges(node)) stack.push([n, [...path, n]]);
    }
  }

  // ── الإنشاء والتعديل ──
  function create(ctx, body) {
    C.need(ctx, 'mfg_boms.create');
    const d = parse(body, { partial: false });
    return inTransaction(db, () => {
      const it = checkProduct(d.productItemId);
      if (d.validTo && d.validTo < d.validFrom) throw field('validTo', 'BEFORE_START');
      const c = prepare(ctx, it.id, d);
      assertNoCycle(it.id, c.lines.map((l) => l.item.id));
      const version = (db.prepare('SELECT max(version) v FROM mfg_boms WHERE product_item_id = ?').get(it.id).v || 0) + 1;
      const id = Number(db.prepare(`INSERT INTO mfg_boms (product_item_id, version, valid_from, valid_to, output_qty, normal_spoilage_pct, notes, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(it.id, version, d.validFrom, d.validTo ?? null, d.outputQty, d.normalSpoilagePct ?? '0', d.notes ?? null, ctx.user.id, ctx.user.id).lastInsertRowid);
      writeContent(id, c);
      audit.fromCtx(ctx, { action: 'manufacturing.bom_created', source: 'manufacturing', entityType: 'mfg_bom', entityId: id, details: { product: it.code, version, lines: c.lines.length } });
      return id;
    });
  }
  function update(ctx, id, body) {
    C.need(ctx, 'mfg_boms.create');
    const d = parse(body, { partial: true });
    return inTransaction(db, () => {
      const b = bomRow(id);
      if (!b) fail(404, 'NOT_FOUND', 'غير موجود');
      if (b.status !== 'draft') fail(409, 'BOM_NOT_DRAFT', 'الإصدار المعتمد أو الموقوف لا يُعدَّل؛ انسخه لإصدار جديد');
      if (d.productItemId != null && d.productItemId !== b.product_item_id) fail(409, 'PRODUCT_LOCKED', 'منتج الوصفة لا يتغير');
      const next = { validFrom: d.validFrom ?? b.valid_from, validTo: 'validTo' in d ? d.validTo : b.valid_to, outputQty: d.outputQty ?? b.output_qty,
        normalSpoilagePct: d.normalSpoilagePct ?? b.normal_spoilage_pct, notes: 'notes' in d ? d.notes : b.notes };
      if (next.validTo && next.validTo < next.validFrom) throw field('validTo', 'BEFORE_START');
      const before = snapshot(id);
      if (d.lines || d.outputs || d.operations) {
        const cur = { lines: d.lines || linesOf(id).map((l) => ({ itemId: l.item_id, unitId: l.unit_id, stageId: l.stage_id, qty: l.qty, scrapPct: l.scrap_pct, consumptionPct: l.consumption_pct, notes: l.notes })),
          outputs: d.outputs || outputsOf(id).map((o) => ({ itemId: o.item_id, kind: o.kind, qty: o.qty, costWeight: o.cost_weight, notes: o.notes })),
          operations: d.operations || opsOf(id).map((o) => ({ seq: o.seq, stageId: o.stage_id, workCenterId: o.work_center_id, laborHours: o.labor_hours, machineHours: o.machine_hours, notes: o.notes })) };
        const c = prepare(ctx, b.product_item_id, cur);
        assertNoCycle(b.product_item_id, c.lines.map((l) => l.item.id), id);
        writeContent(id, c);
      }
      db.prepare(`UPDATE mfg_boms SET valid_from = ?, valid_to = ?, output_qty = ?, normal_spoilage_pct = ?, notes = ?, updated_by = ?, updated_at = ${C.stamp} WHERE id = ?`)
        .run(next.validFrom, next.validTo ?? null, next.outputQty, next.normalSpoilagePct, next.notes ?? null, ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'manufacturing.bom_updated', source: 'manufacturing', entityType: 'mfg_bom', entityId: id, details: { version: b.version, fields: Object.keys(d), before: before.summary, after: snapshot(id).summary } });
      return id;
    });
  }
  function approve(ctx, id) {
    C.need(ctx, 'mfg_boms.approve');
    return inTransaction(db, () => {
      const b = bomRow(id);
      if (!b) fail(404, 'NOT_FOUND', 'غير موجود');
      if (b.status !== 'draft') fail(409, 'BOM_NOT_DRAFT', 'الإصدار ليس مسودة');
      if (C.settings().approver_must_differ === 1 && b.created_by === ctx.user.id) fail(409, 'APPROVER_MUST_DIFFER', 'المعتمِد يجب أن يختلف عن المنشئ');
      checkProduct(b.product_item_id);
      const ls = linesOf(id);
      if (!ls.length) fail(409, 'BOM_NO_LINES', 'الوصفة بلا مواد');
      for (const l of ls) C.usableItem(l.item_id);
      assertNoCycle(b.product_item_id, ls.map((l) => l.item_id), id);
      // السريان: يُغلق الإصدار المعتمد المفتوح السابق تلقائيًا قبل بداية الجديد؛ وأي تداخل آخر مرفوض
      const closed = [];
      for (const o of db.prepare("SELECT * FROM mfg_boms WHERE product_item_id = ? AND status = 'approved' AND id <> ?").all(b.product_item_id, id)) {
        const oTo = o.valid_to || '9999-12-31'; const nTo = b.valid_to || '9999-12-31';
        if (o.valid_from > nTo || oTo < b.valid_from) continue;
        if (o.valid_from < b.valid_from && !o.valid_to) {
          const prev = new Date(Date.parse(b.valid_from + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
          db.prepare('UPDATE mfg_boms SET valid_to = ? WHERE id = ?').run(prev, o.id);
          closed.push({ version: o.version, validTo: prev });
          continue;
        }
        fail(409, 'BOM_VALIDITY_OVERLAP', 'فترة سريان الإصدار تتداخل مع إصدار معتمد آخر', { version: o.version, validFrom: o.valid_from, validTo: o.valid_to });
      }
      db.prepare(`UPDATE mfg_boms SET status = 'approved', approved_by = ?, approved_at = ${C.stamp} WHERE id = ?`).run(ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'manufacturing.bom_approved', source: 'manufacturing', entityType: 'mfg_bom', entityId: id, details: { product: C.itemRow(b.product_item_id).code, version: b.version, closedVersions: closed } });
      return id;
    });
  }
  function deactivate(ctx, id, body = {}) {
    C.need(ctx, 'mfg_boms.deactivate');
    const r = C.reason(body.reason);
    return inTransaction(db, () => {
      const b = bomRow(id);
      if (!b) fail(404, 'NOT_FOUND', 'غير موجود');
      if (b.status !== 'approved') fail(409, 'BOM_NOT_APPROVED', 'الإيقاف للإصدار المعتمد فقط');
      db.prepare(`UPDATE mfg_boms SET status = 'inactive', deactivated_by = ?, deactivated_at = ${C.stamp}, deactivate_reason = ? WHERE id = ?`).run(ctx.user.id, r, id);
      audit.fromCtx(ctx, { action: 'manufacturing.bom_deactivated', source: 'manufacturing', entityType: 'mfg_bom', entityId: id, details: { version: b.version, reason: r } });
      return id;
    });
  }
  /** نسخ إصدار (أي حالة) إلى إصدار جديد مسودة لنفس المنتج. */
  function copy(ctx, id, body = {}) {
    C.need(ctx, 'mfg_boms.create');
    return inTransaction(db, () => {
      const b = bomRow(id);
      if (!b) fail(404, 'NOT_FOUND', 'غير موجود');
      const validFrom = body.validFrom ? C.date(body.validFrom, 'validFrom') : C.today();
      const version = db.prepare('SELECT max(version) v FROM mfg_boms WHERE product_item_id = ?').get(b.product_item_id).v + 1;
      const nid = Number(db.prepare(`INSERT INTO mfg_boms (product_item_id, version, valid_from, output_qty, normal_spoilage_pct, notes, copied_from_id, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(b.product_item_id, version, validFrom, b.output_qty, b.normal_spoilage_pct, b.notes, b.id, ctx.user.id, ctx.user.id).lastInsertRowid);
      for (const l of linesOf(id)) db.prepare('INSERT INTO mfg_bom_lines (bom_id, line_no, item_id, stage_id, qty, unit_id, factor, base_qty, scrap_pct, consumption_pct, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(nid, l.line_no, l.item_id, l.stage_id, l.qty, l.unit_id, l.factor, l.base_qty, l.scrap_pct, l.consumption_pct, l.notes);
      for (const o of outputsOf(id)) db.prepare('INSERT INTO mfg_bom_outputs (bom_id, line_no, item_id, kind, qty, cost_weight, notes) VALUES (?, ?, ?, ?, ?, ?, ?)').run(nid, o.line_no, o.item_id, o.kind, o.qty, o.cost_weight, o.notes);
      for (const o of opsOf(id)) db.prepare('INSERT INTO mfg_bom_operations (bom_id, seq, stage_id, work_center_id, labor_hours, machine_hours, notes) VALUES (?, ?, ?, ?, ?, ?, ?)').run(nid, o.seq, o.stage_id, o.work_center_id, o.labor_hours, o.machine_hours, o.notes);
      audit.fromCtx(ctx, { action: 'manufacturing.bom_copied', source: 'manufacturing', entityType: 'mfg_bom', entityId: nid, details: { from: b.version, version } });
      return nid;
    });
  }

  // ── السريان والتفجير ──
  /** الإصدار الساري للمنتج في تاريخ (معتمد، ضمن فترة السريان، الأعلى إصدارًا). */
  const effective = (itemId, onDate) => db.prepare(`SELECT * FROM mfg_boms WHERE product_item_id = ? AND status = 'approved' AND valid_from <= ? AND (valid_to IS NULL OR valid_to >= ?) ORDER BY version DESC LIMIT 1`).get(itemId, onDate, onDate);
  /** الكمية الفعلية للسطر لإنتاج qty (بوحدة الأساس): الضرب أولًا والقسمة أخيرًا. */
  const lineQty = (l, qty, outputQty) => C.qtyc(D.div(D.mul(D.mul(D.mul(l.base_qty, l.consumption_pct), D.add('100', l.scrap_pct)), qty), D.mul(outputQty, '10000')));
  /** المادة لكل وحدة ناتج (بدقة تكلفة الوحدة 10 خانات، للتخزين في لقطة الأمر). */
  const perUnit = (l, outputQty) => D.commit(D.div(D.mul(D.mul(l.base_qty, l.consumption_pct), D.add('100', l.scrap_pct)), D.mul(outputQty, '10000')), 'unit_cost');
  /**
   * تفجير الوصفة لكمية: مستوى واحد أو كل المستويات (المكونات نصف المصنعة ذات وصفة سارية تُفجَّر بالكامل).
   * يعيد صفوفًا { level, itemId, qty, parentItemId, bomId, version, stageId, scrapPct, hasBom }.
   */
  function explode(bom, qty, { multi = false, onDate = C.today(), level = 1, out = [], path = [] } = {}) {
    if (level > MAX_DEPTH) fail(409, 'BOM_TOO_DEEP', 'مستويات الوصفة أكثر من الحد');
    for (const l of linesOf(bom.id)) {
      const q = lineQty(l, qty, bom.output_qty);
      const sub = multi ? effective(l.item_id, onDate) : null;
      out.push({ level, itemId: l.item_id, qty: q, parentItemId: bom.product_item_id, bomId: bom.id, version: bom.version, stageId: l.stage_id, scrapPct: l.scrap_pct, hasBom: !!sub });
      if (sub) {
        if (path.includes(l.item_id)) fail(409, 'BOM_CYCLE', 'دورة غير منطقية في الوصفات', { item: C.itemRow(l.item_id).code });
        explode(sub, q, { multi, onDate, level: level + 1, out, path: [...path, l.item_id] });
      }
    }
    return out;
  }

  // ── التكلفة المعيارية ──
  /** سعر المادة المعياري: التكلفة المعيارية للمنتج إن كانت السياسة «معيارية»، وإلا المتوسط المرجح الحالي (المخزن ← كل المخازن) ← آخر تكلفة ← المعيارية ← تكلفة الوصفة الفرعية. */
  function materialPrice(itemId, whId, onDate, depth = 0) {
    const p = C.productRow(itemId);
    const std = p && p.standard_cost;
    if (C.settings().std_cost_source === 'standard' && std) return { price: std, source: 'standard' };
    const at = (sql, ...a) => db.prepare(sql).get(...a);
    let r = whId ? at("SELECT dec_sum(qty) q, dec_sum(value) v FROM inv_pools WHERE item_id = ? AND warehouse_id = ? AND dec_cmp(qty, '0') > 0", itemId, whId) : null;
    if (!r || !r.q || D.isZero(r.q)) r = at("SELECT dec_sum(qty) q, dec_sum(value) v FROM inv_pools WHERE item_id = ? AND dec_cmp(qty, '0') > 0", itemId);
    if (r && r.q && !D.isZero(r.q)) return { price: D.commit(D.div(r.v, r.q), 'unit_cost'), source: 'average' };
    const last = at("SELECT unit_cost FROM inv_moves WHERE item_id = ? AND direction = 'in' AND dec_cmp(qty, '0') > 0 ORDER BY id DESC LIMIT 1", itemId);
    if (last && last.unit_cost) return { price: last.unit_cost, source: 'last' };
    if (std) return { price: std, source: 'standard' };
    const sub = depth < MAX_DEPTH ? effective(itemId, onDate) : null;
    if (sub) return { price: rollup(sub, whId, onDate, depth + 1).unitCost, source: 'rollup' };
    return { price: '0', source: 'missing' };
  }
  /**
   * التكلفة المعيارية لإصدار (لكل كمية الناتج ولكل وحدة): مواد بالسعر المعياري، عمالة = ساعات × معدل المركز،
   * تشغيل = ساعات آلات × معدل الآلة، تحميل غير مباشر حسب أساس المركز ومعدله.
   */
  function rollup(bom, whId, onDate = C.today(), depth = 0) {
    const mats = linesOf(bom.id).map((l) => {
      const q = lineQty(l, bom.output_qty, bom.output_qty);
      const pr = materialPrice(l.item_id, whId, onDate, depth);
      return { itemId: l.item_id, stageId: l.stage_id, qty: q, price: pr.price, priceSource: pr.source, cost: C.amt(D.mul(q, pr.price)) };
    });
    const ops = opsOf(bom.id).map((o) => {
      const wc = C.wcRow(o.work_center_id);
      const labor = C.amt(D.mul(o.labor_hours, wc.labor_rate)); const machine = C.amt(D.mul(o.machine_hours, wc.machine_rate));
      const basis = wc.overhead_basis;
      const oh = basis === 'labor_hours' ? C.amt(D.mul(o.labor_hours, wc.overhead_rate)) : basis === 'machine_hours' ? C.amt(D.mul(o.machine_hours, wc.overhead_rate))
        : basis === 'labor_cost_pct' ? C.amt(D.div(D.mul(labor, wc.overhead_rate), '100')) : basis === 'output_qty' ? C.amt(D.mul(bom.output_qty, wc.overhead_rate)) : '0';
      return { seq: o.seq, stageId: o.stage_id, workCenterId: wc.id, laborHours: o.labor_hours, machineHours: o.machine_hours, laborRate: wc.labor_rate, machineRate: wc.machine_rate,
        overheadBasis: basis, overheadRate: wc.overhead_rate, labor, machine, overhead: oh };
    });
    const material = C.sumOf(mats, 'cost'); const labor = C.sumOf(ops, 'labor'); const machine = C.sumOf(ops, 'machine'); const overhead = C.sumOf(ops, 'overhead');
    const total = C.add(C.add(material, labor), C.add(machine, overhead));
    return { bomId: bom.id, version: bom.version, outputQty: bom.output_qty, materials: mats, operations: ops, material, labor, machine, overhead, total,
      unitCost: D.commit(D.div(total, bom.output_qty), 'unit_cost'), missingPrices: mats.filter((m) => m.priceSource === 'missing').map((m) => C.itemRow(m.itemId).code) };
  }

  // ── العرض ──
  function snapshot(id) {
    const b = bomRow(id);
    const ls = linesOf(id); const os = outputsOf(id); const ps = opsOf(id);
    return { bom: b, lines: ls, outputs: os, operations: ps, summary: { outputQty: b.output_qty, lines: ls.map((l) => `${C.itemRow(l.item_id).code}:${l.base_qty}`), outputs: os.length, operations: ps.length } };
  }
  const itemBrief = (id) => db.prepare('SELECT i.id, i.code, i.name_ar nameAr, i.name_en nameEn, u.code unitCode FROM inv_items i JOIN units u ON u.id = i.base_unit_id WHERE i.id = ?').get(id);
  function get(ctx, id) {
    C.need(ctx, 'mfg_boms.view');
    const b = bomRow(id);
    if (!b) fail(404, 'NOT_FOUND', 'غير موجود');
    const unit = (uid) => db.prepare('SELECT code FROM units WHERE id = ?').get(uid).code;
    return {
      id: b.id, productItemId: b.product_item_id, product: itemBrief(b.product_item_id), version: b.version, status: b.status, validFrom: b.valid_from, validTo: b.valid_to,
      outputQty: b.output_qty, normalSpoilagePct: b.normal_spoilage_pct, notes: b.notes, copiedFrom: b.copied_from_id ? { id: b.copied_from_id, version: bomRow(b.copied_from_id).version } : null,
      createdBy: C.userName(b.created_by), createdAt: b.created_at, approvedBy: C.userName(b.approved_by), approvedAt: b.approved_at, deactivateReason: b.deactivate_reason,
      lines: linesOf(id).map((l) => ({ id: l.id, lineNo: l.line_no, itemId: l.item_id, item: itemBrief(l.item_id), stageId: l.stage_id, stage: C.brief('mfg_stages', l.stage_id), qty: l.qty,
        unitId: l.unit_id, unitCode: unit(l.unit_id), factor: l.factor, baseQty: l.base_qty, scrapPct: l.scrap_pct, consumptionPct: l.consumption_pct, notes: l.notes,
        hasBom: !!effective(l.item_id, C.today()) })),
      outputs: outputsOf(id).map((o) => ({ id: o.id, lineNo: o.line_no, itemId: o.item_id, item: itemBrief(o.item_id), kind: o.kind, qty: o.qty, costWeight: o.cost_weight, notes: o.notes })),
      operations: opsOf(id).map((o) => ({ id: o.id, seq: o.seq, stageId: o.stage_id, stage: C.brief('mfg_stages', o.stage_id), workCenterId: o.work_center_id, workCenter: C.brief('mfg_work_centers', o.work_center_id),
        laborHours: o.labor_hours, machineHours: o.machine_hours, notes: o.notes })),
      usedBy: db.prepare("SELECT count(*) n FROM mfg_orders WHERE bom_id = ? AND status <> 'cancelled'").get(id).n,
      versions: db.prepare('SELECT id, version, status, valid_from validFrom, valid_to validTo FROM mfg_boms WHERE product_item_id = ? ORDER BY version').all(b.product_item_id),
      history: C.history('mfg_bom', id),
    };
  }
  function list(ctx, q = {}) {
    C.need(ctx, 'mfg_boms.view');
    const w = ['1 = 1']; const p = [];
    const pid = q.productItemId ? C.idOf(q.productItemId, 'productItemId') : null;
    if (pid) { w.push('b.product_item_id = ?'); p.push(pid); }
    if (q.status) { w.push('b.status = ?'); p.push(String(q.status)); }
    if (q.q) { const s = `%${String(q.q).trim().slice(0, 60)}%`; w.push('(i.code LIKE ? OR i.name_ar LIKE ? OR i.name_en LIKE ?)'); p.push(s, s, s); }
    const limit = Math.min(Number.parseInt(q.limit, 10) || 200, 2000);
    const rows = db.prepare(`SELECT b.*, i.code, i.name_ar, i.name_en, (SELECT count(*) FROM mfg_bom_lines l WHERE l.bom_id = b.id) n FROM mfg_boms b JOIN inv_items i ON i.id = b.product_item_id
      WHERE ${w.join(' AND ')} ORDER BY i.code, b.version DESC LIMIT ?`).all(...p, limit);
    return { items: rows.map((r) => ({ id: r.id, productItemId: r.product_item_id, productCode: r.code, productNameAr: r.name_ar, productNameEn: r.name_en, version: r.version, status: r.status,
      validFrom: r.valid_from, validTo: r.valid_to, outputQty: r.output_qty, lines: r.n, effective: r.status === 'approved' && r.valid_from <= C.today() && (!r.valid_to || r.valid_to >= C.today()) })) };
  }
  /** مقارنة إصدارين: لكل مادة الكمية بوحدة الأساس ونسبتا الهالك والاستهلاك في كل منهما والفرق. */
  function compare(ctx, a, b) {
    C.need(ctx, 'mfg_boms.view');
    const A = bomRow(a); const B = bomRow(b);
    if (!A || !B) fail(404, 'NOT_FOUND', 'غير موجود');
    if (A.product_item_id !== B.product_item_id) fail(409, 'BOM_DIFFERENT_PRODUCTS', 'المقارنة بين إصدارين لنفس المنتج');
    const key = (l) => `${l.item_id}|${l.stage_id || 0}`;
    const ma = new Map(linesOf(a).map((l) => [key(l), l])); const mb = new Map(linesOf(b).map((l) => [key(l), l]));
    const keys = [...new Set([...ma.keys(), ...mb.keys()])];
    const perUnitOf = (l, bom) => (l ? perUnit(l, bom.output_qty) : '0');
    const rows = keys.map((k) => {
      const x = ma.get(k); const y = mb.get(k); const any = x || y;
      const ua = perUnitOf(x, A); const ub = perUnitOf(y, B);
      return { itemId: any.item_id, item: itemBrief(any.item_id), stage: C.brief('mfg_stages', any.stage_id), qtyA: x ? x.base_qty : null, qtyB: y ? y.base_qty : null,
        scrapA: x ? x.scrap_pct : null, scrapB: y ? y.scrap_pct : null, consumptionA: x ? x.consumption_pct : null, consumptionB: y ? y.consumption_pct : null,
        perUnitA: ua, perUnitB: ub, perUnitDiff: C.sub(ub, ua), change: !x ? 'added' : !y ? 'removed' : D.eq(ua, ub) && x.scrap_pct === y.scrap_pct ? 'same' : 'changed' };
    });
    return { a: { id: A.id, version: A.version, outputQty: A.output_qty, status: A.status }, b: { id: B.id, version: B.version, outputQty: B.output_qty, status: B.status }, rows };
  }
  /** احتياجات الإنتاج لكمية من وصفة (مستوى واحد أو متعدد) مع التكلفة المعيارية التقديرية. */
  function requirements(ctx, id, q = {}) {
    C.need(ctx, 'mfg_boms.view');
    const b = bomRow(id);
    if (!b) fail(404, 'NOT_FOUND', 'غير موجود');
    const qty = C.dec(q.qty || b.output_qty, 'quantity', 'qty', { positive: true });
    const whId = q.warehouseId ? C.idOf(q.warehouseId, 'warehouseId') : null;
    const rows = explode(b, qty, { multi: q.multi === '1' });
    const cost = rollup(b, whId);
    return { bomId: b.id, version: b.version, qty, unitCost: cost.unitCost, estimatedTotal: C.amt(D.mul(cost.unitCost, qty)), cost,
      rows: rows.map((r) => ({ ...r, item: itemBrief(r.itemId), parent: itemBrief(r.parentItemId), stage: C.brief('mfg_stages', r.stageId) })) };
  }

  return { bomRow, linesOf, outputsOf, opsOf, create, update, approve, deactivate, copy, effective, lineQty, perUnit, explode, materialPrice, rollup, get, list, compare, requirements, itemBrief };
}

module.exports = { createBoms };
