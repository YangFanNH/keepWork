#!/usr/bin/env node
'use strict';
/**
 * 只读诊断：冲突血缘两侧到底差在哪，以及两侧会话集合/分组差异。
 *
 * 用法：
 *   node --experimental-sqlite tools/diagnose-conflicts.js
 *   node --experimental-sqlite tools/diagnose-conflicts.js --lineage <lineageId>:<副本A>:<副本B>
 *   node --experimental-sqlite tools/diagnose-conflicts.js --all --limit 30
 *
 * 血缘来源优先级：--lineage 显式指定 > session-diverged.json 登记簿 > 自动扫描两侧行不一致的血缘。
 * 数据位置见 tools/lib/local.js（--db / --wb / --data 可覆盖）。
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const local = require('./lib/local');

const db = new DatabaseSync(local.dbPath(), { readOnly: true });
const q = (sql, ...args) => db.prepare(sql).all(...args);

const meta = local.readMeta();
const { a: UID_A, b: UID_B, label: accountLabel } = local.pickAccounts(meta);
const shortA = UID_A.slice(0, 4);
const shortB = UID_B.slice(0, 4);
const tag = (uid) => (uid === UID_A ? `A(${shortA})` : `B(${shortB})`);

const LIMIT = local.argv.includes('--all') ? Infinity : Number(local.argValue('--limit', 10)) || 10;

/** 血缘登记簿里每侧的活跃副本 id */
function membersByUid(rec, lineageId, ac) {
  const members = (rec && rec.members) || [];
  const mapping = (ac.copies && ac.copies[lineageId]) || {};
  const pick = (uid) => {
    const preferred = mapping[uid] && mapping[uid].targetId ? String(mapping[uid].targetId) : '';
    const ids = members
      .filter((m) => String(m.uid) === uid && m.superseded !== true)
      .map((m) => String(m.id || ''))
      .filter(Boolean);
    if (preferred && ids.includes(preferred)) return preferred;
    return ids[ids.length - 1] || '';
  };
  return { idA: pick(UID_A), idB: pick(UID_B) };
}

/** 1) 分叉登记簿里已登记的血缘 */
function registeredPairs() {
  const file = path.join(local.dataDir(), 'session-diverged.json');
  const out = [];
  try {
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    const entries = Array.isArray(store.entries) ? store.entries : Object.values(store.entries || {});
    for (const entry of entries) {
      const lineageId = String(entry.lineageId || entry.lineage || '');
      if (!lineageId) continue;
      const sides = entry.sides || entry.members || entry.copies || {};
      const idA = String((sides[UID_A] && (sides[UID_A].id || sides[UID_A])) || entry.idA || '');
      const idB = String((sides[UID_B] && (sides[UID_B].id || sides[UID_B])) || entry.idB || '');
      if (idA && idB) out.push([lineageId, idA, idB]);
    }
  } catch (_) { /* 登记簿不存在或为空 */ }
  return out;
}

/** 2) 自动扫描：同一血缘两侧的库内行在删除态/状态/标题上不一致
 *  （space_id 一定不同 —— 分组 id 按账号生成，不算差异） */
function scannedPairs() {
  const ac = meta.autoCopy || {};
  const out = [];
  for (const [lineageId, rec] of Object.entries(ac.sessions || {})) {
    const { idA, idB } = membersByUid(rec, lineageId, ac);
    if (!idA || !idB) continue;
    const rowA = q('SELECT status,title,custom_title,deleted_at FROM sessions WHERE id=?', idA)[0];
    const rowB = q('SELECT status,title,custom_title,deleted_at FROM sessions WHERE id=?', idB)[0];
    if (!rowA || !rowB) { out.push([lineageId, idA, idB]); continue; }
    const title = (row) => String(row.custom_title || row.title || '').trim();
    if (String(rowA.status || '') !== String(rowB.status || '')
      || String(rowA.deleted_at || '') !== String(rowB.deleted_at || '')
      || title(rowA) !== title(rowB)) {
      out.push([lineageId, idA, idB]);
    }
  }
  return out;
}

/** --lineage <lineageId>:<idA>:<idB>，可重复 */
function explicitPairs() {
  const out = [];
  for (let i = 0; i < local.argv.length; i += 1) {
    if (local.argv[i] !== '--lineage') continue;
    const parts = String(local.argv[i + 1] || '').split(':');
    if (parts.length === 3) out.push(parts);
    i += 1;
  }
  return out;
}

const explicit = explicitPairs();
let source = '命令行指定';
let pairs = explicit;
if (!pairs.length) {
  pairs = registeredPairs();
  source = '分叉登记簿';
}
if (!pairs.length) {
  pairs = scannedPairs();
  source = '自动扫描（两侧行不一致）';
}
const total = pairs.length;
if (Number.isFinite(LIMIT)) pairs = pairs.slice(0, LIMIT);

console.log(`账号：${accountLabel(UID_A)} / ${accountLabel(UID_B)}`);
console.log(`血缘来源：${source}；共 ${total} 条${total > pairs.length ? `，本次显示前 ${pairs.length} 条（--all 看全部）` : ''}`);

