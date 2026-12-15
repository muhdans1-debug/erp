@echo off
title Register Askar POS Watchdog Service
color 0B
cls

echo ====================================================================
echo   ASKAR SUPERMARKET ERP - 24/7 WINDOWS WATCHDOG INSTALLER
echo   Configures autonomous server auto-start on Windows boot
echo ====================================================================
echo.

set SCRIPT_DIR=%~dp0..
set WATCHDOG_PATH=%SCRIPT_DIR%\pos-mvp\services\watchdogDaemon.js

echo Installing Windows Scheduled Task "AskarPOS_Watchdog"...
schtasks /create /tn "AskarPOS_Watchdog" /tr "node \"%WATCHDOG_PATH%\"" /sc onstart /ru SYSTEM /f >nul 2>&1

if %ERRORLEVEL% equ 0 (
    echo [SUCCESS] Windows Task "AskarPOS_Watchdog" successfully registered!
    echo The POS Master Server and Watchdog will now start automatically on Windows boot.
) else (
    echo [NOTICE] Standard user mode detected. Registering logon task for current user...
    schtasks /create /tn "AskarPOS_Watchdog" /tr "node \"%WATCHDOG_PATH%\"" /sc onlogon /f
    echo [SUCCESS] Registered for automated startup on user logon!
)

echo.
pause
