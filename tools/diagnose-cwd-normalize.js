#!/usr/bin/env node
'use strict';
// 只读诊断：路径写法（正/反斜杠）是否造成「分组看起来不一致」。
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('C:/Users/<user>/.workbuddy/workbuddy.db', { readOnly: true });
const A = '4b5ee200-8b82-432d-95ea-bcceb6d95cb0';
const B = 'a3ced5a1-1a2b-47ac-a52a-d086224adee7';

const norm = (cwd) => String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '').trim().toLowerCase() || '(未指定空间)';

const raw = {};
const normalized = {};
for (const [label, uid] of [['A', A], ['B', B]]) {
  const rows = db.prepare('SELECT cwd, COUNT(*) c FROM sessions WHERE user_id=? AND deleted_at IS NULL AND COALESCE(is_background_automation,0)=0 GROUP BY cwd').all(uid);
  raw[label] = new Map(rows.map(r => [String(r.cwd || '(未指定空间)'), r.c]));
  const m = new Map();
  for (const r of rows) m.set(norm(r.cwd), (m.get(norm(r.cwd)) || 0) + r.c);
  normalized[label] = m;
}

console.log('=== 原始 cwd 分组数 ===');
console.log('A:', raw.A.size, '个目录 | B:', raw.B.size, '个目录');

console.log('\n=== 原始口径下的差异（面板当前会这样显示）===');
const rawKeys = new Set([...raw.A.keys(), ...raw.B.keys()]);
let rawDiff = 0;
for (const k of [...rawKeys].sort()) {
  const a = raw.A.get(k) || 0, b = raw.B.get(k) || 0;
  if (a !== b) { rawDiff += 1; console.log('  >>>', JSON.stringify(k).slice(0, 70), 'A', a, 'B', b); }
}
console.log('原始口径差异目录数:', rawDiff);

console.log('\n=== 归一化后的差异 ===');
const normKeys = new Set([...normalized.A.keys(), ...normalized.B.keys()]);
let normDiff = 0;
for (const k of [...normKeys].sort()) {
  const a = normalized.A.get(k) || 0, b = normalized.B.get(k) || 0;
  if (a !== b) { normDiff += 1; console.log('  >>>', k, 'A', a, 'B', b); }
}
console.log('归一化后差异目录数:', normDiff, '/ 归一化目录总数', normKeys.size);

console.log('\n=== 同一目录的多种写法（根因证据）===');
const byNorm = new Map();
for (const [label, m] of Object.entries(raw)) {
  for (const [cwd, c] of m) {
    const k = norm(cwd);
    if (!byNorm.has(k)) byNorm.set(k, []);
    byNorm.get(k).push(`${label}: ${JSON.stringify(cwd)} ×${c}`);
  }
}
let multi = 0;
for (const [k, list] of byNorm) {
  const distinct = new Set(list.map(s => s.split(': ')[1].replace(/ ×\d+$/, '')));
  if (distinct.size > 1) {
    multi += 1;
    console.log('  ', k);
    for (const item of list) console.log('      ', item);
  }
}
console.log('存在多种写法的目录数:', multi);
db.close();
