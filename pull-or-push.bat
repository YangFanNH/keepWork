@echo off
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"
chcp 936 >nul 2>&1

rem keepWork 拉取 / 推送 GitHub（合并版：拉取 + 测试 + 打包 + 推送 + 标签）
rem   双击运行   ：弹出编号菜单，1 拉取 / 2 推送 / Q 退出
rem   pull       ：拉取 - 拉取最新代码 + 跑测试 + 本地打包，不推送
rem   push       ：推送 - 拉取最新 + 询问是否打 tag/可改版号 + 跑测试 + 打包 + 推 main
rem   unlock     ：清除单实例锁与发布标记
rem   第二个参数 nopause ：结束时不暂停（给自动化调用）

set "REMOTE_URL=git@github.com:YangFanNH/keepWork.git"
set "BRANCH=main"
set "PROFILE=workbuddy-cn"
set "LOG=%TEMP%\keepwork-push.log"
set "LOCKDIR=%TEMP%\keepwork-push.lock"
set "DONEMARK=%TEMP%\keepwork-push.done"
set "MODE="
if /i "%~1"=="pull" set "MODE=pull"
if /i "%~1"=="build" set "MODE=pull"
if /i "%~1"=="--no-push" set "MODE=pull"
if /i "%~1"=="push" set "MODE=push"
set "NO_PAUSE="
if /i "%~2"=="nopause" set "NO_PAUSE=1"
set "DIRTY="
set "TAG="
set "TAGPUSHED="
set "VER="
set "LOCKED="
set "BUILT="
set "HEADTIP="
set "THISTAG="
set "GITBASH="

rem ================= unlock =================
if /i "%~1"=="unlock" (
  if exist "%LOCKDIR%" rmdir /s /q "%LOCKDIR%"
  if exist "%DONEMARK%" del /q "%DONEMARK%"
  echo   锁与发布标记已清除，可重新执行。
  if not defined NO_PAUSE pause
  exit /b 0
)

echo ==============================================================
echo   keepWork 拉取 / 推送 GitHub
echo   仓库 %REMOTE_URL%
echo ==============================================================
echo.

rem ================= 选择模式 =================
if not defined MODE (
  echo   请选择要执行的操作：
  echo     1  拉取 - 拉取最新代码 + 跑测试 + 本地打包，不推送
  echo     2  推送 - 拉取最新 + 跑测试 + 打包 + 推 main + 可选打 tag
  echo     Q  退出
  echo.
  choice /c 12Q /n /m "   请输入编号 [1/2/Q]："
  if errorlevel 3 goto :menu_exit
  if errorlevel 2 (
    set "MODE=push"
  ) else (
    set "MODE=pull"
  )
)
if not defined MODE goto :menu_exit

echo.
if /i "%MODE%"=="pull" (
  echo   本次操作：拉取（拉取最新 + 测试 + 打包，不推送）
) else (
  echo   本次操作：推送（拉取最新 + 是否打 tag + 测试 + 打包 + 推 main）
)
echo.

rem ================= 单实例锁 =================
mkdir "%LOCKDIR%" >nul 2>&1
if errorlevel 1 (
  echo   [X] 已有另一个 pull-or-push.bat 正在执行（单实例锁）。
  if exist "%LOCKDIR%\owner.txt" type "%LOCKDIR%\owner.txt"
  echo       若确认没有实例在跑（上次被强制关闭），执行：
  echo         "%~f0" unlock
  echo       然后重试。本次未做任何改动。
  goto :abort_no_unlock
)
> "%LOCKDIR%\owner.txt" echo 锁持有者：%COMPUTERNAME%  启动时间：%DATE% %TIME%
set "LOCKED=1"
echo   单实例锁已获取

rem ================= 0/8 环境 =================
echo [0/8] 检查环境
where git >nul 2>&1
if errorlevel 1 (
  echo   [X] 找不到 git，请先安装 Git for Windows 并加入 PATH
  goto :abort
)
where node >nul 2>&1
if errorlevel 1 (
  echo   [X] 找不到 node，keepWork 需要 Node 22.5 以上
  goto :abort
)
if not exist ".git" (
  echo   [X] 当前目录不是 git 仓库：%CD%
  goto :abort
)

