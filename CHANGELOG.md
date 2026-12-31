# 更新日志

本项目版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)：
`主版本` 破坏兼容、`次版本` 加功能、`修订号` 只修缺陷。
**每次改动都要升版本号**，用 `node tools/bump-version.js <x.y.z>` 统一改，
`node tools/check-version.js` 校验各处是否同步（详见 `CONTRIBUTING.md`）。

1.2.x 及更早的逐次改动见 `git log --oneline`，这里只记每个发布版本的用户可见变化。

## [2.9.2] - 2026-12-31

### 修复

- **托盘左键/右键/退出全部失灵**
  - 根因：`tray.go` 的 `runTray` 先 `CreateWindowExW` 建隐藏窗口、再 `GetMessageW` 泵消息，中间隔着 `go t.monitor()`；Go goroutine 跨 OS 线程迁移导致窗口与消息循环不在同一线程（违反 Win32 窗口线程亲和），`Shell_NotifyIconW` 投递的点击回调消息永远滞留在窗口线程队列。表现为托盘图标正常显示、`tray.pid` 持续刷新、`tray.log` 无任何报错，但左键不出面板、右键不出菜单、菜单里的「关闭 keepWork」也无法触发
  - 修复：`runTray` 在 `initWindow()` 之前 `runtime.LockOSThread()` 并 `defer runtime.UnlockOSThread()`，保证创建窗口、消息循环与 WndProc 回调始终在同一 OS 线程
  - 回归：`tray_test.go` 新增 `TestTrayMessageLoopPinnedToWindowThread`，`test-tray` 新增线程锁顺序断言，`verify-sources` 新增 `native-tray-os-thread-lock`

## [2.9.1] - 2026-12-30

### 变更

- **关闭 keepWork 窗口只收进托盘，托盘退出才彻底退出**
  - 独立控制台窗口关闭/刷新不再触发退出：`daemon.js` 移除 1.5s 宽限计时与 `--tray-quit` 回退链（`scheduleConsoleCloseQuit` / `requestKeepWorkQuitFromConsole` / `spawnDaemonStopLifecycleFallback`）
  - `/console-presence` WS 心跳只记录控制台窗口在线数，用于托盘「打开面板」与重复双击时聚焦旧窗口；关窗后在线数归零，点托盘图标可重新打开控制台窗口，watchdog/daemon/托盘继续常驻
  - 彻底退出仍只由托盘右键「关闭 keepWork」完成；`keepWork.exe --tray-quit` 保留为命令行显式退出入口
  - 同步更新 `test-tray` / `test-standalone-console` / `verify-sources` 断言与 `AGENTS.md`、`docs/托盘支持-20261230.md`

## [2.9.0] - 2026-12-30

### 新增

- **Windows 系统托盘图标与面板入口**
  - 原生 `keepWork.exe --tray`：隐藏顶层窗口 + Shell_NotifyIconW，TaskbarCreated 自愈，纯 Win32 无第三方依赖
  - daemon 拉起并每 15s 巡检托盘进程，按 `tray.pid` 新鲜度 + PID 存活双重判断
  - 托盘菜单：打开面板 / 打开 WorkBuddy / 退出 keepWork（走 `--stop-lifecycle` 精确清理）
  - 新增 `POST /api/console/open`（需 token）：CDP 已注入优先展开宿主面板，否则打开独立控制台
- **彻底退出与关闭独立控制台**
  - 托盘菜单末项改为「关闭 keepWork」，彻底结束 watchdog/daemon/托盘/启动器（不动 WorkBuddy）
  - 新增 `keepWork.exe --tray-quit`：FindWindow + PostMessage 通知托盘完成同一退出流程
  - 独立控制台建立 `/console-presence` WS 心跳（token + 同源校验）；最后一个窗口关闭 1.5s 后通知托盘退出，刷新重连取消；2.5s 未退/无托盘回退 `--stop-lifecycle`
- **强制停止 keepWork 进程脚本**
  - 仓库根 `Stop-keepWork-Force.cmd` + `scripts/stop-keepwork-force.ps1`：按精确入口脚本路径结束本安装目录 keepWork.exe（托盘/启动器）、win-launcher.js、watchdog.js、daemon.js
  - 复用 `scripts/windows-process-boundary.ps1` 的 `Stop-VerifiedProcess`，不按 node.exe 批量结束、不碰 WorkBuddy；清理已退出 PID 的 `tray.pid` / `watchdog.pid` / `.daemon.lock`
- **独立控制台复用与窗口聚焦**
  - 重复双击 `keepWork.exe` 不再新开控制台：优先 `POST /api/console/open` 聚焦已有窗口
  - 关闭 keepWork 时一并关闭独立控制台窗口：按精确窗口标题 + msedge/chrome 进程校验后投递 WM_CLOSE
  - 已在线（presence WS）时打开面板只聚焦已有控制台；宿主窗口仅在最小化时 SW_RESTORE，已最大化只 SetForegroundWindow

### 修复

- **独立控制台精简增强页并移除暂存便签**
  - 独立模式整卡移除「会话」（继续异常中断/暂存提示词/会话用量汇总/快捷短语），不再绑定宿主相关控件
  - 增强页独立模式只保留不依赖宿主输入区的卡片：每日签到 / Buddy 旅行 / Command Code 代理
  - 移除暂存便签前端卡片与逻辑、`/api/stash-notes` 与持久化字段及对应单测
  - 注入模式（5.14.2 之外仍走 CDP 的老宿主）保留原增强页与快捷短语，按 `WBS_STANDALONE` 分流
- **修复 buildInjectScript 缓存永不生效（不可达语句）**
  - 旧实现把 `injectScriptCache` 写在 `return` 之后且缓存未替换占位符的 `source`，每次注入重建 ~1.95MB、9 次读盘耗 28–34ms
  - 改为先完成全部占位符替换到 `finalScript`，再写缓存并返回；命中缓存 0 读盘（实测 ~0.1ms/次）
  - 新增 `tools/test-inject-script-cache.js` 行为测试（18 项），`verify-sources` 增补缓存生效不变量

### 性能优化

- **英文词典 / Markdown / Toast / 拾取器按需懒加载，默认注入串降至 1.40MB**
  - 抽出 `scripts/i18n-en.js`（1,816 个唯一键，逐字迁移、幂等写 `window.__wbsI18nEnDict`）
  - `buildInjectScript` 默认不再同步内嵌 markdown(89KB) / toast(160KB) / i18n(91KB) / picker(23KB)，默认产物由 1,950.1KB 降至 1,400.7KB（-549.4KB / -28.2%），首次构建 32ms→15.85ms
  - 新增鉴权 `POST /api/runtime-module`（不在 `PUBLIC_API_PATHS`）：CDP 用 `Runtime.evaluate`、CodeBuddy 用 `ideSend`（校验 `exceptionDetails`）；独立控制台返回源码由前端 Blob `<script>` 注入；daemon 按 mtime/size 缓存源码
  - `inject.js` 统一 `ensureRuntimeModule`（Promise 去重、失败可重试）：弹通知排队补弹 + 轻量 DOM 兜底、Markdown 未就绪先纯文本再原地替换、英文模式词典加载后重建匹配器并补扫
  - 保留 `KEEPWORK_INLINE_RUNTIME_ASSETS=1` 一键回退全内联
- **日志尾读改 64KB 窗口，rendererLog 微批 + 级别过滤，revision 收敛单真源**
  - `readLogTail` 从整份 `readFileSync` 改为尾部 64KB 窗口读取，窗口落在行中时丢弃残行；脱敏正则保持不变
  - `rendererLog` 从每条 console 同步写盘改为 250ms 合并落盘（缓冲上限 64KB）、退出/SIGTERM/SIGINT 同步 flush；默认只采集 error/warning/assert（`KEEPWORK_RENDERER_LOG_ALL=1` 可恢复全量）
  - `sessionCwdRepairTimer` 外层包环境变量判断，默认环境不再每 5s 空转 Promise
  - 会话副本 revision 计算统一由 `lib.js` 提供，`daemon.js` 既有函数名仅委托
  - 新增 `tools/test-log-tail.js`（19 项）
- **清理已裁页签遗留的死函数岛**
  - `inject.js` 三批删除 64 个死函数岛（自动化页 46KB、模型页簇、主题/壁纸页簇、旧 IDE 模式 15.7KB、免打扰等，共 ~152KB），文件由 1,637.1KB 降至 1,359.1KB
  - `daemon.js` 删除 12 个死函数（8.1KB）
  - 退役过时测试 `test-automation-list-signature.js`，`verify-sources` 门控不变量改到仍活跃的悬浮停止按钮门控

### 变更

- **打包资产去重与 staging 裁剪**
  - 删除 `builtin-overrides/wallpaper-06.webp` 与第三份 `nebula/background.webp`；构建时由 `wallpaper-06` 生成背景，daemon 去除 override 分支
  - 合并三份同字节品牌 SVG 为 `keepwork-logo.svg`；daemon 头像与 logo 占位符共读该真源
  - `build-win-zip.sh`：WorkBuddy profile（`theme/themeTakeover=false`）不再预置 12 张壁纸，CodeDaddy profile 保留完整主题资产；staging 排除 `windows-native`（Go 源码/.syso）、本地强停脚本与 Linux/macOS 构建脚本
  - 实测 workbuddy-cn 便携包由 38.28MiB/199 条目降至 35.86MiB/156 条目（-2.43MiB）
  - 新增 `tools/test-packaging-assets.js`（15 项）与打包/资产相关不变量
