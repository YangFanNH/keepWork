'use strict';

/**
 * WorkBuddy 多账号单份共享会话核心引擎
 *
 * 设计要点（基于 WorkBuddy 5.13.2 真机 POC-1 / POC-2 实测结论）：
 *   1. 磁盘与数据库永远只保留唯一一份 transport='local' 的会话与分组数据，零文件复制、零分叉；
 *   2. 腾讯云端 edge-sync 将全局 session_id(=conversation_id) 锁死给创建者账号（跨号复用会 403），
 *      但 WorkBuddy 读取 .jsonl 时不校验行内旧 sessionId，且切号后对新 UUID 自动走 MIGRATE imported；
 *   3. 因此为每个逻辑会话在共享池各个人账号下维护固定映射 ids[uid]，切号时：
 *      - O(1) rename 磁盘文件（.jsonl 字节零修改）+ 重写极小 JSON sidecar 的 ID 字段；
 *      - SQLite 单事务两段式更新 sessions / spaces / 附属表主键与 user_id；
 *      - 同步附属 UI 缓存并写出 .keepwork-shared-aliases.json（供 ShareContext 识别等价 ID）；
 *   4. 全程配 WAL 恢复日志（shared-sessions-journal.json），失败或崩溃均可完整回滚/自愈；
 *   5. 绝不触碰 transport='cloud' 会话/分组、automations 定时任务及企业号。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { replaceFileWithRetry, WINDOWS_TRANSIENT_CODES } = require('./atomic-file-write');
const sessionSync = require('./session-sync');
const spaceSync = require('./session-space-sync');

const SETTINGS_FILE_NAME = 'shared-sessions.json';
const JOURNAL_FILE_NAME = 'shared-sessions-journal.json';
const ALIASES_FILE_NAME = '.keepwork-shared-aliases.json';
const BACKUP_ROOT_NAME = 'shared-session-backups';
const SCHEMA_VERSION = 1;
const VALID_MODES = new Set(['independent', 'shared']);
const RETRY_DELAYS_MS = [50, 150, 300, 600];

function sleepSync(ms) {
  if (ms <= 0) return;
  const buf = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buf), 0, 0, ms);
}

function loadSqlite() {
  return require('node:sqlite');
}

function validUid(uid) {
  return typeof uid === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(uid);
}

function validSessionId(id) {
  return typeof id === 'string' && id.length > 0 && !/[/\\\x00]/.test(id) && id !== '.' && id !== '..';
}

function isEnterpriseScopedAccount(accounts, uid) {
  const target = String(uid || '');
  return (Array.isArray(accounts) ? accounts : []).some(
    (a) => a && String(a.uid) === target && a.rawUid && String(a.rawUid) !== String(a.uid)
  );
}

function eligibleMemberUids(accounts, currentUid) {
  const result = [];
  const seen = new Set();
  for (const acct of Array.isArray(accounts) ? accounts : []) {
    const uid = String(acct && acct.uid || '').trim();
    if (!validUid(uid) || seen.has(uid)) continue;
    if (isEnterpriseScopedAccount(accounts, uid)) continue;
    seen.add(uid);
    result.push(uid);
  }
  const cur = String(currentUid || '').trim();
  if (validUid(cur) && !seen.has(cur) && !isEnterpriseScopedAccount(accounts, cur)) {
    result.unshift(cur);
  }
  return result;
}

function resolveTrustedRoot(root) {
  let cursor = path.resolve(String(root || ''));
  const missing = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(cursor), ...missing);
    } catch (error) {
      const parent = path.dirname(cursor);
      if (error.code !== 'ENOENT' || parent === cursor) throw error;
      missing.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

function assertNotSymlinkChain(target, stopAtRoot) {
  const root = path.resolve(stopAtRoot);
  let cursor = path.resolve(target);
  while (cursor !== root && cursor.length > root.length) {
    try {
      if (fs.lstatSync(cursor).isSymbolicLink()) {
        throw new Error(`共享会话路径包含符号链接，已中止: ${cursor}`);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}

function settingsFilePath(backupRoot) {
  return path.join(resolveTrustedRoot(backupRoot), SETTINGS_FILE_NAME);
}

function journalFilePath(backupRoot) {
  return path.join(resolveTrustedRoot(backupRoot), JOURNAL_FILE_NAME);
}

function aliasesFilePath(dataRoot) {
  return path.join(resolveTrustedRoot(dataRoot), ALIASES_FILE_NAME);
}

function emptySettings() {
  return {
    version: SCHEMA_VERSION,
    mode: 'independent',
    activeUid: null,
    memberUids: [],
    sessions: {},
    spaces: {},
    lastMigration: null,
  };
}

function normalizeSettings(raw) {
  if (!raw || typeof raw !== 'object' || !VALID_MODES.has(raw.mode)) {
    return emptySettings();
  }
  const memberUids = Array.isArray(raw.memberUids)
    ? Array.from(new Set(raw.memberUids.map((u) => String(u || '').trim()).filter(validUid)))
    : [];
  const sessions = raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions)
    ? raw.sessions : {};
  const spaces = raw.spaces && typeof raw.spaces === 'object' && !Array.isArray(raw.spaces)
    ? raw.spaces : {};
  return {
    version: SCHEMA_VERSION,
    mode: raw.mode,
    activeUid: validUid(raw.activeUid) ? raw.activeUid : null,
    memberUids,
    sessions,
    spaces,
    lastMigration: raw.lastMigration && typeof raw.lastMigration === 'object' ? raw.lastMigration : null,
  };
}

function readSharedSessionSettings(backupRoot) {
  try {
    const file = settingsFilePath(backupRoot);
    if (!fs.existsSync(file)) return emptySettings();
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return normalizeSettings(parsed);
  } catch (_) {
    return emptySettings();
  }
}

function writeSharedSessionSettings(backupRoot, state) {
  const normalized = normalizeSettings(state);
  const file = settingsFilePath(backupRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  replaceFileWithRetry(file, JSON.stringify(normalized, null, 2) + '\n', 0o600);
  return normalized;
}

function isSharedSessionsMode(backupRoot) {
  return readSharedSessionSettings(backupRoot).mode === 'shared';
}

function isMemberAccount(settings, uid) {
  const target = String(uid || '').trim();
  if (!validUid(target) || !settings) return false;
  return Array.isArray(settings.memberUids) && settings.memberUids.includes(target);
}

/**
 * 写出对外只读别名表 ~/.workbuddy/.keepwork-shared-aliases.json
 * 供 ShareContext 等跨 Harness 工具识别同一会话在不同账号下的等价 ID。
 */
