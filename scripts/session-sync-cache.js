'use strict';

// 会话复制指纹缓存的淘汰策略（纯逻辑，无 I/O）。
//
// 缓存条目形如 { hash, size, mtimeMs, ctimeMs, mode, semantic, aliases, records }。
// 两条规则，顺序不能反：
//   1. TTL：mtime 超过 7 天的条目直接淘汰。会话文件 7 天没变，不是已删除就是
//      休眠，留着指纹只会让文件膨胀（实测 66,366 条 / 35 MB，91% 在 8-30 天区间）。
//   2. 容量：仍超限时删 mtime 最旧的。**不能按 Map 插入顺序删** —— Map 对已存在
//      的 key 调用 set 不会刷新位置，按插入顺序淘汰会把一直在用的活跃条目当成
//      最老的删掉，缓存于是永远热不起来（旧实现就是这个行为）。

const TTL_MS = 7 * 86400000;
const LIMIT = 100000;

function sessionSyncCacheExpired(entry, now = Date.now(), ttlMs = TTL_MS) {
  const stamp = Number(entry && entry.mtimeMs);
  return !Number.isFinite(stamp) || now - stamp > ttlMs;
}

/**
 * 原地淘汰，返回删除条数。
 * @param {Map<string, object>} map
 * @param {{limit?: number, ttlMs?: number, now?: number}} options
 */
function pruneSessionSyncCache(map, options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : LIMIT;
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : TTL_MS;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  let removed = 0;
  for (const [key, entry] of map) {
    if (sessionSyncCacheExpired(entry, now, ttlMs)) {
      map.delete(key);
      removed += 1;
    }
  }
  if (map.size > limit) {
    const excess = map.size - limit;
    const oldest = [...map.entries()]
      .sort((a, b) => (Number(a[1].mtimeMs) || 0) - (Number(b[1].mtimeMs) || 0))
      .slice(0, excess);
    for (const [key] of oldest) {
      map.delete(key);
      removed += 1;
    }
  }
  return removed;
}

module.exports = { TTL_MS, LIMIT, sessionSyncCacheExpired, pruneSessionSyncCache };
