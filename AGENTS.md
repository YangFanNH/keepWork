# AGENTS.md — 给 AI 协作者的项目速览

> 面向在本仓库里改代码的 AI / 新同学。人类开发规范见 `CONTRIBUTING.md`，
> 工程现场记录见 `docs/README.md`。**改动前先读这一页，能避开九成返工。**

## 一句话

keepWork 是 WorkBuddy 桌面端的第三方增强工具：启动宿主时开本机回环 CDP 端口，
把面板注入宿主渲染进程，做多账号、会话同步、额度看板。**不改官方安装包。**

## 不可破坏的三条硬约束

1. **`scripts/inject.js` 不要格式化、不要重排。** 1.6 MB，靠 `if/function` 上下文定位改动；
   跑一次 prettier 会产生上万行 diff，让所有维护脚本和 `verify-sources` 的特征串全部失配。
   行尾保持原样即可（当前 LF），`.gitattributes` 已设 `-text` 防自动转换。
2. **改完代码，版本升不升由用户拍板**：改动关键或量大时**必须先问**用户「是否升版本」，
   并推荐一个版本号，用户同意后才跑 `node tools/bump-version.js x.y.z`；
   没同意就别自行升版本，更别自行推送。`scripts/daemon.js` 的 `DAEMON_VERSION`
   是唯一真源，六个平台构建脚本都从它 grep。
3. **改完必须能过**：`node tools/check-syntax.js`、`node tools/check-version.js`、
   `node tools/verify-sources.js`（当前 206 项不变量，以脚本实际输出为准）、`node tools/check-packaging.js`（打包闭包与死引用）、
   `node tools/run-tests.js`（当前 46 套回归）。

> **特征串不等于生效**：`verify-sources` 的 `needle` 只检查字面量存在（曾把写在 `return` 之后的
> `injectScriptCache = ...` 判成缓存已落地）。缓存、短路、提前返回逻辑要配行为测试（连续调两次断言第二次副作用为 0）。
> 已裁页签残留死函数岛、懒加载拆分边界与打包壁纸冗余见 `docs/冗余检测与性能优化方案-20261230.md`。

## 常用命令

```bash
npm run check      # 语法 + 版本号 + 源码不变量 + 打包完整性
npm test           # 46 套回归（秒级）
npm run ci         # 上面两个都跑

pull-or-push.bat pull # 拉取 main + npm run ci + 打包 workbuddy-cn 便携包（不推送）

node tools/bump-version.js <new-version>        # 升版本（同步 4 个文件）
node tools/check-version.js             # 校验版本一致

node --experimental-sqlite tools/diagnose-account-diff.js   # 两账号差异（只读）
node --experimental-sqlite tools/diagnose-conflicts.js      # 冲突血缘两侧（只读）
node tools/verify-sources.js --json                         # 机器可读的不变量结果

npm run audit:native                    # 宿主升级后只读审计：原生界面漂移 + 与 keepWork 功能重叠（tools/audit-native-features.js）
```

## 编译产物

原生启动器由 `scripts/windows-native/main.go` 编译，产物统一放 `output/`（已忽略）：

```powershell
# 图标 + 版本信息由 go-winres 生成 .syso，再被 go build 链进 exe（缺它也能构建，只是没图标）
go install github.com/tc-hib/go-winres@latest

pwsh -File scripts/build-windows-native.ps1 `
  -OutputPath output/keepWork.exe
