# keepWork

[![version](https://img.shields.io/badge/version-2.4.10-blue)](CHANGELOG.md)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A522.5-informational)](package.json)
[![platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)](#环境要求)
[![CI](https://github.com/YangFanNH/keepWork/actions/workflows/ci.yml/badge.svg)](https://github.com/YangFanNH/keepWork/actions/workflows/ci.yml)

WorkBuddy 桌面端的第三方增强面板：**多账号、会话同步、额度看板、模型/主题/自动化**。
它不替换宿主文件——启动 WorkBuddy 时打开本机回环 CDP 端口，把面板注入渲染进程，
所有能力都收在面板的八个页签里。容器外的宿主代码一行不动，卸载即完全还原。

当前版本 **2.4.10**（宿主 WorkBuddy 5.13.0 实测，5.12.x 同样支持）。

---

## 能力总览

| 页签 | 能做什么 |
|------|---------|
| **账号** | 多账号并存与一键切换（切换前检查会话是否都在空闲）；每账号独立额度卡片、积分「领取/消耗」双曲线与每日趋势；当天签到状态、兑换订单、企业配额；账号备注、主账号标记、导入导出、无感登录与「假退出」（只退回登录页，token 不过期，可随时切回） |
| **会话** | 同一会话在账号间双向同步内容/标题/分组/归档/未读/删除状态；三种视图（按空间 / 按时间 / 按账号）、搜索、账号色点、冲突置顶；批量操作与定时自动同步；真分叉逐条对比处理；删除可 30 天内从面板恢复 |
| **模型** | 当前/备选模型清单编辑、启用停用、批量管理；从第三方配置导入；模型配置备份与还原；单模型限流 |
| **主题** | 接管宿主主题外观；自定义壁纸与文件夹随机轮换（间隔可调、立即换一张）；视频壁纸；背景毛玻璃、蒙版透明度、文字阴影 |
| **增强** | 免打扰放行（工作区外读写 / 常用命令 / 批量删除 / 系统工具 / 弹窗自动允许，逐项开关且自动批准记审计日志）；会话工具（异常中断自动续跑、暂存提示词、用量汇总、分支到新会话、快捷短语的加密导入导出与批量操作）；「用弹窗提问」式决策 |
| **自动化** | 定时任务（不定时 / 按间隔 / 每天 / 每周 / 每月 / 指定一次）的编辑、试运行、批量操作、运行日志与事件；任务包预览/导入导出、安全审查、停止运行；接口协议 V3；「循环账号静默签到」也在这里（每小时与打开面板时检查，用各账号 token 签到，不切换当前账号） |
| **电脑** | 电脑休眠策略三档：允许休眠（系统默认）/ 持续禁止休眠（保持唤醒）/ 所有会话结束才允许休眠；禁止休眠时可选让显示器单独黑屏省电 |
| **关于** | 版本号与构建号、语言切换、软件渲染兼容开关、客户端临时文件占用统计与定时清理、更新检查（自动更新已停用，见「已知约束」） |

面板本身：可拖拽 / 拉伸 / 最大化并记住尺寸，悬浮球任意放置，事件不外泄到宿主（不会点穿）；
右侧对话栏**原生优先**——宿主自带导航栏出现时用原生的，不出现才用 keepWork 的消息索引补位，
进会话后还会静默把只加载了最后几条的历史按页补全。

**宿主版本对不上会明说**：面板的选择器与判定都是按 WorkBuddy 5.12.3 / 5.13.0 一版一版实测出来的，
宿主换了版本不会报错、只会「点不动 / 一直显示旧值」。所以标题左侧会常驻一枚角标——
**精确匹配才算已验证**，`5.13.0 → 5.13.1` 这种补丁版升级照样会亮出「宿主 5.13.1 未验证」
（措辞会说明「同属一个次版本、通常兼容，但没逐项实测」）；跨次版本措辞更重，主版本不同则标红。
点角标跳到「关于」页看完整说明。读不到版本时不打扰——没有依据的常驻警告等于没有警告。

---

## 工作原理

```
WorkBuddy 启动
   └─ keepWork 注入参数：--remote-debugging-port=<loopback> --remote-allow-origins=...
        └─ daemon.js 连接 CDP
             ├─ 读取宿主渲染进程的账号凭据、会话库
             ├─ 注入 inject.js（面板 UI）
             └─ 只监听 127.0.0.1，供面板调用 /api/*
```

- 只连本机回环端口，不经过任何中转服务器
- 账号凭据只在本机文件系统与内存中流转，凭据文件 ACL 收紧到仅当前用户
- 面板通过 `postMessage` + 本地 HTTP 与 daemon 通信；注入侧只挂 `window.__wbs*` 命名空间的对象，
  不改写宿主原生 API（不 patch `fetch` / `XMLHttpRequest` / DOM 原型）

---

## 环境要求

| 项 | 要求 |
|----|------|
| 操作系统 | Windows 10/11 x64、macOS 11+、Linux（x64） |
| 宿主 | WorkBuddy 5.12.x 起（本仓库以 5.12.3 为基线，5.13.0 的版本化进程与凭据布局已适配） |
| Node.js | ≥ 22.5（`node:sqlite` 需要） |
| 权限 | Windows 下需要能写 `%APPDATA%\keepWork`；提权场景由启动器处理 |

---

## 安装

### 方式一：发行包（推荐）

从 [Releases](https://github.com/YangFanNH/keepWork/releases) 下载对应平台的安装包，按向导安装。
装完 keepWork 会随 WorkBuddy 启动。

卸载用仓库根目录的 `uninstall-keepwork.cmd`：停掉 daemon 与 watchdog、删除快捷方式和
「程序与功能」条目，只动 keepWork 自己的文件，不会碰维护仓库与数据。
加 `-RemoveData` 连 `%APPDATA%\keepWork` 一起删。

### 方式二：源码（开发 / 二次开发）

本仓库只纳管**人写的源码**，内置 Node 运行时与原生启动器不入库，需从发行包补齐：

```bash
git clone https://github.com/YangFanNH/keepWork.git keepWork
cd keepWork

# 内置 Node 运行时与 node_modules 不入库，从发行包复制
cp -r "/path/to/keepWork/scripts/runtime"      scripts/runtime
cp -r "/path/to/keepWork/scripts/node_modules" scripts/node_modules

# 原生启动器自己编译（Go ≥ 1.24），产物进 output/ 后自动同步到根目录
pwsh -File scripts/build-windows-native.ps1 -OutputPath output/keepWork.exe

# 校验源码完整性（92 项不变量）
node tools/verify-sources.js
```

编译完双击**仓库根目录**的 `keepWork.exe`。`output/` 里那份只是构建产物副本：
启动器按自身所在目录推导安装目录，放在子目录里会找不到 `scripts/`，会明确提示位置不对再退出。

然后按 `docs/源码维护与版本管理-20261205.md`「八、新机器恢复」配一次钩子与安装目录。

### 首次运行：目标配置与提权环境

启动器按 `%APPDATA%\keepWork\workbuddy-target.json` 找宿主，这个文件由安装程序写入。
手工部署时至少要补这一份（内容为宿主可执行文件路径与 profile），否则启动器以退出码 4 结束。

系统**关闭了 UAC**（或整机以管理员运行）时，桌面 Explorer 本身是提权的，启动器无法把自己
降回普通用户，会进入「管理员会话兼容运行」流程。这是预期行为：提权运行的注入进程会带着
管理员权限操作宿主，属于已知风险。

- **首次运行**：启动器弹出与安装器相同口径的原生风险确认框（默认按钮为「否」）。点「是」
  会自动把当前目录记入许可并继续启动；点「否」退出。便携包不需要安装程序也能自助完成。
- **多目录许可**：许可按目录列表保存（同一用户下仓库目录、便携目录各自确认一次即可，来回
  切换不用重复操作）；旧版单条记录会自动迁移。
- **跨目录切换**：检测到同一 profile 的后台服务正由另一个 keepWork 目录运行时，启动器会先
  弹确认框；同意后自动调用 `--stop-lifecycle` 精确停止旧后台服务（等待退出）再继续启动，
  不再要求你先回原目录手动退出。
- **恢复普通权限桌面**后会自动按普通权限启动，不再询问。

仍提供命令行记录许可（脚本 / 无人值守场景）：

```powershell
.\keepWork.exe --accept-elevated-session --profile workbuddy-cn --app-dir (Get-Location).Path
.\keepWork.exe --check-elevated-session  --profile workbuddy-cn --app-dir (Get-Location).Path
```

许可写到 `%APPDATA%\keepWork\windows-elevated-consent.json`（version 2 目录列表，兼容读取
旧版单条记录），绑定当前用户 SID、profile 与目录；换用户需要重新确认。

---

## 开发

```bash
npm run check      # 语法 + 版本号 + 96 项源码不变量 + 打包完整性
npm test           # 30 套回归（秒级）
npm run ci         # 上面两个都跑

node tools/run-tests.js session          # 只跑文件名含 session 的几套
```

### 只读诊断（不改数据）

```bash
node --experimental-sqlite tools/diagnose-account-diff.js   # 两账号差异
node --experimental-sqlite tools/diagnose-conflicts.js      # 冲突血缘两侧
node --experimental-sqlite tools/diagnose-sets.js           # 会话集合
node tools/verify-sources.js --json                         # 机器可读的不变量结果
node tools/probe-host-hooks.js                              # 宿主 DOM 钩子探针（只读）
```

`probe-host-hooks.js` 是宿主升级后的第一件事：它只 query 不点击，把 keepWork 依赖的
右侧栏、操作栏、会话壳、消息列表、会话行逐个点一遍，缺了哪个直接告诉你对应功能会失效。

诊断脚本默认按平台约定找数据目录（Windows `%APPDATA%\keepWork`），
可用 `--data` / `--wb` / `--db` / `--uid-a` / `--uid-b` 覆盖，详见 `tools/lib/local.js`。

`tools/verify-*.js` 是另一类：需要真实宿主的 CDP 实测（拖拽、点击隔离、消息导航、会话行跳转），
手工跑，不在 `npm test` 里。

### 提交前

`pre-commit` 钩子会跑 `node --check` + `verify-sources` + 两套核心回归，失败即阻止提交。
钩子配置存在 `.git/config`，**克隆后需执行一次**：

```bash
git config core.hooksPath tools/hooks
```

### 提交规范

约定式提交，正文写「为什么」而不是「改了什么」：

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
# 原生启动器（Go ≥ 1.24）：产物进 output/，构建脚本会自动同步到仓库根目录
pwsh -File scripts/build-windows-native.ps1 `
  -OutputPath output/keepWork.exe `
  -GoPath "$env:USERPROFILE\.keepwork-toolchains\go1.27.5\bin\go.exe"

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

## 目录结构

```
scripts/                 本体源码（入库）
  daemon.js              后台守护：CDP 连接、同步、额度、HTTP API
  inject.js              面板 UI（注入宿主渲染进程，1.6 MB 单行，别格式化）
  lib.js                 账号 / 凭据 / lineage 基础库
  session-*.js           会话同步、分组、生命周期、分叉、备份
  credit-*.js            额度、积分、用量账本
  codebuddy-session-store.js / session-db.js  会话库读写
  builtin/               内置自动化与壁纸
  assets/                图标源（.ico / .icns 入库，构建时嵌进 exe）
  win/                   Inno Setup 打包配置
  windows-native/        Go 原生 helper
tools/                   校验、回归、只读诊断、版本工具
docs/                    缺陷复盘与维护规范（中文工程记录）
.github/                 CI 与 issue / PR 模板
output/                  本机编译产物（不入库）
```

未入库：`scripts/runtime/`（内置 Node）、`scripts/node_modules/`、`output/`、`keepWork.exe`、
`*.dat`、`release/`，规则见 `.gitignore`。

---

## 数据在哪

- 应用数据：`%APPDATA%\keepWork`（`meta.json`、日志、额度账本、主题、删除/同步备份、分叉登记簿）
- 宿主数据：`%USERPROFILE%\.workbuddy`（`workbuddy.db`、`projects/`）——keepWork 只读改写这里

### 从旧版本升级

早期版本用过另一套品牌与数据目录，升级后首次启动会自动导入旧目录，只复制、不覆盖：

| 变化 | 旧 | 新 |
|------|----|----|
| 应用数据目录 | `%APPDATA%\WorkDaddy` | `%APPDATA%\keepWork` |
| macOS 数据目录 | `~/Library/Application Support/WorkDaddy` | `~/Library/Application Support/keepWork` |
| 原生启动器 | `WorkDaddyLauncher.exe` | `keepWork.exe` |
| macOS 包名 | `WorkDaddy.app` | `keepWork.app` |

数据自动导入：首次启动把旧目录里还没有的内容复制过来，只复制不移动，旧版仍可继续用；
完成后写 `.brand-migration.json`，之后不再重复。会话备份动辄几百 MB / 上千小文件
（实测 6149 个 / 408 MB 要 18 秒），所以账号与配置在启动时同步就位，两个备份目录由 daemon
起来后**后台补齐**，全部完成才落标记。

两条前提：旧版 daemon 必须已退出（启动器会先枚举旧版进程并询问是否关闭）；
只对平台默认数据目录生效，显式设置了 `WBSWITCH_DATA_DIR` 的用户不自动导入。
想先看会导入什么，可以试运行（不写盘）：

```bash
node tools/migrate-brand-data.js --dry-run --force
```

---

## 隐私与安全

- **零遥测**：没有错误上报、没有安装统计、没有「匿名使用数据」；诊断日志只落本地磁盘
- **日志脱敏**：`wbSeedToken` / `accessToken` / COS 签名不落盘，日志轮转并按来源分流
- **凭据**：只在本机文件系统与内存流转，文件 ACL 收紧到仅当前用户
- **出网的只有三类**：宿主自己的账号/额度请求、你自己发起的模型调用、以及两处**需要你点击**的
  系统浏览器跳转（账号无感登录授权页、官方成长中心）。除此之外面板里没有外链
- **免打扰放行**是显式开关：打开后会自动替宿主点掉「写文件 / 执行命令 / 删文件」类确认弹窗，
  属于扩大授权面的功能，默认关闭，用之前请看清楚每一项
- **唯一监听面**：`127.0.0.1`，同机其它进程可访问，视为已知前提

漏洞请走私密渠道，见 [`SECURITY.md`](SECURITY.md)。

---

## 已知约束

- 内置 Node 运行时（84 MB）与原生启动器不入库：运行时从发行包补齐，启动器用
  `scripts/build-windows-native.ps1` 编译（需要 Go ≥ 1.24）
- 官方更新会整包覆盖 `scripts/`，覆盖后跑 `node tools/verify-sources.js` 就知道丢了哪几处修复
- 宿主升到未实测的版本（含 `5.13.1` 这种补丁版）时，右侧栏检测、会话跳转、消息导航、
  「仍在生成」判定可能静默失效；面板标题会亮出角标，但真的修好只能跟版本重新实测
  （清单在 `scripts/host-compat.js` 的 `TESTED`，加一行即视为已验证）
- 自动更新已停用（`UPDATE_SOURCES` 为空），升级靠手动替换；要托管更新时把源写回该数组
- 公开任务发现与收藏已移除，自动化任务只能手动导入 JSON
- `inject.js` 是压缩过的单行代码，编辑时别让格式化工具重排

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

- 本项目以 **MIT** 发布，见 [`LICENSE`](LICENSE)。
- 面板内嵌的第三方组件（React、react-hot-toast、DOMPurify 等）许可见各自文件头。

> 本项目与 WorkBuddy 官方无关，属第三方增强工具。使用前请自行确认是否符合你所用服务的条款。
