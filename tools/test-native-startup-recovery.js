#!/usr/bin/env node
'use strict';
/**
 * 原生启动路径「关闭宿主后第一次启动」回归。
 *
 * 锁定三件事：
 *   1. 空交接检测不能只依赖 stub 的 exit 事件。实测 exit 事件在同步 CIM
 *      查询阻塞事件循环时会迟到，甚至错过整个 60 秒窗口；必须同时观察
 *      真实进程（静默窗口）才能触发重试。
 *   2. 启动进度窗口必须 detached + 有超时兜底，任何异常都不能挡住启动链；
 *      并且启动器半路死掉时窗口要自己说出来，不能永远停在最后一帧。
 *   3. 启动器请求停止 lifecycle 时不能连自己一起杀掉：原生 helper 会结束安装
 *      目录里的 keepWork.exe，而那是启动器的父进程；父进程一死，子进程的
 *      stdout 管道断开，Node 以 EPIPE 退出，启动就停在半路。
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'scripts', 'win-launcher.js'), 'utf8');

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log(`  [PASS] ${name}`); }
  else { failed += 1; console.log(`  [FAIL] ${name}${detail ? ` —— ${detail}` : ''}`); }
}

function slice(startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  const end = source.indexOf(endNeedle, start);
  if (start < 0 || end < 0) return '';
  return source.slice(start, end);
}

console.log('原生启动恢复与进度窗口回归');

const cdpWait = slice('async function waitForWorkBuddyCdpNative', 'function nativeLaunchFailed');
const progress = slice('function startStartupProgress()', 'async function reportAndExit');
const progressScript = slice('function startupProgressScript()', 'function startStartupProgress()');
const nativeMain = slice('async function nativeStartupMain()', '// ---------- legacy script entry ----------');
const daemonWait = slice('async function waitForNativeDaemon', 'function stopNativeLifecycle');
const stopNative = slice('function stopNativeLifecycle()', 'async function ensureDaemonNative');
const logFn = slice('function log(...args)', '// ---------- 小工具 ----------');
const goSource = fs.readFileSync(path.join(ROOT, 'scripts', 'windows-native', 'main.go'), 'utf8');

check('静默判定来自真实进程快照（nativeWorkBuddyRunning）',
  /nativeWorkBuddyRunning\(\)/.test(cdpWait) && /silentSince/.test(cdpWait));
check('静默窗口有常量门槛而非写死在分支里',
  /EMPTY_HANDOFF_SILENT_MS\s*=/.test(source) && /EMPTY_HANDOFF_SILENT_MS/.test(cdpWait));
check('空交接信号由 exit 事件与静默窗口共同组成',
  /exitEvent\s*\|\|\s*silentHandoff/.test(cdpWait));
check('空交接与宿主接管两条分支都复用同一信号',
  (cdpWait.match(/handoffSignal/g) || []).length >= 3);
check('空交接重试会先清理残留进程再拉起',
  /stopNativeWorkBuddy\(\)/.test(cdpWait) && /waitForVerifiedWorkBuddyExit/.test(cdpWait));
check('每轮只做一次进程快照（避免事件循环被多次 spawnSync 阻塞）',
  /let running = false/.test(cdpWait) && (cdpWait.match(/running = nativeWorkBuddyRunning\(\)/g) || []).length === 1);

check('进度窗口脚本内联为 EncodedCommand（不新增分发文件）',
  /-EncodedCommand/.test(source) && /startupProgressScript\(\)/.test(progressScript));
check('进度窗口 detached 启动且不阻塞启动链',
  /detached: true/.test(progress));
check('进度窗口有超时兜底',
  /STARTUP_PROGRESS_TIMEOUT_SEC\s*=/.test(source) && /AddSeconds\(/.test(progressScript));
check('进度窗口超过 2 秒才显示，避免秒开闪窗',
  /elapsed -ge 2000/.test(progressScript));
check('进度窗口失败时静默降级',
  /启动进度窗口不可用/.test(progress));
check('原生启动各阶段写入进度',
  (nativeMain.match(/writeStartupProgress\(/g) || []).length >= 5);
check('成功与失败都关闭进度窗口',
  /finishStartupProgress\(/.test(nativeMain) || /finishStartupProgress\(/.test(source));
check('finally 清理进度定时器（不泄漏 interval）',
  (nativeMain.match(/clearInterval\(/g) || []).length >= 2);

// ---- 启动器不能杀掉自己的父进程 ----
check('启动器请求停止 lifecycle 时带上 --caller-pid',
  /'--stop-lifecycle'/.test(stopNative) && /'--caller-pid', String\(process\.pid\)/.test(stopNative));
check('原生 helper 按调用者祖先链排除，不误杀自己',
  /func callerAncestors\(/.test(goSource) && /spared\[record\.PID\]/.test(goSource));
check('无 --caller-pid 时保持安装程序的原行为',
  /stopLifecycle\(profile, targetApp, elevated, callerPIDArgument\(\)\)/.test(goSource) &&
  /if pid <= 0 \{[\s\S]{0,60}?return chain/.test(goSource));
check('标准流挂空 error 监听器（父进程管道断开不致命）',
  /for \(const stream of \[process\.stdout, process\.stderr\]\)/.test(source) && /stream\.on\('error'/.test(source));
check('日志先落盘再写 stdout（管道断了也不丢关键事件）',
  logFn.indexOf("appendFileSync(path.join(DATA_DIR, 'launcher.log')") < logFn.indexOf('process.stdout.write'));
check('按字段说明 daemon 不匹配原因，而不是只写「不匹配」',
  /function daemonStatusDifferences\(/.test(source) && /daemonStatusDiffText\(status\)/.test(source));
check('等待后台服务期间定期写日志（不再静默 60 秒）',
  /等待后台服务就绪/.test(daemonWait) && /nextLogAt/.test(daemonWait));
check('重启后台服务时进度窗口说明原因',
  /后台服务版本已更新，正在重启/.test(source) && /setDaemonStartupLabel\(/.test(source));
check('进度 ticker 复用可改写文案（不会被 1.5s 覆盖回泛泛一句）',
  (nativeMain.match(/daemonStartupLabel/g) || []).length >= 2);

// ---- 进度窗口：writer 死了要说话 ----
check('进度窗口检测写状态进程是否还活着',
  /Get-Process -Id \(\[int\]\$state\.pid\)/.test(progressScript) && /\$alive=\$false/.test(progressScript));
check('writer 已退出时给出明确提示并自关',
  /启动进程已退出/.test(progressScript) && /Marquee/.test(progressScript));
check('状态文件长时间不更新时显示已等待秒数',
  /\$stale -ge 5/.test(progressScript) && /\$seconds=\[int\]\(\$elapsed \/ 1000\)/.test(progressScript));
check('进度窗口宽度容纳较长的阶段文案',
  /\$form\.Width=460/.test(progressScript));

// ---- 跨目录切换：确认后自动停旧后台，不再直接报错 ----
const switchConfirm = slice('function confirmSwitchDaemonDirectory', 'async function ensureDaemonNative');
const ensureDaemonNative = slice('async function ensureDaemonNative', 'const startWatchdog');
check('跨目录切换前弹原生确认框',
  /confirmSwitchDaemonDirectory\(previousAppDir\)/.test(ensureDaemonNative) &&
  /--confirm-dir-switch/.test(switchConfirm));
check('用户取消跨目录切换时安静退出（cancelled -> exit 0）',
  /cancelError\.cancelled = true/.test(ensureDaemonNative) &&
  /error\.cancelled === true/.test(source) &&
  /finishStartupProgress\('已取消启动'\)/.test(source));
check('确认后按旧目录停止 lifecycle 并等待 daemon 消失',
  /stopNativeLifecycleFrom\(previousAppDir\)/.test(ensureDaemonNative) &&
  /'--app-dir', targetAppDir/.test(stopNative) &&
  /'--caller-pid', String\(process\.pid\)/.test(stopNative));
check('首次提权兼容运行弹原生风险确认框并自动写许可',
  /func promptElevatedSessionConsent\(/.test(goSource) &&
  /promptElevatedSessionConsent\(profile, appDir\)/.test(goSource) &&
  /saveElevatedConsent\(profile, appDir\)/.test(goSource));
check('提权许可支持多目录并兼容旧版单条记录',
  /elevatedConsentStore/.test(goSource) && /func mergeElevatedConsent\(/.test(goSource) &&
  /case 1:/.test(goSource) && /case 2:/.test(goSource));
check('跨目录确认框与提权确认框默认按钮都是「否」',
  /mbYesNo\|mbIconQuestion\|mbDefButton2/.test(goSource));

console.log(`\n${failed ? '失败' : '通过'}：${passed} 项通过，${failed} 项失败`);
process.exit(failed ? 1 : 0);
