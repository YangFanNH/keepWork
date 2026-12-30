'use strict';
// 验证「切号前检查当前状态：所有会话都停止才允许切换」。
// 背景：2026-12-08 13:47 一次切号同步失败，daemon.log 显示 `failed=1`，
// 失败原因是「会话文件正在变化，请稍后重试」——切号时源账号的会话还在写。
// 要求：切换前先检查，仍有会话在跑就挡住，直到全部停止。

const fs = require('node:fs');
const path = require('node:path');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

const inject = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'inject.js'), 'utf8');
const i18nEn = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'i18n-en.js'), 'utf8');
const daemon = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'daemon.js'), 'utf8');

console.log('场景 1：后端有权威的「还在跑」清单');
{
  const fn = daemon.slice(daemon.indexOf('async function listRunningSessions'), daemon.indexOf('async function assertAccountSwitchIdle'));
  check('有 listRunningSessions', fn.length > 500);
  check('渲染进程探针取会话 id（不是布尔）', /window\.__wbsBusySessionIds/.test(fn));
  check('数据库兜底认 status=working', /status = 'working'/.test(fn));
  check('僵尸 working 行有新鲜度上限', /RUNNING_SESSION_STALE_MS = 30 \* 60 \* 1000/.test(daemon));
  check('探针可用时只认 90 秒内活跃的 working 行（防状态滞后误拦）',
    /RUNNING_SESSION_RECENT_MS = 90 \* 1000/.test(daemon) && /probed \? RUNNING_SESSION_RECENT_MS : RUNNING_SESSION_STALE_MS/.test(fn));
  check('超出窗口的 working 行只留标题不参与拦截', /if \(now - at > recentMs\) continue;/.test(fn));
  check('只统计源账号的会话', /String\(row\.user_id \|\| ''\) !== accountUid/.test(fn));
  check('返回标题等可展示字段', /title: String\(row\.title \|\| '未命名会话'\)/.test(fn) && /updatedAt:/.test(fn));
  check('探针不可用会标记 probed=false', /let probed = false/.test(fn) && /return \{ running, probed \}/.test(fn));
}

