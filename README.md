<p align="center">
  <img src="site/assets/logo.svg" alt="keepWork" width="88" height="88" />
</p>

<h1 align="center">keepWork</h1>

<p align="center">
  <b>WorkBuddy 桌面端第三方增强面板</b><br />
  多账号一键切换 · 会话跨账号双向同步 · 额度看板
</p>

<p align="center">
  <a href="https://github.com/YangFanNH/keepWork/releases/latest"><img alt="版本" src="https://img.shields.io/badge/version-2.9.2-2ea043"></a>
  <img alt="许可" src="https://img.shields.io/badge/license-MIT-4c8bf5">
  <img alt="平台" src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux-lightgrey">
  <img alt="宿主" src="https://img.shields.io/badge/WorkBuddy-5.12%2B-8b6cf5">
  <a href="https://github.com/YangFanNH/keepWork/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/YangFanNH/keepWork/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://yangfannh.github.io/keepWork/"><img alt="官网" src="https://img.shields.io/badge/%E5%AE%98%E7%BD%91-yangfannh.github.io%2FkeepWork-1e3fa8"></a>
</p>

<p align="center">
  <a href="https://github.com/YangFanNH/keepWork/releases/latest"><b>下载</b></a> ·
  <a href="https://yangfannh.github.io/keepWork/">宣传页</a> ·
  <a href="CHANGELOG.md">更新日志</a> ·
  <a href="https://github.com/YangFanNH/keepWork/issues">问题反馈</a>
</p>

<p align="center">
  <b>简体中文</b> · <a href="README.en.md">English</a>
</p>

