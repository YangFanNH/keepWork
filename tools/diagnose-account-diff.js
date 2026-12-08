#!/usr/bin/env node
'use strict';
// 只读诊断：两个账号之间「会让侧边栏看起来不一样」的差异。
//
// 覆盖：
//   1. 分组（spaces）：只在一侧 / 字段不同 / 墓碑；
//   2. 会话集合：按 lineage 配对后只有一侧有可见副本；
//   3. 任务标记 is_playground：决定会话落在「最近」还是分组里；
//   4. 生命周期：归档 / 未读 / 删除；
//   5. 仅统计、不算问题：cwd 正反斜杠写法、model（账号侧运行态）。
//
// 用法：
//   node --experimental-sqlite tools/diagnose-account-diff.js
//   node --experimental-sqlite tools/diagnose-account-diff.js --json
//
// 退出码：0 = 没有需要处理的差异；1 = 有差异（分组 / 任务标记 / 会话集合 / 生命周期）。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const HOME = os.homedir();
const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const at = args.indexOf(name);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};
const DB = argValue('--db', path.join(HOME, '.workbuddy', 'workbuddy.db'));
const META = argValue('--meta', path.join(HOME, 'AppData', 'Roaming', 'keepWork', 'meta.json'));
const asJson = args.includes('--json');

const canonical = (value) => String(value == null ? '' : value).replace(/\\/g, '/').replace(/\/+$/, '').trim().toLowerCase();

const db = new DatabaseSync(DB, { readOnly: true });
const query = (sql, ...params) => db.prepare(sql).all(...params);

const meta = JSON.parse(fs.readFileSync(META, 'utf8'));
const accounts = Object.values(meta.accounts || {}).map((item) => ({
  uid: String(item.uid || ''), name: String(item.nickname || item.uid || ''),
})).filter((item) => item.uid);
if (accounts.length < 2) {
  console.error('账号数量不足两个，无法对比：' + JSON.stringify(accounts));
  process.exit(2);
}
const [A, B] = accounts;
const label = (uid) => (accounts.find((item) => item.uid === uid) || { name: uid }).name + '(' + uid.slice(0, 8) + ')';

const report = { db: DB, meta: META, accounts: accounts.map((item) => ({ uid: item.uid, name: item.name })), sections: {} };

// ---------- 1. 分组 ----------
function readSpaces(uid) {
  const rows = query('SELECT id, user_id, name, primary_folder_path, create_folder_path, pinned, sort_order, deleted_at, updated_at FROM spaces WHERE user_id = ?', uid);
  const folders = new Map();
  for (const row of query('SELECT space_id, path, sort_order FROM space_folders WHERE space_id IN (SELECT id FROM spaces WHERE user_id = ?)', uid)) {
    const key = String(row.space_id);
    if (!folders.has(key)) folders.set(key, []);
    folders.get(key).push(canonical(row.path));
  }
  return rows.map((row) => ({
    id: String(row.id),
    name: String(row.name || ''),
    path: canonical(row.primary_folder_path || row.create_folder_path),
    pinned: Number(row.pinned || 0) ? 1 : 0,
    sortOrder: row.sort_order === null || row.sort_order === undefined || row.sort_order === '' ? null : Number(row.sort_order),
    dead: Number(row.deleted_at || 0) > 0,
    folders: (folders.get(String(row.id)) || []).sort(),
  }));
}
const spacesA = readSpaces(A.uid);
const spacesB = readSpaces(B.uid);
const identity = (space) => space.path || ('name:' + canonical(space.name));
const mapA = new Map(spacesA.map((item) => [identity(item), item]));
const mapB = new Map(spacesB.map((item) => [identity(item), item]));
const onlyA = [...mapA].filter(([key]) => !mapB.has(key)).map(([, item]) => item);
const onlyB = [...mapB].filter(([key]) => !mapA.has(key)).map(([, item]) => item);
const fieldDiffs = [];
for (const [key, left] of mapA) {
  const right = mapB.get(key);
  if (!right) continue;
  const diffs = [];
  if (left.name !== right.name) diffs.push({ field: 'name', a: left.name, b: right.name });
  if (left.pinned !== right.pinned) diffs.push({ field: 'pinned', a: left.pinned, b: right.pinned });
  if (left.sortOrder !== right.sortOrder) diffs.push({ field: 'sortOrder', a: left.sortOrder, b: right.sortOrder });
  if (left.dead !== right.dead) diffs.push({ field: 'alive', a: !left.dead, b: !right.dead });
  if (JSON.stringify(left.folders) !== JSON.stringify(right.folders)) diffs.push({ field: 'folders', a: left.folders, b: right.folders });
  if (diffs.length) fieldDiffs.push({ key, name: left.name, diffs });
}
report.sections.spaces = {
  aliveA: spacesA.filter((item) => !item.dead).length,
  aliveB: spacesB.filter((item) => !item.dead).length,
  onlyA: onlyA.map((item) => ({ id: item.id, name: item.name, path: item.path, dead: item.dead })),
  onlyB: onlyB.map((item) => ({ id: item.id, name: item.name, path: item.path, dead: item.dead })),
  fieldDiffs,
};

