'use strict';
/*
 * اختبار v1.3.0 بمتصفح حقيقي (Chrome headless) على قاعدة مؤقتة:
 *  - رد مبلغ لعميل من الواجهة فعليًا (اختيار الخزينة، تحميل الأرصدة القابلة للرد، المبلغ، السبب، ترحيل) ثم عرض المستند المرحّل؛
 *  - شاشات رد العملاء واسترداد الموردين (قائمة/عرض)، ونموذج دفعة المورد بحقول الشيك المؤجل (B6)؛
 *  - العربية RTL والإنجليزية LTR بلا مفاتيح ظاهرة، الهاتف بلا تمدد أفقي، ولا أخطاء console؛ وفحص السلامة بعد العمليات.
 * التشغيل:
 *   PUPPETEER_PATH=<dir>/node_modules/puppeteer-core CHROME_PATH=/usr/bin/google-chrome node tests/e2e/phase13-e2e.js . ./e2e-shots
 */
process.env.TAYL_TEST = '1'; process.env.TAYL_TEST_TODAY = process.env.TAYL_TEST_TODAY || '2026-11-30';
const path = require('node:path');
const fs = require('node:fs');
const puppeteer = require(process.env.PUPPETEER_PATH || 'puppeteer-core');
const PROJECT = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
const OUT = path.resolve(process.argv[3] || 'e2e-shots');
const { startReady, ADMIN } = require(path.join(PROJECT, 'tests/helpers'));
const { ok } = require(path.join(PROJECT, 'tests/ledger-helpers'));
const { seedSal, B: SB, key } = require(path.join(PROJECT, 'tests/sal-helpers'));

