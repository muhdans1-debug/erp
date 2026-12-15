@echo off
title ASKAR POS - PULL OFF-DEVICE BACKUP FROM LENOVO
color 0B
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\pull-lenovo-backup.ps1"
echo.
pause
