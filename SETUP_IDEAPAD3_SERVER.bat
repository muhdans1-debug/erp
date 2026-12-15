@echo off
title ASKAR SUPERMARKET - LENOVO IDEAPAD 3 SERVER SETUP
color 0B
cd /d "%~dp0"
echo Running Askar POS Lenovo IdeaPad 3 Dedicated Server Setup...
echo (Tip: Right-click and "Run as administrator" so Firewall & Boot Task register automatically.)
echo.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\setup-ideapad3-server.ps1"
echo.
pause
