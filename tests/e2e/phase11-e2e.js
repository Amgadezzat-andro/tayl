'use strict';
/*
 * اختبار المرحلة 11 بمتصفح حقيقي (Chrome headless): مجموعة «التصنيع والتكاليف» بشاشاتها الـ21؛ إضافة مركز إنتاج من الواجهة، اعتماد أمر إنتاج،
 * ترحيل إذن صرف خامات، تفاصيل الأمر والاستلام، كل التقارير الثلاثين من مركز التقارير، اللوحة من البيانات الفعلية، العربية RTL والإنجليزية LTR
 * بلا مفاتيح ظاهرة، نطاق الفرع، الهاتف، ولا أخطاء في الـ console. بيانات اختبارية فقط على قاعدة مؤقتة. التشغيل:
 *   PUPPETEER_PATH=<dir>/node_modules/puppeteer-core CHROME_PATH=/usr/bin/google-chrome node tests/e2e/phase11-e2e.js . ./e2e-shots
 */
process.env.TAYL_TEST = '1'; process.env.TAYL_TEST_TODAY = process.env.TAYL_TEST_TODAY || '2026-11-30';
const path = require('node:path');
const fs = require('node:fs');
const puppeteer = require(process.env.PUPPETEER_PATH || 'puppeteer-core');
const PROJECT = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
const OUT = path.resolve(process.argv[3] || 'e2e-shots');
const { startReady, makeUser, ADMIN } = require(path.join(PROJECT, 'tests/helpers'));
const { ok } = require(path.join(PROJECT, 'tests/ledger-helpers'));
const { seedMfg, approvedOrder, postMaterial, key, B } = require(path.join(PROJECT, 'tests/mfg-helpers'));

