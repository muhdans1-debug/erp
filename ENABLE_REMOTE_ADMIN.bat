@echo off
title ASKAR SUPERMARKET - ENABLE REMOTE ADMIN (TAILSCALE + OPENSSH)
color 0A
cd /d "%~dp0"

net session >nul 2>&1
if %errorlevel% neq 0 (
    echo Requesting Administrator privileges...
    powershell.exe -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b
)

echo Enabling OpenSSH Server ^& verifying Tailscale + POS Watchdog...
echo.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\enable-remote-admin-ideapad3.ps1"
echo.
pause