function writeSharedAliasesFile(dataRoot, state) {
  const file = aliasesFilePath(dataRoot);
  const normalized = normalizeSettings(state);
  const groups = [];
  if (normalized.mode === 'shared') {
    for (const entry of Object.values(normalized.sessions)) {
      if (!entry || !entry.ids || typeof entry.ids !== 'object') continue;
      const ids = Array.from(new Set(Object.values(entry.ids).map((v) => String(v || '').trim()).filter(validSessionId)));
      if (ids.length >= 2) groups.push(ids);
    }
  }
  const payload = {
    version: 1,
    mode: normalized.mode,
    activeUid: normalized.mode === 'shared' ? normalized.activeUid : null,
    updatedAt: new Date().toISOString(),
    groups,
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  replaceFileWithRetry(file, JSON.stringify(payload, null, 2) + '\n', 0o600);
  return payload;
}

function readJournal(backupRoot) {
  try {
    const file = journalFilePath(backupRoot);
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

function writeJournal(backupRoot, journal) {
  const file = journalFilePath(backupRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  replaceFileWithRetry(file, JSON.stringify(journal, null, 2) + '\n', 0o600);
}

function removeJournal(backupRoot) {
  try {
    const file = journalFilePath(backupRoot);
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch (_) {}
}

function renameWithRetry(src, dst, options = {}) {
  const fileSystem = options.fs || fs;
  const delays = options.retryDelaysMs || RETRY_DELAYS_MS;
  let lastError = null;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      fileSystem.renameSync(src, dst);
      return;
    } catch (error) {
      lastError = error;
      const retryable = WINDOWS_TRANSIENT_CODES.has(error && error.code);
      if (!retryable || attempt === delays.length) break;
      sleepSync(delays[attempt]);
    }
  }
  throw lastError;
}

function copyTreeSync(src, dst) {
  const stat = fs.lstatSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyTreeSync(path.join(src, entry), path.join(dst, entry));
    }
    return;
  }
  if (stat.isFile()) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

function pathSizeSync(target) {
  let stat;
  try { stat = fs.lstatSync(target); } catch (_) { return 0; }
  if (stat.isSymbolicLink()) return 0;
  if (stat.isFile()) return stat.size;
  if (!stat.isDirectory()) return 0;
  let total = 0;
  try {
    for (const entry of fs.readdirSync(target)) {
      total += pathSizeSync(path.join(target, entry));
    }
  } catch (_) {}
  return total;
}

function moveToCollisionDir(backupRoot, targetPath, stamp) {
  const relHash = crypto.createHash('sha1').update(targetPath).digest('hex').slice(0, 10);
  const parkDir = path.join(resolveTrustedRoot(backupRoot), BACKUP_ROOT_NAME, 'collisions', `${stamp}-${relHash}`);
  fs.mkdirSync(parkDir, { recursive: true, mode: 0o700 });
  const parked = path.join(parkDir, path.basename(targetPath));
  renameWithRetry(targetPath, parked);
  return parked;
}

// ======================== 磁盘索引与 sidecar 重写 ========================

/**
 * 单次扫描 projects/ 一级子目录，索引每个 sessionId 实际落在哪些 slug 目录下。
 * 绝不只靠 slugify(cwd) 猜测，避免路径大小写或特殊字符差异漏移文件。
 */
function buildProjectsSessionIndex(dataRoot) {
  const index = new Map();
  const projects = path.join(resolveTrustedRoot(dataRoot), 'projects');
  if (!fs.existsSync(projects)) return index;
  let entries;
  try { entries = fs.readdirSync(projects, { withFileTypes: true }); } catch (_) { return index; }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const slugDir = path.join(projects, entry.name);
    let children;
    try { children = fs.readdirSync(slugDir); } catch (_) { continue; }
    for (const name of children) {
      let sid = '';
      if (name.endsWith('.jsonl')) sid = name.slice(0, -'.jsonl'.length);
      else if (name.endsWith('.meta.json')) sid = name.slice(0, -'.meta.json'.length);
      else sid = name;
      if (!validSessionId(sid)) continue;
      if (!index.has(sid)) index.set(sid, new Set());
      index.get(sid).add(entry.name);
    }
  }
  return index;
}

function collectSessionDiskItems(dataRoot, sessionId, projectsIndex) {
  const root = resolveTrustedRoot(dataRoot);
  if (!validSessionId(sessionId)) return [];
  const items = [];
  const addIfExists = (absPath, kind, rewriteType) => {
    if (!fs.existsSync(absPath)) return;
    assertNotSymlinkChain(absPath, root);
    items.push({ absPath, kind, rewriteType: rewriteType || null });
  };
  const slugs = projectsIndex && projectsIndex.get(sessionId);
  if (slugs) {
    for (const slug of slugs) {
      const slugDir = path.join(root, 'projects', slug);
      addIfExists(path.join(slugDir, `${sessionId}.jsonl`), 'direct');
      addIfExists(path.join(slugDir, sessionId), 'direct');
      addIfExists(path.join(slugDir, `${sessionId}.meta.json`), 'direct');
    }
  }
  addIfExists(path.join(root, 'workspace', 'sessions', sessionId), 'direct');
  addIfExists(path.join(root, 'tasks', sessionId), 'direct');
  addIfExists(path.join(root, 'file-history', sessionId), 'direct');
  addIfExists(path.join(root, 'plans', sessionId), 'direct');
  addIfExists(path.join(root, 'changes-detail', sessionId), 'direct');
  addIfExists(path.join(root, 'user-display', `${sessionId}.json`), 'direct');
  addIfExists(path.join(root, 'artifact-index', `${sessionId}.json`), 'sidecar', 'artifact-index');
  addIfExists(path.join(root, 'changes-index', `${sessionId}.json`), 'sidecar', 'changes-index');
  addIfExists(path.join(root, 'space-history', 'conversations', `${sessionId}.json`), 'sidecar', 'space-history-conv');
  return items;
}

function collectSpaceHistoryItems(dataRoot, spaceId) {
  const root = resolveTrustedRoot(dataRoot);
  if (!validSessionId(spaceId)) return [];
  const file = path.join(root, 'space-history', 'spaces', `${spaceId}.json`);
  if (!fs.existsSync(file)) return [];
  assertNotSymlinkChain(file, root);
  return [{ absPath: file, kind: 'sidecar', rewriteType: 'space-history-space' }];
}

function replaceAllToken(str, fromId, toId) {
  if (typeof str !== 'string' || !fromId || !str.includes(fromId)) return str;
  return str.split(fromId).join(toId);
}

function rewriteSidecarContent(rewriteType, rawText, fromId, toId, spaceIdMap) {
  let doc;
  try { doc = JSON.parse(rawText); } catch (_) { return null; }
  if (!doc || typeof doc !== 'object') return null;
  let changed = false;

  if (rewriteType === 'artifact-index') {
    if (Array.isArray(doc.artifacts)) {
      for (const item of doc.artifacts) {
        if (!item || typeof item !== 'object') continue;
        if (typeof item.uri === 'string') {
          const next = replaceAllToken(item.uri, fromId, toId);
          if (next !== item.uri) { item.uri = next; changed = true; }
        }
        if (typeof item.id === 'string') {
          const next = replaceAllToken(item.id, fromId, toId);
          if (next !== item.id) { item.id = next; changed = true; }
        }
        if (item._meta && typeof item._meta === 'object' && item._meta.ownerConversationId === fromId) {
          item._meta.ownerConversationId = toId;
          changed = true;
        }
      }
    }
  } else if (rewriteType === 'changes-index') {
    if (Array.isArray(doc.changes)) {
      for (const item of doc.changes) {
        if (!item || typeof item !== 'object') continue;
        if (item.conversationId === fromId) {
          item.conversationId = toId;
          changed = true;
        }
        if (typeof item.id === 'string' && item.id.startsWith(`${fromId},`)) {
          item.id = `${toId},${item.id.slice(fromId.length + 1)}`;
          changed = true;
        }
      }
    }
  } else if (rewriteType === 'space-history-conv') {
    if (doc.sessionId === fromId) {
      doc.sessionId = toId;
      changed = true;
    }
    if (Array.isArray(doc.spaceIdHistory) && spaceIdMap) {
      for (const entry of doc.spaceIdHistory) {
        if (!entry || typeof entry !== 'object') continue;
        const mapped = spaceIdMap.get(String(entry.spaceId || ''));
        if (mapped && mapped !== entry.spaceId) {
          entry.spaceId = mapped;
          changed = true;
        }
      }
    }
  } else if (rewriteType === 'space-history-space') {
    if (doc.spaceId === fromId) {
      doc.spaceId = toId;
      changed = true;
    }
  }

  return changed ? JSON.stringify(doc, null, 2) + '\n' : null;
}

/**
 * 批量执行两段式磁盘改名 + 小 JSON sidecar 重写，返回 undoOps 供失败或外部回滚。
 * 支持环状改名（A->B 且 B->A），并通过碰撞目录避免静默覆盖。
 */
function executeDiskRenamePlan({ backupRoot, operations, spaceIdMap, options = {} }) {
  const fileSystem = options.fs || fs;
  const failAfter = Number.isInteger(options.failAfterFileRenameCount) ? options.failAfterFileRenameCount : -1;
  const stamp = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const validOps = operations.filter((op) => op && op.src && op.dst && op.src !== op.dst && fileSystem.existsSync(op.src));
  const sourceSet = new Set(validOps.map((op) => path.resolve(op.src).toLowerCase()));
  const undoOps = [];
  const movedRecords = [];
  const sidecarBackups = [];
  const staged = [];
  let renameCount = 0;

  const rollback = () => {
    for (let i = undoOps.length - 1; i >= 0; i -= 1) {
      const u = undoOps[i];
      try {
        if (u.kind === 'restore-write') {
          replaceFileWithRetry(u.file, u.prevText, undefined, { fs: fileSystem });
        } else if (u.kind === 'rename') {
          if (fileSystem.existsSync(u.from)) renameWithRetry(u.from, u.to, { fs: fileSystem });
        } else if (u.kind === 'restore-collision') {
          if (fileSystem.existsSync(u.parked) && !fileSystem.existsSync(u.original)) {
            renameWithRetry(u.parked, u.original, { fs: fileSystem });
          }
        }
      } catch (_) {
        // 尽量回滚全部步骤
      }
    }
  };

  try {
    // 阶段 1：全部源路径先移到同目录临时名，彻底消除环状冲突（如 A->B, B->A）
    for (let i = 0; i < validOps.length; i += 1) {
      const op = validOps[i];
      const tmp = path.join(path.dirname(op.src), `__kw_tmp_${i}_${stamp}_${path.basename(op.src)}`);
      renameWithRetry(op.src, tmp, { fs: fileSystem });
      undoOps.push({ kind: 'rename', from: tmp, to: op.src });
      staged.push({ op, tmp });
      renameCount += 1;
      if (failAfter >= 0 && renameCount >= failAfter) {
        throw new Error(`模拟改名中途失败 (count=${renameCount})`);
      }
    }

    // 阶段 2：临时名移到最终目标路径；若目标残留非本轮源对象，移入碰撞备份目录
    for (const item of staged) {
      const { op, tmp } = item;
      const dstKey = path.resolve(op.dst).toLowerCase();
      if (fileSystem.existsSync(op.dst) && !sourceSet.has(dstKey)) {
        const parked = moveToCollisionDir(backupRoot, op.dst, stamp);
        undoOps.push({ kind: 'restore-collision', parked, original: op.dst });
      }
      fileSystem.mkdirSync(path.dirname(op.dst), { recursive: true });
      renameWithRetry(tmp, op.dst, { fs: fileSystem });
      undoOps.push({ kind: 'rename', from: op.dst, to: tmp });
      movedRecords.push({ src: op.src, dst: op.dst });
    }

    // 阶段 3：重写极小 JSON sidecar 的 ID 字段（.jsonl 绝不读取或重写）
    for (const op of validOps) {
      if (!op.rewriteType) continue;
      if (!fileSystem.existsSync(op.dst)) continue;
      const prevText = fileSystem.readFileSync(op.dst, 'utf8');
      const nextText = rewriteSidecarContent(op.rewriteType, prevText, op.fromId, op.toId, spaceIdMap);
      if (nextText !== null && nextText !== prevText) {
        const bkpFile = path.join(
          resolveTrustedRoot(backupRoot), BACKUP_ROOT_NAME, 'sidecar-undo',
          `${stamp}-${crypto.randomBytes(3).toString('hex')}.json`
        );
        fileSystem.mkdirSync(path.dirname(bkpFile), { recursive: true, mode: 0o700 });
        fileSystem.writeFileSync(bkpFile, prevText, 'utf8');
        sidecarBackups.push({ dst: op.dst, bkpFile });
        replaceFileWithRetry(op.dst, nextText, undefined, { fs: fileSystem });
        undoOps.push({ kind: 'restore-write', file: op.dst, prevText });
      }
    }

    return { movedRecords, sidecarBackups, rollback };
  } catch (error) {
    rollback();
    throw error;
  }
}

// ======================== SQLite 原子单事务投影 ========================

function existingTables(db) {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  return new Set(rows.map((r) => String(r.name)));
}

function getTableColumns(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => String(c.name)));
  } catch (_) {
    return new Set();
  }
}

/**
 * 在 workbuddy.db 中执行单事务两段式 ID/user_id/space_id 切换。
 * 绝不触碰 transport='cloud' 会话与分组、automations 表。
 */
