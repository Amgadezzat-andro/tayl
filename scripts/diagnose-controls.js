'use strict';
/*
 * فحص تشخيصي للقراءة فقط لحسابات المراقبة — يعمل على **نسخة احتياطية** من قاعدة الشركة، لا على قاعدة التشغيل.
 *
 *   node scripts/diagnose-controls.js <ملف-النسخة-الاحتياطية.db> [--out <مجلد-التقرير>]
 *
 * الخطوات:
 *  1) يرفض قاعدة التشغيل (data/tayl.db أو TAYL_DATA_DIR/tayl.db).
 *  2) يفتح النسخة الاحتياطية للقراءة فقط (readonly) ويفحص سلامة الملف، وينسخها بواجهة النسخ في SQLite إلى مجلد مؤقت.
 *  3) يحسب بصمة sha256 للنسخة الاحتياطية قبل وبعد ويؤكد أنها لم تتغير.
 *  4) يفتح البرنامج على النسخة المؤقتة (إن كانت من إصدار أقدم تُرحَّل النسخة المؤقتة وحدها) ويشغّل التشخيص:
 *     فروق حسابات المراقبة بالعملة الأساسية لكل حساب وفرع، وبالعملة الأصلية لكل عملة أجنبية، ومستندات الأستاذ المسببة،
 *     والمطابقة على مستوى المستند، والقيود الخارجية على الخزائن والأصول، وباقي مشكلات فحص السلامة.
 *  5) يكتب التقرير (report.md بالعربية، diagnostics.json، differences.csv) ثم يحذف النسخة المؤقتة.
 * لا يعدّل أي رصيد ولا يقترح قيودًا تلقائية. رمز الخروج: 0 = لا فروق، 2 = توجد فروق، 1 = خطأ.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const ROOT = path.join(__dirname, '..');

const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const out = outIdx >= 0 ? path.resolve(args[outIdx + 1]) : path.resolve(`diagnostics-${new Date().toISOString().replace(/[:.]/g, '-')}`);
const src = args.find((a, i) => !a.startsWith('--') && (outIdx < 0 || i !== outIdx + 1));
const die = (m) => { console.error(`[خطأ] ${m}`); process.exit(1); };
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

(async () => {
  if (!src) die('حدد ملف النسخة الاحتياطية: node scripts/diagnose-controls.js <backup.db> [--out <dir>]');
  const file = path.resolve(src);
  if (!fs.existsSync(file)) die(`الملف غير موجود: ${file}`);
  const live = [path.join(ROOT, 'data', 'tayl.db'), process.env.TAYL_DATA_DIR ? path.join(process.env.TAYL_DATA_DIR, 'tayl.db') : null].filter(Boolean)
    .map((p) => (fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p)));
  if (live.includes(fs.realpathSync(file))) die('هذا ملف قاعدة التشغيل. شغّل الفحص على نسخة احتياطية (npm run backup) لا على القاعدة الحية.');
  if (out.startsWith(path.join(ROOT, 'data') + path.sep)) die('لا يُكتب التقرير داخل مجلد البيانات؛ حدد مجلدًا آخر بـ --out');

  const Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
  const before = sha(file);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tayl-diagnose-'));
  let ver = null;
  {
    const ro = new Database(file, { readonly: true, fileMustExist: true });
    const qc = ro.pragma('quick_check', { simple: true });
    if (qc !== 'ok') { ro.close(); die(`ملف النسخة الاحتياطية تالف (quick_check: ${qc})`); }
    ver = ro.prepare("SELECT count(*) n FROM sqlite_master WHERE name = 'schema_migrations'").get().n ? ro.prepare('SELECT module, id FROM schema_migrations').all().map((m) => `${m.module}/${m.id}`) : [];
    await ro.backup(path.join(tmp, 'tayl.db'));
    ro.close();
  }
  const after = sha(file);
  if (before !== after) die('تغيرت بصمة النسخة الاحتياطية أثناء القراءة — أوقف الفحص');

  const { loadConfig } = require(path.join(ROOT, 'server/core/config'));
  const { createApp } = require(path.join(ROOT, 'server/app'));
  const { createLogger } = require(path.join(ROOT, 'server/core/logger'));
  const { diagnose } = require('./lib/control-diagnostics');
  const app = await createApp({ config: loadConfig({ dataDir: tmp, port: 0 }), logger: createLogger({ level: 'error' }) });
  const migrated = app.migrationsApplied || [];
  const r = diagnose(app);
  await app.close();
  fs.rmSync(tmp, { recursive: true, force: true });

  fs.mkdirSync(out, { recursive: true });
  const meta = { backupFile: file, backupSha256: before, backupUnchanged: before === after, appVersion: require('../package.json').version,
    backupMigrations: ver.length, migrationsAppliedToTempCopy: Array.isArray(migrated) ? migrated.map((m) => (m.module ? `${m.module}/${m.id}` : String(m))) : migrated };
  fs.writeFileSync(path.join(out, 'diagnostics.json'), JSON.stringify({ meta, ...r }, null, 2));
  const csv = ['type,controls,account,branch,currency,gl,subledger,difference,sources'];
  for (const d of r.differences) csv.push(['base', d.controls.join('|'), d.account, d.branch, d.currency, d.gl, d.subledger, d.difference, JSON.stringify(d.sources).replace(/,/g, ';')].join(','));
  for (const d of r.fcDifferences) csv.push(['fc', d.kind, d.account, d.branch, d.currency, d.gl, d.subledger, d.difference, ''].join(','));
  fs.writeFileSync(path.join(out, 'differences.csv'), '﻿' + csv.join('\n'));
  fs.writeFileSync(path.join(out, 'report.md'), markdown(meta, r));

  const s = r.summary;
  console.log(`النسخة الاحتياطية: ${file}\nالبصمة قبل/بعد متطابقة: ${meta.backupUnchanged ? 'نعم' : 'لا'}`);
  console.log(`صفوف المطابقة: ${s.controlRows} — فروق بالعملة الأساسية: ${s.baseDifferences} — فروق بالعملة الأصلية: ${s.fcDifferences} — مشكلات سلامة أخرى: ${s.otherIntegrityProblems}`);
  console.log(`قيود خارجية: خزائن ${s.externalTreasuryRows}، أصول ${s.externalFixedAssetRows} (للعلم)\nالتقرير: ${out}`);
  process.exit(s.baseDifferences || s.fcDifferences || s.otherIntegrityProblems ? 2 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

function markdown(meta, r) {
  const L = [];
  L.push('# تقرير تشخيص حسابات المراقبة (قراءة فقط)', '', `- النسخة الاحتياطية: \`${meta.backupFile}\``, `- البصمة sha256: \`${meta.backupSha256}\` — لم تتغير أثناء الفحص: ${meta.backupUnchanged ? 'نعم' : 'لا'}`,
    `- إصدار أداة الفحص: ${meta.appVersion} — العملة الأساسية: ${r.baseCurrency} — وقت الفحص: ${r.durationMs} ms`,
    `- ترحيلات طُبقت على **النسخة المؤقتة فقط** (لم تُمس النسخة الاحتياطية): ${meta.migrationsAppliedToTempCopy.length ? meta.migrationsAppliedToTempCopy.join('، ') : 'لا شيء'}`, '',
    '> لا تسويات تلقائية. التصحيح يكون بعكس المستند المسبب (العكس مسموح دائمًا) ثم إدخاله بالمسار الصحيح، بعد مراجعة محاسبية.', '');
  const s = r.summary;
  L.push('## الملخص', '', '| البند | العدد |', '|---|---|', `| صفوف المطابقة (حساب × فرع) | ${s.controlRows} |`, `| فروق بالعملة الأساسية | ${s.baseDifferences} |`,
    `| فروق بالعملة الأصلية (عملات أجنبية) | ${s.fcDifferences} |`, `| مشكلات سلامة أخرى | ${s.otherIntegrityProblems} |`, `| خزائن بها قيود خارجية (للعلم) | ${s.externalTreasuryRows} |`, `| حسابات أصول بها قيود خارجية (للعلم) | ${s.externalFixedAssetRows} |`, '');
  L.push('## 1. فروق بالعملة الأساسية', '');
  if (!r.differences.length) L.push('لا فروق.', '');
  for (const d of r.differences) {
    L.push(`### ${d.account} — ${d.accountName.ar} — فرع ${d.branch} — ${d.currency} (${d.controls.join('، ')})`, '',
      `| رصيد الأستاذ | رصيد الدفتر الفرعي | الفرق |`, '|---|---|---|', `| ${d.gl} | ${d.subledger} | ${d.difference} |`, '',
      `مصادر الأستاذ: ${Object.entries(d.sources).map(([k, v]) => `${k}: ${v}`).join('، ')}`, '');
    if (d.foreignDocuments.length) {
      L.push('مستندات من مصادر لا تخص الدفتر:', '', '| التاريخ | المصدر | رقم القيد | المستند | النوع | المبلغ (مدين +) | البيان |', '|---|---|---|---|---|---|---|');
      for (const x of d.foreignDocuments) L.push(`| ${x.date} | ${x.source} | ${x.document} | ${x.sourceDocument || ''} | ${x.kind || ''} | ${x.amount} | ${(x.description || '').replace(/\|/g, '/')} |`);
      L.push('');
    }
    if (d.documentMismatches.length) {
      L.push('مستندات مختلفة القيمة بين الأستاذ والدفتر:', '', '| المستند | الأستاذ | الدفتر | الفرق |', '|---|---|---|---|');
      for (const x of d.documentMismatches) L.push(`| ${x.document} (${x.key}) | ${x.gl} | ${x.subledger} | ${x.difference} |`);
      L.push('');
    }
  }
  L.push('## 2. فروق بالعملة الأصلية (لكل عملة أجنبية)', '');
  if (!r.fcDifferences.length) L.push('لا فروق.', '');
  else { L.push('| الدفتر | الحساب | الفرع | العملة | الأستاذ (أصلي) | الدفتر (أصلي) | الفرق |', '|---|---|---|---|---|---|---|'); for (const d of r.fcDifferences) L.push(`| ${d.kind} | ${d.account} | ${d.branch} | ${d.currency} | ${d.gl} | ${d.subledger} | ${d.difference} |`); L.push(''); }
  L.push('## 3. مشكلات سلامة أخرى', '');
  if (!r.otherIntegrityProblems.length) L.push('لا شيء.', '');
  else for (const p of r.otherIntegrityProblems) L.push(`- \`${JSON.stringify(p)}\``);
  L.push('', '## 4. قيود خارجية على الخزائن والأصول (مسموحة بالتصميم — للمراجعة)', '', '| الخزينة | الأستاذ | الدفتر | خارجي |', '|---|---|---|---|');
  for (const x of r.external.treasury) L.push(`| ${x.treasury} | ${x.gl} | ${x.book} | ${x.external} |`);
  L.push('', '| حساب الأصول | الأستاذ | السجل | خارجي |', '|---|---|---|---|');
  for (const x of r.external.fixedAssets) L.push(`| ${x.account} | ${x.gl} | ${x.register} | ${x.external} |`);
  return L.join('\n') + '\n';
}
