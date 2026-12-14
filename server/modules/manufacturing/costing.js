'use strict';
const crypto = require('node:crypto');
const { inTransaction } = require('../../core/db');
const { validator } = require('../../core/validate');

/**
 * محرك تكلفة الإنتاج (المصدر الوحيد لتكلفة الاستلام — لا سعر يدوي):
 *
 *  B   = رصيد WIP للأمر قبل الاستلام + التحميل المعياري على أساس كمية الإنتاج لهذا الاستلام.
 *  P   = الوحدات المعالجة من المنتج الرئيسي في هذا الاستلام (سليم + تحت الفحص + تالف).
 *  R   = المتبقي المخطط قبل الاستلام (الكمية المخططة − المعالج سابقًا).
 *  share (المحوَّل من WIP) = B كاملًا إن كان الاستلام نهائيًا أو P ≥ R؛ وإلا commit(B × P ÷ R) — الضرب أولًا والقسمة أخيرًا.
 *      (B ≤ 0 ⇒ لا قيمة تُحوَّل؛ يبقى الرصيد للإقفال.)
 *  المنتجات الثانوية والمخلفات بقيمة استرداد معيارية (لقطة الأمر/المنتج)، تُخصم من التكلفة المشتركة: J = share − Vbp
 *      (إن زادت Vbp على share تُوزَّع share عليها بنسب قيمها، وJ = 0).
 *  J تُوزَّع على المنتج الرئيسي والمنتجات المشتركة بأوزان (الكمية × وزن التكلفة) بأكبر الباقي ⇒ مجموعها = J بالضبط.
 *  الهالك: المسموح الطبيعي = نسبة الهالك الطبيعي (لقطة الوصفة) × الكمية السليمة؛ الطبيعي يُستوعب في تكلفة السليم،
 *      وغير الطبيعي = commit(نصيب الرئيسي × غير الطبيعي ÷ P) ⇒ مدين حساب خسائر الهالك غير الطبيعي / دائن WIP (لا يُحمَّل على المنتج).
 *  قيمة السليم = نصيب الرئيسي − غير الطبيعي، موزعة على سطور السليم وتحت الفحص بالكميات.
 *  المخزون: إذن إضافة في محرك المخزون لكل مخزن بحساب مقابل = WIP (مدين مخزون الإنتاج / دائن WIP) وتكلفة وحدة = القيمة ÷ الكمية؛
 *      أي فرق تقريب بين القيمة المقصودة وقيمة المحرك يُرحَّل صراحة إلى حساب الفروق (لا تكلفة غير مفسرة).
 *  التحقق: المخزون + غير الطبيعي + التقريب = share بالضبط؛ وكل حركة لها أثرها في دفتر WIP.
 * الإقفال: الرصيد المتبقي في WIP (إن وجد) ⇒ حساب فروق التكلفة باعتماد التكلفة؛ وإعادة الفتح بعكسه.
 * طريقة تقييم المخزون نفسها (المتوسط المرجح المتحرك) — لا طريقة جديدة؛ تكلفة الاستلام تدخل مجمع المحرك كأي إضافة.
 */
const QUALITY = ['good', 'inspection', 'damaged'];
const LINE_KINDS = ['main', 'co_product', 'by_product', 'scrap'];