function applyDbSwitchTransaction({ dbPath, toUid, sessionPairs, spacePairs, tombstoneRenameStamp }) {
  const { DatabaseSync } = loadSqlite();
  const stamp = tombstoneRenameStamp || `${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
  const db = new DatabaseSync(dbPath);
  const spaceSourceSet = new Set(spacePairs.map((p) => p.fromId));
  const sessionSourceSet = new Set(sessionPairs.map((p) => p.fromId));
  const spaceIdMap = new Map(spacePairs.map((p) => [p.fromId, p.toId]));

  try {
    const tables = existingTables(db);
    const hasSpaces = tables.has('spaces');
    const hasSpaceFolders = tables.has('space_folders');
    const hasSpaceLibFolders = tables.has('space_library_folders');
    const hasUsage = tables.has('session_usage');
    const hasInterruptions = tables.has('session_turn_interruptions');
    const hasModelSwitch = tables.has('session_model_switch_events');

    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN IMMEDIATE');

    // 1. 预检主键碰撞：目标 ID 若被非本次源集合的软删墓碑占用，先把墓碑主键改名让位；活行占用则回滚抛错
    if (hasSpaces) {
      for (const pair of spacePairs) {
        if (spaceSourceSet.has(pair.toId)) continue;
        const occupant = db.prepare('SELECT id, deleted_at, transport FROM spaces WHERE id = ?').get(pair.toId);
        if (!occupant) continue;
        if (Number(occupant.deleted_at) > 0) {
          const movedTombId = `deleted-${pair.toId}-${stamp}`;
          db.prepare('UPDATE spaces SET id = ? WHERE id = ?').run(movedTombId, pair.toId);
          if (hasSpaceFolders) db.prepare('UPDATE space_folders SET space_id = ? WHERE space_id = ?').run(movedTombId, pair.toId);
          if (hasSpaceLibFolders) db.prepare('UPDATE space_library_folders SET space_id = ? WHERE space_id = ?').run(movedTombId, pair.toId);
        } else {
          throw new Error(`目标分组 ID ${pair.toId} 已被其他活跃分组占用，已中止切换`);
        }
      }
    }

    for (const pair of sessionPairs) {
      if (sessionSourceSet.has(pair.toId)) continue;
      const occupant = db.prepare('SELECT id, deleted_at, transport FROM sessions WHERE id = ?').get(pair.toId);
      if (!occupant) continue;
      if (occupant.deleted_at !== null && Number(occupant.deleted_at) > 0) {
        const movedTombId = `deleted-${pair.toId}-${stamp}`;
        db.prepare('UPDATE sessions SET id = ? WHERE id = ?').run(movedTombId, pair.toId);
        if (hasUsage) db.prepare('UPDATE session_usage SET session_id = ? WHERE session_id = ?').run(movedTombId, pair.toId);
        if (hasInterruptions) db.prepare('UPDATE session_turn_interruptions SET session_id = ? WHERE session_id = ?').run(movedTombId, pair.toId);
        if (hasModelSwitch) db.prepare('UPDATE session_model_switch_events SET session_id = ? WHERE session_id = ?').run(movedTombId, pair.toId);
      } else {
        throw new Error(`目标会话 ID ${pair.toId} 已被其他活跃会话占用，已中止切换`);
      }
    }

    // 2. 两段式更新 spaces（含 space_folders / space_library_folders）
    if (hasSpaces && spacePairs.length) {
      const stagedSpaces = spacePairs.map((pair, idx) => ({ ...pair, tmpId: `__kw_sp_tmp_${idx}_${stamp}` }));
      for (const s of stagedSpaces) {
        db.prepare("UPDATE spaces SET id = ? WHERE id = ? AND transport = 'local'").run(s.tmpId, s.fromId);
        if (hasSpaceFolders) db.prepare('UPDATE space_folders SET space_id = ? WHERE space_id = ?').run(s.tmpId, s.fromId);
        if (hasSpaceLibFolders) db.prepare('UPDATE space_library_folders SET space_id = ? WHERE space_id = ?').run(s.tmpId, s.fromId);
      }
      for (const s of stagedSpaces) {
        db.prepare("UPDATE spaces SET id = ?, user_id = ? WHERE id = ? AND transport = 'local'").run(s.toId, toUid, s.tmpId);
        if (hasSpaceFolders) db.prepare('UPDATE space_folders SET space_id = ? WHERE space_id = ?').run(s.toId, s.tmpId);
        if (hasSpaceLibFolders) db.prepare('UPDATE space_library_folders SET space_id = ? WHERE space_id = ?').run(s.toId, s.tmpId);
      }
    }

    // 3. 两段式更新 sessions 及附属表（含 space_id 重映射）
    if (sessionPairs.length) {
      const stagedSessions = sessionPairs.map((pair, idx) => ({ ...pair, tmpId: `__kw_ss_tmp_${idx}_${stamp}` }));
      for (const s of stagedSessions) {
        db.prepare("UPDATE sessions SET id = ? WHERE id = ? AND transport = 'local'").run(s.tmpId, s.fromId);
        if (hasUsage) db.prepare('UPDATE session_usage SET session_id = ? WHERE session_id = ?').run(s.tmpId, s.fromId);
        if (hasInterruptions) db.prepare('UPDATE session_turn_interruptions SET session_id = ? WHERE session_id = ?').run(s.tmpId, s.fromId);
        if (hasModelSwitch) db.prepare('UPDATE session_model_switch_events SET session_id = ? WHERE session_id = ?').run(s.tmpId, s.fromId);
      }
      for (const s of stagedSessions) {
        const mappedSpaceId = s.spaceId && spaceIdMap.has(s.spaceId) ? spaceIdMap.get(s.spaceId) : s.spaceId;
        if (mappedSpaceId !== undefined) {
          db.prepare("UPDATE sessions SET id = ?, user_id = ?, space_id = ? WHERE id = ? AND transport = 'local'").run(s.toId, toUid, mappedSpaceId, s.tmpId);
        } else {
          db.prepare("UPDATE sessions SET id = ?, user_id = ? WHERE id = ? AND transport = 'local'").run(s.toId, toUid, s.tmpId);
        }
        if (hasUsage) db.prepare('UPDATE session_usage SET session_id = ? WHERE session_id = ?').run(s.toId, s.tmpId);
        if (hasInterruptions) db.prepare('UPDATE session_turn_interruptions SET session_id = ? WHERE session_id = ?').run(s.toId, s.tmpId);
        if (hasModelSwitch) db.prepare('UPDATE session_model_switch_events SET session_id = ?, user_id = ? WHERE session_id = ?').run(s.toId, toUid, s.tmpId);
      }
    }

    db.exec('COMMIT');
    return { spacesUpdated: spacePairs.length, sessionsUpdated: sessionPairs.length };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw error;
  } finally {
    try { db.exec('PRAGMA foreign_keys = ON'); } catch (_) {}
    db.close();
  }
}

// ======================== UI 附属缓存同步 ========================

function syncUiCaches(dataRoot, fromUid, toUid, sessionIdMap, spaceIdMap, log) {
  const root = resolveTrustedRoot(dataRoot);
  // 1. 删除目标账号陈旧的侧边栏快照，让渲染进程刷新时直接从 DB 重建
  for (const uid of [toUid]) {
    const snap = path.join(root, uid, 'sidebar-list-snapshot.json');
    try { if (fs.existsSync(snap)) fs.unlinkSync(snap); } catch (_) {}
  }

  // 2. 重映射 startup-route.json 中的 /conversation/<id>
  try {
    const fromRouteFile = path.join(root, fromUid, 'startup-route.json');
    const toRouteFile = path.join(root, toUid, 'startup-route.json');
    if (fs.existsSync(fromRouteFile)) {
      const route = JSON.parse(fs.readFileSync(fromRouteFile, 'utf8'));
      const m = /^\/conversation\/([^/?#]+)(.*)$/.exec(String(route && route.path || ''));
      if (m && sessionIdMap.has(m[1])) {
        const nextRoute = { ...route, path: `/conversation/${sessionIdMap.get(m[1])}${m[2] || ''}`, savedAt: Date.now() };
        fs.mkdirSync(path.dirname(toRouteFile), { recursive: true });
        replaceFileWithRetry(toRouteFile, JSON.stringify(nextRoute), 0o600);
      } else if (fs.existsSync(toRouteFile)) {
        try { fs.unlinkSync(toRouteFile); } catch (_) {}
      }
    }
  } catch (e) {
    if (log) log(`[shared-sessions] startup-route 同步跳过: ${e.message}`);
  }

  // 3. 同步 storage/user-<uid>-personal/scoped/*/conversation-list.json 与 conversationContextUsage.json
  try {
    const fromScopedRoot = path.join(root, 'storage', `user-${fromUid}-personal`, 'scoped');
    const toScopedRoot = path.join(root, 'storage', `user-${toUid}-personal`, 'scoped');
    if (!fs.existsSync(fromScopedRoot)) return;
    for (const entry of fs.readdirSync(fromScopedRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const fromDir = path.join(fromScopedRoot, entry.name);
      const toDir = path.join(toScopedRoot, entry.name);

      // 3a. space-order:v1
      const fromListFile = path.join(fromDir, 'conversation-list.json');
      if (fs.existsSync(fromListFile)) {
        try {
          const fromDoc = JSON.parse(fs.readFileSync(fromListFile, 'utf8'));
          if (fromDoc && Array.isArray(fromDoc['space-order:v1'])) {
            const toListFile = path.join(toDir, 'conversation-list.json');
            let toDoc = {};
            try { if (fs.existsSync(toListFile)) toDoc = JSON.parse(fs.readFileSync(toListFile, 'utf8')) || {}; } catch (_) {}
            toDoc['space-order:v1'] = fromDoc['space-order:v1'].map((item) => {
              const s = String(item || '');
              if (s.startsWith('space:')) {
                const rawSpId = s.slice('space:'.length);
                return 'space:' + (spaceIdMap.get(rawSpId) || rawSpId);
              }
              return item;
            });
            fs.mkdirSync(toDir, { recursive: true });
            replaceFileWithRetry(toListFile, JSON.stringify(toDoc, null, 2), 0o600);
          }
        } catch (_) {}
      }

      // 3b. conversationContextUsage.json
      const fromUsageFile = path.join(fromDir, 'conversationContextUsage.json');
      if (fs.existsSync(fromUsageFile)) {
        try {
          const fromUsage = JSON.parse(fs.readFileSync(fromUsageFile, 'utf8'));
          if (fromUsage && typeof fromUsage === 'object' && !Array.isArray(fromUsage)) {
            const toUsageFile = path.join(toDir, 'conversationContextUsage.json');
            let toUsage = {};
            try { if (fs.existsSync(toUsageFile)) toUsage = JSON.parse(fs.readFileSync(toUsageFile, 'utf8')) || {}; } catch (_) {}
            let updated = false;
            for (const [k, v] of Object.entries(fromUsage)) {
              const mappedId = sessionIdMap.get(k);
              if (mappedId) {
                toUsage[mappedId] = v;
                updated = true;
              }
            }
            if (updated) {
              fs.mkdirSync(toDir, { recursive: true });
              replaceFileWithRetry(toUsageFile, JSON.stringify(toUsage, null, 2), 0o600);
            }
          }
        } catch (_) {}
      }
    }
  } catch (e) {
    if (log) log(`[shared-sessions] UI 缓存同步跳过: ${e.message}`);
  }
}

// ======================== WAL 恢复日志与切号自愈 ========================

/**
 * 恢复上次未完成的共享会话切换：
 *   - stage='files'：DB 未提交，逆序还原已改名文件与 sidecar 备份；
 *   - stage='db'：磁盘文件已全部改完，检查 DB 是否仍留有 fromId，若是则补提交 DB 事务并更新 activeUid。
 */
function recoverInterruptedSwitch({ dataRoot, backupRoot, dbPath, log = () => {} }) {
  const journal = readJournal(backupRoot);
  if (!journal) return { recovered: false };
  const targetDb = dbPath || path.join(resolveTrustedRoot(dataRoot), 'workbuddy.db');

  try {
    if (journal.stage === 'files') {
      if (Array.isArray(journal.sidecarBackups)) {
        for (const sb of journal.sidecarBackups) {
          if (sb && sb.bkpFile && fs.existsSync(sb.bkpFile)) {
            replaceFileWithRetry(sb.dst, fs.readFileSync(sb.bkpFile, 'utf8'));
          }
        }
      }
      if (Array.isArray(journal.movedRecords)) {
        for (let i = journal.movedRecords.length - 1; i >= 0; i -= 1) {
          const rec = journal.movedRecords[i];
          if (rec && rec.dst && rec.src && fs.existsSync(rec.dst) && !fs.existsSync(rec.src)) {
            renameWithRetry(rec.dst, rec.src);
          }
        }
      }
      removeJournal(backupRoot);
      log('[shared-sessions] 已回滚上次中断的文件改名事务');
      return { recovered: true, stage: 'files' };
    }

    if (journal.stage === 'db') {
      const sessionPairs = Array.isArray(journal.sessionPairs) ? journal.sessionPairs : [];
      const spacePairs = Array.isArray(journal.spacePairs) ? journal.spacePairs : [];
      const { DatabaseSync } = loadSqlite();
      let needDb = false;
      if (fs.existsSync(targetDb)) {
        const db = new DatabaseSync(targetDb, { readOnly: true });
        try {
          if (sessionPairs.some((p) => db.prepare("SELECT 1 FROM sessions WHERE id = ? AND user_id = ? AND transport = 'local'").get(p.fromId, journal.fromUid))) {
            needDb = true;
          }
          if (!needDb && spacePairs.some((p) => db.prepare("SELECT 1 FROM spaces WHERE id = ? AND user_id = ? AND transport = 'local'").get(p.fromId, journal.fromUid))) {
            needDb = true;
          }
        } finally {
          db.close();
        }
      }
      if (needDb) {
        applyDbSwitchTransaction({ dbPath: targetDb, toUid: journal.toUid, sessionPairs, spacePairs });
      }
      if (journal.nextState) {
        writeSharedSessionSettings(backupRoot, journal.nextState);
        writeSharedAliasesFile(dataRoot, journal.nextState);
      }
      removeJournal(backupRoot);
      log(`[shared-sessions] 已自愈上次中断的数据库投影事务（补提交=${needDb}）`);
      return { recovered: true, stage: 'db', committedDb: needDb };
    }
  } catch (error) {
    log(`[shared-sessions] 恢复中断事务失败: ${error.message}`);
    return { recovered: false, error: error.message };
  }
  removeJournal(backupRoot);
  return { recovered: false };
}

// ======================== 切号核心投影 ========================

function findLogicalByUidId(mapObj, uid, id) {
  for (const [logicalId, entry] of Object.entries(mapObj || {})) {
    if (entry && entry.ids && entry.ids[uid] === id) return logicalId;
  }
  return null;
}

function allocateUnusedId(existingSet) {
  let id;
  do { id = crypto.randomUUID(); } while (existingSet.has(id));
  existingSet.add(id);
  return id;
}

/**
 * 在切号缝隙执行单份共享会话投影：sourceUid -> toUid
 * 返回 { changed, skipped, sessionsProjected, spacesProjected, sessionIdMap, spaceIdMap, rollback }
 */
function projectSwitch({ dataRoot, backupRoot, fromUid, toUid, accounts = [], dbPath, log = () => {}, options = {} }) {
  const root = resolveTrustedRoot(dataRoot);
  const targetDb = dbPath || path.join(root, 'workbuddy.db');
  recoverInterruptedSwitch({ dataRoot: root, backupRoot, dbPath: targetDb, log });

  const state = readSharedSessionSettings(backupRoot);
  if (state.mode !== 'shared') return { skipped: true, reason: 'not-shared' };
  const target = String(toUid || '').trim();
  if (!validUid(target) || !isMemberAccount(state, target)) return { skipped: true, reason: 'target-not-member' };
  if (isEnterpriseScopedAccount(accounts, target)) return { skipped: true, reason: 'target-enterprise' };

  // 如果用户之前在官方界面手动切过号，state.activeUid 才是磁盘上唯一一份数据的真实持有者
  let source = String(fromUid || '').trim();
  if (!validUid(source) || !isMemberAccount(state, source) || source !== state.activeUid) {
    source = state.activeUid && isMemberAccount(state, state.activeUid) ? state.activeUid : source;
  }
  if (!validUid(source) || !isMemberAccount(state, source)) return { skipped: true, reason: 'source-not-member' };
  if (source === target) return { skipped: true, reason: 'same-account' };
  if (!fs.existsSync(targetDb)) return { skipped: true, reason: 'db-missing' };

  const { DatabaseSync } = loadSqlite();
  const readDb = new DatabaseSync(targetDb, { readOnly: true });
  let localSpaces = [];
  let localSessions = [];
  try {
    const tables = existingTables(readDb);
    if (tables.has('spaces')) {
      localSpaces = readDb.prepare(
        "SELECT id, user_id, primary_folder_path, create_folder_path, deleted_at FROM spaces WHERE user_id = ? AND transport = 'local' AND (deleted_at IS NULL OR deleted_at <= 0)"
      ).all(source);
    }
    localSessions = readDb.prepare(
      "SELECT id, user_id, cwd, space_id, updated_at, deleted_at FROM sessions WHERE user_id = ? AND transport = 'local' AND deleted_at IS NULL"
    ).all(source);
  } finally {
    readDb.close();
  }

  // 若 source 下没有任何活跃本地会话/分组，仍需确认是否要推进 activeUid（避免卡在空账号上）
  const nextSpaces = JSON.parse(JSON.stringify(state.spaces || {}));
  const nextSessions = JSON.parse(JSON.stringify(state.sessions || {}));
  const usedSpaceIds = new Set();
  const usedSessionIds = new Set();
  for (const e of Object.values(nextSpaces)) if (e && e.ids) for (const v of Object.values(e.ids)) usedSpaceIds.add(String(v));
  for (const e of Object.values(nextSessions)) if (e && e.ids) for (const v of Object.values(e.ids)) usedSessionIds.add(String(v));

  const spacePairs = [];
  const spaceIdMap = new Map();
  const aliveSpaceLogicals = new Set();
  for (const row of localSpaces) {
    const fromId = String(row.id);
    usedSpaceIds.add(fromId);
    let logicalId = findLogicalByUidId(nextSpaces, source, fromId);
    if (!logicalId) {
      logicalId = `sp_${crypto.randomUUID()}`;
      nextSpaces[logicalId] = { ids: { [source]: fromId }, primaryPath: String(row.primary_folder_path || row.create_folder_path || '') };
    } else if (row.primary_folder_path) {
      nextSpaces[logicalId].primaryPath = String(row.primary_folder_path);
    }
    if (!nextSpaces[logicalId].ids[target]) {
      nextSpaces[logicalId].ids[target] = allocateUnusedId(usedSpaceIds);
    }
    const toId = nextSpaces[logicalId].ids[target];
    aliveSpaceLogicals.add(logicalId);
    spaceIdMap.set(fromId, toId);
    spacePairs.push({ logicalId, fromId, toId });
  }

  const sessionPairs = [];
  const sessionIdMap = new Map();
  const aliveSessionLogicals = new Set();
  for (const row of localSessions) {
    const fromId = String(row.id);
    usedSessionIds.add(fromId);
    let logicalId = findLogicalByUidId(nextSessions, source, fromId);
    if (!logicalId) {
      logicalId = `ss_${crypto.randomUUID()}`;
      nextSessions[logicalId] = { ids: { [source]: fromId }, lastCwd: String(row.cwd || ''), updatedAt: Number(row.updated_at || Date.now()) };
    } else {
      nextSessions[logicalId].lastCwd = String(row.cwd || nextSessions[logicalId].lastCwd || '');
      nextSessions[logicalId].updatedAt = Number(row.updated_at || Date.now());
    }
    if (!nextSessions[logicalId].ids[target]) {
      nextSessions[logicalId].ids[target] = allocateUnusedId(usedSessionIds);
    }
    const toId = nextSessions[logicalId].ids[target];
    aliveSessionLogicals.add(logicalId);
    sessionIdMap.set(fromId, toId);
    sessionPairs.push({
      logicalId,
      fromId,
      toId,
      spaceId: row.space_id == null ? null : String(row.space_id),
    });
  }

  // 已在当前账号被删除的会话不再保留在活跃映射表里，防止下次切回时把旧墓碑复活
  for (const logicalId of Object.keys(nextSessions)) {
    if (!aliveSessionLogicals.has(logicalId)) delete nextSessions[logicalId];
  }
  for (const logicalId of Object.keys(nextSpaces)) {
    if (!aliveSpaceLogicals.has(logicalId)) delete nextSpaces[logicalId];
  }

  // 构建磁盘改名计划（覆盖全部本地会话路径与 space-history）
  const projectsIndex = buildProjectsSessionIndex(root);
  const diskOps = [];
  for (const pair of sessionPairs) {
    if (pair.fromId === pair.toId) continue;
    for (const item of collectSessionDiskItems(root, pair.fromId, projectsIndex)) {
      const dstName = path.basename(item.absPath).split(pair.fromId).join(pair.toId);
      const dst = path.join(path.dirname(item.absPath), dstName);
      diskOps.push({ src: item.absPath, dst, fromId: pair.fromId, toId: pair.toId, rewriteType: item.rewriteType });
    }
  }
  for (const pair of spacePairs) {
    if (pair.fromId === pair.toId) continue;
    for (const item of collectSpaceHistoryItems(root, pair.fromId)) {
      const dst = path.join(path.dirname(item.absPath), `${pair.toId}.json`);
      diskOps.push({ src: item.absPath, dst, fromId: pair.fromId, toId: pair.toId, rewriteType: item.rewriteType });
    }
  }

  const nextState = {
    ...state,
    activeUid: target,
    sessions: nextSessions,
    spaces: nextSpaces,
  };

  // 先落 journal (stage='files')
  writeJournal(backupRoot, {
    version: 1,
    stage: 'files',
    fromUid: source,
    toUid: target,
    startedAt: Date.now(),
    movedRecords: [],
    sidecarBackups: [],
    sessionPairs,
    spacePairs,
    nextState,
  });

  let diskResult;
  try {
    diskResult = executeDiskRenamePlan({ backupRoot, operations: diskOps, spaceIdMap, options });
  } catch (error) {
    removeJournal(backupRoot);
    throw error;
  }

  // 文件改完，推进 journal -> stage='db'（此时若断电/崩溃，下次启动会补提交 DB）
  writeJournal(backupRoot, {
    version: 1,
    stage: 'db',
    fromUid: source,
    toUid: target,
    startedAt: Date.now(),
    movedRecords: diskResult.movedRecords,
    sidecarBackups: diskResult.sidecarBackups,
    sessionPairs,
    spacePairs,
    nextState,
  });

  try {
    applyDbSwitchTransaction({ dbPath: targetDb, toUid: target, sessionPairs, spacePairs });
  } catch (error) {
    diskResult.rollback();
    removeJournal(backupRoot);
    throw error;
  }

  syncUiCaches(root, source, target, sessionIdMap, spaceIdMap, log);
  writeSharedSessionSettings(backupRoot, nextState);
  writeSharedAliasesFile(root, nextState);
  removeJournal(backupRoot);

  // 提供 rollback()：若随后的 switchTo 写登录凭据失败，可一键反向投影回 source
  const rollback = () => {
    const revSessionPairs = sessionPairs.map((p) => ({
      logicalId: p.logicalId,
      fromId: p.toId,
      toId: p.fromId,
      spaceId: p.spaceId && spaceIdMap.has(p.spaceId) ? spaceIdMap.get(p.spaceId) : p.spaceId,
    }));
    const revSpacePairs = spacePairs.map((p) => ({ logicalId: p.logicalId, fromId: p.toId, toId: p.fromId }));
    const revSpaceMap = new Map(revSpacePairs.map((p) => [p.fromId, p.toId]));
    applyDbSwitchTransaction({ dbPath: targetDb, toUid: source, sessionPairs: revSessionPairs, spacePairs: revSpacePairs });
    diskResult.rollback();
    syncUiCaches(root, target, source, new Map(revSessionPairs.map((p) => [p.fromId, p.toId])), revSpaceMap, log);
    writeSharedSessionSettings(backupRoot, state);
    writeSharedAliasesFile(root, state);
  };

  log(`[shared-sessions] 已投影 ${source.slice(0, 8)} -> ${target.slice(0, 8)}：会话 ${sessionPairs.length} / 分组 ${spacePairs.length} / 磁盘项 ${diskResult.movedRecords.length}`);
  return {
    skipped: false,
    changed: true,
    fromUid: source,
    toUid: target,
    sessionsProjected: sessionPairs.length,
    spacesProjected: spacePairs.length,
    diskItemsRenamed: diskResult.movedRecords.length,
    sessionIdMap,
    spaceIdMap,
    rollback,
  };
}

function collectMappedSessionIds(backupRoot, deletedIds) {
  const targets = new Set((Array.isArray(deletedIds) ? deletedIds : []).map((x) => String(x || '').trim()).filter(Boolean));
  if (!targets.size) return [];
  const state = readSharedSessionSettings(backupRoot);
  const collected = new Set(targets);
  if (state.mode === 'shared') {
    for (const entry of Object.values(state.sessions || {})) {
      const ids = entry && entry.ids ? Object.values(entry.ids).map((id) => String(id || '').trim()).filter(Boolean) : [];
      if (ids.some((id) => targets.has(id))) {
        for (const id of ids) collected.add(id);
      }
    }
  }
  return Array.from(collected);
}

function removeDeletedSessions(backupRoot, dataRoot, deletedIds) {
  const state = readSharedSessionSettings(backupRoot);
  if (state.mode !== 'shared') return false;
  const targets = new Set((Array.isArray(deletedIds) ? deletedIds : []).map((x) => String(x || '').trim()).filter(Boolean));
  if (!targets.size) return false;
  let removed = 0;
  for (const [logicalId, entry] of Object.entries(state.sessions || {})) {
    const ids = entry && entry.ids ? Object.values(entry.ids) : [];
    if (ids.some((id) => targets.has(String(id)))) {
      delete state.sessions[logicalId];
      removed += 1;
    }
  }
  if (!removed) return false;
  writeSharedSessionSettings(backupRoot, state);
  if (dataRoot) writeSharedAliasesFile(dataRoot, state);
  return true;
}

// ======================== 历史双份收敛迁移 ========================

function normalizeCwdKey(cwd) {
  return String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '').trim().toLowerCase();
}

function sessionDiskBytes(dataRoot, sessionId, projectsIndex) {
  return collectSessionDiskItems(dataRoot, sessionId, projectsIndex).reduce((sum, it) => sum + pathSizeSync(it.absPath), 0);
}

/**
 * 对比一对同血缘会话，返回胜出者与是否真分叉
 *   - conflict：两条都保留（绝不丢任何一侧消息）
 *   - keep-a / keep-b：保留内容更全或较新的一方，另一方移入备份目录
 */
function getTranscriptStatFromIndex(dataRoot, sessionId, projectsIndex) {
  if (!projectsIndex || !validSessionId(sessionId)) return null;
  const slugs = projectsIndex.get(sessionId);
  if (!slugs) return null;
  for (const slug of slugs) {
    const absPath = path.join(dataRoot, 'projects', slug, `${sessionId}.jsonl`);
    try {
      const stat = fs.lstatSync(absPath);
      if (!stat.isSymbolicLink() && stat.isFile() && stat.size > 0) {
        return { absPath, size: stat.size, mtimeMs: stat.mtimeMs };
      }
    } catch (_) { /* 换下一个项目目录 */ }
  }
  return null;
}

function buildSessionRowRevision(row) {
  return JSON.stringify([
    row.id,
    row.user_id,
    Number(row.updated_at || 0),
    Number(row.last_activity_at || 0),
    String(row.status || ''),
    String(row.title || ''),
    String(row.custom_title || ''),
  ]);
}

function readDivergedIdSet(backupRoot) {
  const out = new Set();
  if (!backupRoot) return out;
  try {
    const file = path.join(resolveTrustedRoot(backupRoot), 'session-diverged.json');
    if (!fs.existsSync(file)) return out;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const entries = raw && raw.entries && typeof raw.entries === 'object' ? Object.values(raw.entries) : [];
    for (const item of entries) {
      if (!item || typeof item !== 'object') continue;
      if (item.lineageId) out.add(String(item.lineageId));
      if (item.sourceId) out.add(String(item.sourceId));
      if (item.targetId) out.add(String(item.targetId));
    }
  } catch (_) {}
  return out;
}

function tryFastPairDecision({ dataRoot, rowA, rowB, currentUid, lineageId, metaAutoCopy, projectsIndex, divergedSet }) {
  if (!lineageId || !metaAutoCopy || !metaAutoCopy.copies || typeof metaAutoCopy.copies !== 'object') return null;
  if (divergedSet && (divergedSet.has(lineageId) || divergedSet.has(String(rowA.id)) || divergedSet.has(String(rowB.id)))) {
    return null;
  }
  const copies = metaAutoCopy.copies;
  const revA = buildSessionRowRevision(rowA);
  const revB = buildSessionRowRevision(rowB);
  const recAtoB = copies[JSON.stringify([lineageId, rowB.user_id])];
  const recBtoA = copies[JSON.stringify([lineageId, rowA.user_id])];
  const hitAtoB = !!(recAtoB && recAtoB.targetId === rowB.id && recAtoB.targetRevision === revB && (recAtoB.sourceRevision === revA || (recAtoB.sourceRevisions && recAtoB.sourceRevisions[rowA.user_id] === revA)));
  const hitBtoA = !!(recBtoA && recBtoA.targetId === rowA.id && recBtoA.targetRevision === revA && (recBtoA.sourceRevision === revB || (recBtoA.sourceRevisions && recBtoA.sourceRevisions[rowB.user_id] === revB)));
  const bothTargetMatch = !!(recAtoB && recBtoA && recAtoB.targetId === rowB.id && recAtoB.targetRevision === revB && recBtoA.targetId === rowA.id && recBtoA.targetRevision === revA);
  if (!hitAtoB && !hitBtoA && !bothTargetMatch) return null;
  const stA = getTranscriptStatFromIndex(dataRoot, rowA.id, projectsIndex);
  const stB = getTranscriptStatFromIndex(dataRoot, rowB.id, projectsIndex);
  if (!stA || !stB || stA.size !== stB.size) return null;
  if (rowA.user_id === currentUid) return { kind: 'keep-a', reason: 'autocopy-verified-same' };
  if (rowB.user_id === currentUid) return { kind: 'keep-b', reason: 'autocopy-verified-same' };
  return Number(rowA.updated_at || 0) >= Number(rowB.updated_at || 0)
    ? { kind: 'keep-a', reason: 'autocopy-verified-same' }
    : { kind: 'keep-b', reason: 'autocopy-verified-same' };
}

function decideByTranscriptPresence(dataRoot, rowA, rowB, currentUid, projectsIndex) {
  const hasA = projectsIndex ? !!getTranscriptStatFromIndex(dataRoot, rowA.id, projectsIndex) : sessionSync.hasSessionTranscript(dataRoot, rowA.id);
  const hasB = projectsIndex ? !!getTranscriptStatFromIndex(dataRoot, rowB.id, projectsIndex) : sessionSync.hasSessionTranscript(dataRoot, rowB.id);
  if (hasA && !hasB) return { kind: 'keep-a', reason: 'b-empty-shell' };
  if (!hasA && hasB) return { kind: 'keep-b', reason: 'a-empty-shell' };
  if (!hasA && !hasB) {
    if (rowA.user_id === currentUid) return { kind: 'keep-a', reason: 'both-empty-prefer-current' };
    if (rowB.user_id === currentUid) return { kind: 'keep-b', reason: 'both-empty-prefer-current' };
    return Number(rowA.updated_at || 0) >= Number(rowB.updated_at || 0)
      ? { kind: 'keep-a', reason: 'both-empty-newer' }
      : { kind: 'keep-b', reason: 'both-empty-newer' };
  }
  return null;
}

function decideFromSnapshots(snapA, snapB, rowA, rowB, currentUid) {
  const cmp = sessionSync.compareSnapshots(snapA, snapB);
  if (cmp.kind === 'conflict') return { kind: 'conflict', reason: 'content-diverged' };
  if (cmp.kind === 'left-extends') return { kind: 'keep-a', reason: 'a-extends' };
  if (cmp.kind === 'right-extends') return { kind: 'keep-b', reason: 'b-extends' };
  // 内容一致：优先保留当前账号那一份（减少磁盘改名与云端抖动）
  if (rowA.user_id === currentUid) return { kind: 'keep-a', reason: 'same-prefer-current' };
  if (rowB.user_id === currentUid) return { kind: 'keep-b', reason: 'same-prefer-current' };
  return Number(rowA.updated_at || 0) >= Number(rowB.updated_at || 0)
    ? { kind: 'keep-a', reason: 'same-newer' }
    : { kind: 'keep-b', reason: 'same-newer' };
}

/**
 * 对比一对同血缘会话，返回胜出者与是否真分叉
 *   - conflict：两条都保留（绝不丢任何一侧消息）
 *   - keep-a / keep-b：保留内容更全或较新的一方，另一方移入备份目录
 */
function pickPairWinner(dataRoot, rowA, rowB, currentUid, ctx = {}) {
  const presence = decideByTranscriptPresence(dataRoot, rowA, rowB, currentUid, ctx.projectsIndex || null);
  if (presence) return presence;
  const fast = tryFastPairDecision({
    dataRoot,
    rowA,
    rowB,
    currentUid,
    lineageId: ctx.lineageId || null,
    metaAutoCopy: ctx.metaAutoCopy || null,
    projectsIndex: ctx.projectsIndex || null,
    divergedSet: ctx.divergedSet || null,
  });
  if (fast) return fast;
  try {
    const syncCache = ctx.syncCache || null;
    const snapA = sessionSync.readSnapshot(dataRoot, rowA.id, [rowB.id], syncCache);
    const snapB = sessionSync.readSnapshot(dataRoot, rowB.id, [rowA.id], syncCache);
    return decideFromSnapshots(snapA, snapB, rowA, rowB, currentUid);
  } catch (error) {
    // 任意快照解析异常一律按保守处理：两条都保留，绝不丢数据
    return { kind: 'conflict', reason: `snapshot-error:${error.message}` };
  }
}

async function pickPairWinnerAsync(dataRoot, rowA, rowB, currentUid, ctx = {}) {
  const presence = decideByTranscriptPresence(dataRoot, rowA, rowB, currentUid, ctx.projectsIndex || null);
  if (presence) return presence;
  const fast = tryFastPairDecision({
    dataRoot,
    rowA,
    rowB,
    currentUid,
    lineageId: ctx.lineageId || null,
    metaAutoCopy: ctx.metaAutoCopy || null,
    projectsIndex: ctx.projectsIndex || null,
    divergedSet: ctx.divergedSet || null,
  });
  if (fast) return fast;
  try {
    const syncCache = ctx.syncCache || null;
    const [snapA, snapB] = await Promise.all([
      sessionSync.readSnapshotAsync(dataRoot, rowA.id, [rowB.id], syncCache),
      sessionSync.readSnapshotAsync(dataRoot, rowB.id, [rowA.id], syncCache),
    ]);
    return decideFromSnapshots(snapA, snapB, rowA, rowB, currentUid);
  } catch (error) {
    // 任意快照解析异常一律按保守处理：两条都保留，绝不丢数据
    return { kind: 'conflict', reason: `snapshot-error:${error.message}` };
  }
}

function prepareMigrationPlanInputs({ dataRoot, backupRoot, currentUid, accounts = [], metaAutoCopy = null, dbPath }) {
  const root = resolveTrustedRoot(dataRoot);
  const targetDb = dbPath || path.join(root, 'workbuddy.db');
  const memberUids = eligibleMemberUids(accounts, currentUid);
  const excludedAccounts = (Array.isArray(accounts) ? accounts : [])
    .filter((a) => a && isEnterpriseScopedAccount(accounts, a.uid))
    .map((a) => ({ uid: String(a.uid), nickname: String(a.nickname || a.uid) }));

  if (!validUid(currentUid) || !memberUids.includes(currentUid)) {
    throw new Error('当前账号不是可加入共享池的个人账号');
  }
  if (memberUids.length < 2) {
    throw new Error('至少需要 2 个已保存的个人账号才能开启共享会话');
  }
  if (!fs.existsSync(targetDb)) {
    throw new Error('找不到 workbuddy.db');
  }

  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(targetDb, { readOnly: true });
  let aliveSessions = [];
  let aliveSpaces = [];
  let foldersBySpace = new Map();
  try {
    const tables = existingTables(db);
    const placeholders = memberUids.map(() => '?').join(',');
    aliveSessions = db.prepare(
      `SELECT id, cwd, user_id, title, custom_title, space_id, status, updated_at, last_activity_at, created_at, deleted_at FROM sessions WHERE transport = 'local' AND deleted_at IS NULL AND user_id IN (${placeholders}) ORDER BY created_at ASC`
    ).all(...memberUids).map((r) => ({ ...r }));

    if (tables.has('spaces')) {
      aliveSpaces = db.prepare(
        `SELECT * FROM spaces WHERE transport = 'local' AND (deleted_at IS NULL OR deleted_at <= 0) AND user_id IN (${placeholders})`
      ).all(...memberUids).map((r) => ({ ...r }));
      if (tables.has('space_folders')) {
        for (const f of db.prepare('SELECT * FROM space_folders').all()) {
          const spId = String(f.space_id);
          if (!foldersBySpace.has(spId)) foldersBySpace.set(spId, []);
          foldersBySpace.get(spId).push({ path: f.path, sortOrder: f.sort_order });
        }
      }
    }
  } finally {
    db.close();
  }

  // 1. 分组（spaces）按目录路径配对合并（复用 session-space-sync.matchSpaces）
  const spacesByUid = new Map(memberUids.map((u) => [u, []]));
  for (const row of aliveSpaces) {
    const norm = spaceSync.normalizeSpace(row, foldersBySpace.get(String(row.id)) || []);
    norm.rawRow = row;
    spacesByUid.get(String(row.user_id)).push(norm);
  }
  const spaceGroups = [];
  const primarySpaces = spacesByUid.get(currentUid) || [];
  for (const sp of primarySpaces) {
    spaceGroups.push({
      logicalId: `sp_${crypto.randomUUID()}`,
      ids: { [currentUid]: sp.id },
      winner: sp.rawRow,
      duplicates: [],
      primaryPath: sp.primaryFolderPath || sp.createFolderPath || '',
      mergedMeta: sp,
    });
  }
  for (const uid of memberUids) {
    if (uid === currentUid) continue;
    const otherList = spacesByUid.get(uid) || [];
    const currentNorms = spaceGroups.map((g) => g.mergedMeta);
    const matched = spaceSync.matchSpaces(currentNorms, otherList);
    for (const pair of matched.pairs) {
      const grp = spaceGroups.find((g) => g.mergedMeta === pair.a);
      if (!grp) continue;
      grp.ids[uid] = pair.b.id;
      if (pair.b.rawRow.id !== grp.winner.id) grp.duplicates.push(pair.b.rawRow);
      // 合并元数据：取 updatedAt 较新的一侧，folders 取并集
      if (Number(pair.b.updatedAt || 0) > Number(grp.mergedMeta.updatedAt || 0)) {
        grp.mergedMeta.name = pair.b.name || grp.mergedMeta.name;
        grp.mergedMeta.pinned = pair.b.pinned;
      }
      const folderMap = new Map();
      for (const f of [...(grp.mergedMeta.folders || []), ...(pair.b.folders || [])]) {
        folderMap.set(f.path, f);
      }
      grp.mergedMeta.folders = Array.from(folderMap.values());
    }
    for (const onlyOther of matched.onlyB) {
      spaceGroups.push({
        logicalId: `sp_${crypto.randomUUID()}`,
        ids: { [uid]: onlyOther.id },
        winner: onlyOther.rawRow,
        duplicates: [],
        primaryPath: onlyOther.primaryFolderPath || onlyOther.createFolderPath || '',
        mergedMeta: onlyOther,
      });
    }
  }
  const spaceLookup = new Map();
  for (const grp of spaceGroups) {
    for (const uid of memberUids) {
      if (!grp.ids[uid]) grp.ids[uid] = crypto.randomUUID();
      spaceLookup.set(grp.ids[uid], grp);
    }
  }

  // 2. 准备会话索引与血缘分组
  const projectsIndex = buildProjectsSessionIndex(root);
  const divergedSet = readDivergedIdSet(backupRoot);
  const usedSessionIds = new Set(aliveSessions.map((r) => String(r.id)));
  const sessionIndex = (metaAutoCopy && metaAutoCopy.sessionIndex) || {};
  const lineages = (metaAutoCopy && metaAutoCopy.sessions) || {};
  const lineageMembersById = new Map();
  for (const row of aliveSessions) {
    const lid = sessionIndex[row.user_id] && sessionIndex[row.user_id][row.id];
    if (!lid || !lineages[lid]) continue;
    if (!lineageMembersById.has(lid)) lineageMembersById.set(lid, []);
    lineageMembersById.get(lid).push(row);
  }

  return {
    root,
    targetDb,
    currentUid,
    memberUids,
    excludedAccounts,
    aliveSessions,
    projectsIndex,
    divergedSet,
    metaAutoCopy,
    spaceGroups,
    spaceLookup,
    usedSessionIds,
    lineageMembersById,
    stats: {
      paired: 0,
      kept: 0,
      unique: 0,
      conflictsKeptBoth: 0,
      spacesMerged: 0,
      archivedDuplicates: 0,
      estimatedSavedBytes: 0,
    },
  };
}

function collectDistinctGroupRows(groupRows, currentUid) {
  const byUid = new Map();
  for (const r of groupRows) {
    if (!byUid.has(r.user_id)) byUid.set(r.user_id, r);
    else if (Number(r.updated_at || 0) > Number(byUid.get(r.user_id).updated_at || 0)) {
      // 同账号内有重复行，也标记为 conflict 双留以防误删
      byUid.set(`${r.user_id}#dup#${r.id}`, r);
    }
  }
  const distinctRows = Array.from(byUid.values());
  if (distinctRows.length <= 1) return null;
  distinctRows.sort((a, b) => (a.user_id === currentUid ? -1 : b.user_id === currentUid ? 1 : 0));
  return distinctRows;
}

