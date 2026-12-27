'use strict';
const path = require('node:path');
const { HttpError } = require('../../core/errors');
const { idParam } = require('../../core/validate');
const { writeSheet, sendXlsx } = require('../../core/xlsx');
const { registerMasterRoutes, masterActions } = require('../../core/master');
const { createCommon } = require('./common');
const { createSuppliers } = require('./suppliers');
const { createProcurement } = require('./procure');
const { createStock } = require('./stock');
const { createInvoices } = require('./invoices');
const { createPayments } = require('./payments');
const { createSupplierRefunds } = require('./refunds');
const { createReports } = require('./reports');

/**
 * المشتريات والموردون والحسابات الدائنة (المرحلة 7، الإصدار 0.8.0).
 * طبقة تنسيق فوق المحركات المعتمدة — لا مصدر حقيقة موازٍ:
 *  - المخزون: services.inventory.documents (createDraft/post/reverse/revalue) بمصدر purchases.
 *  - الأستاذ: services.ledger.post() (مصدر purchasing، origin subledger) عبر pur_journals/pur_gl_lines.
 *  - الخزينة: الخزائن المعرّفة وحسابها المحاسبي (لا يوجد دفتر خزينة مستقل في المشروع؛ لا يُنشأ بديل).
 *  - لا محرك موافقات في المشروع: الاعتماد بصلاحيات مباشرة وإعداد «المعتمِد غير المنشئ».
 * الصلاحيات: آلية resource.action القائمة تقبل جزأين فقط، فالمطلوب purchasing.<x>.<y> يقابل purchasing_<x>.<y>
 * (مثل purchasing.suppliers.view = purchasing_suppliers.view)؛ edit/deactivate للموردين = update/disable القياسيتان.
 */
