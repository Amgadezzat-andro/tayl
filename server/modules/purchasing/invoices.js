'use strict';
const { HttpError } = require('../../core/errors');
const { inTransaction } = require('../../core/db');
const { validator } = require('../../core/validate');

/**
 * فواتير الموردين والإشعارات المدينة والدائنة، المطابقة الثلاثية، والمصروفات الإضافية (Landed Cost).
 *
 * أنواع السطور:
 *  item         — صنف مخزني مستلم (سطر استلام إلزامي). الفاتورة تسوّي المستلم غير المفوتر بقيمة الاستلام الأصلية، والفرق
 *                 (سعر/صرف) يُحمَّل على المخزون الباقي ويذهب نصيب المستهلك لحساب فروق الأسعار. في الإشعار الدائن: كمية دائنة
 *                 (مرتجع أو نقص) تعيد المستلم غير المفوتر بقيمته الأصلية والفرق لحساب الفروق.
 *  service      — خدمة/مصروف على حساب (ومركز تكلفة)، قد ترتبط بسطر أمر واستلام خدمة للمطابقة.
 *  landed_cost  — مصروف إضافي يوزَّع على سطور استلام (قيمة/كمية/وزن/حجم/يدوي)، مجموع التوزيع = المبلغ بالضبط.
 *  price        — فرق سعر على سطر استلام (إشعار مدين = زيادة، دائن = تخفيض) يُحمَّل كما سبق.
 *  opening      — رصيد افتتاحي للمورد مقابل حساب يحدده المستخدم (لا ازدواج مع القيد الافتتاحي في الأستاذ).
 * المطابقة: الكمية (المفوتر ≤ المستلم الصافي × (1 + حد الكمية))، السعر (فرق % ≤ حد السعر)، الضريبة (فرق ≤ حد الضريبة).
 * أي فرق يمنع الترحيل إلا بتجاوز مصرح (purchasing_matching.override + سبب) يُسجَّل ويُلغى تلقائيًا بأي تعديل للمسودة.
 * الترحيل ذري: رقم + تسوية المستلم غير المفوتر + إعادة تقييم المخزون (محرك المخزون) + القيد (ledger.post) + حركة حساب المورد.
 */
const KINDS = ['invoice', 'debit_note', 'credit_note'];
const LINE_KINDS = { invoice: ['item', 'service', 'landed_cost'], debit_note: ['service', 'price', 'landed_cost'], credit_note: ['item', 'service', 'price'] };
const LC_TYPES = ['freight', 'insurance', 'customs', 'handling', 'fees', 'other'];
const LC_BASES = ['value', 'qty', 'weight', 'volume', 'manual'];
const SERIES = { invoice: 'pur_invoice', debit_note: 'pur_debit_note', credit_note: 'pur_credit_note' };

