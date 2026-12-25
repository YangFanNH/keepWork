'use strict';

// Account copies share a logical session, but may have independent continuations.
// File times are only race detectors; they never choose a winning conversation.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const identityKeys = new Set(['sessionId', 'conversationId', 'ownerConversationId', 'session_id', 'conversation_id']);
const SKIP_LOCAL_DIR = /^workspace\/sessions\/[^/]+\/(?:modify_backup|modify_backup_v2|\.modify_backup_meta)$/;
// 锁文件与未完成状态文件是本机运行时状态，两个账号必然不同（实测
// center.backup.lock 一边 4 字节一边 5 字节），纳入指纹会制造假冲突并让同步永久卡住。
const SKIP_LOCAL_FILE = /\.(?:lock|pending|tmp)$/i;
const SYNC_BACKUP_DIR = /^sync-[A-Za-z0-9_-]+$/;
const DEFAULT_SYNC_BACKUP_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const RUNTIME_IDENTITY_REPAIR = Symbol('runtime-identity-repair');
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

// WorkBuddy appends session-meta lifecycle records when a conversation is
// opened or restored. Their generated id, session id and timestamp describe
// that local activation event, not a user message. Keep the stable metadata
// fields in the semantic fingerprint while ignoring those per-account event
// fields so an account round-trip does not become a false content conflict.
//
// 记录内的「本地引用」字段同理：id 是宿主在本机生成的记录 uuid，parentId /
// messageId / editedUserItemId 只是指向本机其它记录 id 的外键。副本继续过一次之后，
// 两侧同一段内容会各自生成新的 uuid 与外键（实测 2026-12-10 婚礼请柬会话：
// 26 条消息逐字一致，只有 3 条的 id 不同 → 被判「内容已分叉」）。
// 内容与顺序仍逐条比较，真分叉（多出/改动了消息）一定会被数组顺序发现，
// 所以忽略这些外键不会漏掉真冲突。
const RECORD_LOCAL_REF_KEYS = new Set(['id', 'parentId', 'messageId', 'editedUserItemId']);
function canonicalTranscriptRecord(record, aliases) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return canonical(record, aliases);
  const stable = {};
  for (const key of Object.keys(record)) {
    if (key === 'sessionId' && record.type === 'session-meta') continue;
    if (key === 'timestamp' && record.type === 'session-meta') continue;
    if (RECORD_LOCAL_REF_KEYS.has(key)) continue;
    stable[key] = record[key];
  }
  return canonical(stable, aliases);
}
// 指纹算法版本：命中旧缓存时必须重算，否则升级后仍按旧规则报假冲突。
const TRANSCRIPT_SEMANTIC_VERSION = 1;

function canonical(value, aliases) {
  if (Array.isArray(value)) return value.map(item => canonical(item, aliases));
  if (!value || typeof value !== 'object') return value;
  const result = Object.create(null);
  for (const key of Object.keys(value).sort()) {
    result[key] = identityKeys.has(key) && aliases.includes(value[key]) ? '__session__' : canonical(value[key], aliases);
  }
  return result;
}

// artifact-index 是两个账号各自维护的产物索引：lastUpdated 以及每条产物的
// createdAt/updatedAt 都是本地写入时间，副本落盘后必然与源不同。若把它们
// 计入语义指纹，消息逐条一致的同一会话也会被判成「内容冲突」，表现为每次
// 切换账号都跳过该会话、副本停在首次复制时的状态。
// 只忽略这三个时间戳；产物名、URI、大小、变更类型、增删行数仍参与比较。
// 版本号用于让旧缓存指纹（含时间戳的 v1、含 type/mimeType 身份的 v2-v3）失效。
const ARTIFACT_INDEX_SEMANTIC_VERSION = 4;
const ARTIFACT_ITEM_VOLATILE_KEYS = new Set(['createdAt', 'updatedAt']);
// agent:///<sessionId>/tasks/<sessionId> 这类 URI 把会话 id 嵌在字符串里，
// canonical() 只认独立的身份字段，识别不到。副本的 URI 指向自身 id 才是对的，
// 所以比较前把别名统一替换成占位符。
const ARTIFACT_IDENTITY_TEXT_KEYS = new Set(['uri', 'id']);
function normalizeAliasText(text, aliases) {
  let result = text;
  for (const id of aliases) {
    if (!id || !result.includes(id)) continue;
    result = result.split(id).join('__session__');
  }
  return result;
}
function canonicalArtifactIndex(value, aliases) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return canonical(value, aliases);
  const stable = {};
  for (const key of Object.keys(value)) {
    if (key === 'lastUpdated') continue;
    if (key === 'artifacts' && Array.isArray(value[key])) {
      stable[key] = value[key].map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
        const copy = {};
        for (const itemKey of Object.keys(item)) {
          if (ARTIFACT_ITEM_VOLATILE_KEYS.has(itemKey)) continue;
          if (ARTIFACT_IDENTITY_TEXT_KEYS.has(itemKey) && typeof item[itemKey] === 'string') {
            copy[itemKey] = normalizeAliasText(item[itemKey], aliases);
            continue;
          }
          copy[itemKey] = item[itemKey];
        }
        return copy;
      });
      continue;
    }
    stable[key] = value[key];
  }
  return canonical(stable, aliases);
}

// 产物条目的稳定身份集合（忽略时间戳、内嵌会话 id、size 与 _meta）。语义指纹只能判断
// 「是否相同」，无法回答「谁更新」，而产物索引天然会出现「目标副本少几条」的落后状态；
// 有了身份集合才能把它判成可修复，而不是内容冲突。
// 同一文件在两个账号上的 size / 增删行数会不同（文件被继续编辑），那是同一产物，
// 不该因此判成分叉 —— 所以身份只看「文件路径」。
//
// 2026-12-10 实测：同一个 AGENTS.md 在一侧记成 file-changes://…（type/file-changes、
// mimeType text/x-diff，带 fileChangeInfo），另一侧记成 file:///…（type/media、
// mimeType text/markdown，带 size）。旧规则把 type/uri/mimeType 都算进身份，
// 于是一个文件分裂成两条互不相交的条目，两侧永远「各有独有」→ 每次都报内容分叉，
// 但用户看到的两侧消息一模一样。所以身份必须归一化到「解出真实路径」。
function normalizeArtifactIdentityPath(value) {
  let text = typeof value === 'string' ? value.trim() : '';
  if (!text) return '';
  try { text = decodeURIComponent(text); } catch (_) { /* 非法 % 序列按原文处理 */ }
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/{2,3}/i, '');
  text = text.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (/^\/[a-z]:\//i.test(text)) text = text.slice(1);
  text = text.replace(/\/+$/, '').toLowerCase();
  return text;
}
function artifactItemIdentity(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return JSON.stringify(item);
  const raw = item.uri || (item.fileChangeInfo && item.fileChangeInfo.uri) || '';
  const normalized = normalizeArtifactIdentityPath(raw);
  if (normalized) return 'path:' + normalized;
  const name = String(item.name || item.title || '').trim().toLowerCase();
  return name ? 'name:' + name : JSON.stringify(item);
}
function artifactIndexIdentities(value, aliases) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.artifacts)) return null;
  // 路径里可能嵌着会话 id（agent:///<sessionId>/tasks/<sessionId>），归一化后仍要替换别名；
  // 普通文件路径不含任何 uuid，这一步是空操作。
  const identities = value.artifacts.map((item) => normalizeAliasText(artifactItemIdentity(item), aliases));
  identities.sort();
  return identities;
}