module.exports = {
  name: 'purchasing',
  version: '1.0.0',
  dependsOn: ['company-setup', 'security', 'fiscal-years', 'chart-accounts', 'cost-centers', 'currencies', 'units', 'numbering', 'journal', 'year-end', 'treasury', 'payment-terms', 'inventory'],
  migrationsDir: path.join(__dirname, 'migrations'),

  register(router, services) {
    const { db, audit } = services;
    const G = 'purchasing';
    services.permissions.register('purchasing', [
      { resource: 'purchasing', group: G, actions: ['view'], special: ['override_rate', 'credit_override'] },
      { resource: 'purchasing_suppliers', group: G, actions: masterActions(), special: ['view_bank', 'manage_bank', 'misc'] },
      { resource: 'purchasing_supplier_groups', group: G, actions: masterActions() },
      { resource: 'purchasing_tax_codes', group: G, actions: masterActions() },
      { resource: 'purchasing_requisitions', group: G, actions: ['view', 'create', 'approve', 'print'], special: ['submit', 'reject', 'cancel'] },
      { resource: 'purchasing_rfq', group: G, actions: ['view', 'create', 'print'], special: ['edit', 'compare', 'award', 'award_override'] },
      { resource: 'purchasing_orders', group: G, actions: ['view', 'create', 'approve', 'print'], special: ['edit_draft', 'submit', 'confirm', 'amend', 'close', 'cancel', 'direct'] },
      { resource: 'purchasing_receipts', group: G, actions: ['view', 'create', 'post', 'print'], special: ['edit_draft', 'reverse', 'direct', 'over_receive'] },
      { resource: 'purchasing_invoices', group: G, actions: ['view', 'create', 'post', 'print'], special: ['edit_draft', 'reverse', 'direct', 'duplicate_override'] },
      { resource: 'purchasing_matching', group: G, actions: ['view'], special: ['override'] },
      { resource: 'purchasing_landed_cost', group: G, actions: ['view', 'create', 'post'], special: ['allocate'] },
      { resource: 'purchasing_returns', group: G, actions: ['view', 'create', 'post', 'print'], special: ['reverse'] },
      { resource: 'purchasing_payments', group: G, actions: ['view', 'create', 'post', 'print'], special: ['reverse', 'advance'] },
      { resource: 'purchasing_refunds', group: G, actions: ['view', 'create', 'post', 'print'], special: ['reverse'] },   // [v1.3.0 A1]
      { resource: 'purchasing_supplier_accounts', group: G, actions: ['view'] },
      { resource: 'purchasing_reports', group: G, actions: ['view', 'print', 'export'] },
      { resource: 'purchasing_settings', group: G, actions: ['view'], special: ['manage'] },
      { resource: 'purchasing_accounting_settings', group: G, actions: ['view'], special: ['manage'] },
    ]);
    const C = createCommon(services);
    const SUP = createSuppliers(services, C);
    const PR = createProcurement(services, C);
    const ST = createStock(services, C, PR);
    const INV = createInvoices(services, C, PR, ST);
    const PAY = createPayments(services, C, INV);
    const RFD = createSupplierRefunds(services, C, INV, PAY);   // [v1.3.0 A1] استرداد نقدية من المورد
    const REP = createReports(services, C, { ...PR, payments: { advanceRemaining: PAY.advanceRemaining } });
    services.purchasing = { refunds: RFD, common: C, suppliers: SUP, ...PR, receipts: ST.receipts, returns: ST.returns, invoices: INV.invoices, payments: PAY.payments, reports: REP,
      applyAdvance: PAY.applyAdvance, applyCredit: PAY.applyCredit, unapply: PAY.unapply, chequeHooks: PAY.chequeHooks };

    // ── حماية البيانات المرتبطة من الحذف ──
    const used = (sql) => (d, x) => !!d.prepare(sql).get(...Array(sql.split('?').length - 1).fill(x));
    services.usage.register('account', 'purchasing', used(`SELECT 1 FROM pur_settings WHERE ? IN (ap_account_id, advance_account_id, grni_account_id, price_variance_account_id, fx_gain_account_id, fx_loss_account_id, discount_account_id)
      UNION ALL SELECT 1 FROM pur_tax_codes WHERE account_id = ? UNION ALL SELECT 1 FROM pur_supplier_groups WHERE ? IN (ap_account_id, advance_account_id)
      UNION ALL SELECT 1 FROM pur_suppliers WHERE ? IN (ap_account_id, advance_account_id) UNION ALL SELECT 1 FROM pur_gl_lines WHERE account_id = ? UNION ALL SELECT 1 FROM pur_invoice_lines WHERE account_id = ?
      UNION ALL SELECT 1 FROM pur_order_lines WHERE account_id = ? LIMIT 1`));
    services.usage.register('branch', 'purchasing', used('SELECT 1 FROM pur_orders WHERE branch_id = ? UNION ALL SELECT 1 FROM pur_requisitions WHERE branch_id = ? UNION ALL SELECT 1 FROM pur_supplier_branches WHERE branch_id = ? LIMIT 1'));
    services.usage.register('cost_center', 'purchasing', used('SELECT 1 FROM pur_invoice_lines WHERE cost_center_id = ? UNION ALL SELECT 1 FROM pur_order_lines WHERE cost_center_id = ? UNION ALL SELECT 1 FROM pur_gl_lines WHERE cost_center_id = ? LIMIT 1'));
    services.usage.register('currency', 'purchasing', used('SELECT 1 FROM pur_suppliers WHERE currency_id = ? UNION ALL SELECT 1 FROM pur_invoices WHERE currency_id = ? UNION ALL SELECT 1 FROM pur_orders WHERE currency_id = ? LIMIT 1'));
    services.usage.register('payment_term', 'purchasing', used('SELECT 1 FROM pur_suppliers WHERE payment_term_id = ? UNION ALL SELECT 1 FROM pur_orders WHERE payment_term_id = ? UNION ALL SELECT 1 FROM pur_invoices WHERE payment_term_id = ? LIMIT 1'));
    services.usage.register('payment_method', 'purchasing', used('SELECT 1 FROM pur_payments WHERE payment_method_id = ? LIMIT 1'));
    services.usage.register('treasury', 'purchasing', used('SELECT 1 FROM pur_payments WHERE treasury_id = ? UNION ALL SELECT 1 FROM pur_refunds WHERE treasury_id = ? LIMIT 1'));
    services.usage.register('unit', 'purchasing', used('SELECT 1 FROM pur_order_lines WHERE unit_id = ? UNION ALL SELECT 1 FROM pur_requisition_lines WHERE unit_id = ? LIMIT 1'));
    services.usage.register('inv_item', 'purchasing', used('SELECT 1 FROM pur_order_lines WHERE item_id = ? UNION ALL SELECT 1 FROM pur_requisition_lines WHERE item_id = ? UNION ALL SELECT 1 FROM pur_rfq_lines WHERE item_id = ? LIMIT 1'));
    services.usage.register('inv_warehouse', 'purchasing', used('SELECT 1 FROM pur_receipts WHERE warehouse_id = ? OR reject_warehouse_id = ? UNION ALL SELECT 1 FROM pur_orders WHERE warehouse_id = ? LIMIT 1'));
    services.usage.register('pur_supplier', 'purchasing', used(`SELECT 1 FROM pur_orders WHERE supplier_id = ? UNION ALL SELECT 1 FROM pur_receipts WHERE supplier_id = ? UNION ALL SELECT 1 FROM pur_invoices WHERE supplier_id = ?
      UNION ALL SELECT 1 FROM pur_payments WHERE supplier_id = ? UNION ALL SELECT 1 FROM pur_quotes WHERE supplier_id = ? LIMIT 1`));
    services.usage.register('pur_supplier_group', 'purchasing', used('SELECT 1 FROM pur_suppliers WHERE group_id = ? LIMIT 1'));
    services.usage.register('pur_tax_code', 'purchasing', used('SELECT 1 FROM pur_order_lines WHERE tax_code_id = ? UNION ALL SELECT 1 FROM pur_invoice_lines WHERE tax_code_id = ? UNION ALL SELECT 1 FROM pur_quote_lines WHERE tax_code_id = ? LIMIT 1'));
    services.fiscal.registerPeriodActivity('purchasing', (d, periodId) => d.prepare('SELECT count(*) c FROM pur_journals WHERE fiscal_period_id = ?').get(periodId).c
      + d.prepare("SELECT count(*) c FROM pur_receipts WHERE fiscal_period_id = ? AND status <> 'draft'").get(periodId).c);
    // [v1.2.1 FIX-07/08] حسابات مراقبة المشتريات: الموردون والدفعات المقدمة (لكل حساب وفرع)، والمستلم غير المفوتر (حساب الإعداد الحالي)
    const apAccounts = () => { const s = C.settings(); return [...new Set([s.ap_account_id, s.advance_account_id,
      ...db.prepare(`SELECT ap_account_id a FROM pur_supplier_groups UNION SELECT advance_account_id FROM pur_supplier_groups UNION SELECT ap_account_id FROM pur_suppliers
        UNION SELECT advance_account_id FROM pur_suppliers UNION SELECT DISTINCT account_id FROM pur_ap_entries`).all().map((r) => r.a)].filter(Boolean))]; };
    services.ledger.registerControl({ key: 'suppliers', label: { ar: 'الموردون', en: 'Suppliers' }, accounts: apAccounts,
      // [v1.2.1 مراجعة] سؤال مفهرس لحساب واحد (pur_ap_entries_account) بدل مسح الدفتر في كل مستند
      includes: (a) => { const s = C.settings(); return s.ap_account_id === a || s.advance_account_id === a
        || !!db.prepare('SELECT 1 FROM pur_supplier_groups WHERE ap_account_id = ? OR advance_account_id = ? LIMIT 1').get(a, a)
        || !!db.prepare('SELECT 1 FROM pur_suppliers WHERE ap_account_id = ? OR advance_account_id = ? LIMIT 1').get(a, a)
        || !!db.prepare('SELECT 1 FROM pur_ap_entries WHERE account_id = ? LIMIT 1').get(a); },
      subledgerFc: () => db.prepare('SELECT branch_id, account_id, currency_id, dec_sum(debit_fc) d, dec_sum(credit_fc) c FROM pur_ap_entries GROUP BY 1, 2, 3').all()
        .map((r) => ({ branchId: r.branch_id, accountId: r.account_id, currencyId: r.currency_id, amount: services.decimal.canonical(services.decimal.sub(r.d, r.c)) })),
      subledger: () => db.prepare('SELECT branch_id, account_id, dec_sum(debit) d, dec_sum(credit) c FROM pur_ap_entries GROUP BY branch_id, account_id').all()
        .map((r) => ({ branchId: r.branch_id, accountId: r.account_id, amount: services.decimal.canonical(services.decimal.sub(r.d, r.c)) })) });
    services.ledger.registerControl({ key: 'grni', label: { ar: 'مستلم غير مفوتر', en: 'Goods received not invoiced' },
      accounts: () => [C.settings().grni_account_id].filter(Boolean),
      subledger: () => { const a = C.settings().grni_account_id; if (!a) return [];
        return db.prepare('SELECT r.branch_id, dec_sum(m.value) v FROM pur_grni_moves m JOIN pur_receipt_lines rl ON rl.id = m.receipt_line_id JOIN pur_receipts r ON r.id = rl.receipt_id GROUP BY r.branch_id').all()
          .map((x) => ({ branchId: x.branch_id, accountId: a, amount: services.decimal.canonical(services.decimal.neg(x.v)) })); } });
    // [v1.2.1 FIX-07] حارس الخزينة لحسابات الموردين (USE_SUPPLIER_PAYMENT) يسجّله cash-bank (يُحمَّل بعد المشتريات) بالاعتماد على هذا التسجيل
    // فحص سلامة الأستاذ يشمل المشتريات: كل قيد مشتريات في الأستاذ بسطوره، وحسابات الموردين تطابق قيودها، والمستلم غير المفوتر لا يترك بواقي
    services.ledger.registerIntegrity(() => {
      const D = services.decimal; const problems = [];
      for (const r of db.prepare(`SELECT j.id, j.gl_number FROM pur_journals j WHERE j.gl_number IS NOT NULL AND (SELECT count(*) FROM pur_gl_lines l WHERE l.journal_id = j.id)
          <> (SELECT count(*) FROM gl_entries g WHERE g.source_type = 'purchasing' AND g.source_id = j.id)`).all()) problems.push({ type: 'PURCHASING_LEDGER_MISMATCH', journalId: r.id, number: r.gl_number });
      for (const r of db.prepare(`SELECT i.id, i.number, i.kind, i.base_total, (SELECT dec_sum(dec_add(e.debit, e.credit)) FROM pur_ap_entries e WHERE e.doc_kind = i.kind AND e.doc_id = i.id) ap
          FROM pur_invoices i WHERE i.status IN ('posted', 'reversed')`).all()) if (!r.ap || !D.eq(r.ap, r.base_total)) problems.push({ type: 'PURCHASING_AP_ENTRY_MISMATCH', invoice: r.number });
      for (const r of db.prepare(`SELECT receipt_line_id, dec_sum(qty) q, dec_sum(value) v FROM pur_grni_moves GROUP BY receipt_line_id HAVING dec_cmp(dec_sum(qty), '0') = 0 AND dec_cmp(dec_sum(value), '0') <> 0`).all()) {
        problems.push({ type: 'PURCHASING_GRNI_RESIDUE', receiptLineId: r.receipt_line_id, value: r.v });
      }
      // [v1.3.0 A1] كل استرداد مرحّل له سند قبض داخلي بنفس رقمه
      for (const r of db.prepare(`SELECT f.number FROM pur_refunds f WHERE f.status IN ('posted', 'reversed') AND NOT EXISTS (SELECT 1 FROM trs_vouchers v WHERE v.id = f.voucher_id AND v.number = f.number AND v.kind = 'receipt')`).all()) {
        problems.push({ type: 'PURCHASING_REFUND_VOUCHER_MISMATCH', refund: r.number });
      }
      return problems;
    });

    const P = (p) => ({ permission: p });
    const B = '/api/purchasing';
    const anyOf = (ctx, perms) => { if (!perms.some((p) => ctx.access.can(p))) throw new HttpError(403, 'FORBIDDEN', 'لا تملك صلاحية تنفيذ هذه العملية'); };
    const body = async (ctx) => (await ctx.body()) || {};
    const USE = ['purchasing.view', 'purchasing_suppliers.view', 'purchasing_requisitions.create', 'purchasing_rfq.create', 'purchasing_orders.create', 'purchasing_orders.edit_draft', 'purchasing_receipts.create',
      'purchasing_invoices.create', 'purchasing_returns.create', 'purchasing_payments.create', 'purchasing_refunds.view', 'purchasing_refunds.create', 'purchasing_reports.view', 'purchasing_supplier_accounts.view', 'purchasing_settings.manage', 'purchasing_accounting_settings.manage'];
    const use = (ctx) => anyOf(ctx, USE);

    // ── الثوابت والقوائم المرجعية لنماذج المشتريات (دون اشتراط صلاحيات وحداتها) ──
    router.get(`${B}/meta`, { auth: true }, () => ({
      supplierTypes: SUP.TYPES, invoiceKinds: INV.KINDS, lcTypes: INV.LC_TYPES, lcBases: INV.LC_BASES, reports: REP.REPORTS, baseCurrency: services.ledger.baseCurrency().code,
      baseCurrencyId: services.ledger.baseCurrency().id, today: services.ledger.today(), settings: (({ qtyTolerancePct, priceTolerancePct, taxToleranceAmount, overReceiptPct, requisitionApproval, orderApproval, dueSoonDays, agingBuckets }) =>
        ({ qtyTolerancePct, priceTolerancePct, taxToleranceAmount, overReceiptPct, requisitionApproval, orderApproval, dueSoonDays, agingBuckets }))(SUP.getSettings()),
    }));
    router.get(`${B}/ref/accounts/lookup`, { auth: true }, (ctx) => { use(ctx); return services.accounts.lookup(ctx, ctx.query); });
    router.get(`${B}/ref/cost-centers/lookup`, { auth: true }, (ctx) => { use(ctx); return services.costCenters.lookup(ctx, ctx.query); });
    router.get(`${B}/ref/units/lookup`, { auth: true }, (ctx) => { use(ctx); return services.units.lookup(ctx, ctx.query); });
    router.get(`${B}/ref/items/lookup`, { auth: true }, (ctx) => { use(ctx); return services.inventory.masters.items.lookup(ctx, ctx.query); });
    router.get(`${B}/ref/items/:id`, { auth: true }, (ctx) => { use(ctx); return services.inventory.masters.items.get(ctx, idParam(ctx.params.id)); });
    router.get(`${B}/ref/items/:id/units`, { auth: true }, (ctx) => { use(ctx); return services.inventory.masters.itemUnits(ctx, idParam(ctx.params.id)); });
    router.get(`${B}/ref/warehouses/lookup`, { auth: true }, (ctx) => {
      use(ctx);
      const r = services.inventory.masters.warehouses.lookup(ctx, { ...ctx.query, limit: '50' });
      return { ...r, items: r.items.filter((w) => services.inventory.warehouses.allowed(ctx, { id: w.id, branch_id: w.branchId })) };
    });
    router.get(`${B}/ref/treasuries/lookup`, { auth: true }, (ctx) => { use(ctx); return services.treasuries.lookup(ctx, ctx.query); });
    router.get(`${B}/ref/payment-terms/lookup`, { auth: true }, (ctx) => { use(ctx); return services.paymentTerms.lookup(ctx, ctx.query); });
    router.get(`${B}/ref/payment-methods/lookup`, { auth: true }, (ctx) => { use(ctx); return services.paymentMethods.lookup(ctx, ctx.query); });
    router.get(`${B}/ref/currencies/lookup`, { auth: true }, (ctx) => { use(ctx); return services.currencies.lookup(ctx, ctx.query); });
    router.get(`${B}/ref/branches`, { auth: true }, (ctx) => {
      use(ctx);
      const f = ctx.access.sqlFilter('id', 'all');
      return db.prepare(`SELECT id, code, name_ar nameAr, name_en nameEn FROM branches WHERE is_active = 1 AND ${f.sql} ORDER BY code`).all(...f.params);
    });

    // ── اللوحة والإعدادات ──
    router.get(`${B}/summary`, P('purchasing.view'), (ctx) => REP.summary(ctx));
    router.get(`${B}/settings`, { auth: true }, (ctx) => { anyOf(ctx, ['purchasing_settings.view', 'purchasing_accounting_settings.view', 'purchasing_settings.manage', 'purchasing_accounting_settings.manage']); return SUP.getSettings(); });
    router.put(`${B}/settings`, { auth: true }, async (ctx) => SUP.saveSettings(ctx, await body(ctx)));
    registerMasterRoutes(router, SUP.taxCodes, { base: `${B}/tax-codes`, resource: 'purchasing_tax_codes', lookupPerms: USE, exportFile: 'tax-codes' });
    registerMasterRoutes(router, SUP.groups, { base: `${B}/supplier-groups`, resource: 'purchasing_supplier_groups', lookupPerms: USE, exportFile: 'supplier-groups' });

    // ── الموردون ──
    const supplierAccount = (ctx, sid) => {
      SUP.suppliers.get(ctx, sid);
      const bf = ctx.access.sqlFilter('e.branch_id');
      const bal = db.prepare(`SELECT e.ledger, c.code currency, dec_sum(e.debit_fc) dfc, dec_sum(e.credit_fc) cfc, dec_sum(e.debit) d, dec_sum(e.credit) c FROM pur_ap_entries e JOIN currencies c ON c.id = e.currency_id
        WHERE ${bf.sql} AND e.supplier_id = ? GROUP BY e.ledger, c.code ORDER BY e.ledger, c.code`).all(...bf.params, sid).map((r) => ({ ledger: r.ledger, currency: r.currency,
        balanceFc: services.decimal.canonical(r.ledger === 'ap' ? services.decimal.sub(r.cfc, r.dfc) : services.decimal.sub(r.dfc, r.cfc)),
        balance: services.decimal.canonical(r.ledger === 'ap' ? services.decimal.sub(r.c, r.d) : services.decimal.sub(r.d, r.c)) }));
      return { supplierId: sid, baseCurrency: services.ledger.baseCurrency().code, balances: bal, exposure: PR.orders.exposure(sid),
        openInvoices: INV.invoices.list(ctx, { supplierId: String(sid), open: '1', limit: '1000' }).items, advances: REP.run(ctx, 'advances', { supplierId: String(sid) }).rows };
    };
    registerMasterRoutes(router, SUP.suppliers, { base: `${B}/suppliers`, resource: 'purchasing_suppliers', lookupPerms: USE, exportFile: 'suppliers', extra(r) {
      r.get(`${B}/suppliers/similar`, { auth: true }, (ctx) => { anyOf(ctx, ['purchasing_suppliers.create', 'purchasing_suppliers.update']); return SUP.similar(ctx, ctx.query); });
      r.get(`${B}/suppliers/:id/history`, P('purchasing_suppliers.view'), (ctx) => SUP.history(ctx, idParam(ctx.params.id)));
      r.get(`${B}/suppliers/:id/banks`, P('purchasing_suppliers.view'), (ctx) => SUP.banks(ctx, idParam(ctx.params.id)));
      r.post(`${B}/suppliers/:id/banks`, P('purchasing_suppliers.manage_bank'), async (ctx) => SUP.saveBank(ctx, idParam(ctx.params.id), null, await body(ctx)));
      r.put(`${B}/suppliers/:id/banks/:bankId`, P('purchasing_suppliers.manage_bank'), async (ctx) => SUP.saveBank(ctx, idParam(ctx.params.id), idParam(ctx.params.bankId), await body(ctx)));
      r.get(`${B}/suppliers/:id/account`, P('purchasing_supplier_accounts.view'), (ctx) => supplierAccount(ctx, idParam(ctx.params.id)));
    } });

    // ── مستند عام: قائمة/إنشاء/قراءة/تعديل/إلغاء + إجراءات ──
    const doc = (base, svc, perms, actions = {}) => {
      router.get(`${B}/${base}`, P(perms.view), (ctx) => svc.list(ctx, ctx.query));
      router.post(`${B}/${base}`, P(perms.create), async (ctx) => svc.get(ctx, svc.create(ctx, await body(ctx))));
      router.get(`${B}/${base}/:id`, P(perms.view), (ctx) => svc.get(ctx, idParam(ctx.params.id)));
      if (perms.edit) router.put(`${B}/${base}/:id`, P(perms.edit), async (ctx) => svc.get(ctx, svc.update(ctx, idParam(ctx.params.id), await body(ctx))));
      for (const [name, [perm, fn]] of Object.entries(actions)) router.post(`${B}/${base}/:id/${name}`, P(perm), async (ctx) => fn(ctx, idParam(ctx.params.id), await body(ctx)));
    };
    const R = PR.requisitions;
    doc('requisitions', R, { view: 'purchasing_requisitions.view', create: 'purchasing_requisitions.create', edit: 'purchasing_requisitions.create' }, {
      submit: ['purchasing_requisitions.submit', (ctx, id) => R.get(ctx, R.submit(ctx, id))], review: ['purchasing_requisitions.approve', (ctx, id) => R.get(ctx, R.review(ctx, id))],
      approve: ['purchasing_requisitions.approve', (ctx, id, b) => R.get(ctx, R.approve(ctx, id, b))], reject: ['purchasing_requisitions.reject', (ctx, id, b) => R.get(ctx, R.reject(ctx, id, b))],
      cancel: ['purchasing_requisitions.cancel', (ctx, id, b) => R.get(ctx, R.cancel(ctx, id, b))], close: ['purchasing_requisitions.cancel', (ctx, id, b) => R.get(ctx, R.close(ctx, id, b))],
      order: ['purchasing_orders.create', (ctx, id, b) => PR.orders.get(ctx, PR.orders.fromRequisition(ctx, id, b))],
      rfq: ['purchasing_rfq.create', (ctx, id, b) => PR.rfq.get(ctx, PR.rfq.create(ctx, { branchId: R.get(ctx, id).branchId, rfqDate: services.ledger.today(), ...b, requisitionId: id }))],
    });
    const Q = PR.rfq;
    doc('rfqs', Q, { view: 'purchasing_rfq.view', create: 'purchasing_rfq.create', edit: 'purchasing_rfq.edit' }, {
      send: ['purchasing_rfq.edit', (ctx, id) => Q.get(ctx, Q.send(ctx, id))], award: ['purchasing_rfq.award', (ctx, id, b) => Q.get(ctx, Q.award(ctx, id, b))],
      cancel: ['purchasing_rfq.edit', (ctx, id, b) => Q.get(ctx, Q.cancel(ctx, id, b))], order: ['purchasing_orders.create', (ctx, id, b) => PR.orders.get(ctx, Q.toOrder(ctx, id, b))],
    });
    router.put(`${B}/rfqs/:id/quotes/:supplierId`, P('purchasing_rfq.edit'), async (ctx) => Q.get(ctx, Q.saveQuote(ctx, idParam(ctx.params.id), idParam(ctx.params.supplierId), await body(ctx))));
    router.get(`${B}/rfqs/:id/compare`, { auth: true }, (ctx) => { anyOf(ctx, ['purchasing_rfq.compare', 'purchasing_rfq.view']); return Q.compare(ctx, idParam(ctx.params.id)); });
    const O = PR.orders;
    doc('orders', O, { view: 'purchasing_orders.view', create: 'purchasing_orders.create', edit: 'purchasing_orders.edit_draft' }, {
      submit: ['purchasing_orders.submit', (ctx, id, b) => O.get(ctx, O.submit(ctx, id, b))], approve: ['purchasing_orders.approve', (ctx, id, b) => O.get(ctx, O.approve(ctx, id, b))],
      reject: ['purchasing_orders.approve', (ctx, id, b) => O.get(ctx, O.reject(ctx, id, b))], confirm: ['purchasing_orders.confirm', (ctx, id) => O.get(ctx, O.confirm(ctx, id))],
      amend: ['purchasing_orders.amend', (ctx, id, b) => O.get(ctx, O.amend(ctx, id, b))], close: ['purchasing_orders.close', (ctx, id, b) => O.get(ctx, O.close(ctx, id, b))],
      cancel: ['purchasing_orders.cancel', (ctx, id, b) => O.get(ctx, O.cancel(ctx, id, b))], receipt: ['purchasing_receipts.create', (ctx, id, b) => ST.receipts.get(ctx, ST.receipts.fromOrder(ctx, id, b))],
    });
    router.get(`${B}/orders/:id/revisions/:rev`, P('purchasing_orders.view'), (ctx) => O.revision(ctx, idParam(ctx.params.id), Number.parseInt(ctx.params.rev, 10) || 0));
    const RC = ST.receipts;
    doc('receipts', RC, { view: 'purchasing_receipts.view', create: 'purchasing_receipts.create', edit: 'purchasing_receipts.edit_draft' }, {
      cancel: ['purchasing_receipts.edit_draft', (ctx, id) => RC.get(ctx, RC.cancel(ctx, id))],
      post: ['purchasing_receipts.post', (ctx, id, b) => { const r = RC.post(ctx, id, b); return { ...r, document: RC.get(ctx, id) }; }],
      reverse: ['purchasing_receipts.reverse', (ctx, id, b) => { const r = RC.reverse(ctx, id, b); return { ...r, document: RC.get(ctx, id) }; }],
      return: ['purchasing_returns.create', (ctx, id, b) => ST.returns.get(ctx, ST.returns.create(ctx, { ...b, receiptId: id }))],
    });
    const RT = ST.returns;
    doc('returns', RT, { view: 'purchasing_returns.view', create: 'purchasing_returns.create', edit: 'purchasing_returns.create' }, {
      cancel: ['purchasing_returns.create', (ctx, id) => RT.get(ctx, RT.cancel(ctx, id))],
      post: ['purchasing_returns.post', (ctx, id, b) => { const r = RT.post(ctx, id, b); return { ...r, document: RT.get(ctx, id) }; }],
      reverse: ['purchasing_returns.reverse', (ctx, id, b) => { const r = RT.reverse(ctx, id, b); return { ...r, document: RT.get(ctx, id) }; }],
      'credit-note': ['purchasing_invoices.create', (ctx, id, b) => INV.invoices.get(ctx, INV.invoices.fromReturn(ctx, id, b))],
    });
    const IV = INV.invoices;
    router.post(`${B}/invoices/from-receipts`, P('purchasing_invoices.create'), async (ctx) => IV.get(ctx, IV.fromReceipts(ctx, await body(ctx))));
    doc('invoices', IV, { view: 'purchasing_invoices.view', create: 'purchasing_invoices.create', edit: 'purchasing_invoices.edit_draft' }, {
      cancel: ['purchasing_invoices.edit_draft', (ctx, id) => IV.get(ctx, IV.cancel(ctx, id))],
      override: ['purchasing_matching.override', (ctx, id, b) => IV.get(ctx, IV.overrideMatch(ctx, id, b))],
      post: ['purchasing_invoices.post', (ctx, id, b) => { const r = IV.post(ctx, id, b); return { ...r, document: IV.get(ctx, id) }; }],
      reverse: ['purchasing_invoices.reverse', (ctx, id, b) => { const r = IV.reverse(ctx, id, b); return { ...r, document: IV.get(ctx, id) }; }],
      apply: ['purchasing_invoices.post', (ctx, id, b) => { const r = PAY.applyCredit(ctx, id, b); return { ...r, document: IV.get(ctx, id) }; }],
    });
    router.get(`${B}/invoices/:id/match`, { auth: true }, (ctx) => { anyOf(ctx, ['purchasing_matching.view', 'purchasing_invoices.view']); return IV.match(ctx, idParam(ctx.params.id)); });
    const PY = PAY.payments;
    doc('payments', PY, { view: 'purchasing_payments.view', create: 'purchasing_payments.create', edit: 'purchasing_payments.create' }, {
      cancel: ['purchasing_payments.create', (ctx, id) => PY.get(ctx, PY.cancel(ctx, id))],
      post: ['purchasing_payments.post', (ctx, id, b) => { const r = PY.post(ctx, id, b); return { ...r, document: PY.get(ctx, id) }; }],
      reverse: ['purchasing_payments.reverse', (ctx, id, b) => { const r = PY.reverse(ctx, id, b); return { ...r, document: PY.get(ctx, id) }; }],
      apply: ['purchasing_payments.post', (ctx, id, b) => { const r = PAY.applyAdvance(ctx, id, b); return { ...r, document: PY.get(ctx, id) }; }],
    });
    router.post(`${B}/settlements/:id/reverse`, P('purchasing_payments.reverse'), async (ctx) => PAY.unapply(ctx, idParam(ctx.params.id), await body(ctx)));
    // [v1.3.0 A1] استرداد نقدية من المورد
    doc('refunds', RFD, { view: 'purchasing_refunds.view', create: 'purchasing_refunds.create', edit: 'purchasing_refunds.create' }, {
      cancel: ['purchasing_refunds.create', (ctx, id) => RFD.get(ctx, RFD.cancel(ctx, id))],
      post: ['purchasing_refunds.post', (ctx, id, b) => { const r = RFD.post(ctx, id, b); return { ...r, document: RFD.get(ctx, id) }; }],
      reverse: ['purchasing_refunds.reverse', (ctx, id, b) => { const r = RFD.reverse(ctx, id, b); return { ...r, document: RFD.get(ctx, id) }; }],
    });
    router.get(`${B}/suppliers/:id/refundable`, { auth: true }, (ctx) => { anyOf(ctx, ['purchasing_refunds.view', 'purchasing_refunds.create']); return { items: RFD.refundable(ctx, idParam(ctx.params.id)) }; });

    // ── من القيد إلى مستند المشتريات المصدر (قيود العكس تُحال إلى أصلها) ──
    router.get(`${B}/journals/:id`, P('purchasing.view'), (ctx) => {
      let j = db.prepare('SELECT * FROM pur_journals WHERE id = ?').get(idParam(ctx.params.id));
      for (let i = 0; j && j.source_kind === 'reversal' && i < 5; i++) j = db.prepare('SELECT * FROM pur_journals WHERE id = ?').get(j.source_id);
      if (!j || !ctx.access.branchAllowed(j.branch_id)) throw new HttpError(404, 'NOT_FOUND', 'غير موجود');
      if (j.source_kind === 'settlement') {
        const x = db.prepare('SELECT * FROM pur_settlements WHERE journal_id = ?').get(j.id);
        return x && x.kind === 'advance' ? { kind: 'payment', id: x.payment_id, glNumber: j.gl_number } : { kind: 'invoice', id: x ? x.invoice_id : j.source_id, glNumber: j.gl_number };
      }
      return { kind: ['invoice', 'debit_note', 'credit_note'].includes(j.source_kind) ? 'invoice' : j.source_kind, id: j.source_id, glNumber: j.gl_number };
    });

    // ── الطباعة (AR/EN) ──
    const D = services.decimal;
    const printDoc = (kind, perm, getter, build) => router.get(`${B}/${kind}/:id/print`, P(perm), (ctx) => {
      const d = getter(ctx, idParam(ctx.params.id));
      const lang = ctx.query.lang === 'en' ? 'en' : 'ar';
      const t = (k, v) => services.i18n.t(lang, k, v);
      const company = services.company.get() || {};
      const nmx = (o) => (o ? `${o.code || ''} ${lang === 'ar' ? o.nameAr || '' : o.nameEn || ''}`.trim() : '');
      const out = build(d, t, lang, nmx);
      return { title: out.title, meta: [`${t('fs.company')}: ${lang === 'ar' ? company.nameAr || '' : company.nameEn || ''}`, ...out.meta, `${t('fs.issuedAt')}: ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC`],
        columns: out.columns.map((c) => t(c)), rows: out.rows };
    });
    const itemName = (l, lang) => (l.itemCode ? `${l.itemCode} ${lang === 'ar' ? l.itemNameAr || '' : l.itemNameEn || ''}` : l.description || '');
    printDoc('orders', 'purchasing_orders.print', O.get, (d, t, lang, nmx) => ({
      title: `${t('pur.doc.order')} ${d.number || t('pur.status.draft')}${d.revision ? ` (${t('pur.revision')} ${d.revision})` : ''}`,
      meta: [`${t('pur.col.supplier')}: ${nmx(d.supplier)}`, `${t('pur.col.date')}: ${d.orderDate}`, `${t('pur.col.expected')}: ${d.expectedDate || ''}`, `${t('fs.currency')}: ${d.currency}`,
        `${t('pur.col.status')}: ${t('pur.po.' + d.status)}`, `${t('pur.col.total')}: ${D.format(d.total, 'amount', d.currency)}`, ...(d.deliveryTerms ? [`${t('pur.deliveryTerms')}: ${d.deliveryTerms}`] : [])],
      columns: ['pur.col.item', 'pur.col.unit', 'pur.col.qty', 'pur.col.unitPrice', 'pur.col.discount', 'pur.col.tax', 'pur.col.total'],
      rows: d.lines.map((l) => [itemName(l, lang), l.unitCode || '', D.format(l.qty, 'quantity'), D.format(l.unitPrice, 'unit_price'), D.format(l.discount, 'amount', d.currency), D.format(l.tax, 'amount', d.currency), D.format(l.total, 'amount', d.currency)]),
    }));
    printDoc('receipts', 'purchasing_receipts.print', RC.get, (d, t, lang, nmx) => ({
      title: `${t('pur.doc.receipt')} ${d.number || t('pur.status.draft')}`,
      meta: [`${t('pur.col.supplier')}: ${nmx(d.supplier)}`, `${t('pur.col.date')}: ${d.receiptDate}`, `${t('pur.col.warehouse')}: ${nmx(d.warehouse)}`, ...(d.order ? [`${t('pur.doc.order')}: ${d.order.number}`] : []),
        ...(d.supplierDocNo ? [`${t('pur.supplierDocNo')}: ${d.supplierDocNo}`] : []), `${t('pur.col.status')}: ${t('pur.status.' + d.status)}`],
      columns: ['pur.col.item', 'pur.col.unit', 'pur.col.accepted', 'pur.col.inspection', 'pur.col.rejected', 'pur.col.batch'],
      rows: d.lines.map((l) => [itemName(l, lang), l.unitCode || '', D.format(l.qtyAccepted, 'quantity'), D.format(l.qtyInspection, 'quantity'), D.format(l.qtyRejected, 'quantity'), [l.batchNo, l.expiryDate].filter(Boolean).join(' · ')]),
    }));
    printDoc('invoices', 'purchasing_invoices.print', IV.get, (d, t, lang, nmx) => ({
      title: `${t('pur.kind.' + d.kind)} ${d.number || t('pur.status.draft')}`,
      meta: [`${t('pur.col.supplier')}: ${nmx(d.supplier)}`, `${t('pur.supplierInvoiceNo')}: ${d.supplierInvoiceNo || ''}`, `${t('pur.col.date')}: ${d.invoiceDate}`, `${t('pur.col.due')}: ${d.dueDate || ''}`,
        `${t('fs.currency')}: ${d.currency} (${d.rate})`, `${t('pur.col.total')}: ${D.format(d.total, 'amount', d.currency)}`, ...(d.glNumber ? [`${t('pur.glNumber')}: ${d.glNumber}`] : [])],
      columns: ['pur.col.lineKind', 'pur.col.item', 'pur.col.qty', 'pur.col.unitPrice', 'pur.col.discount', 'pur.col.tax', 'pur.col.total'],
      rows: d.lines.map((l) => [t('pur.line.' + l.lineKind), itemName(l, lang), D.format(l.qty, 'quantity'), D.format(l.unitPrice, 'unit_price'), D.format(l.discount, 'amount', d.currency), D.format(l.tax, 'amount', d.currency), D.format(l.total, 'amount', d.currency)]),
    }));
    printDoc('returns', 'purchasing_returns.print', RT.get, (d, t, lang, nmx) => ({
      title: `${t('pur.doc.return')} ${d.number || t('pur.status.draft')}`,
      meta: [`${t('pur.col.supplier')}: ${nmx(d.supplier)}`, `${t('pur.col.date')}: ${d.returnDate}`, `${t('pur.doc.receipt')}: ${d.receipt.number}`, `${t('pur.reason')}: ${d.reason}`],
      columns: ['pur.col.item', 'pur.col.unit', 'pur.col.qty', 'pur.col.receiptValue'],
      rows: d.lines.map((l) => [itemName(l, lang), l.unitCode || '', D.format(l.qty, 'quantity'), l.grniBase ? D.format(l.grniBase, 'amount', d.baseCurrency) : '']),
    }));
    printDoc('payments', 'purchasing_payments.print', PY.get, (d, t, lang, nmx) => ({
      title: `${t('pur.doc.payment')} ${d.number || t('pur.status.draft')}`,
      meta: [`${t('pur.col.supplier')}: ${nmx(d.supplier)}`, `${t('pur.col.date')}: ${d.payDate}`, `${t('pur.col.treasury')}: ${nmx(d.treasury)}`, `${t('pur.col.amount')}: ${D.format(d.amount, 'amount', d.currency)} ${d.currency}`,
        ...(d.reference ? [`${t('pur.col.reference')}: ${d.reference}`] : []), ...(d.glNumber ? [`${t('pur.glNumber')}: ${d.glNumber}`] : [])],
      columns: ['pur.col.number', 'pur.supplierInvoiceNo', 'pur.col.due', 'pur.col.amount', 'pur.col.discount'],
      rows: d.allocations.map((a) => [a.number, a.supplierInvoiceNo || '', a.dueDate || '', D.format(a.amount, 'amount', d.currency), D.format(a.discount, 'amount', d.currency)]),
    }));
    printDoc('requisitions', 'purchasing_requisitions.print', R.get, (d, t, lang) => ({
      title: `${t('pur.doc.requisition')} ${d.number || t('pur.status.draft')}`,
      meta: [`${t('pur.col.date')}: ${d.reqDate}`, `${t('pur.col.neededBy')}: ${d.neededBy || ''}`, `${t('pur.col.priority')}: ${t('pur.priority.' + d.priority)}`, `${t('pur.col.status')}: ${t('pur.rq.' + d.status)}`],
      columns: ['pur.col.item', 'pur.col.unit', 'pur.col.qty', 'pur.col.approved'],
      rows: d.lines.map((l) => [itemName(l, lang), l.unitCode || '', D.format(l.qty, 'quantity'), l.approvedQty == null ? '' : D.format(l.approvedQty, 'quantity')]),
    }));

    // ── التقارير ──
    router.get(`${B}/reports/:name`, { auth: true }, (ctx) => REP.run(ctx, ctx.params.name, ctx.query));
    router.get(`${B}/reports/:name/print`, P('purchasing_reports.print'), (ctx) => { const { xrows, ...d } = REP.table(REP.run(ctx, ctx.params.name, ctx.query), ctx.query.lang === 'en' ? 'en' : 'ar'); void xrows; return d; });
    router.get(`${B}/reports/:name/export.xlsx`, P('purchasing_reports.export'), (ctx) => {
      const lang = ctx.query.lang === 'en' ? 'en' : 'ar';
      const r = REP.run(ctx, ctx.params.name, ctx.query);
      const d = REP.table(r, lang);
      audit.fromCtx(ctx, { action: 'purchasing.report_exported', source: 'purchasing', entityType: 'purchasing_report', details: { report: r.report, rows: r.rows.length, query: ctx.query } });
      sendXlsx(ctx.res, `${r.report}.xlsx`, writeSheet({ sheetName: r.report, header: d.columns, rows: [[d.title], ...d.meta.map((m) => [m]), [], ...d.xrows], rtl: lang === 'ar' }));
    });
  },
};
