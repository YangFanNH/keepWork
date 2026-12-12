#!/usr/bin/env node
'use strict';
/**
 * 原生启动路径「关闭宿主后第一次启动」回归。
 *
 * 锁定两件事：
 *   1. 空交接检测不能只依赖 stub 的 exit 事件。实测 exit 事件在同步 CIM
 *      查询阻塞事件循环时会迟到，甚至错过整个 60 秒窗口；必须同时观察
 *      真实进程（静默窗口）才能触发重试。
 *   2. 启动进度窗口必须 detached + 有超时兜底，任何异常都不能挡住启动链。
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

console.log(`\n${failed ? '失败' : '通过'}：${passed} 项通过，${failed} 项失败`);
process.exit(failed ? 1 : 0);