- **移除独立控制台面板头部的关闭 keepWork 按钮**
  - `inject.js` 删除关闭按钮与点击处理；`daemon.js` 删除 `POST /api/console/quit`（关闭统一走托盘或关窗触发 presence 断开）
- **测试与不变量**：回归 43 → 46 套，`verify-sources` 200 → 206 项，全部通过。


## [2.8.2] - 2026-12-30

### 新增

- **独立控制台新增「暂存便签」替代宿主输入框暂存**：独立模式新增「暂存便签」卡片，数据持久化在 `~/.workbuddy/settings.json` 的 `wbs.session.stashNotes`（重开浏览器不丢），支持 Ctrl+Enter 暂存、编辑、勾选完成、二次确认删除与一键清理已完成（上限 200 条、单条 2 万字）。支持「复制」与「复制切窗」；复制切窗后不自动删除草稿，由用户粘贴发送后手动勾选，避免未粘贴先丢内容。
- **独立控制台签到实时同步与「立即签到」**：新增只读本地库的轻量接口 `GET /api/accounts/checkin-status` 与立即执行一轮内置签到的 `POST /api/accounts/checkin-now`；「每日签到」卡片新增状态摘要（今日已签 X/Y、签到中、上次完成时间）与「立即签到」按钮，开启「循环账号静默签到」开关时立即先检查一轮。
- **独立控制台快捷短语一键复制与切窗**：快捷短语每条提供「复制」与「复制并切窗」按钮；新增 `POST /api/client/activate` 在宿主运行时仅还原并置前主窗口（未运行才拉起），绝不注入键盘鼠标事件，粘贴与发送由用户手动完成。

### 修复

- **修复独立控制台签到状态必须刷新网页才更新**：原先签到任务跑完只通过 CDP 向宿主窗口派发 `keepwork:accounts-updated` 事件，独立控制台浏览器收不到，且页面打开后不再重拉签到状态。现独立模式按 2s（签到活跃期/首屏 45s 内）与 10s（平时）轮询签到状态，仅局部替换「今日已签到」角标（不重绘积分格、不丢按钮焦点），切回账号页、窗口聚焦或标签页恢复可见时立即补刷。
- **消除独立控制台「会话」卡片误导提示与空转监控**：`WBS_STANDALONE` 下不再启动宿主会话 DOM 监控（此前开着 5.13 续跑开关时会反复报「会话控制器尚未就绪，稍后自动重试」），不再请求补写 auto-continue 自定义指令块；快捷短语列表强制展开，如实区分仅内嵌模式可用的开关与可继续使用的快捷短语/暂存便签。
- 新增 4 条 `verify-sources` 源码不变量（共 186 项）并扩展 `test-standalone-console.js`（含暂存便签纯函数 `vm` 单测，共 59 项断言），同步更新 `AGENTS.md` 与独立控制台专项文档。

## [2.8.1] - 2026-12-29

### 新增

- **内置 Command Code 本地转发代理（默认启用）**：用纯 Node 实现并集成进常驻 `daemon.js`（`scripts/commandcode-proxy.js`），监听 `127.0.0.1:8787` 转发到 `https://api.commandcode.ai/provider`，自动注入按首条 user 消息哈希生成的 `CommandCode-Session-Id`、设置 `User-Agent: curl/8.10.1` 规避 Cloudflare 1010，原样透传 `Authorization` 与 SSE 流式响应，不再依赖 Python 脚本或额外窗口。配置持久化在数据目录 `commandcode-proxy.json`；增强页新增「Command Code 代理」卡片，可开关代理、查看运行状态与端口冲突原因、一键复制接口地址（`/api/commandcode-proxy`、`/api/commandcode-proxy-set`）。

### 变更

- 新增 `tools/test-commandcode-proxy.js` 回归测试与 3 条 `tools/verify-sources.js` 源码不变量；`scripts/build-mac-dmg.sh` 运行时拷贝清单纳入 `commandcode-proxy.js`。

## [2.8.0] - 2026-12-29

### 新增

- **独立控制台模式兼容 WorkBuddy 5.14.2+**：WorkBuddy 5.14.2 主进程主动剔除 `--remote-debugging-port` 等调试参数并启用 `app.asar` 完整性校验。遵循不修改官方安装包的原则，新增 `scripts/standalone-console.js`，在 WorkBuddy 5.14+ 上自动切换独立控制台模式（也支持 `--standalone` / `--browser` 命令行参数与 `WBSWITCH_STANDALONE=1/0` 环境变量覆盖；5.13.2 及更早版本与 CodeBuddy 保持原有内嵌面板流程不变）。启动器优先以 Edge/Chrome `--app=` 独立窗口（独立用户数据目录）打开本机控制台并无调试参数拉起宿主，且不打断已在运行的 WorkBuddy。
- **单份前端复用与本地安全边界**：`daemon.js` 新增 `/`、`/index.html`、`/console` 与 `/console-app.js?n=<nonce>` 路由，直接复用现有 `buildInjectScript()` 渲染独立控制台界面（自动居中展开、支持深浅色主题切换与「打开 WorkBuddy」按钮 `POST /api/client/launch`，跳过依赖宿主 DOM 的悬浮球、右侧对话栏、侧边栏分组、输入框注入与生成速率轮询）。所有控制台响应严格校验本机 `Host`、`Sec-Fetch-Site`、`Origin` 并下发防嵌入与防嗅探安全头，`/console-app.js` 使用 30 秒 TTL 一次性 nonce 防跨站重放窃取令牌。
- **无 CDP 模式切号自动停启宿主**：`POST /api/switch` 在无 CDP 模式下切号时，先校验忙碌会话与分叉冲突（存在冲突直接返回 `409`，绝不误关正在使用的宿主），确认安全后再退出 WorkBuddy、切换账号凭据与共享会话投影并无调试参数重启宿主。

### 修复

- **自动从提交记录生成更新日志小节并补全 2.7.5 说明**：`tools/bump-version.js` 改为按上一发布标签至 `HEAD` 的提交记录自动归类生成「新增/修复/性能优化/变更」小节（按本地时区日期写入，过滤内部提交，无可用提交时才保留占位符），避免自动升版本推送时 GitHub Release 说明为空；同步补全 2.7.5 变更说明并更新 `pull-or-push.bat` 提示。
- **收敛 WorkBuddy 5.14+ 无 CDP 误报与轮询开销**：`daemon.js` 检测到 5.14+ 宿主封禁 CDP 后不再标记 `needsDebugRelaunch`，仅记录一次提示并将探测退避至 60 秒；`relaunchWorkBuddy()` 在 5.14+ 上不再附加 `--remote-debugging-port` 与 `--inspect`。

### 变更

- 新增 `tools/test-standalone-console.js` 回归测试与 4 条 `tools/verify-sources.js` 源码不变量；`scripts/build-mac-dmg.sh` 运行时拷贝清单纳入 `standalone-console.js`；新增架构与功能兼容矩阵文档 `docs/WorkBuddy5142独立控制台模式-20261229.md` 并同步更新 `docs/README.md` 与 `AGENTS.md`。


## [2.7.5] - 2026-12-29

### 新增

- **发布脚本合并为 `pull-or-push.bat`（拉取 / 推送双模式）**：原 `push-to-github.bat` 按 ShareContext 同款结构重写，双击弹编号菜单（`1` 拉取 / `2` 推送 / `Q` 退出），支持 `pull` / `build` / `--no-push`、`push`、`unlock` 与第二参数 `nopause`；拉取模式执行隐私检查、拉取 `main`、`npm run ci` 与 `workbuddy-cn` 便携打包，推送模式再做连通性/对象格式校验、推 `main` 与打标签触发 GitHub Actions 发版。脚本保持 GBK + CRLF，保留单实例锁与发布标记，历史重写与打包只认 Git for Windows 自带 bash。
- **推送前确认是否打 tag 并可修改推荐版号**：推送模式拉取后先比较本地与远端 `main` 的内容差异，无差异直接取消退出，不再跑测试/打包/推送；有差异则询问是否打 tag，选是推荐未被占用的 `vX.Y.Z`（当前版本标签已占用时修订号加一），允许直接改成其他版本号；高于当前源码版本会自动升级并提交，选否仅推送分支。幂等标记只在真正推送标签后写入。
- **增强页恢复「循环账号静默签到」开关**：读写内置 `daily-account-checkin` 任务，后台按小时用各账号 token 签到、不切换当前账号、跳过今日已签到，并补充中英文文案与增强页刷新逻辑。

### 修复

- **本机无系统 Python 时发布脚本回落 WorkBuddy 自带 Python**：`build-win-zip.sh` 打包需要 Python，脚本检测环境时若未设置 `KEEPWORK_PYTHON`，会从 `~/.workbuddy/binaries/python/versions/*/python.exe` 选取并导出，避免双击推送在打包步骤失败。
- **拉取/推送脚本提示乱码**：`echo [!]` 在开启延迟展开时会被 cmd 当成变量分隔符吞掉，标签指向不一致的提示会变成乱码；统一改为 `[注意]`。

### 变更

- 删除冗余的 `pull-and-build.bat`（拉取 + 测试 + 打包已由 `pull-or-push.bat` 拉取模式覆盖），清理 AGENTS.md 与文档中的活跃引用。
- `pull-or-push.bat` 重命名同步更新 `tools/verify-sources.js` 不变量文件路径、`tools/scrub-history-git.sh` 注释、AGENTS/CONTRIBUTING 与历史文档保留旧名；发布章节同步双模式用法与自动生成更新日志流程。

## [2.7.4] - 2026-12-28

### 修复

