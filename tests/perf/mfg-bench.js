'use strict';
/*
 * قياس أداء التصنيع (المرحلة 11) — ليس ضمن npm test.
 * يرحّل دورات حقيقية عبر الخدمات نفسها (لا إدراج مباشر في جداول الحركات): 200 خامة برصيد افتتاحي عبر محرك المخزون، 50 منتجًا نصف مصنع
 * و100 منتج تام بوصفات معتمدة (آلاف سطور الوصفات، بمستويين)، ثم N أمر إنتاج: إنشاء + اعتماد (لقطة) ← صرف المعياري عبر المحرك (80٪ من الأوامر؛ الباقي مفتوح لقياس MRP) ←
 * عمالة وتحميل ← استلام (نهائي لنصف الأوامر وجزئي للباقي). بعدها يقيس: MRP متعدد المستويات لكل الأوامر المفتوحة، تقرير WIP،
 * تكلفة الأوامر، انحرافات التكلفة، لوحة المتابعة، مطابقة WIP مع الأستاذ، فحص سلامة الأستاذ (يشمل المخزون والتصنيع)، وأقصى ذاكرة.
 *   node tests/perf/mfg-bench.js [orders=2000]
 */
process.env.TAYL_TEST = '1'; process.env.TAYL_TEST_TODAY = process.env.TAYL_TEST_TODAY || '2026-11-30';
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { loadConfig } = require('../../server/core/config');
const { createApp } = require('../../server/app');
const { createLogger } = require('../../server/core/logger');