console.log('\n=========== 冲突血缘两侧行对比 ===========');
if (!pairs.length) console.log('  （没有发现两侧不一致的血缘）');
for (const [lineage, idA, idB] of pairs) {
  console.log('\n### lineage', lineage.slice(0, 8));
  for (const [label, id, uid] of [[tag(UID_A), idA, UID_A], [tag(UID_B), idB, UID_B]]) {
    const row = q('SELECT id,user_id,title,custom_title,status,space_id,updated_at,last_activity_at,deleted_at FROM sessions WHERE id=?', id)[0];
    if (!row) { console.log(' ', label, id.slice(0, 8), '=> 行不存在'); continue; }
    console.log(' ', label, id.slice(0, 8), '| status', row.status, '| deleted', row.deleted_at, '| space', row.space_id);
    console.log('      title:', JSON.stringify(row.title), 'custom:', JSON.stringify(row.custom_title));
    console.log('      updated_at', row.updated_at, 'last_activity', row.last_activity_at);
  }
}

console.log('\n=========== 两侧会话集合统计 ===========');
for (const [label, uid] of [[tag(UID_A), UID_A], [tag(UID_B), UID_B]]) {
  const all = q('SELECT COUNT(*) c FROM sessions WHERE user_id=?', uid)[0].c;
  const live = q('SELECT COUNT(*) c FROM sessions WHERE user_id=? AND deleted_at IS NULL AND COALESCE(is_background_automation,0)=0', uid)[0].c;
  const soft = q('SELECT COUNT(*) c FROM sessions WHERE user_id=? AND deleted_at>0', uid)[0].c;
  const bg = q('SELECT COUNT(*) c FROM sessions WHERE user_id=? AND COALESCE(is_background_automation,0)<>0', uid)[0].c;
  const nullSpace = q('SELECT COUNT(*) c FROM sessions WHERE user_id=? AND deleted_at IS NULL AND COALESCE(is_background_automation,0)=0 AND space_id IS NULL', uid)[0].c;
  console.log(label, '全部', all, '| 可见', live, '| 软删', soft, '| 后台自动化', bg, '| 可见且无分组', nullSpace);
}

console.log('\n=========== 两侧「最近」(space_id IS NULL) 差异 ===========');
const recent = (uid) => q('SELECT id,title,custom_title,cwd,updated_at FROM sessions WHERE user_id=? AND deleted_at IS NULL AND COALESCE(is_background_automation,0)=0 AND space_id IS NULL ORDER BY updated_at DESC', uid);
const ra = recent(UID_A), rb = recent(UID_B);
console.log('A 最近', ra.length, '条；B 最近', rb.length, '条');
const key = (r) => String(r.custom_title || r.title || '').trim() + '|' + String(r.cwd || '').replace(/\\/g, '/').toLowerCase();
const setB = new Set(rb.map(key)), setA = new Set(ra.map(key));
console.log('\n-- 只在 A 的最近里（按标题+cwd）--');
ra.filter((r) => !setB.has(key(r))).slice(0, 25).forEach((r) => console.log('  ', String(r.id).slice(0, 8), JSON.stringify(r.custom_title || r.title), r.cwd));
console.log('\n-- 只在 B 的最近里（按标题+cwd）--');
rb.filter((r) => !setA.has(key(r))).slice(0, 25).forEach((r) => console.log('  ', String(r.id).slice(0, 8), JSON.stringify(r.custom_title || r.title), r.cwd));

console.log('\n=========== 两侧分组(space)对比 ===========');
let spaceCols = [];
try { spaceCols = q('PRAGMA table_info(spaces)').map((r) => r.name); } catch (e) { console.log('spaces 表读取失败', e.message); }
console.log('spaces 列:', spaceCols.join(','));
for (const [label, uid] of [[tag(UID_A), UID_A], [tag(UID_B), UID_B]]) {
  try {
    const rows = q('SELECT * FROM spaces WHERE user_id=?', uid);
    console.log(label, '分组', rows.length, '个');
    rows.forEach((r) => console.log('   ', String(r.id).slice(0, 8), JSON.stringify(r.name || r.title || ''), '| path', JSON.stringify(r.create_folder_path || r.path || r.cwd || ''), '| primary', JSON.stringify(r.primary_folder_path || '')));
  } catch (e) { console.log(label, 'spaces 查询失败:', e.message); }
}

console.log('\n=========== 每个分组下的会话数 ===========');
for (const [label, uid] of [[tag(UID_A), UID_A], [tag(UID_B), UID_B]]) {
  const rows = q('SELECT space_id, COUNT(*) c FROM sessions WHERE user_id=? AND deleted_at IS NULL AND COALESCE(is_background_automation,0)=0 GROUP BY space_id ORDER BY c DESC', uid);
  console.log(label, rows.map((r) => (r.space_id ? String(r.space_id).slice(0, 8) : 'NULL') + ':' + r.c).join('  '));
}
db.close();
