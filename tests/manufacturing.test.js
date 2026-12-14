'use strict';
/*
 * اختبارات المرحلة 11 (التصنيع ومحاسبة التكاليف الصناعية) على SQLite حقيقية وعبر HTTP، بالبيانات الاختبارية فقط (قاعدة مؤقتة).
 * تغطي: دليل المنتجات ومراكز الإنتاج والمراحل، الوصفات وإصداراتها والسريان والدورات واللقطة التاريخية، أوامر الإنتاج ودورتها،
 * الصرف والمرتجع وFEFO والدفعات ومنع الصرف الزائد والتكرار والتزامن، العمالة والتحميل المعياري والتكاليف الفعلية والتوزيع،
 * محرك التكلفة (الجزئي والنهائي والثانوي والمشترك والهالك الطبيعي وغير الطبيعي ونصف المصنع)، الانحرافات، الإقفال وإعادة الفتح،
 * المحاسبة (الاتزان، المصدر، المطابقة، العكس، الفترات المغلقة)، الصلاحيات ونطاق الفروع والتدقيق، التقارير، والتكامل مع المبيعات.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startReady, makeUser } = require('./helpers');
const { ok } = require('./ledger-helpers');
const { seedMfg, approvedOrder, postMaterial, gl, pool, wip, key, B, postNewDoc } = require('./mfg-helpers');

const E = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);
const integrity = (s) => { const r = s.app.services.ledger.integrity(); assert.equal(r.ok, true, JSON.stringify(r.problems.slice(0, 5))); };
const recon = async (s) => { const r = ok(await s.admin.get(`${B}/reports/reconciliation`)); assert.equal(r.reconciled, true, JSON.stringify(r.rows.filter((x) => x.status === 'difference'))); return r; };
const D = (s) => s.app.services.decimal;
const time = (s, order, op, extra = {}) => s.admin.post(`${B}/time`, { orderId: order.id, operationId: op.id, entryDate: '2026-11-04', idempotencyKey: key(), ...extra });
const receipt = (s, body, client = s.admin) => client.post(`${B}/receipts`, { receiptDate: '2026-11-06', idempotencyKey: key(), ...body });

/** دورة كاملة قياسية: أمر شراب 50 ثم أمر عصير 100 (صرف + عمالة + استلامان). تُستخدم في عدة اختبارات. */
async function fullCycle(s, seed) {
  const a = s.admin;
  const o1 = await approvedOrder(s, seed, { productItemId: seed.I.syrup.id, qtyRequired: '50', outputWarehouseId: seed.W.raw.id });
  await postMaterial(s, { orderId: o1.id, docDate: '2026-11-02', fromStandard: true });
  ok(await a.post(`${B}/time`, { orderId: o1.id, operationId: o1.operations[0].id, entryDate: '2026-11-02', laborHours: '5', idempotencyKey: key() }));
  const r1 = ok(await receipt(s, { orderId: o1.id, receiptDate: '2026-11-03', isFinal: true, lines: [{ qty: '50' }] }));
  const o2 = await approvedOrder(s, seed, { qtyRequired: '100' });
  const i2 = await postMaterial(s, { orderId: o2.id, docDate: '2026-11-04', fromStandard: true });
  const [mix, fill] = o2.operations;
  ok(await time(s, o2, mix, { laborHours: '22', machineHours: '10' }));
  ok(await time(s, o2, fill, { laborHours: '9' }));
  const r2 = ok(await receipt(s, { orderId: o2.id, receiptDate: '2026-11-05', lines: [{ qty: '40' }, { qty: '2', quality: 'damaged' }, { kind: 'by_product', itemId: seed.I.pulp.id, qty: '4' }] }));
  const r3 = ok(await receipt(s, { orderId: o2.id, receiptDate: '2026-11-06', isFinal: true, lines: [{ qty: '50' }, { qty: '8', quality: 'damaged' }, { kind: 'by_product', itemId: seed.I.pulp.id, qty: '5' }] }));
  return { o1, r1, o2, i2, r2, r3 };
}

test('م11 — 1. دليل المنتجات الصناعية ومراكز الإنتاج والمراحل: ربط بالأصناف القائمة بلا تكرار، الحسابات، التحقق والإيقاف', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedMfg(s); const a = s.admin;
  // الربط يقرأ الوحدة والتحويلات والمجموعة والتقييم وحساب المخزون من دليل المخزون (لا تكرار)
  const sugar = ok(await a.get(`${B}/products/${seed.P.sugar.id}`));
  assert.equal(sugar.code, 'SUGAR'); assert.equal(sugar.baseUnit.code, 'KG'); assert.equal(sugar.valuationMethod, 'moving_average');
  assert.equal(sugar.inventoryAccount.code, '1201'); assert.equal(sugar.wipAccount.code, '1210'); assert.ok(sugar.wipAccountInherited);
  assert.ok(sugar.conversions.some((c) => c.code === 'BOX' && c.factor === '25'));
  assert.equal(E(await a.post(`${B}/products`, { itemId: seed.I.sugar.id, mfgRole: 'raw_material' })), 'PRODUCT_EXISTS');
  assert.equal(E(await a.post(`${B}/products`, { itemId: seed.I.service.id, mfgRole: 'auxiliary' })), 'ITEM_NOT_STOCK');
  assert.equal(E(await a.post(`${B}/products`, { itemId: seed.I.milk.id, mfgRole: 'raw_material', wipAccountId: seed.SA.outVat.id })), 'ACCOUNT_CLASS_NOT_ALLOWED');
  assert.equal(E(await a.post(`${B}/products`, { itemId: seed.I.milk.id, mfgRole: 'nope' })), 'VALIDATION');
  const milk = ok(await a.post(`${B}/products`, { itemId: seed.I.milk.id, mfgRole: 'auxiliary', standardCost: '3.25' }));
  assert.equal(milk.standardCost, '3.25'); assert.ok(milk.trackBatches);
  assert.equal(ok(await a.put(`${B}/products/${milk.id}`, { mfgRole: 'raw_material' })).mfgRole, 'raw_material');
  assert.equal(ok(await a.post(`${B}/products/${milk.id}/status`, { active: false })).isActive, false);
  assert.equal(ok(await a.get(`${B}/products?role=finished`)).items.length, 1);
  // مركز الإنتاج: مركز تكلفة قائم، ومعدل تحميل بلا أساس مرفوض
  assert.equal(E(await a.post(`${B}/work-centers`, { code: 'WC-X', nameAr: 'س', nameEn: 'x', branchId: seed.hq.id, overheadBasis: 'none', overheadRate: '5' })), 'VALIDATION');
  assert.equal(E(await a.post(`${B}/work-centers`, { code: 'WC-MIX', nameAr: 'س', nameEn: 'x', branchId: seed.hq.id })), 'DUPLICATE');
  const wc = ok(await a.get(`${B}/work-centers/${seed.WC.mix.id}`));
  assert.equal(wc.costCenter.code, 'CC-FAC'); assert.equal(wc.overheadBasis, 'labor_hours');
  const st = ok(await a.get(`${B}/stages?limit=50`)).items.map((x) => x.code);
  assert.deepEqual(st, ['MIX', 'FILL']);
  // مركز مستخدم لا يُحذف
  assert.equal((await a.del(`${B}/work-centers/${seed.WC.mix.id}`)).status, 409);
  // لا منح افتراضي لأي دور
  assert.equal(s.app.db.prepare("SELECT count(*) n FROM role_permissions WHERE permission LIKE 'mfg%' OR permission LIKE 'manufacturing%'").get().n, 0);
});

