#!/usr/bin/env node
'use strict';
// 只读诊断：三个冲突血缘两侧到底差在哪，以及两侧会话集合/分组差异。
const path = require('node:path');
const ROOT = 'C:/Users/<user>/.workbuddy';
const DB = path.join(ROOT, 'workbuddy.db');
const { DatabaseSync } = require('node:sqlite');

const db = new DatabaseSync(DB, { readOnly: true });
const q = (sql, ...args) => db.prepare(sql).all(...args);

const UID_A = '4b5ee200-8b82-432d-95ea-bcceb6d95cb0';
const UID_B = 'a3ced5a1-1a2b-47ac-a52a-d086224adee7';

const pairs = [
  ['b859699c-07fa-4360-b223-5bff71a76571', 'd7573036-0ac6-4a04-b602-e5b27b2ee649', 'cc5f942a-29e8-4a7a-b266-b6d82c99bb8b'],
  ['1bd7d3f8-5f05-4ee8-8977-d76978443c64', '72c7b05d-daa1-4c4b-9bd7-035d46e400da', '5071f75c-677b-470b-ba33-4e2651724514'],
  ['e88213ac-87e7-40d2-b690-374ac17ac47e', '7b110e9e-8818-4344-b8b7-0dd3a0b7823d', '3c1074c5-3302-4d46-87ed-9ef3d342a1d1'],
];

console.log('=========== 冲突血缘两侧行对比 ===========');
for (const [lineage, idA, idB] of pairs) {
  console.log('\n### lineage', lineage.slice(0, 8));
  for (const [label, id, uid] of [['A(4b5e)', idA, UID_A], ['B(a3ce)', idB, UID_B]]) {
    const row = q('SELECT id,user_id,title,custom_title,status,space_id,updated_at,last_activity_at,deleted_at FROM sessions WHERE id=?', id)[0];
    if (!row) { console.log(' ', label, id.slice(0, 8), '=> 行不存在'); continue; }
    console.log(' ', label, id.slice(0, 8), '| status', row.status, '| deleted', row.deleted_at, '| space', row.space_id);
    console.log('      title:', JSON.stringify(row.title), 'custom:', JSON.stringify(row.custom_title));
    console.log('      updated_at', row.updated_at, 'last_activity', row.last_activity_at);
  }
}

console.log('\n=========== 两侧会话集合统计 ===========');
for (const [label, uid] of [['A(4b5e)', UID_A], ['B(a3ce)', UID_B]]) {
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
ra.filter(r => !setB.has(key(r))).slice(0, 25).forEach(r => console.log('  ', String(r.id).slice(0, 8), JSON.stringify(r.custom_title || r.title), r.cwd));
console.log('\n-- 只在 B 的最近里（按标题+cwd）--');
rb.filter(r => !setA.has(key(r))).slice(0, 25).forEach(r => console.log('  ', String(r.id).slice(0, 8), JSON.stringify(r.custom_title || r.title), r.cwd));

console.log('\n=========== 两侧分组(space)对比 ===========');
let spaceCols = [];
try { spaceCols = q("PRAGMA table_info(spaces)").map(r => r.name); } catch (e) { console.log('spaces 表读取失败', e.message); }
console.log('spaces 列:', spaceCols.join(','));
for (const [label, uid] of [['A(4b5e)', UID_A], ['B(a3ce)', UID_B]]) {
  try {
    const rows = q('SELECT * FROM spaces WHERE user_id=?', uid);
    console.log(label, '分组', rows.length, '个');
    rows.forEach(r => console.log('   ', String(r.id).slice(0, 8), JSON.stringify(r.name || r.title || ''), '| path', JSON.stringify(r.create_folder_path || r.path || r.cwd || ''), '| primary', JSON.stringify(r.primary_folder_path || '')));
  } catch (e) { console.log(label, 'spaces 查询失败:', e.message); }
}

console.log('\n=========== 每个分组下的会话数 ===========');
for (const [label, uid] of [['A(4b5e)', UID_A], ['B(a3ce)', UID_B]]) {
  const rows = q('SELECT space_id, COUNT(*) c FROM sessions WHERE user_id=? AND deleted_at IS NULL AND COALESCE(is_background_automation,0)=0 GROUP BY space_id ORDER BY c DESC', uid);
  console.log(label, rows.map(r => (r.space_id ? String(r.space_id).slice(0, 8) : 'NULL') + ':' + r.c).join('  '));
}
db.close();
