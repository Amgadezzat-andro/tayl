'use strict';
const { inTransaction } = require('../../core/db');
const { validator } = require('../../core/validate');

/**
 * فواتير المبيعات والإشعارات المدينة والدائنة والأرصدة الافتتاحية للعملاء.
 *  - المسودة لا تؤثر على الأستاذ أو رصيد العميل أو المخزون. المعتمدة (عند تفعيل الاعتماد) لا تتغير قيمها.
 *  - الترحيل ذري (معاملة واحدة): الرقم، صرف المخزون (عند الحاجة) عبر المحرك، نقل تكلفة التسليم من البضاعة المسلّمة غير المفوترة،
 *    القيد عبر services.ledger.post()، حركة الحساب الفرعي للعميل، وتحصيل البيع النقدي عبر سند القبض القائم في الخزينة.
 *  - القيد (فاتورة): العملاء مدين (الصافي) ← المبيعات دائن (الإجمالي قبل الخصم) + الخصم المسموح مدين + ضريبة المخرجات دائن،
 *    وتكلفة المبيعات مدين ← البضاعة المسلّمة غير المفوترة دائن (للسطور المسلّمة). المبلغ الأساسي يُحسب مرة واحدة ويوزَّع
 *    على الوعاء والضريبة (decimal.allocate)، والخصم بسعر المستند، فيتزن القيد بالضبط.
 *  - المرحّلة لا تُعدَّل (trigger): التصحيح بالعكس (مرة واحدة، في فترة مفتوحة) أو بإشعار دائن/مدين مرتبط.
 */
const KINDS = ['invoice', 'credit_note', 'debit_note'];
const SERIES = { invoice: 'sal_invoice', credit_note: 'sal_credit_note', debit_note: 'sal_debit_note' };
const PERM = (kind, a) => (kind === 'invoice' ? `sales_invoices.${a}` : `sales_notes.${a}`);
const LABEL = { invoice: 'فاتورة مبيعات', credit_note: 'إشعار دائن لعميل', debit_note: 'إشعار مدين لعميل' };