for /f "delims=" %%b in ('git rev-parse --abbrev-ref HEAD') do set "CUR=%%b"
if /i not "!CUR!"=="%BRANCH%" (
  if /i "!CUR!"=="master" (
    git branch -M %BRANCH%
    if errorlevel 1 (
      echo   [X] 分支 master 改名为 %BRANCH% 失败
      goto :abort
    )
    echo   分支 master 已改名为 %BRANCH%
  ) else (
    echo   [X] 当前分支是 !CUR!，本脚本只操作 %BRANCH%
    echo       先切回来：git checkout %BRANCH%
    goto :abort
  )
)

rem 远程地址对齐（地址不对就把后面所有操作的前提搞错了）
git remote get-url origin >nul 2>&1
if errorlevel 1 (
  git remote add origin "%REMOTE_URL%"
  echo   已添加远程 origin
) else (
  for /f "delims=" %%u in ('git remote get-url origin') do set "CURURL=%%u"
  if /i not "!CURURL!"=="%REMOTE_URL%" (
    git remote set-url origin "%REMOTE_URL%"
    echo   远程地址已修正为 %REMOTE_URL%
  )
)

rem 只认 Git for Windows 自带的 bash。System32\bash.exe 是 WSL：反斜杠会被当转义、
rem WSL 里也没有 git 与 node，拿它跑 scrub-history-git.sh 或 build-win-zip.sh 必然失败。
rem 装在非默认位置时，用 KEEPWORK_GITBASH 指定 bash.exe 的完整路径。
set "GITBASH=%KEEPWORK_GITBASH%"
if not defined GITBASH if exist "%ProgramFiles%\Git\bin\bash.exe" set "GITBASH=%ProgramFiles%\Git\bin\bash.exe"
if not defined GITBASH if exist "%ProgramFiles%\Git\usr\bin\bash.exe" set "GITBASH=%ProgramFiles%\Git\usr\bin\bash.exe"
if not defined GITBASH if exist "%LocalAppData%\Programs\Git\bin\bash.exe" set "GITBASH=%LocalAppData%\Programs\Git\bin\bash.exe"
if not defined GITBASH (
  echo   [X] 找不到 Git for Windows 自带的 bash（WSL 的 bash 不能用来重写历史与打包）
  echo       请安装 Git for Windows，或用 KEEPWORK_GITBASH 指定 bash.exe 完整路径
  goto :abort
)
echo   环境正常，分支 %BRANCH%
echo   Git Bash：!GITBASH!

rem 打包脚本需要 Python；本机没装系统 Python 时回落到 WorkBuddy 自带的 Python
if not defined KEEPWORK_PYTHON (
  for /d %%p in ("%USERPROFILE%\.workbuddy\binaries\python\versions\*") do (
    if not defined KEEPWORK_PYTHON if exist "%%~p\python.exe" set "KEEPWORK_PYTHON=%%~p\python.exe"
  )
  if defined KEEPWORK_PYTHON echo   Python：!KEEPWORK_PYTHON!
)

rem ================= 1/8 隐私 =================
echo.
echo [1/8] 检查隐私残留
node tools\scrub-history.js --check >nul 2>&1
if errorlevel 1 (
  echo   [X] 工作树里还有本机标识，先修掉再继续：
  node tools\scrub-history.js --check
  goto :abort
)

node tools\scrub-history.js --history --check >nul 2>&1
if errorlevel 1 (
  echo   [注意] 历史提交里有本机标识，正在重写历史清除
  echo       会改变全部提交哈希，原历史会备份到 .backup 目录
  "!GITBASH!" tools\scrub-history-git.sh
  if errorlevel 1 (
    echo   [X] 历史清洗失败，已中止
    goto :abort
  )
) else (
  echo   历史与工作树都干净
)