function buildFallbackBuckets(aliveSessions, consumed) {
  const buckets = new Map();
  for (const row of aliveSessions) {
    if (consumed.has(`${row.user_id}|${row.id}`)) continue;
    const title = String(row.custom_title || row.title || '').trim().toLowerCase();
    const key = `${normalizeCwdKey(row.cwd)}|${title}`;
    if (!title) continue;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(row);
  }
  const out = [];
  for (const rows of buckets.values()) {
    const uids = new Set(rows.map((r) => r.user_id));
    if (uids.size >= 2) out.push(rows);
  }
  return out;
}

function finalizeGroupResult(groupRows, winner, duplicates, ids, conflictKeep, inputs, consumed, sessionEntries, reserveId) {
  for (const r of groupRows) consumed.add(`${r.user_id}|${r.id}`);
  for (const uid of inputs.memberUids) {
    if (!ids[uid]) ids[uid] = reserveId();
  }
  sessionEntries.push({
    logicalId: `ss_${crypto.randomUUID()}`,
    winner,
    duplicates,
    ids,
    kind: duplicates.length ? 'paired' : (conflictKeep.length ? 'conflict-kept' : 'unique'),
  });
  if (duplicates.length) inputs.stats.paired += 1;
  else if (!conflictKeep.length) inputs.stats.unique += 1;
  inputs.stats.kept += 1;
  for (const dup of duplicates) {
    inputs.stats.archivedDuplicates += 1;
    inputs.stats.estimatedSavedBytes += sessionDiskBytes(inputs.root, dup.id, inputs.projectsIndex);
  }
  for (const extra of conflictKeep) {
    const extraIds = { [extra.user_id]: extra.id };
    for (const uid of inputs.memberUids) {
      if (!extraIds[uid]) extraIds[uid] = reserveId();
    }
    sessionEntries.push({ logicalId: `ss_${crypto.randomUUID()}`, winner: extra, duplicates: [], ids: extraIds, kind: 'conflict-kept' });
    inputs.stats.conflictsKeptBoth += 1;
    inputs.stats.kept += 1;
  }
}