// ---------- 2/3/4. 会话 ----------
const sessionRows = new Map(query(
  'SELECT id, user_id, title, custom_title, cwd, space_id, status, is_playground, deleted_at, unread, model, updated_at FROM sessions'
).map((row) => [String(row.id), row]));
const visible = (row) => row && (row.deleted_at === null || row.deleted_at === undefined || row.deleted_at === '' || Number(row.deleted_at) <= 0);
const titleOf = (row) => String(row.custom_title || row.title || '').slice(0, 40);

const lineages = (meta.autoCopy && meta.autoCopy.sessions) || {};
const pairs = [];
const singleSided = [];
for (const [lineageId, record] of Object.entries(lineages)) {
  const members = (record && record.members) || [];
  const a = members.map((item) => sessionRows.get(String(item.id))).filter((row) => row && row.user_id === A.uid && visible(row));
  const b = members.map((item) => sessionRows.get(String(item.id))).filter((row) => row && row.user_id === B.uid && visible(row));
  if (a.length && b.length) pairs.push({ lineageId, a: a[0], b: b[0] });
  else if (a.length || b.length) singleSided.push({ lineageId, side: a.length ? 'A' : 'B', row: (a[0] || b[0]) });
}
const taskFlagDiffs = [];
const lifecycleDiffs = [];
const cwdStyleDiffs = [];
const modelDiffs = [];
for (const pair of pairs) {
  const flagA = Number(pair.a.is_playground || 0) ? 1 : 0;
  const flagB = Number(pair.b.is_playground || 0) ? 1 : 0;
  if (flagA !== flagB) {
    taskFlagDiffs.push({ title: titleOf(pair.a), aId: pair.a.id, bId: pair.b.id, a: flagA, b: flagB, cwd: String(pair.a.cwd || '') });
  }
  const statusA = String(pair.a.status || '');
  const statusB = String(pair.b.status || '');
  const unreadA = Number(pair.a.unread || 0) ? 1 : 0;
  const unreadB = Number(pair.b.unread || 0) ? 1 : 0;
  if (statusA !== statusB || unreadA !== unreadB) {
    lifecycleDiffs.push({ title: titleOf(pair.a), aId: pair.a.id, bId: pair.b.id, statusA, statusB, unreadA, unreadB });
  }
  if (String(pair.a.cwd || '') !== String(pair.b.cwd || '')) {
    cwdStyleDiffs.push({ title: titleOf(pair.a), a: String(pair.a.cwd || ''), b: String(pair.b.cwd || '') });
  }
  if (String(pair.a.model || '') !== String(pair.b.model || '')) {
    modelDiffs.push({ title: titleOf(pair.a), a: String(pair.a.model || ''), b: String(pair.b.model || '') });
  }
}
report.sections.sessions = {
  paired: pairs.length,
  singleSided: singleSided.map((item) => ({
    side: item.side, id: item.row.id, title: titleOf(item.row),
    status: String(item.row.status || ''),
    isPlayground: Number(item.row.is_playground || 0) ? 1 : 0,
    // 运行中的会话复制管线会拒绝，等它结束后由 15 分钟巡检补齐，不算「差异」。
    running: String(item.row.status || '') === 'working',
  })),
  taskFlagDiffs,
  lifecycleDiffs,
  cwdStyleDiffs,
  modelDiffs,
};

