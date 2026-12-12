'use strict';
// 验证「今日已使用」虚高（账本 + 重复的实时额度）的根因修复：
//   1. 账本记录被前一次同步消费后，增量里不再带回它 —— setle 必须改看当天全量账本
//   2. done 上报晚于账本进账时，全量账本能撤掉对应的 pending，数字回落到账本值
//   3. 全天账本读取包含 requestTime / agentPurpose，格式与 settle 期望一致
//   4. 更早分钟的记录、conversation_topic 都不撤本轮；本轮自己的记录撤掉 running（2026-12-12）
//
// 回归背景：2026-12-07 用户看到「今日已使用」>1500，实际账本仅 1121.11。
// 根因是 daemon 用本次增量 result.records 去 settle，账本记录一旦被锚点消费，
// done 上报晚到时 pending 永远挂到 TTL，期间被重复叠加而虚高。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCreditUsageStore } = require('../scripts/credit-usage-store.js');
const { createLiveCreditUsage } = require('../scripts/credit-live-usage.js');
const { fetchUsageSinceAnchor } = require('../scripts/credit-request-usage.js');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

const UID = 'aaaaaaaa-0000-4000-8000-000000000002';
const HOST = 'https://usage.test';
const DAY = '2026-12-07';
const T_CONV = new Date(2026, 11, 7, 17, 18, 0).getTime();
const conv = (requestTime, credit = 10) => ({ requestTime, credit, agentPurpose: 'conversation' });

function fakeFetch(list) {
  return async () => ({
    ok: true,
    text: async () => JSON.stringify({ code: 0, data: { total: list.length, data: list } }),
  });
}

(async () => {
  const dbPath = path.join(os.tmpdir(), `wd-live-settle-${process.pid}-${Date.now()}.db`);
  const store = createCreditUsageStore({ dbPath, profileId: 'workbuddy-cn' });

  console.log('场景 1：账本记录入库，模拟已被锚点消费');
  {
    await store.saveSuccessfulSync({
      uid: UID,
      records: [{
        requestId: 'req-499', requestTime: T_CONV, usageDate: DAY, credit: 499.09,
        model: 'minimax-m4', client: 'WorkBuddy', agentPurpose: 'conversation',
      }],
      anchorRequestId: 'req-499',
      syncedAt: Date.now(),
    });
    const summary = await store.dailyUsageForUid(UID, DAY);
    check('账本已计入 499.09', summary && summary.used === 499.09, JSON.stringify(summary));
  }

  console.log('场景 2：增量同步不再带回已消费记录（旧逻辑的盲区）');
  {
    // 锚点已是 req-499，官方只返回锚点之后的新记录（这里为空）。
    const result = await fetchUsageSinceAnchor({
      accessToken: 'token', apiHost: HOST,
      startTime: new Date(2026, 11, 7, 0, 0, 0), endTime: new Date(2026, 11, 7, 23, 59, 59),
      fetchImpl: fakeFetch([]), anchorRequestId: 'req-499', pageSize: 100,
    });
    check('增量里没有已消费的账本记录', result.records.length === 0, String(result.records.length));
  }

  console.log('场景 3：done 晚到 —— 用增量结算撤不掉，用全量账本才撤得掉');
  {
    let clock = T_CONV + 3 * 60 * 1000; // done 比账本进账晚 3 分钟
    const live = createLiveCreditUsage({ ttlMs: 20 * 60 * 1000, now: () => clock });
    live.set(UID, { phase: 'running', credit: 180, startedAt: T_CONV, sessionId: 's1' });
    live.set(UID, { phase: 'done', credit: 499.09, startedAt: T_CONV, sessionId: 's1' });

    const incrementRecords = []; // 场景 2 的增量结果
    const dayRecords = await store.listUsageRecordsForUid(UID, DAY);
    check('全量账本返回 1 条', dayRecords.length === 1, String(dayRecords.length));
    check('含 requestTime', Number.isFinite(dayRecords[0] && dayRecords[0].requestTime));
    check('含 agentPurpose=conversation', dayRecords[0] && dayRecords[0].agentPurpose === 'conversation');

    const ledger = { date: DAY, used: 499.09, count: 1, synced: true };
    const before = live.merge(UID, ledger);
    check('结算前虚高 = 账本 + 实时额度', Math.abs(before.used - 998.18) < 0.01, String(before.used));

    const removedByIncrement = live.settle(UID, incrementRecords);
    check('增量结算撤不掉（旧逻辑 bug 复现）', removedByIncrement === 0, String(removedByIncrement));
    check('增量结算后仍虚高', Math.abs(live.merge(UID, ledger).used - 998.18) < 0.01);

    const removedByDay = live.settle(UID, dayRecords);
    check('全量账本结算撤掉 pending', removedByDay === 1, String(removedByDay));
    const after = live.merge(UID, ledger);
    check('结算后回落到账本值 499.09', Math.abs(after.used - 499.09) < 0.01, String(after.used));
    check('不再标记 live', !after.live);
  }

  console.log('场景 4：回归保护 —— 更早分钟的记录 / 标题生成都不撤 running');
  {
    let clock = T_CONV + 5 * 60 * 1000;
    const live = createLiveCreditUsage({ ttlMs: 20 * 60 * 1000, now: () => clock });
    const startedAt = new Date(2026, 11, 7, 17, 30, 0).getTime();
    live.set(UID, { phase: 'running', credit: 20, startedAt, sessionId: 's2' });
    const dayRecords = await store.listUsageRecordsForUid(UID, DAY);
    const topicRecords = [{ requestTime: startedAt, credit: 0, agentPurpose: 'conversation_topic' }];
    check('更早分钟的账本记录不撤 running', live.settle(UID, dayRecords) === 0);
    check('conversation_topic 不触发结算', live.settle(UID, topicRecords) === 0);
    check('pending 仍在', live.pendingEntries(UID).length === 1);
    // 2026-12-12：本轮自己的记录（同分钟、金额在涨）到了就必须撤，否则同一笔记两次。
    check('同分钟对话记录撤掉 running', live.settle(UID, [conv(startedAt, 3.61)]) === 1);
    check('pending 已清空', live.pendingEntries(UID).length === 0);
  }

  console.log('场景 5：同分钟多轮不会互相误撤');
  {
    let clock = new Date(2026, 11, 7, 18, 0, 30).getTime();
    const live = createLiveCreditUsage({ ttlMs: 20 * 60 * 1000, now: () => clock });
    live.set(UID, { phase: 'done', credit: 12.5, startedAt: new Date(2026, 11, 7, 18, 0, 5).getTime() });
    const removed = live.settle(UID, [{ requestTime: T_CONV, credit: 499.09, agentPurpose: 'conversation' }]);
    check('更早分钟的账本记录不会撤掉本轮', removed === 0, String(removed));
  }

  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(dbPath + suffix); } catch (_) {}
  }

  console.log('');
  console.log(`通过 ${pass} 项，失败 ${fail} 项`);
  process.exit(fail ? 1 : 0);
})().catch((error) => {
  console.error('测试异常', error && error.stack || error);
  process.exit(1);
});