const N = Number(process.argv[2] || 2000);
let peakRss = 0;
const sample = () => { peakRss = Math.max(peakRss, process.memoryUsage().rss); };
const timed = (label, fn) => { const t0 = process.hrtime.bigint(); const r = fn(); const ms = Number(process.hrtime.bigint() - t0) / 1e6; sample(); console.log(`${label.padEnd(58)} ${ms.toFixed(1).padStart(9)} ms`); return r; };
(async () => {
  const dir = fs.mkdtempSync(path.join(process.env.TAYL_BENCH_DIR || os.tmpdir(), 'tayl-mfg-bench-'));
  const app = await createApp({ config: loadConfig({ dataDir: dir, port: 0 }), logger: createLogger({}) });
  const { db, services: S } = app;
  db.prepare("INSERT INTO company (id, name_ar, name_en, base_currency, default_language) VALUES (1, 'شركة قياس', 'Bench Co', 'EGP', 'ar')").run();
  const br = Number(db.prepare("INSERT INTO branches (code, name_ar, name_en, is_main) VALUES ('HQ', 'HQ', 'HQ', 1)").run().lastInsertRowid);
  const userId = Number(db.prepare("INSERT INTO users (username, display_name, password_hash, is_super_admin, all_branches) VALUES ('bench', 'Bench', 'scrypt$bench-not-a-real-hash', 1, 1)").run().lastInsertRowid);
  const ctx = { user: { id: userId, username: 'bench', isSuperAdmin: true }, ip: '127.0.0.1', requestId: 'bench', branchId: br,
    access: { allBranches: true, can: () => true, assertBranch() {}, branchAllowed: () => true, branchIds: () => [br], scope: () => ({ all: true, ids: null }), sqlFilter: () => ({ sql: '1 = 1', params: [] }) } };
  S.currencies.ensureBase();
  const mk = (code, cls, parent, group) => Number(db.prepare(`INSERT INTO accounts (code, name_ar, name_en, parent_id, path, level, class_code, normal_balance, is_group)
    VALUES (?, ?, ?, ?, '', ?, ?, 'debit', ?)`).run(code, code, code, parent, parent ? 2 : 1, cls, group).lastInsertRowid);
  const g = { asset: mk('1', 'asset', null, 1), liability: mk('2', 'liability', null, 1), cogs: mk('5', 'cogs', null, 1), expense: mk('6', 'expense', null, 1) };
  const A = { inv: mk('1201', 'asset', g.asset, 0), wip: mk('1210', 'asset', g.asset, 0), grni: mk('2102', 'liability', g.liability, 0), lab: mk('2120', 'liability', g.liability, 0),
    cogs: mk('5101', 'cogs', g.cogs, 0), applied: mk('5210', 'cogs', g.cogs, 0), variance: mk('5230', 'cogs', g.cogs, 0), adj: mk('6201', 'expense', g.expense, 0), abn: mk('6210', 'expense', g.expense, 0) };
  for (const a of db.prepare('SELECT id, parent_id FROM accounts').all()) db.prepare('UPDATE accounts SET path = ? WHERE id = ?').run(a.parent_id ? `/${a.parent_id}/${a.id}/` : `/${a.id}/`, a.id);
  const fy = Number(db.prepare("INSERT INTO fiscal_years (code, name_ar, name_en, start_date, end_date, period_type) VALUES ('FY2026', 'FY2026', 'FY2026', '2026-01-01', '2026-12-31', 'monthly')").run().lastInsertRowid);
  for (const p of S.fiscal.generatePeriods('2026-01-01', '2026-12-31', 'monthly')) db.prepare('INSERT INTO fiscal_periods (fiscal_year_id, seq, name_ar, name_en, start_date, end_date) VALUES (?, ?, ?, ?, ?, ?)').run(fy, p.seq, p.nameAr, p.nameEn, p.start, p.end);
  const IM = S.inventory.masters; const ID = S.inventory.documents; const MF = S.manufacturing;
  IM.saveSettings(ctx, { inventoryAccountId: A.inv, issueAccountId: A.cogs, adjustmentAccountId: A.adj });
  MF.masters.saveSettings(ctx, { wipAccountId: A.wip, laborAppliedAccountId: A.lab, overheadAppliedAccountId: A.applied, abnormalScrapAccountId: A.abn, varianceAccountId: A.variance, orderApproval: false });
  const kg = db.prepare("SELECT id FROM units WHERE code = 'KG'").get().id;
  const grp = IM.groups.create(ctx, { code: 'G', nameAr: 'G', nameEn: 'G' }).id;
  const wh = (code, t) => IM.warehouses.create(ctx, { code, nameAr: code, nameEn: code, branchId: br, whType: t }).id;
  const W = { raw: wh('RAW', 'raw'), fg: wh('FG', 'finished') };
  const item = (code, type) => IM.items.create(ctx, { code, nameAr: code, nameEn: code, groupId: grp, baseUnitId: kg, itemType: type }).id;
  const wc = MF.masters.workCenters.create(ctx, { code: 'WC1', nameAr: 'WC1', nameEn: 'WC1', branchId: br, laborRate: '50', machineRate: '20', overheadBasis: 'labor_hours', overheadRate: '15' }).id;
  const stage = MF.masters.stages.create(ctx, { code: 'S1', nameAr: 'S1', nameEn: 'S1', workCenterId: wc }).id;

  const raws = []; const semis = []; const fins = [];
  timed('setup: 200 raw + 50 semi + 100 finished items/products', () => {
    for (let i = 0; i < 200; i++) { const id = item('R' + i, 'raw_material'); raws.push(id); MF.masters.createProduct(ctx, { itemId: id, mfgRole: 'raw_material' }); }
    for (let i = 0; i < 50; i++) { const id = item('S' + i, 'semi_finished'); semis.push(id); MF.masters.createProduct(ctx, { itemId: id, mfgRole: 'semi_finished' }); }
    for (let i = 0; i < 100; i++) { const id = item('F' + i, 'finished_good'); fins.push(id); MF.masters.createProduct(ctx, { itemId: id, mfgRole: 'finished' }); }
  });
  timed('opening stock via inventory engine (250 items × 100000)', () => {
    for (const chunk of [raws.slice(0, 125), raws.slice(125), semis]) {
      const d = ID.createDraft(ctx, { docType: 'receipt', warehouseId: W.raw, docDate: '2026-11-01', counterAccountId: A.grni, lines: chunk.map((id, i) => ({ itemId: id, qty: '100000', unitCost: String(5 + (i % 7)) })) });
      ID.post(ctx, d, {});
    }
  });
  timed('BOMs: 50 semi × 10 lines + 100 finished × 20 lines (approved)', () => {
    semis.forEach((s, i) => { const b = MF.boms.create(ctx, { productItemId: s, validFrom: '2026-11-01', outputQty: '1', lines: Array.from({ length: 10 }, (_, k) => ({ itemId: raws[(i * 3 + k) % 200], qty: '0.05', scrapPct: '2' })),
      operations: [{ seq: 10, stageId: stage, laborHours: '0.02' }] }); MF.boms.approve(ctx, b); });
    fins.forEach((f, i) => { const b = MF.boms.create(ctx, { productItemId: f, validFrom: '2026-11-01', outputQty: '10', normalSpoilagePct: '3',
      lines: [...Array.from({ length: 19 }, (_, k) => ({ itemId: raws[(i * 7 + k) % 200], qty: '0.5' })), { itemId: semis[i % 50], qty: '1' }],
      operations: [{ seq: 10, stageId: stage, laborHours: '1', machineHours: '0.5' }] }); MF.boms.approve(ctx, b); });
  });
  console.log(`BOM lines: ${db.prepare('SELECT count(*) c FROM mfg_bom_lines').get().c}`);
  const orders = [];
  timed(`${N} orders: create+approve (snapshot + standard cost)`, () => {
    for (let i = 0; i < N; i++) orders.push(MF.orders.create(ctx, { branchId: br, productItemId: fins[i % 100], qtyRequired: '10', orderDate: '2026-11-10', dueDate: i % 5 ? '2026-12-31' : '2026-11-20', sourceWarehouseId: W.raw, outputWarehouseId: W.fg }));
  });
  const run = orders.filter((_, i) => i % 5 !== 4);
  timed(`${run.length} material issues (20 lines each, inventory engine)`, () => {
    for (const id of run) { const d = MF.execution.createMaterialDoc(ctx, 'issue', { orderId: id, docDate: '2026-11-10', fromStandard: true }); MF.execution.postMaterialDoc(ctx, d, {}); }
  });
  timed(`${run.length} labor/machine time entries (journal + overhead)`, () => {
    for (const id of run) { const op = MF.orders.operationsOf(id)[0]; MF.execution.createTime(ctx, { orderId: id, operationId: op.id, entryDate: '2026-11-10', laborHours: '1.1', machineHours: '0.5' }); }
  });
  timed(`${run.length} production receipts (half final, half partial)`, () => {
    run.forEach((id, i) => MF.costing.createReceipt(ctx, { orderId: id, receiptDate: '2026-11-10', isFinal: i % 2 === 0, lines: i % 2 === 0 ? [{ qty: '9.5' }, { qty: '0.5', quality: 'damaged' }] : [{ qty: '4' }] }));
  });
  console.log(`rows: inv_moves=${db.prepare('SELECT count(*) c FROM inv_moves').get().c} gl_entries=${db.prepare('SELECT count(*) c FROM gl_entries').get().c} mfg_wip_moves=${db.prepare('SELECT count(*) c FROM mfg_wip_moves').get().c}`);
  const R = MF.reports;
  const mrp = timed('MRP: all open orders, multi-level', () => MF.orders.mrp(ctx, {}));
  console.log(`  MRP rows: ${mrp.rows.length}`);
  timed('report: wip (as of)', () => R.run(ctx, 'wip', { asOf: '2026-11-30' }));
  timed('report: open-orders', () => R.run(ctx, 'open-orders', {}));
  timed('report: order-cost (all orders)', () => R.run(ctx, 'order-cost', {}));
  timed('report: cost-variances (all orders)', () => R.run(ctx, 'cost-variances', {}));
  timed('report: product-cost', () => R.run(ctx, 'product-cost', {}));
  timed('dashboard summary', () => R.summary(ctx, { from: '2026-11-01', to: '2026-11-30' }));
  const rec = timed('report: WIP reconciliation with ledger', () => R.run(ctx, 'reconciliation', {}));
  const integ = timed('ledger integrity (incl. inventory + manufacturing)', () => S.ledger.integrity());
  console.log(`reconciled=${rec.reconciled} integrity=${integ.ok} peakRSS=${(peakRss / 1048576).toFixed(0)} MB dbSize=${(fs.statSync(path.join(dir, 'tayl.db')).size / 1048576).toFixed(1)} MB`);
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(rec.reconciled && integ.ok ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