- **旧品牌 WorkDaddy 删除备份无法恢复或彻底删除**：品牌迁移把旧备份 `record.json` 按字节原样复制到 keepWork 数据目录，清单 `kind` 仍是 `WorkDaddy-session-delete-backup`。此前列表不校验 `kind` 全部展示，恢复与删除前校验却只认 `keepWork-session-delete-backup`，导致面板里的旧备份点「恢复」「彻底删除」「清空全部备份」全部报「不是有效的删除备份」（实测 126 份全失败）。现统一 `isValidBackupManifest` 同时接受新旧两种 `kind`（仍要求 `version === 1`，保留防越界与防符号链接校验），列表同步过滤非法清单；`/api/sessions/delete-backups/delete` 回传去重后的 `errors`，清空失败 toast 直接显示具体原因。补充回归场景，`npm run ci` 全过（175 项不变量、40 套回归），现场记录见 `docs/删除备份兼容旧品牌WorkDaddy清单-20261228.md`。

## [2.7.3] - 2026-12-25

### 修复

- **悬浮球启动/切号偶发放大根治（换方案重构）**：弃用旧的「72×72 图标靠外层 `scale(0.5)` 缩小 + 一次性检测 `transform !== 'none'` 后永久解除隐藏」方案（`transform` 过渡首帧或样式表短暂未生效时会漏出放大帧，且首次解锁后切号提前注入、换主题替换 `<head>` 样式表、root 重挂时均无保护）。改为原生 36×36 1:1 布局彻底去掉 `scale`、关键几何内联 `!important` 锁定（吸边只允许纯 `translateX` 平移，logo/button 禁用过渡与动画），新增常驻 `createFabSizeGuard` 在 ResizeObserver/MutationObserver 绘制前回调中核对 `getBoundingClientRect()` 实测尺寸，偏离 36×36 先藏再修、实测恢复才显示；root 初始隐藏只解一次，后续只控制悬浮球自身显隐，2.5s 兜底只放开面板容器不放水悬浮球尺寸。吸边坐标同步去掉 0.5 折算，定位与露出 4px 边界精确不变。新增 `test-fab-size-guard` 回归（33 项断言），`npm run ci` 全过（175 项不变量、40 套回归），现场记录见 `docs/悬浮球防放大重构-20261225.md`。

## [2.7.2] - 2026-12-25

### 性能优化

- **后台与前端热路径降载**：daemon 存活探针改主进程异步 `execFile`，不再每 15s 冷启整份 Node 并跳过 CDP 已连接时的无效探测；会话体积按 `projects/` 单次索引与短缓存计算（清理扫描用 `fresh:true` 绕过）；调试面板隐藏时不做布局读取，全局滚动改 passive + rAF 合并并过滤 keepWork 浮层；悬浮停止按钮按状态签名跳过空写，并新增 `GET /api/automations/running` 轻量运行态（旧 daemon 404 自动回退）。隐藏/非活跃页签期间停掉用量、额度、活跃、侧栏等轮询；修正壁纸轮询把主题页 `style.display` 当显隐的永真条件。
- **注入、统计与同步减负**：注入脚本按源文件/端口/令牌/profile 指纹缓存；TPS 改为倒序扫描并缓存校准系数，controller 按会话 ID + 30s 时间戳缓存；默认中文不挂 `i18nObserver`、不初始全扫，英文词典按首字符分桶并 `takeRecords()` 防自激。token-stats 复用文件身份缓存与最近聚合结果；`readSnapshot` 单遍校验 `hasMessage`，会话消息尾预览/计数合并一次读取。Token 统计页切换筛选不再反复解析多 MB 缓存。
- **账号、任务与存储**：`currentAccount` 复用已解析的 auth 记录，备份凭据只收紧一次 ACL；`sqliteQuery` 解析器外提，SQLite 打开即设 `busy_timeout=3000`；模型限流读取不再写锁 DELETE，改按未过期条件过滤。自动化读缓存默认仍返回深拷贝，调度与轻量运行态查询走只读快照；收件箱/调度轮询降频到 10s，收件箱目录不存在时不创建；兼容性按任务内容缓存。DevTools 代理只在可能命中 `screencastVisibilityChanged` 的帧上 `JSON.parse`。
- **验证**：`npm run ci` 通过（源码不变量 173 项、39 套回归）；新增 `tools/test-cache-snapshot.js` 守住只读快照与深拷贝隔离。完整审核与暂缓项见 `docs/性能优化落地-20261225.md`。

## [2.7.1] - 2026-12-25

### 新增

- **无标题与冗余会话检测及一键清除**：会话工具栏常驻「清理冗余」按钮与实时建议清理数徽章，新增纯检测模块 `scripts/session-cleanup.js` 与 `GET /api/sessions/cleanup/scan` 只读接口；支持四分类识别（无标题空会话含 WorkBuddy `wbHomeTaskPrewarm` 预热空壳、有标题空内容会话、同账号/同空间/同标题且 `.jsonl` SHA-256 完全一致的重复副本、以及默认不勾选的无标题含内容待核对会话），自动排除运行中、体积未知与刚新建保护期内会话；纯 `0 B` 空壳支持一键清除，含内容或重复项执行前二次确认，底层复用 `/api/sessions/delete` 两阶段 `previewToken` 协议（兼容独立模式、共享会话模式与 CodeBuddy）。

### 修复

- **删除当前账号会话后同步刷新宿主原生列表**：`POST /api/sessions/delete` 在 WorkBuddy 环境下真实删除当前账号会话后自动调用 `refreshWorkBuddySessionList`，避免宿主左侧会话栏残留已删除条目。

## [2.7.0] - 2026-12-25

### 新增

- **WorkBuddy 多账号共享单份会话**：支持个人账号共用同一份本地会话与分组（切号 O(1) 原子改名 + 账号专属 ID 映射 + WAL 崩溃自愈 + 开启前热备份与异步预演），省空间、零分叉且双账号手机端控制无感；开启后状态条自动沉底弱化到卡片底角，释放顶部空间。
- **连续登录免切号云端直发**：账号卡片今日未活跃时支持手动一键发送与配置自定义消息/免费模型（按 `credits: x0.00` 判定，默认 `hy4.1-flash`），直接使用目标账号凭据云端直发，不切号、不刷新窗口、不建本地冗余会话，35 秒后自动补刷连续天数。
- **删除备份主动彻底删除 & 会话行内直接操作**：删除备份弹窗每条新增「彻底删除」、底部新增「清空全部备份」（含路径边界与符号链接校验、清理空日期目录，不受默认 200 条列表上限限制）；会话列表每条行内右侧新增直接「导出」与「彻底删除」按钮。

### 修复

- **补全 keepWork 真删除覆盖范围**：覆盖 WorkBuddy 5.13.x 全部 12 类按会话 ID 落盘路径、3 张数据库附属表（`session_usage` / `session_turn_interruptions` / `session_model_switch_events`）与 `edge-sync-mapping-v4.db` 映射记录；共享模式下同步隐藏不适用的「同步」「删除所有账号同步副本」按钮与「自动同步 N」汇总。
- **修复二级弹窗展示不全与滚动冲突**：5 个会话二级弹窗提升挂载至 `.wbs-panel` 直接子元素（逃离 `.wbs-pcard` 的 `backdrop-filter` 包含块），改用相对面板 `100%` 尺寸上限与统一滚轮/触摸隔离（`bindModalScrollIsolation` + `overscroll-behavior: contain`）；删除备份主动删除遇到旧版 daemon 返回 404 时给出中文重启提示。
- **修复面板贴近宿主顶栏时右上角按钮无法点击**：面板、按钮、手柄与各类浮层显式声明 `app-region: no-drag`，从宿主拖拽区挖空。
- **修复跨账号切号锁死故障**：CDP 断连统一 reject 悬挂请求、`assertSessionSyncIdle` 增加超时保护、全量补齐成功后解除非冲突同步屏障。

## [2.6.7] - 2026-12-24

### 新增

- **增强页新增「Buddy 旅行 · 自动派出与领取」开关**：卡片里一键开启/关闭内置自动化任务
  `daily-growth-and-buddy`（读 `GET /api/automations` 的状态、切换走
  `POST /api/automations/bulk` 的 enable/disable），不用再手动改
  `%APPDATA%\keepWork\automations.json`。仅在支持成长计划（`growthDaily`）且任务已安装的
  客户端显示；每次打开面板或切回增强页都会刷新开关状态，切换成功/失败均有提示。

## [2.6.6] - 2026-12-22

### 修复（发布工具）

- **装了 WSL 的机器上 `push-to-github.bat` 会在历史清洗这一步中止**：脚本原来用
  `where bash` 找 shell，而 `C:\Windows\System32\bash.exe`（WSL）在 PATH 里排在
  `Git\bin` 前面，于是 `tools/scrub-history-git.sh` 被 WSL bash 执行 —— WSL 把反斜杠
  当转义、内部也没有 git 与 node，必然失败并打「历史清洗失败，已中止」。现在只认
  Git for Windows 的 bash（`%ProgramFiles%\Git\bin`、`usr\bin`、`%LOCALAPPDATA%\Programs\Git\bin`），
  装在别处时用 `KEEPWORK_GITBASH` 指定完整路径。`tools/verify-sources.js` 新增
  `push-bat-git-bash-only` 不变量守住这条探测顺序。
- **`check-push-format.js` 的正常提示在 GBK 控制台下乱码**（node 输出 UTF-8、cmd 用 936
  代码页，变成「鍝堝笇绠楁硶涓€鑷」）：正常路径的两条提示改为 ASCII，报错指引保持中文不动。
  只影响命令行观感，判断逻辑不变。

### 文档