function createInvoices(services, C, O, ST, X) {
  const { db, audit } = services;
  const { fail, need, D } = C;
  const bad = (n, c) => C.field(n, c);
  const row = (id) => db.prepare('SELECT * FROM sal_invoices WHERE id = ?').get(id);
  function visible(ctx, id) {
    const i = row(id);
    if (!i || !ctx.access.branchAllowed(i.branch_id) || !C.customerVisible(ctx, C.customerRow(i.customer_id))) fail(404, 'NOT_FOUND', 'غير موجود');
    return i;
  }
  /** المستحق = الإجمالي − التسويات الفعالة (لا رصيد مخزن). للإشعار الدائن: غير المستخدم من الإشعار. */
  function outstanding(inv) {
    if (inv.status !== 'posted') return '0';
    if (inv.kind === 'credit_note') return X.receipts.sourceRemaining({ creditId: inv.id });
    const s = db.prepare('SELECT dec_sum(amount) a FROM sal_settlements WHERE invoice_id = ? AND reversed = 0').get(inv.id).a || '0';
    return D.canonical(D.sub(inv.total, s));
  }
  /** الحالة المعروضة: مدفوعة جزئيًا/بالكامل من المستحق (لا حقل مخزن). */
  function displayStatus(inv) {
    if (inv.status !== 'posted' || inv.kind === 'credit_note') return inv.status;
    const o = outstanding(inv);
    if (D.isZero(o)) return 'paid';
    if (D.lt(o, inv.total)) return 'partial';
    return 'posted';
  }

  // ── المسودة ──
  function parse(body, partial) {
    const d = validator(body, { partial }).oneOf('kind', KINDS).bool('isOpening').id('customerId', { required: !partial }).id('branchId', { required: !partial })
      .str('invoiceDate', { required: !partial, pattern: C.DATE_RE }).str('dueDate', { pattern: C.DATE_RE }).id('currencyId').id('paymentTermId').oneOf('saleType', ['credit', 'cash'])
      .id('cashTreasuryId').id('warehouseId').id('costCenterId').id('orderId').id('relatedInvoiceId').str('customerRef', { max: 60 }).str('reason', { min: 3, max: 500, multiline: true })
      .str('directReason', { min: 3, max: 500, multiline: true }).str('creditReason', { min: 3, max: 500, multiline: true }).str('overReason', { min: 3, max: 500, multiline: true })
      .str('notes', { max: 1000, multiline: true }).done();
    if (body.headerDiscount !== undefined) d.headerDiscount = C.dec(body.headerDiscount || '0', 'amount', 'headerDiscount');
    if (!partial || body.lines !== undefined) d.lines = O.parseLines(body.lines, { invoice: true });
    return d;
  }
  function checkLinks(ctx, inv, rows) {
    const st = C.settings();
    let orderId = inv.order_id;
    let deliveryId = null;
    rows.forEach((r, i) => C.atLine(i + 1, () => {
      if (inv.kind !== 'invoice' || inv.is_opening) { if (r.orderLineId || r.deliveryLineId || r.deliverLater) throw bad('orderLineId', 'NOT_ALLOWED'); return; }
      if (r.deliveryLineId) {
        const dl = db.prepare('SELECT dl.*, d.status, d.customer_id, d.invoice_id, d.order_id FROM sal_delivery_lines dl JOIN sal_deliveries d ON d.id = dl.delivery_id WHERE dl.id = ?').get(r.deliveryLineId);
        if (!dl || dl.status !== 'posted' || dl.invoice_id) throw bad('deliveryLineId', 'NOT_FOUND');
        if (dl.customer_id !== inv.customer_id) fail(409, 'DELIVERY_CUSTOMER', 'مستند التسليم لعميل آخر');
        if (r.itemId !== dl.item_id) throw bad('itemId', 'NOT_DELIVERY_ITEM');
        if (r.lineKind !== 'item') throw bad('deliveryLineId', 'NOT_ALLOWED');
        if (r.orderLineId && r.orderLineId !== dl.order_line_id) throw bad('orderLineId', 'NOT_DELIVERY_LINE');
        r.orderLineId = dl.order_line_id || null;
        deliveryId = deliveryId || dl.delivery_id;
      }
      if (r.orderLineId) {
        const ol = db.prepare('SELECT ol.*, o.customer_id, o.status FROM sal_order_lines ol JOIN sal_orders o ON o.id = ol.order_id WHERE ol.id = ?').get(r.orderLineId);
        if (!ol) throw bad('orderLineId', 'NOT_FOUND');
        if (ol.customer_id !== inv.customer_id) fail(409, 'ORDER_CUSTOMER', 'أمر البيع لعميل آخر');
        if (!r.deliveryLineId && !['approved', 'in_progress', 'partial'].includes(ol.status)) fail(409, 'ORDER_NOT_OPEN', 'أمر البيع غير مفتوح للتنفيذ', { status: ol.status });
        if ((ol.item_id || null) !== (r.itemId || null)) throw bad('itemId', 'NOT_ORDER_ITEM');
        if (orderId && orderId !== ol.order_id) throw bad('orderLineId', 'OTHER_ORDER');
        orderId = ol.order_id;
      }
      if (r.deliverLater) {
        if (st.allow_invoice_before_delivery !== 1) fail(409, 'INVOICE_BEFORE_DELIVERY_DISABLED', 'الفوترة قبل التسليم غير مسموحة وفق الإعدادات');
        if (r.lineKind !== 'item') throw bad('deliverLater', 'NOT_STOCK_ITEM');
        if (r.deliveryLineId) throw bad('deliverLater', 'NOT_ALLOWED');
      }
    }));
    return { orderId, deliveryId };
  }
  function save(ctx, id, body) {
    const partial = id != null;
    const d = parse(body, partial);
    return inTransaction(db, () => {
      const o = partial ? visible(ctx, id) : null;
      if (o && o.status !== 'draft') fail(409, 'NOT_DRAFT', 'الفاتورة ليست مسودة؛ المعتمدة تُعاد إلى مسودة والمرحّلة تُعكس');
      const kind = o ? o.kind : d.kind || 'invoice';
      need(ctx, PERM(kind, 'create'));
      const isOpening = o ? o.is_opening === 1 : !!d.isOpening;
      if (isOpening) need(ctx, 'sales_invoices.opening');
      if (isOpening && kind === 'debit_note') throw bad('isOpening', 'NOT_ALLOWED');
      const pick = (k, col, def = null) => (k in d ? d[k] : o ? o[col] : def);
      const n = { customer_id: pick('customerId', 'customer_id'), branch_id: pick('branchId', 'branch_id'), invoice_date: pick('invoiceDate', 'invoice_date'), currency_id: pick('currencyId', 'currency_id'),
        payment_term_id: 'paymentTermId' in d ? d.paymentTermId : o ? o.payment_term_id : undefined, sale_type: pick('saleType', 'sale_type', 'credit'), cash_treasury_id: pick('cashTreasuryId', 'cash_treasury_id'),
        warehouse_id: pick('warehouseId', 'warehouse_id'), cost_center_id: pick('costCenterId', 'cost_center_id'), order_id: pick('orderId', 'order_id'), related_invoice_id: pick('relatedInvoiceId', 'related_invoice_id'),
        due_date: pick('dueDate', 'due_date'), customer_ref: pick('customerRef', 'customer_ref'), reason: pick('reason', 'reason'), direct_reason: pick('directReason', 'direct_reason'),
        credit_reason: pick('creditReason', 'credit_reason'), over_reason: pick('overReason', 'over_reason'), notes: pick('notes', 'notes') };
      C.branchOk(ctx, n.branch_id);
      const c = C.assertCustomer(ctx, n.customer_id, n.branch_id);
      if (n.currency_id == null) n.currency_id = c.currency_id;
      if (n.payment_term_id === undefined) n.payment_term_id = c.payment_term_id;
      if (n.payment_term_id != null) services.paymentTerms.assertUsable(n.payment_term_id, ctx);
      if (n.cost_center_id != null) services.costCenters.assertUsable(n.cost_center_id, ctx);
      if (!isOpening && n.due_date && n.due_date < n.invoice_date) throw bad('dueDate', 'BEFORE_INVOICE');
      services.ledger.assertDraftable(ctx, n.branch_id, n.invoice_date);
      if (kind !== 'invoice') { n.sale_type = 'credit'; n.cash_treasury_id = null; n.order_id = null; }
      if (n.sale_type === 'cash') {
        if (isOpening) throw bad('saleType', 'NOT_ALLOWED');
        if (!n.cash_treasury_id) throw bad('cashTreasuryId', 'REQUIRED');
        const t = db.prepare('SELECT * FROM treasuries WHERE id = ?').get(n.cash_treasury_id);
        if (!t || !ctx.access.branchAllowed(t.branch_id)) throw bad('cashTreasuryId', 'NOT_FOUND');
        if (t.currency_id !== n.currency_id) fail(409, 'TREASURY_CURRENCY', 'عملة الخزينة تختلف عن عملة الفاتورة');
        if (t.branch_id !== n.branch_id) fail(409, 'TREASURY_BRANCH', 'الخزينة تتبع فرعًا آخر');
      } else n.cash_treasury_id = null;
      if (n.warehouse_id != null) O.checkWarehouse(ctx, n.warehouse_id, n.branch_id);
      if (n.related_invoice_id != null) {
        if (kind === 'invoice') throw bad('relatedInvoiceId', 'NOT_ALLOWED');
        const ri = visible(ctx, n.related_invoice_id);
        if (ri.kind !== 'invoice' || ri.status !== 'posted' || ri.customer_id !== c.id) throw bad('relatedInvoiceId', 'NOT_POSTED_INVOICE');
        if (ri.currency_id !== n.currency_id) fail(409, 'ALLOCATION_CURRENCY', 'عملة الإشعار تختلف عن عملة الفاتورة الأصلية');
      }
      const rate = C.rateFor(ctx, n.currency_id, n.invoice_date, body);
      const lines = d.lines || db.prepare('SELECT * FROM sal_invoice_lines WHERE invoice_id = ? ORDER BY line_no').all(id).map((l) => ({ lineKind: l.line_kind, itemId: l.item_id, description: l.description,
        unitId: l.unit_id, qty: l.qty, unitPrice: l.unit_price, discountPct: l.discount_pct, discount: D.isZero(l.discount_pct) && !D.isZero(l.discount) ? l.discount : null, taxCodeId: l.tax_code_id,
        accountId: l.account_id, costCenterId: l.cost_center_id, notes: l.notes, orderLineId: l.order_line_id, deliveryLineId: l.delivery_line_id, deliverLater: l.deliver_later === 1 }));
      const hd = 'headerDiscount' in d ? d.headerDiscount : o ? o.header_discount : '0';
      const built = O.buildLines(ctx, lines, { code: rate.code, headerDiscount: hd, kind, isOpening });
      const links = checkLinks(ctx, { ...n, kind, is_opening: isOpening ? 1 : 0, customer_id: c.id }, built.rows);
      if (links.orderId) { const ord = O.oVisible(ctx, links.orderId); if (ord.customer_id !== c.id) fail(409, 'ORDER_CUSTOMER', 'أمر البيع لعميل آخر'); }
      const t = built.totals;
      const head = { kind, is_opening: isOpening ? 1 : 0, branch_id: n.branch_id, customer_id: c.id, order_id: links.orderId ?? n.order_id ?? null, delivery_id: links.deliveryId,
        related_invoice_id: n.related_invoice_id ?? null, invoice_date: n.invoice_date, due_date: n.due_date ?? null, currency_id: n.currency_id, rate: rate.rate, rate_id: rate.rateId,
        rate_source: rate.rateSource, rate_reason: rate.rateReason, payment_term_id: n.payment_term_id ?? null,
        terms_snapshot: n.payment_term_id ? JSON.stringify(services.paymentTerms.snapshot(n.payment_term_id)) : null, sale_type: n.sale_type, cash_treasury_id: n.cash_treasury_id,
        warehouse_id: n.warehouse_id ?? null, cost_center_id: n.cost_center_id ?? null, customer_ref: n.customer_ref ?? null, reason: n.reason ?? null, direct_reason: n.direct_reason ?? null,
        credit_reason: n.credit_reason ?? null, over_reason: n.over_reason ?? null, notes: n.notes ?? null, header_discount: t.headerDiscount, gross: t.gross, discount: t.discount, net: t.net, tax: t.tax, total: t.total };
      let docId = id;
      if (o) {
        const cols = Object.keys(head);
        db.prepare(`UPDATE sal_invoices SET ${cols.map((k) => `${k} = ?`).join(', ')}, updated_by = ?, updated_at = ${C.stamp} WHERE id = ?`).run(...cols.map((k) => head[k]), ctx.user.id, id);
      } else {
        const cols = [...Object.keys(head), 'created_by', 'updated_by'];
        docId = Number(db.prepare(`INSERT INTO sal_invoices (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...Object.values(head), ctx.user.id, ctx.user.id).lastInsertRowid);
      }
      O.insertLines('sal_invoice_lines', 'invoice_id', docId, built.rows, (r) => ({ line_kind: r.lineKind, account_id: r.accountId ?? null, cost_center_id: r.costCenterId ?? null,
        order_line_id: r.orderLineId ?? null, delivery_line_id: r.deliveryLineId ?? null, deliver_later: r.deliverLater ? 1 : 0 }));
      if (head.order_id) O.refreshStatus(head.order_id);
      audit.fromCtx(ctx, { action: o ? 'sales.invoice_updated' : 'sales.invoice_created', source: 'sales', entityType: 'sal_invoice', entityId: docId,
        details: { kind, customer: c.code, total: t.total, currency: rate.code, lines: built.rows.length, saleType: n.sale_type, ...(isOpening ? { opening: true } : {}),
          ...(o ? { before: { total: o.total, customerId: o.customer_id, date: o.invoice_date } } : {}) } });
      return docId;
    });
  }
  /** مسودة فاتورة من مستند تسليم (أو أكثر): السطور المسلّمة غير المفوترة بأسعار أمر البيع. */
  function fromDeliveries(ctx, body) {
    const v = validator(body || {}).ids('deliveryIds', { required: true, max: 50 }).str('invoiceDate', { pattern: C.DATE_RE }).oneOf('saleType', ['credit', 'cash']).id('cashTreasuryId').done();
    const lines = []; let cust = null; let branch = null; let currency = null; let orderId = null;
    for (const did of v.deliveryIds) {
      const d = ST.deliveries.visible(ctx, did);
      if (d.status !== 'posted' || d.invoice_id) fail(409, 'DELIVERY_NOT_INVOICEABLE', 'مستند التسليم غير مرحّل أو تسليم لاحق لفاتورة');
      if (cust && cust !== d.customer_id) fail(409, 'DELIVERY_CUSTOMER', 'مستندات التسليم لعملاء مختلفين');
      cust = d.customer_id; branch = d.branch_id; orderId = orderId || d.order_id;
      const ord = d.order_id ? db.prepare('SELECT * FROM sal_orders WHERE id = ?').get(d.order_id) : null;
      if (ord) { if (currency && currency !== ord.currency_id) fail(409, 'ALLOCATION_CURRENCY', 'أوامر بعملات مختلفة'); currency = ord.currency_id; }
      for (const dl of db.prepare('SELECT * FROM sal_delivery_lines WHERE delivery_id = ? ORDER BY line_no').all(did)) {
        const open = C.gdniOpen(dl.id).qty;
        if (!D.gt(open, '0')) continue;
        const ol = dl.order_line_id ? db.prepare('SELECT * FROM sal_order_lines WHERE id = ?').get(dl.order_line_id) : null;
        const uq = C.inUnit(open, ol ? ol.factor : dl.factor, ol ? ol.unit_id : dl.unit_id, dl.item_id);
        const price = ol && uq.unitId !== ol.unit_id ? D.commit(D.div(ol.unit_price, ol.factor), 'unit_price') : ol ? ol.unit_price : '0';
        lines.push({ itemId: dl.item_id, unitId: uq.unitId, qty: uq.qty, unitPrice: price,
          discountPct: ol ? ol.discount_pct : '0', taxCodeId: ol ? ol.tax_code_id ?? undefined : undefined, accountId: ol ? ol.account_id ?? undefined : undefined,
          costCenterId: ol ? ol.cost_center_id ?? undefined : undefined, deliveryLineId: dl.id, ...(dl.order_line_id ? { orderLineId: dl.order_line_id } : {}) });
      }
    }
    if (!lines.length) fail(409, 'NOTHING_TO_INVOICE', 'لا كميات مسلّمة غير مفوترة');
    const clean = lines.map((l) => Object.fromEntries(Object.entries(l).filter(([, x]) => x !== undefined && x !== null)));
    return save(ctx, null, { kind: 'invoice', customerId: cust, branchId: branch, invoiceDate: v.invoiceDate || C.today(), ...(currency ? { currencyId: currency } : {}), ...(orderId ? { orderId } : {}),
      saleType: v.saleType || 'credit', ...(v.cashTreasuryId ? { cashTreasuryId: v.cashTreasuryId } : {}), lines: clean });
  }
  /** مسودة فاتورة من أمر بيع بالمتبقي غير المنفذ (السطور المخزنية تُصرف من الفاتورة أو تُسلَّم لاحقًا). */
  function fromOrder(ctx, orderId, body = {}) {
    const o = O.oVisible(ctx, orderId);
    if (!['approved', 'in_progress', 'partial'].includes(o.status)) fail(409, 'ORDER_NOT_OPEN', 'أمر البيع غير مفتوح للتنفيذ', { status: o.status });
    const later = body.deliverLater === true;
    const lines = db.prepare('SELECT * FROM sal_order_lines WHERE order_id = ? ORDER BY line_no').all(orderId).map((l) => ({ l, rem: O.track(l).remaining })).filter((x) => D.gt(x.rem, '0'))
      .map(({ l, rem }) => { const uq = C.inUnit(rem, l.factor, l.unit_id, l.item_id); return [l, uq]; }).map(([l, uq]) => Object.fromEntries(Object.entries({ itemId: l.item_id, description: l.description, unitId: uq.unitId, qty: uq.qty,
        unitPrice: uq.unitId !== l.unit_id ? D.commit(D.div(l.unit_price, l.factor), 'unit_price') : l.unit_price,
        discountPct: l.discount_pct, taxCodeId: l.tax_code_id, accountId: l.account_id, costCenterId: l.cost_center_id, orderLineId: l.id,
        deliverLater: later && l.item_id && C.itemRow(l.item_id).is_stock === 1 ? true : undefined }).filter(([, x]) => x !== undefined && x !== null)));
    if (!lines.length) fail(409, 'NOTHING_TO_INVOICE', 'لا كميات متبقية للفوترة في هذا الأمر');
    return save(ctx, null, { kind: 'invoice', customerId: o.customer_id, branchId: o.branch_id, invoiceDate: body.invoiceDate || C.today(), currencyId: o.currency_id, orderId,
      ...(o.payment_term_id ? { paymentTermId: o.payment_term_id } : {}), headerDiscount: D.isZero(o.header_discount) ? '0' : o.header_discount, saleType: body.saleType || 'credit',
      ...(body.cashTreasuryId ? { cashTreasuryId: body.cashTreasuryId } : {}), ...(o.warehouse_id ? { warehouseId: o.warehouse_id } : {}), ...(body.warehouseId ? { warehouseId: body.warehouseId } : {}),
      ...(o.rate_source === 'manual' ? { rate: o.rate, rateReason: o.rate_reason } : {}), lines });
  }
  function approve(ctx, id) {
    return inTransaction(db, () => {
      const i = visible(ctx, id);
      need(ctx, PERM(i.kind, 'approve'));
      if (i.status !== 'draft') fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
      C.approverCheck(ctx, i);
      if (!db.prepare('SELECT 1 FROM sal_invoice_lines WHERE invoice_id = ?').get(id)) fail(409, 'NO_LINES', 'المستند بلا سطور');
      db.prepare(`UPDATE sal_invoices SET status = 'approved', approved_by = ?, approved_at = ${C.stamp} WHERE id = ?`).run(ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'sales.invoice_approved', source: 'sales', entityType: 'sal_invoice', entityId: id, details: { kind: i.kind, total: i.total } });
      return id;
    });
  }
  function toDraft(ctx, id) {
    return inTransaction(db, () => {
      const i = visible(ctx, id);
      need(ctx, PERM(i.kind, 'create'));
      if (i.status !== 'approved') fail(409, 'INVALID_STATUS', 'المستند ليس معتمدًا');
      db.prepare(`UPDATE sal_invoices SET status = 'draft', approved_by = NULL, approved_at = NULL, updated_by = ?, updated_at = ${C.stamp} WHERE id = ?`).run(ctx.user.id, id);
      audit.fromCtx(ctx, { action: 'sales.invoice_returned_to_draft', source: 'sales', entityType: 'sal_invoice', entityId: id });
      return id;
    });
  }
  function cancel(ctx, id, body = {}) {
    const v = validator(body).str('reason', { min: 3, max: 500, multiline: true }).done();
    return inTransaction(db, () => {
      const i = visible(ctx, id);
      need(ctx, PERM(i.kind, 'create'));
      if (!['draft', 'approved'].includes(i.status)) fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
      db.prepare(`UPDATE sal_invoices SET status = 'cancelled', cancelled_by = ?, cancelled_at = ${C.stamp} WHERE id = ?`).run(ctx.user.id, id);
      if (i.order_id) O.refreshStatus(i.order_id);
      audit.fromCtx(ctx, { action: 'sales.invoice_cancelled', source: 'sales', entityType: 'sal_invoice', entityId: id, details: { kind: i.kind, reason: v.reason ?? null } });
      return id;
    });
  }

  // ── الترحيل ──
  function post(ctx, id, body = {}) {
    const i0 = visible(ctx, id);
    need(ctx, PERM(i0.kind, 'post'));
    return C.once(ctx, body.idempotencyKey, 'invoice.post', () => {
      const inv = visible(ctx, id);
      if (inv.status === 'posted') fail(409, 'ALREADY_POSTED', 'المستند مرحّل من قبل', { number: inv.number });
      if (!['draft', 'approved'].includes(inv.status)) fail(409, 'NOT_DRAFT', 'المستند ليس مسودة');
      const st = C.settings();
      if (inv.kind === 'invoice' && st.invoice_approval === 1 && inv.status !== 'approved') fail(409, 'APPROVAL_REQUIRED', 'الفاتورة تتطلب اعتمادًا قبل الترحيل');
      if (inv.is_opening === 1) need(ctx, 'sales_invoices.opening');
      const c = C.assertCustomer(ctx, inv.customer_id, inv.branch_id);
      C.preflight(ctx, inv.branch_id, inv.invoice_date);
      const lines = db.prepare('SELECT * FROM sal_invoice_lines WHERE invoice_id = ? ORDER BY line_no').all(id);
      if (!lines.length) fail(409, 'NO_LINES', 'المستند بلا سطور');
      if (D.isZero(inv.total)) fail(409, 'ZERO_TOTAL', 'إجمالي المستند صفر');
      if (inv.kind !== 'invoice' && !inv.reason) fail(409, 'REASON_REQUIRED', 'سبب الإشعار والمستند المرجعي إلزاميان');
      if (inv.related_invoice_id) {
        const ri = row(inv.related_invoice_id);
        if (ri.status !== 'posted') fail(409, 'INVOICE_NOT_POSTED', 'الفاتورة الأصلية غير مرحّلة أو معكوسة');
      }
      // سياسات البيع: الآجل/النقدي، الفاتورة المباشرة (دون أمر)
      if (inv.kind === 'invoice' && inv.is_opening !== 1) {
        if (inv.sale_type === 'cash' && st.allow_cash_sales !== 1) fail(409, 'CASH_SALES_DISABLED', 'البيع النقدي غير مسموح وفق الإعدادات');
        if (inv.sale_type === 'credit' && st.allow_credit_sales !== 1) fail(409, 'CREDIT_SALES_DISABLED', 'البيع الآجل غير مسموح وفق الإعدادات');
        const direct = !lines.some((l) => l.order_line_id || l.delivery_line_id);
        if (direct && st.allow_direct_invoices !== 1) fail(409, 'DIRECT_INVOICES_DISABLED', 'الفاتورة دون أمر بيع غير مسموحة وفق الإعدادات');
      }
      // التحقق من الكميات على البيانات الحالية: أمر البيع (التجاوز بصلاحية وسبب)، والمسلّم غير المفوتر
      let over = false;
      const byOl = new Map();
      for (const l of lines) if (l.order_line_id && !l.delivery_line_id) byOl.set(l.order_line_id, D.add(byOl.get(l.order_line_id) || '0', l.base_qty));
      for (const [olId, q] of byOl) {
        const ol = db.prepare('SELECT ol.*, o.status FROM sal_order_lines ol JOIN sal_orders o ON o.id = ol.order_id WHERE ol.id = ?').get(olId);
        if (!['approved', 'in_progress', 'partial'].includes(ol.status)) fail(409, 'ORDER_NOT_OPEN', 'أمر البيع غير مفتوح للتنفيذ', { status: ol.status });
        const tr = O.track(ol);
        if (D.gt(D.add(tr.executed, q), ol.base_qty)) {
          const limit = D.mul(ol.base_qty, D.add('1', D.div(st.over_delivery_pct, '100')));
          if (D.gt(D.add(tr.executed, q), limit)) { need(ctx, 'sales_orders.over_deliver'); if (!inv.over_reason) fail(409, 'OVER_DELIVERY', 'الكمية تتجاوز المتبقي من أمر البيع؛ يلزم سبب وصلاحية', { line: ol.line_no, remaining: tr.remaining, requested: D.canonical(q) }); }
          over = true;
        }
      }
      for (const l of lines.filter((x) => x.delivery_line_id)) C.atLine(l.line_no, () => {
        const open = C.gdniOpen(l.delivery_line_id).qty;
        if (D.gt(l.base_qty, open)) fail(409, 'INVOICE_EXCEEDS_DELIVERED', 'الكمية تتجاوز المسلّم غير المفوتر', { open, requested: l.base_qty });
      });
      // حد الائتمان للبيع الآجل
      const B = C.toBase(inv.total, inv.rate);
      let credit = null;
      if (['invoice', 'debit_note'].includes(inv.kind) && inv.sale_type === 'credit' && inv.is_opening !== 1) {
        credit = O.creditCheck(ctx, c, B, { reason: inv.credit_reason, label: `sal_invoice:${id}`, excludeOrderId: inv.order_id });
      }
      const num = C.issueNumber(ctx, SERIES[inv.kind], inv.branch_id, inv.invoice_date, id, { open: true });
      // ── المخزون: السطور المخزنية غير المسلّمة وغير المؤجلة تُصرف من الفاتورة نفسها مقابل تكلفة المبيعات ──
      const issueLines = inv.kind === 'invoice' ? lines.filter((l) => l.line_kind === 'item' && !l.delivery_line_id && l.deliver_later !== 1) : [];
      let invDoc = null; let totalCost = '0';
      if (issueLines.length) {
        if (st.allow_invoice_issue !== 1) fail(409, 'INVOICE_ISSUE_DISABLED', 'صرف المخزون من الفاتورة غير مسموح؛ سلّم بمستند تسليم أولًا', { line: issueLines[0].line_no });
        if (!inv.warehouse_id) throw bad('warehouseId', 'REQUIRED');
        const docId = services.inventory.documents.createDraft(ctx, { docType: 'issue', warehouseId: inv.warehouse_id, docDate: inv.invoice_date, externalRef: num.number.slice(0, 60),
          reason: `فاتورة مبيعات ${num.number} — ${c.code}`.slice(0, 500), lines: issueLines.map((l) => ({ itemId: l.item_id, unitId: l.unit_id, qty: l.qty })) }, { sourceModule: 'sales' });
        const r = services.inventory.documents.post(ctx, docId, {}, { internal: true });
        invDoc = { id: docId, number: r.number, glNumber: r.glNumber };
        const il = db.prepare('SELECT * FROM inv_document_lines WHERE doc_id = ? ORDER BY line_no').all(docId);
        issueLines.forEach((l, k) => { db.prepare('UPDATE sal_invoice_lines SET inv_line_id = ?, cost = ? WHERE id = ?').run(il[k].id, il[k].value, l.id); totalCost = D.add(totalCost, il[k].value); });
      }
      // ── القيد ──
      const doc = { currency_id: inv.currency_id, rate: inv.rate, rate_source: inv.rate_source };
      const sg = inv.kind === 'credit_note' ? -1 : 1;                    // الفاتورة والإشعار المدين: العملاء مدين
      const sgn = (x) => (sg > 0 ? D.canonical(x) : D.canonical(D.neg(x)));
      const neg = (x) => D.canonical(D.neg(x));
      const comps = [];
      for (const l of lines) { comps.push({ k: 'net', l, fc: l.net }); if (!D.isZero(l.tax)) comps.push({ k: 'tax', l, fc: l.tax }); }
      const shares = D.allocate(B, comps.map((x) => x.fc), 'amount', C.base().code);
      const gl = [];
      const baseNet = new Map(); const baseTax = new Map();
      comps.forEach((x, k) => {
        const l = x.l; const cc = l.cost_center_id || inv.cost_center_id || c.cost_center_id || null;
        if (x.k === 'tax') {
          const t = db.prepare('SELECT account_id FROM sal_tax_codes WHERE id = ?').get(l.tax_code_id);
          if (!t || !t.account_id) fail(409, 'ACCOUNTING_SETTINGS_MISSING', 'حساب ضريبة المبيعات غير محدد لرمز الضريبة', { role: 'tax', line: l.line_no });
          gl.push(C.J.fcLine('tax', t.account_id, doc, sgn(D.neg(x.fc)), sgn(D.neg(shares[k])), cc));
          baseTax.set(l.id, shares[k]);
          return;
        }
        baseNet.set(l.id, shares[k]);
        if (l.line_kind === 'opening') { gl.push(C.J.fcLine('opening', l.account_id, doc, sgn(D.neg(x.fc)), sgn(D.neg(shares[k])), cc)); return; }
        if (inv.kind === 'invoice') {
          // الإيراد بالإجمالي قبل الخصم، والخصم (سطر + فاتورة) في حسابه — بسعر المستند
          const disc = D.add(l.discount, l.header_discount);
          const discBase = D.isZero(disc) ? '0' : C.toBase(disc, inv.rate);
          gl.push(C.J.fcLine('revenue', l.account_id || C.salesAccountOf(c), doc, neg(l.gross), neg(D.add(shares[k], discBase)), cc));
          if (!D.isZero(disc)) gl.push(C.J.fcLine('discount', C.discountAccountOf(c), doc, D.canonical(disc), discBase, cc));
        } else {
          // الإشعار: الدائن على حساب الخصم/التسوية (أو حساب السطر)، والمدين على المبيعات (أو حساب السطر) — بالصافي
          const acc = l.account_id || (inv.kind === 'credit_note' ? C.discountAccountOf(c) : C.salesAccountOf(c));
          gl.push(C.J.fcLine(inv.kind === 'credit_note' ? 'discount' : 'revenue', acc, doc, sgn(D.neg(x.fc)), sgn(D.neg(shares[k])), cc));
        }
      });
      // تكلفة السطور المسلّمة: من البضاعة المسلّمة غير المفوترة إلى تكلفة المبيعات (القيمة الفعلية من المحرك، بلا بواقي)
      for (const l of lines.filter((x) => x.delivery_line_id)) {
        const dl = db.prepare('SELECT * FROM sal_delivery_lines WHERE id = ?').get(l.delivery_line_id);
        const v = D.canonical(D.neg(C.gdniMove(dl, 'invoice', id, inv.invoice_date, D.canonical(D.neg(l.base_qty)))));
        const item = C.itemRow(l.item_id);
        const cogs = services.inventory.masters.accountFor(item, 'issue');
        if (!cogs) fail(409, 'ACCOUNTING_SETTINGS_MISSING', 'حساب تكلفة المبيعات (الصرف) غير محدد للصنف', { role: 'cogs', item: item.code });
        if (!D.isZero(v)) { gl.push(C.J.baseLine('cogs', cogs, v, l.cost_center_id || inv.cost_center_id || null)); gl.push(C.J.baseLine('gdni', C.settingAcc('gdni_account_id', 'gdni'), D.canonical(D.neg(v)))); }
        db.prepare('UPDATE sal_invoice_lines SET cost = ? WHERE id = ?').run(v, l.id);
        totalCost = D.add(totalCost, v);
      }
      const arAcc = C.arAccountOf(c);
      gl.unshift(C.J.fcLine('ar', arAcc, doc, sgn(inv.total), sgn(B)));
      for (const l of lines) db.prepare('UPDATE sal_invoice_lines SET base_net = ?, base_tax = ? WHERE id = ?').run(baseNet.get(l.id) || '0', baseTax.get(l.id) || '0', l.id);
      const j = C.J.postJournal(ctx, { sourceKind: inv.kind, sourceId: id, branchId: inv.branch_id, date: inv.invoice_date, description: `${LABEL[inv.kind]} ${num.number} — ${c.code}`, lines: gl });
      const due = inv.kind === 'credit_note' ? null : C.dueDateOf(inv, c);
      C.arEntry({ date: inv.invoice_date, dueDate: due, branchId: inv.branch_id, customerId: c.id, docKind: inv.kind, docId: id, docNumber: num.number, accountId: arAcc, currencyId: inv.currency_id,
        ...(sg > 0 ? { debitFc: inv.total, debit: B } : { creditFc: inv.total, credit: B }), journalId: j.journalId, description: inv.customer_ref || inv.reason || null });
      const period = services.fiscal.assertOpen(inv.invoice_date);
      db.prepare(`UPDATE sal_invoices SET status = 'posted', number = ?, series_id = ?, fiscal_year_id = ?, fiscal_period_id = ?, due_date = ?, base_total = ?, total_cost = ?, ar_account_id = ?,
        journal_id = ?, inv_doc_id = ?, posted_by = ?, posted_at = ${C.stamp} WHERE id = ?`).run(num.number, num.seriesId, num.fiscalYearId, period.id, due, B, D.canonical(totalCost), arAcc, j.journalId,
        invDoc ? invDoc.id : null, ctx.user.id, id);
      // الإشعار الدائن المرتبط بفاتورة يُخصَّص تلقائيًا على مستحقها
      const applied = inv.kind === 'credit_note' && inv.related_invoice_id ? X.receipts.autoApply(ctx, { kind: 'credit', id, invoiceId: inv.related_invoice_id, date: inv.invoice_date }) : null;
      // البيع النقدي: تحصيل واحد عبر سند القبض القائم في الخزينة، مخصص لهذه الفاتورة (لا تسجيل مكرر للتحصيل)
      const cash = inv.sale_type === 'cash' ? X.receipts.cashForInvoice(ctx, { ...row(id), status: 'posted' }, { overrideReason: body.overrideReason }) : null;
      for (const oid of new Set(lines.map((l) => (l.order_line_id ? db.prepare('SELECT order_id FROM sal_order_lines WHERE id = ?').get(l.order_line_id).order_id : null)).filter(Boolean))) O.refreshStatus(oid);
      audit.fromCtx(ctx, { action: 'sales.invoice_posted', source: 'sales', entityType: 'sal_invoice', entityId: id, details: { number: num.number, kind: inv.kind, customer: c.code, total: inv.total,
        currency: C.cur(inv.currency_id).code, rate: inv.rate, rateSource: inv.rate_source, baseTotal: B, glNumber: j.glNumber, cost: D.canonical(totalCost), saleType: inv.sale_type,
        ...(invDoc ? { inventory: invDoc.number } : {}), ...(credit ? { credit } : {}), ...(over ? { overReason: inv.over_reason } : {}), ...(cash ? { receipt: cash.number } : {}), ...(applied ? { applied } : {}),
        ...(inv.is_opening === 1 ? { opening: true } : {}) } });
      return { id, number: num.number, glNumber: j.glNumber, total: inv.total, baseTotal: B, dueDate: due, cost: D.canonical(totalCost), inventoryDoc: invDoc, receipt: cash, applied };
    });
  }

  // ── العكس ──
  function reverse(ctx, id, body = {}) {
    const i0 = visible(ctx, id);
    need(ctx, PERM(i0.kind, 'reverse'));
    const v = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).str('date', { pattern: C.DATE_RE }).str('overrideReason', { min: 3, max: 500 }).done();
    return C.once(ctx, body.idempotencyKey, 'invoice.reverse', () => {
      const inv = visible(ctx, id);
      if (inv.status !== 'posted') fail(409, 'NOT_POSTED', 'المستند غير مرحّل');
      const date = v.date || (C.today() > inv.invoice_date ? C.today() : inv.invoice_date);
      if (date < inv.invoice_date) fail(409, 'REVERSAL_DATE', 'تاريخ العكس لا يسبق تاريخ المستند الأصلي');
      C.preflight(ctx, inv.branch_id, date);
      if (inv.kind !== 'credit_note') {
        const ret = db.prepare("SELECT number FROM sal_returns WHERE invoice_id = ? AND status = 'posted' LIMIT 1").get(id);
        if (ret) fail(409, 'INVOICE_HAS_RETURNS', 'على الفاتورة مردودات مرحّلة؛ اعكسها أولًا', { return: ret.number });
        const note = db.prepare("SELECT number FROM sal_invoices WHERE related_invoice_id = ? AND status = 'posted' LIMIT 1").get(id);
        if (note) fail(409, 'INVOICE_HAS_NOTES', 'على الفاتورة إشعارات مرحّلة؛ اعكسها أولًا', { note: note.number });
        const late = db.prepare("SELECT d.number FROM sal_deliveries d WHERE d.invoice_id = ? AND d.status IN ('draft', 'posted') LIMIT 1").get(id);
        if (late) fail(409, 'INVOICE_HAS_DELIVERIES', 'للفاتورة مستندات تسليم لاحقة؛ اعكسها أو ألغها أولًا', { delivery: late.number });
        // البيع النقدي: سند التحصيل التلقائي يُعكس معها (عبر الخزينة)، وأي تخصيص آخر يمنع العكس
        if (inv.cash_receipt_id) X.receipts.reverseInternal(ctx, inv.cash_receipt_id, { reason: v.reason, date, overrideReason: v.overrideReason });
        const s = db.prepare('SELECT count(*) n FROM sal_settlements WHERE invoice_id = ? AND reversed = 0').get(id).n;
        if (s) fail(409, 'INVOICE_HAS_SETTLEMENTS', 'على الفاتورة تحصيلات أو تسويات فعالة؛ ألغِ التخصيص أو اعكس السند أولًا');
      } else {
        X.receipts.unapplySource(ctx, { creditId: id, reason: v.reason, date });
      }
      let invRev = null;
      if (inv.inv_doc_id) invRev = services.inventory.documents.reverse(ctx, inv.inv_doc_id, { reason: v.reason, date }, { internal: true }).number;
      C.reverseGdni('invoice', id, date, id);
      const j = C.J.reverseJournal(ctx, inv.journal_id, { date, description: `عكس ${inv.number}` });
      C.reverseArEntries(inv.kind, id, { date, journalId: j.journalId, number: inv.number });
      db.prepare(`UPDATE sal_invoices SET status = 'reversed', reversal_reason = ?, reversal_journal_id = ?, reversed_by = ?, reversed_at = ${C.stamp} WHERE id = ?`).run(v.reason, j.journalId, ctx.user.id, id);
      const orders = new Set([inv.order_id, ...db.prepare('SELECT DISTINCT ol.order_id o FROM sal_invoice_lines il JOIN sal_order_lines ol ON ol.id = il.order_line_id WHERE il.invoice_id = ?').all(id).map((x) => x.o)].filter(Boolean));
      for (const oid of orders) O.refreshStatus(oid);
      audit.fromCtx(ctx, { action: 'sales.invoice_reversed', source: 'sales', entityType: 'sal_invoice', entityId: id, details: { number: inv.number, kind: inv.kind, reason: v.reason, date, glNumber: j.glNumber,
        ...(invRev ? { inventory: invRev } : {}) } });
      return { id, number: inv.number, glNumber: j.glNumber };
    });
  }

  // ── القراءة ──
  function get(ctx, id) {
    const i = visible(ctx, id);
    const lines = db.prepare(`${O.linesSql('sal_invoice_lines', 'invoice_id')}`).all(id).map((l) => ({ ...O.lineApi(l), lineKind: l.line_kind, accountId: l.account_id, account: C.accBrief(l.account_id),
      costCenterId: l.cost_center_id, orderLineId: l.order_line_id, deliveryLineId: l.delivery_line_id, deliverLater: l.deliver_later === 1, cost: l.cost, baseNet: l.base_net, baseTax: l.base_tax,
      delivered: l.deliver_later === 1 ? ST.deliveredOfInvoiceLine(l.id) : null, returned: ST.returns.returnedOf(l.id).q || '0',
      delivery: l.delivery_line_id ? db.prepare('SELECT d.id, d.number, dl.line_no lineNo FROM sal_delivery_lines dl JOIN sal_deliveries d ON d.id = dl.delivery_id WHERE dl.id = ?').get(l.delivery_line_id) : null }));
    const invDoc = i.inv_doc_id ? db.prepare('SELECT id, number, gl_number glNumber FROM inv_documents WHERE id = ?').get(i.inv_doc_id) : null;
    return { id: i.id, kind: i.kind, isOpening: i.is_opening === 1, number: i.number, status: i.status, displayStatus: displayStatus(i), branchId: i.branch_id, branch: C.brief('branches', i.branch_id),
      customerId: i.customer_id, customer: C.brief('sal_customers', i.customer_id), customerTaxNumber: (C.customerRow(i.customer_id) || {}).tax_number || null,
      orderId: i.order_id, order: i.order_id ? db.prepare('SELECT id, number FROM sal_orders WHERE id = ?').get(i.order_id) : null,
      relatedInvoiceId: i.related_invoice_id, relatedInvoice: i.related_invoice_id ? db.prepare('SELECT id, number FROM sal_invoices WHERE id = ?').get(i.related_invoice_id) : null,
      invoiceDate: i.invoice_date, dueDate: i.due_date, currencyId: i.currency_id, currency: C.cur(i.currency_id).code, rate: i.rate, rateSource: i.rate_source, paymentTermId: i.payment_term_id,
      saleType: i.sale_type, cashTreasuryId: i.cash_treasury_id, cashTreasury: C.brief('treasuries', i.cash_treasury_id), cashReceiptId: i.cash_receipt_id,
      cashReceipt: i.cash_receipt_id ? db.prepare('SELECT id, number, status FROM sal_receipts WHERE id = ?').get(i.cash_receipt_id) : null, warehouseId: i.warehouse_id, warehouse: C.brief('inv_warehouses', i.warehouse_id),
      costCenterId: i.cost_center_id, customerRef: i.customer_ref, reason: i.reason, directReason: i.direct_reason, creditReason: i.credit_reason, overReason: i.over_reason, notes: i.notes,
      headerDiscount: i.header_discount, gross: i.gross, discount: i.discount, net: i.net, tax: i.tax, total: i.total, baseTotal: i.base_total, totalCost: i.total_cost, baseCurrency: C.base().code,
      paid: i.status === 'posted' && i.kind !== 'credit_note' ? D.canonical(D.sub(i.total, outstanding(i))) : '0', outstanding: outstanding(i),
      totalQty: D.canonical(D.sum(lines.map((l) => l.qty).concat(['0']))), arAccount: C.accBrief(i.ar_account_id), glNumber: C.J.journalNumber(i.journal_id), reversalGlNumber: C.J.journalNumber(i.reversal_journal_id),
      gl: C.J.glOf(i.journal_id), inventoryDoc: invDoc, reversalReason: i.reversal_reason, createdBy: C.userName(i.created_by), approvedBy: C.userName(i.approved_by), approvedAt: i.approved_at,
      postedBy: C.userName(i.posted_by), postedAt: i.posted_at, reversedBy: C.userName(i.reversed_by), reversedAt: i.reversed_at, lines,
      settlements: X.receipts.settlementsOf(i.kind === 'credit_note' ? { creditId: id } : { invoiceId: id }),
      returns: db.prepare('SELECT id, number, status, return_date date, total FROM sal_returns WHERE invoice_id = ? ORDER BY id').all(id),
      notes2: db.prepare('SELECT id, number, kind, status, total FROM sal_invoices WHERE related_invoice_id = ? ORDER BY id').all(id),
      deliveries: db.prepare('SELECT id, number, status FROM sal_deliveries WHERE invoice_id = ? ORDER BY id').all(id), history: C.history('sal_invoice', id) };
  }
  function list(ctx, q = {}) {
    const w = []; const p = [];
    const bf = ctx.access.sqlFilter('i.branch_id', q.branchId); w.push(bf.sql); p.push(...bf.params);
    const cf = C.customerSql(ctx, 'i.customer_id'); w.push(cf.sql); p.push(...cf.params);
    if (KINDS.includes(q.kind)) { w.push('i.kind = ?'); p.push(q.kind); }
    if (q.kind === 'notes') w.push("i.kind IN ('credit_note', 'debit_note')");
    if (/^\d+$/.test(q.customerId || '')) { w.push('i.customer_id = ?'); p.push(Number(q.customerId)); }
    if (/^\d+$/.test(q.currencyId || '')) { w.push('i.currency_id = ?'); p.push(Number(q.currencyId)); }
    if (['draft', 'approved', 'posted', 'reversed', 'cancelled'].includes(q.status)) { w.push('i.status = ?'); p.push(q.status); }
    if (['paid', 'partial', 'unpaid'].includes(q.status)) w.push("i.status = 'posted'");
    if (q.open === '1') w.push("i.status = 'posted'");
    if (C.DATE_RE.test(q.from || '')) { w.push('i.invoice_date >= ?'); p.push(q.from); }
    if (C.DATE_RE.test(q.to || '')) { w.push('i.invoice_date <= ?'); p.push(q.to); }
    if (q.q) { const x = '%' + String(q.q).slice(0, 60).replace(/[\\%_]/g, '\\$&') + '%'; w.push("(i.number LIKE ? ESCAPE '\\' OR i.customer_ref LIKE ? ESCAPE '\\' OR c.code LIKE ? ESCAPE '\\' OR c.name_ar LIKE ? ESCAPE '\\' OR c.name_en LIKE ? ESCAPE '\\')"); p.push(x, x, x, x, x); }
    const limit = Math.min(Number.parseInt(q.limit, 10) || 100, 1000); const offset = Math.max(Number.parseInt(q.offset, 10) || 0, 0);
    const from = 'sal_invoices i JOIN sal_customers c ON c.id = i.customer_id JOIN currencies cu ON cu.id = i.currency_id JOIN branches b ON b.id = i.branch_id';
    let rows = db.prepare(`SELECT i.*, c.code c_code, c.name_ar c_ar, c.name_en c_en, cu.code cur, b.code branch_code FROM ${from} WHERE ${w.join(' AND ')} ORDER BY i.invoice_date DESC, i.id DESC`).all(...p)
      .map((i) => ({ i, out: outstanding(i), ds: displayStatus(i) }));
    if (q.open === '1') rows = rows.filter((x) => D.gt(x.out, '0'));
    if (q.status === 'paid') rows = rows.filter((x) => x.ds === 'paid');
    if (q.status === 'partial') rows = rows.filter((x) => x.ds === 'partial');
    if (q.status === 'unpaid') rows = rows.filter((x) => x.ds === 'posted');
    const total = rows.length;
    return { total, limit, offset, items: rows.slice(offset, offset + limit).map(({ i, out, ds }) => ({ id: i.id, kind: i.kind, isOpening: i.is_opening === 1, number: i.number, status: i.status, displayStatus: ds,
      date: i.invoice_date, dueDate: i.due_date, branchCode: i.branch_code, customerId: i.customer_id, customerCode: i.c_code, customerNameAr: i.c_ar, customerNameEn: i.c_en, currency: i.cur,
      saleType: i.sale_type, total: i.total, baseTotal: i.base_total, outstanding: out, customerRef: i.customer_ref, overdue: !!(i.due_date && i.due_date < C.today() && D.gt(out, '0') && i.kind !== 'credit_note') })) };
  }

  return {
    create: (ctx, b) => save(ctx, null, b), update: (ctx, id, b) => save(ctx, id, b), fromDeliveries, fromOrder, approve, toDraft, cancel, post, reverse, get, list, visible, outstanding, displayStatus, row, KINDS,
  };
}

module.exports = { createInvoices };