function finalizeRemainingSessions(inputs, consumed, sessionEntries, reserveId) {
  for (const row of inputs.aliveSessions) {
    if (consumed.has(`${row.user_id}|${row.id}`)) continue;
    consumed.add(`${row.user_id}|${row.id}`);
    const ids = { [row.user_id]: row.id };
    for (const uid of inputs.memberUids) {
      if (!ids[uid]) ids[uid] = reserveId();
    }
    sessionEntries.push({ logicalId: `ss_${crypto.randomUUID()}`, winner: row, duplicates: [], ids, kind: 'unique' });
    inputs.stats.unique += 1;
    inputs.stats.kept += 1;
  }
  inputs.stats.spacesMerged = inputs.spaceGroups.filter((g) => g.duplicates.length > 0).length;
  return {
    root: inputs.root,
    targetDb: inputs.targetDb,
    currentUid: inputs.currentUid,
    memberUids: inputs.memberUids,
    excludedAccounts: inputs.excludedAccounts,
    projectsIndex: inputs.projectsIndex,
    spaceGroups: inputs.spaceGroups,
    spaceLookup: inputs.spaceLookup,
    sessionEntries,
    stats: inputs.stats,
  };
}

function buildMigrationPlan({ dataRoot, backupRoot = null, currentUid, accounts = [], metaAutoCopy = null, dbPath, syncCache = null }) {
  const inputs = prepareMigrationPlanInputs({ dataRoot, backupRoot, currentUid, accounts, metaAutoCopy, dbPath });
  const consumed = new Set();
  const sessionEntries = [];
  const reserveId = () => allocateUnusedId(inputs.usedSessionIds);

  const processGroupRows = (groupRows, lineageId) => {
    const distinctRows = collectDistinctGroupRows(groupRows, inputs.currentUid);
    if (!distinctRows) return;
    let winner = distinctRows[0];
    const duplicates = [];
    const ids = { [winner.user_id]: winner.id };
    const conflictKeep = [];
    for (let i = 1; i < distinctRows.length; i += 1) {
      const candidate = distinctRows[i];
      const decision = pickPairWinner(inputs.root, winner, candidate, inputs.currentUid, {
        lineageId,
        metaAutoCopy: inputs.metaAutoCopy,
        projectsIndex: inputs.projectsIndex,
        divergedSet: inputs.divergedSet,
        syncCache,
      });
      if (decision.kind === 'conflict') {
        conflictKeep.push(candidate);
      } else if (decision.kind === 'keep-b') {
        duplicates.push(winner);
        if (!ids[candidate.user_id]) ids[candidate.user_id] = candidate.id;
        winner = candidate;
      } else {
        duplicates.push(candidate);
        if (!ids[candidate.user_id]) ids[candidate.user_id] = candidate.id;
      }
    }
    finalizeGroupResult(groupRows, winner, duplicates, ids, conflictKeep, inputs, consumed, sessionEntries, reserveId);
  };

  for (const [lid, rows] of inputs.lineageMembersById) {
    processGroupRows(rows, lid);
  }
  for (const rows of buildFallbackBuckets(inputs.aliveSessions, consumed)) {
    processGroupRows(rows, null);
  }
  return finalizeRemainingSessions(inputs, consumed, sessionEntries, reserveId);
}

