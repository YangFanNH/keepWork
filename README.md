# keepWork 维护仓库

本仓库用于管理 **keepWork**（第三方 WorkBuddy 增强工具）的本地维护工作：
缺陷审查、补丁管理、修复记录。keepWork 本体安装在
`D:\Program Files (x86)\keepWork`，**不在本仓库内**。

## 目录结构

```
docs/      审查报告与维护文档
patches/   需手工应用的补丁（keepWork 更新会覆盖）
```

## 关键背景

- keepWork v1.2.23，宿主 WorkBuddy 5.12.3
- 数据目录：`C:\Users\<user>\AppData\Roaming\keepWork`
- 官方更新源当前不可用（GitHub API 403 / Gitee 404），补丁需手工维护

## 已应用补丁

| 补丁 | 作用 | 状态 |
|------|------|------|
| `patches/lib.js-wd-compat-versioned-layout.patch` | 修复 WorkBuddy 5.12+ 版本化布局导致的取钥失败 | 已应用 |
| `patches/daemon.js-log-redaction.patch` | 8 处日志点接入脱敏，修复 `wbSeedToken` 明文落盘 | 已应用 |
| `patches/lib.js-credential-acl.patch` | 凭据文件改用 icacls 收紧 ACL | 已应用 |

**重新应用方法**（keepWork 更新/重装后）：

```bash
cd "D:/Program Files (x86)/keepWork/scripts"
cp lib.js lib.js.bak-$(date +%Y%m%d) && cp daemon.js daemon.js.bak-$(date +%Y%m%d)
for p in lib.js-wd-compat-versioned-layout daemon.js-log-redaction lib.js-credential-acl; do
  patch -p0 < "E:/work/keepWork/patches/$p.patch"
done
# 然后重启 daemon（watchdog 会自动拉起）
```

> 三个补丁互相独立，可单独应用。备份文件：`lib.js.bak-20261205`、
> `lib.js.bak2-20261205`、`daemon.js.bak-20261205`（均在 scripts 目录）。

## 审查结论

详见 `docs/审查报告-20261205.md` 与 `docs/会话同步排查与安全加固-20261205.md`。

**已修复**：取钥失败（P0）、日志 token 泄漏（P0）、凭据文件权限（P1）。

**待修复**（按优先级）：

1. **P1** `daemon.js:5509` — session-sync-cache.json 膨胀至 35 MB 且无 TTL
2. **P2** 三处日志文件无轮转
3. **P2** 日志轮转循环上界与注释不一致
4. **P3** 会话同步竞态：`源会话已变化` 缺重试、`rebind` 路径 hash 校验方式

**会话同步健康度**：12 批次 / 67 会话，失败 2 次（3%），`conflicts=0`、
`partial=0` —— 失败均为账号切换瞬间的瞬态竞态，不影响数据一致性。
多账户双向同步去重机制健康（跳过率 54%），未发现重复缺陷。

## 待确认

历史日志（`daemon.log.1`~`log.3`）含 1676 处明文 `wbSeedToken`，
已轮转旧日志可删除，`daemon.log` 建议原地脱敏。**待用户确认后执行。**
