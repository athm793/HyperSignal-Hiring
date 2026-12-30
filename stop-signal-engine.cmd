@echo off
title Stop HyperSignal-Hiring
REM Ask the app to shut down, so that running checks are saved and carry on at the next start.
set "PORT=4000"
if exist "%~dp0.env" for /f "usebackq tokens=1,2 delims== " %%a in ("%~dp0.env") do if /i "%%a"=="PORT" set "PORT=%%b"
curl.exe -s -m 5 -o nul -X POST http://127.0.0.1:%PORT%/api/shutdown
if errorlevel 1 (
  echo HyperSignal-Hiring was not running.
  goto end
)
for /l %%i in (1,1,30) do (
  timeout /t 1 /nobreak >nul
  netstat -ano | findstr /c:":%PORT% " | findstr LISTENING >nul || (
    echo HyperSignal-Hiring stopped.
    goto end
  )
)
REM It is still there after 30 seconds: end that one program.
for /f "tokens=2,5" %%a in ('netstat -ano ^| findstr LISTENING ^| findstr /c:":%PORT% "') do taskkill /PID %%b /F >nul 2>&1
echo HyperSignal-Hiring stopped.
:end
timeout /t 2 /nobreak >nul
