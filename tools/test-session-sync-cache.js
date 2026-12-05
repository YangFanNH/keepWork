'use strict';
// 验证会话指纹缓存的淘汰策略：
//   1. TTL 淘汰过期条目
//   2. 容量超限时按 mtime 最旧淘汰，而非 Map 插入顺序
//   3. 插入早但持续活跃的条目不被误杀（旧实现的真实缺陷）
//   4. mtime 非法（NaN / 缺失）视为过期

const { pruneSessionSyncCache, sessionSyncCacheExpired, TTL_MS } = require('../scripts/session-sync-cache.js');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

const NOW = 1_700_000_000_000;
const DAY = 86400000;
const entry = (mtimeMs, extra = {}) => ({ hash: 'a'.repeat(64), size: 1, ctimeMs: mtimeMs, mtimeMs, ...extra });

console.log('场景 1：TTL 淘汰');
{
  const map = new Map([
    ['fresh', entry(NOW - 1 * DAY)],
    ['edge', entry(NOW - 6.9 * DAY)],
    ['stale', entry(NOW - 8 * DAY)],
    ['ancient', entry(NOW - 90 * DAY)],
  ]);
  const removed = pruneSessionSyncCache(map, { now: NOW });
  check('删除 2 条过期', removed === 2, `实际 ${removed}`);
  check('保留 7 天内的', map.has('fresh') && map.has('edge'));
  check('删除 8 天前的', !map.has('stale') && !map.has('ancient'));
}

console.log('场景 2：容量超限按 mtime 淘汰（关键回归）');
{
  // 插入顺序：hot 最先插入，但它是唯一仍在使用的
  const map = new Map([
    ['hot', entry(NOW - 1000)],
    ['dead-a', entry(NOW - 2 * DAY)],
    ['dead-b', entry(NOW - 3 * DAY)],
  ]);
  const removed = pruneSessionSyncCache(map, { now: NOW, limit: 2 });
  check('只删 1 条', removed === 1, `实际 ${removed}`);
  check('活跃条目 survived（FIFO 实现会先删它）', map.has('hot'), 'hot 被删 = 退回插入顺序淘汰');
  check('删的是 mtime 最旧的 dead-b', !map.has('dead-b') && map.has('dead-a'));
}

console.log('场景 3：大量条目下的淘汰正确性');
{
  const map = new Map();
  // 故意让插入顺序与 mtime 顺序相反
  for (let i = 0; i < 100; i += 1) map.set(`k${i}`, entry(NOW - i * DAY / 2)); // 0 最新
  const removed = pruneSessionSyncCache(map, { now: NOW, limit: 10 });
  check('删到只剩 10 条', map.size === 10, `实际 ${map.size}`);
  check('残留的是最新的 10 条', map.has('k0') && map.has('k9') && !map.has('k10') && !map.has('k99'));
  check('删除计数一致', removed === 90, `实际 ${removed}`);
}

console.log('场景 4：非法 mtime 视为过期');
{
  const map = new Map([
    ['missing', { hash: 'a'.repeat(64), size: 1 }],
    ['nan', { hash: 'a'.repeat(64), size: 1, mtimeMs: NaN, ctimeMs: NaN }],
    ['valid', entry(NOW)],
  ]);
  pruneSessionSyncCache(map, { now: NOW });
  check('缺失 mtime 被淘汰', !map.has('missing'));
  check('NaN mtime 被淘汰', !map.has('nan'));
  check('合法条目保留', map.has('valid'));
  check('expired 判定与 prune 一致', sessionSyncCacheExpired({ mtimeMs: NaN }, NOW));
}

console.log('场景 5：TTL 与容量同时触发时先 TTL');
{
  const map = new Map();
  for (let i = 0; i < 5; i += 1) map.set(`stale${i}`, entry(NOW - (10 + i) * DAY));
  for (let i = 0; i < 5; i += 1) map.set(`live${i}`, entry(NOW - i * 1000));
  const removed = pruneSessionSyncCache(map, { now: NOW, limit: 3 });
  check('过期 5 条 + 容量再删 2 条 = 7', removed === 7, `实际 ${removed}`);
  check('保留 3 条且都是 live', map.size === 3 && [...map.keys()].every((k) => k.startsWith('live')));
}

check('TTL 常量为 7 天', TTL_MS === 7 * 86400000, `实际 ${TTL_MS}`);

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
