'use strict';
const { inTransaction } = require('../../core/db');
const crypto = require('node:crypto');
const { validator } = require('../../core/validate');

/**
 * تنفيذ أوامر الإنتاج (كل حركة لها مصدر واضح ورقم وتدقيق، والعكس مرآة كاملة):
 *  - صرف الخامات ومرتجعها: مستند إذن صرف/مرتجع في محرك المخزون (source_module = manufacturing) بحساب مقابل = WIP الأمر
 *    ⇒ القيد (مدين WIP / دائن المخزون، والعكس للمرتجع) من المحرك نفسه؛ الدفعات وFEFO والحجوزات والأرقام المسلسلة بقواعده.
 *    الصرف الزائد عن المعياري (+ نسبة السماح) يتطلب صلاحية وسببًا. المرتجع بمرجع سطر الصرف وبقيمته الأصلية.
 *  - العمالة وساعات التشغيل: مدين WIP / دائن العمالة المحملة والتكاليف المحملة؛ مع التحميل غير المباشر بالمعدل المعياري للمركز.
 *  - التكاليف غير المباشرة الفعلية: مدين المصروف / دائن الحساب المقابل؛ وتوزيعها بالمعدل الفعلي على الأوامر مرة واحدة فقط.
 *  - نقل التكلفة بين المراحل: إعادة تصنيف داخل WIP الأمر (لا قيد؛ الحساب نفسه).
 */
