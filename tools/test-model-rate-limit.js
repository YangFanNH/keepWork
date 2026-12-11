'use strict';
// 验证「模型限制」标识在多账号下的归属与存储语义：
//   1. 渲染进程上报必须用「此刻」的当前账号（不能缓存首次 uid）
//   2. 跨账号不再以「另一账号有相同模型 + 解封时间」为由吞掉上报
//   3. 同一账号 + 同一模型只留一条，且新解封时间更早时不覆盖旧值
//   4. 面板读不到（SQLite 失败）时保留上一次标识，不整片消失
//
// 回归背景：用户反馈「多个账户的模型限制抓取有问题」。实测两个账号的不同模型
// 共享同一个解封秒（服务端给的时间），旧逻辑据此判定为重复上报直接丢弃，
// 于是真正被限流的那个账号永远没有标识。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// SQLite 仍是 node 的实验特性，require 时会打一条 ExperimentalWarning；
// 它会盖住本用例最后一行汇总，让 run-tests 的摘要读不出结果。测试里静音即可。
process.on('warning', () => {});
const { createCreditUsageStore } = require('../scripts/credit-usage-store.js');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

const inject = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'inject.js'), 'utf8');
const daemon = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'daemon.js'), 'utf8');
const store = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'credit-usage-store.js'), 'utf8');

const UID_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const UID_B = 'bbbbbbbb-0000-4000-8000-000000000002';
const MODEL = 'deepseek-v4.1-flash';

