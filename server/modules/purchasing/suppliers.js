'use strict';
const { HttpError } = require('../../core/errors');
const { inTransaction } = require('../../core/db');
const { validator } = require('../../core/validate');
const { createMasterService, mask } = require('../../core/master');
const { validIban } = require('../treasury');

/**
 * دليل الموردين ومجموعاتهم، البيانات البنكية المحمية، رموز الضرائب، والإعدادات والربط المحاسبي.
 *  - كود فريد؛ تنبيه (لا منع) عند تشابه الرقم الضريبي أو الاسم أو الهاتف.
 *  - لا حذف لمورد له معاملات (الخدمة + trigger)؛ الإيقاف فقط.
 *  - نطاق الفروع: مورد لكل الفروع أو لفروع محددة؛ القراءة والكتابة ضمن نطاق المستخدم.
 *  - البيانات البنكية بصلاحية purchasing_suppliers.view_bank (عرض) و manage_bank (تعديل)، مقنّعة في غير ذلك وفي التدقيق.
 *  - سجل التعديلات: كل تغيير بالقيم السابقة واللاحقة في سجل التدقيق (خدمة البيانات الرئيسية).
 */
const CODE_RE = /^[A-Z0-9][A-Z0-9._-]{0,29}$/;
const TYPES = ['company', 'individual', 'local', 'foreign', 'service_provider', 'miscellaneous'];
const ROLES = {
  ap: ['liability'], advance: ['asset'], grni: ['liability', 'asset'], variance: ['expense', 'cogs', 'revenue'],
  fx: ['expense', 'revenue', 'cogs'], discount: ['revenue', 'expense', 'cogs'], tax: ['asset', 'liability'],
};