- `AGENTS.md` 发布章节补充两条实操约束：自动化调用必须写 `& ".\push-to-github.bat"`
  （`cmd /c` 会被部分终端与 Agent 工具直接拦截，看起来像脚本坏了）；`choice` / `pause`
  在没有交互控制台时读不到按键，因此自动化只能在「工作区干净 + 版本号已升」的无交互
  分支上运行。

## [2.6.5] - 2026-12-22

### 修复

- **安装版首次安装后启动报「安装文件不完整：找不到内置 Node.js」**：`keepwork.iss` 的
  `ShouldReplaceRuntime` 原来只判 `not PreserveExistingLifecycle`。安装前探测到「已验证的
  elevated 生命周期」的旧 daemon 正在别的目录运行时（`--stop-lifecycle` 返回 13），
  `PreserveExistingLifecycle` 被置真，整个 `scripts\runtime\node\*` 复制被跳过；而全新安装
  的目标目录本来是空的、根本没有文件锁，结果装出一个空的 runtime 目录，启动即报缺内置
  Node。现在只有目标 `scripts\runtime\node\node.exe` 确实已存在（真正的持锁升级场景）
  才允许跳过复制。`tools/verify-sources.js` 新增 `inno-runtime-skip-only-when-present`
  不变量守住这条判断。

### 文档

- `AGENTS.md` 新增「本地开发收尾」约定：改完代码后重编仓库根的启动器（`-DeployToRoot`
  自动同步）、确认 `scripts/runtime` 与 `node_modules` 在位，用户关闭并重新启动即可生效；
  从远端拉取后同样走一遍。同时写明这条只是本地开发习惯，**发布仍走
  `.github/workflows/release.yml` 与 `build-win-release.ps1` 产出 `Setup.exe` / `-Portable-`
  zip**，不因该节改动发布链；环境相关路径一律用相对路径或 `%USERPROFILE%` 表述，
  避免其他机器的读者被本机路径误导。

## [2.6.3] - 2026-12-21

### 修复

- **本机 Go 工具链升级后打包报「找不到 Go 1.24+」**：三个构建入口各自把 Go 路径写死成
  `go1.27.0` / `go1.27.5` 的具体版本，工具链一升级路径就静默失效，而报错信息看着像
  环境缺失（`build-win-release.ps1` 写死 go1.27.0，本机升到 1.27.5 后整包打不出来）。
  现在统一为「显式参数（`-GoPath` / `KEEPWORK_GO`）→ PATH 里的 `go` →
  `%USERPROFILE%\.keepwork-toolchains\go<版本>\bin\go.exe` 里版本号最大的那个」，
  找不到时提示把工具链放到该目录。只影响本地/CI 打包，不影响运行中的 keepWork。

### 修复（发布工具）

- **升版本号会让 `npm run check` 直接失败**：`check-site.js` 要求宣传页的
  `softwareVersion` 与页头 `vX.Y.Z` 跟 `DAEMON_VERSION` 一致，但 `bump-version.js`
  只同步 README，`site/` 被漏在外面，每次发版都要手工补。现在 `bump-version`
  一并同步 `site/index.html` 与 `site/en/index.html`。同时去掉关于页截图 alt 里
  钉死的版本号 —— 截图不会每次发版都重拍，钉住版本必然和画面内容对不上。

## [2.6.2] - 2026-12-19

### 修复

- **WorkBuddy 被设为「以管理员身份运行」后启动失败（错误码 14）**：`AppCompatFlags\Layers`
  里的 `RUNASADMIN` 让普通权限的 keepWork 无法 `CreateProcess` 宿主（`ERROR_ELEVATION_REQUIRED`
  → Node `EACCES`），而原实现又会在 UAC 开启的桌面上把自己降回普通令牌，两边都不提权。
  现在检测到这种配置会自动以管理员自提权重启 keepWork，并在首次弹原生风险确认框
  （默认「否」），不再报误导性的「请等待官方更新完成后重试」。见
  `docs/管理员模式-20261218.md`。
- **meta.json 读缓存可能返回旧配置（偶发）**：`readAutoCopyConfig` 用 `mtimeMs+size` 当指纹，
  同一毫秒内、字节数相同的两次写入（典型：只翻转 `superseded` 标记）指纹完全一致，
  缓存继续返回旧配置，表现为「刚加入的成员查不到 / 活跃成员还是上一个」，回归会偶发失败。
  现在 `writeMeta` 写完显式作废该缓存，并加了确定性回归（冻结 stat 指纹）。

### 新增

- **管理员模式（opt-in）**：keepWork、后台 daemon/watchdog、宿主 WorkBuddy 全部以管理员权限
  运行。触发信号为宿主 exe 的 `RUNASADMIN`、keepWork 自身 `RUNASADMIN`、命令行
  `--elevated-mode`（或环境变量 `KEEPWORK_ELEVATED_MODE=1`）、安装目录 `keepWork.elevated`
  标记文件；没有信号时行为完全不变，不会打扰普通用户。
- 管理员模式下若检测到此前按普通权限启动的宿主，会**精确停止并以管理员权限重新拉起**
  （即使它已带 CDP），保证「全部管理员」成立；提权状态探测改为三态
  （elevated / standard / unknown），探测不到时 fail-closed 不重启宿主。
- 新增只读诊断：`--elevation-state`（打印触发信号与许可状态）、
  `--workbuddy-elevated`（运行中宿主的提权三态与 PID 清单）、`--workbuddy-privilege`。
- 提权启动器现在允许结束**同一用户、同一会话**里普通权限的旧生命周期（标准 → 管理员
  单向迁移）；反方向（普通进程结束提权进程）仍然拒绝。

### 工程

- 新增回归 `tools/test-elevated-mode.js`（32 项）、`TestProcessElevationThreeState` 等 4 个 Go
  单测，以及 `test-lineage-exclusivity` 场景 8（确定性复现缓存缺陷）；源码不变量 129 → 136 项，
  回归套数 34 → 35 套。

## [2.6.1] - 2026-12-18

### 变更

- **适配 WorkBuddy 5.13.2**：只读钩子 / Token 字段 / daemon 数据链路与 7 项真实交互全部通过，
  5.13.2 纳入 `TESTED`，面板角标不再显示「宿主 5.13.2 未验证」；下一个补丁版（如 5.13.3）
  仍按精确匹配提示未验证。验证证据见 `docs/5.13.2系统性功能验证-20261218.md`。

## [2.6.0] - 2026-12-15

### 变更

- **面板收敛为四个页签（账号 / 会话 / 增强 / 关于）**：与 WorkBuddy 原生重复的能力整体下线，
  不再重复造入口——免打扰放行 → 原生「安全中心」，模型增删改 → 原生「模型」，
  主题与外观 → 原生「外观」，熄屏保持唤醒 → 原生「通用 → 权限」，
  头像替换 → 跟随账号原生头像。后台的自动化调度引擎与内置任务（静默签到、弹窗自动关闭）
  保留不动，只是不再重复提供入口。
- 移除自建的「设置」入口与旧机器人外观设置，悬浮球统一为品牌图标。
- 新增 `npm run audit:native`：宿主升级后只读扫描原生界面的能力漂移，并列出与 keepWork
  功能重叠的项（基线落在 `%APPDATA%\keepWork\native-feature-baseline.json`）。

### 修复

- **修复面板点不动、拖不动**：清理重复功能时漏删了一处顶层初始化调用，注入脚本一开始就
  抛错中断，悬浮球的拖拽与定位全部没绑上。
- **修复启动时闪一下 keepWork 大图标**：悬浮球图标缺固有尺寸（图源 SVG 是 1024×1024），
  且面板在样式就绪前就已可绘制。现在图标补了 `width`/`height`，面板改为「计算样式确认吃到
  面板规则后才解除初始隐藏」，未就绪的帧不再可见。

## [2.5.2] - 2026-12-15

### 修复

- 移除 keepWork 自建的「分支到新会话」按钮与后端分支接口：WorkBuddy 原生工具条已提供「从此处开始新对话」，避免重复入口。
- 左下角头像默认保留账号原生头像（如微信头像），不再被硬编码的 WorkBuddy logo 覆盖；旧默认选中的 logo 会自动迁移为原生，仍可在设置中主动选择其他头像。

## [2.5.1] - 2026-12-15

### 新增

- **自动检查 GitHub 新版本**：面板打开时（以及后台每 6 小时）查询本仓库 Releases，
  有新版就亮「关于」页红点并显示更新卡片。2.5.0 之前更新源被清空、一直显示
  「自动更新已停用」，这次恢复到 `YangFanNH/keepWork`。
- **一键自动安装，装完自动重启**：点「立即更新」后自动下载 → SHA-256 校验 → 静默替换 →
  重启到新版本，不再需要用户在安装向导里点一遍。
  - **安装版**：静默运行 `Setup.exe`（`/VERYSILENT /DIR=当前安装目录`），失败保留日志。
  - **便携版**：下载 `-Portable-` ZIP，解压后镜像替换当前目录，`robocopy /MIR` 保留失败备份。
  - 两个会让替换必然失败的坑已修：`keepWork.exe` 常驻前台锁着自身（不结束则目录 Move 不动、
    exe 覆盖不了），以及 Inno 的 `DefaultDirName` 会把静默安装装到默认目录（补 `/DIR`）。

### 修复

- **当前平台没有安装包时不再「点了才报错」**：例如 macOS 尚未发布 dmg，卡片按钮直接变成
  「前往发布页」，并说明需手动下载。
- **便携版不再被一道 409 挡在自动更新之外**：旧代码对便携版直接返回「请从发布页手动下载」，
  现在按便携形态选 ZIP 并自动替换。

