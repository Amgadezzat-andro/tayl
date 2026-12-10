'use strict';
const { inTransaction } = require('../../core/db');
const { validator } = require('../../core/validate');

/**
 * أوامر الإنتاج وتخطيط احتياجات المواد:
 *  - المسودة تُعدَّل بحرية؛ الاعتماد يأخذ لقطة الوصفة السارية (المواد والعمليات والنواتج) والتكلفة المعيارية بالأسعار وقتها،
 *    ويثبّت حساب WIP — فلا تتغير التكلفة التاريخية بتعديل الوصفة أو المعدلات لاحقًا (trigger يجمّد اللقطة).
 *  - الحالة التنفيذية تُشتق من الحركات المرحّلة: قيد الإنتاج (صرف/عمالة/تحميل)، إنتاج جزئي، مكتمل (استلام نهائي أو الكمية كاملة).
 *  - الإلغاء: بلا حركات ⇒ ملغي؛ بحركات معكوسة كلها ورصيد WIP صفر ⇒ معكوس؛ وإلا مرفوض (اعكس التابع أولًا).
 *  - MRP للتخطيط فقط: لا ينشئ أوامر شراء ولا يعدل المخزون.
 */
const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const OPEN = ['approved', 'planned', 'in_progress', 'partial', 'completed'];
const ACTIVE = ['approved', 'planned', 'in_progress', 'partial'];