test('م11 — 2. الوصفات: المسودة والاعتماد والتجميد والتكرار والدورات والإصدارات والنسخ والمقارنة والسريان والإيقاف والتفجير', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedMfg(s); const a = s.admin;
  const v1 = seed.BM.juice;
  assert.equal(v1.status, 'approved'); assert.equal(v1.version, 1); assert.equal(v1.lines.length, 2); assert.equal(v1.outputs[0].kind, 'by_product');
  // المعتمد لا يُعدَّل (الخادم وtrigger القاعدة)
  assert.equal(E(await a.put(`${B}/boms/${v1.id}`, { outputQty: '20' })), 'BOM_NOT_DRAFT');
  assert.throws(() => s.app.db.prepare("INSERT INTO mfg_bom_lines (bom_id, line_no, item_id, qty, unit_id, factor, base_qty) VALUES (?, 9, ?, '1', ?, '1', '1')").run(v1.id, seed.I.sugar.id, seed.U.KG), /draft only/);
  assert.throws(() => s.app.db.prepare("UPDATE mfg_boms SET output_qty = '99' WHERE id = ?").run(v1.id), /frozen/);
  // تكرار المادة لنفس المرحلة
  const base = { productItemId: seed.I.juice.id, validFrom: '2026-06-01', outputQty: '10' };
  assert.equal(E(await a.post(`${B}/boms`, { ...base, lines: [{ itemId: seed.I.bottle.id, qty: '5' }, { itemId: seed.I.bottle.id, qty: '5' }] })), 'BOM_DUPLICATE_LINE');
  // دورة مباشرة وغير مباشرة (الشراب يحتاج العصير والعصير يحتاج الشراب)
  assert.equal(E(await a.post(`${B}/boms`, { ...base, lines: [{ itemId: seed.I.juice.id, qty: '1' }] })), 'BOM_CYCLE');
  const cyc = await a.post(`${B}/boms`, { productItemId: seed.I.syrup.id, validFrom: '2026-06-01', outputQty: '1', lines: [{ itemId: seed.I.juice.id, qty: '1' }] });
  assert.equal(E(cyc), 'BOM_CYCLE'); assert.deepEqual(cyc.body.error.details.path, ['SYRUP', 'JUICE', 'SYRUP']);
  // منتج غير صناعي / خامة لا تقبل وصفة
  assert.equal(E(await a.post(`${B}/boms`, { productItemId: seed.I.sugar.id, validFrom: '2026-06-01', outputQty: '1', lines: [{ itemId: seed.I.bottle.id, qty: '1' }] })), 'NOT_PRODUCIBLE');
  // نسخ لإصدار جديد مسودة، تعديله، مقارنته، واعتماده يقفل سريان السابق
  const v2 = ok(await a.post(`${B}/boms/${v1.id}/copy`, { validFrom: '2026-12-01' }));
  assert.equal(v2.version, 2); assert.equal(v2.status, 'draft'); assert.equal(v2.copiedFrom.version, 1);
  const v2b = ok(await a.put(`${B}/boms/${v2.id}`, { lines: [{ itemId: seed.I.syrup.id, qty: '6', stageId: seed.ST.mix.id }, { itemId: seed.I.bottle.id, qty: '10', stageId: seed.ST.fill.id, scrapPct: '1' }] }));
  assert.equal(v2b.lines[0].qty, '6');
  const cmp = ok(await a.get(`${B}/boms/compare?a=${v1.id}&b=${v2.id}`));
  const syr = cmp.rows.find((r) => r.item.code === 'SYRUP');
  assert.equal(syr.perUnitA, '0.5'); assert.equal(syr.perUnitB, '0.6'); assert.equal(syr.change, 'changed');
  assert.equal(cmp.rows.find((r) => r.item.code === 'BOTTLE').perUnitB, '1.01');
  ok(await a.post(`${B}/boms/${v2.id}/approve`, {}));
  assert.equal(ok(await a.get(`${B}/boms/${v1.id}`)).validTo, '2026-11-30');
  assert.equal(s.app.services.manufacturing.boms.effective(seed.I.juice.id, '2026-11-15').version, 1);
  assert.equal(s.app.services.manufacturing.boms.effective(seed.I.juice.id, '2026-12-02').version, 2);
  // تداخل غير قابل للحل تلقائيًا
  const v3 = ok(await a.post(`${B}/boms/${v1.id}/copy`, { validFrom: '2026-05-01' }));
  assert.equal(E(await a.post(`${B}/boms/${v3.id}/approve`, {})), 'BOM_VALIDITY_OVERLAP');
  // سياسة المعتمِد غير المنشئ
  ok(await a.put(`${B}/settings`, { approverMustDiffer: true }));
  assert.equal(E(await a.post(`${B}/boms/${v3.id}/approve`, {})), 'APPROVER_MUST_DIFFER');
  // الإيقاف بسبب، والتاريخ والسجل
  assert.equal(E(await a.post(`${B}/boms/${v2.id}/deactivate`, {})), 'VALIDATION');
  assert.equal(ok(await a.post(`${B}/boms/${v2.id}/deactivate`, { reason: 'إصدار غير مستخدم' })).status, 'inactive');
  const h = ok(await a.get(`${B}/boms/${v2.id}`)).history.map((x) => x.action);
  assert.deepEqual(h, ['manufacturing.bom_copied', 'manufacturing.bom_updated', 'manufacturing.bom_approved', 'manufacturing.bom_deactivated']);
  // حساب الاحتياجات لكمية (مستوى واحد ومتعدد) — الهالك المعياري للشراب 2٪
  const req = ok(await a.get(`${B}/boms/${v1.id}/requirements?qty=100&multi=1`));
  const byItem = Object.fromEntries(req.rows.map((r) => [`${r.level}:${r.item.code}`, r.qty]));
  assert.deepEqual(byItem, { '1:SYRUP': '50', '2:SUGAR': '51', '1:BOTTLE': '100' });
  assert.equal(req.cost.unitCost, req.unitCost);
});

test('م11 — 3. أوامر الإنتاج: الاعتماد ولقطة الوصفة والتكلفة، عدم التأثر بتعديل الوصفة، بدون وصفة بسياسة، التخطيط والإلغاء والتجميد', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedMfg(s, { approvals: true }); const a = s.admin;
  const d = ok(await a.post(`${B}/orders`, { branchId: seed.hq.id, productItemId: seed.I.juice.id, qtyRequired: '100', orderDate: '2026-11-01', sourceWarehouseId: seed.W.raw.id, outputWarehouseId: seed.W.fg.id, dueDate: '2026-11-20', priority: 'high' }));
  assert.equal(d.status, 'draft'); assert.equal(d.number, null);
  assert.equal(ok(await a.put(`${B}/orders/${d.id}`, { qtyPlanned: '120' })).qtyPlanned, '120');
  assert.equal(E(await a.put(`${B}/orders/${d.id}`, { outputWarehouseId: seed.W.alx.id })), 'WAREHOUSE_BRANCH');
  // المعتمِد غير المنشئ
  ok(await a.put(`${B}/settings`, { approverMustDiffer: true }));
  assert.equal(E(await a.post(`${B}/orders/${d.id}/approve`, {})), 'APPROVER_MUST_DIFFER');
  const boss = await makeUser(s, { username: 'boss', permissions: ['mfg_orders.view', 'mfg_orders.approve'], allBranches: true });
  const o = ok(await boss.client.post(`${B}/orders/${d.id}/approve`, {}));
  ok(await a.put(`${B}/settings`, { approverMustDiffer: false }));
  assert.equal(o.status, 'approved'); assert.match(o.number, /^MPO-HQ-FY2026-/); assert.equal(o.bomVersion, 1); assert.equal(o.wipAccount.code, '1210');
  // اللقطة: 120 × (0.5 شراب، 1 زجاجة)، ونواتج: الرئيسي والثانوي 12 بقيمة استرداد 1.5
  assert.deepEqual(o.materials.map((m) => [m.item.code, m.stdQty, m.stdUnitCost]), [['SYRUP', '60', '17.2'], ['BOTTLE', '120', '2']]);   // الشراب بلا رصيد ⇒ تكلفة وصفته الفرعية 1.02×10 + 0.1×50 + 0.1×20
  assert.deepEqual(o.outputs.map((x) => [x.kind, x.plannedQty, x.stdUnitValue]), [['main', '120', o.stdUnitCost], ['by_product', '12', '1.5']]);
  assert.deepEqual(o.operations.map((x) => [x.seq, x.stdLaborHours, x.stdMachineHours, x.laborRate, x.overheadRate]), [[10, '24', '12', '50', '20'], [20, '12', '0', '40', '0']]);
  // المعتمد مجمّد (الخادم والقاعدة)
  assert.equal(E(await a.put(`${B}/orders/${o.id}`, { qtyPlanned: '1' })), 'ORDER_NOT_DRAFT');
  assert.throws(() => s.app.db.prepare("UPDATE mfg_orders SET qty_planned = '1' WHERE id = ?").run(o.id), /frozen/);
  assert.throws(() => s.app.db.prepare("UPDATE mfg_order_materials SET std_qty = '1' WHERE order_id = ?").run(o.id), /immutable/);
  // تعديل الوصفة لاحقًا (إصدار جديد) لا يغير لقطة الأمر ولا تكلفته المعيارية
  const v2 = ok(await a.post(`${B}/boms/${seed.BM.juice.id}/copy`, { validFrom: '2026-11-10' }));
  ok(await a.put(`${B}/boms/${v2.id}`, { lines: [{ itemId: seed.I.syrup.id, qty: '9' }, { itemId: seed.I.bottle.id, qty: '10' }] }));
  ok(await a.post(`${B}/boms/${v2.id}/approve`, {}));
  const again = ok(await a.get(`${B}/orders/${o.id}`));
  assert.deepEqual(again.materials.map((m) => m.stdQty), ['60', '120']); assert.equal(again.stdUnitCost, o.stdUnitCost);
  // أمر جديد بتاريخ لاحق يأخذ الإصدار الثاني؛ وإصدار غير سارٍ مرفوض
  const n2 = await approvedOrder(s, seed, { qtyRequired: '10', orderDate: '2026-11-12' });
  assert.equal(n2.bomVersion, 2); assert.equal(n2.materials[0].stdQty, '9');
  const bad = ok(await a.post(`${B}/orders`, { branchId: seed.hq.id, productItemId: seed.I.juice.id, bomId: v2.id, qtyRequired: '1', orderDate: '2026-11-02', sourceWarehouseId: seed.W.raw.id, outputWarehouseId: seed.W.fg.id }));
  assert.equal(E(await a.post(`${B}/orders/${bad.id}/approve`, {})), 'BOM_NOT_EFFECTIVE');
  // بلا وصفة: ممنوع، ثم بسياسة + صلاحية + سبب
  ok(await a.put(`${B}/products/${seed.P.pulp.id}`, { mfgRole: 'finished' }));
  const nb = ok(await a.post(`${B}/orders`, { branchId: seed.hq.id, productItemId: seed.I.pulp.id, qtyRequired: '5', orderDate: '2026-11-02', sourceWarehouseId: seed.W.raw.id, outputWarehouseId: seed.W.fg.id }));
  assert.equal(E(await a.post(`${B}/orders/${nb.id}/approve`, {})), 'BOM_REQUIRED');
  ok(await a.put(`${B}/settings`, { allowWithoutBom: true }));
  assert.equal(E(await a.post(`${B}/orders/${nb.id}/approve`, {})), 'NO_BOM_REASON_REQUIRED');
  ok(await a.put(`${B}/orders/${nb.id}`, { noBomReason: 'إنتاج تجريبي بلا وصفة' }));
  const nbo = ok(await a.post(`${B}/orders/${nb.id}/approve`, {}));
  assert.equal(nbo.status, 'approved'); assert.equal(nbo.materials.length, 0);
  // التخطيط ثم الإلغاء بلا حركات
  assert.equal(ok(await a.post(`${B}/orders/${o.id}/plan`, {})).status, 'planned');
  assert.equal(E(await a.post(`${B}/orders/${o.id}/cancel`, {})), 'VALIDATION');
  assert.equal(ok(await a.post(`${B}/orders/${o.id}/cancel`, { reason: 'إلغاء الطلب' })).status, 'cancelled');
  assert.throws(() => s.app.db.prepare("UPDATE mfg_orders SET status = 'approved' WHERE id = ?").run(o.id), /frozen/);
  const hist = ok(await a.get(`${B}/orders/${o.id}`)).history.map((x) => x.action);
  assert.deepEqual(hist, ['manufacturing.order_created', 'manufacturing.order_updated', 'manufacturing.order_approved', 'manufacturing.order_planned', 'manufacturing.order_cancelled']);
});

