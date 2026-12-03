'use strict';
const { inTransaction } = require('../../core/db');
const { validator } = require('../../core/validate');

/**
 * عروض الأسعار وأوامر البيع وأدوات السطور المشتركة (عرض/أمر/فاتورة/إشعار).
 *  - عرض السعر: مسودة ← معتمد (يُرقَّم) ← مرسل ← مقبول/مرفوض/منتهٍ ← محوَّل إلى أمر بيع (مرة واحدة: UNIQUE + حالة) أو ملغى.
 *    لا قيد ولا أثر على المخزون.
 *  - أمر البيع: مسودة ← معتمد (يُرقَّم، فحص حد الائتمان) ← قيد التنفيذ ← منفذ جزئيًا ← منفذ بالكامل، أو مغلق/ملغى بسبب.
 *    لا إيراد ولا خصم مخزون (لا آلية حجز مستخدمة هنا). التنفيذ = التسليمات المرحّلة + سطور الفواتير التي تصرف بنفسها.
 *  - حد الائتمان (بالعملة الأساسية): الرصيد + المتبقي من الأوامر المفتوحة + المستند؛ السياسة none/warn/block،
 *    والتجاوز في block بصلاحية sales.credit_override + سبب، ويُسجَّل في التدقيق.
 */
const QUOTE_STATUSES = ['draft', 'approved', 'sent', 'accepted', 'rejected', 'expired', 'converted', 'cancelled'];
const ORDER_STATUSES = ['draft', 'approved', 'in_progress', 'partial', 'completed', 'closed', 'cancelled'];