### 注意

- 自动安装会先结束 WorkBuddy 进程以释放文件锁，**正在编辑的内容会丢失**；点按钮即视为确认。

## [2.5.0] - 2026-12-15

### 新增

- **提权兼容自动化**：关闭 UAC / 管理员桌面首次运行不再只报「无法自动切换到普通用户权限」。
  启动器弹出与安装器同口径的原生风险确认框（默认按钮为「否」），点「是」自动把当前目录
  记入许可并继续启动，点「否」安静退出——便携包不必再手工执行 `--accept-elevated-session`。
- **提权许可改为多目录列表（v2）**：`windows-elevated-consent.json` 改为按目录集合保存
  （仍绑定用户 SID + profile + 绝对目录，兼容读取旧版单条记录并自动迁移）。仓库目录与
  便携目录各自确认一次后即可来回切换，不再反复弹窗或报错；换用户仍会重新确认。
- **跨目录旧后台服务一键切换**：检测到同一 profile 的 daemon 正由另一个 keepWork 目录运行时，
  启动器先弹确认框（默认「否」）；同意后自动调用 `--stop-lifecycle`（带 `--caller-pid`，
  精确结束旧目录 watchdog/daemon 并等待退出）再启动新后台，不必回原目录点退出。

### 修复

- **重启已运行宿主时误报「权限不足」（错误码 11）**：WorkBuddy 5.13 的主进程退出后，
  gpu/renderer/utility 子进程随即退出；对已退出的进程调用 `TerminateProcess` 会返回
  `ERROR_ACCESS_DENIED`，启动器把它当成权限不足并中断重启（宿主被杀却没被以 CDP 模式拉起）。
  现在用句柄 signaled 确认已退出按成功处理，并让 stub / 主进程等根进程优先结束。
- **便携包 exe 图标与版本信息缺失**：Windows 便携包构建脚本用文件模式 `go build main.go`
  且从未调用 `go-winres` 生成 `.syso`，导致 v2.4.10 发布的 `keepWork.exe` 没有资源目录
  （Windows 默认空白图标、属性无版本信息）。现在先跑 `go-winres` 再用包模式 `go build .` 链接。

## [2.4.10] - 2026-12-13

### 修复

- **同步浮层反复报「1 个会话失败」，原因「双方会话消息文件均缺失」**：官方打开首页 / 新建对话时
  会先插一条带 `wbHomeTaskPrewarm` 标记的会话行，它可能永远不产生消息，`projects/` 下没有
  `<id>.jsonl`。复制管线把它当普通会话读快照，两侧都读不到消息文件，于是记成失败——而这条
  「失败」永远重试不掉（文件本来就不会生成），`sessions-reconcile` 还会每 15 分钟重报一次。
  现在这类**空壳会话**（标题为空 + 源侧没有非空 `<id>.jsonl`）在计划、复制入口、切号补齐三处
  统一跳过，不再计入失败；有标题或已有消息的会话完全不受影响。
  （实测本机 248 条未删会话：仅 1 条命中，其余 247 条照常同步。）

## [2.4.9] - 2026-12-12

### 变更

- **许可证改为 MIT**（原 AGPL-3.0），`LICENSE` / `package.json` / README 徽章 / 关于页声明 / exe 版本信息同步。
- 新增首次开源发布配套工具：
  - `tools/scrub-history.js` + `tools/scrub-history-git.sh`：历史隐私清洗（按字节替换，兼容 GBK 文件）
  - `push-to-github.bat`：一键上传，自动按 `package.json` 版本打 `vX.Y.Z` 标签
  - `tools/check-push-format.js` + `tools/convert-object-format.sh`：推送前校验 SHA-1 / SHA-256 对象格式

## [2.4.8] - 2026-12-12

### 修复

- 额度：账本已实时记下本轮时撤掉实时估值，不再重复计数；免费模型不再虚增「今日已使用」
- 启动：修复关掉宿主后首次启动失败，并加启动进度条；停止 lifecycle 时不再杀掉启动器自己；
  进度文案不再被 ticker 覆盖回泛泛一句
- 面板：点击悬浮球打开时贴回悬浮球周边

## [2.4.7] - 2026-12-12

### 修复

- **关掉 WorkBuddy 后第一次开 keepWork 仍然起不来（另一半原因）**：上一次修的是「空交接」，
  这次是升级后旧 daemon 版本不匹配时走的重建路径——重启后台服务时，原生 helper 会把安装
  目录里的 `keepWork.exe` 一起结束，而那个进程正是刚请求它干活的启动器父进程；父进程一死，
  启动器子进程的 stdout 管道随即断开，Node 对未监听的 stream `error` 直接退出，启动停在
  半路（日志上看就是「写到最后一行就没有了」，没有报错也没有退出码）。现在启动器请求停止
  lifecycle 时带上 `--caller-pid`，helper 会排除调用者及其祖先链；启动器同时给标准流挂了
  空 `error` 监听器、日志改为先落盘再写 stdout，即便父进程提前消失也不会再被带崩。
- **日志看不出到底哪里不匹配**：原来只有一句「daemon 身份或版本不匹配」。现在按字段写明
  差异（如 `version 2.4.6≠2.4.7; buildId ...`），等待后台服务期间每 5 秒记录一次等待进度与
  差异字段，不再静默 60 秒。
- **进度窗口在启动器已经死掉时仍显示「正在启动」**：现在窗口会判断写状态的进程是否还在，
  若是已退出就明确提示「启动进程已退出，本次启动未完成 —— 详情见 launcher.log」并自动关闭；
  状态长时间不刷新时在文案后追加「（已等待 N 秒）」，把「慢」和「死」区分开。
  重启后台服务这类较慢的阶段也会写明原因（「后台服务版本已更新，正在重启…」）。

## [2.4.6] - 2026-12-12

### 修复

- **关掉 WorkBuddy 后第一次开 keepWork 经常起不来**：5.13+ 的 `WorkBuddy.exe` 只是 stub，
  关掉宿主后残留的单实例锁会把新启动请求吞掉——stub 自己 `exit=0`，却没有任何主程序在跑，
  CDP 端口永远等不到。启动器原本靠 stub 的 `exit` 事件判定空交接并重试，但同步 CIM 查询会
  阻塞事件循环，事件常常迟到甚至错过整个 60 秒等待窗口，于是重试分支一次都不触发，只能空等
  到超时；这也是「第二次再点就好了」的原因（那时锁已释放）。现在改为观察真实进程：启动时
  若持续无本 profile 进程达 12 秒即判定空交接，先精确清掉占锁的 stub、等锁释放后再拉起；
  每轮 CIM 查询也从 3 次合并成 1 次，减少事件循环阻塞。
- **启动慢时全程没有任何反馈**：新增轻量进度窗口，分阶段显示「正在准备端口 / 启动后台服务 /
  等待 WorkBuddy / 注入组件」及百分比。窗口以独立进程运行、任何失败都不挡启动链；2 秒内
  完成则不显示，避免秒开闪窗；超时 180 秒自动关闭。

### 验证

新增 `test-native-startup-recovery` 14 项（空交接不依赖 exit 事件、进度窗口兜底与清理），
100 项源码不变量（+2）+ 31 套回归全过。日志证据见 `docs/首次启动失败与进度条-20261212.md`。

## [2.4.5] - 2026-12-12

### 修复

- **点击悬浮球打开面板，弹窗却出现在旧位置**：面板一直沿用记忆坐标，只有坐标「不可用」
  时才贴回悬浮球；悬浮球被拖走后记忆坐标仍合法，弹窗自然跟悬浮窗没关系。现在从悬浮球
  点开时显式按它当前位置重新展开，自动化入口仍保留用户拖过的位置。
- **用了免费模型却显示「今日已使用 ✦ 8.66」**：官方账本当天两条记录都是 0 积分，
  但 WorkBuddy 对话 footer 仍显示等价消耗，inject 把 8.66 当实时额度上报；done 因页面
  重载丢失后，running 轮次卡到 20 分钟 TTL 一直叠加。现在 0 积分的真实对话记录可兜底
  结算运行中的轮次，数字最迟下一拍同步回落到账本值。

## [2.4.4] - 2026-12-12

### 变更

- （待补充：一句话说明这次改了什么、为什么）

## [2.4.3] - 2026-12-11

### 修复

- **模型限制标识挂着不消失（明明还能用）**：一次瞬时 `6004` 会被记成「解封 8 小时后」，
  而实测同一账号在记录后 **18 秒**就用同一个模型成功出了一轮（`credit_usage_records`
  里 05:07:00Z 两条 + 06:47:00Z 一条），标识却一直挂到解封时间。
  现在补上正向证据：同一账号、同一模型正在跑且没有限制错误时，上报「这一轮跑通了」，
  daemon 清掉**观察时间更早**的那条记录，面板上的标识随即消失。
  时间戳比较保证「先清后写」不会抹掉刚发生的限制；模型 id 与显示名大小写无关都能匹配。

## [2.4.2] - 2026-12-11

### 修复

- **双屏切回单屏后面板卡在窗口边上、拖不动**：面板位置是按视口绝对坐标记住的，
  屏幕变小后旧坐标（实测视口 1707×912、记住 left=1585 / width=960）只剩右侧
  **122px 一条边**；那条边恰好是品牌按钮，而拖拽逻辑显式排除 `button`，于是
  「看不见内容、点哪都没反应、也拖不回来」。现在记住的坐标会先过一遍可用性判断
  （头部至少露出 200px、可见高度至少 96px），不达标就**贴着悬浮球重新展开**
  —— 这本来就是文件头写的设计（面板右下角与机器人右下角重叠），也让面板重新和
  悬浮球位置关联；首次打开同样贴机器人而不是写死右下角。
