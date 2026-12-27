'use strict';
const path = require('node:path');
const { HttpError } = require('../../core/errors');
const { idParam } = require('../../core/validate');
const { writeSheet, sendXlsx } = require('../../core/xlsx');
const { registerMasterRoutes, masterActions } = require('../../core/master');
const { createCommon } = require('./common');
const { createCustomers } = require('./customers');
const { createOrders } = require('./orders');
const { createStock } = require('./stock');
const { createInvoices } = require('./invoices');
const { createReceipts } = require('./receipts');
const { createReports } = require('./reports');
const { createRefunds } = require('./refunds');
const PD = require('../../core/print-doc');

/**
 * العملاء والمبيعات والحسابات المدينة (المرحلة 10، الإصدار 1.1.0).
 * طبقة تنسيق فوق المحركات المعتمدة — لا مصدر حقيقة موازٍ:
 *  - الأستاذ: services.ledger.post() (مصدر sales، origin subledger) عبر sal_journals/sal_gl_lines.
 *  - المخزون: services.inventory.documents (createDraft/post/reverse) بمصدر sales — الصرف والمرتجع عبر المحرك فقط.
 *  - الخزينة: سند القبض القائم (services.cashBank.vouchers) ينشئ قيد التحصيل وحركة الدفتر والشيك؛ المبيعات تسجّل حساب العميل والتخصيص.
 *  - لا محرك موافقات في المشروع: الاعتماد بصلاحيات مباشرة وإعدادات «يتطلب اعتمادًا» و«المعتمِد غير المنشئ».
 * الصلاحيات: آلية resource.action القائمة بجزأين (customers.view، sales_invoices.post ...)؛ edit/deactivate = update/disable القياسيتان.
 */
