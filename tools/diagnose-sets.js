#!/usr/bin/env node
'use strict';
// 只读诊断：按 lineage 配对，找出两侧会话集合/分组的具体差异。
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const DB = 'C:/Users/<user>/.workbuddy/workbuddy.db';
const META = 'C:/Users/<user>/AppData/Roaming/keepWork/meta.json';
const db = new DatabaseSync(DB, { readOnly: true });
const q = (sql, ...a) => db.prepare(sql).all(...a);

const A = '4b5ee200-8b82-432d-95ea-bcceb6d95cb0';
const B = 'a3ced5a1-1a2b-47ac-a52a-d086224adee7';

const meta = JSON.parse(fs.readFileSync(META, 'utf8'));
const ac = meta.autoCopy;

// 建立 sessionId -> lineage 映射
const idToLineage = new Map();
const lineageMembers = new Map();
for (const [lineageId, rec] of Object.entries(ac.sessions || {})) {
  const members = (rec && rec.members) || [];
  lineageMembers.set(lineageId, members);
  for (const m of members) idToLineage.set(String(m.id), lineageId);
}

const visible = (uid) => q('SELECT id,user_id,title,custom_title,cwd,space_id,updated_at,last_activity_at,status FROM sessions WHERE user_id=? AND deleted_at IS NULL AND COALESCE(is_background_automation,0)=0', uid);
const va = visible(A), vb = visible(B);
const mapA = new Map(va.map(r => [String(r.id), r]));
const mapB = new Map(vb.map(r => [String(r.id), r]));

console.log('A 可见', va.length, '| B 可见', vb.length);

console.log('\n===== 血缘成员数分布 =====');
let onlyOne = 0, two = 0, more = 0;
const singleSided = [];
for (const [lineageId, members] of lineageMembers) {
  const live = members.filter(m => mapA.has(String(m.id)) || mapB.has(String(m.id)));
  if (live.length === 1) { onlyOne++; singleSided.push([lineageId, live[0]]); }
  else if (live.length === 2) two++;
  else if (live.length > 2) more++;
}
console.log('仅 1 个可见成员的血缘:', onlyOne, '| 2 个:', two, '| >2 个:', more);

console.log('\n===== 单边血缘（只有一侧有可见副本）=====');
for (const [lineageId, m] of singleSided.slice(0, 40)) {
  const row = mapA.get(String(m.id)) || mapB.get(String(m.id));
  const side = mapA.has(String(m.id)) ? 'A' : 'B';
  console.log(' ', side, lineageId.slice(0, 8), String(m.id).slice(0, 8), JSON.stringify(row.custom_title || row.title || ''), '| space', row.space_id ? String(row.space_id).slice(0, 8) : 'NULL');
}

console.log('\n===== 未纳入任何血缘的可见会话 =====');
const orphanA = va.filter(r => !idToLineage.has(String(r.id)));
const orphanB = vb.filter(r => !idToLineage.has(String(r.id)));
console.log('A 孤儿', orphanA.length, '| B 孤儿', orphanB.length);
for (const r of orphanA.slice(0, 20)) console.log('  A', String(r.id).slice(0, 8), JSON.stringify(r.custom_title || r.title || ''), '| space', r.space_id ? String(r.space_id).slice(0, 8) : 'NULL');
for (const r of orphanB.slice(0, 20)) console.log('  B', String(r.id).slice(0, 8), JSON.stringify(r.custom_title || r.title || ''), '| space', r.space_id ? String(r.space_id).slice(0, 8) : 'NULL');

console.log('\n===== 两侧分组对照（按 name+primary/create 路径归一）=====');
const spaces = (uid) => q('SELECT id,user_id,name,primary_folder_path,create_folder_path,pinned,sort_order,deleted_at FROM spaces WHERE user_id=?', uid);
const norm = (r) => String(r.name || '').trim() + '||' + String(r.primary_folder_path || r.create_folder_path || '').replace(/\\/g, '/').toLowerCase();
const sa = spaces(A), sb = spaces(B);
const setA = new Map(sa.map(r => [norm(r), r]));
const setB = new Map(sb.map(r => [norm(r), r]));
console.log('A 分组', sa.length, '| B 分组', sb.length, '| 删除标记 A', sa.filter(r => r.deleted_at).length, 'B', sb.filter(r => r.deleted_at).length);
console.log('\n-- 只在 A --');
for (const [k, r] of setA) if (!setB.has(k)) console.log('  ', String(r.id).slice(0, 8), JSON.stringify(r.name), 'primary', JSON.stringify(r.primary_folder_path), 'create', JSON.stringify(r.create_folder_path), 'deleted', r.deleted_at);
console.log('\n-- 只在 B --');
for (const [k, r] of setB) if (!setA.has(k)) console.log('  ', String(r.id).slice(0, 8), JSON.stringify(r.name), 'primary', JSON.stringify(r.primary_folder_path), 'create', JSON.stringify(r.create_folder_path), 'deleted', r.deleted_at);

console.log('\n===== 同名分组会话数对比（按 name 配对）=====');
const cnt = (uid) => {
  const rows = q('SELECT space_id, COUNT(*) c FROM sessions WHERE user_id=? AND deleted_at IS NULL AND COALESCE(is_background_automation,0)=0 AND space_id IS NOT NULL GROUP BY space_id', uid);
  const m = new Map(rows.map(r => [String(r.space_id), r.c]));
  const sp = spaces(uid);
  const out = new Map();
  for (const s of sp) out.set(String(s.id), { name: s.name, c: m.get(String(s.id)) || 0 });
  return out;
};
const ca = cnt(A), cb = cnt(B);
const byNameA = new Map(), byNameB = new Map();
for (const [, v] of ca) { if (!byNameA.has(v.name)) byNameA.set(v.name, []); byNameA.get(v.name).push(v.c); }
for (const [, v] of cb) { if (!byNameB.has(v.name)) byNameB.set(v.name, []); byNameB.get(v.name).push(v.c); }
const names = new Set([...byNameA.keys(), ...byNameB.keys()]);
for (const n of names) {
  const x = (byNameA.get(n) || []).reduce((a, b) => a + b, 0);
  const y = (byNameB.get(n) || []).reduce((a, b) => a + b, 0);
  const fa = (byNameA.get(n) || []).length, fb = (byNameB.get(n) || []).length;
  const flag = (x !== y || fa !== fb) ? '  <<< 差异' : '';
  console.log('  ', JSON.stringify(n).padEnd(28), 'A:', x, `(${fa}组)`, ' B:', y, `(${fb}组)`, flag);
}

console.log('\n===== B 侧软删会话 =====');
for (const r of q('SELECT id,title,custom_title,deleted_at,space_id FROM sessions WHERE user_id=? AND deleted_at>0', B)) {
  console.log('  ', String(r.id).slice(0, 8), JSON.stringify(r.custom_title || r.title || ''), 'deleted_at', r.deleted_at, 'lineage', (idToLineage.get(String(r.id)) || '(无)').slice(0, 8));
}
db.close();
