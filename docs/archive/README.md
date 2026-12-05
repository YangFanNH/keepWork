# 历史存档（不参与任何流程）

本目录存放 2026-12-05 源码纳管之前的遗留物，仅为审计留痕。

## patches-20261205/

六个 `.patch` 文件，对应源码中已存在的修复：

| 补丁 | 已内联位置 |
|------|-----------|
| `lib.js-wd-compat-versioned-layout.patch` | `scripts/lib.js` `const versionsDir`（约 L139） |
| `lib.js-credential-acl.patch` | `scripts/lib.js` icacls 收紧（约 L1826） |
| `daemon.js-log-redaction.patch` | `scripts/daemon.js` `redactDiagnosticText`（L648） |
| `race-condition-fix.patch` | `scripts/daemon.js`、`scripts/session-sync.js`（`stale expectation`，约 L990） |
| `realtime-credit.patch` | `scripts/daemon.js`（L10556）、`scripts/inject.js`（L18849） |
| `lineage-exclusivity.patch` | `scripts/lib.js`（L1279 起）、`scripts/daemon.js`（L6091 起） |

**这些补丁已经失效，不要再 `patch -p1`。**
源码当前状态就是最终状态，改动一律直接编辑 `scripts/*.js` 并走 git。
重复应用会因上下文不匹配而失败，强行应用会二次改写代码。

## backups-20261205/

补丁时代的 `*.bak-20261205` 快照（`lib.js` / `daemon.js` / `session-sync.js` / `inject.js`），
是各补丁应用前的中间状态。已被 git 基线 `ed62b6f` 取代，仅作对比参考。

该目录被 `.gitignore` 的 `*.bak-*` 规则排除，**不入版本库**；
删除它不会影响仓库完整性。

## 为什么保留

- 补丁的 `+` 行保留了作者当初的解释性注释与修复意图，git 基线看不出「改了什么」的叙述。
- 若日后要复核某个修复的推理链，`docs/` 六份报告 + 这里的补丁原文最直接。

需要彻底清爽的仓库时，整个 `docs/archive/` 可以安全删除。
