@echo off
rem keepWork force-stop entry (ASCII only: avoids cmd codepage issues).
rem Stops only this install directory's keepWork processes:
rem   keepWork.exe (tray/launcher), win-launcher.js, watchdog.js, daemon.js.
rem Never kills node.exe by image name and never touches WorkBuddy.
rem Details and verification live in stop-keepwork-force.ps1.
setlocal EnableExtensions
title keepWork force stop

where powershell >nul 2>nul
if errorlevel 1 (
  echo ERROR: PowerShell was not found.
  if /i not "%WBSWITCH_NO_PAUSE%"=="1" pause
  exit /b 1
)

if not exist "%~dp0stop-keepwork-force.ps1" (
  echo ERROR: stop-keepwork-force.ps1 was not found beside this file.
  if /i not "%WBSWITCH_NO_PAUSE%"=="1" pause
  exit /b 3
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0stop-keepwork-force.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"
echo.
if "%EXIT_CODE%"=="0" (
  echo keepWork stopped. Relaunch keepWork.exe to load the new code.
) else (
  echo Force stop failed with exit code %EXIT_CODE%. See messages above.
)
if /i not "%WBSWITCH_NO_PAUSE%"=="1" pause
exit /b %EXIT_CODE%