rem ================= 2/8 未提交改动 =================
echo.
echo [2/8] 检查未提交改动
for /f "delims=" %%s in ('git status --porcelain') do set "DIRTY=1"
if defined DIRTY (
  git status --short
  echo.
  choice /c YN /n /m "   发现未提交改动，先提交再继续吗 [Y/N] "
  if errorlevel 2 (
    echo   已取消。请手动 git commit 后再运行本脚本。
    goto :abort
  )
  git add -A
  if /i "%MODE%"=="push" (
    git commit -m "chore(repo): 推送前提交本地改动"
  ) else (
    git commit -m "chore(repo): 拉取前提交本地改动"
  )
  if errorlevel 1 (
    echo   [X] 提交失败，已中止
    goto :abort
  )
  echo   已提交
) else (
  echo   工作区干净
)

rem ================= 3/8 拉取最新代码 =================
echo.
echo [3/8] 拉取远程最新代码
for /f "delims=" %%h in ('git rev-parse HEAD') do set "OLDHEAD=%%h"
git fetch origin --tags --prune > "%LOG%" 2>&1
if errorlevel 1 (
  echo   [X] 连不上远程，拉取失败：
  type "%LOG%"
  goto :net_or_auth
)
git pull --rebase origin %BRANCH% >> "%LOG%" 2>&1
if errorlevel 1 (
  echo   [X] 拉取失败（多半是本地改动和远程新提交冲突，或停在 rebase 中间）：
  type "%LOG%"
  echo       若停在 rebase 中间：先 git rebase --abort 回到拉取前，再手动处理
  goto :abort
)
for /f "delims=" %%h in ('git rev-parse HEAD') do set "NEWHEAD=%%h"
if /i "!OLDHEAD!"=="!NEWHEAD!" (
  echo   远程没有新提交，已是最新
) else (
  for /f "delims=" %%c in ('git rev-list --count "!OLDHEAD!..HEAD"') do set "NEWCOUNT=%%c"
  echo   已拉取到最新，新增 !NEWCOUNT! 个提交
)
for /f "delims=" %%l in ('git rev-parse --short HEAD') do echo   当前提交：%%l

rem 版本号：package.json 唯一事实源
for /f "usebackq delims=" %%v in (`node -p "require('./package.json').version"`) do set "VER=%%v"
if not defined VER (
  echo   [注意] 读不到 package.json 的版本号，标签与产物定位会跳过
) else (
  echo   版本：!VER!
)

rem 推送模式：拉取后本地与远端没有内容差异，直接取消，不继续测试/打包/推送
if /i "%MODE%"=="push" (
  git diff --quiet HEAD origin/%BRANCH% >nul 2>&1
  if not errorlevel 1 goto :done_nodiff
)

rem ================= 幂等：同一提交 + 同一标签已发布过则跳过 =================
if /i "%MODE%"=="push" (
  for /f "delims=" %%h in ('git rev-parse HEAD') do set "HEADTIP=%%h"
)
if /i "%MODE%"=="push" if defined VER set "THISTAG=v!VER!"
if /i "%MODE%"=="push" if defined VER if exist "%DONEMARK%" (
  findstr /x /l /c:"!HEADTIP!|!THISTAG!" "%DONEMARK%" >nul 2>&1
  if not errorlevel 1 (
    echo   [=] 提交 !HEADTIP! 已按 !THISTAG! 发布过，跳过重复执行（幂等）。
    goto :done
  )
)

rem ================= 4/8 标签确认（仅推送模式） =================
echo.
echo [4/8] 标签确认
if /i not "%MODE%"=="push" (
  echo   拉取模式，跳过
  goto :after_tag
)
choice /c YN /n /m "   本次推送是否打 tag 并触发 GitHub Actions 发版 [Y/N] "
if errorlevel 2 goto :no_tag

if not defined VER (
  echo   [X] 读不到 package.json 的版本号，无法确认 tag 版本，已中止
  goto :abort
)

rem 推荐一个未被占用的 tag 版本：当前版本标签未占用就沿用，否则修订号加一继续找
set "REC=!VER!"
git rev-parse -q --verify "refs/tags/v!REC!" >nul 2>&1
if errorlevel 1 goto :rec_ok
for /f "tokens=1-3 delims=." %%a in ("!VER!") do (
  set "RV_MAJ=%%a"
  set "RV_MIN=%%b"
  set "RV_PAT=%%c"
)
:rec_loop
set /a "RV_PAT=RV_PAT+1"
set "REC=!RV_MAJ!.!RV_MIN!.!RV_PAT!"
git rev-parse -q --verify "refs/tags/v!REC!" >nul 2>&1
if errorlevel 1 goto :rec_ok
goto :rec_loop

