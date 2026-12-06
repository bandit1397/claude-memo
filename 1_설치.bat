@echo off
chcp 65001 >nul
cd /d "%~dp0"
where python >nul 2>nul || (echo [!] Python is not installed. Install it from https://www.python.org/downloads/ and check "Add python.exe to PATH". & pause & exit /b 1)
python manage.py install
if errorlevel 1 pause
