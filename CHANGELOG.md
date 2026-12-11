# 更新日志

本项目版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)：
`主版本` 破坏兼容、`次版本` 加功能、`修订号` 只修缺陷。
**每次改动都要升版本号**，用 `node tools/bump-version.js <x.y.z>` 统一改，
`node tools/check-version.js` 校验各处是否同步（详见 `CONTRIBUTING.md`）。

1.2.x 及更早的逐次改动见 `git log --oneline`，这里只记每个发布版本的用户可见变化。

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
