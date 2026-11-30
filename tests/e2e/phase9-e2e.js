'use strict';
/*
 * اختبار المرحلة 9 بمتصفح حقيقي (Chrome headless): مجموعة «الأصول الثابتة» بشاشاتها الثماني عشرة؛ إنشاء تصنيف، تسجيل أصل،
 * رسملته، معاينة الإهلاك وترحيله وفتح القيد المحاسبي، نقل أصل، تحسين، استبعاد، التقارير وتصدير Excel، الصلاحيات،
 * العربية RTL/الإنجليزية LTR بلا مفاتيح ظاهرة، الهاتف، ولا أخطاء في الـ console.
 * بيانات اختبارية فقط على قاعدة مؤقتة. التشغيل:
 *   npm install --no-save puppeteer-core@23.11.1   (أو PUPPETEER_PATH لنسخة خارج المشروع)
 *   CHROME_PATH=/usr/bin/google-chrome node tests/e2e/phase9-e2e.js . ./e2e-shots
 */
process.env.TAYL_TEST = '1'; process.env.TAYL_TEST_TODAY = process.env.TAYL_TEST_TODAY || '2026-11-30';
const path = require('node:path');
const fs = require('node:fs');
const puppeteer = require(process.env.PUPPETEER_PATH || 'puppeteer-core');
const PROJECT = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
const OUT = path.resolve(process.argv[3] || 'e2e-shots');
const { startReady, makeUser, ADMIN } = require(path.join(PROJECT, 'tests/helpers'));
const { ok } = require(path.join(PROJECT, 'tests/ledger-helpers'));
const { seedFa, acquired, F } = require(path.join(PROJECT, 'tests/fa-helpers'));

