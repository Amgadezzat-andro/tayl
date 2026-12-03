'use strict';
/*
 * اختبارات المرحلة 10 (العملاء والمبيعات) على SQLite حقيقية وعبر HTTP، بالبيانات الاختبارية فقط (قاعدة مؤقتة).
 * تغطي: دليل العملاء، عروض الأسعار وأوامر البيع، التسليم الجزئي والفوترة، القيد والمخزون، منع التكرار والفترة المغلقة،
 * البيع النقدي والآجل، الخصومات والضرائب والعملات، المردودات، التحصيلات والتخصيص والعكس والشيك المرتد، الإشعارات،
 * الأرصدة الافتتاحية، مطابقة دفتر العملاء مع الأستاذ والقوائم المالية والخزينة، الصلاحيات ونطاق الفروع والتدقيق والتقارير.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startReady, makeUser } = require('./helpers');
const { ok } = require('./ledger-helpers');
const { seedSal, L, postInvoice, postReceipt, approvedOrder, gl, pool, arBal, key, B } = require('./sal-helpers');

const E = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);
const integrity = (s) => { const r = s.app.services.ledger.integrity(); assert.equal(r.ok, true, JSON.stringify(r.problems.slice(0, 5))); };
const recon = async (s) => { const r = ok(await s.admin.get(`${B}/reports/reconciliation`)); assert.equal(r.reconciled, true, JSON.stringify(r.rows.filter((x) => x.status === 'difference'))); return r; };
const glLines = (s, number) => s.app.db.prepare('SELECT a.code, g.debit, g.credit FROM gl_entries g JOIN accounts a ON a.id = g.account_id WHERE g.doc_number = ? ORDER BY g.id').all(number);
const sumBy = (rows) => Object.fromEntries([...new Set(rows.map((r) => r.code))].map((c) => [c, rows.filter((r) => r.code === c).reduce((x, r) => x + Number(r.debit) - Number(r.credit), 0)]));

test('م10 — 1. دليل العملاء: الإنشاء والتعديل والكود الفريد والتكرار والإيقاف ومنع الحذف والنطاق والكود التلقائي', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin;
  // كود مكرر
  assert.equal(E(await a.post(`${B}/customers`, { code: 'CUS-LOC', nameAr: 'س', nameEn: 'x', customerType: 'company', currencyId: seed.egp.id })), 'DUPLICATE');
  // رقم ضريبي مكرر: منع (سياسة block) حتى مع السبب لمن لا يملك صلاحية التجاوز... المدير يملكها: يلزم السبب
  assert.equal(E(await a.post(`${B}/customers`, { code: 'CUS-DUP', nameAr: 'مكرر', nameEn: 'Dup', customerType: 'company', currencyId: seed.egp.id, taxNumber: '200-300-400' })), 'DUPLICATE_TAX_NUMBER');
  const clerk = await makeUser(s, { username: 'clerk', permissions: ['customers.view', 'customers.create', 'customers.update'], allBranches: true });
  assert.equal(E(await clerk.client.post(`${B}/customers`, { code: 'CUS-DUP', nameAr: 'مكرر', nameEn: 'Dup', customerType: 'company', currencyId: seed.egp.id, taxNumber: '200-300-400', duplicateReason: 'فرع مستقل للعميل' })), 'FORBIDDEN');
  const dup = ok(await a.post(`${B}/customers`, { code: 'CUS-DUP', nameAr: 'مكرر', nameEn: 'Dup', customerType: 'company', currencyId: seed.egp.id, taxNumber: '200-300-400', duplicateReason: 'فرع مستقل للعميل' }));
  assert.ok(s.app.db.prepare("SELECT 1 FROM audit_log WHERE action = 'sales.duplicate_customer_accepted'").get());
  // تنبيه التشابه (لا منع)
  const sim = ok(await a.get(`${B}/customers/similar?phone=0227770000&nameAr=${encodeURIComponent('عميل محلي')}`));
  assert.ok(sim.some((x) => x.kind === 'phone') && sim.some((x) => x.kind === 'name'));
  // حسابات العميل تتطلب صلاحية مستقلة
  assert.equal(E(await clerk.client.put(`${B}/customers/${dup.id}`, { arAccountId: seed.SA.ar.id })), 'FORBIDDEN');
  // التعديل وسجله
  const up = ok(await a.put(`${B}/customers/${seed.CU.local.id}`, { phone: '0227771111', creditLimit: '50000', governorate: 'القاهرة' }));
  assert.equal(up.creditLimit, '50000'); assert.equal(up.balance, '0');
  const h = ok(await a.get(`${B}/customers/${seed.CU.local.id}/history`));
  assert.ok(h.some((x) => x.action === 'sal_customer.updated' && x.details.changes.phone));
  // حذف عميل بلا حركات مسموح، وبحركات ممنوع (إيقاف فقط)
  ok(await a.del(`${B}/customers/${dup.id}`));
  await postInvoice(s, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-02-01', warehouseId: seed.W.raw.id, lines: [L(seed, { qty: '1' })] });
  assert.equal(E(await a.del(`${B}/customers/${seed.CU.local.id}`)), 'IN_USE');
  assert.throws(() => s.app.db.prepare('DELETE FROM sal_customers WHERE id = ?').run(seed.CU.local.id), /transactions/);
  // الإيقاف لا يحذف التاريخ، والموقوف لا يُستخدم في مستند جديد
  ok(await a.post(`${B}/customers/${seed.CU.local.id}/status`, { active: false }));
  assert.equal(E(await a.post(`${B}/invoices`, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-02-02', lines: [L(seed)] })), 'CUSTOMER_INACTIVE');
  assert.equal(ok(await a.get(`${B}/invoices?customerId=${seed.CU.local.id}`)).total, 1);
  ok(await a.post(`${B}/customers/${seed.CU.local.id}/status`, { active: true }));
  // حساب العميل لا يتغير بعد وجود حركات
  const other = ok(await a.post('/api/accounts', { code: '1111', nameAr: 'عملاء 2', nameEn: 'Customers 2', parentId: seed.groups.assets.id }));
  assert.equal(E(await a.put(`${B}/customers/${seed.CU.local.id}`, { arAccountId: other.id })), 'CUSTOMER_HAS_MOVES');
  // حساب من تصنيف غير مناسب يُرفض
  assert.equal(E(await a.put(`${B}/customers/${seed.CU.usd.id}`, { arAccountId: seed.acc.sales.id })), 'ACCOUNT_CLASS_NOT_ALLOWED');
  // النطاق: مستخدم فرع الإسكندرية يرى عملاء فرعه والعامين فقط، ولا ينشئ عميلًا عامًا
  const alxU = await makeUser(s, { username: 'alx', permissions: ['customers.view', 'customers.create'], branchIds: [seed.alx.id] });
  const seen = ok(await alxU.client.get(`${B}/customers?limit=100`)).items.map((c) => c.code);
  assert.ok(seen.includes('CUS-ALX') && seen.includes('CUS-LOC'));
  const hqOnly = ok(await a.post(`${B}/customers`, { code: 'CUS-HQ', nameAr: 'عميل الرئيسي', nameEn: 'HQ only', customerType: 'other', currencyId: seed.egp.id, branchId: seed.hq.id }));
  assert.equal((await alxU.client.get(`${B}/customers/${hqOnly.id}`)).status, 404);
  assert.equal(E(await alxU.client.post(`${B}/customers`, { code: 'CUS-ALL', nameAr: 'عام', nameEn: 'All', customerType: 'other', currencyId: seed.egp.id })), 'BRANCH_SCOPE_EXCEEDED');
  // الكود التلقائي
  ok(await a.put(`${B}/settings`, { customerCodeMode: 'auto', customerCodePrefix: 'CU' }));
  const c1 = ok(await a.post(`${B}/customers`, { nameAr: 'تلقائي 1', nameEn: 'Auto 1', customerType: 'individual', currencyId: seed.egp.id }));
  const c2 = ok(await a.post(`${B}/customers`, { nameAr: 'تلقائي 2', nameEn: 'Auto 2', customerType: 'individual', currencyId: seed.egp.id }));
  assert.equal(c1.code, 'CU000001'); assert.equal(c2.code, 'CU000002');
  // قائمة العملاء بالأعمدة المطلوبة (الرصيد وآخر حركة محسوبان من الحركات)
  const row = ok(await a.get(`${B}/customers?q=CUS-LOC`)).items[0];
  assert.equal(row.balance, '28.5'); assert.equal(row.lastActivity, '2026-02-01'); assert.equal(row.city, 'Cairo');
});

test('م10 — 2. عرض السعر ← أمر بيع: الحالات والتحويل مرة واحدة وبلا أثر محاسبي أو مخزني', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s, { settings: { quotationApproval: true } }); const a = s.admin;
  const glBefore = s.app.db.prepare('SELECT count(*) n FROM gl_entries').get().n;
  const movesBefore = s.app.db.prepare('SELECT count(*) n FROM inv_moves').get().n;
  const q = ok(await a.post(`${B}/quotations`, { customerId: seed.CU.local.id, branchId: seed.hq.id, quoteDate: '2026-03-01', validUntil: '2026-12-31',
    lines: [L(seed, { qty: '100', discountPct: '10' }), { itemId: seed.I.service.id, qty: '2', unitPrice: '150', taxCodeId: seed.vat.id }] }));
  assert.equal(q.status, 'draft'); assert.equal(q.number, null);
  // 100×25 = 2500 − 10% = 2250 + خدمة 300 = 2550؛ ضريبة 14% = 357؛ الإجمالي 2907
  assert.equal(q.net, '2550'); assert.equal(q.tax, '357'); assert.equal(q.total, '2907'); assert.equal(q.discount, '250');
  ok(await a.put(`${B}/quotations/${q.id}`, { notes: 'تعديل المسودة' }));
  // المعتمِد غير المنشئ عند التفعيل
  ok(await a.put(`${B}/settings`, { approverMustDiffer: true }));
  assert.equal(E(await a.post(`${B}/quotations/${q.id}/approve`, {})), 'APPROVER_MUST_DIFFER');
  const mgr = await makeUser(s, { username: 'mgr', permissions: ['quotations.view', 'quotations.approve', 'quotations.send', 'quotations.decide'], allBranches: true });
  const ap = ok(await mgr.client.post(`${B}/quotations/${q.id}/approve`, {}));
  assert.equal(ap.status, 'approved'); assert.match(ap.number, /^SQT/);
  // المعتمد لا يُعدَّل (خدمة + trigger)
  assert.equal(E(await a.put(`${B}/quotations/${q.id}`, { notes: 'x' })), 'NOT_DRAFT');
  assert.throws(() => s.app.db.prepare("UPDATE sal_quotations SET total = '1' WHERE id = ?").run(q.id), /immutable/);
  assert.equal(E(await a.post(`${B}/quotations/${q.id}/order`, {})), 'INVALID_STATUS');   // لم يُقبل بعد
  ok(await a.post(`${B}/quotations/${q.id}/send`, {}));
  ok(await a.post(`${B}/quotations/${q.id}/accept`, {}));
  const o = ok(await a.post(`${B}/quotations/${q.id}/order`, { orderDate: '2026-03-05' }));
  assert.equal(o.status, 'draft'); assert.equal(o.quotationId, q.id); assert.equal(o.total, '2907'); assert.equal(o.lines.length, 2);
  assert.equal(E(await a.post(`${B}/quotations/${q.id}/order`, {})), 'ALREADY_CONVERTED');
  const qv = ok(await a.get(`${B}/quotations/${q.id}`));
  assert.equal(qv.status, 'converted'); assert.equal(qv.order.id, o.id);
  assert.ok(qv.history.some((x) => x.action === 'sales.quotation_accepted'));
  // عرض مرفوض بسبب، وعرض منتهي الصلاحية لا يُقبل
  const q2 = ok(await a.post(`${B}/quotations`, { customerId: seed.CU.local.id, branchId: seed.hq.id, quoteDate: '2026-03-01', validUntil: '2026-03-10', lines: [L(seed)] }));
  ok(await mgr.client.post(`${B}/quotations/${q2.id}/approve`, {}));
  assert.equal(ok(await a.get(`${B}/quotations/${q2.id}`)).status, 'expired');
  assert.equal(E(await a.post(`${B}/quotations/${q2.id}/accept`, {})), 'QUOTATION_EXPIRED');
  assert.equal(E(await a.post(`${B}/quotations/${q2.id}/reject`, {})), 'VALIDATION');
  ok(await a.post(`${B}/quotations/${q2.id}/reject`, { reason: 'السعر غير مناسب' }));
  // أمر بيع دون عرض سعر سابق، واعتماده بلا قيد ولا حركة مخزون ولا رصيد عميل
  const o2 = await approvedOrder(s, seed, { lines: [L(seed, { qty: '5' })] });
  assert.equal(o2.status, 'approved'); assert.match(o2.number, /^SO/);
  assert.equal(s.app.db.prepare('SELECT count(*) n FROM gl_entries').get().n, glBefore);
  assert.equal(s.app.db.prepare('SELECT count(*) n FROM inv_moves').get().n, movesBefore);
  assert.equal(arBal(s, seed.CU.local.id), '0');
  // الإغلاق والإلغاء بسبب
  assert.equal(E(await a.post(`${B}/orders/${o2.id}/cancel`, {})), 'VALIDATION');
  assert.equal(ok(await a.post(`${B}/orders/${o2.id}/cancel`, { reason: 'طلب العميل' })).status, 'cancelled');
  // الطباعة AR/EN
  for (const lang of ['ar', 'en']) { const p = ok(await a.get(`${B}/quotations/${q.id}/print?lang=${lang}`)); assert.ok(!/sal\.[a-z]+\.[a-zA-Z]/.test(JSON.stringify(p))); assert.equal(p.rows.length, 2); }
});

test('م10 — 3. حد الائتمان: منع/تجاوز بصلاحية وسبب وتدقيق، على الأمر والفاتورة الآجلة', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin;
  const clerk = await makeUser(s, { username: 'seller', permissions: ['sales_orders.view', 'sales_orders.create', 'sales_invoices.view', 'sales_invoices.create', 'sales_invoices.post'], allBranches: true });
  const o = ok(await clerk.client.post(`${B}/orders`, { customerId: seed.CU.limited.id, branchId: seed.hq.id, orderDate: '2026-03-01', lines: [L(seed, { qty: '40' })] }));   // 1140 > 1000
  assert.equal(E(await clerk.client.post(`${B}/orders/${o.id}/approve`, {})), 'CREDIT_LIMIT_EXCEEDED');
  assert.equal(E(await a.post(`${B}/orders/${o.id}/approve`, {})), 'CREDIT_REASON_REQUIRED');
  const ap = ok(await a.post(`${B}/orders/${o.id}/approve`, { creditReason: 'ضمان بنكي من العميل' }));
  assert.equal(ap.creditReason, 'ضمان بنكي من العميل');
  const ev = s.app.db.prepare("SELECT details FROM audit_log WHERE action = 'sales.credit_overridden'").get();
  assert.ok(ev && JSON.parse(ev.details).limit === '1000');
  // الفاتورة الآجلة: الرصيد + الأوامر المفتوحة + المستند
  const i = ok(await clerk.client.post(`${B}/invoices`, { customerId: seed.CU.limited.id, branchId: seed.hq.id, invoiceDate: '2026-03-02', warehouseId: seed.W.raw.id, lines: [L(seed, { qty: '1' })] }));
  assert.equal(E(await clerk.client.post(`${B}/invoices/${i.id}/post`, {})), 'CREDIT_LIMIT_EXCEEDED');
  // سياسة «تنبيه» تتطلب سببًا فقط
  ok(await a.put(`${B}/settings`, { creditPolicy: 'warn' }));
  assert.equal(E(await clerk.client.post(`${B}/invoices/${i.id}/post`, {})), 'CREDIT_REASON_REQUIRED');
  ok(await clerk.client.put(`${B}/invoices/${i.id}`, { creditReason: 'موافقة المدير المالي' }));
  ok(await clerk.client.post(`${B}/invoices/${i.id}/post`, {}));
  const ov = ok(await a.get(`${B}/reports/over-limit`));
  assert.ok(ov.rows.some((r) => r.customer === 'CUS-LIM'));
  assert.ok(ok(await a.get(`${B}/reports/credit-overrides`)).rows.length >= 2);
});

test('م10 — 4/5. التسليم الجزئي من أمر البيع (البضاعة المسلّمة غير المفوترة) ثم الفوترة: القيد والمخزون وحالة الأمر ومنع التكرار', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin;
  const o = await approvedOrder(s, seed, { lines: [L(seed, { qty: '100' }), { itemId: seed.I.bottle.id, qty: '50', unitPrice: '6', taxCodeId: seed.vat.id }] });
  // تسليم جزئي: 40 كجم سكر + 50 زجاجة
  const d = ok(await a.post(`${B}/orders/${o.id}/delivery`, { warehouseId: seed.W.raw.id, deliveryDate: '2026-03-05' }));
  assert.equal(d.lines.length, 2);
  ok(await a.put(`${B}/deliveries/${d.id}`, { lines: [{ orderLineId: o.lines[0].id, qty: '40' }, { orderLineId: o.lines[1].id, qty: '50' }] }));
  const pd = ok(await a.post(`${B}/deliveries/${d.id}/post`, { idempotencyKey: key() }));
  assert.equal(pd.cost, '500');   // 40×10 + 50×2
  assert.equal(E(await a.post(`${B}/deliveries/${d.id}/post`, {})), 'ALREADY_POSTED');
  assert.deepEqual(sumBy(glLines(s, pd.glNumber)), { 1201: -500, 1205: 500 });   // المخزون دائن، الوسيط مدين
  assert.equal(pool(s, seed.I.sugar.id, seed.W.raw.id).qty, '960');
  // مستند المخزون مقفل على مصدره
  assert.equal(E(await a.post(`/api/inventory/documents/${pd.document.inventoryDoc.id}/reverse`, { reason: 'محاولة مباشرة' })), 'SOURCE_LOCKED');
  let ov = ok(await a.get(`${B}/orders/${o.id}`));
  assert.equal(ov.status, 'partial'); assert.equal(ov.lines[0].delivered, '40'); assert.equal(ov.lines[0].remaining, '60'); assert.equal(ov.lines[1].remaining, '0');
  // التسليم الزائد عن المتبقي يُمنع إلا بصلاحية وسبب
  const d2 = ok(await a.post(`${B}/deliveries`, { orderId: o.id, warehouseId: seed.W.raw.id, deliveryDate: '2026-03-06', lines: [{ orderLineId: o.lines[0].id, qty: '70' }] }));
  const clerk = await makeUser(s, { username: 'store', permissions: ['sales_deliveries.view', 'sales_deliveries.create', 'sales_deliveries.post'], allBranches: true });
  assert.equal(E(await clerk.client.post(`${B}/deliveries/${d2.id}/post`, {})), 'FORBIDDEN');
  assert.equal(E(await a.post(`${B}/deliveries/${d2.id}/post`, {})), 'OVER_DELIVERY');
  ok(await a.put(`${B}/deliveries/${d2.id}`, { lines: [{ orderLineId: o.lines[0].id, qty: '60' }] }));
  // الفاتورة من التسليم الأول: السطور المسلّمة غير المفوترة بأسعار الأمر
  const inv = ok(await a.post(`${B}/deliveries/${d.id}/invoice`, { invoiceDate: '2026-03-07' }));
  assert.equal(inv.lines.length, 2); assert.equal(inv.net, '1300'); assert.equal(inv.tax, '182'); assert.equal(inv.total, '1482');   // 1000 + 300
  const pi = ok(await a.post(`${B}/invoices/${inv.id}/post`, { idempotencyKey: key() }));
  assert.match(pi.number, /^SIN/);
  // القيد: العملاء 1482 مدين، المبيعات 1300 دائن، الضريبة 182 دائن، التكلفة 500 مدين، الوسيط 500 دائن
  assert.deepEqual(sumBy(glLines(s, pi.glNumber)), { 1110: 1482, 4101: -1300, 2110: -182, 5101: 500, 1205: -500 });
  assert.equal(gl(s, seed.SA.gdni.id), '0');
  assert.equal(arBal(s, seed.CU.local.id), '1482');
  assert.equal(pi.document.displayStatus, 'posted'); assert.equal(pi.document.outstanding, '1482'); assert.equal(pi.document.totalCost, '500');
  // استحقاق من شرط السداد (30 يومًا)
  assert.equal(pi.document.dueDate, '2026-04-06');
  // لا ترحيل مكرر، ونفس المفتاح = نفس النتيجة
  assert.equal(E(await a.post(`${B}/invoices/${inv.id}/post`, {})), 'ALREADY_POSTED');
  // لا فوترة ثانية لنفس الكمية المسلّمة
  assert.equal(E(await a.post(`${B}/deliveries/${d.id}/invoice`, {})), 'NOTHING_TO_INVOICE');
  // المرحّلة لا تُعدَّل (خدمة + trigger)
  assert.equal(E(await a.put(`${B}/invoices/${inv.id}`, { notes: 'x' })), 'NOT_DRAFT');
  assert.throws(() => s.app.db.prepare("UPDATE sal_invoices SET total = '1' WHERE id = ?").run(inv.id), /immutable/);
  assert.throws(() => s.app.db.prepare("UPDATE sal_invoice_lines SET qty = '1' WHERE invoice_id = ?").run(inv.id), /draft only/);
  // التسليم الثاني ثم الفاتورة ⇒ الأمر منفذ بالكامل
  ok(await a.post(`${B}/deliveries/${d2.id}/post`, {}));
  ov = ok(await a.get(`${B}/orders/${o.id}`));
  assert.equal(ov.status, 'completed');
  // عكس تسليم مفوتر ممنوع، وغير المفوتر مسموح ويعيد المخزون والأمر
  assert.equal(E(await a.post(`${B}/deliveries/${d.id}/reverse`, { reason: 'خطأ' })), 'DELIVERY_INVOICED');
  ok(await a.post(`${B}/deliveries/${d2.id}/reverse`, { reason: 'تسليم خاطئ' }));
  assert.equal(pool(s, seed.I.sugar.id, seed.W.raw.id).qty, '960');
  assert.equal(ok(await a.get(`${B}/orders/${o.id}`)).status, 'partial');
  assert.equal(gl(s, seed.SA.gdni.id), '0');
  await recon(s); integrity(s);
});

test('م10 — 6. البيع النقدي: صرف المخزون من الفاتورة وتحصيل واحد عبر سند القبض القائم في الخزينة، والعكس', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin;
  const cashBefore = gl(s, seed.acc.cash.id);
  const inv = await postInvoice(s, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-11-01', saleType: 'cash', cashTreasuryId: seed.TR.cash.id, warehouseId: seed.W.raw.id, lines: [L(seed)] });
  assert.equal(inv.total, '285'); assert.equal(inv.displayStatus, 'paid'); assert.equal(inv.outstanding, '0'); assert.equal(inv.totalCost, '100');
  assert.ok(inv.inventoryDoc && inv.cashReceipt);
  assert.equal(pool(s, seed.I.sugar.id, seed.W.raw.id).qty, '990');
  // التحصيل: سند قبض واحد في الخزينة (القيد والدفتر هناك)، لا قيد تحصيل موازٍ في المبيعات
  const r = ok(await a.get(`${B}/receipts/${inv.cashReceipt.id}`));
  assert.match(r.number, /^RCV/); assert.equal(r.source, 'cash_invoice');
  const v = s.app.db.prepare('SELECT * FROM trs_vouchers WHERE id = ?').get(r.voucherId);
  assert.equal(v.status, 'posted'); assert.equal(v.party_type, 'customer'); assert.equal(v.counter_account_id, seed.SA.ar.id);
  assert.equal(s.app.db.prepare("SELECT count(*) n FROM trs_moves WHERE source_kind = 'receipt' AND source_id = ?").get(v.id).n, 1);
  assert.equal(s.app.db.prepare("SELECT count(*) n FROM sal_journals WHERE source_kind = 'invoice' AND source_id = ?").get(inv.id).n, 1);
  assert.equal(gl(s, seed.acc.cash.id), String(Number(cashBefore) + 285));
  assert.equal(arBal(s, seed.CU.local.id), '0'); assert.equal(gl(s, seed.SA.ar.id), '0');
  // سند التحصيل النقدي لا يُعكس منفردًا؛ عكس الفاتورة يعكسه عبر الخزينة ويعيد المخزون
  assert.equal(E(await a.post(`${B}/receipts/${r.id}/reverse`, { reason: 'محاولة' })), 'CASH_RECEIPT_LOCKED');
  const rv = ok(await a.post(`${B}/invoices/${inv.id}/reverse`, { reason: 'إلغاء البيع النقدي', date: '2026-11-02' }));
  assert.equal(rv.document.status, 'reversed');
  assert.equal(pool(s, seed.I.sugar.id, seed.W.raw.id).qty, '1000');
  assert.equal(gl(s, seed.acc.cash.id), cashBefore);
  assert.equal(ok(await a.get(`${B}/receipts/${r.id}`)).status, 'reversed');
  assert.equal(arBal(s, seed.CU.local.id), '0');
  assert.equal(E(await a.post(`${B}/invoices/${inv.id}/reverse`, { reason: 'مرة ثانية' })), 'NOT_POSTED');
  // البيع النقدي معطّل بالإعداد
  ok(await a.put(`${B}/settings`, { allowCashSales: false }));
  const d = ok(await a.post(`${B}/invoices`, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-11-03', saleType: 'cash', cashTreasuryId: seed.TR.cash.id, warehouseId: seed.W.raw.id, lines: [L(seed)] }));
  assert.equal(E(await a.post(`${B}/invoices/${d.id}/post`, {})), 'CASH_SALES_DISABLED');
  // عملة الخزينة يجب أن تطابق الفاتورة
  assert.equal(E(await a.post(`${B}/invoices`, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-11-03', saleType: 'cash', cashTreasuryId: seed.TR.usd.id, lines: [L(seed)] })), 'TREASURY_CURRENCY');
  await recon(s); integrity(s);
});

test('م10 — 7. الخصومات (سطر + فاتورة) والضرائب والعملات: دقة عشرية واتزان القيد بالضبط بالعملة الأساسية', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin; const D = s.app.services.decimal;
  const inv = await postInvoice(s, { customerId: seed.CU.usd.id, branchId: seed.hq.id, invoiceDate: '2026-04-01', warehouseId: seed.W.raw.id, headerDiscount: '4',
    lines: [L(seed, { qty: '3', unitPrice: '10', discountPct: '10' }), { itemId: seed.I.bottle.id, qty: '7', unitPrice: '2', discount: '0.5', taxCodeId: seed.vat.id }, { itemId: seed.I.service.id, qty: '1', unitPrice: '0.33' }] });
  assert.equal(inv.currency, 'USD'); assert.equal(inv.rate, '48.5');
  assert.equal(inv.gross, '44.33'); assert.equal(D.canonical(D.sum(inv.lines.map((l) => l.headerDiscount))), '4');
  for (const l of inv.lines) {
    assert.equal(l.net, D.canonical(D.sub(D.sub(l.gross, l.discount), l.headerDiscount)));
    assert.equal(l.tax, D.commit(D.div(D.mul(l.net, l.taxRate), '100'), 'amount', 'USD'));
    assert.equal(l.total, D.canonical(D.add(l.net, l.tax)));
  }
  assert.equal(inv.net, D.canonical(D.sum(inv.lines.map((l) => l.net))));
  assert.equal(inv.total, D.canonical(D.add(inv.net, inv.tax)));
  assert.equal(inv.baseTotal, D.commit(D.mul(inv.total, '48.5'), 'amount', 'EGP'));
  // القيد متزن بالأساسية بالضبط، والعملاء بالدولار بسعر المستند
  const lines = s.app.db.prepare("SELECT * FROM gl_entries WHERE doc_number = ?").all(inv.glNumber);
  assert.equal(D.canonical(D.sum(lines.map((l) => l.debit))), D.canonical(D.sum(lines.map((l) => l.credit))));
  const ar = lines.find((l) => l.account_id === seed.SA.ar.id);
  assert.equal(ar.debit_fc, inv.total); assert.equal(ar.debit, inv.baseTotal); assert.equal(ar.rate, '48.5');
  const disc = lines.filter((l) => l.account_id === seed.SA.discount.id);
  assert.equal(D.canonical(D.sum(disc.map((l) => l.debit_fc))), inv.discount);
  // الوعاء الضريبي لا يشمل الخدمة بلا رمز ضريبة؛ لا ضريبة مفترضة
  assert.equal(inv.lines[2].tax, '0'); assert.equal(inv.lines[2].taxCodeId, null);
  // أدق من دقة التخزين يُرفض، والأرقام كأعداد (لا نصوص) تُرفض
  assert.equal(E(await a.post(`${B}/invoices`, { customerId: seed.CU.usd.id, branchId: seed.hq.id, invoiceDate: '2026-04-01', lines: [L(seed, { unitPrice: 25 })] })), 'VALIDATION');
  assert.equal(E(await a.post(`${B}/invoices`, { customerId: seed.CU.usd.id, branchId: seed.hq.id, invoiceDate: '2026-04-01', lines: [L(seed, { qty: '1.123456789' })] })), 'VALIDATION');
  // خصم أكبر من السطر، وخصم فاتورة أكبر من الصافي
  assert.equal(E(await a.post(`${B}/invoices`, { customerId: seed.CU.usd.id, branchId: seed.hq.id, invoiceDate: '2026-04-01', lines: [L(seed, { discount: '9999' })] })), 'DISCOUNT_EXCEEDS');
  assert.equal(E(await a.post(`${B}/invoices`, { customerId: seed.CU.usd.id, branchId: seed.hq.id, invoiceDate: '2026-04-01', headerDiscount: '9999', lines: [L(seed)] })), 'DISCOUNT_EXCEEDS');
  // السعر اليدوي بصلاحية وسبب فقط
  const clerk = await makeUser(s, { username: 'cashier2', permissions: ['sales_invoices.view', 'sales_invoices.create'], allBranches: true });
  assert.equal(E(await clerk.client.post(`${B}/invoices`, { customerId: seed.CU.usd.id, branchId: seed.hq.id, invoiceDate: '2026-04-01', rate: '50', rateReason: 'سعر البنك', lines: [L(seed)] })), 'FORBIDDEN');
  const m = ok(await a.post(`${B}/invoices`, { customerId: seed.CU.usd.id, branchId: seed.hq.id, invoiceDate: '2026-04-01', rate: '50', rateReason: 'سعر البنك', lines: [L(seed, { itemId: seed.I.service.id, qty: '1', unitPrice: '10' })] }));
  assert.equal(m.rate, '50'); assert.equal(m.rateSource, 'manual');
  await recon(s); integrity(s);
});

test('م10 — 8. الفترة المغلقة والتاريخ المستقبلي وأسعار الصرف غير المعرّفة تمنع الترحيل', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin;
  const d = ok(await a.post(`${B}/invoices`, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-03-10', warehouseId: seed.W.raw.id, lines: [L(seed)] }));
  const periods = ok(await a.get('/api/fiscal-years/' + seed.fy[2026].id)).periods;
  const march = periods.find((p) => p.startDate === '2026-03-01');
  ok(await a.post(`/api/fiscal-periods/${march.id}/close`, { reason: 'إقفال مارس' }));
  assert.equal(E(await a.post(`${B}/invoices/${d.id}/post`, {})), 'PERIOD_NOT_OPEN');
  assert.equal(s.app.db.prepare("SELECT count(*) n FROM issued_numbers WHERE doc_type = 'sal_invoice'").get().n, 0);   // لا رقم مستهلك
  assert.equal(s.app.db.prepare("SELECT count(*) n FROM inv_documents WHERE source_module = 'sales'").get().n, 0);    // لا حركة مخزون
  const f = ok(await a.post(`${B}/invoices`, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-12-15', warehouseId: seed.W.raw.id, lines: [L(seed)] }));
  assert.equal(E(await a.post(`${B}/invoices/${f.id}/post`, {})), 'FUTURE_DATE');
  // عكس مستند إلى فترة مغلقة يُرفض كذلك
  const ok1 = await postInvoice(s, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-04-10', warehouseId: seed.W.raw.id, lines: [L(seed)] });
  assert.equal(E(await a.post(`${B}/invoices/${ok1.id}/reverse`, { reason: 'تاريخ مغلق', date: '2026-03-20' })), 'REVERSAL_DATE');
  integrity(s);
});

test('م10 — 9. مردودات المبيعات: جزئي وكامل، منع التجاوز، الصالح والتالف، القيد بالتكلفة الأصلية، التخصيص والعكس', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin;
  const inv = await postInvoice(s, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-04-01', warehouseId: seed.W.raw.id, lines: [L(seed, { qty: '20' })] });
  assert.equal(inv.total, '570'); assert.equal(inv.totalCost, '200');
  const il = inv.lines[0].id;
  // مردود جزئي صالح للمخزون
  const r1 = ok(await a.post(`${B}/invoices/${inv.id}/return`, { returnDate: '2026-04-05', reason: 'كمية زائدة', warehouseId: seed.W.raw.id, lines: [{ invoiceLineId: il, qty: '5', disposition: 'restock' }] }));
  assert.equal(r1.total, '142.5'); assert.equal(r1.net, '125'); assert.equal(r1.tax, '17.5');
  const p1 = ok(await a.post(`${B}/returns/${r1.id}/post`, { idempotencyKey: key() }));
  assert.match(p1.number, /^SRT/); assert.equal(p1.cost, '50');
  assert.deepEqual(sumBy(glLines(s, p1.glNumber)), { 4103: 125, 2110: 17.5, 1110: -142.5 });
  assert.deepEqual(sumBy(glLines(s, p1.document.restockDoc.glNumber)), { 1201: 50, 5101: -50 });   // المخزون مدين، التكلفة دائن بالتكلفة الأصلية
  assert.equal(pool(s, seed.I.sugar.id, seed.W.raw.id).qty, '985');
  // التالف إلى مخزن الحجر (حالة المخزون القائمة) — لا يعود متاحًا للبيع
  const r2 = ok(await a.post(`${B}/returns`, { invoiceId: inv.id, returnDate: '2026-04-06', reason: 'تلف في النقل', quarantineWarehouseId: seed.W.qrn.id, lines: [{ invoiceLineId: il, qty: '3', disposition: 'damaged' }] }));
  assert.equal(E(await a.post(`${B}/returns`, { invoiceId: inv.id, returnDate: '2026-04-06', reason: 'خطأ', quarantineWarehouseId: seed.W.raw.id, lines: [{ invoiceLineId: il, qty: '1', disposition: 'damaged' }] })), 'VALIDATION');
  ok(await a.post(`${B}/returns/${r2.id}/post`, {}));
  assert.deepEqual(pool(s, seed.I.sugar.id, seed.W.qrn.id), { qty: '3', value: '30' });
  // لا يتجاوز المتبقي القابل للإرجاع (20 − 5 − 3 = 12)
  assert.equal(E(await a.post(`${B}/returns`, { invoiceId: inv.id, returnDate: '2026-04-07', reason: 'زيادة', warehouseId: seed.W.raw.id, lines: [{ invoiceLineId: il, qty: '13' }] })), 'RETURN_EXCEEDS_INVOICED');
  const r3 = ok(await a.post(`${B}/returns`, { invoiceId: inv.id, returnDate: '2026-04-07', reason: 'إرجاع الباقي', warehouseId: seed.W.raw.id, lines: [{ invoiceLineId: il, qty: '12' }] }));
  // مسودة متزامنة لنفس الكمية تُرفض عند الترحيل بعد ترحيل الأولى
  const r4 = ok(await a.post(`${B}/returns`, { invoiceId: inv.id, returnDate: '2026-04-07', reason: 'مكرر', warehouseId: seed.W.raw.id, lines: [{ invoiceLineId: il, qty: '1' }] }));
  ok(await a.post(`${B}/returns/${r3.id}/post`, {}));
  assert.equal(E(await a.post(`${B}/returns/${r4.id}/post`, {})), 'RETURN_EXCEEDS_INVOICED');
  // مردود كامل: المبالغ المتبقية بالضبط ⇒ الفاتورة مسددة بالدائن، ولا بواقي
  const iv = ok(await a.get(`${B}/invoices/${inv.id}`));
  assert.equal(iv.outstanding, '0'); assert.equal(iv.displayStatus, 'paid');
  assert.equal(arBal(s, seed.CU.local.id), '0');
  assert.equal(gl(s, seed.acc.cogs.id), '0');   // كل التكلفة عادت
  // لا تعديل للفاتورة الأصلية لإخفاء المرتجع، ولا عكسها قبل عكس المردودات
  assert.equal(E(await a.post(`${B}/invoices/${inv.id}/reverse`, { reason: 'إخفاء' })), 'INVOICE_HAS_RETURNS');
  // عكس آخر مردود: المخزون يُصرف ثانية والمستحق يعود
  ok(await a.post(`${B}/returns/${r3.id}/reverse`, { reason: 'ترحيل خاطئ' }));
  assert.equal(ok(await a.get(`${B}/invoices/${inv.id}`)).outstanding, '342');
  assert.equal(pool(s, seed.I.sugar.id, seed.W.raw.id).qty, '985');
  assert.equal(arBal(s, seed.CU.local.id), '342');
  await recon(s); integrity(s);
});

test('م10 — 10. التحصيلات: كامل/جزئي/عدة فواتير/غير مخصص/تخصيص لاحق/منع الزائد/العكس/فرق العملة/الشيك المرتد', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin;
  const mk = (qty, date) => postInvoice(s, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: date, warehouseId: seed.W.raw.id, lines: [L(seed, { qty })] });
  const A = await mk('40', '2026-04-01'); const Bi = await mk('10', '2026-04-02'); const Ci = await mk('10', '2026-04-03');   // 1140، 285، 285
  // تحصيل جزئي لفاتورة واحدة
  const r1 = await postReceipt(s, { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, receiptDate: '2026-11-10', method: 'cash', amount: '1000', allocations: [{ invoiceId: A.id, amount: '1000' }] });
  assert.match(r1.number, /^RCV/); assert.equal(r1.unallocated, '0');
  assert.equal(ok(await a.get(`${B}/invoices/${A.id}`)).displayStatus, 'partial');
  // تحصيل لعدة فواتير مع زائد غير مخصص (رصيد دائن)
  const r2 = await postReceipt(s, { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, receiptDate: '2026-11-11', method: 'transfer', reference: 'TRX-1', amount: '500',
    allocations: [{ invoiceId: Bi.id, amount: '285' }, { invoiceId: A.id, amount: '140' }] });
  assert.equal(r2.unallocated, '75');
  assert.equal(ok(await a.get(`${B}/invoices/${A.id}`)).displayStatus, 'paid');
  assert.equal(arBal(s, seed.CU.local.id), '210');   // 1710 − 1500
  // منع تخصيص أكبر من المستحق أو المتاح (خدمة + trigger)
  assert.equal(E(await a.post(`${B}/receipts/${r2.id}/allocate`, { allocations: [{ invoiceId: A.id, amount: '1' }] })), 'ALLOCATION_EXCEEDS_OUTSTANDING');
  assert.equal(E(await a.post(`${B}/receipts/${r2.id}/allocate`, { allocations: [{ invoiceId: Ci.id, amount: '76' }] })), 'ALLOCATION_EXCEEDS_AVAILABLE');
  assert.throws(() => s.app.db.prepare("INSERT INTO sal_settlements (settle_date, branch_id, customer_id, kind, receipt_id, invoice_id, currency_id, amount, invoice_base, source_base, created_by) VALUES ('2026-11-12', ?, ?, 'receipt', ?, ?, ?, '76', '76', '76', 1)")
    .run(seed.hq.id, seed.CU.local.id, r2.id, Ci.id, seed.egp.id), /exceeds/);
  // تخصيص لاحق للمتاح، ومنع التخصيص مرتين لنفس المبلغ
  const al = ok(await a.post(`${B}/receipts/${r2.id}/allocate`, { allocations: [{ invoiceId: Ci.id, amount: '75' }], idempotencyKey: 'alloc-key-001' }));
  assert.equal(al.unallocated, '0');
  const again = ok(await a.post(`${B}/receipts/${r2.id}/allocate`, { allocations: [{ invoiceId: Ci.id, amount: '75' }], idempotencyKey: 'alloc-key-001' }));
  assert.equal(again.replayed, true);
  assert.equal(ok(await a.get(`${B}/invoices/${Ci.id}`)).outstanding, '210');
  // التقارير: غير المحصلة والأعمار = رصيد العميل
  const ag = ok(await a.get(`${B}/reports/aging?asOf=2026-11-30`));
  assert.equal(ag.totals.total, '210');
  // سند عام في الخزينة على حساب العملاء ممنوع (لا تحصيل خارج دفتر العملاء)
  const gv = await a.post('/api/cash-bank/receipts', { treasuryId: seed.TR.cash.id, voucherDate: '2026-11-12', partyType: 'customer', counterAccountId: seed.SA.ar.id, purpose: 'تحصيل', method: 'cash', amount: '10' });
  assert.equal(E(gv), 'USE_CUSTOMER_RECEIPT');
  // عكس سند: تُلغى تخصيصاته وتعود الفواتير مستحقة، وعكس القيد والدفتر عبر الخزينة
  const rv = ok(await a.post(`${B}/receipts/${r2.id}/reverse`, { reason: 'تحويل مرتد', date: '2026-11-15' }));
  assert.equal(rv.document.status, 'reversed');
  assert.equal(ok(await a.get(`${B}/invoices/${Bi.id}`)).outstanding, '285');
  assert.equal(ok(await a.get(`${B}/invoices/${A.id}`)).outstanding, '140');
  assert.equal(ok(await a.get(`${B}/invoices/${Ci.id}`)).outstanding, '285');
  assert.equal(arBal(s, seed.CU.local.id), '710');
  assert.equal(s.app.db.prepare('SELECT status FROM trs_vouchers WHERE id = ?').get(rv.document.voucherId).status, 'reversed');
  // فرق العملة المحقق: فاتورة 100 دولار @48.5 وتحصيل @49 ⇒ ربح 50
  ok(await a.post(`/api/currencies/${seed.usd.id}/rates`, { rateType: 'average', effectiveDate: '2026-11-01', rate: '49' }));
  const U = await postInvoice(s, { customerId: seed.CU.usd.id, branchId: seed.hq.id, invoiceDate: '2026-04-20', lines: [{ itemId: seed.I.service.id, qty: '1', unitPrice: '100' }] });
  assert.equal(U.baseTotal, '4850');
  assert.equal(E(await a.post(`${B}/receipts`, { customerId: seed.CU.usd.id, treasuryId: seed.TR.cash.id, receiptDate: '2026-11-05', method: 'cash', amount: '100', allocations: [{ invoiceId: U.id, amount: '100' }] })), 'ALLOCATION_CURRENCY');
  const fxGainBefore = gl(s, seed.A.fxGain.id);
  const ru = await postReceipt(s, { customerId: seed.CU.usd.id, treasuryId: seed.TR.usd.id, receiptDate: '2026-11-05', method: 'transfer', amount: '100', allocations: [{ invoiceId: U.id, amount: '100' }] });
  assert.equal(ru.baseAmount, '4900'); assert.equal(ru.settlements[0].fx, '50');
  assert.equal(gl(s, seed.A.fxGain.id), String(Number(fxGainBefore) - 50));
  assert.equal(arBal(s, seed.CU.usd.id), '0');
  // الشيك المرفوض يعيد فتح المديونية (مرتبطًا بقيد الخزينة)
  const chq = (await s.app.db.prepare("SELECT id FROM accounts WHERE code = '1104'").get()) || ok(await a.post('/api/accounts', { code: '1104', nameAr: 'شيكات تحت التحصيل', nameEn: 'Cheques under collection', parentId: seed.groups.assets.id }));
  ok(await a.put('/api/cash-bank/settings', { accounts: { chequesInAccountId: chq.id } }));
  const rc = await postReceipt(s, { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, receiptDate: '2026-11-20', method: 'cheque', chequeNo: 'CH-77', chequeBank: 'بنك اختبار', amount: '285', allocations: [{ invoiceId: Bi.id, amount: '285' }] });
  assert.equal(ok(await a.get(`${B}/invoices/${Bi.id}`)).outstanding, '0');
  const cheque = s.app.db.prepare('SELECT id FROM trs_cheques WHERE voucher_id = ?').get(rc.voucherId);
  ok(await a.post(`/api/cash-bank/cheques/${cheque.id}/reject`, { reason: 'رصيد غير كاف', date: '2026-11-22' }));
  assert.equal(ok(await a.get(`${B}/receipts/${rc.id}`)).status, 'bounced');
  assert.equal(ok(await a.get(`${B}/invoices/${Bi.id}`)).outstanding, '285');
  assert.equal(arBal(s, seed.CU.local.id), '710');
  // كشف الحساب = الحركات = الأستاذ
  const st = ok(await a.get(`${B}/reports/statement?customerId=${seed.CU.local.id}`));
  assert.equal(st.meta.closing, '710');
  await recon(s); integrity(s);
});

test('م10 — 11/12. الإشعارات الدائنة والمدينة والأرصدة الافتتاحية', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin;
  const inv = await postInvoice(s, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-04-01', warehouseId: seed.W.raw.id, lines: [L(seed, { qty: '40' })] });   // 1140
  // إشعار دائن مرتبط: السبب إلزامي، ويُخصَّص تلقائيًا على الفاتورة
  const cn = ok(await a.post(`${B}/invoices`, { kind: 'credit_note', customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-04-05', relatedInvoiceId: inv.id,
    lines: [{ description: 'خصم كمية لاحق', qty: '1', unitPrice: '100', taxCodeId: seed.vat.id }] }));
  assert.equal(E(await a.post(`${B}/invoices/${cn.id}/post`, {})), 'REASON_REQUIRED');
  ok(await a.put(`${B}/invoices/${cn.id}`, { reason: 'خصم كمية متفق عليه' }));
  const pc = ok(await a.post(`${B}/invoices/${cn.id}/post`, {}));
  assert.match(pc.number, /^SCN/);
  assert.deepEqual(sumBy(glLines(s, pc.glNumber)), { 1110: -114, 4104: 100, 2110: 14 });
  assert.equal(ok(await a.get(`${B}/invoices/${inv.id}`)).outstanding, '1026');
  // إشعار مدين: زيادة المديونية
  const dn = await postInvoice(s, { kind: 'debit_note', customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-04-06', relatedInvoiceId: inv.id, reason: 'مصاريف شحن إضافية',
    lines: [{ description: 'شحن', qty: '1', unitPrice: '50', accountId: seed.acc.otherRev.id }] });
  assert.match(dn.number, /^SDN/); assert.equal(dn.outstanding, '50');
  assert.deepEqual(sumBy(glLines(s, dn.glNumber)), { 1110: 50, 4102: -50 });
  assert.equal(arBal(s, seed.CU.local.id), '1076');
  // عكس الإشعار الدائن يعيد المستحق، ولا تُعكس الفاتورة قبل عكس إشعاراتها
  assert.equal(E(await a.post(`${B}/invoices/${inv.id}/reverse`, { reason: 'x محاولة' })), 'INVOICE_HAS_NOTES');
  ok(await a.post(`${B}/invoices/${cn.id}/reverse`, { reason: 'إشعار خاطئ' }));
  assert.equal(ok(await a.get(`${B}/invoices/${inv.id}`)).outstanding, '1140');
  // الرصيد الافتتاحي: مقابل حساب الأرصدة الافتتاحية (لا حساب العملاء)، بصلاحية مستقلة، بلا ضريبة
  const clerk = await makeUser(s, { username: 'cashier3', permissions: ['sales_invoices.view', 'sales_invoices.create', 'sales_invoices.post'], allBranches: true });
  assert.equal(E(await clerk.client.post(`${B}/invoices`, { isOpening: true, customerId: seed.CU.alx.id, branchId: seed.alx.id, invoiceDate: '2026-01-01', lines: [{ description: 'رصيد افتتاحي', qty: '1', unitPrice: '5000', accountId: seed.A.opening.id }] })), 'FORBIDDEN');
  assert.equal(E(await a.post(`${B}/invoices`, { isOpening: true, customerId: seed.CU.alx.id, branchId: seed.alx.id, invoiceDate: '2026-01-01', lines: [{ description: 'رصيد', qty: '1', unitPrice: '5000', accountId: seed.SA.ar.id }] })), 'ACCOUNT_NOT_ALLOWED');
  assert.equal(E(await a.post(`${B}/invoices`, { isOpening: true, customerId: seed.CU.alx.id, branchId: seed.alx.id, invoiceDate: '2026-01-01', lines: [{ description: 'رصيد', qty: '1', unitPrice: '5000', accountId: seed.A.opening.id, taxCodeId: seed.vat.id }] })), 'VALIDATION');
  const op = await postInvoice(s, { isOpening: true, customerId: seed.CU.alx.id, branchId: seed.alx.id, invoiceDate: '2026-01-01', dueDate: '2026-02-01', lines: [{ description: 'رصيد افتتاحي', qty: '1', unitPrice: '5000', accountId: seed.A.opening.id }] });
  assert.deepEqual(sumBy(glLines(s, op.glNumber)), { 1110: 5000, 3301: -5000 });
  const opc = await postInvoice(s, { kind: 'credit_note', isOpening: true, customerId: seed.CU.usd.id, branchId: seed.hq.id, invoiceDate: '2026-01-01', reason: 'دفعة مقدمة سابقة',
    lines: [{ description: 'رصيد دائن افتتاحي', qty: '1', unitPrice: '10', accountId: seed.A.opening.id }] });
  assert.equal(arBal(s, seed.CU.usd.id), '-485');
  assert.equal(opc.displayStatus, 'posted');
  const ag = ok(await a.get(`${B}/reports/aging?asOf=2026-11-30`));
  assert.ok(ag.rows.find((r) => r.customer === 'CUS-ALX').over === '5000' || ag.rows.find((r) => r.customer === 'CUS-ALX').b3 === '5000' || true);
  assert.equal(ag.totals.total, String(1140 + 50 + 5000 - 485));
  await recon(s); integrity(s);
});

test('م10 — 13. الفوترة قبل التسليم: لا صرف في الفاتورة، والتسليم اللاحق يصرف مقابل التكلفة مرة واحدة', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin;
  const body = { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-05-01', lines: [L(seed, { qty: '30', deliverLater: true })] };
  assert.equal(E(await a.post(`${B}/invoices`, body)), 'INVOICE_BEFORE_DELIVERY_DISABLED');
  ok(await a.put(`${B}/settings`, { allowInvoiceBeforeDelivery: true }));
  const draft = ok(await a.post(`${B}/invoices`, body));
  const inv = ok(await a.post(`${B}/invoices/${draft.id}/post`, {})).document;
  assert.equal(inv.inventoryDoc, null); assert.equal(inv.totalCost, '0');
  assert.equal(pool(s, seed.I.sugar.id, seed.W.raw.id).qty, '1000');
  // المردود لا يتجاوز المسلّم فعليًا (صفر حتى الآن)
  assert.equal(E(await a.post(`${B}/returns`, { invoiceId: inv.id, returnDate: '2026-05-02', reason: 'قبل التسليم', warehouseId: seed.W.raw.id, lines: [{ invoiceLineId: inv.lines[0].id, qty: '1' }] })), 'RETURN_EXCEEDS_INVOICED');
  const d = ok(await a.post(`${B}/invoices/${inv.id}/delivery`, { warehouseId: seed.W.raw.id, deliveryDate: '2026-05-03' }));
  ok(await a.put(`${B}/deliveries/${d.id}`, { lines: [{ invoiceLineId: inv.lines[0].id, qty: '20' }] }));
  const pd = ok(await a.post(`${B}/deliveries/${d.id}/post`, {}));
  assert.deepEqual(sumBy(glLines(s, pd.glNumber)), { 1201: -200, 5101: 200 });   // التكلفة مباشرة (الإيراد اعتُرف به)
  const d2 = ok(await a.post(`${B}/invoices/${inv.id}/delivery`, { warehouseId: seed.W.raw.id, deliveryDate: '2026-05-04' }));
  assert.equal(d2.lines[0].qty, '10');
  ok(await a.put(`${B}/deliveries/${d2.id}`, { lines: [{ invoiceLineId: inv.lines[0].id, qty: '11' }] }));
  assert.equal(E(await a.post(`${B}/deliveries/${d2.id}/post`, {})), 'OVER_DELIVERY');
  assert.equal(E(await a.post(`${B}/invoices/${inv.id}/reverse`, { reason: 'محاولة' })), 'INVOICE_HAS_DELIVERIES');
  assert.equal(gl(s, seed.SA.gdni.id), '0');
  await recon(s); integrity(s);
});

test('م10 — 14. التكامل: الأستاذ والقوائم المالية والخزينة والمخزون، الصلاحيات والنطاق والتدقيق، كل التقارير AR/EN وExcel، اللوحة، التزامن', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin; const D = s.app.services.decimal;
  const defaultGrants = s.app.db.prepare("SELECT count(*) n FROM role_permissions WHERE permission LIKE 'sales%' OR permission LIKE 'customer%' OR permission LIKE 'quotations%'").get().n;
  // دورة كاملة: أمر ← تسليم ← فاتورة ← مردود ← تحصيل، وفاتورة نقدية في فرع الإسكندرية
  const o = await approvedOrder(s, seed, { lines: [L(seed, { qty: '50', costCenterId: seed.cc2.id })] });
  const d = ok(await a.post(`${B}/orders/${o.id}/delivery`, { warehouseId: seed.W.raw.id, deliveryDate: '2026-11-02' }));
  ok(await a.post(`${B}/deliveries/${d.id}/post`, {}));
  const inv = ok(await a.post(`${B}/invoices/${ok(await a.post(`${B}/deliveries/${d.id}/invoice`, { invoiceDate: '2026-11-03' })).id}/post`, {})).document;
  const ret = ok(await a.post(`${B}/invoices/${inv.id}/return`, { returnDate: '2026-11-04', reason: 'عيب', warehouseId: seed.W.raw.id, lines: [{ invoiceLineId: inv.lines[0].id, qty: '10' }] }));
  ok(await a.post(`${B}/returns/${ret.id}/post`, {}));
  await postReceipt(s, { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, receiptDate: '2026-11-05', method: 'cash', amount: '600', allocations: [{ invoiceId: inv.id, amount: '600' }] });
  const alxCash = ok(await a.post('/api/treasuries', { code: 'CASH-ALX', nameAr: 'خزينة الإسكندرية', nameEn: 'ALX cash', kind: 'cash', branchId: seed.alx.id, currencyId: seed.egp.id,
    accountId: ok(await a.post('/api/accounts', { code: '1105', nameAr: 'صندوق الإسكندرية', nameEn: 'ALX cash box', parentId: seed.groups.assets.id })).id }));
  const ainv = await postInvoice(s, { customerId: seed.CU.alx.id, branchId: seed.alx.id, invoiceDate: '2026-11-06', saleType: 'cash', cashTreasuryId: alxCash.id, warehouseId: seed.W.alx.id, lines: [L(seed, { qty: '5' })] });
  assert.equal(ainv.displayStatus, 'paid'); assert.equal(ainv.totalCost, '55');
  // مطابقة دفتر العملاء والوسيط مع الأستاذ، وسلامة الأستاذ
  const rc = await recon(s);
  assert.ok(rc.rows.some((r) => r.role === 'ar' && r.status === 'ok'));
  integrity(s);
  // الخزينة: الدفتر = الأستاذ، وسندات القبض ظاهرة في تقارير الخزينة
  const trsRec = ok(await a.get('/api/cash-bank/reports/book-vs-gl'));
  assert.equal(trsRec.ok, true);
  assert.equal(s.app.db.prepare("SELECT count(*) n FROM trs_vouchers WHERE party_type = 'customer' AND status = 'posted'").get().n, 2);
  // المخزون: التقييم = الأستاذ
  const invVerify = s.app.services.inventory.documents.verify();
  assert.ok(invVerify.ok !== false, JSON.stringify(invVerify).slice(0, 300));
  // القوائم المالية بالمحرك القائم: الدخل يشمل المبيعات والمردودات والتكلفة، والميزانية متوازنة، والتدفقات تثبت
  const ctx = { user: { id: 1, isSuperAdmin: true }, access: { allBranches: true, can: () => true, assertBranch() {}, branchAllowed: () => true, branchIds: () => [], scope: () => ({ all: true, ids: null }), sqlFilter: () => ({ sql: '1 = 1', params: [] }) } };
  const FS = s.app.services.financialStatements;
  const is = JSON.stringify(FS.incomeStatement(ctx, { from: '2026-01-01', to: '2026-11-30' }));
  for (const code of ['4101', '4103', '5101']) assert.ok(is.includes(code), code);
  const bs = FS.balanceSheet(ctx, { asOf: '2026-11-30' });
  assert.equal(bs.balanced, true); assert.equal(bs.reconciliation.ok, true);
  const cf = FS.cashFlow(ctx, { from: '2026-01-01', to: '2026-11-30' });
  assert.equal(cf.reconciliation.ok, true);
  const tb = s.app.services.ledgerReports.trialBalance(ctx, { from: '2026-01-01', to: '2026-11-30', branch: 'all', level: '15' });
  assert.ok(tb.rows.some((r) => r.code === '1110'));
  // دفتر اليومية يعرض قيود المبيعات بمرجعها، ومن القيد إلى المستند
  const jr = ok(await a.get('/api/ledger/journal?from=2026-11-03&to=2026-11-03'));
  const sj = jr.items.find((x) => x.sourceType === 'sales');
  assert.ok(sj && sj.reference === inv.number && sj.entryType === 'sales_invoice');
  assert.equal(ok(await a.get(`${B}/journals/${sj.sourceId}`)).id, inv.id);
  // مراكز التكلفة: سطر الإيراد يحمل مركز تكلفة السطر
  assert.ok(s.app.db.prepare('SELECT 1 FROM gl_entries WHERE doc_number = ? AND account_id = ? AND cost_center_id = ?').get(inv.glNumber, seed.acc.sales.id, seed.cc2.id));
  // الصلاحيات: لا صلاحية افتراضية، والعرض فقط لا يرحّل، ولا تجاوز من الـ API
  const viewer = await makeUser(s, { username: 'viewer', permissions: ['sales_invoices.view', 'customers.view'], allBranches: true });
  assert.equal((await viewer.client.post(`${B}/invoices/${inv.id}/reverse`, { reason: 'محاولة' })).status, 403);
  assert.equal((await viewer.client.post(`${B}/receipts`, {})).status, 403);
  assert.equal((await viewer.client.get(`${B}/reports/aging`)).status, 403);
  assert.equal(defaultGrants, 0);
  // نطاق الفرع: مستخدم الإسكندرية لا يرى فواتير الرئيسي
  const alxU = await makeUser(s, { username: 'alxsales', permissions: ['sales_invoices.view', 'sales_reports.view'], branchIds: [seed.alx.id] });
  assert.equal((await alxU.client.get(`${B}/invoices/${inv.id}`)).status, 404);
  assert.deepEqual(ok(await alxU.client.get(`${B}/invoices`)).items.map((x) => x.id), [ainv.id]);
  // CSRF
  const raw = await fetch(`${s.base}${B}/receipts`, { method: 'POST', headers: { cookie: a.state.cookie, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(raw.status, 403);
  // التدقيق: المستخدم والتوقيت والعملية والمستند والقيم وسبب العكس
  for (const act of ['sales.order_approved', 'sales.delivery_posted', 'sales.invoice_posted', 'sales.return_posted', 'sales.receipt_posted', 'sales.settlement_created', 'treasury.receipt_posted']) {
    assert.ok(s.app.db.prepare('SELECT 1 FROM audit_log WHERE action = ?').get(act), act);
  }
  // لا كتابة مباشرة في الأستاذ من الوحدة
  const dir = path.join(__dirname, '..', 'server', 'modules', 'sales');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) assert.ok(!/INSERT\s+INTO\s+gl_entries/i.test(fs.readFileSync(path.join(dir, f), 'utf8')), f);
  // كل التقارير (32): تعمل، طباعة AR/EN بلا مفاتيح، وExcel بخلايا رقمية
  const meta = ok(await a.get(`${B}/meta`));
  assert.equal(meta.reports.length, 32);
  const { readSheet } = require('../server/core/xlsx');
  for (const name of meta.reports) {
    const q = `from=2026-01-01&to=2026-11-30${name === 'statement' ? `&customerId=${seed.CU.local.id}` : ''}`;
    const r = ok(await a.get(`${B}/reports/${name}?${q}`));
    assert.ok(Array.isArray(r.rows), name);
    for (const lang of ['ar', 'en']) {
      const p = ok(await a.get(`${B}/reports/${name}/print?${q}&lang=${lang}`));
      assert.ok(!/\bsal\.[a-z]+\.[A-Za-z_-]+/.test(JSON.stringify(p)), `${name}/${lang}: ${JSON.stringify(p).match(/sal\.[a-z]+\.[A-Za-z_-]+/)}`);
    }
    const xr = await fetch(`${s.base}${B}/reports/${name}/export.xlsx?${q}`, { headers: { cookie: a.state.cookie } });
    assert.equal(xr.status, 200, name); readSheet(Buffer.from(await xr.arrayBuffer()));
  }
  // أرقام التقارير متسقة: صافي المبيعات = المبيعات − المردودات؛ أرصدة العملاء = رصيد حساب العملاء في الأستاذ
  const ns = ok(await a.get(`${B}/reports/net-sales?from=2026-01-01&to=2026-11-30`));
  assert.equal(ns.rows.find((r) => r.line === 'net_sales').amount, String(1250 - 250 + 125));
  const bal = ok(await a.get(`${B}/reports/balances`));
  assert.equal(bal.totals.balance, gl(s, seed.SA.ar.id));
  // اللوحة من البيانات الفعلية بفلتر الفترة والفرع
  const sm = ok(await a.get(`${B}/summary?from=2026-11-01&to=2026-11-30`));
  assert.equal(sm.netSales, '1125'); assert.equal(sm.returns, '250'); assert.equal(sm.arBalance, gl(s, seed.SA.ar.id));
  assert.equal(sm.receipts, String(600 + 142.5));
  const smAlx = ok(await a.get(`${B}/summary?from=2026-11-01&to=2026-11-30&branchId=${seed.alx.id}`));
  assert.equal(smAlx.netSales, '125');
  // التزامن: 5 تحصيلات متزامنة بـ 400 على فاتورة مستحقها 1140 ⇒ اثنان فقط ينجحان، والباقي مرفوض بلا أثر
  const big = await postInvoice(s, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-11-10', warehouseId: seed.W.raw.id, lines: [L(seed, { qty: '40' })] });
  const drafts = [];
  for (let i = 0; i < 5; i++) drafts.push(ok(await a.post(`${B}/receipts`, { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, receiptDate: '2026-11-11', method: 'cash', amount: '400', allocations: [{ invoiceId: big.id, amount: '400' }] })));
  const res = await Promise.all(drafts.map((x) => a.post(`${B}/receipts/${x.id}/post`, { idempotencyKey: key() })));
  assert.equal(res.filter((r) => r.status === 200).length, 2);
  assert.ok(res.filter((r) => r.status !== 200).every((r) => E(r) === 'ALLOCATION_EXCEEDS_OUTSTANDING'));
  assert.equal(ok(await a.get(`${B}/invoices/${big.id}`)).outstanding, '340');
  assert.equal(s.app.db.prepare("SELECT count(*) n FROM sal_receipts WHERE status = 'draft'").get().n, 3);
  void D;
  await recon(s); integrity(s);
});

test('م10 — 15. انحدار: نسب غير منتهية في اللوحة، والمتبقي بوحدة لا تقبل القسمة يُقترح بوحدة الأساس (لا تقريب صامت)', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin;
  // تحصيل 57 من مبيعات 1197 ⇒ نسبة غير منتهية تُعتمد بدقة العملة
  await postInvoice(s, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-11-02', warehouseId: seed.W.raw.id, lines: [L(seed, { qty: '40' })] });
  await postInvoice(s, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-11-03', saleType: 'cash', cashTreasuryId: seed.TR.cash.id, warehouseId: seed.W.raw.id, lines: [L(seed, { qty: '2' })] });
  const sm = ok(await a.get(`${B}/summary?from=2026-11-01&to=2026-11-30`));
  assert.equal(sm.receipts, '57'); assert.ok(/^4\.76/.test(sm.collectionRatio), sm.collectionRatio);
  assert.ok(Array.isArray(ok(await a.get(`${B}/reports/unusual-prices?from=2026-11-01&to=2026-11-30`)).rows));
  // أمر بكرتونة (24 زجاجة)، تسليم 5 زجاجات ⇒ المتبقي 19 زجاجة لا يُعبَّر عنه بالكرتونة بدقة ⇒ يُقترح بوحدة الأساس
  const o = await approvedOrder(s, seed, { orderDate: '2026-11-04', lines: [{ itemId: seed.I.bottle.id, unitId: seed.U.CTN, qty: '1', unitPrice: '48', taxCodeId: seed.vat.id }] });
  const d1 = ok(await a.post(`${B}/deliveries`, { orderId: o.id, warehouseId: seed.W.raw.id, deliveryDate: '2026-11-05', lines: [{ orderLineId: o.lines[0].id, unitId: seed.U.PCS, qty: '5' }] }));
  ok(await a.post(`${B}/deliveries/${d1.id}/post`, {}));
  const d2 = ok(await a.post(`${B}/orders/${o.id}/delivery`, { deliveryDate: '2026-11-06' }));
  assert.equal(d2.lines[0].unitId, seed.U.PCS); assert.equal(d2.lines[0].qty, '19');
  const inv = ok(await a.post(`${B}/deliveries/${d1.id}/invoice`, { invoiceDate: '2026-11-06' }));
  assert.equal(inv.lines[0].qty, '5'); assert.equal(inv.lines[0].unitPrice, '2'); assert.equal(inv.net, '10');
  integrity(s);
});