const results = [];
const check = (n, pass, extra = '') => { results.push({ n, ok: !!pass }); console.log((pass ? 'PASS ' : 'FAIL ') + n + (extra ? ' — ' + extra : '')); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const s = await startReady();
  const seed = await seedSal(s);
  const a = s.admin;
  const rc = ok(await a.post(`${SB}/receipts`, { customerId: seed.CU.local.id, treasuryId: seed.TR.cash.id, receiptDate: '2026-11-02', method: 'cash', amount: '500' }));
  ok(await a.post(`${SB}/receipts/${rc.id}/post`, { idempotencyKey: key() }));
  const adv = ok(await a.post('/api/purchasing/payments', { supplierId: seed.S.local.id, branchId: seed.hq.id, treasuryId: seed.TR.cash.id, payDate: '2026-11-05', amount: '300', advanceReason: 'مقدم توريد', allocations: [] }));
  ok(await a.post(`/api/purchasing/payments/${adv.id}/post`, { idempotencyKey: key() }));
  const prf = ok(await a.post('/api/purchasing/refunds', { supplierId: seed.S.local.id, treasuryId: seed.TR.cash.id, refundDate: '2026-11-10', method: 'cash', reason: 'استرداد جزء من المقدم', lines: [{ paymentId: adv.id, amount: '100' }] }));
  ok(await a.post(`/api/purchasing/refunds/${prf.id}/post`, { idempotencyKey: key() }));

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
  const untranslated = async () => { const v = await visibleUi(); return (v.match(/\b(nav|common|sal|pur|trs|inv|err|val|ledger|fs|perm|audit|print)\.[a-zA-Z_.-]+\b/g) || []).concat(v.match(/\b(null|undefined|NaN)\b/g) || []); };
  const clickText = async (txt) => {
    const h = await page.evaluateHandle((x) => [...document.querySelectorAll('button, a.btn')].find((b) => b.textContent.trim() === x && b.offsetParent !== null), txt);
    if (!h.asElement()) throw new Error('no button ' + txt);
    await h.asElement().click();
  };
  const confirmModal = async () => {
    await sleep(500);
    const yes = await page.evaluateHandle(() => [...document.querySelectorAll('.modal button, dialog button')].find((b) => /تأكيد|Confirm|موافق|OK/.test(b.textContent) && b.offsetParent !== null));
    if (yes.asElement()) await yes.asElement().click();
    await sleep(2000);
  };
  await page.goto(s.base, { waitUntil: 'load' });
  await page.waitForSelector('input[name="username"]', { visible: true });
  await page.type('input[name="username"]', ADMIN.username); await page.type('input[name="password"]', ADMIN.password);
  await page.keyboard.press('Enter');
  await page.waitForSelector('#nav .nav-item', { visible: true });

  const navItems = await page.$$eval('#nav a.nav-item', (x) => x.map((y) => y.getAttribute('href')));
  check('nav: customer refunds and supplier refunds present', navItems.includes('#/salRefunds') && navItems.includes('#/purRefunds'));
  check('RTL in Arabic', (await page.$eval('html', (h) => h.dir)) === 'rtl');

  // ── رد مبلغ لعميل من الواجهة ──
  await go(`salRefund?customerId=${seed.CU.local.id}`); await sleep(800);
  let v = await visibleUi();
  check('refund editor: refundable sources loaded for the customer', /تحصيل غير مخصص/.test(v) && /500/.test(v), v.slice(0, 160).replace(/\s+/g, ' '));
  const trs = await page.$('input.cb-input[aria-label="الخزينة/البنك"]');
  await trs.click(); await page.keyboard.type('CASH-HQ'); await sleep(900); await page.keyboard.press('Enter'); await sleep(500);
  const reasonIn = await page.evaluateHandle(() => { const f = [...document.querySelectorAll('.field')].find((x) => /سبب الرد/.test(x.textContent)); return f && f.querySelector('input'); });
  await reasonIn.asElement().type('دفعة زائدة — رد من الواجهة');
  await page.type('input.num[inputmode="decimal"]', '200');
  await shot('p13-sal-refund-editor-ar');
  check('refund editor renders without raw keys/null/undefined', (await untranslated()).length === 0, (await untranslated()).join(','));
  await clickText('ترحيل'); await confirmModal();
  const list = ok(await a.get(`${SB}/refunds`)).items;
  const posted = list.find((x) => x.status === 'posted');
  check('customer refund posted from the UI (200 of 500, treasury voucher number)', posted && posted.amount === '200' && /^PAY-/.test(posted.number), JSON.stringify(list.map((x) => [x.status, x.amount, x.number])));
  v = await visibleUi(); await shot('p13-sal-refund-view-ar');
  check('posted refund view shows the GL lines and the source', /الصندوق/.test(v) && /RCV-/.test(v) && (await untranslated()).length === 0, (await untranslated()).join(','));
  check('integrity ok after UI refund', s.app.services.ledger.integrity().ok);

  // ── الشاشات الجديدة ──
  const SCREENS = ['salRefunds', 'purRefunds', `purRefund?id=${prf.id}`, 'purRefund', 'purPayment', 'controlRecon'];
  const raw = {};
  for (const r of SCREENS) { await go(r); const u = await untranslated(); if (u.length) raw[r] = u; await shot('p13-' + r.replace(/[?=]/g, '_') + '-ar'); }
  check('new screens (AR) render without raw keys', Object.keys(raw).length === 0, JSON.stringify(raw));
  await go('purPayment');
  v = await visibleUi();
  check('supplier payment form shows deferred-cheque fields (B6)', /رقم الشيك/.test(v) && /استحقاق الشيك/.test(v));

  // ── الإنجليزية LTR ──
  await page.evaluate(() => { localStorage.setItem('tayl.lang', 'en'); });
  await page.evaluate(() => { const b = [...document.querySelectorAll('button, a')].find((x) => /^(EN|English)$/i.test(x.textContent.trim())); if (b) b.click(); });
  await sleep(1200);
  if ((await page.$eval('html', (h) => h.dir)) !== 'ltr') { await page.reload({ waitUntil: 'load' }); await sleep(1500); }
  const rawEn = {};
  for (const r of ['salRefunds', `salRefund?id=${posted ? posted.id : 1}`, `salRefund?customerId=${seed.CU.local.id}`, 'purRefunds', `purRefund?id=${prf.id}`, 'purPayment']) {
    await go(r); const u = await untranslated(); if (u.length) rawEn[r] = u; await shot('p13-' + r.replace(/[?=]/g, '_') + '-en');
  }
  check('English LTR: new screens without raw keys', (await page.$eval('html', (h) => h.dir)) === 'ltr' && Object.keys(rawEn).length === 0, JSON.stringify(rawEn));
  // ── الهاتف ──
  await page.setViewport({ width: 390, height: 844 });
  const over = [];
  for (const r of ['salRefunds', `salRefund?customerId=${seed.CU.local.id}`, 'purPayment']) { await go(r); if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)) over.push(r); }
  await shot('p13-phone-refund-en');
  check('phone 390px: no horizontal page overflow', over.length === 0, over.join(','));
  check('no console errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await browser.close();
  await s.stop();
  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