test('م11 — 4. صرف الخامات: المحرك المركزي والقيد، الجزئي، منع الزائد، منع التكرار والتزامن، القفل من المخزون، والمرتجعات', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedMfg(s); const a = s.admin;
  const o = await approvedOrder(s, seed, { productItemId: seed.I.syrup.id, qtyRequired: '50', outputWarehouseId: seed.W.raw.id });
  assert.equal(o.materials[0].stdQty, '51'); assert.equal(o.materials[0].stdUnitCost, '10');
  // جزئي 30 كجم ثم 21
  const d1 = ok(await a.post(`${B}/materials`, { orderId: o.id, docDate: '2026-11-02', lines: [{ orderMaterialId: o.materials[0].id, qty: '30' }] }));
  const k = key();
  const [p1, p2] = await Promise.all([a.post(`${B}/materials/${d1.id}/post`, { idempotencyKey: k }), a.post(`${B}/materials/${d1.id}/post`, { idempotencyKey: k })]);
  assert.equal(p1.status, 200); assert.equal(p2.status, 200); assert.equal(p2.body.number, p1.body.number);
  assert.equal(E(await a.post(`${B}/materials/${d1.id}/post`, { idempotencyKey: key() })), 'ALREADY_POSTED');
  assert.equal(s.app.db.prepare("SELECT count(*) n FROM inv_documents WHERE source_module = 'manufacturing'").get().n, 1);
  // القيد من محرك المخزون: مدين WIP 300 / دائن المخزون 300، ومركز التكلفة على WIP
  const inv = s.app.db.prepare('SELECT * FROM inv_documents WHERE id = ?').get(p1.body.document.inventoryDoc.id);
  assert.equal(inv.doc_type, 'issue'); assert.equal(inv.counter_account_id, seed.MA.wip.id);
  assert.equal(gl(s, seed.MA.wip.id), '300'); assert.deepEqual(pool(s, seed.I.sugar.id, seed.W.raw.id), { qty: '970', value: '9700' });
  assert.equal(wip(s, o.id), '300');
  assert.equal(ok(await a.get(`${B}/orders/${o.id}`)).status, 'in_progress');
  // المستند الصادر من التصنيع مقفل في وحدة المخزون
  assert.equal(E(await a.post(`/api/inventory/documents/${inv.id}/reverse`, { reason: 'محاولة مباشرة' })), 'SOURCE_LOCKED');
  // صرف زائد: 51 − 30 = 21 مسموح؛ 25 يتجاوز
  const over = ok(await a.post(`${B}/materials`, { orderId: o.id, docDate: '2026-11-02', lines: [{ orderMaterialId: o.materials[0].id, qty: '25' }] }));
  assert.equal(E(await a.post(`${B}/materials/${over.id}/post`, {})), 'OVER_ISSUE');
  const clerk = await makeUser(s, { username: 'clerk', permissions: ['mfg_issues.view', 'mfg_issues.create', 'mfg_issues.post', 'mfg_orders.view'], allBranches: true });
  ok(await a.put(`${B}/materials/${over.id}`, { overReason: 'هالك زائد في التشغيلة' }));
  assert.equal(E(await clerk.client.post(`${B}/materials/${over.id}/post`, {})), 'FORBIDDEN');
  const po = ok(await a.post(`${B}/materials/${over.id}/post`, {}));
  assert.equal(po.value, '250');
  assert.ok(s.app.db.prepare("SELECT 1 FROM audit_log WHERE action = 'manufacturing.issue_posted' AND details LIKE '%هالك زائد%'").get());
  // صنف خارج الوصفة = زائد (معياره صفر)
  const extra = ok(await a.post(`${B}/materials`, { orderId: o.id, docDate: '2026-11-02', lines: [{ itemId: seed.I.bottle.id, qty: '1' }] }));
  assert.equal(E(await clerk.client.post(`${B}/materials/${extra.id}/post`, {})), 'FORBIDDEN');
  ok(await a.post(`${B}/materials/${extra.id}/cancel`, {}));
  // التزامن: مسودتان تصرفان كامل الرصيد تقريبًا معًا — واحدة فقط تنجح (لا صرف مزدوج للكمية نفسها)
  ok(await a.put(`${B}/settings`, { overIssuePct: '1000' }));
  const big = [];
  for (let i = 0; i < 2; i++) big.push(ok(await a.post(`${B}/materials`, { orderId: o.id, docDate: '2026-11-02', lines: [{ orderMaterialId: o.materials[0].id, qty: '500' }] })));
  const rr = await Promise.all(big.map((x) => a.post(`${B}/materials/${x.id}/post`, { idempotencyKey: key() })));
  // الثاني يُرفض بعد تسلسل المعاملتين (يرى أثر الأول): حد الصرف الزائد أو الرصيد — لا صرف مزدوج
  assert.deepEqual(rr.map((r) => r.status).sort(), [200, 409]); assert.ok(['OVER_ISSUE', 'INSUFFICIENT_STOCK'].includes(E(rr.find((r) => r.status === 409))));
  ok(await a.post(`${B}/materials/${big.find((x, i) => rr[i].status === 409).id}/cancel`, {}));
  // المرتجع: بقيمة الصرف الأصلي، جزئي، ومنع التجاوز
  const issueLine = p1.body.document.lines[0];
  const ret = ok(await a.post(`${B}/materials`, { kind: 'return', orderId: o.id, returnOfId: d1.id, docDate: '2026-11-03', lines: [{ refLineId: issueLine.id, qty: '10' }] }));
  const pr = ok(await a.post(`${B}/materials/${ret.id}/post`, {}));
  assert.equal(pr.value, '100'); assert.match(pr.number, /^MRN-/);
  const ret2 = ok(await a.post(`${B}/materials`, { kind: 'return', orderId: o.id, docDate: '2026-11-03', lines: [{ refLineId: issueLine.id, qty: '25' }] }));
  assert.equal(E(await a.post(`${B}/materials/${ret2.id}/post`, {})), 'RETURN_EXCEEDS_ISSUE');
  ok(await a.post(`${B}/materials/${ret2.id}/cancel`, {}));
  // الصافي في الأمر: صرف 30 + 25 + 500 − مرتجع 10
  const m = ok(await a.get(`${B}/orders/${o.id}`)).materials[0];
  assert.equal(m.issued, '555'); assert.equal(m.returned, '10'); assert.equal(m.net, '545'); assert.equal(m.diff, '494');
  // عكس الصرف ممنوع مع مرتجع مرحّل؛ عكس المرتجع ثم الصرف يعيد المخزون والقيد كما كانا
  assert.equal(E(await a.post(`${B}/materials/${d1.id}/reverse`, { reason: 'خطأ' })), 'ISSUE_HAS_RETURNS');
  ok(await a.post(`${B}/materials/${ret.id}/reverse`, { reason: 'خطأ في المرتجع', date: '2026-11-03' }));
  const rv = ok(await a.post(`${B}/materials/${d1.id}/reverse`, { reason: 'خطأ في الصرف', date: '2026-11-03' }));
  assert.equal(rv.document.status, 'reversed');
  assert.equal(wip(s, o.id), gl(s, seed.MA.wip.id));
  assert.equal(gl(s, seed.MA.wip.id), '5250');
  assert.ok(s.app.services.inventory.documents.verify().ok);
  await recon(s); integrity(s);
});

