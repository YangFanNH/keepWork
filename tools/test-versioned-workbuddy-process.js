#!/usr/bin/env node
'use strict';
/**
 * WorkBuddy 5.13+ 版本化进程边界回归。
 *
 * 5.13 起安装根的 WorkBuddy.exe 只是 stub，真正的 Electron 主程序在
 * versions/<版本>/WorkBuddy-app.exe。旧的“同目录同名 exe”过滤会把正在运行的
 * 宿主当成“没启动”，于是 keepWork 既不会结束旧实例，又会被单实例锁吞掉启动
 * 请求，最终等满 60 秒 CDP 超时。
 *
 * 这里锁定三件事：
 *   1. 同一安装下的 <名字>-app.exe 必须被认作主程序；
 *   2. 另一个安装目录的 app 进程必须被拒绝（防误杀）；
 *   3. selectRunningProfileBinary 要把 app 映射回 stub，调用方仍用 stub 启动。
 */

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const boundary = require(path.join(ROOT, 'scripts', 'windows-process-boundary.js'));

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log(`  [PASS] ${name}`); }
  else { failed += 1; console.log(`  [FAIL] ${name}${detail ? ` —— ${detail}` : ''}`); }
}

const win = path.win32;
const INSTALL = 'D:\\Program Files\\WorkBuddy';
const STUB = `${INSTALL}\\WorkBuddy.exe`;
const APP = `${INSTALL}\\versions\\5.13.0\\WorkBuddy-app.exe`;
const OTHER_APP = 'E:\\Portable\\WorkBuddy\\versions\\5.13.0\\WorkBuddy-app.exe';
const realpath = (value) => value;

function processRow(pid, name, executable) {
  return { ProcessId: pid, Name: name, ExecutablePath: executable };
}

console.log('WorkBuddy 版本化进程边界回归');

try {
  check('允许名包含 WorkBuddy-app.exe',
    boundary.ALLOWED_WORKBUDDY_PROCESS_NAMES.has('workbuddy-app.exe'));

  const stubRow = processRow(101, 'WorkBuddy.exe', STUB);
  const appRow = processRow(102, 'WorkBuddy-app.exe', APP);
  const otherRow = processRow(103, 'WorkBuddy-app.exe', OTHER_APP);

  const legacy = boundary.filterVerifiedWindowsProcesses(STUB, [stubRow, appRow], realpath);
  check('旧调用只认 stub（保持向后兼容）',
    legacy.length === 1 && legacy[0].ProcessId === 101);

  const verified = boundary.filterVerifiedWindowsProcesses(STUB, [stubRow, appRow], realpath, null, { allowVersionedApp: true });
  check('启用版本化识别后同时接受 stub 与 app',
    verified.length === 2 && verified.some((row) => row.ProcessId === 101) && verified.some((row) => row.ProcessId === 102));

  const rejected = boundary.filterVerifiedWindowsProcesses(STUB, [otherRow], realpath, null, { allowVersionedApp: true });
  check('拒绝另一个安装目录的 app 进程', rejected.length === 0);

  const wrongName = boundary.filterVerifiedWindowsProcesses(
    STUB,
    [processRow(104, 'WorkBuddyAI-app.exe', `${INSTALL}\\versions\\5.13.0\\WorkBuddyAI-app.exe`)],
    realpath,
    null,
    { allowVersionedApp: true }
  );
  check('拒绝同目录但名字对不上的 app', wrongName.length === 0);

  const deepPath = boundary.filterVerifiedWindowsProcesses(
    STUB,
    [processRow(105, 'WorkBuddy-app.exe', `${INSTALL}\\versions\\5.13.0\\nested\\WorkBuddy-app.exe`)],
    realpath,
    null,
    { allowVersionedApp: true }
  );
  check('拒绝 versions 下非固定层级的路径', deepPath.length === 0);

  check('workBuddyInstallRoot 识别 stub', boundary.workBuddyInstallRoot(STUB, STUB) === INSTALL);
  check('workBuddyInstallRoot 识别 app', boundary.workBuddyInstallRoot(STUB, APP) === INSTALL);
  check('workBuddyInstallRoot 拒绝其他安装', boundary.workBuddyInstallRoot(STUB, OTHER_APP) === '');

  const mapped = boundary.selectRunningProfileBinary(
    ['workbuddy.exe'], [stubRow, appRow], realpath, { allowVersionedApp: true }
  );
  check('运行中 app 映射回安装 stub',
    mapped && win.normalize(mapped).toLowerCase() === win.normalize(STUB).toLowerCase(), mapped || '(null)');

  const mappedOther = boundary.selectRunningProfileBinary(
    ['workbuddy.exe'], [otherRow], realpath, { allowVersionedApp: true }
  );
  check('其他安装的 app 映射回其自身 stub',
    mappedOther && win.normalize(mappedOther).toLowerCase() === win.normalize('E:\\Portable\\WorkBuddy\\WorkBuddy.exe').toLowerCase(),
    mappedOther || '(null)');

  check('版本化 stub 反查路径正确',
    boundary.versionedWorkBuddyStubPath(APP).toLowerCase() === STUB.toLowerCase());
  check('非版本化路径反查为空',
    boundary.versionedWorkBuddyStubPath(STUB) === '');
} catch (error) {
  failed += 1;
  console.log(`  [FAIL] 未捕获异常：${error && error.stack || error}`);
}

console.log(`\n${failed ? '失败' : '通过'}：${passed} 项通过，${failed} 项失败`);
process.exit(failed ? 1 : 0);
