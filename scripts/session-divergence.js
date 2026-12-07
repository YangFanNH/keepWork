'use strict';

// 真分叉（两边各自继续过同一会话）的登记簿。
// 冲突只在复制时被发现，而任务 30 分钟后就被清理；把冲突血缘持久化下来，
// 面板才能在之后任何时候提供「对比 → 保留其一 / 融合 / 都保留但改名」的入口。

const fs = require('node:fs');
const path = require('node:path');

const VERSION = 1;

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const lineageId = String(raw.lineageId || '').trim();
  const sourceUid = String(raw.sourceUid || '').trim();
  const targetUid = String(raw.targetUid || '').trim();
  const sourceId = String(raw.sourceId || '').trim();
  const targetId = String(raw.targetId || '').trim();
  if (!lineageId || !sourceUid || !targetUid || !sourceId || !targetId) return null;
  const detectedAt = Number(raw.detectedAt);
  return {
    lineageId, sourceUid, targetUid, sourceId, targetId,
    detectedAt: Number.isFinite(detectedAt) && detectedAt > 0 ? detectedAt : Date.now(),
  };
}

// 切换账号的冲突闸门只关心「本次要切换的这两个账号」之间的分叉：
// 与当前切换无关的历史分叉（例如另外两个账号之间）不应挡住这次切换。
// 登记条目是「复制方向」，同一对账号的先后方向可能相反，因此双向都算。
function pairEntries(entries, uidA, uidB) {
  const left = String(uidA || '').trim();
  const right = String(uidB || '').trim();
  if (!left || !right || left === right) return [];
  const list = Array.isArray(entries) ? entries : [];
  return list.filter((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const source = String(entry.sourceUid || '').trim();
    const target = String(entry.targetUid || '').trim();
    return (source === left && target === right) || (source === right && target === left);
  });
}

function createDivergenceStore(options = {}) {
  const file = options.file;
  const maxAgeMs = Number.isFinite(options.maxAgeMs) && options.maxAgeMs > 0 ? options.maxAgeMs : 30 * 24 * 60 * 60 * 1000;
  if (!file) throw new Error('divergence store 需要文件路径');

  function readAll() {
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { raw = null; }
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const entries = source.entries && typeof source.entries === 'object' ? source.entries : {};
    const result = new Map();
    for (const [lineageId, value] of Object.entries(entries)) {
      const entry = normalizeEntry(Object.assign({ lineageId }, value));
      if (entry) result.set(entry.lineageId, entry);
    }
    return result;
  }

  function writeAll(map) {
    const entries = {};
    for (const [lineageId, entry] of map) entries[lineageId] = entry;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = file + '.tmp-' + process.pid + '-' + Date.now();
    fs.writeFileSync(temp, JSON.stringify({ version: VERSION, entries }, null, 1) + '\n', { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  function prune(map, now = Date.now()) {
    for (const [lineageId, entry] of map) {
      if (now - entry.detectedAt > maxAgeMs) map.delete(lineageId);
    }
    return map;
  }

  return {
    record(input, now = Date.now()) {
      const entry = normalizeEntry(Object.assign({}, input, { detectedAt: now }));
      if (!entry) return null;
      const map = prune(readAll(), now);
      map.set(entry.lineageId, entry);
      writeAll(map);
      return entry;
    },
    list(now = Date.now()) {
      const map = prune(readAll(), now);
      return [...map.values()].sort((a, b) => b.detectedAt - a.detectedAt);
    },
    get(lineageId) {
      return readAll().get(String(lineageId || '').trim()) || null;
    },
    remove(lineageId, now = Date.now()) {
      const key = String(lineageId || '').trim();
      const map = prune(readAll(), now);
      if (!map.delete(key)) return false;
      writeAll(map);
      return true;
    },
    clear() {
      writeAll(new Map());
    },
  };
}

module.exports = { createDivergenceStore, pairEntries, VERSION };