async function buildMigrationPlanAsync({ dataRoot, backupRoot = null, currentUid, accounts = [], metaAutoCopy = null, dbPath, syncCache = null }) {
  const inputs = prepareMigrationPlanInputs({ dataRoot, backupRoot, currentUid, accounts, metaAutoCopy, dbPath });
  const consumed = new Set();
  const sessionEntries = [];
  const reserveId = () => allocateUnusedId(inputs.usedSessionIds);
  let yieldedCounter = 0;

  const processGroupRowsAsync = async (groupRows, lineageId) => {
    const distinctRows = collectDistinctGroupRows(groupRows, inputs.currentUid);
    if (!distinctRows) return;
    let winner = distinctRows[0];
    const duplicates = [];
    const ids = { [winner.user_id]: winner.id };
    const conflictKeep = [];
    for (let i = 1; i < distinctRows.length; i += 1) {
      const candidate = distinctRows[i];
      const decision = await pickPairWinnerAsync(inputs.root, winner, candidate, inputs.currentUid, {
        lineageId,
        metaAutoCopy: inputs.metaAutoCopy,
        projectsIndex: inputs.projectsIndex,
        divergedSet: inputs.divergedSet,
        syncCache,
      });
      if (decision.kind === 'conflict') {
        conflictKeep.push(candidate);
      } else if (decision.kind === 'keep-b') {
        duplicates.push(winner);
        if (!ids[candidate.user_id]) ids[candidate.user_id] = candidate.id;
        winner = candidate;
      } else {
        duplicates.push(candidate);
        if (!ids[candidate.user_id]) ids[candidate.user_id] = candidate.id;
      }
    }
    finalizeGroupResult(groupRows, winner, duplicates, ids, conflictKeep, inputs, consumed, sessionEntries, reserveId);
    if (duplicates.length) {
      yieldedCounter += 1;
      if (yieldedCounter % 10 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
  };

  for (const [lid, rows] of inputs.lineageMembersById) {
    await processGroupRowsAsync(rows, lid);
  }
  for (const rows of buildFallbackBuckets(inputs.aliveSessions, consumed)) {
    await processGroupRowsAsync(rows, null);
  }
  return finalizeRemainingSessions(inputs, consumed, sessionEntries, reserveId);
}

function formatPreviewResponse(plan) {
  return {
    ok: true,
    currentUid: plan.currentUid,
    memberUids: plan.memberUids,
    excludedAccounts: plan.excludedAccounts,
    paired: plan.stats.paired,
    kept: plan.stats.kept,
    unique: plan.stats.unique,
    conflictsKeptBoth: plan.stats.conflictsKeptBoth,
    spacesTotal: plan.spaceGroups.length,
    spacesMerged: plan.stats.spacesMerged,
    archivedDuplicates: plan.stats.archivedDuplicates,
    estimatedSavedBytes: plan.stats.estimatedSavedBytes,
  };
}

function previewEnableSharedMode({ dataRoot, backupRoot, currentUid, accounts = [], metaAutoCopy = null, dbPath, syncCache = null }) {
  const plan = buildMigrationPlan({ dataRoot, backupRoot, currentUid, accounts, metaAutoCopy, dbPath, syncCache });
  return formatPreviewResponse(plan);
}

async function previewEnableSharedModeAsync({ dataRoot, backupRoot, currentUid, accounts = [], metaAutoCopy = null, dbPath, syncCache = null }) {
  const plan = await buildMigrationPlanAsync({ dataRoot, backupRoot, currentUid, accounts, metaAutoCopy, dbPath, syncCache });
  return formatPreviewResponse(plan);
}

function executeEnableSharedPlan({ plan, backupRoot, log = () => {}, options = {} }) {
  const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(2).toString('hex')}`;
  const backupDir = path.join(resolveTrustedRoot(backupRoot), BACKUP_ROOT_NAME, `enable-${stamp}`);
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });

  // 1. 强制热备份数据库与元数据
  const { DatabaseSync } = loadSqlite();
  const dbBak = path.join(backupDir, 'workbuddy.db');
  const bakConn = new DatabaseSync(plan.targetDb, { readOnly: true });
  try {
    bakConn.exec(`VACUUM INTO '${dbBak.replace(/'/g, "''")}'`);
  } finally {
    bakConn.close();
  }
  const metaSrc = path.join(resolveTrustedRoot(backupRoot), 'meta.json');
  if (fs.existsSync(metaSrc)) fs.copyFileSync(metaSrc, path.join(backupDir, 'meta.json'));
  const edgeSrc = path.join(plan.root, 'edge-sync-mapping-v4.db');
  if (fs.existsSync(edgeSrc)) {
    try {
      const eConn = new DatabaseSync(edgeSrc, { readOnly: true });
      try { eConn.exec(`VACUUM INTO '${path.join(backupDir, 'edge-sync-mapping-v4.db').replace(/'/g, "''")}'`); }
      finally { eConn.close(); }
    } catch (_) {}
  }

  // 2. 移出冗余会话副本到 backupDir/duplicates/<uid>/<id>/
  const archivedOps = [];
  let actualArchivedBytes = 0;
  try {
    for (const entry of plan.sessionEntries) {
      for (const dup of entry.duplicates) {
        const items = collectSessionDiskItems(plan.root, dup.id, plan.projectsIndex);
        if (!items.length) continue;
        const dupParkRoot = path.join(backupDir, 'duplicates', dup.user_id, dup.id);
        for (const item of items) {
          const rel = path.relative(plan.root, item.absPath);
          const dst = path.join(dupParkRoot, rel);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          actualArchivedBytes += pathSizeSync(item.absPath);
          renameWithRetry(item.absPath, dst);
          archivedOps.push({ src: item.absPath, dst });
        }
      }
    }

    // 3. 把需要改名的胜出者/独有会话磁盘文件改名为 currentUid 侧目标 ID
    const spaceIdMap = new Map();
    for (const grp of plan.spaceGroups) {
      spaceIdMap.set(grp.winner.id, grp.ids[plan.currentUid]);
    }
    const diskOps = [];
    for (const entry of plan.sessionEntries) {
      const fromId = entry.winner.id;
      const toId = entry.ids[plan.currentUid];
      if (fromId === toId) continue;
      for (const item of collectSessionDiskItems(plan.root, fromId, plan.projectsIndex)) {
        const dstName = path.basename(item.absPath).split(fromId).join(toId);
        const dst = path.join(path.dirname(item.absPath), dstName);
        diskOps.push({ src: item.absPath, dst, fromId, toId, rewriteType: item.rewriteType });
      }
    }
    for (const grp of plan.spaceGroups) {
      const fromId = grp.winner.id;
      const toId = grp.ids[plan.currentUid];
      if (fromId === toId) continue;
      for (const item of collectSpaceHistoryItems(plan.root, fromId)) {
        const dst = path.join(path.dirname(item.absPath), `${toId}.json`);
        diskOps.push({ src: item.absPath, dst, fromId, toId, rewriteType: item.rewriteType });
      }
    }

    const diskResult = executeDiskRenamePlan({ backupRoot, operations: diskOps, spaceIdMap, options });

    // 4. 单事务收敛 workbuddy.db 至 currentUid 唯一一份
    const db = new DatabaseSync(plan.targetDb);
    try {
      const tables = existingTables(db);
      const hasSpaces = tables.has('spaces');
      const hasSpaceFolders = tables.has('space_folders');
      const hasSpaceLibFolders = tables.has('space_library_folders');
      const hasUsage = tables.has('session_usage');
      const hasInterruptions = tables.has('session_turn_interruptions');
      const hasModelSwitch = tables.has('session_model_switch_events');

      db.exec('PRAGMA foreign_keys = OFF');
      db.exec('BEGIN IMMEDIATE');

      // 删除冗余重复会话行与分组行（数据已备份至 backupDir）
      for (const entry of plan.sessionEntries) {
        for (const dup of entry.duplicates) {
          db.prepare('DELETE FROM sessions WHERE id = ?').run(dup.id);
          if (hasUsage) db.prepare('DELETE FROM session_usage WHERE session_id = ?').run(dup.id);
          if (hasInterruptions) db.prepare('DELETE FROM session_turn_interruptions WHERE session_id = ?').run(dup.id);
          if (hasModelSwitch) db.prepare('DELETE FROM session_model_switch_events WHERE session_id = ?').run(dup.id);
        }
      }
      if (hasSpaces) {
        for (const grp of plan.spaceGroups) {
          for (const dup of grp.duplicates) {
            db.prepare('DELETE FROM spaces WHERE id = ?').run(dup.id);
            if (hasSpaceFolders) db.prepare('DELETE FROM space_folders WHERE space_id = ?').run(dup.id);
            if (hasSpaceLibFolders) db.prepare('DELETE FROM space_library_folders WHERE space_id = ?').run(dup.id);
          }
        }
      }

      // 两段式更新保留的 spaces 主键与合并后元数据（先让非本次源集合的软删墓碑让位）
      if (hasSpaces) {
        const spSrcSet = new Set(plan.spaceGroups.map((g) => String(g.winner.id)));
        const spCols = getTableColumns(db, 'spaces');
        const stagedSp = plan.spaceGroups.map((grp, i) => ({
          grp,
          fromId: String(grp.winner.id),
          toId: grp.ids[plan.currentUid],
          tmpId: `__kw_mig_sp_${i}_${Date.now()}`,
        }));
        for (const s of stagedSp) {
          if (spSrcSet.has(s.toId)) continue;
          const occ = db.prepare('SELECT id, deleted_at FROM spaces WHERE id = ?').get(s.toId);
          if (!occ) continue;
          if (Number(occ.deleted_at) > 0) {
            const movedId = `deleted-${s.toId}-${stamp}`;
            db.prepare('UPDATE spaces SET id = ? WHERE id = ?').run(movedId, s.toId);
            if (hasSpaceFolders) db.prepare('UPDATE space_folders SET space_id = ? WHERE space_id = ?').run(movedId, s.toId);
            if (hasSpaceLibFolders) db.prepare('UPDATE space_library_folders SET space_id = ? WHERE space_id = ?').run(movedId, s.toId);
          } else {
            throw new Error(`迁移目标分组 ID ${s.toId} 已被其他活跃分组占用`);
          }
        }
        for (const s of stagedSp) {
          db.prepare('UPDATE spaces SET id = ? WHERE id = ?').run(s.tmpId, s.fromId);
          if (hasSpaceFolders) db.prepare('UPDATE space_folders SET space_id = ? WHERE space_id = ?').run(s.tmpId, s.fromId);
          if (hasSpaceLibFolders) db.prepare('UPDATE space_library_folders SET space_id = ? WHERE space_id = ?').run(s.tmpId, s.fromId);
        }
        for (const s of stagedSp) {
          if (spCols.has('pinned') && spCols.has('name')) {
            db.prepare('UPDATE spaces SET id = ?, user_id = ?, name = ?, pinned = ? WHERE id = ?')
              .run(s.toId, plan.currentUid, s.grp.mergedMeta.name || s.grp.winner.name, s.grp.mergedMeta.pinned ? 1 : 0, s.tmpId);
          } else {
            db.prepare('UPDATE spaces SET id = ?, user_id = ? WHERE id = ?').run(s.toId, plan.currentUid, s.tmpId);
          }
          if (hasSpaceFolders) {
            db.prepare('DELETE FROM space_folders WHERE space_id = ?').run(s.tmpId);
            const insertFolder = db.prepare('INSERT OR IGNORE INTO space_folders (space_id, path, sort_order) VALUES (?, ?, ?)');
            for (const f of s.grp.mergedMeta.folders || []) {
              insertFolder.run(s.toId, f.path, Number(f.sortOrder || 0));
            }
          }
          if (hasSpaceLibFolders) db.prepare('UPDATE space_library_folders SET space_id = ? WHERE space_id = ?').run(s.toId, s.tmpId);
        }
      }

      // 两段式更新保留的 sessions 主键、user_id、space_id（先让软删墓碑让位）
      const ssSrcSet = new Set(plan.sessionEntries.map((e) => String(e.winner.id)));
      const stagedSs = plan.sessionEntries.map((entry, i) => ({
        entry,
        fromId: String(entry.winner.id),
        toId: entry.ids[plan.currentUid],
        tmpId: `__kw_mig_ss_${i}_${Date.now()}`,
      }));
      for (const s of stagedSs) {
        if (ssSrcSet.has(s.toId)) continue;
        const occ = db.prepare('SELECT id, deleted_at FROM sessions WHERE id = ?').get(s.toId);
        if (!occ) continue;
        if (occ.deleted_at !== null && Number(occ.deleted_at) > 0) {
          const movedId = `deleted-${s.toId}-${stamp}`;
          db.prepare('UPDATE sessions SET id = ? WHERE id = ?').run(movedId, s.toId);
          if (hasUsage) db.prepare('UPDATE session_usage SET session_id = ? WHERE session_id = ?').run(movedId, s.toId);
          if (hasInterruptions) db.prepare('UPDATE session_turn_interruptions SET session_id = ? WHERE session_id = ?').run(movedId, s.toId);
          if (hasModelSwitch) db.prepare('UPDATE session_model_switch_events SET session_id = ? WHERE session_id = ?').run(movedId, s.toId);
        } else {
          throw new Error(`迁移目标会话 ID ${s.toId} 已被其他活跃会话占用`);
        }
      }
      for (const s of stagedSs) {
        db.prepare('UPDATE sessions SET id = ? WHERE id = ?').run(s.tmpId, s.fromId);
        if (hasUsage) db.prepare('UPDATE session_usage SET session_id = ? WHERE session_id = ?').run(s.tmpId, s.fromId);
        if (hasInterruptions) db.prepare('UPDATE session_turn_interruptions SET session_id = ? WHERE session_id = ?').run(s.tmpId, s.fromId);
        if (hasModelSwitch) db.prepare('UPDATE session_model_switch_events SET session_id = ? WHERE session_id = ?').run(s.tmpId, s.fromId);
      }
      for (const s of stagedSs) {
        const origSp = s.entry.winner.space_id == null ? null : String(s.entry.winner.space_id);
        const mappedSp = origSp && plan.spaceLookup.has(origSp) ? plan.spaceLookup.get(origSp).ids[plan.currentUid] : origSp;
        db.prepare('UPDATE sessions SET id = ?, user_id = ?, space_id = ? WHERE id = ?').run(s.toId, plan.currentUid, mappedSp, s.tmpId);
        if (hasUsage) db.prepare('UPDATE session_usage SET session_id = ? WHERE session_id = ?').run(s.toId, s.tmpId);
        if (hasInterruptions) db.prepare('UPDATE session_turn_interruptions SET session_id = ? WHERE session_id = ?').run(s.toId, s.tmpId);
        if (hasModelSwitch) db.prepare('UPDATE session_model_switch_events SET session_id = ?, user_id = ? WHERE session_id = ?').run(s.toId, plan.currentUid, s.tmpId);
      }

      db.exec('COMMIT');
    } catch (dbErr) {
      try { db.exec('ROLLBACK'); } catch (_) {}
      diskResult.rollback();
      throw dbErr;
    } finally {
      try { db.exec('PRAGMA foreign_keys = ON'); } catch (_) {}
      db.close();
    }
  } catch (error) {
    // 若移动冗余文件或 DB 阶段失败，把已归档文件还原回原位
    for (let i = archivedOps.length - 1; i >= 0; i -= 1) {
      const op = archivedOps[i];
      try {
        if (fs.existsSync(op.dst) && !fs.existsSync(op.src)) {
          fs.mkdirSync(path.dirname(op.src), { recursive: true });
          renameWithRetry(op.dst, op.src);
        }
      } catch (_) {}
    }
    throw error;
  }

  // 5. 清理所有成员账号的侧边栏缓存
  for (const uid of plan.memberUids) {
    const snap = path.join(plan.root, uid, 'sidebar-list-snapshot.json');
    try { if (fs.existsSync(snap)) fs.unlinkSync(snap); } catch (_) {}
  }

  // 6. 写入共享会话映射状态与对外别名表
  const sessionsObj = {};
  for (const entry of plan.sessionEntries) {
    sessionsObj[entry.logicalId] = {
      ids: entry.ids,
      lastCwd: String(entry.winner.cwd || ''),
      updatedAt: Number(entry.winner.updated_at || Date.now()),
    };
  }
  const spacesObj = {};
  for (const grp of plan.spaceGroups) {
    spacesObj[grp.logicalId] = {
      ids: grp.ids,
      primaryPath: grp.primaryPath,
    };
  }
  const lastMigration = {
    at: new Date().toISOString(),
    backupDir,
    paired: plan.stats.paired,
    kept: plan.stats.kept,
    unique: plan.stats.unique,
    conflictsKeptBoth: plan.stats.conflictsKeptBoth,
    spacesMerged: plan.stats.spacesMerged,
    archivedDuplicates: plan.stats.archivedDuplicates,
    freedBytes: actualArchivedBytes,
  };
  const nextState = writeSharedSessionSettings(backupRoot, {
    version: SCHEMA_VERSION,
    mode: 'shared',
    activeUid: plan.currentUid,
    memberUids: plan.memberUids,
    sessions: sessionsObj,
    spaces: spacesObj,
    lastMigration,
  });
  writeSharedAliasesFile(plan.root, nextState);
  log(`[shared-sessions] 已开启共享会话模式：成员 ${plan.memberUids.length} 个，保留 ${plan.stats.kept} 条会话（合并 ${plan.stats.paired} 对、真分叉双留 ${plan.stats.conflictsKeptBoth} 条），释放重复 ${(actualArchivedBytes / 1048576).toFixed(1)} MB，备份=${backupDir}`);
  return { ok: true, state: nextState, migration: lastMigration };
}