function createInvoices(services, C, P, S) {
  const { db, audit } = services;
  const { fail, need, D } = C;
  const bad = (name, code, extra) => new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { [name]: code }, ...(extra || {}) });
  const atLine = (n, fn) => { try { return fn(); } catch (e) { if (e instanceof HttpError && !(e.details && e.details.line)) throw new HttpError(e.status, e.code, e.message, { ...(e.details || {}), line: n }); throw e; } };
  const stamp = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  const userName = (id) => (id ? (db.prepare('SELECT username FROM users WHERE id = ?').get(id) || {}).username || null : null);
  const unitCode = (id) => (id ? (db.prepare('SELECT code FROM units WHERE id = ?').get(id) || {}).code || null : null);
  const invRow = (id) => db.prepare('SELECT * FROM pur_invoices WHERE id = ?').get(id);
  const rlRow = (id) => db.prepare('SELECT rl.*, r.status receipt_status, r.supplier_id, r.number receipt_number, r.branch_id receipt_branch, r.currency_id receipt_currency FROM pur_receipt_lines rl JOIN pur_receipts r ON r.id = rl.receipt_id WHERE rl.id = ?').get(id);
  function invVisible(ctx, id) {
    const i = invRow(id);
    if (!i || !ctx.access.branchAllowed(i.branch_id) || !C.supplierVisible(ctx, C.supplierRow(i.supplier_id))) fail(404, 'NOT_FOUND', 'غير موجود');
    return i;
  }

  function parseHead(body, partial) {
    const d = validator(body, { partial }).oneOf('kind', KINDS, { required: !partial }).bool('isOpening').id('supplierId', { required: !partial }).id('branchId', { required: !partial })
      .str('supplierInvoiceNo', { max: 60 }).str('invoiceDate', { required: !partial, pattern: C.DATE_RE }).str('dueDate', { pattern: C.DATE_RE }).id('currencyId').id('paymentTermId')
      .id('costCenterId').id('orderId').id('originalInvoiceId').id('returnId').str('directReason', { min: 3, max: 500, multiline: true })
      .str('duplicateReason', { min: 3, max: 500, multiline: true }).str('overReason', { min: 3, max: 500, multiline: true }).str('notes', { max: 1000, multiline: true }).done();
    if (!partial || body.lines !== undefined) { if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 500) throw bad('lines', 'INVALID'); d.lines = body.lines; }
    return d;
  }

  /** سطر الفاتورة: التحقق حسب النوع، والكميات والأسعار والخصم والضريبة بالمحرك العشري. */
  function lineIn(ctx, inv, l, n, code) {
    return atLine(n, () => {
      const x = validator(l).oneOf('lineKind', ['item', 'service', 'landed_cost', 'price', 'opening'], { required: true }).id('receiptLineId').id('orderLineId').id('returnLineId')
        .id('itemId').id('unitId').str('description', { max: 300 }).id('taxCodeId').id('accountId').id('costCenterId').oneOf('lcType', LC_TYPES).oneOf('lcBasis', LC_BASES)
        .str('notes', { max: 300 }).done();
      const kind = x.lineKind;
      const allowed = inv.is_opening === 1 ? ['opening'] : LINE_KINDS[inv.kind];
      if (!allowed.includes(kind)) throw bad('lineKind', 'NOT_ALLOWED_FOR_DOCUMENT');
      const out = { kind, receiptLineId: x.receiptLineId ?? null, orderLineId: x.orderLineId ?? null, returnLineId: x.returnLineId ?? null, itemId: x.itemId ?? null, unitId: x.unitId ?? null,
        factor: '1', qty: '0', baseQty: '0', unitPrice: '0', description: x.description ?? null, accountId: x.accountId ?? null, costCenterId: x.costCenterId ?? inv.cost_center_id ?? null,
        lcType: null, lcBasis: null, notes: x.notes ?? null, allocations: null };
      let rl = null;
      if (out.returnLineId != null) {
        if (inv.kind !== 'credit_note' || kind !== 'item') throw bad('returnLineId', 'NOT_ALLOWED');
        const rt = db.prepare('SELECT x.*, t.status, t.supplier_id FROM pur_return_lines x JOIN pur_returns t ON t.id = x.return_id WHERE x.id = ?').get(out.returnLineId);
        if (!rt || rt.status !== 'posted' || rt.supplier_id !== inv.supplier_id) throw bad('returnLineId', 'NOT_A_POSTED_RETURN_OF_SUPPLIER');
        out.receiptLineId = rt.receipt_line_id;
      }
      if (out.receiptLineId != null) {
        rl = rlRow(out.receiptLineId);
        if (!rl || rl.receipt_status !== 'posted') throw bad('receiptLineId', 'NOT_A_POSTED_RECEIPT');
        if (inv.branch_id != null && rl.receipt_branch !== inv.branch_id) throw bad('receiptLineId', 'OTHER_BRANCH');   // [v1.2.1 FIX-06]
        if (kind === 'item' || kind === 'price') {
          if (rl.supplier_id !== inv.supplier_id) throw bad('receiptLineId', 'OTHER_SUPPLIER');
          if (rl.line_kind !== 'item') throw bad('receiptLineId', 'SERVICE_RECEIPT_LINE');
          out.itemId = rl.item_id; out.orderLineId = rl.order_line_id;
        } else if (kind === 'service') {
          if (rl.supplier_id !== inv.supplier_id || rl.line_kind !== 'service') throw bad('receiptLineId', 'NOT_A_SERVICE_RECEIPT_OF_SUPPLIER');
          out.orderLineId = rl.order_line_id; out.itemId = rl.item_id;
        } else throw bad('receiptLineId', 'NOT_ALLOWED');
      }
      if (out.orderLineId != null && kind === 'service' && !rl) {
        const ol = db.prepare('SELECT ol.*, o.supplier_id, o.status FROM pur_order_lines ol JOIN pur_orders o ON o.id = ol.order_id WHERE ol.id = ?').get(out.orderLineId);
        if (!ol || ol.supplier_id !== inv.supplier_id || ol.line_kind !== 'service' || !['approved', 'confirmed', 'partial', 'received', 'closed'].includes(ol.status)) throw bad('orderLineId', 'NOT_AN_APPROVED_SERVICE_LINE');
        out.itemId = ol.item_id; out.accountId = out.accountId ?? ol.account_id; out.costCenterId = out.costCenterId ?? ol.cost_center_id; out.description = out.description ?? ol.description;
      }
      if ((kind === 'item' || kind === 'price') && out.receiptLineId == null) throw bad('receiptLineId', 'REQUIRED');
      // الكمية والسعر
      if (kind === 'item' || kind === 'service') {
        let item = null;
        if (out.itemId != null) {
          item = C.itemRow(out.itemId);
          if (!item) throw bad('itemId', 'NOT_FOUND');
          if (kind === 'service' && item.is_stock === 1) fail(409, 'ITEM_IS_STOCK', 'الصنف المخزني يُفوتر من استلامه (سطر صنف)', { item: item.code });
          out.unitId = out.unitId ?? (rl ? rl.unit_id : item.base_unit_id);
          out.factor = C.factorOf(item, out.unitId, n);
        } else if (!out.description) throw bad('description', 'REQUIRED');
        out.qty = C.dec(l.qty ?? (kind === 'service' ? '1' : null), 'quantity', 'qty', { positive: true });
        out.baseQty = C.baseQty(out.qty, out.factor, item, n);
        out.unitPrice = C.dec(l.unitPrice, 'unit_price', 'unitPrice');
      } else {
        out.amount = C.dec(l.amount, 'amount', 'amount', { positive: true });
        if (!D.eq(C.amt(out.amount, code), out.amount)) throw bad('amount', 'TOO_PRECISE');
      }
      if (kind === 'service' || kind === 'opening') {
        if (out.accountId == null && out.itemId != null) out.accountId = services.inventory.masters.accountFor(C.itemRow(out.itemId), 'issue');
        if (out.accountId == null) throw bad('accountId', 'REQUIRED');
        services.accounts.assertPostable(out.accountId, ctx);
        if (kind === 'opening') {
          const s = C.supplierRow(inv.supplier_id);
          if ([C.apAccountOf(s), C.settings().advance_account_id].includes(out.accountId)) throw bad('accountId', 'CONTROL_ACCOUNT_NOT_ALLOWED');
        }
      } else out.accountId = null;
      if (out.costCenterId != null) services.costCenters.assertUsable(out.costCenterId, ctx);
      if (kind === 'landed_cost') {
        if (!x.lcType || !x.lcBasis) throw bad(!x.lcType ? 'lcType' : 'lcBasis', 'REQUIRED');
        need(ctx, 'purchasing_landed_cost.create');
        out.lcType = x.lcType; out.lcBasis = x.lcBasis;
        if (!Array.isArray(l.allocations) || !l.allocations.length || l.allocations.length > 500) throw bad('allocations', 'REQUIRED');
        out.allocations = l.allocations.map((a, k) => {
          const y = validator(a).id('receiptLineId', { required: true }).done();
          const t = rlRow(y.receiptLineId);
          if (!t || t.receipt_status !== 'posted' || t.line_kind !== 'item') throw bad('allocations', 'NOT_A_POSTED_ITEM_RECEIPT_LINE', { allocation: k + 1 });
          if (!ctx.access.branchAllowed(t.receipt_branch)) throw bad('allocations', 'NOT_FOUND', { allocation: k + 1 });
          // [v1.2.1 FIX-06] تكلفة الشحن تُحمَّل على استلامات فرع الفاتورة فقط (لا GRNI موجب في فرع وسالب في آخر)
          if (inv.branch_id != null && t.receipt_branch !== inv.branch_id) throw bad('allocations', 'OTHER_BRANCH', { allocation: k + 1 });
          return { receiptLineId: t.id, rl: t, manual: x.lcBasis === 'manual' ? C.dec(a.amount, 'amount', 'allocations.amount') : null };
        });
        if (new Set(out.allocations.map((a) => a.receiptLineId)).size !== out.allocations.length) throw bad('allocations', 'DUPLICATE');
      }
      // الخصم والضريبة
      const discountPct = l.discountPct == null || l.discountPct === '' ? '0' : C.dec(l.discountPct, 'rate', 'discountPct');
      if (D.gt(discountPct, '100')) throw bad('discountPct', 'OUT_OF_RANGE');
      const discount = l.discount == null || l.discount === '' ? null : C.dec(l.discount, 'amount', 'discount');
      const t = kind === 'opening' ? C.taxCode(null) : C.taxCode(x.taxCodeId);
      const calc = out.amount != null
        ? C.computeLine({ qty: '1', unitPrice: out.amount, discountPct, discount, taxRate: t.rate }, code, n)
        : C.computeLine({ qty: out.qty, unitPrice: out.unitPrice, discountPct, discount, taxRate: t.rate }, code, n);
      return { ...out, discountPct, tax: t, calc };
    });
  }

  /** التوزيع: الأساس من سطور الاستلام (القيمة/الكمية/الوزن/الحجم) أو مبالغ يدوية؛ المجموع = تكلفة السطر بالضبط (أكبر الباقي). */
  function allocate(line, code) {
    const cost = line.tax.recoverable === 1 ? line.calc.net : line.calc.total;
    const al = line.allocations;
    let weights;
    if (line.lcBasis === 'manual') {
      const s = D.sum(al.map((a) => a.manual));
      if (!D.eq(s, cost)) fail(409, 'LC_MANUAL_TOTAL', 'مجموع التوزيع اليدوي لا يساوي مبلغ المصروف', { total: cost, allocated: D.canonical(s) });
      return al.map((a) => ({ ...a, basis: a.manual, amount: a.manual }));
    }
    const col = { value: 'value', qty: 'base_qty', weight: 'weight', volume: 'volume' }[line.lcBasis];
    weights = al.map((a) => a.rl[col]);
    if (weights.some((w) => w == null || D.isZero(w))) fail(409, 'LC_BASIS_DATA_MISSING', 'بيانات أساس التوزيع ناقصة لبعض سطور الاستلام (الوزن/الحجم/القيمة)', { basis: line.lcBasis });
    const parts = D.isZero(cost) ? weights.map(() => '0') : D.allocate(cost, weights, 'amount', code);
    return al.map((a, i) => ({ ...a, basis: weights[i], amount: parts[i] }));
  }

  function dueDateOf(inv, s) {
    if (inv.due_date) return inv.due_date;
    const snap = inv.payment_snapshot ? JSON.parse(inv.payment_snapshot) : null;
    if (snap && snap.lines && snap.lines.length) return C.addDays(inv.invoice_date, Math.max(...snap.lines.map((l) => l.dueDays)));
    if (s.credit_days != null) return C.addDays(inv.invoice_date, s.credit_days);
    return inv.invoice_date;
  }

  function writeLines(ctx, id, lines) {
    const inv = invRow(id);
    const code = C.cur(inv.currency_id).code;
    const parsed = lines.map((l, i) => lineIn(ctx, inv, l, i + 1, code));
    db.prepare('DELETE FROM pur_lc_allocations WHERE invoice_line_id IN (SELECT id FROM pur_invoice_lines WHERE invoice_id = ?)').run(id);
    db.prepare('DELETE FROM pur_match_results WHERE invoice_id = ?').run(id);
    db.prepare('DELETE FROM pur_invoice_lines WHERE invoice_id = ?').run(id);
    const ins = db.prepare(`INSERT INTO pur_invoice_lines (invoice_id, line_no, line_kind, receipt_line_id, order_line_id, return_line_id, item_id, description, unit_id, factor, qty, base_qty, unit_price,
      discount_pct, discount, tax_code_id, tax_rate, tax_recoverable, gross, net, tax, total, account_id, cost_center_id, lc_type, lc_basis, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insA = db.prepare('INSERT INTO pur_lc_allocations (invoice_line_id, receipt_line_id, basis_value, amount) VALUES (?, ?, ?, ?)');
    parsed.forEach((p, i) => {
      const lid = Number(ins.run(id, i + 1, p.kind, p.receiptLineId, p.orderLineId, p.returnLineId, p.itemId, p.description, p.unitId, p.factor, p.qty, p.baseQty, p.unitPrice,
        p.discountPct, p.calc.discount, p.tax.id, p.tax.rate, p.tax.recoverable, p.calc.gross, p.calc.net, p.calc.tax, p.calc.total, p.accountId, p.costCenterId, p.lcType, p.lcBasis, p.notes).lastInsertRowid);
      if (p.allocations) for (const a of atLine(i + 1, () => allocate(p, code))) insA.run(lid, a.receiptLineId, D.canonical(a.basis), a.amount);
    });
    const ls = db.prepare('SELECT gross, discount, tax, total FROM pur_invoice_lines WHERE invoice_id = ?').all(id);
    db.prepare(`UPDATE pur_invoices SET gross = ?, discount = ?, tax = ?, total = ?, match_status = 'pending', override_reason = NULL, override_by = NULL, override_at = NULL WHERE id = ?`)
      .run(C.sumOf(ls, 'gross'), C.sumOf(ls, 'discount'), C.sumOf(ls, 'tax'), C.sumOf(ls, 'total'), id);
    if (parsed.some((p) => p.allocations)) audit.fromCtx(ctx, { action: 'purchasing.landed_cost_allocated', source: 'purchasing', entityType: 'pur_invoice', entityId: id,
      details: { lines: db.prepare('SELECT l.line_no, l.lc_basis, a.receipt_line_id, a.basis_value, a.amount FROM pur_lc_allocations a JOIN pur_invoice_lines l ON l.id = a.invoice_line_id WHERE l.invoice_id = ?').all(id) } });
    match(id);
  }

  // ── المطابقة الثلاثية ──
  /** يعيد حساب نتائج المطابقة للمسودة ويحفظها؛ حالة المطابقة: na / matched / exception (التجاوز يُلغى بأي تعديل). */
  function match(id) {
    const inv = invRow(id);
    const s = C.settings();
    db.prepare('DELETE FROM pur_match_results WHERE invoice_id = ?').run(id);
    if (inv.kind !== 'invoice' || inv.is_opening === 1) { db.prepare("UPDATE pur_invoices SET match_status = 'na' WHERE id = ?").run(id); return []; }
    const lines = db.prepare('SELECT * FROM pur_invoice_lines WHERE invoice_id = ? ORDER BY line_no').all(id);
    const ins = db.prepare('INSERT INTO pur_match_results (invoice_id, invoice_line_id, check_type, expected, actual, difference, tolerance, passed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const out = [];
    const rec = (l, type, expected, actual, difference, tolerance, passed) => { ins.run(id, l.id, type, expected, actual, difference, tolerance, passed ? 1 : 0); out.push({ line: l.line_no, type, expected, actual, difference, tolerance, passed }); };
    const thisInv = new Map();
    for (const l of lines.filter((x) => x.line_kind === 'item')) thisInv.set(l.receipt_line_id, D.add(thisInv.get(l.receipt_line_id) || '0', l.base_qty));
    const pct = (a, b) => (D.isZero(b) ? (D.isZero(a) ? '0' : '100') : D.canonical(D.toStorage(D.div(D.mul(D.abs(D.sub(a, b)), '100'), b).toDecimalPlaces(4), 'rate')));
    for (const l of lines) {
      if (l.line_kind === 'item') {
        const rl = rlRow(l.receipt_line_id);
        const netReceived = D.sub(rl.base_qty, S.returnedOf(rl.id));
        const already = S.invoicedOf(rl.id, id);
        const actual = D.canonical(D.add(already, thisInv.get(rl.id)));
        const allowed = D.canonical(D.mul(netReceived, D.add('1', D.div(s.qty_tolerance_pct, '100'))));
        rec(l, 'qty', D.canonical(netReceived), actual, D.canonical(D.sub(actual, netReceived)), s.qty_tolerance_pct, D.lte(actual, allowed));
        // السعر بوحدة الأساس: بعملة واحدة إن تطابقت العملتان، وإلا بالعملة الأساسية
        const invPer = D.div(l.net, l.base_qty);
        const sameCur = rl.receipt_currency === inv.currency_id;
        const exp = sameCur ? D.div(rl.unit_price, rl.factor) : D.div(rl.unit_cost, rl.factor);
        const act = sameCur ? invPer : D.mul(invPer, inv.rate);
        const p = pct(act, exp);
        rec(l, 'price', D.canonical(D.toStorage(exp.toDecimalPlaces(10), 'unit_price')), D.canonical(D.toStorage(act.toDecimalPlaces(10), 'unit_price')), p, s.price_tolerance_pct, D.lte(p, s.price_tolerance_pct));
        if (rl.order_line_id) {
          const ol = db.prepare('SELECT tax_rate FROM pur_order_lines WHERE id = ?').get(rl.order_line_id);
          const expTax = C.amt(D.div(D.mul(l.net, ol.tax_rate), '100'), C.cur(inv.currency_id).code);
          const diff = D.canonical(D.abs(D.sub(l.tax, expTax)));
          rec(l, 'tax', expTax, l.tax, diff, s.tax_tolerance_amount, D.lte(diff, s.tax_tolerance_amount));
        }
      } else if (l.line_kind === 'service' && l.order_line_id) {
        const ol = db.prepare('SELECT * FROM pur_order_lines WHERE id = ?').get(l.order_line_id);
        const ref = l.receipt_line_id ? rlRow(l.receipt_line_id).base_qty : ol.base_qty;
        const already = db.prepare(`SELECT dec_sum(il.base_qty) q FROM pur_invoice_lines il JOIN pur_invoices i ON i.id = il.invoice_id WHERE il.order_line_id = ? AND il.line_kind = 'service'
          AND i.status = 'posted' AND i.kind = 'invoice' AND i.id <> ?`).get(ol.id, id).q || '0';
        const thisQ = D.sum(lines.filter((x) => x.line_kind === 'service' && x.order_line_id === ol.id).map((x) => x.base_qty));
        const actual = D.canonical(D.add(already, thisQ));
        rec(l, 'qty', ref, actual, D.canonical(D.sub(actual, ref)), s.qty_tolerance_pct, D.lte(actual, D.mul(ref, D.add('1', D.div(s.qty_tolerance_pct, '100')))));
        const exp = D.div(ol.net, ol.base_qty); const act = D.div(l.net, l.base_qty);
        const sameCur = db.prepare('SELECT currency_id FROM pur_orders WHERE id = ?').get(ol.order_id).currency_id === inv.currency_id;
        if (sameCur) { const p = pct(act, exp); rec(l, 'price', D.canonical(D.toStorage(exp.toDecimalPlaces(10), 'unit_price')), D.canonical(D.toStorage(act.toDecimalPlaces(10), 'unit_price')), p, s.price_tolerance_pct, D.lte(p, s.price_tolerance_pct)); }
      }
    }
    const status = !out.length ? 'na' : out.every((r) => r.passed) ? 'matched' : 'exception';
    db.prepare('UPDATE pur_invoices SET match_status = ? WHERE id = ?').run(status, id);
    return out;
  }

  const invoices = {
    create(ctx, body) {
      need(ctx, 'purchasing_invoices.create');
      const d = parseHead(body, false);
      return inTransaction(db, () => {
        ctx.access.assertBranch(d.branchId);
        if (!services.branches.isActive(d.branchId)) fail(409, 'BRANCH_INACTIVE', 'الفرع معطّل');
        const s = C.assertSupplier(ctx, d.supplierId, d.branchId);
        if (d.isOpening && d.kind !== 'invoice') throw bad('isOpening', 'INVOICE_ONLY');
        const currencyId = d.currencyId ?? s.currency_id;
        const rate = C.rateFor(ctx, currencyId, d.invoiceDate, body);
        const termId = d.paymentTermId ?? s.payment_term_id ?? null;
        if (termId) services.paymentTerms.assertUsable(termId, ctx);
        if (d.costCenterId != null) services.costCenters.assertUsable(d.costCenterId, ctx);
        if (d.originalInvoiceId != null) {
          const o = invRow(d.originalInvoiceId);
          if (!o || o.supplier_id !== s.id || o.kind !== 'invoice' || o.status !== 'posted' || d.kind === 'invoice') throw bad('originalInvoiceId', 'NOT_A_POSTED_INVOICE_OF_SUPPLIER');
        }
        const id = Number(db.prepare(`INSERT INTO pur_invoices (kind, is_opening, branch_id, supplier_id, supplier_invoice_no, invoice_date, due_date, currency_id, rate, rate_id, rate_source, rate_reason,
          payment_term_id, payment_snapshot, cost_center_id, order_id, original_invoice_id, return_id, direct_reason, duplicate_reason, over_reason, notes, created_by, updated_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(d.kind, d.isOpening ? 1 : 0, d.branchId, s.id, d.supplierInvoiceNo ?? null, d.invoiceDate,
          d.dueDate ?? null, currencyId, rate.rate, rate.rateId, rate.rateSource, rate.rateReason, termId, termId ? JSON.stringify(services.paymentTerms.snapshot(termId)) : null,
          d.costCenterId ?? null, d.orderId ?? null, d.originalInvoiceId ?? null, d.returnId ?? null, d.directReason ?? null, d.duplicateReason ?? null, d.overReason ?? null, d.notes ?? null,
          ctx.user.id, ctx.user.id).lastInsertRowid);
        writeLines(ctx, id, d.lines);
        audit.fromCtx(ctx, { action: 'purchasing.invoice_created', source: 'purchasing', entityType: 'pur_invoice', entityId: id, details: { kind: d.kind, supplier: s.code, lines: d.lines.length, rateSource: rate.rateSource, rate: rate.rate } });
        return id;
      });
    },
    /** مسودة فاتورة من استلام (أو أكثر): المتبقي غير المفوتر من كل سطر بسعر الأمر. */
    fromReceipts(ctx, body = {}) {
      const ids = Array.isArray(body.receiptIds) ? body.receiptIds : [];
      if (!ids.length || ids.length > 50) throw bad('receiptIds', 'REQUIRED');
      const lines = []; let supplierId = null; let branchId = null; let currencyId = null;
      for (const rid of ids) {
        const r = S.receipts.get(ctx, rid);
        if (r.status !== 'posted') fail(409, 'RECEIPT_NOT_POSTED', 'الاستلام غير مرحّل', { receipt: r.number });
        if (supplierId != null && (r.supplierId !== supplierId || r.branchId !== branchId)) fail(409, 'MIXED_RECEIPTS', 'الاستلامات لمورد وفرع واحد');
        supplierId = r.supplierId; branchId = r.branchId; currencyId = db.prepare('SELECT currency_id FROM pur_receipts WHERE id = ?').get(rid).currency_id;
        for (const l of r.lines) {
          const open = D.sub(D.sub(l.baseQty, l.returnedBase), l.invoicedBase);
          if (!D.gt(open, '0')) continue;
          const ol = l.orderLineId ? db.prepare('SELECT * FROM pur_order_lines WHERE id = ?').get(l.orderLineId) : null;
          const qty = D.canonical(D.toStorage(D.div(open, l.factor), 'quantity'));
          const price = ol ? D.canonical(D.toStorage(D.mul(D.div(ol.gross, ol.base_qty), l.factor).toDecimalPlaces(10), 'unit_price')) : l.unitPrice;
          lines.push({ lineKind: l.lineKind, receiptLineId: l.id, unitId: l.unitId, qty, unitPrice: price, discountPct: ol ? ol.discount_pct : '0', taxCodeId: ol ? ol.tax_code_id : null,
            ...(l.lineKind === 'service' ? { accountId: ol ? ol.account_id : null, costCenterId: ol ? ol.cost_center_id : null } : {}) });
        }
      }
      if (!lines.length) fail(409, 'NOTHING_TO_INVOICE', 'لا كميات غير مفوترة');
      return invoices.create(ctx, { kind: 'invoice', supplierId, branchId, currencyId, invoiceDate: body.invoiceDate || C.today(), supplierInvoiceNo: body.supplierInvoiceNo, ...body, lines: body.lines || lines });
    },
    /** إشعار دائن (مسودة) من مرتجع مرحّل: الكميات المرتجعة غير المسواة بسعر الفاتورة/الأمر. */
    fromReturn(ctx, returnId, body = {}) {
      const t = S.returns.get(ctx, returnId);
      if (t.status !== 'posted') fail(409, 'RETURN_NOT_POSTED', 'المرتجع غير مرحّل');
      const r = db.prepare('SELECT * FROM pur_receipts WHERE id = ?').get(t.receiptId);
      const lines = t.lines.filter((l) => D.gt(D.sub(l.baseQty, l.creditedBase), '0')).map((l) => {
        const rl = db.prepare('SELECT * FROM pur_receipt_lines WHERE id = ?').get(l.receiptLineId);
        const ol = rl.order_line_id ? db.prepare('SELECT * FROM pur_order_lines WHERE id = ?').get(rl.order_line_id) : null;
        return { lineKind: 'item', returnLineId: l.id, unitId: rl.unit_id, qty: D.canonical(D.toStorage(D.div(D.sub(l.baseQty, l.creditedBase), rl.factor), 'quantity')),
          unitPrice: rl.unit_price, taxCodeId: ol ? ol.tax_code_id : null };
      });
      if (!lines.length) fail(409, 'NOTHING_TO_CREDIT', 'المرتجع مسوّى بالكامل');
      return invoices.create(ctx, { kind: 'credit_note', supplierId: t.supplierId, branchId: t.branchId, currencyId: r.currency_id, invoiceDate: body.invoiceDate || C.today(), returnId, ...body, lines });
    },
    update(ctx, id, body) {
      need(ctx, 'purchasing_invoices.edit_draft');
      const d = parseHead(body, true);
      return inTransaction(db, () => {
        const i = invVisible(ctx, id);
        if (i.status !== 'draft') fail(409, 'NOT_DRAFT', 'الفاتورة ليست مسودة؛ المرحّلة تُعكس');
        if (d.kind && d.kind !== i.kind) fail(409, 'TYPE_LOCKED', 'نوع المستند لا يتغير');
        const n = { supplier_id: d.supplierId ?? i.supplier_id, branch_id: d.branchId ?? i.branch_id, invoice_date: d.invoiceDate ?? i.invoice_date, currency_id: d.currencyId ?? i.currency_id };
        ctx.access.assertBranch(n.branch_id);
        C.assertSupplier(ctx, n.supplier_id, n.branch_id);
        const rate = (d.invoiceDate || d.currencyId || body.rate != null) ? C.rateFor(ctx, n.currency_id, n.invoice_date, body) : { rate: i.rate, rateId: i.rate_id, rateSource: i.rate_source, rateReason: i.rate_reason };
        const termId = 'paymentTermId' in d ? d.paymentTermId : i.payment_term_id;
        if (termId) services.paymentTerms.assertUsable(termId, ctx);
        const keep = (k, col) => (k in d ? d[k] : i[col]);
        db.prepare(`UPDATE pur_invoices SET supplier_id = ?, branch_id = ?, supplier_invoice_no = ?, invoice_date = ?, due_date = ?, currency_id = ?, rate = ?, rate_id = ?, rate_source = ?, rate_reason = ?,
          payment_term_id = ?, payment_snapshot = ?, cost_center_id = ?, direct_reason = ?, duplicate_reason = ?, over_reason = ?, notes = ?, updated_by = ?, updated_at = ${stamp} WHERE id = ?`)
          .run(n.supplier_id, n.branch_id, keep('supplierInvoiceNo', 'supplier_invoice_no'), n.invoice_date, keep('dueDate', 'due_date'), n.currency_id, rate.rate, rate.rateId, rate.rateSource,
            rate.rateReason, termId, termId ? JSON.stringify(services.paymentTerms.snapshot(termId)) : null, keep('costCenterId', 'cost_center_id'), keep('directReason', 'direct_reason'),
            keep('duplicateReason', 'duplicate_reason'), keep('overReason', 'over_reason'), keep('notes', 'notes'), ctx.user.id, id);
        if (d.lines) writeLines(ctx, id, d.lines);
        else writeLines(ctx, id, invoices.get(ctx, id).lines.map(toInput));
        audit.fromCtx(ctx, { action: 'purchasing.invoice_updated', source: 'purchasing', entityType: 'pur_invoice', entityId: id, details: { fields: Object.keys(d) } });
        return id;
      });
    },
    cancel(ctx, id) {
      need(ctx, 'purchasing_invoices.edit_draft');
      return inTransaction(db, () => {
        const i = invVisible(ctx, id);
        if (i.status !== 'draft') fail(409, 'NOT_DRAFT', 'الفاتورة ليست مسودة');
        db.prepare(`UPDATE pur_invoices SET status = 'cancelled', cancelled_by = ?, cancelled_at = ${stamp} WHERE id = ?`).run(ctx.user.id, id);
        audit.fromCtx(ctx, { action: 'purchasing.invoice_cancelled', source: 'purchasing', entityType: 'pur_invoice', entityId: id });
        return id;
      });
    },
    /** اعتماد استثناء المطابقة (صلاحية + سبب)؛ يسقط تلقائيًا عند أي تعديل للمسودة. */
    overrideMatch(ctx, id, body = {}) {
      need(ctx, 'purchasing_matching.override');
      const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).done();
      return inTransaction(db, () => {
        const i = invVisible(ctx, id);
        if (i.status !== 'draft') fail(409, 'NOT_DRAFT', 'الفاتورة ليست مسودة');
        const res = match(id);
        if (!res.some((r) => !r.passed)) fail(409, 'NO_EXCEPTION', 'لا توجد فروق تحتاج اعتمادًا');
        db.prepare(`UPDATE pur_invoices SET match_status = 'overridden', override_reason = ?, override_by = ?, override_at = ${stamp} WHERE id = ?`).run(d.reason, ctx.user.id, id);
        audit.fromCtx(ctx, { action: 'purchasing.matching_overridden', source: 'purchasing', entityType: 'pur_invoice', entityId: id, details: { reason: d.reason, exceptions: res.filter((r) => !r.passed) } });
        return id;
      });
    },
    post(ctx, id, body = {}) {
      need(ctx, 'purchasing_invoices.post');
      return C.once(ctx, body.idempotencyKey, 'invoice.post', () => postInvoice(ctx, id));
    },
    reverse(ctx, id, body = {}) {
      need(ctx, 'purchasing_invoices.reverse');
      const d = validator(body).str('reason', { required: true, min: 3, max: 500, multiline: true }).str('date', { pattern: C.DATE_RE }).done();
      return C.once(ctx, body.idempotencyKey, 'invoice.reverse', () => reverseInvoice(ctx, id, d));
    },
    get: getInvoice,
    list: listInvoices,
    match: (ctx, id) => { invVisible(ctx, id); return matchView(id); },
    row: invRow, visible: invVisible,
  };
  const toInput = (l) => ({ lineKind: l.lineKind, receiptLineId: l.lineKind === 'item' && l.returnLineId ? undefined : l.receiptLineId ?? undefined, orderLineId: l.orderLineId ?? undefined,
    returnLineId: l.returnLineId ?? undefined, itemId: l.itemId ?? undefined, unitId: l.unitId ?? undefined, description: l.description ?? undefined,
    ...(['item', 'service'].includes(l.lineKind) ? { qty: l.qty, unitPrice: l.unitPrice } : { amount: l.gross }), discountPct: l.discountPct,
    ...(l.discountPct === '0' && l.discount !== '0' ? { discount: l.discount } : {}), taxCodeId: l.taxCodeId ?? undefined, accountId: l.accountId ?? undefined,
    costCenterId: l.costCenterId ?? undefined, lcType: l.lcType ?? undefined, lcBasis: l.lcBasis ?? undefined, notes: l.notes ?? undefined,
    ...(l.allocations ? { allocations: l.allocations.map((a) => ({ receiptLineId: a.receiptLineId, ...(l.lcBasis === 'manual' ? { amount: a.amount } : {}) })) } : {}) });

  function postInvoice(ctx, id) {
    const inv = invVisible(ctx, id);
    if (inv.status === 'posted') fail(409, 'ALREADY_POSTED', 'الفاتورة مرحّلة من قبل', { number: inv.number });
    if (inv.status !== 'draft') fail(409, 'NOT_DRAFT', 'الفاتورة ليست مسودة');
    const s = C.assertSupplier(ctx, inv.supplier_id, inv.branch_id);
    C.preflight(ctx, inv.branch_id, inv.invoice_date);
    const lines = db.prepare('SELECT * FROM pur_invoice_lines WHERE invoice_id = ? ORDER BY line_no').all(id);
    if (!lines.length) fail(409, 'NO_LINES', 'الفاتورة بلا سطور');
    if (D.isZero(inv.total)) fail(409, 'ZERO_TOTAL', 'إجمالي المستند صفر');
    const code = C.cur(inv.currency_id).code;
    const st = C.settings();
    // المطابقة (تُعاد على البيانات الحالية): الفروق تمنع إلا بتجاوز موثق ساري
    const prevStatus = inv.match_status;
    const res = match(id);
    const exceptions = res.filter((r) => !r.passed);
    if (exceptions.length) {
      if (prevStatus !== 'overridden' || !inv.override_reason) fail(409, 'MATCH_EXCEPTION', 'المطابقة الثلاثية بها فروق تتجاوز الحدود؛ يلزم اعتماد استثناء موثق', { exceptions });
      db.prepare(`UPDATE pur_invoices SET match_status = 'overridden', override_reason = ?, override_by = ?, override_at = ? WHERE id = ?`).run(inv.override_reason, inv.override_by, inv.override_at, id);
    }
    // الفاتورة المباشرة (بلا استلام ولا أمر) والرصيد الافتتاحي: سياسة + صلاحية + سبب
    const direct = inv.kind === 'invoice' && !lines.some((l) => l.receipt_line_id || l.order_line_id || l.line_kind === 'landed_cost');
    if (direct) {
      if (st.allow_direct_invoices !== 1) fail(409, 'DIRECT_INVOICES_DISABLED', 'الفواتير المباشرة غير مسموحة وفق الإعدادات');
      need(ctx, 'purchasing_invoices.direct');
      if (!inv.direct_reason) fail(409, 'DIRECT_REASON_REQUIRED', 'سبب الفاتورة المباشرة (دون أمر أو استلام) إلزامي');
    }
    if (lines.some((l) => l.line_kind === 'landed_cost')) need(ctx, 'purchasing_landed_cost.post');
    // تكرار رقم فاتورة المورد
    if (inv.supplier_invoice_no) {
      const dup = db.prepare(`SELECT number FROM pur_invoices WHERE supplier_id = ? AND kind = ? AND upper(trim(supplier_invoice_no)) = upper(trim(?)) AND status = 'posted' AND id <> ? LIMIT 1`).get(inv.supplier_id, inv.kind, inv.supplier_invoice_no, id);
      if (dup) {
        if (st.duplicate_invoice_policy === 'block') need(ctx, 'purchasing_invoices.duplicate_override');
        if (!inv.duplicate_reason) fail(409, 'DUPLICATE_SUPPLIER_INVOICE', 'رقم فاتورة المورد مسجل من قبل لنفس المورد', { existing: dup.number, policy: st.duplicate_invoice_policy });
        audit.fromCtx(ctx, { action: 'purchasing.duplicate_invoice_accepted', source: 'purchasing', entityType: 'pur_invoice', entityId: id, details: { existing: dup.number, reason: inv.duplicate_reason } });
      }
    }
    // الإشعار الدائن: لا يتجاوز المفوتر/المرتجع
    if (inv.kind === 'credit_note') {
      for (const l of lines.filter((x) => x.line_kind === 'item')) atLine(l.line_no, () => {
        if (l.return_line_id) {
          const x = db.prepare('SELECT base_qty FROM pur_return_lines WHERE id = ?').get(l.return_line_id);
          const done = db.prepare(`SELECT dec_sum(il.base_qty) q FROM pur_invoice_lines il JOIN pur_invoices i ON i.id = il.invoice_id WHERE il.return_line_id = ? AND i.status = 'posted'`).get(l.return_line_id).q || '0';
          if (D.gt(D.add(done, l.base_qty), x.base_qty)) fail(409, 'CREDIT_EXCEEDS_RETURN', 'الكمية الدائنة تتجاوز المرتجع غير المسوّى', { returned: x.base_qty, credited: done });
        } else {
          const net = S.invoicedOf(l.receipt_line_id);
          if (D.gt(l.base_qty, net)) fail(409, 'CREDIT_EXCEEDS_INVOICED', 'الكمية الدائنة تتجاوز المفوتر', { invoiced: net });
        }
      });
    }
    // المراجع ما زالت صالحة: سطور الاستلام (للأصناف وفروق الأسعار والمصروفات) من استلامات مرحّلة غير معكوسة
    for (const l of lines) atLine(l.line_no, () => {
      const refs = [l.receipt_line_id, ...db.prepare('SELECT receipt_line_id FROM pur_lc_allocations WHERE invoice_line_id = ?').all(l.id).map((a) => a.receipt_line_id)].filter(Boolean);
      for (const r of refs) {
        const rr = rlRow(r);
        if (rr.receipt_status !== 'posted') fail(409, 'RECEIPT_NOT_POSTED', 'الاستلام المرجعي غير مرحّل أو معكوس');
        // [v1.2.1 FIX-06] حارس الترحيل (حتى لو تغيّر فرع المسودة بعد ربطها): الاستلام المرجعي من فرع الفاتورة نفسه، وإلا خرج GRNI بين الفروع
        if (rr.receipt_branch !== inv.branch_id) fail(409, 'RECEIPT_BRANCH_MISMATCH', 'الاستلام المرجعي يتبع فرعًا آخر؛ تُحمَّل الفاتورة/تكلفة الشحن على استلامات فرعها فقط (لا آلية معتمدة لنقل التكلفة بين الفروع)', { receipt: rr.receipt_number });
      }
    });
    const num = C.issueNumber(ctx, SERIES[inv.kind], inv.branch_id, inv.invoice_date, id, { open: true });
    // المبلغ الأساسي للمستند وتوزيعه على المكونات (السطور + الضريبة القابلة للاسترداد) — المجموع = المبلغ الأساسي بالضبط
    const B = C.toBase(inv.total, inv.rate);
    const comps = [];
    for (const l of lines) {
      const cost = l.tax_recoverable === 1 ? l.net : l.total;
      comps.push({ type: 'line', l, fc: cost });
      if (l.tax_recoverable === 1 && !D.isZero(l.tax)) comps.push({ type: 'tax', l, fc: l.tax });
    }
    const shares = D.allocate(B, comps.map((c) => c.fc), 'amount', C.base().code);
    comps.forEach((c, i) => { c.base = shares[i]; });
    const sg = inv.kind === 'credit_note' ? -1 : 1;
    const sgn = (x) => (sg < 0 ? D.canonical(D.neg(x)) : D.canonical(x));
    const gl = []; const plans = []; let varTotal = '0'; let grniTotal = '0';
    const grniAcc = () => C.settingAcc('grni_account_id', 'grni');
    const addVar = (v) => { varTotal = D.canonical(D.add(varTotal, v)); };
    for (const c of comps) atLine(c.l.line_no, () => {
      const l = c.l;
      if (c.type === 'tax') {
        const t = db.prepare('SELECT account_id FROM pur_tax_codes WHERE id = ?').get(l.tax_code_id);
        if (!t || !t.account_id) fail(409, 'ACCOUNTING_SETTINGS_MISSING', 'حساب ضريبة المدخلات غير محدد لرمز الضريبة', { role: 'tax' });
        gl.push(C.fcLine('tax', t.account_id, inv, sgn(c.fc), sgn(c.base), l.cost_center_id));
        return;
      }
      if (l.line_kind === 'service' || l.line_kind === 'opening') {
        gl.push(C.fcLine(l.line_kind === 'opening' ? 'opening' : 'expense', l.account_id, inv, sgn(c.fc), sgn(c.base), l.cost_center_id));
        db.prepare('UPDATE pur_invoice_lines SET base_amount = ? WHERE id = ?').run(c.base, l.id);
        return;
      }
      if (l.line_kind === 'item') {
        const rl = db.prepare('SELECT * FROM pur_receipt_lines WHERE id = ?').get(l.receipt_line_id);
        let g; let diff;
        if (inv.kind === 'credit_note') {
          g = C.grniMove(rl, 'credit_note', id, inv.invoice_date, l.base_qty);            // يعيد فتح المستلم غير المفوتر بالقيمة الأصلية
          diff = D.canonical(D.sub(c.base, g));                                                // AP مدين c.base، GRNI دائن g، الفرق للفروق
          gl.push(C.baseLine('grni', grniAcc(), D.canonical(D.neg(g))));
          if (!D.isZero(diff)) gl.push(C.baseLine('variance', null, D.canonical(D.neg(diff))));
          addVar(D.neg(diff)); grniTotal = D.canonical(D.sub(grniTotal, g));
          db.prepare('UPDATE pur_invoice_lines SET base_amount = ?, grni_base = ?, variance_base = ? WHERE id = ?').run(c.base, g, D.canonical(D.neg(diff)), l.id);
        } else {
          const o = C.grniOpen(rl.id);
          const clearQty = D.canonical(D.min(l.base_qty, D.max(o.qty, '0')));
          g = D.canonical(D.neg(C.grniMove(rl, 'invoice', id, inv.invoice_date, D.canonical(D.neg(clearQty)))));
          diff = D.canonical(D.sub(c.base, g));
          const pl = C.capitalizePlan(rl, diff);
          plans.push(pl);
          gl.push(C.baseLine('grni', grniAcc(), D.add(g, pl.onhand)));
          if (!D.isZero(pl.consumed)) { gl.push(C.baseLine('variance', null, pl.consumed)); addVar(pl.consumed); }
          grniTotal = D.canonical(D.add(grniTotal, g));
          db.prepare('UPDATE pur_invoice_lines SET base_amount = ?, grni_base = ?, variance_base = ? WHERE id = ?').run(c.base, g, diff, l.id);
        }
        return;
      }
      if (l.line_kind === 'price') {
        const rl = db.prepare('SELECT * FROM pur_receipt_lines WHERE id = ?').get(l.receipt_line_id);
        const pl = C.capitalizePlan(rl, sgn(c.base));
        plans.push(pl);
        gl.push(C.baseLine('grni', grniAcc(), pl.onhand));
        if (!D.isZero(pl.consumed)) { gl.push(C.baseLine('variance', null, pl.consumed)); addVar(pl.consumed); }
        db.prepare('UPDATE pur_invoice_lines SET base_amount = ?, variance_base = ? WHERE id = ?').run(c.base, sgn(c.base), l.id);
        return;
      }
      if (l.line_kind === 'landed_cost') {
        const al = db.prepare('SELECT * FROM pur_lc_allocations WHERE invoice_line_id = ? ORDER BY id').all(l.id);
        const parts = D.allocate(c.base, al.map((a) => a.amount), 'amount', C.base().code);
        al.forEach((a, k) => {
          const rl = db.prepare('SELECT * FROM pur_receipt_lines WHERE id = ?').get(a.receipt_line_id);
          const pl = C.capitalizePlan(rl, parts[k]);
          plans.push(pl);
          gl.push(C.baseLine('grni', grniAcc(), pl.onhand));
          if (!D.isZero(pl.consumed)) { gl.push(C.baseLine('variance', null, pl.consumed)); addVar(pl.consumed); }
          db.prepare('UPDATE pur_lc_allocations SET amount_base = ?, onhand_base = ?, consumed_base = ? WHERE id = ?').run(parts[k], pl.onhand, pl.consumed, a.id);
        });
        db.prepare('UPDATE pur_invoice_lines SET base_amount = ?, variance_base = ? WHERE id = ?').run(c.base, c.base, l.id);
      }
    });
    if (gl.some((x) => x.accountId == null)) { const va = C.settingAcc('price_variance_account_id', 'variance'); for (const x of gl) if (x.accountId == null) x.accountId = va; }
    const apAcc = C.apAccountOf(s);
    gl.push(C.fcLine('ap', apAcc, inv, sgn(D.neg(inv.total)), sgn(D.neg(B))));
    // التحميل على المخزون عبر محرك المخزون (مستند إعادة تقييم لكل مخزن) ثم القيد عبر ledger.post
    const docs = C.capitalizeApply(ctx, plans, { date: inv.invoice_date, ref: num.number, reason: `تحميل تكلفة من ${num.number}` });
    const j = C.postJournal(ctx, { sourceKind: inv.kind, sourceId: id, branchId: inv.branch_id, date: inv.invoice_date, description: `${({ invoice: 'فاتورة مورد', debit_note: 'إشعار مدين مورد', credit_note: 'إشعار دائن مورد' })[inv.kind]} ${num.number} — ${s.code}`, lines: gl });
    const due = dueDateOf(inv, s);
    C.apEntry({ date: inv.invoice_date, dueDate: inv.kind === 'credit_note' ? null : due, branchId: inv.branch_id, supplierId: s.id, ledger: 'ap', docKind: inv.kind, docId: id, docNumber: num.number,
      accountId: apAcc, currencyId: inv.currency_id, ...(sg > 0 ? { creditFc: inv.total, credit: B } : { debitFc: inv.total, debit: B }), journalId: j.journalId,
      description: inv.supplier_invoice_no ? `${inv.supplier_invoice_no}` : null });
    const period = services.fiscal.assertOpen(inv.invoice_date);
    db.prepare(`UPDATE pur_invoices SET status = 'posted', number = ?, series_id = ?, fiscal_year_id = ?, fiscal_period_id = ?, due_date = ?, base_total = ?, ap_account_id = ?, journal_id = ?,
      posted_by = ?, posted_at = ${stamp} WHERE id = ?`).run(num.number, num.seriesId, num.fiscalYearId, period.id, due, B, apAcc, j.journalId, ctx.user.id, id);
    audit.fromCtx(ctx, { action: 'purchasing.invoice_posted', source: 'purchasing', entityType: 'pur_invoice', entityId: id, details: { number: num.number, kind: inv.kind, supplier: s.code,
      total: inv.total, currency: code, rate: inv.rate, rateSource: inv.rate_source, baseTotal: B, glNumber: j.glNumber, grni: grniTotal, variance: varTotal,
      inventory: docs.map((x) => x.number), match: inv.kind === 'invoice' ? (exceptions.length ? 'overridden' : res.length ? 'matched' : 'na') : 'na',
      ...(exceptions.length ? { overrideReason: inv.override_reason, exceptions } : {}), ...(direct ? { direct: true, directReason: inv.direct_reason } : {}) } });
    return { id, number: num.number, glNumber: j.glNumber, total: inv.total, baseTotal: B, dueDate: due, inventoryDocs: docs };
  }

  function reverseInvoice(ctx, id, d) {
    const inv = invVisible(ctx, id);
    if (inv.status !== 'posted') fail(409, 'NOT_POSTED', 'الفاتورة غير مرحّلة');
    const st = db.prepare('SELECT 1 FROM pur_settlements WHERE (invoice_id = ? OR credit_id = ?) AND reversed = 0 LIMIT 1').get(id, id);
    if (st) fail(409, 'INVOICE_SETTLED', 'على المستند سداد أو تسويات فعالة؛ ألغِ التسويات/اعكس السداد أولًا');
    const rf = db.prepare("SELECT f.number FROM pur_refund_lines l JOIN pur_refunds f ON f.id = l.refund_id WHERE l.credit_id = ? AND f.status = 'posted' LIMIT 1").get(id);
    if (rf) fail(409, 'SOURCE_HAS_REFUNDS', 'استُرد من هذا الإشعار مبلغ نقدًا؛ اعكس مستند الاسترداد أولًا', { refund: rf.number });   // [v1.3.0 A1]
    const notes = db.prepare("SELECT number FROM pur_invoices WHERE original_invoice_id = ? AND status = 'posted' LIMIT 1").get(id);
    if (notes) fail(409, 'INVOICE_HAS_NOTES', 'على الفاتورة إشعارات مرحّلة؛ اعكسها أولًا', { document: notes.number });
    if (inv.kind !== 'credit_note') {
      // إشعار دائن لاحق على نفس سطور الاستلام يعتمد على هذه الفوترة
      const later = db.prepare(`SELECT i.number FROM pur_invoice_lines il JOIN pur_invoices i ON i.id = il.invoice_id WHERE i.kind = 'credit_note' AND i.status = 'posted' AND il.return_line_id IS NULL
        AND il.line_kind = 'item' AND il.receipt_line_id IN (SELECT receipt_line_id FROM pur_invoice_lines WHERE invoice_id = ? AND line_kind = 'item') AND i.posted_at > ? LIMIT 1`).get(id, inv.posted_at);
      if (later) fail(409, 'INVOICE_HAS_NOTES', 'إشعار دائن لاحق على نفس الكميات؛ اعكسه أولًا', { document: later.number });
    }
    const date = d.date || (C.today() > inv.invoice_date ? C.today() : inv.invoice_date);
    if (date < inv.invoice_date) fail(409, 'REVERSAL_DATE', 'تاريخ العكس لا يسبق تاريخ المستند');
    C.preflight(ctx, inv.branch_id, date);
    // عكس إعادة التقييم عبر محرك المخزون (يُرفض إن تغيّر المخزون بما يمنع العكس)
    const out = [];
    for (const x of db.prepare(`SELECT id FROM inv_documents WHERE source_module = 'purchases' AND doc_type = 'adjust_in' AND external_ref = ? AND status = 'posted' ORDER BY id DESC`).all(inv.number)) {
      out.push(services.inventory.documents.reverse(ctx, x.id, { reason: `عكس ${inv.number}: ${d.reason}`.slice(0, 500), date }, { internal: true }));
    }
    C.reverseGrni(inv.kind === 'credit_note' ? 'credit_note' : 'invoice', id, date, id);
    const j = C.reverseJournal(ctx, inv.journal_id, { date, description: `عكس ${inv.number}` });
    C.reverseApEntries(inv.kind, id, { date, journalId: j.journalId, number: inv.number });
    db.prepare(`UPDATE pur_invoices SET status = 'reversed', reversal_reason = ?, reversal_journal_id = ?, reversed_by = ?, reversed_at = ${stamp} WHERE id = ?`).run(d.reason, j.journalId, ctx.user.id, id);
    audit.fromCtx(ctx, { action: 'purchasing.invoice_reversed', source: 'purchasing', entityType: 'pur_invoice', entityId: id, details: { number: inv.number, reason: d.reason, date, glNumber: j.glNumber, inventory: out.map((x) => x.number) } });
    return { id, number: inv.number, glNumber: j.glNumber };
  }

  /** عرض المطابقة الثلاثية لكل سطر: الأمر (كمية/سعر/ضريبة)، الاستلام (مقبول/مرفوض/مرتجع)، المفوتر، والنتائج المحفوظة. */
  function matchView(id) {
    const inv = invRow(id);
    const results = db.prepare('SELECT r.*, l.line_no FROM pur_match_results r JOIN pur_invoice_lines l ON l.id = r.invoice_line_id WHERE r.invoice_id = ? ORDER BY l.line_no, r.id').all(id);
    const lines = db.prepare("SELECT * FROM pur_invoice_lines WHERE invoice_id = ? AND (receipt_line_id IS NOT NULL OR order_line_id IS NOT NULL) ORDER BY line_no").all(id).map((l) => {
      const rl = l.receipt_line_id ? db.prepare('SELECT rl.*, r.number FROM pur_receipt_lines rl JOIN pur_receipts r ON r.id = rl.receipt_id WHERE rl.id = ?').get(l.receipt_line_id) : null;
      const ol = l.order_line_id ? db.prepare('SELECT ol.*, o.number FROM pur_order_lines ol JOIN pur_orders o ON o.id = ol.order_id WHERE ol.id = ?').get(l.order_line_id) : null;
      const it = l.item_id ? C.itemRow(l.item_id) : null;
      return { lineNo: l.line_no, lineKind: l.line_kind, itemCode: it ? it.code : null, itemNameAr: it ? it.name_ar : null, itemNameEn: it ? it.name_en : null,
        order: ol ? { number: ol.number, qty: ol.base_qty, unitPrice: D.canonical(D.toStorage(D.div(ol.net, ol.base_qty).toDecimalPlaces(10), 'unit_price')), taxRate: ol.tax_rate } : null,
        receipt: rl ? { number: rl.number, accepted: D.canonical(D.mul(rl.qty_accepted, rl.factor)), rejected: D.canonical(D.mul(rl.qty_rejected, rl.factor)), inspection: D.canonical(D.mul(rl.qty_inspection, rl.factor)),
          received: rl.base_qty, returned: S.returnedOf(rl.id), invoicedBefore: S.invoicedOf(rl.id, id), unitPrice: D.canonical(D.toStorage(D.div(rl.unit_price, rl.factor).toDecimalPlaces(10), 'unit_price')) } : null,
        invoice: { qty: l.base_qty, unitPrice: D.isZero(l.base_qty) ? '0' : D.canonical(D.toStorage(D.div(l.net, l.base_qty).toDecimalPlaces(10), 'unit_price')), tax: l.tax, net: l.net },
        checks: results.filter((r) => r.line_no === l.line_no).map((r) => ({ type: r.check_type, expected: r.expected, actual: r.actual, difference: r.difference, tolerance: r.tolerance, passed: r.passed === 1 })) };
    });
    return { invoiceId: id, number: inv.number, status: inv.status, matchStatus: inv.match_status, overrideReason: inv.override_reason, overrideBy: userName(inv.override_by), overrideAt: inv.override_at, lines };
  }

  function outstanding(i) {
    const s = db.prepare('SELECT dec_sum(dec_add(amount, discount)) a, dec_sum(invoice_base) b FROM pur_settlements WHERE invoice_id = ? AND reversed = 0').get(i.id);
    const c = db.prepare("SELECT dec_sum(amount) a, dec_sum(source_base) b FROM pur_settlements WHERE credit_id = ? AND reversed = 0").get(i.id);
    if (i.kind === 'credit_note') {
      // [v1.3.0 A1] والمسترد نقدًا من الإشعار (استردادات مرحّلة غير معكوسة)
      const r = db.prepare("SELECT dec_sum(l.amount) a, dec_sum(l.source_base) b FROM pur_refund_lines l JOIN pur_refunds f ON f.id = l.refund_id WHERE l.credit_id = ? AND f.status = 'posted'").get(i.id);
      return { fc: D.canonical(D.sub(D.sub(i.total, c.a || '0'), r.a || '0')), base: D.canonical(D.sub(D.sub(i.base_total || '0', c.b || '0'), r.b || '0')) };
    }
    return { fc: D.canonical(D.sub(i.total, s.a || '0')), base: D.canonical(D.sub(i.base_total || '0', s.b || '0')) };
  }

  function getInvoice(ctx, id) {
    const i = invVisible(ctx, id);
    const s = C.supplierRow(i.supplier_id);
    const lines = db.prepare('SELECT * FROM pur_invoice_lines WHERE invoice_id = ? ORDER BY line_no').all(id).map((l) => {
      const it = l.item_id ? C.itemRow(l.item_id) : null;
      const rl = l.receipt_line_id ? db.prepare('SELECT rl.line_no, r.id, r.number FROM pur_receipt_lines rl JOIN pur_receipts r ON r.id = rl.receipt_id WHERE rl.id = ?').get(l.receipt_line_id) : null;
      const acc = l.account_id ? db.prepare('SELECT code, name_ar, name_en FROM accounts WHERE id = ?').get(l.account_id) : null;
      return { id: l.id, lineNo: l.line_no, lineKind: l.line_kind, receiptLineId: l.receipt_line_id, receipt: rl ? { id: rl.id, number: rl.number, lineNo: rl.line_no } : null,
        orderLineId: l.order_line_id, returnLineId: l.return_line_id, itemId: l.item_id, itemCode: it ? it.code : null, itemNameAr: it ? it.name_ar : null, itemNameEn: it ? it.name_en : null,
        description: l.description, unitId: l.unit_id, unitCode: unitCode(l.unit_id), factor: l.factor, qty: l.qty, baseQty: l.base_qty, unitPrice: l.unit_price, discountPct: l.discount_pct,
        discount: l.discount, taxCodeId: l.tax_code_id, taxRate: l.tax_rate, taxRecoverable: l.tax_recoverable === 1, gross: l.gross, net: l.net, tax: l.tax, total: l.total,
        accountId: l.account_id, accountCode: acc ? acc.code : null, costCenterId: l.cost_center_id, lcType: l.lc_type, lcBasis: l.lc_basis, baseAmount: l.base_amount, grniBase: l.grni_base,
        varianceBase: l.variance_base, notes: l.notes,
        allocations: l.line_kind === 'landed_cost' ? db.prepare(`SELECT a.*, rl.line_no, r.number, i.code item_code FROM pur_lc_allocations a JOIN pur_receipt_lines rl ON rl.id = a.receipt_line_id
          JOIN pur_receipts r ON r.id = rl.receipt_id JOIN inv_items i ON i.id = rl.item_id WHERE a.invoice_line_id = ? ORDER BY a.id`).all(l.id).map((a) => ({ receiptLineId: a.receipt_line_id,
          receiptNumber: a.number, receiptLineNo: a.line_no, itemCode: a.item_code, basisValue: a.basis_value, amount: a.amount, amountBase: a.amount_base, onhandBase: a.onhand_base, consumedBase: a.consumed_base })) : null };
    });
    const o = i.status === 'posted' ? outstanding(i) : null;
    const inv = i.number ? db.prepare(`SELECT id, number, gl_number glNumber, doc_date date FROM inv_documents WHERE source_module = 'purchases' AND doc_type = 'adjust_in' AND external_ref = ? ORDER BY id`).all(i.number) : [];
    return { id: i.id, kind: i.kind, isOpening: i.is_opening === 1, number: i.number, status: i.status, branchId: i.branch_id, supplierId: s.id,
      supplier: { id: s.id, code: s.code, nameAr: s.name_ar, nameEn: s.name_en }, supplierInvoiceNo: i.supplier_invoice_no, invoiceDate: i.invoice_date, dueDate: i.due_date,
      currencyId: i.currency_id, currency: C.cur(i.currency_id).code, rate: i.rate, rateSource: i.rate_source, rateReason: i.rate_reason, paymentTermId: i.payment_term_id,
      paymentTerms: i.payment_snapshot ? JSON.parse(i.payment_snapshot) : null, costCenterId: i.cost_center_id, orderId: i.order_id, originalInvoiceId: i.original_invoice_id, returnId: i.return_id,
      directReason: i.direct_reason, duplicateReason: i.duplicate_reason, overReason: i.over_reason, matchStatus: i.match_status, overrideReason: i.override_reason, overrideBy: userName(i.override_by),
      gross: i.gross, discount: i.discount, tax: i.tax, total: i.total, baseTotal: i.base_total, baseCurrency: C.base().code, outstanding: o ? o.fc : null, outstandingBase: o ? o.base : null,
      glNumber: C.journalNumber(i.journal_id), reversalGlNumber: C.journalNumber(i.reversal_journal_id), gl: C.glOf(i.journal_id), inventoryDocs: inv, notes: i.notes, reversalReason: i.reversal_reason,
      createdBy: userName(i.created_by), postedBy: userName(i.posted_by), postedAt: i.posted_at, reversedBy: userName(i.reversed_by), reversedAt: i.reversed_at, lines,
      matching: i.kind === 'invoice' ? matchView(id) : null,
      settlements: db.prepare(`SELECT st.*, p.number payment_number, c.number credit_number FROM pur_settlements st LEFT JOIN pur_payments p ON p.id = st.payment_id LEFT JOIN pur_invoices c ON c.id = st.credit_id
        WHERE (st.invoice_id = ? OR st.credit_id = ?) ORDER BY st.id`).all(id, id).map((x) => ({ id: x.id, number: x.number, kind: x.kind, date: x.settle_date, amount: x.amount, discount: x.discount,
        paymentId: x.payment_id, paymentNumber: x.payment_number, creditId: x.credit_id, creditNumber: x.credit_number, invoiceId: x.invoice_id, fx: x.fx_base, reversed: x.reversed === 1 })) };
  }
  function listInvoices(ctx, q = {}) {
    const w = []; const p = [];
    const bf = ctx.access.sqlFilter('i.branch_id', q.branchId); w.push(bf.sql); p.push(...bf.params);
    const sf = C.supplierSql(ctx, 'i.supplier_id'); w.push(sf.sql); p.push(...sf.params);
    if (KINDS.includes(q.kind)) { w.push('i.kind = ?'); p.push(q.kind); }
    if (q.status) { w.push('i.status = ?'); p.push(String(q.status)); }
    if (['na', 'pending', 'matched', 'exception', 'overridden'].includes(q.matchStatus)) { w.push('i.match_status = ?'); p.push(q.matchStatus); }
    if (/^\d+$/.test(q.supplierId || '')) { w.push('i.supplier_id = ?'); p.push(Number(q.supplierId)); }
    if (C.DATE_RE.test(q.from || '')) { w.push('i.invoice_date >= ?'); p.push(q.from); }
    if (C.DATE_RE.test(q.to || '')) { w.push('i.invoice_date <= ?'); p.push(q.to); }
    if (q.open === '1') w.push("i.status = 'posted' AND i.kind IN ('invoice', 'debit_note')");
    if (/^\d+$/.test(q.currencyId || '')) { w.push('i.currency_id = ?'); p.push(Number(q.currencyId)); }
    if (q.q) { w.push("(i.number LIKE ? ESCAPE '\\' OR i.supplier_invoice_no LIKE ? ESCAPE '\\' OR s.code LIKE ? ESCAPE '\\' OR s.name_ar LIKE ? ESCAPE '\\' OR s.name_en LIKE ? ESCAPE '\\')"); const x = '%' + String(q.q).slice(0, 60).replace(/[\\%_]/g, '\\$&') + '%'; p.push(x, x, x, x, x); }
    const limit = Math.min(Number.parseInt(q.limit, 10) || 100, 1000); const offset = Math.max(Number.parseInt(q.offset, 10) || 0, 0);
    const total = db.prepare(`SELECT count(*) c FROM pur_invoices i JOIN pur_suppliers s ON s.id = i.supplier_id WHERE ${w.join(' AND ')}`).get(...p).c;
    const rows = db.prepare(`SELECT i.*, s.code supplier_code, s.name_ar, s.name_en, c.code currency_code,
      (SELECT dec_sum(dec_add(amount, discount)) FROM pur_settlements x WHERE x.invoice_id = i.id AND x.reversed = 0) settled, (SELECT dec_sum(amount) FROM pur_settlements x WHERE x.credit_id = i.id AND x.reversed = 0) used
      FROM pur_invoices i JOIN pur_suppliers s ON s.id = i.supplier_id JOIN currencies c ON c.id = i.currency_id WHERE ${w.join(' AND ')} ORDER BY i.invoice_date DESC, i.id DESC LIMIT ? OFFSET ?`).all(...p, limit, offset);
    let items = rows.map((i) => ({ id: i.id, kind: i.kind, number: i.number, status: i.status, invoiceDate: i.invoice_date, dueDate: i.due_date, supplierId: i.supplier_id, supplierCode: i.supplier_code,
      supplierNameAr: i.name_ar, supplierNameEn: i.name_en, supplierInvoiceNo: i.supplier_invoice_no, currency: i.currency_code, total: i.total, matchStatus: i.match_status, isOpening: i.is_opening === 1,
      outstanding: i.status === 'posted' ? D.canonical(D.sub(i.total, (i.kind === 'credit_note' ? i.used : i.settled) || '0')) : null }));
    if (q.open === '1') items = items.filter((x) => D.gt(x.outstanding, '0'));
    return { total, limit, offset, items };
  }

  return { invoices, outstanding, match, KINDS, LC_TYPES, LC_BASES };
}

module.exports = { createInvoices };