function createSuppliers(services, C) {
  const { db, audit } = services;
  const { fail, D } = C;
  const bad = (name, code) => new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { [name]: code } });

  function checkAccount(id, role, name) {
    const a = db.prepare('SELECT id, code, class_code, is_group, is_active FROM accounts WHERE id = ?').get(id);
    if (!a) throw bad(name, 'NOT_FOUND');
    if (a.is_group === 1) fail(409, 'ACCOUNT_NOT_DETAIL', 'الحساب تجميعي؛ اختر حسابًا تفصيليًا', { field: name, account: a.code });
    if (a.is_active !== 1) fail(409, 'ACCOUNT_INACTIVE', 'الحساب معطّل', { field: name, account: a.code });
    if (!ROLES[role].includes(a.class_code)) fail(409, 'ACCOUNT_CLASS_NOT_ALLOWED', 'تصنيف الحساب لا يناسب هذا الدور', { field: name, account: a.code, role, allowed: ROLES[role] });
    return a;
  }
  const accBrief = (id) => (id ? db.prepare('SELECT id, code, name_ar nameAr, name_en nameEn FROM accounts WHERE id = ?').get(id) : null);

  // ── مجموعات الموردين ──
  const groups = createMasterService(services, {
    entity: 'pur_supplier_group', table: 'pur_supplier_groups', source: 'purchasing', titleKey: 'nav.purSupplierGroups',
    columns: [['code', 'code'], ['nameAr', 'name_ar'], ['nameEn', 'name_en'], ['apAccountId', 'ap_account_id'], ['advanceAccountId', 'advance_account_id'], ['description', 'description']],
    validate(body, { partial }) {
      return validator(body, { partial }).str('code', { required: true, upper: true, pattern: CODE_RE, max: 30 })
        .str('nameAr', { required: true, max: 120 }).str('nameEn', { required: true, max: 120 }).id('apAccountId').id('advanceAccountId').str('description', { max: 500, multiline: true }).done();
    },
    beforeSave(ctx, d) {
      if (d.apAccountId != null) checkAccount(d.apAccountId, 'ap', 'apAccountId');
      if (d.advanceAccountId != null) checkAccount(d.advanceAccountId, 'advance', 'advanceAccountId');
    },
    toApi: (r) => ({ id: r.id, code: r.code, nameAr: r.name_ar, nameEn: r.name_en, apAccountId: r.ap_account_id, advanceAccountId: r.advance_account_id,
      apAccount: accBrief(r.ap_account_id), advanceAccount: accBrief(r.advance_account_id), description: r.description, isActive: r.is_active === 1 }),
    exportColumns: [
      { label: 'pur.code', value: (r) => r.code }, { label: 'common.nameAr', value: (r) => r.nameAr }, { label: 'common.nameEn', value: (r) => r.nameEn },
      { label: 'pur.apAccount', value: (r) => (r.apAccount ? r.apAccount.code : '') }, { label: 'pur.advanceAccount', value: (r) => (r.advanceAccount ? r.advanceAccount.code : '') },
      { label: 'common.status', value: (r, t) => t(r.isActive ? 'common.active' : 'common.inactive') },
    ],
  });

  // ── الموردون ──
  const branchesOf = (id) => db.prepare('SELECT branch_id FROM pur_supplier_branches WHERE supplier_id = ? ORDER BY branch_id').all(id).map((r) => r.branch_id);
  const supplierScope = {
    filter(ctx) {
      if (ctx.access.allBranches) return { sql: '1 = 1', params: [] };
      const ids = ctx.access.branchIds();
      return { sql: `(all_branches = 1 OR EXISTS (SELECT 1 FROM pur_supplier_branches sb WHERE sb.supplier_id = pur_suppliers.id AND sb.branch_id IN (${ids.map(() => '?').join(',') || 'NULL'})))`, params: ids };
    },
    visible: (ctx, row) => C.supplierVisible(ctx, row),
  };
  const suppliers = createMasterService(services, {
    entity: 'pur_supplier', table: 'pur_suppliers', source: 'purchasing', titleKey: 'nav.purSuppliers', customScope: supplierScope,
    searchCols: ['code', 'name_ar', 'name_en', 'phone', 'tax_number', 'legal_name'],
    columns: [['code', 'code'], ['nameAr', 'name_ar'], ['nameEn', 'name_en'], ['legalName', 'legal_name'], ['supplierType', 'supplier_type'], ['groupId', 'group_id'],
      ['phone', 'phone'], ['email', 'email'], ['address', 'address'], ['city', 'city'], ['country', 'country'], ['contactPerson', 'contact_person'],
      ['taxNumber', 'tax_number'], ['registrationNo', 'registration_no'], ['einvoiceId', 'einvoice_id'], ['currencyId', 'currency_id'], ['paymentTermId', 'payment_term_id'],
      ['creditDays', 'credit_days'], ['creditLimit', 'credit_limit'], ['apAccountId', 'ap_account_id'], ['advanceAccountId', 'advance_account_id'],
      ['classification', 'classification'], ['notes', 'notes'], ['allBranches', 'all_branches']],
    validate(body, { partial }) {
      const d = validator(body, { partial }).str('code', { required: true, upper: true, pattern: CODE_RE, max: 30 })
        .str('nameAr', { required: true, max: 200 }).str('nameEn', { required: true, max: 200 }).str('legalName', { max: 200 })
        .oneOf('supplierType', TYPES, { required: true }).id('groupId')
        .str('phone', { max: 40, pattern: /^[0-9+() -]{3,40}$/ }).str('email', { max: 120, pattern: /^[^\s@]+@[^\s@]+$/ })
        .str('address', { max: 300, multiline: true }).str('city', { max: 80 }).str('country', { max: 80 }).str('contactPerson', { max: 120 })
        .str('taxNumber', { min: 2, max: 40 }).str('registrationNo', { max: 40 }).str('einvoiceId', { max: 60 })
        .id('currencyId', { required: true }).id('paymentTermId').int('creditDays', { min: 0, max: 3650 })
        .id('apAccountId').id('advanceAccountId').str('classification', { max: 60 }).str('notes', { max: 1000, multiline: true }).bool('allBranches')
        .done();
      if (body && 'creditLimit' in body) d.creditLimit = body.creditLimit == null || body.creditLimit === '' ? null : C.dec(body.creditLimit, 'amount', 'creditLimit');
      if ('allBranches' in d) d.allBranches = d.allBranches ? 1 : 0;
      if (body && body.branchIds !== undefined) {
        if (!Array.isArray(body.branchIds) || body.branchIds.length > 200 || !body.branchIds.every((x) => Number.isInteger(x) && x > 0)) throw bad('branchIds', 'INVALID');
        d._branches = [...new Set(body.branchIds)];
      }
      return d;
    },
    beforeSave(ctx, d, before) {
      if (d.groupId != null) { const g = db.prepare('SELECT is_active FROM pur_supplier_groups WHERE id = ?').get(d.groupId); if (!g) throw bad('groupId', 'NOT_FOUND'); if (g.is_active !== 1) fail(409, 'NOT_USABLE', 'المجموعة موقوفة', { reason: 'INACTIVE' }); }
      if (d.currencyId != null && (!before || d.currencyId !== before.currency_id)) {
        const c = C.cur(d.currencyId); if (!c) throw bad('currencyId', 'NOT_FOUND'); if (c.is_active !== 1) fail(409, 'CURRENCY_INACTIVE', 'العملة معطّلة');
      }
      if (d.paymentTermId != null) services.paymentTerms.assertUsable(d.paymentTermId, ctx);
      if (d.apAccountId != null) checkAccount(d.apAccountId, 'ap', 'apAccountId');
      if (d.advanceAccountId != null) checkAccount(d.advanceAccountId, 'advance', 'advanceAccountId');
      const type = d.supplierType ?? (before && before.supplier_type);
      if (type === 'miscellaneous' && (!before || before.supplier_type !== 'miscellaneous')) {
        if (C.settings().allow_misc_suppliers !== 1) fail(409, 'MISC_SUPPLIER_DISABLED', 'المورد المتنوع غير مسموح وفق الإعدادات');
        C.need(ctx, 'purchasing_suppliers.misc');
      }
      // نطاق الفروع: المورد لكل الفروع يتطلب «جميع الفروع»؛ والفروع المحددة يجب أن تكون ضمن نطاق المستخدم
      const all = d.allBranches ?? (before ? before.all_branches : 1);
      if (all === 1 && (!before || before.all_branches !== 1) && !ctx.access.allBranches) fail(403, 'BRANCH_SCOPE_EXCEEDED', 'المورد العام لكل الفروع يتطلب صلاحية جميع الفروع');
      if (d._branches) {
        for (const b of d._branches) { ctx.access.assertBranch(b); if (!services.branches.exists(b)) throw bad('branchIds', 'NOT_FOUND'); }
        if (before && !ctx.access.allBranches) for (const b of branchesOf(before.id)) ctx.access.assertBranch(b);
      }
      if (all === 0 && !d._branches && (!before || !branchesOf(before.id).length)) throw bad('branchIds', 'REQUIRED');
    },
    afterSave(ctx, id, d) {
      if (!d._branches) return;
      const prev = branchesOf(id);
      db.prepare('DELETE FROM pur_supplier_branches WHERE supplier_id = ?').run(id);
      const ins = db.prepare('INSERT INTO pur_supplier_branches (supplier_id, branch_id) VALUES (?, ?)');
      for (const b of d._branches) ins.run(id, b);
      if (JSON.stringify(prev) !== JSON.stringify([...d._branches].sort((a, b) => a - b))) {
        audit.fromCtx(ctx, { action: 'pur_supplier.branches_updated', source: 'purchasing', entityType: 'pur_supplier', entityId: id, details: { from: prev, to: d._branches } });
      }
    },
    beforeActive(ctx, row, active) { if (!active) C.need(ctx, 'purchasing_suppliers.disable'); },
    toApi: (r) => ({ id: r.id, code: r.code, nameAr: r.name_ar, nameEn: r.name_en, legalName: r.legal_name, supplierType: r.supplier_type, groupId: r.group_id,
      phone: r.phone, email: r.email, address: r.address, city: r.city, country: r.country, contactPerson: r.contact_person, taxNumber: r.tax_number,
      registrationNo: r.registration_no, einvoiceId: r.einvoice_id, currencyId: r.currency_id, currencyCode: (C.cur(r.currency_id) || {}).code, paymentTermId: r.payment_term_id,
      creditDays: r.credit_days, creditLimit: r.credit_limit, apAccountId: r.ap_account_id, advanceAccountId: r.advance_account_id, classification: r.classification, notes: r.notes,
      allBranches: r.all_branches === 1, branchIds: branchesOf(r.id), isActive: r.is_active === 1, createdAt: r.created_at, updatedAt: r.updated_at }),
    filters: {
      supplierType: (v) => (TYPES.includes(v) ? { sql: 'supplier_type = ?', params: [v] } : null),
      groupId: (v) => (/^\d+$/.test(v) ? { sql: 'group_id = ?', params: [Number(v)] } : null),
    },
    lookupExtra: (r) => ({ currencyId: r.currency_id, supplierType: r.supplier_type, taxNumber: r.tax_number }),
    exportColumns: [
      { label: 'pur.code', value: (r) => r.code }, { label: 'common.nameAr', value: (r) => r.nameAr }, { label: 'common.nameEn', value: (r) => r.nameEn },
      { label: 'pur.supplierType', value: (r, t) => t('pur.stype.' + r.supplierType) }, { label: 'pur.phone', value: (r) => r.phone }, { label: 'pur.email', value: (r) => r.email },
      { label: 'pur.taxNumber', value: (r) => r.taxNumber }, { label: 'pur.currency', value: (r) => r.currencyCode }, { label: 'pur.creditDays', value: (r) => (r.creditDays == null ? '' : String(r.creditDays)) },
      { label: 'pur.creditLimit', value: (r) => r.creditLimit }, { label: 'common.status', value: (r, t) => t(r.isActive ? 'common.active' : 'common.inactive') },
    ],
  });

  /** تنبيهات التشابه (لا تمنع): نفس الرقم الضريبي، أو الاسم نفسه، أو الهاتف نفسه لمورد آخر. */
  function similar(ctx, q) {
    const out = [];
    const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const ex = /^\d+$/.test(String(q.exceptId || '')) ? Number(q.exceptId) : 0;
    const push = (kind, rows) => { for (const r of rows) if (r.id !== ex && C.supplierVisible(ctx, r)) out.push({ kind, id: r.id, code: r.code, nameAr: r.name_ar, nameEn: r.name_en }); };
    if (q.taxNumber) push('tax_number', db.prepare('SELECT * FROM pur_suppliers WHERE tax_number = ? LIMIT 10').all(String(q.taxNumber).trim()));
    for (const k of ['nameAr', 'nameEn']) if (q[k]) push('name', db.prepare(`SELECT * FROM pur_suppliers WHERE lower(trim(${k === 'nameAr' ? 'name_ar' : 'name_en'})) = ? LIMIT 10`).all(norm(q[k])));
    if (q.phone) push('phone', db.prepare('SELECT * FROM pur_suppliers WHERE phone = ? LIMIT 10').all(String(q.phone).trim()));
    return out;
  }
  /** سجل تعديلات المورد من سجل التدقيق (المستخدم، التوقيت، القيم السابقة واللاحقة؛ الحساس مقنّع). */
  function history(ctx, id) {
    suppliers.get(ctx, id);
    return db.prepare(`SELECT occurred_at, actor, action, details FROM audit_log WHERE entity_type IN ('pur_supplier', 'pur_supplier_bank') AND (entity_id = ? OR json_extract(details, '$.supplierId') = ?)
      ORDER BY id DESC LIMIT 200`).all(String(id), id).map((r) => ({ at: r.occurred_at, actor: r.actor, action: r.action, details: r.details ? JSON.parse(r.details) : null }));
  }

  // ── البيانات البنكية ──
  const SENS = ['accountNumber', 'iban'];
  const bankApi = (ctx, r) => {
    const ok = ctx.access.can('purchasing_suppliers.view_bank');
    return { id: r.id, supplierId: r.supplier_id, bankName: r.bank_name, accountName: r.account_name, accountNumber: ok ? r.account_number : mask(r.account_number),
      iban: ok ? r.iban : mask(r.iban), swift: r.swift, currencyId: r.currency_id, isDefault: r.is_default === 1, isActive: r.is_active === 1, sensitiveVisible: ok };
  };
  function banks(ctx, supplierId) {
    suppliers.get(ctx, supplierId);
    return db.prepare('SELECT * FROM pur_supplier_banks WHERE supplier_id = ? ORDER BY is_default DESC, id').all(supplierId).map((r) => bankApi(ctx, r));
  }
  function saveBank(ctx, supplierId, bankId, body) {
    C.need(ctx, 'purchasing_suppliers.manage_bank');
    const d = validator(body, { partial: bankId != null }).str('bankName', { required: true, max: 120 }).str('accountName', { max: 120 })
      .str('accountNumber', { max: 34, pattern: /^[0-9A-Za-z -]{4,34}$/ }).str('iban', { max: 42 }).str('swift', { pattern: /^[A-Za-z0-9]{8}([A-Za-z0-9]{3})?$/ })
      .id('currencyId').bool('isDefault').bool('isActive').done();
    if (d.iban) { d.iban = d.iban.replace(/\s+/g, '').toUpperCase(); if (!validIban(d.iban)) throw bad('iban', 'INVALID_IBAN'); }
    return inTransaction(db, () => {
      const s = db.prepare('SELECT * FROM pur_suppliers WHERE id = ?').get(supplierId);
      if (!s || !C.supplierVisible(ctx, s)) fail(404, 'NOT_FOUND', 'غير موجود');
      const before = bankId != null ? db.prepare('SELECT * FROM pur_supplier_banks WHERE id = ? AND supplier_id = ?').get(bankId, supplierId) : null;
      if (bankId != null && !before) fail(404, 'NOT_FOUND', 'غير موجود');
      const next = { bank_name: d.bankName ?? before?.bank_name, account_name: 'accountName' in d ? d.accountName : before?.account_name ?? null,
        account_number: 'accountNumber' in d ? d.accountNumber : before?.account_number ?? null, iban: 'iban' in d ? d.iban : before?.iban ?? null,
        swift: 'swift' in d ? d.swift : before?.swift ?? null, currency_id: 'currencyId' in d ? d.currencyId : before?.currency_id ?? null,
        is_default: 'isDefault' in d ? (d.isDefault ? 1 : 0) : before?.is_default ?? 0, is_active: 'isActive' in d ? (d.isActive ? 1 : 0) : before?.is_active ?? 1 };
      if (!next.account_number && !next.iban) throw bad('accountNumber', 'REQUIRED');
      if (next.is_default) db.prepare('UPDATE pur_supplier_banks SET is_default = 0 WHERE supplier_id = ?').run(supplierId);
      let id = bankId;
      if (before) db.prepare(`UPDATE pur_supplier_banks SET bank_name = ?, account_name = ?, account_number = ?, iban = ?, swift = ?, currency_id = ?, is_default = ?, is_active = ?,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`).run(next.bank_name, next.account_name, next.account_number, next.iban, next.swift, next.currency_id, next.is_default, next.is_active, bankId);
      else id = Number(db.prepare('INSERT INTO pur_supplier_banks (supplier_id, bank_name, account_name, account_number, iban, swift, currency_id, is_default, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(supplierId, next.bank_name, next.account_name, next.account_number, next.iban, next.swift, next.currency_id, next.is_default, next.is_active).lastInsertRowid);
      const changed = before ? Object.keys(next).filter((k) => next[k] !== before[k]) : Object.keys(next);
      audit.fromCtx(ctx, { action: before ? 'pur_supplier_bank.updated' : 'pur_supplier_bank.created', source: 'purchasing', entityType: 'pur_supplier_bank', entityId: id,
        details: { supplierId, supplier: s.code, bank: next.bank_name, fields: changed, sensitiveChanged: changed.some((k) => ['account_number', 'iban'].includes(k)) } });
      return bankApi(ctx, db.prepare('SELECT * FROM pur_supplier_banks WHERE id = ?').get(id));
    });
  }
  void SENS;

  // ── رموز الضرائب ──
  const taxCodes = createMasterService(services, {
    entity: 'pur_tax_code', table: 'pur_tax_codes', source: 'purchasing', titleKey: 'nav.purTaxCodes', usableCol: 'is_usable',
    columns: [['code', 'code'], ['nameAr', 'name_ar'], ['nameEn', 'name_en'], ['rate', 'rate'], ['recoverable', 'recoverable'], ['accountId', 'account_id'], ['description', 'description'], ['isUsable', 'is_usable']],
    validate(body, { partial }) {
      const d = validator(body, { partial }).str('code', { required: true, upper: true, pattern: CODE_RE, max: 30 })
        .str('nameAr', { required: true, max: 120 }).str('nameEn', { required: true, max: 120 }).bool('recoverable').id('accountId').str('description', { max: 500, multiline: true }).bool('isUsable').done();
      if (!partial || (body && 'rate' in body)) {
        d.rate = C.dec(body.rate, 'rate', 'rate');
        if (D.gt(d.rate, '100')) throw bad('rate', 'OUT_OF_RANGE');
      }
      if ('recoverable' in d) d.recoverable = d.recoverable ? 1 : 0;
      if ('isUsable' in d) d.isUsable = d.isUsable ? 1 : 0;
      return d;
    },
    beforeSave(ctx, d, before) {
      if (d.accountId != null) checkAccount(d.accountId, 'tax', 'accountId');
      const rec = d.recoverable ?? (before ? before.recoverable : 1); const rate = d.rate ?? (before ? before.rate : '0'); const acc = 'accountId' in d ? d.accountId : before ? before.account_id : null;
      if (rec === 1 && !D.isZero(rate) && !acc) throw bad('accountId', 'REQUIRED');
      const changes = before && (('rate' in d && !D.eq(d.rate, before.rate)) || ('recoverable' in d && d.recoverable !== before.recoverable));
      if (changes && services.usage.usedBy('pur_tax_code', before.id).length) fail(409, 'IN_USE', 'لا يمكن تغيير نسبة رمز مستخدم؛ أنشئ رمزًا جديدًا');
    },
    toApi: (r) => ({ id: r.id, code: r.code, nameAr: r.name_ar, nameEn: r.name_en, rate: r.rate, recoverable: r.recoverable === 1, accountId: r.account_id, account: accBrief(r.account_id),
      description: r.description, isActive: r.is_active === 1, isUsable: r.is_usable === 1 }),
    lookupExtra: (r) => ({ rate: r.rate, recoverable: r.recoverable === 1 }),
    exportColumns: [
      { label: 'pur.code', value: (r) => r.code }, { label: 'common.nameAr', value: (r) => r.nameAr }, { label: 'common.nameEn', value: (r) => r.nameEn },
      { label: 'pur.taxRate', value: (r) => r.rate }, { label: 'pur.recoverable', value: (r, t) => t(r.recoverable ? 'common.yes' : 'common.no') },
      { label: 'pur.account', value: (r) => (r.account ? r.account.code : '') }, { label: 'common.status', value: (r, t) => t(r.isActive ? 'common.active' : 'common.inactive') },
    ],
  });

  // ── الإعدادات والربط المحاسبي ──
  const ACC = [['apAccountId', 'ap_account_id', 'ap'], ['advanceAccountId', 'advance_account_id', 'advance'], ['grniAccountId', 'grni_account_id', 'grni'],
    ['priceVarianceAccountId', 'price_variance_account_id', 'variance'], ['fxGainAccountId', 'fx_gain_account_id', 'fx'], ['fxLossAccountId', 'fx_loss_account_id', 'fx'],
    ['discountAccountId', 'discount_account_id', 'discount']];
  const POL = [['requisitionApproval', 'requisition_approval'], ['orderApproval', 'order_approval'], ['approverMustDiffer', 'approver_must_differ'], ['allowDirectOrders', 'allow_direct_orders'],
    ['allowDirectReceipts', 'allow_direct_receipts'], ['allowDirectInvoices', 'allow_direct_invoices'], ['allowMiscSuppliers', 'allow_misc_suppliers']];
  const TOL = [['qtyTolerancePct', 'qty_tolerance_pct', 'rate'], ['priceTolerancePct', 'price_tolerance_pct', 'rate'], ['taxToleranceAmount', 'tax_tolerance_amount', 'amount'], ['overReceiptPct', 'over_receipt_pct', 'rate']];
  function getSettings() {
    const s = C.settings();
    return {
      ...Object.fromEntries(ACC.map(([api, col]) => [api, s[col]])), accounts: Object.fromEntries(ACC.map(([api, col]) => [api.replace(/Id$/, ''), accBrief(s[col])])),
      ...Object.fromEntries(POL.map(([api, col]) => [api, s[col] === 1])), ...Object.fromEntries(TOL.map(([api, col]) => [api, s[col]])),
      rateType: s.rate_type, duplicateInvoicePolicy: s.duplicate_invoice_policy, agingBuckets: s.aging_buckets.split(',').map(Number), dueSoonDays: s.due_soon_days, updatedAt: s.updated_at,
    };
  }
  function saveSettings(ctx, body) {
    const b = body || {};
    const touchesAcc = ACC.some(([api]) => api in b);
    const touchesPol = [...POL, ...TOL].some(([api]) => api in b) || ['rateType', 'duplicateInvoicePolicy', 'agingBuckets', 'dueSoonDays'].some((k) => k in b);
    if (touchesAcc) C.need(ctx, 'purchasing_accounting_settings.manage');
    if (touchesPol) C.need(ctx, 'purchasing_settings.manage');
    const v = validator(b, { partial: true });
    for (const [api] of ACC) v.id(api);
    for (const [api] of POL) v.bool(api);
    const d = v.oneOf('rateType', ['buy', 'sell', 'average']).oneOf('duplicateInvoicePolicy', ['block', 'warn']).int('dueSoonDays', { min: 1, max: 365 }).done();
    const set = [];
    const params = [];
    for (const [api, col, role] of ACC) if (api in b) { if (b[api] != null) checkAccount(b[api], role, api); set.push(`${col} = ?`); params.push(b[api] ?? null); }
    for (const [api, col] of POL) if (api in d) { set.push(`${col} = ?`); params.push(d[api] ? 1 : 0); }
    for (const [api, col, kind] of TOL) if (api in b) { const x = C.dec(b[api], kind, api); if (kind === 'rate' && D.gt(x, '100')) throw bad(api, 'OUT_OF_RANGE'); set.push(`${col} = ?`); params.push(x); }
    if ('rateType' in d) { set.push('rate_type = ?'); params.push(d.rateType); }
    if ('duplicateInvoicePolicy' in d) { set.push('duplicate_invoice_policy = ?'); params.push(d.duplicateInvoicePolicy); }
    if ('dueSoonDays' in d) { set.push('due_soon_days = ?'); params.push(d.dueSoonDays); }
    if ('agingBuckets' in b) {
      const a = b.agingBuckets;
      if (!Array.isArray(a) || !a.length || a.length > 8 || !a.every((x, i) => Number.isInteger(x) && x > 0 && x <= 3650 && (i === 0 || x > a[i - 1]))) throw bad('agingBuckets', 'INVALID');
      set.push('aging_buckets = ?'); params.push(a.join(','));
    }
    if (!set.length) return getSettings();
    return inTransaction(db, () => {
      const before = getSettings();
      // [v1.2.1 §5] حساب المستلم غير المفوتر: لا تغيير مع بنود مستلمة غير مفوترة أو رصيد عليه (حركات GRNI لا تحفظ الحساب)
      if ('grniAccountId' in b) {
        const cur = C.settings().grni_account_id;
        services.ledger.assertControlSettingChange(ctx, { setting: 'purchasing.grni_account_id', from: cur, to: b.grniAccountId ?? null, source: 'purchasing',
          openValue: db.prepare('SELECT dec_sum(value) v FROM pur_grni_moves').get().v || '0' });
      }
      db.prepare(`UPDATE pur_settings SET ${set.join(', ')}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = 1`).run(...params);
      const after = getSettings();
      const changes = {};
      for (const k of Object.keys(after)) if (k !== 'accounts' && k !== 'updatedAt' && JSON.stringify(before[k]) !== JSON.stringify(after[k])) changes[k] = { from: before[k], to: after[k] };
      audit.fromCtx(ctx, { action: 'purchasing.settings_updated', source: 'purchasing', entityType: 'pur_settings', entityId: 1, details: { changes } });
      return after;
    });
  }

  return { groups, suppliers, similar, history, banks, saveBank, taxCodes, getSettings, saveSettings, checkAccount, TYPES };
}

module.exports = { createSuppliers, SUPPLIER_TYPES: TYPES };