/**
 * 开启共享会话模式并执行一次性历史双份收敛迁移：
 *   1. 全量热备份 workbuddy.db / meta.json / edge-sync-mapping-v4.db；
 *   2. 冗余副本移入备份目录保留 30 天（不硬删）；
 *   3. 胜出者/独有会话按 currentUid 侧目标 ID 改名并重写小 sidecar；
 *   4. 单事务收敛 workbuddy.db 至 currentUid 唯一一份；
 *   5. 落盘 shared-sessions.json 与 .keepwork-shared-aliases.json。
 */
function enableSharedMode({ dataRoot, backupRoot, currentUid, accounts = [], metaAutoCopy = null, confirmed, dbPath, log = () => {}, options = {}, syncCache = null }) {
  if (confirmed !== true) throw new Error('请先确认开启共享会话模式并合并历史副本');
  const plan = buildMigrationPlan({ dataRoot, backupRoot, currentUid, accounts, metaAutoCopy, dbPath, syncCache });
  return executeEnableSharedPlan({ plan, backupRoot, log, options });
}

async function enableSharedModeAsync({ dataRoot, backupRoot, currentUid, accounts = [], metaAutoCopy = null, confirmed, dbPath, log = () => {}, options = {}, syncCache = null }) {
  if (confirmed !== true) throw new Error('请先确认开启共享会话模式并合并历史副本');
  const plan = await buildMigrationPlanAsync({ dataRoot, backupRoot, currentUid, accounts, metaAutoCopy, dbPath, syncCache });
  return executeEnableSharedPlan({ plan, backupRoot, log, options });
}