> **使用边界**　本项目是第三方工具，与 WorkBuddy 及其权利人**无隶属、授权或背书关系**。
> 它**不绕过官方计费**：每个账号用自己的凭据，与手动操作是同一件事。
> 多账号是否符合你所使用服务的条款，需要你自行确认。
> keepWork 只读写本机数据，不经过任何中转服务器。详见[免责声明](#免责声明)。

<img src="site/assets/shots/panel-accounts.webp" alt="keepWork 面板：多个账号并列，各自显示额度与签到状态" width="100%" />

---

## 这是什么

WorkBuddy 官方同一时间只能登录一个账号。想用第二个号，就得登出、扫码、再等它把会话重新拉一遍；
两个账号的会话各是各的，换个号就找不到了。

keepWork 补上这一块 —— 一个注入在宿主渲染进程里的面板，**不改官方安装包一行代码**：

| 你原本要做的 | 现在 |
|---|---|
| 换账号要登出、扫码、等重载 | 一键切换，token 不过期，随时切回 |
| 两个账号的会话各是各的 | 跨账号双向同步，分组 / 归档 / 未读 / 删除一起走 |
| 想知道今天用掉多少，逐个账号翻 | 每账号一张额度卡片，积分双曲线与每日趋势 |
| 生成中断了只能自己重发 | 异常中断自动续跑 |
| 宿主升级后点不动，不知道为什么 | 标题旁常驻版本角标，对不上直接说 |

**它不做什么**：不提供「多开」（同时开两个窗口）。WorkBuddy 是单实例的，
同一次安装只能跑一个窗口；并行两份需要各自独立的数据目录，属于另一类做法，keepWork 不做这件事。
它解决的是**切换成本**，不是并行。

---

## 功能

### 账号

- **一键切换** —— 多账号并存，切换前检查会话是否都在空闲，避免打断正在生成的回答
- **独立额度卡片** —— 每账号自己的配额、当天签到、兑换订单、企业配额，互不干扰
- **积分双曲线** —— 「领取 / 消耗」两条曲线与每日趋势
- **假退出** —— 只退回登录页，token 不失效，可随时切回
- **账号管理** —— 备注、主账号标记、导入导出、无感登录

### 会话

- **双向同步** —— 内容、标题、分组、归档、未读、删除状态一起同步
- **三种视图** —— 按空间 / 按时间 / 按账号，带搜索、账号色点与冲突置顶
- **真分叉处理** —— 逐条对比后选择保留其一 / 融合 / 都保留，**不静默覆盖任何一边**
- **删除可恢复** —— 30 天内从面板恢复
- **批量与定时** —— 批量操作、定时自动同步

### 增强

- **异常中断续跑** —— 检测到会话异常中断，自动让它继续
- **暂存提示词** —— 暂存想法择机发送，发送后自动删除
- **用量汇总** —— 会话底部显示 Token、积分与模型
- **快捷短语** —— 加密导入导出与批量操作

### 关于

- **兼容角标** —— 宿主版本对不上就亮出来，不假装一切正常
- **临时文件清理** —— 客户端占用统计与定时清理
- **语言与渲染** —— 中英切换、软件渲染兼容开关

面板本身可拖拽、拉伸、最大化并记住尺寸；悬浮球任意放置；事件不外泄到宿主，不会点穿。
右侧对话栏**原生优先**：宿主自带导航栏出现时用原生的，不出现才由 keepWork 补位。

---

## 界面预览

<table>
  <tr>
    <td width="50%">
      <img src="site/assets/shots/panel-sessions.webp" alt="会话页：按账号分组，同一会话在两个账号下各有一行">
      <sub><b>会话</b>　按账号分组，同一个会话两边都在</sub>
    </td>
    <td width="50%">
      <img src="site/assets/shots/panel-enhance.webp" alt="增强页：四个独立开关">
      <sub><b>增强</b>　续跑、暂存、用量、短语，各自独立可关</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="site/assets/shots/panel-about.webp" alt="关于页：版本号、语言切换与临时文件清理">
      <sub><b>关于</b>　版本与兼容写明白</sub>
    </td>
    <td width="50%">
      <img src="site/assets/shots/panel-accounts.webp" alt="账号页：多个账号并列，各自显示有效期与剩余额度">
      <sub><b>账号</b>　额度各算各的，不混在一起</sub>
    </td>
  </tr>
</table>

> 截图为真实运行界面；账号昵称、手机号、会话标题与工作目录均已替换为示例值。

---

## 快速开始

### 方式一：发行包（推荐）

1. 到 [Releases](https://github.com/YangFanNH/keepWork/releases/latest) 下载对应平台安装包
   （Windows：`Setup.exe` 安装版 或 `Portable.zip` 便携版，**不要串包**；Linux：`.deb`）
2. 按向导安装，装完 keepWork 会随 WorkBuddy 一起启动
3. 托盘/悬浮球打开面板即可使用（Windows 托盘菜单可打开面板、打开 WorkBuddy、打开数据目录或退出 keepWork）

卸载用仓库根目录的 `uninstall-keepwork.cmd`：停掉 daemon 与 watchdog、删除快捷方式与
「程序与功能」条目，只动 keepWork 自己的文件，不碰维护仓库与数据。加 `-RemoveData` 连
`%APPDATA%\keepWork` 一起删。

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

# 校验源码完整性（137 项不变量）
node tools/verify-sources.js
```

编译完双击**仓库根目录**的 `keepWork.exe`。`output/` 里那份只是构建产物副本：
启动器按自身所在目录推导安装目录，放在子目录里会找不到 `scripts/`，会明确提示位置不对再退出。

然后按 `docs/源码维护与版本管理-20261205.md`「八、新机器恢复」配一次钩子与安装目录。

> 首次运行需要 `%APPDATA%\keepWork\workbuddy-target.json`（安装程序会写）。
> 提权环境、管理员模式、免 UAC 启动等细节见
> [首次运行与提权](docs/首次运行与提权-20261219.md)。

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
- 面板通过 `postMessage` + 本地 HTTP 与 daemon 通信；注入侧只挂 `window.__wbs*` 命名空间的对象，
  **不改写宿主原生 API**（不 patch `fetch` / `XMLHttpRequest` / DOM 原型）
- 宿主文件一行未改、不需要重签名，官方更新照常覆盖，装完继续用

---

## 环境要求

| 项 | 要求 |
|----|------|
| 操作系统 | Windows 10/11 x64、Linux（x64）。macOS 构建脚本存在但**暂无发行产物**，需自行编译 |
| 宿主 | WorkBuddy 5.12.x 起，跟随官方最新版适配 |
| Node.js | ≥ 22.5（`node:sqlite` 需要），仅源码部署需要 |
| 权限 | Windows 下需能写 `%APPDATA%\keepWork`；提权场景由启动器处理 |

---

## 数据与隐私

- **零遥测** —— 没有错误上报、安装统计或「匿名使用数据」；诊断日志只落本地磁盘
- **日志脱敏** —— `wbSeedToken` / `accessToken` / COS 签名不落盘，日志轮转并按来源分流
- **凭据** —— 只在本机文件系统与内存流转，文件 ACL 收紧到仅当前用户
- **出网的只有三类** —— 宿主自己的账号 / 额度请求、你自己发起的模型调用、以及两处**需要你点击**的
  系统浏览器跳转（无感登录授权页、官方成长中心）。除此之外面板里没有外链
- **数据位置** —— 应用数据 `%APPDATA%\keepWork`；宿主数据 `%USERPROFILE%\.workbuddy`（只读改写）

漏洞请走私密渠道，见 [`SECURITY.md`](SECURITY.md)。

---

## 已知限制

- **宿主版本对不上会静默失效** —— 面板的选择器是跟着宿主一版一版实测出来的。宿主换版本不会报错，
  只会「点不动 / 一直显示旧值」。面板会亮出角标，但真修好只能跟版本重新实测
- **macOS 无发行产物** —— 构建脚本在（`scripts/build-mac-dmg.sh`），但需要本地已存在的 `.app` 壳，
  仓库里没有，因此 CI 也构建不了
- **自动更新已停用** —— `UPDATE_SOURCES` 为空，升级靠手动替换
- **唯一监听面是 `127.0.0.1`** —— 同机其它进程可访问，视为已知前提
- **与 WorkBuddy 原生重复的功能已移除** —— 分支按钮、免打扰、模型 / 主题 / 自动化页签、头像替换等，
  这些去原生设置里用

---

## 开发

```bash
npm run check      # 语法 + 版本号 + 137 项源码不变量 + 打包完整性
npm test           # 35 套回归（秒级）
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

`probe-host-hooks.js` 是宿主升级后的第一件事：只 query 不点击，把 keepWork 依赖的右侧栏、操作栏、
会话壳、消息列表、会话行逐个点一遍，缺了哪个直接告诉你对应功能会失效。

诊断脚本默认按平台约定找数据目录，可用 `--data` / `--wb` / `--db` / `--uid-a` / `--uid-b` 覆盖，
详见 `tools/lib/local.js`。`tools/verify-*.js` 是另一类：需要真实宿主的 CDP 实测，手工跑，不在 `npm test` 里。

### 提交前

`pre-commit` 钩子会跑 `node --check` + `verify-sources` + 两套核心回归，失败即阻止提交。
钩子配置存在 `.git/config`，**克隆后需执行一次**：

```bash
git config core.hooksPath tools/hooks
```

### 提交与版本

约定式提交，正文写「为什么」而不是「改了什么」（`feat(credit): …` / `fix(session-sync): …` / `docs: …`），
一次提交只做一件事，详见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。

**每次改动都要升版本号**，且只跑一条命令：

```bash
node tools/bump-version.js <new-version>   # 同步 daemon.js / package.json / README / CHANGELOG
node tools/check-version.js                # 校验四处一致
```

`DAEMON_VERSION`（`scripts/daemon.js`）是唯一真源：所有构建脚本都从它 grep 版本号，
手改别处会出现「关于页显示 A、安装包显示 B」的错位。

### 构建

```bash
# 原生启动器（Go ≥ 1.24）：产物进 output/，构建脚本会自动同步到仓库根目录
pwsh -File scripts/build-windows-native.ps1 `
  -OutputPath output/keepWork.exe `
  -GoPath "$env:USERPROFILE\.keepwork-toolchains\go1.27.5\bin\go.exe"

scripts/build-win-zip.sh          # Windows 便携 ZIP
scripts/build-win-installer.ps1   # Windows 安装包（需 Inno Setup 6）
scripts/build-linux-deb.sh        # Linux deb
scripts/build-mac-dmg.sh          # macOS DMG（需本地 .app 壳）
```

中间产物落 `output/`、发行包落 `release/`，两者都已忽略。

### 目录结构

```
scripts/                 本体源码（入库）
  daemon.js              后台守护：CDP 连接、同步、额度、HTTP API
  inject.js              面板 UI（注入宿主渲染进程，1.6 MB 单行，别格式化）
  session-*.js           会话同步、分组、生命周期、分叉、备份
  credit-*.js            额度、积分、用量账本
  builtin/               内置自动化与壁纸
  windows-native/        Go 原生 helper
tools/                   校验、回归、只读诊断、版本工具
docs/                    缺陷复盘与维护规范（中文工程记录）
site/                    宣传页（纯静态，GitHub Pages 发布目录）
```

未入库：`scripts/runtime/`（内置 Node）、`scripts/node_modules/`、`output/`、`keepWork.exe`、
`*.dat`、`release/`，规则见 `.gitignore`。

---

## 文档

| 文档 | 内容 |
|---|---|
| [`docs/源码维护与版本管理-20261205.md`](docs/源码维护与版本管理-20261205.md) | **先读这份**：纳管边界、改动流程、官方更新后的恢复策略 |
| [`docs/首次运行与提权-20261219.md`](docs/首次运行与提权-20261219.md) | 首次运行配置、UAC 关闭环境、管理员模式、免 UAC 启动 |
| [`docs/会话栏目重做与冲突修复-20261207.md`](docs/会话栏目重做与冲突修复-20261207.md) | 面板与会话同步的整体设计 |
| [`docs/任务标记与分组差异同步-20261208.md`](docs/任务标记与分组差异同步-20261208.md) | 「两边看起来不一样」的排查方法 |
| [`AGENTS.md`](AGENTS.md) | 给 AI 协作者的项目速览与硬约束 |

完整索引见 [`docs/README.md`](docs/README.md)。

---

## 免责声明

- 本项目与 WorkBuddy 官方**无关**，属第三方增强工具。WorkBuddy 及相关标识归其各自所有者。
- 使用前请自行确认多账号管理是否符合你所使用服务的条款。本项目**不绕过计费**，
  也不提供任何额度获取手段。
- 软件按「现状」提供，不附带任何担保。因使用本工具造成的账号、数据或其它损失，作者不承担责任。
- 面板通过本机回环调试端口注入，同机其它进程理论上可访问该端口，请自行评估环境风险。

## 许可

以 **MIT** 许可发布，见 [`LICENSE`](LICENSE)。
面板内嵌的第三方组件（React、react-hot-toast、DOMPurify 等）许可见各自文件头。
