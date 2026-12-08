# keepWork 维护仓库

本仓库同时是 **keepWork**（第三方 WorkBuddy 增强工具）的**安装目录**与**源码仓库**。
2026-12-05 起改为**源码直接纳管**：`scripts/` 下的代码直接在 git 里修改，
不再使用 `patches/*.patch` 外挂补丁。

- keepWork v1.2.23，宿主 WorkBuddy 5.12.3
- 安装目录 / 工作树：`E:\work\keepWork`（2026-12-05 由 `D:\Program Files (x86)\keepWork` 迁入）
- 数据目录：`C:\Users\<user>\AppData\Roaming\keepWork`
- 官方更新源不可用（GitHub API 403 / Gitee 404）

## 目录结构

```
scripts/                keepWork 本体源码（入库）；runtime/ 与 node_modules/ 除外
docs/                   审查报告、迁移记录、源码维护规范
  archive/              补丁与备份的历史存档（不参与流程，可删）
tools/                  校验 / 回归 / 去重工具
.gitattributes          行尾与二进制策略（inject.js 是 CRLF，禁止转换）
keepWorkLauncher.exe   原生启动器（不入库）
uninstall-keepwork.cmd 可迁移卸载入口
uninstall-repo.ps1      卸载实现，只删本体、不碰仓库文件
```

**入库约 7 MB**：74 个核心 `.js`、构建/安装脚本、Go 原生 helper、Inno 打包配置、
内置自动化与壁纸、图标源文件。
**不入库**：`scripts/runtime/`（84 MB 内置 Node）、`scripts/node_modules/`、
`*.exe` / `*.dat` / `*.ico` / `*.bak-*` / `.DS_Store`。

> 克隆后 `runtime/` 与 `node_modules/` 为空，需从官方安装包补齐，
> 详见 `docs/源码维护与版本管理-20261205.md`「八、新机器恢复」。

## 已内联的修复

历史补丁内容已全部合并进源码，git 基线 `ed62b6f` 即当前状态。

