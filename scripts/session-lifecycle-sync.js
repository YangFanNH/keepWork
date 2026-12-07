'use strict';

// 会话生命周期（删除 / 归档 / 未读）跨账号三向合并。
//
// 与分组合并同一套语义：base = 上次合并结果，ours/theirs = 两侧当前状态。
// 删除是终态，但允许显式复活：只要存活侧最后修改时间晚于删除时刻。
// 时间戳来源：
//   - 删除：sessions.deleted_at（官方软删除时间）；
//   - 归档 / 未读：这两列没有官方时间戳，由同步器记录「首次观测到变化」的时刻（observedAt）。
// 物理删除（行 + 文件）由调用方执行，且必须先备份 —— 本模块只产出动作，不动磁盘。

const ALIVE_DELETED_AT = -1;

function toInt(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function normalizeLifecycle(session) {
  const deletedAt = toInt(session && (session.deletedAt != null ? session.deletedAt : session.deleted_at), ALIVE_DELETED_AT);
  const status = String(session && session.status || '');
  return {
    id: String(session && session.id || ''),
    exists: session ? true : false,
    deletedAt,
    deleted: deletedAt > 0,
    status,
    archived: status === 'archived',
    unread: toInt(session && session.unread, 0) ? 1 : 0,
    updatedAt: toInt(session && (session.updatedAt != null ? session.updatedAt : session.updated_at), 0),
  };
}

function emptyObserved() {
  return { a: {}, b: {} };
}

function observeField(previous, value, now) {
  if (!previous || previous.value !== value) return { value, at: now };
  return previous;
}

// 记录本次观测：值变了才刷新时间，否则沿用上次变化时刻。
function observe(baseline, current, observed, now) {
  const previous = observed || emptyObserved();
  return {
    deleted: observeField(previous.deleted, current.deleted, now),
    status: observeField(previous.status, current.status, now),
    unread: observeField(previous.unread, current.unread, now),
  };
}

function changedAt(observedField, baseValue, currentValue, fallbackAt) {
  if (currentValue === baseValue) return 0;
  return toInt(observedField && observedField.at, fallbackAt);
}

function pickWinner({ field, baseValue, aValue, bValue, aAt, bAt, preferOnTie, conflicts }) {
  if (aValue === bValue) return aValue;
  const aChanged = aValue !== baseValue;
  const bChanged = bValue !== baseValue;
  if (!aChanged && !bChanged) return baseValue;
  if (!bChanged) return aValue;
  if (!aChanged) return bValue;
  const winner = aAt === bAt ? preferOnTie : (aAt > bAt ? 'a' : 'b');
  conflicts.push({ field, a: aValue, b: bValue, aAt, bAt, winner });
  return winner === 'a' ? aValue : bValue;
}

// base:  { deleted, deletedAt, status, unread }
// a/b:   normalizeLifecycle 结果
// observed: { a:{deleted:{value,at},status:{...},unread:{...}}, b:{...} }
function planLifecycleMerge({ a, b, base = {}, observed, now = Date.now(), conflicts = [] } = {}) {
  const baseline = {
    deleted: base.deleted === true,
    deletedAt: toInt(base.deletedAt, 0),
    status: String(base.status == null ? '' : base.status),
    unread: toInt(base.unread, 0) ? 1 : 0,
  };
  const nextObserved = { a: observe(baseline, a, observed && observed.a, now), b: observe(baseline, b, observed && observed.b, now) };

  const aDeleteAt = changedAt(nextObserved.a.deleted, baseline.deleted, a.deleted, toInt(a.deletedAt, now));
  const bDeleteAt = changedAt(nextObserved.b.deleted, baseline.deleted, b.deleted, toInt(b.deletedAt, now));
  const deleted = pickWinner({
    field: 'deleted', baseValue: baseline.deleted, aValue: a.deleted, bValue: b.deleted,
    aAt: aDeleteAt, bAt: bDeleteAt, preferOnTie: 'a', conflicts,
  });
  const deletedAt = deleted
    ? Math.max(baseline.deletedAt || 0, a.deleted ? a.deletedAt : 0, b.deleted ? b.deletedAt : 0, 0)
    : 0;

  const aStatusAt = changedAt(nextObserved.a.status, baseline.status, a.status, now);
  const bStatusAt = changedAt(nextObserved.b.status, baseline.status, b.status, now);
  const status = pickWinner({
    field: 'status', baseValue: baseline.status, aValue: a.status, bValue: b.status,
    aAt: aStatusAt, bAt: bStatusAt, preferOnTie: 'a', conflicts,
  });

  const aUnreadAt = changedAt(nextObserved.a.unread, baseline.unread, a.unread, now);
  const bUnreadAt = changedAt(nextObserved.b.unread, baseline.unread, b.unread, now);
  const unread = pickWinner({
    field: 'unread', baseValue: baseline.unread, aValue: a.unread, bValue: b.unread,
    aAt: aUnreadAt, bAt: bUnreadAt, preferOnTie: 'a', conflicts,
  });

  // 复活只认「显式恢复」：基线是已删除、该侧现在变回存活，且变化时刻晚于删除时刻。
  // 一直存活的一侧不算复活，否则删除永远传播不过去。
  const explicitlyRestored = (current, observedField) => baseline.deleted && current.exists && !current.deleted &&
    toInt(observedField && observedField.at, 0) > baseline.deletedAt;
  const resurrectA = explicitlyRestored(a, nextObserved.a.deleted);
  const resurrectB = explicitlyRestored(b, nextObserved.b.deleted);
  const effectiveDeleted = deleted && !(resurrectA || resurrectB);
  const effectiveDeletedAt = effectiveDeleted ? deletedAt : 0;
  const effectiveStatus = effectiveDeleted ? (baseline.status || status) : status;

  const actionFor = (side, current) => {
    const action = { delete: false, restore: false, setStatus: null, setUnread: null };
    if (effectiveDeleted) {
      // 存活行、官方软删除行都要升级成「真删除」：WorkBuddy 里不留痕迹，恢复靠备份。
      if (current.exists) action.delete = true;
      return action;
    }
    if (current.deleted) {
      action.restore = true; // 需要从删除备份恢复；由调用方决定是否允许
      return action;
    }
    if (effectiveStatus && current.status !== effectiveStatus) action.setStatus = effectiveStatus;
    if (current.unread !== unread) action.setUnread = unread;
    return action;
  };

  return {
    merged: { deleted: effectiveDeleted, deletedAt: effectiveDeletedAt, status: effectiveStatus, unread },
    actions: {
      a: actionFor('a', a),
      b: actionFor('b', b),
    },
    nextObserved,
    nextBase: {
      deleted: effectiveDeleted,
      deletedAt: effectiveDeletedAt,
      status: effectiveStatus || baseline.status,
      unread,
    },
    resurrected: resurrectA || resurrectB,
    conflicts,
  };
}

// 状态文件：按无序账号对保存每个 lineage 的基线、观测时间与备份位置。
function createLifecycleStore(file, fs, path) {
  let data = { version: 1, pairs: {} };
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved && saved.version === 1 && saved.pairs && typeof saved.pairs === 'object') data = saved;
  } catch (_) {}
  const keyOf = (uidA, uidB) => {
    const left = String(uidA || ''), right = String(uidB || '');
    return left <= right ? left + '|' + right : right + '|' + left;
  };
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file + '.tmp', JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  };
  return {
    pair(uidA, uidB) {
      const key = keyOf(uidA, uidB);
      if (!data.pairs[key]) data.pairs[key] = { lineages: {} };
      return data.pairs[key];
    },
    get(uidA, uidB, lineageId) {
      const pair = this.pair(uidA, uidB);
      return pair.lineages[String(lineageId || '')] || null;
    },
    put(uidA, uidB, lineageId, entry) {
      const pair = this.pair(uidA, uidB);
      pair.lineages[String(lineageId || '')] = entry;
    },
    save,
  };
}

module.exports = {
  normalizeLifecycle,
  planLifecycleMerge,
  createLifecycleStore,
  emptyObserved,
};
