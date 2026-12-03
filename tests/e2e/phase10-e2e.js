'use strict';
/*
 * اختبار المرحلة 10 بمتصفح حقيقي (Chrome headless): مجموعة «العملاء والمبيعات» بشاشاتها؛ إضافة عميل من الواجهة، فتح فاتورة
 * وترحيلها، سند تحصيل وتخصيصه وترحيله، التسليم، كل التقارير في المراكز الثلاثة، اللوحة من البيانات الفعلية، العربية RTL
 * والإنجليزية LTR بلا مفاتيح ظاهرة، نطاق الفرع، الهاتف، ولا أخطاء في الـ console.
 * بيانات اختبارية فقط على قاعدة مؤقتة. التشغيل:
 *   npm install --no-save puppeteer-core@23.11.1   (أو PUPPETEER_PATH لنسخة خارج المشروع)
 *   CHROME_PATH=/usr/bin/google-chrome node tests/e2e/phase10-e2e.js . ./e2e-shots
 */
process.env.TAYL_TEST = '1'; process.env.TAYL_TEST_TODAY = process.env.TAYL_TEST_TODAY || '2026-11-30';
const path = require('node:path');
const fs = require('node:fs');
const puppeteer = require(process.env.PUPPETEER_PATH || 'puppeteer-core');
const PROJECT = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
const OUT = path.resolve(process.argv[3] || 'e2e-shots');
const { startReady, makeUser, ADMIN } = require(path.join(PROJECT, 'tests/helpers'));
const { ok } = require(path.join(PROJECT, 'tests/ledger-helpers'));
const { seedSal, L, postInvoice, B } = require(path.join(PROJECT, 'tests/sal-helpers'));