function disableSharedMode({ dataRoot, backupRoot, log = () => {} }) {
  const current = readSharedSessionSettings(backupRoot);
  const next = writeSharedSessionSettings(backupRoot, {
    ...current,
    mode: 'independent',
  });
  if (dataRoot) writeSharedAliasesFile(dataRoot, next);
  log('[shared-sessions] 已切换回独立模式（历史 ID 映射已保留，现有唯一会话保留在当前账号）');
  return { ok: true, state: next };
}

module.exports = {
  SETTINGS_FILE_NAME,
  JOURNAL_FILE_NAME,
  ALIASES_FILE_NAME,
  BACKUP_ROOT_NAME,
  readSharedSessionSettings,
  writeSharedSessionSettings,
  isSharedSessionsMode,
  isMemberAccount,
  isEnterpriseScopedAccount,
  eligibleMemberUids,
  writeSharedAliasesFile,
  buildProjectsSessionIndex,
  collectSessionDiskItems,
  collectSpaceHistoryItems,
  executeDiskRenamePlan,
  applyDbSwitchTransaction,
  recoverInterruptedSwitch,
  projectSwitch,
  collectMappedSessionIds,
  removeDeletedSessions,
  previewEnableSharedMode,
  previewEnableSharedModeAsync,
  enableSharedMode,
  enableSharedModeAsync,
  disableSharedMode,
  // 供测试直接使用
  _rewriteSidecarContent: rewriteSidecarContent,
  _syncUiCaches: syncUiCaches,
  _copyTreeSync: copyTreeSync,
};
