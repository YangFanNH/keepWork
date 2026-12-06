'use strict';
// 验证真分叉的登记簿与「融合」逻辑：
//   1. 登记 / 列表 / 读取 / 删除
//   2. 非法条目被拒绝、重复登记以最新为准
//   3. 超期条目自动清理
//   4. 融合：保留共同前缀 + 追加目标分支独有记录，并重绑定会话 id、跳过重复

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDivergenceStore } = require('../scripts/session-divergence.js');
const { mergeTranscriptBytes } = require('../scripts/session-sync.js');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

const file = path.join(os.tmpdir(), `wd-divergence-${process.pid}-${Date.now()}.json`);
const store = createDivergenceStore({ file, maxAgeMs: 60 * 1000 });
const entry = (lineageId, extra = {}) => ({
  lineageId, sourceUid: 'uid-a', targetUid: 'uid-b', sourceId: 'src-1', targetId: 'tgt-1', ...extra,
});

console.log('场景 1：登记与读取');
{
  const now = 1000;
  store.record(entry('L1'), now);
  store.record(entry('L2'), now + 10);
  const list = store.list(now + 20);
  check('两条记录', list.length === 2, String(list.length));
  check('按时间倒序', list[0].lineageId === 'L2');
  check('可按血缘读取', store.get('L1').sourceId === 'src-1');
}

console.log('场景 2：非法条目与覆盖');
{
  check('缺字段被拒', store.record({ lineageId: 'L3' }, 2000) === null);
  check('空 lineageId 被拒', store.record(entry(''), 2000) === null);
  store.record(entry('L1', { sourceId: 'src-2' }), 3000);
  check('重复登记以最新为准', store.get('L1').sourceId === 'src-2');
  check('条数不增加', store.list(3000).length === 2);
}

console.log('场景 3：删除与超期');
{
  check('删除存在项', store.remove('L2', 4000) === true);
  check('删除不存在项', store.remove('L2', 4000) === false);
  check('剩一条', store.list(4000).length === 1);
  check('超期后清空', store.list(4000 + 61 * 1000).length === 0);
}

console.log('场景 4：融合');
{
  const line = (id, sessionId, text) => JSON.stringify({ type: 'message', id, role: 'assistant', content: text, sessionId });
  const snapshot = (id, lines) => ({
    id, aliases: [id], transcriptKey: 'projects/p/__session__.jsonl',
    files: new Map([['projects/p/__session__.jsonl', { bytes: Buffer.from(lines.join('\n') + '\n', 'utf8') }]]),
  });
  const source = snapshot('A', [line('m1', 'A', 'hi'), line('m2', 'A', 'common'), line('s3', 'A', 'branchA')]);
  const target = snapshot('B', [line('m1', 'A', 'hi'), line('m2', 'B', 'common'), line('t3', 'B', 'branchB')]);
  const merged = mergeTranscriptBytes(source, target);
  const ids = merged.bytes.toString('utf8').trim().split('\n').map((l) => JSON.parse(l).id);
  check('保留共同前缀 + 源分支', ids.slice(0, 3).join(',') === 'm1,m2,s3', ids.join(','));
  check('追加目标分支独有记录', ids[3] === 't3');
  check('追加记录重绑定到源 id', JSON.parse(merged.bytes.toString('utf8').trim().split('\n').pop()).sessionId === 'A');
  check('统计正确', merged.stats.prefix === 2 && merged.stats.appended === 1, JSON.stringify(merged.stats));

  // 目标分支的独有记录里如果包含源已经有的记录，不能重复追加
  const dup = snapshot('B', [line('m1', 'A', 'hi'), line('m2', 'B', 'common'), line('t3', 'B', 'branchB'), line('s3', 'B', 'branchA')]);
  const mergedDup = mergeTranscriptBytes(source, dup);
  check('重复记录被跳过', mergedDup.stats.appended === 1 && mergedDup.stats.skipped === 1, JSON.stringify(mergedDup.stats));

  let message = '';
  try {
    mergeTranscriptBytes(source, { id: 'B', aliases: ['B'], transcriptKey: 'other', files: new Map() });
  } catch (error) { message = String(error.message || ''); }
  check('消息文件位置不一致时报错', /无法融合/.test(message), message);
}

try { fs.unlinkSync(file); } catch (_) {}

console.log('');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
