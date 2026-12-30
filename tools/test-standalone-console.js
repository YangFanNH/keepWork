#!/usr/bin/env node
'use strict';
/**
 * 独立控制台模式（Standalone Console Mode）回归测试。
 *
 * 覆盖：
 *   1. 已安装 WorkBuddy 版本识别（versioned app 路径、activation.record、versions 目录兜底）
 *   2. CDP 封禁版本判定（5.13.2 放行，5.14.0/5.14.2/6.x 拦截，unknown 保守不拦截）
 *   3. shouldUseStandaloneMode 优先级（--standalone / 环境变量 / 自动检测 / codebuddy 不误切）
 *   4. Host / Sec-Fetch-Site / Origin 安全边界与一次性 Nonce 防重放
 *   5. HTML 渲染与安全性（转义、脚本 nonce、旧版掉线横幅向下兼容）
 *   6. daemon.js / win-launcher.js / inject.js / main.go / build-mac-dmg.sh 接线检查
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const standalone = require('../scripts/standalone-console.js');

const ROOT = path.resolve(__dirname, '..');
let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`  ✅ ${name}`); }
  else { failed += 1; console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`); }
}

console.log('场景 1：WorkBuddy 版本读取');
{
  const vApp = standalone.readInstalledWorkBuddyVersion('D:\\Program Files\\WorkBuddy\\versions\\5.14.2\\WorkBuddy-app.exe', {
    existsSync: () => false,
  });
  check('从 versions/<ver>/WorkBuddy-app.exe 直接解析版本', vApp === '5.14.2', vApp);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-standalone-'));
  try {
    const stubExe = path.join(tmp, 'WorkBuddy.exe');
    fs.writeFileSync(stubExe, '');
    fs.writeFileSync(path.join(tmp, 'activation.record'), 'WB-ACTIVATION-1\n11\nhealthy\n5.14.2\n-\n0\n', 'utf8');
    check('安装根 stub 优先读 activation.record', standalone.readInstalledWorkBuddyVersion(stubExe) === '5.14.2');

    // 无 activation.record 时兜底读 versions/（忽略 .stub 目录）
    fs.unlinkSync(path.join(tmp, 'activation.record'));
    fs.mkdirSync(path.join(tmp, 'versions', '.5.15.0.stub'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'versions', '5.13.2'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'versions', '5.14.2'), { recursive: true });
    check('兜底读 versions/ 最大非点目录', standalone.readInstalledWorkBuddyVersion(stubExe) === '5.14.2');
    check('异常/空路径安全返回空串', standalone.readInstalledWorkBuddyVersion('') === '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log('场景 2：CDP 封禁版本判定与模式决策');
{
  check('5.13.2 未封禁', standalone.isHostCdpBlockedVersion('5.13.2') === false);
  check('5.14.0 已封禁', standalone.isHostCdpBlockedVersion('5.14.0') === true);
  check('5.14.2 已封禁', standalone.isHostCdpBlockedVersion('5.14.2') === true);
  check('6.0.0 已封禁', standalone.isHostCdpBlockedVersion('6.0.0') === true);
  check('未知版本保守返回 false', standalone.isHostCdpBlockedVersion('') === false);

  const mockDeps = (version) => ({
    existsSync: () => true,
    readFileSync: () => `WB-ACTIVATION-1\n1\nhealthy\n${version}\n`,
    readdirSync: () => [],
  });
  const wbProfile = { id: 'workbuddy-cn', kind: 'workbuddy' };
  const cbProfile = { id: 'codebuddy-cn', kind: 'codebuddy' };

  const m514 = standalone.shouldUseStandaloneMode({ profile: wbProfile, binaryPath: 'C:\\WB\\WorkBuddy.exe' }, mockDeps('5.14.2'));
  check('WorkBuddy 5.14.2 自动切独立模式', m514.standalone === true && m514.reason === 'host-cdp-blocked' && m514.cdpBlocked === true);

  const m513 = standalone.shouldUseStandaloneMode({ profile: wbProfile, binaryPath: 'C:\\WB\\WorkBuddy.exe' }, mockDeps('5.13.2'));
  check('WorkBuddy 5.13.2 保持原 CDP 模式', m513.standalone === false && m513.reason === 'cdp');

  const mExplicit = standalone.shouldUseStandaloneMode({ profile: wbProfile, binaryPath: 'C:\\WB\\WorkBuddy.exe', argv: ['--standalone'] }, mockDeps('5.13.2'));
  check('--standalone 参数强制开启独立模式', mExplicit.standalone === true && mExplicit.reason === 'explicit');

  const mEnvOn = standalone.shouldUseStandaloneMode({ profile: wbProfile, binaryPath: 'C:\\WB\\WorkBuddy.exe', env: { WBSWITCH_STANDALONE: '1' } }, mockDeps('5.13.2'));
  check('WBSWITCH_STANDALONE=1 强制开启', mEnvOn.standalone === true && mEnvOn.reason === 'explicit');

  const mEnvOff = standalone.shouldUseStandaloneMode({ profile: wbProfile, binaryPath: 'C:\\WB\\WorkBuddy.exe', env: { WBSWITCH_STANDALONE: '0' } }, mockDeps('5.14.2'));
  check('WBSWITCH_STANDALONE=0 强制关闭', mEnvOff.standalone === false && mEnvOff.reason === 'disabled');

  const mCb = standalone.shouldUseStandaloneMode({ profile: cbProfile, binaryPath: 'C:\\CB\\CodeBuddy CN.exe' }, mockDeps('5.14.2'));
  check('CodeBuddy 不受 WorkBuddy 版本规则影响', mCb.standalone === false && mCb.hostVersion === '');
}

console.log('场景 3：安全边界与一次性 Nonce');
{
  check('允许 127.0.0.1:47832', standalone.isAllowedConsoleHostHeader('127.0.0.1:47832', 47832) === true);
  check('允许 localhost:47832', standalone.isAllowedConsoleHostHeader('localhost:47832', 47832) === true);
  check('允许 [::1]:47832', standalone.isAllowedConsoleHostHeader('[::1]:47832', 47832) === true);
  check('拒绝伪造 Host（防 DNS Rebinding）', standalone.isAllowedConsoleHostHeader('evil.example:47832', 47832) === false);
  check('拒绝错误端口 Host', standalone.isAllowedConsoleHostHeader('127.0.0.1:9999', 47832) === false);

  check('正常本机请求通过', standalone.isAllowedConsoleRequest({ headers: { host: '127.0.0.1:47832', 'sec-fetch-site': 'same-origin' } }, 47832) === true);
  check('拒绝 cross-site 请求', standalone.isAllowedConsoleRequest({ headers: { host: '127.0.0.1:47832', 'sec-fetch-site': 'cross-site' } }, 47832) === false);
  check('拒绝外部 Origin', standalone.isAllowedConsoleRequest({ headers: { host: '127.0.0.1:47832', origin: 'https://evil.example' } }, 47832) === false);
  check('拒绝非本机端口 Origin', standalone.isAllowedConsoleRequest({ headers: { host: '127.0.0.1:47832', origin: 'http://127.0.0.1:8080' } }, 47832) === false);
  check('允许同源本机 Origin', standalone.isAllowedConsoleRequest({ headers: { host: '127.0.0.1:47832', origin: 'http://127.0.0.1:47832' } }, 47832) === true);

  const secHeaders = standalone.consoleSecurityHeaders('text/html; charset=utf-8');
  check('安全头包含 no-store / nosniff / DENY 且无 CORS 允许头',
    secHeaders['Cache-Control'] === 'no-store' &&
    secHeaders['X-Content-Type-Options'] === 'nosniff' &&
    secHeaders['X-Frame-Options'] === 'DENY' &&
    secHeaders['Content-Security-Policy'] === "frame-ancestors 'none'" &&
    !('Access-Control-Allow-Origin' in secHeaders));

  const store = standalone.createConsoleNonceStore({ ttlMs: 5000, maxEntries: 3 });
  const n1 = store.issue(1000);
  check('签发 64 位 hex nonce', /^[a-f0-9]{64}$/.test(n1));
  check('首次消费成功', store.consume(n1, 2000) === true);
  check('二次重放被拒绝', store.consume(n1, 2000) === false);
  const nExp = store.issue(1000);
  check('过期 nonce 被拒绝', store.consume(nExp, 7000) === false);
  check('非法格式 nonce 被拒绝', store.consume('bad-nonce', 2000) === false);
}

console.log('场景 4：控制台 HTML 渲染');
{
  const htmlBlocked = standalone.renderStandaloneConsoleHtml({
    brand: 'keepWork',
    version: '2.7.5',
    profileId: 'workbuddy-cn',
    profileName: 'WorkBuddy',
    port: 47832,
    hostVersion: '5.14.2',
    cdpBlocked: true,
    cdpConnected: false,
    needsDebugRelaunch: true,
    scriptNonce: 'a'.repeat(64),
  });
  check('HTML 含 standalone 标记与配置', htmlBlocked.includes('data-wbs-standalone="1"') && htmlBlocked.includes('window.__WBS_STANDALONE__=') && htmlBlocked.includes('"cdpBlocked":true'));
  check('HTML 带 nonce 引用 /console-app.js', htmlBlocked.includes(`/console-app.js?n=${'a'.repeat(64)}`));
  check('5.14.2 封禁态不显示旧版 CDP 恢复按钮', !htmlBlocked.includes('id="wbs-relaunch"'));

  const htmlLegacy = standalone.renderStandaloneConsoleHtml({
    brand: 'keepWork',
    version: '2.7.5',
    port: 47832,
    hostVersion: '5.13.2',
    cdpBlocked: false,
    needsDebugRelaunch: true,
    scriptNonce: 'b'.repeat(64),
  });
  check('5.13.2 掉线态保留一键恢复横幅', htmlLegacy.includes('id="wbs-relaunch"'));

  const browser = standalone.findChromiumAppBrowser('win32', {
    'ProgramFiles(x86)': 'C:\\PF86',
    ProgramFiles: 'C:\\PF',
  }, (p) => p === path.join('C:\\PF86', 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  check('findChromiumAppBrowser 优先识别 Edge', /msedge\.exe$/i.test(browser));
}

console.log('场景 5：源码接线检查');
{
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const daemon = read('scripts/daemon.js');
  const launcher = read('scripts/win-launcher.js');
  const inject = read('scripts/inject.js');
  const goMain = read('scripts/windows-native/main.go');
  const macBuild = read('scripts/build-mac-dmg.sh');

  check('daemon.js 接入 standalone-console 与 /console-app.js',
    daemon.includes("require('./standalone-console.js')") &&
    daemon.includes("reqPath === '/console-app.js'") &&
    daemon.includes('isAllowedConsoleRequest(req, ACTUAL_PORT)') &&
    daemon.includes('consoleNonceStore.consume(nonce)'));
  check('daemon.js 提供 /api/client/launch 与无 CDP 切号先停后切再启',
    daemon.includes("p === '/api/client/launch'") &&
    daemon.includes('function shouldRestartClientForNoCdpSwitch(') &&
    daemon.includes('async function assertSwitchPrechecksForNoCdp('));
  check('win-launcher.js 接入 shouldUseStandaloneMode 与 openStandaloneConsole',
    launcher.includes('shouldUseStandaloneMode(') && launcher.includes('openStandaloneConsole('));
  check('win-launcher.js 独立模式先走 /api/console/open 聚焦已有控制台，避免重复双击开多个窗口',
    launcher.includes('async function openOrFocusStandaloneConsole()') &&
    launcher.includes("httpPost(UI_PORT, '/api/console/open'") &&
    launcher.includes('await openOrFocusStandaloneConsole();') &&
    (launcher.match(/openStandaloneConsole\(\{/g) || []).length === 1);
  check('inject.js 接入 WBS_STANDALONE 且保留 automation-picker 锚点',
    inject.includes('var WBS_STANDALONE = Boolean(WBS_STANDALONE_CFG);') &&
    inject.includes('return { destroy: lifecycle.destroy, alive: lifecycle.alive };') &&
    inject.includes('html[data-wbs-standalone="1"] .wbs-panel'));
  check('main.go 透传 --standalone 与 --browser 参数',
    goMain.includes('hasArgument("--standalone")') && goMain.includes('hasArgument("--browser")'));
  check('build-mac-dmg.sh 清单含 standalone-console.js', macBuild.includes('standalone-console.js'));

  // 签到实时性与「会话」卡片在独立模式下的行为契约（2026-12-30）
  check('daemon.js 提供轻量签到状态 /checkin-status 与立即签到 /checkin-now 接口',
    daemon.includes("p === '/api/accounts/checkin-status'") &&
    daemon.includes("p === '/api/accounts/checkin-now'") &&
    daemon.includes('containsCheckin: stepsContainCheckin(task.steps)'));
  check('inject.js 独立模式轮询签到状态并只局部替换签到角标（不重绘积分格）',
    inject.includes("api('/api/accounts/checkin-status')") &&
    inject.includes('function applyCheckinBadges(accounts)') &&
    inject.includes('checkinLive.fastUntil = Date.now() + 45000;'));
  check('inject.js 签到卡片提供「立即签到」按钮且开启自动签到立即检查一轮',
    inject.includes('id="wbs-checkin-run-now"') &&
    inject.includes("action: enabled ? 'enable' : 'disable'") &&
    inject.includes("triggerCheckinNow({ toast: false, silentBtn: true })"));
  check('daemon.js 提供 /api/client/activate 仅置前主窗口且明确未运行才拉起',
    daemon.includes("p === '/api/client/activate'") &&
    daemon.includes('async function focusWorkBuddyWindowNow()') &&
    daemon.includes('if (clientRunning === false) {'));
  check('daemon.js 置前 WorkBuddy 只在最小化时 SW_RESTORE，不把最大化窗口缩回普通尺寸',
    daemon.includes('if (IsIconic(hWnd)) ShowWindowAsync(hWnd, 9)') &&
    daemon.includes('if (owner != targetPid || !IsWindowVisible(hWnd)) return true;'));
  check('inject.js 独立模式不启动宿主会话 DOM 监控、不补写 auto-continue 指令块',
    inject.includes("if (WBS_STANDALONE) {\n        if (acRunning) { acRunning = false; acStopMonitor(); }") &&
    inject.includes("function acCheckPromptOnOpen() {\n      if (WBS_STANDALONE) return;") &&
    inject.includes("function acWeak(msg) {\n      if (WBS_STANDALONE) return;"));
  check('inject.js 独立模式增强页移除依赖宿主注入的「会话」整卡，只留下可用卡片',
    inject.includes("var acCard = enhancePane.querySelector('#wbs-ac-card');") &&
    inject.includes('if (acCard) acCard.remove();') &&
    inject.includes('if (!WBS_STANDALONE) {\n        // 注入模式专属') &&
    inject.includes('wireAccountCheckinSwitch();') &&
    inject.includes('wireBuddyTravelSwitch();') &&
    inject.includes('wireCommandCodeProxySwitch();'));
  check('独立模式不再提供快捷短语复制/暂存便签入口；注入模式保留快捷短语与宿主增强入口',
    !inject.includes('data-qp-copy-one') &&
    !inject.includes('data-qp-send-wb') &&
    !inject.includes('wbs-stash-notes-card') &&
    !inject.includes('wireStashNotes') &&
    !inject.includes('renderStashNotes') &&
    inject.includes('id="wbs-qp-area"') &&
    inject.includes('id="wbs-sess-phrase"') &&
    inject.includes('id="wbs-sess-usage-summary"') &&
    inject.includes('wireAutoContinuePane();') &&
    inject.includes('wireSessionControls();'));
  check('daemon.js 移除暂存便签接口与持久化字段，快捷短语接口保留',
    !daemon.includes('/api/stash-notes') &&
    !daemon.includes('stashNotes') &&
    !daemon.includes('normalizeStashNotes') &&
    daemon.includes("p === '/api/quick-phrase-add'") &&
    daemon.includes("p === '/api/session-module'"));
  check('关闭独立控制台窗口只收起界面、不退出 keepWork（后台继续由托盘常驻）；面板头部不提供关闭按钮',
    daemon.includes("pathname === '/console-presence'") &&
    daemon.includes('const consolePresenceState = { sockets: new Set() };') &&
    !daemon.includes('p === \'/api/console/quit\'') &&
    !daemon.includes('function requestKeepWorkQuitFromConsole(') &&
    !daemon.includes('function scheduleConsoleCloseQuit(') &&
    !daemon.includes("'--tray-quit'") &&
    !inject.includes('wbs-standalone-quit-btn') &&
    !inject.includes("api('/api/console/quit'") &&
    inject.includes("'/console-presence?token='"));
}

console.log(`\n通过 ${passed} 项，失败 ${failed} 项`);
process.exit(failed ? 1 : 0);
