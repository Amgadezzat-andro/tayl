'use strict';
/*
 * اختبار المرحلة 8 بمتصفح حقيقي (Chrome headless): مجموعة «الخزينة والبنوك» بشاشاتها الأربع عشرة، سند قبض من الواجهة
 * (حفظ مسودة ← إعادة فتح دون فقد قيم الاختيارات ← ترحيل)، سند صرف يتجاوز الرصيد (نافذة السبب)، التسوية البنكية (اقتراح وقبول)،
 * التقارير، العربية RTL/الإنجليزية LTR بلا مفاتيح ظاهرة، نطاق الفروع، الهاتف، والإصلاحات: (2) قيم الاختيارات الرقمية بعد إعادة الفتح،
 * (4) شاشة الجرد تتحدث بعد كل إجراء دون إعادة تحميل، (6) القائمة الجانبية: بحث، طي المجموعات والكل، طي القائمة، حفظ الحالة، لوحة المفاتيح.
 * بيانات اختبارية فقط على قاعدة مؤقتة. التشغيل:
 *   npm install --no-save puppeteer-core@23.11.1   (أو PUPPETEER_PATH لنسخة خارج المشروع)
 *   CHROME_PATH=/usr/bin/google-chrome node tests/e2e/phase8-e2e.js . ./e2e-shots
 */
process.env.TAYL_TEST = '1'; process.env.TAYL_TEST_TODAY = process.env.TAYL_TEST_TODAY || '2026-11-30';
const path = require('node:path');
const fs = require('node:fs');
const puppeteer = require(process.env.PUPPETEER_PATH || 'puppeteer-core');
const PROJECT = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
const OUT = path.resolve(process.argv[3] || 'e2e-shots');
const { startReady, makeUser, ADMIN } = require(path.join(PROJECT, 'tests/helpers'));
const { ok } = require(path.join(PROJECT, 'tests/ledger-helpers'));
const { seedTrs, post, csv, C } = require(path.join(PROJECT, 'tests/trs-helpers'));

