'use strict';
/*
 * انحدار v1.2.1 — P2: مدير محدود بفرع (HQ) كان يعدّل دورًا مشتركًا مع مستخدم في فرع آخر (B2) فيمنحه صلاحية لا يملك إدارتها.
 * المطلوب: رفض تعديل صلاحيات دور له مستخدمون خارج نطاق المدير (مع تسجيل المحاولة)، ومنع منح صلاحيات أعلى من صلاحياته،
 * مع بقاء إدارة الأدوار الخاصة بفرعه، وإدارة الأدوار المشتركة لمدير النظام.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { startReady, makeUser } = require('../../helpers');
const { ok } = require('../../ledger-helpers');

const E = (r) => (r.body && r.body.error ? r.body.error.code : `HTTP ${r.status}`);

test('P2 — دور مشترك بين HQ وB2: مدير HQ لا يعدّل صلاحياته (403 + تدقيق) ولا تتسرب الصلاحية؛ دور HQ فقط يعدّله؛ لا تصعيد؛ مدير النظام يعدّل المشترك', async (t) => {
  const s = await startReady(); t.after(s.stop);
  const a = s.admin;
  const hq = ok(await a.get('/api/branches')).find((b) => b.code === 'HQ' || b.isHeadOffice) || ok(await a.get('/api/branches'))[0];
  const b2 = ok(await a.post('/api/branches', { code: 'B2', nameAr: 'الفرع الثاني', nameEn: 'Branch 2' }));
  const shared = ok(await a.post('/api/roles', { nameAr: 'محاسب مشترك', nameEn: 'Shared accountant', permissions: ['accounts.view'] }));
  const hqOnly = ok(await a.post('/api/roles', { nameAr: 'محاسب HQ', nameEn: 'HQ accountant', permissions: ['accounts.view'] }));
  const u = (username, roleIds, branchIds) => a.post('/api/users', { username, displayName: username, password: 'Temp-Pass-123', roleIds, branchIds }).then(ok);
  await u('hq_clerk', [shared.id, hqOnly.id], [hq.id]);
  const b2clerk = await u('b2_clerk', [shared.id], [b2.id]);
  const mgr = await makeUser(s, { username: 'hq_mgr', permissions: ['roles.view', 'roles.update', 'users.view', 'accounts.view', 'cost_centers.view'], branchIds: [hq.id] });

  // 1) دور مشترك مع B2 ⇒ مرفوض ومسجّل
  const r1 = await mgr.client.put(`/api/roles/${shared.id}`, { permissions: ['accounts.view', 'cost_centers.view'] });
  assert.equal(r1.status, 403); assert.equal(E(r1), 'ROLE_SHARED_OUT_OF_SCOPE');
  assert.match(r1.body.error.message, /[؀-ۿ]/);
  assert.ok(s.app.db.prepare("SELECT 1 FROM audit_log WHERE action = 'role.update_denied' AND entity_id = ?").get(String(shared.id)), 'المحاولة المرفوضة مسجلة');
  // لا تسرب: مستخدم B2 لم يكتسب الصلاحية
  const b2perms = s.app.db.prepare('SELECT rp.permission FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id WHERE ur.user_id = ?').all(b2clerk.id).map((r) => r.permission);
  assert.deepEqual(b2perms, ['accounts.view']);
  // تغيير الاسم فقط لا يمنح شيئًا ⇒ مسموح
  assert.equal((await mgr.client.put(`/api/roles/${shared.id}`, { nameEn: 'Shared accountant (HQ+B2)' })).status, 200);

  // 2) دور خاص بـ HQ ⇒ مسموح
  const r2 = await mgr.client.put(`/api/roles/${hqOnly.id}`, { permissions: ['accounts.view', 'cost_centers.view'] });
  assert.equal(r2.status, 200, r2.text);
  // 3) منح صلاحية لا يملكها المدير ⇒ تصعيد مرفوض
  assert.equal(E(await mgr.client.put(`/api/roles/${hqOnly.id}`, { permissions: ['accounts.view', 'journal.post'] })), 'PERMISSION_ESCALATION');

  // 4) مدير النظام يعدّل الدور المشترك
  assert.equal((await a.put(`/api/roles/${shared.id}`, { permissions: ['accounts.view', 'cost_centers.view'] })).status, 200);
});
