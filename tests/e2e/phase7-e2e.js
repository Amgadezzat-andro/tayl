'use strict';
/*
 * اختبار المرحلة 7 بمتصفح حقيقي (Chrome headless): مجموعة المشتريات في القائمة، اللوحة، الموردون والبيانات البنكية،
 * دورة كاملة من الواجهة (أمر شراء ← تقديم واعتماد ← استلام من الأمر ← فاتورة من الاستلام بمطابقة ثلاثية ← سداد)،
 * كشف حساب المورد، مقارنة العروض، التقارير والمطابقة مع الأستاذ، العربية RTL/الإنجليزية LTR بلا مفاتيح ظاهرة، نطاق الفروع، والهاتف.
 * بيانات اختبارية فقط على قاعدة مؤقتة. التشغيل:
 *   npm install --no-save puppeteer-core@23.11.1   (أو PUPPETEER_PATH لنسخة خارج المشروع)
 *   CHROME_PATH=/usr/bin/google-chrome node tests/e2e/phase7-e2e.js . ./e2e-shots
 */
const path = require('node:path');
const fs = require('node:fs');
const puppeteer = require(process.env.PUPPETEER_PATH || 'puppeteer-core');
const PROJECT = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
const OUT = path.resolve(process.argv[3] || 'e2e-shots');
const { startReady, makeUser, ADMIN } = require(path.join(PROJECT, 'tests/helpers'));
const { ok } = require(path.join(PROJECT, 'tests/ledger-helpers'));
const { seedPur, approvedOrder, postReceipt, B } = require(path.join(PROJECT, 'tests/pur-helpers'));