(async () => {
  console.log('场景 1：上报账号必须是「此刻」的当前账号');
  {
    check('不再缓存首个 /api/current 的结果',
      !/acCurrentUidPromise/.test(inject));
    check('每次上报都重新取当前账号', /function acReportingUid\(\)/.test(inject)
      && /acReportingUid\(\)\.then\(function \(uid\)/.test(inject));
    check('上报体里带上这次取到的 uid', /body: JSON\.stringify\(\{\s*uid: uid,/.test(inject));
    check('上报失败会清掉去重标记（下次错误还能重报）',
      /\.catch\(function \(\) \{ delete acRateLimitRecorded\[signature\]; \}\)/.test(inject));
  }

  console.log('场景 2：跨账号不能互相吞记录');
  {
    check('daemon 不再做跨账号重复判断',
      !/hasModelRateLimitElsewhere/.test(daemon) && !/hasModelRateLimitElsewhere/.test(store));
    check('daemon 注释里写明跨账号不吞记录',
      /跨账号不再互相吞记录/.test(daemon));
    check('写入被拒时如实返回 skipped（可诊断）',
      /written\.saved === false/.test(daemon) && /skipped: written\.reason/.test(daemon));
  }

  console.log('场景 3：面板不吃掉已知标识');
  {
    check('只有 daemon 带回数组时才覆盖 modelRateLimits',
      /if \(Array\.isArray\(a\.modelRateLimits\)\) state\.accounts\[j\]\.modelRateLimits = a\.modelRateLimits;/.test(inject)
      && !/state\.accounts\[j\]\.modelRateLimits = Array\.isArray\(a\.modelRateLimits\) \? a\.modelRateLimits : \[\];/.test(inject));
  }

  console.log('场景 4：同一账号+模型只留一条，且不缩短解封时间');
  {
    const dbPath = path.join(os.tmpdir(), `wd-model-limit-${process.pid}-${Date.now()}.db`);
    const local = createCreditUsageStore({ dbPath, profileId: 'workbuddy-cn' });
    const now = Date.now();
    const reset = now + 8 * 3600e3;

    // 两个账号、同一个模型、同一个解封时间（真实数据里就长这样）
    await local.saveModelRateLimit({ uid: UID_A, modelId: MODEL, modelName: MODEL, resetAt: reset, observedAt: now, source: 'renderer-error', reasonCode: 6004 });
    await local.saveModelRateLimit({ uid: UID_B, modelId: MODEL, modelName: MODEL, resetAt: reset, observedAt: now + 1000, source: 'renderer-error', reasonCode: 6004 });
    const listed = await local.listModelRateLimits([UID_A, UID_B], now + 2000);
    check('两个账号都留下自己的记录',
      (listed[UID_A] || []).length === 1 && (listed[UID_B] || []).length === 1,
      JSON.stringify(Object.keys(listed)));

    const older = now + 1 * 3600e3;
    const second = await local.saveModelRateLimit({ uid: UID_A, modelId: MODEL, modelName: MODEL, resetAt: older, observedAt: now + 3000, source: 'renderer-error', reasonCode: 6004 });
    check('更早的解封时间被拒绝覆盖', second && second.saved === false && second.reason === 'older-than-existing', JSON.stringify(second));
    const kept = await local.listModelRateLimits([UID_A], now + 4000);
    check('保留原来的解封时间', (kept[UID_A] || [])[0] && Number(kept[UID_A][0].resetAt) === reset,
      JSON.stringify(kept[UID_A]));

    const newer = now + 12 * 3600e3;
    const third = await local.saveModelRateLimit({ uid: UID_A, modelId: MODEL, modelName: MODEL, resetAt: newer, observedAt: now + 5000, source: 'renderer-error', reasonCode: 6000 });
    check('更晚的解封时间正常更新', third && third.saved === true, JSON.stringify(third));
    const updated = await local.listModelRateLimits([UID_A], now + 6000);
    check('限制类型随新记录更新', (updated[UID_A] || [])[0] && Number(updated[UID_A][0].reasonCode) === 6000,
      JSON.stringify(updated[UID_A]));

    const expired = await local.listModelRateLimits([UID_A, UID_B], newer + 1000);
    check('解封时间已过就清掉（不会长期挂着旧标识）',
      !(expired[UID_A] || []).length && !(expired[UID_B] || []).length,
      JSON.stringify(expired));

    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(dbPath + suffix); } catch (_) {}
    }
  }

  console.log('场景 5：能用了就该消失（成功使用 = 限制已解除）');
  {
    check('渲染进程会上报「这一轮跑通了」', /function acRecordHealthyModel/.test(inject)
      && /recordHealthy: acRecordHealthyModel/.test(inject)
      && /if \(!limitedNow && typeof options\.recordHealthy === 'function'\)/.test(inject));
    check('成功信号只在「在跑且没有限制错误」时发出',
      /var busy = !!\(state\.isBusy \|\| state\.isRunActive \|\| state\.isTurnActive \|\| state\.isSending \|\| state\.isPending\)/.test(inject));
    check('同一模型 60s 内只报一次（订阅回调很密）',
      /AC_HEALTHY_REPORT_MS = 60000/.test(inject));
    check('daemon 有正向清除接口', /'\/api\/model-rate-limit\/healthy'/.test(daemon));
    check('清除只针对「观察时间更早」的记录（后到的错误不会被抹掉）',
      /AND observed_at < \?/.test(store) && /observed_at < \?/.test(store));
    check('按模型 id 或显示名都能匹配（大小写无关）',
      /LOWER\(model_id\) = LOWER\(\?\) OR LOWER\(model_name\) = LOWER\(\?\)/.test(store));

    const dbPath = path.join(os.tmpdir(), `wd-model-healthy-${process.pid}-${Date.now()}.db`);
    const local = createCreditUsageStore({ dbPath, profileId: 'workbuddy-cn' });
    const observed = Date.now() - 60000;
    const reset = Date.now() + 8 * 3600e3;
    await local.saveModelRateLimit({ uid: UID_A, modelId: MODEL, modelName: MODEL, resetAt: reset, observedAt: observed, source: 'renderer-error', reasonCode: 6004 });
    const stale = await local.clearModelRateLimit({ uid: UID_A, modelId: MODEL, before: observed - 1000 });
    check('成功信号早于记录时不清（不能凭旧成功抹掉新限制）', stale.cleared === 0, JSON.stringify(stale));
    const fresh = await local.clearModelRateLimit({ uid: UID_A, modelId: MODEL, before: observed + 1000 });
    check('成功信号晚于记录时清掉', fresh.cleared === 1, JSON.stringify(fresh));
    const listed = await local.listModelRateLimits([UID_A], Date.now());
    check('清掉后不再返回该模型', !(listed[UID_A] || []).length, JSON.stringify(listed));

    // 显示名与 id 不一致也要能清（会话 store 里给的是显示名的情况）
    await local.saveModelRateLimit({ uid: UID_B, modelId: MODEL, modelName: 'DeepSeek V4.1 Flash', resetAt: reset, observedAt: observed, source: 'renderer-error', reasonCode: 6004 });
    const byName = await local.clearModelRateLimit({ uid: UID_B, modelId: 'deepseek v4.1 flash', before: observed + 1000 });
    check('按显示名（大小写不同）也能清', byName.cleared === 1, JSON.stringify(byName));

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
