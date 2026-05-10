@echo off
setlocal
set ROOT=%~dp0
set ROOT=%ROOT:~0,-1%

echo Starting CPU Scheduler Ultimate...
echo  Backend  -> http://localhost:3001
echo  Frontend -> http://localhost:5173
echo.

start "Backend" cmd /k "cd /d "%ROOT%\backend" && node server.js"
timeout /t 3 /nobreak >nul
start "Frontend" cmd /k "cd /d "%ROOT%\frontend" && npm run dev"

timeout /t 5 /nobreak >nul
start http://localhost:5173