:rec_ok
:ask_tag_ver
set "INPUT="
set /p "INPUT=   请输入 tag 版本号（推荐 v!REC!；直接回车沿用，可输入其他 x.y.z）: "
if not defined INPUT set "INPUT=!REC!"
for /f "tokens=1" %%x in ("!INPUT!") do set "TV=%%x"
if /i "!TV:~0,1!"=="v" set "TV=!TV:~1!"
node -e "process.exit(/^[0-9]+\.[0-9]+\.[0-9]+$/.test(process.argv[1])?0:1)" "!TV!"
if errorlevel 1 (
  echo   [注意] 版本号格式应为 x.y.z（例如 !REC!），请重新输入。
  goto :ask_tag_ver
)
node -e "const a=process.argv[1].split('.').map(Number),b=process.argv[2].split('.').map(Number);for(let i=0;i<3;i++){if(a[i]<b[i])process.exit(1);if(a[i]>b[i])process.exit(0)}process.exit(0)" "!TV!" "!VER!"
if errorlevel 1 (
  echo   [注意] tag 版本 !TV! 低于当前源码版本 !VER!，请重新输入。
  goto :ask_tag_ver
)
set "TAG=v!TV!"
git rev-parse -q --verify "refs/tags/!TAG!" >nul 2>&1
if errorlevel 1 goto :tag_free
for /f "delims=" %%t in ('git rev-list -n 1 "!TAG!"') do set "TAGTIP=%%t"
for /f "delims=" %%h in ('git rev-parse HEAD') do set "HEADTIP=%%h"
if /i "!TAGTIP!"=="!HEADTIP!" goto :tag_free
echo   [注意] 标签 !TAG! 已指向旧提交 !TAGTIP!，请换一个版本号（推荐 v!REC!）。
goto :ask_tag_ver

:tag_free
echo   已选择 tag：!TAG!
if /i "!TV!"=="!VER!" goto :tag_ready
echo   源码版本 !VER! 将升级为 !TV!，执行 node tools\bump-version.js !TV!
chcp 65001 >nul 2>&1
node tools\bump-version.js !TV!
set "BUMP_ERR=%ERRORLEVEL%"
chcp 936 >nul 2>&1
if not "%BUMP_ERR%"=="0" (
  echo   [X] 版本升级失败，已中止
  goto :abort
)
git add -A
git commit -m "chore(release): !TV!"
if errorlevel 1 (
  echo   [X] 提交版本升级失败，已中止
  goto :abort
)
set "VER=!TV!"
echo   [注意] CHANGELOG.md 已插入 !TV! 小节占位，记得手工补全变更说明后再发布。
:tag_ready
goto :after_tag

:no_tag
echo   本次不打 tag，仅推送分支。
:after_tag

rem ================= 5/8 测试 =================
echo.
echo [5/8] 跑测试（npm run ci）
call npm run ci > "%LOG%" 2>&1
if errorlevel 1 (
  echo   [X] 校验或回归失败，已中止（完整输出见 "%LOG%"）：
  type "%LOG%"
  goto :abort
)
echo   测试通过（源码不变量 + 回归）

rem ================= 6/8 本地打包 =================
echo.
echo [6/8] 打包 %PROFILE% 便携版
rem build-win-zip.sh 输出的是 UTF-8 中文；本 bat 与 cmd 默认是 GBK(936)，
rem 不切码页的话打包日志会整片乱码。只在打包期间切 65001，结束立刻切回 936，
rem 且 chcp 之间只放 ASCII 行（cmd 按字节读 GBK 批处理，夹中文会切错行）。
chcp 65001 >nul 2>&1
set "KEEPWORK_BUILD_PROFILE=%PROFILE%"
"!GITBASH!" scripts\build-win-zip.sh
set "BUILD_ERR=%ERRORLEVEL%"
chcp 936 >nul 2>&1
if not "%BUILD_ERR%"=="0" (
  if "%BUILD_ERR%"=="3" (
    echo   [注意] 打包脚本拒绝非 ASCII 文件路径，已中止
  ) else (
    echo   [X] 打包失败（退出码 %BUILD_ERR%），已中止
  )
  goto :abort
)
if not defined VER (
  echo   [注意] 读不到版本号，无法定位产物，已中止
  goto :abort
)
set "ZIP=release\windows\keepWork-!VER!-win64.zip"
if not exist "!ZIP!" (
  echo   [X] 打包脚本返回成功，但没找到 !ZIP!，请检查 release\windows 目录
  goto :abort
)
echo   便携包：%CD%\!ZIP!
set "BUILT=1"