test('م11 — 5. الدفعات وFEFO والصلاحية: التخصيص الآلي، منع المخالفة إلا بتجاوز مصرح، الرصيد غير الكافي، سلامة التقييم', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedMfg(s); const a = s.admin;
  const M = seed.I.milk.id;
  await postNewDoc(s, { docType: 'receipt', warehouseId: seed.W.raw.id, docDate: '2026-11-01', counterAccountId: seed.A.opening.id, lines: [
    { itemId: M, qty: '10', unitCost: '50', batchNo: 'B-LATE', expiryDate: '2027-06-30' }, { itemId: M, qty: '10', unitCost: '40', batchNo: 'B-EARLY', expiryDate: '2027-01-31' }] });
  ok(await a.post(`${B}/products`, { itemId: M, mfgRole: 'raw_material' }));
  const bom = ok(await a.post(`${B}/boms`, { productItemId: seed.I.syrup.id, validFrom: '2026-11-02', outputQty: '1', lines: [{ itemId: M, qty: '1' }] }));
  ok(await a.post(`${B}/boms/${bom.id}/approve`, {}));
  const o = await approvedOrder(s, seed, { productItemId: seed.I.syrup.id, qtyRequired: '15', orderDate: '2026-11-02', outputWarehouseId: seed.W.raw.id });
  assert.equal(o.bomVersion, 2);
  // FEFO آلي: 10 من B-EARLY (40) ثم 5 من B-LATE (50) = 650
  const r = await postMaterial(s, { orderId: o.id, docDate: '2026-11-02', fromStandard: true });
  assert.equal(r.value, '650');
  const mv = s.app.db.prepare("SELECT b.batch_no, m.qty FROM inv_moves m JOIN inv_batches b ON b.id = m.batch_id WHERE m.doc_id = ? ORDER BY m.id").all(r.document.inventoryDoc.id);
  assert.deepEqual(mv.map((x) => [x.batch_no, x.qty]), [['B-EARLY', '10'], ['B-LATE', '5']]);
  // دفعة محددة تخالف FEFO: مرفوضة دون تجاوز، ومقبولة بتجاوز + سبب
  await postNewDoc(s, { docType: 'receipt', warehouseId: seed.W.raw.id, docDate: '2026-11-03', counterAccountId: seed.A.opening.id, lines: [{ itemId: M, qty: '5', unitCost: '45', batchNo: 'B-MID', expiryDate: '2027-03-31' }] });
  const late = s.app.db.prepare("SELECT id FROM inv_batches WHERE batch_no = 'B-LATE'").get().id;
  ok(await a.put(`${B}/settings`, { overIssuePct: '100' }));
  const d = ok(await a.post(`${B}/materials`, { orderId: o.id, docDate: '2026-11-03', lines: [{ itemId: M, qty: '2', batchId: late }] }));
  assert.equal(E(await a.post(`${B}/materials/${d.id}/post`, {})), 'FEFO_VIOLATION');
  ok(await a.put(`${B}/materials/${d.id}`, { lines: [{ itemId: M, qty: '2', batchId: late, overrideFefo: true }], overrideReason: 'دفعة مفتوحة على الخط' }));
  assert.equal(ok(await a.post(`${B}/materials/${d.id}/post`, {})).value, '100');
  // مرتجع دفعة: يعود إلى الدفعة نفسها بقيمتها
  const issued = ok(await a.get(`${B}/materials/${r.id}`)).lines[0];
  const ret = ok(await a.post(`${B}/materials`, { kind: 'return', orderId: o.id, docDate: '2026-11-03', lines: [{ refLineId: issued.id, qty: '3', batchId: late }] }));
  assert.equal(ok(await a.post(`${B}/materials/${ret.id}/post`, {})).value, '150');
  // رصيد غير كافٍ
  const no = ok(await a.post(`${B}/materials`, { orderId: o.id, docDate: '2026-11-03', overReason: 'اختبار الرصيد', lines: [{ itemId: M, qty: '500' }] }));
  assert.equal(E(await a.post(`${B}/materials/${no.id}/post`, {})), 'INSUFFICIENT_STOCK');
  assert.equal(s.app.db.prepare("SELECT count(*) n FROM issued_numbers WHERE doc_type = 'mfg_issue'").get().n, 2);   // لا رقم مستهلك للفاشل
  const v = s.app.services.inventory.documents.verify(); assert.ok(v.ok, JSON.stringify(v.problems));
  await recon(s); integrity(s);
});

test('م11 — 6. العمالة والتشغيل والتحميل المعياري، التكاليف الفعلية والتوزيع الفعلي مرة واحدة، فرق التحميل', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedMfg(s); const a = s.admin;
  const o = await approvedOrder(s, seed, { qtyRequired: '100' });
  const o2 = await approvedOrder(s, seed, { qtyRequired: '50' });
  const [mix, fill] = o.operations;
  const t1 = ok(await time(s, o, mix, { laborHours: '20', machineHours: '10' }));
  // عمالة 20×50 = 1000، تشغيل 10×30 = 300، تحميل معياري 20 ساعة × 20 = 400
  assert.deepEqual([t1.laborCost, t1.machineCost, t1.overhead], ['1000', '300', '400']);
  const lines = s.app.db.prepare('SELECT a.code, g.debit, g.credit, g.cost_center_id cc FROM gl_entries g JOIN accounts a ON a.id = g.account_id WHERE g.doc_number = ? ORDER BY g.id').all(t1.glNumber);
  assert.deepEqual(lines.map((l) => [l.code, l.debit, l.credit]), [['1210', '1700', '0'], ['2120', '0', '1000'], ['5210', '0', '700']]);
  assert.ok(lines.every((l) => l.cc === seed.ccF.id));
  // معدل مختلف عن المعياري يتطلب سببًا
  assert.equal(E(await time(s, o, fill, { laborHours: '5', laborRate: '45' })), 'RATE_REASON_REQUIRED');
  const t2 = ok(await time(s, o, fill, { laborHours: '5', laborRate: '45', rateReason: 'عمالة إضافية بأجر أعلى' }));
  assert.equal(t2.laborCost, '225'); assert.equal(t2.overhead, '0');
  ok(await time(s, o2, o2.operations[1], { laborHours: '15' }));
  assert.equal(E(await a.post(`${B}/time`, { orderId: o.id, operationId: mix.id, laborHours: '0', idempotencyKey: key() })), 'VALIDATION');
  // عكس قيد العمالة
  const t3 = ok(await time(s, o, mix, { laborHours: '1' }));
  const rv = ok(await a.post(`${B}/time/${t3.id}/reverse`, { reason: 'تسجيل مكرر' }));
  assert.ok(rv.glNumber); assert.equal(E(await a.post(`${B}/time/${t3.id}/reverse`, { reason: 'تسجيل مكرر' })), 'NOT_POSTED');
  assert.equal(wip(s, o.id), '1925');
  // تكاليف فعلية: كهرباء لمركز التعبئة (بلا معدل) ومركز الخلط (معياري)
  const e1 = ok(await a.post(`${B}/overhead`, { branchId: seed.hq.id, workCenterId: seed.WC.fill.id, entryDate: '2026-11-05', category: 'electricity', amount: '1000', idempotencyKey: key() }));
  ok(await a.post(`${B}/overhead`, { branchId: seed.hq.id, workCenterId: seed.WC.fill.id, entryDate: '2026-11-06', category: 'rent', amount: '200', idempotencyKey: key() }));
  ok(await a.post(`${B}/overhead`, { branchId: seed.hq.id, workCenterId: seed.WC.mix.id, entryDate: '2026-11-06', category: 'fuel', amount: '500', idempotencyKey: key() }));
  const el = s.app.db.prepare('SELECT a.code, g.debit, g.credit FROM gl_entries g JOIN accounts a ON a.id = g.account_id WHERE g.doc_number = ? ORDER BY g.id').all(e1.glNumber);
  assert.deepEqual(el.map((l) => [l.code, l.debit, l.credit]), [['5220', '1000', '0'], ['2130', '0', '1000']]);
  assert.equal(E(await a.post(`${B}/overhead`, { branchId: seed.hq.id, entryDate: '2026-11-06', category: 'water', amount: '0.123456789', idempotencyKey: key() })), 'VALIDATION');
  // التوزيع الفعلي ممنوع على مركز بمعدل معياري (منع التحميل المزدوج)
  assert.equal(E(await a.post(`${B}/allocations`, { workCenterId: seed.WC.mix.id, basis: 'labor_hours', periodFrom: '2026-11-01', periodTo: '2026-11-30', idempotencyKey: key() })), 'OVERHEAD_STANDARD_CENTER');
  // التوزيع على أساس ساعات العمل في مركز التعبئة: 5 ساعات للأول و15 للثاني ⇒ 1200 × 5/20 = 300 و900
  const pv = ok(await a.post(`${B}/allocations/preview`, { workCenterId: seed.WC.fill.id, basis: 'labor_hours', periodFrom: '2026-11-01', periodTo: '2026-11-30' }));
  assert.equal(pv.total, '1200'); assert.equal(pv.rate, '60');
  assert.deepEqual(pv.lines.map((l) => [l.orderNumber, l.basisQty, l.amount]), [[o.number, '5', '300'], [o2.number, '15', '900']]);
  const al = ok(await a.post(`${B}/allocations`, { workCenterId: seed.WC.fill.id, basis: 'labor_hours', periodFrom: '2026-11-01', periodTo: '2026-11-30', entryDate: '2026-11-07', idempotencyKey: key() }));
  assert.equal(al.total, '1200');
  // لا يُحمَّل المصروف نفسه مرتين، ولا يُعكس مصروف محمّل
  assert.equal(E(await a.post(`${B}/allocations`, { workCenterId: seed.WC.fill.id, basis: 'labor_hours', periodFrom: '2026-11-01', periodTo: '2026-11-30', idempotencyKey: key() })), 'NOTHING_TO_ALLOCATE');
  assert.equal(E(await a.post(`${B}/overhead/${e1.id}/reverse`, { reason: 'خطأ' })), 'OVERHEAD_ALLOCATED');
  assert.throws(() => s.app.db.prepare('UPDATE mfg_overhead_actuals SET allocation_id = 999 WHERE id = ?').run(e1.id), /frozen/);
  assert.equal(wip(s, o.id), '2225'); assert.equal(wip(s, o2.id), '1500');
  // فرق التحميل: الخلط فعلي 500 مقابل محمّل 400 + تشغيل محمّل 300 (معلومة)؛ التعبئة فعلي 1200 = محمّل 1200
  const ab = ok(await a.get(`${B}/reports/absorption?from=2026-11-01&to=2026-11-30`));
  const mixRow = ab.rows.find((r) => r.workCenter === 'WC-MIX'); const fillRow = ab.rows.find((r) => r.workCenter === 'WC-FILL');
  assert.deepEqual([mixRow.actual, mixRow.applied, mixRow.diff, mixRow.state], ['500', '400', '-100', 'under']);
  assert.deepEqual([fillRow.actual, fillRow.applied, fillRow.state], ['1200', '1200', 'balanced']);
  // عكس التوزيع يعيد المصروفات قابلة للتحميل ثم يُعكس المصروف
  ok(await a.post(`${B}/allocations/${al.id}/reverse`, { reason: 'إعادة التوزيع' }));
  ok(await a.post(`${B}/overhead/${e1.id}/reverse`, { reason: 'فاتورة مكررة' }));
  const al2 = ok(await a.post(`${B}/allocations`, { workCenterId: seed.WC.fill.id, basis: 'labor_cost', periodFrom: '2026-11-01', periodTo: '2026-11-30', entryDate: '2026-11-07', idempotencyKey: key() }));
  assert.equal(al2.total, '200');
  // أساس تكلفة العمالة: 225 للأول و600 للثاني ⇒ 200 × 225/825
  const share = s.app.db.prepare('SELECT amount FROM mfg_allocation_lines WHERE allocation_id = ? AND order_id = ?').get(al2.id, o.id).amount;
  assert.equal(share, '54.54545455');
  assert.equal(wip(s, o.id), D(s).canonical(D(s).add('1925', share)));
  await recon(s); integrity(s);
});

