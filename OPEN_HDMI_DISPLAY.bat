@echo off
title ASKAR SUPERMARKET - OPEN HDMI CUSTOMER DISPLAY
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\open-hdmi-display.ps1"