- **多账号的模型限制标识抓取**：两处根因。
  1. 渲染进程把首次 `/api/current` 的结果永久缓存，账号切换后（未整页重载的路径）
     新账号的限流记录会记到上一个账号头上；现在每次上报都重新取当前账号。
  2. daemon 以「另一个账号已有相同模型 + 同一解封时间」为由丢弃后到的上报 ——
     实测服务端给不同账号、不同模型的解封时间会落在**同一秒**，所以这个判定会稳定
     吞掉第二个账号的记录。现在按账号独立存储，改为「同一账号+同一模型只留最近一条，
     且新解封时间更早时拒绝覆盖」，避免把真正的限制时间缩短。
- 面板读取账号快照失败时保留上一次的模型限制标识，不再整片消失。

## [2.4.1] - 2026-12-11

### 修复

- **宿主升到补丁版后角标不出现**：2.4.0 的判定把「同 minor 的补丁版」直接当成已验证，
  官方 5.13.0 → 5.13.1 一升，面板一声不吭——正好废掉了这个功能本身。
  现在改成**逐版本精确匹配**：补丁版照样提示「宿主 5.13.1 未验证」，只是措辞说明
  「同属一个次版本、通常兼容，但没逐项实测」；跨次版本与跨主版本沿用更强的措辞。
- 判定新增 `sameMinor` 标记用于分级措辞，`OK_MINORS`（按 minor 放行）整条移除。

### 5.13.1 适配结论

只读 CDP 探针在 5.13.1 上确认：原生右侧栏（`.conversation-history-navigation`，40×154）、
输入操作栏（`.cr-input-toolbar__right`，4 个按钮）、composer 回退链、「停止」按钮、会话行（29 行）
全部与 5.13.0 一致；`/api/sessions`、`/api/credits`、`/api/current` 均正常。
没有发现钩子退化，详见 `docs/WorkBuddy5131适配检测-20261211.md`。

「需要点击」的交互（会话行跳转、消息导航点击、冲突向导、拖拽）这次特意没跑——会切换用户当前会话；
所以 `TESTED` 里暂时不放 5.13.1，角标继续提示，等一次完整的交互实测再登记。

### 验证

`test-host-compat` 36 项（新增「补丁版不自动放行」回归）、92 项不变量、28 套回归；
真实宿主重新注入后面板标题显示「宿主 5.13.1 未验证」，关于页同步显示说明。

## [2.4.0] - 2026-12-11

### 新增

- **宿主版本对不上时的常驻提示**：面板标题左侧（左上角）多了一枚角标，只在宿主版本落在
  实测范围外时出现——「宿主 5.14.0 未验证」（琥珀）或「宿主 6.0.0 不支持」（红色）。
  悬停/点击给出具体影响：右侧对话栏、会话跳转、消息导航、「仍在生成」判定都可能静默失效；
  点角标直接跳到「关于」页看完整说明。
- 判定规则集中在 `scripts/host-compat.js`：实测清单 `5.12.3 / 5.13.0`，同一 minor 的补丁版放行
  （5.13.1 视为已验证），主版本不同判不支持。
- 版本来源用渲染进程自己的 `navigator.userAgent`（`WorkBuddy/<版本>`）——本机实测
  `workbuddy-target.json` 里的 `version` 会停在安装时的 `5.11.3.0` 不随更新变化，不可信。

### 为什么

宿主升级不会让面板报错，只会让某些能力「点不动 / 一直显示旧值」。用户没有任何线索能指向宿主版本，
最后只会认为 keepWork 坏了。**读不到版本时一律不提示**：没有依据的常驻警告，用户学会的第一件事就是忽略它。

### 验证

`host-compat.js` 28 项单测（解析 / 分级 / 中英文措辞 / 接线）、92 项源码不变量（新增 4 条）、
28 套回归；另用 vm 沙箱把 `wbsClientVersion` + `wbsHostCompatApply` 抽出来跑了
5.14.0 / 5.13.1 / 5.13.0 / 无版本 / 6.0.0 五种 UA，行为符合预期。

## [2.3.3] - 2026-12-11

公开发布前的收尾：不动功能，只修「公开之后会立刻踩到」的地方。

### 修复

- **CI 会在第一次推送就红**：仓库卫生步骤用 `\.(exe|dat|ico|log|pid|dmg|deb|zip)$`
  扫全部入库文件，而 `scripts/assets/keepWork.ico` 是**故意入库**的图标源（构建时链进 exe），
  于是必然命中。改成按目录放行 `scripts/assets/`，只拦真正的构建产物。
- CI 补上漏掉的 `check-packaging.js`（`npm run check` 里有，工作流里没有，打包清单漂移查不出来）。

### 变更

- README 重写：按面板八个页签逐项覆盖能力（账号 / 会话 / 模型 / 主题 / 增强 / 自动化 / 电脑 / 关于），
  补上之前漏写的免打扰放行、暂存提示词、快捷短语、壁纸轮换、休眠策略、临时文件清理。
- 更正 README 里「面板没有任何打开浏览器的入口」这一说法：账号无感登录授权页与官方成长中心
  确实会调系统浏览器，属于需要用户点击的功能入口，不是遥测。同时补上免打扰放行会扩大授权面的风险说明。
- 官方成长中心链接去掉广点通归因参数（`fromSource=gwzcw…` / `utm_medium=cpc`），只保留站内路径。
- 删除两条已下线遥测的死词条（`KEEPWORK_TELEMETRY` 在代码里已无任何读取方）。
- 测试固件不再使用真实会话 UUID 与本机路径，改为显式假值。
- 纠正文档过期计数：`verify-sources` 78 → 88 项、回归 25 → 27 套；`CONTRIBUTING`
  里「`*.ico` 不入库」与图标源入库的事实矛盾，改为写明例外。
- 清掉根目录误入库的 `.miora` 画布快照（257 字节二进制），忽略规则补 `*.miora` 与 `/.git-rewrite/`。

## [2.3.2] - 2026-12-11

### 修复

- **右侧栏面板配色统一为蓝白**：之前用 `--wb-bg-popover`（WorkBuddy 绿色系表面）
  混 4% 品牌蓝，结果蓝边框配薄荷绿底，很别扭。现在面板用独立的蓝白渐变
  `rgba(247,251,255) → rgba(230,241,255)`，文字转深海军蓝 `#17233d`，
  刻度/悬停/当前项/顶边全部同一套蓝，不再从宿主主题取底色。
- 深色主题改用深海军蓝面板与蓝色描边，浅色/深色下都不会再出现绿底蓝框。

## [2.3.1] - 2026-12-11

### 修复

- **右侧栏默认先不出现**：注入后先收起 keepWork 索引，等 4.5 秒确认 WorkBuddy
  原生 `conversation-history-navigation` 确实没挂载再补位；切会话也重新计时，
  避免页面刚加载/切会话时两条栏同时闪一下。
- **保证不双栏**：备用栏可见时用 MutationObserver 盯住 body 新增节点，原生栏一挂载
  就在绘制前收起 keepWork 索引；原生栏消失后再等一个宽限期才恢复。
- **两栏颜色区分**：keepWork 索引刻度、激活态、浮层顶边与悬停行改为品牌蓝
  `#4c8dff → #1e3fa8`；WorkBuddy 原生栏保持中性灰，用户一眼能分清。

## [2.3.0] - 2026-12-11

### 变更

- **悬浮球换成品牌图标**：右下角不再渲染绿色机器人（CSS 眼睛、天线、机器人外观选择），
  改为蓝底白 K 图标；保留拖动、贴边收起、会话状态点与休眠呼吸灯。设置里的「悬浮机器人 →
  机器人外观」随旧机器人一起移除，只保留「自动贴边」。
- **右侧对话栏重构，不再提供开关**：WorkBuddy 自带的 `conversation-history-navigation`
  出现时优先使用原生栏；原生栏不出现（少于 5 轮、窗口偏窄）时，keepWork 的消息索引在
  同样的右侧位置接管。索引条改为原生同款「右侧刻度 + 向左展开列表」，不再显示助手回复
  详情页。
- 移除 2.2.0 的「宿主右侧对话栏」开关与隐藏属性；旧注入留下的
  `data-wbs-message-nav` / `data-wbs-hide-native-history-nav` 会在下次注入时清掉。

### 修复

- keepWork 索引不再用 `left` 贴会话区左边缘，改为贴右边缘；浮层从右侧栏向左展开，
  与原生栏方向一致。
- 补上悬浮整条索引即可展开的交互；移入浮层时取消收起计时，避免鼠标从刻度移到列表时闪退。

## [2.2.0] - 2026-12-11

### 新增

- **适配 WorkBuddy 5.13 的版本化安装布局**：`WorkBuddy.exe` 只是启动器，真实主程序在
  `versions/<版本>/WorkBuddy-app.exe`。keepWork 现在把两者归为同一安装：进程探测、
  CDP 端口兜底、精确结束与重启都认 `-app.exe`，不会再因为「只认 WorkBuddy.exe」而
  误判宿主没启动。
- **手动先开 WorkBuddy 也能继续启动 keepWork**：检测到宿主已在运行但没有调试端口时，
  先精确结束当前安装的唯一实例，等单实例锁真正释放后再以 CDP 模式拉起；如果 stub
  启动后被残留锁吞掉（exit=0 且无进程），会在几秒内自动重试一次，不再空等 60 秒超时。