module.exports = {
  name: 'sales',
  version: '1.0.0',
  dependsOn: ['company-setup', 'security', 'fiscal-years', 'chart-accounts', 'cost-centers', 'currencies', 'units', 'numbering', 'journal', 'year-end', 'treasury', 'payment-terms', 'inventory', 'cash-bank'],
  migrationsDir: path.join(__dirname, 'migrations'),

  register(router, services) {
    const { db, audit } = services;
    const G = 'sales';
    services.permissions.register('sales', [
      { resource: 'sales', group: G, actions: ['view'], special: ['override_rate', 'credit_override'] },
      { resource: 'customers', group: G, actions: masterActions(), special: ['duplicate_override', 'manage_accounts'] },
      { resource: 'sales_tax_codes', group: G, actions: masterActions() },
      { resource: 'quotations', group: G, actions: ['view', 'create', 'approve', 'print'], special: ['send', 'decide', 'cancel'] },
      { resource: 'sales_orders', group: G, actions: ['view', 'create', 'approve', 'print'], special: ['close', 'cancel', 'over_deliver'] },
      { resource: 'sales_deliveries', group: G, actions: ['view', 'create', 'post', 'print'], special: ['reverse', 'direct'] },
      { resource: 'sales_invoices', group: G, actions: ['view', 'create', 'approve', 'post', 'print'], special: ['reverse', 'opening'] },
      { resource: 'sales_notes', group: G, actions: ['view', 'create', 'approve', 'post', 'print'], special: ['reverse'] },
      { resource: 'sales_returns', group: G, actions: ['view', 'create', 'approve', 'post', 'print'], special: ['reverse'] },
      { resource: 'customer_receipts', group: G, actions: ['view', 'create', 'post', 'print'], special: ['allocate', 'reverse'] },
      { resource: 'customer_refunds', group: G, actions: ['view', 'create', 'post', 'print'], special: ['reverse'] },   // [v1.3.0 A1]
      { resource: 'customer_reports', group: G, actions: ['view', 'print', 'export'] },
      { resource: 'sales_reports', group: G, actions: ['view', 'print', 'export'] },
      { resource: 'sales_settings', group: G, actions: ['view'], special: ['manage'] },
    ]);
    const X = {};
    const C = createCommon(services);
    const CU = createCustomers(services, C);
    const O = createOrders(services, C);
    const ST = createStock(services, C, O, X);
    const INV = createInvoices(services, C, O, ST, X);
    const RC = createReceipts(services, C, X);
    const RF = createRefunds(services, C, RC);   // [v1.3.0 A1] رد الرصيد الدائن للعميل نقدًا
    Object.assign(X, { invoices: INV, receipts: RC, stock: ST });
    const REP = createReports(services, C, { ...O, invoices: INV, receipts: RC });
    services.sales = { refunds: RF, common: C, customers: CU, quotations: O.quotations, orders: O.orders, deliveries: ST.deliveries, returns: ST.returns, invoices: INV, receipts: RC, reports: REP };

    // ── التكامل مع الخزينة: لا سند عام على حساب العملاء، وارتداد الشيك يعيد فتح المديونية ──
    services.cashBank.vouchers.addCounterGuard(RC.counterGuard);
    services.cashBank.vouchers.onChequeEvent(RC.onCheque);

    // ── حماية البيانات المرتبطة من الحذف ──
    const used = (sql) => (d, x) => !!d.prepare(sql).get(...Array(sql.split('?').length - 1).fill(x));
    services.usage.register('account', 'sales', used(`SELECT 1 FROM sal_settings WHERE ? IN (ar_account_id, sales_account_id, returns_account_id, discount_account_id, gdni_account_id, fx_gain_account_id, fx_loss_account_id)
      UNION ALL SELECT 1 FROM sal_tax_codes WHERE account_id = ? UNION ALL SELECT 1 FROM sal_customers WHERE ? IN (ar_account_id, sales_account_id, returns_account_id, discount_account_id)
      UNION ALL SELECT 1 FROM sal_gl_lines WHERE account_id = ? UNION ALL SELECT 1 FROM sal_invoice_lines WHERE account_id = ? UNION ALL SELECT 1 FROM sal_order_lines WHERE account_id = ? LIMIT 1`));
    services.usage.register('branch', 'sales', used('SELECT 1 FROM sal_customers WHERE branch_id = ? UNION ALL SELECT 1 FROM sal_orders WHERE branch_id = ? UNION ALL SELECT 1 FROM sal_invoices WHERE branch_id = ? UNION ALL SELECT 1 FROM sal_quotations WHERE branch_id = ? LIMIT 1'));
    services.usage.register('cost_center', 'sales', used('SELECT 1 FROM sal_invoice_lines WHERE cost_center_id = ? UNION ALL SELECT 1 FROM sal_gl_lines WHERE cost_center_id = ? UNION ALL SELECT 1 FROM sal_customers WHERE cost_center_id = ? UNION ALL SELECT 1 FROM sal_invoices WHERE cost_center_id = ? LIMIT 1'));
    services.usage.register('currency', 'sales', used('SELECT 1 FROM sal_customers WHERE currency_id = ? UNION ALL SELECT 1 FROM sal_invoices WHERE currency_id = ? UNION ALL SELECT 1 FROM sal_orders WHERE currency_id = ? UNION ALL SELECT 1 FROM sal_quotations WHERE currency_id = ? LIMIT 1'));
    services.usage.register('payment_term', 'sales', used('SELECT 1 FROM sal_customers WHERE payment_term_id = ? UNION ALL SELECT 1 FROM sal_orders WHERE payment_term_id = ? UNION ALL SELECT 1 FROM sal_invoices WHERE payment_term_id = ? UNION ALL SELECT 1 FROM sal_quotations WHERE payment_term_id = ? LIMIT 1'));
    services.usage.register('payment_method', 'sales', used('SELECT 1 FROM sal_receipts WHERE payment_method_id = ? UNION ALL SELECT 1 FROM sal_customers WHERE payment_method_id = ? LIMIT 1'));
    services.usage.register('treasury', 'sales', used('SELECT 1 FROM sal_receipts WHERE treasury_id = ? UNION ALL SELECT 1 FROM sal_invoices WHERE cash_treasury_id = ? UNION ALL SELECT 1 FROM sal_refunds WHERE treasury_id = ? LIMIT 1'));
    services.usage.register('unit', 'sales', used('SELECT 1 FROM sal_order_lines WHERE unit_id = ? UNION ALL SELECT 1 FROM sal_invoice_lines WHERE unit_id = ? UNION ALL SELECT 1 FROM sal_quotation_lines WHERE unit_id = ? LIMIT 1'));
    services.usage.register('inv_item', 'sales', used('SELECT 1 FROM sal_order_lines WHERE item_id = ? UNION ALL SELECT 1 FROM sal_invoice_lines WHERE item_id = ? UNION ALL SELECT 1 FROM sal_quotation_lines WHERE item_id = ? LIMIT 1'));
    services.usage.register('inv_warehouse', 'sales', used('SELECT 1 FROM sal_deliveries WHERE warehouse_id = ? UNION ALL SELECT 1 FROM sal_orders WHERE warehouse_id = ? UNION ALL SELECT 1 FROM sal_invoices WHERE warehouse_id = ? UNION ALL SELECT 1 FROM sal_returns WHERE warehouse_id = ? OR quarantine_warehouse_id = ? LIMIT 1'));
    services.usage.register('sal_customer', 'sales', used(`SELECT 1 FROM sal_quotations WHERE customer_id = ? UNION ALL SELECT 1 FROM sal_orders WHERE customer_id = ? UNION ALL SELECT 1 FROM sal_invoices WHERE customer_id = ?
      UNION ALL SELECT 1 FROM sal_deliveries WHERE customer_id = ? UNION ALL SELECT 1 FROM sal_receipts WHERE customer_id = ? UNION ALL SELECT 1 FROM sal_returns WHERE customer_id = ? UNION ALL SELECT 1 FROM sal_ar_entries WHERE customer_id = ? LIMIT 1`));
    services.usage.register('sal_tax_code', 'sales', used('SELECT 1 FROM sal_order_lines WHERE tax_code_id = ? UNION ALL SELECT 1 FROM sal_invoice_lines WHERE tax_code_id = ? UNION ALL SELECT 1 FROM sal_quotation_lines WHERE tax_code_id = ? UNION ALL SELECT 1 FROM sal_customers WHERE tax_code_id = ? LIMIT 1'));
    services.fiscal.registerPeriodActivity('sales', (d, periodId) => d.prepare('SELECT count(*) c FROM sal_journals WHERE fiscal_period_id = ?').get(periodId).c
      + d.prepare("SELECT count(*) c FROM sal_deliveries WHERE fiscal_period_id = ? AND status <> 'draft'").get(periodId).c);
    // [v1.2.1 FIX-07/08] حسابات مراقبة المبيعات: العملاء (لكل حساب وفرع) والبضاعة المسلّمة غير المفوترة (حساب الإعداد الحالي)
    services.ledger.registerControl({ key: 'customers', label: { ar: 'العملاء', en: 'Customers' },
      accounts: () => [...new Set([...C.arControlAccounts(), ...db.prepare('SELECT DISTINCT account_id a FROM sal_ar_entries').all().map((r) => r.a)])],
      // [v1.2.1 مراجعة] سؤال مفهرس لحساب واحد (sal_ar_entries_account) بدل مسح الدفتر في كل مستند
      includes: (a) => C.settings().ar_account_id === a || !!db.prepare('SELECT 1 FROM sal_customers WHERE ar_account_id = ? LIMIT 1').get(a)
        || !!db.prepare('SELECT 1 FROM sal_ar_entries WHERE account_id = ? LIMIT 1').get(a),
      subledgerFc: () => db.prepare('SELECT branch_id, account_id, currency_id, dec_sum(debit_fc) d, dec_sum(credit_fc) c FROM sal_ar_entries GROUP BY 1, 2, 3').all()
        .map((r) => ({ branchId: r.branch_id, accountId: r.account_id, currencyId: r.currency_id, amount: services.decimal.canonical(services.decimal.sub(r.d, r.c)) })),
      subledger: () => db.prepare('SELECT branch_id, account_id, dec_sum(debit) d, dec_sum(credit) c FROM sal_ar_entries GROUP BY branch_id, account_id').all()
        .map((r) => ({ branchId: r.branch_id, accountId: r.account_id, amount: services.decimal.canonical(services.decimal.sub(r.d, r.c)) })) });
    services.ledger.registerControl({ key: 'gdni', label: { ar: 'بضاعة مسلّمة غير مفوترة', en: 'Goods delivered not invoiced' },
      accounts: () => [C.settings().gdni_account_id].filter(Boolean),
      subledger: () => { const a = C.settings().gdni_account_id; if (!a) return [];
        return db.prepare('SELECT d.branch_id, dec_sum(m.value) v FROM sal_gdni_moves m JOIN sal_delivery_lines dl ON dl.id = m.delivery_line_id JOIN sal_deliveries d ON d.id = dl.delivery_id GROUP BY d.branch_id').all()
          .map((r) => ({ branchId: r.branch_id, accountId: a, amount: r.v })); } });
    // فحص سلامة الأستاذ يشمل المبيعات: كل قيد مبيعات بسطوره في الأستاذ، وحساب العميل لكل فاتورة = مبلغها الأساسي، ولا بواقي في البضاعة المسلّمة غير المفوترة
    services.ledger.registerIntegrity(() => {
      const D = services.decimal; const problems = [];
      for (const r of db.prepare(`SELECT j.id, j.gl_number FROM sal_journals j WHERE j.gl_number IS NOT NULL AND (SELECT count(*) FROM sal_gl_lines l WHERE l.journal_id = j.id)
          <> (SELECT count(*) FROM gl_entries g WHERE g.source_type = 'sales' AND g.source_id = j.id)`).all()) problems.push({ type: 'SALES_LEDGER_MISMATCH', journalId: r.id, number: r.gl_number });
      for (const r of db.prepare(`SELECT i.id, i.number, i.kind, i.base_total, (SELECT dec_sum(dec_add(e.debit, e.credit)) FROM sal_ar_entries e WHERE e.doc_kind = i.kind AND e.doc_id = i.id) ar
          FROM sal_invoices i WHERE i.status IN ('posted', 'reversed')`).all()) if (!r.ar || !D.eq(r.ar, r.base_total)) problems.push({ type: 'SALES_AR_ENTRY_MISMATCH', invoice: r.number });
      for (const r of db.prepare(`SELECT delivery_line_id, dec_sum(qty) q, dec_sum(value) v FROM sal_gdni_moves GROUP BY delivery_line_id HAVING dec_cmp(dec_sum(qty), '0') = 0 AND dec_cmp(dec_sum(value), '0') <> 0`).all()) {
        problems.push({ type: 'SALES_GDNI_RESIDUE', deliveryLineId: r.delivery_line_id, value: r.v });
      }
      for (const r of db.prepare(`SELECT r.id, r.number FROM sal_receipts r WHERE r.status IN ('posted', 'reversed', 'bounced') AND NOT EXISTS (SELECT 1 FROM trs_vouchers v WHERE v.id = r.voucher_id AND v.number = r.number)`).all()) {
        problems.push({ type: 'SALES_RECEIPT_VOUCHER_MISMATCH', receipt: r.number });
      }
      // [v1.3.0 A1] كل رد مرحّل له سند صرف داخلي بنفس رقمه، ولا يتجاوز مجموع المسترد من مصدر متبقيه
      for (const r of db.prepare(`SELECT f.number FROM sal_refunds f WHERE f.status IN ('posted', 'reversed') AND NOT EXISTS (SELECT 1 FROM trs_vouchers v WHERE v.id = f.voucher_id AND v.number = f.number AND v.kind = 'payment')`).all()) {
        problems.push({ type: 'SALES_REFUND_VOUCHER_MISMATCH', refund: r.number });
      }
      return problems;
    });

    const P = (p) => ({ permission: p });
    const B = '/api/sales';
    const anyOf = (ctx, perms) => { if (!perms.some((p) => ctx.access.can(p))) throw new HttpError(403, 'FORBIDDEN', 'لا تملك صلاحية تنفيذ هذه العملية'); };
    const body = async (ctx) => (await ctx.body()) || {};
    const USE = ['sales.view', 'customers.view', 'quotations.create', 'sales_orders.create', 'sales_deliveries.create', 'sales_invoices.create', 'sales_notes.create', 'sales_returns.create',
      'customer_receipts.create', 'customer_refunds.view', 'customer_refunds.create', 'customer_reports.view', 'sales_reports.view', 'sales_settings.manage'];
    const use = (ctx) => anyOf(ctx, USE);

    // ── الثوابت والقوائم المرجعية لنماذج المبيعات ──
    router.get(`${B}/meta`, { auth: true }, (ctx) => {
      use(ctx);
      const s = CU.getSettings();
      return { baseCurrency: services.ledger.baseCurrency().code, baseCurrencyId: services.ledger.baseCurrency().id, today: services.ledger.today(), reports: REP.REPORTS, reportGroups: REP.GROUPS,
        customerTypes: CU.TYPES, methods: RC.METHODS, quoteStatuses: O.QUOTE_STATUSES, orderStatuses: O.ORDER_STATUSES,
        settings: (({ quotationApproval, orderApproval, invoiceApproval, returnApproval, allowDirectInvoices, allowInvoiceIssue, allowInvoiceBeforeDelivery, allowDirectDeliveries, allowCashSales, allowCreditSales,
          creditPolicy, defaultTaxCodeId, customerCodeMode, agingBuckets, dueSoonDays, missing }) => ({ quotationApproval, orderApproval, invoiceApproval, returnApproval, allowDirectInvoices, allowInvoiceIssue,
          allowInvoiceBeforeDelivery, allowDirectDeliveries, allowCashSales, allowCreditSales, creditPolicy, defaultTaxCodeId, customerCodeMode, agingBuckets, dueSoonDays, missing }))(s) };
    });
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
    router.get(`${B}/ref/stock`, { auth: true }, (ctx) => {
      use(ctx);
      const itemId = idParam(ctx.query.itemId); const whId = idParam(ctx.query.warehouseId);
      services.inventory.warehouses.assertWarehouse(ctx, whId);
      const r = db.prepare('SELECT dec_sum(qty) q, dec_sum(value) v FROM inv_pools WHERE item_id = ? AND warehouse_id = ?').get(itemId, whId);
      const D0 = services.decimal;
      const reserved = D0.canonical(D0.sum(db.prepare("SELECT qty, consumed_qty FROM inv_reservations WHERE item_id = ? AND warehouse_id = ? AND status = 'active'").all(itemId, whId).map((x) => D0.sub(x.qty, x.consumed_qty)).concat(['0'])));
      return { itemId, warehouseId: whId, onHand: r.q || '0', value: r.v || '0', reserved };
    });

    // ── اللوحة والإعدادات ──
    router.get(`${B}/summary`, P('sales.view'), (ctx) => REP.summary(ctx, ctx.query));
    router.get(`${B}/settings`, { auth: true }, (ctx) => { anyOf(ctx, ['sales_settings.view', 'sales_settings.manage']); return CU.getSettings(); });
    router.put(`${B}/settings`, { auth: true }, async (ctx) => CU.saveSettings(ctx, await body(ctx)));
    registerMasterRoutes(router, CU.taxCodes, { base: `${B}/tax-codes`, resource: 'sales_tax_codes', lookupPerms: USE, exportFile: 'sales-tax-codes' });

    // ── العملاء ──
    const customerAccount = (ctx, cid) => {
      CU.customers.get(ctx, cid);
      const c = C.customerRow(cid);
      const bf = ctx.access.sqlFilter('e.branch_id');
      const bal = db.prepare(`SELECT c.code currency, dec_sum(e.debit_fc) dfc, dec_sum(e.credit_fc) cfc, dec_sum(e.debit) d, dec_sum(e.credit) cr FROM sal_ar_entries e JOIN currencies c ON c.id = e.currency_id
        WHERE ${bf.sql} AND e.customer_id = ? GROUP BY c.code ORDER BY c.code`).all(...bf.params, cid).map((r) => ({ currency: r.currency, balanceFc: services.decimal.canonical(services.decimal.sub(r.dfc, r.cfc)),
        balance: services.decimal.canonical(services.decimal.sub(r.d, r.cr)) }));
      return { customerId: cid, baseCurrency: services.ledger.baseCurrency().code, balances: bal, exposure: O.exposure(c), creditLimit: c.credit_limit,
        openInvoices: INV.list(ctx, { customerId: String(cid), open: '1', limit: '1000' }).items.filter((x) => x.kind !== 'credit_note'),
        unallocated: RC.list(ctx, { customerId: String(cid), status: 'posted', unallocated: '1', limit: '1000' }).items,
        credits: INV.list(ctx, { customerId: String(cid), kind: 'credit_note', open: '1', limit: '1000' }).items };
    };
    registerMasterRoutes(router, CU.customers, { base: `${B}/customers`, resource: 'customers', lookupPerms: USE, exportFile: 'customers', extra(r) {
      r.get(`${B}/customers/similar`, { auth: true }, (ctx) => { anyOf(ctx, ['customers.create', 'customers.update']); return CU.similar(ctx, ctx.query); });
      r.get(`${B}/customers/:id/history`, P('customers.view'), (ctx) => CU.history(ctx, idParam(ctx.params.id)));
      r.get(`${B}/customers/:id/account`, { auth: true }, (ctx) => { anyOf(ctx, ['customers.view', 'customer_reports.view']); return customerAccount(ctx, idParam(ctx.params.id)); });
    } });

    // ── مستند عام: قائمة/إنشاء/قراءة/تعديل + إجراءات ──
    const doc = (base, svc, perms, actions = {}) => {
      router.get(`${B}/${base}`, { auth: true }, (ctx) => { anyOf(ctx, [].concat(perms.view)); return svc.list(ctx, ctx.query); });
      router.post(`${B}/${base}`, { auth: true }, async (ctx) => { if (perms.create) anyOf(ctx, [].concat(perms.create)); return svc.get(ctx, svc.create(ctx, await body(ctx))); });
      router.get(`${B}/${base}/:id`, { auth: true }, (ctx) => { anyOf(ctx, [].concat(perms.view)); return svc.get(ctx, idParam(ctx.params.id)); });
      router.put(`${B}/${base}/:id`, { auth: true }, async (ctx) => { if (perms.create) anyOf(ctx, [].concat(perms.create)); return svc.get(ctx, svc.update(ctx, idParam(ctx.params.id), await body(ctx))); });
      for (const [name, [perm, fn]] of Object.entries(actions)) router.post(`${B}/${base}/:id/${name}`, perm ? P(perm) : { auth: true }, async (ctx) => fn(ctx, idParam(ctx.params.id), await body(ctx)));
    };
    const Q = O.quotations;
    doc('quotations', Q, { view: 'quotations.view', create: 'quotations.create' }, {
      approve: [null, (ctx, id) => Q.get(ctx, Q.approve(ctx, id))], send: ['quotations.send', (ctx, id, b) => Q.get(ctx, Q.transition(ctx, id, 'send', b))],
      accept: ['quotations.decide', (ctx, id, b) => Q.get(ctx, Q.transition(ctx, id, 'accept', b))], reject: ['quotations.decide', (ctx, id, b) => Q.get(ctx, Q.transition(ctx, id, 'reject', b))],
      expire: ['quotations.decide', (ctx, id, b) => Q.get(ctx, Q.transition(ctx, id, 'expire', b))], cancel: ['quotations.cancel', (ctx, id, b) => Q.get(ctx, Q.transition(ctx, id, 'cancel', b))],
      order: ['sales_orders.create', (ctx, id, b) => O.orders.get(ctx, Q.toOrder(ctx, id, b))],
    });
    const OR = O.orders;
    doc('orders', OR, { view: 'sales_orders.view', create: 'sales_orders.create' }, {
      approve: [null, (ctx, id, b) => OR.get(ctx, OR.approve(ctx, id, b))], close: ['sales_orders.close', (ctx, id, b) => OR.get(ctx, OR.close(ctx, id, b))],
      cancel: ['sales_orders.cancel', (ctx, id, b) => OR.get(ctx, OR.cancel(ctx, id, b))],
      delivery: ['sales_deliveries.create', (ctx, id, b) => ST.deliveries.get(ctx, ST.deliveries.fromOrder(ctx, id, b))],
      invoice: ['sales_invoices.create', (ctx, id, b) => INV.get(ctx, INV.fromOrder(ctx, id, b))],
    });
    const DL = ST.deliveries;
    doc('deliveries', DL, { view: 'sales_deliveries.view', create: 'sales_deliveries.create' }, {
      cancel: ['sales_deliveries.create', (ctx, id) => DL.get(ctx, DL.cancel(ctx, id))],
      post: ['sales_deliveries.post', (ctx, id, b) => { const r = DL.post(ctx, id, b); return { ...r, document: DL.get(ctx, id) }; }],
      reverse: ['sales_deliveries.reverse', (ctx, id, b) => { const r = DL.reverse(ctx, id, b); return { ...r, document: DL.get(ctx, id) }; }],
      invoice: ['sales_invoices.create', (ctx, id, b) => INV.get(ctx, INV.fromDeliveries(ctx, { ...b, deliveryIds: [id] }))],
    });
    router.post(`${B}/invoices/from-deliveries`, P('sales_invoices.create'), async (ctx) => INV.get(ctx, INV.fromDeliveries(ctx, await body(ctx))));
    const IVP = { view: ['sales_invoices.view', 'sales_notes.view'], create: ['sales_invoices.create', 'sales_notes.create'] };
    doc('invoices', INV, IVP, {
      approve: [null, (ctx, id) => INV.get(ctx, INV.approve(ctx, id))], draft: [null, (ctx, id) => INV.get(ctx, INV.toDraft(ctx, id))], cancel: [null, (ctx, id, b) => INV.get(ctx, INV.cancel(ctx, id, b))],
      post: [null, (ctx, id, b) => { const r = INV.post(ctx, id, b); return { ...r, document: INV.get(ctx, id) }; }],
      reverse: [null, (ctx, id, b) => { const r = INV.reverse(ctx, id, b); return { ...r, document: INV.get(ctx, id) }; }],
      delivery: ['sales_deliveries.create', (ctx, id, b) => DL.get(ctx, DL.fromInvoice(ctx, id, b))],
      return: ['sales_returns.create', (ctx, id, b) => ST.returns.get(ctx, ST.returns.create(ctx, { ...b, invoiceId: id }))],
    });
    const RT = ST.returns;
    doc('returns', RT, { view: 'sales_returns.view', create: 'sales_returns.create' }, {
      approve: ['sales_returns.approve', (ctx, id) => RT.get(ctx, RT.approve(ctx, id))], cancel: ['sales_returns.create', (ctx, id) => RT.get(ctx, RT.cancel(ctx, id))],
      post: ['sales_returns.post', (ctx, id, b) => { const r = RT.post(ctx, id, b); return { ...r, document: RT.get(ctx, id) }; }],
      reverse: ['sales_returns.reverse', (ctx, id, b) => { const r = RT.reverse(ctx, id, b); return { ...r, document: RT.get(ctx, id) }; }],
    });
    doc('receipts', RC, { view: 'customer_receipts.view', create: 'customer_receipts.create' }, {
      cancel: ['customer_receipts.create', (ctx, id) => RC.get(ctx, RC.cancel(ctx, id))],
      post: ['customer_receipts.post', (ctx, id, b) => { const r = RC.post(ctx, id, b); return { ...r, document: RC.get(ctx, id) }; }],
      allocate: ['customer_receipts.allocate', (ctx, id, b) => { const r = RC.allocate(ctx, id, b); return { ...r, document: RC.get(ctx, id) }; }],
      reverse: ['customer_receipts.reverse', (ctx, id, b) => { const r = RC.reverse(ctx, id, b); return { ...r, document: RC.get(ctx, id) }; }],
    });
    // [v1.3.0 A1] رد الرصيد الدائن للعميل نقدًا
    doc('refunds', RF, { view: 'customer_refunds.view', create: 'customer_refunds.create' }, {
      cancel: ['customer_refunds.create', (ctx, id) => RF.get(ctx, RF.cancel(ctx, id))],
      post: ['customer_refunds.post', (ctx, id, b) => { const r = RF.post(ctx, id, b); return { ...r, document: RF.get(ctx, id) }; }],
      reverse: ['customer_refunds.reverse', (ctx, id, b) => { const r = RF.reverse(ctx, id, b); return { ...r, document: RF.get(ctx, id) }; }],
    });
    router.get(`${B}/customers/:id/refundable`, { auth: true }, (ctx) => { anyOf(ctx, ['customer_refunds.view', 'customer_refunds.create']); return { items: RF.refundable(ctx, idParam(ctx.params.id)) }; });
    router.post(`${B}/credits/apply`, P('customer_receipts.allocate'), async (ctx) => RC.applyCredit(ctx, await body(ctx)));
    router.post(`${B}/settlements/:id/reverse`, P('customer_receipts.allocate'), async (ctx) => RC.unapply(ctx, idParam(ctx.params.id), await body(ctx)));

    // ── من القيد إلى مستند المبيعات المصدر (قيود العكس والتسويات تُحال إلى أصلها) ──
    router.get(`${B}/journals/:id`, P('sales.view'), (ctx) => {
      let j = db.prepare('SELECT * FROM sal_journals WHERE id = ?').get(idParam(ctx.params.id));
      for (let i = 0; j && j.source_kind === 'reversal' && i < 5; i++) j = db.prepare('SELECT * FROM sal_journals WHERE id = ?').get(j.source_id);
      if (!j || !ctx.access.branchAllowed(j.branch_id)) throw new HttpError(404, 'NOT_FOUND', 'غير موجود');
      return { kind: j.source_kind === 'return' ? 'return' : 'invoice', id: j.source_id, glNumber: j.gl_number };
    });

    // ── الطباعة (AR/EN) ──
    const D = services.decimal;
    const printDoc = (kind, perms, getter, build) => router.get(`${B}/${kind}/:id/print`, { auth: true }, (ctx) => {
      anyOf(ctx, [].concat(perms));
      const d = getter(ctx, idParam(ctx.params.id));
      const lang = ctx.query.lang === 'en' ? 'en' : 'ar';
      const t = (k, v) => services.i18n.t(lang, k, v);
      const company = services.company.get() || {};
      const st = C.settings();
      const nmx = (o) => (o ? `${o.code || ''} ${lang === 'ar' ? o.nameAr || '' : o.nameEn || ''}`.trim() : '');
      const out = build(d, t, lang, nmx);
      audit.fromCtx(ctx, { action: 'sales.document_printed', source: 'sales', entityType: `sal_${kind.replace(/s$/, '').replace(/ie$/, 'y')}`, entityId: d.id, details: { number: d.number, lang } });
      const issuedAt = `${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC`;
      // [B1] القالب الرسمي (الشركة/العميل/بيانات المستند/السطور/الإجماليات/ملخص الضريبة/الملاحظات) بجانب الحمولة القديمة.
      const doc = out.doc ? PD.buildDoc({ lang, t, company, title: out.title, number: d.number, status: t('sal.status.' + d.status), draft: d.status === 'draft',
        ...out.doc, columns: out.columns.map((c, i) => ({ label: t(c), num: (out.doc.numCols || []).includes(i) })), rows: out.rows,
        notes: [...(out.doc.notes || []), ...(st.print_terms && out.terms ? [`${t('sal.printTerms')}: ${st.print_terms}`] : [])], footer: st.print_footer || null, issuedAt }) : undefined;
      return { title: out.title, meta: [`${t('fs.company')}: ${lang === 'ar' ? company.nameAr || '' : company.nameEn || ''}`, ...out.meta, ...(st.print_terms && out.terms ? [`${t('sal.printTerms')}: ${st.print_terms}`] : []),
        ...(st.print_footer ? [st.print_footer] : []), `${t('fs.issuedAt')}: ${issuedAt}`],
      columns: out.columns.map((c) => t(c)), rows: out.rows, ...(doc ? { doc } : {}) };
    });
    // [B1] بيانات العميل الضريبية والعنوان للقالب الرسمي.
    const partyOf = (d, t, lang) => {
      const c = C.customerRow(d.customerId) || {};
      const showTax = C.settings().print_show_tax_number === 1;
      return { label: t('sal.col.customer'), code: c.code || '', name: PD.pickLang(lang, c.name_ar, c.name_en), nameAr: c.name_ar || '', nameEn: c.name_en || '',
        taxNumber: showTax ? c.tax_number || null : null, registrationNo: c.registration_no || null, address: c.address || null, city: c.city || null,
        governorate: c.governorate || null, country: c.country || null, phone: c.phone || null, email: c.email || null,
        labels: { taxNumber: t('sal.taxNumber'), registrationNo: t('sal.registrationNo'), address: t('sal.address'), phone: t('sal.phone'), email: t('sal.email') } };
    };
    const taxCodeName = (lang) => (id) => { const r = id ? db.prepare('SELECT code, name_ar, name_en FROM sal_tax_codes WHERE id = ?').get(id) : null; return r ? PD.pickLang(lang, r.name_ar, r.name_en) : ''; };
    const taxBlock = (d, t, lang, lines) => ({ columns: [t('sal.col.taxName'), t('sal.col.taxRate'), t('sal.col.taxable'), t('sal.col.tax')],
      rows: PD.taxSummary(D, lines, taxCodeName(lang)).map((g) => [g.name, D.format(g.rate, 'rate') + '%', money(g.taxable, d.currency), money(g.tax, d.currency)]) });
    const branchName = (id, lang) => { const b = C.brief('branches', id); return b ? `${b.code} ${PD.pickLang(lang, b.nameAr, b.nameEn)}`.trim() : ''; };
    const termName = (id, lang) => { const p = id ? C.brief('payment_terms', id) : null; return p ? PD.pickLang(lang, p.nameAr, p.nameEn) : ''; };
    const itemName = (l, lang) => (l.itemCode ? `${l.itemCode} ${lang === 'ar' ? l.itemNameAr || '' : l.itemNameEn || ''}` : l.description || '');
    const money = (x, cur) => D.format(x, 'amount', cur);
    const docLines = (d, lang) => d.lines.map((l) => [itemName(l, lang), l.unitCode || '', D.format(l.qty, 'quantity'), D.format(l.unitPrice, 'unit_price'),
      money(D.add(l.discount, l.headerDiscount || '0'), d.currency), D.format(l.taxRate, 'rate') + '%', money(l.tax, d.currency), money(l.total, d.currency)]);
    const LINE_COLS = ['sal.col.item', 'sal.col.unit', 'sal.col.qty', 'sal.col.unitPrice', 'sal.col.discount', 'sal.col.taxRate', 'sal.col.tax', 'sal.col.total'];
    const totalsMeta = (d, t) => [`${t('sal.col.gross')}: ${money(d.gross, d.currency)}`, `${t('sal.col.discount')}: ${money(d.discount, d.currency)}`, `${t('sal.col.taxable')}: ${money(d.net, d.currency)}`,
      `${t('sal.col.tax')}: ${money(d.tax, d.currency)}`, `${t('sal.col.total')}: ${money(d.total, d.currency)} ${d.currency}`];
    const taxNo = (d, t) => (C.settings().print_show_tax_number === 1 && d.customerTaxNumber ? [`${t('sal.taxNumber')}: ${d.customerTaxNumber}`] : []);
    printDoc('quotations', ['quotations.print'], Q.get, (d, t, lang, nmx) => ({ title: `${t('sal.doc.quotation')} ${d.number || t('sal.status.draft')}`, terms: true,
      meta: [`${t('sal.col.customer')}: ${nmx(d.customer)}`, `${t('sal.col.date')}: ${d.quoteDate}`, `${t('sal.validUntil')}: ${d.validUntil || ''}`, `${t('sal.col.status')}: ${t('sal.status.' + d.status)}`, ...totalsMeta(d, t)],
      columns: LINE_COLS, rows: docLines(d, lang) }));
    printDoc('orders', ['sales_orders.print'], OR.get, (d, t, lang, nmx) => ({ title: `${t('sal.doc.order')} ${d.number || t('sal.status.draft')}`, terms: true,
      meta: [`${t('sal.col.customer')}: ${nmx(d.customer)}`, `${t('sal.col.date')}: ${d.orderDate}`, `${t('sal.col.expected')}: ${d.expectedDate || ''}`, `${t('sal.col.status')}: ${t('sal.status.' + d.status)}`, ...totalsMeta(d, t)],
      columns: LINE_COLS, rows: docLines(d, lang) }));
    printDoc('invoices', ['sales_invoices.print', 'sales_notes.print'], INV.get, (d, t, lang, nmx) => ({ title: `${t('sal.kind.' + d.kind)} ${d.number || t('sal.status.draft')}`, terms: d.kind === 'invoice',
      meta: [`${t('sal.col.customer')}: ${nmx(d.customer)}`, ...taxNo(d, t), `${t('sal.col.date')}: ${d.invoiceDate}`, `${t('sal.col.due')}: ${d.dueDate || ''}`, `${t('sal.saleType.' + d.saleType)}`,
        `${t('fs.currency')}: ${d.currency} (${d.rate})`, ...(d.relatedInvoice ? [`${t('sal.relatedInvoice')}: ${d.relatedInvoice.number}`] : []), ...(d.reason ? [`${t('sal.reason')}: ${d.reason}`] : []),
        ...totalsMeta(d, t), `${t('sal.col.paid')}: ${money(d.paid, d.currency)}`, `${t('sal.col.outstanding')}: ${money(d.outstanding, d.currency)}`, ...(d.glNumber ? [`${t('sal.glNumber')}: ${d.glNumber}`] : [])],
      columns: LINE_COLS, rows: docLines(d, lang),
      doc: { numCols: [2, 3, 4, 5, 6, 7], party: partyOf(d, t, lang),
        fields: [{ label: t('sal.col.number'), value: d.number || t('sal.status.draft') }, { label: t('sal.col.date'), value: d.invoiceDate }, { label: t('sal.col.branch'), value: branchName(d.branchId, lang) },
          { label: t('sal.col.saleType'), value: t('sal.saleType.' + d.saleType) }, { label: t('sal.col.due'), value: d.dueDate || '' }, { label: t('sal.paymentTerm'), value: termName(d.paymentTermId, lang) },
          { label: t('fs.currency'), value: d.currency }, { label: t('sal.col.rate'), value: d.currency !== d.baseCurrency ? d.rate : '' },
          { label: t('sal.relatedInvoice'), value: d.relatedInvoice ? d.relatedInvoice.number : '' }, { label: t('sal.col.customerRef'), value: d.customerRef || '' },
          { label: t('sal.reason'), value: d.reason || '' }, { label: t('sal.glNumber'), value: d.glNumber || '' }],
        totals: [{ label: t('sal.col.gross'), value: money(d.gross, d.currency) }, { label: t('sal.col.discount'), value: money(d.discount, d.currency) },
          { label: t('sal.col.taxable'), value: money(d.net, d.currency) }, { label: t('sal.col.tax'), value: money(d.tax, d.currency) },
          { label: t('sal.col.total'), value: `${money(d.total, d.currency)} ${d.currency}`, grand: true },
          ...(d.kind !== 'credit_note' && d.status === 'posted' ? [{ label: t('sal.col.paid'), value: money(d.paid, d.currency) }, { label: t('sal.col.outstanding'), value: `${money(d.outstanding, d.currency)} ${d.currency}` }] : [])],
        tax: taxBlock(d, t, lang, d.lines), notes: [d.notes] } }));
    printDoc('deliveries', ['sales_deliveries.print'], DL.get, (d, t, lang, nmx) => ({ title: `${t('sal.doc.delivery')} ${d.number || t('sal.status.draft')}`,
      meta: [`${t('sal.col.customer')}: ${nmx(d.customer)}`, `${t('sal.col.date')}: ${d.deliveryDate}`, `${t('sal.col.warehouse')}: ${nmx(d.warehouse)}`, ...(d.order ? [`${t('sal.doc.order')}: ${d.order.number}`] : []),
        ...(d.receiverName ? [`${t('sal.receiverName')}: ${d.receiverName}`] : [])],
      columns: ['sal.col.item', 'sal.col.unit', 'sal.col.qty', 'sal.col.batch'], rows: d.lines.map((l) => [itemName(l, lang), l.unitCode || '', D.format(l.qty, 'quantity'), l.batchNo || '']) }));
    printDoc('returns', ['sales_returns.print'], RT.get, (d, t, lang, nmx) => ({ title: `${t('sal.doc.return')} ${d.number || t('sal.status.draft')}`,
      meta: [`${t('sal.col.customer')}: ${nmx(d.customer)}`, `${t('sal.col.date')}: ${d.returnDate}`, `${t('sal.doc.invoice')}: ${d.invoice.number}`, `${t('sal.reason')}: ${d.reason}`, `${t('sal.col.total')}: ${money(d.total, d.currency)} ${d.currency}`],
      columns: ['sal.col.item', 'sal.col.qty', 'sal.col.disposition', 'sal.col.net', 'sal.col.tax', 'sal.col.total'],
      rows: d.lines.map((l) => [itemName(l, lang), D.format(l.qty, 'quantity'), t('sal.disp.' + l.disposition), money(l.net, d.currency), money(l.tax, d.currency), money(l.total, d.currency)]),
      doc: { numCols: [1, 3, 4, 5], party: partyOf(d, t, lang),
        fields: [{ label: t('sal.col.number'), value: d.number || t('sal.status.draft') }, { label: t('sal.col.date'), value: d.returnDate }, { label: t('sal.col.branch'), value: branchName(d.branchId, lang) },
          { label: t('sal.relatedInvoice'), value: d.invoice ? d.invoice.number : '' }, { label: t('fs.currency'), value: d.currency }, { label: t('sal.col.rate'), value: d.currency !== d.baseCurrency ? d.rate : '' },
          { label: t('sal.reason'), value: d.reason || '' }, { label: t('sal.glNumber'), value: d.glNumber || '' }],
        totals: [{ label: t('sal.col.gross'), value: money(d.gross, d.currency) }, { label: t('sal.col.discount'), value: money(d.discount, d.currency) },
          { label: t('sal.col.taxable'), value: money(d.net, d.currency) }, { label: t('sal.col.tax'), value: money(d.tax, d.currency) },
          { label: t('sal.col.total'), value: `${money(d.total, d.currency)} ${d.currency}`, grand: true }],
        tax: taxBlock(d, t, lang, db.prepare('SELECT il.tax_code_id taxCodeId, il.tax_rate taxRate, rl.net, rl.tax FROM sal_return_lines rl JOIN sal_invoice_lines il ON il.id = rl.invoice_line_id WHERE rl.return_id = ? ORDER BY rl.line_no').all(d.id)),
        notes: d.lines.map((l) => l.notes) } }));
    printDoc('receipts', ['customer_receipts.print'], RC.get, (d, t, lang, nmx) => ({ title: `${t('sal.doc.receipt')} ${d.number || t('sal.status.draft')}`,
      meta: [`${t('sal.col.customer')}: ${nmx(d.customer)}`, `${t('sal.col.date')}: ${d.receiptDate}`, `${t('sal.col.treasury')}: ${nmx(d.treasury)}`, `${t('sal.col.method')}: ${t('sal.method.' + d.method)}`,
        `${t('sal.col.amount')}: ${money(d.amount, d.currency)} ${d.currency}`, ...(d.reference ? [`${t('sal.col.reference')}: ${d.reference}`] : []), `${t('sal.col.unallocated')}: ${money(d.unallocated, d.currency)}`],
      columns: ['sal.col.number', 'sal.col.date', 'sal.col.amount'], rows: d.settlements.filter((s) => !s.reversed).map((s) => [s.invoiceNumber, s.date, money(s.amount, d.currency)]) }));

    // ── التقارير ──
    router.get(`${B}/reports/:name`, { auth: true }, (ctx) => REP.run(ctx, ctx.params.name, ctx.query));
    router.get(`${B}/reports/:name/print`, { auth: true }, (ctx) => {
      ctx.access.can(`${REP.permFor(ctx.params.name)}.print`) || anyOf(ctx, [`${REP.permFor(ctx.params.name)}.print`]);
      const { xrows, ...d } = REP.table(REP.run(ctx, ctx.params.name, ctx.query), ctx.query.lang === 'en' ? 'en' : 'ar'); void xrows; return d;
    });
    router.get(`${B}/reports/:name/export.xlsx`, { auth: true }, (ctx) => {
      anyOf(ctx, [`${REP.permFor(ctx.params.name)}.export`]);
      const lang = ctx.query.lang === 'en' ? 'en' : 'ar';
      const r = REP.run(ctx, ctx.params.name, ctx.query);
      const d = REP.table(r, lang);
      audit.fromCtx(ctx, { action: 'sales.report_exported', source: 'sales', entityType: 'sales_report', details: { report: r.report, rows: r.rows.length, query: ctx.query } });
      sendXlsx(ctx.res, `${r.report}.xlsx`, writeSheet({ sheetName: r.report, header: d.columns, rows: [[d.title], ...d.meta.map((m) => [m]), [], ...d.xrows], rtl: lang === 'ar' }));
    });
  },
};
