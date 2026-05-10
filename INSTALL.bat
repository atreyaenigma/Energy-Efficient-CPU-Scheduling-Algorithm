@echo off
setlocal
set ROOT=%~dp0
set ROOT=%ROOT:~0,-1%

echo ================================================
echo  CPU Scheduler Ultimate - Install and Start
echo ================================================
echo.

echo [1/3] Installing backend (express + systeminformation)...
cd "%ROOT%\backend"
call npm install
if %errorlevel% neq 0 (
  echo ERROR: Backend npm install failed.
  pause
  exit /b 1
)

echo.
echo [2/3] Installing frontend (React + Vite)...
cd "%ROOT%\frontend"
call npm install
if %errorlevel% neq 0 (
  echo ERROR: Frontend npm install failed.
  pause
  exit /b 1
)

echo.
echo [3/3] Launching both servers...
echo.
echo  Backend API  -> http://localhost:3001
echo  Frontend UI  -> http://localhost:5173
echo.
echo Open http://localhost:5173 in your browser.
echo (Wait ~5 seconds for both to start)
echo.

start "Backend" cmd /k "cd /d "%ROOT%\backend" && node server.js"
timeout /t 3 /nobreak >nul
start "Frontend" cmd /k "cd /d "%ROOT%\frontend" && npm run dev"

echo Done. Press any key to exit this window.
pause >nul
