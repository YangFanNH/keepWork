#!/usr/bin/env node
'use strict';

// 手动压缩 session-sync-cache.json。
//
// daemon 只在执行会话同步（切账号/自动复制）时懒加载该缓存，所以启动后
// 文件不会立刻缩小。本工具对磁盘文件直接跑同一套淘汰策略，适合：
//   - 刚升级到带 TTL 的版本，想让存量立刻见效
//   - 排查存储占用，先看能回收多少（默认 dry-run）
//
// 安全前提：daemon 尚未加载缓存（日志里没有 [session-sync-cache] 行）。
// 若 daemon 已加载，它下次保存会用内存中的 map 覆盖本工具的结果 —— 但那时
// 保存路径同样会 prune，最终结果一致，只是本工具的写入被白做。
//
// 用法：
//   node tools/prune-session-sync-cache.js                # 预览
//   node tools/prune-session-sync-cache.js --apply        # 写回
//   node tools/prune-session-sync-cache.js --data-dir "D:/x"

const fs = require('node:fs');
const path = require('node:path');
const { pruneSessionSyncCache } = require('../scripts/session-sync-cache.js');

function resolveDataDir() {
  const idx = process.argv.indexOf('--data-dir');
  if (idx > -1 && process.argv[idx + 1]) return path.resolve(process.argv[idx + 1]);
  const roaming = process.env.APPDATA || process.env.XDG_CONFIG_HOME ||
    path.join(require('node:os').homedir(), 'AppData', 'Roaming');
  return path.join(roaming, 'keepWork');
}

function main() {
  const apply = process.argv.includes('--apply');
  const dataDir = resolveDataDir();
  const file = path.join(dataDir, 'session-sync-cache.json');
  const label = 'session-sync-cache.json';

  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    console.error(`无法读取 ${file}: ${error.message}`);
    process.exit(2);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    console.error(`缓存 JSON 损坏，未做任何修改: ${error.message}`);
    process.exit(2);
  }

  const entries = parsed && parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : null;
  if (!entries) {
    console.log('缓存结构不含 entries，未做修改。');
    process.exit(0);
  }

  const map = new Map(Object.entries(entries));
  const before = map.size;
  const beforeBytes = Buffer.byteLength(raw, 'utf8');
  const removed = pruneSessionSyncCache(map);
  const next = JSON.stringify({ version: parsed.version, entries: Object.fromEntries(map) });
  const afterBytes = Buffer.byteLength(next, 'utf8');

  const mb = (n) => (n / 1048576).toFixed(1) + ' MB';
  console.log(`文件: ${file}`);
  console.log(`条目: ${before} → ${map.size}（淘汰 ${removed}，${(removed / before * 100).toFixed(1)}%）`);
  console.log(`体积: ${mb(beforeBytes)} → ${mb(afterBytes)}（回收 ${mb(beforeBytes - afterBytes)}）`);

  if (!removed) {
    console.log('无需清理。');
    return;
  }
  if (!apply) {
    console.log('未写入。加 --apply 执行。');
    return;
  }

  const tmp = `${file}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmp, next, { mode: 0o600 });
    fs.renameSync(tmp, file);
    console.log('已写回（原子替换）。');
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    console.error(`写入失败: ${error.message}`);
    process.exit(1);
  }
}

main();