console.log('场景 2：切换接口在写入前拦截');
{
  const start = daemon.indexOf("if (req.method === 'POST' && p === '/api/switch')");
  const handler = daemon.slice(start, start + 4000);
  check('拦截发生在真正切换之前',
    handler.indexOf("code: 'session-busy'") !== -1 &&
    handler.indexOf("code: 'session-busy'") < handler.indexOf('await switchAccountForProfile(uid)'));
  check('返回 409 且带 code', /json\(res, 409, \{[\s\S]{0,120}?code: 'session-busy'/.test(handler));
  check('响应带运行中清单与来源账号', /running: running\.running\.slice\(0, 20\)/.test(handler) && /sourceUid,/.test(handler));
  check('只在跨账号切换时检查', /if \(sourceUid && sourceUid !== uid\) \{/.test(handler));
  check('拦截会写日志便于排查', /\[switch\] 已暂停切换：源账号仍有/.test(handler));
  check('提供只读复查接口', /p === '\/api\/sessions\/running'/.test(daemon) && /req\.method === 'GET'/.test(daemon.slice(daemon.indexOf("p === '/api/sessions/running'") - 80, daemon.indexOf("p === '/api/sessions/running'") + 40)));
}

console.log('场景 3：前端探针只认「在写」，不认「在加载」');
{
  const fn = inject.slice(inject.indexOf('function collectWritingSessionIds'), inject.indexOf('function collectWritingSessionIds') + 2600);
  check('探针导出为 __wbsBusySessionIds', /window\.__wbsBusySessionIds = busySessionIdsProbe/.test(inject));
  check('只把 busy/blocked 记为在写', /cached\.writing = !!\(snapshot && \(snapshot\.busy \|\| snapshot\.blocked\)\)/.test(fn));
  check('hydrating 不计入 writing', /cached\.writing[^\n]*hydrating/.test(fn) === false);
  check('虚拟化后台会话有短暂记忆（5 秒）', /now - cached\.lastSeen < 5000/.test(fn));
  check('不用 resourceActive 判在跑（句柄滞后会把已结束的会话当成在跑）', /session\.resourceActive/.test(fn) === false && /刻意不看 resourceActive/.test(fn));
  check('卸载时清理全局探针', /delete window\.__wbsBusySessionIds/.test(inject));
}

console.log('场景 4：闸门挡住切换，停了才放行');
{
  const gateStart = inject.indexOf('function openBusyGate');
  const gate = inject.slice(gateStart, gateStart + 3200);
  check('有阻断式闸门', /className = 'wbs-cg-mask is-busy'/.test(gate) && /aria-modal', 'true'/.test(gate));
  check('标题说明还有几个在跑', /已暂停切换：还有 /.test(inject));
  check('解释为什么不能现在切', /会话文件正在变化/.test(inject));
  check('给出停止办法', /点会话里的「停止」按钮/.test(inject));
  check('每 2.5 秒自动复查（原生 setInterval + 关闭清理）', /setInterval\([\s\S]{0,160}?\}, 2500\)/.test(gate) && /clearInterval\(gate\.pollTimer\)/.test(inject));
  check('清单非空时「继续切换」不可点', /data-bg-continue' \+ \(ready && !gate\.busy \? '' : ' disabled'\)/.test(inject));
  check('空清单才允许 proceed', /if \(gate\.items\.length\) return;[\s\S]{0,80}?busyGateClose\(gate, true\)/.test(inject));
  check('取消返回 false 不切换', /busyGateClose\(gate, false\)/.test(gate));
  check('可定位到运行中的会话', /window\.__wbsOpenSessionById/.test(inject));
  check('闸门关闭清理轮询', /clearInterval\(gate\.pollTimer\)/.test(inject));
}

console.log('场景 5：切换入口接上闸门');
{
  const switchStart = inject.indexOf('function requestAccountSwitch');
  const send = inject.slice(switchStart, switchStart + 2600);
  check('识别 session-busy', /function busyGatePayload\(error\)/.test(inject) && /payload\.code === 'session-busy'/.test(inject));
  check('先处理「在跑」再处理冲突', send.indexOf('busyGatePayload(error)') < send.indexOf('conflictGatePayload(error)'));
  check('点了继续会重放切换请求', /return openBusyGate[\s\S]{0,400}?return send\(\);/.test(send));
  check('取消标记 cancelled，不当失败弹红字', /已取消切换：会话仍在运行/.test(send) && /busyCancelled\.cancelled = true/.test(send));
  check('重放有次数上限，不会无限循环', /if \(attempt > 6\) throw error;/.test(send));
  // 英文词典已抽到 i18n-en.js 按需加载；文案必须仍保留在英文词典中。
  check('有英文文案', /'All sessions stopped\. You can switch now'/.test(i18nEn));
}

console.log('场景 6：探针不再被「标题里带停止」的元素骗到');
{
  check('不再使用包含式 aria 匹配', /\[aria-label\*="停止"\]/.test(inject) === false);
  check('只认精确的停止文案', /\[aria-label="停止"\],\[aria-label="停止生成"\]/.test(inject));
  check('要求按钮在输入区内', /stopNode\.closest\('\.cr-input-toolbar'\)/.test(inject));
  check('排除面板与文档卡节点', /stopNode\.closest\('#wbs-root, \.wbs-panel, \[id\^="wbs-"\]'\)/.test(inject));
  check('后端做交叉校验：残留信号要有库里 working 或 90 秒内更新才作数',
    /忽略界面残留的“在写”信号/.test(daemon) && /if \(status === 'working' \|\| fresh\) continue;/.test(daemon));
  check('残留信号被丢弃时写日志', /\[switch\] 忽略界面残留的/.test(daemon));
}

console.log('场景 7：有兜底出口，误报不会把人锁死');
{
  const gate2 = inject.slice(inject.indexOf('function busyGateRender'), inject.indexOf('function busyGateRender') + 6000);
  check('有「已全部停止但仍被拦住」按钮', /data-bg-force/.test(gate2) && /已全部停止但仍被拦住/.test(gate2));
  check('两击确认，第一击只警告', /if \(!gate\.forceArmed\)/.test(gate2) && /再点一次确认/.test(inject));
  check('4 秒不点自动撤销', /\}, 4000\);/.test(gate2));
  check('强制放行有痕迹（console 警告）', /用户强制切换，已忽略界面信号/.test(gate2));
  check('关闭闸门清理 force 定时器', /clearTimeout\(gate\.forceTimer\)/.test(inject));
}

console.log('');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
if (fail) process.exitCode = 1;
