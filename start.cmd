@echo off
setlocal
cd /d "%~dp0"
if exist ".tools\node\node.exe" set "PATH=%~dp0.tools\node;%PATH%"
where node >nul 2>nul || (
  echo LocalSync needs Node.js 24 or newer. Get it from https://nodejs.org
  pause
  exit /b 1
)
if not exist node_modules call npm install || exit /b 1
if not exist dist call npm run build || exit /b 1
node server\index.ts %*