const results = [];
const check = (n, pass, extra = '') => { results.push({ n, ok: !!pass }); console.log((pass ? 'PASS ' : 'FAIL ') + n + (extra ? ' — ' + extra : '')); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const s = await startReady();
  const seed = await seedSal(s);
  const a = s.admin;
  // بيانات: فاتورة آجلة مرحّلة، مسودة فاتورة، مسودة سند تحصيل، فاتورة نقدية في الإسكندرية، أمر بيع معتمد
  const posted = await postInvoice(s, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-11-02', warehouseId: seed.W.raw.id, lines: [L(seed, { qty: '40' })] });
  const draft = ok(await a.post(`${B}/invoices`, { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-11-05', warehouseId: seed.W.raw.id, lines: [L(seed, { qty: '10' })] }));
  const rdraft = ok(await a.post(`${B}/receipts`, { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, receiptDate: '2026-11-06', method: 'cash', amount: '1000', allocations: [{ invoiceId: posted.id, amount: '1000' }] }));
  const order = ok(await a.post(`${B}/orders`, { customerId: seed.CU.local.id, branchId: seed.hq.id, orderDate: '2026-11-03', warehouseId: seed.W.raw.id, lines: [L(seed, { qty: '20' })] }));
  ok(await a.post(`${B}/orders/${order.id}/approve`, {}));
  const quote = ok(await a.post(`${B}/quotations`, { customerId: seed.CU.local.id, branchId: seed.hq.id, quoteDate: '2026-11-01', lines: [L(seed)] }));
  const alxAcc = ok(await a.post('/api/accounts', { code: '1107', nameAr: 'صندوق الإسكندرية', nameEn: 'ALX cash', parentId: seed.groups.assets.id }));
  const alxT = ok(await a.post('/api/treasuries', { code: 'CASH-ALX', nameAr: 'خزينة الإسكندرية', nameEn: 'ALX cash', kind: 'cash', branchId: seed.alx.id, currencyId: seed.egp.id, accountId: alxAcc.id }));
  const alxInv = await postInvoice(s, { customerId: seed.CU.alx.id, branchId: seed.alx.id, invoiceDate: '2026-11-04', saleType: 'cash', cashTreasuryId: alxT.id, warehouseId: seed.W.alx.id, lines: [L(seed, { qty: '2' })] });
  const viewer = await makeUser(s, { username: 'alxsales', permissions: ['sales.view', 'sales_invoices.view', 'sales_reports.view', 'customers.view'], branchIds: [seed.alx.id] });

  const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 950 });
  const errors = [];
  const watch = (p) => { p.on('console', (m) => { if (m.type() === 'error' && !/40[0-9]|429|503/.test(m.text())) errors.push(m.text()); }); p.on('pageerror', (e) => errors.push('pageerror: ' + e.message)); };
  watch(page);
  page.on('dialog', (d) => d.accept());
  const shot = (p, n) => p.screenshot({ path: path.join(OUT, n + '.png'), fullPage: true });
  const go = async (p, r) => { await p.evaluate((x) => { location.hash = '#/' + x; }, r); await sleep(1300); };
  const visibleUi = (p = page) => p.evaluate(() => { const c = document.body.cloneNode(true); c.querySelectorAll('code, .print-area').forEach((x) => x.remove()); return c.innerText; });
  const untranslated = async (p = page) => { const v = await visibleUi(p); return (v.match(/\b(nav|common|sal|trs|inv|err|val|ledger|fs|perm|pur|audit)\.[a-zA-Z_.-]+\b/g) || []).concat(v.match(/\b(null|undefined|NaN)\b/g) || []); };
  const clickText = async (txt, p = page) => {
    const h = await p.evaluateHandle((x) => [...document.querySelectorAll('button, a.btn')].find((b) => b.textContent.trim() === x && b.offsetParent !== null), txt);
    if (!h.asElement()) throw new Error('no button ' + txt);
    await h.asElement().click();
  };
  const confirmModal = async (p = page) => {
    await sleep(500);
    const yes = await p.evaluateHandle(() => [...document.querySelectorAll('.modal button, dialog button')].find((b) => /تأكيد|Confirm|موافق|OK/.test(b.textContent) && b.offsetParent !== null));
    if (yes.asElement()) await yes.asElement().click();
    await sleep(2000);
  };
  const login = async (p, u, pw) => {
    await p.goto(s.base, { waitUntil: 'load' });
    await p.waitForSelector('input[name="username"]', { visible: true });
    await p.type('input[name="username"]', u); await p.type('input[name="password"]', pw);
    await p.keyboard.press('Enter');
    await p.waitForSelector('#nav .nav-item', { visible: true });
  };
  const combo = async (selector, text) => { await page.click(selector); await page.keyboard.type(text); await sleep(900); await page.keyboard.press('Enter'); await sleep(500); };
  const SCREENS = ['salDashboard', 'salCustomers', 'salStatement', 'salQuotations', 'salOrders', 'salDeliveries', 'salInvoices', 'salReturns', 'salReceipts', 'salNotes',
    'salCustomerReports', 'salSalesReports', 'salControlReports', 'salSettings'];
  const DETAILS = [`salInvoice?id=${posted.id}`, `salInvoice?id=${draft.id}`, `salReceipt?id=${rdraft.id}`, `salOrder?id=${order.id}`, `salQuotation?id=${quote.id}`, 'salInvoice', 'salInvoice?kind=credit_note',
    'salOrder', 'salQuotation', 'salReceipt', 'salDelivery', 'salTaxCodes', `salStatement?customerId=${seed.CU.local.id}`];

  await login(page, ADMIN.username, ADMIN.password);
  const groups = await page.$$eval('#nav h3', (h) => h.map((x) => x.textContent.trim()));
  const navItems = await page.$$eval('#nav a.nav-item', (x) => x.map((y) => y.getAttribute('href')));
  check('nav: «العملاء والمبيعات» group with its 14 screens', groups.includes('العملاء والمبيعات') && SCREENS.every((n) => navItems.includes('#/' + n)), SCREENS.filter((n) => !navItems.includes('#/' + n)).join(','));
  const bad = [];
  for (const n of [...SCREENS, ...DETAILS]) { await go(page, n); const u = await untranslated(); if (u.length) bad.push(`${n}: ${u.slice(0, 3).join(',')}`); }
  check('all sales screens and document screens render in Arabic without raw keys/null/undefined', bad.length === 0, bad.join(' | '));
  check('RTL in Arabic', (await page.$eval('html', (h) => h.dir)) === 'rtl');
  await go(page, 'salDashboard'); await page.waitForSelector('.stat-value', { visible: true }); await sleep(500); await shot(page, 'p10-dashboard-ar');
  const dash = await visibleUi();
  check('dashboard: figures from the database (net sales 1,050.00 EGP this month incl. ALX)', dash.includes('1,050.00') && /أفضل العملاء/.test(dash), dash.slice(0, 200).replace(/\s+/g, ' '));

  // ── عميل جديد من الواجهة ──
  await go(page, 'salCustomers');
  await clickText('إضافة عميل'); await sleep(700);
  await page.type('.modal input[name="code"], dialog input[name="code"]', 'UI-CUST');
  await page.type('.modal input[name="nameAr"], dialog input[name="nameAr"]', 'عميل من الواجهة');
  await page.type('.modal input[name="nameEn"], dialog input[name="nameEn"]', 'UI customer');
  await page.type('.modal input[name="phone"], dialog input[name="phone"]', '0223334444');
  await combo('.modal input[id^="f-currencyId"], dialog input[id^="f-currencyId"]', 'EGP');
  await page.type('.modal input[name="creditLimit"], dialog input[name="creditLimit"]', '25000');
  const save = await page.evaluateHandle(() => [...document.querySelectorAll('.modal button[type="submit"], dialog button[type="submit"]')].pop());
  await save.asElement().click(); await sleep(1500);
  const cu = s.app.db.prepare("SELECT * FROM sal_customers WHERE code = 'UI-CUST'").get();
  check('customer created from the UI (currency, phone, credit limit)', cu && cu.currency_id === seed.egp.id && cu.credit_limit === '25000' && cu.phone === '0223334444');

  // ── ترحيل فاتورة من الواجهة ──
  await go(page, `salInvoice?id=${draft.id}`);
  await clickText('ترحيل'); await confirmModal();
  const di = ok(await a.get(`${B}/invoices/${draft.id}`));
  await shot(page, 'p10-invoice-ar');
  const iv = await visibleUi();
  check('invoice posted from the UI: number, journal lines, totals and activity log shown', di.status === 'posted' && /^SIN/.test(di.number) && /القيد المحاسبي/.test(iv) && /سجل الحركة/.test(iv) && iv.includes('285.00'));
  // ── ترحيل سند تحصيل بتخصيص من الواجهة ──
  await go(page, `salReceipt?id=${rdraft.id}`);
  await clickText('ترحيل'); await confirmModal();
  const rr = ok(await a.get(`${B}/receipts/${rdraft.id}`));
  check('receipt posted from the UI through the treasury voucher; invoice partially paid', rr.status === 'posted' && /^RCV/.test(rr.number) && ok(await a.get(`${B}/invoices/${posted.id}`)).displayStatus === 'partial');
  // ── التسليم من أمر البيع ──
  await go(page, `salOrder?id=${order.id}`);
  await clickText('تسليم'); await sleep(1800);
  check('delivery draft created from the order screen', /salDelivery\?id=/.test(await page.evaluate(() => location.hash)));
  await clickText('ترحيل'); await confirmModal();
  check('delivery posted from the UI; order fully delivered', ok(await a.get(`${B}/orders/${order.id}`)).status === 'completed');

  // ── التقارير في المراكز الثلاثة ──
  const meta = ok(await a.get(`${B}/meta`));
  const rbad = [];
  for (const [view, grp] of [['salCustomerReports', 'customers'], ['salSalesReports', 'sales'], ['salControlReports', 'control']]) {
    for (const r of meta.reportGroups[grp]) {
      await go(page, `${view}?report=${r}${r === 'statement' ? `&customerId=${seed.CU.local.id}` : ''}`);
      if (r === 'statement') { await clickText('عرض'); await sleep(1200); }
      const u = await untranslated();
      if (u.length || !(await page.$('#page table, #page p.empty'))) rbad.push(`${r}: ${u.slice(0, 2).join(',')}`);
    }
  }
  check(`all ${meta.reports.length} reports render from the three report centres without raw keys`, rbad.length === 0, rbad.join(' | '));
  await go(page, 'salControlReports?report=reconciliation'); await shot(page, 'p10-reconciliation-ar');
  check('reconciliation report states the subledger agrees with the ledger', /مطابق للأستاذ العام/.test(await visibleUi()));

  // ── الإنجليزية LTR ──
  await page.click('#lang-toggle'); await sleep(1500);
  const bad2 = [];
  for (const n of [...SCREENS, ...DETAILS.slice(0, 5)]) { await go(page, n); const u = await untranslated(); if (u.length) bad2.push(`${n}: ${u.slice(0, 3).join(',')}`); }
  check('English: all sales screens LTR without raw keys', (await page.$eval('html', (h) => h.dir)) === 'ltr' && bad2.length === 0, bad2.join(' | '));
  await go(page, `salInvoice?id=${posted.id}`); await shot(page, 'p10-invoice-en');
  await page.click('#lang-toggle'); await sleep(1200);

  // ── الهاتف ──
  await page.setViewport({ width: 390, height: 844 });
  const overflow = [];
  for (const n of ['salDashboard', 'salInvoices', 'salCustomers', `salInvoice?id=${posted.id}`]) { await go(page, n); const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth); if (w > 2) overflow.push(`${n}:${w}`); }
  check('phone 390px: no horizontal page overflow', overflow.length === 0, overflow.join(','));
  await shot(page, 'p10-phone');
  await page.setViewport({ width: 1440, height: 950 });

  // ── نطاق الفرع ──
  const ctx2 = await browser.createBrowserContext(); const p2 = await ctx2.newPage(); watch(p2);
  await login(p2, 'alxsales', viewer.password);
  await p2.evaluate(() => { location.hash = '#/salInvoices'; }); await sleep(1500);
  const vt = await visibleUi(p2);
  check('branch scope: Alexandria user sees only the Alexandria invoice, no posting buttons', vt.includes(alxInv.number) && !vt.includes(posted.number) && !/جديد/.test(await p2.$$eval('.page-head button', (b) => b.map((x) => x.textContent).join(' '))));
  await ctx2.close();

  check('no console errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await browser.close();
  await s.stop();
  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
