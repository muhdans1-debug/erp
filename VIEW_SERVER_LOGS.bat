@echo off
title ASKAR POS MASTER - LIVE LOG VIEWER
color 0F
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\view-server-logs.ps1"
if %errorlevel% neq 0 pause