| 修复 | 位置 | 状态 |
|------|------|------|
| WorkBuddy 5.12+ 版本化布局取钥失败 | `lib.js` `versionsDir` | 已内联 |
| 诊断日志 `wbSeedToken` 明文落盘 | `daemon.js` `redactDiagnosticText` | 已内联 |
| 凭据文件 ACL 未收紧 | `lib.js` icacls | 已内联 |
| 会话同步竞态（rebind hash / 目录竞态） | `daemon.js`、`session-sync.js` | 已内联 |
| 额度实时计费（后端 force + 前端 20s） | `daemon.js`、`inject.js` | 已内联 |
| 重复会话根因（lineage 成员互斥三层防护） | `lib.js`、`daemon.js` | 已内联 |
| 产物索引误判内容冲突（时间戳 / 内嵌会话 id 未归一化） | `session-sync.js` `canonicalArtifactIndex` | 已内联 |
| 会话同步卡在假冲突（锁文件 / 产物索引落后） | `session-sync.js`、`daemon.js` | 已内联 |
| 真分叉登记与处理（保留其一 / 融合 / 都保留并改名） | `session-divergence.js`、`session-sync.js`、`daemon.js`、`inject.js` | 已内联 |
| 切换账号遇到分叉：阻断式提示，处理完才放行 | `session-divergence.js`、`daemon.js`、`inject.js` | 已内联 |
| 冲突处理完同步浮层不关闭（`conflicts` 是同步瞬间快照） | `inject.js`（回读后端 + 收尾倒计时）、`daemon.js`（历史任务冲突归零） | 已内联（处理完 3 秒自动关闭，不再挡住自动化切换） |
| 列表刷新「假确认」（ensureList 恒返回 undefined） | `daemon.js` `refreshWorkBuddySessionList` | 已内联 |
| 今日已使用偏低（官方二次结算后 credit 不回写） | `credit-request-usage.js`、`daemon.js` | 已内联 |
| 非当前账号的今日用量永不同步 | `daemon.js` `/api/credits` | 已内联 |
| 今日已使用不含运行中消耗（官方延后结算） | `credit-live-usage.js`、`inject.js` | 已内联 |
| 今日已使用虚高（账本 + pending 重复计数） | `daemon.js`、`credit-usage-store.js`、`inject.js` | 已内联（当天全量结算 + done 绑定本轮） |
| 积分只显示到期时间、看不到领取时刻 | `credit-segments.js`、`inject.js` | 已内联（`createdAt`） |
| 用量统计缺「获取」曲线（无法与消耗对照） | `credit-grants.js`、`daemon.js`、`inject.js` | 已内联（`/api/credit-grants`） |
| 分组信息不同步（副本掉进「最近」） | `session-space-sync.js`、`daemon.js` | 已内联（三向合并 + `space_id` 重映射） |
| 删除/归档/未读不同步；删除只是软删除 | `session-lifecycle-sync.js`、`session-delete-backup.js`、`daemon.js` | 已内联（真删除 + 30 天可恢复备份） |
| 两侧会话集合不一致（含孤立软删除行残留） | `daemon.js`（`reconcile` / `purge-deleted` + 15 分钟巡检） | 已内联（双向补齐 + 先备份再清理） |
| 冲突处理完仍显示冲突（自我复现 + hydrating 卡死） | `daemon.js`（抑制表）、`inject.js`（忽略 hydrating） | 已内联（6h TTL 抑制 + 处理失败给可执行提示） |
| 同一目录正/反斜杠被拆成两个「空间」 | `inject.js`（`normalizeWsKey` / `sessionWsKey`） | 已内联（与后端 `canonicalPath` 同口径） |
| 删除备份在面板不可见（只有 CLI） | `inject.js`（备份面板） | 已内联（列表 / 搜索 / 剩余天数 / 一键恢复） |
| 会话栏目不方便不直观不易操作 | `inject.js` | 已内联（搜索 / 账号色点 / 三种分组 / 冲突置顶 / 状态标记） |
| 面板「点放大后黏在鼠标上、点哪儿都没反应」 | `inject.js`（手势收尾改捕获阶段 + `resetPanelGesture`） | 已内联（pointerup 不再被 root 隔离层吞掉 / `buttons===0` 兜底 / 几何记录 v2 校验） |
| 面板拖到顶部后 WorkBuddy 顶栏点不动（关不掉窗口） | `inject.js`（`hostTopChromeBottom` 顶边夹紧） | 已内联（顶边停在宿主窗口栏下沿，量不到时退化 32px） |
| 面板最大化后盖掉整个 WorkBuddy、下方还空一大块 | `inject.js`（最大化只铺满工作区 + `.wbs-body` 去掉写死高度） | 已内联（严格说铺满「窗口栏以下」；body 走 flex 铺满） |
| 两账号「最近」与分组不一致（任务标记 `is_playground` 不同步） | `session-attr-sync.js`、`daemon.js`（`alignSessionTaskFlags` 挂在分组合并链路） | 已内联（三向基线 + 无基线按「非任务」；当前账号 3 条任务会话归位、3 个分组恢复显示） |

## 修改与提交

```bash
cd E:/work/keepWork

# 改动前确认基线
node tools/verify-sources.js        # 35 项源码不变量

# 直接编辑 scripts/*.js

# 提交前
node --check scripts/lib.js
node tools/verify-sources.js
node tools/test-lineage-exclusivity.js    # 21 项回归
node tools/test-credit-grants.js          # 18 项回归（积分获取曲线）
node tools/test-switch-conflict-gate.js   # 38 项回归（切号冲突闸门 + 处理后抑制 + 浮层收尾）
node tools/test-space-merge.js            # 32 项回归（分组三向合并 + 面板分组键归一化）
node tools/test-session-attr-sync.js      # 25 项回归（任务标记跨账号对齐）
node tools/test-session-lifecycle.js      # 30 项回归（删除/归档/未读 + 删除备份）
node tools/test-delete-backup-panel.js    # 26 项回归（删除备份面板）
node tools/test-session-panel-ux.js       # 35 项回归（会话栏目搜索/分组/账号标记/冲突置顶）

# 重启 daemon 生效（watchdog 自动拉起），然后
git add -A && git commit -m "fix(daemon): …"
```