- **宿主右侧对话栏开关**（设置 → 会话 → 宿主右侧对话栏）：WorkBuddy 自带的
  `conversation-history-navigation` 只在 5 轮以上、窗口足够宽时出现，和 keepWork 的
  会话消息索引重叠。默认探测到就隐藏；打开开关则保留原生栏并自动收起 keepWork 索引。
- 新增回归：`test-versioned-workbuddy-process`（13 项）、`test-native-history-nav`（15 项），
  以及 8 条 `verify-sources` 不变量。

### 修复

- **关于页仍显示旧机器人图标**：图标已改成蓝底白 K，但关于页把旧 SVG 硬编码成了
  base64，换文件不会生效。现在改为注入 `WBS_LOGO`，并同步重建 macOS `.icns` 与
  1024 前景 PNG；`scripts/make-icon.py` 改为调用 `tools/make-ico.js --all`。
- **5.13 进程查询漏判**：daemon 的 CIM / tasklist 轻量探测、启动器 CIM 查询都补上
  `WorkBuddy-app.exe`，状态页、切换闸门、一键恢复不再把运行中的宿主当成未启动。

## [2.1.0] - 2026-12-10

### 新增

- **启动前检测旧版 WorkDaddy**：发现旧版进程时弹窗列出 PID 与进程名，由用户选择是否关闭；
  确认后逐个结束并继续启动，选「否」则直接退出。此前只能靠用户自己想到「先退旧版」——
  旧 daemon 会占着 CDP 与界面端口，还会让旧数据导入整轮跳过，症状是「面板空白 + 端口占用」。
- 新增只读查询 `--list-previous-brand`（输出 JSON），安装器与脚本可复用同一套判定。

## [2.0.0] - 2026-12-10

### 变更（破坏兼容）

- **品牌重命名 WorkDaddy → keepWork**：代码逻辑不变，改的是发行标识——应用数据目录
  （`%APPDATA%\keepWork`）、原生启动器（`keepWork.exe`）、macOS 包名（`keepWork.app`）、
  安装包与卸载器。旧版的数据目录、快捷方式、注册表项都不会被自动接管。
- **老用户数据自动导入**：首次启动时把旧目录 `WorkDaddy` 里的账号、自动化、额度账本、
  主题与会话备份复制到新目录。只复制不移动、不覆盖已有文件、跳过缓存/日志/运行锁；
  会话备份（几百 MB）在 daemon 起来后后台补齐。全部完成后写 `.brand-migration.json`，
  之后不再重复。旧版 daemon 未退出时整轮跳过，下次启动重试。
- **原生启动器重做**：文件名 `WorkDaddyLauncher.exe` → `keepWork.exe`，并补上图标与版本信息
  （此前两版 exe 都没有资源段，在资源管理器里是空白图标）。图标为蓝底白 K，
  与旧版机器人头像区分；由 `tools/make-ico.js` 按各尺寸原生渲染，不依赖图形库。

### 新增

- `tools/migrate-brand-data.js`：旧数据导入的独立入口，支持 `--dry-run` 预览与 `--force` 兜底。

## [1.4.2] - 2026-12-10

### 修复

- **凭据路径跟随官方迁移**：WorkBuddy 5.13.0 起把登录凭据挪到 `<dataRoot>/auth/`，旧扩展目录
  只剩历史副本。之前 `profiles.js` 写死旧路径，症状是「当前账号」显示错位、切换按钮挂错卡片，
  而且切换写入的是一份没人读的文件——日志说切了，刷新后还是原账号。现在 `resolveAuthFile`
  按 `lastRefreshTime` 选真正在用的那份，新位置优先、旧位置仅兜底。
- **切换后读回校验**：写完登录文件立即读回比对 uid，不一致就明确报错，不再静默假成功。

## [1.4.1] - 2026-12-10

### 修复

- 消息导航加 3 秒兜底心跳：宿主切会话时不一定有我们能观察到的 DOM 变化，
  之前会「切过去导航就没了，等下次操作才回来」。现在隐藏状态下每 3 秒自我重试一次。

## [1.4.0] - 2026-12-10

### 新增

- **进入会话自动补齐历史消息**：宿主默认只把最后几条消息放进会话，消息索引条
  常常只有一两个站点。现在进会话后由后台按页静默补齐（`loadMoreRequests`），
  实测「分析 agentctxsync」从 2 条 → 12 条、索引从 2 个站点 → 6 个，耗时约 3 秒。
- 补齐过程**不抢滚动位置**：宿主在顶部插入历史时保持了滚动锚定，
  实测进入会话前后「距底部距离」都是 128px。
- 生成回复期间自动让路（每 2 秒重试），不会干扰流式输出；
  上限 60 轮（约 120 条消息），会话切走后立即停止。

### 修复

- 会话切换时消息导航不再偶发「停在旧会话」：重试逻辑不再把 `hidden` 当就绪判据
  （切会话瞬间 `hidden` 还是上一轮的 false，会把重试整个吃掉）。

## [1.3.9] - 2026-12-10

### 修复

- **消息索引条/浮层点了真的会跳了**：宿主的 `scrollToMessage` 对「还没渲染出来的消息」
  返回 `true` 却不滚动（长会话实测）。现在先按消息下标比例把窗口挪过去，
  再按虚拟列表的渲染区间小步逼近，目标帧挂载后再交给宿主做精确对齐。
- 目标帧的 `data-index` 就是消息下标（之前按 +1 找会跳到下一条回复）。
- 定位循环带取消令牌：连续点击时上一轮立刻停手，不会把页面一路拽回顶部；
  定位失败会把滚动位置还原，并提示「这条消息在当前视图里找不到」。
- 新增 `tools/verify-message-nav.js`：真实鼠标事件逐个点索引条，
  断言**目标消息真的进入视口**（只看 scrollTop 会被假滚动骗过）。

## [1.3.8] - 2026-12-10

### 修复

- **消息索引竖条/浮层点了不跳**：宿主 `scrollToMessage` 对「还没渲染的消息」会返回
  `true` 却不滚动，现在点完自己复核滚动结果，并按
  `scrollToMessage → scrollToRequest → DOM scrollIntoView` 逐级兜底；
  全失败会明确提示，不再静默无反应。
- `pointerdown` 只在导航成功时 `preventDefault`，失败时放行 click 再试一次
  （此前失败会把 click 一起吞掉，用户看到的就是「点了完全没反应」）。
- **注入后消息导航不再消失**：绑定失败自动重试（最多 8 次），
  不用切一次会话才出现。
- **浮层提示词改两行预览**：原来每行 30px 单行，长提示词只剩十几个字；
  现在两行 + 悬停看全文，能认出是哪一轮。
- 新增诊断开关 `window.__wbsNavDebug = true`：点击索引条时逐步打印
  `[msg-nav] pointerdown / navigate-ok / navigate-retry / navigate-failed`。

## [1.3.7] - 2026-12-10

### 修复

- **假冲突彻底收口**：消息指纹不再计入本机记录 `id` / `parentId` / `messageId` /
  `editedUserItemId`，产物索引身份改为按真实路径归一（`file-changes://` 与 `file:///`
  指向同一文件即同一身份）。实测三条历史冲突两侧消息逐字一致，全部由 `conflict` 变 `equal`。
- **产物索引差异不再判「内容分叉」**：消息一致时只做「源更全 → 单调修复」，
  其余不动目标。此前同一个文件被两侧记成不同类型就会让用户面对「两边一模一样」的冲突弹窗。
- **登记簿自愈**：读取分叉列表时按真实内容复核，两侧已一致就摘掉条目，不再依赖 6 小时抑制期。
- **冲突原因写进日志**：冲突时补一行「第 N 条记录不同 / 哪个附属文件不同」。
- **会话行点击可用**：面板「会话」页点击会话行会切到宿主对应会话并收起面板；
  跨账号的行提示「需先切换到该账号」。根因是宿主的会话激活 API 返回成功但页面不跳转，
  改用官方路由 `/conversation/<id>`。
- 会话标题被省略号截断时，悬停可看全文（补 `title`）。
- 同步指纹缓存版本 2 → 3：升级后第一轮同步即按新规则比较，不吃旧缓存。

## [1.3.6] - 2026-12-09

### 加固与修复

- 本地 API 鉴权补一句「空 token 一律拒绝」。`crypto.timingSafeEqual` 对两个空 Buffer 返回
  `true`，原来仅靠 `loadApiToken()` 永远返回 64 位 hex 这一隐式前提；现在把它变成显式断言，
  即使将来该前提被破坏也不会变成「任何请求都通过」。
- 自动化运行日志加上限（500 条，保留最近）。任务支持 retry 与按账号循环，长跑时日志无限追加，
  既涨 daemon 内存，也让面板把整段日志塞进一个 `<pre>` 渲染。
- 切回「自动化」页签时立即拉取一次列表。该 pane 与页签都是常驻不重建的，原来只能等下一轮
  2.5 秒轮询，因此会显示最多 2.5 秒的旧数据；现在对齐会话面板的切回即刷新。

## [1.3.5] - 2026-12-09

### 修复

- **macOS 安装包缺少 8 个运行时模块**，干净的 macOS 构建会在启动时 `MODULE_NOT_FOUND` 崩溃。
  `build-mac-dmg.sh` 是唯一逐个列文件名的打包脚本（Windows/Linux 都是通配拷贝），
  账套里陆续新增的 `credit-grants` / `credit-live-usage` / `session-attr-sync` /
  `session-space-sync` / `session-lifecycle-sync` / `session-delete-backup` /
  `session-divergence` / `session-sync-cache` 没有同步进清单，而 `daemon.js` 在顶层 require 它们。
  之前没暴露只是因为已有的 app 壳里残留着旧文件、脚本只做覆盖式拷贝。
