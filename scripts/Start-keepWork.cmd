@echo off
rem keepWork 一键启动（便携包根目录入口）
rem 实际启动逻辑在 scripts\launcher.cmd；本文件只负责定位、转发参数与错误提示。
setlocal EnableExtensions
if /i not "%WBSWITCH_NO_PAUSE%"=="1" chcp 65001 >nul 2>&1
cd /d "%~dp0" >nul 2>&1
title keepWork

echo keepWork 一键启动...
echo.

if not exist "%~dp0scripts\launcher.cmd" (
  echo 错误：找不到 scripts\launcher.cmd。
  echo 请确认便携包已完整解压（不要只解压其中的单个文件）。
  if /i not "%WBSWITCH_NO_PAUSE%"=="1" pause
  exit /b 2
)

rem 想要桌面图标：右键本文件 → 发送到 → 桌面快捷方式，再把图标换成「keepWork」图标。

call "%~dp0scripts\launcher.cmd" %*
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" (
  echo.
  echo keepWork 启动失败，退出码 %RC%。日志：%APPDATA%\keepWork\launcher.log
  if /i not "%WBSWITCH_NO_PAUSE%"=="1" pause
)
exit /b %RC%
