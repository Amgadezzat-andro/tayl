'use strict';
/*
 * اختبار المرحلة 12 (v1.2.1) بمتصفح حقيقي (Chrome headless): شاشة «مطابقة حسابات المراقبة» (مطابق/غير مطابق بالقيمة، الفرق، المصدر)،
 * إعدادات الخزينة (حقلا النقل الموثق والسبب) وتغيير حساب وسيط عليه شيك مفتوح من الواجهة (رفض مترجم ثم نقل موثق)، العربية RTL والإنجليزية LTR
 * بلا مفاتيح ظاهرة، الهاتف، ولا أخطاء في الـ console. بيانات اختبارية فقط على قاعدة مؤقتة. التشغيل:
 *   PUPPETEER_PATH=<dir>/node_modules/puppeteer-core CHROME_PATH=/usr/bin/google-chrome node tests/e2e/phase12-e2e.js . ./e2e-shots
 */
process.env.TAYL_TEST = '1'; process.env.TAYL_TEST_TODAY = process.env.TAYL_TEST_TODAY || '2026-11-30';
const path = require('node:path');
const fs = require('node:fs');
const puppeteer = require(process.env.PUPPETEER_PATH || 'puppeteer-core');
const PROJECT = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
const OUT = path.resolve(process.argv[3] || 'e2e-shots');
const { startReady, ADMIN } = require(path.join(PROJECT, 'tests/helpers'));
const { ok } = require(path.join(PROJECT, 'tests/ledger-helpers'));
const { seedTrs, post, C } = require(path.join(PROJECT, 'tests/trs-helpers'));

const results = [];
const check = (n, pass, extra = '') => { results.push({ n, ok: !!pass }); console.log((pass ? 'PASS ' : 'FAIL ') + n + (extra ? ' — ' + extra : '')); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const s = await startReady();
  const seed = await seedTrs(s);
  const a = s.admin;
  // شيك وارد مفتوح على حساب الشيكات تحت التحصيل
  await post(s, 'receipt', { treasuryId: seed.TR.egp.id, voucherDate: '2026-11-03', partyName: 'عميل', purpose: 'تحصيل بشيك', method: 'cheque', chequeNo: 'E2E-1', chequeBank: 'بنك',
    chequeDueDate: '2026-11-20', amount: '1000', counterAccountId: seed.X.interest.id });
  const newChq = ok(await a.post('/api/accounts', { code: '1395', nameAr: 'شيكات تحت التحصيل - جديد', nameEn: 'Cheques under collection - new', parentId: seed.groups.assets.id }));

  const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 950 });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error' && !/40[0-9]|429|503/.test(m.text())) errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('dialog', (d) => d.accept());
  const shot = (n) => page.screenshot({ path: path.join(OUT, n + '.png'), fullPage: true });
  const go = async (r) => { await page.evaluate((x) => { location.hash = '#/' + x; }, r); await sleep(1300); };
  const visibleUi = () => page.evaluate(() => { const c = document.body.cloneNode(true); c.querySelectorAll('code, .print-area').forEach((x) => x.remove()); return c.innerText; });
  const untranslated = async () => { const v = await visibleUi(); return (v.match(/\b(nav|common|trs|err|val|ledger|perm|audit)\.[a-zA-Z_.-]+\b/g) || []).concat(v.match(/\b(null|undefined|NaN)\b/g) || []); };
  await page.goto(s.base, { waitUntil: 'load' });
  await page.waitForSelector('input[name="username"]', { visible: true });
  await page.type('input[name="username"]', ADMIN.username); await page.type('input[name="password"]', ADMIN.password);
  await page.keyboard.press('Enter');
  await page.waitForSelector('#nav .nav-item', { visible: true });

  const navItems = await page.$$eval('#nav a.nav-item', (x) => x.map((y) => y.getAttribute('href')));
  check('nav: «مطابقة حسابات المراقبة» in the ledger group', navItems.includes('#/controlRecon'));
  await go('controlRecon'); await shot('p12-control-recon-ar');
  let v = await visibleUi();
  check('control reconciliation (AR): all matched, rows with ledger/subledger/difference and sources', /كل حسابات المراقبة مطابقة لدفاترها/.test(v) && /شيكات تحت التحصيل/.test(v) && /رصيد الأستاذ/.test(v), v.slice(0, 200).replace(/\s+/g, ' '));
  check('control reconciliation renders without raw keys/null/undefined', (await untranslated()).length === 0, (await untranslated()).join(','));
  check('RTL in Arabic', (await page.$eval('html', (h) => h.dir)) === 'rtl');

  // ── إعدادات الخزينة: تغيير حساب الشيكات وعليه شيك مفتوح ──
  await go('trsSettings');
  check('treasury settings show the documented-transfer fields', !!(await page.$('input[name="transferBalances"]')) && !!(await page.$('input[name="changeReason"]')));
  // اختيار الحساب الجديد في حقل الشيكات تحت التحصيل
  const comboSel = 'input[id^="f-chequesInAccountId"]';
  await page.click(comboSel, { clickCount: 3 }); await page.keyboard.press('Backspace'); await page.keyboard.type('1395'); await sleep(900); await page.keyboard.press('Enter'); await sleep(500);
  const submit = async () => { const b = await page.evaluateHandle(() => [...document.querySelectorAll('form button[type="submit"]')].find((x) => x.offsetParent !== null)); await b.asElement().click(); await sleep(1500); };
  await submit();
  v = await visibleUi();
  check('saving without transfer is refused with a translated message (server-side guard)', /بنود مفتوحة أو رصيد غير مسوّى/.test(v) && ok(await a.get(`${C}/settings`)).accounts.chequesInAccountId === seed.X.chequesIn.id, v.match(/.{0,60}مسو.{0,40}/) ? v.match(/.{0,60}مسو.{0,40}/)[0] : '');
  await page.click('input[name="transferBalances"]');
  await page.type('input[name="changeReason"]', 'فصل حساب شيكات البنك');
  await submit();
  const st = ok(await a.get(`${C}/settings`));
  await shot('p12-trs-settings-ar');
  check('documented transfer from the UI: setting changed, transfer entry posted, log recorded', st.accounts.chequesInAccountId === newChq.id
    && ok(await a.get(`${C}/settings/account-changes`)).items[0].journals.length === 1);
  check('integrity ok after the documented transfer', s.app.services.ledger.integrity().ok);

  // ── الإنجليزية LTR ──
  await page.evaluate(() => { localStorage.setItem('tayl.lang', 'en'); });
  await page.evaluate(() => { const b = [...document.querySelectorAll('button, a')].find((x) => /^(EN|English)$/i.test(x.textContent.trim())); if (b) b.click(); });
  await sleep(1200);
  if ((await page.$eval('html', (h) => h.dir)) !== 'ltr') { await page.reload({ waitUntil: 'load' }); await sleep(1500); }
  await go('controlRecon'); await shot('p12-control-recon-en');
  v = await visibleUi();
  check('English LTR: control reconciliation without raw keys', (await page.$eval('html', (h) => h.dir)) === 'ltr' && /Control account reconciliation/.test(v) && (await untranslated()).length === 0, (await untranslated()).join(','));
  // ── الهاتف ──
  await page.setViewport({ width: 390, height: 844 });
  await go('controlRecon');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  check('phone 390px: no horizontal page overflow', !overflow);
  check('no console errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await browser.close();
  await s.stop();
  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