function safePath(root, relative) {
  const parts = relative.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[\\\x00]/.test(part))) throw Error('无效的会话文件路径');
  let target = root;
  for (const part of parts) {
    target = path.join(target, part);
    try { if (fs.lstatSync(target).isSymbolicLink()) throw Error('会话文件包含符号链接，未同步'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return target;
}

async function safePathAsync(root, relative) {
  const parts = relative.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[\\\x00]/.test(part))) throw Error('无效的会话文件路径');
  let target = root;
  for (const part of parts) {
    target = path.join(target, part);
    try {
      const info = await fs.promises.lstat(target);
      if (info.isSymbolicLink()) throw Error('会话文件包含符号链接，未同步');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return target;
}

// List views need byte counts, not message parsing or payload buffers. Limit
// concurrent scans, never the size/file count of a session itself.
// Build one projects/ index instead of probing every project for every session.
// Raw sizes stay under a bounded TTL so a session still being written is never
// reported from an old snapshot. Nothing here reads conversation contents.
// Polling the list repeatedly usually finds the same sessions on disk. Reuse
// the completed result for a short window and cap the map per data root.
// Cleanup must be exact: its daemon route passes `{ fresh: true }` and never
// reads or leaves this cache. Listed byte counts converge within the window.
// Do not seed this cache with snapshots; it only stores numeric totals.
const SESSION_SIZE_CACHE_MAX_IDS = 2000;
const SESSION_SIZE_CACHE_TTL_MS = 15000;
const sessionSizeCache = new Map(); // real root -> { expiresAt, sizes: Map }

async function readSessionSizes(root, ids, options = {}) {
  try { root = await fs.promises.realpath(path.resolve(root)); }
  catch (error) {
    if (error && error.code === 'ENOENT') return new Map((ids || []).map(id => [id, null]));
    throw error;
  }
  const sizes = new Map();
  const queue = Array.from(new Set(ids));
  const ttl = options.fresh === true || options.noCache === true ? 0
    : Math.max(0, Math.min(60000, Number(options.ttlMs === undefined ? SESSION_SIZE_CACHE_TTL_MS : options.ttlMs) || 0));
  const now = Date.now();
  if (!ttl) sessionSizeCache.delete(root);
  let cachedRoot = ttl ? sessionSizeCache.get(root) : null;
  if (cachedRoot && cachedRoot.expiresAt <= now) {
    sessionSizeCache.delete(root);
    cachedRoot = null;
  }
  if (cachedRoot) {
    let complete = true;
    for (const id of queue) if (!cachedRoot.sizes.has(id)) { complete = false; break; }
    if (complete) return new Map(queue.map(id => [id, cachedRoot.sizes.get(id)]));
  }
  // Reusing the previous batch when only a subset was requested would also
  // carry its old timestamp. Start a new complete batch for fresh results.
  const nextCache = new Map();
  const sharedStats = new Map();
  async function stat(file) {
    try {
      const value = await fs.promises.lstat(file);
      if (value.isSymbolicLink()) return null;
      return value;
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  async function base(relative) {
    if (!sharedStats.has(relative)) sharedStats.set(relative, (async () => {
      const parent = relative ? await base(path.dirname(relative) === '.' ? '' : path.dirname(relative)) : true;
      if (!parent) return null;
      if (parent !== true && !parent.isDirectory()) throw Error('invalid directory');
      return stat(path.join(root, relative));
    })());
    return sharedStats.get(relative);
  }
  async function visit(file, relative) {
    if (SKIP_LOCAL_DIR.test(relative) || SKIP_LOCAL_FILE.test(relative)) return 0;
    const info = await stat(file);
    if (!info) return 0;
    if (info.isFile()) return info.size;
    if (!info.isDirectory()) throw Error('unsupported file');
    let total = 0;
    for (const entry of await fs.promises.readdir(file)) total += await visit(path.join(file, entry), relative + '/' + entry);
    return total;
  }
  let projects;
  const unreadable = new Map(queue.map(id => [id, null]));
  try {
    const info = await base('projects');
    projects = info ? (await fs.promises.readdir(path.join(root, 'projects'), { withFileTypes: true }))
      .filter(entry => entry.isDirectory()).map(entry => entry.name) : [];
  } catch (_) {
    // Keep the original fail-closed behavior for an unreadable project index.
    sessionSizeCache.delete(root);
    return unreadable;
  }
  // One directory enumeration builds the inverse index. Do not probe every
  // project for every session: that was the O(sessions × projects) syscall
  // storm on every session-list poll.
  const projectIndex = new Map();
  for (const project of projects) {
    let entries;
    try {
      const parent = await base('projects/' + project);
      if (!parent || !parent.isDirectory()) continue;
      entries = await fs.promises.readdir(path.join(root, 'projects', project), { withFileTypes: true });
    } catch (_) { /* Original per-session base() either skipped or nulled it. */ }
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const name = entry.name;
      let id = null, kind = '';
      if (entry.isFile() && name.endsWith('.jsonl')) { id = name.slice(0, -'.jsonl'.length); kind = 'file'; }
      else if (entry.isDirectory()) { id = name; kind = 'dir'; }
      if (!id) continue;
      let slots = projectIndex.get(id);
      if (!slots) { slots = []; projectIndex.set(id, slots); }
      slots.push({ project, kind });
    }
  }
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (next < queue.length) {
      const id = queue[next++];
      try {
        if (typeof id !== 'string' || !id || /[/\\\x00]/.test(id) || id === '.' || id === '..') throw Error('invalid id');
        let total = 0;
        // Candidate paths for this id come from the index. A project may hold
        // both <id>.jsonl and a <id>/ auxiliary directory; both are counted.
        const slots = projectIndex.get(id) || [];
        for (const slot of slots) {
          const relative = 'projects/' + slot.project + '/' + (slot.kind === 'file' ? id + '.jsonl' : id);
          const parent = await base(path.dirname(relative));
          if (parent) {
            if (!parent.isDirectory()) throw Error('invalid directory');
            total += await visit(path.join(root, relative), relative);
          }
        }
        const auxiliary = ['workspace/sessions/' + id, 'tasks/' + id, 'file-history/' + id, 'artifact-index/' + id + '.json'];
        for (const relative of auxiliary) {
          const parent = await base(path.dirname(relative));
          if (parent) {
            if (!parent.isDirectory()) throw Error('invalid directory');
            total += await visit(path.join(root, relative), relative);
          }
        }
        sizes.set(id, total);
        nextCache.set(id, total);
      } catch (_) { sizes.set(id, null); nextCache.set(id, null); }
    }
  }));
  if (ttl) {
    // Only a complete batch is reusable. Partial results from an older,
    // already expired or fresh scan are never mixed into this one.
    if (!cachedRoot) sessionSizeCache.set(root, { expiresAt: now + ttl, sizes: nextCache });
    else {
      cachedRoot.sizes = nextCache;
      cachedRoot.expiresAt = now + ttl;
    }
    while (nextCache.size > SESSION_SIZE_CACHE_MAX_IDS) {
      const removable = [...nextCache.keys()].reverse().find(key => !queue.includes(key));
      if (removable === undefined) break;
      nextCache.delete(removable);
    }
  }
  return sizes;
}

function aliasesEqual(left, right) {
  if (!Array.isArray(left) || left.length !== right.length) return false;
  const set = new Set(right);
  return left.every(value => set.has(value));
}

