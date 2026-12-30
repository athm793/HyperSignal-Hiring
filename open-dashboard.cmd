@echo off
set "PORT=4000"
if exist "%~dp0.env" for /f "usebackq tokens=1,2 delims== " %%a in ("%~dp0.env") do if /i "%%a"=="PORT" set "PORT=%%b"
REM Wait for the server to bind, then open the dashboard.
timeout /t 8 /nobreak >nul
start "" http://localhost:%PORT%
exit
