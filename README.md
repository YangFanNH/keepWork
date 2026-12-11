# keepWork

[![version](https://img.shields.io/badge/version-2.3.0-blue)](CHANGELOG.md)
[![license](https://img.shields.io/badge/license-AGPL--3.0-green)](LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A522.5-informational)](package.json)
[![platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)](#环境要求)
[![CI](https://github.com/YangFanNH/keepWork/actions/workflows/ci.yml/badge.svg)](https://github.com/YangFanNH/keepWork/actions/workflows/ci.yml)

WorkBuddy 桌面端的**多账号 / 会话同步 / 额度看板**增强工具。

它不改官方安装包、不替换宿主文件：keepWork 启动 WorkBuddy 时打开本机回环 CDP 端口，
把一个小面板注入宿主窗口，所有能力都在这个面板里完成。容器外的宿主代码一行不动，
卸载即完全还原。

当前版本 **2.3.0**（宿主 WorkBuddy 5.13.0 实测；5.12.3 与更早的 5.x 同样支持）。

---

## 功能特性

**多账号**
- 账号切换，切换前检查是否还有会话在跑，停干净才放行
- 每个账号独立的额度卡片，非当前账号的用量也会同步（不再停在切走时的旧值）
- 积分「领取」与「消耗」双曲线，能看出哪天进账、哪天用光

**会话同步**
- 同一会话在两个账号之间双向同步：内容、标题、分组、归档、未读、删除状态
- 分组三向合并（base/ours/theirs），不会因为另一侧缺少某组就把本地组删掉
- 任务标记跨账号对齐，避免同一批会话在 A 账号落「最近」、在 B 账号落分组
- 真分叉识别：内容两侧都改过就登记冲突，用向导逐条对比、选择保留或融合
- 删除是真删除，但先备份，30 天内可从面板一键恢复

**面板**
- 会话列表：搜索、账号色点、三种分组（空间/时间/账号）、冲突置顶、运行状态
- 可拖拽 / 拉伸 / 最大化并记住尺寸，事件不外泄到宿主（不会点穿）
- 悬浮球任意放置，位置双坐标持久化
- 消息索引与历史补齐：进会话后静默把宿主只加载了最后几条的历史按页补全

**运维**
- 日志脱敏（`wbSeedToken` / COS 签名不落盘）、轮转、按来源分流
- 凭据文件 ACL 收紧到仅当前用户
- 缓存 TTL 与客户端临时目录自动清理

**隐私**
- 零遥测：没有错误上报、没有安装统计、没有「匿名使用数据」
- 零外链：面板里没有任何「点一下就打开浏览器」的入口
- 唯一会出网的只有两件事：宿主自己的账号/额度请求，以及你自己发起的模型调用

---

## 工作原理

```
WorkBuddy 启动
   └─ keepWork 注入参数：--remote-debugging-port=<loopback> --remote-allow-origins=...
        └─ daemon.js 连接 CDP
             ├─ 读取宿主渲染进程的账号凭据、会话库
             ├─ 注入 inject.js（面板 UI）
             └─ 对外只监听 127.0.0.1，供面板调用 /api/*
```

- 只连本机回环端口，不经过任何中转服务器
- 账号凭据只在本机文件系统与内存中流转
- 面板通过 `postMessage` + 本地 HTTP 与 daemon 通信；注入侧只挂 `window.__wbs*` 命名空间的对象，
  不改写宿主原生 API（不 patch `fetch` / `XMLHttpRequest` / DOM 原型）

---

## 环境要求

| 项 | 要求 |
|----|------|
| 操作系统 | Windows 10/11 x64、macOS 11+、Linux（x64） |
| 宿主 | WorkBuddy 5.12.x（本仓库以 5.12.3 为基线，5.13.0 凭据布局已适配） |
| Node.js | ≥ 22.5（`node:sqlite` 需要） |
| 权限 | Windows 下需要能写 `%APPDATA%\keepWork`；提权场景由启动器处理 |

---

## 安装

### 方式一：发行包（推荐）

从 [Releases](https://github.com/YangFanNH/keepWork/releases) 下载对应平台的安装包，按向导安装即可。
安装完成后 keepWork 会随 WorkBuddy 启动。

### 方式二：源码（开发 / 二次开发）

本仓库只纳管**人写的源码**，内置 Node 运行时与原生启动器不入库，需要从发行包补齐：

```bash
git clone https://github.com/YangFanNH/keepWork.git keepWork
cd keepWork

# 内置 Node 运行时与 node_modules 不入库，从发行包复制
cp -r "/path/to/keepWork/scripts/runtime"      scripts/runtime
cp -r "/path/to/keepWork/scripts/node_modules" scripts/node_modules

# 原生启动器自己编译（需要 Go ≥ 1.24），产物进 output/ 后自动同步到根目录
pwsh -File scripts/build-windows-native.ps1 -OutputPath output/keepWork.exe

# 校验源码完整性（87 项不变量）
node tools/verify-sources.js
```

编译完双击**仓库根目录**的 `keepWork.exe`。`output/` 里那份只是构建产物副本：
启动器按自身所在目录推导安装目录，放在子目录里会找不到 `scripts/`，直接提示位置不对并退出。

然后按 `docs/源码维护与版本管理-20261205.md`「八、新机器恢复」配一次钩子与安装目录。

### 首次运行：目标配置与提权环境

启动器按 `%APPDATA%\keepWork\workbuddy-target.json` 找宿主，这个文件由安装程序写入。
手工部署时至少要补这一份（内容就是宿主可执行文件路径与 profile），否则启动器以退出码 4 结束。

系统**关闭了 UAC**（或整机以管理员运行）时，桌面 Explorer 本身是提权的，启动器无法把
自己降回普通用户，会提示「无法自动切换到普通用户权限」。这是预期行为：提权运行的注入进程
会带着管理员权限操作宿主，属于已知风险。确认接受后用安装包的「兼容安装」，
或手工记录一次许可：

```powershell
.\keepWork.exe --accept-elevated-session --profile workbuddy-cn --app-dir (Get-Location).Path
.\keepWork.exe --check-elevated-session  --profile workbuddy-cn --app-dir (Get-Location).Path
```

许可写到 `%APPDATA%\keepWork\windows-elevated-consent.json`，绑定当前用户 SID 与安装目录；
换目录或换用户需要重新记录。

---

## 目录结构

```
scripts/                 本体源码（入库）
  daemon.js              后台守护：CDP 连接、同步、额度、HTTP API
  inject.js              面板 UI（注入宿主渲染进程）
  lib.js                 账号/凭据/lineage 基础库
  session-*.js           会话同步、分组、生命周期、分叉、备份
  credit-*.js            额度、积分、用量账本
  codebuddy-session-store.js / session-db.js  会话库读写
  builtin/               内置自动化与壁纸
  assets/                图标源文件
  win/                   Inno Setup 打包配置
  windows-native/        Go 原生 helper
tools/                   校验、回归、诊断、版本工具
docs/                    缺陷复盘与维护规范（中文工程记录）
.github/                 CI 与 issue / PR 模板
output/                  本机编译产物（不入库）
```

未入库：`scripts/runtime/`（内置 Node）、`scripts/node_modules/`、`output/`（编译产物）、
`keepWork.exe`、`*.dat`、打包输出 `release/`，规则见 `.gitignore`。
图标源 `scripts/assets/keepWork.ico` 与 `keepWork.icns` 一样入库，构建时嵌进 exe；
`node tools/make-ico.js --all` 会同时重建 ICO、ICNS 与 1024 前景 PNG。

---

## 开发

```bash
# 语法 + 版本号 + 源码不变量（87 项）
npm run check

# 27 套回归测试（约 4 秒）
npm test

# 只跑某几套
node tools/run-tests.js session

# 只读诊断：两个账号之间到底差在哪
node --experimental-sqlite tools/diagnose-account-diff.js
node --experimental-sqlite tools/diagnose-conflicts.js
node --experimental-sqlite tools/diagnose-sets.js
```

诊断脚本默认按平台约定找数据目录（Windows `%APPDATA%\keepWork`），
可用 `--data` / `--wb` / `--db` / `--uid-a` / `--uid-b` 覆盖，详见 `tools/lib/local.js`。

### 提交前

`pre-commit` 钩子会跑 `node --check` + `verify-sources` + 两套核心回归，失败即阻止提交。
钩子配置存在 `.git/config`，**克隆后需执行一次**：

```bash
git config core.hooksPath tools/hooks
```

### 提交规范

沿用约定式提交，正文写「为什么」而不是「改了什么」：

```
feat(credit): 额度面板支持按账号分组
fix(session-sync): rebind 期不再误判校验失败
docs: 新增源码维护与版本管理
```

一次提交只做一件事；跨 `daemon.js` + `lib.js` + `inject.js` 的联动修复可以合并为一个提交，
但要在正文列出三处。详见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。

---

## 版本号规则

**每次改动都要升版本号**，且只改一处：

```bash
node tools/bump-version.js <new-version>   # 同步 daemon.js / package.json / README / CHANGELOG
node tools/check-version.js                # 校验四处一致
```

- 加功能 → 次版本 +1（`x.Y.z` → `x.(Y+1).0`）
- 只修缺陷 → 修订号 +1（`x.y.Z` → `x.y.(Z+1)`）
- 破坏兼容 → 主版本 +1

`DAEMON_VERSION`（`scripts/daemon.js`）是唯一真源：六个平台的构建脚本都从它 grep 版本号，
所以升级必须走 `bump-version.js`。手改别处会出现「关于页显示 A、安装包显示 B」的错位。

---

## 构建

```bash
# 原生启动器（Go ≥ 1.24）：产物进 output/，再复制到仓库根目录才能直接双击运行
pwsh -File scripts/build-windows-native.ps1 `
  -OutputPath output/keepWork.exe `
  -GoPath "$env:USERPROFILE\.keepwork-toolchains\go1.27.5\bin\go.exe"
# 构建脚本会自动把产物同步到仓库根目录；启动器按自身位置推导安装目录，只能在根目录运行

# 安装包
scripts/build-win-zip.sh          # Windows 便携 ZIP
scripts/build-win-installer.ps1   # Windows 安装包（需 Inno Setup 6）
scripts/build-mac-dmg.sh          # macOS DMG
scripts/build-linux-deb.sh        # Linux deb
```

启动器与打包中间产物统一落在 `output/`（已忽略）；发行包产物落在 `release/`（已忽略）。
版本号自动取自 `DAEMON_VERSION`。macOS 构建在无 GUI 的机器上会回退到
`scripts/assets/dmg-layout/` 里的预置窗口布局。

---

## 从 WorkDaddy 迁移

本仓库是 WorkDaddy 的重命名版本，代码逻辑与 WorkDaddy 1.4.2 一致，只换了品牌与发行标识。
从旧版本升级时需要注意：

| 变化 | 旧 | 新 |
|------|----|----|
| 应用数据目录 | `%APPDATA%\WorkDaddy` | `%APPDATA%\keepWork` |
| macOS 数据目录 | `~/Library/Application Support/WorkDaddy` | `~/Library/Application Support/keepWork` |
| 原生启动器 | `WorkDaddyLauncher.exe` | `keepWork.exe` |
| macOS 包名 | `WorkDaddy.app` | `keepWork.app` |

**数据会自动导入**：keepWork 首次启动时把旧目录里还没有的内容复制过来。
只复制、不移动，旧版仍可继续用；完成后写 `.brand-migration.json` 标记，之后不再重复。

| 会导入 | 不导入 |
|--------|--------|
| 账号备份、`meta.json`、自动化、额度账本、主题、会话删除/同步备份 | `client-tmp`、`update`、`telemetry`、日志、运行锁、提权许可 |

会话备份动辄几百 MB、上千个小文件（实测 6149 个 / 408 MB 要 18 秒），同步搬会把启动
拖过启动器等 daemon 的 30 秒上限。所以分两段：账号与配置在启动时同步就位，
两个备份目录由 daemon 起来后**后台补齐**，全部完成才落标记。

想先看会导入什么，可以试运行（不写盘）：

```bash
node tools/migrate-brand-data.js --dry-run --force
```

两条前提：

1. **旧版 daemon 必须已退出**。启动器会先检测旧版进程并弹窗询问：
   列出 PID 与进程名，选「是」就逐个结束再继续启动，选「否」直接退出。
   如果绕过了这一步（例如直接跑 `win-launcher.js`），导入会整轮跳过、下次启动重试，
   日志里会写 `[migration] 旧版数据目录 ... 仍在使用`。
2. 只对平台默认数据目录生效。显式设置了 `WBSWITCH_DATA_DIR` 的用户意图不明，不自动导入。

目标目录里已存在的文件一律不覆盖，所以先启动过 keepWork 也没关系——缺的补上，多的不动。
宿主侧数据（`%USERPROFILE%\.workbuddy`）不受影响。

---

## 已知约束

- 内置 Node 运行时（84 MB）与原生启动器不入库：运行时从发行包补齐，启动器用
  `scripts/build-windows-native.ps1` 编译到 `output/`（需要 Go ≥ 1.24）
- 官方更新会整包覆盖 `scripts/`，覆盖后跑 `node tools/verify-sources.js` 就知道丢了哪几处修复
- 自动更新已停用（`UPDATE_SOURCES` 为空），升级靠手动替换；需要托管更新时把源写回该数组
- 公开任务发现与收藏已移除，自动化任务只能手动导入 JSON
- `inject.js` 是压缩过的单行代码，编辑时注意别让格式化工具重排

---

## 文档

工程记录按问题分篇，读完这三份基本能上手：

| 文档 | 内容 |
|------|------|
| [`docs/源码维护与版本管理-20261205.md`](docs/源码维护与版本管理-20261205.md) | **先读这份**：纳管边界、改动流程、官方更新后的恢复策略 |
| [`docs/会话栏目重做与冲突修复-20261207.md`](docs/会话栏目重做与冲突修复-20261207.md) | 面板与会话同步的整体设计 |
| [`docs/任务标记与分组差异同步-20261208.md`](docs/任务标记与分组差异同步-20261208.md) | 「两边看起来不一样」的排查方法 |

完整索引见 [`docs/README.md`](docs/README.md)。给 AI 协作者的项目速览见 [`AGENTS.md`](AGENTS.md)。

---

## 许可与致谢

- 本项目以 **AGPL-3.0** 发布，见 [`LICENSE`](LICENSE)。
- 上游项目：[babygoton/WorkDaddy](https://github.com/babygoton/WorkDaddy)（本项目的前身）。
  本仓库在其基础上做了大量会话同步、额度与面板修复；二次分发请保留上游署名与 AGPL 条款。
- 面板内嵌的第三方组件（React、react-hot-toast、DOMPurify 等）许可见各自文件头。

> 本项目与 WorkBuddy 官方无关，属第三方增强工具。使用前请自行确认是否符合你所用服务的条款。