test('م11 — 7. محرك التكلفة: نصف المصنع، الجزئي والنهائي، الثانوي بقيمة الاسترداد، الهالك الطبيعي وغير الطبيعي، القيود والمخزون', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedMfg(s); const a = s.admin;
  const { o1, r1, o2, i2, r2, r3 } = await fullCycle(s, seed);
  // الشراب: 51 كجم × 10 + عمالة 5×50 + تحميل 5×20 = 860 ⇒ 17.2 للكجم، ودخل مخزن الخامات بهذه التكلفة
  assert.deepEqual([r1.relieved, r1.stockValue, r1.unitCost], ['860', '860', '17.2']);
  assert.deepEqual(pool(s, seed.I.syrup.id, seed.W.raw.id), { qty: '0', value: '0' });   // استُهلك كله في أمر العصير
  assert.equal(wip(s, o1.id), '0'); assert.equal(ok(await a.get(`${B}/orders/${o1.id}`)).status, 'completed');
  // العصير: مواد 50×17.2 + 100×2 = 1060؛ عمالة 1100 + 360؛ تشغيل 300؛ تحميل 440 ⇒ 3260
  assert.equal(i2.value, '1060');
  // الاستلام الأول (40 سليم + 2 تالف + 4 لب): 3260 × 42/100 = 1369.2؛ اللب 6؛ المسموح 2 ⇒ لا غير طبيعي؛ وحدة = 1363.2/40
  assert.deepEqual([r2.relieved, r2.stockValue, r2.abnormalValue, r2.unitCost], ['1369.2', '1369.2', '0', '34.08']);
  assert.equal(r2.document.normalSpoilageQty, '2'); assert.equal(r2.document.byproductValue, '6');
  // النهائي (50 + 8 تالف + 5 لب): الباقي 1890.8؛ اللب 7.5؛ المسموح 2.5 ⇒ غير طبيعي 5.5 = 1883.3 × 5.5/58
  assert.deepEqual([r3.relieved, r3.stockValue, r3.abnormalValue, r3.unitCost], ['1890.8', '1712.2112069', '178.5887931', '34.094224138']);
  assert.equal(r3.document.abnormalQty, '5.5'); assert.equal(r3.document.rounding, '0');
  assert.equal(wip(s, o2.id), '0'); assert.equal(gl(s, seed.MA.wip.id), '0');
  // الهالك غير الطبيعي في حسابه المستقل (لا يُضاف إلى المنتج)، والقيد مرتبط بالاستلام
  assert.equal(gl(s, seed.MA.abnormal.id), '178.5887931');
  const jl = s.app.db.prepare('SELECT a.code, g.debit, g.credit FROM gl_entries g JOIN accounts a ON a.id = g.account_id WHERE g.doc_number = ? ORDER BY g.id').all(r3.glNumber);
  assert.deepEqual(jl.map((l) => [l.code, l.debit, l.credit]), [['6210', '178.5887931', '0'], ['1210', '0', '178.5887931']]);
  // المخزون: تام = 1363.2 + 1704.7112069، لب = 13.5؛ والتقييم = الأستاذ
  assert.deepEqual(pool(s, seed.I.juice.id, seed.W.fg.id), { qty: '90', value: '3067.9112069' });
  assert.deepEqual(pool(s, seed.I.pulp.id, seed.W.fg.id), { qty: '9', value: '13.5' });
  assert.equal(ok(await a.get(`${B}/orders/${o2.id}`)).status, 'completed');
  // التوازن الكامل: كل ما دخل WIP خرج إلى المخزون أو الهالك
  const cs = ok(await a.get(`${B}/orders/${o2.id}/cost`));
  assert.equal(cs.totalAdded, '3260'); assert.equal(cs.wipBalance, '0');
  assert.equal(D(s).canonical(D(s).add(D(s).add(cs.relieved.output, cs.relieved.byproduct), cs.relieved.abnormal)), '3260');
  // معاينة لا تكتب شيئًا
  const n = s.app.db.prepare('SELECT count(*) n FROM inv_documents').get().n;
  const o3 = await approvedOrder(s, seed, { qtyRequired: '10' });
  await postMaterial(s, { orderId: o3.id, docDate: '2026-11-06', lines: [{ orderMaterialId: o3.materials[1].id, qty: '10' }] });
  const pv = ok(await a.post(`${B}/receipts/preview`, { orderId: o3.id, lines: [{ qty: '5' }] }));
  assert.equal(pv.share, '10'); assert.equal(s.app.db.prepare('SELECT count(*) n FROM inv_documents').get().n, n + 1);
  // حدود الكمية: تجاوز المخطط يتطلب صلاحية وسببًا
  assert.equal(E(await receipt(s, { orderId: o3.id, lines: [{ qty: '11' }] })), 'OVER_RECEIPT');
  const over = ok(await receipt(s, { orderId: o3.id, lines: [{ qty: '11' }], overReason: 'إنتاجية أعلى من المخطط' }));
  assert.equal(over.document.goodQty, '11');
  // تحت الفحص لصنف بلا دفعات يتطلب مخزن حجر
  assert.equal(E(await receipt(s, { orderId: o3.id, lines: [{ qty: '1', quality: 'inspection' }], overReason: 'فحص' })), 'INSPECTION_WAREHOUSE_REQUIRED');
  // العكس بترتيب الأحدث فالأقدم، ويعيد WIP والمخزون والقيد
  assert.equal(E(await a.post(`${B}/receipts/${r2.id}/reverse`, { reason: 'خطأ' })), 'RECEIPT_NOT_LAST');
  const rv = ok(await a.post(`${B}/receipts/${r3.id}/reverse`, { reason: 'خطأ في الكمية' }));
  assert.equal(rv.document.status, 'reversed'); assert.equal(wip(s, o2.id), '1890.8');
  assert.deepEqual(pool(s, seed.I.juice.id, seed.W.fg.id), { qty: '51', value: '1383.2' });   // 40 من الأمر + 11 من الأمر الثالث (20)
  assert.equal(ok(await a.get(`${B}/orders/${o2.id}`)).status, 'partial');
  await recon(s); integrity(s);
});

test('م11 — 8. المنتجات المشتركة وتوزيع التكلفة المشتركة بأوزان قابلة للضبط، ونقل التكلفة بين المراحل', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedMfg(s); const a = s.admin;
  const cream = ok(await a.post('/api/inventory/items', { code: 'CREAM', nameAr: 'كريمة', nameEn: 'Cream', groupId: seed.I.juice.group_id || s.app.db.prepare('SELECT group_id g FROM inv_items WHERE id = ?').get(seed.I.juice.id).g, baseUnitId: seed.U.KG }));
  ok(await a.post(`${B}/products`, { itemId: cream.id, mfgRole: 'finished' }));
  const v = ok(await a.post(`${B}/boms/${seed.BM.syrup.id}/copy`, { validFrom: '2026-11-02' }));
  ok(await a.put(`${B}/boms/${v.id}`, { outputs: [{ itemId: cream.id, kind: 'co_product', qty: '1', costWeight: '2' }], operations: [{ seq: 10, stageId: seed.ST.mix.id }, { seq: 20, stageId: seed.ST.fill.id }] }));
  ok(await a.post(`${B}/boms/${v.id}/approve`, {}));
  const o = await approvedOrder(s, seed, { productItemId: seed.I.syrup.id, qtyRequired: '10', orderDate: '2026-11-02', outputWarehouseId: seed.W.raw.id });
  assert.deepEqual(o.outputs.map((x) => [x.kind, x.plannedQty, x.costWeight]), [['main', '10', '1'], ['co_product', '10', '2']]);
  await postMaterial(s, { orderId: o.id, docDate: '2026-11-02', fromStandard: true });   // 10.2 كجم × 10 = 102
  // نقل التكلفة من الخلط إلى التعبئة (إعادة تصنيف داخل WIP بلا قيد)
  const glBefore = s.app.db.prepare('SELECT count(*) n FROM gl_entries').get().n;
  const tr = ok(await a.post(`${B}/transfers`, { orderId: o.id, fromStageId: seed.ST.mix.id, toStageId: seed.ST.fill.id, qty: '10', transferDate: '2026-11-03', idempotencyKey: key() }));
  assert.equal(tr.amount, '102');
  assert.equal(s.app.db.prepare('SELECT count(*) n FROM gl_entries').get().n, glBefore);
  const st = Object.fromEntries(ok(await a.get(`${B}/orders/${o.id}`)).wip.byStage.map((x) => [x.stage ? x.stage.code : '-', x.amount]));
  assert.deepEqual(st, { MIX: '0', FILL: '102' });
  // التكلفة المشتركة 102 بين الرئيسي (10 × 1) والمشترك (10 × 2) ⇒ 34 و68
  const r = ok(await receipt(s, { orderId: o.id, receiptDate: '2026-11-03', isFinal: true, lines: [{ qty: '10' }, { kind: 'co_product', itemId: cream.id, qty: '10' }] }));
  const lv = r.document.lines.map((l) => [l.item.code, l.value, l.unitCost]);
  assert.deepEqual(lv, [['SYRUP', '34', '3.4'], ['CREAM', '68', '6.8']]);
  assert.equal(wip(s, o.id), '0');
  // المنتج المشترك يجب أن يكون معرّفًا في نواتج الأمر
  const o2 = await approvedOrder(s, seed, { productItemId: seed.I.juice.id, qtyRequired: '10' });
  ok(await time(s, o2, o2.operations[0], { laborHours: '1' }));
  assert.equal(E(await receipt(s, { orderId: o2.id, lines: [{ qty: '1' }, { kind: 'co_product', itemId: cream.id, qty: '1' }] })), 'OUTPUT_NOT_IN_ORDER');
  // عكس النقل
  ok(await a.post(`${B}/transfers/${tr.id}/reverse`, { reason: 'تجربة' }));
  await recon(s); integrity(s);
});

