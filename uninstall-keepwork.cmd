@echo off
rem keepWork uninstaller (relocatable, repo-root aware).
rem Stops the daemon/watchdog, removes shortcuts and the Programs-and-Features
rem entry, deletes only keepWork program files, and keeps the maintenance repo
rem (README.md, docs, patches, tools, .git) untouched.
setlocal
set "ROOT=%~dp0"
if /i "%~1"=="-RemoveData" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%ROOT%uninstall-repo.ps1" -RemoveData
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%ROOT%uninstall-repo.ps1"
)
echo.
if /i not "%WDD_NO_PAUSE%"=="1" pause
