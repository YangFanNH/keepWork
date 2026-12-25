'use strict';

// 无标题与冗余会话纯检测模块。
//
// 职责：基于会话元数据、字节大小、是否存在非空 transcript 以及可选的
// lineage 关系与内容哈希，把冗余会话划分为 4 个互不重叠的类别，并给出
// 安全的默认勾选建议（绝不误伤运行中、刚新建或含内容的无标题会话）。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// 普通空会话保护期（10 分钟），避免误删用户刚新建还没开始输入的对话。
const RECENT_GRACE_MS = 10 * 60 * 1000;
// WorkBuddy 首页预热空壳（wbHomeTaskPrewarm）保护期（2 分钟）。
const PREWARM_GRACE_MS = 2 * 60 * 1000;
// 运行中会话永不纳入清理结果。
const BUSY_STATUSES = new Set(['working', 'running', 'planning']);
// 固定分类顺序（优先级从高到低，每条会话最多落入一个分类）。
const CATEGORY_ORDER = ['empty-untitled', 'empty-titled', 'duplicate', 'untitled-content'];

function normalizeCleanupCwd(cwd) {
  let value = String(cwd || '').trim().replace(/\\/g, '/');
  if (!value) return '';
  value = value.replace(/\/+/g, '/');
  const parts = value.split('/');
  const out = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop();
      continue;
    }
    out.push(part);
  }
  value = (value.startsWith('/') ? '/' : '') + out.join('/');
  if (value.length > 1) value = value.replace(/\/+$/, '');
  return value.toLowerCase();
}

function isPrewarmSessionRow(row) {
  if (!row || row.session_settings == null || row.session_settings === '') return false;
  const raw = row.session_settings;
  if (typeof raw === 'object') {
    try {
      const tags = raw.conversationTags;
      if (tags && typeof tags === 'object' && Object.prototype.hasOwnProperty.call(tags, 'wbHomeTaskPrewarm')) {
        return true;
      }
      return JSON.stringify(raw).includes('wbHomeTaskPrewarm');
    } catch (_) {
      return false;
    }
  }
  const text = String(raw);
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') {
      const tags = parsed.conversationTags;
      if (tags && typeof tags === 'object' && Object.prototype.hasOwnProperty.call(tags, 'wbHomeTaskPrewarm')) {
        return true;
      }
    }
  } catch (_) {
    // 兜底检查原始文本，避免宿主字段形态微调导致预热标记识别失败。
  }
  return text.includes('wbHomeTaskPrewarm');
}

function isSafeSessionLeaf(id) {
  const value = String(id || '').trim();
  if (!value || value === '.' || value === '..') return false;
  return !/[/\\\x00]/.test(value);
}

// 仅在可疑重复桶内按需读取 <dataRoot>/projects/<dir>/<id>.jsonl 的 SHA-256。
function hashSessionTranscript(dataRoot, id) {
  if (!isSafeSessionLeaf(id)) return null;
  const base = String(dataRoot || '').trim();
  if (!base) return null;
  const projects = path.resolve(base, 'projects');
  let entries;
  try {
    const rootStat = fs.lstatSync(projects);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
    entries = fs.readdirSync(projects, { withFileTypes: true });
  } catch (_) {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const projectDir = path.join(projects, entry.name);
    const target = path.join(projectDir, String(id).trim() + '.jsonl');
    let fd = null;
    try {
      const dirStat = fs.lstatSync(projectDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) continue;
      const hash = crypto.createHash('sha256');
      fd = fs.openSync(target, 'r');
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let bytesRead = 0;
      while ((bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
        hash.update(buffer.subarray(0, bytesRead));
      }
      return hash.digest('hex');
    } catch (_) {
      // 换下一个项目目录继续查找，异常时不抛错避免阻断扫描。
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch (_) {}
      }
    }
  }
  return null;
}

function normalizeTimestampMs(row) {
  const raw = Number(row && (row.last_activity_at ?? row.updated_at ?? row.created_at) || 0);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return raw < 1e12 ? raw * 1000 : raw;
}

function readByteSize(sizes, id) {
  if (!sizes) return null;
  const raw = sizes instanceof Map ? sizes.get(id) : sizes[id];
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null;
  return raw;
}

function effectiveTitleOf(row) {
  return String((row && (row.custom_title || row.title)) || '').trim();
}

function compareKeepCandidate(a, b) {
  if (a.hasTranscript !== b.hasTranscript) return a.hasTranscript ? -1 : 1;
  const bytesA = a.totalBytes === null ? -1 : a.totalBytes;
  const bytesB = b.totalBytes === null ? -1 : b.totalBytes;
  if (bytesA !== bytesB) return bytesB - bytesA;
  if (a.ts !== b.ts) return b.ts - a.ts;
  return a.id.localeCompare(b.id);
}

