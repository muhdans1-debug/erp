@echo off
title ASKAR SUPERMARKET - WHATSAPP BATCH ONBOARDING
color 0A
cls

echo ====================================================================
echo   ASKAR SUPERMARKET ERP - WHATSAPP BATCH ONBOARDER
echo   Dispatches Official Meta Template "layali_onboarding" to All
echo ====================================================================
echo.

set "ERP_DIR=%~dp0"
cd /d "%ERP_DIR%"

node pos-mvp\scripts\send_onboarding_to_all.mjs

echo.
echo Press any key to close this window...
pause >nul
exit