test('م11 — 9. الانحرافات: فصل السعر عن الكمية، المعدل عن الكفاءة، التحميل والهالك، ومجموع = الفعلي − المعياري للإنتاج الفعلي', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedMfg(s); const a = s.admin;
  const { o2 } = await fullCycle(s, seed);
  const v = ok(await a.get(`${B}/orders/${o2.id}/variances`));
  assert.equal(v.basis, '90'); assert.equal(v.basisPlanned, false);
  // المواد: السعر صفر (نفس المعياري)، والكمية = مواد 10 وحدات زائدة × 10.6 = 106
  assert.deepEqual([v.totals.materialPrice, v.totals.materialQty], ['0', '106']);
  // العمالة: الخلط 22 فعلي مقابل 18 معياري × 50 = 200؛ التعبئة 9 = 9؛ المعدل صفر. التشغيل 10 مقابل 9 × 30 = 30. التحميل 440 مقابل 360
  assert.deepEqual([v.totals.laborRate, v.totals.laborEfficiency, v.totals.machineRate, v.totals.machineEfficiency, v.totals.overhead], ['0', '200', '0', '30', '80']);
  assert.equal(v.totals.total, '416');   // 3260 − 31.6 × 90
  assert.equal(v.totals.scrap, '178.5887931');
  const row = v.rows.find((r) => r.type === 'labor_efficiency' && r.stage.code === 'MIX');
  assert.deepEqual([row.std, row.actual, row.diff, row.pct], ['900', '1100', '200', '22.22222222']);
  // انحراف السعر: صرف بسعر مختلف عن معياري اللقطة (إضافة مخزون بتكلفة أعلى بعد الاعتماد)
  const o = await approvedOrder(s, seed, { productItemId: seed.I.syrup.id, qtyRequired: '10', outputWarehouseId: seed.W.raw.id });
  await postNewDoc(s, { docType: 'receipt', warehouseId: seed.W.raw.id, docDate: '2026-11-07', counterAccountId: seed.A.opening.id, lines: [{ itemId: seed.I.sugar.id, qty: '949', unitCost: '12' }] });   // (949×10 + 949×12) ÷ 1898 = 11
  const iss = await postMaterial(s, { orderId: o.id, docDate: '2026-11-07', lines: [{ orderMaterialId: o.materials[0].id, qty: '10' }] });
  assert.equal(iss.value, '110');   // المتوسط الجديد 11
  ok(await time(s, o, o.operations[0], { laborHours: '1', laborRate: '60', rateReason: 'وردية إضافية', entryDate: '2026-11-07' }));
  ok(await receipt(s, { orderId: o.id, receiptDate: '2026-11-07', isFinal: true, lines: [{ qty: '10' }] }));
  const w = ok(await a.get(`${B}/orders/${o.id}/variances`));
  // السعر: 110 − 10 × 10 = 10؛ الكمية: (10 − 10.2) × 10 = −2؛ معدل العمالة: 60 − 1×50 = 10؛ الكفاءة: (1 − 1) × 50 = 0
  assert.deepEqual([w.totals.materialPrice, w.totals.materialQty, w.totals.laborRate, w.totals.laborEfficiency], ['10', '-2', '10', '0']);
  const cs = ok(await a.get(`${B}/orders/${o.id}/cost`));
  assert.equal(w.totals.total, D(s).canonical(D(s).sub(cs.totalAdded, D(s).mul(o.stdUnitCost, '10'))));
  // تقارير الانحرافات
  const mv = ok(await a.get(`${B}/reports/material-variances?orderId=${o.id}`));
  assert.ok(mv.rows.some((r) => r.type === 'material_price' && r.diff === '10') && mv.rows.some((r) => r.type === 'material_qty' && r.diff === '-2'));
  const lv = ok(await a.get(`${B}/reports/labor-variances?orderId=${o.id}`));
  assert.ok(lv.rows.some((r) => r.type === 'labor_rate' && r.diff === '10'));
  const cv = ok(await a.get(`${B}/reports/cost-variances`));
  assert.equal(cv.rows.length, 3);
});

test('م11 — 10. الإقفال واعتماد التكلفة وإعادة الفتح: معالجة رصيد WIP، الإقفال القصير بسبب، منع الحركات على المغلق', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedMfg(s); const a = s.admin;
  const o = await approvedOrder(s, seed, { productItemId: seed.I.syrup.id, qtyRequired: '20', outputWarehouseId: seed.W.raw.id });
  const iss = await postMaterial(s, { orderId: o.id, docDate: '2026-11-02', fromStandard: true });   // 20.4 × 10 = 204
  ok(await receipt(s, { orderId: o.id, receiptDate: '2026-11-03', lines: [{ qty: '10' }] }));        // 204 × 10/20 = 102
  assert.equal(wip(s, o.id), '102');
  // مستند مسودة يمنع الإقفال؛ الإقفال القصير يتطلب سببًا؛ واعتماد التكلفة صلاحية مستقلة
  const dr = ok(await a.post(`${B}/materials`, { orderId: o.id, docDate: '2026-11-03', lines: [{ orderMaterialId: o.materials[0].id, qty: '1' }] }));
  assert.equal(E(await a.post(`${B}/orders/${o.id}/close`, { reason: 'إيقاف الإنتاج' })), 'ORDER_HAS_DRAFTS');
  ok(await a.post(`${B}/materials/${dr.id}/cancel`, {}));
  assert.equal(E(await a.post(`${B}/orders/${o.id}/close`, {})), 'SHORT_CLOSE_REASON_REQUIRED');
  const pm = await makeUser(s, { username: 'prodmgr', permissions: ['mfg_orders.view', 'mfg_orders.close'], allBranches: true });
  assert.equal(E(await pm.client.post(`${B}/orders/${o.id}/close`, { reason: 'إيقاف الإنتاج' })), 'FORBIDDEN');
  const c = ok(await a.post(`${B}/orders/${o.id}/close`, { reason: 'إيقاف الإنتاج', date: '2026-11-04', idempotencyKey: key() }));
  assert.equal(c.variance, '102'); assert.equal(c.document.status, 'closed');
  assert.equal(wip(s, o.id), '0'); assert.equal(gl(s, seed.MA.variance.id), '102'); assert.equal(gl(s, seed.MA.wip.id), '0');
  // المغلق لا يقبل حركات ولا عكسًا تابعًا
  assert.equal(E(await a.post(`${B}/time`, { orderId: o.id, operationId: o.operations[0].id, laborHours: '1', idempotencyKey: key() })), 'ORDER_CLOSED');
  assert.equal(E(await a.post(`${B}/materials/${iss.id}/reverse`, { reason: 'محاولة' })), 'ORDER_CLOSED');
  assert.equal(E(await a.post(`${B}/orders/${o.id}/close`, { reason: 'مرة ثانية' })), 'ORDER_CLOSED');
  // إعادة الفتح تعكس قيد الإقفال وتعيد الرصيد
  const ro = ok(await a.post(`${B}/orders/${o.id}/reopen`, { reason: 'استكمال الإنتاج', idempotencyKey: key() }));
  assert.equal(ro.document.status, 'partial'); assert.equal(wip(s, o.id), '102'); assert.equal(gl(s, seed.MA.variance.id), '0');
  // [v1.2.1 FIX-01] إعادة الفتح أعادت رصيد WIP بتاريخها (اليوم)؛ الاستلام لا يسبقه (كان 11-05 ⇒ WIP سالب تاريخيًا بين 11-05 و11-30)
  assert.equal(E(await receipt(s, { orderId: o.id, receiptDate: '2026-11-05', isFinal: true, lines: [{ qty: '10' }] })), 'MFG_BACKDATED_RECEIPT');
  ok(await receipt(s, { orderId: o.id, receiptDate: '2026-11-30', isFinal: true, lines: [{ qty: '10' }] }));
  const c2 = ok(await a.post(`${B}/orders/${o.id}/close`, { idempotencyKey: key() }));
  assert.equal(c2.variance, '0'); assert.equal(c2.glNumber, null);
  // الإلغاء بعد حركات معكوسة كلها ⇒ «معكوس»
  const o2 = await approvedOrder(s, seed, { productItemId: seed.I.syrup.id, qtyRequired: '5', outputWarehouseId: seed.W.raw.id });
  const i2 = await postMaterial(s, { orderId: o2.id, docDate: '2026-11-05', fromStandard: true });
  assert.equal(E(await a.post(`${B}/orders/${o2.id}/cancel`, { reason: 'إلغاء' })), 'ORDER_HAS_POSTINGS');
  ok(await a.post(`${B}/materials/${i2.id}/reverse`, { reason: 'إلغاء الأمر' }));
  assert.equal(ok(await a.post(`${B}/orders/${o2.id}/cancel`, { reason: 'إلغاء بعد العكس' })).status, 'reversed');
  await recon(s); integrity(s);
});

