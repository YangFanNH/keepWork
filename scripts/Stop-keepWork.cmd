@echo off
rem keepWork 停止入口
rem
rem keepWork 的后台服务由启动器在 WorkBuddy 启动时拉起，并随宿主退出而回收。
rem 这里刻意不做强制结束：按镜像名批量结束进程会连带上层宿主，也可能中断
rem 正在进行中的会话同步（相关教训见 AGENTS.md「改动的思维模型」）。
setlocal EnableExtensions
if /i not "%WBSWITCH_NO_PAUSE%"=="1" chcp 65001 >nul 2>&1
title keepWork

echo keepWork 停止
echo.
echo 正确的停止方式：
echo   1. 在面板「关于」页点退出，或
echo   2. 直接关闭 WorkBuddy，后台服务会随之回收。
echo.
echo 本脚本不会强制结束进程：强杀会中断正在进行的会话同步。
echo.
echo keepWork stopped.
if /i not "%WBSWITCH_NO_PAUSE%"=="1" pause
exit /b 0
