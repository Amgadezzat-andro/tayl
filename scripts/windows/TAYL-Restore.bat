@echo off
setlocal EnableExtensions DisableDelayedExpansion
rem TAYL - restore a backup from data\backups.
rem scripts\restore.js refuses to run while TAYL is running (PID file check),
rem verifies the backup checksum first, and keeps a safety copy of the current database.
cd /d "%~dp0..\.."
chcp 65001 >nul
title TAYL - Restore backup
set "BDIR=%CD%\data\backups"
echo ==========================================
echo   TAYL - Restore backup
echo ==========================================
echo.
if not exist "%BDIR%\tayl-*.db" goto nobackups
echo Available backups, newest first:
echo.
dir /b /o-n "%BDIR%\tayl-*.db"
echo.
echo IMPORTANT: close TAYL first - use TAYL-Stop. The restore refuses to run while TAYL is running.
echo The current database is kept in data\backups\pre-restore-... before it is replaced.
echo.
set "BFILE="
set /p "BFILE=Type or paste the backup file name, or press Enter to cancel: "
if not defined BFILE goto cancelled

setlocal EnableDelayedExpansion
set "BFILE=!BFILE:"=!"
if not defined BFILE goto cancelled
rem Only the file name is used: backups are always restored from data\backups.
for %%n in ("!BFILE!") do set "BNAME=%%~nxn"
if not exist "!BDIR!\!BNAME!" goto notfound
echo.
echo You are about to REPLACE the current TAYL database with:
echo   !BNAME!
echo.
set "CONFIRM="
set /p "CONFIRM=Type YES to continue: "
if /i not "!CONFIRM!"=="YES" goto cancelled
echo.
node scripts\restore.js "!BDIR!\!BNAME!"
if errorlevel 1 goto failed
echo.
echo [OK] Restore completed. Start TAYL again; the restore is written to the audit log on start.
echo.
pause
exit /b 0

:nobackups
echo No backups found in "%BDIR%".
echo.
pause
exit /b 1

:notfound
echo.
echo [ERROR] File not found in data\backups: !BNAME!
echo.
pause
exit /b 1

:cancelled
echo.
echo Cancelled. Nothing was changed.
echo.
pause
exit /b 0

:failed
echo.
echo [ERROR] Restore failed - see the message above. If TAYL is running, close it and try again.
echo.
pause
exit /b 1