rem ================= 拉取模式到此为止 =================
if /i "%MODE%"=="pull" (
  echo.
  echo [7/8] 推送到 GitHub：拉取模式，跳过
  echo [8/8] 打标签并触发自动发版：拉取模式，跳过
  goto :done_local
)

rem ================= 7/8 连通性 + 推送分支 =================
echo.
echo [7/8] 连接 GitHub 并推送 %BRANCH%
echo   首次连接若弹出 GitHub 登录窗口，请在浏览器里完成授权
git ls-remote --heads origin > "%LOG%" 2>&1
if errorlevel 1 (
  echo   [X] 连不上远程
  type "%LOG%"
  goto :net_or_auth
)
echo   连接正常

node tools\check-push-format.js --remote-refs "%LOG%"
if errorlevel 1 (
  echo   [X] 哈希算法和远程不一致，按上面给的方案处理后重试
  goto :abort
)

git push -u origin %BRANCH%
if errorlevel 1 goto :push_failed
echo   分支已推送

rem ================= 8/8 标签 + 自动发版 =================
echo.
echo [8/8] 打标签并触发自动发版
if not defined TAG (
  echo   本次未选择打 tag，跳过；分支已更新
  goto :done
)
if not defined VER (
  echo   [注意] 读不到版本号，跳过打标签
  goto :done
)

git rev-parse -q --verify "refs/tags/!TAG!" >nul 2>&1
if not errorlevel 1 goto :tag_exists
git tag -a "!TAG!" -m "keepWork !VER!"
if errorlevel 1 (
  echo   [X] 创建标签 !TAG! 失败
  goto :abort
)
git push origin "refs/tags/!TAG!"
if errorlevel 1 (
  echo   [X] 标签推送失败。若远程已有同名标签，先删掉再重试：
  echo         git push origin :refs/tags/!TAG!
  goto :abort
)
set "TAGPUSHED=1"
echo   已创建并推送标签 !TAG!
goto :done

:tag_exists
for /f "delims=" %%t in ('git rev-list -n 1 "!TAG!"') do set "TAGTIP=%%t"
for /f "delims=" %%h in ('git rev-parse HEAD') do set "HEADTIP=%%h"
if /i not "!TAGTIP!"=="!HEADTIP!" (
  echo   [X] 标签 !TAG! 已指向 !TAGTIP!，当前提交是 !HEADTIP!，已中止
  goto :abort
)
echo   标签 !TAG! 已存在且指向当前提交，跳过创建
rem 本地 tag 可能还没推到远端：补推一次，远端已有同一提交的 tag 时无副作用
git push origin "refs/tags/!TAG!"
if errorlevel 1 (
  echo   [X] 标签 !TAG! 推送失败。远程已有同名标签时先删掉再重试：
  echo         git push origin :refs/tags/!TAG!
  goto :abort
)
set "TAGPUSHED=1"
echo   已确保标签 !TAG! 在远端
goto :done

rem ================= 无内容差异取消 =================
:done_nodiff
if exist "%LOCKDIR%" rmdir /s /q "%LOCKDIR%" >nul 2>&1
set "LOCKED="
echo.
echo ==============================================================
echo   已取消：本地与远端 %BRANCH% 没有内容差异，无需推送。
echo ==============================================================
exit /b 0