// 每个账号「最近」区会显示什么：非归档的任务会话 + 未归组会话
function recentBucket(uid) {
  const rows = query(
    "SELECT id, title, custom_title, cwd, space_id, is_playground, status FROM sessions WHERE user_id = ? AND deleted_at IS NULL AND COALESCE(is_background_automation, 0) = 0",
    uid
  );
  const recent = rows.filter((row) => String(row.status || '') !== 'archived' &&
    (Number(row.is_playground || 0) === 1 || !row.space_id || row.space_id === '' || row.space_id === '-1'));
  return recent.map((row) => ({ id: String(row.id), title: String(row.custom_title || row.title || '').slice(0, 40), isPlayground: Number(row.is_playground || 0) ? 1 : 0 }));
}
report.sections.recent = { a: recentBucket(A.uid), b: recentBucket(B.uid) };

db.close();

const blocking = (report.sections.spaces.onlyA.filter((item) => !item.dead).length +
  report.sections.spaces.onlyB.filter((item) => !item.dead).length +
  report.sections.spaces.fieldDiffs.length +
  report.sections.sessions.taskFlagDiffs.length +
  report.sections.sessions.lifecycleDiffs.length +
  report.sections.sessions.singleSided.filter((item) => !item.running).length) > 0;

if (asJson) {
  console.log(JSON.stringify({ ok: !blocking, ...report }, null, 2));
  process.exit(blocking ? 1 : 0);
}

const S = report.sections;
console.log(`数据库: ${DB}`);
console.log(`账号 A: ${label(A.uid)}   账号 B: ${label(B.uid)}`);
console.log('');
console.log('===== 1. 分组（spaces）=====');
console.log(`存活分组：A ${S.spaces.aliveA} / B ${S.spaces.aliveB}`);
console.log(`只在 A：${S.spaces.onlyA.length}  只在 B：${S.spaces.onlyB.length}  字段差异：${S.spaces.fieldDiffs.length}`);
for (const item of S.spaces.onlyA) console.log(`   仅 A ${item.dead ? '[已删]' : '[存活]'} ${item.name}  ${item.path}`);
for (const item of S.spaces.onlyB) console.log(`   仅 B ${item.dead ? '[已删]' : '[存活]'} ${item.name}  ${item.path}`);
for (const item of S.spaces.fieldDiffs) console.log(`   差异 ${item.name}  ${item.key} → ${JSON.stringify(item.diffs)}`);
console.log('');
console.log('===== 2. 会话集合 =====');
console.log(`可配对血缘：${S.sessions.paired}   单边可见：${S.sessions.singleSided.length}`);
for (const item of S.sessions.singleSided) {
  console.log(`   仅 ${item.side} ${item.id.slice(0, 8)} ${item.isPlayground ? '[任务]' : ''} ${item.running ? '[运行中，结束后自动补齐]' : item.status} ${JSON.stringify(item.title)}`);
}
console.log('');
console.log('===== 3. 任务标记（决定会话落在「最近」还是分组）=====');
console.log(`不一致：${S.sessions.taskFlagDiffs.length}`);
for (const item of S.sessions.taskFlagDiffs) {
  console.log(`   ${JSON.stringify(item.title)}  A=${item.a} B=${item.b}  ${item.cwd}`);
}
console.log('');
console.log('===== 4. 生命周期（归档 / 未读）=====');
console.log(`不一致：${S.sessions.lifecycleDiffs.length}`);
for (const item of S.sessions.lifecycleDiffs) {
  console.log(`   ${JSON.stringify(item.title)}  status A=${item.statusA} B=${item.statusB}  unread A=${item.unreadA} B=${item.unreadB}`);
}
console.log('');
console.log('===== 5. 仅统计（不影响侧边栏）=====');
console.log(`cwd 正反斜杠写法不同：${S.sessions.cwdStyleDiffs.length}`);
console.log(`model 不同（账号侧运行态）：${S.sessions.modelDiffs.length}`);
console.log('');
console.log('===== 6. 「最近」区实际会显示的会话 =====');
console.log(`A：${S.recent.a.length} 条`);
for (const item of S.recent.a) console.log(`   ${item.isPlayground ? '[任务]' : '[未归组]'} ${JSON.stringify(item.title)}`);
console.log(`B：${S.recent.b.length} 条`);
for (const item of S.recent.b) console.log(`   ${item.isPlayground ? '[任务]' : '[未归组]'} ${JSON.stringify(item.title)}`);
console.log('');
console.log(blocking ? '结论：存在需要处理的差异。' : '结论：两侧在分组 / 任务标记 / 会话集合 / 生命周期上一致。');
process.exit(blocking ? 1 : 0);
