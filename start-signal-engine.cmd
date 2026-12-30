@echo off
title HyperSignal-Hiring - Hiring Radar
cd /d "%~dp0"
set "PORT=4000"
if exist "%~dp0.env" for /f "usebackq tokens=1,2 delims== " %%a in ("%~dp0.env") do if /i "%%a"=="PORT" set "PORT=%%b"
echo ============================================================
echo   HyperSignal-Hiring - local hiring radar
echo   Dashboard: http://localhost:%PORT%
echo   (the page opens by itself in a few seconds)
echo   Keep this window open. Close it or press Ctrl+C to stop.
echo ============================================================
echo.
REM Open the dashboard in the default browser once the server is up.
start "" /min "%~dp0open-dashboard.cmd"
REM Run the app in this window so you can see logs.
call npm run start
echo.
echo HyperSignal-Hiring stopped.
pause >nul
