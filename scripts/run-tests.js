'use strict';
/*
 * مشغّل الاختبارات الذاتية (npm test) — يعمل بنفس الطريقة على Windows وLinux، ومن مسارات بها مسافات.
 *  - يجمع ملفات tests/*.test.js بنفسه (لا يعتمد على توسيع الصدفة أو glob).
 *  - يتحقق أولًا من إصدار Node ومن تحميل better-sqlite3 (أكثر أسباب فشل الإعداد الأول على Windows) برسالة مفهومة.
 *  - يعرض التقدم مباشرة، ويحفظ السجل الكامل في ملف (--log <path>)، ويطبع ملخصًا بأسماء الاختبارات الفاشلة.
 *  - تاريخ «اليوم» في نسخ البرنامج الاختبارية ثابت (2026-11-30): البيانات الاختبارية مؤرخة في 2026، والخادم يرفض
 *    المستندات المستقبلية، فلا يفشل الإعداد على جهاز ساعته أقدم (السبب الجذري لتوقف الإعداد الأول في 0.7.0/0.8.0).
 *  رمز الخروج = رمز خروج مشغّل الاختبارات (غير صفر عند أي فشل) — لا يُعلن النجاح أبدًا عند الفشل.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
const logArg = args.indexOf('--log');
const logFile = logArg >= 0 ? path.resolve(args[logArg + 1]) : null;
const only = args.filter((a, i) => !a.startsWith('--') && (logArg < 0 || (i !== logArg + 1)));

if (logFile) fs.mkdirSync(path.dirname(logFile), { recursive: true });   // مجلد السجل قد لا يوجد بعد (تثبيت نظيف)
const out = logFile ? fs.createWriteStream(logFile, { flags: 'w' }) : null;
const say = (s) => { process.stdout.write(s); if (out) out.write(s); };
const fail = (msg) => { say(`\n[ERROR] ${msg}\n`); if (out) out.end(); process.exitCode = 1; };

const major = Number(process.versions.node.split('.')[0]);
if (major < 22) { fail(`Node.js 22 or newer is required (found ${process.version}).`); return; }
try {
  const Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
  const db = new Database(':memory:'); db.prepare('SELECT 1').get(); db.close();
} catch (e) {
  fail(`The database engine (better-sqlite3) could not load on Node ${process.version} ${process.platform}-${process.arch}.\n`
    + `Run "npm ci" again with Node.js 22 LTS (64-bit). Details: ${e.message}`);
  return;
}

const testsDir = path.join(ROOT, 'tests');
// tests/*.test.js + اختبارات الانحدار المنظمة حسب الإصدار (tests/regression/<version>/*.test.js) [v1.2.1]
const regDir = path.join(testsDir, 'regression');
const regression = fs.existsSync(regDir) ? fs.readdirSync(regDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
  .flatMap((v) => fs.readdirSync(path.join(regDir, v)).filter((f) => f.endsWith('.test.js')).sort().map((f) => path.join('regression', v, f))) : [];
let files = [...fs.readdirSync(testsDir).filter((f) => f.endsWith('.test.js')).sort(), ...regression];
if (only.length) files = files.filter((f) => only.some((o) => f.includes(o)));
if (!files.length) { fail('No test files found in tests/.'); return; }

say(`TAYL self-tests: ${files.length} files, Node ${process.version}, ${process.platform}\n`);
const env = { ...process.env, TAYL_TEST: '1', TAYL_TEST_TODAY: process.env.TAYL_TEST_TODAY || '2026-11-30' };
const child = spawn(process.execPath, ['--test', '--test-reporter=spec', ...files.map((f) => path.join('tests', f))], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
let all = '';
const pipe = (chunk) => { const s = chunk.toString(); all += s; say(s); };
child.stdout.on('data', pipe);
child.stderr.on('data', pipe);
child.on('close', (code) => {
  const num = (k) => { const m = new RegExp(`^ℹ ${k} (\\d+)`, 'm').exec(all); return m ? Number(m[1]) : null; };
  const failed = [...all.matchAll(/^\s*✖ (.+?) \(\d/gm)].map((m) => m[1]).filter((n, i, a) => a.indexOf(n) === i && n !== 'failing tests:');
  say(`\n==========================================\n`);
  if (code === 0) say(`Self-tests passed: ${num('pass')}/${num('tests')}\n`);
  else {
    say(`Self-tests FAILED (exit ${code}): ${num('fail') ?? '?'} of ${num('tests') ?? '?'} failed.\n`);
    for (const n of failed.slice(0, 20)) say(`  - ${n}\n`);
    if (logFile) say(`Full log: ${logFile}\n`);
  }
  say(`==========================================\n`);
  if (out) out.end();
  process.exitCode = code === 0 ? 0 : (code || 1);
});
