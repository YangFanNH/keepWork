'use strict';
// 验证「运行中实时额度」的叠加与结算规则：
//   1. running 值叠加到账本
//   2. 同一轮里估值回退不抖动（取最大）
//   3. done 覆盖为最终值
//   4. 账本出现本轮分钟及之后的真实对话记录 → 无论 running / done 都撤掉实时估值
//      （官方对每一轮是实时落账并逐次上调的，叠加就是重复计数）
//   5. conversation_topic（标题生成，credit=0）不能触发结算
//   6. done + 同分钟 conversation 记录 → 结算；结算后同一轮不可复活
//   7. 连续多轮各自结算，新一轮不覆盖上一轮未进账的额度
//   8. TTL 到期自动丢弃

const { createLiveCreditUsage } = require('../scripts/credit-live-usage.js');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

let clock = 1796466000000;
const live = createLiveCreditUsage({ ttlMs: 20 * 60 * 1000, now: () => clock });
const UID = 'aaaaaaaa-0000-4000-8000-000000000001';
const ledger = { date: '2026-12-05', used: 463.7, count: 15, synced: true };
const conv = (requestTime, credit = 10) => ({ requestTime, credit, agentPurpose: 'conversation' });
const topic = (requestTime) => ({ requestTime, credit: 0, agentPurpose: 'conversation_topic' });

console.log('场景 1：运行中的实时值叠加');
{
  live.set(UID, { phase: 'running', credit: 10.05, startedAt: clock, sessionId: 's1' });
  const merged = live.merge(UID, ledger);
  check('463.7 + 10.05 = 473.75', merged.used === 473.75, String(merged.used));
  check('标记 live', merged.live === true);
  check('原始账本对象未被修改', ledger.used === 463.7);
}

console.log('场景 2：同一轮估值回退不抖动');
{
  clock += 5000;
  live.set(UID, { phase: 'running', credit: 9.8, startedAt: clock - 5000, sessionId: 's1' });
  check('仍按最大 10.05 计算', live.merge(UID, ledger).used === 473.75);
}

console.log('场景 3：账本已实时记下本轮 → 撤掉 running 估值（2026-12-12 实测）');
{
  // 官方账本对本轮是实时落一条、随后往上调的；本轮没跑完也不能再叠加实时估值。
  const start = clock;
  const live3 = createLiveCreditUsage({ ttlMs: 20 * 60 * 1000, now: () => clock });
  live3.set(UID, { phase: 'running', credit: 3.27, startedAt: start, sessionId: 's1' });
  check('先叠加成 466.97', Math.abs(live3.merge(UID, ledger).used - 466.97) < 0.01, String(live3.merge(UID, ledger).used));
  check('标题生成不撤 running', live3.settle(UID, [topic(start)]) === 0);
  const removed = live3.settle(UID, [conv(start, 3.61)]);
  check('同分钟对话记录撤掉 running', removed === 1, String(removed));
  check('回落到账本值 463.7', live3.merge(UID, ledger).used === 463.7);
  check('迟到的 running 不再加回来', live3.set(UID, { phase: 'running', credit: 5, startedAt: start }) === null);
}

console.log('场景 4：标题生成记录不能结算');
{
  clock += 5000;
  live.set(UID, { phase: 'done', credit: 17.2, startedAt: clock - 10000, sessionId: 's1' });
  check('463.7 + 17.2 = 480.9', live.merge(UID, ledger).used === 480.9);
  const removed = live.settle(UID, [topic(clock - 10000)]);
  check('conversation_topic 不触发清除', removed === 0, String(removed));
  check('临时额度仍在', live.pendingEntries(UID).length === 1);
}

console.log('场景 5：对话记录进账后清除，且不可复活');
{
  const removed = live.settle(UID, [conv(clock - 10000)]);
  check('conversation 记录触发清除', removed === 1, String(removed));
  check('回到账本值 463.7', live.merge(UID, ledger).used === 463.7);
  const again = live.set(UID, { phase: 'running', credit: 12, startedAt: clock - 10000 });
  check('已结算轮次拒绝再次上报', again === null);
  check('数字不会跳回去', live.merge(UID, ledger).used === 463.7);
}

console.log('场景 6：连续两轮各自结算');
{
  clock += 1000;
  const first = clock;
  live.set(UID, { phase: 'done', credit: 6, startedAt: first });
  clock += 60000;
  const second = clock;
  live.set(UID, { phase: 'running', credit: 2.5, startedAt: second });
  check('两轮合计 8.5', live.merge(UID, ledger).used === 472.2, String(live.merge(UID, ledger).used));
  const removed = live.settle(UID, [conv(first)]);
  check('只清除第一轮', removed === 1, String(removed));
  check('第二轮仍在', live.pendingEntries(UID).length === 1);
  check('463.7 + 2.5 = 466.2', live.merge(UID, ledger).used === 466.2);
  live.set(UID, { phase: 'done', credit: 2.5, startedAt: second });
  live.settle(UID, [conv(second)]);
  check('两轮都进账后回到账本', live.merge(UID, ledger).used === 463.7);
}

console.log('场景 7：TTL 到期丢弃');
{
  clock += 1000;
  live.set(UID, { phase: 'running', credit: 5, startedAt: clock });
  check('刚写入存在', live.pendingEntries(UID).length === 1);
  clock += 21 * 60 * 1000;
  check('超过 TTL 消失', live.pendingEntries(UID).length === 0);
  check('merge 不再叠加', live.merge(UID, ledger).used === 463.7);
}

console.log('场景 8：非法输入');
{
  check('负数被拒', live.set(UID, { credit: -1 }) === null);
  check('NaN 被拒', live.set(UID, { credit: Number.NaN }) === null);
  check('空 uid 被拒', live.set('', { credit: 1 }) === null);
  check('超大值被拒', live.set(UID, { credit: 1e9 }) === null);
}

console.log('场景 9：免费模型 0 积分记录兜底撤掉卡住的 running（2026-12-12 实测）');
{
  const start = clock;
  const live2 = createLiveCreditUsage({ ttlMs: 20 * 60 * 1000, now: () => clock });
  const zeroLedger = { date: '2026-12-12', used: 0, count: 2, synced: true };
  // 官方账本两条都是 0 积分；footer 却显示「已消耗 8.66」，inject 据此上报 running。
  live2.set(UID, { phase: 'running', credit: 8.66, startedAt: start, sessionId: 'free-1' });
  check('结算前虚增 8.66', Math.abs(live2.merge(UID, zeroLedger).used - 8.66) < 0.01, String(live2.merge(UID, zeroLedger).used));
  // 回归保护：标题生成同为 credit=0，但不是真实对话，不能撤 running。
  check('标题生成不撤 running', live2.settle(UID, [topic(start)]) === 0);
  check('仍在虚增', Math.abs(live2.merge(UID, zeroLedger).used - 8.66) < 0.01);
  // 官方账本出现 hy4-flash-free 的 conversation + credit=0。
  const removed = live2.settle(UID, [conv(start, 0)]);
  check('0 积分对话记录撤掉 running', removed === 1, String(removed));
  check('回到账本 0', live2.merge(UID, zeroLedger).used === 0);
  check('不再标记 live', !live2.merge(UID, zeroLedger).live);
  check('已结算轮次不可复活', live2.set(UID, { phase: 'done', credit: 8.66, startedAt: start }) === null);
}

console.log('');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
