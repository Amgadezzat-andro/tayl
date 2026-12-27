@echo off
setlocal
rem TAYL - manual backup. Safe while TAYL is running (SQLite online backup).
cd /d "%~dp0..\.."
chcp 65001 >nul
title TAYL - Backup
echo ==========================================
echo   TAYL - Create backup
echo ==========================================
echo.
node scripts\backup.js
if errorlevel 1 goto failed
echo.
echo [OK] Backup created in "%CD%\data\backups"
echo.
pause
exit /b 0

:failed
echo.
echo [ERROR] Backup failed. See the message above.
echo.
pause
exit /b 1
