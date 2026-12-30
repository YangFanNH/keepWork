'use strict';
// 验证「切换账号遇到会话分叉必须处理完才能继续」的闸门：
//   1. pairEntries 只挑出本次切换这两个账号之间的分叉（双向都算）
//   2. 登记簿与 pair 过滤联动正确
//   3. 源码不变量：后端在写入前拦、返回 409；前端所有切换入口统一走闸门
//
// 第 3 组是防回退用的静态断言：官方更新覆盖 scripts/ 后，
// 只要有人把某个入口改回裸调 /api/switch，这里就会失败。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDivergenceStore, pairEntries } = require('../scripts/session-divergence.js');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

const entry = (lineageId, sourceUid, targetUid) => ({
  lineageId, sourceUid, targetUid, sourceId: 'src-' + lineageId, targetId: 'tgt-' + lineageId, detectedAt: 1,
});

console.log('场景 1：pairEntries 的匹配口径');
{
  const list = [
    entry('L1', 'uid-a', 'uid-b'),
    entry('L2', 'uid-b', 'uid-a'), // 反向：同样属于这对账号
    entry('L3', 'uid-a', 'uid-c'), // 与 a<->b 无关
    entry('L4', 'uid-c', 'uid-d'),
  ];
  const ab = pairEntries(list, 'uid-a', 'uid-b');
  check('同向 + 反向都命中', ab.length === 2 && ab.map((e) => e.lineageId).join(',') === 'L1,L2', ab.map((e) => e.lineageId).join(','));
  check('反向查询结果一致', pairEntries(list, 'uid-b', 'uid-a').length === 2);
  check('另一对账号不串入', pairEntries(list, 'uid-a', 'uid-c').length === 1);
  check('无关账号对为空', pairEntries(list, 'uid-b', 'uid-c').length === 0);
  check('同一 uid 视为无冲突', pairEntries(list, 'uid-a', 'uid-a').length === 0);
  check('空 uid 不匹配', pairEntries(list, '', 'uid-b').length === 0 && pairEntries(list, 'uid-a', null).length === 0);
  check('非数组输入安全', pairEntries(null, 'uid-a', 'uid-b').length === 0);
  check('脏条目被跳过', pairEntries([null, {}, entry('L5', 'uid-a', 'uid-b')], 'uid-a', 'uid-b').length === 1);
  check('首尾空格归一', pairEntries([entry('L6', ' uid-a ', 'uid-b ')], 'uid-a', 'uid-b').length === 1);
}

console.log('场景 2：登记簿 + pair 过滤');
{
  const file = path.join(os.tmpdir(), `wd-gate-${process.pid}-${Date.now()}.json`);
  const store = createDivergenceStore({ file, maxAgeMs: 60 * 1000 });
  store.record({ lineageId: 'L1', sourceUid: 'uid-a', targetUid: 'uid-b', sourceId: 's1', targetId: 't1' }, 1000);
  store.record({ lineageId: 'L2', sourceUid: 'uid-c', targetUid: 'uid-d', sourceId: 's2', targetId: 't2' }, 1000);
  const all = store.list(1000);
  check('登记两条', all.length === 2, String(all.length));
  check('切换 a->b 只被 L1 拦住', pairEntries(all, 'uid-a', 'uid-b').length === 1);
  check('切换 a->d 不被无关分叉拦住', pairEntries(all, 'uid-a', 'uid-d').length === 0);
  try { fs.unlinkSync(file); } catch (_) {}
}

