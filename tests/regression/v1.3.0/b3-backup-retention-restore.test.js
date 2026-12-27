'use strict';
/*
 * v1.3.0 — B3: حماية نسخ ما قبل الترقية من الحذف التلقائي، وأثر دائم لكل استعادة
 * (سطر في data/backups/restore-log.jsonl + حدث تدقيق واحد system.backup_restored عند التشغيل التالي).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { openDatabase } = require('../../../server/core/db');
const backup = require('../../../server/core/backup');
const { loadConfig } = require('../../../server/core/config');
const { createApp } = require('../../../server/app');
const { tmpDir, silent, rmDir } = require('../../helpers');
const pkg = require('../../../package.json');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const pause = () => new Promise((r) => setTimeout(r, 5));
function mkDb() {
  const dir = tmpDir();
  const file = path.join(dir, 'tayl.db');
  const db = openDatabase(file);
  db.exec("CREATE TABLE t(v TEXT) STRICT; INSERT INTO t VALUES ('one');");
  return { dir, file, db, bdir: path.join(dir, 'backups') };
}
const restoreAudits = (app) => app.db.prepare("SELECT * FROM audit_log WHERE action = 'system.backup_restored' ORDER BY id").all();

test('B3: نسخ ما قبل الترحيل لا تحذفها سياسة الاحتفاظ، والنسخ اليدوية تُحذف الأقدم منها كما كانت', async () => {
  const { db, dir, bdir } = mkDb();
  const pre = [];
  for (let i = 0; i < 2; i++) { pre.push((await backup.createBackup(db, { dir: bdir, reason: 'pre-migration', retention: 2 })).path); await pause(); }
  const manual = [];
  for (let i = 0; i < 5; i++) { manual.push((await backup.createBackup(db, { dir: bdir, reason: 'manual', retention: 2 })).path); await pause(); }
  db.close();
  for (const p of pre) { assert.ok(fs.existsSync(p), `pre-migration محذوفة: ${p}`); assert.ok(fs.existsSync(p.replace(/\.db$/, '.json'))); }
  const left = backup.listBackups(bdir).map((b) => b.path);
  assert.deepEqual(left.filter((p) => /-manual\.db$/.test(p)).sort(), manual.slice(-2).sort());   // الأحدث اثنتان فقط
  for (const p of manual.slice(0, 3)) { assert.equal(fs.existsSync(p), false); assert.equal(fs.existsSync(p.replace(/\.db$/, '.json')), false); }
  assert.equal(left.length, 4);
  assert.ok(backup.isPreMigration(pre[0]) && !backup.isPreMigration(manual[0]));
  rmDir(dir);
});

test('B3: الاستعادة تكتب سطرًا في restore-log.jsonl بالبصمة ونسخة الأمان والإصدار والمستخدم', async () => {
  const { db, file, dir, bdir } = mkDb();
  const r = await backup.createBackup(db, { dir: bdir, appVersion: '9.9.9' });
  db.close();
  const res = backup.restoreBackup({ dbFile: file, backupFile: r.path, dir: bdir, appVersion: '1.3.0-test' });
  assert.equal(res.logError, null);
  const log = backup.readRestoreLog(bdir);
  assert.equal(log.length, 1);
  const e = log[0];
  assert.equal(e.id, res.logEntry.id);
  assert.equal(e.backupFile, path.basename(r.path));
  assert.equal(e.sha256, r.manifest.sha256);
  assert.equal(e.safetyCopy, res.safetyCopy);
  assert.ok(fs.existsSync(path.join(e.safetyCopy, 'tayl.db')));
  assert.equal(e.appVersion, '1.3.0-test');
  assert.equal(e.backupAppVersion, '9.9.9');
  assert.equal(e.dbFile, path.resolve(file));
  assert.ok(typeof e.osUser === 'string' && e.osUser.length > 0);
  assert.ok(!Number.isNaN(Date.parse(e.restoredAt)));
  // السجل ليس نسخة احتياطية في القائمة، وسطر تالف لا يمنع قراءة الباقي
  assert.equal(backup.listBackups(bdir).length, 1);
  fs.appendFileSync(backup.restoreLogPath(bdir), '{not json\n');
  assert.equal(backup.readRestoreLog(bdir).length, 1);
  // استعادة فاشلة (نسخة تالفة) لا تكتب شيئًا في السجل
  const buf = fs.readFileSync(r.path); buf[buf.length - 10] ^= 0xff; fs.writeFileSync(r.path, buf);
  assert.throws(() => backup.restoreBackup({ dbFile: file, backupFile: r.path, dir: bdir }), (x) => x.code === 'CHECKSUM');
  assert.equal(backup.readRestoreLog(bdir).length, 1);
  rmDir(dir);
});

test('B3: بعد الاستعادة يكتب التشغيل التالي حدث تدقيق واحدًا فقط، ولا يكرره في تشغيل ثانٍ', async () => {
  const dir = tmpDir();
  const config = loadConfig({ dataDir: dir, port: 0 });
  let app = await createApp({ config, logger: silent });
  app.services.audit.record({ action: 'seed', source: 'tests' });
  const b = await app.services.backup.create('manual');
  app.services.audit.record({ action: 'after.backup', source: 'tests' });
  assert.equal(restoreAudits(app).length, 0);
  await app.close();

  const res = backup.restoreBackup({ dbFile: config.dbFile, backupFile: b.path, dir: config.backupDir, appVersion: pkg.version });
  // سطر لقاعدة أخرى تشارك نفس مجلد النسخ: يُتجاهل
  fs.appendFileSync(backup.restoreLogPath(config.backupDir), JSON.stringify({ ...res.logEntry, id: 'other-db', dbFile: path.join(dir, 'other.db') }) + '\n');

  app = await createApp({ config, logger: silent });
  let rows = restoreAudits(app);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].entity_type, 'backup_restore');
  assert.equal(rows[0].entity_id, res.logEntry.id);
  assert.equal(rows[0].source, 'system');
  const d = JSON.parse(rows[0].details);
  assert.equal(d.backupFile, path.basename(b.path));
  assert.equal(d.sha256, b.manifest.sha256);
  assert.equal(d.safetyCopy, res.safetyCopy);
  assert.equal(d.appVersion, pkg.version);
  assert.equal(app.db.prepare("SELECT count(*) c FROM audit_log WHERE action = 'after.backup'").get().c, 0);   // القاعدة فعلًا مستعادة
  await app.close();

  app = await createApp({ config, logger: silent });
  rows = restoreAudits(app);
  assert.equal(rows.length, 1);
  await app.close();
  rmDir(dir);
});

test('B3: scripts/restore.js يرفض والبرنامج يعمل، ثم يستعيد ويكتب السجل والتدقيق', async () => {
  const dir = tmpDir();
  const config = loadConfig({ dataDir: dir, port: 0 });
  let app = await createApp({ config, logger: silent });
  const b = await app.services.backup.create('manual');
  await app.close();
  const env = { ...process.env, TAYL_DATA_DIR: dir };
  const run = () => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'restore.js'), b.path], { env, encoding: 'utf8' });

  fs.writeFileSync(config.pidFile, String(process.pid));   // عملية حية = البرنامج «يعمل»
  let r = run();
  assert.equal(r.status, 3, r.stderr);
  assert.equal(backup.readRestoreLog(config.backupDir).length, 0);
  fs.rmSync(config.pidFile);

  r = run();
  assert.equal(r.status, 0, r.stderr);
  const log = backup.readRestoreLog(config.backupDir);
  assert.equal(log.length, 1);
  assert.equal(log[0].appVersion, pkg.version);
  assert.equal(log[0].sha256, b.manifest.sha256);

  app = await createApp({ config, logger: silent });
  assert.equal(restoreAudits(app).length, 1);
  await app.close();
  rmDir(dir);
});
