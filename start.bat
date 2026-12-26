@echo off
cd /d "%~dp0"
if "%PORT%"=="" set PORT=8080
node src\index.js
pause
