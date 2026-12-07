'use strict';

// 分组（spaces + space_folders）跨账号合并。
//
// 语义与 git 一致：以「上次同步的合并结果」为 base，两侧当前状态为 ours/theirs，
// 逐字段做三向合并 ——
//   1. 只有一侧改过：采纳改过的一侧；
//   2. 两侧改成同一个值：无动作；
//   3. 两侧改得不同：保留 updatedAt 较新的一侧，并登记冲突（不静默丢改动）；
//   4. 只在一侧存在的分组：补到另一侧（并集），绝不因为「对方没有」而删除；
//   5. 删除只写软删除墓碑 deleted_at（毫秒时间戳），并按墓碑时间与对方复活时间比较：
//      墓碑更晚才传播删除，对方之后改得更晚则反向复活。
//
// 物理行永不删除，因此任何一次合并都可回滚、可复盘。

const fs = require('node:fs');
const path = require('node:path');
const { replaceFileWithRetry } = require('./atomic-file-write');

// 官方约定的「未删除」标记：deleted_at 为 -1 或空；正数才是删除时刻。
const ALIVE_DELETED_AT = -1;
const MERGE_FIELDS = ['name', 'pinned', 'sortOrder', 'primaryFolderPath', 'alive', 'folders'];

function toInt(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function canonicalPath(value) {
  return String(value == null ? '' : value).replace(/\\/g, '/').replace(/\/+$/, '').trim().toLowerCase();
}

// WorkBuddy 自动建的目录（.../WorkBuddy/spaces/YYYY_MM_DD_HH-MM-SS）只在本机有意义，
// 不能当作分组身份同步到另一个账号，否则对方会多出一个只属于本机的假路径。
function isAutoCreatedFolder(value) {
  const canonical = canonicalPath(value);
  if (!canonical) return false;
  return /\/workbuddy\/spaces\/\d{4}[_-]\d{2}[_-]\d{2}/.test(canonical) ||
    /\/workbuddy\/spaces\/\d{4}[_-]\d{2}[_-]\d{2}[_-]\d{2}[_-]\d{2}[_-]\d{2}/.test(canonical);
}

function isAlive(space) {
  return toInt(space && space.deletedAt, ALIVE_DELETED_AT) <= 0;
}

function normalizeFolders(folders) {
  const byPath = new Map();
  for (const folder of Array.isArray(folders) ? folders : []) {
    const canonical = canonicalPath(folder && folder.path);
    if (!canonical || byPath.has(canonical)) continue;
    byPath.set(canonical, { path: canonical, sortOrder: toInt(folder && folder.sortOrder, 0) });
  }
  return Array.from(byPath.values()).sort((a, b) => a.path.localeCompare(b.path) || a.sortOrder - b.sortOrder);
}

// 归一化数据库行 / SDK 对象，只保留参与合并的字段。
function normalizeSpace(space, folders) {
  const deletedAt = toInt(space && (space.deletedAt != null ? space.deletedAt : space.deleted_at), ALIVE_DELETED_AT);
  const explicitPrimary = String(space && (space.primaryFolderPath != null ? space.primaryFolderPath : space.primary_folder_path) || '').trim();
  const createPath = String(space && (space.createFolderPath != null ? space.createFolderPath : space.create_folder_path) || '').trim();
  return {
    id: String(space && space.id || ''),
    name: String(space && space.name || '').trim(),
    pinned: toInt(space && space.pinned, 0) ? 1 : 0,
    sortOrder: space && space.sortOrder !== undefined && space.sortOrder !== null && space.sortOrder !== ''
      ? toInt(space.sortOrder, 0)
      : (space && space.sort_order !== undefined && space.sort_order !== null && space.sort_order !== ''
        ? toInt(space.sort_order, 0) : null),
    // seed 分组可能只登记了 create_folder_path；那是用户真实目录，应作为身份路径参与合并。
    primaryFolderPath: explicitPrimary || (isAutoCreatedFolder(createPath) ? '' : createPath),
    createFolderPath: createPath,
    deletedAt,
    alive: deletedAt <= 0,
    updatedAt: toInt(space && (space.updatedAt != null ? space.updatedAt : space.updated_at), 0),
    createdAt: toInt(space && (space.createdAt != null ? space.createdAt : space.created_at), 0),
    lastActivityAt: toInt(space && (space.lastActivityAt != null ? space.lastActivityAt : space.last_activity_at), 0),
    status: String(space && space.status || 'active'),
    sourceKind: String(space && (space.sourceKind != null ? space.sourceKind : space.source_kind) || ''),
    transport: String(space && space.transport || 'local'),
    folders: normalizeFolders(folders !== undefined ? folders : space && space.folders),
  };
}

function spacePathSet(space) {
  const values = [space.primaryFolderPath, space.createFolderPath]
    .concat((space.folders || []).map(folder => folder.path));
  const set = new Set();
  for (const value of values) {
    const canonical = canonicalPath(value);
    if (canonical) set.add(canonical);
  }
  return set;
}

function spaceKey(space) {
  const primary = canonicalPath(space.primaryFolderPath);
  if (primary) return primary;
  const create = canonicalPath(space.createFolderPath);
  if (create) return create;
  return 'name:' + canonicalPath(space.name);
}

function overlapSize(a, b) {
  let total = 0;
  for (const value of a) if (b.has(value)) total += 1;
  return total;
}

// 一对一配对：先按共享路径数（文件夹越重合越可信），再按同名。
// 两侧都会包含墓碑行，因此「删除后又被对方复活」仍能配到同一组。
function matchSpaces(aSpaces, bSpaces) {
  const aList = Array.isArray(aSpaces) ? aSpaces : [];
  const bList = Array.isArray(bSpaces) ? bSpaces : [];
  const bSets = bList.map(space => ({ space, paths: spacePathSet(space) }));
  const aSets = aList.map(space => ({ space, paths: spacePathSet(space) }));
  const usedB = new Set();
  const pairs = [];
  const consumedA = new Set();
  const index = (list) => {
    const result = new Map();
    list.forEach((entry, position) => {
      for (const value of entry.paths) {
        if (!result.has(value)) result.set(value, []);
        result.get(value).push(position);
      }
    });
    return result;
  };
  const bIndex = index(bSets);
  const orderedA = aSets.map((entry, position) => ({ entry, position }))
    .sort((left, right) => (isAlive(right.entry.space) ? 1 : 0) - (isAlive(left.entry.space) ? 1 : 0));
  for (const { entry, position } of orderedA) {
    const candidates = new Set();
    for (const value of entry.paths) for (const at of bIndex.get(value) || []) candidates.add(at);
    let best = -1;
    let bestScore = 0;
    for (const at of candidates) {
      if (usedB.has(at)) continue;
      const score = overlapSize(entry.paths, bSets[at].paths) * 10 +
        (canonicalPath(entry.space.name) === canonicalPath(bSets[at].space.name) ? 1 : 0);
      if (score > bestScore) { best = at; bestScore = score; }
    }
    if (best < 0) {
      // 路径是分组的身份，同名不同目录绝不能配对（否则会把两个真实分组并成一个）。
      // 只有当至少一侧根本没有路径时，才退回按同名配对。
      const pathless = entry.paths.size === 0;
      const sameName = bSets.map((item, at) => ({ item, at }))
        .filter(({ item, at }) => !usedB.has(at) && canonicalPath(item.space.name) &&
          canonicalPath(item.space.name) === canonicalPath(entry.space.name))
        .filter(({ item }) => pathless || item.paths.size === 0);
      if (sameName.length === 1) best = sameName[0].at;
    }
    if (best < 0) continue;
    usedB.add(best);
    consumedA.add(position);
    pairs.push({ a: entry.space, b: bSets[best].space });
  }
  const onlyA = aSets.map((entry, position) => ({ entry, position }))
    .filter(item => !consumedA.has(item.position)).map(item => item.entry.space);
  const onlyB = bSets.filter((_, at) => !usedB.has(at)).map(item => item.space);
  return { pairs, onlyA, onlyB };
}

function sameFolders(left, right) {
  return JSON.stringify(normalizeFolders(left)) === JSON.stringify(normalizeFolders(right));
}

function sameSpace(left, right) {
  for (const field of MERGE_FIELDS) {
    if (field === 'folders') { if (!sameFolders(left.folders, right.folders)) return false; continue; }
    if (left[field] !== right[field]) return false;
  }
  return true;
}

function newerSide(a, b) {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? 'a' : 'b';
  return 'a';
}

function mergePair(a, b, base, key, conflicts) {
  const pick = (field, fallback) => {
    const baseValue = base ? base[field] : undefined;
    if (a[field] === b[field]) return a[field];
    if (base && a[field] === baseValue) return b[field];
    if (base && b[field] === baseValue) return a[field];
    const winner = newerSide(a, b);
    if (base) conflicts.push({ key, field, a: a[field], b: b[field], winner });
    return winner === 'a' ? a[field] : b[field];
  };
  const merged = {
    name: pick('name'),
    pinned: pick('pinned'),
    sortOrder: pick('sortOrder'),
    primaryFolderPath: pick('primaryFolderPath'),
    alive: true,
    deletedAt: ALIVE_DELETED_AT,
    folders: [],
  };
  // 路径两侧都空或有值时，补全缺失的一侧；两边都有且不同则按更新时间取新。
  if (!merged.primaryFolderPath) {
    merged.primaryFolderPath = a.primaryFolderPath || b.primaryFolderPath || '';
  }
  // 文件夹取并集：任一侧新增的文件夹都不能因为「另一侧没有」而丢失。
  const union = new Map();
  for (const folder of (a.folders || []).concat(b.folders || [])) {
    const canonical = canonicalPath(folder.path);
    if (!canonical) continue;
    const previous = union.get(canonical);
    union.set(canonical, { path: canonical, sortOrder: previous ? Math.min(previous.sortOrder, folder.sortOrder) : folder.sortOrder });
  }
  merged.folders = normalizeFolders(Array.from(union.values()));

  const aAlive = isAlive(a);
  const bAlive = isAlive(b);
  const baseAlive = base ? base.alive : undefined;
  if (aAlive === bAlive) {
    merged.alive = aAlive;
    merged.deletedAt = aAlive ? ALIVE_DELETED_AT : Math.max(a.deletedAt, b.deletedAt);
  } else if (base) {
    if (aAlive === baseAlive) {
      merged.alive = bAlive; merged.deletedAt = merged.alive ? ALIVE_DELETED_AT : b.deletedAt;
    } else if (bAlive === baseAlive) {
      merged.alive = aAlive; merged.deletedAt = merged.alive ? ALIVE_DELETED_AT : a.deletedAt;
    } else {
      // 两侧都动过生死：删除时刻 vs 复活时刻，晚者胜。
      const aTime = aAlive ? a.updatedAt : a.deletedAt;
      const bTime = bAlive ? b.updatedAt : b.deletedAt;
      const winner = aTime === bTime ? newerSide(a, b) : (aTime > bTime ? 'a' : 'b');
      conflicts.push({ key, field: 'alive', a: aAlive, b: bAlive, winner });
      merged.alive = winner === 'a' ? aAlive : bAlive;
      merged.deletedAt = merged.alive ? ALIVE_DELETED_AT : (winner === 'a' ? a.deletedAt : b.deletedAt);
    }
  } else if (aAlive || bAlive) {
    // 首次合并：任一侧存活即存活；只有墓碑时间晚于存活侧最后修改才判删除。
    const aliveSide = aAlive ? a : b;
    const deadSide = aAlive ? b : a;
    merged.alive = !(deadSide.deletedAt > aliveSide.updatedAt);
    merged.deletedAt = merged.alive ? ALIVE_DELETED_AT : deadSide.deletedAt;
  } else {
    merged.alive = false;
    merged.deletedAt = Math.max(a.deletedAt, b.deletedAt);
  }
  return merged;
}

function pairKey(aId, bId) {
  return String(aId) + '|' + String(bId);
}

function emptyBaseline() {
  return { version: 1, entries: {} };
}

// sort_order 是一段连续序号，不是单个分组的独立属性：逐字段取「较新」
// 会把两边编号拼成交错序列，顺序依然不一致。这里按时间线选「顺序归属方」
// （最后改动过分组的一方），用它的相对顺序给两侧统一重编号。
function renumberMergedOrder(plan, entries) {
  if (!entries.length) return;
  const latestUpdate = (list) => list.reduce((max, space) => isAlive(space) ? Math.max(max, space.updatedAt || 0) : max, 0);
  const sideA = latestUpdate(entries.map(item => item.a));
  const sideB = latestUpdate(entries.map(item => item.b));
  const owner = sideB > sideA ? 'b' : 'a';
  const orderOf = (space) => (space.sortOrder == null ? Number.MAX_SAFE_INTEGER : space.sortOrder);
  const ordered = entries.slice().sort((left, right) => {
    const leftSpace = owner === 'a' ? left.a : left.b;
    const rightSpace = owner === 'a' ? right.a : right.b;
    return orderOf(leftSpace) - orderOf(rightSpace) ||
      String(left.merged.name).localeCompare(String(right.merged.name)) ||
      String(left.merged.primaryFolderPath).localeCompare(String(right.merged.primaryFolderPath));
  });
  const write = (side, id, values) => {
    const existing = plan.pairWrites.find(item => item.side === side && item.id === id);
    if (existing) existing.values = values;
    else plan.pairWrites.push({ side, id, values });
  };
  ordered.forEach((item, index) => {
    if (!item.merged.alive) return; // 墓碑不占位，避免把已删分组排到最前
    if (item.merged.sortOrder === index) return;
    item.merged.sortOrder = index;
    if (!sameSpace(item.a, item.merged)) write('a', item.a.id, item.merged);
    if (!sameSpace(item.b, item.merged)) write('b', item.b.id, item.merged);
  });
}

// 生成合并计划：不产生副作用，写库由调用方执行。
function planSpaceMerge({ aSpaces = [], bSpaces = [], baseline = emptyBaseline() } = {}) {
  const entries = baseline && baseline.entries ? baseline.entries : {};
  const { pairs, onlyA, onlyB } = matchSpaces(aSpaces, bSpaces);
  const plan = {
    pairWrites: [],   // { side:'a'|'b', id, values }
    creates: [],      // { side:'a'|'b', values } —— 对方独有、需要在自己这侧补建
    conflicts: [],
    mapAtoB: {},
    mapBtoA: {},
    baseline: { version: 1, entries: {} },
  };
  const mergedPairs = [];
  for (const { a, b } of pairs) {
    const key = pairKey(a.id, b.id);
    const base = entries[key] || null;
    const merged = mergePair(a, b, base, spaceKey(a), plan.conflicts);
    mergedPairs.push({ a, b, merged });
    if (!sameSpace(a, merged)) plan.pairWrites.push({ side: 'a', id: a.id, values: merged });
    if (!sameSpace(b, merged)) plan.pairWrites.push({ side: 'b', id: b.id, values: merged });
    plan.mapAtoB[a.id] = b.id;
    plan.mapBtoA[b.id] = a.id;
  }
  renumberMergedOrder(plan, mergedPairs);
  for (const item of mergedPairs) {
    const { a, b, merged } = item;
    plan.baseline.entries[pairKey(a.id, b.id)] = {
      aId: a.id, bId: b.id, key: spaceKey(merged),
      name: merged.name, pinned: merged.pinned, sortOrder: merged.sortOrder,
      primaryFolderPath: merged.primaryFolderPath, alive: merged.alive,
      deletedAt: merged.deletedAt, folders: merged.folders,
    };
  }
  for (const space of onlyA) {
    if (!isAlive(space)) continue; // 只在一侧存在的墓碑不补建，避免把已删分组带到对方
    plan.creates.push({ side: 'b', sourceId: space.id, values: {
      name: space.name, pinned: space.pinned, sortOrder: space.sortOrder,
      primaryFolderPath: space.primaryFolderPath || space.createFolderPath || '', alive: true, deletedAt: ALIVE_DELETED_AT,
      folders: normalizeFolders(space.folders), status: space.status, sourceKind: space.sourceKind,
      transport: space.transport, createdAt: space.createdAt, lastActivityAt: space.lastActivityAt,
    } });
  }
  for (const space of onlyB) {
    if (!isAlive(space)) continue;
    plan.creates.push({ side: 'a', sourceId: space.id, values: {
      name: space.name, pinned: space.pinned, sortOrder: space.sortOrder,
      primaryFolderPath: space.primaryFolderPath || space.createFolderPath || '', alive: true, deletedAt: ALIVE_DELETED_AT,
      folders: normalizeFolders(space.folders), status: space.status, sourceKind: space.sourceKind,
      transport: space.transport, createdAt: space.createdAt, lastActivityAt: space.lastActivityAt,
    } });
  }
  return plan;
}

// 补建完成后登记基线，下一次合并即可按三向规则判断谁改了字段。
function registerCreatedSpace(baseline, { sourceId, createdId, side, values }) {
  if (!baseline || !baseline.entries || !sourceId || !createdId) return baseline;
  const aId = side === 'b' ? sourceId : createdId;
  const bId = side === 'b' ? createdId : sourceId;
  baseline.entries[pairKey(aId, bId)] = {
    aId, bId, key: spaceKey(values || {}),
    name: values && values.name || '', pinned: values && values.pinned ? 1 : 0,
    sortOrder: values && values.sortOrder != null ? values.sortOrder : null,
    primaryFolderPath: values && values.primaryFolderPath || '', alive: true,
    deletedAt: ALIVE_DELETED_AT, folders: normalizeFolders(values && values.folders),
  };
  return baseline;
}

// 状态文件：按无序账号对保存上一次合并结果（base）。只存分组元数据，不含会话内容。
function createSpaceMergeStore(file) {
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
    replaceFileWithRetry(file, JSON.stringify(data), 0o600);
  };
  return {
    get(uidA, uidB) {
      const entry = data.pairs[keyOf(uidA, uidB)];
      return entry && entry.baseline && entry.baseline.entries ? entry.baseline : emptyBaseline();
    },
    put(uidA, uidB, baseline, conflicts) {
      data.pairs[keyOf(uidA, uidB)] = {
        baseline,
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

// 客户端会按 cwd 自动把会话归到「路径最贴近」的分组（最长前缀）。
// 合并时必须用同一判据，否则我们置空、客户端再绑回，两边永远在互相覆盖。
function spaceForCwd(spaces, cwd) {
  const target = canonicalPath(cwd);
  if (!target) return null;
  let best = null;
  let bestLength = -1;
  for (const space of Array.isArray(spaces) ? spaces : []) {
    if (!isAlive(space)) continue;
    for (const value of spacePathSet(space)) {
      if (!value || value.length < 3) continue;
      if (target === value || target.startsWith(value + '/')) {
        if (value.length > bestLength) { best = space; bestLength = value.length; }
      }
    }
  }
  return best;
}

module.exports = {
  ALIVE_DELETED_AT,
  canonicalPath,
  normalizeSpace,
  normalizeFolders,
  isAlive,
  spaceKey,
  spacePathSet,
  spaceForCwd,
  matchSpaces,
  mergePair,
  planSpaceMerge,
  registerCreatedSpace,
  emptyBaseline,
  createSpaceMergeStore,
};
