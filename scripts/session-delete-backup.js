'use strict';

// 会话「真删除」前的完整备份。
//
// WorkBuddy 的会话 = sessions 表一行 + projects/workspace/tasks/file-history/artifact-index 下的文件。
// 真删除会同时抹掉行和文件，因此删除前必须把两者都落盘；备份目录本身即恢复来源：
//   <root>/<YYYY-MM-DD>/<uid8>-<id>-<时间戳>/
//     record.json   完整行 + 每个文件的相对路径 / 大小 / sha256
//     files/<相对路径>   原始文件副本（保留目录结构，便于按 remapSessionArchivePath 复原）
//
// 只做文件系统操作，不写数据库、不删任何东西。

const crypto = require('node:crypto');
const fsDefault = require('node:fs');
const pathDefault = require('node:path');
const { remapSessionArchivePath } = require('./secure-transfer');

const MAX_BACKUP_FILES = 20000;
// 恢复窗口：30 天后备份连同其文件一起彻底删除，不再占用磁盘。
const DEFAULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const BACKUP_KIND = 'keepWork-session-delete-backup';
// WorkDaddy 1.4.x 及更早时期创建的删除备份，品牌迁移时按字节原样复制到 keepWork 目录，
// record.json 里的 kind 仍是旧品牌名。列表、恢复、彻底删除都必须兼容，否则会出现
// 「列表能看到、删除/恢复全部报 不是有效的删除备份」。
const LEGACY_BACKUP_KIND = 'WorkDaddy-session-delete-backup';
const VALID_BACKUP_KINDS = new Set([BACKUP_KIND, LEGACY_BACKUP_KIND]);

function isValidBackupManifest(meta) {
  return !!meta && VALID_BACKUP_KINDS.has(meta.kind) && meta.version === 1;
}

function timestampFolder(now) {
  const date = new Date(now);
  const pad = (value) => String(value).padStart(2, '0');
  return {
    day: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    stamp: `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`,
  };
}

function safeRelative(relative) {
  const text = String(relative || '');
  if (!text || text.includes('\\') || text.startsWith('/')) throw new Error('备份路径无效');
  if (text.split('/').some((part) => !part || part === '.' || part === '..')) throw new Error('备份路径无效');
  return text;
}

function fileDigest(file, fs) {
  const hash = crypto.createHash('sha256');
  const handle = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let read = 0;
    while ((read = fs.readSync(handle, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, read));
  } finally {
    fs.closeSync(handle);
  }
  return hash.digest('hex');
}

// files: [{ path: 'projects/x/<id>.jsonl', source: 'C:\\...', size }]
function createDeleteBackup({ root, uid, record, files = [], reason = 'sync', deletedAt = Date.now(), now = Date.now(), retentionMs = DEFAULT_RETENTION_MS, fs = fsDefault, path = pathDefault } = {}) {
  if (!root) throw new Error('缺少备份根目录');
  const id = String(record && record.id || '');
  if (!id) throw new Error('缺少会话 ID');
  if (files.length > MAX_BACKUP_FILES) throw new Error('会话文件过多，无法备份');
  const { day, stamp } = timestampFolder(now);
  const folder = `${String(uid || 'unknown').slice(0, 8)}-${id}-${stamp}`;
  const dir = path.join(root, day, folder);
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true, mode: 0o700 });
  const manifest = [];
  for (const file of files) {
    const relative = safeRelative(file.path);
    // 用与恢复/导出完全相同的映射规则校验路径，避免备份出无法复原的条目。
    remapSessionArchivePath(relative, id, id);
    const target = path.join(dir, 'files', ...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.copyFileSync(file.source, target);
    const stat = fs.statSync(target);
    if (Number(file.size) >= 0 && stat.size !== Number(file.size)) throw new Error('备份文件大小与源不一致：' + relative);
    manifest.push({ path: relative, size: stat.size, sha256: fileDigest(target, fs) });
  }
  const payload = {
    version: 1,
    kind: BACKUP_KIND,
    uid: String(uid || ''),
    id,
    reason,
    deletedAt: Number(deletedAt || now),
    createdAt: now,
    expiresAt: now + Math.max(0, Number(retentionMs || DEFAULT_RETENTION_MS)),
    record,
    files: manifest,
  };
  fs.writeFileSync(path.join(dir, 'record.json'), JSON.stringify(payload), { mode: 0o600 });
  return { dir, id, uid: String(uid || ''), files: manifest.length, bytes: manifest.reduce((sum, item) => sum + item.size, 0) };
}