function createCosting(services, C, BOM, O, X) {
  const { db, decimal: D, audit } = services;
  const { fail, field } = C;
  const inv = () => services.inventory.documents;
  const occ = (o) => o.cost_center_id || null;
  const rcRow = (id) => db.prepare('SELECT * FROM mfg_receipts WHERE id = ?').get(id);
  const rcLines = (id) => db.prepare('SELECT * FROM mfg_receipt_lines WHERE receipt_id = ? ORDER BY line_no').all(id);
  const pending = () => 'PENDING-' + crypto.randomUUID();

  function parseReceipt(body) {
    const v = validator(body).id('orderId', { required: true }).id('stageId').bool('isFinal').str('notes', { max: 1000, multiline: true }).done();
    if (!Array.isArray(body.lines) || body.lines.length < 1 || body.lines.length > 200) throw field('lines', 'INVALID');
    v.lines = body.lines.map((l, i) => C.atLine(i + 1, () => {
      const x = validator(l || {}).oneOf('kind', LINE_KINDS).id('itemId').oneOf('quality', QUALITY).id('warehouseId').str('batchNo', { max: 60 }).done();
      x.kind = x.kind || 'main'; x.quality = x.quality || 'good';
      x.qty = C.dec(l.qty, 'quantity', 'qty', { positive: true });
      x.productionDate = C.date(l.productionDate, 'productionDate', { required: false });
      x.expiryDate = C.date(l.expiryDate, 'expiryDate', { required: false });
      if (l.serials != null) {
        if (!Array.isArray(l.serials) || !l.serials.every((s) => typeof s === 'string' && s.trim())) throw field('serials', 'INVALID');
        x.serials = l.serials.map((s) => s.trim());
      }
      if (x.quality === 'damaged' && x.kind !== 'main') throw field('quality', 'DAMAGED_MAIN_ONLY');
      return x;
    }));
    return v;
  }
  /** تحقق السطر: الصنف حسب النوع، المخزن، الجودة. يعيد السطر مع item والقيمة المعيارية للثانوي/المخلفات والوزن. */
  function prepareLine(ctx, o, outputs, l) {
    const main = outputs.find((x) => x.kind === 'main');
    let item; let out = null; let stdValue = '0'; let weight = '1';
    if (l.kind === 'main') {
      if (l.itemId != null && l.itemId !== o.product_item_id) throw field('itemId', 'NOT_ORDER_PRODUCT');
      item = C.itemRow(o.product_item_id); out = main; weight = main ? main.cost_weight : '1';
    } else {
      if (l.itemId == null) throw field('itemId', 'REQUIRED');
      item = C.usableItem(l.itemId);
      out = outputs.find((x) => x.kind === l.kind && x.item_id === item.id) || null;
      if (l.kind === 'co_product') {
        if (!out) fail(409, 'OUTPUT_NOT_IN_ORDER', 'المنتج المشترك غير معرّف في نواتج الأمر', { item: item.code });
        weight = out.cost_weight;
      } else {
        const p = C.productRow(item.id);
        if (!out && (!p || p.mfg_role !== l.kind)) fail(409, 'OUTPUT_NOT_IN_ORDER', 'الناتج الثانوي/المخلفات غير معرّف في نواتج الأمر ولا في دليل المنتجات بهذا الدور', { item: item.code });
        stdValue = out && !D.isZero(out.std_unit_value) ? out.std_unit_value : (p && p.recovery_value) || '0';
      }
    }
    let wh = null;
    if (l.quality !== 'damaged') {
      const p = C.productRow(item.id);
      const whId = l.warehouseId ?? (l.kind === 'main' || l.kind === 'co_product' ? o.output_warehouse_id : (p && p.default_warehouse_id) || o.output_warehouse_id);
      wh = C.warehouse(ctx, whId);
      if (wh.branch_id !== o.branch_id) fail(409, 'WAREHOUSE_BRANCH', 'مخزن الاستلام في فرع الأمر');
      if (l.quality === 'inspection' && item.track_batches !== 1 && wh.wh_type !== 'quarantine') fail(409, 'INSPECTION_WAREHOUSE_REQUIRED', 'الكمية تحت الفحص لصنف بلا دفعات تُستلم في مخزن حجر/فحص', { item: item.code });
    } else if (l.warehouseId != null) throw field('warehouseId', 'NOT_ALLOWED');
    return { ...l, item, out, stdValue, weight, wh };
  }

  /** حساب التكلفة (بلا كتابة): يُستخدم في المعاينة والترحيل نفسه فلا يختلفان. */
  function compute(o, lines, { isFinal, date = null }) {
    const snap = o.bom_snapshot ? JSON.parse(o.bom_snapshot) : null;
    const main = lines.filter((l) => l.kind === 'main');
    const goodMain = C.sumOf(main.filter((l) => l.quality !== 'damaged'), 'qty');
    const damaged = C.sumOf(main.filter((l) => l.quality === 'damaged'), 'qty');
    const processed = C.add(goodMain, damaged);
    if (D.isZero(processed)) fail(409, 'RECEIPT_MAIN_REQUIRED', 'الاستلام يتضمن كمية من المنتج الرئيسي');
    // التحميل المعياري على أساس كمية الإنتاج (لكل عملية مركزها بهذا الأساس)
    const ohOps = O.operationsOf(o.id).filter((x) => x.overhead_basis === 'output_qty' && !D.isZero(x.overhead_rate))
      .map((x) => ({ op: x, amount: C.amt(D.mul(goodMain, x.overhead_rate)) })).filter((x) => !D.isZero(x.amount));
    const ohA = C.sumOf(ohOps, 'amount');
    const wipBefore = C.wipBalance(o.id, { asOf: date });   // [v1.2.1 FIX-01] الرصيد المتاح في تاريخ الاستلام لا الرصيد الحالي
    const B = C.add(wipBefore, ohA);
    const prior = O.received(o.id);
    const remaining = C.sub(o.qty_planned, prior.processed);
    const final = !!isFinal || !D.lt(processed, remaining);
    const share = !D.gt(B, '0') ? '0' : final ? B : C.amt(D.div(D.mul(B, processed), remaining));
    // الثانوية والمخلفات
    const bp = lines.filter((l) => l.kind === 'by_product' || l.kind === 'scrap');
    let bpVals = bp.map((l) => C.amt(D.mul(l.qty, l.stdValue)));
    let Vbp = C.sumOf(bpVals);
    let capped = false;
    if (D.gt(Vbp, share)) { capped = true; bpVals = D.isZero(share) ? bpVals.map(() => '0') : D.allocate(share, bpVals, 'amount', C.base().code); Vbp = share; }
    const J = C.sub(share, Vbp);
    // التكلفة المشتركة بين الرئيسي والمشتركة
    const co = lines.filter((l) => l.kind === 'co_product');
    const mainWeight = D.mul(processed, (main[0] && main[0].weight) || '1');
    const weights = [mainWeight, ...co.map((l) => D.mul(l.qty, l.weight))];
    const split = D.isZero(J) ? weights.map(() => '0') : D.allocate(J, weights.map((w) => D.canonical(w)), 'amount', C.base().code);
    const mainPool = split[0];
    // الهالك الطبيعي وغير الطبيعي
    const spoilPct = snap ? snap.normalSpoilagePct || '0' : '0';
    const allowance = C.qtyc(D.div(D.mul(goodMain, spoilPct), '100'));
    const normal = D.lt(damaged, allowance) ? damaged : allowance;
    const abnormal = C.sub(damaged, normal);
    const abnormalValue = D.isZero(abnormal) ? '0' : C.amt(D.div(D.mul(mainPool, abnormal), processed));
    const goodValue = C.sub(mainPool, abnormalValue);
    // توزيع القيم على السطور
    const goodLines = main.filter((l) => l.quality !== 'damaged');
    const goodSplit = D.isZero(goodMain) ? goodLines.map(() => '0') : D.isZero(goodValue) ? goodLines.map(() => '0') : D.allocate(goodValue, goodLines.map((l) => l.qty), 'amount', C.base().code);
    const valued = lines.map((l) => {
      if (l.kind === 'main') return { ...l, value: l.quality === 'damaged' ? '0' : goodSplit[goodLines.indexOf(l)] };
      if (l.kind === 'co_product') return { ...l, value: split[1 + co.indexOf(l)] };
      return { ...l, value: bpVals[bp.indexOf(l)] };
    }).map((l) => ({ ...l, unitCost: C.ucost(l.value, l.qty) }));
    const stock = C.sumOf(valued.filter((l) => l.quality !== 'damaged'), 'value');
    if (!D.eq(C.add(stock, abnormalValue), share)) fail(500, 'COST_INVARIANT', 'خلل في توازن تكلفة الاستلام', { share, stock, abnormalValue });
    return {
      lines: valued, ohOps, ohA, wipBefore, B, processed, goodMain, damaged, remaining, final, share, Vbp, capped, J, mainPool, spoilPct, allowance, normal, abnormal, abnormalValue, goodValue, stock,
      unitCost: D.isZero(goodMain) ? null : C.ucost(goodValue, goodMain),
      detail: { method: 'actual_proportional', wipBefore, outputOverhead: ohA, base: B, processed, remainingBefore: remaining, final, share, byproductValue: Vbp, byproductCapped: capped, joint: J,
        weights: weights.map((w) => D.canonical(w)), split, mainPool, normalSpoilagePct: spoilPct, allowance, normalSpoilage: normal, abnormal, abnormalValue, goodValue },
    };
  }

  function prepareReceipt(ctx, body) {
    const v = parseReceipt(body);
    const o = O.getRow(ctx, v.orderId);
    O.assertWorkable(o);
    const date = C.date(body.receiptDate || C.today(), 'receiptDate');
    C.assertReceiptDate(o, date);   // [v1.2.1 FIX-01] لا استلام بتاريخ يسبق حركة على الأمر
    if (v.stageId != null && !C.stageRow(v.stageId)) throw field('stageId', 'NOT_FOUND');
    const outputs = O.outputsOf(o.id);
    const lines = v.lines.map((l, i) => C.atLine(i + 1, () => prepareLine(ctx, o, outputs, l)));
    return { v, o, date, lines };
  }
  function preview(ctx, body = {}) {
    C.need(ctx, 'mfg_receipts.view');
    const { o, lines, v, date } = prepareReceipt(ctx, body);
    const r = compute(o, lines, { isFinal: v.isFinal, date });
    return { orderId: o.id, orderNumber: o.number, ...r.detail, stockValue: r.stock, unitCost: r.unitCost, stdUnitCost: o.std_unit_cost,
      lines: r.lines.map((l) => ({ kind: l.kind, itemId: l.item.id, item: BOM.itemBrief(l.item.id), quality: l.quality, qty: l.qty, value: l.value, unitCost: l.unitCost, warehouseId: l.wh ? l.wh.id : null })) };
  }

  function createReceipt(ctx, body = {}) {
    C.need(ctx, 'mfg_receipts.create');
    return C.once(ctx, body.idempotencyKey, 'receipt.create', () => {
      const { v, o, date, lines } = prepareReceipt(ctx, body);
      C.preflight(ctx, o.branch_id, date);
      // حد الكمية: المخطط + نسبة السماح، وإلا صلاحية وسبب
      const prior = O.received(o.id);
      const newGood = C.sumOf(lines.filter((l) => l.kind === 'main' && l.quality !== 'damaged'), 'qty');
      const limit = D.mul(o.qty_planned, D.add('1', D.div(C.settings().over_receipt_pct, '100')));
      const overReason = C.reason(body.overReason, 'overReason', { required: false });
      const over = D.gt(D.add(prior.good, newGood), limit);
      if (over) {
        C.need(ctx, 'mfg_receipts.over_receive');
        if (!overReason) fail(409, 'OVER_RECEIPT', 'الكمية المستلمة تتجاوز الكمية المخططة؛ يلزم سبب وصلاحية', { planned: o.qty_planned, received: prior.good, requested: newGood });
      }
      const r = compute(o, lines, { isFinal: v.isFinal, date });
      // الرأس والسطور (القيم المقصودة) ثم الرقم
      const id = Number(db.prepare(`INSERT INTO mfg_receipts (number, order_id, branch_id, stage_id, receipt_date, is_final, processed_qty, good_qty, damaged_qty, normal_spoilage_qty, abnormal_qty, wip_before,
        applied_overhead, relieved, byproduct_value, joint_cost, abnormal_value, stock_value, unit_cost, std_unit_cost, cost_detail, over_reason, notes, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(pending(), o.id, o.branch_id, v.stageId ?? null, date, r.final ? 1 : 0, r.processed, r.goodMain, r.damaged,
        r.normal, r.abnormal, r.wipBefore, r.ohA, r.share, r.Vbp, r.J, r.abnormalValue, r.stock, r.unitCost, o.std_unit_cost, JSON.stringify(r.detail), over ? overReason : null, v.notes ?? null, ctx.user.id).lastInsertRowid);
      const insL = db.prepare(`INSERT INTO mfg_receipt_lines (receipt_id, line_no, output_id, item_id, kind, quality, qty, warehouse_id, batch_no, production_date, expiry_date, serials, value, unit_cost)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const lineIds = r.lines.map((l, i) => Number(insL.run(id, i + 1, l.out ? l.out.id : null, l.item.id, l.kind, l.quality, l.qty, l.wh ? l.wh.id : null, l.batchNo ?? null, l.productionDate ?? null,
        l.expiryDate ?? null, l.serials ? JSON.stringify(l.serials) : null, l.value, l.unitCost).lastInsertRowid));
      const num = C.issueNumber(ctx, 'mfg_receipt', o.branch_id, date, id);
      // المخزون: إذن إضافة لكل مخزن عبر المحرك (مقابل WIP)
      const byWh = new Map();
      r.lines.forEach((l, i) => { if (l.quality === 'damaged') return; if (!byWh.has(l.wh.id)) byWh.set(l.wh.id, []); byWh.get(l.wh.id).push({ l, lineId: lineIds[i] }); });
      let actual = '0'; const invDocs = [];
      for (const [whId, group] of byWh) {
        const docId = inv().createDraft(ctx, {
          docType: 'receipt', warehouseId: whId, docDate: date, externalRef: num.number.slice(0, 60), counterAccountId: o.wip_account_id, ...(o.cost_center_id ? { costCenterId: o.cost_center_id } : {}),
          reason: `استلام إنتاج ${num.number} — ${o.number}`.slice(0, 500),
          lines: group.map(({ l }) => ({ itemId: l.item.id, qty: l.qty, unitCost: l.unitCost, ...(l.batchNo ? { batchNo: l.batchNo } : {}), ...(l.productionDate ? { productionDate: l.productionDate } : {}),
            ...(l.expiryDate ? { expiryDate: l.expiryDate } : {}), ...(l.quality === 'inspection' && l.item.track_batches === 1 ? { toStatus: 'inspection' } : {}), ...(l.serials ? { serials: l.serials } : {}) })),
        }, { sourceModule: 'manufacturing' });
        const res = inv().post(ctx, docId, {}, { internal: true });
        invDocs.push(res.number);
        const il = db.prepare('SELECT * FROM inv_document_lines WHERE doc_id = ? ORDER BY line_no').all(docId);
        group.forEach(({ lineId }, i) => {
          db.prepare('UPDATE mfg_receipt_lines SET inv_doc_id = ?, inv_line_id = ?, value = ?, unit_cost = ? WHERE id = ?').run(docId, il[i].id, il[i].value, C.ucost(il[i].value, il[i].base_qty), lineId);
          actual = C.add(actual, il[i].value);
        });
      }
      const rounding = C.sub(r.stock, actual);
      // قيد التصنيع: التحميل على أساس الكمية، الهالك غير الطبيعي، وفرق التقريب (إن وجد)
      const jl = [];
      for (const x of r.ohOps) {
        jl.push(C.line('wip', o.wip_account_id, 'debit', x.amount, occ(o)));
        jl.push(C.line('overhead', C.settingAcc('overhead_applied_account_id', 'overhead_applied'), 'credit', x.amount, C.wcRow(x.op.work_center_id).cost_center_id || occ(o)));
      }
      if (!D.isZero(r.abnormalValue)) {
        jl.push(C.line('abnormal', C.settingAcc('abnormal_scrap_account_id', 'abnormal'), 'debit', r.abnormalValue, occ(o)));
        jl.push(C.line('wip', o.wip_account_id, 'credit', r.abnormalValue, occ(o)));
      }
      if (!D.isZero(rounding)) {
        const va = C.varianceAccountFor(o.product_item_id);
        const pos = D.gt(rounding, '0'); const a = D.canonical(D.abs(rounding));
        jl.push(C.line('variance', va, pos ? 'debit' : 'credit', a, occ(o)));
        jl.push(C.line('wip', o.wip_account_id, pos ? 'credit' : 'debit', a, occ(o)));
      }
      const j = jl.length ? C.J.postJournal(ctx, { sourceKind: 'receipt', sourceId: id, branchId: o.branch_id, date, description: `استلام إنتاج ${num.number} — ${o.number}`, lines: jl }) : null;
      // دفتر WIP
      for (const x of r.ohOps) C.wipMove({ orderId: o.id, date, stageId: x.op.stage_id, element: 'overhead', sourceKind: 'receipt', sourceId: id, amount: x.amount });
      for (const l of rcLines(id)) {
        if (l.quality === 'damaged') continue;
        C.wipMove({ orderId: o.id, date, stageId: v.stageId ?? null, element: l.kind === 'by_product' ? 'byproduct' : l.kind === 'scrap' ? 'scrap' : 'output', sourceKind: 'receipt', sourceId: id,
          amount: C.neg(l.value), qty: l.kind === 'main' ? C.neg(l.qty) : '0' });
      }
      if (!D.isZero(r.abnormalValue) || !D.isZero(r.abnormal)) C.wipMove({ orderId: o.id, date, stageId: v.stageId ?? null, element: 'abnormal', sourceKind: 'receipt', sourceId: id, amount: C.neg(r.abnormalValue), qty: C.neg(r.abnormal) });
      if (!D.isZero(rounding)) C.wipMove({ orderId: o.id, date, stageId: v.stageId ?? null, element: 'variance', sourceKind: 'receipt', sourceId: id, amount: C.neg(rounding) });
      C.assertWipNonNegative(o.id, date);
      const period = services.fiscal.assertOpen(date);
      db.prepare('UPDATE mfg_receipts SET number = ?, series_id = ?, fiscal_period_id = ?, stock_value = ?, rounding = ?, journal_id = ? WHERE id = ?')
        .run(num.number, num.seriesId, period.id, actual, rounding, j ? j.journalId : null, id);
      O.refreshStatus(o.id);
      audit.fromCtx(ctx, { action: 'manufacturing.receipt_posted', source: 'manufacturing', entityType: 'mfg_receipt', entityId: id, details: { number: num.number, order: o.number, good: r.goodMain, damaged: r.damaged,
        abnormal: r.abnormal, relieved: r.share, stockValue: actual, abnormalValue: r.abnormalValue, byproductValue: r.Vbp, unitCost: r.unitCost, final: r.final, inventoryDocs: invDocs,
        glNumber: j ? j.glNumber : null, ...(over ? { overReason } : {}) } });
      return { id, number: num.number, relieved: r.share, stockValue: actual, abnormalValue: r.abnormalValue, unitCost: r.unitCost, inventoryDocs: invDocs, glNumber: j ? j.glNumber : null };
    });
  }
  function reverseReceipt(ctx, id, body = {}) {
    C.need(ctx, 'mfg_receipts.reverse');
    const reason = C.reason(body.reason);
    return C.once(ctx, body.idempotencyKey, 'receipt.reverse', () => {
      const rc = rcRow(id);
      if (!rc || !ctx.access.branchAllowed(rc.branch_id)) fail(404, 'NOT_FOUND', 'غير موجود');
      if (rc.status !== 'posted') fail(409, 'NOT_POSTED', 'المستند غير مرحّل');
      const o = O.orderRow(rc.order_id);
      if (o.status === 'closed') fail(409, 'ORDER_CLOSED', 'أمر الإنتاج مغلق؛ أعد فتحه أولًا', { number: o.number });
      const later = db.prepare("SELECT number FROM mfg_receipts WHERE order_id = ? AND status = 'posted' AND id > ? ORDER BY id DESC LIMIT 1").get(o.id, id);
      if (later) fail(409, 'RECEIPT_NOT_LAST', 'اعكس الاستلامات اللاحقة أولًا (الأحدث فالأقدم)', { receipt: later.number });
      const date = C.reversalDate(body.date, rc.receipt_date);
      C.preflight(ctx, rc.branch_id, date);
      const invRev = [];
      for (const r of db.prepare('SELECT DISTINCT inv_doc_id d FROM mfg_receipt_lines WHERE receipt_id = ? AND inv_doc_id IS NOT NULL').all(id)) invRev.push(inv().reverse(ctx, r.d, { reason, date }, { internal: true }).number);
      const j = rc.journal_id ? C.J.reverseJournal(ctx, rc.journal_id, { date, description: `عكس ${rc.number}` }) : null;
      C.reverseWip('receipt', id, date);
      db.prepare(`UPDATE mfg_receipts SET status = 'reversed', reversal_journal_id = ?, reversed_by = ?, reversed_at = ${C.stamp}, reversal_date = ?, reversal_reason = ? WHERE id = ?`).run(j ? j.journalId : null, ctx.user.id, date, reason, id);
      O.refreshStatus(o.id);
      audit.fromCtx(ctx, { action: 'manufacturing.receipt_reversed', source: 'manufacturing', entityType: 'mfg_receipt', entityId: id, details: { number: rc.number, order: o.number, reason, date, inventoryReversals: invRev } });
      return { id, number: rc.number, inventoryReversals: invRev, glNumber: j ? j.glNumber : null };
    });
  }
  function getReceipt(ctx, id) {
    C.need(ctx, 'mfg_receipts.view');
    const rc = rcRow(id);
    if (!rc || !ctx.access.branchAllowed(rc.branch_id)) fail(404, 'NOT_FOUND', 'غير موجود');
    const o = O.orderRow(rc.order_id);
    return { id: rc.id, number: rc.number, status: rc.status, orderId: o.id, orderNumber: o.number, product: BOM.itemBrief(o.product_item_id), date: rc.receipt_date, stage: C.brief('mfg_stages', rc.stage_id),
      isFinal: rc.is_final === 1, processedQty: rc.processed_qty, goodQty: rc.good_qty, damagedQty: rc.damaged_qty, normalSpoilageQty: rc.normal_spoilage_qty, abnormalQty: rc.abnormal_qty,
      wipBefore: rc.wip_before, appliedOverhead: rc.applied_overhead, relieved: rc.relieved, byproductValue: rc.byproduct_value, jointCost: rc.joint_cost, abnormalValue: rc.abnormal_value,
      stockValue: rc.stock_value, rounding: rc.rounding, unitCost: rc.unit_cost, stdUnitCost: rc.std_unit_cost, detail: JSON.parse(rc.cost_detail), overReason: rc.over_reason, notes: rc.notes,
      glNumber: C.J.journalNumber(rc.journal_id), gl: C.J.glOf(rc.journal_id), reversalReason: rc.reversal_reason, createdBy: C.userName(rc.created_by), createdAt: rc.created_at,
      lines: rcLines(id).map((l) => ({ id: l.id, lineNo: l.line_no, kind: l.kind, quality: l.quality, itemId: l.item_id, item: BOM.itemBrief(l.item_id), qty: l.qty, warehouse: C.brief('inv_warehouses', l.warehouse_id),
        batchNo: l.batch_no, expiryDate: l.expiry_date, value: l.value, unitCost: l.unit_cost, inventoryDoc: l.inv_doc_id ? db.prepare('SELECT id, number, gl_number glNumber FROM inv_documents WHERE id = ?').get(l.inv_doc_id) : null })),
      history: C.history('mfg_receipt', id) };
  }
  function listReceipts(ctx, q = {}) {
    C.need(ctx, 'mfg_receipts.view');
    const bf = ctx.access.sqlFilter('r.branch_id', q.branchId);
    const w = [bf.sql]; const p = [...bf.params];
    if (q.orderId) { w.push('r.order_id = ?'); p.push(C.idOf(q.orderId, 'orderId')); }
    if (q.from) { w.push('r.receipt_date >= ?'); p.push(C.date(q.from, 'from')); }
    if (q.to) { w.push('r.receipt_date <= ?'); p.push(C.date(q.to, 'to')); }
    return { items: db.prepare(`SELECT r.*, o.number order_number, i.code item_code FROM mfg_receipts r JOIN mfg_orders o ON o.id = r.order_id JOIN inv_items i ON i.id = o.product_item_id
      WHERE ${w.join(' AND ')} ORDER BY r.id DESC LIMIT 2000`).all(...p).map((r) => ({ id: r.id, number: r.number, status: r.status, orderId: r.order_id, orderNumber: r.order_number, productCode: r.item_code,
      date: r.receipt_date, goodQty: r.good_qty, damagedQty: r.damaged_qty, abnormalQty: r.abnormal_qty, stockValue: r.stock_value, abnormalValue: r.abnormal_value, byproductValue: r.byproduct_value,
      unitCost: r.unit_cost, stdUnitCost: r.std_unit_cost, isFinal: r.is_final === 1 })) };
  }

  // ── الإقفال وإعادة الفتح ──
  function close(ctx, id, body = {}) {
    C.need(ctx, 'mfg_orders.close'); C.need(ctx, 'mfg_costing.approve');
    return C.once(ctx, body.idempotencyKey, 'order.close', () => {
      const o = O.getRow(ctx, id);
      if (o.status === 'closed') fail(409, 'ORDER_CLOSED', 'أمر الإنتاج مغلق بالفعل', { number: o.number });
      if (!['completed', 'partial', 'in_progress'].includes(o.status)) fail(409, 'ORDER_NOT_COMPLETED', 'الإقفال لأمر منفَّذ؛ الأمر بلا حركات يُلغى', { status: o.status });
      const reason = C.reason(body.reason, 'reason', { required: false });
      if (o.status !== 'completed' && !reason) fail(409, 'SHORT_CLOSE_REASON_REQUIRED', 'إقفال أمر لم يكتمل يتطلب سببًا');
      const drafts = O.activity(id).drafts;
      if (drafts) fail(409, 'ORDER_HAS_DRAFTS', 'للأمر مستندات صرف/مرتجع مسودة؛ رحّلها أو ألغِها أولًا', { drafts });
      const last = db.prepare('SELECT max(move_date) d FROM mfg_wip_moves WHERE order_id = ?').get(id).d;
      const date = C.date(body.date || C.today(), 'date');
      if (last && date < last) fail(409, 'CLOSE_DATE', 'تاريخ الإقفال لا يسبق آخر حركة على الأمر', { lastMovement: last });
      C.preflight(ctx, o.branch_id, date);
      const B = C.wipBalance(id);
      let j = null;
      if (!D.isZero(B)) {
        const va = C.varianceAccountFor(o.product_item_id);
        const pos = D.gt(B, '0'); const a = D.canonical(D.abs(B));
        j = C.J.postJournal(ctx, { sourceKind: 'close', sourceId: id, branchId: o.branch_id, date, description: `إقفال أمر إنتاج ${o.number}`,
          lines: [C.line('variance', va, pos ? 'debit' : 'credit', a, occ(o)), C.line('wip', o.wip_account_id, pos ? 'credit' : 'debit', a, occ(o))] });
        C.wipMove({ orderId: id, date, stageId: null, element: 'variance', sourceKind: 'close', sourceId: id, amount: C.neg(B) });
      }
      db.prepare(`UPDATE mfg_orders SET status = 'closed', closed_by = ?, closed_at = ${C.stamp}, close_date = ?, close_reason = ?, close_journal_id = ?, close_variance = ? WHERE id = ?`)
        .run(ctx.user.id, date, reason, j ? j.journalId : null, D.canonical(B), id);
      const vr = variances(ctx, id, { skipPerm: true });
      audit.fromCtx(ctx, { action: 'manufacturing.order_closed', source: 'manufacturing', entityType: 'mfg_order', entityId: id, details: { number: o.number, variance: D.canonical(B), reason, date,
        glNumber: j ? j.glNumber : null, totalVariance: vr.totals.total } });
      return { id, number: o.number, variance: D.canonical(B), glNumber: j ? j.glNumber : null };
    });
  }
  function reopen(ctx, id, body = {}) {
    C.need(ctx, 'mfg_orders.reverse');
    const reason = C.reason(body.reason);
    return C.once(ctx, body.idempotencyKey, 'order.reopen', () => {
      const o = O.getRow(ctx, id);
      if (o.status !== 'closed') fail(409, 'ORDER_NOT_CLOSED', 'أمر الإنتاج غير مغلق');
      const date = C.reversalDate(body.date, o.close_date);
      C.preflight(ctx, o.branch_id, date);
      const j = o.close_journal_id ? C.J.reverseJournal(ctx, o.close_journal_id, { date, description: `إعادة فتح ${o.number}` }) : null;
      C.reverseWip('close', id, date);
      db.prepare("UPDATE mfg_orders SET status = 'completed', close_journal_id = NULL, close_variance = '0', updated_at = " + C.stamp + ' WHERE id = ?').run(id);
      O.refreshStatus(id);
      audit.fromCtx(ctx, { action: 'manufacturing.order_reopened', source: 'manufacturing', entityType: 'mfg_order', entityId: id, details: { number: o.number, reason, date, glNumber: j ? j.glNumber : null } });
      return { id, number: o.number, glNumber: j ? j.glNumber : null };
    });
  }

  // ── تحليل الانحرافات (المعياري مقابل الفعلي) ──
  /**
   * أساس المقارنة: الكمية السليمة المستلمة من المنتج الرئيسي (أو المخططة إن لم يُستلم شيء بعد — يُعلَّم).
   * المواد: سعر = الفعلي − الكمية الفعلية × السعر المعياري؛ كمية = (الفعلية − المعيارية للإنتاج الفعلي) × السعر المعياري.
   * العمالة/التشغيل: معدل = التكلفة الفعلية − الساعات الفعلية × المعدل المعياري؛ كفاءة = (الفعلية − المعيارية) × المعدل المعياري.
   * غير المباشرة: المحمّل الفعلي − المعياري للإنتاج الفعلي (لكل مرحلة). الهالك غير الطبيعي يظهر مستقلًا (معياريه صفر) لكنه جزء من انحرافات
 *   الكمية والكفاءة (استهلاك وحدات تالفة)، فلا يُضاف إلى المجموع مرة ثانية.
   * المجموع = التكلفة الفعلية − التكلفة المعيارية للإنتاج الفعلي (الأجزاء لا تُخلط: السعر منفصل عن الكمية).
   */
  function variances(ctx, id, { skipPerm = false } = {}) {
    if (!skipPerm) C.need(ctx, 'mfg_costing.view');
    const o = O.getRow(ctx, id);
    const rc = O.received(id);
    const basisPlanned = D.isZero(rc.good);
    const basis = basisPlanned ? o.qty_planned : rc.good;
    const stage = (sid) => C.brief('mfg_stages', sid);
    const cc = C.brief('cost_centers', o.cost_center_id);
    const reason = o.close_reason || null;
    const row = (type, extra, std, actual) => {
      const diff = C.sub(actual, std);
      return { type, orderId: o.id, orderNumber: o.number, costCenter: cc, reason, ...extra, std, actual, diff, pct: D.isZero(std) ? null : D.commit(D.div(D.mul(diff, '100'), std), 'rate') };
    };
    const rows = [];
    const mats = O.materialsView(o);
    for (const m of mats) {
      const aq = m.net; const av = m.netValue;
      const sp = m.extra ? (D.isZero(aq) ? '0' : C.ucost(av, aq)) : m.stdUnitCost;
      const sq = m.extra ? '0' : C.qtyc(D.mul(m.qtyPerUnit, basis));
      const stdAtActualQty = C.amt(D.mul(aq, sp));
      const stdAllowed = C.amt(D.mul(sq, sp));
      rows.push(row('material_price', { element: 'material', item: m.item, stage: m.stage, qtyStd: sq, qtyActual: aq, priceStd: sp, priceActual: D.isZero(aq) ? null : C.ucost(av, aq) }, stdAtActualQty, av));
      rows.push(row('material_qty', { element: 'material', item: m.item, stage: m.stage, qtyStd: sq, qtyActual: aq, priceStd: sp }, stdAllowed, stdAtActualQty));
    }
    const ops = O.operationsOf(id);
    const timeBy = (where, ...a) => db.prepare(`SELECT dec_sum(labor_hours) lh, dec_sum(labor_cost) lc, dec_sum(machine_hours) mh, dec_sum(machine_cost) mc FROM mfg_time_entries WHERE status = 'posted' AND order_id = ? AND ${where}`).get(id, ...a);
    for (const op of ops) {
      const t = timeBy('operation_id = ?', op.id);
      const sh = C.qtyc(D.mul(op.labor_per_unit, basis)); const smh = C.qtyc(D.mul(op.machine_per_unit, basis));
      const lh = t.lh || '0'; const lc = t.lc || '0'; const mh = t.mh || '0'; const mc = t.mc || '0';
      const ex = { element: 'labor', stage: stage(op.stage_id), workCenter: C.brief('mfg_work_centers', op.work_center_id), hoursStd: sh, hoursActual: lh, rateStd: op.labor_rate };
      rows.push(row('labor_rate', ex, C.amt(D.mul(lh, op.labor_rate)), lc));
      rows.push(row('labor_efficiency', ex, C.amt(D.mul(sh, op.labor_rate)), C.amt(D.mul(lh, op.labor_rate))));
      const em = { element: 'machine', stage: stage(op.stage_id), workCenter: C.brief('mfg_work_centers', op.work_center_id), hoursStd: smh, hoursActual: mh, rateStd: op.machine_rate };
      rows.push(row('machine_rate', em, C.amt(D.mul(mh, op.machine_rate)), mc));
      rows.push(row('machine_efficiency', em, C.amt(D.mul(smh, op.machine_rate)), C.amt(D.mul(mh, op.machine_rate))));
    }
    const un = timeBy('operation_id IS NULL');
    if (un.lc && !D.isZero(C.add(un.lc, un.mc))) {
      rows.push(row('labor_efficiency', { element: 'labor', stage: null, unplanned: true, hoursStd: '0', hoursActual: un.lh || '0' }, '0', un.lc || '0'));
      rows.push(row('machine_efficiency', { element: 'machine', stage: null, unplanned: true, hoursStd: '0', hoursActual: un.mh || '0' }, '0', un.mc || '0'));
    }
    // غير المباشرة لكل مرحلة: المعياري للإنتاج الفعلي مقابل المحمّل الفعلي
    const stdOh = new Map();
    for (const op of ops) {
      const lab = D.mul(op.labor_per_unit, op.labor_rate);
      const perUnit = op.overhead_basis === 'labor_hours' ? D.mul(op.labor_per_unit, op.overhead_rate) : op.overhead_basis === 'machine_hours' ? D.mul(op.machine_per_unit, op.overhead_rate)
        : op.overhead_basis === 'labor_cost_pct' ? D.div(D.mul(lab, op.overhead_rate), '100') : op.overhead_basis === 'output_qty' ? op.overhead_rate : '0';
      stdOh.set(op.stage_id, C.add(stdOh.get(op.stage_id), C.amt(D.mul(perUnit, basis))));
    }
    const appliedOh = new Map(db.prepare("SELECT stage_id, dec_sum(amount) a FROM mfg_wip_moves WHERE order_id = ? AND element = 'overhead' GROUP BY stage_id").all(id).map((r) => [r.stage_id, r.a]));
    for (const sid of new Set([...stdOh.keys(), ...appliedOh.keys()])) rows.push(row('overhead', { element: 'overhead', stage: stage(sid) }, stdOh.get(sid) || '0', appliedOh.get(sid) || '0'));
    const ab = db.prepare("SELECT dec_sum(abnormal_value) v, dec_sum(abnormal_qty) q, dec_sum(damaged_qty) d, dec_sum(normal_spoilage_qty) n FROM mfg_receipts WHERE order_id = ? AND status = 'posted'").get(id);
    rows.push(row('scrap', { element: 'scrap', damagedQty: ab.d || '0', normalQty: ab.n || '0', abnormalQty: ab.q || '0' }, '0', ab.v || '0'));
    const sumT = (types) => C.sumOf(rows.filter((r) => types.includes(r.type)), 'diff');
    const totals = { materialPrice: sumT(['material_price']), materialQty: sumT(['material_qty']), laborRate: sumT(['labor_rate']), laborEfficiency: sumT(['labor_efficiency']),
      machineRate: sumT(['machine_rate']), machineEfficiency: sumT(['machine_efficiency']), overhead: sumT(['overhead']) };
    // المجموع = التكلفة الفعلية − المعيارية للإنتاج الفعلي؛ الهالك غير الطبيعي تحليل لجزء من انحرافات الكمية/الكفاءة (معلوماتي، لا يُضاف مرتين)
    totals.total = C.sumOf(Object.values(totals));
    totals.scrap = sumT(['scrap']);
    return { orderId: o.id, orderNumber: o.number, product: BOM.itemBrief(o.product_item_id), basis, basisPlanned, stdUnitCost: o.std_unit_cost, rows, totals };
  }

  /** بطاقة تكلفة الأمر: عناصر التكلفة الفعلية، المحوَّل للنواتج، الهالك، الإقفال، الرصيد، تكلفة الوحدة الفعلية والمعيارية، والمراحل. */
  function costSheet(ctx, id, { asOf = null } = {}) {
    C.need(ctx, 'mfg_costing.view');
    const o = O.getRow(ctx, id);
    const el = O.wipByElement(id, asOf);
    const g = (k) => el[k] || '0';
    const added = { material: g('material'), labor: g('labor'), machine: g('machine'), overhead: g('overhead') };
    const totalAdded = C.sumOf(Object.values(added));
    const rc = O.received(id);
    const mainOut = db.prepare(`SELECT dec_sum(l.value) v, dec_sum(l.qty) q FROM mfg_receipt_lines l JOIN mfg_receipts r ON r.id = l.receipt_id WHERE r.order_id = ? AND r.status = 'posted' AND l.kind = 'main' AND l.quality <> 'damaged'`).get(id);
    const std = o.std_snapshot ? JSON.parse(o.std_snapshot) : null;
    return {
      orderId: o.id, orderNumber: o.number, status: o.status, product: BOM.itemBrief(o.product_item_id), qtyPlanned: o.qty_planned, received: rc, added, totalAdded,
      relieved: { output: C.neg(g('output')), byproduct: C.neg(g('byproduct')), scrap: C.neg(g('scrap')), abnormal: C.neg(g('abnormal')), variance: C.neg(g('variance')) },
      wipBalance: C.wipBalance(id, { asOf }), mainValue: mainOut.v || '0', actualUnitCost: mainOut.q && !D.isZero(mainOut.q) ? C.ucost(mainOut.v, mainOut.q) : null,
      stdUnitCost: o.std_unit_cost, std, stdOfActual: o.std_unit_cost && !D.isZero(rc.good) ? C.amt(D.mul(o.std_unit_cost, rc.good)) : null, closeVariance: o.close_variance,
      byStage: db.prepare(`SELECT stage_id, element, dec_sum(amount) a FROM mfg_wip_moves WHERE order_id = ?${asOf ? ' AND move_date <= ?' : ''} GROUP BY stage_id, element ORDER BY stage_id`).all(id, ...(asOf ? [asOf] : []))
        .reduce((m, r) => { const k = r.stage_id || 0; const x = m.find((y) => y.k === k) || (m.push({ k, stage: C.brief('mfg_stages', r.stage_id), elements: {}, balance: '0' }), m[m.length - 1]); x.elements[r.element] = r.a; x.balance = C.add(x.balance, r.a); return m; }, [])
        .map(({ k, ...x }) => x),
    };
  }

  return { compute, preview, createReceipt, reverseReceipt, getReceipt, listReceipts, close, reopen, variances, costSheet, QUALITY, LINE_KINDS };
}

module.exports = { createCosting };