test('م11 — 11. المحاسبة: الاتزان والمصدر والمطابقة، الفترة المغلقة والتاريخ المستقبلي، الحسابات الناقصة، اليومية والقوائم وميزان المراجعة', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedMfg(s); const a = s.admin;
  const { o2, r3 } = await fullCycle(s, seed);
  // كل قيد تصنيع متزن ومن services.ledger.post() بمصدر manufacturing، وكل سطر في الأستاذ نسخة من سطر قيد التصنيع
  for (const j of s.app.db.prepare('SELECT id, gl_number FROM mfg_journals').all()) {
    const g = s.app.db.prepare("SELECT dec_sum(debit) d, dec_sum(credit) c, count(*) n FROM gl_entries WHERE source_type = 'manufacturing' AND source_id = ?").get(j.id);
    assert.equal(g.d, g.c, j.gl_number); assert.equal(g.n, s.app.db.prepare('SELECT count(*) n FROM mfg_gl_lines WHERE journal_id = ?').get(j.id).n);
  }
  assert.throws(() => s.app.db.prepare(`INSERT INTO gl_entries (source_type, source_id, source_line_id, doc_number, entry_kind, posting_date, fiscal_period_id, fiscal_year_id, branch_id, account_id, currency_id, rate, rate_source, debit_fc, credit_fc, debit, credit)
    SELECT 'manufacturing', 999, 1, 'X', 'normal', posting_date, fiscal_period_id, fiscal_year_id, branch_id, account_id, currency_id, rate, rate_source, debit_fc, credit_fc, debit, credit FROM gl_entries WHERE source_type = 'manufacturing' LIMIT 1`).run(), /manufacturing journal/);
  const src = fs.readdirSync(path.join(__dirname, '..', 'server', 'modules', 'manufacturing')).filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(path.join(__dirname, '..', 'server', 'modules', 'manufacturing', f), 'utf8')).join('\n');
  assert.ok(!/INSERT INTO gl_entries|INSERT INTO inv_moves|UPDATE inv_pools|INSERT INTO inv_pools/.test(src));
  assert.ok(!/parseFloat|Number\([\w.]*\b(qty|amount|value|cost|base_qty|unit_cost|labor_cost|overhead_amount)\)/.test(src));   // لا Number على قيمة عشرية
  // مطابقة WIP مع الأستاذ، وسلامة الأستاذ والمخزون
  await recon(s); integrity(s);
  assert.ok(s.app.services.inventory.documents.verify().ok);
  // دفتر اليومية: مرجع المستند ونوع القيد، ومن القيد إلى المستند
  const jr = ok(await a.get('/api/ledger/journal?from=2026-11-06&to=2026-11-06'));
  const mj = jr.items.find((x) => x.sourceType === 'manufacturing');
  assert.ok(mj && mj.reference === r3.number && mj.entryType === 'manufacturing_receipt');
  const back = ok(await a.get(`${B}/journals/${mj.sourceId}`));
  assert.deepEqual([back.kind, back.id, back.orderId], ['receipt', r3.id, o2.id]);
  const st = ok(await a.get(`/api/ledger/statement?accountId=${seed.MA.wip.id}&from=2026-11-01&to=2026-11-30`));
  assert.ok(st.rows.some((r) => r.reference === r3.number));
  // القوائم المالية وميزان المراجعة
  const ctx = { user: { id: 1, isSuperAdmin: true }, access: { allBranches: true, can: () => true, assertBranch() {}, branchAllowed: () => true, branchIds: () => [], scope: () => ({ all: true, ids: null }), sqlFilter: () => ({ sql: '1 = 1', params: [] }) } };
  const FS = s.app.services.financialStatements;
  assert.ok(JSON.stringify(FS.incomeStatement(ctx, { from: '2026-01-01', to: '2026-11-30' })).includes('6210'));
  const bs = FS.balanceSheet(ctx, { asOf: '2026-11-30' }); assert.equal(bs.balanced, true);
  assert.equal(FS.cashFlow(ctx, { from: '2026-01-01', to: '2026-11-30' }).reconciliation.ok, true);
  const tb = s.app.services.ledgerReports.trialBalance(ctx, { from: '2026-01-01', to: '2026-11-30', branch: 'all', level: '15' });
  assert.ok(tb.rows.some((r) => r.code === '2120'));
  // الفترة المغلقة: لا ترحيل ولا رقم مستهلك ولا حركة مخزون
  const o = await approvedOrder(s, seed, { productItemId: seed.I.syrup.id, qtyRequired: '5', orderDate: '2026-10-01', outputWarehouseId: seed.W.raw.id });
  const periods = ok(await a.get('/api/fiscal-years/' + seed.fy[2026].id)).periods;
  ok(await a.post(`/api/fiscal-periods/${periods.find((p) => p.startDate === '2026-10-01').id}/close`, { reason: 'إقفال أكتوبر' }));
  const nIssued = s.app.db.prepare("SELECT count(*) n FROM issued_numbers WHERE doc_type LIKE 'mfg_%' AND doc_type <> 'mfg_order'").get().n;
  assert.equal(E(await a.post(`${B}/time`, { orderId: o.id, operationId: o.operations[0].id, entryDate: '2026-10-15', laborHours: '1', idempotencyKey: key() })), 'PERIOD_NOT_OPEN');
  const d = ok(await a.post(`${B}/materials`, { orderId: o.id, docDate: '2026-11-08', fromStandard: true }));
  ok(await a.put(`${B}/materials/${d.id}`, {}));
  assert.equal(E(await a.post(`${B}/time`, { orderId: o.id, operationId: o.operations[0].id, entryDate: '2026-12-15', laborHours: '1', idempotencyKey: key() })), 'FUTURE_DATE');
  assert.equal(s.app.db.prepare("SELECT count(*) n FROM issued_numbers WHERE doc_type LIKE 'mfg_%' AND doc_type <> 'mfg_order'").get().n, nIssued);
  // الحساب الناقص يمنع الترحيل
  ok(await a.put(`${B}/settings`, { abnormalScrapAccountId: null }));
  const o3 = await approvedOrder(s, seed, { qtyRequired: '10' });
  await postMaterial(s, { orderId: o3.id, docDate: '2026-11-08', lines: [{ orderMaterialId: o3.materials[1].id, qty: '10' }] });
  const nInv = s.app.db.prepare('SELECT count(*) n FROM inv_documents').get().n;
  assert.equal(E(await receipt(s, { orderId: o3.id, receiptDate: '2026-11-08', isFinal: true, lines: [{ qty: '5' }, { qty: '5', quality: 'damaged' }] })), 'ACCOUNTING_SETTINGS_MISSING');
  assert.equal(s.app.db.prepare('SELECT count(*) n FROM inv_documents').get().n, nInv);   // ذري: لا مستند مخزون معلّق
  integrity(s);
});

test('م11 — 12. الصلاحيات ونطاق الفروع والتدقيق: الحماية في الخادم، فرع الإسكندرية، سجل العمليات بالأسباب', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedMfg(s); const a = s.admin;
  const o = await approvedOrder(s, seed, { qtyRequired: '10' });
  const viewer = await makeUser(s, { username: 'mview', permissions: ['mfg_orders.view', 'mfg_issues.view', 'mfg_receipts.view'], allBranches: true });
  for (const [m, url, b] of [['post', `${B}/orders`, {}], ['post', `${B}/materials`, { orderId: o.id }], ['post', `${B}/time`, { orderId: o.id }], ['post', `${B}/overhead`, {}], ['post', `${B}/receipts`, { orderId: o.id }],
    ['post', `${B}/allocations`, {}], ['post', `${B}/orders/${o.id}/close`, {}], ['post', `${B}/orders/${o.id}/cancel`, { reason: 'x' }], ['put', `${B}/settings`, {}], ['post', `${B}/boms`, {}],
    ['post', `${B}/boms/${seed.BM.juice.id}/approve`, {}], ['get', `${B}/reports/wip`], ['get', `${B}/reports/wip/export.xlsx`], ['get', `${B}/orders/${o.id}/variances`]]) {
    const r = m === 'get' ? await viewer.client.get(url) : await viewer.client[m](url, b);
    assert.equal(r.status, 403, `${m} ${url}`);
  }
  // نطاق الفرع: مستخدم الإسكندرية لا يرى أوامر الرئيسي ولا ينشئ فيها
  const wcA = ok(await a.post(`${B}/work-centers`, { code: 'WC-ALX', nameAr: 'مركز الإسكندرية', nameEn: 'Alex', branchId: seed.alx.id, laborRate: '10' }));
  const alx = await makeUser(s, { username: 'alxm', permissions: ['mfg_orders.view', 'mfg_orders.create', 'mfg_work_centers.view', 'mfg_reports.view'], branchIds: [seed.alx.id] });
  assert.equal((await alx.client.get(`${B}/orders/${o.id}`)).status, 404);
  assert.equal(ok(await alx.client.get(`${B}/orders`)).items.length, 0);
  assert.equal(E(await alx.client.post(`${B}/orders`, { branchId: seed.hq.id, productItemId: seed.I.juice.id, qtyRequired: '1', orderDate: '2026-11-01', sourceWarehouseId: seed.W.raw.id, outputWarehouseId: seed.W.fg.id })), 'BRANCH_FORBIDDEN');
  assert.deepEqual(ok(await alx.client.get(`${B}/work-centers?limit=50`)).items.map((x) => x.code), [wcA.code]);
  assert.equal(ok(await alx.client.get(`${B}/reports/orders`)).rows.length, 0);
  // التدقيق: المستخدم والتاريخ والمستند والعملية والسبب
  const i = await postMaterial(s, { orderId: o.id, docDate: '2026-11-02', lines: [{ orderMaterialId: o.materials[1].id, qty: '10' }] });
  ok(await a.post(`${B}/materials/${i.id}/reverse`, { reason: 'تصحيح كمية' }));
  const log = s.app.db.prepare("SELECT actor, action, occurred_at, details FROM audit_log WHERE entity_type = 'mfg_material_doc' AND entity_id = ? ORDER BY id").all(String(i.id));
  assert.deepEqual(log.map((x) => x.action), ['manufacturing.issue_created', 'manufacturing.issue_posted', 'manufacturing.issue_reversed']);
  assert.ok(log.every((x) => x.actor && x.occurred_at)); assert.match(log[2].details, /تصحيح كمية/);
  for (const act of ['manufacturing.order_approved', 'manufacturing.bom_approved', 'manufacturing.settings_changed', 'manufacturing.product_created', 'mfg_work_center.created']) {
    assert.ok(s.app.db.prepare('SELECT 1 FROM audit_log WHERE action = ?').get(act), act);
  }
});