rem ================= 仅拉取打包的收尾 =================
:done_local
if exist "%LOCKDIR%" rmdir /s /q "%LOCKDIR%" >nul 2>&1
set "LOCKED="
echo.
echo ==============================================================
echo   完成（拉取模式，未推送到 GitHub）
echo ==============================================================
echo   分支 %BRANCH%
if defined VER echo   版本：!VER!
if defined BUILT echo   便携包：%CD%\!ZIP!
echo ==============================================================
echo.
if not defined NO_PAUSE pause
exit /b 0

rem ================= 推送收尾 =================
:done
if /i "%MODE%"=="push" if defined TAGPUSHED (
  for /f "delims=" %%h in ('git rev-parse HEAD') do set "HEADTIP=%%h"
  > "%DONEMARK%" echo !HEADTIP!^|!TAG!
)
if exist "%LOCKDIR%" rmdir /s /q "%LOCKDIR%" >nul 2>&1
set "LOCKED="
echo.
echo ==============================================================
echo   完成
echo ==============================================================
echo   仓库 %REMOTE_URL%
echo   分支 %BRANCH%
if defined TAG echo   标签 !TAG!
if defined BUILT echo   本地便携包：%CD%\!ZIP!
echo.
if defined TAG (
  echo   已推标签后 GitHub Actions 会自动打包并发布 Release（Windows Setup/Portable、Linux deb）
  echo   查看进度：https://github.com/YangFanNH/keepWork/actions
) else (
  echo   本次未打 tag，未触发 GitHub Actions 发版；如需发版请重新推送并选择打 tag。
)
echo ==============================================================
echo.
if not defined NO_PAUSE pause
exit /b 0

rem ================= 退出 / 失败分支 =================
:menu_exit
echo.
echo   已退出，未做任何改动。
echo.
if not defined NO_PAUSE pause
exit /b 0

:abort_no_unlock
echo.
echo ==============================================================
echo   已中止。锁由另一个实例持有，本次未做任何改动。
echo ==============================================================
echo.
if not defined NO_PAUSE pause
exit /b 1

:net_or_auth
findstr /i /c:"Could not connect" /c:"Failed to connect" /c:"unable to access" /c:"timed out" /c:"Connection refused" "%LOG%" >nul 2>&1
if not errorlevel 1 goto :net_fail
findstr /i /c:"Authentication failed" /c:"could not read Username" /c:"Permission denied" /c:"403" /c:"401" /c:"Repository not found" "%LOG%" >nul 2>&1
if not errorlevel 1 goto :auth_fail
goto :abort

:net_fail
echo.
echo   网络连不上 github.com。常见处理：
echo     1^) 开了代理就把端口填进来（按自己软件改，7890 是 Clash 默认）：
echo          git config --global http.proxy http://127.0.0.1:7890
echo        关掉代理：
echo          git config --global --unset http.proxy
echo     2^) 改用 SSH 通道：
echo          git remote set-url origin git@github.com:YangFanNH/keepWork.git
goto :abort

:auth_fail
echo.
echo   认证失败。GitHub 不接受账号密码，只能走浏览器授权或令牌：
echo     1^) 重跑本脚本，在弹出的 GitHub 登录窗口点 Sign in 走浏览器授权
echo     2^) 或用 SSH 通道：
echo          git remote set-url origin git@github.com:YangFanNH/keepWork.git
echo     3^) 或确认凭据管理器可用：
echo          git config --global credential.helper manager
goto :abort

:push_failed
echo.
echo   [X] 推送被拒绝
echo.
echo   若提示 fetch first / refused to merge unrelated histories，
echo   多半是建仓时勾了 README 之类的初始化文件，远程已有一条无关提交：
echo         确认远程没有别的内容后，覆盖掉：
echo         git push --force origin %BRANCH%
echo   若提示 non-fast-forward，说明远程有本地没有的正常提交：
echo         git pull --rebase origin %BRANCH%
goto :abort

:abort
if defined LOCKED if exist "%LOCKDIR%" rmdir /s /q "%LOCKDIR%" >nul 2>&1
set "LOCKED="
echo.
echo ==============================================================
echo   已中止。远程仓库没有任何东西被改动。
echo ==============================================================
echo.
if not defined NO_PAUSE pause
exit /b 1