function buildCleanupItem(info, { category, reasonCode, reasonLabel, defaultSelected, duplicateOf = null }) {
  return {
    id: info.id,
    user_id: String(info.row.user_id || ''),
    title: info.effectiveTitle,
    cwd: String(info.row.cwd || ''),
    totalBytes: info.totalBytes === null ? 0 : info.totalBytes,
    lastActivityAt: info.ts,
    isPlayground: Number(info.row.is_playground) === 1,
    category,
    reasonCode,
    reasonLabel,
    defaultSelected: Boolean(defaultSelected),
    duplicateOf: duplicateOf || null,
  };
}

function classifyRedundantSessions({
  rows = [],
  sizes = null,
  hasTranscript = null,
  readTranscriptHash = null,
  lineageGroups = [],
  now = Date.now(),
} = {}) {
  const safeRows = Array.isArray(rows) ? rows : [];
  const safeNow = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const safeHasTranscript = (id, row) => {
    if (typeof hasTranscript !== 'function') return true;
    try { return Boolean(hasTranscript(id, row)); }
    catch (_) { return true; }
  };
  const hashCache = new Map();
  const getTranscriptHash = (info) => {
    if (typeof readTranscriptHash !== 'function') return null;
    if (hashCache.has(info.id)) return hashCache.get(info.id);
    let digest = null;
    try {
      const value = readTranscriptHash(info.id, info.row);
      digest = typeof value === 'string' && value ? value : null;
    } catch (_) {
      digest = null;
    }
    hashCache.set(info.id, digest);
    return digest;
  };

  // 先归一化并过滤掉运行中会话；保留索引供后续重复检测使用。
  const eligibleById = new Map();
  const eligible = [];
  for (const row of safeRows) {
    if (!row || row.id == null) continue;
    const id = String(row.id).trim();
    if (!id || eligibleById.has(id)) continue;
    const status = String(row.status || '').trim().toLowerCase();
    if (BUSY_STATUSES.has(status)) continue;
    const info = {
      id,
      row,
      effectiveTitle: effectiveTitleOf(row),
      totalBytes: readByteSize(sizes, id),
      hasTranscript: safeHasTranscript(id, row),
      ts: normalizeTimestampMs(row),
      prewarm: isPrewarmSessionRow(row),
    };
    eligibleById.set(id, info);
    eligible.push(info);
  }

  const assigned = new Set();
  const items = [];
  const addItem = (info, meta) => {
    if (assigned.has(info.id)) return;
    assigned.add(info.id);
    items.push(buildCleanupItem(info, meta));
  };

  // 1) 无标题空会话 + 2) 有标题但无内容（均要求字节数明确为 0 且确认无 transcript）。
  for (const info of eligible) {
    if (info.totalBytes !== 0 || info.hasTranscript) continue;
    if (info.effectiveTitle === '') {
      const grace = info.prewarm ? PREWARM_GRACE_MS : RECENT_GRACE_MS;
      const recent = info.ts > 0 && (safeNow - info.ts) < grace;
      addItem(info, {
        category: 'empty-untitled',
        reasonCode: info.prewarm ? 'prewarm-empty' : (recent ? 'recent-empty' : 'untitled-empty'),
        reasonLabel: info.prewarm ? '预热空壳' : (recent ? '刚刚新建' : '无标题 · 0 B'),
        defaultSelected: !recent,
      });
    } else {
      const recent = info.ts > 0 && (safeNow - info.ts) < RECENT_GRACE_MS;
      addItem(info, {
        category: 'empty-titled',
        reasonCode: recent ? 'recent-empty-titled' : 'titled-empty',
        reasonLabel: recent ? '刚刚新建' : '无消息文件 · 0 B',
        defaultSelected: !recent,
      });
    }
  }

  // 3A) 同 lineageId + uid 的活跃重复成员（仅在无 transcript 或内容哈希完全一致时标为 duplicate）。
  if (Array.isArray(lineageGroups)) {
    for (const group of lineageGroups) {
      if (!group || !Array.isArray(group.memberIds) || group.memberIds.length < 2) continue;
      const groupUid = group.uid == null ? '' : String(group.uid).trim();
      const seenIds = new Set();
      const candidates = [];
      for (const rawId of group.memberIds) {
        const id = String(rawId || '').trim();
        if (!id || seenIds.has(id) || assigned.has(id)) continue;
        seenIds.add(id);
        const info = eligibleById.get(id);
        if (!info) continue;
        if (groupUid && String(info.row.user_id || '').trim() !== groupUid) continue;
        candidates.push(info);
      }
      if (candidates.length < 2) continue;
      candidates.sort(compareKeepCandidate);
      const keep = candidates[0];
      const keepBytes = keep.totalBytes === null ? -1 : keep.totalBytes;
      let keepHash = undefined;
      for (let i = 1; i < candidates.length; i += 1) {
        const cand = candidates[i];
        const candBytes = cand.totalBytes === null ? -1 : cand.totalBytes;
        // 大小未知或大于保留方时跳过，防止误判。
        if (candBytes < 0 || keepBytes < 0 || candBytes > keepBytes) continue;
        if (cand.hasTranscript) {
          if (keepHash === undefined) keepHash = keep.hasTranscript ? getTranscriptHash(keep) : null;
          const candHash = getTranscriptHash(cand);
          if (!keepHash || !candHash || candHash !== keepHash) continue;
        }
        addItem(cand, {
          category: 'duplicate',
          reasonCode: 'exact-duplicate',
          reasonLabel: '内容完全重复',
          defaultSelected: true,
          duplicateOf: keep.id,
        });
      }
    }
  }

  // 3B) 同账号、同空间、同非空标题、同字节大小 (>0) 的完全重复桶（必须通过 SHA-256 校验）。
  if (typeof readTranscriptHash === 'function') {
    const buckets = new Map();
    for (const info of eligible) {
      if (assigned.has(info.id)) continue;
      if (!info.effectiveTitle || info.totalBytes === null || info.totalBytes <= 0 || !info.hasTranscript) continue;
      const key = [
        String(info.row.user_id || '').trim(),
        normalizeCleanupCwd(info.row.cwd),
        info.effectiveTitle,
        String(info.totalBytes),
      ].join('\x00');
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(info);
    }
    for (const bucket of buckets.values()) {
      if (bucket.length < 2) continue;
      const byHash = new Map();
      for (const info of bucket) {
        const digest = getTranscriptHash(info);
        if (!digest) continue;
        if (!byHash.has(digest)) byHash.set(digest, []);
        byHash.get(digest).push(info);
      }
      for (const sameContent of byHash.values()) {
        if (sameContent.length < 2) continue;
        // 保留最近活动时间最新的一份；时间相同按 ID 字典序最前者保留。
        sameContent.sort((a, b) => (b.ts - a.ts) || a.id.localeCompare(b.id));
        const keep = sameContent[0];
        for (let i = 1; i < sameContent.length; i += 1) {
          addItem(sameContent[i], {
            category: 'duplicate',
            reasonCode: 'exact-duplicate',
            reasonLabel: '内容完全重复',
            defaultSelected: true,
            duplicateOf: keep.id,
          });
        }
      }
    }
  }

  // 4) 无标题但含内容：仅提示用户核对，绝不默认勾选。
  for (const info of eligible) {
    if (assigned.has(info.id)) continue;
    if (info.effectiveTitle !== '') continue;
    if (!info.hasTranscript && !(info.totalBytes !== null && info.totalBytes > 0)) continue;
    addItem(info, {
      category: 'untitled-content',
      reasonCode: 'untitled-has-content',
      reasonLabel: '含内容 · 请核对',
      defaultSelected: false,
    });
  }

  const categoryRank = new Map(CATEGORY_ORDER.map((cat, idx) => [cat, idx]));
  items.sort((a, b) => {
    const rankDiff = (categoryRank.get(a.category) ?? 99) - (categoryRank.get(b.category) ?? 99);
    if (rankDiff !== 0) return rankDiff;
    if (b.lastActivityAt !== a.lastActivityAt) return b.lastActivityAt - a.lastActivityAt;
    return a.id.localeCompare(b.id);
  });

  const counts = {
    'empty-untitled': 0,
    'empty-titled': 0,
    duplicate: 0,
    'untitled-content': 0,
  };
  let recommendedCount = 0;
  let recommendedBytes = 0;
  let totalBytes = 0;
  for (const item of items) {
    if (Object.prototype.hasOwnProperty.call(counts, item.category)) {
      counts[item.category] += 1;
    }
    const bytes = Number(item.totalBytes) || 0;
    totalBytes += bytes;
    if (item.defaultSelected) {
      recommendedCount += 1;
      recommendedBytes += bytes;
    }
  }

  return {
    scanned: safeRows.length,
    items,
    counts,
    recommendedCount,
    recommendedBytes,
    totalBytes,
  };
}

module.exports = {
  RECENT_GRACE_MS,
  PREWARM_GRACE_MS,
  BUSY_STATUSES,
  CATEGORY_ORDER,
  normalizeCleanupCwd,
  isPrewarmSessionRow,
  hashSessionTranscript,
  classifyRedundantSessions,
};
