'use strict';
// 清理 meta.json 中同一 lineage+uid 下的重复物理会话。
// 策略：保留最完整的一个（消息数 > 调用数 > 体积 > 最后活动时间），
//       其余软删除（deleted_at），并从 lineage members 中移除。
// 安全：默认 dry-run；--apply 才写盘；所有被删会话记录到 dedupe-backup.json 可恢复。
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DATA = 'C:/Users/<user>/AppData/Roaming/keepWork';
const DB = 'C:/Users/<user>/.workbuddy/workbuddy.db';
const APPLY = process.argv.includes('--apply');

const metaFile = path.join(DATA, 'meta.json');
const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
const ac = meta.autoCopy || {};
const sessions = ac.sessions || {};

function findTranscript(id) {
  const root = 'C:/Users/<user>/.workbuddy/projects';
  try {
    for (const dir of fs.readdirSync(root)) {
      const p = path.join(root, dir, id + '.jsonl');
      if (fs.existsSync(p)) return p;
    }
  } catch (_) {}
  return null;
}

function analyze(id) {
  const info = { id, exists: false, bytes: 0, lines: 0, messages: 0, calls: 0, results: 0, lastTs: 0 };
  const file = findTranscript(id);
  if (!file) return info;
  info.exists = true;
  const raw = fs.readFileSync(file, 'utf8');
  info.bytes = Buffer.byteLength(raw);
  const lines = raw.trim().split('\n');
  info.lines = lines.length;
  for (const line of lines) {
    try {
      const j = JSON.parse(line);
      if (j.type === 'message') info.messages++;
      else if (j.type === 'function_call') info.calls++;
      else if (j.type === 'function_call_result') info.results++;
      if (j.timestamp) info.lastTs = Math.max(info.lastTs, Number(j.timestamp));
    } catch (_) {}
  }
  return info;
}

const score = (i) => i.messages * 1000 + i.calls * 10 + i.results * 10 + Math.floor(i.bytes / 1000);

const plan = [];
for (const [lineageId, lineage] of Object.entries(sessions)) {
  const byUid = {};
  for (const mem of lineage.members || []) {
    const uid = String(mem.uid || '').trim();
    const id = String(mem.id || '').trim();
    if (!uid || !id) continue;
    (byUid[uid] = byUid[uid] || []).push(id);
  }
  for (const [uid, ids] of Object.entries(byUid)) {
    if (ids.length < 2) continue;
    const items = ids.map(analyze);
    const sorted = items.slice().sort((a, b) => (score(b) - score(a)) || (b.lastTs - a.lastTs));
    const keep = sorted[0];
    // 只清理能确认「保留方更完整或等价」的组；保留方缺失文件时跳过，避免误删唯一副本
    if (!keep.exists) { console.log(`跳过 ${lineageId.slice(0, 8)}/${uid.slice(0, 8)}：保留方文件缺失`); continue; }
    const drop = sorted.slice(1).filter((d) => {
      // 绝不删除比保留方更完整的副本
      if (score(d) > score(keep)) { console.log(`跳过 ${d.id.slice(0, 8)}：比保留方更完整`); return false; }
      if (!d.exists) return true; // 空壳副本，直接清理
      return true;
    });
    if (drop.length) plan.push({ lineageId, uid, keep: keep.id, drop: drop.map((d) => d.id), keepInfo: keep, dropInfo: drop });
  }
}

const totalDrop = plan.reduce((s, p) => s + p.drop.length, 0);
console.log(`\n${APPLY ? '== 执行清理 ==' : '== 预览模式（加 --apply 执行）=='}`);
console.log('重复组:', plan.length, '待软删除副本:', totalDrop);
for (const p of plan) {
  console.log(`[${p.uid.slice(0, 8)}] 保留 ${p.keep.slice(0, 8)} (${p.keepInfo.lines}行/${p.keepInfo.messages}消息)`);
  for (const d of p.dropInfo) console.log(`         删除 ${d.id.slice(0, 8)} (${d.lines}行/${d.messages}消息)`);
}

if (!APPLY) process.exit(0);

// ---- 执行 ----
const db = new DatabaseSync(DB);
const now = Date.now();
const backup = { at: new Date(now).toISOString(), deleted: [], metaBefore: JSON.parse(JSON.stringify(ac.duplicates || [])) };

db.exec('BEGIN');
try {
  for (const p of plan) {
    for (const id of p.drop) {
      const row = db.prepare('SELECT id, user_id, title, created_at, updated_at, deleted_at FROM sessions WHERE id = ?').get(id);
      if (!row) continue;
      if (row.deleted_at) continue; // 已删除，跳过
      db.prepare('UPDATE sessions SET deleted_at = ? WHERE id = ?').run(now, id);
      backup.deleted.push({ ...row, lineageId: p.lineageId, keptAs: p.keep });
    }
    // 从 lineage members 中移除被删副本
    const lineage = sessions[p.lineageId];
    lineage.members = (lineage.members || []).filter((m) => !(String(m.uid) === p.uid && p.drop.includes(String(m.id))));
  }
  db.exec('COMMIT');
} catch (e) {
  db.exec('ROLLBACK');
  console.error('事务失败，已回滚:', e.message);
  process.exit(1);
}
db.close();

// 重新计算 duplicates
const stillDup = [];
for (const lineage of Object.values(sessions)) {
  const seen = new Set();
  for (const m of lineage.members || []) {
    const uid = String(m.uid || '').trim();
    const id = String(m.id || '').trim();
    if (!uid || !id) continue;
    if (!seen.has(uid)) { seen.add(uid); continue; }
    stillDup.push({ lineageId: Object.keys(sessions).find((k) => sessions[k] === lineage), uid, id });
  }
}
ac.duplicates = stillDup;
meta.autoCopy = ac;
fs.writeFileSync(metaFile, JSON.stringify(meta, null, 1));
fs.writeFileSync(path.join(DATA, 'dedupe-backup.json'), JSON.stringify(backup, null, 1));

console.log(`\n已软删除 ${backup.deleted.length} 个副本`);
console.log('剩余重复标记:', stillDup.length);
console.log('备份清单:', path.join(DATA, 'dedupe-backup.json'));
