'use strict';
// 迁移：为 meta.json 中同一 lineage+uid 下的多余成员补上 superseded 标记。
// 新代码靠 superseded 维持「每账号一个活跃成员」，历史数据需一次性对齐。
// 默认 dry-run；--apply 才写盘。备份原 meta.json。
const fs = require('fs');
const path = require('path');
const local = require('./lib/local');

const DATA = local.dataDir();
const APPLY = process.argv.includes('--apply');
const metaFile = path.join(DATA, 'meta.json');

const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
const ac = meta.autoCopy || {};
const sessions = ac.sessions || {};

// 判定「活跃」成员：优先 mapping.targetId，否则取最后加入的成员。
function pickLive(lineageId, uid, members) {
  const mappings = (ac.copies && ac.copies[lineageId] && ac.copies[lineageId][uid]) || null;
  const preferred = mappings && mappings.targetId ? String(mappings.targetId) : '';
  const ids = members.map((m) => String(m.id || '').trim()).filter(Boolean);
  if (preferred && ids.includes(preferred)) return preferred;
  return ids[ids.length - 1];
}

const changes = [];
let alreadyOk = 0;
for (const [lineageId, lineage] of Object.entries(sessions)) {
  if (!Array.isArray(lineage.members)) continue;
  const byUid = {};
  for (const member of lineage.members) {
    const uid = String(member && member.uid || '').trim();
    const id = String(member && member.id || '').trim();
    if (!uid || !id) continue;
    (byUid[uid] = byUid[uid] || []).push(member);
  }
  for (const [uid, members] of Object.entries(byUid)) {
    const live = members.filter((m) => m.superseded !== true);
    if (live.length <= 1) { alreadyOk++; continue; }
    const keepId = pickLive(lineageId, uid, live);
    const toMark = live.filter((m) => String(m.id) !== keepId);
    changes.push({ lineageId, uid, keepId, mark: toMark.map((m) => String(m.id)) });
  }
}

console.log(APPLY ? '== 执行迁移 ==' : '== 预览模式（加 --apply 执行）==');
console.log('需要修正的组:', changes.length);
console.log('已符合规范的组:', alreadyOk);
for (const c of changes) {
  console.log(`  lineage ${c.lineageId.slice(0, 8)} uid ${c.uid.slice(0, 8)}: 保留 ${c.keepId.slice(0, 8)}，标记 ${c.mark.length} 个 superseded`);
}

if (!APPLY) process.exit(0);

if (!changes.length) { console.log('\n无需迁移'); process.exit(0); }

fs.copyFileSync(metaFile, metaFile + '.bak-supersede-' + Date.now());

for (const c of changes) {
  const lineage = sessions[c.lineageId];
  for (const member of lineage.members) {
    if (String(member.uid) !== c.uid) continue;
    if (c.mark.includes(String(member.id))) member.superseded = true;
    else if (String(member.id) === c.keepId) delete member.superseded;
  }
}
meta.autoCopy = ac;
fs.writeFileSync(metaFile, JSON.stringify(meta, null, 1));
console.log(`\n已标记 ${changes.reduce((s, c) => s + c.mark.length, 0)} 个 superseded 成员`);