function readDeleteBackup(dir, { fs = fsDefault, path = pathDefault } = {}) {
  const file = path.join(dir, 'record.json');
  const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!isValidBackupManifest(payload)) throw new Error('不是有效的删除备份');
  const id = String(payload.id || '');
  if (!id) throw new Error('删除备份缺少会话 ID');
  const files = (payload.files || []).map((item) => {
    const relative = safeRelative(item.path);
    const source = path.join(dir, 'files', ...relative.split('/'));
    const stat = fs.statSync(source);
    return { path: relative, size: stat.size, source };
  });
  return { record: payload.record, files, meta: payload };
}

function listDeleteBackups(root, { fs = fsDefault, path = pathDefault, limit = 200 } = {}) {
  const result = [];
  let days = [];
  try { days = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name); }
  catch (error) { if (error.code === 'ENOENT') return result; throw error; }
  days.sort().reverse();
  for (const day of days) {
    let entries = [];
    try { entries = fs.readdirSync(path.join(root, day), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name); }
    catch (_) { continue; }
    entries.sort().reverse();
    for (const name of entries) {
      const dir = path.join(root, day, name);
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, 'record.json'), 'utf8'));
        if (!isValidBackupManifest(meta)) continue;
        result.push({
          dir, day, name, id: String(meta.id || ''), uid: String(meta.uid || ''),
          title: String(meta.record && (meta.record.custom_title || meta.record.title) || ''),
          deletedAt: Number(meta.deletedAt || 0), createdAt: Number(meta.createdAt || 0),
          reason: String(meta.reason || ''), files: (meta.files || []).length,
          bytes: (meta.files || []).reduce((sum, item) => sum + Number(item.size || 0), 0),
          expiresAt: Number(meta.expiresAt || (Number(meta.createdAt || 0) + DEFAULT_RETENTION_MS)),
          remainingDays: Math.max(0, Math.ceil((Number(meta.expiresAt || 0) - Date.now()) / 86400000)),
        });
      } catch (_) {}
      if (result.length >= limit) return result;
    }
  }
  return result;
}

// 清理超过恢复窗口的备份（连文件一起物理删除）。返回删除数量与释放字节。
function pruneDeleteBackups(root, { now = Date.now(), maxAgeMs = DEFAULT_RETENTION_MS, fs = fsDefault, path = pathDefault } = {}) {
  let removed = 0, bytes = 0, kept = 0;
  let days = [];
  try { days = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name); }
  catch (error) { if (error.code === 'ENOENT') return { removed, kept, bytes }; throw error; }
  for (const day of days) {
    const dayDir = path.join(root, day);
    let entries = [];
    try { entries = fs.readdirSync(dayDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name); }
    catch (_) { continue; }
    for (const name of entries) {
      const dir = path.join(dayDir, name);
      let expiresAt = 0, size = 0;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, 'record.json'), 'utf8'));
        expiresAt = Number(meta.expiresAt || (Number(meta.createdAt || 0) + maxAgeMs));
        size = (meta.files || []).reduce((sum, item) => sum + Number(item.size || 0), 0);
      } catch (_) {
        // 没有清单的目录无法判断有效期：按目录名的日期兜底，超期才删。
        const stat = fs.statSync(dir);
        expiresAt = stat.mtimeMs + maxAgeMs;
      }
      if (expiresAt > now) { kept += 1; continue; }
      fs.rmSync(dir, { recursive: true, force: true });
      removed += 1;
      bytes += size;
    }
    try { if (!fs.readdirSync(dayDir).length) fs.rmdirSync(dayDir); } catch (_) {}
  }
  return { removed, kept, bytes };
}

// 校验并解析待删除的备份目录：必须严格位于 root 内、不含符号链接、且带有效 record.json 清单。
function directorySizeBytes(dir, fs, path) {
  let total = 0;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return 0; }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += directorySizeBytes(full, fs, path);
    else if (entry.isFile()) {
      try { total += fs.lstatSync(full).size; } catch (_) {}
    }
  }
  return total;
}

