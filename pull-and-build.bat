@echo off
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"

rem keepWork 拉取最新代码并打包（workbuddy-cn 便携版）
rem   - 双击运行：拉取 main → npm run ci → 打包 release\windows\keepWork-<版本>-win64.zip
rem   - push-to-github.bat 会以 `pull-and-build.bat called` 调用：不暂停、不弹横幅
rem 只拉取不推送；要发布请用 push-to-github.bat。

set "BRANCH=main"
set "PROFILE=workbuddy-cn"
set "LOG=%TEMP%\keepwork-pull.log"
set "NO_PAUSE="
set "DIRTY="
if /i "%~1"=="called" set "NO_PAUSE=1"

if not defined NO_PAUSE (
  echo ==============================================================
  echo   keepWork 拉取最新代码并打包
  echo ==============================================================
)
echo.

rem ================= 1/4 环境 =================
echo [1/4] 检查环境
where git >nul 2>&1
if errorlevel 1 (
  echo   [X] 找不到 git，请先安装 Git for Windows 并加入 PATH
  goto :fail
)
where node >nul 2>&1
if errorlevel 1 (
  echo   [X] 找不到 node，keepWork 需要 Node 22.5 以上
  goto :fail
)
if not exist ".git" (
  echo   [X] 当前目录不是 git 仓库：%CD%
  goto :fail
)

for /f "delims=" %%b in ('git rev-parse --abbrev-ref HEAD') do set "CUR=%%b"
if /i not "!CUR!"=="%BRANCH%" (
  echo   [X] 当前分支是 !CUR!，本脚本只拉取 %BRANCH%
  echo       先切回来：git checkout %BRANCH%
  goto :fail
)

rem 只认 Git for Windows 自带的 bash。System32\bash.exe 是 WSL：反斜杠会被当转义，
rem WSL 里也没有 npm 与仓库路径，拿它跑 build-win-zip.sh 必然失败。
rem 装在非默认位置时，用 KEEPWORK_GITBASH 指定 bash.exe 的完整路径。
set "GITBASH=%KEEPWORK_GITBASH%"
if not defined GITBASH if exist "%ProgramFiles%\Git\bin\bash.exe" set "GITBASH=%ProgramFiles%\Git\bin\bash.exe"
if not defined GITBASH if exist "%ProgramFiles%\Git\usr\bin\bash.exe" set "GITBASH=%ProgramFiles%\Git\usr\bin\bash.exe"
if not defined GITBASH if exist "%LocalAppData%\Programs\Git\bin\bash.exe" set "GITBASH=%LocalAppData%\Programs\Git\bin\bash.exe"
if not defined GITBASH (
  echo   [X] 找不到 Git for Windows 自带的 bash（WSL 的 bash 不能用来打包）
  echo       请安装 Git for Windows，或用 KEEPWORK_GITBASH 指定 bash.exe 完整路径
  goto :fail
)
echo   环境正常，分支 %BRANCH%
echo   Git Bash：!GITBASH!

rem ================= 2/4 拉取 =================
echo.
echo [2/4] 拉取远程最新代码
for /f "delims=" %%s in ('git status --porcelain') do set "DIRTY=1"
if defined DIRTY (
  echo   [X] 工作区有未提交改动，拉取可能覆盖它们。先处理掉再重跑：
  echo         git status
  git status --short
  echo       提交：git add -A ^&^& git commit -m "..."    暂存：git stash
  goto :fail
)

for /f "delims=" %%h in ('git rev-parse HEAD') do set "OLDHEAD=%%h"
git fetch origin --tags --prune > "%LOG%" 2>&1
if errorlevel 1 (
  echo   [X] 连不上远程，拉取失败：
  type "%LOG%"
  echo       检查网络或代理；若用 SSH 通道：git remote set-url origin git@github.com:YangFanNH/keepWork.git
  goto :fail
)
git pull --rebase origin %BRANCH% >> "%LOG%" 2>&1
if errorlevel 1 (
  echo   [X] 拉取失败（多半是本地改动和远程新提交冲突）：
  type "%LOG%"
  echo       若停在 rebase 中间：先 git rebase --abort 回到拉取前，再手动处理
  goto :fail
)
for /f "delims=" %%h in ('git rev-parse HEAD') do set "NEWHEAD=%%h"
if /i "!OLDHEAD!"=="!NEWHEAD!" (
  echo   远程没有新提交，已是最新
) else (
  for /f "delims=" %%c in ('git rev-list --count "!OLDHEAD!..HEAD"') do set "NEWCOUNT=%%c"
  echo   已拉取到最新，新增 !NEWCOUNT! 个提交
)
for /f "delims=" %%l in ('git rev-parse --short HEAD') do echo   当前提交：%%l
for /f "usebackq delims=" %%v in (`node -p "require('./package.json').version"`) do set "VER=%%v"

rem ================= 3/4 校验 =================
echo.
echo [3/4] 打包前校验（npm run ci）
call npm run ci > "%LOG%" 2>&1
if errorlevel 1 (
  echo   [X] 校验或回归失败，先修好再打包（完整输出见 "%LOG%"）：
  type "%LOG%"
  goto :fail
)
echo   校验通过（源码不变量 + 回归）

rem ================= 4/4 打包 =================
echo.
echo [4/4] 打包 %PROFILE% 便携版
rem build-win-zip.sh 输出的是 UTF-8 中文；本 bat 与 cmd 默认是 GBK(936)，
rem 不切码页的话打包日志会整片乱码（git log 里的中文标题同理）。只在打包期间切 65001。
chcp 65001 >nul 2>&1
set "KEEPWORK_BUILD_PROFILE=%PROFILE%"
"!GITBASH!" scripts/build-win-zip.sh
set "BUILD_ERR=%ERRORLEVEL%"
chcp 936 >nul 2>&1
if not "%BUILD_ERR%"=="0" (
  echo   [X] 打包失败，见上面输出
  goto :fail
)
set "ZIP=release\windows\keepWork-!VER!-win64.zip"
if not exist "!ZIP!" (
  echo   [!] 打包脚本返回成功，但没找到 !ZIP!，请检查 release\windows 目录
  goto :fail
)
goto :done

:done
echo.
echo ==============================================================
echo   完成
echo ==============================================================
echo   版本：!VER!
echo   便携包：%CD%\!ZIP!
if not defined NO_PAUSE (
  echo ==============================================================
  echo.
  pause
)
exit /b 0

:fail
echo.
echo ==============================================================
echo   已中止，未生成新包。
echo ==============================================================
if not defined NO_PAUSE (
  echo.
  pause
)
exit /b 1