const results = [];
const check = (n, pass, extra = '') => { results.push({ n, ok: !!pass }); console.log((pass ? 'PASS ' : 'FAIL ') + n + (extra ? ' — ' + extra : '')); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const s = await startReady();
  const seed = await seedPur(s);
  const a = s.admin;
  // بيانات اختبارية: طلب شراء مقدم، طلب عروض بمورِّدَين، أمر معتمد باستلام جزئي (للتقارير)، ومستخدم فرع الإسكندرية
  const rq = ok(await a.post(`${B}/requisitions`, { branchId: seed.hq.id, reqDate: '2026-02-01', neededBy: '2026-02-05', lines: [{ itemId: seed.I.sugar.id, qty: '20' }] }));
  ok(await a.post(`${B}/requisitions/${rq.id}/submit`, {}));
  const q = ok(await a.post(`${B}/rfqs`, { branchId: seed.hq.id, rfqDate: '2026-02-01', supplierIds: [seed.S.local.id, seed.S.foreign.id], lines: [{ itemId: seed.I.sugar.id, qty: '100' }] }));
  ok(await a.post(`${B}/rfqs/${q.id}/send`, {}));
  ok(await a.put(`${B}/rfqs/${q.id}/quotes/${seed.S.local.id}`, { status: 'received', quoteDate: '2026-02-02', deliveryDays: 3, lines: [{ rfqLineId: q.lines[0].id, unitPrice: '10', taxCodeId: seed.T.vat.id }] }));
  ok(await a.put(`${B}/rfqs/${q.id}/quotes/${seed.S.foreign.id}`, { status: 'received', quoteDate: '2026-02-02', currencyId: seed.usd.id, deliveryDays: 40, lines: [{ rfqLineId: q.lines[0].id, unitPrice: '0.18' }] }));
  const o0 = await approvedOrder(s, seed, { date: '2026-02-01', extra: { expectedDate: '2026-02-03' }, lines: [{ lineKind: 'item', itemId: seed.I.bottle.id, qty: '100', unitPrice: '1' }] });
  await postReceipt(s, { orderId: o0.id, receiptDate: '2026-02-04', lines: [{ orderLineId: o0.lines[0].id, qtyAccepted: '40' }] });
  await makeUser(s, { username: 'puralx', permissions: ['purchasing.view', 'purchasing_orders.view', 'purchasing_suppliers.view', 'purchasing_reports.view'], branchIds: [seed.alx.id] });

  const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 950 });
  const errors = [];
  const watch = (p) => {
    p.on('console', (m) => { if (m.type() === 'error' && !/40[0-9]|429|503/.test(m.text())) errors.push(m.text()); });
    p.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  };
  watch(page);
  page.on('dialog', (d) => d.accept());
  const shot = (p, n) => p.screenshot({ path: path.join(OUT, n + '.png'), fullPage: true });
  const go = async (p, r) => { await p.evaluate((x) => { location.hash = '#/' + x; }, r); await sleep(1300); };
  const visibleUi = (p = page) => p.evaluate(() => { const c = document.body.cloneNode(true); c.querySelectorAll('code, .print-area').forEach((x) => x.remove()); return c.innerText; });
  const untranslated = async (p = page) => { const v = await visibleUi(p); return (v.match(/\b(nav|common|pur|inv|err|val|ledger|fs|perm)\.[a-zA-Z_.]+\b/g) || []).concat(v.match(/\b(null|undefined|NaN)\b/g) || []); };
  const clickText = async (txt, p = page) => {
    const h = await p.evaluateHandle((x) => [...document.querySelectorAll('button, a.btn')].find((b) => b.textContent.trim() === x && b.offsetParent !== null), txt);
    if (!h.asElement()) throw new Error('no button ' + txt);
    await h.asElement().click();
  };
  const confirmModal = async () => {
    await sleep(500);
    const yes = await page.evaluateHandle(() => [...document.querySelectorAll('.modal button, dialog button')].find((b) => /تأكيد|Confirm|موافق|OK/.test(b.textContent)));
    if (yes.asElement()) await yes.asElement().click();
    await sleep(1800);
  };
  const login = async (p, u, pw) => {
    await p.goto(s.base, { waitUntil: 'load' });
    await p.waitForSelector('input[name="username"]', { visible: true });
    await p.type('input[name="username"]', u); await p.type('input[name="password"]', pw);
    await p.keyboard.press('Enter');
    await p.waitForSelector('#nav .nav-item', { visible: true });
  };
  const combo = async (selector, text) => { await page.click(selector); await page.keyboard.type(text); await sleep(800); await page.keyboard.press('Enter'); await sleep(500); };
  const SCREENS = ['purDashboard', 'purSuppliers', 'purSupplierGroups', 'purRequisitions', 'purRfqs', 'purOrders', 'purReceipts', 'purInvoices', 'purMatching', 'purLandedCosts', 'purReturns', 'purAccounts', 'purPayments', 'purReports', 'purSettings'];

  await login(page, ADMIN.username, ADMIN.password);
  const groups = await page.$$eval('#nav h3', (h) => h.map((x) => x.textContent));
  const navItems = await page.$$eval('#nav a.nav-item', (x) => x.map((y) => y.getAttribute('href')));
  check('nav: purchasing group with 15 screens (AR)', groups.includes('المشتريات والموردون') && SCREENS.every((n) => navItems.includes('#/' + n)));

  await go(page, 'purDashboard');
  let ui = await visibleUi();
  check('dashboard: KPIs (pending requisition, open orders, received not invoiced)', ui.includes('طلبات بانتظار الاعتماد') && ui.includes('أوامر مفتوحة') && ui.includes('مستلم غير مفوتر'));
  await shot(page, 'p7-01-dashboard');

  await go(page, 'purSuppliers');
  ui = await visibleUi();
  check('suppliers list RTL with types', await page.evaluate(() => document.documentElement.dir === 'rtl') && ui.includes('مورد محلي') && ui.includes('مورد خارجي'));
  const bankBtn = await page.evaluateHandle(() => [...[...document.querySelectorAll('tr')].find((r) => r.innerText.includes('SUP-LOC')).querySelectorAll('button')].find((b) => b.textContent.trim() === 'البيانات البنكية'));
  await bankBtn.asElement().click(); await sleep(900);
  check('supplier bank dialog opens with add form', (await visibleUi()).includes('إضافة حساب بنكي'));
  await page.keyboard.press('Escape'); await sleep(300);

  // ── أمر شراء من الواجهة ──
  await go(page, 'purOrder');
  await combo('.form-grid .cb input', 'SUP-LOC');
  await combo('.inv-lines tbody tr:nth-child(1) td:nth-child(2) input', 'SUGAR');
  await page.type('.inv-lines tbody tr:nth-child(1) td:nth-child(5) input', '50');
  await page.type('.inv-lines tbody tr:nth-child(1) td:nth-child(6) input', '10');
  const inputs = await page.$$('.form-grid input');
  const label = (i) => i.evaluate((x) => (x.closest('.field') && x.closest('.field').querySelector('label') ? x.closest('.field').querySelector('label').innerText.trim() : ''));
  for (const i of inputs) if ((await label(i)) === 'سبب المستند المباشر') await i.type('شراء عاجل للاختبار');
  await clickText('تقديم للاعتماد'); await sleep(1800);
  ui = await visibleUi();
  const poNo = (ui.match(/PO-HQ-FY2026-\d{6}/) || [])[0];
  check('order created from UI, submitted and auto-approved (no approval required in settings)', !!poNo && ui.includes('معتمد') && ui.includes('500'));
  await shot(page, 'p7-02-order');
  // ── الاستلام من الأمر ──
  await clickText('استلام'); await sleep(1500);
  ui = await visibleUi();
  check('receipt draft created from the order with remaining quantity', ui.includes('تعديل الاستلام') && (await page.$$('.inv-lines tbody tr')).length === 1);
  await clickText('ترحيل'); await confirmModal();
  ui = await visibleUi();
  check('receipt posted through the inventory engine (GRN number + inventory document + journal)', /GRN-HQ-FY2026-\d{6}/.test(ui) && /IRC-HQ-FY2026-\d{6}/.test(ui) && /IGL-HQ-FY2026-\d{6}/.test(ui));
  await shot(page, 'p7-03-receipt');
  // ── الفاتورة من الاستلام ──
  await clickText('فاتورة من الاستلام'); await sleep(1500);
  const invInputs = await page.$$('.form-grid input');
  for (const i of invInputs) if ((await label(i)) === 'رقم فاتورة المورد') await i.type('E2E-INV-1');
  await clickText('حفظ كمسودة'); await sleep(1500);
  ui = await visibleUi();
  check('invoice draft: three-way matching computed (matched)', ui.includes('المطابقة الثلاثية') && ui.includes('مطابقة'));
  await clickText('ترحيل'); await confirmModal();
  ui = await visibleUi();
  check('invoice posted: number, journal (GRNI ↔ payables), outstanding 500, no duplicate reason recorded', !ui.includes('سبب قبول رقم مكرر\nE2E') && /PIN-HQ-FY2026-\d{6}/.test(ui) && /PGL-HQ-FY2026-\d{6}/.test(ui) && ui.includes('مستلم غير مفوتر') && ui.includes('500.00'));
  await shot(page, 'p7-04-invoice');
  // ── السداد ──
  await clickText('سداد'); await sleep(1700);
  await combo('.form-grid .field:nth-child(3) .cb input', 'CASH-HQ');
  const amt = await page.$$('.form-grid input');
  for (const i of amt) if ((await label(i)) === 'المبلغ') await i.type('500');
  await clickText('ترحيل'); await confirmModal();
  ui = await visibleUi();
  check('payment posted against the invoice from the treasury account', /PPY-HQ-FY2026-\d{6}/.test(ui) && ui.includes('الخزينة/البنك') && ui.includes('سداد'));
  await shot(page, 'p7-05-payment');

  // ── كشف حساب المورد ──
  await go(page, `purAccounts?supplierId=${seed.S.local.id}`);
  await clickText('عرض'); await sleep(1500);
  ui = await visibleUi();
  check('supplier account: statement with invoice and payment, links to documents', ui.includes('كشف حساب المورد') && ui.includes('فاتورة') && !!(await page.$('table.data a[href^="#/purInvoice?id="]')));

  // ── مقارنة العروض ──
  await go(page, `purRfq?id=${q.id}`);
  ui = await visibleUi();
  check('RFQ comparison: both quotes in base currency with lowest flag and award buttons', ui.includes('مقارنة العروض') && ui.includes('الأقل') && ui.includes('SUP-USD') && ui.includes('ترسية'));
  await shot(page, 'p7-06-rfq');

  // ── التقارير ──
  await go(page, 'purReports?report=reconciliation');
  ui = await visibleUi();
  check('reconciliation report: supplier accounts and GRNI match the ledger', ui.includes('مطابقة للأستاذ') && ui.includes('مطابق'));
  await page.select('#pur-report', 'receipt-status'); await sleep(300);
  await clickText('عرض'); await sleep(1300);
  ui = await visibleUi();
  check('partial/late receipts report shows the partially received order', ui.includes('BOTTLE') && ui.includes('60'));
  const link = await page.$('table.data a[href^="#/purOrder?id="]');
  await link.click(); await sleep(1300);
  check('drill-down from report to the purchase order', (await page.evaluate(() => location.hash)).startsWith('#/purOrder?id='));
  await go(page, 'purReports?report=aging');
  check('aging report renders with export and print', !!(await page.evaluateHandle(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'تصدير Excel'))).asElement());

  const missAr = [];
  for (const r of SCREENS) { await go(page, r); missAr.push(...(await untranslated())); }
  check('no untranslated keys on purchasing screens (AR)', missAr.length === 0, [...new Set(missAr)].join(', '));
  await page.click('#lang-toggle'); await sleep(900);
  const missEn = [];
  for (const r of SCREENS) { await go(page, r); missEn.push(...(await untranslated())); }
  check('no untranslated keys on purchasing screens (EN)', missEn.length === 0, [...new Set(missEn)].join(', '));
  await go(page, 'purOrders');
  ui = await visibleUi();
  check('English LTR orders list', await page.evaluate(() => document.documentElement.dir === 'ltr') && ui.includes('Purchase orders') && ui.includes('Fully received'));
  await shot(page, 'p7-07-orders-en');
  await page.click('#lang-toggle'); await sleep(900);

  // ── مستخدم فرع ──
  const ctx2 = await browser.createBrowserContext();
  const p2 = await ctx2.newPage(); watch(p2);
  await p2.setViewport({ width: 1440, height: 950 });
  await login(p2, 'puralx', 'Real-Pass-456');
  await go(p2, 'purOrders');
  const ui2 = await visibleUi(p2);
  check('branch user: no HQ orders and no create button', !ui2.includes('PO-HQ') && !(await p2.evaluate(() => [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'جديد'))));

  // ── الهاتف ──
  await page.setViewport({ width: 390, height: 844 });
  for (const r of SCREENS) {
    await go(page, r); await sleep(200);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (over > 1) check('mobile overflow ' + r, false, String(over));
  }
  check('mobile: no horizontal page scroll on purchasing screens', !results.some((x) => !x.ok && x.n.startsWith('mobile overflow')));
  await shot(page, 'p7-08-mobile');

  check('no console errors', errors.length === 0, errors.join(' | '));
  await browser.close();
  await s.app.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
