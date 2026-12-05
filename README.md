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
| `patches/lib.js-wd-compat-versioned-layout.patch` | 修复 WorkBuddy 5.12+ 版本化布局导致的取钥失败 | 已应用到 `scripts/lib.js` |

**重新应用方法**（keepWork 更新/重装后）：

```bash
cd "D:/Program Files (x86)/keepWork/scripts"
cp lib.js lib.js.bak-$(date +%Y%m%d)
patch -p0 < "E:/work/keepWork/patches/lib.js-wd-compat-versioned-layout.patch"
# 然后重启 daemon（watchdog 会自动拉起）
```

## 审查结论

详见 `docs/审查报告-20261205.md`。待修复缺陷按优先级：

1. **P0** `daemon.js:4038` — `wbSeedToken` 明文写入日志
2. **P1** `lib.js:1776` — 账号凭据文件权限实际为 644（Windows chmod 无效）
3. **P1** `daemon.js:5509` — session-sync-cache.json 膨胀至 35 MB 且无 TTL
4. **P2** 三处日志文件无轮转
5. **P2** 日志轮转循环上界与注释不一致
