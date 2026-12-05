'use strict';
// 分析 meta.json 中同一 lineage+uid 下的重复物理会话，判定保留哪一个更完整。
const fs = require('fs');
const path = require('path');

const DATA = 'C:/Users/<user>/AppData/Roaming/keepWork';
const WB = 'C:/Users/<user>/.workbuddy';

const meta = JSON.parse(fs.readFileSync(path.join(DATA, 'meta.json'), 'utf8'));
const ac = meta.autoCopy || {};
const sessions = ac.sessions || {};

// 收集重复组
const groups = [];
for (const [lineageId, lineage] of Object.entries(sessions)) {
  const byUid = {};
  for (const mem of lineage.members || []) {
    const uid = String(mem.uid || '').trim();
    const id = String(mem.id || '').trim();
    if (!uid || !id) continue;
    (byUid[uid] = byUid[uid] || []).push(id);
  }
  for (const [uid, ids] of Object.entries(byUid)) {
    if (ids.length > 1) groups.push({ lineageId, uid, ids });
  }
}

// 定位 transcript 文件
function findTranscript(id) {
  const root = path.join(WB, 'projects');
  let found = null;
  try {
    for (const dir of fs.readdirSync(root)) {
      const p = path.join(root, dir, id + '.jsonl');
      if (fs.existsSync(p)) { found = p; break; }
    }
  } catch (_) {}
  return found;
}

function analyze(id) {
  const file = findTranscript(id);
  const info = { id, file, exists: !!file, bytes: 0, lines: 0, messages: 0, calls: 0, results: 0, lastTs: 0 };
  if (!file) return info;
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

// 完整性评分：对话内容优先，其次文件体积与最后活动时间
function score(i) {
  return i.messages * 1000 + i.calls * 10 + i.results * 10 + Math.floor(i.bytes / 1000);
}

const report = [];
for (const g of groups) {
  const items = g.ids.map(analyze);
  const sorted = items.slice().sort((a, b) => {
    const d = score(b) - score(a);
    if (d !== 0) return d;
    return b.lastTs - a.lastTs;
  });
  const keep = sorted[0];
  const drop = sorted.slice(1);
  report.push({
    lineageId: g.lineageId,
    uid: g.uid,
    keep: { id: keep.id, lines: keep.lines, messages: keep.messages, calls: keep.calls, bytes: keep.bytes, exists: keep.exists },
    drop: drop.map((d) => ({ id: d.id, lines: d.lines, messages: d.messages, calls: d.calls, bytes: d.bytes, exists: d.exists })),
    // 内容是否等价（仅元数据差异）
    contentEqual: drop.every((d) => d.messages === keep.messages && d.calls === keep.calls),
  });
}

const out = {
  totalGroups: report.length,
  totalDrop: report.reduce((s, r) => s + r.drop.length, 0),
  contentEqualGroups: report.filter((r) => r.contentEqual).length,
  missingFileGroups: report.filter((r) => !r.keep.exists).length,
  report,
};
fs.writeFileSync(path.join(DATA, 'dup-analysis.json'), JSON.stringify(out, null, 1));
console.log('重复组:', out.totalGroups);
console.log('待删除副本:', out.totalDrop);
console.log('内容等价组:', out.contentEqualGroups, '/', out.totalGroups);
console.log('保留方文件缺失组:', out.missingFileGroups);
console.log('--- 明细（前 8 组）---');
for (const r of report.slice(0, 8)) {
  console.log(`[${r.uid.slice(0, 8)}] 保留 ${r.keep.id.slice(0, 8)} (${r.keep.lines}行/${r.keep.messages}消息/${r.keep.bytes}B)`);
  for (const d of r.drop) {
    console.log(`         删除 ${d.id.slice(0, 8)} (${d.lines}行/${d.messages}消息/${d.bytes}B)${r.contentEqual ? ' 内容等价' : ' 内容不同!'}`);
  }
}
