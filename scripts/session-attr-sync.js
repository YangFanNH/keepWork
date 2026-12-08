'use strict';

// 会话「任务会话」标记（sessions.is_playground）跨账号对齐。
//
// 为什么需要它：
//   WorkBuddy 侧边栏把 is_playground=1 的会话一律渲染进「最近」区（section=tasks /
//   row scope=grouped-local），即使它已经绑定了分组；而 is_playground=0 的同一会话
//   会渲染在它所属的分组里。于是同一个会话在两个账号里会出现在完全不同的地方：
//   一边有「最近」、另一边没有；只含任务会话的分组在一边整组消失、在另一边正常显示。
//   历史副本（早期复制管线没有带这一列）就是这种状态。
//
// 语义与分组 / 生命周期合并一致：以「上一次对齐的结果」为 base 做三向合并 ——
//   1. 两侧相同：无动作，只刷新基线；
//   2. 只有一侧相对基线改过：采纳改过的一侧（用户新标成任务 / 新取消任务都能传播）；
//   3. 两侧都改过，或没有基线（首次对齐 / 历史遗留）：统一按「非任务（0）」处理，
//      即以「已划归分组」为准，并登记冲突，不静默覆盖。
// 只改 is_playground 一列，不动会话内容、时间戳、分组归属与文件。
//
// 配对键按会话 id 排序，方向无关：正反两个方向的对齐共用同一份基线。

const fs = require('node:fs');
const path = require('node:path');
const { replaceFileWithRetry } = require('./atomic-file-write');

function toFlag(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? 1 : 0;
}

function normalizeSessionAttrs(row) {
  if (!row) return null;
  const deletedAt = row.deleted_at !== undefined && row.deleted_at !== null && row.deleted_at !== ''
    ? Number(row.deleted_at)
    : (row.deletedAt !== undefined && row.deletedAt !== null && row.deletedAt !== '' ? Number(row.deletedAt) : -1);
  return {
    id: String(row.id || ''),
    uid: String(row.user_id || row.userId || row.uid || ''),
    isPlayground: toFlag(row.is_playground !== undefined ? row.is_playground : row.isPlayground),
    alive: !(Number.isFinite(deletedAt) && deletedAt > 0),
  };
}

// 方向无关的配对键：两侧 id 排序后拼接，保证 align(a→b) 与 align(b→a) 命中同一条基线。
function pairKey(aId, bId) {
  const left = String(aId || '');
  const right = String(bId || '');
  return left <= right ? left + '|' + right : right + '|' + left;
}

// pairs: [{ a: 数据库行或 null, b: 数据库行或 null }]
// baseline: { [pairKey]: { isPlayground } }
function planTaskFlagAlign({ pairs = [], baseline = {} } = {}) {
  const entries = baseline && typeof baseline === 'object' ? baseline : {};
  const plan = {
    writes: [],     // { id, uid, isPlayground }
    conflicts: [],  // { key, a, b, base, winner, firstSync }
    baseline: {},   // 本次对齐后的基线（只包含两侧都在且存活的配对）
    skipped: 0,
  };
  for (const pair of Array.isArray(pairs) ? pairs : []) {
    const a = normalizeSessionAttrs(pair && pair.a);
    const b = normalizeSessionAttrs(pair && pair.b);
    // 任一侧缺失或已删除：没有可比对象，也不写基线（等它回来再判）。
    if (!a || !b || !a.id || !b.id || !a.alive || !b.alive) { plan.skipped += 1; continue; }
    const key = pairKey(a.id, b.id);
    const baseEntry = entries[key];
    const base = baseEntry && baseEntry.isPlayground !== undefined && baseEntry.isPlayground !== null
      ? toFlag(baseEntry.isPlayground)
      : null;
    let merged;
    if (a.isPlayground === b.isPlayground) {
      merged = a.isPlayground;
    } else if (base !== null && a.isPlayground === base) {
      merged = b.isPlayground; // 只有 b 改过
    } else if (base !== null && b.isPlayground === base) {
      merged = a.isPlayground; // 只有 a 改过
    } else {
      // 两侧都改过，或没有基线（历史副本）：以「已划归分组」为准。
      merged = 0;
      plan.conflicts.push({
        key, a: a.isPlayground, b: b.isPlayground,
        base: base === null ? null : base,
        winner: merged,
        firstSync: base === null,
      });
    }
    plan.baseline[key] = { isPlayground: merged };
    if (a.isPlayground !== merged) plan.writes.push({ id: a.id, uid: a.uid, isPlayground: merged });
    if (b.isPlayground !== merged) plan.writes.push({ id: b.id, uid: b.uid, isPlayground: merged });
  }
  return plan;
}

// 状态文件：按无序账号对保存每个配对的基线与最近冲突。只存标记，不含会话内容。
function createSessionAttrStore(file) {
  let data = { version: 1, pairs: {} };
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved && saved.version === 1 && saved.pairs && typeof saved.pairs === 'object') data = saved;
  } catch (_) {}
  const keyOf = (uidA, uidB) => {
    const left = String(uidA || '');
    const right = String(uidB || '');
    return left <= right ? left + '|' + right : right + '|' + left;
  };
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    replaceFileWithRetry(file, JSON.stringify(data), 0o600);
  };
  return {
    get(uidA, uidB) {
      const entry = data.pairs[keyOf(uidA, uidB)];
      return entry && entry.baseline && typeof entry.baseline === 'object' ? entry.baseline : {};
    },
    put(uidA, uidB, baseline, conflicts) {
      data.pairs[keyOf(uidA, uidB)] = {
        baseline: baseline && typeof baseline === 'object' ? baseline : {},
        conflicts: Array.isArray(conflicts) ? conflicts.slice(0, 50) : [],
        updatedAt: Date.now(),
      };
      save();
    },
    conflicts(uidA, uidB) {
      const entry = data.pairs[keyOf(uidA, uidB)];
      return entry && Array.isArray(entry.conflicts) ? entry.conflicts : [];
    },
  };
}

module.exports = {
  toFlag,
  normalizeSessionAttrs,
  pairKey,
  planTaskFlagAlign,
  createSessionAttrStore,
};
