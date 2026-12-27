'use strict';
const path = require('node:path');
const { HttpError } = require('../../core/errors');
const { idParam, validator } = require('../../core/validate');
const { writeSheet, sendXlsx } = require('../../core/xlsx');
const { createBook } = require('./book');
const { createVouchers } = require('./vouchers');
const { createTransfers } = require('./transfers');
const { createRecon } = require('./recon');
const { createReports } = require('./reports');
const { createIntermediary } = require('./intermediary');
const { inTransaction } = require('../../core/db');

/**
 * الخزينة والبنوك (المرحلة 8، الإصدار 0.9.0).
 *  - تعريف الخزائن والحسابات البنكية يبقى في وحدة treasury (لا جدول موازٍ)؛ هنا ملف تشغيلي لكل حساب (أمين الخزينة، السحب على المكشوف…).
 *  - سندات القبض والصرف والتحويلات والشيكات تُرحَّل حصريًا عبر services.ledger.post() (المصدر treasury) بقيود trs_journals/trs_gl_lines.
 *  - دفتر الخزينة/البنك (trs_moves) مرتبط سطرًا بسطر بالأستاذ؛ لا رصيد قابل للتعديل.
 *  - دفعات الموردين (المشتريات) تمر بمحرك الخزينة: فحص المتاح + حركة دفتر مرتبطة بقيد المشتريات نفسه (لا قيد مكرر).
 * الصلاحيات: الآلية القائمة resource.action بجزأين، فالمطلوب treasury.receipts.view يقابل treasury_receipts.view (الجدول في docs/PHASE8_REPORT.md).
 */
const SWIFT_RE = /^[A-Za-z0-9]{8}([A-Za-z0-9]{3})?$/;