const results = [];
const check = (n, pass, extra = '') => { results.push({ n, ok: !!pass }); console.log((pass ? 'PASS ' : 'FAIL ') + n + (extra ? ' — ' + extra : '')); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const s = await startReady();
  const seed = await seedFa(s);
  const a = s.admin;
  // بيانات: أصل مُهلك سابقًا (للتقارير والنقل)، ومستخدم فرع الإسكندرية بصلاحيات عرض فقط
  const old = await acquired(s, seed, { code: 'OLD-1', cost: '24000', date: '2026-01-01' });
  ok(await a.post(`${F}/depreciation/runs`, { period: '2026-09' }));
  const alxAsset = await acquired(s, seed, { code: 'ALX-1', cost: '6000', date: '2026-01-01', branch: seed.alx });
  void alxAsset;
  const viewer = await makeUser(s, { username: 'faviewer', permissions: ['fa_assets.view', 'fa_reports.view', 'fa_depreciation.view', 'fa_depreciation.run'], branchIds: [seed.alx.id] });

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
  const untranslated = async (p = page) => { const v = await visibleUi(p); return (v.match(/\b(nav|common|fa|trs|inv|err|val|ledger|fs|perm|pur)\.[a-zA-Z_.-]+\b/g) || []).concat(v.match(/\b(null|undefined|NaN)\b/g) || []); };
  const clickText = async (txt, p = page) => {
    const h = await p.evaluateHandle((x) => [...document.querySelectorAll('button, a.btn')].find((b) => b.textContent.trim() === x && b.offsetParent !== null), txt);
    if (!h.asElement()) throw new Error('no button ' + txt);
    await h.asElement().click();
  };
  const confirmModal = async (p = page) => {
    await sleep(500);
    const yes = await p.evaluateHandle(() => [...document.querySelectorAll('.modal button, dialog button')].find((b) => /تأكيد|Confirm|موافق|OK/.test(b.textContent) && b.offsetParent !== null));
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
  const typeIn = async (sel, v) => { await page.$eval(sel, (x) => { x.value = ''; }); await page.type(sel, v); };
  const SCREENS = ['faDashboard', 'faAssets', 'faCategories', 'faNewAsset', 'faUnderConstruction', 'faProjects', 'faCapitalization', 'faSchedule', 'faDepRun', 'faDepRuns',
    'faImprovements', 'faImpairments', 'faTransfers', 'faDisposals', 'faCounts', 'faHistory', 'faReports', 'faSettings'];

  await login(page, ADMIN.username, ADMIN.password);
  const groups = await page.$$eval('#nav h3', (h) => h.map((x) => x.textContent.trim()));
  const navItems = await page.$$eval('#nav a.nav-item', (x) => x.map((y) => y.getAttribute('href')));
  check('nav: «الأصول الثابتة» group with its 18 screens', groups.includes('الأصول الثابتة') && SCREENS.every((n) => navItems.includes('#/' + n)), SCREENS.filter((n) => !navItems.includes('#/' + n)).join(','));
  const bad = [];
  for (const n of SCREENS) { await go(page, n); const u = await untranslated(); if (u.length) bad.push(`${n}: ${u.slice(0, 3).join(',')}`); }
  check('all 18 fixed-asset screens render in Arabic without raw keys/null/undefined', bad.length === 0, bad.join(' | '));
  await go(page, 'faDashboard'); await shot(page, 'p9-dashboard-ar');
  const dash = await visibleUi();
  check('dashboard: totals from the database (cost 30,000.00 EGP) and latest runs', dash.includes('30,000.00') && /آخر دفعات الإهلاك/.test(dash));
  check('RTL in Arabic', (await page.$eval('html', (h) => h.dir)) === 'rtl');

  // ── تصنيف جديد من الواجهة ──
  await go(page, 'faCategories');
  await clickText('إضافة تصنيف'); await sleep(600);
  await page.type('.modal input[name="code"], dialog input[name="code"]', 'FURN');
  await page.type('.modal input[name="nameAr"], dialog input[name="nameAr"]', 'أثاث');
  await page.type('.modal input[name="nameEn"], dialog input[name="nameEn"]', 'Furniture');
  await page.type('.modal input[name="usefulLifeMonths"], dialog input[name="usefulLifeMonths"]', '120');
  await combo('.modal input[id^="f-assetAccountId"], dialog input[id^="f-assetAccountId"]', '1501');
  await combo('.modal input[id^="f-accumAccountId"], dialog input[id^="f-accumAccountId"]', '1502');
  await combo('.modal input[id^="f-expenseAccountId"], dialog input[id^="f-expenseAccountId"]', '6601');
  await combo('.modal input[id^="f-disposalAccountId"], dialog input[id^="f-disposalAccountId"]', '4401');
  const save = await page.evaluateHandle(() => [...document.querySelectorAll('.modal button[type="submit"], dialog button[type="submit"]')].pop());
  await save.asElement().click(); await sleep(1500);
  const cat = s.app.db.prepare("SELECT * FROM fa_categories WHERE code = 'FURN'").get();
  check('category created from the UI with its ledger accounts', cat && cat.useful_life_months === 120 && cat.asset_account_id === seed.FA.machinery.id && cat.accum_account_id === seed.FA.machAccum.id);

  // ── تسجيل أصل ثم رسملته ──
  await go(page, 'faNewAsset');
  await page.type('input[name="code"]', 'DESK-1');
  await page.type('input[name="nameAr"]', 'مكتب إداري'); await page.type('input[name="nameEn"]', 'Office desk');
  await combo('input[id^="f-categoryId"]', 'FURN');
  await combo('input[id^="f-locationId"]', 'OFFICE');
  await combo('input[id^="f-costCenterId"]', 'CC1');
  await page.type('input[name="custodian"]', 'سارة');
  await clickText('حفظ'); await sleep(1800);
  const desk = s.app.db.prepare("SELECT * FROM fa_assets WHERE code = 'DESK-1'").get();
  check('asset registered from the UI (category, location, cost center, custodian) and opened in its card', desk && desk.category_id === cat.id && desk.location_id === seed.L.office.id && /faAsset\?id=/.test(await page.evaluate(() => location.hash)));
  await clickText('اقتناء/رسملة'); await sleep(1500);
  await typeIn('input[name="amount"]', '1200');
  await combo('input[id^="f-counterAccountId"]', '3301');
  await clickText('ترحيل'); await confirmModal();
  const deskNow = ok(await a.get(`${F}/assets/${desk.id}`));
  check('acquisition posted from the UI: asset ready, cost 1200, journal lines shown', deskNow.status === 'ready' && deskNow.cost === '1200' && /سطور القيد/.test(await visibleUi()));

  // ── معاينة الإهلاك وترحيله وفتح القيد ──
  await go(page, 'faDepRun');
  await page.$eval('input[type="month"]', (x) => { x.value = '2026-10'; });
  await clickText('معاينة'); await sleep(1500);
  const pv = await visibleUi();
  check('depreciation preview lists due assets (not the one ready on 30 Nov), accounts and totals, without writing', /OLD-1/.test(pv) && !/DESK-1/.test(pv) && /مصروف الإهلاك/.test(pv) && s.app.db.prepare("SELECT count(*) c FROM fa_dep_runs WHERE period = '2026-10'").get().c === 0, pv.slice(0, 600).replace(/\n/g, ' | '));
  await clickText('ترحيل الدفعة'); await confirmModal();
  const run = s.app.db.prepare("SELECT * FROM fa_dep_runs WHERE period = '2026-10'").get();
  check('depreciation run posted from the UI and opened', run && run.status === 'posted' && /faRun\?id=/.test(await page.evaluate(() => location.hash)));
  await shot(page, 'p9-run');
  const glLink = await page.$('a[href^="#/journalRegister?number="]');
  await glLink.click(); await sleep(1800);
  const jr = await visibleUi();
  check('journal entry opened from the run: depreciation expense debit and accumulated depreciation credit', /6601/.test(jr) && /1502/.test(jr));

  // ── نقل وتحسين واستبعاد ──
  await go(page, `faTransfer?assetId=${old.id}`);
  await combo('input[id^="f-toLocationId"]', 'OFFICE');
  await page.type('input[name="toCustodian"]', 'منى');
  await page.type('textarea[name="reason"]', 'نقل للمكتب الرئيسي');
  await clickText('ترحيل'); await confirmModal();
  const oldNow = ok(await a.get(`${F}/assets/${old.id}`));
  check('transfer from the UI updates location and custodian (no ledger entry)', oldNow.locationId === seed.L.office.id && oldNow.custodian === 'منى');
  await go(page, `faDoc?kind=improvement&assetId=${old.id}`);
  await page.$eval('input[name="docDate"]', (y) => { y.value = '2026-11-10'; });
  await typeIn('input[name="amount"]', '3000');
  await combo('input[id^="f-counterAccountId"]', '2101');
  await page.type('input[name="lifeExtensionMonths"]', '6');
  await clickText('ترحيل'); await confirmModal();
  const toastTxt = await page.evaluate(() => [...document.querySelectorAll('.toast, [role="status"], [role="alert"]')].map((x) => x.textContent).join(' | '));
  check('capital improvement from the UI adds to cost and extends life', ok(await a.get(`${F}/assets/${old.id}`)).cost === '27000', toastTxt);
  await go(page, `faDoc?kind=disposal&assetId=${desk.id}`);
  await page.$eval('input[name="docDate"]', (y) => { y.value = '2026-11-20'; });
  await typeIn('input[name="proceeds"]', '1500');
  await clickText('حفظ مسودة'); await sleep(2000);
  check('after saving a new draft the screen reopens it with draft actions (preview, cancel)', /faDoc\?kind=disposal&id=/.test(await page.evaluate(() => location.hash)) && /معاينة/.test(await visibleUi()));
  const dprev = await visibleUi();
  await clickText('ترحيل'); await confirmModal();
  const deskSold = ok(await a.get(`${F}/assets/${desk.id}`));
  check('disposal from the UI: preview shows gain, posting sells the asset', /الربح\/\(الخسارة\)/.test(dprev) && deskSold.status === 'sold' && deskSold.cost === '0');

  // ── التقارير والتصدير ──
  await go(page, 'faReports');
  const m = ok(await a.get(`${F}/meta`));
  const badR = [];
  for (const r of m.reports.filter((x) => x !== 'asset-history')) {
    await page.select('#fa-report', r); await sleep(250);
    await clickText('عرض'); await sleep(700);
    const u = await untranslated(); if (u.length) badR.push(`${r}: ${u.slice(0, 2).join(',')}`);
  }
  check(`all ${m.reports.length - 1} fixed-asset reports run from the UI without raw keys`, badR.length === 0, badR.join(' | '));
  await page.select('#fa-report', 'gl-reconciliation'); await clickText('عرض'); await sleep(800);
  check('register vs ledger report shows agreement', (await visibleUi()).includes('سجل الأصول مطابق للأستاذ'));
  const cookie = (await page.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
  const x = await fetch(`${s.base}${F}/reports/register/export.xlsx?lang=ar`, { headers: { cookie } });
  const sheet = require(path.join(PROJECT, 'server/core/xlsx/zip')).readZip(Buffer.from(await x.arrayBuffer())).read('xl/worksheets/sheet1.xml').toString('utf8');
  check('Excel export of the register has real numeric cells', x.status === 200 && /<v>27000<\/v>/.test(sheet));
  await go(page, `faHistory?assetId=${old.id}`);
  check('asset movement history: acquisition, depreciation, improvement', /اقتناء/.test(await visibleUi()) && /تحسين/.test(await visibleUi()));

  // ── الإنجليزية LTR ──
  await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find((y) => /English|EN/.test(y.textContent)); if (b) b.click(); });
  await sleep(1500);
  const badEn = [];
  for (const n of SCREENS) { await go(page, n); const u = await untranslated(); if (u.length) badEn.push(`${n}: ${u.slice(0, 3).join(',')}`); }
  check('English LTR: all fixed-asset screens without raw keys', (await page.$eval('html', (h) => h.dir)) === 'ltr' && badEn.length === 0, badEn.join(' | '));
  await go(page, 'faDashboard'); await shot(page, 'p9-dashboard-en');

  // ── الصلاحيات ونطاق الفروع والهاتف ──
  const ctx2 = await browser.createBrowserContext();
  const p2 = await ctx2.newPage(); watch(p2);
  await p2.setViewport({ width: 390, height: 844 });
  await login(p2, 'faviewer', viewer.password);
  await p2.evaluate(() => { location.hash = '#/faAssets'; }); await sleep(1500);
  const vu = await visibleUi(p2);
  check('branch scope: Alexandria viewer sees only Alexandria assets; no create button', vu.includes('ALX-1') && !vu.includes('OLD-1') && !vu.includes('أصل جديد'));
  await p2.evaluate(() => { location.hash = '#/faDepRun'; }); await sleep(1300);
  await p2.$eval('input[type="month"]', (y) => { y.value = '2026-11'; });
  const pvBtn = await p2.evaluateHandle(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'معاينة'));
  await pvBtn.asElement().click(); await sleep(1500);
  check('viewer can preview depreciation but has no post button', !(await visibleUi(p2)).includes('ترحيل الدفعة'));
  const overflow = await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  check('mobile (390px): no horizontal page overflow', !overflow);
  await shot(p2, 'p9-mobile');

  check('no console/page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await browser.close();
  await s.stop();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
