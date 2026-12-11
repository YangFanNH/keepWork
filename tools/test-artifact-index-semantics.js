'use strict';
// 验证 artifact-index 的语义指纹忽略「按账号本地生成」的时间戳：
//   1. lastUpdated 不同不算内容差异（否则每次切号都误判冲突）
//   2. 产物条目 createdAt/updatedAt 不同不算内容差异（副本落盘时会重写）
//   3. 产物名/URI/大小/变更类型等真实差异仍然要判为不同
//   4. ownerConversationId 仍按身份键归一化
//
// 回归背景：2026-12-05 实测 4 条血缘的会话消息逐条一致，仅 artifact-index
// 的时间戳不同，compareSnapshots 却返回 conflict，副本因此一直停在首次复制。

const crypto = require('node:crypto');
const { canonicalArtifactIndex, ARTIFACT_INDEX_SEMANTIC_VERSION } = require('../scripts/session-sync.js');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}
const digest = (value, aliases) => crypto.createHash('sha256')
  .update(JSON.stringify(canonicalArtifactIndex(value, aliases))).digest('hex');

const SOURCE_ID = '11111111-1111-4111-8111-111111111111';
const TARGET_ID = '22222222-2222-4222-8222-222222222222';
const aliases = [SOURCE_ID, TARGET_ID];

function index(overrides = {}) {
  return {
    version: 1,
    lastUpdated: 1796462690657,
    artifacts: [
      {
        type: 'file-changes',
        uri: 'file-changes://C%3A%5Cdemo%5Cworkspace%5C.gitignore',
        name: '.gitignore',
        title: '.gitignore',
        mimeType: 'text/x-diff',
        contentType: 'diff',
        fileChangeInfo: { uri: 'C:\\demo\\workspace\\.gitignore', changeType: 'modified', additions: 0, deletions: 0 },
        createdAt: 1796462689773,
        updatedAt: 1796462689773,
        _meta: { ownerConversationId: SOURCE_ID, toolCallId: 'call_1' },
      },
      {
        type: 'media',
        uri: 'file:///C:/demo/workspace/README.md',
        name: 'README.md',
        size: 8067,
        createdAt: 1796462689773,
        updatedAt: 1796462689773,
      },
    ],
    ...overrides,
  };
}

console.log(`场景 1：版本号（当前 v${ARTIFACT_INDEX_SEMANTIC_VERSION}）`);
check('版本号 >= 2', ARTIFACT_INDEX_SEMANTIC_VERSION >= 2, String(ARTIFACT_INDEX_SEMANTIC_VERSION));

console.log('场景 2：仅时间戳不同 → 语义相同');
{
  const source = index();
  const target = index({ lastUpdated: 1796462672332 });
  target.artifacts = target.artifacts.map((item) => ({ ...item, createdAt: 1796462671551, updatedAt: 1796462671551 }));
  target.artifacts[0]._meta = { ownerConversationId: TARGET_ID, toolCallId: 'call_1' };
  check('lastUpdated + createdAt/updatedAt + ownerConversationId 不同仍判相同', digest(source, aliases) === digest(target, aliases));
}

console.log('场景 3：真实差异仍要判不同');
{
  const base = digest(index(), aliases);
  const renamed = index();
  renamed.artifacts[1].name = 'README-2.md';
  check('产物名变化', digest(renamed, aliases) !== base);

  const resized = index();
  resized.artifacts[1].size = 9000;
  check('产物大小变化', digest(resized, aliases) !== base);

  const added = index();
  added.artifacts.push({ type: 'media', uri: 'file:///E:/x.txt', name: 'x.txt', size: 1, createdAt: 1, updatedAt: 1 });
  check('新增产物', digest(added, aliases) !== base);

  const changedType = index();
  changedType.artifacts[0].fileChangeInfo.changeType = 'added';
  check('变更类型变化', digest(changedType, aliases) !== base);
}

console.log('场景 4：不同会话 id 不会被误归一化');
{
  const mine = index();
  const other = index();
  other.artifacts[0]._meta = { ownerConversationId: 'other-session', toolCallId: 'call_1' };
  check('非别名 id 仍参与比较', digest(mine, aliases) !== digest(other, aliases));
}

console.log('场景 5：URI 内嵌的会话 id 归一化');
{
  const source = index();
  source.artifacts.push({
    type: 'task', uri: `agent:///${SOURCE_ID}/tasks/${SOURCE_ID}`, name: 'Tasks',
    createdAt: 1, updatedAt: 1,
  });
  const target = index();
  target.artifacts.push({
    type: 'task', uri: `agent:///${TARGET_ID}/tasks/${TARGET_ID}`, name: 'Tasks',
    createdAt: 2, updatedAt: 2,
  });
  check('agent:/// 指向各自会话仍判相同', digest(source, aliases) === digest(target, aliases));

  const foreign = index();
  foreign.artifacts.push({
    type: 'task', uri: 'agent:///someone-else/tasks/someone-else', name: 'Tasks',
    createdAt: 2, updatedAt: 2,
  });
  check('指向第三方会话仍判不同', digest(source, aliases) !== digest(foreign, aliases));
}

console.log('');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