- 删除 `daemon.js` 中对不存在的 `plist-reader.js` 的死 require（返回值从未使用，
  每次访问关于页都会白抛一次异常）。
- 新增 `tools/check-packaging.js` 并接入 `npm run check`：校验枚举式打包清单覆盖运行时
  依赖闭包，同时扫描指向不存在文件的本地 require，避免同类漂移再次静默发生。

## [1.3.4] - 2026-12-09

### 变更

- 签到接口的 issuer 解析改为复用 `lib.js` 的同一实现。此前 `checkin-result.js` 自带一份副本，
  失败返回值（`null` 与 `''`）和归一化规则（是否给无协议 issuer 补 `https://`）都与 `lib.js` 不同，
  属安全判定路径上的两套真源。
- 端口文件读写（`cdp-port.json` / `ui-port.json`）集中到 `ui-port.js`，daemon 与 win-launcher 共用。
  两侧原有实现已出现签名漂移：`writeCdpPortFile` 一个返回布尔、一个没有；
  `readCdpPortFile` 一个非法端口返回 `null`、一个返回 `0`。
- 修复 `win-launcher.js` 的 `waitForWorkBuddyExit` 缺少默认超时。缺省时 `Date.now() + undefined`
  为 `NaN`，`while (Date.now() < NaN)` 恒假，循环一次都不执行，等于「不等待进程退出」。

## [1.3.3] - 2026-12-09

### 变更

- 自动化面板不再在整个应用生命周期里每 2.5 秒请求并重建列表：面板关闭、页面在后台或切到别的
  tab 时停止轮询；数据没有变化时跳过 DOM 重建，键盘焦点、hover 与按下态不再被打断。
- 自动化任务列表改为按文件 `mtime`+`size` 缓存读取，写入后立即失效。此前 daemon 的 1 秒调度与
  前端 2.5 秒轮询会每秒把同一份 `automations.json` 读盘解析约 1.4 次。
- 删除会话复制面板里被同作用域另一份实现覆盖的死代码（同功能保留一份实现）。

## [1.3.2] - 2026-12-08

> 删除五连击隐藏工具：元素拾取、会话监听日志，以及呼出它们的连点手势。
> 这三个入口都对普通用户不可见，却是面板里最后一块「代码比可见功能多」的地方。

### 移除

- **连点面板标题 5 次呼出隐藏工具**的手势（`createBrandClickAction` 及其导出）。
  标题现在是一个纯静态元件，单击/连点都不再有任何反应，鼠标也不再显示手型。
- **元素拾取按钮**（标题右侧的 🔍）与 daemon 里的 `picker-internal.js` 注入分支 ——
  该文件从未入库，只在作者的机器上存在。
- **会话监听日志卡片**及其整条数据链：`createSessionMonitorRegistry`、`acMonitorLog`、
  `acScheduleMonitorLogRender`、状态标签与详情脱敏、`acMonitorSelectedId` 选中态，共 14 处调用点。
- 相关 CSS（拾取按钮、监听日志卡片、只服务于该卡片的 telemetry-head/label/status 系列）
  与 7 条失效 i18n 词条。

### 说明

- 「增强」页里的自动继续日志（`#wbs-ac-log`）不受影响，它是可见功能的一部分。
- 自动化任务里的「拾取元素」（`automation-picker.js`）也保留 —— 那是面板里明面上的按钮。

## [1.3.1] - 2026-12-08

> 隐私与去外链版本：删掉所有「点一下就跳外站」的入口，以及所有向远程发送数据的行为。
> 关闭网络后功能不再有任何差别 —— 因为已经没有请求会发出去。

### 移除

- **错误上报（Sentry）**：`sentry-report.js` 及其 8 处调用点（daemon 未捕获异常、更新失败、
  锁降级、会话播种失败、启动器超时/异常、macOS/Linux 安装与重启脚本）。失败信息现在只写本地日志。
- **匿名安装统计**：`usage-report.js`、`/api/usage` 路由、面板里的活跃度上报器。
- **任务收藏与「发现更多自动化任务」**：`automation-likes.js`、`automation-discovery.js`
  及 `/api/automations/discovery*` 三个接口。这两个功能都要连 `keepwork.dev` 与 GitHub/Gitee API。
- **关于页「发送错误诊断」开关**：连同 `/api/telemetry-settings` 一起删除；本地诊断日志固定开启，
  不再有「关掉诊断」的概念。
- **点面板标题跳官网**：单击不再打开 `keepwork.dev`；五连击呼出隐藏工具的机制保留。
- **关于页 Star / 问题反馈 / 仓库三个链接**，以及 `/api/about` 返回的 `repository` 字段。
- **systemd 单元里的 `Documentation=` 外链**。
- **上游自动更新检查**：`UPDATE_SOURCES` 置空，不再请求 GitHub/Gitee 上的上游 Release；
  `/api/update-check` 直接返回「自动更新已停用」，需要时把源写回数组即可恢复。

### 变更

- 更新/启动/安装失败时的诊断信息从「发到远程」改为「写进 launcher.log / 安装输出」，
  排查体验不变，但不出本机。
- 注入脚本里的相关 CSS 与 i18n 词条一并清掉（约 15 KB），面板不再残留无主样式。

### 注意

- 面板不再有「发现更多自动化任务」，公开任务只能手动导入 JSON。
- 保留 WorkBuddy 官方域名（`workbuddy.cn` / `workbuddy.ai` / `codebuddy.ai`）—— 登录授权、
  成长中心、额度查询都依赖它们，属宿主自身功能。

## [1.3.0] - 2026-12-08

> 仓库整备版本：把「安装目录即工作树」的私有维护仓库整理成可直接托管到 GitHub / GitLab 的
> 开源项目。**运行行为与 1.2.23 完全一致**，只是补齐了仓库该有的东西、去掉了不该有的东西。

### 新增

- `LICENSE`（AGPL-3.0，与面板「关于」页声明一致）
- `package.json`：统一入口 `npm run check` / `npm test` / `version:bump`
- `CHANGELOG.md`、`CONTRIBUTING.md`、`SECURITY.md`、`.editorconfig`
- `.github/`：CI 工作流、issue 表单、PR 模板
- `tools/check-syntax.js`（121 个文件语法检查）、`tools/run-tests.js`（20 套回归一把跑完）
- `tools/check-version.js`（版本号一致性校验）、`tools/bump-version.js`（一处升级、四处同步）
- `tools/lib/local.js`：数据目录按平台约定解析，可用 `--data` / `--wb` / `--db` 覆盖
- `docs/README.md`：24 篇工程记录的索引

### 修复

- 诊断脚本硬编码 `C:/Users/<本机用户>` 与两个真实账号 uid，换机器即失效且不适合公开
- `diagnose-conflicts.js` 只认三条写死的血缘，改为「命令行 > 分叉登记簿 > 自动扫描」三级来源
- `.gitignore` 会把 `scripts/assets/dmg-layout/*.DS_Store` 当垃圾，但它们是无 GUI 机器构建 DMG 的
  窗口布局兜底（`build-mac-dmg.sh` 直接读取），已加白名单
- 构建产物（`release/` `dist/` `update/` `*.dmg` `*.deb`）此前没有忽略规则

### 变更

- 删除 `docs/archive/`（5 份 `*.bak` + 6 个已内联的 patch，约 2.5 MB），仓库体积从 21 MB 降到 19 MB
- 文档与注释里的个人路径、账号昵称、uid 前缀统一换成 `%APPDATA%` / `账号A` / `账号B`
- README 重写为对外版本：功能、原理、安装、开发、版本规则，不再以「本机安装目录」为叙事中心

## [1.2.23] - 2026-12-08

> 上游 1.2.23 基线 + 本仓库源码纳管后的全部修复，打包为 1.3.0 之前的最后一个版本。

### 修复

- **取钥失败**（P0）：WorkBuddy 5.12+ 版本化布局下读不到凭据，额度与会话同步全线不可用。
- **诊断日志泄漏 token**（P0）：`wbSeedToken` / COS 签名曾明文落盘 1676 处。
- **凭据文件权限过宽**（P1）：收紧到仅当前用户可读写。
- **会话同步竞态**：rebind 期 hash 期望错位、目录竞态导致「校验失败」空转。
- **重复会话**：lineage 成员互斥三层防护 + 历史数据补 `superseded`。
- **额度**：官方二次结算后不回写、非当前账号今日用量永不同步、账本与 pending 重复计数导致虚高。
- **分组**：三向合并 + `space_id` 重映射，副本不再掉进「最近」。
- **生命周期**：删除/归档/未读三向同步，软删除升级为真删除并保留 30 天可恢复备份。
- **任务标记**：`is_playground` 跨账号对齐，两侧「最近」与分组一致。
- **分叉处理**：登记簿 + 冲突向导，处理完不再复发、不再挡住切号。
- **面板**：拖拽/拉伸收不了尾、顶边压住宿主窗口栏、最大化留白。

### 新增

- 会话面板：搜索、账号色点、三种分组、冲突置顶、删除备份面板。
- 切号前检查运行中会话，停干净才放行；冲突未处理则阻断。
- 积分「获取」曲线（`/api/credit-grants`），可与消耗对照。
- 维护工具链：`verify-sources` 49 项源码不变量、20 套回归测试、只读诊断脚本。

### 变更

- 源码直接纳管：`scripts/*.js` 入库，废弃 `patches/*.patch` 外挂模式。
- 日志轮转、缓存 TTL、客户端临时目录自动清理。
