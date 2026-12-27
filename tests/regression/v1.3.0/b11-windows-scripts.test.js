'use strict';
/*
 * v1.3.0 — B11: مساعدات النسخ والاستعادة على Windows (scripts/windows/TAYL-Backup.bat و TAYL-Restore.bat).
 * فحص ثابت فقط: لا يمكن تشغيل cmd.exe في بيئة الاختبار هذه.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const WIN = path.join(ROOT, 'scripts', 'windows');
const read = (f) => fs.readFileSync(f, 'utf8');
const BACKUP = path.join(WIN, 'TAYL-Backup.bat');
const RESTORE = path.join(WIN, 'TAYL-Restore.bat');

test('B11: الملفان موجودان بنهايات أسطر CRLF مثل ملفات .bat الحالية، ونص ASCII فقط', () => {
  const existing = read(path.join(WIN, 'TAYL-Debug.bat'));
  assert.ok(existing.includes('\r\n'));
  for (const f of [BACKUP, RESTORE]) {
    assert.ok(fs.existsSync(f), f);
    const s = read(f);
    assert.equal(s.replace(/\r\n/g, '').includes('\n'), false, `${path.basename(f)}: سطر بنهاية LF وحدها`);
    assert.ok(s.endsWith('\r\n'));
    assert.ok(/^[\x09\x0d\x0a\x20-\x7e]*$/.test(s), `${path.basename(f)}: حروف غير ASCII`);
    assert.match(s, /^@echo off\r\n/);
  }
});

test('B11: الانتقال لمجلد البرنامج بمسار مقتبس نسبي (مسارات بها مسافات/عربية) ولا مسارات مطلقة', () => {
  for (const f of [BACKUP, RESTORE]) {
    const s = read(f);
    assert.ok(s.includes('cd /d "%~dp0..\\.."'), path.basename(f));
    assert.equal(/[A-Za-z]:\\/.test(s), false, `${path.basename(f)}: مسار مطلق`);
    // كل استخدام لمسار يحوي متغيرًا (BDIR / CD) داخل علامات اقتباس
    for (const line of s.split('\r\n')) {
      if (/^\s*(rem|echo|set |:)/i.test(line)) continue;
      for (const m of line.matchAll(/[%!](BDIR|CD|BNAME)[%!]/g)) {
        const before = line.slice(0, m.index);
        assert.equal((before.match(/"/g) || []).length % 2, 1, `${path.basename(f)}: مسار غير مقتبس: ${line}`);
      }
    }
    assert.ok(/\r\npause\r\n/.test(s), `${path.basename(f)}: لا يتوقف لعرض النتيجة`);
    assert.equal(/powershell/i.test(s), false, `${path.basename(f)}: يجب ألا يعتمد على PowerShell`);
  }
});

test('B11: النسخ يشغّل scripts\\backup.js ويعرض النجاح/الفشل', () => {
  const s = read(BACKUP);
  assert.ok(s.includes('node scripts\\backup.js'));
  assert.match(s, /if errorlevel 1/);
});

test('B11: الاستعادة تعرض النسخ الأحدث أولًا، وتطلب الاسم والتأكيد، وتعتمد على فحص PID في restore.js', () => {
  const s = read(RESTORE);
  assert.ok(s.includes('dir /b /o-n "%BDIR%\\tayl-*.db"'));
  assert.ok(s.includes('set "BDIR=%CD%\\data\\backups"'));
  assert.match(s, /set \/p "BFILE=/);
  assert.match(s, /set \/p "CONFIRM=/);
  assert.match(s, /if \/i not "!CONFIRM!"=="YES" goto cancelled/);
  assert.ok(s.includes('node scripts\\restore.js "!BDIR!\\!BNAME!"'));
  assert.match(s, /refuses to run while TAYL is running/);
  assert.match(s, /if errorlevel 1 goto failed/);
  // restore.js يرفض فعلًا عند وجود PID حي (رمز خروج 3) — الملف يعتمد عليه
  const js = read(path.join(ROOT, 'scripts', 'restore.js'));
  assert.match(js, /cfg\.pidFile/);
  assert.match(js, /process\.exit\(3\)/);
  // كل التسميات المستهدفة بـ goto موجودة
  for (const m of s.matchAll(/goto (\w+)/g)) assert.ok(new RegExp(`\\r\\n:${m[1]}\\r\\n`).test(s), `تسمية مفقودة: ${m[1]}`);
});

test('B11: INSTALL.bat ينشئ اختصار «TAYL Backup» دون أن يُفشل التثبيت', () => {
  const s = read(path.join(ROOT, 'INSTALL.bat'));
  assert.ok(s.includes('\\TAYL Backup.lnk'));
  assert.ok(s.includes("scripts\\windows\\TAYL-Backup.bat"));
  const i = s.indexOf('TAYL Backup.lnk');
  const next = s.slice(i).split('\r\n')[1];
  assert.match(next, /^if errorlevel 1 \(echo .*\) else \(echo .*\)$/);   // رسالة فقط بلا exit
  assert.equal(s.replace(/\r\n/g, '').includes('\n'), false);
});
