'use strict';

/**
 * Windows 系统托盘进程管理器。
 *
 * keepWork 的托盘图标由原生启动器 `keepWork.exe --tray` 提供（见 tray.go）：
 * daemon 是长生命周期服务，它负责在 Windows 上拉起并巡检托盘进程。
 * 这里只做三件事：
 *   1) 判断托盘进程是否还活着（tray.pid 新鲜 + PID 存活）；
 *   2) 缺了就以 detached 方式拉起 `keepWork.exe --tray`；
 *   3) 不重复启动（托盘自身还有 per-profile 互斥量兜底）。
 *
 * 之所以用 PID 文件 + mtime 新鲜度双重判断：Windows 上 PID 会被复用，单看
 * 「PID 存活」可能被无关进程骗过，导致托盘永远起不来；托盘每轮健康检查都会
 * 重写一次 tray.pid 刷新 mtime，超过 TRAY_PID_FRESH_MS 未刷新即视为陈旧。
 *
 * 非 Windows、缺少 keepWork.exe、或显式设置 KEEPWORK_DISABLE_TRAY=1 时直接跳过。
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const TRAY_PID_FRESH_MS = 45 * 1000;
const TRAY_ENTRY_ARG = '--tray';

function isProcessAlive(pid, kill = process.kill) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM 说明进程存在但当前用户无权探测（例如提权后宿主与普通用户脚本的边界）。
    return !!(error && error.code === 'EPERM');
  }
}

function readFreshTrayPid(pidFile, deps = {}) {
  const fsModule = deps.fsModule || fs;
  const now = Number.isFinite(deps.now) ? deps.now : Date.now();
  try {
    const stat = fsModule.statSync(pidFile);
    const age = now - Number(stat && stat.mtimeMs);
    if (!Number.isFinite(age) || age > TRAY_PID_FRESH_MS) return 0;
    const pid = Number(String(fsModule.readFileSync(pidFile, 'utf8') || '').trim());
    return Number.isSafeInteger(pid) && pid > 0 ? pid : 0;
  } catch (_) {
    return 0;
  }
}

function buildTrayArgs(profileId, appDir, uiPort) {
  const args = [TRAY_ENTRY_ARG, '--profile', String(profileId || 'workbuddy-cn')];
  if (appDir) args.push('--app-dir', String(appDir));
  const port = Number(uiPort);
  if (Number.isInteger(port) && port >= 1024 && port <= 65535) {
    args.push('--ui-port', String(port));
  }
  return args;
}

function createTrayManager(options = {}) {
  const appDir = options.appDir || '';
  const dataDir = options.dataDir || '';
  const profileId = options.profileId || 'workbuddy-cn';
  const platform = options.platform || process.platform;
  const fsModule = options.fsModule || fs;
  const spawnFn = options.spawnFn || spawn;
  const killFn = options.killFn || process.kill;
  const existsSync = options.existsSync || fsModule.existsSync || fs.existsSync;
  const env = options.env || process.env;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const pidFile = dataDir ? path.join(dataDir, 'tray.pid') : '';
  const exe = appDir ? path.join(appDir, 'keepWork.exe') : '';

  function ensure() {
    if (platform !== 'win32') return { ok: false, skipped: 'platform' };
    if (env.KEEPWORK_DISABLE_TRAY === '1') return { ok: false, skipped: 'disabled' };
    if (!appDir || !dataDir || !exe) return { ok: false, skipped: 'unconfigured' };
    if (!existsSync(exe)) return { ok: false, skipped: 'missing-exe' };

    const runningPid = readFreshTrayPid(pidFile, { fsModule, now: Date.now() });
    if (runningPid && isProcessAlive(runningPid, killFn)) {
      return { ok: true, skipped: 'running', pid: runningPid };
    }

    const uiPort = typeof options.uiPort === 'function' ? options.uiPort() : options.uiPort;
    const args = buildTrayArgs(profileId, appDir, uiPort);
    let child = null;
    try {
      child = spawnFn(exe, args, {
        cwd: appDir,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: { ...env, WBSWITCH_PROFILE: profileId, WBSWITCH_APP_DIR: appDir },
      });
      if (child && typeof child.on === 'function') {
        child.on('error', (error) => log('spawn failed: ' + (error && error.message || error)));
      }
      if (child && typeof child.unref === 'function') child.unref();
    } catch (error) {
      log('spawn threw: ' + (error && error.message || error));
      return { ok: false, error: String(error && error.message || error) };
    }
    log('started pid=' + (child && child.pid || '?'));
    return { ok: true, spawned: true, pid: (child && child.pid) || null };
  }

  return { ensure, pidFile, exe };
}

module.exports = {
  createTrayManager,
  buildTrayArgs,
  isProcessAlive,
  readFreshTrayPid,
  TRAY_PID_FRESH_MS,
};