function resolveSafeBackupDir(root, dir, { fs = fsDefault, path = pathDefault } = {}) {
  if (!root || !dir) {
    const err = new Error('需要指定备份目录');
    err.code = 'INVALID_BACKUP_PATH';
    throw err;
  }
  let resolvedRoot;
  try { resolvedRoot = fs.realpathSync(path.resolve(root)); }
  catch (error) {
    if (error && error.code === 'ENOENT') {
      const err = new Error('备份根目录不存在');
      err.code = 'INVALID_BACKUP_PATH';
      throw err;
    }
    throw error;
  }
  const resolvedDir = path.resolve(dir);
  if (!resolvedDir.startsWith(resolvedRoot + path.sep)) {
    const err = new Error('备份路径无效');
    err.code = 'INVALID_BACKUP_PATH';
    throw err;
  }
  let stat;
  try { stat = fs.lstatSync(resolvedDir); }
  catch (error) {
    if (error && error.code === 'ENOENT') {
      const err = new Error('备份目录不存在或已被删除');
      err.code = 'BACKUP_NOT_FOUND';
      throw err;
    }
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    const err = new Error('备份路径无效（不是普通目录）');
    err.code = 'INVALID_BACKUP_PATH';
    throw err;
  }
  // 逐级检查 root 到目标目录之间不能包含符号链接
  const rel = path.relative(resolvedRoot, resolvedDir);
  let cursor = resolvedRoot;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    const partStat = fs.lstatSync(cursor);
    if (partStat.isSymbolicLink() || !partStat.isDirectory()) {
      const err = new Error('备份路径包含符号链接，已拒绝删除');
      err.code = 'INVALID_BACKUP_PATH';
      throw err;
    }
  }
  const realDir = fs.realpathSync(resolvedDir);
  if (!realDir.startsWith(resolvedRoot + path.sep)) {
    const err = new Error('备份路径越界，已拒绝删除');
    err.code = 'INVALID_BACKUP_PATH';
    throw err;
  }
  const manifestFile = path.join(resolvedDir, 'record.json');
  let manifestStat;
  try { manifestStat = fs.lstatSync(manifestFile); }
  catch (_) {
    const err = new Error('不是有效的删除备份（缺少 record.json）');
    err.code = 'INVALID_BACKUP_PATH';
    throw err;
  }
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    const err = new Error('不是有效的删除备份（清单文件异常）');
    err.code = 'INVALID_BACKUP_PATH';
    throw err;
  }
  let meta;
  try { meta = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); }
  catch (_) {
    const err = new Error('不是有效的删除备份（清单解析失败）');
    err.code = 'INVALID_BACKUP_PATH';
    throw err;
  }
  if (!isValidBackupManifest(meta)) {
    const err = new Error('不是有效的删除备份');
    err.code = 'INVALID_BACKUP_PATH';
    throw err;
  }
  const bytes = Array.isArray(meta.files)
    ? meta.files.reduce((sum, item) => sum + Number(item && item.size || 0), 0)
    : directorySizeBytes(resolvedDir, fs, path);
  return { resolvedRoot, resolvedDir, meta, bytes };
}

// 主动彻底删除单条备份（物理移除目录与文件，顺带清理空的日期父目录）。
function removeDeleteBackup(root, dir, { fs = fsDefault, path = pathDefault } = {}) {
  const { resolvedRoot, resolvedDir, meta, bytes } = resolveSafeBackupDir(root, dir, { fs, path });
  fs.rmSync(resolvedDir, { recursive: true, force: true });
  const dayDir = path.dirname(resolvedDir);
  if (dayDir !== resolvedRoot && dayDir.startsWith(resolvedRoot + path.sep)) {
    try {
      if (!fs.readdirSync(dayDir).length) fs.rmdirSync(dayDir);
    } catch (_) {}
  }
  return { removed: 1, bytes, id: String(meta.id || ''), uid: String(meta.uid || ''), dir: resolvedDir };
}

// 批量彻底删除指定备份，或清空全部删除备份（不传 dirs 时遍历全部有效备份目录）。
function clearDeleteBackups(root, { dirs = null, fs = fsDefault, path = pathDefault } = {}) {
  const targets = Array.isArray(dirs)
    ? Array.from(new Set(dirs.map((item) => String(item || '').trim()).filter(Boolean)))
    : listDeleteBackups(root, { fs, path, limit: Number.MAX_SAFE_INTEGER }).map((item) => item.dir);
  let removed = 0;
  let bytes = 0;
  let failed = 0;
  const errors = [];
  for (const dir of targets) {
    try {
      const result = removeDeleteBackup(root, dir, { fs, path });
      removed += result.removed;
      bytes += result.bytes;
    } catch (error) {
      failed += 1;
      const message = String(error && error.message || error);
      if (!errors.includes(message) && errors.length < 10) errors.push(message);
    }
  }
  return { removed, bytes, failed, errors };
}

module.exports = {
  createDeleteBackup,
  readDeleteBackup,
  listDeleteBackups,
  pruneDeleteBackups,
  removeDeleteBackup,
  clearDeleteBackups,
  DEFAULT_RETENTION_MS,
  MAX_BACKUP_FILES,
};