工作流细节、官方更新覆盖后的恢复策略、提交规范见
**`docs/源码维护与版本管理-20261205.md`**。

`pre-commit` 钩子已启用（`git config core.hooksPath tools/hooks`）：
提交时自动跑 `node --check` + `verify-sources`，失败即阻止提交；
临时跳过用 `git commit --no-verify`。克隆后需重新设置该配置。

## 工具

| 工具 | 用途 |
|------|------|
| `tools/verify-sources.js` | **源码不变量校验**（49 项）——官方更新后第一时间跑，看丢了哪些修复 |
| `tools/test-session-sync-cache.js` | 会话指纹缓存淘汰回归（16 项） |
| `tools/test-artifact-index-semantics.js` | 产物索引语义指纹回归（9 项）：时间戳/内嵌会话 id 不得判成内容差异 |
| `tools/test-session-sync-compare.js` | 快照比较回归（15 项）：锁文件排除、产物索引落后/领先/分叉、size 差异 |
| `tools/test-session-divergence.js` | 真分叉登记与融合回归（17 项）：登记簿增删、超期、融合前缀与重绑定 |
| `tools/test-switch-conflict-gate.js` | 切号冲突闸门回归（31 项）：账号对筛选、登记簿联动、处理后抑制、hydrating 不阻塞 |
| `tools/test-credit-usage-reconcile.js` | 额度对账回归（11 项）：官方二次结算的 credit 必须覆盖旧值 |
| `tools/test-credit-live-usage.js` | 运行中实时额度回归（25 项）：叠加、逐轮结算、phase/topic 过滤、TTL |
| `tools/test-credit-live-settle.js` | 实时额度结算回归（15 项）：增量漏结算复现、当天全量结算、done 晚到、幽灵轮次不误撤 |
| `tools/test-credit-grants.js` | 积分领取时刻与获取曲线回归（18 项）：CreateTime、用光/过期仍计入、月度周期、日期汇总、去重、请求体 |
| `tools/test-space-merge.js` | 分组三向合并回归（32 项）：并集补建、路径身份、字段冲突、墓碑与复活、顺序重编号、cwd 归组、面板分组键归一化 |
| `tools/test-session-attr-sync.js` | 任务标记（`is_playground`）跨账号对齐回归（25 项）：无基线按非任务、单侧改动传播、删除/缺失跳过、方向无关、幂等、状态文件 |
| `tools/diagnose-account-diff.js` | 只读诊断：两账号分组 / 会话集合 / 任务标记 / 生命周期差异，并列出两侧「最近」区实际会显示的会话（有阻塞差异时退出码 1） |
| `tools/test-session-lifecycle.js` | 删除/归档/未读回归（30 项）：软删除升级真删除、一直存活不算复活、显式恢复、备份与 30 天清理 |
| `tools/test-delete-backup-panel.js` | 删除备份面板回归（26 项）：入口常驻、列表字段、搜索、恢复确认、后端契约 |
| `tools/test-session-panel-ux.js` | 会话栏目 UX 回归（35 项）：搜索、账号色点、三种分组、运行状态、冲突置顶、空状态、布局 |
| `tools/restore-deleted-session.js` | 删除备份 CLI 入口：`--list` 看剩余天数，`--restore` 恢复（面板已可见，此为备用） |
| `tools/diagnose-conflicts.js` | 只读诊断：冲突血缘两侧行对比、两侧会话集合统计、分组对比 |
| `tools/diagnose-sets.js` | 只读诊断：按 lineage 配对找单边血缘、孤儿会话、分组差异 |
| `tools/diagnose-cwd-normalize.js` | 只读诊断：证明正/反斜杠写法造成的分组差异 |
| `tools/test-panel-window.js` | 面板窗口管理回归（63 项）：fixed 定位、拖拽/拉伸收尾、最大化还原、尺寸记忆校验、跨注入不叠监听 |
| `tools/verify-panel-window.js` | CDP **真实鼠标事件**实测拖拽/拉伸/最大化/几何落盘（合成事件会绕过隔离层，测不出黏鼠标） |
| `tools/test-event-isolation.js` | 事件隔离与悬浮球拖拽回归（33 项）：stopPropagation 覆盖范围、拖拽类增删、位置夹紧 |
| `tools/verify-session-ui.js` | CDP 打开面板检查元素并截图（需 WorkBuddy 运行中） |
| `tools/verify-session-interaction.js` | CDP 实测搜索、分组切换、清除筛选 |
| `tools/prune-session-sync-cache.js` | 手动压缩 `session-sync-cache.json`（默认 dry-run，`--apply` 写回） |
| `tools/test-lineage-exclusivity.js` | lineage 互斥不变式回归测试（21 项） |
| `tools/migrate-superseded-members.js` | 为历史数据补 superseded 标记 |
| `tools/analyze-duplicates.js` | 扫描同一 lineage+uid 下的重复物理会话 |
| `tools/dedupe-sessions.js` | 清理重复副本（软删除，默认 dry-run，`--apply` 执行） |

