@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required to run BSN 2A Notes locally.
  echo Install Node.js, then double-click this file again.
  pause
  exit /b 1
)
node server.mjs
pause

