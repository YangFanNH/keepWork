# keepWork 维护仓库

本仓库同时是 **keepWork**（第三方 WorkBuddy 增强工具）的**安装目录**与**维护仓库**。
keepWork 本体已于 2026-12-05 从 `D:\Program Files (x86)\keepWork`
整体迁移到本目录，本目录即安装器的 `AppDir`。

## 目录结构

```
scripts/               keepWork 本体：Node 代码 + 内置 Node runtime（不入 git）
keepWorkLauncher.exe  原生启动器 / 原生 helper（不入 git）
uninstall-keepwork.cmd  可迁移的卸载入口（入库）
uninstall-repo.ps1       卸载实现，只删本体、不碰仓库文件（入库）
docs/                  审查报告与维护文档
patches/               需手工应用的补丁（keepWork 更新会覆盖）
tools/                 维护脚本（回归测试 / 去重 / 告警分析）
```

`scripts/`、`keepWorkLauncher.exe`、`*.dat`、`*.ico` 已在 `.gitignore` 中排除，
避免 94 MB 程序文件进入版本库。

## 关键背景

- keepWork v1.2.23，宿主 WorkBuddy 5.12.3
- 安装目录：`E:\work\keepWork`（2026-12-05 由 `D:\Program Files (x86)\keepWork` 迁入）
- 数据目录：`C:\Users\<user>\AppData\Roaming\keepWork`
- 官方更新源当前不可用（GitHub API 403 / Gitee 404），补丁需手工维护

## 已应用补丁

| 补丁 | 作用 | 状态 |
|------|------|------|
| `patches/lib.js-wd-compat-versioned-layout.patch` | 修复 WorkBuddy 5.12+ 版本化布局导致的取钥失败 | 已应用 |
| `patches/daemon.js-log-redaction.patch` | 8 处日志点接入脱敏，修复 `wbSeedToken` 明文落盘 | 已应用 |
| `patches/lib.js-credential-acl.patch` | 凭据文件改用 icacls 收紧 ACL | 已应用 |
| `patches/race-condition-fix.patch` | 消除会话同步两类竞态失败 | 已应用 |
| `patches/realtime-credit.patch` | 额度实时计费（后端 force + 前端 20s 轮询） | 已应用 |
| `patches/lineage-exclusivity.patch` | 重复会话根因修复：lineage 成员互斥 + 自动自愈 | 已应用 |

**重新应用方法**（keepWork 更新/重装后）：

```bash
cd "E:/work/keepWork/scripts"
cp lib.js lib.js.bak-$(date +%Y%m%d)
cp daemon.js daemon.js.bak-$(date +%Y%m%d)
cp session-sync.js session-sync.js.bak-$(date +%Y%m%d)
cp inject.js inject.js.bak-$(date +%Y%m%d)
P="E:/work/keepWork/patches"
patch -p1 < "$P/lib.js-wd-compat-versioned-layout.patch"
patch -p1 < "$P/daemon.js-log-redaction.patch"
patch -p1 < "$P/lib.js-credential-acl.patch"
patch -p1 < "$P/race-condition-fix.patch"
patch -p1 --binary < "$P/realtime-credit.patch"   # inject.js 是 CRLF，必须加 --binary
patch -p1 < "$P/lineage-exclusivity.patch"
# 然后重启 daemon（watchdog 会自动拉起）
```

> `race-condition-fix.patch`、`daemon.js-log-redaction.patch`、
> `lineage-exclusivity.patch` 都动 `daemon.js`；`lineage-exclusivity.patch`
> 与前两个 lib.js 补丁都动 `lib.js`。按上述顺序打，patch 会自动跳过已应用的 hunk。
> 备份文件：`lib.js.bak-20261205`、`lib.js.bak2-20261205`、
> `daemon.js.bak-20261205`、`session-sync.js.bak-20261205`、`inject.js.bak-20261205`。

## 工具

| 工具 | 用途 |
|------|------|
| `tools/test-lineage-exclusivity.js` | lineage 互斥不变式回归测试（21 项） |
| `tools/migrate-superseded-members.js` | 为历史数据补 superseded 标记 |
| `tools/analyze-duplicates.js` | 扫描同一 lineage+uid 下的重复物理会话 |
| `tools/dedupe-sessions.js` | 清理重复副本（软删除，默认 dry-run，`--apply` 执行） |

```bash
cd E:/work/keepWork
node tools/test-lineage-exclusivity.js                      # 回归测试
node --experimental-sqlite tools/analyze-duplicates.js        # 分析
node --experimental-sqlite tools/dedupe-sessions.js           # 预览
node --experimental-sqlite tools/dedupe-sessions.js --apply   # 执行
```

## 卸载

本目录同时是 git 工作树，**不要**直接运行 `scripts\uninstall-win.ps1`
（它会 `Remove-Item $AppDir -Recurse`，会把 docs/patches/tools/.git 一起删掉）。
请用仓库根的可迁移卸载入口：

```bash
E:\work\keepWork\uninstall-keepwork.cmd              # 保留数据目录
E:\work\keepWork\uninstall-keepwork.cmd -RemoveData  # 连 %APPDATA%\keepWork 一起删
```

它会：停止 watchdog/daemon → 清理自启项与桌面/开始菜单快捷方式 → 删除
"程序和功能" 注册项 → 只删除本体文件（`scripts\`、`*.exe`、`*.dat`、`*.ico`），
仓库文件原样保留。开始菜单的「卸载 keepWork」快捷方式也指向它。

## 迁移记录（2026-12-05）

`D:\Program Files (x86)\keepWork` → `E:\work\keepWork`。
搬迁过程中发现并处理了四处原始位置绑定，详见
`docs/迁移至E盘-20261205.md`：

| 绑定项 | 处理 |
|--------|------|
| 桌面 + 开始菜单 3 个 `.lnk` | 重指向 E 盘 |
| 2 个卸载注册表键（其中一个 `UninstallString` 指向不存在的 `unins000.exe`，迁移前就是坏的） | 删除并重建为指向 `uninstall-keepwork.cmd` |
| Inno 卸载器 `卸载 keepWork.exe` + `.dat`、`unins000.dat`（`.dat` 内固化了每个文件的绝对 D 盘路径） | 从 E 盘移除，改用可迁移卸载脚本 |
| `%APPDATA%\keepWork\windows-elevated-consent.json` 的 `appDir` | 改为 E 盘（否则 daemon 启动即 exit 5） |

## 审查结论

详见 `docs/` 下五份报告：

- `审查报告-20261205.md` — 整体缺陷审查
- `会话同步排查与安全加固-20261205.md` — 同步失败排查与安全加固
- `竞态修复报告-20261205.md` — 三处竞态修复细节
- `重复会话清理与实时计费-20261205.md` — 重复会话清理与额度实时化
- `重复会话根因修复-20261205.md` — lineage 成员互斥三层防护

**已修复**：取钥失败（P0）、日志 token 泄漏（P0）、凭据文件权限（P1）、
会话同步竞态失败（3 处）、重复会话（根因 + 清理）、额度实时计费。

**待修复**（按优先级）：

1. **P1** `daemon.js:5509` — session-sync-cache.json 膨胀至 35 MB 且无 TTL
2. **P2** 三处日志文件无轮转
3. **P2** 日志轮转循环上界与注释不一致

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