function createExecution(services, C, BOM, O) {
  const { db, decimal: D, audit } = services;
  const { fail, field } = C;
  const inv = () => services.inventory.documents;
  const docRow = (id) => db.prepare('SELECT * FROM mfg_material_docs WHERE id = ?').get(id);
  const docLines = (id) => db.prepare('SELECT * FROM mfg_material_lines WHERE doc_id = ? ORDER BY line_no').all(id);
  const invLines = (docId) => db.prepare('SELECT * FROM inv_document_lines WHERE doc_id = ? ORDER BY line_no').all(docId);
  function docVisible(ctx, id) {
    const d = docRow(id);
    if (!d || !ctx.access.branchAllowed(d.branch_id)) fail(404, 'NOT_FOUND', 'غير موجود');
    return d;
  }
  const occ = (o) => o.cost_center_id || null;

  // ══ صرف الخامات ومرتجعها ══
  function parseLines(lines, kind) {
    if (!Array.isArray(lines) || lines.length < 1 || lines.length > 500) throw field('lines', 'INVALID');
    return lines.map((l, i) => C.atLine(i + 1, () => {
      const x = validator(l || {}).id('orderMaterialId').id('itemId').id('unitId').id('batchId').id('locationId').id('refLineId').bool('overrideFefo').done();
      x.qty = C.dec(l.qty, 'quantity', 'qty', { positive: true });
      if (l.serials != null) {
        if (!Array.isArray(l.serials) || !l.serials.every((s) => typeof s === 'string' && s.trim())) throw field('serials', 'INVALID');
        x.serials = l.serials.map((s) => s.trim());
      }
      if (kind === 'return' && x.refLineId == null) throw field('refLineId', 'REQUIRED');
      if (kind === 'issue' && x.orderMaterialId == null && x.itemId == null) throw field('itemId', 'REQUIRED');
      return x;
    }));
  }
  /** تجهيز السطور: الصنف والوحدة والكمية الأساسية؛ مرتجع: سطر صرف مرحّل لنفس الأمر بالمتبقي. */
  function prepareLines(o, kind, lines, returnOf, whId = null) {
    return lines.map((l, i) => C.atLine(i + 1, () => {
      let om = null; let ref = null; let itemId = l.itemId;
      if (kind === 'issue' && l.orderMaterialId != null) {
        om = db.prepare('SELECT * FROM mfg_order_materials WHERE id = ? AND order_id = ?').get(l.orderMaterialId, o.id);
        if (!om) throw field('orderMaterialId', 'NOT_FOR_ORDER');
        if (itemId != null && itemId !== om.item_id) throw field('itemId', 'NOT_FOR_LINE');
        itemId = om.item_id;
      }
      if (kind === 'issue' && om == null) {
        om = db.prepare('SELECT * FROM mfg_order_materials WHERE order_id = ? AND item_id = ? ORDER BY line_no LIMIT 1').get(o.id, itemId) || null;
      }
      if (kind === 'return') {
        ref = db.prepare(`SELECT l.*, d.order_id, d.status, d.kind, d.id did, d.warehouse_id FROM mfg_material_lines l JOIN mfg_material_docs d ON d.id = l.doc_id WHERE l.id = ?`).get(l.refLineId);
        if (!ref || ref.kind !== 'issue' || ref.status !== 'posted' || ref.order_id !== o.id || (returnOf && ref.did !== returnOf.id)) throw field('refLineId', 'NOT_A_POSTED_ISSUE_LINE');
        if (whId != null && ref.warehouse_id !== whId) fail(409, 'RETURN_WAREHOUSE', 'المرتجع إلى مخزن الصرف الأصلي', { line: i + 1 });
        itemId = ref.item_id; om = ref.order_material_id ? { id: ref.order_material_id } : null;
      }
      const it = C.usableItem(itemId);
      const unitId = l.unitId ?? (ref ? ref.unit_id : it.base_unit_id);
      const factor = C.factorOf(it, unitId);
      return { ...l, item: it, om, ref, unitId, factor, baseQty: C.toBase(l.qty, factor, it), batchId: l.batchId ?? (ref ? ref.batch_id : null) };
    }));
  }
  function writeLines(docId, prepared) {
    db.prepare('DELETE FROM mfg_material_lines WHERE doc_id = ?').run(docId);
    const ins = db.prepare(`INSERT INTO mfg_material_lines (doc_id, line_no, order_material_id, item_id, unit_id, qty, factor, base_qty, batch_id, location_id, serials, override_fefo, ref_line_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    prepared.forEach((l, i) => ins.run(docId, i + 1, l.om ? l.om.id : null, l.item.id, l.unitId, l.qty, l.factor, l.baseQty, l.batchId ?? null, l.locationId ?? null,
      l.serials ? JSON.stringify(l.serials) : null, l.overrideFefo ? 1 : 0, l.ref ? l.ref.id : null));
  }
  /** سطور افتراضية للصرف: المتبقي من المعياري لكل مادة (اختياري: نسبة من المتبقي). */
  function standardLines(o) {
    return O.materialsView(o).filter((m) => !m.extra && D.gt(m.remaining, '0')).map((m) => ({ orderMaterialId: m.id, qty: m.remaining }));
  }
  function createMaterialDoc(ctx, kind, body = {}) {
    C.need(ctx, kind === 'issue' ? 'mfg_issues.create' : 'mfg_issues.create');
    const v = validator(body).id('orderId', { required: true }).id('warehouseId').id('stageId').id('returnOfId').str('notes', { max: 1000, multiline: true }).done();
    return inTransaction(db, () => {
      const o = O.getRow(ctx, v.orderId);
      O.assertWorkable(o);
      let returnOf = null;
      if (kind === 'return') {
        if (v.returnOfId != null) { returnOf = docRow(v.returnOfId); if (!returnOf || returnOf.kind !== 'issue' || returnOf.status !== 'posted' || returnOf.order_id !== o.id) throw field('returnOfId', 'NOT_A_POSTED_ISSUE'); }
      }
      const whId = returnOf ? returnOf.warehouse_id : v.warehouseId ?? o.source_warehouse_id;
      const wh = C.warehouse(ctx, whId);
      if (wh.branch_id !== o.branch_id) fail(409, 'WAREHOUSE_BRANCH', 'المخزن في فرع الأمر');
      if (v.stageId != null && !C.stageRow(v.stageId)) throw field('stageId', 'NOT_FOUND');
      const raw = body.lines == null && kind === 'issue' && body.fromStandard ? standardLines(o) : body.lines;
      const lines = prepareLines(o, kind, parseLines(raw, kind), returnOf, wh.id);
      const date = C.date(body.docDate || C.today(), 'docDate');
      services.ledger.assertDraftable(ctx, o.branch_id, date);
      const id = Number(db.prepare(`INSERT INTO mfg_material_docs (kind, order_id, branch_id, warehouse_id, doc_date, stage_id, return_of_id, over_reason, override_reason, notes, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(kind, o.id, o.branch_id, wh.id, date, v.stageId ?? null, returnOf ? returnOf.id : null, C.reason(body.overReason, 'overReason', { required: false }),
        C.reason(body.overrideReason, 'overrideReason', { required: false }), v.notes ?? null, ctx.user.id).lastInsertRowid);
      writeLines(id, lines);
      audit.fromCtx(ctx, { action: kind === 'issue' ? 'manufacturing.issue_created' : 'manufacturing.return_created', source: 'manufacturing', entityType: 'mfg_material_doc', entityId: id,
        details: { order: o.number, lines: lines.length } });
      return id;
    });
  }
  function updateMaterialDoc(ctx, id, body = {}) {
    C.need(ctx, 'mfg_issues.create');
    return inTransaction(db, () => {
      const d = docVisible(ctx, id);
      if (d.status !== 'draft') fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
      const o = O.orderRow(d.order_id);
      O.assertWorkable(o);
      const date = body.docDate ? C.date(body.docDate, 'docDate') : d.doc_date;
      services.ledger.assertDraftable(ctx, o.branch_id, date);
      if (body.lines) writeLines(id, prepareLines(o, d.kind, parseLines(body.lines, d.kind), d.return_of_id ? docRow(d.return_of_id) : null, d.warehouse_id));
      const stageId = 'stageId' in body ? (body.stageId == null ? null : C.idOf(body.stageId, 'stageId')) : d.stage_id;
      db.prepare(`UPDATE mfg_material_docs SET doc_date = ?, stage_id = ?, over_reason = ?, override_reason = ?, notes = ?, updated_at = ${C.stamp} WHERE id = ?`)
        .run(date, stageId, 'overReason' in body ? C.reason(body.overReason, 'overReason', { required: false }) : d.over_reason,
          'overrideReason' in body ? C.reason(body.overrideReason, 'overrideReason', { required: false }) : d.override_reason, 'notes' in body ? C.text(body.notes, 1000) : d.notes, id);
      audit.fromCtx(ctx, { action: 'manufacturing.material_doc_updated', source: 'manufacturing', entityType: 'mfg_material_doc', entityId: id, details: { fields: Object.keys(body) } });
      return id;
    });
  }
  function cancelMaterialDoc(ctx, id) {
    C.need(ctx, 'mfg_issues.create');
    return inTransaction(db, () => {
      const d = docVisible(ctx, id);
      if (d.status !== 'draft') fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
      db.prepare(`UPDATE mfg_material_docs SET status = 'cancelled', updated_at = ${C.stamp} WHERE id = ?`).run(id);
      audit.fromCtx(ctx, { action: 'manufacturing.material_doc_cancelled', source: 'manufacturing', entityType: 'mfg_material_doc', entityId: id, details: { kind: d.kind } });
      return id;
    });
  }
  /** المرتجع من سطر صرف حتى الآن (المرتجعات المرحّلة). */
  const returnedOf = (lineId) => db.prepare(`SELECT dec_sum(l.base_qty) q FROM mfg_material_lines l JOIN mfg_material_docs d ON d.id = l.doc_id WHERE l.ref_line_id = ? AND d.kind = 'return' AND d.status = 'posted'`).get(lineId).q || '0';
  /** ترحيل الصرف/المرتجع: فحص السماح، مستند المحرك، القيمة من المحرك، حركات WIP، الرقم، حالة الأمر — في معاملة واحدة. */
  function postMaterialDoc(ctx, id, body = {}) {
    C.need(ctx, 'mfg_issues.post');
    return C.once(ctx, body.idempotencyKey, 'material.post', () => {
      const d = docVisible(ctx, id);
      if (d.status === 'posted') fail(409, 'ALREADY_POSTED', 'المستند مرحّل من قبل', { number: d.number });
      if (d.status !== 'draft') fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
      const o = O.orderRow(d.order_id);
      O.assertWorkable(o);
      C.preflight(ctx, o.branch_id, d.doc_date);
      C.assertInputDate(o, d.doc_date);   // [v1.2.1 FIX-01]
      const lines = docLines(id);
      if (!lines.length) fail(409, 'NO_LINES', 'المستند بلا سطور');
      const st = C.settings();
      const over = [];
      if (d.kind === 'issue') {
        const issued = O.issuedByMaterial(o.id);
        const byOm = new Map();
        for (const l of lines) { const k = l.order_material_id || `x${l.item_id}`; byOm.set(k, C.add(byOm.get(k), l.base_qty)); }
        for (const [k, q] of byOm) {
          if (String(k).startsWith('x')) { if (o.bom_id) over.push({ item: C.itemRow(Number(String(k).slice(1))).code, standard: '0', requested: q }); continue; }
          const om = db.prepare('SELECT * FROM mfg_order_materials WHERE id = ?').get(k);
          const x = issued.filter((r) => r.om === om.id);
          const net = C.sub(C.sumOf(x, 'iq'), C.sumOf(x, 'rq'));
          const limit = D.mul(om.std_qty, D.add('1', D.div(st.over_issue_pct, '100')));
          if (D.gt(D.add(net, q), limit)) over.push({ item: C.itemRow(om.item_id).code, standard: om.std_qty, issued: net, requested: q });
        }
        if (over.length) {
          C.need(ctx, 'mfg_issues.over_issue');
          if (!d.over_reason) fail(409, 'OVER_ISSUE', 'الصرف يتجاوز الاحتياج المعياري؛ يلزم سبب وصلاحية', { issues: over });
        }
      } else {
        const byRef = new Map();
        for (const l of lines) byRef.set(l.ref_line_id, C.add(byRef.get(l.ref_line_id), l.base_qty));
        for (const [ref, q] of byRef) {
          const r = db.prepare('SELECT l.*, d.status, d.kind FROM mfg_material_lines l JOIN mfg_material_docs d ON d.id = l.doc_id WHERE l.id = ?').get(ref);
          if (r.status !== 'posted') fail(409, 'RETURN_REFERENCE_INVALID', 'سطر الصرف الأصلي غير مرحّل أو معكوس');
          const remaining = C.sub(r.base_qty, returnedOf(ref));
          if (D.gt(q, remaining)) fail(409, 'RETURN_EXCEEDS_ISSUE', 'كمية المرتجع أكبر من المتبقي من الصرف', { item: C.itemRow(r.item_id).code, remaining, requested: q });
        }
      }
      const num = C.issueNumber(ctx, d.kind === 'issue' ? 'mfg_issue' : 'mfg_return', o.branch_id, d.doc_date, id);
      const refInv = (l) => db.prepare('SELECT inv_line_id, doc_id FROM mfg_material_lines WHERE id = ?').get(l.ref_line_id);
      const retOfInv = d.kind === 'return' ? (d.return_of_id ? docRow(d.return_of_id).inv_doc_id : null) : null;
      const invId = inv().createDraft(ctx, {
        docType: d.kind === 'issue' ? 'issue' : 'return', warehouseId: d.warehouse_id, docDate: d.doc_date, externalRef: num.number.slice(0, 60),
        reason: `${d.kind === 'issue' ? 'صرف خامات' : 'مرتجع خامات'} ${num.number} — ${o.number}`.slice(0, 500), counterAccountId: o.wip_account_id,
        ...(o.cost_center_id ? { costCenterId: o.cost_center_id } : {}), ...(d.override_reason ? { overrideReason: d.override_reason } : {}), ...(retOfInv ? { returnOfId: retOfInv } : {}),
        lines: lines.map((l) => ({ itemId: l.item_id, unitId: l.unit_id, qty: l.qty, ...(l.batch_id ? { batchId: l.batch_id } : {}), ...(l.location_id ? { locationId: l.location_id } : {}),
          ...(l.serials ? { serials: JSON.parse(l.serials) } : {}), ...(l.override_fefo ? { overrideFefo: true } : {}), ...(d.kind === 'return' ? { refLineId: refInv(l).inv_line_id } : {}) })),
      }, { sourceModule: 'manufacturing' });
      const r = inv().post(ctx, invId, {}, { internal: true });
      const il = invLines(invId);
      let total = '0';
      const sign = d.kind === 'issue' ? 1 : -1;
      lines.forEach((l, i) => {
        const x = il[i];
        db.prepare('UPDATE mfg_material_lines SET inv_line_id = ?, value = ?, batch_id = coalesce(batch_id, ?) WHERE id = ?').run(x.id, x.value, x.batch_id, l.id);
        total = C.add(total, x.value);
        const om = l.order_material_id ? db.prepare('SELECT stage_id FROM mfg_order_materials WHERE id = ?').get(l.order_material_id) : null;
        C.wipMove({ orderId: o.id, date: d.doc_date, stageId: d.stage_id ?? (om ? om.stage_id : null), element: 'material', sourceKind: d.kind, sourceId: id,
          amount: sign > 0 ? x.value : C.neg(x.value), qty: sign > 0 ? l.base_qty : C.neg(l.base_qty) });
      });
      if (sign < 0) C.assertWipNonNegative(o.id, d.doc_date);
      const period = services.fiscal.assertOpen(d.doc_date);
      db.prepare(`UPDATE mfg_material_docs SET status = 'posted', number = ?, series_id = ?, fiscal_year_id = ?, fiscal_period_id = ?, inv_doc_id = ?, total_value = ?, posted_by = ?, posted_at = ${C.stamp} WHERE id = ?`)
        .run(num.number, num.seriesId, num.fiscalYearId, period.id, invId, total, ctx.user.id, id);
      O.refreshStatus(o.id);
      audit.fromCtx(ctx, { action: d.kind === 'issue' ? 'manufacturing.issue_posted' : 'manufacturing.return_posted', source: 'manufacturing', entityType: 'mfg_material_doc', entityId: id,
        details: { number: num.number, order: o.number, inventoryDoc: r.number, glNumber: r.glNumber, value: total, ...(over.length ? { overReason: d.over_reason, over } : {}),
          ...(d.override_reason ? { overrideReason: d.override_reason } : {}) } });
      return { id, number: num.number, inventoryDoc: r.number, glNumber: r.glNumber, value: total };
    });
  }
  function reverseMaterialDoc(ctx, id, body = {}) {
    C.need(ctx, 'mfg_issues.reverse');
    const reason = C.reason(body.reason);
    return C.once(ctx, body.idempotencyKey, 'material.reverse', () => {
      const d = docVisible(ctx, id);
      if (d.status !== 'posted') fail(409, 'NOT_POSTED', 'المستند غير مرحّل');
      const o = O.orderRow(d.order_id);
      if (o.status === 'closed') fail(409, 'ORDER_CLOSED', 'أمر الإنتاج مغلق؛ أعد فتحه أولًا', { number: o.number });
      if (d.kind === 'issue') {
        const ret = db.prepare(`SELECT r.number FROM mfg_material_lines l JOIN mfg_material_docs r ON r.id = l.doc_id JOIN mfg_material_lines x ON x.id = l.ref_line_id
          WHERE x.doc_id = ? AND r.status = 'posted' LIMIT 1`).get(id);
        if (ret) fail(409, 'ISSUE_HAS_RETURNS', 'للصرف مرتجعات مرحّلة؛ اعكسها أولًا', { return: ret.number });
      }
      const date = C.reversalDate(body.date, d.doc_date);
      C.preflight(ctx, o.branch_id, date);
      const r = inv().reverse(ctx, d.inv_doc_id, { reason, date }, { internal: true });
      C.reverseWip(d.kind, id, date);
      const revInv = db.prepare('SELECT id FROM inv_documents WHERE reverses_id = ?').get(d.inv_doc_id);
      db.prepare(`UPDATE mfg_material_docs SET status = 'reversed', reversed_by = ?, reversed_at = ${C.stamp}, reversal_date = ?, reversal_reason = ?, reversal_inv_doc_id = ? WHERE id = ?`)
        .run(ctx.user.id, date, reason, revInv ? revInv.id : null, id);
      O.refreshStatus(o.id);
      audit.fromCtx(ctx, { action: d.kind === 'issue' ? 'manufacturing.issue_reversed' : 'manufacturing.return_reversed', source: 'manufacturing', entityType: 'mfg_material_doc', entityId: id,
        details: { number: d.number, order: o.number, reason, date, inventoryReversal: r.number } });
      return { id, number: d.number, reversal: r.number, glNumber: r.glNumber };
    });
  }
  function getMaterialDoc(ctx, id) {
    C.need(ctx, 'mfg_issues.view');
    const d = docVisible(ctx, id);
    const o = O.orderRow(d.order_id);
    const invDoc = d.inv_doc_id ? db.prepare('SELECT id, number, gl_number glNumber FROM inv_documents WHERE id = ?').get(d.inv_doc_id) : null;
    return {
      id: d.id, kind: d.kind, number: d.number, status: d.status, orderId: o.id, orderNumber: o.number, product: BOM.itemBrief(o.product_item_id), branchId: d.branch_id, warehouseId: d.warehouse_id,
      warehouse: C.brief('inv_warehouses', d.warehouse_id), docDate: d.doc_date, stageId: d.stage_id, stage: C.brief('mfg_stages', d.stage_id), returnOfId: d.return_of_id,
      returnOfNumber: d.return_of_id ? docRow(d.return_of_id).number : null, overReason: d.over_reason, overrideReason: d.override_reason, notes: d.notes, totalValue: d.total_value,
      inventoryDoc: invDoc, reversalReason: d.reversal_reason, reversalDate: d.reversal_date, createdBy: C.userName(d.created_by), postedBy: C.userName(d.posted_by), postedAt: d.posted_at,
      lines: docLines(id).map((l) => {
        const om = l.order_material_id ? db.prepare('SELECT std_qty FROM mfg_order_materials WHERE id = ?').get(l.order_material_id) : null;
        return { id: l.id, lineNo: l.line_no, orderMaterialId: l.order_material_id, itemId: l.item_id, item: BOM.itemBrief(l.item_id), unitId: l.unit_id,
          unitCode: db.prepare('SELECT code FROM units WHERE id = ?').get(l.unit_id).code, qty: l.qty, baseQty: l.base_qty, batchId: l.batch_id,
          batchNo: l.batch_id ? (db.prepare('SELECT batch_no FROM inv_batches WHERE id = ?').get(l.batch_id) || {}).batch_no : null, value: l.value, refLineId: l.ref_line_id,
          stdQty: om ? om.std_qty : null, returned: d.kind === 'issue' && d.status === 'posted' ? returnedOf(l.id) : null };
      }),
      history: C.history('mfg_material_doc', id),
    };
  }
  function listMaterialDocs(ctx, q = {}) {
    C.need(ctx, 'mfg_issues.view');
    const bf = ctx.access.sqlFilter('d.branch_id', q.branchId);
    const w = [bf.sql]; const p = [...bf.params];
    if (q.kind) { w.push('d.kind = ?'); p.push(q.kind === 'return' ? 'return' : 'issue'); }
    if (q.status) { w.push('d.status = ?'); p.push(String(q.status)); }
    if (q.orderId) { w.push('d.order_id = ?'); p.push(C.idOf(q.orderId, 'orderId')); }
    if (q.from) { w.push('d.doc_date >= ?'); p.push(C.date(q.from, 'from')); }
    if (q.to) { w.push('d.doc_date <= ?'); p.push(C.date(q.to, 'to')); }
    const limit = Math.min(Number.parseInt(q.limit, 10) || 100, 2000);
    return { items: db.prepare(`SELECT d.*, o.number order_number, w.code wh_code FROM mfg_material_docs d JOIN mfg_orders o ON o.id = d.order_id JOIN inv_warehouses w ON w.id = d.warehouse_id
      WHERE ${w.join(' AND ')} ORDER BY d.id DESC LIMIT ?`).all(...p, limit).map((d) => ({ id: d.id, kind: d.kind, number: d.number, status: d.status, orderId: d.order_id, orderNumber: d.order_number,
      warehouseCode: d.wh_code, docDate: d.doc_date, totalValue: d.total_value })) };
  }

  // ══ العمالة وساعات التشغيل ══
  /** التحميل غير المباشر بالمعدل المعياري حسب أساس المركز (ساعات العمل/الآلات أو نسبة من تكلفة العمالة). */
  function overheadFor(basis, rate, { laborHours, machineHours, laborCost }) {
    if (basis === 'labor_hours') return C.amt(D.mul(laborHours, rate));
    if (basis === 'machine_hours') return C.amt(D.mul(machineHours, rate));
    if (basis === 'labor_cost_pct') return C.amt(D.div(D.mul(laborCost, rate), '100'));
    return '0';
  }
  function createTime(ctx, body = {}) {
    C.need(ctx, 'mfg_labor.create');
    const v = validator(body).id('orderId', { required: true }).id('operationId').id('stageId').id('workCenterId').str('notes', { max: 1000, multiline: true }).done();
    const laborHours = body.laborHours == null || body.laborHours === '' ? '0' : C.dec(body.laborHours, 'quantity', 'laborHours');
    const machineHours = body.machineHours == null || body.machineHours === '' ? '0' : C.dec(body.machineHours, 'quantity', 'machineHours');
    if (D.isZero(laborHours) && D.isZero(machineHours)) throw field('laborHours', 'REQUIRED');
    return C.once(ctx, body.idempotencyKey, 'time.create', () => {
      const o = O.getRow(ctx, v.orderId);
      O.assertWorkable(o);
      const date = C.date(body.entryDate || C.today(), 'entryDate');
      C.preflight(ctx, o.branch_id, date);
      C.assertInputDate(o, date);   // [v1.2.1 FIX-01]
      let op = null;
      if (v.operationId != null) { op = db.prepare('SELECT * FROM mfg_order_operations WHERE id = ? AND order_id = ?').get(v.operationId, o.id); if (!op) throw field('operationId', 'NOT_FOR_ORDER'); }
      else if (v.stageId != null) op = db.prepare('SELECT * FROM mfg_order_operations WHERE order_id = ? AND stage_id = ? ORDER BY seq LIMIT 1').get(o.id, v.stageId) || null;
      const stageId = op ? op.stage_id : v.stageId ?? null;
      const wcId = op ? op.work_center_id : v.workCenterId ?? (stageId ? C.stageRow(stageId).work_center_id : null);
      if (wcId == null) throw field('workCenterId', 'REQUIRED');
      const wc = C.wcRow(wcId);
      if (!wc) throw field('workCenterId', 'NOT_FOUND');
      // المعدل: المعياري (لقطة الأمر أو المركز) ما لم يُدخل معدل فعلي مختلف — والاختلاف يتطلب سببًا (يظهر في انحراف المعدل)
      const stdLabor = op ? op.labor_rate : wc.labor_rate; const stdMachine = op ? op.machine_rate : wc.machine_rate;
      const laborRate = body.laborRate != null && body.laborRate !== '' ? C.dec(body.laborRate, 'unit_cost', 'laborRate') : stdLabor;
      const machineRate = body.machineRate != null && body.machineRate !== '' ? C.dec(body.machineRate, 'unit_cost', 'machineRate') : stdMachine;
      const rateReason = C.reason(body.rateReason, 'rateReason', { required: false });
      if ((!D.eq(laborRate, stdLabor) || !D.eq(machineRate, stdMachine)) && !rateReason) fail(409, 'RATE_REASON_REQUIRED', 'المعدل يختلف عن المعياري؛ السبب إلزامي', { standard: stdLabor, entered: laborRate });
      const laborCost = C.amt(D.mul(laborHours, laborRate)); const machineCost = C.amt(D.mul(machineHours, machineRate));
      const basis = op ? op.overhead_basis : wc.overhead_basis; const ohRate = op ? op.overhead_rate : wc.overhead_rate;
      const oh = overheadFor(basis, ohRate, { laborHours, machineHours, laborCost });
      const wipTotal = C.add(C.add(laborCost, machineCost), oh);
      if (D.isZero(wipTotal)) fail(409, 'ZERO_COST', 'لا تكلفة للتسجيل (المعدلات صفر)');
      const lines = [C.line('wip', o.wip_account_id, 'debit', wipTotal, occ(o))];
      const wcc = wc.cost_center_id || occ(o);
      if (!D.isZero(laborCost)) lines.push(C.line('labor', C.settingAcc('labor_applied_account_id', 'labor_applied'), 'credit', laborCost, wcc));
      if (!D.isZero(machineCost)) lines.push(C.line('machine', C.settingAcc('overhead_applied_account_id', 'overhead_applied'), 'credit', machineCost, wcc));
      if (!D.isZero(oh)) lines.push(C.line('overhead', C.settingAcc('overhead_applied_account_id', 'overhead_applied'), 'credit', oh, wcc));
      const id = Number(db.prepare(`INSERT INTO mfg_time_entries (number, order_id, operation_id, branch_id, stage_id, work_center_id, cost_center_id, entry_date, labor_hours, labor_rate, labor_cost,
        machine_hours, machine_rate, machine_cost, overhead_basis, overhead_rate, overhead_amount, rate_reason, notes, created_by) VALUES ('PENDING-' || ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(crypto.randomUUID(), o.id, op ? op.id : null, o.branch_id, stageId, wc.id, wcc, date, laborHours, laborRate, laborCost, machineHours, machineRate, machineCost, basis, ohRate, oh,
          rateReason, v.notes ?? null, ctx.user.id).lastInsertRowid);
      const num = C.issueNumber(ctx, 'mfg_time', o.branch_id, date, id);
      const j = C.J.postJournal(ctx, { sourceKind: 'time', sourceId: id, branchId: o.branch_id, date, description: `عمالة وتشغيل ${num.number} — ${o.number}`, lines });
      db.prepare('UPDATE mfg_time_entries SET number = ?, series_id = ?, journal_id = ? WHERE id = ?').run(num.number, num.seriesId, j.journalId, id);
      C.wipMove({ orderId: o.id, date, stageId, element: 'labor', sourceKind: 'time', sourceId: id, amount: laborCost });
      C.wipMove({ orderId: o.id, date, stageId, element: 'machine', sourceKind: 'time', sourceId: id, amount: machineCost });
      C.wipMove({ orderId: o.id, date, stageId, element: 'overhead', sourceKind: 'time', sourceId: id, amount: oh });
      O.refreshStatus(o.id);
      audit.fromCtx(ctx, { action: 'manufacturing.time_posted', source: 'manufacturing', entityType: 'mfg_time_entry', entityId: id, details: { number: num.number, order: o.number, laborHours, machineHours,
        laborCost, machineCost, overhead: oh, glNumber: j.glNumber, ...(rateReason ? { rateReason } : {}) } });
      return { id, number: num.number, glNumber: j.glNumber, laborCost, machineCost, overhead: oh };
    });
  }
  function reverseTime(ctx, id, body = {}) {
    C.need(ctx, 'mfg_labor.reverse');
    const reason = C.reason(body.reason);
    return C.once(ctx, body.idempotencyKey, 'time.reverse', () => {
      const t = db.prepare('SELECT * FROM mfg_time_entries WHERE id = ?').get(id);
      if (!t || !ctx.access.branchAllowed(t.branch_id)) fail(404, 'NOT_FOUND', 'غير موجود');
      if (t.status !== 'posted') fail(409, 'NOT_POSTED', 'المستند غير مرحّل');
      const o = O.orderRow(t.order_id);
      if (o.status === 'closed') fail(409, 'ORDER_CLOSED', 'أمر الإنتاج مغلق؛ أعد فتحه أولًا', { number: o.number });
      const date = C.reversalDate(body.date, t.entry_date);
      C.preflight(ctx, t.branch_id, date);
      const j = C.J.reverseJournal(ctx, t.journal_id, { date, description: `عكس ${t.number}` });
      C.reverseWip('time', id, date);
      db.prepare(`UPDATE mfg_time_entries SET status = 'reversed', reversal_journal_id = ?, reversed_by = ?, reversed_at = ${C.stamp}, reversal_date = ?, reversal_reason = ? WHERE id = ?`)
        .run(j ? j.journalId : null, ctx.user.id, date, reason, id);
      O.refreshStatus(o.id);
      audit.fromCtx(ctx, { action: 'manufacturing.time_reversed', source: 'manufacturing', entityType: 'mfg_time_entry', entityId: id, details: { number: t.number, reason, date, glNumber: j ? j.glNumber : null } });
      return { id, number: t.number, glNumber: j ? j.glNumber : null };
    });
  }
  function listTime(ctx, q = {}) {
    C.need(ctx, 'mfg_labor.view');
    const bf = ctx.access.sqlFilter('t.branch_id', q.branchId);
    const w = [bf.sql]; const p = [...bf.params];
    if (q.orderId) { w.push('t.order_id = ?'); p.push(C.idOf(q.orderId, 'orderId')); }
    if (q.workCenterId) { w.push('t.work_center_id = ?'); p.push(C.idOf(q.workCenterId, 'workCenterId')); }
    if (q.from) { w.push('t.entry_date >= ?'); p.push(C.date(q.from, 'from')); }
    if (q.to) { w.push('t.entry_date <= ?'); p.push(C.date(q.to, 'to')); }
    const limit = Math.min(Number.parseInt(q.limit, 10) || 100, 2000);
    return { items: db.prepare(`SELECT t.*, o.number order_number, w.code wc_code, s.code stage_code, j.gl_number FROM mfg_time_entries t JOIN mfg_orders o ON o.id = t.order_id JOIN mfg_work_centers w ON w.id = t.work_center_id
      LEFT JOIN mfg_stages s ON s.id = t.stage_id LEFT JOIN mfg_journals j ON j.id = t.journal_id WHERE ${w.join(' AND ')} ORDER BY t.id DESC LIMIT ?`).all(...p, limit)
      .map((t) => ({ id: t.id, number: t.number, status: t.status, orderId: t.order_id, orderNumber: t.order_number, stageCode: t.stage_code, workCenterCode: t.wc_code, date: t.entry_date,
        laborHours: t.labor_hours, laborRate: t.labor_rate, laborCost: t.labor_cost, machineHours: t.machine_hours, machineRate: t.machine_rate, machineCost: t.machine_cost,
        overheadBasis: t.overhead_basis, overhead: t.overhead_amount, glNumber: t.gl_number, journalId: t.journal_id, notes: t.notes, rateReason: t.rate_reason })) };
  }

  // ══ التكاليف غير المباشرة الفعلية ══
  const CATEGORIES = ['electricity', 'water', 'fuel', 'rent', 'supplies', 'other'];
  function createOverhead(ctx, body = {}) {
    C.need(ctx, 'mfg_overhead.create');
    const v = validator(body).id('branchId', { required: true }).id('workCenterId').id('costCenterId').oneOf('category', CATEGORIES, { required: true }).id('expenseAccountId').id('counterAccountId')
      .str('description', { max: 300 }).done();
    const amount = C.dec(body.amount, 'amount', 'amount', { positive: true });
    if (!D.eq(C.amt(amount), amount)) throw field('amount', 'TOO_PRECISE');
    return C.once(ctx, body.idempotencyKey, 'overhead.create', () => {
      C.branchOk(ctx, v.branchId);
      const date = C.date(body.entryDate || C.today(), 'entryDate');
      C.preflight(ctx, v.branchId, date);
      let wc = null;
      if (v.workCenterId != null) { wc = C.wcRow(v.workCenterId); if (!wc) throw field('workCenterId', 'NOT_FOUND'); if (wc.branch_id !== v.branchId) fail(409, 'WORK_CENTER_BRANCH', 'مركز الإنتاج في فرع آخر'); }
      if (v.costCenterId != null) services.costCenters.assertUsable(v.costCenterId, ctx);
      const exp = v.expenseAccountId ?? C.settingAcc('overhead_expense_account_id', 'overhead_expense');
      const ctr = v.counterAccountId ?? C.settingAcc('overhead_counter_account_id', 'overhead_counter');
      C.checkAccount(exp, 'overhead_expense', 'expenseAccountId'); C.checkAccount(ctr, 'overhead_counter', 'counterAccountId');
      const cc = v.costCenterId ?? (wc ? wc.cost_center_id : null);
      const id = Number(db.prepare(`INSERT INTO mfg_overhead_actuals (number, branch_id, work_center_id, cost_center_id, entry_date, category, amount, expense_account_id, counter_account_id, description, created_by)
        VALUES ('PENDING-' || ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(crypto.randomUUID(), v.branchId, wc ? wc.id : null, cc, date, v.category, amount, exp, ctr, v.description ?? null, ctx.user.id).lastInsertRowid);
      const num = C.issueNumber(ctx, 'mfg_overhead', v.branchId, date, id);
      const j = C.J.postJournal(ctx, { sourceKind: 'overhead_actual', sourceId: id, branchId: v.branchId, date, description: `تكاليف صناعية ${num.number}${v.description ? ' — ' + v.description : ''}`,
        lines: [C.line('overhead_expense', exp, 'debit', amount, cc), C.line('counter', ctr, 'credit', amount, cc)] });
      db.prepare('UPDATE mfg_overhead_actuals SET number = ?, series_id = ?, journal_id = ? WHERE id = ?').run(num.number, num.seriesId, j.journalId, id);
      audit.fromCtx(ctx, { action: 'manufacturing.overhead_posted', source: 'manufacturing', entityType: 'mfg_overhead_actual', entityId: id, details: { number: num.number, category: v.category, amount, glNumber: j.glNumber } });
      return { id, number: num.number, glNumber: j.glNumber, amount };
    });
  }
  function reverseOverhead(ctx, id, body = {}) {
    C.need(ctx, 'mfg_overhead.reverse');
    const reason = C.reason(body.reason);
    return C.once(ctx, body.idempotencyKey, 'overhead.reverse', () => {
      const x = db.prepare('SELECT * FROM mfg_overhead_actuals WHERE id = ?').get(id);
      if (!x || !ctx.access.branchAllowed(x.branch_id)) fail(404, 'NOT_FOUND', 'غير موجود');
      if (x.status !== 'posted') fail(409, 'NOT_POSTED', 'المستند غير مرحّل');
      if (x.allocation_id) fail(409, 'OVERHEAD_ALLOCATED', 'المصروف محمّل على أوامر؛ اعكس دفعة التوزيع أولًا', { allocation: db.prepare('SELECT number FROM mfg_allocations WHERE id = ?').get(x.allocation_id).number });
      const date = C.reversalDate(body.date, x.entry_date);
      C.preflight(ctx, x.branch_id, date);
      const j = C.J.reverseJournal(ctx, x.journal_id, { date, description: `عكس ${x.number}` });
      db.prepare(`UPDATE mfg_overhead_actuals SET status = 'reversed', reversal_journal_id = ?, reversed_by = ?, reversed_at = ${C.stamp}, reversal_date = ?, reversal_reason = ? WHERE id = ?`).run(j.journalId, ctx.user.id, date, reason, id);
      audit.fromCtx(ctx, { action: 'manufacturing.overhead_reversed', source: 'manufacturing', entityType: 'mfg_overhead_actual', entityId: id, details: { number: x.number, reason, date } });
      return { id, number: x.number, glNumber: j.glNumber };
    });
  }
  function listOverhead(ctx, q = {}) {
    C.need(ctx, 'mfg_overhead.view');
    const bf = ctx.access.sqlFilter('x.branch_id', q.branchId);
    const w = [bf.sql]; const p = [...bf.params];
    if (q.workCenterId) { w.push('x.work_center_id = ?'); p.push(C.idOf(q.workCenterId, 'workCenterId')); }
    if (q.unallocated === '1') w.push("x.allocation_id IS NULL AND x.status = 'posted'");
    if (q.from) { w.push('x.entry_date >= ?'); p.push(C.date(q.from, 'from')); }
    if (q.to) { w.push('x.entry_date <= ?'); p.push(C.date(q.to, 'to')); }
    return { items: db.prepare(`SELECT x.*, w.code wc_code, a.number alloc_number, j.gl_number FROM mfg_overhead_actuals x LEFT JOIN mfg_work_centers w ON w.id = x.work_center_id
      LEFT JOIN mfg_allocations a ON a.id = x.allocation_id LEFT JOIN mfg_journals j ON j.id = x.journal_id WHERE ${w.join(' AND ')} ORDER BY x.id DESC LIMIT 2000`).all(...p)
      .map((x) => ({ id: x.id, number: x.number, status: x.status, date: x.entry_date, category: x.category, amount: x.amount, workCenterCode: x.wc_code, costCenter: C.brief('cost_centers', x.cost_center_id),
        expenseAccount: C.accBrief(x.expense_account_id), counterAccount: C.accBrief(x.counter_account_id), description: x.description, allocationNumber: x.alloc_number, glNumber: x.gl_number, journalId: x.journal_id })) };
  }

  // ══ التوزيع بالمعدل الفعلي ══
  const ALLOC_BASES = ['labor_hours', 'machine_hours', 'labor_cost', 'output_qty'];
  /** أساس التوزيع لكل (أمر، مرحلة) في الفترة لمركز الإنتاج من الحركات المرحّلة الفعلية. */
  function allocationBasis(wc, basis, from, to) {
    if (basis === 'output_qty') {
      return db.prepare(`SELECT r.order_id, (SELECT stage_id FROM mfg_order_operations WHERE order_id = r.order_id AND work_center_id = ? ORDER BY seq LIMIT 1) stage_id, dec_sum(l.qty) q
        FROM mfg_receipt_lines l JOIN mfg_receipts r ON r.id = l.receipt_id WHERE r.status = 'posted' AND l.kind = 'main' AND l.quality IN ('good', 'inspection') AND r.receipt_date BETWEEN ? AND ?
          AND EXISTS (SELECT 1 FROM mfg_order_operations op WHERE op.order_id = r.order_id AND op.work_center_id = ?) GROUP BY r.order_id`).all(wc.id, from, to, wc.id);
    }
    const col = { labor_hours: 'labor_hours', machine_hours: 'machine_hours', labor_cost: 'labor_cost' }[basis];
    return db.prepare(`SELECT order_id, stage_id, dec_sum(${col}) q FROM mfg_time_entries WHERE status = 'posted' AND work_center_id = ? AND entry_date BETWEEN ? AND ? GROUP BY order_id, stage_id`).all(wc.id, from, to);
  }
  function previewAllocation(ctx, body = {}) {
    C.need(ctx, 'mfg_overhead.view');
    const v = validator(body).id('workCenterId', { required: true }).oneOf('basis', ALLOC_BASES, { required: true }).done();
    const from = C.date(body.periodFrom, 'periodFrom'); const to = C.date(body.periodTo, 'periodTo');
    if (to < from) throw field('periodTo', 'BEFORE_START');
    const wc = C.wcRow(v.workCenterId);
    if (!wc) throw field('workCenterId', 'NOT_FOUND');
    ctx.access.assertBranch(wc.branch_id);
    if (wc.overhead_basis !== 'none') fail(409, 'OVERHEAD_STANDARD_CENTER', 'المركز يحمّل بالمعدل المعياري؛ التوزيع الفعلي لمراكز «بدون معدل» فقط (منع التحميل المزدوج)', { workCenter: wc.code });
    const actuals = db.prepare("SELECT * FROM mfg_overhead_actuals WHERE work_center_id = ? AND status = 'posted' AND allocation_id IS NULL AND entry_date BETWEEN ? AND ? ORDER BY id").all(wc.id, from, to);
    const total = C.sumOf(actuals, 'amount');
    const rows = allocationBasis(wc, v.basis, from, to).filter((r) => D.gt(r.q || '0', '0')).map((r) => ({ ...r, o: O.orderRow(r.order_id) }));
    const blocked = rows.filter((r) => !O.OPEN.includes(r.o.status));
    const usable = rows.filter((r) => O.OPEN.includes(r.o.status));
    const totalBasis = C.sumOf(usable, 'q');
    const amounts = D.isZero(total) || D.isZero(totalBasis) ? usable.map(() => '0') : D.allocate(total, usable.map((r) => r.q), 'amount', C.base().code);
    return { wc, basis: v.basis, from, to, actuals, total, totalBasis, rate: D.isZero(totalBasis) ? '0' : D.commit(D.div(total, totalBasis), 'unit_cost'),
      lines: usable.map((r, i) => ({ orderId: r.order_id, orderNumber: r.o.number, stageId: r.stage_id, basisQty: D.canonical(r.q), amount: amounts[i] })),
      skipped: blocked.map((r) => ({ orderId: r.order_id, orderNumber: r.o.number, status: r.o.status, basisQty: D.canonical(r.q) })) };
  }
  function createAllocation(ctx, body = {}) {
    C.need(ctx, 'mfg_overhead.allocate');
    return C.once(ctx, body.idempotencyKey, 'allocation.create', () => {
      const pv = previewAllocation(ctx, body);
      if (!pv.actuals.length || D.isZero(pv.total)) fail(409, 'NOTHING_TO_ALLOCATE', 'لا تكاليف فعلية غير محمّلة للمركز في الفترة');
      if (D.isZero(pv.totalBasis)) fail(409, 'NO_ALLOCATION_BASIS', 'لا أساس توزيع (ساعات/تكلفة/إنتاج) على أوامر مفتوحة في الفترة');
      const date = C.date(body.entryDate || C.today(), 'entryDate');
      C.preflight(ctx, pv.wc.branch_id, date);
      const id = Number(db.prepare(`INSERT INTO mfg_allocations (number, branch_id, work_center_id, basis, period_from, period_to, entry_date, total_amount, total_basis, rate, notes, created_by)
        VALUES ('PENDING-' || ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(crypto.randomUUID(), pv.wc.branch_id, pv.wc.id, pv.basis, pv.from, pv.to, date, pv.total, pv.totalBasis, pv.rate,
        C.text(body.notes, 1000), ctx.user.id).lastInsertRowid);
      const num = C.issueNumber(ctx, 'mfg_allocation', pv.wc.branch_id, date, id);
      const lines = [];
      for (const l of pv.lines) {
        if (D.isZero(l.amount)) continue;
        const o = O.orderRow(l.orderId);
        C.assertInputDate(o, date);   // [v1.2.1 FIX-01]
        db.prepare('INSERT INTO mfg_allocation_lines (allocation_id, order_id, stage_id, basis_qty, amount) VALUES (?, ?, ?, ?, ?)').run(id, o.id, l.stageId ?? null, l.basisQty, l.amount);
        lines.push(C.line('wip', o.wip_account_id, 'debit', l.amount, occ(o)));
        C.wipMove({ orderId: o.id, date, stageId: l.stageId, element: 'overhead', sourceKind: 'allocation', sourceId: id, amount: l.amount });
      }
      lines.push(C.line('overhead', C.settingAcc('overhead_applied_account_id', 'overhead_applied'), 'credit', pv.total, pv.wc.cost_center_id));
      const j = C.J.postJournal(ctx, { sourceKind: 'allocation', sourceId: id, branchId: pv.wc.branch_id, date, description: `توزيع تكاليف صناعية ${num.number} — ${pv.wc.code}`, lines });
      for (const a of pv.actuals) db.prepare('UPDATE mfg_overhead_actuals SET allocation_id = ? WHERE id = ? AND allocation_id IS NULL').run(id, a.id);
      db.prepare('UPDATE mfg_allocations SET number = ?, series_id = ?, journal_id = ? WHERE id = ?').run(num.number, num.seriesId, j.journalId, id);
      for (const l of pv.lines) O.refreshStatus(l.orderId);
      audit.fromCtx(ctx, { action: 'manufacturing.allocation_posted', source: 'manufacturing', entityType: 'mfg_allocation', entityId: id, details: { number: num.number, workCenter: pv.wc.code, basis: pv.basis,
        from: pv.from, to: pv.to, total: pv.total, rate: pv.rate, orders: pv.lines.length, actuals: pv.actuals.map((a) => a.number), glNumber: j.glNumber } });
      return { id, number: num.number, glNumber: j.glNumber, total: pv.total, rate: pv.rate };
    });
  }
  function reverseAllocation(ctx, id, body = {}) {
    C.need(ctx, 'mfg_overhead.reverse');
    const reason = C.reason(body.reason);
    return C.once(ctx, body.idempotencyKey, 'allocation.reverse', () => {
      const a = db.prepare('SELECT * FROM mfg_allocations WHERE id = ?').get(id);
      if (!a || !ctx.access.branchAllowed(a.branch_id)) fail(404, 'NOT_FOUND', 'غير موجود');
      if (a.status !== 'posted') fail(409, 'NOT_POSTED', 'المستند غير مرحّل');
      const closed = db.prepare("SELECT o.number FROM mfg_allocation_lines l JOIN mfg_orders o ON o.id = l.order_id WHERE l.allocation_id = ? AND o.status = 'closed' LIMIT 1").get(id);
      if (closed) fail(409, 'ORDER_CLOSED', 'أمر الإنتاج مغلق؛ أعد فتحه أولًا', { number: closed.number });
      const date = C.reversalDate(body.date, a.entry_date);
      C.preflight(ctx, a.branch_id, date);
      const j = C.J.reverseJournal(ctx, a.journal_id, { date, description: `عكس ${a.number}` });
      C.reverseWip('allocation', id, date);
      db.prepare('UPDATE mfg_overhead_actuals SET allocation_id = NULL WHERE allocation_id = ?').run(id);
      db.prepare(`UPDATE mfg_allocations SET status = 'reversed', reversal_journal_id = ?, reversed_by = ?, reversed_at = ${C.stamp}, reversal_date = ?, reversal_reason = ? WHERE id = ?`).run(j.journalId, ctx.user.id, date, reason, id);
      for (const l of db.prepare('SELECT DISTINCT order_id FROM mfg_allocation_lines WHERE allocation_id = ?').all(id)) O.refreshStatus(l.order_id);
      audit.fromCtx(ctx, { action: 'manufacturing.allocation_reversed', source: 'manufacturing', entityType: 'mfg_allocation', entityId: id, details: { number: a.number, reason, date } });
      return { id, number: a.number, glNumber: j.glNumber };
    });
  }
  function listAllocations(ctx, q = {}) {
    C.need(ctx, 'mfg_overhead.view');
    const bf = ctx.access.sqlFilter('a.branch_id', q.branchId);
    return { items: db.prepare(`SELECT a.*, w.code wc_code, j.gl_number FROM mfg_allocations a JOIN mfg_work_centers w ON w.id = a.work_center_id LEFT JOIN mfg_journals j ON j.id = a.journal_id
      WHERE ${bf.sql} ORDER BY a.id DESC LIMIT 1000`).all(...bf.params).map((a) => ({ id: a.id, number: a.number, status: a.status, workCenterCode: a.wc_code, basis: a.basis, periodFrom: a.period_from,
      periodTo: a.period_to, date: a.entry_date, total: a.total_amount, totalBasis: a.total_basis, rate: a.rate, glNumber: a.gl_number, journalId: a.journal_id,
      lines: db.prepare('SELECT l.*, o.number FROM mfg_allocation_lines l JOIN mfg_orders o ON o.id = l.order_id WHERE l.allocation_id = ?').all(a.id)
        .map((l) => ({ orderId: l.order_id, orderNumber: l.number, stage: C.brief('mfg_stages', l.stage_id), basisQty: l.basis_qty, amount: l.amount })) })) };
  }

  // ══ نقل التكلفة بين المراحل ══
  function createTransfer(ctx, body = {}) {
    C.need(ctx, 'mfg_receipts.create');
    const v = validator(body).id('orderId', { required: true }).id('fromStageId', { required: true }).id('toStageId', { required: true }).bool('isFinal').str('notes', { max: 1000, multiline: true }).done();
    const qty = C.dec(body.qty, 'quantity', 'qty', { positive: true });
    if (v.fromStageId === v.toStageId) throw field('toStageId', 'SAME_STAGE');
    return C.once(ctx, body.idempotencyKey, 'transfer.create', () => {
      const o = O.getRow(ctx, v.orderId);
      O.assertWorkable(o);
      for (const s of [v.fromStageId, v.toStageId]) if (!C.stageRow(s)) throw field('stageId', 'NOT_FOUND');
      const date = C.date(body.transferDate || C.today(), 'transferDate');
      C.preflight(ctx, o.branch_id, date);
      const bal = C.wipBalance(o.id, { stageId: v.fromStageId });
      const done = db.prepare("SELECT dec_sum(qty) q FROM mfg_stage_transfers WHERE order_id = ? AND from_stage_id = ? AND status = 'posted'").get(o.id, v.fromStageId).q || '0';
      const left = C.sub(o.qty_planned, done);
      const final = v.isFinal || !D.lt(qty, left);
      const amount = !D.gt(bal, '0') ? '0' : final ? bal : C.amt(D.div(D.mul(bal, qty), left));
      const id = Number(db.prepare(`INSERT INTO mfg_stage_transfers (number, order_id, branch_id, transfer_date, from_stage_id, to_stage_id, qty, amount, is_final, notes, created_by)
        VALUES ('PENDING-' || ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(crypto.randomUUID(), o.id, o.branch_id, date, v.fromStageId, v.toStageId, qty, D.canonical(amount), final ? 1 : 0, v.notes ?? null, ctx.user.id).lastInsertRowid);
      const num = C.issueNumber(ctx, 'mfg_transfer', o.branch_id, date, id);
      db.prepare('UPDATE mfg_stage_transfers SET number = ?, series_id = ? WHERE id = ?').run(num.number, num.seriesId, id);
      C.wipMove({ orderId: o.id, date, stageId: v.fromStageId, element: 'transfer', sourceKind: 'transfer', sourceId: id, amount: C.neg(amount), qty: C.neg(qty) });
      C.wipMove({ orderId: o.id, date, stageId: v.toStageId, element: 'transfer', sourceKind: 'transfer', sourceId: id, amount, qty });
      O.refreshStatus(o.id);
      audit.fromCtx(ctx, { action: 'manufacturing.transfer_posted', source: 'manufacturing', entityType: 'mfg_stage_transfer', entityId: id, details: { number: num.number, order: o.number, qty, amount } });
      return { id, number: num.number, amount: D.canonical(amount) };
    });
  }
  function reverseTransfer(ctx, id, body = {}) {
    C.need(ctx, 'mfg_receipts.reverse');
    const reason = C.reason(body.reason);
    return C.once(ctx, body.idempotencyKey, 'transfer.reverse', () => {
      const t = db.prepare('SELECT * FROM mfg_stage_transfers WHERE id = ?').get(id);
      if (!t || !ctx.access.branchAllowed(t.branch_id)) fail(404, 'NOT_FOUND', 'غير موجود');
      if (t.status !== 'posted') fail(409, 'NOT_POSTED', 'المستند غير مرحّل');
      const o = O.orderRow(t.order_id);
      if (o.status === 'closed') fail(409, 'ORDER_CLOSED', 'أمر الإنتاج مغلق؛ أعد فتحه أولًا', { number: o.number });
      const date = C.reversalDate(body.date, t.transfer_date);
      C.preflight(ctx, t.branch_id, date);
      C.reverseWip('transfer', id, date);
      db.prepare(`UPDATE mfg_stage_transfers SET status = 'reversed', reversed_by = ?, reversed_at = ${C.stamp}, reversal_date = ?, reversal_reason = ? WHERE id = ?`).run(ctx.user.id, date, reason, id);
      O.refreshStatus(o.id);
      audit.fromCtx(ctx, { action: 'manufacturing.transfer_reversed', source: 'manufacturing', entityType: 'mfg_stage_transfer', entityId: id, details: { number: t.number, reason, date } });
      return { id, number: t.number };
    });
  }

  return { createMaterialDoc, updateMaterialDoc, cancelMaterialDoc, postMaterialDoc, reverseMaterialDoc, getMaterialDoc, listMaterialDocs, returnedOf,
    createTime, reverseTime, listTime, overheadFor, createOverhead, reverseOverhead, listOverhead, previewAllocation, createAllocation, reverseAllocation, listAllocations,
    createTransfer, reverseTransfer, CATEGORIES, ALLOC_BASES };
}

module.exports = { createExecution };
