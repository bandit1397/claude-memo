@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Field Memo Server
".venv\Scripts\python.exe" app.py --open
pause
