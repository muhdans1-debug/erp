@echo off
title ASKAR SUPERMARKET - LOCAL MANAGER & REPORTS DASHBOARD
color 0B
cls

echo ====================================================================
echo   ASKAR SUPERMARKET ERP - LOCAL REPORTS & HEALTH DASHBOARD
echo   All Reports: Sales, VAT, P&L, Inventory, Debts & System Health
echo ====================================================================
echo.

:: 0. Locate ERP directory
set "ERP_DIR=%~dp0"
if exist "%ERP_DIR%pos-mvp\server.js" goto dir_ready
if exist "%ERP_DIR%erp\pos-mvp\server.js" (
    set "ERP_DIR=%ERP_DIR%erp\"
    goto dir_ready
)
if exist "C:\Users\ACER\Desktop\erp\pos-mvp\server.js" (
    set "ERP_DIR=C:\Users\ACER\Desktop\erp\"
    goto dir_ready
)

:dir_ready
cd /d "%ERP_DIR%"

:: 1. Ensure Watchdog / Master POS Server is active on Port 3000
netstat -ano | findstr :3000 | findstr LISTENING >nul 2>&1
if %ERRORLEVEL% neq 0 (
    echo [NOTICE] Master Server is starting in background...
    start "Askar POS Autonomous Watchdog" /min cmd /c "node %ERP_DIR%pos-mvp\services\watchdogDaemon.js"
    timeout /t 3 /nobreak >nul
)

:: 2. Launch Local Dashboard in Chrome App Mode or Default Browser
set CHROME_PATH="C:\Program Files\Google\Chrome\Application\chrome.exe"
if not exist %CHROME_PATH% set CHROME_PATH="C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"

echo Launching Local Back-Office Reports Dashboard at http://localhost:3000/admin/ ...

if exist %CHROME_PATH% (
    start "" %CHROME_PATH% --app=http://localhost:3000/admin/ --start-maximized
) else (
    start http://localhost:3000/admin/
)

exit