const results = [];
const check = (n, pass, extra = '') => { results.push({ n, ok: !!pass }); console.log((pass ? 'PASS ' : 'FAIL ') + n + (extra ? ' — ' + extra : '')); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const s = await startReady();
  const seed = await seedTrs(s);
  const a = s.admin;
  // بيانات: حركات بنك وكشف مستورد، وشيك وارد، وجرد بسطر عدّ، ومستخدم فرع الإسكندرية
  const T = seed.TR.egp.id;
  await post(s, 'receipt', { treasuryId: T, voucherDate: '2026-11-03', purpose: 'إيداع', method: 'transfer', reference: 'DEP-9', amount: '1200', counterAccountId: seed.acc.otherRev.id });
  await post(s, 'receipt', { treasuryId: T, voucherDate: '2026-11-04', purpose: 'شيك عميل', method: 'cheque', chequeNo: 'E2E-1', chequeDueDate: '2026-11-25', amount: '500', counterAccountId: seed.acc.otherRev.id });
  const st = ok(await a.post(`${C}/statements`, { treasuryId: T, format: 'csv', content: csv([['2026-11-03', 'Deposit', 'DEP-9', '1200'], ['2026-11-05', 'Fee', 'F', '-10']]),
    mapping: { date: 'date', description: 'description', reference: 'reference', amount: 'amount' }, openingBalance: '50000', closingBalance: '51190' }));
  const rec = ok(await a.post(`${C}/reconciliations`, { treasuryId: T, asOf: '2026-11-10', statementId: st.id }));
  const cnt = ok(await a.post('/api/inventory/counts', { warehouseId: seed.W.raw.id, countDate: '2026-11-10' }));
  const cl = ok(await a.post(`/api/inventory/counts/${cnt.id}/lines`, { itemId: seed.I.sugar.id }));
  const line = (cl.lines || ok(await a.get(`/api/inventory/counts/${cnt.id}`)).lines)[0];
  ok(await a.post(`/api/inventory/counts/${cnt.id}/entries`, { lineId: line.id, qty: '0' }));
  const alx = await makeUser(s, { username: 'trsalx', permissions: ['treasury.view', 'treasury_receipts.view', 'treasury_reports.view'], branchIds: [seed.alx.id] });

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
  const untranslated = async (p = page) => { const v = await visibleUi(p); return (v.match(/\b(nav|common|trs|inv|err|val|ledger|fs|perm|pur)\.[a-zA-Z_.-]+\b/g) || []).concat(v.match(/\b(null|undefined|NaN)\b/g) || []); };
  const clickText = async (txt, p = page) => {
    const h = await p.evaluateHandle((x) => [...document.querySelectorAll('button, a.btn')].find((b) => b.textContent.trim() === x && b.offsetParent !== null), txt);
    if (!h.asElement()) throw new Error('no button ' + txt);
    await h.asElement().click();
  };
  const confirmModal = async (p = page) => {
    await sleep(500);
    const yes = await p.evaluateHandle(() => [...document.querySelectorAll('.modal button, dialog button')].find((b) => /تأكيد|Confirm|موافق|OK/.test(b.textContent)));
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
  const combo = async (selector, text) => { await page.click(selector); await page.keyboard.type(text); await sleep(900); await page.keyboard.press('Enter'); await sleep(500); };
  const SCREENS = ['trsDashboard', 'treasury', 'trsBanks', 'trsReceipts', 'trsPayments', 'trsTransfers', 'trsChequesIn', 'trsChequesOut', 'trsReconciliations', 'trsCashBook', 'trsBankBook', 'trsLiquidity', 'trsReports', 'trsSettings'];

  await login(page, ADMIN.username, ADMIN.password);
  const groups = await page.$$eval('#nav h3', (h) => h.map((x) => x.textContent.trim()));
  const navItems = await page.$$eval('#nav a.nav-item', (x) => x.map((y) => y.getAttribute('href')));
  check('nav: treasury & banks group with its 14 screens (AR)', groups.includes('الخزينة والبنوك') && SCREENS.every((n) => navItems.includes('#/' + n)), SCREENS.filter((n) => !navItems.includes('#/' + n)).join(','));

  // ── كل الشاشات بالعربية ──
  const bad = [];
  for (const n of SCREENS) {
    await go(page, n);
    const u = await untranslated();
    const h1 = await page.$eval('#page h1, #page h2', (x) => x.textContent).catch(() => '');
    if (u.length || !h1) bad.push(`${n}: ${u.slice(0, 3).join(',')}${h1 ? '' : ' (no title)'}`);
  }
  check('all 14 treasury screens render in Arabic without raw keys/null/undefined', bad.length === 0, bad.join(' | '));
  await go(page, 'trsDashboard'); await shot(page, 'p8-dashboard-ar');
  const dash = await visibleUi();
  check('dashboard: balances by currency, cheque and reconciliation indicators', /EGP/.test(dash) && /شيكات واردة مستحقة/.test(dash) && /تسويات مفتوحة/.test(dash));
  check('RTL in Arabic', (await page.$eval('html', (h) => h.dir)) === 'rtl');

  // ── سند قبض من الواجهة: حفظ مسودة ← إعادة فتح (الإصلاح 2) ← ترحيل ──
  await go(page, 'trsReceipt');
  await combo('input[id^="f-treasuryId"]', 'CASH-HQ');
  await page.type('input[name="amount"]', '750');
  await page.type('input[name="purpose"]', 'إيراد خدمات من الواجهة');
  await combo('input[id^="f-counterAccountId"]', '4102');
  await combo('input[id^="f-costCenterId"]', 'CC1');
  await clickText('حفظ مسودة'); await sleep(1500);
  const hash = await page.evaluate(() => location.hash);
  const vid = Number((hash.match(/id=(\d+)/) || [])[1]);
  const draft = vid ? ok(await a.get(`${C}/receipts/${vid}`)) : null;
  check('receipt draft saved from the UI with numeric ids (treasury, counter account, cost center)', draft && draft.treasuryId === seed.TR.cash.id && draft.counterAccountId === seed.acc.otherRev.id && draft.costCenterId === seed.cc1.id && draft.amount === '750', JSON.stringify(draft && { t: draft.treasuryId, c: draft.counterAccountId, cc: draft.costCenterId }));
  await page.reload({ waitUntil: 'load' }); await sleep(1800);
  const labels = await page.$$eval('input[id^="f-treasuryId"], input[id^="f-counterAccountId"], input[id^="f-costCenterId"]', (xs) => xs.map((x) => x.value));
  check('fix 2: reopening the draft shows names for every saved choice (no "#id", none lost)', labels.length === 3 && labels.every((v) => v && !v.startsWith('#')) && /CASH-HQ/.test(labels[0]) && /4102/.test(labels[1]), labels.join(' | '));
  await page.$eval('input[name="amount"]', (x) => { x.value = ''; });
  await page.type('input[name="amount"]', '800');
  await clickText('حفظ مسودة'); await sleep(1500);
  const resaved = ok(await a.get(`${C}/receipts/${vid}`));
  check('fix 2: edit and re-save keeps all ids', resaved.amount === '800' && resaved.treasuryId === seed.TR.cash.id && resaved.counterAccountId === seed.acc.otherRev.id && resaved.costCenterId === seed.cc1.id);
  await clickText('ترحيل'); await confirmModal();
  const posted = ok(await a.get(`${C}/receipts/${vid}`));
  const vui = await visibleUi();
  check('receipt posted from the UI: number, status, journal lines shown', posted.status === 'posted' && /^RCV/.test(posted.number) && vui.includes(posted.number) && /سطور القيد/.test(vui));
  await shot(page, 'p8-receipt-posted');

  // ── سند صرف يتجاوز الرصيد ⇒ نافذة سبب ثم ترحيل ──
  await go(page, 'trsPayment');
  await combo('input[id^="f-treasuryId"]', 'CASH-HQ');
  await page.type('input[name="amount"]', '20000');
  await page.type('input[name="purpose"]', 'سداد عاجل');
  await combo('input[id^="f-counterAccountId"]', '6101');
  await clickText('ترحيل'); await confirmModal();
  const reasonBox = await page.$('.modal textarea[name="reason"], dialog textarea[name="reason"]');
  check('overdraft: posting beyond the available balance opens a reason dialog', !!reasonBox);
  if (reasonBox) {
    await reasonBox.type('موافقة الإدارة على السحب');
    const btn = await page.evaluateHandle(() => [...document.querySelectorAll('.modal button[type="submit"], dialog button[type="submit"]')].pop());
    await btn.asElement().click(); await sleep(2000);
  }
  const pays = ok(await a.get(`${C}/payments?status=posted`)).items;
  check('overdraft override posted with reason and audited', pays.some((p) => p.amount === '20000') && s.app.db.prepare("SELECT count(*) c FROM audit_log WHERE action = 'treasury.overdraft_overridden'").get().c === 1);

  // ── الشيكات والتسوية ──
  await go(page, 'trsChequesIn');
  check('incoming cheques list with actions by status', (await visibleUi()).includes('E2E-1') && (await visibleUi()).includes('إيداع للتحصيل'));
  await go(page, `trsReconciliation?id=${rec.id}`);
  await clickText('اقتراح مطابقات'); await sleep(1500);
  await clickText('قبول المقترحات'); await sleep(1500);
  const rv = ok(await a.get(`${C}/reconciliations/${rec.id}`));
  const rui = await visibleUi();
  check('reconciliation: suggest + accept from the UI matches the single candidate; screen refreshed', rv.lines.some((l) => l.reference === 'DEP-9' && l.status === 'matched') && /مطابق/.test(rui));
  check('reconciliation cannot be approved while differences remain (notice shown)', /لا اعتماد/.test(rui));
  await shot(page, 'p8-recon');

  // ── التقارير ──
  await go(page, 'trsReports');
  const m = ok(await a.get(`${C}/meta`));
  const badR = [];
  for (const r of m.reports.filter((x) => !/book$/.test(x))) {
    await page.select('#trs-report', r); await sleep(300);
    await clickText('عرض'); await sleep(900);
    const u = await untranslated();
    if (u.length) badR.push(`${r}: ${u.slice(0, 2).join(',')}`);
  }
  check(`all ${m.reports.length - 2} treasury reports run from the UI without raw keys`, badR.length === 0, badR.join(' | '));
  await go(page, `trsBankBook?treasuryId=${T}`);
  check('bank book from the directory link shows the running balance', /رصيد أول المدة/.test(await visibleUi()));

  // ── الإصلاح 4: شاشة الجرد تتحدث بعد كل إجراء دون إعادة تحميل ──
  await go(page, `invCount?id=${cnt.id}`);
  const loadsBefore = await page.evaluate(() => performance.getEntriesByType('navigation').length);
  await clickText('إرسال للمراجعة'); await sleep(1800);
  let cui = await visibleUi();
  check('fix 4: after "submit for review" the status, buttons and data refresh from the server (approve button appears, submit disappears)', cui.includes('اعتماد الجرد') && !cui.includes('إرسال للمراجعة'));
  await clickText('اعتماد الجرد'); await sleep(1800);
  cui = await visibleUi();
  const cs = ok(await a.get(`/api/inventory/counts/${cnt.id}`));
  check('fix 4: after approval the screen shows the approved state without a manual reload', cs.status === 'approved' && !cui.includes('اعتماد الجرد') && (await page.evaluate(() => performance.getEntriesByType('navigation').length)) === loadsBefore);

  // ── الإصلاح 6: القائمة الجانبية ──
  await go(page, 'trsDashboard');
  await page.click('#nav-search'); await page.keyboard.type('سند');
  await sleep(400);
  let items = await page.$$eval('#nav a.nav-item', (x) => x.map((y) => y.getAttribute('href')));
  check('fix 6: quick search filters screens (receipt/payment vouchers found)', items.includes('#/trsReceipts') && items.includes('#/trsPayments') && !items.includes('#/accounts'), items.join(','));
  await page.keyboard.press('Enter'); await sleep(1200);
  check('fix 6: Enter opens the first result', /#\/trs(Receipts|Payments)/.test(await page.evaluate(() => location.hash)));
  await page.$eval('#nav-search', (x) => { x.value = ''; }); await page.type('#nav-search', 'zzzz'); await sleep(300);
  check('fix 6: no-results message', (await page.$eval('#nav', (n) => n.innerText)).includes('لا شاشات مطابقة'));
  await page.$eval('#nav-search', (x) => { x.value = ''; x.dispatchEvent(new Event('input')); }); await sleep(300);
  await page.click('#nav-all'); await sleep(300);
  const hiddenLists = await page.$$eval('#nav .nav-list', (ls) => ls.filter((l) => l.hidden).length);
  check('fix 6: collapse all groups (the current screen\'s group stays open)', hiddenLists >= 7, String(hiddenLists));
  const head = await page.evaluateHandle(() => [...document.querySelectorAll('#nav .nav-head')].find((b) => b.textContent.trim() === 'الخزينة والبنوك'));
  await head.asElement().focus(); await page.keyboard.press('Enter'); await sleep(300);
  const trsOpen = await page.evaluate(() => [...document.querySelectorAll('#nav .nav-head')].find((b) => b.textContent.trim() === 'الخزينة والبنوك').getAttribute('aria-expanded'));
  check('fix 6: keyboard toggles a group (aria-expanded)', trsOpen === 'true');
  await page.reload({ waitUntil: 'load' }); await sleep(1800);
  const persisted = await page.evaluate(() => [...document.querySelectorAll('#nav .nav-head')].map((b) => b.getAttribute('aria-expanded')));
  check('fix 6: group state persists per user after reload', persisted.filter((x) => x === 'true').length >= 1 && persisted.filter((x) => x === 'false').length >= 6, persisted.join(','));
  await page.click('#nav-toggle'); await sleep(300);
  check('fix 6: whole sidebar collapses', await page.evaluate(() => !!document.querySelector('.shell.nav-collapsed')));
  await page.click('#nav-toggle'); await sleep(300);
  await page.click('#nav-all'); await sleep(300);   // فتح الكل مجددًا

  // ── الإنجليزية LTR ──
  await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find((x) => /English|EN/.test(x.textContent)); if (b) b.click(); });
  await sleep(1500);
  const badEn = [];
  for (const n of SCREENS) { await go(page, n); const u = await untranslated(); if (u.length) badEn.push(`${n}: ${u.slice(0, 3).join(',')}`); }
  check('English LTR: all treasury screens without raw keys', (await page.$eval('html', (h) => h.dir)) === 'ltr' && badEn.length === 0, badEn.join(' | '));
  await go(page, 'trsDashboard'); await shot(page, 'p8-dashboard-en');

  // ── نطاق الفروع والهاتف ──
  const ctx2 = await browser.createBrowserContext();
  const p2 = await ctx2.newPage(); watch(p2);
  await p2.setViewport({ width: 390, height: 844 });
  await login(p2, 'trsalx', alx.password);
  await p2.evaluate(() => { location.hash = '#/trsBanks?kind='; }); await sleep(1500);
  const alxUi = await visibleUi(p2);
  check('branch scope: Alexandria user sees only Alexandria cash boxes/banks', alxUi.includes('CASH-ALX') && !alxUi.includes('CASH-HQ') && !alxUi.includes('BANK-EGP'));
  const overflow = await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  check('mobile (390px): no horizontal page overflow on the treasury directory', !overflow);
  await shot(p2, 'p8-mobile-alx');

  check('no console/page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await browser.close();
  await s.stop();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