function createOrders(services, C, BOM) {
  const { db, decimal: D, audit } = services;
  const { fail, field } = C;
  const orderRow = (id) => db.prepare('SELECT * FROM mfg_orders WHERE id = ?').get(id);
  const visible = (ctx, o) => !!o && ctx.access.branchAllowed(o.branch_id);
  function getRow(ctx, id) {
    const o = orderRow(id);
    if (!visible(ctx, o)) fail(404, 'NOT_FOUND', 'غير موجود');
    return o;
  }
  const materialsOf = (id) => db.prepare('SELECT * FROM mfg_order_materials WHERE order_id = ? ORDER BY line_no').all(id);
  const operationsOf = (id) => db.prepare('SELECT * FROM mfg_order_operations WHERE order_id = ? ORDER BY seq').all(id);
  const outputsOf = (id) => db.prepare('SELECT * FROM mfg_order_outputs WHERE order_id = ? ORDER BY line_no').all(id);

  // ── الإدخال ──
  function parse(body, { partial }) {
    const b = body || {};
    const d = validator(b, { partial }).id('branchId', { required: !partial }).id('productItemId', { required: !partial }).id('bomId').id('sourceWarehouseId', { required: !partial })
      .id('outputWarehouseId', { required: !partial }).id('costCenterId').oneOf('priority', PRIORITIES).str('notes', { max: 1000, multiline: true }).done();
    if (!partial || 'qtyRequired' in b) d.qtyRequired = C.dec(b.qtyRequired, 'quantity', 'qtyRequired', { positive: true });
    if ('qtyPlanned' in b && b.qtyPlanned != null && b.qtyPlanned !== '') d.qtyPlanned = C.dec(b.qtyPlanned, 'quantity', 'qtyPlanned', { positive: true });
    if (!partial || 'orderDate' in b) d.orderDate = C.date(b.orderDate, 'orderDate');
    if ('startDate' in b) d.startDate = C.date(b.startDate, 'startDate', { required: false });
    if ('dueDate' in b) d.dueDate = C.date(b.dueDate, 'dueDate', { required: false });
    if ('noBomReason' in b) d.noBomReason = C.reason(b.noBomReason, 'noBomReason', { required: false });
    return d;
  }
  function check(ctx, o) {
    C.branchOk(ctx, o.branch_id);
    const it = C.usableItem(o.product_item_id, 'productItemId');
    const p = C.productRow(it.id);
    if (!p || p.is_active !== 1 || !['finished', 'semi_finished'].includes(p.mfg_role)) fail(409, 'NOT_PRODUCIBLE', 'الصنف ليس منتجًا صناعيًا تامًا أو نصف مصنع نشطًا', { item: it.code });
    const src = C.warehouse(ctx, o.source_warehouse_id, 'sourceWarehouseId');
    const out = C.warehouse(ctx, o.output_warehouse_id, 'outputWarehouseId');
    if (src.branch_id !== o.branch_id || out.branch_id !== o.branch_id) fail(409, 'WAREHOUSE_BRANCH', 'مخزن الصرف ومخزن الناتج في فرع الأمر');
    if (o.cost_center_id != null) services.costCenters.assertUsable(o.cost_center_id, ctx);
    if (o.bom_id != null) { const b = BOM.bomRow(o.bom_id); if (!b || b.product_item_id !== it.id) throw field('bomId', 'NOT_FOR_PRODUCT'); }
    if (o.start_date && o.due_date && o.due_date < o.start_date) throw field('dueDate', 'BEFORE_START');
    return it;
  }
  function create(ctx, body) {
    C.need(ctx, 'mfg_orders.create');
    const d = parse(body, { partial: false });
    const id = inTransaction(db, () => {
      const o = { branch_id: d.branchId, product_item_id: d.productItemId, bom_id: d.bomId ?? null, source_warehouse_id: d.sourceWarehouseId, output_warehouse_id: d.outputWarehouseId,
        cost_center_id: d.costCenterId ?? null, start_date: d.startDate ?? null, due_date: d.dueDate ?? null };
      const it = check(ctx, o);
      services.ledger.assertDraftable(ctx, d.branchId, d.orderDate);
      const nid = Number(db.prepare(`INSERT INTO mfg_orders (branch_id, product_item_id, bom_id, qty_required, qty_planned, order_date, start_date, due_date, source_warehouse_id, output_warehouse_id,
        cost_center_id, priority, notes, no_bom_reason, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(d.branchId, it.id, o.bom_id, d.qtyRequired, d.qtyPlanned ?? d.qtyRequired, d.orderDate, o.start_date, o.due_date, o.source_warehouse_id, o.output_warehouse_id, o.cost_center_id,
          d.priority ?? 'normal', d.notes ?? null, d.noBomReason ?? null, ctx.user.id, ctx.user.id).lastInsertRowid);
      audit.fromCtx(ctx, { action: 'manufacturing.order_created', source: 'manufacturing', entityType: 'mfg_order', entityId: nid, details: { product: it.code, qty: d.qtyPlanned ?? d.qtyRequired } });
      // السياسة: الاعتماد غير مطلوب ⇒ اعتماد تلقائي في المعاملة نفسها (لقطة الوصفة والتكلفة بالقواعد نفسها)
      if (C.settings().order_approval === 0) approve(ctx, nid, { auto: true });
      return nid;
    });
    return id;
  }
  function update(ctx, id, body) {
    C.need(ctx, 'mfg_orders.create');
    const d = parse(body, { partial: true });
    return inTransaction(db, () => {
      const o = getRow(ctx, id);
      if (o.status !== 'draft') fail(409, 'ORDER_NOT_DRAFT', 'الأمر المعتمد لا يُعدَّل إلا بالإجراءات المسموح بها');
      const map = { branchId: 'branch_id', productItemId: 'product_item_id', bomId: 'bom_id', sourceWarehouseId: 'source_warehouse_id', outputWarehouseId: 'output_warehouse_id', costCenterId: 'cost_center_id',
        priority: 'priority', notes: 'notes', qtyRequired: 'qty_required', qtyPlanned: 'qty_planned', orderDate: 'order_date', startDate: 'start_date', dueDate: 'due_date', noBomReason: 'no_bom_reason' };
      const next = { ...o }; const changes = {};
      for (const [k, col] of Object.entries(map)) if (k in d && d[k] !== o[col]) { next[col] = d[k] ?? null; changes[k] = { from: o[col], to: d[k] ?? null }; }
      if ('productItemId' in d && !('bomId' in d)) next.bom_id = null;
      check(ctx, next);
      services.ledger.assertDraftable(ctx, next.branch_id, next.order_date);
      db.prepare(`UPDATE mfg_orders SET branch_id = ?, product_item_id = ?, bom_id = ?, source_warehouse_id = ?, output_warehouse_id = ?, cost_center_id = ?, priority = ?, notes = ?, qty_required = ?,
        qty_planned = ?, order_date = ?, start_date = ?, due_date = ?, no_bom_reason = ?, updated_by = ?, updated_at = ${C.stamp} WHERE id = ?`)
        .run(next.branch_id, next.product_item_id, next.bom_id, next.source_warehouse_id, next.output_warehouse_id, next.cost_center_id, next.priority, next.notes, next.qty_required, next.qty_planned,
          next.order_date, next.start_date, next.due_date, next.no_bom_reason, ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'manufacturing.order_updated', source: 'manufacturing', entityType: 'mfg_order', entityId: id, details: { changes } });
      return id;
    });
  }

  /** الاعتماد: الوصفة السارية (أو المحددة) + لقطة كاملة + التكلفة المعيارية + الرقم + حساب WIP. */
  function approve(ctx, id, opts = {}) {
    if (!opts.auto) C.need(ctx, 'mfg_orders.approve');
    return inTransaction(db, () => {
      const o = getRow(ctx, id);
      if (o.status !== 'draft') fail(409, 'ORDER_NOT_DRAFT', 'الأمر ليس مسودة');
      if (!opts.auto && C.settings().approver_must_differ === 1 && o.created_by === ctx.user.id) fail(409, 'APPROVER_MUST_DIFFER', 'المعتمِد يجب أن يختلف عن المنشئ');
      const it = check(ctx, o);
      services.ledger.assertDraftable(ctx, o.branch_id, o.order_date);
      let bom = null;
      if (o.bom_id) {
        bom = BOM.bomRow(o.bom_id);
        if (bom.status !== 'approved' || bom.valid_from > o.order_date || (bom.valid_to && bom.valid_to < o.order_date)) fail(409, 'BOM_NOT_EFFECTIVE', 'إصدار الوصفة غير معتمد أو غير سارٍ في تاريخ الأمر', { version: bom.version, status: bom.status });
      } else bom = BOM.effective(it.id, o.order_date);
      if (!bom) {
        if (C.settings().allow_without_bom !== 1) fail(409, 'BOM_REQUIRED', 'لا إنتاج دون وصفة معتمدة سارية', { item: it.code });
        C.need(ctx, 'mfg_orders.no_bom');
        if (!o.no_bom_reason) fail(409, 'NO_BOM_REASON_REQUIRED', 'سبب أمر الإنتاج بدون وصفة إلزامي');
      }
      const wipAcc = C.wipAccountFor(it.id);
      const planned = o.qty_planned;
      // اللقطة
      let std = { material: '0', labor: '0', machine: '0', overhead: '0', total: '0', unitCost: '0', missingPrices: [] };
      if (bom) {
        const roll = BOM.rollup(bom, o.source_warehouse_id, o.order_date);
        const priceOf = new Map(roll.materials.map((m, i) => [i, m.price]));
        BOM.linesOf(bom.id).forEach((l, i) => {
          db.prepare('INSERT INTO mfg_order_materials (order_id, line_no, item_id, stage_id, std_qty, qty_per_unit, scrap_pct, std_unit_cost) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(id, i + 1, l.item_id, l.stage_id, BOM.lineQty(l, planned, bom.output_qty), BOM.perUnit(l, bom.output_qty), l.scrap_pct, priceOf.get(i));
        });
        for (const op of roll.operations) {
          const perU = (h) => D.commit(D.div(h, bom.output_qty), 'unit_cost');
          db.prepare(`INSERT INTO mfg_order_operations (order_id, seq, stage_id, work_center_id, std_labor_hours, std_machine_hours, labor_per_unit, machine_per_unit, labor_rate, machine_rate, overhead_basis, overhead_rate)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, op.seq, op.stageId, op.workCenterId, C.qtyc(D.div(D.mul(op.laborHours, planned), bom.output_qty)),
            C.qtyc(D.div(D.mul(op.machineHours, planned), bom.output_qty)), perU(op.laborHours), perU(op.machineHours), op.laborRate, op.machineRate, op.overheadBasis, op.overheadRate);
        }
        const scale = (x) => C.amt(D.div(D.mul(x, planned), bom.output_qty));
        std = { material: scale(roll.material), labor: scale(roll.labor), machine: scale(roll.machine), overhead: scale(roll.overhead), unitCost: roll.unitCost, missingPrices: roll.missingPrices,
          perUnit: { material: D.commit(D.div(roll.material, bom.output_qty), 'unit_cost'), labor: D.commit(D.div(roll.labor, bom.output_qty), 'unit_cost'),
            machine: D.commit(D.div(roll.machine, bom.output_qty), 'unit_cost'), overhead: D.commit(D.div(roll.overhead, bom.output_qty), 'unit_cost') } };
        std.total = C.add(C.add(std.material, std.labor), C.add(std.machine, std.overhead));
      }
      db.prepare("INSERT INTO mfg_order_outputs (order_id, line_no, item_id, kind, planned_qty, cost_weight, std_unit_value) VALUES (?, 1, ?, 'main', ?, '1', ?)").run(id, it.id, planned, std.unitCost);
      if (bom) {
        BOM.outputsOf(bom.id).forEach((x, i) => {
          const rp = C.productRow(x.item_id);
          const nrv = x.kind === 'co_product' ? '0' : (rp && rp.recovery_value) || '0';
          db.prepare('INSERT INTO mfg_order_outputs (order_id, line_no, item_id, kind, planned_qty, cost_weight, std_unit_value) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(id, i + 2, x.item_id, x.kind, C.qtyc(D.div(D.mul(x.qty, planned), bom.output_qty)), x.cost_weight, nrv);
        });
      }
      const snap = bom ? { id: bom.id, version: bom.version, outputQty: bom.output_qty, normalSpoilagePct: bom.normal_spoilage_pct, validFrom: bom.valid_from, validTo: bom.valid_to,
        lines: BOM.linesOf(bom.id).map((l) => ({ itemId: l.item_id, stageId: l.stage_id, qty: l.qty, unitId: l.unit_id, factor: l.factor, baseQty: l.base_qty, scrapPct: l.scrap_pct, consumptionPct: l.consumption_pct })),
        outputs: BOM.outputsOf(bom.id).map((x) => ({ itemId: x.item_id, kind: x.kind, qty: x.qty, costWeight: x.cost_weight })),
        operations: BOM.opsOf(bom.id).map((x) => ({ seq: x.seq, stageId: x.stage_id, workCenterId: x.work_center_id, laborHours: x.labor_hours, machineHours: x.machine_hours })) } : null;
      const num = C.issueNumber(ctx, 'mfg_order', o.branch_id, o.order_date, id, { open: false });
      db.prepare(`UPDATE mfg_orders SET status = 'approved', number = ?, series_id = ?, fiscal_year_id = ?, bom_id = ?, bom_snapshot = ?, std_snapshot = ?, std_unit_cost = ?, wip_account_id = ?,
        approved_by = ?, approved_at = ${C.stamp} WHERE id = ?`).run(num.number, num.seriesId, num.fiscalYearId, bom ? bom.id : null, snap ? JSON.stringify(snap) : null, JSON.stringify(std),
        std.unitCost, wipAcc, ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'manufacturing.order_approved', source: 'manufacturing', entityType: 'mfg_order', entityId: id, details: { number: num.number, product: it.code, qty: planned,
        bomVersion: bom ? bom.version : null, stdUnitCost: std.unitCost, ...(bom ? {} : { noBomReason: o.no_bom_reason }), ...(opts.auto ? { auto: true } : {}) } });
      return id;
    });
  }
  function plan(ctx, id) {
    C.need(ctx, 'mfg_orders.approve');
    return inTransaction(db, () => {
      const o = getRow(ctx, id);
      if (o.status !== 'approved') fail(409, 'ORDER_NOT_APPROVED', 'التخطيط للأمر المعتمد فقط', { status: o.status });
      db.prepare(`UPDATE mfg_orders SET status = 'planned', planned_by = ?, planned_at = ${C.stamp} WHERE id = ?`).run(ctx.user.id, id);
      const m = mrp(ctx, { orderIds: String(id) });
      audit.fromCtx(ctx, { action: 'manufacturing.order_planned', source: 'manufacturing', entityType: 'mfg_order', entityId: id, details: { number: o.number, shortages: m.rows.filter((r) => D.gt(r.shortage, '0')).length } });
      return id;
    });
  }

  // ── الحالة المشتقة ──
  function activity(orderId) {
    const n = (sql) => db.prepare(sql).get(orderId).n;
    return {
      issues: n("SELECT count(*) n FROM mfg_material_docs WHERE order_id = ? AND status = 'posted'"),
      time: n("SELECT count(*) n FROM mfg_time_entries WHERE order_id = ? AND status = 'posted'"),
      receipts: n("SELECT count(*) n FROM mfg_receipts WHERE order_id = ? AND status = 'posted'"),
      allocations: n("SELECT count(*) n FROM mfg_allocation_lines l JOIN mfg_allocations a ON a.id = l.allocation_id WHERE l.order_id = ? AND a.status = 'posted'"),
      transfers: n("SELECT count(*) n FROM mfg_stage_transfers WHERE order_id = ? AND status = 'posted'"),
      drafts: n("SELECT count(*) n FROM mfg_material_docs WHERE order_id = ? AND status = 'draft'"),
      everPosted: n("SELECT (SELECT count(*) FROM mfg_wip_moves WHERE order_id = ?) n"),
    };
  }
  /** الكميات المستلمة للمنتج الرئيسي (المستلمات غير المعكوسة). */
  function received(orderId) {
    const r = db.prepare(`SELECT dec_sum(CASE WHEN l.quality IN ('good', 'inspection') THEN l.qty ELSE '0' END) good, dec_sum(CASE WHEN l.quality = 'damaged' THEN l.qty ELSE '0' END) damaged,
      max(r.is_final) fin FROM mfg_receipt_lines l JOIN mfg_receipts r ON r.id = l.receipt_id WHERE r.order_id = ? AND r.status = 'posted' AND l.kind = 'main'`).get(orderId);
    return { good: r.good || '0', damaged: r.damaged || '0', processed: C.add(r.good, r.damaged), final: r.fin === 1 };
  }
  function refreshStatus(orderId) {
    const o = orderRow(orderId);
    if (!OPEN.includes(o.status)) return o.status;
    const a = activity(orderId); const rc = received(orderId);
    let s;
    if (rc.final || D.gte(rc.processed, o.qty_planned)) s = 'completed';
    else if (D.gt(rc.processed, '0')) s = 'partial';
    else if (a.issues || a.time || a.allocations || a.transfers) s = 'in_progress';
    else s = o.planned_at ? 'planned' : 'approved';
    if (s !== o.status) db.prepare(`UPDATE mfg_orders SET status = ?, updated_at = ${C.stamp} WHERE id = ?`).run(s, orderId);
    return s;
  }
  /** الأمر صالح لحركة تنفيذية جديدة. */
  function assertWorkable(o, { allowCompleted = true } = {}) {
    if (o.status === 'closed') fail(409, 'ORDER_CLOSED', 'أمر الإنتاج مغلق؛ أعد فتحه أولًا', { number: o.number });
    if (!(allowCompleted ? OPEN : ACTIVE).includes(o.status)) fail(409, 'ORDER_NOT_OPEN', 'أمر الإنتاج غير مفتوح للتنفيذ', { status: o.status });
  }

  function cancel(ctx, id, body = {}) {
    C.need(ctx, 'mfg_orders.cancel');
    const r = C.reason(body.reason);
    return inTransaction(db, () => {
      const o = getRow(ctx, id);
      if (['closed', 'cancelled', 'reversed'].includes(o.status)) fail(409, 'ORDER_NOT_OPEN', 'لا يُلغى أمر مغلق أو ملغي', { status: o.status });
      const a = activity(id);
      if (a.issues || a.time || a.receipts || a.allocations || a.transfers) fail(409, 'ORDER_HAS_POSTINGS', 'للأمر حركات مرحّلة؛ اعكس الحركات التابعة أولًا', a);
      if (!D.isZero(C.wipBalance(id))) fail(409, 'WIP_NOT_ZERO', 'رصيد الإنتاج تحت التشغيل للأمر غير صفري');
      for (const m of db.prepare("SELECT id FROM mfg_material_docs WHERE order_id = ? AND status = 'draft'").all(id)) db.prepare("UPDATE mfg_material_docs SET status = 'cancelled' WHERE id = ?").run(m.id);
      const status = a.everPosted ? 'reversed' : 'cancelled';
      db.prepare(`UPDATE mfg_orders SET status = ?, cancelled_by = ?, cancelled_at = ${C.stamp}, cancel_reason = ? WHERE id = ?`).run(status, ctx.user.id, r, id);
      audit.fromCtx(ctx, { action: status === 'reversed' ? 'manufacturing.order_reversed' : 'manufacturing.order_cancelled', source: 'manufacturing', entityType: 'mfg_order', entityId: id, details: { number: o.number, reason: r } });
      return id;
    });
  }

  // ── القراءة ──
  /** صافي المصروف لكل مادة في الأمر (الصرف − المرتجع، المستندات غير المعكوسة). */
  function issuedByMaterial(orderId) {
    return db.prepare(`SELECT l.order_material_id om, l.item_id, d.stage_id, dec_sum(CASE d.kind WHEN 'issue' THEN l.base_qty ELSE '0' END) iq, dec_sum(CASE d.kind WHEN 'return' THEN l.base_qty ELSE '0' END) rq,
      dec_sum(CASE d.kind WHEN 'issue' THEN l.value ELSE '0' END) iv, dec_sum(CASE d.kind WHEN 'return' THEN l.value ELSE '0' END) rv
      FROM mfg_material_lines l JOIN mfg_material_docs d ON d.id = l.doc_id WHERE d.order_id = ? AND d.status = 'posted' GROUP BY l.order_material_id, l.item_id`).all(orderId);
  }
  function materialsView(o) {
    const issued = issuedByMaterial(o.id);
    const rows = materialsOf(o.id).map((m) => {
      const x = issued.filter((r) => r.om === m.id);
      const iq = C.sumOf(x, 'iq'); const rq = C.sumOf(x, 'rq'); const iv = C.sumOf(x, 'iv'); const rv = C.sumOf(x, 'rv');
      const net = C.sub(iq, rq);
      return { id: m.id, lineNo: m.line_no, itemId: m.item_id, item: BOM.itemBrief(m.item_id), stage: C.brief('mfg_stages', m.stage_id), stdQty: m.std_qty, qtyPerUnit: m.qty_per_unit,
        scrapPct: m.scrap_pct, stdUnitCost: m.std_unit_cost, stdValue: C.amt(D.mul(m.std_qty, m.std_unit_cost)), issued: iq, returned: rq, net, netValue: C.sub(iv, rv),
        remaining: D.gt(m.std_qty, net) ? C.sub(m.std_qty, net) : '0', diff: C.sub(net, m.std_qty) };
    });
    for (const r of issued.filter((x) => x.om == null)) {
      const net = C.sub(r.iq, r.rq);
      rows.push({ id: null, lineNo: null, itemId: r.item_id, item: BOM.itemBrief(r.item_id), stage: C.brief('mfg_stages', r.stage_id), stdQty: '0', qtyPerUnit: '0', scrapPct: '0', stdUnitCost: '0', stdValue: '0',
        issued: r.iq, returned: r.rq, net, netValue: C.sub(r.iv, r.rv), remaining: '0', diff: net, extra: true });
    }
    return rows;
  }
  function wipByElement(orderId, asOf = null) {
    const rows = db.prepare(`SELECT element, dec_sum(amount) a FROM mfg_wip_moves WHERE order_id = ?${asOf ? ' AND move_date <= ?' : ''} GROUP BY element`).all(orderId, ...(asOf ? [asOf] : []));
    return Object.fromEntries(rows.map((r) => [r.element, r.a]));
  }
  function get(ctx, id) {
    C.need(ctx, 'mfg_orders.view');
    const o = getRow(ctx, id);
    const rc = received(id);
    const docs = (sql) => db.prepare(sql).all(id);
    return {
      id: o.id, number: o.number, status: o.status, branchId: o.branch_id, branch: C.brief('branches', o.branch_id), productItemId: o.product_item_id, product: BOM.itemBrief(o.product_item_id),
      bomId: o.bom_id, bomVersion: o.bom_snapshot ? JSON.parse(o.bom_snapshot).version : o.bom_id ? BOM.bomRow(o.bom_id).version : null, qtyRequired: o.qty_required, qtyPlanned: o.qty_planned,
      orderDate: o.order_date, startDate: o.start_date, dueDate: o.due_date, sourceWarehouseId: o.source_warehouse_id, sourceWarehouse: C.brief('inv_warehouses', o.source_warehouse_id),
      outputWarehouseId: o.output_warehouse_id, outputWarehouse: C.brief('inv_warehouses', o.output_warehouse_id), costCenterId: o.cost_center_id, costCenter: C.brief('cost_centers', o.cost_center_id),
      wipAccount: C.accBrief(o.wip_account_id), priority: o.priority, notes: o.notes, noBomReason: o.no_bom_reason, stdUnitCost: o.std_unit_cost, std: o.std_snapshot ? JSON.parse(o.std_snapshot) : null,
      createdBy: C.userName(o.created_by), createdAt: o.created_at, approvedBy: C.userName(o.approved_by), approvedAt: o.approved_at, closedBy: C.userName(o.closed_by), closedAt: o.closed_at,
      closeDate: o.close_date, closeReason: o.close_reason, closeVariance: o.close_variance, cancelReason: o.cancel_reason,
      overdue: !!o.due_date && o.due_date < C.today() && ACTIVE.includes(o.status), received: rc, remainingQty: D.gt(o.qty_planned, rc.processed) ? C.sub(o.qty_planned, rc.processed) : '0',
      materials: o.status === 'draft' ? [] : materialsView(o),
      operations: operationsOf(id).map((x) => {
        const t = db.prepare("SELECT dec_sum(labor_hours) lh, dec_sum(machine_hours) mh, dec_sum(labor_cost) lc, dec_sum(machine_cost) mc, dec_sum(overhead_amount) oh FROM mfg_time_entries WHERE operation_id = ? AND status = 'posted'").get(x.id);
        return { id: x.id, seq: x.seq, stage: C.brief('mfg_stages', x.stage_id), stageId: x.stage_id, workCenterId: x.work_center_id, workCenter: C.brief('mfg_work_centers', x.work_center_id),
          stdLaborHours: x.std_labor_hours, stdMachineHours: x.std_machine_hours, laborRate: x.labor_rate, machineRate: x.machine_rate, overheadBasis: x.overhead_basis, overheadRate: x.overhead_rate,
          actualLaborHours: t.lh || '0', actualMachineHours: t.mh || '0', laborCost: t.lc || '0', machineCost: t.mc || '0', overhead: t.oh || '0' };
      }),
      outputs: outputsOf(id).map((x) => ({ id: x.id, lineNo: x.line_no, itemId: x.item_id, item: BOM.itemBrief(x.item_id), kind: x.kind, plannedQty: x.planned_qty, costWeight: x.cost_weight, stdUnitValue: x.std_unit_value })),
      wip: { balance: C.wipBalance(id), byElement: wipByElement(id), byStage: db.prepare('SELECT stage_id stageId, dec_sum(amount) amount FROM mfg_wip_moves WHERE order_id = ? GROUP BY stage_id').all(id)
        .map((r) => ({ ...r, stage: C.brief('mfg_stages', r.stageId) })) },
      issues: docs("SELECT id, kind, number, status, doc_date date, total_value value FROM mfg_material_docs WHERE order_id = ? ORDER BY id"),
      timeEntries: docs('SELECT id, number, status, entry_date date, labor_hours laborHours, machine_hours machineHours, labor_cost laborCost, machine_cost machineCost, overhead_amount overhead FROM mfg_time_entries WHERE order_id = ? ORDER BY id'),
      receipts: docs('SELECT id, number, status, receipt_date date, good_qty goodQty, damaged_qty damagedQty, stock_value stockValue, abnormal_value abnormalValue, unit_cost unitCost, is_final isFinal FROM mfg_receipts WHERE order_id = ? ORDER BY id'),
      allocations: docs("SELECT a.id, a.number, a.status, a.entry_date date, l.amount, l.basis_qty basisQty FROM mfg_allocation_lines l JOIN mfg_allocations a ON a.id = l.allocation_id WHERE l.order_id = ? ORDER BY a.id"),
      transfers: docs('SELECT id, number, status, transfer_date date, from_stage_id fromStageId, to_stage_id toStageId, qty, amount FROM mfg_stage_transfers WHERE order_id = ? ORDER BY id'),
      history: C.history('mfg_order', id),
    };
  }
  function list(ctx, q = {}) {
    C.need(ctx, 'mfg_orders.view');
    const bf = ctx.access.sqlFilter('o.branch_id', q.branchId);
    const w = [bf.sql]; const p = [...bf.params];
    if (q.status === 'open') w.push(`o.status IN (${OPEN.map(() => '?').join(',')})`), p.push(...OPEN);
    else if (q.status === 'late') { w.push(`o.status IN (${ACTIVE.map(() => '?').join(',')}) AND o.due_date < ?`); p.push(...ACTIVE, C.today()); }
    else if (q.status) { w.push('o.status = ?'); p.push(String(q.status)); }
    if (q.productItemId) { w.push('o.product_item_id = ?'); p.push(C.idOf(q.productItemId, 'productItemId')); }
    if (q.from) { w.push('o.order_date >= ?'); p.push(C.date(q.from, 'from')); }
    if (q.to) { w.push('o.order_date <= ?'); p.push(C.date(q.to, 'to')); }
    if (q.q) { const s = `%${String(q.q).trim().slice(0, 60)}%`; w.push('(o.number LIKE ? OR i.code LIKE ? OR i.name_ar LIKE ? OR i.name_en LIKE ?)'); p.push(s, s, s, s); }
    const limit = Math.min(Number.parseInt(q.limit, 10) || 100, 2000); const offset = Math.max(Number.parseInt(q.offset, 10) || 0, 0);
    const total = db.prepare(`SELECT count(*) n FROM mfg_orders o JOIN inv_items i ON i.id = o.product_item_id WHERE ${w.join(' AND ')}`).get(...p).n;
    const rows = db.prepare(`SELECT o.*, i.code, i.name_ar, i.name_en, b.code branch_code FROM mfg_orders o JOIN inv_items i ON i.id = o.product_item_id JOIN branches b ON b.id = o.branch_id
      WHERE ${w.join(' AND ')} ORDER BY o.id DESC LIMIT ? OFFSET ?`).all(...p, limit, offset);
    return { total, limit, offset, items: rows.map((o) => {
      const rc = received(o.id);
      return { id: o.id, number: o.number, status: o.status, branchCode: o.branch_code, productItemId: o.product_item_id, productCode: o.code, productNameAr: o.name_ar, productNameEn: o.name_en,
        qtyPlanned: o.qty_planned, received: rc.good, orderDate: o.order_date, dueDate: o.due_date, priority: o.priority, wip: C.wipBalance(o.id),
        overdue: !!o.due_date && o.due_date < C.today() && ACTIVE.includes(o.status) };
    }) };
  }

  // ── تخطيط احتياجات المواد (للتخطيط فقط) ──
  function stockOf(itemId, whId, onDate) {
    const wh = C.whRow(whId);
    if (!wh || wh.wh_type === 'quarantine') return { onHand: '0', reserved: '0' };
    const rows = db.prepare(`SELECT b.qty, b.batch_key, x.status, x.expiry_date FROM inv_balances b LEFT JOIN inv_batches x ON x.id = b.batch_key WHERE b.item_id = ? AND b.warehouse_id = ?`).all(itemId, whId);
    const onHand = C.sumOf(rows.filter((r) => !r.batch_key || (r.status === 'available' && !(r.expiry_date && r.expiry_date < onDate))), 'qty');
    const reserved = D.canonical(D.sum(db.prepare("SELECT qty, consumed_qty FROM inv_reservations WHERE item_id = ? AND warehouse_id = ? AND status = 'active' AND (expires_on IS NULL OR expires_on >= ?)")
      .all(itemId, whId, onDate).map((r) => D.sub(r.qty, r.consumed_qty)).concat(['0'])));
    return { onHand, reserved };
  }
  /**
   * الاحتياجات: من الأوامر (المتبقي = المعياري − صافي المصروف) أو من كمية مطلوبة لمنتج. تُجمَّع لكل (مادة، مخزن) عبر الأوامر،
   * ويُخصم المتاح (الرصيد المتاح − المحجوز) مرة واحدة، والنقص في مادة نصف مصنعة ذات وصفة سارية يُفجَّر للمستوى التالي.
   */
  function mrp(ctx, q = {}) {
    const onDate = q.asOf ? C.date(q.asOf, 'asOf') : C.today();
    const multi = q.multi !== '0';
    const needs = [];   // { itemId, whId, qty, level, source }
    if (q.productItemId) {
      const pid = C.idOf(q.productItemId, 'productItemId');
      const qty = C.dec(q.qty, 'quantity', 'qty', { positive: true });
      const whId = C.idOf(q.warehouseId, 'warehouseId');
      services.inventory.warehouses.assertWarehouse(ctx, whId);
      const bom = q.bomId ? BOM.bomRow(C.idOf(q.bomId, 'bomId')) : BOM.effective(pid, onDate);
      if (!bom) fail(409, 'BOM_REQUIRED', 'لا وصفة سارية للمنتج', { item: C.itemRow(pid).code });
      for (const l of BOM.linesOf(bom.id)) needs.push({ itemId: l.item_id, whId, qty: BOM.lineQty(l, qty, bom.output_qty), level: 1, source: C.itemRow(pid).code });
    } else {
      const bf = ctx.access.sqlFilter('o.branch_id', q.branchId);
      const w = [bf.sql, `o.status IN (${ACTIVE.map(() => '?').join(',')})`]; const p = [...bf.params, ...ACTIVE];
      if (q.orderIds) { const ids = String(q.orderIds).split(',').map((x) => C.idOf(x, 'orderIds')); w.push(`o.id IN (${ids.map(() => '?').join(',')})`); p.push(...ids); }
      if (q.productItemIdFilter) { w.push('o.product_item_id = ?'); p.push(C.idOf(q.productItemIdFilter, 'productItemId')); }
      for (const o of db.prepare(`SELECT o.* FROM mfg_orders o WHERE ${w.join(' AND ')} ORDER BY o.due_date, o.id`).all(...p)) {
        for (const m of materialsView(o).filter((x) => !x.extra && D.gt(x.remaining, '0'))) needs.push({ itemId: m.itemId, whId: o.source_warehouse_id, qty: m.remaining, level: 1, source: o.number });
      }
    }
    const avail = new Map();   // item|wh ⇒ المتاح المتبقي
    const out = new Map();
    let level = 1; let queue = needs;
    while (queue.length && level <= 12) {
      const agg = new Map();
      for (const n of queue) {
        const k = `${n.itemId}|${n.whId}`;
        const a = agg.get(k) || { itemId: n.itemId, whId: n.whId, qty: '0', sources: new Set() };
        a.qty = C.add(a.qty, n.qty); a.sources.add(n.source); agg.set(k, a);
      }
      const next = [];
      for (const [k, a] of agg) {
        if (!avail.has(k)) { const s = stockOf(a.itemId, a.whId, onDate); avail.set(k, { ...s, free: D.gt(D.sub(s.onHand, s.reserved), '0') ? C.sub(s.onHand, s.reserved) : '0' }); }
        const s = avail.get(k);
        const used = D.lt(a.qty, s.free) ? a.qty : s.free;
        s.free = C.sub(s.free, used);
        const shortage = C.sub(a.qty, used);
        const sub = multi && D.gt(shortage, '0') ? BOM.effective(a.itemId, onDate) : null;
        const rk = `${k}|${level}`;
        out.set(rk, { level, itemId: a.itemId, item: BOM.itemBrief(a.itemId), warehouseId: a.whId, warehouse: C.brief('inv_warehouses', a.whId), required: a.qty, onHand: s.onHand,
          reserved: s.reserved, available: D.gt(D.sub(s.onHand, s.reserved), '0') ? C.sub(s.onHand, s.reserved) : '0', allocated: D.canonical(used), shortage, suggested: shortage,
          action: D.gt(shortage, '0') ? (sub ? 'produce' : 'purchase') : 'none', semiFinished: !!sub, sources: [...a.sources].join(', ') });
        if (sub) for (const l of BOM.linesOf(sub.id)) next.push({ itemId: l.item_id, whId: a.whId, qty: BOM.lineQty(l, shortage, sub.output_qty), level: level + 1, source: BOM.itemBrief(a.itemId).code });
      }
      queue = next; level += 1;
    }
    const rows = [...out.values()];
    return { asOf: onDate, rows, shortages: rows.filter((r) => D.gt(r.shortage, '0')).length };
  }

  return { orderRow, getRow, materialsOf, operationsOf, outputsOf, create, update, approve, plan, cancel, refreshStatus, assertWorkable, activity, received, issuedByMaterial, materialsView,
    wipByElement, get, list, mrp, stockOf, OPEN, ACTIVE, PRIORITIES };
}

module.exports = { createOrders, OPEN, ACTIVE };