const results = [];
const check = (n, pass, extra = '') => { results.push({ n, ok: !!pass }); console.log((pass ? 'PASS ' : 'FAIL ') + n + (extra ? ' — ' + extra : '')); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const s = await startReady();
  const seed = await seedMfg(s, { approvals: true });
  const a = s.admin;
  // بيانات: أمر شراب منفّذ بالكامل، أمر عصير منفّذ باستلامين، مسودة أمر، أمر معتمد بمسودة صرف، تكاليف فعلية
  const o1 = await approvedOrder(s, seed, { productItemId: seed.I.syrup.id, qtyRequired: '50', outputWarehouseId: seed.W.raw.id });
  await postMaterial(s, { orderId: o1.id, docDate: '2026-11-02', fromStandard: true });
  ok(await a.post(`${B}/time`, { orderId: o1.id, operationId: o1.operations[0].id, entryDate: '2026-11-02', laborHours: '5', idempotencyKey: key() }));
  ok(await a.post(`${B}/receipts`, { orderId: o1.id, receiptDate: '2026-11-03', isFinal: true, lines: [{ qty: '50' }], idempotencyKey: key() }));
  const o2 = await approvedOrder(s, seed, { qtyRequired: '100', dueDate: '2026-11-20' });
  await postMaterial(s, { orderId: o2.id, docDate: '2026-11-04', fromStandard: true });
  ok(await a.post(`${B}/time`, { orderId: o2.id, operationId: o2.operations[0].id, entryDate: '2026-11-04', laborHours: '22', machineHours: '10', idempotencyKey: key() }));
  const r2 = ok(await a.post(`${B}/receipts`, { orderId: o2.id, receiptDate: '2026-11-05', lines: [{ qty: '40' }, { qty: '2', quality: 'damaged' }, { kind: 'by_product', itemId: seed.I.pulp.id, qty: '4' }], idempotencyKey: key() }));
  const draftOrder = ok(await a.post(`${B}/orders`, { branchId: seed.hq.id, productItemId: seed.I.juice.id, qtyRequired: '20', orderDate: '2026-11-10', sourceWarehouseId: seed.W.raw.id, outputWarehouseId: seed.W.fg.id }));
  const o3 = await approvedOrder(s, seed, { qtyRequired: '10' });
  const issueDraft = ok(await a.post(`${B}/materials`, { orderId: o3.id, docDate: '2026-11-08', lines: [{ orderMaterialId: o3.materials[1].id, qty: '10' }] }));
  ok(await a.post(`${B}/overhead`, { branchId: seed.hq.id, workCenterId: seed.WC.fill.id, entryDate: '2026-11-05', category: 'electricity', amount: '600', idempotencyKey: key() }));
  ok(await a.post(`${B}/work-centers`, { code: 'WC-ALX', nameAr: 'مركز الإسكندرية', nameEn: 'Alex center', branchId: seed.alx.id, laborRate: '10' }));
  const viewer = await makeUser(s, { username: 'alxmfg', permissions: ['manufacturing.view', 'mfg_orders.view', 'mfg_work_centers.view', 'mfg_reports.view'], branchIds: [seed.alx.id] });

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
  const untranslated = async (p = page) => { const v = await visibleUi(p); return (v.match(/\b(nav|common|mfg|err|val|ledger|fs|perm|audit|inv)\.[a-zA-Z_.-]+\b/g) || []).concat(v.match(/\b(null|undefined|NaN)\b/g) || []); };
  const clickText = async (txt, p = page) => {
    const h = await p.evaluateHandle((x) => [...document.querySelectorAll('button, a.btn')].find((b) => b.textContent.trim() === x && b.offsetParent !== null), txt);
    if (!h.asElement()) throw new Error('no button ' + txt);
    await h.asElement().click();
  };
  const login = async (p, u, pw) => {
    await p.goto(s.base, { waitUntil: 'load' });
    await p.waitForSelector('input[name="username"]', { visible: true });
    await p.type('input[name="username"]', u); await p.type('input[name="password"]', pw);
    await p.keyboard.press('Enter');
    await p.waitForSelector('#nav .nav-item', { visible: true });
  };
  const combo = async (selector, text) => { await page.click(selector); await page.keyboard.type(text); await sleep(900); await page.keyboard.press('Enter'); await sleep(500); };
  const SCREENS = ['mfgDashboard', 'mfgProducts', 'mfgBoms', 'mfgBom', 'mfgStages', 'mfgWorkCenters', 'mfgOrders', 'mfgOrder', 'mfgMrp', 'mfgIssues', 'mfgReturns', 'mfgLabor', 'mfgOverhead',
    'mfgAllocations', 'mfgWip', 'mfgReceipts', 'mfgScrap', 'mfgCosting', 'mfgVariances', 'mfgSettings', 'mfgReports'];
  const DETAILS = [`mfgOrder?id=${o2.id}`, `mfgOrder?id=${draftOrder.id}`, `mfgBom?id=${seed.BM.juice.id}`, `mfgReceipt?id=${r2.id}`, `mfgMaterial?id=${issueDraft.id}`, `mfgCosting?id=${o2.id}`, `mfgVariances?id=${o2.id}`];

  await login(page, ADMIN.username, ADMIN.password);
  const groups = await page.$$eval('#nav h3', (h) => h.map((x) => x.textContent.trim()));
  const navItems = await page.$$eval('#nav a.nav-item', (x) => x.map((y) => y.getAttribute('href')));
  check('nav: «التصنيع والتكاليف» group with its 21 screens', groups.includes('التصنيع والتكاليف') && SCREENS.every((n) => navItems.includes('#/' + n)), SCREENS.filter((n) => !navItems.includes('#/' + n)).join(','));
  const bad = [];
  for (const n of [...SCREENS, ...DETAILS]) { await go(page, n); const u = await untranslated(); if (u.length) bad.push(`${n}: ${u.slice(0, 3).join(',')}`); }
  check('all 21 manufacturing screens and 7 document screens render in Arabic without raw keys/null/undefined', bad.length === 0, bad.join(' | '));
  check('RTL in Arabic', (await page.$eval('html', (h) => h.dir)) === 'rtl');
  await go(page, 'mfgDashboard'); await page.waitForSelector('.stat-value', { visible: true }); await sleep(500); await shot(page, 'p11-dashboard-ar');
  const dash = await visibleUi();
  check('dashboard: figures from the database (90 units produced; open/late orders)', dash.includes('90.000') && /أوامر متأخرة/.test(dash) && /أكثر المنتجات إنتاجًا/.test(dash), dash.slice(0, 240).replace(/\s+/g, ' '));

  // ── مركز إنتاج من الواجهة ──
  await go(page, 'mfgWorkCenters');
  await clickText('مركز إنتاج جديد'); await sleep(700);
  await page.type('.modal input[name="code"], dialog input[name="code"]', 'WC-UI');
  await page.type('.modal input[name="nameAr"], dialog input[name="nameAr"]', 'مركز من الواجهة');
  await page.type('.modal input[name="nameEn"], dialog input[name="nameEn"]', 'UI center');
  await page.$eval('.modal input[name="laborRate"], dialog input[name="laborRate"]', (x) => { x.value = ''; });
  await page.type('.modal input[name="laborRate"], dialog input[name="laborRate"]', '35.5');
  await combo('.modal input[id^="f-costCenterId"], dialog input[id^="f-costCenterId"]', 'CC-FAC');
  const save = await page.evaluateHandle(() => [...document.querySelectorAll('.modal button[type="submit"], dialog button[type="submit"]')].pop());
  await save.asElement().click(); await sleep(1500);
  const wcu = s.app.db.prepare("SELECT * FROM mfg_work_centers WHERE code = 'WC-UI'").get();
  check('work center created from the UI (labor rate, cost center)', wcu && wcu.labor_rate === '35.5' && wcu.cost_center_id === seed.ccF.id, JSON.stringify(wcu || {}));

  // ── اعتماد أمر من الواجهة: لقطة الوصفة ──
  await go(page, `mfgOrder?id=${draftOrder.id}`);
  await clickText('اعتماد'); await sleep(1800);
  const ad = ok(await a.get(`${B}/orders/${draftOrder.id}`));
  await shot(page, 'p11-order-ar');
  check('order approved from the UI: number, BOM snapshot (2 materials) and standard cost', ad.status === 'approved' && /^MPO/.test(ad.number) && ad.materials.length === 2 && ad.stdUnitCost);
  // ── ترحيل إذن صرف من الواجهة ──
  await go(page, `mfgMaterial?id=${issueDraft.id}`);
  await clickText('ترحيل'); await sleep(1800);
  const di = ok(await a.get(`${B}/materials/${issueDraft.id}`));
  check('material issue posted from the UI through the inventory engine (value 20, inventory doc)', di.status === 'posted' && di.totalValue === '20' && di.inventoryDoc && /^IIS/.test(di.inventoryDoc.number), `${di.status} ${di.totalValue}`);
  // ── تفاصيل الاستلام والقيد ──
  await go(page, `mfgReceipt?id=${r2.id}`); await shot(page, 'p11-receipt-ar');
  const rv = await visibleUi();
  // WIP 2,900 (مواد 1,060 + عمالة الخلط 1,100 + تشغيل 300 + تحميل 440) × 42/100 = 1,218؛ ناقص اللب 6 ÷ 40 = 30.3
  check('receipt screen shows cost breakdown (WIP 2,900.00, relieved 1,218.00, unit cost 30.3000)', rv.includes('2,900.00') && rv.includes('1,218.00') && rv.includes('30.3000'));
  await go(page, `mfgVariances?id=${o2.id}`); await shot(page, 'p11-variances-ar');
  check('variance screen separates price, quantity, rate and efficiency', /انحراف سعر المواد/.test(await visibleUi()) && /انحراف كفاءة العمالة/.test(await visibleUi()));

  // ── كل التقارير من المركز ──
  const meta = ok(await a.get(`${B}/meta`));
  const rbad = [];
  for (const r of meta.reports) {
    await go(page, `mfgReports?report=${r}`);
    const u = await untranslated();
    if (u.length || !(await page.$('#page table'))) rbad.push(`${r}: ${u.slice(0, 2).join(',')}`);
  }
  check(`all ${meta.reports.length} reports render from the report centre without raw keys`, rbad.length === 0, rbad.join(' | '));
  await go(page, 'mfgReports?report=reconciliation'); await shot(page, 'p11-reconciliation-ar');
  check('reconciliation report states WIP subledger agrees with the ledger', /دفتر WIP مطابق للأستاذ/.test(await visibleUi()));

  // ── الإنجليزية LTR ──
  await page.click('#lang-toggle'); await sleep(1500);
  const bad2 = [];
  for (const n of [...SCREENS, ...DETAILS]) { await go(page, n); const u = await untranslated(); if (u.length) bad2.push(`${n}: ${u.slice(0, 3).join(',')}`); }
  check('English: all manufacturing screens LTR without raw keys', (await page.$eval('html', (h) => h.dir)) === 'ltr' && bad2.length === 0, bad2.join(' | '));
  await go(page, `mfgOrder?id=${o2.id}`); await shot(page, 'p11-order-en');
  await page.click('#lang-toggle'); await sleep(1200);

  // ── الهاتف ──
  await page.setViewport({ width: 390, height: 844 });
  const overflow = [];
  for (const n of ['mfgDashboard', 'mfgOrders', 'mfgSettings', 'mfgMrp']) { await go(page, n); const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth); if (w > 2) overflow.push(`${n}:${w}`); }
  check('phone 390px: no horizontal page overflow', overflow.length === 0, overflow.join(','));
  await shot(page, 'p11-phone');
  await page.setViewport({ width: 1440, height: 950 });

  // ── نطاق الفرع ──
  const ctx2 = await browser.createBrowserContext(); const p2 = await ctx2.newPage(); watch(p2);
  await login(p2, 'alxmfg', viewer.password);
  await p2.evaluate(() => { location.hash = '#/mfgOrders'; }); await sleep(1500);
  const vt = await visibleUi(p2);
  const btns = await p2.$$eval('.page-head button', (b) => b.map((x) => x.textContent).join(' '));
  await p2.evaluate(() => { location.hash = '#/mfgWorkCenters'; }); await sleep(1500);
  const wcRows = await p2.$$eval('#page table tbody tr', (r) => r.map((x) => x.textContent));
  check('branch scope: Alexandria user sees no HQ orders, only the Alexandria work center, no create buttons', !vt.includes(o2.number) && !/جديد/.test(btns)
    && wcRows.length === 1 && wcRows[0].includes('WC-ALX'), JSON.stringify(wcRows).slice(0, 200));
  await ctx2.close();

  check('no console errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await browser.close();
  await s.stop();
  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