module.exports = {
  name: 'cash-bank',
  version: '1.0.0',
  dependsOn: ['company-setup', 'security', 'fiscal-years', 'chart-accounts', 'cost-centers', 'currencies', 'numbering', 'journal', 'year-end', 'financial-statements', 'treasury', 'payment-terms', 'purchasing'],
  migrationsDir: path.join(__dirname, 'migrations'),

  register(router, services) {
    const { db, audit } = services;
    const G = 'treasury';
    services.permissions.register('cash-bank', [
      { resource: 'treasury_receipts', group: G, actions: ['view', 'create', 'post', 'print'], special: ['reverse', 'opening'] },
      { resource: 'treasury_payments', group: G, actions: ['view', 'create', 'approve', 'post', 'print'], special: ['reverse', 'submit'] },
      { resource: 'treasury_transfers', group: G, actions: ['view', 'create', 'approve', 'post', 'print'], special: ['receive', 'cancel', 'reverse'] },
      { resource: 'treasury_cheques', group: G, actions: ['view', 'create'], special: ['collect', 'reject', 'clear', 'cancel'] },
      { resource: 'treasury_reconciliation', group: G, actions: ['view', 'import', 'approve', 'print'], special: ['match', 'reopen'] },
      { resource: 'treasury_reports', group: G, actions: ['view', 'print', 'export'] },
      { resource: 'treasury_settings', group: G, actions: ['view'], special: ['manage'] },
      { resource: 'treasury_accounting_settings', group: G, actions: ['view'], special: ['manage'] },
    ]);
    const B = createBook(services);
    const INTER = createIntermediary(services, B);   // [v1.2.1 FIX-05]
    const V = createVouchers(services, B);
    const T = createTransfers(services, B);
    const R = createRecon(services, B, V);
    const REP = createReports(services, B, R);
    const D = services.decimal;
    services.cashBank = { intermediary: INTER, availableAt: B.availableAt, assertAvailable: B.assertAvailable, recordExternal: B.recordExternal, reverseMoves: B.reverseMoves, assertUnmatched: B.assertUnmatched,
      bookBalance: B.bookBalance, ledgerBalance: B.ledgerBalance, vouchers: V, transfers: T, recon: R, reports: REP };

    // ── حماية البيانات المرتبطة ──
    const used = (sql) => (d, x) => !!d.prepare(sql).get(...Array(sql.split('?').length - 1).fill(x));
    services.usage.register('account', 'cash-bank', used(`SELECT 1 FROM trs_settings WHERE ? IN (cheques_in_account_id, cheques_out_account_id, transit_account_id, bank_fees_account_id, fx_gain_account_id, fx_loss_account_id, unallocated_account_id)
      UNION ALL SELECT 1 FROM trs_gl_lines WHERE account_id = ? UNION ALL SELECT 1 FROM trs_vouchers WHERE counter_account_id = ? LIMIT 1`));
    services.usage.register('treasury', 'cash-bank', used(`SELECT 1 FROM trs_moves WHERE treasury_id = ? UNION ALL SELECT 1 FROM trs_vouchers WHERE treasury_id = ?
      UNION ALL SELECT 1 FROM trs_transfers WHERE from_treasury_id = ? OR to_treasury_id = ? UNION ALL SELECT 1 FROM trs_statements WHERE treasury_id = ? LIMIT 1`));
    services.usage.register('branch', 'cash-bank', used('SELECT 1 FROM trs_vouchers WHERE branch_id = ? UNION ALL SELECT 1 FROM trs_journals WHERE branch_id = ? LIMIT 1'));
    services.usage.register('currency', 'cash-bank', used('SELECT 1 FROM trs_vouchers WHERE currency_id = ? UNION ALL SELECT 1 FROM trs_moves WHERE currency_id = ? LIMIT 1'));
    services.usage.register('cost_center', 'cash-bank', used('SELECT 1 FROM trs_vouchers WHERE cost_center_id = ? UNION ALL SELECT 1 FROM trs_gl_lines WHERE cost_center_id = ? LIMIT 1'));
    services.usage.register('payment_method', 'cash-bank', used('SELECT 1 FROM trs_vouchers WHERE payment_method_id = ? LIMIT 1'));
    services.fiscal.registerPeriodActivity('cash-bank', (d, periodId) => d.prepare('SELECT count(*) c FROM trs_journals WHERE fiscal_period_id = ?').get(periodId).c
      + d.prepare('SELECT count(*) c FROM trs_acct_journals WHERE fiscal_period_id = ?').get(periodId).c);
    services.ledger.registerIntegrity(() => INTER.integrity());
    // [v1.2.1 FIX-07/08] حسابات مراقبة الخزينة الوسيطة = سطور قيود الخزينة بدورها (أيًّا كان الحساب
    // وقت الترحيل) منسوبة لحساب الإعداد الحالي — فتغيير الحساب دون نقل موثق، أو قيد يدوي عليه، يظهر فرقًا.
    // حسابات الخزائن/البنوك نفسها ليست ضمن المراقبة الصارمة: تصميم المرحلة 8 يقبل قيودًا خارجية عليها (إيداع مباشر بقيد) ويعرضها منفصلة في تقرير
    // «الدفتر مقابل الأستاذ» والمتاح للصرف يحسبها؛ أي حركة دفتر بلا قيد يكشفها TREASURY_MOVE_WITHOUT_LEDGER أعلاه.
    for (const [key, col, label] of [['cheques_in', 'cheques_in_account_id', { ar: 'شيكات تحت التحصيل', en: 'Cheques under collection' }],
      ['cheques_out', 'cheques_out_account_id', { ar: 'شيكات صادرة', en: 'Cheques payable' }], ['transit', 'transit_account_id', { ar: 'تحويلات بالطريق', en: 'Transfers in transit' }]]) {
      services.ledger.registerControl({ key: `treasury_${key}`, label, accounts: () => [B.settings()[col]].filter(Boolean),
        subledger: () => { const a = B.settings()[col]; if (!a) return [];
          return db.prepare('SELECT j.branch_id, dec_sum(l.debit) d, dec_sum(l.credit) c FROM trs_gl_lines l JOIN trs_journals j ON j.id = l.journal_id WHERE l.role = ? GROUP BY j.branch_id').all(key)
            .map((r) => ({ branchId: r.branch_id, accountId: a, amount: services.decimal.canonical(services.decimal.sub(r.d, r.c)) })); },
        // [v1.2.1 مراجعة] بالمبلغ الأصلي لكل عملة (نفس النسبة لحساب الإعداد الحالي)
        subledgerFc: () => { const a = B.settings()[col]; if (!a) return [];
          return db.prepare('SELECT j.branch_id, l.currency_id, dec_sum(l.debit_fc) d, dec_sum(l.credit_fc) c FROM trs_gl_lines l JOIN trs_journals j ON j.id = l.journal_id WHERE l.role = ? GROUP BY 1, 2').all(key)
            .map((r) => ({ branchId: r.branch_id, accountId: a, currencyId: r.currency_id, amount: services.decimal.canonical(services.decimal.sub(r.d, r.c)) })); } });
    }
    // [v1.2.1 FIX-07] لا سند عام على أي حساب مراقبة لدفتر فرعي (المبيعات والمشتريات تضيف رسائلها الخاصة)؛ الاستدعاء الداخلي من وحداتها مسموح
    V.addCounterGuard((ctx, kind, v, opts = {}) => {
      if (opts.internal || v.counter_account_id == null) return;
      const all = services.ledger.controlOf(v.counter_account_id);
      if (all.includes('suppliers')) throw new HttpError(409, 'USE_SUPPLIER_PAYMENT', 'الصرف/القبض على حساب الموردين يتم من «سداد الموردين» (بالتخصيص على الفواتير)، لا من سند عام');
      const ctl = all.filter((k) => k !== 'customers');   // العملاء: حارس المبيعات برسالته (USE_CUSTOMER_RECEIPT)
      if (ctl.length) throw new HttpError(409, 'CONTROL_ACCOUNT_NOT_ALLOWED', 'الحساب المقابل حساب مراقبة لدفتر فرعي؛ لا يُرحَّل عليه سند عام — استخدم مستند الوحدة المختصة', { controls: ctl });
    });

    // [v1.3.0 B6] شيكات دفعات الموردين: الإلغاء/العكس من دفعة المورد فقط (تُحمَّل المشتريات قبل الخزينة ⇒ التسجيل هنا)
    if (services.purchasing && services.purchasing.chequeHooks) {
      V.onChequeEvent(services.purchasing.chequeHooks.onCheque);
      V.addReverseGuard(services.purchasing.chequeHooks.reverseGuard);
    }

    // فحص السلامة: كل قيد خزينة في الأستاذ بسطوره، وكل سطر خزينة له حركة دفتر، وكل دفعة مورد مرحّلة لها حركة، وحركات الدفتر = قيودها
    services.ledger.registerIntegrity(() => {
      const problems = [];
      for (const r of db.prepare(`SELECT j.id, j.gl_number FROM trs_journals j WHERE j.gl_number IS NOT NULL AND (SELECT count(*) FROM trs_gl_lines l WHERE l.journal_id = j.id)
          <> (SELECT count(*) FROM gl_entries g WHERE g.source_type = 'treasury' AND g.source_id = j.id)`).all()) problems.push({ type: 'TREASURY_LEDGER_MISMATCH', journalId: r.id, number: r.gl_number });
      for (const r of db.prepare(`SELECT l.journal_id, j.gl_number FROM trs_gl_lines l JOIN trs_journals j ON j.id = l.journal_id WHERE l.role = 'treasury'
          AND NOT EXISTS (SELECT 1 FROM trs_moves m WHERE m.gl_source_type = 'treasury' AND m.gl_source_id = l.journal_id)`).all()) problems.push({ type: 'TREASURY_BOOK_MISSING', journalId: r.journal_id, number: r.gl_number });
      // [v1.3.0 B6] دفعة المورد بشيك لا حركة دفتر لها عند الترحيل (الحركة عند صرف الشيك)؛ يكفي سندها الداخلي بشيكه
      for (const r of db.prepare(`SELECT p.number FROM pur_payments p WHERE p.status IN ('posted', 'reversed') AND p.voucher_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM trs_vouchers v JOIN trs_cheques c ON c.voucher_id = v.id WHERE v.id = p.voucher_id AND v.kind = 'payment' AND c.direction = 'out' AND v.status = p.status)`).all()) {
        problems.push({ type: 'TREASURY_SUPPLIER_CHEQUE_UNBOOKED', number: r.number });
      }
      for (const r of db.prepare(`SELECT p.id, p.number FROM pur_payments p WHERE p.status IN ('posted', 'reversed') AND p.voucher_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM trs_moves m WHERE m.source_kind = 'supplier_payment' AND m.source_id = p.id)`).all()) problems.push({ type: 'TREASURY_SUPPLIER_PAYMENT_UNBOOKED', number: r.number });
      for (const r of db.prepare(`SELECT m.id, m.gl_number FROM trs_moves m WHERE NOT EXISTS (SELECT 1 FROM gl_entries g JOIN treasuries t ON t.id = m.treasury_id
          WHERE g.source_type = m.gl_source_type AND g.source_id = m.gl_source_id AND g.doc_number = m.gl_number AND g.account_id = t.account_id)`).all()) problems.push({ type: 'TREASURY_MOVE_WITHOUT_LEDGER', moveId: r.id, number: r.gl_number });
      return problems;
    });

    const P = (p) => ({ permission: p });
    const BASE = '/api/cash-bank';
    const anyOf = (ctx, perms) => { if (!perms.some((p) => ctx.access.can(p))) throw new HttpError(403, 'FORBIDDEN', 'لا تملك صلاحية تنفيذ هذه العملية'); };
    const body = async (ctx) => (await ctx.body()) || {};
    const USE = ['treasury.view', 'treasury_receipts.create', 'treasury_payments.create', 'treasury_transfers.create', 'treasury_cheques.view', 'treasury_reconciliation.view', 'treasury_reports.view',
      'treasury_settings.manage', 'treasury_accounting_settings.manage'];
    const use = (ctx) => anyOf(ctx, USE);

    // ── المراجع ──
    router.get(`${BASE}/meta`, { auth: true }, (ctx) => {
      use(ctx);
      const s = B.settings();
      return { baseCurrency: B.base().code, baseCurrencyId: B.base().id, today: B.today(), reports: REP.REPORTS, methods: V.METHODS, parties: V.PARTY, chequeActions: Object.fromEntries(Object.entries(V.ACTIONS).map(([k, v]) => [k, Object.keys(v)])),
        settings: { requirePaymentApproval: s.require_payment_approval === 1, transfersInTransit: s.transfers_in_transit === 1, duplicateReferencePolicy: s.duplicate_reference_policy, matchDays: s.match_days } };
    });
    router.get(`${BASE}/ref/accounts/lookup`, { auth: true }, (ctx) => { use(ctx); return services.accounts.lookup(ctx, ctx.query); });
    router.get(`${BASE}/ref/cost-centers/lookup`, { auth: true }, (ctx) => { use(ctx); return services.costCenters.lookup(ctx, ctx.query); });
    router.get(`${BASE}/ref/treasuries/lookup`, { auth: true }, (ctx) => { use(ctx); return services.treasuries.lookup(ctx, ctx.query); });
    router.get(`${BASE}/ref/currencies/lookup`, { auth: true }, (ctx) => { use(ctx); return services.currencies.lookup(ctx, ctx.query); });
    router.get(`${BASE}/ref/payment-methods/lookup`, { auth: true }, (ctx) => { use(ctx); return services.paymentMethods.lookup(ctx, ctx.query); });
    router.get(`${BASE}/ref/suppliers/lookup`, { auth: true }, (ctx) => { use(ctx); return services.purchasing.suppliers.suppliers.lookup(ctx, ctx.query); });
    router.get(`${BASE}/ref/users`, { auth: true }, (ctx) => {
      anyOf(ctx, ['treasury.update', 'treasury_settings.manage']);
      return db.prepare("SELECT id, username, display_name displayName FROM users WHERE is_active = 1 ORDER BY username").all();
    });

    // ── اللوحة ──
    router.get(`${BASE}/dashboard`, { auth: true }, (ctx) => { anyOf(ctx, ['treasury.view', 'treasury_reports.view']); return REP.dashboard(ctx, ctx.query); });

    // ── دليل الخزائن والبنوك: الملف التشغيلي (أمين الخزينة، السحب على المكشوف، بيانات البنك الإضافية) + الرصيد المحسوب ──
    const profileOf = (ctx, id) => {
      const t = db.prepare('SELECT * FROM treasuries WHERE id = ?').get(id);
      if (!t || !ctx.access.branchAllowed(t.branch_id)) throw new HttpError(404, 'NOT_FOUND', 'غير موجود');
      const p = B.profile(t.id);
      const gl = t.account_id ? B.ledgerBalance(t) : { fc: '0', base: '0' };
      const cust = p.custodian_user_id ? db.prepare('SELECT id, username FROM users WHERE id = ?').get(p.custodian_user_id) : null;
      const sensitive = ctx.access.can('treasury.view_sensitive');
      return { treasuryId: t.id, code: t.code, kind: t.kind, custodianUserId: p.custodian_user_id ?? null, custodian: cust, bankBranch: p.bank_branch ?? null,
        swift: sensitive ? p.swift ?? null : (p.swift ? '••••' + String(p.swift).slice(-3) : null), accountHolder: p.account_holder ?? null, allowOverdraft: p.allow_overdraft === 1,
        overdraftLimit: p.overdraft_limit ?? null, notes: p.notes ?? null, bookBalance: B.bookBalance(t.id).fc, glBalance: gl.fc, glBase: gl.base,
        available: p.allow_overdraft === 1 ? (p.overdraft_limit == null ? null : D.canonical(D.add(gl.fc, p.overdraft_limit))) : gl.fc,
        lastReconciled: (db.prepare("SELECT max(as_of) d FROM trs_recons WHERE treasury_id = ? AND status = 'approved'").get(t.id) || {}).d || null };
    };
    router.get(`${BASE}/profiles`, P('treasury.view'), (ctx) => {
      const f = ctx.access.sqlFilter('branch_id', ctx.query.branchId);
      return { items: db.prepare(`SELECT id FROM treasuries WHERE ${f.sql} ORDER BY kind, code`).all(...f.params).map((r) => profileOf(ctx, r.id)) };
    });
    router.get(`${BASE}/profiles/:id`, P('treasury.view'), (ctx) => profileOf(ctx, idParam(ctx.params.id)));
    router.put(`${BASE}/profiles/:id`, P('treasury.update'), async (ctx) => {
      const id = idParam(ctx.params.id); const b = await body(ctx);
      const t = db.prepare('SELECT * FROM treasuries WHERE id = ?').get(id);
      if (!t || !ctx.access.branchAllowed(t.branch_id)) throw new HttpError(404, 'NOT_FOUND', 'غير موجود');
      ctx.access.assertBranch(t.branch_id);
      const d = validator(b, { partial: true }).id('custodianUserId').str('bankBranch', { max: 120 }).str('swift', { pattern: SWIFT_RE }).str('accountHolder', { max: 200 })
        .bool('allowOverdraft').str('notes', { max: 500, multiline: true }).done();
      if (t.kind === 'cash' && (d.swift || d.bankBranch || d.accountHolder)) throw new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { swift: 'CASH_NO_BANK_DATA' } });
      if ('swift' in d && !ctx.access.can('treasury.view_sensitive')) throw new HttpError(403, 'FORBIDDEN', 'لا تملك صلاحية تنفيذ هذه العملية', { permission: 'treasury.view_sensitive' });
      if (d.custodianUserId != null && !db.prepare('SELECT 1 FROM users WHERE id = ? AND is_active = 1').get(d.custodianUserId)) throw new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { custodianUserId: 'NOT_FOUND' } });
      const before = db.prepare('SELECT * FROM trs_profiles WHERE treasury_id = ?').get(id) || {};
      const allow = 'allowOverdraft' in d ? (d.allowOverdraft ? 1 : 0) : before.allow_overdraft ?? 0;
      let limit = 'overdraftLimit' in b ? (b.overdraftLimit === '' || b.overdraftLimit == null ? null : B.dec(b.overdraftLimit, 'amount', 'overdraftLimit')) : before.overdraft_limit ?? null;
      if (!allow) limit = null;
      const n = { custodian: 'custodianUserId' in d ? d.custodianUserId ?? null : before.custodian_user_id ?? null, bank_branch: 'bankBranch' in d ? d.bankBranch ?? null : before.bank_branch ?? null,
        swift: 'swift' in d ? (d.swift ? d.swift.toUpperCase() : null) : before.swift ?? null, holder: 'accountHolder' in d ? d.accountHolder ?? null : before.account_holder ?? null,
        notes: 'notes' in d ? d.notes ?? null : before.notes ?? null };
      db.prepare(`INSERT INTO trs_profiles (treasury_id, custodian_user_id, bank_branch, swift, account_holder, allow_overdraft, overdraft_limit, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (treasury_id) DO UPDATE SET custodian_user_id = excluded.custodian_user_id, bank_branch = excluded.bank_branch, swift = excluded.swift, account_holder = excluded.account_holder,
        allow_overdraft = excluded.allow_overdraft, overdraft_limit = excluded.overdraft_limit, notes = excluded.notes, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`)
        .run(id, n.custodian, n.bank_branch, n.swift, n.holder, allow, limit, n.notes);
      audit.fromCtx(ctx, { action: 'treasury.profile_updated', source: 'cash-bank', entityType: 'treasury', entityId: id, details: { treasury: t.code,
        overdraft: { from: [before.allow_overdraft ?? 0, before.overdraft_limit ?? null], to: [allow, limit] }, custodian: { from: before.custodian_user_id ?? null, to: n.custodian },
        swiftChanged: 'swift' in d } });
      return profileOf(ctx, id);
    });

    // ── الإعدادات (عامة + ربط محاسبي) ──
    const ACC_COLS = { chequesInAccountId: 'cheques_in_account_id', chequesOutAccountId: 'cheques_out_account_id', transitAccountId: 'transit_account_id', bankFeesAccountId: 'bank_fees_account_id',
      fxGainAccountId: 'fx_gain_account_id', fxLossAccountId: 'fx_loss_account_id', unallocatedAccountId: 'unallocated_account_id' };
    const settingsOut = () => {
      const s = B.settings();
      const acc = (id) => (id ? db.prepare('SELECT id, code, name_ar nameAr, name_en nameEn FROM accounts WHERE id = ?').get(id) : null);
      return { requirePaymentApproval: s.require_payment_approval === 1, transfersInTransit: s.transfers_in_transit === 1, duplicateReferencePolicy: s.duplicate_reference_policy, rateType: s.rate_type,
        matchDays: s.match_days, accounts: Object.fromEntries(Object.entries(ACC_COLS).map(([k, c]) => [k, s[c] ?? null])), accountLabels: Object.fromEntries(Object.entries(ACC_COLS).map(([k, c]) => [k, acc(s[c])])) };
    };
    router.get(`${BASE}/settings`, { auth: true }, (ctx) => { anyOf(ctx, ['treasury_settings.view', 'treasury_accounting_settings.view', 'treasury_settings.manage', 'treasury_accounting_settings.manage']); return settingsOut(); });
    router.get(`${BASE}/settings/account-changes`, { auth: true }, (ctx) => { anyOf(ctx, ['treasury_accounting_settings.view', 'treasury_accounting_settings.manage']); return { items: INTER.history() }; });
    router.put(`${BASE}/settings`, { auth: true }, async (ctx) => {
      const b = await body(ctx);
      const before = B.settings();
      const d = validator(b, { partial: true }).bool('requirePaymentApproval').bool('transfersInTransit').oneOf('duplicateReferencePolicy', ['block', 'warn']).oneOf('rateType', ['buy', 'sell', 'average'])
        .int('matchDays', { min: 0, max: 90 }).done();
      const general = Object.keys(d).length > 0;
      const accs = b.accounts && typeof b.accounts === 'object' ? b.accounts : null;
      if (general && !ctx.access.can('treasury_settings.manage')) throw new HttpError(403, 'FORBIDDEN', 'لا تملك صلاحية تنفيذ هذه العملية', { permission: 'treasury_settings.manage' });
      if (accs && !ctx.access.can('treasury_accounting_settings.manage')) throw new HttpError(403, 'FORBIDDEN', 'لا تملك صلاحية تنفيذ هذه العملية', { permission: 'treasury_accounting_settings.manage' });
      const sets = []; const p = []; const changes = [];
      if ('requirePaymentApproval' in d) { sets.push('require_payment_approval = ?'); p.push(d.requirePaymentApproval ? 1 : 0); }
      if ('transfersInTransit' in d) { sets.push('transfers_in_transit = ?'); p.push(d.transfersInTransit ? 1 : 0); }
      if ('duplicateReferencePolicy' in d) { sets.push('duplicate_reference_policy = ?'); p.push(d.duplicateReferencePolicy); }
      if ('rateType' in d) { sets.push('rate_type = ?'); p.push(d.rateType); }
      if ('matchDays' in d) { sets.push('match_days = ?'); p.push(d.matchDays); }
      if (accs) {
        for (const [k, c] of Object.entries(ACC_COLS)) {
          if (!(k in accs)) continue;
          const v = accs[k] === '' || accs[k] == null ? null : Number(accs[k]);
          if (v != null) {
            if (!Number.isSafeInteger(v)) throw new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { [k]: 'INVALID' } });
            services.accounts.assertPostable(v);
            if (db.prepare('SELECT 1 FROM treasuries WHERE account_id = ?').get(v)) throw new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { [k]: 'TREASURY_ACCOUNT' } });
          }
          sets.push(`${c} = ?`); p.push(v);
        }
      }
      // [v1.2.1 FIX-05] الحسابات الوسيطة: لا تغيير مع بنود/أرصدة مفتوحة إلا بنقل موثق؛ الكل في معاملة واحدة (التحديث + قيود النقل + السجل)
      const cr = b.changeReason == null || b.changeReason === '' ? null : String(b.changeReason).trim();
      if (cr != null && (cr.length < 3 || cr.length > 500)) throw new HttpError(400, 'VALIDATION', 'بيانات غير صالحة', { fields: { changeReason: cr.length < 3 ? 'TOO_SHORT' : 'TOO_LONG' } });
      inTransaction(db, () => {
        if (accs) {
          for (const [k, c] of Object.entries(ACC_COLS)) {
            if (!(k in accs) || !INTER.SETTINGS[c]) continue;
            const v = accs[k] === '' || accs[k] == null ? null : Number(accs[k]);
            if (before[c] != null && before[c] !== v) changes.push(INTER.prepareChange(ctx, c, before[c], v, { transferBalances: b.transferBalances === true, reason: cr }));
          }
        }
        if (sets.length) db.prepare(`UPDATE trs_settings SET ${sets.join(', ')}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = 1`).run(...p);
        for (const ch of changes) INTER.record(ctx, ch);
        const after = B.settings();
        const changed = Object.keys(after).filter((k) => k !== 'updated_at' && after[k] !== before[k]);
        if (changed.length) audit.fromCtx(ctx, { action: 'treasury.settings_updated', source: 'cash-bank', entityType: 'trs_settings', entityId: 1, details: Object.fromEntries(changed.map((k) => [k, { from: before[k], to: after[k] }])) });
      });
      return { ...settingsOut(), ...(changes.length ? { accountChanges: changes.map((ch) => ({ setting: ch.col, journals: ch.journals })) } : {}) };
    });

    // ── السندات ──
    for (const kind of ['receipt', 'payment']) {
      const res = kind === 'receipt' ? 'treasury_receipts' : 'treasury_payments';
      const base = `${BASE}/${kind}s`;
      router.get(base, P(`${res}.view`), (ctx) => V.list(ctx, kind, ctx.query));
      router.post(base, P(`${res}.create`), async (ctx) => V.get(ctx, kind, V.create(ctx, kind, await body(ctx))));
      router.get(`${base}/:id`, P(`${res}.view`), (ctx) => V.get(ctx, kind, idParam(ctx.params.id)));
      router.put(`${base}/:id`, P(`${res}.create`), async (ctx) => V.get(ctx, kind, V.update(ctx, kind, idParam(ctx.params.id), await body(ctx))));
      router.post(`${base}/:id/cancel`, P(`${res}.create`), (ctx) => V.get(ctx, kind, V.cancel(ctx, kind, idParam(ctx.params.id))));
      router.post(`${base}/:id/post`, P(`${res}.post`), async (ctx) => { const id = idParam(ctx.params.id); const r = V.post(ctx, kind, id, await body(ctx)); return { ...r, document: V.get(ctx, kind, id) }; });
      router.post(`${base}/:id/reverse`, P(`${res}.reverse`), async (ctx) => { const id = idParam(ctx.params.id); const r = V.reverse(ctx, kind, id, await body(ctx)); return { ...r, document: V.get(ctx, kind, id) }; });
      router.get(`${base}/:id/print`, P(`${res}.print`), (ctx) => {
        const v = V.get(ctx, kind, idParam(ctx.params.id));
        const lang = ctx.query.lang === 'en' ? 'en' : 'ar';
        const t = (k, x) => services.i18n.t(lang, k, x);
        const company = services.company.get() || {};
        const nm = (o) => (o ? `${o.code || ''} ${lang === 'ar' ? o.nameAr || '' : o.nameEn || ''}`.trim() : '');
        return { title: `${t('trs.doc.' + kind)} ${v.number || t('trs.status.draft')}`,
          meta: [`${t('fs.company')}: ${lang === 'ar' ? company.nameAr || '' : company.nameEn || ''}`, `${t('trs.col.date')}: ${v.voucherDate}`, `${t('trs.col.treasury')}: ${nm(v.treasury)}`,
            `${t('trs.col.party')}: ${v.partyName || ''}`, `${t('trs.col.purpose')}: ${v.purpose}`, `${t('trs.col.method')}: ${t('trs.method.' + v.method)}`,
            ...(v.reference ? [`${t('trs.col.reference')}: ${v.reference}`] : []), ...(v.chequeNo ? [`${t('trs.col.chequeNo')}: ${v.chequeNo}`] : []),
            `${t('trs.col.amount')}: ${D.format(v.amount, 'amount', v.currency)} ${v.currency}`, ...(v.currency !== v.baseCurrency ? [`${t('trs.col.rate')}: ${v.rate}`] : []),
            ...(v.glNumber ? [`${t('trs.col.glNumber')}: ${v.glNumber}`] : []), `${t('fs.issuedAt')}: ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC`],
          columns: [t('trs.col.account'), t('trs.col.debit'), t('trs.col.credit')],
          rows: v.gl.map((l) => [`${l.accountCode} ${lang === 'ar' ? l.accountNameAr : l.accountNameEn}`, D.format(l.debit, 'amount', v.baseCurrency), D.format(l.credit, 'amount', v.baseCurrency)]) };
      });
    }
    router.post(`${BASE}/payments/:id/submit`, P('treasury_payments.submit'), (ctx) => V.get(ctx, 'payment', V.submit(ctx, idParam(ctx.params.id))));
    router.post(`${BASE}/payments/:id/approve`, P('treasury_payments.approve'), (ctx) => V.get(ctx, 'payment', V.approve(ctx, idParam(ctx.params.id))));

    // ── الشيكات ──
    router.get(`${BASE}/cheques`, P('treasury_cheques.view'), (ctx) => V.chequeList(ctx, ctx.query));
    router.post(`${BASE}/cheques/:id/:action`, { auth: true }, async (ctx) => V.chequeAction(ctx, idParam(ctx.params.id), String(ctx.params.action), await body(ctx)));

    // ── التحويلات ──
    router.get(`${BASE}/transfers`, P('treasury_transfers.view'), (ctx) => T.list(ctx, ctx.query));
    router.post(`${BASE}/transfers`, P('treasury_transfers.create'), async (ctx) => T.get(ctx, T.create(ctx, await body(ctx))));
    router.get(`${BASE}/transfers/:id`, P('treasury_transfers.view'), (ctx) => T.get(ctx, idParam(ctx.params.id)));
    router.put(`${BASE}/transfers/:id`, P('treasury_transfers.create'), async (ctx) => T.get(ctx, T.update(ctx, idParam(ctx.params.id), await body(ctx))));
    const tAct = { approve: ['treasury_transfers.approve', (ctx, id) => T.approve(ctx, id)], cancel: ['treasury_transfers.cancel', (ctx, id, b) => T.cancel(ctx, id, b)],
      post: ['treasury_transfers.post', (ctx, id, b) => T.post(ctx, id, b)], receive: ['treasury_transfers.receive', (ctx, id, b) => T.receive(ctx, id, b)], reverse: ['treasury_transfers.reverse', (ctx, id, b) => T.reverse(ctx, id, b)] };
    for (const [name, [perm, fn]] of Object.entries(tAct)) {
      router.post(`${BASE}/transfers/:id/${name}`, P(perm), async (ctx) => { const id = idParam(ctx.params.id); const r = fn(ctx, id, await body(ctx)); return { ...(r && typeof r === 'object' ? r : {}), document: T.get(ctx, id) }; });
    }

    // ── كشوف الحساب والتسوية ──
    router.post(`${BASE}/statements/preview`, P('treasury_reconciliation.import'), async (ctx) => R.preview(ctx, await body(ctx)));
    router.post(`${BASE}/statements`, P('treasury_reconciliation.import'), async (ctx) => R.importStatement(ctx, await body(ctx)));
    router.get(`${BASE}/statements`, P('treasury_reconciliation.view'), (ctx) => R.statements(ctx, ctx.query));
    router.get(`${BASE}/reconciliations`, P('treasury_reconciliation.view'), (ctx) => R.list(ctx, ctx.query));
    router.post(`${BASE}/reconciliations`, P('treasury_reconciliation.match'), async (ctx) => R.recon(ctx, R.create(ctx, await body(ctx))));
    router.get(`${BASE}/reconciliations/:id`, P('treasury_reconciliation.view'), (ctx) => R.recon(ctx, idParam(ctx.params.id)));
    const rAct = { suggest: (ctx, id) => ({ ...R.suggest(ctx, id), document: R.recon(ctx, id) }), accept: (ctx, id) => ({ ...R.acceptSuggestions(ctx, id), document: R.recon(ctx, id) }),
      match: (ctx, id, b) => R.match(ctx, id, b), unmatch: (ctx, id, b) => R.unmatch(ctx, id, b), line: (ctx, id, b) => R.setLine(ctx, id, b), clear: (ctx, id, b) => R.clear(ctx, id, b),
      draft: (ctx, id, b) => R.draftFromLine(ctx, id, b), approve: (ctx, id) => R.approve(ctx, id), reopen: (ctx, id, b) => R.reopen(ctx, id, b) };
    for (const [name, fn] of Object.entries(rAct)) router.post(`${BASE}/reconciliations/:id/${name}`, { auth: true }, async (ctx) => fn(ctx, idParam(ctx.params.id), await body(ctx)));
    router.get(`${BASE}/reconciliations/:id/print`, P('treasury_reconciliation.print'), (ctx) => {
      const r = R.recon(ctx, idParam(ctx.params.id));
      const lang = ctx.query.lang === 'en' ? 'en' : 'ar';
      const t = (k) => services.i18n.t(lang, k);
      const f = (x) => D.format(x, 'amount', r.treasury.currency);
      return { title: `${t('trs.doc.reconciliation')} ${r.treasury.code} — ${r.asOf}`,
        meta: [`${t('trs.col.status')}: ${t('trs.recon.' + r.status)}`, `${t('fs.currency')}: ${r.treasury.currency}`, `${t('fs.issuedAt')}: ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC`],
        columns: [t('trs.col.item'), t('trs.col.amount')],
        rows: [['statementBalance', r.statementBalance], ['depositsInTransit', r.depositsInTransit], ['outstanding', r.outstanding], ['adjustedBank', r.adjustedBank], ['bookBalance', r.bookBalance],
          ['unmatchedStatement', r.unmatchedStatement], ['excludedStatement', r.excludedStatement], ['adjustedBook', r.adjustedBook], ['unexplained', r.unexplained]].map(([k, v]) => [t('trs.col.' + k), f(v)]) };
    });

    // ── من قيد الأستاذ إلى مستند الخزينة ──
    router.get(`${BASE}/journals/:id`, { auth: true }, (ctx) => {
      anyOf(ctx, ['treasury_reports.view', 'treasury_receipts.view', 'treasury_payments.view', 'treasury_transfers.view', 'treasury_cheques.view']);
      let j = db.prepare('SELECT * FROM trs_journals WHERE id = ?').get(idParam(ctx.params.id));
      for (let i = 0; j && j.source_kind === 'reversal' && i < 5; i++) j = db.prepare('SELECT * FROM trs_journals WHERE id = ?').get(j.source_id);
      if (!j || !ctx.access.branchAllowed(j.branch_id)) throw new HttpError(404, 'NOT_FOUND', 'غير موجود');
      if (j.source_kind === 'cheque') { const c = db.prepare('SELECT * FROM trs_cheques WHERE id = ?').get(j.source_id); return { kind: c.direction === 'in' ? 'receipt' : 'payment', id: c.voucher_id, glNumber: j.gl_number }; }
      return { kind: j.source_kind, id: j.source_id, glNumber: j.gl_number };
    });

    // ── التقارير ──
    router.get(`${BASE}/reports/:name`, P('treasury_reports.view'), (ctx) => REP.run(ctx, ctx.params.name, ctx.query));
    router.get(`${BASE}/reports/:name/print`, P('treasury_reports.print'), (ctx) => { const { xrows, ...d } = REP.table(REP.run(ctx, ctx.params.name, ctx.query), ctx.query.lang === 'en' ? 'en' : 'ar'); void xrows; return d; });
    router.get(`${BASE}/reports/:name/export.xlsx`, P('treasury_reports.export'), (ctx) => {
      const lang = ctx.query.lang === 'en' ? 'en' : 'ar';
      const r = REP.run(ctx, ctx.params.name, ctx.query);
      const d = REP.table(r, lang);
      audit.fromCtx(ctx, { action: 'treasury.report_exported', source: 'cash-bank', entityType: 'treasury_report', details: { report: r.report, rows: r.rows.length, query: ctx.query } });
      sendXlsx(ctx.res, `${r.report}.xlsx`, writeSheet({ sheetName: r.report.slice(0, 31), header: d.columns, rows: [[d.title], ...d.meta.map((m) => [m]), [], ...d.xrows], rtl: lang === 'ar' }));
    });
  },
};