console.log('场景 3：源码闸门不变量');
{
  const daemon = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'daemon.js'), 'utf8');
  const inject = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'inject.js'), 'utf8');

  const fnAt = daemon.indexOf('async function switchAccountForProfile(uid)');
  const gateCall = daemon.indexOf('assertNoAccountSwitchConflict', fnAt);
  const pinsAt = daemon.indexOf('await captureSessionPins()', fnAt);
  check('切换函数先过闸门', fnAt > 0 && gateCall > fnAt);
  check('闸门在任何写入之前（早于 captureSessionPins）', gateCall > 0 && gateCall < pinsAt, `gate=${gateCall} pins=${pinsAt}`);
  check('闸门抛带 code 的错误', /error\.code = 'session-conflict'/.test(daemon));
  check('/api/switch 回 409 并带冲突详情', /code: 'session-conflict'/.test(daemon) && /conflicts: Array\.isArray\(e\.conflicts\)/.test(daemon));
  check('分叉接口支持按账号对过滤', daemon.includes("url.searchParams.get('sourceUid')") && daemon.includes("url.searchParams.get('targetUid')"));
  check('列表会清理两侧都不存在的死条目', /SESSION_DIVERGENCE\.remove\(entry\.lineageId\)/.test(daemon));

  const bareSwitchCalls = (inject.match(/api\('\/api\/switch'/g) || []).length;
  const gateEntries = (inject.match(/requestAccountSwitch\(/g) || []).length;
  check('前端只剩闸门内一处裸切换请求', bareSwitchCalls === 1, String(bareSwitchCalls));
  // 旧第 5 处在已被裁剪的 injectCodeBuddyIdeMode 死代码里（2026-12-30 清理）；现为定义 + 3 个活入口。
  check('剩余切换入口都走闸门', gateEntries >= 4, String(gateEntries));
  check('闸门有阻断式弹窗与「取消切换」', inject.includes('wbs-cg-mask') && inject.includes("data-cg-continue"));
  check('同步任务发现冲突时不自动关闭', /!conflictCount && !failureCount && !notice\.closeScheduled/.test(inject));
}

console.log('场景 4：处理后不再自我复现（抑制机制）');
{
  const daemon = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'daemon.js'), 'utf8');
  const inject = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'inject.js'), 'utf8');

  // 根因：copySessionRecord 在 branched + liveTargetMembers 时无条件 record，
  // 处理完下一轮 auto-copy 又重新登记 → 「处理完后切换还是显示有冲突」。
  check('冲突登记前先查抑制表', /isDivergenceSuppressed\(lineageId, sourceUid, targetUid\)/.test(daemon));
  check('抑制期内返回 skipped 而不是 conflict',
    /已处理过（抑制期内）[\s\S]{0,400}?status: 'skipped'/.test(daemon));
  check('三种处理方式成功后都写入抑制',
    (daemon.match(/suppressDivergence\(lineageId, uidA, uidB, '(keep|merge|both)'\)/g) || []).length === 3,
    String((daemon.match(/suppressDivergence\(lineageId, uidA, uidB, '(keep|merge|both)'\)/g) || []).length));
  check('列表上报时跳过已抑制的血缘',
    /isDivergenceSuppressed\(entry\.lineageId, entry\.sourceUid, entry\.targetUid\)/.test(daemon));
  check('抑制按无序账号对记录（与双向匹配一致）',
    /\[String\(uidA \|\| ''\)\.trim\(\), String\(uidB \|\| ''\)\.trim\(\)\]\.sort\(\)/.test(daemon));
  check('抑制有有效期，不会永久静默', /DIVERGENCE_SUPPRESS_MS = 6 \* 60 \* 60 \* 1000/.test(daemon));

  // 根因：hydrating（历史恢复）被算作 busy，处理冲突时读会话必然触发，
  // 导致 assertSessionSyncIdle 永远失败（实测 5 连失败）。
  check('按会话 id 判定忙碌时忽略 hydrating',
    /isAnySessionBusyForIds[\s\S]{0,900}?snapshot && \(snapshot\.busy \|\| snapshot\.blocked\)\) return true/.test(inject)
    && !/isAnySessionBusyForIds[\s\S]{0,900}?snapshot\.hydrating\) return true/.test(inject));
  check('discoverSleepSessionBusy 支持忽略 hydrating',
    /var ignoreHydrating = arguments\[1\] === true/.test(inject)
    && /discoverSleepSessionBusy\(wanted, true\)/.test(inject));
  check('处理失败时给出可执行提示（停哪个会话）',
    /无法处理：这两个会话中有一个正在生成内容/.test(daemon));
}

console.log('场景 5：冲突处理完后同步浮层自动收尾');
{
  const daemon = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'daemon.js'), 'utf8');
  const inject = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'inject.js'), 'utf8');

  // 根因：浮层上的 conflicts 是同步完成那一刻的快照。冲突处理完之后没有任何回调，
  // 浮层就一直挂着「同步发现 N 个会话冲突」不关闭（实测：闸门里处理完仍常驻）。
  check('有冲突收尾函数（标题改「已处理」并倒计时关闭）',
    /function markSessionCopyConflictResolved\(jobId\)/.test(inject));
  check('闸门全部处理完会通知浮层收尾',
    /if \(proceed\) markSessionCopyConflictResolved\(job && job\.id\)/.test(inject));
  check('浮层定期回读后端，分叉清空即收尾',
    /function watchSessionCopyNoticeConflicts\(notice\)[\s\S]{0,1200}?\/api\/sessions\/diverged/.test(inject));
  check('收尾后按「无冲突」走自动关闭（3 秒）',
    /notice\.conflictResolved \? 3 : \(copiedCount \|\| failedCount \? 5 : 3\)/.test(inject));
  check('后端处理分叉后回填历史任务冲突数',
    /async function reconcileAutoCopyJobConflicts\(\)/.test(daemon) &&
    /await reconcileAutoCopyJobConflicts\(\);/.test(daemon));
  check('历史任务冲突归零时回退 status，避免继续挡住切换',
    /if \(job\.status === 'conflict'\) job\.status = \(job\.failed \|\| job\.partial\) \? 'partial' : 'done';/.test(daemon));
  check('归零后刷新自动化切换的失败屏障',
    /冲突已处理，历史任务不再计入冲突[\s\S]{0,300}?recordAccountSyncResult\(job\);/.test(daemon));
}

console.log('');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