// Fingerprint cache: relative path -> { size, mtimeMs, ctimeMs, hash, mode,
// semantic, aliases, records }. A file whose size/mtime/ctime all match the
// cached fingerprint reuses its SHA-256 without being re-read; bytes load
// lazily (only files actually copied/backed up are read). Transcript records
// and the artifact index hash depend on the alias set, so those are reused
// only when computed for the same aliases.
function readSnapshot(root, id, aliases = [], cache = null) {
  if (!id || /[/\\\x00]/.test(id) || id === '.' || id === '..') throw Error('无效的会话标识');
  // The configured WorkBuddy data root may itself be a Windows junction. Trust
  // only that configured boundary; safePathFast/safePath still reject links at
  // every managed child component below the resolved root.
  root = fs.realpathSync(path.resolve(root));
  if (fs.lstatSync(root).isSymbolicLink()) throw Error('会话目录包含符号链接，未同步');
  const knownIds = Array.from(new Set([id, ...aliases]));
  const files = new Map();
  let total = 0;
  // Directory components repeat across thousands of session files. Verify each
  // path component once per snapshot instead of lstat-ing the whole chain per
  // file; the per-entry symlink/type checks below still apply to every file.
  const trustedComponents = new Map();
  function safePathFast(relative) {
    const parts = relative.split('/');
    let target = root;
    for (let i = 0; i < parts.length - 1; i++) {
      target = path.join(target, parts[i]);
      if (trustedComponents.has(target)) continue;
      try { if (fs.lstatSync(target).isSymbolicLink()) return null; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      trustedComponents.set(target, true);
    }
    return path.join(target, parts[parts.length - 1]);
  }
  function attachBytes(entry) {
    if (entry.bytes) return;
    let loaded = null;
    Object.defineProperty(entry, 'bytes', {
      enumerable: true,
      get() {
        if (loaded) return loaded;
        const file = safePath(root, entry.relative);
        let now;
        try { now = fs.statSync(file); } catch (_) { throw Error('会话文件正在变化，请稍后重试'); }
        if (now.size !== entry.size || now.mtimeMs !== entry.mtimeMs || now.ctimeMs !== entry.ctimeMs) throw Error('会话文件正在变化，请稍后重试');
        loaded = fs.readFileSync(file);
        return loaded;
      },
    });
  }
  function cached(relative, stat) {
    if (!cache) return null;
    const entry = cache.get(relative);
    if (!entry || typeof entry !== 'object') return null;
    if (entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs || entry.ctimeMs !== stat.ctimeMs) return null;
    if (typeof entry.hash !== 'string' || !entry.hash) return null;
    return entry;
  }
  function visit(relative, logical) {
    if (SKIP_LOCAL_DIR.test(relative) || SKIP_LOCAL_FILE.test(relative)) return;
    const file = safePathFast(relative);
    if (!file) return;
    let stat;
    try { stat = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return; throw Error('会话文件无法读取'); }
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(file).sort()) visit(relative + '/' + entry, logical + '/' + entry);
      return;
    }
    if (!stat.isFile()) throw Error('会话文件类型不受支持');
    total += stat.size;
    const hit = cached(relative, stat);
    if (hit) {
      // A cached artifact-index fingerprint written before the semantic version
      // bump still contains the per-account timestamps. Force one recompute so
      // the upgrade does not keep reporting a false conflict until the file
      // happens to change.
      const staleArtifactSemantic = logical === 'artifact-index/__session__.json' &&
        hit.artifactSemanticVersion !== ARTIFACT_INDEX_SEMANTIC_VERSION;
      // 消息指纹算法变了同样要重算：否则升级后第一轮仍拿旧 records 比，继续报假冲突。
      const isTranscript = /^projects\/[^/]+\/__session__\.jsonl$/.test(logical);
      const staleTranscriptSemantic = isTranscript && hit.transcriptSemanticVersion !== TRANSCRIPT_SEMANTIC_VERSION;
      const entry = {
        relative, hash: hit.hash, mode: stat.mode & 0o777, mtimeMs: stat.mtimeMs,
        size: stat.size, ctimeMs: stat.ctimeMs,
        semantic: !staleArtifactSemantic && !staleTranscriptSemantic && typeof hit.semantic === 'string' && hit.semantic ? hit.semantic : null,
        semanticAliases: Array.isArray(hit.aliases) ? hit.aliases : null,
        records: !staleTranscriptSemantic && Array.isArray(hit.records) ? hit.records : null,
        artifactIdentities: !staleArtifactSemantic && Array.isArray(hit.artifactIdentities) ? hit.artifactIdentities : null,
      };
      attachBytes(entry);
      files.set(logical, entry);
      return;
    }
    const bytes = fs.readFileSync(file);
    const after = fs.statSync(file);
    if (stat.size !== bytes.length || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs) throw Error('会话文件正在变化，请稍后重试');
    files.set(logical, {
      relative, bytes, hash: digest(bytes), mode: stat.mode & 0o777, mtimeMs: stat.mtimeMs,
      size: after.size, ctimeMs: after.ctimeMs,
      semantic: null, semanticAliases: null, records: null,
    });
  }
  const projects = safePathFast('projects');
  if (projects) {
    let projectsStat;
    try { projectsStat = fs.lstatSync(projects); } catch (error) { if (error.code === 'ENOENT') projectsStat = null; else throw error; }
    if (projectsStat && projectsStat.isDirectory() && !projectsStat.isSymbolicLink()) {
      for (const entry of fs.readdirSync(projects, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        visit('projects/' + entry.name + '/' + id + '.jsonl', 'projects/' + entry.name + '/__session__.jsonl');
        visit('projects/' + entry.name + '/' + id, 'projects/' + entry.name + '/__session__');
      }
    }
  }
  for (const prefix of ['workspace/sessions', 'tasks', 'file-history']) visit(prefix + '/' + id, prefix + '/__session__');
  visit('artifact-index/' + id + '.json', 'artifact-index/__session__.json');
  // Workspace files and history snapshots are user work products. Their
  // extension does not guarantee valid JSON (JSONC, drafts, empty files,
  // or arbitrary bytes). Preserve and compare those files byte-for-byte.
  // Only the official index needs structured identity normalization because
  // targetBytes rewrites its ownerConversationId during a copy.
  const transcripts = [...files].filter(([key]) => /^projects\/[^/]+\/__session__\.jsonl$/.test(key));
  if (transcripts.length > 1) throw Error('会话消息文件不唯一，未同步');
  let records = null, transcriptKey = null;
  if (transcripts.length) {
    transcriptKey = transcripts[0][0];
    const entry = transcripts[0][1];
    if (!(entry.records && entry.semantic && aliasesEqual(entry.semanticAliases, knownIds))) {
      const lines = entry.bytes.toString('utf8').split(/\r?\n/).filter(line => line.trim());
      if (!lines.length) throw Error('会话消息文件为空，未同步');
      let hasMessage = false;
      entry.records = lines.map(line => {
        let record;
        try { record = JSON.parse(line); } catch (_) { throw Error('会话消息文件未写完或已损坏，未同步'); }
        if (!record || typeof record !== 'object' || Array.isArray(record) || typeof record.type !== 'string') throw Error('会话消息格式不受支持，未同步');
        // session-meta is an activation journal entry. It may be appended on
        // only one account after navigation, so it must not change the
        // conversation continuation shape used for sync decisions.
        if (record.type === 'session-meta') return null;
        if (record.type === 'message') hasMessage = true;
        return digest(JSON.stringify(canonicalTranscriptRecord(record, knownIds)));
      });
      entry.records = entry.records.filter(Boolean);
      // Require actual messages: a metadata-only journal is not an empty base.
      // hasMessage is collected in the single parse pass above; re-parsing every
      // line here doubled the full transcript JSON parse.
      if (!hasMessage) throw Error('会话消息文件没有消息，未同步');
      entry.semantic = digest(entry.records.join('\n'));
      entry.semanticAliases = [...knownIds];
    }
    records = entry.records;
  }
  const indexEntry = files.get('artifact-index/__session__.json');
  if (indexEntry && !(indexEntry.semantic && aliasesEqual(indexEntry.semanticAliases, knownIds))) {
    let value;
    try { value = JSON.parse(indexEntry.bytes.toString('utf8')); } catch (_) { throw Error('会话产物索引损坏，未同步'); }
    indexEntry.semantic = digest(JSON.stringify(canonicalArtifactIndex(value, knownIds)));
    indexEntry.semanticAliases = [...knownIds];
    indexEntry.artifactIdentities = artifactIndexIdentities(value, knownIds);
  }
  for (const [key, entry] of files) {
    if (!entry.semantic) entry.semantic = entry.hash;
    if (cache) {
      const cachedEntry = {
        size: entry.size, mtimeMs: entry.mtimeMs, ctimeMs: entry.ctimeMs,
        hash: entry.hash, mode: entry.mode, semantic: entry.semantic,
        aliases: entry.semanticAliases ? [...entry.semanticAliases] : null,
        records: entry.records ? [...entry.records] : null,
      };
      if (entry.relative === 'artifact-index/__session__.json') {
        cachedEntry.artifactSemanticVersion = ARTIFACT_INDEX_SEMANTIC_VERSION;
        if (Array.isArray(entry.artifactIdentities)) cachedEntry.artifactIdentities = [...entry.artifactIdentities];
      }
      if (/^projects\/[^/]+\/__session__\.jsonl$/.test(entry.relative)) {
        cachedEntry.transcriptSemanticVersion = TRANSCRIPT_SEMANTIC_VERSION;
      }
      cache.set(entry.relative, cachedEntry);
    }
  }
  return { root, id, aliases: knownIds, files, records, transcriptKey, totalBytes: total, cache };
}

function validSessionId(id) {
  return typeof id === 'string' && !!id && !/[/\\\x00]/.test(id) && id !== '.' && id !== '..';
}

// 会话是否已经落盘了消息文件（transcript）。
// 官方在打开首页 / 新建对话时会先插一条会话行（session_settings 里带
// conversationTags.wbHomeTaskPrewarm），这类「空壳」可能永远不产生消息，
// projects/ 下也就没有 <id>.jsonl。复制管线若不区分，就会拿它去读快照，
// 两侧都没有 transcript → compareSnapshots 抛「双方会话消息文件均缺失，未同步」，
// 浮层里留下一条永远重试不掉的失败项（2026-12-13 实测 c9b4e830 每 15 分钟失败一次）。
// 只做目录项探测，不读任何内容；找不到即 false。
function hasSessionTranscript(root, id) {
  if (!validSessionId(id)) return false;
  const base = String(root || '').trim();
  if (!base) return false;
  const projects = path.resolve(base, 'projects');
  let entries;
  try { entries = fs.readdirSync(projects, { withFileTypes: true }); } catch (_) { return false; }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    // 只认 <id>.jsonl：快照侧 transcripts 的正则就是 /__session__\.jsonl$/，
    // 同名的 <id>/ 目录属于附属文件（workspace/tasks/产物），单独存在不算有消息。
    try {
      const stat = fs.lstatSync(path.join(projects, entry.name, id + '.jsonl'));
      if (!stat.isSymbolicLink() && stat.isFile() && stat.size > 0) return true;
    } catch (_) { /* 换下一个项目目录 */ }
  }
  return false;
}

function sameFileStat(expected, actual, size = actual.size) {
  return expected.size === size && expected.size === actual.size &&
    expected.mtimeMs === actual.mtimeMs && expected.ctimeMs === actual.ctimeMs;
}

async function hashFileAsync(file, expected = null) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) {
    hash.update(chunk);
    size += chunk.length;
  }
  const after = await fs.promises.stat(file);
  if (expected && !sameFileStat(expected, after, size)) throw Error('会话文件正在变化，请稍后重试');
  return { hash: hash.digest('hex'), size, stat: after };
}

async function readStableBytesAsync(entry) {
  const bytes = await fs.promises.readFile(entry.sourcePath);
  const after = await fs.promises.stat(entry.sourcePath);
  if (!sameFileStat(entry, after, bytes.length)) throw Error('会话文件正在变化，请稍后重试');
  return bytes;
}

async function readTranscriptAsync(file, stat, knownIds) {
  const fileHash = crypto.createHash('sha256');
  const semanticHash = crypto.createHash('sha256');
  const decoder = new StringDecoder('utf8');
  const records = [];
  let pending = '';
  let size = 0;
  let lineCount = 0;
  let hasMessage = false;
  const consume = raw => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line.trim()) return;
    let record;
    try { record = JSON.parse(line); } catch (_) { throw Error('会话消息文件未写完或已损坏，未同步'); }
    if (!record || typeof record !== 'object' || Array.isArray(record) || typeof record.type !== 'string') {
      throw Error('会话消息格式不受支持，未同步');
    }
    if (record.type === 'session-meta') return;
    const recordHash = digest(JSON.stringify(canonicalTranscriptRecord(record, knownIds)));
    if (lineCount++) semanticHash.update('\n');
    semanticHash.update(recordHash);
    records.push(recordHash);
    if (record.type === 'message') hasMessage = true;
  };
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) {
    fileHash.update(chunk);
    size += chunk.length;
    const text = decoder.write(chunk);
    let start = 0;
    for (;;) {
      const newline = text.indexOf('\n', start);
      if (newline < 0) break;
      consume(pending + text.slice(start, newline));
      pending = '';
      start = newline + 1;
    }
    pending += text.slice(start);
  }
  pending += decoder.end();
  consume(pending);
  const after = await fs.promises.stat(file);
  if (!sameFileStat(stat, after, size)) throw Error('会话文件正在变化，请稍后重试');
  if (!lineCount) throw Error('会话消息文件为空，未同步');
  if (!hasMessage) throw Error('会话消息文件没有消息，未同步');
  return { hash: fileHash.digest('hex'), records, semantic: semanticHash.digest('hex') };
}

