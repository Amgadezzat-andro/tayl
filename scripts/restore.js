'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { loadConfig } = require('../server/core/config');
const { restoreBackup } = require('../server/core/backup');
const pkg = require('../package.json');
const cfg = loadConfig();
const file = process.argv[2];
if (!file) { console.error('الاستخدام: npm run restore -- <مسار ملف النسخة .db>'); process.exit(2); }
if (fs.existsSync(cfg.pidFile)) {
  const pid = Number(fs.readFileSync(cfg.pidFile, 'utf8'));
  let alive = false; try { process.kill(pid, 0); alive = true; } catch { /* غير يعمل */ }
  if (alive) { console.error(`البرنامج يعمل (PID ${pid}). أغلقه أولًا ثم أعد المحاولة.`); process.exit(3); }
}
try {
  const r = restoreBackup({ dbFile: cfg.dbFile, backupFile: path.resolve(file), dir: cfg.backupDir, appVersion: pkg.version });
  console.log('تمت الاستعادة من:', r.manifest.file, '\nنسخة أمان للقاعدة السابقة:', r.safetyCopy || '(لا توجد قاعدة سابقة)');
  if (r.logError) console.error('تحذير: تمت الاستعادة لكن تعذرت كتابة سجل الاستعادة (restore-log.jsonl):', r.logError);
  else console.log('سُجلت الاستعادة في:', path.join(cfg.backupDir, 'restore-log.jsonl'), '(وتُكتب في سجل التدقيق عند التشغيل التالي)');
} catch (e) { console.error('فشلت الاستعادة (لم يتغير شيء):', e.message); process.exit(1); }
