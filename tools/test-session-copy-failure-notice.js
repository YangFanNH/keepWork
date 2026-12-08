'use strict';
// 验证「同步失败不自动关窗、要看得到原因与处理办法」这条体验约束。
// 依据实测：2026-12-08 13:47 一次切换同步 total=6 copied=1 skipped=4 failed=1，
// 失败原因是「会话文件正在变化，请稍后重试」，但浮层只显示「同步失败」并在 5 秒后自动消失，
// 用户既没看到是哪条会话失败，也没看到原因，更没有下一步可点。

const fs = require('node:fs');
const path = require('node:path');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

const inject = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'inject.js'), 'utf8');
const daemon = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'daemon.js'), 'utf8');

console.log('场景 1：失败不自动关窗');
{
  const closeGuard = inject.match(/if \(!active && job\.status !== 'error'[\s\S]{0,160}?notice\.closeScheduled\)/);
  check('自动关闭条件排除失败项', !!closeGuard && /!failureCount/.test(closeGuard[0]));
  check('失败倒计时改成「窗口保持打开」', /countdown\.textContent = '窗口保持打开'/.test(inject));
  check('失败项计数来自失败分组', /var failureCount = failures\.length/.test(inject));
  check('冲突不算同步失败（有独立处理入口）', /sessionCopyFailureGroups[\s\S]{0,320}?status \|\| ''\) !== 'conflict'/.test(inject));
}

console.log('场景 2：原因看得见');
{
  check('浮层内有原因区块', /wbs-session-copy-reason/.test(inject));
  check('有渲染函数写入原因与建议', /function renderSessionCopyFailure\(node, failures\)/.test(inject));
  check('渲染时确实调用', /renderSessionCopyFailure\(node, failures\)/.test(inject));
  check('展示「失败原因：」', /'失败原因：' \+ primary/.test(inject));
  check('多条不同原因会提示还有几条', /条不同原因/.test(inject));
  check('失败明细行带上原因（不必点开明细）',
    /definition\.key === 'failed' \? String\(item && \(item\.error \|\| item\.warning\)/.test(inject));
  check('原因区块有暗色主题样式', /wbs-session-copy-reason\{background:color-mix/.test(inject) && /dark[\s\S]{0,120}?wbs-session-copy-reason\{background:color-mix/.test(inject));
}

console.log('场景 3：处理建议按原因给出');
{
  const hints = inject.slice(inject.indexOf('function sessionCopyFailureHint'), inject.indexOf('function renderSessionCopyFailure'));
  check('文件正在变化 → 等几秒再重试/先停会话', /正在变化\|正在写入\|正在保存/.test(hints) && /先停掉这个会话再同步/.test(hints));
  check('占用/无权限 → 关窗口、查杀毒或同步盘', /EBUSY\|EPERM\|EACCES/.test(hints) && /杀毒软件或同步盘/.test(hints));
  check('磁盘不足 → 清理空间', /ENOSPC\|空间不足\|磁盘已满/.test(hints));
  check('源文件不存在 → 可忽略或先打开会话', /ENOENT\|不存在\|缺失\|已被删除/.test(hints));
  check('未知错误 → 重试 + 明细 + 反馈日志', /仍失败就点「查看明细」/.test(hints) && /daemon\.log/.test(hints));
}

console.log('场景 4：原地重试失败项');
{
  check('浮层有重试按钮', /data-session-copy-retry/.test(inject));
  check('重试逻辑独立成函数', /function retrySessionCopyFailures\(\)/.test(inject));
  check('重试有防重入', /notice\.retryPending/.test(inject));
  check('重试后按新任务轮询', /pollSessionCopyNotice\(next\.id, targetLabel\)/.test(inject));
  check('任务级失败不提供重试（无具体失败会话）', /retryButton\.hidden = active \|\| !failureCount \|\| job\.status === 'error'/.test(inject));
  check('后端有重试接口', /p === '\/api\/sessions\/auto-copy\/retry'/.test(daemon));
  check('只挑 failed/partial 的会话', /status === 'failed' \|\| status === 'partial'/.test(daemon));
  check('任务过期给出可执行提示', /同步任务已过期，请到「会话」页重新同步/.test(daemon));
  check('任务仍在跑时拒绝重复重试', /同步仍在进行，请等当前任务结束/.test(daemon));
  check('账号切换中拒绝重试', /账号正在切换，请稍后重试/.test(daemon));
  check('重试任务带来源任务 id（可追溯）', /retryOf: previous\.id/.test(daemon));
  check('重试只跑失败项（规划聚焦 requestedIds）',
    /const planFocus = requestedIds\.length \? requestedIds/.test(daemon) &&
    /buildAutoCopyPlan\(sourceUid, targetUid, planFocus\)/.test(daemon));
}

console.log('');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
if (fail) process.exitCode = 1;