test('م11 — 13. التقارير الثلاثون ولوحة المتابعة: بيانات فعلية، فلاتر، رجوع للمستند، طباعة عربية/إنجليزية، Excel بخلايا رقمية', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedMfg(s); const a = s.admin;
  const { o2, r3 } = await fullCycle(s, seed);
  const late = await approvedOrder(s, seed, { qtyRequired: '30', dueDate: '2026-11-10' });
  ok(await time(s, late, late.operations[0], { laborHours: '2' }));
  const meta = ok(await a.get(`${B}/meta`));
  assert.equal(meta.reports.length, 30);
  assert.equal(Object.values(meta.reportGroups).flat().length, 30);
  for (const name of meta.reports) {
    const r = ok(await a.get(`${B}/reports/${name}?from=2026-11-01&to=2026-11-30&branchId=${seed.hq.id}`));
    assert.ok(Array.isArray(r.rows) && r.columns.length, name);
    for (const lang of ['ar', 'en']) assert.ok(ok(await a.get(`${B}/reports/${name}/print?lang=${lang}`)).title, name);
  }
  const lateR = ok(await a.get(`${B}/reports/late-orders`));
  assert.deepEqual(lateR.rows.map((r) => r.number), [late.number]); assert.equal(lateR.rows[0].daysLate, 20);
  const wipR = ok(await a.get(`${B}/reports/wip?asOf=2026-11-30`));
  assert.deepEqual(wipR.rows.map((r) => [r.number, r.balance]), [[late.number, '140']]);
  const wipOld = ok(await a.get(`${B}/reports/wip?asOf=2026-11-04`));
  assert.ok(wipOld.rows.some((r) => r.number === o2.number && r.balance === '3260'));
  const fin = ok(await a.get(`${B}/reports/finished?productItemId=${seed.I.juice.id}`));
  assert.equal(fin.totals.qty, '90'); assert.deepEqual(fin.rows[1].doc, { type: 'receipt', id: r3.id });
  assert.equal(ok(await a.get(`${B}/reports/semi-finished`)).totals.value, '860');
  assert.equal(ok(await a.get(`${B}/reports/by-products`)).totals.value, '13.5');
  const sc = ok(await a.get(`${B}/reports/scrap`));
  assert.deepEqual(sc.totals.abnormal, '5.5'); assert.equal(sc.rows[2].actualPct, '13.79310345');
  const pc = ok(await a.get(`${B}/reports/product-cost`)).rows.find((r) => r.product === 'JUICE');
  assert.deepEqual([pc.qty, pc.value], ['90', '3067.9112069']);
  const bs = ok(await a.get(`${B}/reports/by-stage?orderId=${o2.id}`));
  assert.equal(bs.rows.find((r) => r.stage === 'FILL').labor, '360');
  const sh = ok(await a.get(`${B}/reports/shortages`));
  assert.ok(sh.rows.some((r) => r.item === 'SYRUP' && r.shortage === '15' && r.action === 'produce'));
  assert.ok(!sh.rows.some((r) => r.item === 'SUGAR'));   // السكر متاح ⇒ ليس في النقص
  const rq = ok(await a.get(`${B}/reports/requirements`));
  assert.ok(rq.rows.some((r) => r.item === 'SUGAR' && r.level === 2 && r.required === '15.3' && r.shortage === '0'));   // تفجير نقص الشراب للمستوى الثاني
  assert.equal(s.app.db.prepare("SELECT count(*) n FROM pur_requisitions").get().n, 0);   // التخطيط لا ينشئ طلبات شراء
  // Excel بخلايا رقمية حقيقية
  const x = await a.get(`${B}/reports/order-cost/export.xlsx?lang=en`);
  assert.equal(x.status, 200);
  assert.ok(s.app.db.prepare("SELECT 1 FROM audit_log WHERE action = 'manufacturing.report_exported'").get());
  const dSheet = s.app.services.manufacturing.reports.table(ok(await a.get(`${B}/reports/order-cost`)), 'ar');
  assert.ok(dSheet.xrows.some((r) => r.some((c) => c && typeof c === 'object' && c.num === '3260')));
  // لوحة المتابعة
  const sm = ok(await a.get(`${B}/summary?from=2026-11-01&to=2026-11-30`));
  assert.deepEqual([sm.openOrders, sm.lateOrders, sm.producedQty, sm.wipValue, sm.materialConsumed, sm.damagedQty, sm.abnormalValue], [3, 1, '140', '140', '1570', '10', '178.5887931']);
  assert.equal(sm.topProducts[0].product, 'JUICE');
  assert.equal(ok(await a.get(`${B}/summary?from=2026-11-01&to=2026-11-30&productItemId=${seed.I.syrup.id}`)).producedQty, '50');
  // طباعة المستندات
  for (const [k, id] of [['orders', o2.id], ['receipts', r3.id]]) for (const lang of ['ar', 'en']) assert.ok(ok(await a.get(`${B}/${k}/${id}/print?lang=${lang}`)).rows.length);
});

test('م11 — 14. التكامل: المشتريات ← الصرف للإنتاج ← الاستلام ← المبيعات بتكلفة الإنتاج، والمخزون والأستاذ متطابقان', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedMfg(s); const a = s.admin;
  const { o2 } = await fullCycle(s, seed);
  // بيع 10 عصير: تكلفة المبيعات بمتوسط مجمع الإنتاج التام
  const avg = s.app.services.decimal;
  const p = pool(s, seed.I.juice.id, seed.W.fg.id);
  const inv = ok(await a.post('/api/sales/invoices', { customerId: seed.CU.local.id, branchId: seed.hq.id, invoiceDate: '2026-11-10', warehouseId: seed.W.fg.id,
    lines: [{ itemId: seed.I.juice.id, qty: '10', unitPrice: '60', taxCodeId: seed.vat.id }] }));
  const posted = ok(await a.post(`/api/sales/invoices/${inv.id}/post`, { idempotencyKey: key() })).document;
  assert.equal(posted.totalCost, avg.commit(avg.div(avg.mul(p.value, '10'), p.qty), 'amount', 'EGP'));
  // المنتج المصنَّع مستخدم ⇒ لا يُحذف من الأصناف
  assert.equal((await a.del(`/api/inventory/items/${seed.I.juice.id}`)).status, 409);
  // الخزينة: سند صرف عام لمصروف صناعي لا يتأثر (مستقل)، والقوائم متوازنة
  const ctx = { user: { id: 1, isSuperAdmin: true }, access: { allBranches: true, can: () => true, assertBranch() {}, branchAllowed: () => true, branchIds: () => [], scope: () => ({ all: true, ids: null }), sqlFilter: () => ({ sql: '1 = 1', params: [] }) } };
  assert.equal(s.app.services.financialStatements.balanceSheet(ctx, { asOf: '2026-11-30' }).balanced, true);
  assert.ok(s.app.services.inventory.documents.verify().ok);
  const salesRecon = ok(await a.get('/api/sales/reports/reconciliation'));
  assert.equal(salesRecon.reconciled, true);
  await recon(s); integrity(s);
  void o2;
});

test('م11 — 15. دقة Decimal: كميات وأوزان غير منتهية القسمة، الجزئي ثم النهائي يأخذ الباقي بالضبط، لا PRECISION_OVERFLOW', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const seed = await seedMfg(s); const a = s.admin;
  const o = await approvedOrder(s, seed, { productItemId: seed.I.syrup.id, qtyRequired: '3', outputWarehouseId: seed.W.raw.id });
  await postMaterial(s, { orderId: o.id, docDate: '2026-11-02', lines: [{ orderMaterialId: o.materials[0].id, qty: '1' }] });   // 10
  const r1 = ok(await receipt(s, { orderId: o.id, receiptDate: '2026-11-02', lines: [{ qty: '1' }] }));
  assert.equal(r1.relieved, '3.33333333');
  const r2 = ok(await receipt(s, { orderId: o.id, receiptDate: '2026-11-02', lines: [{ qty: '1' }] }));
  assert.equal(r2.relieved, '3.33333334');   // 6.66666667 × 1/2
  const r3 = ok(await receipt(s, { orderId: o.id, receiptDate: '2026-11-02', lines: [{ qty: '1' }] }));
  assert.equal(r3.relieved, '3.33333333');
  assert.equal(wip(s, o.id), '0');
  assert.equal(D(s).canonical(D(s).add(D(s).add(r1.stockValue, r2.stockValue), r3.stockValue)), '10');
  // كمية بثماني خانات عشرية وقيم أدق من دقة التخزين مرفوضة دون تقريب صامت
  assert.equal(E(await a.post(`${B}/orders`, { branchId: seed.hq.id, productItemId: seed.I.juice.id, qtyRequired: '1.123456789', orderDate: '2026-11-01', sourceWarehouseId: seed.W.raw.id, outputWarehouseId: seed.W.fg.id })), 'VALIDATION');
  assert.equal(E(await a.post(`${B}/orders`, { branchId: seed.hq.id, productItemId: seed.I.juice.id, qtyRequired: 5, orderDate: '2026-11-01', sourceWarehouseId: seed.W.raw.id, outputWarehouseId: seed.W.fg.id })), 'VALIDATION');
  // أوزان مشتركة غير منتهية: 7 وحدات بأوزان 1 و3 ⇒ أكبر الباقي ومجموع دقيق
  const parts = s.app.services.decimal.allocate('10', ['1', '3'], 'amount', 'EGP');
  assert.equal(s.app.services.decimal.canonical(s.app.services.decimal.add(parts[0], parts[1])), '10');
  await recon(s); integrity(s);
});
