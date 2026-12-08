'use strict';
// 验证「今日已使用」能跟上官方延后结算：
//   1. 锚点模式只追加新记录（增量，省流量）
//   2. reconcile 模式把当天记录全部读回，旧 credit 的修正不会丢
//   3. 落库使用 UPSERT，同一 request 的 credit 被覆盖为结算值
//   4. 官方返回乱序时仍然报错，不静默写错
//
// 回归背景：2026-12-05 实测官方对同一条 request 二次结算
// 106.65 → 174.37、77.71 → 146.78，锚点模式下本地「今日已使用」长期停在
// 283.23，而实际为 457.96。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fetchUsageSinceAnchor } = require('../scripts/credit-request-usage.js');
const { createCreditUsageStore } = require('../scripts/credit-usage-store.js');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

const HOST = 'https://usage.test';
const rows = [
  { requestId: 'req-new', requestTime: 1796463000000, credit: 4.21 },
  { requestId: 'req-anchor', requestTime: 1796462820000, credit: 32.34 },
  { requestId: 'req-old', requestTime: 1796461800000, credit: 174.37 },
];
function fakeFetch(list) {
  return async () => ({
    ok: true,
    text: async () => JSON.stringify({ code: 0, data: { total: list.length, data: list } }),
  });
}

(async () => {
  const base = {
    accessToken: 'token',
    apiHost: HOST,
    startTime: new Date(1796457600000),
    endTime: new Date(1796463600000),
    fetchImpl: fakeFetch(rows),
    pageSize: 100,
  };

  console.log('场景 1：锚点模式只取新记录');
  {
    const result = await fetchUsageSinceAnchor({ ...base, anchorRequestId: 'req-anchor' });
    check('只返回 1 条', result.records.length === 1, String(result.records.length));
    check('返回锚点之后的最新记录', result.records[0] && result.records[0].requestId === 'req-new');
    check('命中锚点', result.reachedAnchor === true);
  }

  console.log('场景 2：reconcile 模式读回当天全部记录');
  {
    const result = await fetchUsageSinceAnchor({ ...base, anchorRequestId: 'req-anchor', reconcile: true });
    check('返回 3 条', result.records.length === 3, String(result.records.length));
    check('包含锚点记录本身（才能覆盖旧 credit）',
      result.records.some((r) => r.requestId === 'req-anchor' && r.credit === 32.34));
    check('包含被修正的历史记录',
      result.records.some((r) => r.requestId === 'req-old' && r.credit === 174.37));
    check('未宣称命中锚点', result.reachedAnchor === false);
  }

  console.log('场景 3：乱序返回必须报错');
  {
    let message = '';
    try {
      await fetchUsageSinceAnchor({
        ...base,
        fetchImpl: fakeFetch([
          { requestId: 'a', requestTime: 1796461800000, credit: 1 },
          { requestId: 'b', requestTime: 1796463000000, credit: 1 },
        ]),
      });
    } catch (error) { message = String(error.message || ''); }
    check('拒绝升序数据', /倒序/.test(message), message);
  }

  console.log('场景 4：UPSERT 覆盖为结算后的 credit');
  {
    const dbPath = path.join(os.tmpdir(), `wd-credit-usage-${process.pid}-${Date.now()}.db`);
    const store = createCreditUsageStore({ dbPath, profileId: 'workbuddy-cn' });
    const uid = 'aaaaaaaa-0000-4000-8000-000000000001';
    const record = {
      requestId: 'req-settle', requestTime: new Date(2026, 11, 5, 9, 27, 0).getTime(),
      usageDate: '2026-12-05', credit: 28.51, model: 'deepseek-v4.1-flash', client: 'WorkBuddy', agentPurpose: 'conversation',
    };
    await store.saveSuccessfulSync({ uid, records: [record], anchorRequestId: 'req-settle', syncedAt: Date.now() });
    const first = await store.dailyUsageForUid(uid, '2026-12-05');
    check('首次写入 28.51', first && Number(first.used) === 28.51, JSON.stringify(first));

    await store.saveSuccessfulSync({
      uid, records: [{ ...record, credit: 32.34 }], anchorRequestId: 'req-settle', syncedAt: Date.now(),
    });
    const second = await store.dailyUsageForUid(uid, '2026-12-05');
    check('二次结算后为 32.34', second && Number(second.used) === 32.34, JSON.stringify(second));
    check('仍然只有 1 条记录', second && second.count === 1, JSON.stringify(second));

    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(dbPath + suffix); } catch (_) {}
    }
  }

  console.log('');
  console.log(`通过 ${pass} 项，失败 ${fail} 项`);
  process.exit(fail ? 1 : 0);
})().catch((error) => {
  console.error('测试异常', error && error.stack || error);
  process.exit(1);
});
