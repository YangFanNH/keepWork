'use strict';
// 任务会话标记（is_playground）跨账号对齐回归（scripts/session-attr-sync.js）
//
// 覆盖：相同不动、无基线按非任务、只有一侧改过采纳该侧、已删除/缺失跳过、
// 配对键方向无关、状态文件读写、幂等。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  planTaskFlagAlign, createSessionAttrStore, pairKey, normalizeSessionAttrs,
} = require('../scripts/session-attr-sync.js');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

const row = (id, uid, isPlayground, extra = {}) => Object.assign({
  id, user_id: uid, is_playground: String(isPlayground), deleted_at: '',
}, extra);

console.log('场景 1：两侧标记相同 —— 不写任何一侧，只刷新基线');
{
  const plan = planTaskFlagAlign({ pairs: [{ a: row('a1', 'UA', 0), b: row('b1', 'UB', 0) }] });
  check('无写入', plan.writes.length === 0, JSON.stringify(plan.writes));
  check('无冲突', plan.conflicts.length === 0);
  check('基线记录当前值', plan.baseline[pairKey('a1', 'b1')].isPlayground === 0);
}

console.log('场景 2：历史副本（一侧任务、一侧普通、无基线）→ 统一按非任务');
{
  const plan = planTaskFlagAlign({ pairs: [{ a: row('a1', 'UA', 1), b: row('b1', 'UB', 0) }] });
  check('只改任务那一侧', plan.writes.length === 1 && plan.writes[0].id === 'a1' && plan.writes[0].uid === 'UA', JSON.stringify(plan.writes));
  check('写成 0（划归分组）', plan.writes[0].isPlayground === 0);
  check('登记首次对齐冲突，不静默覆盖', plan.conflicts.length === 1 && plan.conflicts[0].firstSync === true);
  check('基线记为 0', plan.baseline[pairKey('a1', 'b1')].isPlayground === 0);
}

console.log('场景 3：反方向同样按非任务（方向无关）');
{
  const plan = planTaskFlagAlign({ pairs: [{ a: row('b1', 'UB', 0), b: row('a1', 'UA', 1) }] });
  check('仍然只改任务那一侧', plan.writes.length === 1 && plan.writes[0].id === 'a1');
  check('配对键与正向一致', pairKey('b1', 'a1') === pairKey('a1', 'b1'));
}

console.log('场景 4：有基线、只有 A 改过 → 采纳 A（用户新标成任务能传播）');
{
  const baseline = { [pairKey('a1', 'b1')]: { isPlayground: 0 } };
  const plan = planTaskFlagAlign({ pairs: [{ a: row('a1', 'UA', 1), b: row('b1', 'UB', 0) }], baseline });
  check('B 被改成 1', plan.writes.length === 1 && plan.writes[0].id === 'b1' && plan.writes[0].isPlayground === 1, JSON.stringify(plan.writes));
  check('不算冲突', plan.conflicts.length === 0);
}

console.log('场景 5：有基线、只有 B 改过 → 采纳 B');
{
  const baseline = { [pairKey('a1', 'b1')]: { isPlayground: 1 } };
  const plan = planTaskFlagAlign({ pairs: [{ a: row('a1', 'UA', 1), b: row('b1', 'UB', 0) }], baseline });
  check('A 被改成 0', plan.writes.length === 1 && plan.writes[0].id === 'a1' && plan.writes[0].isPlayground === 0);
  check('不算冲突', plan.conflicts.length === 0);
}

console.log('场景 6：任一侧已删除 / 缺失 —— 跳过且不写基线');
{
  const deleted = row('b1', 'UB', 0, { deleted_at: '1796000000000' });
  const plan = planTaskFlagAlign({ pairs: [{ a: row('a1', 'UA', 1), b: deleted }, { a: null, b: row('b2', 'UB', 0) }] });
  check('不写任何一侧', plan.writes.length === 0, JSON.stringify(plan.writes));
  check('基线为空（等它回来再判）', Object.keys(plan.baseline).length === 0);
  check('计入跳过', plan.skipped === 2);
}

console.log('场景 7：幂等 —— 对齐后再跑一次没有任何写入');
{
  const first = planTaskFlagAlign({ pairs: [{ a: row('a1', 'UA', 1), b: row('b1', 'UB', 0) }] });
  const after = { a: row('a1', 'UA', 0), b: row('b1', 'UB', 0) };
  const second = planTaskFlagAlign({ pairs: [{ a: after.a, b: after.b }], baseline: first.baseline });
  check('第二次无写入', second.writes.length === 0 && second.conflicts.length === 0, JSON.stringify(second));
}

console.log('场景 8：归一化 —— 空值 / 字符串 / 越界值');
{
  check('空字符串视为 0', normalizeSessionAttrs({ id: 'x', is_playground: '' }).isPlayground === 0);
  check('字符串 "1" 视为 1', normalizeSessionAttrs({ id: 'x', is_playground: '1' }).isPlayground === 1);
  check('deleted_at 空视为存活', normalizeSessionAttrs({ id: 'x', deleted_at: '' }).alive === true);
  check('deleted_at 正数视为已删除', normalizeSessionAttrs({ id: 'x', deleted_at: '1796000000000' }).alive === false);
}

console.log('场景 9：状态文件读写');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-attr-'));
  const file = path.join(dir, 'session-attr-sync-test.json');
  const store = createSessionAttrStore(file);
  check('空文件返回空基线', Object.keys(store.get('UA', 'UB')).length === 0);
  store.put('UA', 'UB', { [pairKey('a1', 'b1')]: { isPlayground: 0 } }, [{ key: 'k', winner: 0 }]);
  const reloaded = createSessionAttrStore(file);
  check('基线可持久化', reloaded.get('UB', 'UA')[pairKey('a1', 'b1')].isPlayground === 0);
  check('账号对顺序无关', Object.keys(reloaded.get('UA', 'UB')).length === 1);
  check('冲突可回读', reloaded.conflicts('UA', 'UB').length === 1);
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('');
console.log(`任务标记对齐回归：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
