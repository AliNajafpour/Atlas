@echo off
setlocal
title Atlas
cd /d "%~dp0"
node -e "const [v,m]=process.versions.node.split('.').map(Number);process.exit(v>22||(v===22&&m>=16)?0:1)"
if errorlevel 1 (
  echo Install Node.js 22.16 or newer first.
  goto failed
)
if not exist "src\cli.ts" goto register
if not exist "node_modules\typescript\bin\tsc" (
  call npm ci --ignore-scripts
  if errorlevel 1 goto failed
)
call npm run build
if errorlevel 1 goto failed
if not exist ".tools\tg.exe" (
  node scripts\install-tg.mjs
  if errorlevel 1 goto failed
)
:register
node dist\cli.js install
if errorlevel 1 goto failed
pause
exit /b 0
:failed
echo Setup stopped. Check the error above.
pause
exit /b 1
