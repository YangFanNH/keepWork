#!/usr/bin/env node
'use strict';
/**
 * Windows 系统托盘（tray）回归测试。
 *
 * 覆盖：
 *   1. tray-manager：平台/开关/缺失 exe 跳过，PID 文件新鲜度 + 存活判定，
 *      detached 启动参数与环境，spawn 失败容错。
 *   2. 接线检查：daemon 拉起并巡检托盘、/api/console/open 路由与鉴权边界、
 *      原生 main.go --tray 分发、tray.go 关键 Win32 调用、macOS 打包清单。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createTrayManager,
  buildTrayArgs,
  isProcessAlive,
  readFreshTrayPid,
  TRAY_PID_FRESH_MS,
} = require('../scripts/tray-manager.js');

const ROOT = path.resolve(__dirname, '..');
let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`  ✅ ${name}`); }
  else { failed += 1; console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`); }
}

console.log('场景 1：tray-manager 纯函数');
{
  check('buildTrayArgs 带合法端口', JSON.stringify(buildTrayArgs('workbuddy-cn', 'C:\\kw', 47832))
    === JSON.stringify(['--tray', '--profile', 'workbuddy-cn', '--app-dir', 'C:\\kw', '--ui-port', '47832']));
  check('buildTrayArgs 忽略非法端口', JSON.stringify(buildTrayArgs('workbuddy-cn', 'C:\\kw', 12))
    === JSON.stringify(['--tray', '--profile', 'workbuddy-cn', '--app-dir', 'C:\\kw']));

  check('isProcessAlive 处理已退出 PID', isProcessAlive(1234, () => { const e = new Error('gone'); e.code = 'ESRCH'; throw e; }) === false);
  check('isProcessAlive 处理 EPERM（进程存在但无权探测）', isProcessAlive(1234, () => { const e = new Error('denied'); e.code = 'EPERM'; throw e; }) === true);
  check('isProcessAlive 处理非法 PID', isProcessAlive(0, () => {}) === false && isProcessAlive(NaN, () => {}) === false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-tray-'));
  try {
    const pidFile = path.join(tmp, 'tray.pid');
    fs.writeFileSync(pidFile, '4321', 'utf8');
    check('新鲜 PID 文件可读出 PID', readFreshTrayPid(pidFile, { fsModule: fs, now: Date.now() }) === 4321);
    const stale = fs.statSync(pidFile).mtimeMs + TRAY_PID_FRESH_MS + 1000;
    check('超时未刷新的 PID 文件视为陈旧', readFreshTrayPid(pidFile, { fsModule: fs, now: stale }) === 0);
    fs.writeFileSync(pidFile, 'not-a-pid', 'utf8');
    check('非法内容返回 0', readFreshTrayPid(pidFile, { fsModule: fs, now: Date.now() }) === 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log('场景 2：tray-manager.ensure 行为');
{
  const baseOptions = () => {
    const spawnCalls = [];
    const spawnFn = (exe, args, options) => {
      spawnCalls.push({ exe, args, options });
      return { pid: 9999, on() {}, unref() {} };
    };
    return { spawnCalls, spawnFn };
  };

  const noSpawn = baseOptions();
  const nonWin = createTrayManager({
    appDir: 'C:\\kw', dataDir: 'C:\\data', profileId: 'workbuddy-cn', platform: 'darwin',
    existsSync: () => true, spawnFn: noSpawn.spawnFn, fsModule: fs,
  });
  check('非 Windows 直接跳过', nonWin.ensure().skipped === 'platform' && noSpawn.spawnCalls.length === 0);

  const disabled = baseOptions();
  const mgrDisabled = createTrayManager({
    appDir: 'C:\\kw', dataDir: 'C:\\data', platform: 'win32',
    existsSync: () => true, spawnFn: disabled.spawnFn, fsModule: fs, env: { KEEPWORK_DISABLE_TRAY: '1' },
  });
  check('KEEPWORK_DISABLE_TRAY=1 跳过', mgrDisabled.ensure().skipped === 'disabled' && disabled.spawnCalls.length === 0);

  const missing = baseOptions();
  const mgrMissing = createTrayManager({
    appDir: 'C:\\kw', dataDir: 'C:\\data', platform: 'win32',
    existsSync: () => false, spawnFn: missing.spawnFn, fsModule: fs, env: {},
  });
  check('缺少 keepWork.exe 跳过', mgrMissing.ensure().skipped === 'missing-exe' && missing.spawnCalls.length === 0);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-tray-'));
  try {
    const spawnCalls = [];
    const mgr = createTrayManager({
      appDir: 'C:\\kw', dataDir: tmp, profileId: 'workbuddy-cn', platform: 'win32',
      existsSync: () => true,
      killFn: () => {},
      spawnFn: (exe, args, options) => { spawnCalls.push({ exe, args, options }); return { pid: 9999, on() {}, unref() {} }; },
      fsModule: fs, env: {}, uiPort: () => 47832,
    });
    const first = mgr.ensure();
    check('无 PID 文件时启动托盘', first.spawned === true && spawnCalls.length === 1, JSON.stringify(first));
    const call = spawnCalls[0];
    check('启动 detached + 隐藏窗口', call.options.detached === true && call.options.windowsHide === true && call.options.stdio === 'ignore');
    check('启动参数包含 --tray/profile/app-dir/ui-port',
      call.args[0] === '--tray' && call.args.includes('--profile') && call.args.includes('--app-dir') && call.args.includes('--ui-port'),
      call.args.join(' '));
    check('启动环境带 WBSWITCH_PROFILE/APP_DIR',
      call.options.env.WBSWITCH_PROFILE === 'workbuddy-cn' && call.options.env.WBSWITCH_APP_DIR === 'C:\\kw');

    fs.writeFileSync(path.join(tmp, 'tray.pid'), '4321', 'utf8');
    const second = mgr.ensure();
    check('PID 新鲜且存活时不重复启动', second.skipped === 'running' && spawnCalls.length === 1, JSON.stringify(second));

    const mgrDeadPid = createTrayManager({
      appDir: 'C:\\kw', dataDir: tmp, profileId: 'workbuddy-cn', platform: 'win32',
      existsSync: () => true,
      killFn: () => { const e = new Error('gone'); e.code = 'ESRCH'; throw e; },
      spawnFn: (exe, args, options) => { spawnCalls.push({ exe, args, options }); return { pid: 8888, on() {}, unref() {} }; },
      fsModule: fs, env: {}, uiPort: () => 47832,
    });
    const third = mgrDeadPid.ensure();
    check('PID 存活检测失败时重新启动', third.spawned === true && spawnCalls.length === 2, JSON.stringify(third));

    const mgrThrow = createTrayManager({
      appDir: 'C:\\kw', dataDir: tmp, profileId: 'workbuddy-cn', platform: 'win32',
      existsSync: () => true,
      killFn: () => { throw new Error('gone'); },
      spawnFn: () => { throw new Error('spawn boom'); },
      fsModule: fs, env: {},
    });
    const thrown = mgrThrow.ensure();
    check('spawn 抛错时返回失败而不崩溃', thrown.ok === false && /spawn boom/.test(thrown.error || ''), JSON.stringify(thrown));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log('场景 3：源码接线检查');
{
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const daemon = read('scripts/daemon.js');
  const mainGo = read('scripts/windows-native/main.go');
  const trayGo = read('scripts/windows-native/tray.go');
  const inject = read('scripts/inject.js');
  const macList = read('scripts/build-mac-dmg.sh');

  check('daemon 引入 tray-manager 并创建管理者', daemon.includes("require('./tray-manager.js')") && daemon.includes('trayManager.createTrayManager('));
  check('daemon 在 startServer 后拉起托盘并定期巡检', /startServer\(\);\s*\/\/[^\n]*托盘[\s\S]*?trayControl\.ensure\(\)/.test(daemon) && daemon.includes('setInterval(() => trayControl.ensure(), 15000)'));
  check('daemon 提供 /api/console/open 路由', daemon.includes("p === '/api/console/open'"));
  check('打开面板优先宿主面板、回退独立控制台', daemon.includes('automationPanelSetOpen(true)') && daemon.includes('openStandaloneConsole(') && daemon.includes('automationPanelIsOpen()'));
  check('独立控制台已打开时聚焦旧窗口不再重复新开', daemon.includes('consolePresenceState.sockets.size > 0') && daemon.includes('focusStandaloneConsoleWindowNow()') && daemon.includes("method: 'standalone-focus'"));
  check('置前 WorkBuddy 只在最小化时恢复窗口，不缩放已最大化窗口',
    daemon.includes('if (IsIconic(hWnd)) ShowWindowAsync(hWnd, 9)') && !daemon.includes('{ ShowWindowAsync(hWnd, 9); SetForegroundWindow(hWnd); }'));
  check('托盘菜单不再提供「打开数据目录」', !trayGo.includes('打开数据目录') && !trayGo.includes('openDataDir'));
  check('关闭 keepWork 同时关闭独立控制台窗口（按标题 + 浏览器进程校验后 WM_CLOSE）',
    trayGo.includes('closeConsoleWindows()') &&
    trayGo.includes('t.brand + " 控制台"') &&
    trayGo.includes('trayWMClose') &&
    trayGo.includes('EnumWindows'));
  const publicStart = daemon.indexOf('const PUBLIC_API_PATHS');
  const publicEnd = publicStart >= 0 ? daemon.indexOf(']);', publicStart) : -1;
  const publicBlock = publicStart >= 0 && publicEnd > publicStart ? daemon.slice(publicStart, publicEnd) : '';
  check('/api/console/open 不列入公开白名单（需 token）', publicBlock.length > 0 && !publicBlock.includes('/api/console/open'));
  check('main.go helperMain 分发 --tray → runTray', mainGo.includes('hasArgument("--tray")') && mainGo.includes('runTray(appDir, profile)'));
  check('tray.go 使用 Shell_NotifyIconW 与 TaskbarCreated 自愈', trayGo.includes('Shell_NotifyIconW') && trayGo.includes('TaskbarCreated'));
  check('tray.go 菜单动作走本地 API 与 --stop-lifecycle', trayGo.includes('/api/console/open') && trayGo.includes('/api/client/activate') && trayGo.includes('--stop-lifecycle'));
  check('tray.go 请求携带 X-KeepWork-Token', trayGo.includes('X-KeepWork-Token'));
  check('tray.go 单实例互斥量按 profile', trayGo.includes('acquireMutex("tray-" + profile)'));
  check('托盘菜单提供「关闭 keepWork」；--tray-quit 保留为命令行显式退出入口',
    trayGo.includes('trayMsgExternalQuit') &&
    trayGo.includes('requestTrayQuit') &&
    trayGo.includes('"关闭 "+t.brand') &&
    mainGo.includes('if hasArgument("--tray-quit")') &&
    mainGo.includes('return true, requestTrayQuit(appDir, profile)'));
  check('关闭独立控制台窗口只收起界面、不退出 keepWork（后台由托盘常驻）；面板不再放「关闭 keepWork」按钮',
    daemon.includes("pathname === '/console-presence'") &&
    daemon.includes('const consolePresenceState = { sockets: new Set() };') &&
    !daemon.includes('p === \'/api/console/quit\'') &&
    !daemon.includes('requestKeepWorkQuitFromConsole') &&
    !daemon.includes('--tray-quit') &&
    !inject.includes('wbs-standalone-quit-btn') &&
    !inject.includes("api('/api/console/quit'") &&
    inject.includes('/console-presence?token='));
  check('macOS 打包清单包含 tray-manager.js', macList.includes('tray-manager.js'));
  const lockAt = trayGo.indexOf('runtime.LockOSThread()');
  const initAt = trayGo.indexOf('t.initWindow()');
  const loopAt = trayGo.indexOf('t.messageLoop()');
  check('托盘隐藏窗口与消息循环锁在同一 OS 线程（Win32 线程亲和，否则左/右键全部失灵）',
    lockAt >= 0 && trayGo.includes('defer runtime.UnlockOSThread()') && lockAt < initAt && initAt < loopAt,
    `lock=${lockAt} init=${initAt} loop=${loopAt}`);
}

console.log(`\n通过 ${passed} 项，失败 ${failed} 项`);
process.exit(failed ? 1 : 0);
