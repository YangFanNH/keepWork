@echo off
rem keepWork force-stop entry (repository root wrapper, ASCII only).
rem Calls scripts\stop-keepwork-force.ps1 which stops only this install directory's
rem keepWork.exe (tray/launcher), win-launcher.js, watchdog.js and daemon.js.
setlocal EnableExtensions
title keepWork force stop

where powershell >nul 2>nul
if errorlevel 1 (
  echo ERROR: PowerShell was not found.
  if /i not "%WBSWITCH_NO_PAUSE%"=="1" pause
  exit /b 1
)

if not exist "%~dp0scripts\stop-keepwork-force.ps1" (
  echo ERROR: scripts\stop-keepwork-force.ps1 was not found under this directory.
  if /i not "%WBSWITCH_NO_PAUSE%"=="1" pause
  exit /b 3
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\stop-keepwork-force.ps1" -AppDir "%~dp0." %*
set "EXIT_CODE=%ERRORLEVEL%"
echo.
if "%EXIT_CODE%"=="0" (
  echo keepWork stopped. Relaunch keepWork.exe to load the new code.
) else (
  echo Force stop failed with exit code %EXIT_CODE%. See messages above.
)
if /i not "%WBSWITCH_NO_PAUSE%"=="1" pause
exit /b %EXIT_CODE%