function createOrders(services, C) {
  const { db, audit } = services;
  const { fail, need, D } = C;
  const bad = (name, code) => C.field(name, code);

  // ════════ السطور المشتركة ════════
  function parseLines(raw, { invoice = false } = {}) {
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > 500) throw bad('lines', 'INVALID');
    return raw.map((l, i) => C.atLine(i + 1, () => {
      const v = validator(l || {}).oneOf('lineKind', ['item', 'service', 'opening', 'adjustment']).id('itemId').str('description', { max: 300 }).id('unitId')
        .decimal('qty').decimal('unitPrice').decimal('discountPct').decimal('discount').id('taxCodeId').id('accountId').id('costCenterId').str('notes', { max: 300 })
        .id('orderLineId').id('deliveryLineId').id('quotationLineId').bool('deliverLater').done();
      if (!invoice) { for (const k of ['lineKind', 'orderLineId', 'deliveryLineId', 'deliverLater']) if (v[k] != null) throw bad(k, 'NOT_ALLOWED'); }
      v.qty = C.dec(v.qty ?? '1', 'quantity', 'qty', { positive: true });
      v.unitPrice = C.dec(v.unitPrice, 'unit_price', 'unitPrice');
      v.discountPct = C.dec(v.discountPct ?? '0', 'rate', 'discountPct');
      if (D.gt(v.discountPct, '100')) throw bad('discountPct', 'OUT_OF_RANGE');
      v.discount = v.discount == null ? null : C.dec(v.discount, 'amount', 'discount');
      if (v.itemId == null && !v.description) throw bad('description', 'REQUIRED');
      return v;
    }));
  }
  function checkLineAccount(ctx, id, n) {
    return C.atLine(n, () => {
      const a = services.accounts.assertPostable(id, ctx);
      if (C.arControlAccounts().has(id) || db.prepare('SELECT 1 FROM treasuries WHERE account_id = ?').get(id)) fail(409, 'ACCOUNT_NOT_ALLOWED', 'لا يُستخدم حساب العملاء أو حساب خزينة/بنك في سطر المستند', { account: a.code });
      return a;
    });
  }
  /**
   * تحويل السطور إلى صفوف محسوبة: الصنف والوحدة ومعاملها والكمية الأساسية، لقطة نسبة الضريبة، ثم حساب المستند كاملًا.
   * kind: quotation | order | invoice | credit_note | debit_note.
   */
  function buildLines(ctx, lines, { code, headerDiscount = '0', kind, isOpening = false }) {
    const rows = lines.map((l, i) => C.atLine(i + 1, () => {
      const n = i + 1;
      let item = null; let unitId = null; let factor = '1'; let lineKind = l.lineKind || null;
      if (l.itemId != null) {
        item = C.usableItem(l.itemId, n);
        unitId = l.unitId ?? item.base_unit_id;
        factor = C.factorOf(item, unitId, n);
      } else if (l.unitId != null) throw bad('unitId', 'NOT_ALLOWED');
      if (['invoice', 'credit_note', 'debit_note'].includes(kind)) {
        if (isOpening) lineKind = 'opening';
        else if (kind !== 'invoice') lineKind = 'adjustment';
        else if (lineKind === 'opening' || lineKind === 'adjustment') throw bad('lineKind', 'NOT_ALLOWED');
        else lineKind = item && item.is_stock === 1 ? 'item' : 'service';
        if (lineKind === 'opening' && l.accountId == null) throw bad('accountId', 'REQUIRED');
      }
      if (l.accountId != null) checkLineAccount(ctx, l.accountId, n);
      if (l.costCenterId != null) services.costCenters.assertUsable(l.costCenterId, ctx);
      const tax = C.taxCode(l.taxCodeId ?? null);
      if (lineKind === 'opening' && tax.id) throw bad('taxCodeId', 'NOT_ALLOWED');
      const baseQty = item ? C.baseQty(l.qty, factor, item, n) : l.qty;
      return { ...l, item, itemId: item ? item.id : null, unitId, factor, baseQty, lineKind, taxCodeId: tax.id, taxRate: tax.rate };
    }));
    const comp = C.computeDoc(rows.map((r) => ({ qty: r.qty, unitPrice: r.unitPrice, discountPct: r.discountPct, discount: r.discount, taxRate: r.taxRate })), headerDiscount, code);
    rows.forEach((r, i) => Object.assign(r, comp.lines[i], { discount: comp.lines[i].discount }));
    return { rows, totals: comp.totals };
  }
  function insertLines(table, fk, docId, rows, extra = () => ({})) {
    db.prepare(`DELETE FROM ${table} WHERE ${fk} = ?`).run(docId);
    rows.forEach((r, i) => {
      const x = { [fk]: docId, line_no: i + 1, item_id: r.itemId, description: r.description ?? null, unit_id: r.unitId, factor: r.factor, qty: r.qty, base_qty: r.baseQty,
        unit_price: r.unitPrice, discount_pct: r.discountPct, discount: r.discount, header_discount: r.headerDiscount, gross: r.gross, net: r.net, tax_code_id: r.taxCodeId,
        tax_rate: r.taxRate, tax: r.tax, total: r.total, notes: r.notes ?? null, ...extra(r) };
      const cols = Object.keys(x);
      db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((k) => x[k]));
    });
  }
  const lineApi = (l) => ({ id: l.id, lineNo: l.line_no, itemId: l.item_id, itemCode: l.item_code || null, itemNameAr: l.item_name_ar || null, itemNameEn: l.item_name_en || null,
    description: l.description, unitId: l.unit_id, unitCode: l.unit_code || null, factor: l.factor, qty: l.qty, baseQty: l.base_qty, unitPrice: l.unit_price, discountPct: l.discount_pct,
    discount: l.discount, headerDiscount: l.header_discount, gross: l.gross, net: l.net, taxCodeId: l.tax_code_id, taxRate: l.tax_rate, tax: l.tax, total: l.total, notes: l.notes,
    isStock: l.is_stock === 1 });
  const linesSql = (table, fk) => `SELECT l.*, i.code item_code, i.name_ar item_name_ar, i.name_en item_name_en, i.is_stock, u.code unit_code FROM ${table} l
    LEFT JOIN inv_items i ON i.id = l.item_id LEFT JOIN units u ON u.id = l.unit_id WHERE l.${fk} = ? ORDER BY l.line_no`;

  // ════════ حد الائتمان ════════
  /** المتبقي من أوامر البيع المعتمدة غير المنفذة (بالأساسية) — التزام ليس قيدًا. */
  function openOrdersValue(customerId, excludeOrderId = null) {
    let v = '0';
    for (const o of db.prepare("SELECT * FROM sal_orders WHERE customer_id = ? AND status IN ('approved', 'in_progress', 'partial') AND id IS NOT ?").all(customerId, excludeOrderId)) {
      for (const l of db.prepare('SELECT * FROM sal_order_lines WHERE order_id = ?').all(o.id)) {
        const tr = track(l);
        const rem = D.max(D.sub(l.base_qty, tr.executed), '0');
        if (D.isZero(rem)) continue;
        v = D.add(v, C.toBase(C.amt(D.div(D.mul(l.total, rem), l.base_qty), C.cur(o.currency_id).code), o.rate));
      }
    }
    return D.canonical(v);
  }
  function exposure(c, { excludeOrderId = null } = {}) {
    const balance = C.customerBalance(c.id);
    const open = openOrdersValue(c.id, excludeOrderId);
    return { balance, openOrders: open, total: D.canonical(D.add(balance, open)), limit: c.credit_limit };
  }
  function creditCheck(ctx, c, addBase, { reason = null, label = null, excludeOrderId = null } = {}) {
    const policy = C.settings().credit_policy;
    if (policy === 'none' || c.credit_limit == null) return null;
    const ex = exposure(c, { excludeOrderId });
    const after = D.canonical(D.add(ex.total, addBase));
    if (D.lte(after, c.credit_limit)) return null;
    const info = { customer: c.code, limit: c.credit_limit, exposure: ex.total, requested: D.canonical(addBase), after, policy, document: label };
    if (policy === 'block' && !ctx.access.can('sales.credit_override')) fail(409, 'CREDIT_LIMIT_EXCEEDED', 'المستند يتجاوز الحد الائتماني للعميل', { ...info, permission: 'sales.credit_override' });
    if (!reason || String(reason).trim().length < 3) fail(409, 'CREDIT_REASON_REQUIRED', 'تجاوز الحد الائتماني يتطلب سببًا موثقًا', info);
    audit.fromCtx(ctx, { action: 'sales.credit_overridden', source: 'sales', entityType: 'sal_customer', entityId: c.id, details: { ...info, reason: String(reason).trim() } });
    return info;
  }

  // ════════ تتبع تنفيذ سطر أمر البيع ════════
  /**
   * المنفذ = التسليمات المرحّلة على السطر + سطور الفواتير المرحّلة المرتبطة به دون مستند تسليم (تصرف بنفسها أو تسليمها لاحق)
   * — كل كمية تُحسب مرة واحدة. المسلّم فعليًا يشمل التسليمات اللاحقة لفواتيره والصرف من الفاتورة نفسها.
   */
  function track(l) {
    const q = (sql, ...p) => db.prepare(sql).get(...p).q || '0';
    const deliveredDirect = q("SELECT dec_sum(dl.base_qty) q FROM sal_delivery_lines dl JOIN sal_deliveries d ON d.id = dl.delivery_id WHERE dl.order_line_id = ? AND d.status = 'posted'", l.id);
    const invoicedNoDelivery = q("SELECT dec_sum(il.base_qty) q FROM sal_invoice_lines il JOIN sal_invoices i ON i.id = il.invoice_id WHERE il.order_line_id = ? AND il.delivery_line_id IS NULL AND i.status = 'posted' AND i.kind = 'invoice'", l.id);
    const invoicedViaDelivery = q(`SELECT dec_sum(il.base_qty) q FROM sal_invoice_lines il JOIN sal_invoices i ON i.id = il.invoice_id JOIN sal_delivery_lines dl ON dl.id = il.delivery_line_id
      WHERE dl.order_line_id = ? AND i.status = 'posted' AND i.kind = 'invoice'`, l.id);
    const invoiceIssued = q("SELECT dec_sum(il.base_qty) q FROM sal_invoice_lines il JOIN sal_invoices i ON i.id = il.invoice_id WHERE il.order_line_id = ? AND il.inv_line_id IS NOT NULL AND i.status = 'posted'", l.id);
    const lateDelivered = q(`SELECT dec_sum(dl.base_qty) q FROM sal_delivery_lines dl JOIN sal_deliveries d ON d.id = dl.delivery_id JOIN sal_invoice_lines il ON il.id = dl.invoice_line_id
      JOIN sal_invoices i ON i.id = il.invoice_id WHERE il.order_line_id = ? AND d.status = 'posted' AND i.status = 'posted'`, l.id);
    const pending = q(`SELECT dec_sum(x) q FROM (SELECT dl.base_qty x FROM sal_delivery_lines dl JOIN sal_deliveries d ON d.id = dl.delivery_id WHERE dl.order_line_id = ? AND d.status = 'draft'
      UNION ALL SELECT il.base_qty FROM sal_invoice_lines il JOIN sal_invoices i ON i.id = il.invoice_id WHERE il.order_line_id = ? AND i.status IN ('draft', 'approved'))`, l.id, l.id);
    const executed = D.canonical(D.add(deliveredDirect, invoicedNoDelivery));
    return { executed, delivered: D.canonical(D.add(D.add(deliveredDirect, invoiceIssued), lateDelivered)), invoiced: D.canonical(D.add(invoicedNoDelivery, invoicedViaDelivery)),
      remaining: D.canonical(D.max(D.sub(l.base_qty, executed), '0')), pending };
  }
  /** تحديث حالة التنفيذ بعد أي ترحيل/عكس/مسودة مرتبطة (الإغلاق والإلغاء حالات يدوية لا تتغير). */
  function refreshStatus(orderId) {
    const o = db.prepare('SELECT * FROM sal_orders WHERE id = ?').get(orderId);
    if (!o || !['approved', 'in_progress', 'partial', 'completed'].includes(o.status)) return;
    const ls = db.prepare('SELECT * FROM sal_order_lines WHERE order_id = ?').all(orderId).map(track);
    const any = ls.some((t) => !D.isZero(t.executed));
    const all = ls.every((t) => D.isZero(t.remaining));
    const pending = ls.some((t) => !D.isZero(t.pending));
    const next = all ? 'completed' : any ? 'partial' : pending ? 'in_progress' : 'approved';
    if (next !== o.status) db.prepare(`UPDATE sal_orders SET status = ?, updated_at = ${C.stamp} WHERE id = ?`).run(next, orderId);
  }

  // ════════ عروض الأسعار ════════
  const qRow = (id) => db.prepare('SELECT * FROM sal_quotations WHERE id = ?').get(id);
  function qVisible(ctx, id) {
    const q = qRow(id);
    if (!q || !ctx.access.branchAllowed(q.branch_id) || !C.customerVisible(ctx, C.customerRow(q.customer_id))) fail(404, 'NOT_FOUND', 'غير موجود');
    return q;
  }
  const expired = (q) => ['approved', 'sent'].includes(q.status) && q.valid_until && q.valid_until < C.today();
  function parseHead(body, partial, dateKey) {
    const d = validator(body, { partial }).id('customerId', { required: !partial }).id('branchId', { required: !partial }).str(dateKey, { required: !partial, pattern: C.DATE_RE })
      .id('currencyId').id('paymentTermId').str('customerRef', { max: 60 }).str('notes', { max: 1000, multiline: true }).str('validUntil', { pattern: C.DATE_RE })
      .str('expectedDate', { pattern: C.DATE_RE }).id('warehouseId').str('deliveryAddress', { max: 300 }).done();
    if (body.headerDiscount !== undefined) d.headerDiscount = C.dec(body.headerDiscount || '0', 'amount', 'headerDiscount');
    if (!partial || body.lines !== undefined) d.lines = parseLines(body.lines);
    return d;
  }
  /** حفظ رأس + سطور مسودة (عرض أو أمر) بحساب كامل. */
  function saveDraft(ctx, { table, linesTable, fk, dateKey, dateCol, id, body, extraHead = () => ({}), lineExtra }) {
    const partial = id != null;
    const d = parseHead(body, partial, dateKey);
    return inTransaction(db, () => {
      const o = partial ? (table === 'sal_quotations' ? qVisible(ctx, id) : oVisible(ctx, id)) : null;
      if (o && o.status !== 'draft') fail(409, 'NOT_DRAFT', 'المستند ليس مسودة؛ لا يُعدَّل');
      const n = { customer_id: d.customerId ?? o?.customer_id, branch_id: d.branchId ?? o?.branch_id, date: d[dateKey] ?? o?.[dateCol],
        currency_id: 'currencyId' in d ? d.currencyId : o?.currency_id, payment_term_id: 'paymentTermId' in d ? d.paymentTermId : o ? o.payment_term_id : undefined };
      C.branchOk(ctx, n.branch_id);
      const c = C.assertCustomer(ctx, n.customer_id, n.branch_id);
      if (n.currency_id == null) n.currency_id = c.currency_id;
      if (n.payment_term_id === undefined) n.payment_term_id = c.payment_term_id;
      if (n.payment_term_id != null) services.paymentTerms.assertUsable(n.payment_term_id, ctx);
      services.ledger.assertDraftable(ctx, n.branch_id, n.date);
      const rate = C.rateFor(ctx, n.currency_id, n.date, body);
      const code = rate.code;
      const lines = d.lines || db.prepare(`SELECT * FROM ${linesTable} WHERE ${fk} = ? ORDER BY line_no`).all(id).map((l) => ({ itemId: l.item_id, description: l.description, unitId: l.unit_id,
        qty: l.qty, unitPrice: l.unit_price, discountPct: l.discount_pct, discount: D.isZero(l.discount_pct) && !D.isZero(l.discount) ? l.discount : null, taxCodeId: l.tax_code_id,
        accountId: l.account_id ?? null, costCenterId: l.cost_center_id ?? null, notes: l.notes, quotationLineId: l.quotation_line_id ?? null }));
      const hd = 'headerDiscount' in d ? d.headerDiscount : o ? o.header_discount : '0';
      const built = buildLines(ctx, lines, { code, headerDiscount: hd, kind: table === 'sal_quotations' ? 'quotation' : 'order' });
      const t = built.totals;
      const head = { branch_id: n.branch_id, customer_id: c.id, [dateCol]: n.date, currency_id: n.currency_id, rate: rate.rate, rate_id: rate.rateId, rate_source: rate.rateSource,
        rate_reason: rate.rateReason, payment_term_id: n.payment_term_id ?? null, terms_snapshot: n.payment_term_id ? JSON.stringify(services.paymentTerms.snapshot(n.payment_term_id)) : null,
        header_discount: t.headerDiscount, gross: t.gross, discount: t.discount, net: t.net, tax: t.tax, total: t.total,
        customer_ref: 'customerRef' in d ? d.customerRef : o ? o.customer_ref : null, notes: 'notes' in d ? d.notes : o ? o.notes : null, ...extraHead(d, o, c, n, rate) };
      let docId = id;
      if (o) {
        const cols = Object.keys(head);
        db.prepare(`UPDATE ${table} SET ${cols.map((k) => `${k} = ?`).join(', ')}, updated_by = ?, updated_at = ${C.stamp} WHERE id = ?`).run(...cols.map((k) => head[k]), ctx.user.id, id);
      } else {
        const cols = [...Object.keys(head), 'created_by', 'updated_by'];
        docId = Number(db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...Object.values(head), ctx.user.id, ctx.user.id).lastInsertRowid);
      }
      insertLines(linesTable, fk, docId, built.rows, lineExtra || (() => ({})));
      const ent = table === 'sal_quotations' ? 'sal_quotation' : 'sal_order';
      audit.fromCtx(ctx, { action: `sales.${ent.slice(4)}_${o ? 'updated' : 'created'}`, source: 'sales', entityType: ent, entityId: docId,
        details: { customer: c.code, total: t.total, currency: code, lines: built.rows.length, ...(o ? { before: { total: o.total, customer: o.customer_id } } : {}) } });
      return docId;
    });
  }

  const quotations = {
    create(ctx, body) {
      const st = C.settings();
      return saveDraft(ctx, { table: 'sal_quotations', linesTable: 'sal_quotation_lines', fk: 'quotation_id', dateKey: 'quoteDate', dateCol: 'quote_date', body,
        extraHead: (d, o, c, n) => ({ valid_until: d.validUntil ?? C.addDays(n.date, st.quotation_validity_days) }) });
    },
    update(ctx, id, body) {
      return saveDraft(ctx, { table: 'sal_quotations', linesTable: 'sal_quotation_lines', fk: 'quotation_id', dateKey: 'quoteDate', dateCol: 'quote_date', id, body,
        extraHead: (d, o) => ({ valid_until: 'validUntil' in d ? d.validUntil : o.valid_until }) });
    },
    approve(ctx, id) {
      return inTransaction(db, () => {
        const q = qVisible(ctx, id);
        if (q.status !== 'draft') fail(409, 'NOT_DRAFT', 'عرض السعر ليس مسودة');
        need(ctx, C.settings().quotation_approval === 1 ? 'quotations.approve' : 'quotations.create');
        if (C.settings().quotation_approval === 1) C.approverCheck(ctx, q);
        if (!db.prepare('SELECT 1 FROM sal_quotation_lines WHERE quotation_id = ?').get(id)) fail(409, 'NO_LINES', 'المستند بلا سطور');
        C.assertCustomer(ctx, q.customer_id, q.branch_id);
        const num = C.issueNumber(ctx, 'sal_quotation', q.branch_id, q.quote_date, id);
        db.prepare(`UPDATE sal_quotations SET status = 'approved', number = ?, series_id = ?, fiscal_year_id = ?, approved_by = ?, approved_at = ${C.stamp}, updated_at = ${C.stamp} WHERE id = ?`)
          .run(num.number, num.seriesId, num.fiscalYearId, ctx.user.id, id);
        audit.fromCtx(ctx, { action: 'sales.quotation_approved', source: 'sales', entityType: 'sal_quotation', entityId: id, details: { number: num.number, total: q.total } });
        return id;
      });
    },
    transition(ctx, id, action, body = {}) {
      const spec = { send: [['approved'], 'sent', 'quotations.send'], accept: [['approved', 'sent'], 'accepted', 'quotations.decide'], reject: [['approved', 'sent'], 'rejected', 'quotations.decide'],
        expire: [['approved', 'sent'], 'expired', 'quotations.decide'], cancel: [['draft', 'approved', 'sent'], 'cancelled', 'quotations.cancel'] }[action];
      need(ctx, spec[2]);
      const d = validator(body).str('reason', { min: 3, max: 500, multiline: true }).done();
      return inTransaction(db, () => {
        const q = qVisible(ctx, id);
        if (!spec[0].includes(q.status)) fail(409, 'INVALID_STATUS', 'الإجراء غير متاح لحالة العرض الحالية', { status: q.status });
        if (action === 'accept' && expired(q)) fail(409, 'QUOTATION_EXPIRED', 'انتهت صلاحية عرض السعر', { validUntil: q.valid_until });
        if (['reject', 'cancel'].includes(action) && !d.reason) throw bad('reason', 'REQUIRED');
        db.prepare(`UPDATE sal_quotations SET status = ?, status_reason = coalesce(?, status_reason), ${action === 'send' ? `sent_at = ${C.stamp}` : `decided_by = ${Number(ctx.user.id)}, decided_at = ${C.stamp}`},
          updated_at = ${C.stamp} WHERE id = ?`).run(spec[1], d.reason ?? null, id);
        audit.fromCtx(ctx, { action: `sales.quotation_${spec[1]}`, source: 'sales', entityType: 'sal_quotation', entityId: id, details: { number: q.number, from: q.status, reason: d.reason ?? null } });
        return id;
      });
    },
    /** تحويل العرض المقبول إلى أمر بيع (مسودة) بنفس السطور والأسعار والخصومات والضرائب — مرة واحدة فقط. */
    toOrder(ctx, id, body = {}) {
      need(ctx, 'sales_orders.create');
      return inTransaction(db, () => {
        const q = qVisible(ctx, id);
        if (q.status === 'converted' || q.order_id) fail(409, 'ALREADY_CONVERTED', 'عرض السعر محوَّل إلى أمر بيع من قبل', { order: q.order_id });
        if (q.status !== 'accepted') fail(409, 'INVALID_STATUS', 'يُحوَّل العرض المقبول فقط', { status: q.status });
        const ls = db.prepare('SELECT * FROM sal_quotation_lines WHERE quotation_id = ? ORDER BY line_no').all(id);
        const oid = saveDraft(ctx, { table: 'sal_orders', linesTable: 'sal_order_lines', fk: 'order_id', dateKey: 'orderDate', dateCol: 'order_date',
          body: { customerId: q.customer_id, branchId: q.branch_id, orderDate: body.orderDate || C.today(), currencyId: q.currency_id, paymentTermId: q.payment_term_id,
            customerRef: q.customer_ref, notes: q.notes, headerDiscount: q.header_discount, expectedDate: body.expectedDate || undefined, warehouseId: body.warehouseId || undefined,
            ...(q.rate_source === 'manual' ? { rate: q.rate, rateReason: q.rate_reason } : {}),
            lines: ls.map((l) => ({ itemId: l.item_id ?? undefined, description: l.description ?? undefined, unitId: l.unit_id ?? undefined, qty: l.qty, unitPrice: l.unit_price,
              discountPct: l.discount_pct, ...(D.isZero(l.discount_pct) && !D.isZero(l.discount) ? { discount: l.discount } : {}), taxCodeId: l.tax_code_id ?? undefined, notes: l.notes ?? undefined,
              quotationLineId: l.id })) },
          extraHead: (d) => ({ quotation_id: q.id, expected_date: d.expectedDate ?? null, warehouse_id: d.warehouseId ?? null, delivery_address: d.deliveryAddress ?? null }),
          lineExtra: (r) => ({ quotation_line_id: r.quotationLineId ?? null, account_id: r.accountId ?? null, cost_center_id: r.costCenterId ?? null }) });
        db.prepare(`UPDATE sal_quotations SET status = 'converted', order_id = ?, updated_at = ${C.stamp} WHERE id = ?`).run(oid, id);
        audit.fromCtx(ctx, { action: 'sales.quotation_converted', source: 'sales', entityType: 'sal_quotation', entityId: id, details: { number: q.number, orderId: oid } });
        return oid;
      });
    },
    get(ctx, id) {
      const q = qVisible(ctx, id);
      return { id: q.id, number: q.number, status: expired(q) ? 'expired' : q.status, storedStatus: q.status, branchId: q.branch_id, branch: C.brief('branches', q.branch_id),
        customerId: q.customer_id, customer: C.brief('sal_customers', q.customer_id), quoteDate: q.quote_date, validUntil: q.valid_until, currencyId: q.currency_id, currency: C.cur(q.currency_id).code,
        rate: q.rate, rateSource: q.rate_source, paymentTermId: q.payment_term_id, headerDiscount: q.header_discount, gross: q.gross, discount: q.discount, net: q.net, tax: q.tax, total: q.total,
        customerRef: q.customer_ref, notes: q.notes, statusReason: q.status_reason, orderId: q.order_id, order: q.order_id ? db.prepare('SELECT id, number, status FROM sal_orders WHERE id = ?').get(q.order_id) : null,
        createdBy: C.userName(q.created_by), approvedBy: C.userName(q.approved_by), approvedAt: q.approved_at, sentAt: q.sent_at, decidedBy: C.userName(q.decided_by),
        lines: db.prepare(linesSql('sal_quotation_lines', 'quotation_id')).all(id).map(lineApi), history: C.history('sal_quotation', id) };
    },
    list(ctx, q = {}) { return listDocs(ctx, q, { table: 'sal_quotations', dateCol: 'quote_date', statuses: QUOTE_STATUSES, quote: true }); },
  };

  // ════════ أوامر البيع ════════
  const oRow = (id) => db.prepare('SELECT * FROM sal_orders WHERE id = ?').get(id);
  function oVisible(ctx, id) {
    const o = oRow(id);
    if (!o || !ctx.access.branchAllowed(o.branch_id) || !C.customerVisible(ctx, C.customerRow(o.customer_id))) fail(404, 'NOT_FOUND', 'غير موجود');
    return o;
  }
  const orderHead = (d, o) => ({ expected_date: 'expectedDate' in d ? d.expectedDate : o ? o.expected_date : null, warehouse_id: 'warehouseId' in d ? d.warehouseId : o ? o.warehouse_id : null,
    delivery_address: 'deliveryAddress' in d ? d.deliveryAddress : o ? o.delivery_address : null });
  const orderLineExtra = (r) => ({ quotation_line_id: r.quotationLineId ?? null, account_id: r.accountId ?? null, cost_center_id: r.costCenterId ?? null });
  function checkWarehouse(ctx, whId, branchId) {
    if (whId == null) return null;
    const w = services.inventory.warehouses.assertWarehouse(ctx, whId, { active: true });
    if (w.branch_id !== branchId) fail(409, 'WAREHOUSE_BRANCH', 'المخزن يتبع فرعًا آخر', { warehouse: w.code });
    return w;
  }
  const orders = {
    create(ctx, body) {
      return saveDraft(ctx, { table: 'sal_orders', linesTable: 'sal_order_lines', fk: 'order_id', dateKey: 'orderDate', dateCol: 'order_date', body,
        extraHead: (d, o, c, n) => { checkWarehouse(ctx, d.warehouseId ?? null, n.branch_id); return orderHead(d, o); }, lineExtra: orderLineExtra });
    },
    update(ctx, id, body) {
      return saveDraft(ctx, { table: 'sal_orders', linesTable: 'sal_order_lines', fk: 'order_id', dateKey: 'orderDate', dateCol: 'order_date', id, body,
        extraHead: (d, o, c, n) => { const h = orderHead(d, o); checkWarehouse(ctx, h.warehouse_id, n.branch_id); return h; }, lineExtra: orderLineExtra });
    },
    approve(ctx, id, body = {}) {
      const d = validator(body).str('creditReason', { min: 3, max: 500, multiline: true }).done();
      return inTransaction(db, () => {
        const o = oVisible(ctx, id);
        if (o.status !== 'draft') fail(409, 'NOT_DRAFT', 'أمر البيع ليس مسودة');
        need(ctx, C.settings().order_approval === 1 ? 'sales_orders.approve' : 'sales_orders.create');
        if (C.settings().order_approval === 1) C.approverCheck(ctx, o);
        if (!db.prepare('SELECT 1 FROM sal_order_lines WHERE order_id = ?').get(id)) fail(409, 'NO_LINES', 'المستند بلا سطور');
        const c = C.assertCustomer(ctx, o.customer_id, o.branch_id);
        const totalBase = C.toBase(o.total, o.rate);
        const credit = creditCheck(ctx, c, totalBase, { reason: d.creditReason, label: `sal_order:${id}`, excludeOrderId: id });
        const num = C.issueNumber(ctx, 'sal_order', o.branch_id, o.order_date, id);
        db.prepare(`UPDATE sal_orders SET status = 'approved', number = ?, series_id = ?, fiscal_year_id = ?, total_base = ?, credit_reason = ?, approved_by = ?, approved_at = ${C.stamp}, updated_at = ${C.stamp} WHERE id = ?`)
          .run(num.number, num.seriesId, num.fiscalYearId, totalBase, credit ? d.creditReason : null, ctx.user.id, id);
        audit.fromCtx(ctx, { action: 'sales.order_approved', source: 'sales', entityType: 'sal_order', entityId: id, details: { number: num.number, total: o.total, totalBase, ...(credit ? { credit } : {}) } });
        return id;
      });
    },
    close(ctx, id, body = {}) { return manual(ctx, id, body, 'close', ['approved', 'in_progress', 'partial'], 'closed', 'sales_orders.close'); },
    cancel(ctx, id, body = {}) { return manual(ctx, id, body, 'cancel', ['draft', 'approved', 'in_progress'], 'cancelled', 'sales_orders.cancel'); },
    get(ctx, id) {
      const o = oVisible(ctx, id);
      const lines = db.prepare(linesSql('sal_order_lines', 'order_id')).all(id).map((l) => {
        const tr = track(l);
        return { ...lineApi(l), accountId: l.account_id, costCenterId: l.cost_center_id, quotationLineId: l.quotation_line_id, ordered: l.base_qty, executed: tr.executed,
          delivered: tr.delivered, invoiced: tr.invoiced, remaining: tr.remaining, pending: tr.pending };
      });
      return { id: o.id, number: o.number, status: o.status, branchId: o.branch_id, branch: C.brief('branches', o.branch_id), customerId: o.customer_id, customer: C.brief('sal_customers', o.customer_id),
        quotationId: o.quotation_id, quotation: o.quotation_id ? db.prepare('SELECT id, number FROM sal_quotations WHERE id = ?').get(o.quotation_id) : null,
        orderDate: o.order_date, expectedDate: o.expected_date, warehouseId: o.warehouse_id, warehouse: o.warehouse_id ? C.brief('inv_warehouses', o.warehouse_id) : null,
        currencyId: o.currency_id, currency: C.cur(o.currency_id).code, rate: o.rate, rateSource: o.rate_source, paymentTermId: o.payment_term_id, headerDiscount: o.header_discount,
        gross: o.gross, discount: o.discount, net: o.net, tax: o.tax, total: o.total, totalBase: o.total_base, baseCurrency: C.base().code, customerRef: o.customer_ref,
        deliveryAddress: o.delivery_address, notes: o.notes, statusReason: o.status_reason, creditReason: o.credit_reason, createdBy: C.userName(o.created_by),
        approvedBy: C.userName(o.approved_by), approvedAt: o.approved_at, late: !!(o.expected_date && o.expected_date < C.today() && ['approved', 'in_progress', 'partial'].includes(o.status)),
        lines, deliveries: db.prepare('SELECT id, number, status, delivery_date date FROM sal_deliveries WHERE order_id = ? ORDER BY id').all(id),
        invoices: db.prepare('SELECT id, number, status, invoice_date date, kind FROM sal_invoices WHERE order_id = ? ORDER BY id').all(id), history: C.history('sal_order', id) };
    },
    list(ctx, q = {}) { return listDocs(ctx, q, { table: 'sal_orders', dateCol: 'order_date', statuses: ORDER_STATUSES }); },
  };
  function manual(ctx, id, body, action, from, to, perm) {
    need(ctx, perm);
    const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).done();
    return inTransaction(db, () => {
      const o = oVisible(ctx, id);
      if (!from.includes(o.status)) fail(409, 'INVALID_STATUS', 'الإجراء غير متاح لحالة الأمر الحالية', { status: o.status });
      if (action === 'cancel') {
        const executed = db.prepare('SELECT * FROM sal_order_lines WHERE order_id = ?').all(id).some((l) => !D.isZero(track(l).executed));
        if (executed) fail(409, 'ORDER_HAS_EXECUTION', 'للأمر تسليمات أو فواتير مرحّلة؛ أغلقه بدل إلغائه');
        if (db.prepare("SELECT 1 FROM sal_deliveries WHERE order_id = ? AND status = 'draft' UNION ALL SELECT 1 FROM sal_invoices WHERE order_id = ? AND status IN ('draft', 'approved')").get(id, id)) {
          fail(409, 'ORDER_HAS_DRAFTS', 'للأمر مستندات مسودة؛ ألغها أولًا');
        }
      }
      db.prepare(`UPDATE sal_orders SET status = ?, status_reason = ?, closed_by = ?, closed_at = ${C.stamp}, updated_at = ${C.stamp} WHERE id = ?`).run(to, d.reason, ctx.user.id, id);
      audit.fromCtx(ctx, { action: `sales.order_${to}`, source: 'sales', entityType: 'sal_order', entityId: id, details: { number: o.number, from: o.status, reason: d.reason } });
      return id;
    });
  }

  // ════════ القوائم ════════
  function listDocs(ctx, q, { table, dateCol, statuses, quote = false }) {
    const w = []; const p = [];
    const bf = ctx.access.sqlFilter('d.branch_id', q.branchId); w.push(bf.sql); p.push(...bf.params);
    const cf = C.customerSql(ctx, 'd.customer_id'); w.push(cf.sql); p.push(...cf.params);
    if (/^\d+$/.test(q.customerId || '')) { w.push('d.customer_id = ?'); p.push(Number(q.customerId)); }
    if (statuses.includes(q.status)) {
      if (quote && q.status === 'expired') { w.push("(d.status = 'expired' OR (d.status IN ('approved', 'sent') AND d.valid_until < ?))"); p.push(C.today()); }
      else if (quote && ['approved', 'sent'].includes(q.status)) { w.push('d.status = ? AND (d.valid_until IS NULL OR d.valid_until >= ?)'); p.push(q.status, C.today()); }
      else { w.push('d.status = ?'); p.push(q.status); }
    }
    if (q.open === '1' && !quote) w.push("d.status IN ('approved', 'in_progress', 'partial')");
    if (C.DATE_RE.test(q.from || '')) { w.push(`d.${dateCol} >= ?`); p.push(q.from); }
    if (C.DATE_RE.test(q.to || '')) { w.push(`d.${dateCol} <= ?`); p.push(q.to); }
    if (q.q) { const x = '%' + String(q.q).slice(0, 60).replace(/[\\%_]/g, '\\$&') + '%'; w.push("(d.number LIKE ? ESCAPE '\\' OR d.customer_ref LIKE ? ESCAPE '\\' OR c.code LIKE ? ESCAPE '\\' OR c.name_ar LIKE ? ESCAPE '\\' OR c.name_en LIKE ? ESCAPE '\\')"); p.push(x, x, x, x, x); }
    const limit = Math.min(Number.parseInt(q.limit, 10) || 100, 1000); const offset = Math.max(Number.parseInt(q.offset, 10) || 0, 0);
    const from = `${table} d JOIN sal_customers c ON c.id = d.customer_id JOIN currencies cu ON cu.id = d.currency_id JOIN branches b ON b.id = d.branch_id`;
    const total = db.prepare(`SELECT count(*) n FROM ${from} WHERE ${w.join(' AND ')}`).get(...p).n;
    const rows = db.prepare(`SELECT d.*, c.code c_code, c.name_ar c_ar, c.name_en c_en, cu.code cur, b.code branch_code FROM ${from} WHERE ${w.join(' AND ')} ORDER BY d.${dateCol} DESC, d.id DESC LIMIT ? OFFSET ?`).all(...p, limit, offset);
    return { total, limit, offset, items: rows.map((d) => ({ id: d.id, number: d.number, status: quote && expired(d) ? 'expired' : d.status, date: d[dateCol], branchCode: d.branch_code,
      customerId: d.customer_id, customerCode: d.c_code, customerNameAr: d.c_ar, customerNameEn: d.c_en, currency: d.cur, total: d.total, customerRef: d.customer_ref,
      ...(quote ? { validUntil: d.valid_until, orderId: d.order_id } : { expectedDate: d.expected_date, late: !!(d.expected_date && d.expected_date < C.today() && ['approved', 'in_progress', 'partial'].includes(d.status)) }) })) };
  }

  return { parseLines, buildLines, insertLines, lineApi, linesSql, quotations, orders, track, refreshStatus, creditCheck, exposure, openOrdersValue, oVisible, checkWarehouse,
    QUOTE_STATUSES, ORDER_STATUSES };
}

module.exports = { createOrders };
