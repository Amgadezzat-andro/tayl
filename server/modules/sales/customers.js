'use strict';
const { HttpError } = require('../../core/errors');
const { inTransaction } = require('../../core/db');
const { validator } = require('../../core/validate');
const { createMasterService } = require('../../core/master');

/**
 * دليل العملاء، رموز ضريبة المبيعات، والإعدادات والربط المحاسبي.
 *  - كود فريد (يدوي أو تلقائي بالبادئة حسب الإعداد). الرقم الضريبي المكرر: منع (سياسة block) أو سبب موثق (warn)،
 *    وتنبيه (لا منع) عند تشابه الاسم أو الهاتف (/customers/similar).
 *  - الفرع المرتبط: عميل لفرع محدد أو لكل الفروع (يتطلب «جميع الفروع»)؛ القراءة والكتابة ضمن نطاق المستخدم.
 *  - لا حذف لعميل له مستندات أو حركات (الخدمة + trigger)؛ الإيقاف لا يحذف تاريخه، والموقوف لا يُستخدم في مستند جديد.
 *  - الرصيد لا يُعدَّل يدويًا: يُحسب من الحساب الفرعي المرتبط بالقيود؛ الرصيد الافتتاحي بفاتورة/إشعار افتتاحي مرحّل.
 *  - سجل التعديلات بالقيم السابقة واللاحقة في سجل التدقيق (خدمة البيانات الرئيسية).
 */
const CODE_RE = /^[A-Z0-9][A-Z0-9._-]{0,29}$/;
const TYPES = ['company', 'individual', 'other'];
const ROLES = {
  ar: ['asset'], sales: ['revenue'], returns: ['revenue'], discount: ['revenue', 'expense'], gdni: ['asset'], fx: ['revenue', 'expense', 'cogs'], tax: ['liability'],
};

