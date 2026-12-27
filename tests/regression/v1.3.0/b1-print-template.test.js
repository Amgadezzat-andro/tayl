'use strict';
/*
 * v1.3.0 — B1: القالب الرسمي لطباعة فاتورة المبيعات والإشعارات والمردودات.
 * حمولة /print تحمل كائن doc: رأس الشركة (الاسمان، العنوان، الشعار، الرقم الضريبي)، بيانات العميل الضريبية والعنوان،
 * بيانات المستند (رقم/تاريخ/فرع/استحقاق/شرط سداد/عملة وسعر)، السطور، الإجماليات، ملخص الضريبة، الملاحظات — بالعربية (RTL) والإنجليزية (LTR)،
 * مع بقاء الحمولة القديمة (title/meta/columns/rows) كما هي.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { startReady } = require('../../helpers');
const { ok } = require('../../ledger-helpers');
const { seedSal, L, B, key } = require('../../sal-helpers');

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const kvOf = (fields) => Object.fromEntries(fields.map((f) => [f.label, f.value]));

async function setupCompany(s, seed) {
  const a = s.admin;
  ok(await a.put('/api/company', { addressAr: 'القاهرة — شارع التحرير 10', addressEn: '10 Tahrir St, Cairo', taxNumber: '123-456-789', commercialRegister: 'CR-5555', phone: '0223334444' }));
  assert.equal(ok(await a.put('/api/company/logo', { data: PNG_1X1 })).hasLogo, true);
  ok(await a.put(`${B}/customers/${seed.CU.local.id}`, { address: 'مدينة نصر، مبنى 5' }));
}

test('B1 — فاتورة مبيعات: حمولة القالب الرسمي بالعربية والإنجليزية', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin;
  await setupCompany(s, seed);
  const inv = ok(await a.post(`${B}/invoices`, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-11-10', warehouseId: seed.W.raw.id, paymentTermId: seed.net30.id,
    notes: 'تسليم بالمخزن الرئيسي', lines: [L(seed, { qty: '10', unitPrice: '25' }), L(seed, { itemId: seed.I.bottle.id, qty: '4', unitPrice: '5', discountPct: '10' })] }));
  const pinv = ok(await a.post(`${B}/invoices/${inv.id}/post`, { idempotencyKey: key() })).document;

  const ar = ok(await a.get(`${B}/invoices/${pinv.id}/print?lang=ar`));
  const en = ok(await a.get(`${B}/invoices/${pinv.id}/print?lang=en`));
  // الحمولة القديمة باقية (الطباعة البسيطة والاختبارات السابقة)
  for (const p of [ar, en]) { assert.ok(p.title && Array.isArray(p.meta) && Array.isArray(p.columns) && p.rows.length === 2); }

  for (const [p, lang] of [[ar, 'ar'], [en, 'en']]) {
    const d = p.doc;
    assert.ok(d, `doc موجود (${lang})`);
    assert.equal(d.lang, lang); assert.equal(d.dir, lang === 'ar' ? 'rtl' : 'ltr');
    // الشركة
    assert.equal(d.company.nameAr, 'شركة اختبار'); assert.equal(d.company.nameEn, 'Test Company');
    assert.equal(d.company.name, lang === 'ar' ? 'شركة اختبار' : 'Test Company');
    assert.equal(d.company.address, lang === 'ar' ? 'القاهرة — شارع التحرير 10' : '10 Tahrir St, Cairo');
    assert.equal(d.company.taxNumber, '123-456-789'); assert.equal(d.company.commercialRegister, 'CR-5555');
    assert.equal(d.company.hasLogo, true); assert.match(d.company.logoUrl, /^\/api\/company\/logo\?v=[0-9a-f]{64}$/);
    // العميل
    assert.equal(d.party.code, 'CUS-LOC'); assert.equal(d.party.name, lang === 'ar' ? 'عميل محلي' : 'Local customer');
    assert.equal(d.party.taxNumber, '200-300-400'); assert.equal(d.party.address, 'مدينة نصر، مبنى 5'); assert.equal(d.party.city, 'Cairo');
    // بيانات المستند
    assert.equal(d.number, pinv.number); assert.equal(d.draft, false);
    const values = d.fields.map((f) => f.value);
    assert.ok(values.includes(pinv.number) && values.includes('2026-11-10') && values.includes(pinv.dueDate) && values.includes('EGP'), JSON.stringify(d.fields));
    assert.ok(values.some((v) => /^HQ /.test(v)), 'الفرع');
    assert.ok(values.includes(lang === 'ar' ? seed.net30.nameAr : seed.net30.nameEn), 'شرط السداد');
    // السطور: كمية/سعر/خصم/نسبة ضريبة/ضريبة/إجمالي
    assert.equal(d.columns.length, 8); assert.equal(d.rows.length, 2);
    assert.deepEqual(d.columns.map((c) => c.num), [false, false, true, true, true, true, true, true]);
    assert.deepEqual(d.rows[0].slice(2), ['10.000', '25.0000', '0.00', '14.00%', '35.00', '285.00']);
    assert.equal(d.rows[1][4], '2.00', 'خصم 10٪ من 20');
    // الإجماليات وملخص الضريبة
    const tot = kvOf(d.totals);
    assert.equal(Object.values(tot).find((v) => /EGP$/.test(v)), '305.52 EGP');
    assert.equal(d.totals.filter((x) => x.grand).length, 1);
    assert.equal(d.taxSummary.rows.length, 1);
    assert.deepEqual(d.taxSummary.rows[0].slice(1), ['14.00%', '268.00', '37.52']);
    assert.equal(d.taxSummary.rows[0][0], lang === 'ar' ? 'ضريبة القيمة المضافة 14٪' : 'VAT 14%');
    assert.ok(d.notes.includes('تسليم بالمخزن الرئيسي'));
    assert.ok(d.labels.party && d.labels.taxSummary && d.labels.signAuthorized);
  }
  assert.notEqual(ar.doc.columns[0].label, en.doc.columns[0].label, 'عناوين الأعمدة مترجمة');

  // الشعار متاح للمستخدم المسجّل عبر الرابط نفسه
  const lg = await fetch(s.base + ar.doc.company.logoUrl, { headers: { cookie: a.state.cookie } });
  assert.equal(lg.status, 200); assert.equal(lg.headers.get('content-type'), 'image/png');

  // إخفاء الرقم الضريبي للعميل من الإعدادات يُحترم
  ok(await a.put(`${B}/settings`, { printShowTaxNumber: false }));
  assert.equal(ok(await a.get(`${B}/invoices/${pinv.id}/print?lang=ar`)).doc.party.taxNumber, null);
});

test('B1 — إشعار دائن ومردود بيع ومسودة بالقالب نفسه', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedSal(s); const a = s.admin;
  await setupCompany(s, seed);
  const inv = ok(await a.post(`${B}/invoices`, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-11-10', warehouseId: seed.W.raw.id, lines: [L(seed, { qty: '4' })] }));
  const pinv = ok(await a.post(`${B}/invoices/${inv.id}/post`, { idempotencyKey: key() })).document;

  const cn = ok(await a.post(`${B}/invoices`, { kind: 'credit_note', customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-11-12', relatedInvoiceId: pinv.id, reason: 'خصم لاحق',
    lines: [{ description: 'خصم كمية', qty: '1', unitPrice: '10', taxCodeId: seed.vat.id }] }));
  const draft = ok(await a.get(`${B}/invoices/${cn.id}/print?lang=en`)).doc;
  assert.equal(draft.draft, true);
  const pcn = ok(await a.post(`${B}/invoices/${cn.id}/post`, { idempotencyKey: key() })).document;
  for (const lang of ['ar', 'en']) {
    const d = ok(await a.get(`${B}/invoices/${pcn.id}/print?lang=${lang}`)).doc;
    assert.equal(d.dir, lang === 'ar' ? 'rtl' : 'ltr');
    assert.equal(d.company.taxNumber, '123-456-789'); assert.equal(d.company.hasLogo, true);
    assert.equal(d.party.taxNumber, '200-300-400');
    const values = d.fields.map((f) => f.value);
    assert.ok(values.includes(pinv.number) && values.includes('خصم لاحق'), 'الفاتورة الأصلية والسبب');
    assert.deepEqual(d.taxSummary.rows[0].slice(1), ['14.00%', '10.00', '1.40']);
    assert.ok(d.totals.some((x) => x.grand && x.value === '11.40 EGP'));
  }

  const rt = ok(await a.post(`${B}/returns`, { invoiceId: pinv.id, returnDate: '2026-11-15', reason: 'تلف', warehouseId: seed.W.raw.id, lines: [{ invoiceLineId: pinv.lines[0].id, qty: '2' }] }));
  ok(await a.post(`${B}/returns/${rt.id}/post`, { idempotencyKey: key() }));
  for (const lang of ['ar', 'en']) {
    const d = ok(await a.get(`${B}/returns/${rt.id}/print?lang=${lang}`)).doc;
    assert.equal(d.lang, lang);
    assert.equal(d.company.address, lang === 'ar' ? 'القاهرة — شارع التحرير 10' : '10 Tahrir St, Cairo');
    assert.equal(d.party.address, 'مدينة نصر، مبنى 5');
    assert.equal(d.rows.length, 1);
    assert.deepEqual(d.taxSummary.rows[0].slice(1), ['14.00%', '50.00', '7.00']);
    assert.ok(d.totals.some((x) => x.grand && x.value === '57.00 EGP'));
    assert.ok(d.fields.some((f) => f.value === pinv.number));
  }
});