```

**Go 路径自动探测，别写死版本号。** 三个构建入口（`build-windows-native.ps1`、
`build-win-release.ps1`、`build-win-zip.sh`）都按这个顺序找 Go：`-GoPath` / `KEEPWORK_GO`
显式指定 → PATH 里的 `go` → `%USERPROFILE%\.keepwork-toolchains\go<版本>\bin\go.exe`
里**版本号最大**的那个。以前这里写死过 `go1.27.0` / `go1.27.5`，只要本机工具链一升级，
脚本就报「找不到 Go 1.24+」，报错信息还看不出是路径过期 —— 不要改回去。

> 本机没装 Inno Setup 6（`ISCC.exe`）时，`build-win-release.ps1`（四 profile + Setup.exe）
> 会在第一步就退出。只要便携 ZIP 的话用单 profile：
> `KEEPWORK_BUILD_PROFILE=workbuddy-cn KEEPWORK_BUILD_VERSION=x.y.z bash scripts/build-win-zip.sh`，
> 产物是 `release/windows/keepWork-x.y.z-win64.zip`。

构建完会自动把产物同步到仓库根目录（`-DeployToRoot` 默认开）。**只有根目录那份能运行**：
启动器按自身所在目录推导安装目录，放在 `output/` 里会找不到 `scripts/`，
启动时会直接提示「启动器不在安装目录」并退出。

资源声明在 `scripts/windows-native/winres/winres.json`（`ProductName` / `FileDescription` = keepWork），
图标源是 `scripts/assets/keepWork.ico`。**必须用 `go build .`（包模式）**，`go build main.go`
不会链接同目录的 `.syso`，图标会丢。

`scripts/runtime/`（内置 Node）与 `scripts/node_modules/` 同样不入库，从发行包复制。

## 本地开发收尾（Windows 本机流程，按环境自行适配）

> **这是本地开发的工作习惯，不是发布规则。** 发布仍走 `.github/workflows/release.yml`
> 与 `scripts/build-win-release.ps1`，照常产出 `Setup.exe` 与 `-Portable-` zip；
> 不要因为这一节去删发布链或改 CI。macOS/Linux 见各自的构建脚本。

本地开发只需要**仓库根目录的那一份 `keepWork.exe`**（必须与 `scripts/` 同级：启动器按自身
位置推导安装目录，放进 `output/` 会找不到 `scripts/`）。本机可以不额外保留安装版或便携
zip —— 改完代码重编这一份、重启即可。

环境前提（缺了会构建失败；路径都由脚本自动探测，不必写死）：

- **Go 1.24+**：`go` 在 PATH，或解压到 `%USERPROFILE%\.keepwork-toolchains\go<版本>\`
- **go-winres**：`go install github.com/tc-hib/go-winres@latest`（缺它只是 exe 没有图标与版本信息）
- **`scripts/runtime/`（内置 Node）与 `scripts/node_modules/ws`**：都不入库，需从发行包复制

**本地改动做完后的收尾（照做，不要让用户去跑安装程序）：**

1. `npm run ci` —— 源码不变量与 46 套回归必须全过（项数以 `node tools/verify-sources.js` 实际输出为准）
2. 改动关键/量大时**先问用户是否升版本**；同意后 `node tools/bump-version.js x.y.z`，
   并手工补 `CHANGELOG.md` 条目（bump 只写「（待补充…）」占位符）
3. `pwsh -File scripts/build-windows-native.ps1 -OutputPath output/keepWork.exe`
   —— `-DeployToRoot` 默认开，产物会自动同步到仓库根 `keepWork.exe`
4. 确认 `scripts/runtime/node/node.exe` 与 `scripts/node_modules/ws` 还在：两者都在
   `.gitignore` 里，`git clean -xdf` 或新机器 clone 后没有，缺了启动即报
   「安装文件不完整：找不到内置 Node.js」（从发行包复制回来即可）
5. 提交 git，然后只告诉用户一句：关闭 keepWork/WorkBuddy 后双击仓库根的 `keepWork.exe`

**从远端拉取时**：先确认工作区干净 → `git fetch --all --tags --prune && git pull` →
若 `DAEMON_VERSION` 变了，补齐 `scripts/runtime` 与 `node_modules` → 照 1 / 3 / 4 走一遍 →
再让用户重启。

> 只改 `scripts/*.js` 时重启即生效，但仍要重编 exe：根目录那份必须与源码版本号一致，
> 否则关于页与日志显示的版本会落后于实际代码。
> 若改动涉及 `scripts/daemon.js` 且**尚未升版本**（`DAEMON_VERSION` / `DAEMON_BUILD_ID` 未变），
> 仅关闭 WorkBuddy 不会重启后台旧 `watchdog.js` + `daemon.js`，`win-launcher.js` 会判定版本匹配并直接复用旧 daemon，
> 导致新增 HTTP 路由返回 404；本地验证前需精准结束旧 `watchdog.js` 与 `daemon.js` 进程（严禁按镜像名 `node.exe` 批量结束），或经用户确认后升版本。
> **本地快速重启（不升版本）**：运行仓库根目录的 `Stop-keepWork-Force.cmd`（或 `scripts\Stop-keepWork-Force.cmd`；底层都是 `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\stop-keepwork-force.ps1`）。
> 它只结束当前安装目录的 `keepWork.exe`（托盘 `--tray` / 前台启动器）、`win-launcher.js`、`watchdog.js`、`daemon.js`：
> 每个 PID 终止前重新校验可执行路径 / 脚本入口绝对路径 / 所属用户，复用 `windows-process-boundary.ps1` 的 `Stop-VerifiedProcess`，
> **绝不按 `node.exe` 批量结束，也不结束 WorkBuddy**；完成后清理指向已退出进程的残留 `watchdog.pid` / `tray.pid` / `.daemon.lock`。
> 随后双击仓库根 `keepWork.exe` 即拉起全新 daemon（含托盘）并加载最新 `inject.js`。

## 代码地图（按「要改什么」找）

| 想改 | 去哪 | 注意 |
|------|------|------|
| 面板 UI / 交互 | `scripts/inject.js` | 1.6 MB，别格式化；改完跑 `test-session-panel-ux` / `test-panel-window`。**与 WorkBuddy 原生重复的功能已裁剪**：面板只剩四个页签（账号 / 会话 / 增强 / 关于），分支按钮、免打扰、模型/主题/自动化/电脑页签、头像替换均不再注入；权限去原生安全中心、外观去原生外观、自定义模型去原生模型、定时任务去原生定时任务、保持唤醒去原生通用权限。`daemon.js` 的自动化调度引擎与内置任务（静默签到/弹窗自动关闭）保留，不要删；WorkBuddy profile 的 `theme/themeTakeover` 已置 false。**增强页有「Buddy 旅行 · 自动派出与领取」开关**（`#wbs-buddy-travel-switch`，`CAPS.growthDaily` 才显示）：读 `GET /api/automations` 中 id 为 `daily-growth-and-buddy` 的任务，切换走 `POST /api/automations/bulk` 的 enable/disable，面板打开与切到增强页时 `syncBuddyTravelSwitch()` 刷新状态；任务不存在（未安装或非 CN profile）整卡隐藏。**会话页顶部有「共享会话模式」状态条**（`#wbs-sess-shared-bar`），开启后自动通过 `order:99` 沉底弱化到卡片底部角落（单行淡灰字 + 下划线「切换回独立」），隐藏旧的自动同步/分叉/账号筛选控件、汇总栏「自动同步 N」以及批量栏中不适用的同步/删除所有账号副本按钮；非批量模式下每条会话行右侧提供内联自包含的直接导出/彻底删除按钮（`sessRowActionsHtml`）。**面板内二级弹窗规范**：5 个会话二级弹窗提升挂载为 `.wbs-panel` 直接子元素（避开 `.wbs-pcard` 的 `backdrop-filter` 包含块），上限用相对遮罩的 `100%`（禁 `100vh`），外层 `overflow:hidden`、主体 `flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain`，并统一接入 `bindModalScrollIsolation` 防止滚轮穿透 |
| 共享单份会话（WorkBuddy 专用） | `scripts/shared-sessions.js` + `daemon.js`（`/api/sessions/shared/*`）+ `inject.js` | **单份物理文件 + 按账号固定 `idA ↔ idB` 映射 + 切号 O(1) 原子改名**（`.jsonl` 字节零修改，仅重写小 JSON sidecar 的 ID 字段），解决云端 `edge-sync` 锁死创建者 `session_id` 导致另一账号手机端 403 的问题；开启前自动热备份并归档冗余副本（真分叉双留、排除企业号）；写出 `~/.workbuddy/.keepwork-shared-aliases.json` 供 ShareContext 识别等价 ID；配 WAL 日志 `shared-sessions-journal.json` 支持崩溃自愈。改完跑 `test-shared-sessions` |
| 宿主启动 / 重启 | `win-launcher.js` + `windows-native/main.go` + `windows-process-boundary.js` | **5.13+ 真实进程是 `versions/<ver>/WorkBuddy-app.exe`，`WorkBuddy.exe` 只是 stub**；两边必须都按安装根识别，改完跑 `test-versioned-workbuddy-process`。**启动器请求 `--stop-lifecycle` 必须带 `--caller-pid`**：helper 会结束安装目录里的 `keepWork.exe`，那是启动器的父进程，父进程一死 stdout 管道就 EPIPE（改完跑 `test-native-startup-recovery`） |
| 独立控制台模式（5.14+） | `scripts/standalone-console.js` + `daemon.js`（`/`、`/console-app.js`、`/api/client/launch`、`/api/client/activate`、签到状态接口、无 CDP 切号）+ `inject.js`（`WBS_STANDALONE`）+ `win-launcher.js` + `windows-native/main.go` | WorkBuddy 5.14+ 官方主进程主动剥离 `--remote-debugging-port`，keepWork 在不改官方包前提下自动切到独立控制台模式（优先 Edge/Chrome `--app=` 窗口，支持 `--standalone`/`--browser` 与 `WBSWITCH_STANDALONE=1/0`）。`GET /console-app.js?n=<nonce>` 校验 Host/Sec-Fetch-Site/Origin 与一次性 nonce 后直接输出 `buildInjectScript()`；无 CDP 切号先过忙碌与分叉闸门再停宿主、切凭据/投影并重启宿主。**签到状态实时刷新**：签到任务本身纯 HTTP 不依赖 CDP，但完成事件 `keepwork:accounts-updated` 只经 CDP 派发，独立页面收不到；独立模式用 `GET /api/accounts/checkin-status`（只读 SQLite+缓存）按 2s/10s 轮询并只调 `applyCheckinBadges` 局部替换签到角标（勿改成重绘整张卡），「立即签到」与开启开关走 `POST /api/accounts/checkin-now` 立即跑内置任务。**增强页精简（按模式分流，注入模式兼容保留）**：`WBS_STANDALONE` 下 `buildEnhancePane` 整卡移除 `#wbs-ac-card`（继续异常中断 / 暂存提示词 / 会话用量汇总 / 快捷短语及列表区），`wireEnhancePane` 跳过 `wireAutoContinuePane`/`wireSessionControls`，增强页只留下不依赖宿主输入区的卡片（每日签到 / Buddy 旅行 / Command Code 代理）；独立模式不再强制展开快捷短语，也不再渲染「复制 / 复制并切窗」按钮。**暂存便签已整体移除**（前端卡片、`renderStashNotes`/`wireStashNotes`、daemon `/api/stash-notes` 与 `wbs.session.stashNotes` 持久化字段全部删除）。注入模式（非 standalone，5.14.2 灰度期间的老宿主仍走 CDP）完整保留原增强页与快捷短语，快捷短语列表仍只由总开关控制；`POST /api/client/activate` 仍供其他入口置前宿主。`WBS_STANDALONE` 下仍短路 `syncAutoContinueMonitor`/`acCheckPromptOnOpen`/`acWeak`（不空转 DOM 监控、不补写指令块）；签到状态走 `GET /api/accounts/checkin-status` 与 `POST /api/accounts/checkin-now`。改完跑 `test-standalone-console`，详见 `docs/WorkBuddy5142独立控制台模式-20261229.md`（文末 2026-12-30 更新） |
| 系统托盘（Windows） | `scripts/windows-native/tray.go` + `scripts/tray-manager.js` + `daemon.js`（`/api/console/open`、`startServer()` 后 `ensure()` 每 15s）+ `main.go`（`helperMain` 分发 `--tray`）+ `build-mac-dmg.sh` 清单 | 托盘由 daemon 拉起独立原生子进程 `keepWork.exe --tray`（隐藏顶层窗口 + `Shell_NotifyIconW`；不是 message-only window，需监听 `TaskbarCreated` 以便 explorer 重启后重加图标）。`NOTIFYICONDATAW` amd64 固定 976 字节，字段顺序不可动。`tray.pid` 由托盘每 5s 重写、daemon 判 >45s 陈旧后重拉（托盘自身有 `Local\keepWork-tray-<profile>` 互斥量兜底）；托盘每 5s `GET /api/status`，连续 3 次失败自退。左键/默认菜单走 `POST /api/console/open`（token 鉴权，不在公开白名单）：CDP 已连接优先 `automationPanelSetOpen(true)` 展开宿主面板并复核 `automationPanelIsOpen()`；否则若 presence WS 在线（独立控制台已打开）先 `focusStandaloneConsoleWindowNow()` 聚焦旧窗口、不再新开，无在线窗口才 `openStandaloneConsole()`。右键菜单：打开面板 / 打开 WorkBuddy / **关闭 keepWork**（「打开数据目录」已移除）；置前宿主走 `focusWorkBuddyWindowNow()`，仅 `IsIconic` 最小化时 `SW_RESTORE`，已最大化窗口只 `SetForegroundWindow` 不缩放；「关闭」先用 `closeConsoleWindows()` 按精确标题 `<品牌> 控制台` + msedge/chrome 进程校验投递 `WM_CLOSE` 关掉独立控制台窗口，再走自身 `--stop-lifecycle --caller-pid` 彻底退出（watchdog + daemon + 托盘 + 启动器，不结束 WorkBuddy）。**关闭独立控制台窗口 = 只把界面收进托盘（不退出 keepWork）**：独立页面打开 WS `/console-presence?token=` 心跳（token+同源校验），daemon 只用在线连接数判断控制台是否开着（托盘「打开面板」/ 重复双击先聚焦旧窗口）；关窗或刷新断开只把连接移出集合，watchdog/daemon/托盘继续常驻、托盘左键/「打开面板」可重新打开控制台窗口；彻底退出只由托盘右键「关闭 keepWork」完成（`--tray-quit` 保留为命令行显式退出入口，daemon 不再调用）；面板头部不放「关闭 keepWork」按钮。**重复双击 keepWork.exe / 快捷方式不重复开窗**：`win-launcher.js` 独立模式统一走 `openOrFocusStandaloneConsole()` → `POST /api/console/open`，已有控制台时 daemon 聚焦旧窗口返回 `standalone-focus`，仅 daemon 不可用/无在线窗口时才本地 `openStandaloneConsole()`。新增 daemon require 的模块要加进 `build-mac-dmg.sh` 枚举清单；测试 `node tools/test-tray.js` + `go test -run TestTray`，详见 `docs/托盘支持-20261230.md` |
| 品牌图标 | `tools/make-ico.js` | 唯一真源；`node tools/make-ico.js --all` 生成 ICO/ICNS/前景 PNG。关于页与悬浮球都走 `WBS_LOGO`，**别再硬编码 base64 / CSS 机器人** |
| 悬浮球尺寸防放大 | `scripts/inject.js`（`createFabSizeGuard` / `createFabQuietMode` / `.wbs-fab` CSS） | **原生 36×36 1:1 布局，禁止改回 `72px + scale(0.5)`**（transform 丢失/过渡中会翻倍）；关键几何全部写内联 `!important`，`fab` 的 `transform` 只允许 `none` 或纯 `translateX`（吸边），logo/button 额外禁 `scale/rotate/translate` 与 `transition/animation`；守护在 ResizeObserver/MutationObserver 绘制前回调里核对 `logo.getBoundingClientRect()`（容差 0.5px），偏离先藏再修、实测回 36×36 才显示；root 初始隐藏只在首次样式就绪后解除一次，之后只动 fab 的 `visibility` 以免误伤已开面板；2.5s 兜底只放开 root 不放水 fab 尺寸；内联样式幂等写入防自触发死循环。改完跑 `test-fab-size-guard`，现场记录见 `docs/悬浮球防放大重构-20261225.md` |
| 右侧对话栏 | `inject.js` 的 `fallbackVisible` + `restartFallbackClock` | **没有开关**：默认先隐藏，4.5s 宽限期确认原生栏不出现才补位；原生一挂载 MutationObserver 立即收起；keepWork 栏用品牌蓝区分；改完跑 `test-native-history-nav` |
| HTTP API | `scripts/daemon.js` 里的 `req.url` 分发 | API 契约在 `inject.js` 与 `tools/test-*.js` 里都有断言 |
| 运行时大模块懒加载 | `scripts/inject.js`（`ensureRuntimeModule`）+ `daemon.js`（`POST /api/runtime-module`、`RUNTIME_MODULE_SPECS`）+ `scripts/i18n-en.js` + `markdown-preview.js`/`toast-runtime.js`/`automation-picker.js` + `build-mac-dmg.sh` 枚举清单 | 英文词典(91KB)/Markdown(89KB)/Toast(160KB)/拾取器(23KB) 不再随主注入串同步内嵌，默认产物由 1.95MB 降到 1.40MB。按需经带 `X-keepWork-Token` 的 `POST /api/runtime-module`（不在 PUBLIC_API_PATHS）：CDP/CodeBuddy 用 `Runtime.evaluate` 推送，独立控制台返回源码由前端 Blob `<script>` 加载（不用 eval）；失败降级为 markdown 纯文本、toast 同步轻量 DOM 提示、i18n 原文；`KEEPWORK_INLINE_RUNTIME_ASSETS=1` 可一键回退全内联。新增被 `readFileSync(path.join(__dirname,...))` 读取的模块要加进 mac 枚举清单；改完跑 `test-inject-script-cache` / `test-runtime-module-lazy`；打包见 `test-packaging-assets`，日志尾读/微批与整体落地见 `docs/冗余与性能优化落地-20261230.md` |
| Command Code 本地代理 | `scripts/commandcode-proxy.js` + `daemon.js`（`/api/commandcode-proxy`、`/api/commandcode-proxy-set`）+ `inject.js`（`#wbs-cc-proxy-switch`） | **默认启用**，绑定 `127.0.0.1:8787`（配置在 `DATA_DIR/commandcode-proxy.json`），转发到 `https://api.commandcode.ai/provider`，注入 `CommandCode-Session-Id`（首条 user 消息哈希）、UA 设 `curl/8.10.1`，SSE 流式透传；纯 Node 无 Python 依赖，`EADDRINUSE` 时探测 `/health` 区分旧 Python 代理；改完跑 `test-commandcode-proxy` |
| 会话内容同步 | `session-sync.js` + `session-sync-cache.js` | 指纹比较的语义见 `test-artifact-index-semantics` |
| 分组 | `session-space-sync.js` | 三向合并，缺 base 时的规则要守住 |
| 删除/归档/未读 | `session-lifecycle-sync.js` + `session-delete-backup.js` + `daemon.js` | 真删除前必须备份（跨账号生命周期同步）；`deleteSessionFiles` 已覆盖 WorkBuddy 5.13.x 全部 12 类按会话 ID 落盘路径（含 `*.meta.json`、`plans`、`changes-detail`、`changes-index`、`user-display`、`assistant-display`、`space-history/conversations`、`file-tree-manifests`），并同步清理 `session_usage` / `session_turn_interruptions` / `session_model_switch_events` 与 `edge-sync-mapping-v4.db`；删除备份支持 30 天自动清理及 `POST /api/sessions/delete-backups/delete` 主动单条删除/清空全部（`removeDeleteBackup` / `clearDeleteBackups`，含防越界与防符号链接校验）。**清单 `kind` 兼容旧品牌 `WorkDaddy-session-delete-backup`**（品牌迁移按字节复制 `record.json` 不改 `kind`，旧备份列表/恢复/删除统一走 `isValidBackupManifest`，列表也过滤非法 `kind`/`version`）；删除接口回传去重后的 `errors`，面板失败提示带具体原因（见 `docs/删除备份兼容旧品牌WorkDaddy清单-20261228.md`） |
| 冗余/无标题会话清理 | `session-cleanup.js` + `daemon.js`（`GET /api/sessions/cleanup/scan`）+ `inject.js` | 常驻工具栏按钮 `#wbs-sess-cleanup` 与弹窗 `#wbs-cleanup-modal`（独立提升挂载至 `.wbs-panel` 并绑定滚轮隔离）；纯检测四分类（无标题空会话含 `wbHomeTaskPrewarm` 预热空壳 / 有标题空内容 / SHA-256 完全重复副本 / 含内容无标题待核对），保护运行中、未知体积、刚新建与真分叉；复用 `POST /api/sessions/delete` 两阶段 `previewToken` 并在删除后调用 `refreshWorkBuddySessionList` 刷新宿主栏；纯 0 B 空壳秒清，含内容/重复项二次确认。改完跑 `test-session-cleanup` |
| 分叉 | `session-divergence.js` + `daemon.js` 的抑制表 | 处理完必须落抑制，否则「处理完还显示冲突」 |
| 额度/积分 | `credit-*.js` + `credit-usage-store.js` | 账本按天全量结算，别改成增量叠加 |
| 生成速率（TPS） | `inject.js` 的 `pollTokenRate` + `.wbs-token-rate` | **只在 `sessionStore.agentPhase === 'model_streaming'` 时显示**（预填充 `model_requesting`、等/跑工具、`model_done`、权限等待、空闲一律收起，**严禁回退「本轮均速」**）；瞬时斜率取最近 2.5s 连续流式段的最小二乘回归（预热 0.8s、停滞 1s 隐藏），数据源含 `reasoning.text` + `text.text` + `tool.args`（**不含 `tool.result`**）按 ASCII(4.0 字/token)/CJK(1.22 字/token) 估算 + 工具 envelope 平滑开销，并用 `usage.outputTokens` 相邻跳变差在线校准 `scales[modelId]`（`outputTokens` 只在子调用边界跳变，**不可直接差分做瞬时值**）；靠 `messageStore/sessionStore.subscribe` 驱动、按块缓存已扫长度；改完跑 `test-token-rate`，详见 `docs/生成速率误报与流式阶段重构-20261228.md` |
| 账号/凭据 | `lib.js` + `profiles.js` | 版本化布局、ACL、lineage 互斥；**凭据路径跟随官方迁移**（5.13.0 起 `~/.workbuddy/auth/`，`resolveAuthFile` 按 `lastRefreshTime` 选真在用的那份） |
| 连续登录手动发送 | `streak-send.js` + `growth-active.js` + `daemon.js`（`/api/growth/streak-send/*`）+ `inject.js` | 账号卡片在今日未活跃时显示「发送消息」与配置齿轮（仅手动触发）。**采用免切号云端直发**：读取目标账号备份 `accessToken` 后台调用 `activateGrowthAccount` 发送自定义消息与免费模型（按 `window.wb.models.list()` 的 `credits: x0.00` 判定，默认 `hy4.1-flash`，过滤 `custom-local:`），不切换账号、不刷新窗口、不在本地建冗余会话；热力墙点亮后服务端连续天数约延迟 30 秒更新，前后端均在 35 秒后强制补刷一次 `/api/growth/streak`；改完跑 `test-streak-send` |
| 会话库读写 | `session-db.js` / `codebuddy-session-store.js` | 有 SQLite 与内存两种后端 |
| 宿主版本兼容提示 | `host-compat.js`（判定与措辞）+ `inject.js` 的 `wbsHostCompatApply`（渲染角标/关于页说明） | 实测版本清单只有 `TESTED` 一处，**精确匹配才算已验证**（补丁版 5.13.3 也要提示）；读不到版本判 `unknown` 且**不显示**；改完跑 `test-host-compat`，并确认 `build-mac-dmg.sh` 清单里有这个文件 |
| 自动检查更新 / 一键自动安装 | `daemon.js` 的更新区段 + `update-assets.js`（资产分流）+ `apply-update.ps1/sh/vbs` | 更新源是 `UPDATE_REPO` 指向的本仓库 Releases（面板打开即 `force=1` 检查）。**替换前必须先结束安装目录里的 `keepWork.exe`**：它常驻前台并锁着自身（`main.go` 的 `cmd.Run` 阻塞），不结束则便携版 Move 不了目录、Setup 覆盖不了 exe；且顺序必须「启动器 → watchdog/daemon → WorkBuddy」，反过来启动器会先弹「启动失败」。Setup 静默安装**必须带 `/DIR`**，Inno 的 `DefaultDirName` 是 `%LOCALAPPDATA%\Programs`，否则另装一份。便携版只能拿 `-Portable-` ZIP、安装版只能拿 `Setup.exe`（串包会重复安装或绕开回滚）。改完跑 `test-update-assets` |
| 上传 GitHub / 打发布标签 | `pull-or-push.bat`（拉取/推送双模式）+ `tools/scrub-history*.js/sh` | **bat 必须 GBK + CRLF**，存 UTF-8 会把 `echo` 的命令名切掉；隐私要查两遍（工作树 + 历史），见下方「发布」 |

## 数据在哪（不在仓库里）

- 应用数据：Windows `%APPDATA%\keepWork`（`meta.json`、日志、分叉登记簿 `session-diverged.json`）；
  自动更新产物在 `%APPDATA%\keepWork\update\`（下载包、`apply.log` 替换日志、
  `update-debug.log` 分阶段诊断、`last-attempt.json` 最近一次尝试）
- 提权兼容许可：`%APPDATA%\keepWork\windows-elevated-consent.json`（v2 目录列表，绑定用户 SID + profile + 绝对目录，兼容读旧版单条记录）。`main.go` 的 `promptElevatedSessionConsent` 在 UAC 关闭桌面首次运行弹原生风险确认框并自动写许可；`win-launcher.js` 的 `confirmSwitchDaemonDirectory` 在跨目录 daemon 冲突时确认后调用 `--stop-lifecycle --caller-pid` 切换。两处确认框默认按钮均为「否」，不可改成静默授权
- 旧品牌目录：`<同一父目录>/WorkDaddy`。`ensureDirs` 启动时调
  `migratePreviousBrandDataDir` 做一次性导入（只复制不移动、不覆盖、跳过缓存与日志、
  旧 daemon 未退出就跳过），标记文件 `.brand-migration.json`。
  改这块要守住三条：不覆盖已有文件、不删源目录、`source-running` 时不写标记。
- 旧版进程拦截：`main.go` 的 `promptStopPreviousBrand` 在启动前枚举旧版进程
  （路径落在 `\WorkDaddy\` 下或叫 `WorkDaddyLauncher.exe`），弹窗问用户是否关闭，
  确认后走 `terminateExactProcess`（会校验路径，防 PID 复用）。
  只读查询：`keepWork.exe --list-previous-brand`。
- 宿主数据：`%USERPROFILE%\.workbuddy`（`workbuddy.db`、`projects/`）
- 诊断工具统一用 `tools/lib/local.js` 解析，支持 `--data` / `--wb` / `--db` 覆盖，
  **不要把绝对路径写回代码**。

## 改动的思维模型

- **同步是双向的**：任何「某字段不同步」的修复，都要问「反方向会不会被覆盖」。
  现有做法是三向基线（base/ours/theirs），没有基线时选保守值（如 `is_playground` 按非任务）。
- **冲突 ≠ 差异**：时间戳、内嵌会话 id、锁文件、路径正反斜杠都会造成假冲突，
  比较前必须归一化（`canonicalArtifactIndex`、`normalizeWsKey`）。
- **前端判定不要用 `aria-label` 包含匹配**：文档标题里出现「停止」就会让「生成中」永久为真。
- **Electron 浮层必须显式 `app-region: no-drag`**：宿主顶部菜单栏（`#workbuddy-menubar-container`）与顶栏（`.titlebar-row.workbuddy-topbar`）带 `app-region: drag`；默认 `none` 即使 `z-index` 最高也不会挖空系统窗口拖拽区，面板贴近顶部时右上角关闭/缩放按钮会被系统 `WM_NCHITTEST` 直接吞掉。所有可能重叠顶部的 keepWork 面板、手柄与浮层都需保留 `-webkit-app-region:no-drag;app-region:no-drag`（切勿用 `*` 通配，避免产生海量拖拽区域矩形）。
- **杀掉启动器的父进程 = 杀掉启动器**：`keepWork.exe` 用 `io.MultiWriter` 把子进程 stdout
  转发成管道，父进程一死子进程写日志就是 EPIPE，Node 对未监听的 stream error 直接退出
  （日志会「停在一行、无异常、无退出码」）。凡是按镜像名批量结束进程的 helper，都要排除
  调用者及其祖先链；启动器的标准流必须挂空 error 监听器、日志先落盘再写 stdout。
- **日志停在一行时先横向对比**：别的日志（daemon/watchdog）还在推进而启动器日志停了，
  说明是启动器进程没了，不是它卡住了——别一头钻进「超时了」的假设。
- **官方更新会整包覆盖 `scripts/`**：修完顺手往 `tools/verify-sources.js` 的 `RULES` 里加一条特征，
  否则下次更新静默丢掉这处修复。


## 发布（上传 GitHub）

**触发规则（AI 协作必须遵守）**：改完代码后，若改动关键或较多，**先问用户是否升版本**并
给出推荐版本号，由用户拍板。用户确认升级、`bump-version` 执行完且校验通过后，
**才执行一遍** `pull-or-push.bat`。用户没让升版本就不要推。推送脚本已做幂等与
单实例保护（见下），正常流程中不要重复执行、更不要在上一次还没跑完时再启动一个。

双击 `pull-or-push.bat` 会弹编号菜单（`1` 拉取 / `2` 推送 / `Q` 退出）；也支持参数
`pull` / `build` / `--no-push`（拉取模式）、`push`（推送模式）与第二个参数 `nopause`
（结束不暂停）。拉取模式：查分支与远程 → 扫隐私 → 处理未提交改动 → 拉取 `main` →
`npm run ci` → 打包 `release\windows\keepWork-<版本>-win64.zip`，不推送。推送模式在
拉取后先比较本地与远端 `main` 的**内容差异**（`git diff --quiet HEAD origin/main`），
没有差异就直接取消退出，不继续测试/打包/推送。有差异时进入标签确认：询问「是否打 tag」，
选打 tag 会推荐一个未被占用的 `vX.Y.Z`（当前版本标签已占用则修订号加一），提示里可直接
改成其他版本号（格式 `x.y.z`；低于当前源码版本或标签已指向旧提交会被要求重输）。
所选版本等于当前版本直接使用；高于当前版本会自动执行 `node tools\bump-version.js`
并提交 `chore(release)`（新小节按上一发布标签..HEAD 的提交记录自动归类生成「新增/修复/
性能优化/变更」，发布前建议检查润色；仅在没有可归类提交时才保留占位符）。之后跑 `npm run ci`、
本地打包、校验对象格式、推 `main`，再按所选标签创建并推送（触发 GitHub Actions 发版）；
选不打 tag 则只推分支，幂等标记只在真正推了 tag 时写入。双模式都带单实例锁
`%TEMP%\keepwork-push.lock`、隐私两遍检查（工作树 + 历史，只认 Git for Windows bash）与
GBK + CRLF 编码；打包前若 `KEEPWORK_PYTHON` 未设，脚本会回落 `~/.workbuddy/binaries/python`
自带的 Python（本机没有系统 Python 时 `build-win-zip.sh` 需要它）。

只想同步最新代码、出便携包而不推送：直接跑 `pull-or-push.bat pull`（或双击后选 `1`），
与推送模式共用同一套隐私检查、`git pull --rebase`、`npm run ci` 与 `build-win-zip.sh`，
拉取与打包逻辑只在 `pull-or-push.bat` 一处维护。该 bat 是 **GBK + CRLF**，改动必须按
GBK 读写（先 `iconv -f GBK` 转 UTF-8 编辑，再转回去）。

**幂等 + 单实例锁**：脚本开头拿 `%TEMP%\keepwork-push.lock` 当互斥锁，抢不到锁就直接退出
（提示已有实例在跑），`exit` 前统一删锁；上层再套一层「一轮改动只推一次」的确认，
避免重复推。重复执行不会造成重复打包/重复标签，但会浪费一次 CI，所以正常只跑一遍。

**推送前会校验对象格式。** GitHub 仓库是 SHA-1 还是 SHA-256 在建仓时定死、之后不可改，
两侧不一致时 git 只报 `the receiving end does not support this repository's hash algorithm`，
字面看不出是格式问题（实测踩过：远程 SHA-256、本地 SHA-1，认证全对也推不上去）。
`tools/check-push-format.js` 按哈希长度判定（40=SHA-1 / 64=SHA-256），不一致时用
`tools/convert-object-format.sh <sha1|sha256>` 转换：fast-export 出内容流再 fast-import，
提交/作者/时间/标签全保留；**`git init` 会重置 config，`core.hooksPath` 等必须搬回来**。

**建仓时的初始化文件不是空的**：远程可能留一条 `Initial commit`（自带 README 或
LICENSE）。确认内容可弃后再 `git push --force-with-lease`，别用 `pull --rebase`
把无关历史合进来 —— 也要先看清它有没有把项目许可证换成建仓默认值。

**仓库必须是 SHA-1，不能是 SHA-256。** GitHub Actions 的 `actions/checkout` 在 SHA-256
仓库上直接失败（内部 `git fetch` 撞上同一个 hash algorithm 错误），一推送就是红叉，
后续步骤全部 skipped，一个都执行不到。而 GitHub **不提供事后切换对象格式**，只能删库
重建。建仓时保持默认 SHA-1，别选 SHA-256 —— 那会让 CI 与自动打包全部失效。

**流水线踩过的六个坑（都已修，别再踩）：**

1. workflow 级 `env` 里**别用 `inputs.*`** —— 它只在 `workflow_dispatch` 下存在，
   push 事件引用会让整个 workflow 判为无效且**静默不运行**（workflow 显示 active，
   运行列表里一条都没有）。用 `github.event.inputs.*`。
2. **回归测试必须跑在 windows-latest，且不要加 `shell: bash`** —— 测试依赖 Windows
   路径语义，而 Git Bash 的 MSYS 转换会把传给子进程的 `C:\...` 改写成 `/c/...`，
   路径比对就失败。需要 `$GITHUB_OUTPUT` 的步骤才单独加 bash。
3. **两个构建脚本的 profile 名不一样**：`build-win-zip.sh` 用 `workbuddy-cn`，
   `build-linux-deb.sh` 用短名 `cn`。传错**不会报错**——四个包全被 `return` 跳过、
   脚本仍 exit 0，直到产物核对才暴露成「构建成功却没有文件」。
4. `build-win-zip.sh` 默认从 npmmirror 下载 Node，**海外 runner 上不可靠**；CI 里
   显式设 `KEEPWORK_NODE_URL` 走 nodejs.org（`build-linux-deb.sh` 本来就是官方源）。
5. 打包依赖 `scripts/Start-keepWork.cmd` / `Stop-keepWork.cmd`（便携包根目录入口）。
   它们曾长期漏提交，导致 staging 必然失败；本地因为残留副本所以看不出来。
6. 图标只认 `release/keepWork.ico` 会让 Inno 编译失败（iss 里写死了
   `Source: scripts\keepWork.ico`）。现已回退到唯一真源 `scripts/assets/keepWork.ico`。

**改完 workflow 必须重打 tag 再推**：tag 触发用的是 **tag 所指提交**里的 workflow
文件，只推 main 不会让已有 tag 重新构建。做法：`git tag -d vX.Y.Z` 重建 → 删远程
tag → 重推。

**验证流水线时注意两点**：GitHub API 未认证每小时只有 60 次，轮询会被限流到全空；
日志下载要仓库 admin 权限，所以让失败步骤把关键输出发成 `::error::` 注解
（注解公开可读），别指望能拉日志。

**推 tag 会自动出安装包，不必本地打包。** `.github/workflows/release.yml` 在 `v*`
标签推送时构建 Windows 安装包 / 便携 zip 与 Linux deb，并直接创建 Release。
只构建 `workbuddy-cn` 一个 profile —— 完整脚本默认遍历 4 个品牌（keepWork /
keepWork-AI / CodeDaddy-CN / CodeDaddy），每个都要重新下载 Node 运行时再编译一遍，
CI 上跑四遍没必要。

**打包脚本本身自给自足**，流水线不依赖仓库里的二进制：`build-win-zip.sh` 从
npmmirror 下载 Node 22.23.1 并校验 sha256，`build-linux-deb.sh` 同样自己下载，
`scripts/node_modules/ws` 缺了会自动 npm 生成。runner 上真正要额外装的只有
Go 1.24+（编译原生启动器）、go-winres（图标与版本信息）、Inno Setup 6（iscc）。

**macOS 目前无法在 CI 构建，不要直接加 macos job。** `build-mac-dmg.sh` 的输入是
本地已存在的 `keepWork.app` 壳（`Contents/MacOS/launcher` 是带可执行位与签名的二进制，
还要保留壳内 Info.plist 与 node_modules），仓库里没有这个壳。要让 mac 自动化，只能
先把壳当构建资产上传、再由流水线拉取——那是另一个决定。

**这个 bat 必须是 GBK + CRLF，不要“顺手”存成 UTF-8。** cmd 逐行按字节偏移读批处理
文件，`chcp 65001` 改代码页后行边界算错，`echo` 的命令名被切掉，中文提示开头剩下的
`[X]` 会被当成命令执行（报「'[X]' 不是内部或外部命令」）。代价是 GitHub 网页显示乱码，
但双击运行是它唯一的用途。

**隐私检查分两遍，别只做第一遍：**

```bash
node tools/scrub-history.js --check            # 工作树
node tools/scrub-history.js --history --check  # 全部历史提交（git log -S）
```

第二遍专治「现代码干净、旧提交里还留着本机路径」——只查工作树永远发现不了。命中时
bat 自动调 `bash tools/scrub-history-git.sh` 重写历史：先 `git bundle create --all` 备份到
`.backup/`（已 ignore），重写后还要清 `refs/original/*` + `reflog expire --expire=now --all`
+ `gc --prune=now`，否则旧 blob 仍可达、`rev-list --all` 照样扫得到。

替换逻辑在 `tools/scrub-history.js` 里且**按字节**做（`Buffer.indexOf`）：仓库里同时有
UTF-8 源码与 GBK 的 `.cmd`，用 utf8 读 GBK 会得到替换字符、写回就改坏了历史文件。
脚本自身把标识拆开拼接（`'YF' + 'NH'`），别改成硬编码整串，否则清洗工具自己成了泄露点。

**自动化调用要写 `& ".\pull-or-push.bat"`，不要写 `cmd /c "pull-or-push.bat"`。**
部分终端与 Agent 工具会直接拦截 `cmd.exe`（报「cmd.exe cannot be used」），看起来像脚本
坏了，实际是调用通道被拦。同理：`choice` / `pause` 在没有交互控制台时拿不到按键，
所以自动化只能在「工作区干净 + 版本号已升」的无交互分支上跑，否则行为不可预测。

**重写历史用的 bash 必须是 Git for Windows 自带的那个。** bat 现在只认
`%ProgramFiles%\Git\bin\bash.exe`、`...\usr\bin\bash.exe`、`%LOCALAPPDATA%\Programs\Git\bin\bash.exe`
（或用 `KEEPWORK_GITBASH` 指定），**故意不再用 `where bash`**：装了 WSL 的机器上
`where bash` 先命中 `C:\Windows\System32\bash.exe`，而 WSL 把反斜杠当转义、里面也没有
git 与 node，`scrub-history-git.sh` 必失败，脚本会打「历史清洗失败，已中止」。

## 提交

约定式提交 + 中文正文，正文写「为什么」。一次提交只做一件事。
改完结构顺手更新 `docs/`（新建 `主题-YYYYMMDD.md` 并挂到索引），架构变了再同步本文件。