async function readSnapshotAsync(root, id, aliases = [], cache = null) {
  if (!validSessionId(id)) throw Error('无效的会话标识');
  root = await fs.promises.realpath(path.resolve(root));
  const rootStat = await fs.promises.lstat(root);
  if (rootStat.isSymbolicLink()) throw Error('会话目录包含符号链接，未同步');
  if (!rootStat.isDirectory()) throw Error('会话目录无法读取');
  const knownIds = Array.from(new Set([id, ...aliases]));
  const files = new Map();
  const trustedComponents = new Map();
  let total = 0;

  async function safePathFastAsync(relative) {
    const parts = relative.split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || /[\\\x00]/.test(part))) throw Error('无效的会话文件路径');
    let target = root;
    for (let i = 0; i < parts.length - 1; i++) {
      target = path.join(target, parts[i]);
      if (trustedComponents.has(target)) continue;
      try {
        const info = await fs.promises.lstat(target);
        if (info.isSymbolicLink()) return null;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      trustedComponents.set(target, true);
    }
    return path.join(target, parts[parts.length - 1]);
  }

  function cached(relative, stat) {
    if (!cache) return null;
    const entry = cache.get(relative);
    if (!entry || typeof entry !== 'object') return null;
    if (entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs || entry.ctimeMs !== stat.ctimeMs) return null;
    if (typeof entry.hash !== 'string' || !entry.hash) return null;
    return entry;
  }

  async function visit(relative, logical) {
    if (SKIP_LOCAL_DIR.test(relative) || SKIP_LOCAL_FILE.test(relative)) return;
    const file = await safePathFastAsync(relative);
    if (!file) return;
    let stat;
    try { stat = await fs.promises.lstat(file); }
    catch (error) { if (error.code === 'ENOENT') return; throw Error('会话文件无法读取'); }
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      for (const entry of (await fs.promises.readdir(file)).sort()) await visit(relative + '/' + entry, logical + '/' + entry);
      return;
    }
    if (!stat.isFile()) throw Error('会话文件类型不受支持');
    total += stat.size;
    const hit = cached(relative, stat);
    let entry;
    if (hit) {
      const staleArtifactSemantic = logical === 'artifact-index/__session__.json' &&
        hit.artifactSemanticVersion !== ARTIFACT_INDEX_SEMANTIC_VERSION;
      const isTranscript = /^projects\/[^/]+\/__session__\.jsonl$/.test(logical);
      const staleTranscriptSemantic = isTranscript && hit.transcriptSemanticVersion !== TRANSCRIPT_SEMANTIC_VERSION;
      entry = {
        relative, sourcePath: file, hash: hit.hash, mode: stat.mode & 0o777, mtimeMs: stat.mtimeMs,
        size: stat.size, ctimeMs: stat.ctimeMs,
        semantic: !staleArtifactSemantic && !staleTranscriptSemantic && typeof hit.semantic === 'string' && hit.semantic ? hit.semantic : null,
        semanticAliases: Array.isArray(hit.aliases) ? hit.aliases : null,
        records: !staleTranscriptSemantic && Array.isArray(hit.records) ? hit.records : null,
        artifactIdentities: !staleArtifactSemantic && Array.isArray(hit.artifactIdentities) ? hit.artifactIdentities : null,
      };
    } else if (/^projects\/[^/]+\/__session__\.jsonl$/.test(logical)) {
      const parsed = await readTranscriptAsync(file, stat, knownIds);
      entry = {
        relative, sourcePath: file, hash: parsed.hash, mode: stat.mode & 0o777, mtimeMs: stat.mtimeMs,
        size: stat.size, ctimeMs: stat.ctimeMs, semantic: parsed.semantic,
        semanticAliases: [...knownIds], records: parsed.records,
      };
    } else {
      const hashed = await hashFileAsync(file, stat);
      entry = {
        relative, sourcePath: file, hash: hashed.hash, mode: stat.mode & 0o777, mtimeMs: stat.mtimeMs,
        size: stat.size, ctimeMs: stat.ctimeMs, semantic: null, semanticAliases: null, records: null,
      };
    }
    files.set(logical, entry);
    if (cache) {
      const cachedEntry = {
        size: entry.size, mtimeMs: entry.mtimeMs, ctimeMs: entry.ctimeMs, hash: entry.hash,
        mode: entry.mode, semantic: entry.semantic, aliases: entry.semanticAliases, records: entry.records,
      };
      if (logical === 'artifact-index/__session__.json') {
        cachedEntry.artifactSemanticVersion = ARTIFACT_INDEX_SEMANTIC_VERSION;
        if (Array.isArray(entry.artifactIdentities)) cachedEntry.artifactIdentities = [...entry.artifactIdentities];
      }
      if (/^projects\/[^/]+\/__session__\.jsonl$/.test(logical)) {
        cachedEntry.transcriptSemanticVersion = TRANSCRIPT_SEMANTIC_VERSION;
      }
      cache.set(relative, cachedEntry);
    }
  }

  const projects = path.join(root, 'projects');
  try {
    const projectsStat = await fs.promises.lstat(projects);
    if (projectsStat.isDirectory() && !projectsStat.isSymbolicLink()) {
      for (const entry of await fs.promises.readdir(projects, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        await visit('projects/' + entry.name + '/' + id + '.jsonl', 'projects/' + entry.name + '/__session__.jsonl');
        await visit('projects/' + entry.name + '/' + id, 'projects/' + entry.name + '/__session__');
      }
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const prefix of ['workspace/sessions', 'tasks', 'file-history']) await visit(prefix + '/' + id, prefix + '/__session__');
  await visit('artifact-index/' + id + '.json', 'artifact-index/__session__.json');

  const transcripts = [...files].filter(([key]) => /^projects\/[^/]+\/__session__\.jsonl$/.test(key));
  if (transcripts.length > 1) throw Error('会话消息文件不唯一，未同步');
  let records = null, transcriptKey = null;
  if (transcripts.length) {
    transcriptKey = transcripts[0][0];
    const entry = transcripts[0][1];
    if (!(entry.records && entry.semantic && aliasesEqual(entry.semanticAliases, knownIds))) {
      const parsed = await readTranscriptAsync(entry.sourcePath, entry, knownIds);
      if (parsed.hash !== entry.hash) throw Error('会话文件正在变化，请稍后重试');
      entry.records = parsed.records;
      entry.semantic = parsed.semantic;
      entry.semanticAliases = [...knownIds];
    }
    records = entry.records;
  }
  const indexEntry = files.get('artifact-index/__session__.json');
  if (indexEntry && !(indexEntry.semantic && aliasesEqual(indexEntry.semanticAliases, knownIds))) {
    let value;
    try { value = JSON.parse((await readStableBytesAsync(indexEntry)).toString('utf8')); }
    catch (error) {
      if (/变化/.test(String(error && error.message))) throw error;
      throw Error('会话产物索引损坏，未同步');
    }
    indexEntry.semantic = digest(JSON.stringify(canonicalArtifactIndex(value, knownIds)));
    indexEntry.semanticAliases = [...knownIds];
    indexEntry.artifactIdentities = artifactIndexIdentities(value, knownIds);
  }
  for (const entry of files.values()) {
    if (!entry.semantic) entry.semantic = entry.hash;
    if (cache) {
      const cachedEntry = {
        size: entry.size, mtimeMs: entry.mtimeMs, ctimeMs: entry.ctimeMs,
        hash: entry.hash, mode: entry.mode, semantic: entry.semantic,
        aliases: entry.semanticAliases ? [...entry.semanticAliases] : null,
        records: entry.records ? [...entry.records] : null,
      };
      if (entry.relative === 'artifact-index/__session__.json') {
        cachedEntry.artifactSemanticVersion = ARTIFACT_INDEX_SEMANTIC_VERSION;
        if (Array.isArray(entry.artifactIdentities)) cachedEntry.artifactIdentities = [...entry.artifactIdentities];
      }
      if (/^projects\/[^/]+\/__session__\.jsonl$/.test(entry.relative)) {
        cachedEntry.transcriptSemanticVersion = TRANSCRIPT_SEMANTIC_VERSION;
      }
      cache.set(entry.relative, cachedEntry);
    }
  }
  return { root, id, aliases: knownIds, files, records, transcriptKey, totalBytes: total, cache };
}

// A cheap invalidation marker for the automatic-copy hot path. It deliberately
// does not read file contents: the normal snapshot path remains the authority
// whenever the database revision or any shallow session marker changes. The
// workspace backup directories are excluded because they are local-only data.
async function readSessionFingerprintAsync(root, id) {
  if (!validSessionId(id)) throw Error('无效的会话标识');
  root = await fs.promises.realpath(path.resolve(root));
  const rootStat = await fs.promises.lstat(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw Error('会话目录无法读取');
  const markers = [];
  const addStat = async (relative, includeDirectoryTimes = true) => {
    const file = path.join(root, ...relative.split('/'));
    let stat;
    try { stat = await fs.promises.lstat(file); }
    catch (error) { if (error.code === 'ENOENT') { markers.push([relative, 'missing']); return null; } throw error; }
    if (stat.isSymbolicLink()) return null;
    markers.push([relative, stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : 'other', stat.size,
      includeDirectoryTimes || !stat.isDirectory() ? stat.mtimeMs : 0,
      includeDirectoryTimes || !stat.isDirectory() ? stat.ctimeMs : 0, stat.mode & 0o777]);
    return stat;
  };
  const addDirectoryChildren = async (relative, skipNames = new Set()) => {
    const stat = await addStat(relative, false);
    if (!stat) return;
    if (!stat.isDirectory()) throw Error('会话文件类型不受支持');
    const dir = path.join(root, ...relative.split('/'));
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (skipNames.has(entry.name)) continue;
      await addStat(relative + '/' + entry.name);
    }
  };
  const sessionRoot = 'workspace/sessions/' + id;
  await addDirectoryChildren(sessionRoot, new Set(['modify_backup', '.modify_backup_meta']));
  for (const relative of ['tasks/' + id, 'file-history/' + id]) await addDirectoryChildren(relative);
  await addStat('artifact-index/' + id + '.json');

  const projects = await addStat('projects', false);
  if (projects && projects.isDirectory()) {
    const projectRoot = path.join(root, 'projects');
    const entries = await fs.promises.readdir(projectRoot, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const prefix = 'projects/' + entry.name;
      await addStat(prefix, false);
      await addStat(prefix + '/' + id + '.jsonl');
      await addStat(prefix + '/' + id, false);
    }
  }
  return digest(JSON.stringify(markers));
}

// Hot-path marker: only fixed session roots and the shared projects directory.
// Normal WorkBuddy edits also advance the session DB revision; this marker
// catches file creation/removal without enumerating every project/session file.
async function readSessionQuickFingerprintAsync(root, id) {
  if (!validSessionId(id)) throw Error('无效的会话标识');
  root = await fs.promises.realpath(path.resolve(root));
  const markers = [];
  const add = async (relative) => {
    const file = path.join(root, ...relative.split('/'));
    try {
      const stat = await fs.promises.lstat(file);
      if (stat.isSymbolicLink()) return null;
      markers.push([relative, stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : 'other', stat.size,
        stat.mtimeMs, stat.ctimeMs, stat.mode & 0o777]);
    } catch (error) {
      if (error.code === 'ENOENT') { markers.push([relative, 'missing']); return null; }
      else throw error;
    }
    return file;
  };
  await add('workspace/sessions/' + id);
  await add('tasks/' + id);
  await add('file-history/' + id);
  await add('artifact-index/' + id + '.json');
  const projects = await add('projects');
  try {
    if (!projects) return digest(JSON.stringify(markers));
    const entries = await fs.promises.readdir(projects, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const prefix = 'projects/' + entry.name;
      await add(prefix);
      await add(prefix + '/' + id + '.jsonl');
      await add(prefix + '/' + id);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return digest(JSON.stringify(markers));
}

function compareSnapshots(left, right) {
  const a = left.records, b = right.records;
  if (!a && !b) throw Error('双方会话消息文件均缺失，未同步');
  if (!a || !b) {
    const missing = a ? right : left, complete = a ? left : right;
    // A missing journal is repairable only when surviving supporting files
    // agree. Unknown/different surviving content is never discarded.
    for (const [key, file] of missing.files) {
      if (!complete.files.has(key) || complete.files.get(key).semantic !== file.semantic) throw Error('会话消息缺失且附属文件不一致，未覆盖');
    }
    return { kind: a ? 'left-extends' : 'right-extends' };
  }
  if (left.transcriptKey !== right.transcriptKey) return { kind: 'conflict' };
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return { kind: 'conflict' };
  if (a.length !== b.length) return { kind: a.length > b.length ? 'left-extends' : 'right-extends' };
  let missingRight = false;
  let missingLeft = false;
  let indexRepair = false;
  for (const [key, file] of left.files) {
    const other = right.files.get(key);
    if (!other) { missingRight = true; continue; }
    if (other.semantic === file.semantic) continue;
    if (key === 'artifact-index/__session__.json') {
      // 消息逐条一致时，产物索引的差异永远不是「对话分叉」。它的语义只是索引：
      // 两侧用不同工具打开过同一文件，宿主就会记成不同类型（file-changes / media），
      // 同一个文件分裂成两条互不相交的身份 → 旧逻辑判成「内容已分叉」，而用户在
      // 弹窗里看到两边消息一模一样，无从选择。只在「源严格更全」时做单调修复，
      // 其余（目标更全 / 相等 / 各有独有）一律不动目标，避免覆盖用户更新的产物索引。
      const relation = artifactIndexRelation(file, other);
      if (relation === 'source-ahead') { missingRight = true; indexRepair = true; }
      continue;
    }
    return { kind: 'conflict' };
  }
  for (const key of right.files.keys()) if (!left.files.has(key)) missingLeft = true;
  return { kind: missingRight || missingLeft ? 'repair' : 'equal', missingRight, missingLeft, indexRepair };
}

// 冲突的可读原因：出问题时日志能直接指认「第几条消息 / 哪个文件」，
// 不用再靠人工逐条对比两侧快照。
function describeSnapshotDifference(left, right) {
  if (!left || !right) return '一侧快照缺失';
  if (left.transcriptKey !== right.transcriptKey) return '消息文件位置不同：' + left.transcriptKey + ' vs ' + right.transcriptKey;
  const a = left.records;
  const b = right.records;
  if (!a || !b) return '一侧缺少消息文件';
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) if (a[i] !== b[i]) return '第 ' + (i + 1) + ' 条记录内容不同（共 ' + a.length + '/' + b.length + ' 条）';
  if (a.length !== b.length) return '记录条数不同：' + a.length + ' vs ' + b.length;
  const diffs = [];
  for (const [key, file] of left.files) {
    const other = right.files.get(key);
    if (!other) diffs.push(key + '（仅源侧）');
    else if (other.semantic !== file.semantic) diffs.push(key);
  }
  for (const key of right.files.keys()) if (!left.files.has(key)) diffs.push(key + '（仅目标侧）');
  return diffs.length ? '附属文件不同：' + diffs.slice(0, 5).join(', ') : '未发现文件级差异';
}

// 产物索引的条目身份集合比较：谁更全，还是两边各有独有条目。
function artifactIndexRelation(leftFile, rightFile) {
  const a = leftFile && leftFile.artifactIdentities;
  const b = rightFile && rightFile.artifactIdentities;
  if (!Array.isArray(a) || !Array.isArray(b)) return null;
  const aSet = new Set(a);
  const bSet = new Set(b);
  let onlyLeft = 0;
  let onlyRight = 0;
  for (const id of a) if (!bSet.has(id)) onlyLeft += 1;
  for (const id of b) if (!aSet.has(id)) onlyRight += 1;
  if (onlyLeft && !onlyRight) return 'source-ahead';
  if (onlyRight && !onlyLeft) return 'target-ahead';
  if (!onlyLeft && !onlyRight) return 'equal';
  return 'diverged';
}

// Legacy copies can leave several physical sessions in the target account.
// Choose by complete content, never by timestamps or the mapping alone. Keep
// only hashes while scanning, so duplicate workspaces do not accumulate in RAM.
async function selectTargetSnapshot(source, targetIds, readTarget, preferredId) {
  const ordered = [...new Set(targetIds)].sort((a, b) => {
    if (a === preferredId) return -1;
    if (b === preferredId) return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const repairs = [], ancestors = [], descendants = [], errors = [];
  for (const id of ordered) {
    try {
      let snapshot = await readTarget(id);
      let comparison = compareSnapshots(source, snapshot);
      // WorkBuddy 5.6 can briefly expose a session file while the account
      // projection is still settling. A single conflict sample is not enough
      // evidence of an independent branch: retry the same target before the
      // caller allocates a new physical session id.
      if (comparison.kind === 'conflict') {
        for (const delayMs of [100, 200, 400]) {
          await new Promise(resolve => setTimeout(resolve, delayMs));
          try {
            const retry = await readTarget(id);
            const retryComparison = compareSnapshots(source, retry);
            snapshot = retry;
            comparison = retryComparison;
            if (comparison.kind !== 'conflict') break;
          } catch (error) {
            errors.push(error);
          }
        }
      }
      const candidate = { targetId: id, comparison, snapshot: {
        id: snapshot.id, records: snapshot.records, transcriptKey: snapshot.transcriptKey,
        files: new Map([...snapshot.files].map(([key, file]) => [key, {
          semantic: file.semantic,
          artifactIdentities: Array.isArray(file.artifactIdentities) ? file.artifactIdentities : null,
        }])),
      } };
      // An existing complete copy already satisfies this source, even when
      // other legacy copies have diverged or become unreadable.
      if (comparison.kind === 'equal') return candidate;
      if (comparison.kind === 'repair') repairs.push(candidate);
      if (comparison.kind === 'left-extends') ancestors.push(candidate);
      if (comparison.kind === 'right-extends') descendants.push(candidate);
    } catch (error) { errors.push(error); }
  }
  if (repairs.length) return repairs[0];
  const longestFirst = (a, b) => (b.snapshot.records?.length || 0) - (a.snapshot.records?.length || 0);
  if (descendants.length) {
    descendants.sort(longestFirst);
    const longest = descendants[0];
    // Several continuations of the source may be different branches. A
    // stored mapping must never decide which branch replaces that source.
    if (descendants.some(candidate => compareSnapshots(longest.snapshot, candidate.snapshot).kind === 'conflict')) {
      return { targetId: null, comparison: { kind: 'conflict' } };
    }
    return longest;
  }
  if (ancestors.length) return ancestors.sort(longestFirst)[0];
  // Unreadable content remains an actual failure when no safe match exists.
  if (errors.length) throw errors[0];
  return { targetId: null, comparison: { kind: 'conflict' } };
}

function unchanged(snapshot) {
  const now = readSnapshot(snapshot.root, snapshot.id, snapshot.aliases, snapshot.cache || null);
  return now.files.size === snapshot.files.size && [...snapshot.files].every(([key, file]) => now.files.get(key)?.hash === file.hash);
}

function removeSyncBackup(backup) {
  try { fs.rmSync(backup, { recursive: true, force: true }); } catch (_) {}
}

async function removeSyncBackupAsync(backup) {
  try { await fs.promises.rm(backup, { recursive: true, force: true }); } catch (_) {}
}

// Successful and fully rolled-back syncs have no remaining reader for their
// snapshots. Keep only recovery-needed backups, and age out crash leftovers
// when the daemon starts so old versions cannot grow the data directory forever.
function pruneSyncBackups(backupRoot, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const maxAgeMs = Number.isFinite(options.maxAgeMs) && options.maxAgeMs >= 0
    ? options.maxAgeMs : DEFAULT_SYNC_BACKUP_MAX_AGE_MS;
  const result = { removed: 0, retainedRecovery: 0 };
  let entries;
  try { entries = fs.readdirSync(backupRoot, { withFileTypes: true }); }
  catch (_) { return result; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !SYNC_BACKUP_DIR.test(entry.name)) continue;
    const backup = path.join(backupRoot, entry.name);
    let status = '';
    try {
      const journal = JSON.parse(fs.readFileSync(path.join(backup, 'journal.json'), 'utf8'));
      status = typeof journal.status === 'string' ? journal.status : '';
    } catch (_) {}
    if (status === 'recovery-needed') { result.retainedRecovery++; continue; }
    let ageMs = 0;
    try { ageMs = Math.max(0, now - fs.statSync(backup).mtimeMs); } catch (_) { continue; }
    const remove = status === 'committed' || status === 'rolled-back' ||
      (ageMs >= maxAgeMs && (status === 'prepared' || !status));
    if (!remove) continue;
    try { fs.rmSync(backup, { recursive: true, force: true }); result.removed++; } catch (_) {}
  }
  return result;
}

// Return lightweight operational metadata for the local rollback area. This
// deliberately reads directory entries and stat metadata only; backup
// contents never leave the machine and are never included in the response.
function inspectSyncBackups(backupRoot) {
  const result = { count: 0, totalBytes: 0, recoveryCount: 0, recoveryBytes: 0, pendingCount: 0 };
  let entries;
  try { entries = fs.readdirSync(backupRoot, { withFileTypes: true }); }
  catch (_) { return result; }
  const sizeOf = (file) => {
    let info;
    try { info = fs.lstatSync(file); } catch (_) { return 0; }
    if (info.isSymbolicLink()) return 0;
    if (info.isFile()) return info.size;
    if (!info.isDirectory()) return 0;
    let total = 0;
    let children;
    try { children = fs.readdirSync(file); } catch (_) { return 0; }
    for (const child of children) total += sizeOf(path.join(file, child));
    return total;
  };
  for (const entry of entries) {
    if (!entry.isDirectory() || !SYNC_BACKUP_DIR.test(entry.name)) continue;
    const backup = path.join(backupRoot, entry.name);
    let status = '';
    try {
      const journal = JSON.parse(fs.readFileSync(path.join(backup, 'journal.json'), 'utf8'));
      status = typeof journal.status === 'string' ? journal.status : '';
    } catch (_) {}
    const bytes = sizeOf(backup);
    result.count++;
    result.totalBytes += bytes;
    if (status === 'recovery-needed') {
      result.recoveryCount++;
      result.recoveryBytes += bytes;
    } else if (status === 'prepared' || !status) {
      result.pendingCount++;
    }
  }
  return result;
}

function targetRelative(logical, id) {
  return logical.split('/').map(part => part === '__session__' ? id : part === '__session__.jsonl' ? id + '.jsonl' : part === '__session__.json' ? id + '.json' : part).join('/');
}

function changedTargetFiles(changes, target) {
  const entries = [];
  const seen = new Set();
  for (const change of changes) {
    if (seen.has(change.key)) continue;
    seen.add(change.key);
    const file = target.files.get(change.key);
    // New source files have no old target bytes to restore. Only files that
    // will be overwritten or deleted need a rollback copy.
    if (file) entries.push([change.key, file]);
  }
  return entries;
}

// The CLI restores its runtime identity from transcript records, not the
// filename. Leaving A's sessionId in B's copy routes steer and permission
// events to A. Only rewrite the record envelope: tool arguments, results,
// message IDs and user text can legitimately contain the same string.
function rebindTranscriptLine(line, aliases, id) {
  if (!line.trim()) return line;
  let record;
  try { record = JSON.parse(line); } catch (_) { throw Error('会话消息文件未写完或已损坏，未同步'); }
  if (!record || typeof record !== 'object' || Array.isArray(record) || typeof record.type !== 'string') {
    throw Error('会话消息格式不受支持，未同步');
  }
  if (record.sessionId === id || !aliases.includes(record.sessionId)) return line;
  record.sessionId = id;
  return JSON.stringify(record) + (line.endsWith('\r') ? '\r' : '');
}

function transcriptLines(entry) {
  const text = entry.bytes ? entry.bytes.toString('utf8') : fs.readFileSync(entry.sourcePath, 'utf8');
  return text.split(/\r?\n/).filter((line) => line.trim());
}

function transcriptLineDigest(line, aliases) {
  const record = JSON.parse(line);
  return digest(JSON.stringify(canonicalTranscriptRecord(record, aliases)));
}

// 从一条 transcript 记录里提取「给人看的摘要」：角色 + 文本。
// 向导需要让用户判断「这条讲的是什么」，而不是看 JSON。
function transcriptLinePreview(line) {
  let record;
  try { record = JSON.parse(line); } catch (_) { return { role: 'unknown', text: '' }; }
  if (!record || typeof record !== 'object') return { role: 'unknown', text: '' };
  const role = String(record.role || record.type || 'unknown');
  const pickText = (value) => {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(pickText).filter(Boolean).join(' ');
    if (value && typeof value === 'object') {
      if (typeof value.text === 'string') return value.text;
      if (typeof value.content === 'string') return value.content;
      if (Array.isArray(value.content)) return pickText(value.content);
      if (typeof value.message === 'string') return value.message;
    }
    return '';
  };
  const text = pickText(record.content) || pickText(record.message) || pickText(record.text) || '';
  return { role, text: String(text).replace(/\s+/g, ' ').trim().slice(0, 400) };
}

// 真分叉的逐条差异：给冲突解决向导用。
// 返回共同前缀长度、两侧各自独有的记录摘要，供用户「逐条选择保留哪一边」。
// 只读，不改任何文件。
function diffTranscript(source, target, { limit = 200 } = {}) {
  const key = source.transcriptKey;
  if (!key || target.transcriptKey !== key) throw Error('双方会话消息文件位置不一致，无法对比');
  const sourceEntry = source.files.get(key);
  const targetEntry = target.files.get(key);
  if (!sourceEntry || !targetEntry) throw Error('会话消息文件缺失，无法对比');
  const aliases = Array.from(new Set([...(source.aliases || []), ...(target.aliases || []), source.id, target.id]));
  const sourceLines = transcriptLines(sourceEntry);
  const targetLines = transcriptLines(targetEntry);
  const sourceDigests = sourceLines.map((line) => transcriptLineDigest(line, aliases));
  const targetDigests = targetLines.map((line) => transcriptLineDigest(line, aliases));
  let prefix = 0;
  while (prefix < sourceDigests.length && prefix < targetDigests.length && sourceDigests[prefix] === targetDigests[prefix]) {
    prefix += 1;
  }
  // 判断目标侧记录是否「源侧完全没有」：完全不存在才算真独有（分叉）。
  // 若源侧存在同一条记录但位置不同，那只是顺序差异，单独标记出来，
  // 让向导能提示「可直接融合」而不是把它当成新内容。
  const sourceAll = new Set(sourceDigests);
  const sourceTail = new Set(sourceDigests.slice(prefix));
  const onlySource = [];
  const onlyTarget = [];
  const reordered = [];
  for (let i = prefix; i < sourceLines.length && onlySource.length < limit; i += 1) {
    onlySource.push(Object.assign({ index: i + 1, digest: sourceDigests[i] }, transcriptLinePreview(sourceLines[i])));
  }
  for (let i = prefix; i < targetLines.length && onlyTarget.length < limit + reordered.length; i += 1) {
    const item = Object.assign({ index: i + 1, digest: targetDigests[i] }, transcriptLinePreview(targetLines[i]));
    // 源侧完全没有 → 真独有，必须让用户决定。
    if (!sourceAll.has(targetDigests[i])) { onlyTarget.push(item); continue; }
    // 源侧有、且不在前缀里 → 顺序差异，不需要用户逐条决定。
    if (!sourceTail.has(targetDigests[i])) reordered.push(item);
  }
  return {
    prefix,
    sourceTotal: sourceLines.length,
    targetTotal: targetLines.length,
    onlySource,
    onlyTarget,
    reordered,
    truncated: sourceLines.length - prefix > limit || targetLines.length - prefix > limit,
    // 两侧独有记录互为对方已有内容 → 只是顺序不同，可安全自动融合。
    sameContentDifferentOrder:
      onlySource.length > 0 &&
      onlyTarget.length > 0 &&
      onlySource.length === onlyTarget.length &&
      onlySource.every((item) => onlyTarget.some((other) => other.digest === item.digest)),
  };
}

// 真分叉的「融合」：保留共同前缀，把目标分支独有的后续记录追加到源分支。
// 追加时把会话 id 重绑定到源 id，并跳过源里已经出现过的同一条记录，避免重复。
function mergeTranscriptBytes(source, target) {
  const key = source.transcriptKey;
  if (!key || target.transcriptKey !== key) throw Error('双方会话消息文件位置不一致，无法融合');
  const sourceEntry = source.files.get(key);
  const targetEntry = target.files.get(key);
  if (!sourceEntry || !targetEntry) throw Error('会话消息文件缺失，无法融合');
  const aliases = Array.from(new Set([...(source.aliases || []), ...(target.aliases || []), source.id, target.id]));
  const sourceLines = transcriptLines(sourceEntry);
  const targetLines = transcriptLines(targetEntry);
  const sourceDigests = sourceLines.map((line) => transcriptLineDigest(line, aliases));
  const targetDigests = targetLines.map((line) => transcriptLineDigest(line, aliases));
  let prefix = 0;
  while (prefix < sourceDigests.length && prefix < targetDigests.length && sourceDigests[prefix] === targetDigests[prefix]) {
    prefix += 1;
  }
  const seen = new Set(sourceDigests);
  const appended = [];
  let skipped = 0;
  for (let i = prefix; i < targetLines.length; i += 1) {
    if (seen.has(targetDigests[i])) { skipped += 1; continue; }
    seen.add(targetDigests[i]);
    appended.push(rebindTranscriptLine(targetLines[i], aliases, source.id));
  }
  const lines = sourceLines.concat(appended);
  return {
    bytes: Buffer.from(lines.join('\n') + '\n', 'utf8'),
    stats: { prefix, sourceLines: sourceLines.length, targetLines: targetLines.length, appended: appended.length, skipped },
  };
}

async function* reboundTranscript(file, aliases, id) {
  let pending = '';
  // Keep the async copy path streaming even for very large conversations.
  for await (const chunk of fs.createReadStream(file.sourcePath, { encoding: 'utf8', highWaterMark: 1024 * 1024 })) {
    const text = pending + chunk;
    let start = 0;
    const output = [];
    for (;;) {
      const newline = text.indexOf('\n', start);
      if (newline < 0) break;
      output.push(rebindTranscriptLine(text.slice(start, newline), aliases, id) + '\n');
      start = newline + 1;
    }
    pending = text.slice(start);
    if (output.length) yield output.join('');
  }
  if (pending) yield rebindTranscriptLine(pending, aliases, id);
}

async function reboundTranscriptInfo(file, aliases, id) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of reboundTranscript(file, aliases, id)) {
    hash.update(chunk);
    size += Buffer.byteLength(chunk);
  }
  return { hash: hash.digest('hex'), size };
}

function targetBytes(key, file, source, target) {
  if (/^projects\/[^/]+\/__session__\.jsonl$/.test(key)) {
    return Buffer.from(file.bytes.toString('utf8').split('\n')
      .map(line => rebindTranscriptLine(line, source.aliases, target.id)).join('\n'));
  }
  if (key !== 'artifact-index/__session__.json') return file.bytes;
  const index = JSON.parse(file.bytes.toString('utf8'));
  const artifacts = Array.isArray(index) ? index : index && index.artifacts;
  if (!Array.isArray(artifacts)) throw Error('产物索引格式不受支持');
  for (const artifact of artifacts) {
    if (artifact?._meta && source.aliases.includes(artifact._meta.ownerConversationId)) artifact._meta.ownerConversationId = target.id;
  }
  return Buffer.from(JSON.stringify(index));
}

async function applySnapshot(source, target, options) {
  const { backupRoot, commit = async () => {}, guard = async () => {}, missingOnly = false, keepExtra = false,
    onProgress = () => {} } = options;
  if (source.root !== target.root || source.id === target.id) throw Error('无效的会话同步目标');
  const changes = [];
  for (const [key, file] of source.files) {
    if (missingOnly && target.files.has(key)) continue;
    const bytes = targetBytes(key, file, source, target);
    if (target.files.get(key)?.hash === digest(bytes)) continue;
    changes.push({ key, relative: targetRelative(key, target.id), bytes, mode: file.mode, mtimeMs: file.mtimeMs });
  }
  // keepExtra：覆盖内容不同的文件，但不删除目标独有的文件（产物索引落后时用）。
  if (!missingOnly && !keepExtra) for (const [key, file] of target.files) {
    if (!source.files.has(key)) changes.push({ key, relative: file.relative, bytes: null });
  }
  const backupEntries = changedTargetFiles(changes, target);
  await guard();
  if (!unchanged(source) || !unchanged(target)) throw Error('会话文件正在变化，请稍后重试');
  fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  const backup = fs.mkdtempSync(path.join(backupRoot, 'sync-'));
  fs.chmodSync(backup, 0o700);
  for (const [key, file] of backupEntries) {
    const filePath = safePath(backup, 'files/' + key);
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(filePath, file.bytes, { mode: 0o600, flag: 'wx' });
  }
  const journal = { version: 1, sourceId: source.id, targetId: target.id, status: 'prepared', metadata: options.metadata || null,
    files: backupEntries.map(([key, file]) => ({ key, relative: file.relative, mode: file.mode, mtimeMs: file.mtimeMs })),
    changes: changes.map(change => ({ relative: change.relative, hash: change.bytes === null ? null : digest(change.bytes) })) };
  const journalFile = path.join(backup, 'journal.json');
  const save = () => fs.writeFileSync(journalFile, JSON.stringify(journal), { mode: 0o600 });
  save();
  const expected = new Map([...target.files].map(([key, file]) => [key, file.hash]));
  for (const change of changes) {
    if (change.bytes === null) expected.delete(change.key);
    else expected.set(change.key, digest(change.bytes));
  }
  let totalBytes = 0;
  const verifyPublished = () => {
    if (!unchanged(source)) throw Error('源会话正在变化，已停止同步');
    const now = readSnapshot(target.root, target.id, target.aliases, target.cache || null);
    if (now.files.size !== expected.size || [...expected].some(([key, hash]) => now.files.get(key)?.hash !== hash)) {
      throw Error('目标会话正在变化，已停止同步');
    }
    totalBytes = now.totalBytes;
  };
  const applied = [];
  try {
    // Snapshot all old bytes before publication. Recheck after the async guard.
    await guard();
    if (!unchanged(source) || !unchanged(target)) throw Error('会话文件正在变化，请稍后重试');
    for (const change of changes) {
      const file = safePath(target.root, change.relative);
      const old = target.files.get(change.key);
      const exists = fs.existsSync(file);
      if (old ? !exists || digest(fs.readFileSync(file)) !== old.hash : exists) throw Error('目标会话正在变化，已停止同步');
      if (change.bytes === null) fs.unlinkSync(file);
      else {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const staged = path.join(path.dirname(file), '.wbs-sync-' + crypto.randomUUID());
        try {
          fs.writeFileSync(staged, change.bytes, { mode: change.mode || 0o600, flag: 'wx' });
          if (digest(fs.readFileSync(staged)) !== digest(change.bytes)) throw Error('会话文件校验失败');
          fs.utimesSync(staged, new Date(change.mtimeMs), new Date(change.mtimeMs));
          fs.renameSync(staged, file);
          if (change.bytes !== null) onProgress({ bytes: change.bytes.length, relative: change.relative });
        } finally { if (fs.existsSync(staged)) fs.unlinkSync(staged); }
      }
      applied.push(change);
    }
    verifyPublished();
    // The DB adapter calls this again after its asynchronous row/idle checks.
    await commit(verifyPublished);
    journal.status = 'committed';
    // Metadata already committed: a journal I/O failure must not undo files.
    let journalPending = false;
    try { save(); } catch (_) { journalPending = true; }
    removeSyncBackup(backup);
    // Count only newly published payload bytes. Backups, unchanged files and
    // removals are not copied session data; rolled-back writes never reach here.
    const copiedBytes = changes.reduce((sum, change) => sum + (change.bytes ? change.bytes.length : 0), 0);
    return { backup, copied: changes.length, copiedBytes, journalPending, totalBytes };
  } catch (error) {
    // Do not roll back over an official write that happened after publication.
    let incomplete = false;
    for (const change of applied.reverse()) {
      try {
        const file = safePath(target.root, change.relative);
        if (change.bytes === null ? fs.existsSync(file) : !fs.existsSync(file) || digest(fs.readFileSync(file)) !== digest(change.bytes)) { incomplete = true; continue; }
        const old = target.files.get(change.key);
        if (old) {
          fs.writeFileSync(file, old.bytes, { mode: old.mode });
          fs.utimesSync(file, new Date(old.mtimeMs), new Date(old.mtimeMs));
        } else if (fs.existsSync(file)) fs.unlinkSync(file);
      } catch (_) { incomplete = true; }
    }
    journal.status = incomplete ? 'recovery-needed' : 'rolled-back';
    try { save(); } catch (_) { /* Keep the original failure and retained backup. */ }
    if (!incomplete) removeSyncBackup(backup);
    throw error;
  }
}

async function unchangedAsync(snapshot) {
  const now = snapshot.reread ? await snapshot.reread() : await readSnapshotAsync(snapshot.root, snapshot.id, snapshot.aliases, snapshot.cache || null);
  return now.files.size === snapshot.files.size &&
    [...snapshot.files].every(([key, file]) => now.files.get(key)?.hash === file.hash);
}

async function targetBytesAsync(key, file, source, target) {
  if (source.rewriteBytes) return source.rewriteBytes(key, file, target);
  if (key !== 'artifact-index/__session__.json') return null;
  const bytes = await readStableBytesAsync(file);
  const index = JSON.parse(bytes.toString('utf8'));
  const artifacts = Array.isArray(index) ? index : index && index.artifacts;
  if (!Array.isArray(artifacts)) throw Error('产物索引格式不受支持');
  for (const artifact of artifacts) {
    if (artifact?._meta && source.aliases.includes(artifact._meta.ownerConversationId)) artifact._meta.ownerConversationId = target.id;
  }
  return Buffer.from(JSON.stringify(index));
}

async function existingHashAsync(file) {
  try { return (await hashFileAsync(file)).hash; }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function applySnapshotAsync(source, target, options) {
  const { backupRoot, commit = async () => {}, guard = async () => {}, missingOnly = false, keepExtra = false,
    onProgress = () => {} } = options;
  const repairIdentityOnly = options[RUNTIME_IDENTITY_REPAIR] === true && source === target;
  if (source.root !== target.root || (source.id === target.id && !repairIdentityOnly)) throw Error('无效的会话同步目标');
  const changes = [];
  for (const [key, file] of source.files) {
    if (repairIdentityOnly && key !== source.transcriptKey) continue;
    if (missingOnly && target.files.has(key)) continue;
    const bytes = await targetBytesAsync(key, file, source, target);
    const rebind = !source.rewriteBytes && /^projects\/[^/]+\/__session__\.jsonl$/.test(key);
    const rewritten = rebind ? await reboundTranscriptInfo(file, source.aliases, target.id) : null;
    const hash = rewritten ? rewritten.hash : bytes ? digest(bytes) : file.hash;
    if (target.files.get(key)?.hash === hash) continue;
    changes.push({
      key, relative: target.resolveRelative ? target.resolveRelative(key) : targetRelative(key, target.id), bytes, sourceFile: file,
      rebind, hash, size: rewritten ? rewritten.size : bytes ? bytes.length : file.size, mode: file.mode, mtimeMs: file.mtimeMs,
    });
  }
  // keepExtra：覆盖内容不同的文件，但不删除目标独有的文件（产物索引落后时用）。
  if (!missingOnly && !keepExtra) for (const [key, file] of target.files) {
    if (!source.files.has(key)) changes.push({ key, relative: file.relative, bytes: null, sourceFile: null, hash: null, size: 0 });
  }
  if (repairIdentityOnly && !changes.length) return { copied: 0, copiedBytes: 0, totalBytes: target.totalBytes };
  const backupEntries = changedTargetFiles(changes, target);
  await guard();
  if (!await unchangedAsync(source) || !await unchangedAsync(target)) throw Error('会话文件正在变化，请稍后重试');
  await fs.promises.mkdir(backupRoot, { recursive: true, mode: 0o700 });
  const backup = await fs.promises.mkdtemp(path.join(backupRoot, 'sync-'));
  await fs.promises.chmod(backup, 0o700);
  for (const [key, file] of backupEntries) {
    const filePath = await safePathAsync(backup, 'files/' + key);
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    await fs.promises.copyFile(file.sourcePath, filePath, fs.constants.COPYFILE_EXCL);
    await fs.promises.chmod(filePath, 0o600);
    if ((await hashFileAsync(filePath)).hash !== file.hash) throw Error('会话备份校验失败');
  }
  const journal = {
    version: 1, sourceId: source.id, targetId: target.id, status: 'prepared', metadata: options.metadata || null,
    files: backupEntries.map(([key, file]) => ({ key, relative: file.relative, mode: file.mode, mtimeMs: file.mtimeMs })),
    changes: changes.map(change => ({ relative: change.relative, hash: change.hash })),
  };
  const journalFile = path.join(backup, 'journal.json');
  const save = () => fs.promises.writeFile(journalFile, JSON.stringify(journal), { mode: 0o600 });
  await save();
  const expected = new Map([...target.files].map(([key, file]) => [key, file.hash]));
  for (const change of changes) {
    if (change.hash === null) expected.delete(change.key);
    else expected.set(change.key, change.hash);
  }
  let totalBytes = 0;
  const verifyPublished = async () => {
    if (!repairIdentityOnly && !await unchangedAsync(source)) throw Error('源会话正在变化，已停止同步');
    const now = target.reread ? await target.reread() : await readSnapshotAsync(target.root, target.id, target.aliases, target.cache || null);
    if (now.files.size !== expected.size || [...expected].some(([key, hash]) => now.files.get(key)?.hash !== hash)) {
      throw Error('目标会话正在变化，已停止同步');
    }
    totalBytes = now.totalBytes;
  };
  const applied = [];
  try {
    await guard();
    if (!await unchangedAsync(source) || !await unchangedAsync(target)) throw Error('会话文件正在变化，请稍后重试');
    for (const change of changes) {
      const file = await safePathAsync(target.root, change.relative);
      const old = target.files.get(change.key);
      const currentHash = await existingHashAsync(file);
      if (old ? currentHash !== old.hash : currentHash !== null) throw Error('目标会话正在变化，已停止同步');
      if (change.hash === null) {
        await fs.promises.unlink(file);
      } else {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        const staged = path.join(path.dirname(file), '.wbs-sync-' + crypto.randomUUID());
        try {
          if (change.rebind) {
            // change.hash was computed from the source file at snapshot time.
            // rebind re-reads the source while writing, so a live session that
            // grew in between always mismatches — that is a stale expectation,
            // not a corrupt write. Publish what was actually written and let
            // verifyPublished() re-check the real bytes afterwards.
            await pipeline(
              Readable.from(reboundTranscript(change.sourceFile, source.aliases, target.id)),
              fs.createWriteStream(staged, { mode: change.mode || 0o600, flags: 'wx' })
            );
            expected.set(change.key, (await hashFileAsync(staged)).hash);
          } else {
            if (change.bytes) await fs.promises.writeFile(staged, change.bytes, { mode: change.mode || 0o600, flag: 'wx' });
            else await fs.promises.copyFile(change.sourceFile.sourcePath, staged, fs.constants.COPYFILE_EXCL);
            if ((await hashFileAsync(staged)).hash !== change.hash) throw Error('会话文件校验失败');
          }
          await fs.promises.chmod(staged, change.mode || 0o600);
          await fs.promises.utimes(staged, new Date(change.mtimeMs), new Date(change.mtimeMs));
          await fs.promises.rename(staged, file);
          // Report only after the published target has been replaced. The
          // daemon uses this to update the live "actual written" counter.
          if (change.hash !== null) await onProgress({ bytes: change.size, relative: change.relative });
        } finally { try { await fs.promises.unlink(staged); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
      }
      applied.push(change);
    }
    await verifyPublished();
    await commit(verifyPublished);
    journal.status = 'committed';
    let journalPending = false;
    try { await save(); } catch (_) { journalPending = true; }
    await removeSyncBackupAsync(backup);
    const copiedBytes = changes.reduce((sum, change) => sum + (change.hash === null ? 0 : change.size), 0);
    return { backup, copied: changes.length, copiedBytes, journalPending, totalBytes };
  } catch (error) {
    let incomplete = false;
    for (const change of applied.reverse()) {
      try {
        const file = await safePathAsync(target.root, change.relative);
        const currentHash = await existingHashAsync(file);
        if (change.hash === null ? currentHash !== null : currentHash !== change.hash) { incomplete = true; continue; }
        const old = target.files.get(change.key);
        if (old) {
          const backupFile = await safePathAsync(backup, 'files/' + change.key);
          await fs.promises.mkdir(path.dirname(file), { recursive: true });
          await fs.promises.copyFile(backupFile, file);
          await fs.promises.chmod(file, old.mode || 0o600);
          await fs.promises.utimes(file, new Date(old.mtimeMs), new Date(old.mtimeMs));
        } else if (currentHash !== null) await fs.promises.unlink(file);
      } catch (_) { incomplete = true; }
    }
    journal.status = incomplete ? 'recovery-needed' : 'rolled-back';
    try { await save(); } catch (_) { /* Keep the original failure and retained backup. */ }
    if (!incomplete) await removeSyncBackupAsync(backup);
    throw error;
  }
}

// Repair the destination's own records, never overwrite a newer continuation
// with its source. Reuse the guarded, backed-up, atomic publication/rollback.
async function repairRuntimeIdentity(snapshot, options) {
  return applySnapshotAsync(snapshot, snapshot, { ...options, [RUNTIME_IDENTITY_REPAIR]: true });
}

module.exports = {
  readSessionSizes, readSnapshot, readSnapshotAsync, readSessionFingerprintAsync, readSessionQuickFingerprintAsync, compareSnapshots, selectTargetSnapshot,
  // 空壳会话（官方首页预热行）没有消息文件，复制计划据此跳过而不报失败。
  hasSessionTranscript,
  describeSnapshotDifference, TRANSCRIPT_SEMANTIC_VERSION,
  applySnapshot, applySnapshotAsync, repairRuntimeIdentity, pruneSyncBackups, inspectSyncBackups,
  // Exposed for the artifact-index semantic regression test.
  canonicalArtifactIndex, artifactIndexIdentities, artifactIndexRelation, ARTIFACT_INDEX_SEMANTIC_VERSION,
  // Exposed for the transcript fingerprint regression test（本地记录 id / 外键不计入语义指纹）.
  canonicalTranscriptRecord,
  // Exposed for the divergence resolution path (融合) and its regression test.
  mergeTranscriptBytes,
  // Exposed for the conflict resolution wizard (逐条差异) and its regression test.
  diffTranscript, transcriptLinePreview,
};