function createCustomers(services, C) {
  const { db, audit } = services;
  const { fail, D } = C;
  const bad = (name, code) => new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { [name]: code } });

  function checkAccount(id, role, name) {
    const a = db.prepare('SELECT id, code, class_code, is_group, is_active FROM accounts WHERE id = ?').get(id);
    if (!a) throw bad(name, 'NOT_FOUND');
    if (a.is_group === 1) fail(409, 'ACCOUNT_NOT_DETAIL', 'الحساب تجميعي؛ اختر حسابًا تفصيليًا', { field: name, account: a.code });
    if (a.is_active !== 1) fail(409, 'ACCOUNT_INACTIVE', 'الحساب معطّل', { field: name, account: a.code });
    if (!ROLES[role].includes(a.class_code)) fail(409, 'ACCOUNT_CLASS_NOT_ALLOWED', 'تصنيف الحساب لا يناسب هذا الدور', { field: name, account: a.code, role, allowed: ROLES[role] });
    if (role === 'ar' && db.prepare('SELECT 1 FROM treasuries WHERE account_id = ?').get(id)) fail(409, 'ACCOUNT_CLASS_NOT_ALLOWED', 'حساب خزينة/بنك لا يصلح حسابًا للعملاء', { field: name, account: a.code, role });
    return a;
  }
  const accBrief = C.accBrief;

  // ── رموز ضريبة المبيعات ──
  const taxCodes = createMasterService(services, {
    entity: 'sal_tax_code', table: 'sal_tax_codes', source: 'sales', titleKey: 'nav.salTaxCodes', usableCol: 'is_usable',
    columns: [['code', 'code'], ['nameAr', 'name_ar'], ['nameEn', 'name_en'], ['rate', 'rate'], ['accountId', 'account_id'], ['description', 'description'], ['isUsable', 'is_usable']],
    validate(body, { partial }) {
      const d = validator(body, { partial }).str('code', { required: true, upper: true, pattern: CODE_RE, max: 30 })
        .str('nameAr', { required: true, max: 120 }).str('nameEn', { required: true, max: 120 }).id('accountId').str('description', { max: 500, multiline: true }).bool('isUsable').done();
      if (!partial || (body && 'rate' in body)) {
        d.rate = C.dec(body.rate, 'rate', 'rate');
        if (D.gt(d.rate, '100')) throw bad('rate', 'OUT_OF_RANGE');
      }
      if ('isUsable' in d) d.isUsable = d.isUsable ? 1 : 0;
      return d;
    },
    beforeSave(ctx, d, before) {
      if (d.accountId != null) checkAccount(d.accountId, 'tax', 'accountId');
      const rate = d.rate ?? (before ? before.rate : '0'); const acc = 'accountId' in d ? d.accountId : before ? before.account_id : null;
      if (!D.isZero(rate) && !acc) throw bad('accountId', 'REQUIRED');
      if (before && 'rate' in d && !D.eq(d.rate, before.rate) && services.usage.usedBy('sal_tax_code', before.id).length) fail(409, 'IN_USE', 'لا يمكن تغيير نسبة رمز مستخدم؛ أنشئ رمزًا جديدًا');
    },
    toApi: (r) => ({ id: r.id, code: r.code, nameAr: r.name_ar, nameEn: r.name_en, rate: r.rate, accountId: r.account_id, account: accBrief(r.account_id),
      description: r.description, isActive: r.is_active === 1, isUsable: r.is_usable === 1 }),
    lookupExtra: (r) => ({ rate: r.rate }),
    exportColumns: [
      { label: 'sal.code', value: (r) => r.code }, { label: 'common.nameAr', value: (r) => r.nameAr }, { label: 'common.nameEn', value: (r) => r.nameEn },
      { label: 'sal.taxRate', value: (r) => r.rate }, { label: 'sal.account', value: (r) => (r.account ? r.account.code : '') },
      { label: 'common.status', value: (r, t) => t(r.isActive ? 'common.active' : 'common.inactive') },
    ],
  });

  // ── العملاء ──
  const ACC_COLS = [['arAccountId', 'ar_account_id', 'ar'], ['salesAccountId', 'sales_account_id', 'sales'], ['returnsAccountId', 'returns_account_id', 'returns'], ['discountAccountId', 'discount_account_id', 'discount']];
  const base = createMasterService(services, {
    entity: 'sal_customer', table: 'sal_customers', source: 'sales', titleKey: 'nav.salCustomers', scope: { api: 'branchId', col: 'branch_id', nullable: true },
    searchCols: ['code', 'name_ar', 'name_en', 'phone', 'tax_number', 'city'],
    columns: [['code', 'code'], ['nameAr', 'name_ar'], ['nameEn', 'name_en'], ['customerType', 'customer_type'], ['taxNumber', 'tax_number'], ['registrationNo', 'registration_no'],
      ['phone', 'phone'], ['email', 'email'], ['contactPerson', 'contact_person'], ['address', 'address'], ['city', 'city'], ['governorate', 'governorate'], ['country', 'country'],
      ['branchId', 'branch_id'], ['currencyId', 'currency_id'], ['paymentTermId', 'payment_term_id'], ['paymentMethodId', 'payment_method_id'], ['creditDays', 'credit_days'],
      ['creditLimit', 'credit_limit'], ['arAccountId', 'ar_account_id'], ['salesAccountId', 'sales_account_id'], ['returnsAccountId', 'returns_account_id'],
      ['discountAccountId', 'discount_account_id'], ['taxCodeId', 'tax_code_id'], ['costCenterId', 'cost_center_id'], ['notes', 'notes']],
    validate(body, { partial }) {
      const d = validator(body, { partial }).str('code', { required: true, upper: true, pattern: CODE_RE, max: 30 })
        .str('nameAr', { required: true, max: 200 }).str('nameEn', { required: true, max: 200 }).oneOf('customerType', TYPES, { required: true })
        .str('taxNumber', { min: 2, max: 40 }).str('registrationNo', { max: 40 })
        .str('phone', { max: 40, pattern: /^[0-9+() -]{3,40}$/ }).str('email', { max: 120, pattern: /^[^\s@]+@[^\s@]+$/ }).str('contactPerson', { max: 120 })
        .str('address', { max: 300, multiline: true }).str('city', { max: 80 }).str('governorate', { max: 80 }).str('country', { max: 80 })
        .id('branchId').id('currencyId', { required: true }).id('paymentTermId').id('paymentMethodId').int('creditDays', { min: 0, max: 3650 })
        .id('arAccountId').id('salesAccountId').id('returnsAccountId').id('discountAccountId').id('taxCodeId').id('costCenterId')
        .str('notes', { max: 1000, multiline: true }).done();
      if (body && 'creditLimit' in body) d.creditLimit = body.creditLimit == null || body.creditLimit === '' ? null : C.dec(body.creditLimit, 'amount', 'creditLimit');
      if (body && body.duplicateReason != null) d._duplicateReason = String(body.duplicateReason).trim();
      return d;
    },
    beforeSave(ctx, d, before) {
      if (d.currencyId != null && (!before || d.currencyId !== before.currency_id)) {
        const c = C.cur(d.currencyId); if (!c) throw bad('currencyId', 'NOT_FOUND'); if (c.is_active !== 1) fail(409, 'CURRENCY_INACTIVE', 'العملة معطّلة');
      }
      if (d.paymentTermId != null) services.paymentTerms.assertUsable(d.paymentTermId, ctx);
      if (d.paymentMethodId != null) services.paymentMethods.assertUsable(d.paymentMethodId, ctx);
      if (d.costCenterId != null) services.costCenters.assertUsable(d.costCenterId, ctx);
      if (d.taxCodeId != null) C.taxCode(d.taxCodeId);
      const touchesAcc = ACC_COLS.some(([api]) => api in d && (!before || d[api] !== before[ACC_COLS.find((x) => x[0] === api)[1]]));
      if (touchesAcc) C.need(ctx, 'customers.manage_accounts');
      for (const [api, , role] of ACC_COLS) if (d[api] != null) checkAccount(d[api], role, api);
      // حساب العميل لا يتغير بعد وجود حركات (الحركات القائمة على الحساب القديم)
      if (before && 'arAccountId' in d && d.arAccountId !== before.ar_account_id && db.prepare('SELECT 1 FROM sal_ar_entries WHERE customer_id = ? LIMIT 1').get(before.id)) {
        fail(409, 'CUSTOMER_HAS_MOVES', 'لا يتغير حساب العميل بعد وجود حركات عليه');
      }
      // الرقم الضريبي المكرر لعميل آخر: منع (block) أو سبب موثق (warn)
      const tax = 'taxNumber' in d ? d.taxNumber : null;
      if (tax && (!before || tax !== before.tax_number)) {
        const dup = db.prepare('SELECT code FROM sal_customers WHERE tax_number = ? AND id <> ? LIMIT 1').get(tax, before ? before.id : 0);
        if (dup) {
          if (C.settings().duplicate_tax_policy === 'block') C.need(ctx, 'customers.duplicate_override');
          if (!d._duplicateReason || d._duplicateReason.length < 3) fail(409, 'DUPLICATE_TAX_NUMBER', 'الرقم الضريبي مسجل لعميل آخر', { existing: dup.code, policy: C.settings().duplicate_tax_policy });
          audit.fromCtx(ctx, { action: 'sales.duplicate_customer_accepted', source: 'sales', entityType: 'sal_customer', entityId: before ? before.id : null, details: { existing: dup.code, taxNumber: tax, reason: d._duplicateReason } });
        }
      }
      if (before && 'currencyId' in d && d.currencyId !== before.currency_id && db.prepare('SELECT 1 FROM sal_ar_entries WHERE customer_id = ? LIMIT 1').get(before.id)) {
        fail(409, 'CUSTOMER_HAS_MOVES', 'لا تتغير العملة الافتراضية بعد وجود حركات على العميل');
      }
      delete d._duplicateReason;
    },
    beforeActive(ctx, row, active) { if (!active) C.need(ctx, 'customers.disable'); },
    toApi: (r) => ({ id: r.id, code: r.code, nameAr: r.name_ar, nameEn: r.name_en, customerType: r.customer_type, taxNumber: r.tax_number, registrationNo: r.registration_no,
      phone: r.phone, email: r.email, contactPerson: r.contact_person, address: r.address, city: r.city, governorate: r.governorate, country: r.country, branchId: r.branch_id,
      branchCode: r.branch_id ? (db.prepare('SELECT code FROM branches WHERE id = ?').get(r.branch_id) || {}).code : null,
      currencyId: r.currency_id, currencyCode: (C.cur(r.currency_id) || {}).code, paymentTermId: r.payment_term_id, paymentMethodId: r.payment_method_id, creditDays: r.credit_days,
      creditLimit: r.credit_limit, arAccountId: r.ar_account_id, salesAccountId: r.sales_account_id, returnsAccountId: r.returns_account_id, discountAccountId: r.discount_account_id,
      taxCodeId: r.tax_code_id, costCenterId: r.cost_center_id, notes: r.notes, isActive: r.is_active === 1, createdAt: r.created_at, updatedAt: r.updated_at,
      balance: C.customerBalance(r.id), lastActivity: (db.prepare('SELECT max(entry_date) d FROM sal_ar_entries WHERE customer_id = ?').get(r.id) || {}).d || null }),
    filters: {
      customerType: (v) => (TYPES.includes(v) ? { sql: 'customer_type = ?', params: [v] } : null),
      branchId: (v) => (/^\d+$/.test(v) ? { sql: '(branch_id = ? OR branch_id IS NULL)', params: [Number(v)] } : null),
      city: (v) => ({ sql: 'city = ?', params: [String(v).slice(0, 80)] }),
    },
    lookupExtra: (r) => ({ currencyId: r.currency_id, taxNumber: r.tax_number, branchId: r.branch_id, taxCodeId: r.tax_code_id, paymentTermId: r.payment_term_id }),
    exportColumns: [
      { label: 'sal.code', value: (r) => r.code }, { label: 'common.nameAr', value: (r) => r.nameAr }, { label: 'common.nameEn', value: (r) => r.nameEn },
      { label: 'sal.customerType', value: (r, t) => t('sal.ctype.' + r.customerType) }, { label: 'sal.phone', value: (r) => r.phone }, { label: 'sal.taxNumber', value: (r) => r.taxNumber },
      { label: 'sal.city', value: (r) => r.city }, { label: 'sal.branch', value: (r, t) => r.branchCode || t('sal.allBranches') }, { label: 'sal.currency', value: (r) => r.currencyCode },
      { label: 'sal.creditLimit', value: (r) => r.creditLimit }, { label: 'sal.balance', value: (r) => r.balance }, { label: 'sal.lastActivity', value: (r) => r.lastActivity },
      { label: 'common.status', value: (r, t) => t(r.isActive ? 'common.active' : 'common.inactive') },
    ],
  });
  /** الكود التلقائي: البادئة + تسلسل من 6 خانات (أعلى رقم قائم + 1)، فريد داخل المعاملة. */
  function nextCode() {
    const p = C.settings().customer_code_prefix;
    const rows = db.prepare("SELECT code FROM sal_customers WHERE code LIKE ? ESCAPE '\\'").all(p.replace(/[\\%_]/g, '\\$&') + '%');
    const max = rows.reduce((m, r) => { const s = r.code.slice(p.length); return /^\d{1,12}$/.test(s) ? Math.max(m, Number(s)) : m; }, 0);
    return p + String(max + 1).padStart(6, '0');
  }
  const customers = {
    ...base,
    create(ctx, body) {
      const b = { ...(body || {}) };
      if ((b.code == null || b.code === '') && C.settings().customer_code_mode === 'auto') return inTransaction(db, () => base.create(ctx, { ...b, code: nextCode() }));
      return base.create(ctx, b);
    },
  };

  /** تنبيهات التشابه (لا تمنع): نفس الرقم الضريبي أو السجل التجاري، أو الاسم نفسه، أو الهاتف نفسه لعميل آخر. */
  function similar(ctx, q) {
    const out = [];
    const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const ex = /^\d+$/.test(String(q.exceptId || '')) ? Number(q.exceptId) : 0;
    const push = (kind, rows) => { for (const r of rows) if (r.id !== ex && C.customerVisible(ctx, r)) out.push({ kind, id: r.id, code: r.code, nameAr: r.name_ar, nameEn: r.name_en }); };
    if (q.taxNumber) push('tax_number', db.prepare('SELECT * FROM sal_customers WHERE tax_number = ? LIMIT 10').all(String(q.taxNumber).trim()));
    if (q.registrationNo) push('registration_no', db.prepare('SELECT * FROM sal_customers WHERE registration_no = ? LIMIT 10').all(String(q.registrationNo).trim()));
    for (const k of ['nameAr', 'nameEn']) if (q[k]) push('name', db.prepare(`SELECT * FROM sal_customers WHERE lower(trim(${k === 'nameAr' ? 'name_ar' : 'name_en'})) = ? LIMIT 10`).all(norm(q[k])));
    if (q.phone) push('phone', db.prepare('SELECT * FROM sal_customers WHERE phone = ? LIMIT 10').all(String(q.phone).trim()));
    return out;
  }
  function history(ctx, id) {
    customers.get(ctx, id);
    return db.prepare(`SELECT occurred_at, actor, action, details FROM audit_log WHERE entity_type = 'sal_customer' AND entity_id = ? ORDER BY id DESC LIMIT 200`).all(String(id))
      .map((r) => ({ at: r.occurred_at, actor: r.actor, action: r.action, details: r.details ? JSON.parse(r.details) : null }));
  }

  // ── الإعدادات والربط المحاسبي ──
  const ACC = [['arAccountId', 'ar_account_id', 'ar'], ['salesAccountId', 'sales_account_id', 'sales'], ['returnsAccountId', 'returns_account_id', 'returns'],
    ['discountAccountId', 'discount_account_id', 'discount'], ['gdniAccountId', 'gdni_account_id', 'gdni'], ['fxGainAccountId', 'fx_gain_account_id', 'fx'], ['fxLossAccountId', 'fx_loss_account_id', 'fx']];
  const POL = [['quotationApproval', 'quotation_approval'], ['orderApproval', 'order_approval'], ['invoiceApproval', 'invoice_approval'], ['returnApproval', 'return_approval'],
    ['approverMustDiffer', 'approver_must_differ'], ['allowDirectInvoices', 'allow_direct_invoices'], ['allowInvoiceIssue', 'allow_invoice_issue'],
    ['allowInvoiceBeforeDelivery', 'allow_invoice_before_delivery'], ['allowDirectDeliveries', 'allow_direct_deliveries'], ['allowCashSales', 'allow_cash_sales'],
    ['allowCreditSales', 'allow_credit_sales'], ['printShowTaxNumber', 'print_show_tax_number']];
  const ENUMS = [['rateType', 'rate_type', ['buy', 'sell', 'average']], ['creditPolicy', 'credit_policy', ['none', 'warn', 'block']], ['dueBasis', 'due_basis', ['invoice_date', 'end_of_month']],
    ['customerCodeMode', 'customer_code_mode', ['manual', 'auto']], ['duplicateTaxPolicy', 'duplicate_tax_policy', ['block', 'warn']]];
  const INTS = [['defaultCreditDays', 'default_credit_days', 0, 3650], ['quotationValidityDays', 'quotation_validity_days', 1, 365], ['dueSoonDays', 'due_soon_days', 1, 365]];
  const PCT = [['overDeliveryPct', 'over_delivery_pct'], ['priceDeviationPct', 'price_deviation_pct']];
  function getSettings() {
    const s = C.settings();
    return {
      ...Object.fromEntries(ACC.map(([api, col]) => [api, s[col]])), accounts: Object.fromEntries(ACC.map(([api, col]) => [api.replace(/Id$/, ''), accBrief(s[col])])),
      defaultTaxCodeId: s.default_tax_code_id, defaultTaxCode: C.brief('sal_tax_codes', s.default_tax_code_id),
      ...Object.fromEntries(POL.map(([api, col]) => [api, s[col] === 1])), ...Object.fromEntries(ENUMS.map(([api, col]) => [api, s[col]])),
      ...Object.fromEntries(INTS.map(([api, col]) => [api, s[col]])), ...Object.fromEntries(PCT.map(([api, col]) => [api, s[col]])),
      customerCodePrefix: s.customer_code_prefix, agingBuckets: s.aging_buckets.split(',').map(Number), printTerms: s.print_terms, printFooter: s.print_footer, updatedAt: s.updated_at,
      missing: ACC.filter(([, col]) => ['ar_account_id', 'sales_account_id'].includes(col) && !s[col]).map(([api]) => api),
    };
  }
  /** الحسابات المختارة يُتحقق من تصنيفها ونشاطها قبل الحفظ (ولا يُسمح بالترحيل بحساب ناقص). */
  function saveSettings(ctx, body) {
    const b = body || {};
    C.need(ctx, 'sales_settings.manage');
    const v = validator(b, { partial: true });
    for (const [api] of ACC) v.id(api);
    for (const [api] of POL) v.bool(api);
    for (const [api, , list] of ENUMS) v.oneOf(api, list);
    for (const [api, , min, max] of INTS) v.int(api, { min, max });
    const d = v.id('defaultTaxCodeId').str('customerCodePrefix', { upper: true, pattern: /^[A-Z0-9-]{1,6}$/ }).str('printTerms', { max: 1000, multiline: true }).str('printFooter', { max: 500, multiline: true }).done();
    const set = []; const params = [];
    for (const [api, col, role] of ACC) if (api in b) { if (b[api] != null) checkAccount(b[api], role, api); set.push(`${col} = ?`); params.push(b[api] ?? null); }
    for (const [api, col] of POL) if (api in d) { set.push(`${col} = ?`); params.push(d[api] ? 1 : 0); }
    for (const [api, col] of ENUMS) if (api in d) { set.push(`${col} = ?`); params.push(d[api]); }
    for (const [api, col] of INTS) if (api in d) { set.push(`${col} = ?`); params.push(d[api]); }
    for (const [api, col] of PCT) if (api in b) { const x = C.dec(b[api], 'rate', api); if (D.gt(x, '100')) throw bad(api, 'OUT_OF_RANGE'); set.push(`${col} = ?`); params.push(x); }
    if ('defaultTaxCodeId' in b) { if (b.defaultTaxCodeId != null) C.taxCode(b.defaultTaxCodeId, 'defaultTaxCodeId'); set.push('default_tax_code_id = ?'); params.push(b.defaultTaxCodeId ?? null); }
    if ('customerCodePrefix' in d) { set.push('customer_code_prefix = ?'); params.push(d.customerCodePrefix); }
    if ('printTerms' in b) { set.push('print_terms = ?'); params.push(C.text(b.printTerms, 1000)); }
    if ('printFooter' in b) { set.push('print_footer = ?'); params.push(C.text(b.printFooter, 500)); }
    if ('agingBuckets' in b) {
      const a = b.agingBuckets;
      if (!Array.isArray(a) || !a.length || a.length > 8 || !a.every((x, i) => Number.isInteger(x) && x > 0 && x <= 3650 && (i === 0 || x > a[i - 1]))) throw bad('agingBuckets', 'INVALID');
      set.push('aging_buckets = ?'); params.push(a.join(','));
    }
    if (!set.length) return getSettings();
    return inTransaction(db, () => {
      const before = getSettings();
      // [v1.2.1 §5] حساب البضاعة المسلّمة غير المفوترة: لا تغيير مع تسليمات غير مفوترة أو رصيد عليه (حركات GDNI لا تحفظ الحساب)
      if ('gdniAccountId' in b) {
        services.ledger.assertControlSettingChange(ctx, { setting: 'sales.gdni_account_id', from: C.settings().gdni_account_id, to: b.gdniAccountId ?? null, source: 'sales',
          openValue: db.prepare('SELECT dec_sum(value) v FROM sal_gdni_moves').get().v || '0' });
      }
      db.prepare(`UPDATE sal_settings SET ${set.join(', ')}, updated_at = ${C.stamp} WHERE id = 1`).run(...params);
      const after = getSettings();
      const changes = {};
      for (const k of Object.keys(after)) if (!['accounts', 'updatedAt', 'missing', 'defaultTaxCode'].includes(k) && JSON.stringify(before[k]) !== JSON.stringify(after[k])) changes[k] = { from: before[k], to: after[k] };
      audit.fromCtx(ctx, { action: 'sales.settings_updated', source: 'sales', entityType: 'sal_settings', entityId: 1, details: { changes } });
      return after;
    });
  }

  return { taxCodes, customers, similar, history, getSettings, saveSettings, checkAccount, TYPES };
}

module.exports = { createCustomers, CUSTOMER_TYPES: TYPES };
