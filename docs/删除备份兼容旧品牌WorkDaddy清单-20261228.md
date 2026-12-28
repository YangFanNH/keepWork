# 删除备份兼容旧品牌 WorkDaddy 清单（2026-12-28）

## 现象

会话面板 →「删除备份」弹窗显示「共 126 份 · 406.6 MB」，点击「清空全部备份」并确认后，
左下角提示：

> 已清空 0 份备份，释放 0 B（126 份失败）

单条「彻底删除」也会报「删除备份失败：不是有效的删除备份」；同理点「恢复」也会报
「恢复失败：不是有效的删除备份」。

## 根因（本机实测验证）

1. **历史来源**：WorkDaddy 1.4.x 及更早时期创建的删除备份，`record.json` 里的 `kind`
   是 `WorkDaddy-session-delete-backup`。品牌改名为 keepWork 时，`lib.js` 的品牌迁移
   （含 `BRAND_MIGRATION_DEFERRED` 后台补迁）把 `session-delete-backups` **按字节原样复制**
   到 `%APPDATA%\keepWork\session-delete-backups`，不会改写清单内的 `kind` 字段。
2. **读写口径不一致**（`scripts/session-delete-backup.js`）：
   - `listDeleteBackups()` 只要求 `record.json` 是可解析 JSON，**不检查 `meta.kind`**，
     因此 126 份旧备份全部被列出来展示在面板上。
   - `readDeleteBackup()`（恢复用）和 `resolveSafeBackupDir()`（单删/批量删用）却硬编码要求
     `meta.kind === 'keepWork-session-delete-backup'`，旧品牌 `kind` 一律抛
     `Error('不是有效的删除备份')`（`code = 'INVALID_BACKUP_PATH'`）。
   - `clearDeleteBackups()` 把每次抛错捕获后累加 `failed`，于是出现 `removed: 0, failed: 126`。
   - 本机只读核验：两份目录（`%APPDATA%\keepWork\session-delete-backups` 与旧
     `WorkDaddy` 目录）下 126 份 `record.json` 全部为 `kind: "WorkDaddy-session-delete-backup"`、
     `version: 1`，路径、符号链接、权限等其他校验项全部通过。
3. **失败原因被吞掉**：`clearDeleteBackups()` 其实返回了 `errors` 数组，但
   `daemon.js` 的 `POST /api/sessions/delete-backups/delete` 只回传
   `{ ok, removed, bytes, failed }`，丢掉了 `errors`；前端 toast 只拼份数，用户看不到原因。

## 修复内容

- `scripts/session-delete-backup.js`
  - 新增 `BACKUP_KIND`、`LEGACY_BACKUP_KIND`、`VALID_BACKUP_KINDS` 与统一的
    `isValidBackupManifest(meta)`：接受 `keepWork-session-delete-backup` 与
    `WorkDaddy-session-delete-backup`，且必须 `version === 1`。
  - `readDeleteBackup`、`resolveSafeBackupDir`、`listDeleteBackups` 三处统一走
    `isValidBackupManifest` —— 列表里能看到的备份，恢复和删除必须都能处理；伪造 `kind`
    或未知 `version` 的目录既不会进列表，也不能被删除/读取。
  - `createDeleteBackup` 新备份仍写 `keepWork-session-delete-backup`（不改磁盘上的旧清单文件）。
  - `clearDeleteBackups` 的 `errors` 按消息去重（上限 10 条），避免 126 条相同报错刷屏。
- `scripts/daemon.js`
  - `/api/sessions/delete-backups/delete` 响应补充 `errors` 数组；`failed > 0` 时写一条带
    具体原因的 `[sessions-delete]` 日志。
- `scripts/inject.js`
  - `clearAllBackups()` 在 `failed > 0` 时把 `result.errors[0]`（截断到 80 字）拼进提示，
    例如「已清空 0 份备份，释放 0 B（3 份失败：不是有效的删除备份）」。
- 测试：`tools/test-session-lifecycle.js`（场景 17）与 `tools/test-delete-backup-panel.js`（场景 6）。

## 安全边界说明

`kind` 只是格式标签校验，本次只把白名单从 1 个扩到 2 个（旧品牌名 + 新品牌名）。
防越界（`resolvedRoot` 前缀、`realpathSync`）、逐级防符号链接、`record.json` 必须是普通文件、
JSON 可解析、`version === 1` 等校验全部保留，未做任何放宽。

## 本地生效方式（重要）

本次改动同时涉及 `session-delete-backup.js` / `daemon.js` 与 `inject.js`，已在 **2.7.4** 升版本发布：

- **已升版本（2.7.4）**：`DAEMON_VERSION` 与 `DAEMON_BUILD_ID` 均已变化，完全关闭 keepWork 与 WorkBuddy
  后重新双击仓库根目录的 `keepWork.exe`，启动器会自动结束旧版后台进程并拉起 2.7.4 的 daemon，
  同时重新注入新的 `inject.js`。随后在「已删除会话的备份」里点「清空全部备份」即可删除全部
  旧品牌备份；点「恢复」也可正常恢复。
- **若在未升版本的分支上单独回移植此补丁**：仅关闭再打开 WorkBuddy 不够 —— `win-launcher.js` 看到
  `DAEMON_VERSION` / `DAEMON_BUILD_ID` 未变会直接复用后台旧的 `watchdog.js` + `daemon.js`，需要精准
  结束旧 `watchdog.js` 与 `daemon.js` 两个 PID（严禁按 `node.exe` 镜像名批量杀）再重启。

## 验证

```bash
node tools/test-session-lifecycle.js
node tools/test-delete-backup-panel.js
npm run ci
```
