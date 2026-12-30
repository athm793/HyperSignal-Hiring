@echo off
title Stop HyperSignal-Hiring
REM Ask the app to shut down, so that running checks are saved and carry on at the next start.
node "%~dp0scripts\app.mjs" stop
timeout /t 3 /nobreak >nul
