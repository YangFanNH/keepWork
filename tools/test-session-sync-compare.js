'use strict';
// 验证会话快照比较的两个新规则：
//   1. 锁文件 / 未完成状态文件不参与快照（否则两边内容必然不同 → 永久假冲突）
//   2. 消息一致时产物索引「一方更全」判为可修复，而不是内容冲突
//
// 回归背景：2026-12-06 实测 4b5ee200 -> a3ced5a1 的同步全部卡在
// 「内容冲突，复用既有成员」：center.backup.lock 两边字节数不同、
// modify_backup_v2 里出现 .pending / .log，产物索引则是目标副本少 9 条。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { compareSnapshots, readSnapshotAsync } = require('../scripts/session-sync.js');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

function snap(records, files = {}) {
  const map = new Map();
  for (const [key, value] of Object.entries(files)) map.set(key, value);
  return { records, transcriptKey: 'projects/p/__session__.jsonl', files: map };
}
const idx = (semantic, identities) => ({ semantic, artifactIdentities: identities });

console.log('场景 1：产物索引 — 源条目更全 → 可修复');
{
  const left = snap(['a', 'b'], { 'artifact-index/__session__.json': idx('L', ['x1', 'x2', 'x3']) });
  const right = snap(['a', 'b'], { 'artifact-index/__session__.json': idx('R', ['x1', 'x2']) });
  const result = compareSnapshots(left, right);
  check('判为 repair', result.kind === 'repair', JSON.stringify(result));
  check('标记 indexRepair（需要覆盖而不是 missingOnly）', result.indexRepair === true);
  check('missingRight', result.missingRight === true);
}

console.log('场景 2：产物索引 — 目标更全 → 不动');
{
  const left = snap(['a', 'b'], { 'artifact-index/__session__.json': idx('L', ['x1', 'x2']) });
  const right = snap(['a', 'b'], { 'artifact-index/__session__.json': idx('R', ['x1', 'x2', 'x3']) });
  const result = compareSnapshots(left, right);
  check('判为 equal（不覆盖用户最新产物）', result.kind === 'equal', JSON.stringify(result));
}

console.log('场景 3：产物索引 — 两边各有独有 → 仍是冲突');
{
  const left = snap(['a', 'b'], { 'artifact-index/__session__.json': idx('L', ['x1', 'x2']) });
  const right = snap(['a', 'b'], { 'artifact-index/__session__.json': idx('R', ['x1', 'x3']) });
  check('判为 conflict', compareSnapshots(left, right).kind === 'conflict');
}

console.log('场景 4：其它文件不同仍是冲突');
{
  const left = snap(['a', 'b'], { 'workspace/sessions/__session__/data.json': { semantic: 'L' } });
  const right = snap(['a', 'b'], { 'workspace/sessions/__session__/data.json': { semantic: 'R' } });
  check('判为 conflict', compareSnapshots(left, right).kind === 'conflict');
}

console.log('场景 5：消息不同优先按扩展/冲突判定');
{
  const left = snap(['a', 'b', 'c'], {});
  const right = snap(['a', 'b'], {});
  check('left-extends', compareSnapshots(left, right).kind === 'left-extends');
  check('right-extends', compareSnapshots(right, left).kind === 'right-extends');
  const diverged = snap(['a', 'z'], {});
  check('同长度不同内容 → conflict', compareSnapshots(left, diverged).kind === 'conflict');
}

console.log('场景 6：锁与未完成文件不进入快照');
(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-sync-'));
  const id = 'aaaaaaaa-1111-2222-3333-444444444444';
  const dir = path.join(root, 'workspace', 'sessions', id);
  fs.mkdirSync(path.join(dir, 'modify_backup_v2', 'commits', '5'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'backup_settings.json'), '{"mode":"auto"}');
  fs.writeFileSync(path.join(dir, 'center.backup.lock'), '1234');
  fs.writeFileSync(path.join(dir, 'modify_backup_v2', 'commits', '5', 'commit.json.pending'), '{}');
  fs.mkdirSync(path.join(root, 'projects', 'p'), { recursive: true });
  fs.writeFileSync(path.join(root, 'projects', 'p', id + '.jsonl'),
    JSON.stringify({ type: 'message', id: 'm1', role: 'user', content: 'hi', sessionId: id }) + '\n');
  fs.mkdirSync(path.join(root, 'artifact-index'), { recursive: true });
  fs.writeFileSync(path.join(root, 'artifact-index', id + '.json'), JSON.stringify({
    version: 1,
    lastUpdated: 1,
    artifacts: [{ type: 'media', uri: 'file:///x.txt', name: 'x.txt', size: 3, createdAt: 1, updatedAt: 1 }],
  }), { flag: 'w' });

  const snapshot = await readSnapshotAsync(root, id, [id]);
  const keys = [...snapshot.files.keys()];
  check('保留 backup_settings.json', keys.includes('workspace/sessions/__session__/backup_settings.json'), keys.join(','));
  check('排除 center.backup.lock', !keys.some((k) => k.endsWith('.lock')));
  check('排除 *.pending', !keys.some((k) => k.endsWith('.pending')));
  check('排除 modify_backup_v2 整目录', !keys.some((k) => k.includes('modify_backup_v2')));
  const index = snapshot.files.get('artifact-index/__session__.json');
  check('产物索引带身份集合', !!(index && Array.isArray(index.artifactIdentities) && index.artifactIdentities.length === 1));

  // 场景 7：同一产物在两边 size 不同（文件被继续编辑）不应判成分叉
  const other = 'bbbbbbbb-1111-2222-3333-444444444444';
  const otherDir = path.join(root, 'workspace', 'sessions', other);
  fs.mkdirSync(otherDir, { recursive: true });
  fs.writeFileSync(path.join(otherDir, 'backup_settings.json'), '{"mode":"auto"}');
  fs.writeFileSync(path.join(root, 'projects', 'p', other + '.jsonl'),
    JSON.stringify({ type: 'message', id: 'm1', role: 'user', content: 'hi', sessionId: id }) + '\n');
  fs.writeFileSync(path.join(root, 'artifact-index', other + '.json'), JSON.stringify({
    version: 1,
    lastUpdated: 2,
    artifacts: [{ type: 'media', uri: 'file:///x.txt', name: 'x.txt', size: 9, createdAt: 2, updatedAt: 2 }],
  }), { flag: 'w' });
  const left = await readSnapshotAsync(root, id, [id, other]);
  const right = await readSnapshotAsync(root, other, [id, other]);
  check('消息一致 + 仅 size 不同 → equal', compareSnapshots(left, right).kind === 'equal',
    JSON.stringify(compareSnapshots(left, right)));

  fs.rmSync(root, { recursive: true, force: true });

  console.log('');
  console.log(`通过 ${pass} 项，失败 ${fail} 项`);
  process.exit(fail ? 1 : 0);
})().catch((error) => {
  console.error('测试异常', error && error.stack || error);
  process.exit(1);
});