```bash
node tools/verify-sources.js
node tools/test-session-sync-cache.js
node tools/prune-session-sync-cache.js            # 预览缓存可回收量
node tools/prune-session-sync-cache.js --apply    # 写回
node tools/test-lineage-exclusivity.js
node --experimental-sqlite tools/analyze-duplicates.js
node --experimental-sqlite tools/dedupe-sessions.js            # 预览
node --experimental-sqlite tools/dedupe-sessions.js --apply    # 执行
```

## 卸载

本目录同时是 git 工作树，**不要**直接运行 `scripts\uninstall-win.ps1`
（它会 `Remove-Item $AppDir -Recurse`，会把 docs/tools/.git 一起删掉）。

```bash
E:\work\keepWork\uninstall-keepwork.cmd              # 保留数据目录
E:\work\keepWork\uninstall-keepwork.cmd -RemoveData  # 连 %APPDATA%\keepWork 一起删
```

它会：停止 watchdog/daemon → 清理自启项与快捷方式 → 删除「程序和功能」注册项 →
只删除本体文件（`scripts\`、`*.exe`、`*.dat`、`*.ico`），仓库文件原样保留。
开始菜单的「卸载 keepWork」也指向它。

## 迁移记录（2026-12-05）

`D:\Program Files (x86)\keepWork` → `E:\work\keepWork`，
详见 `docs/迁移至E盘-20261205.md`。四处原始位置绑定：

| 绑定项 | 处理 |
|--------|------|
| 桌面 + 开始菜单 3 个 `.lnk` | 重指向 E 盘 |
| 2 个卸载注册表键（其中一个 `UninstallString` 指向不存在的 `unins000.exe`） | 删除并重建为指向 `uninstall-keepwork.cmd` |
| Inno 卸载器 `卸载 keepWork.exe` + `.dat`（内部固化 D 盘绝对路径） | 移除，改用可迁移卸载脚本 |
| `%APPDATA%\keepWork\windows-elevated-consent.json` 的 `appDir` | 改为 E 盘（否则 daemon 启动即 exit 5） |

## 审查结论

详见 `docs/`：

- `审查报告-20261205.md` — 整体缺陷审查
- `会话同步排查与安全加固-20261205.md` — 同步失败排查与安全加固
- `竞态修复报告-20261205.md` — 三处竞态修复细节
- `重复会话清理与实时计费-20261205.md` — 重复会话清理与额度实时化
- `重复会话根因修复-20261205.md` — lineage 成员互斥三层防护
- `缺陷复查与优化建议-20261205.md` — 全量复查：5 项新缺陷、1 项误判纠正
- `积分领取时间与获取曲线-20261206.md` — 领取时刻（CreateTime）与每日获取曲线的口径、实现、验证
- `切换冲突闸门-20261207.md` — 切号遇到会话分叉：阻断式提示 + 处理完才放行
- `分组与最近同步-20261207.md` — 分组三向合并、顺序重编号、`space_id` 重映射与验证结果
- `会话生命周期同步与删除备份-20261207.md` — 真删除、30 天可恢复备份、归档与未读合并
- `会话栏目重做与冲突修复-20261207.md` — 冲突自我复现与 hydrating 卡死的根因、路径归一化、删除备份面板、会话栏目重做方案（**先读这份**）
- `今日已使用虚高排查-20261207.md` — 账本 + pending 重复计数的两处时序竞态、全量账本结算与 done 归属修复
- `同步失败可见与重试-20261208.md` — 同步失败不再自动关窗：原因 / 处理建议 / 原地重试失败项
- `切换前检查会话是否全部停止-20261208.md` — 切号前检查运行中会话，停干净才放行
- `任务标记与分组差异同步-20261208.md` — 两账号「最近」/分组不一致的根因（`is_playground` 未同步）、三向对齐规则与验证
- `源码维护与版本管理-20261205.md` — 当前维护规范（先读这份）

**已修复**：取钥失败（P0）、日志 token 泄漏（P0）、凭据文件权限（P1）、
会话同步竞态（3 处）、重复会话（根因 + 清理）、额度实时计费。

**待修复**（2026-12-05 复查结果 → 当日已修，详见 `docs/缺陷复查与优化建议-20261205.md`）：

| 优先级 | 项 | 证据 | 状态 |
|--------|-----|------|------|
| P1 | 客户端临时目录从不清理 | 曾 8.5 GB / 57,680 文件 | 已修：自动清理 + 缓存目录 30 天保留 |
| P1 | 同步指纹缓存 91% 是死数据 | 曾 35 MB / 66,366 条 vs 约 199 活跃会话 | 已修：7 天 TTL + mtime 淘汰，实测 → 2.4 MB |
| P2 | `wdCompatLog` 绕过统一日志管线 | 曾占 daemon.log 45.7% | 已修：注入 `log()` + 60s 去重 |
| P2 | daemon.log 混入宿主 renderer 日志 | 曾 18% 噪声、183 行乱码 | 已修：分流到 `renderer.log` |
| P3 | `update/` 保留 4 个版本安装包 | 曾 112 MB | 已修：保留当前 + 上一版 → 56 MB |
| P2 | `launcher.log` / `watchdog.log` 无轮转 | — | 已修：`scripts/log-rotate.js` |

原报告「日志轮转循环上界与注释不一致」经复核为**误判**（实际保留 3 份历史，与注释一致），已撤销。
`native-launcher.log` 由原生启动器二进制写入，无 JS 侧入口，暂缓。

**会话同步健康度**：修复后 daemon 重启至今新增失败 **0 条**，
`conflicts=0`、`partial=0`；lineage 活跃重复组 **0**（199 个活跃成员）。

## 历史日志清理（已完成）

| 文件 | 大小 | 明文 token | 处理 |
|------|------|-----------|------|
| `daemon.log.1` | 10 MB | 530 | 已删除 |
| `daemon.log.2` | 10 MB | 481 | 已删除 |
| `daemon.log.3` | 10 MB | 642 | 已删除 |
| `daemon.log` | 0.8 MB | 23 → 0 | 原地脱敏 |

释放 30 MB，消除全部 1676 处明文 `wbSeedToken` 及 COS 签名。
