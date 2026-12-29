'use strict';

// 独立控制台模式（Standalone Console Mode）核心模块。
//
// 背景：WorkBuddy 5.14+ 官方在正式版主进程里新增了 stripBlockedDebugLaunchArgs()，
// 主动移除 --remote-debugging-port 等 CDP 调试开关，并开启了完整性熔丝。
// 在不改动官方安装包、不绕过官方限制的前提下，keepWork 改用本机回环 daemon 提供的
// 独立控制台页面（优先以 Edge/Chrome --app 窗口打开，也可用浏览器直接访问）。
//
// 本模块仅依赖 Node.js 标准库与 ./host-compat.js，供 daemon.js、win-launcher.js
// 与回归测试共同复用。

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { parseHostVersion } = require('./host-compat.js');

const VERSION_LINE_RE = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
const NONCE_HEX_RE = /^[a-f0-9]{64}$/i;
const CONSOLE_URL_RE = /^http:\/\/127\.0\.0\.1:\d+(?:\/|$)/;

/**
 * 比较两个语义版本（仅比较前 3 段），降序返回正/负/0。
 */
function compareParsedVersions(a, b) {
  if (a.major !== b.major) return b.major - a.major;
  if (a.minor !== b.minor) return b.minor - a.minor;
  return b.patch - a.patch;
}

/**
 * 读取已安装的 WorkBuddy 版本号。
 *
 * 识别顺序：
 *   1. 若可执行文件位于 ...\versions\<ver>\WorkBuddy-app.exe（或 WorkBuddyAI-app.exe），
 *      直接从父目录名读取。
 *   2. 若位于安装根目录（stub WorkBuddy.exe / WorkBuddyAI.exe）：
 *      a) 优先读取同目录 activation.record（按行扫描首个语义版本行）；
 *      b) 兜底扫描同目录 versions/ 下非点开头的子目录，取最大语义版本。
 *
 * 读不到或出现异常时安全返回空串，绝不抛错阻断启动。
 */
function readInstalledWorkBuddyVersion(binaryPath, deps = {}) {
  const existsSync = deps.existsSync || fs.existsSync;
  const readFileSync = deps.readFileSync || fs.readFileSync;
  const readdirSync = deps.readdirSync || fs.readdirSync;
  if (!binaryPath || typeof binaryPath !== 'string') return '';
  try {
    const normalized = path.normalize(binaryPath.trim());
    if (!normalized) return '';
    const dir = path.dirname(normalized);
    const dirBase = path.basename(dir);
    const parentBase = path.basename(path.dirname(dir)).toLowerCase();

    // 路径本身在 versions/<ver>/ 下（如 versions/5.14.2/WorkBuddy-app.exe）
    if (parentBase === 'versions' && VERSION_LINE_RE.test(dirBase)) {
      return dirBase;
    }

    // 安装根 stub：优先读取 activation.record
    const activationPath = path.join(dir, 'activation.record');
    if (existsSync(activationPath)) {
      try {
        const text = String(readFileSync(activationPath, 'utf8') || '');
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i].trim();
          if (VERSION_LINE_RE.test(line)) return line;
        }
      } catch (_) {}
    }

    // 兜底扫描 versions/ 下非点开头的版本目录
    const versionsDir = path.join(dir, 'versions');
    if (existsSync(versionsDir)) {
      const entries = readdirSync(versionsDir, { withFileTypes: true });
      const candidates = [];
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i];
        if (!entry || !entry.isDirectory()) continue;
        const name = String(entry.name || '');
        if (!name || name.startsWith('.') || !VERSION_LINE_RE.test(name)) continue;
        const parsed = parseHostVersion(name);
        if (parsed) candidates.push({ raw: name, parsed });
      }
      if (candidates.length) {
        candidates.sort((a, b) => compareParsedVersions(a.parsed, b.parsed));
        return candidates[0].raw;
      }
    }
  } catch (_) {}
  return '';
}

/**
 * 判断宿主版本是否已禁用命令行 CDP 调试参数（WorkBuddy 5.14+ 起封禁）。
 * 无法解析版本号时保守返回 false，避免误切换旧版本或未知宿主。
 */
function isHostCdpBlockedVersion(versionText) {
  const parsed = parseHostVersion(versionText);
  if (!parsed) return false;
  return parsed.major > 5 || (parsed.major === 5 && parsed.minor >= 14);
}

/**
 * 综合判断本次启动是否应走独立控制台模式。
 *
 * 优先级：
 *   1. argv 含 --standalone 或 env.WBSWITCH_STANDALONE === '1' → 强制开启（explicit）
 *   2. env.WBSWITCH_STANDALONE === '0' → 强制关闭（disabled）
 *   3. profile.kind === 'workbuddy' 且宿主版本为 5.14+ → 自动开启（host-cdp-blocked）
 *   4. 其他情况 → 保持原 CDP 注入模式（cdp）
 */
function shouldUseStandaloneMode({ profile, binaryPath, argv = [], env = {} } = {}, deps = {}) {
  const isWorkBuddy = Boolean(profile && profile.kind === 'workbuddy');
  const hostVersion = (isWorkBuddy && binaryPath)
    ? readInstalledWorkBuddyVersion(binaryPath, deps)
    : '';
  const cdpBlocked = isHostCdpBlockedVersion(hostVersion);
  const args = Array.isArray(argv) ? argv : [];
  const flagValue = env && typeof env.WBSWITCH_STANDALONE === 'string'
    ? env.WBSWITCH_STANDALONE.trim()
    : '';

  if (args.includes('--standalone') || flagValue === '1') {
    return { standalone: true, reason: 'explicit', hostVersion, cdpBlocked };
  }
  if (flagValue === '0') {
    return { standalone: false, reason: 'disabled', hostVersion, cdpBlocked };
  }
  if (isWorkBuddy && cdpBlocked) {
    return { standalone: true, reason: 'host-cdp-blocked', hostVersion, cdpBlocked: true };
  }
  return { standalone: false, reason: 'cdp', hostVersion, cdpBlocked: false };
}

/**
 * 校验 Host 请求头是否严格指向本机回环地址与实际端口，防止 DNS Rebinding。
 */
function isAllowedConsoleHostHeader(hostHeader, actualPort) {
  const port = String(actualPort || '').trim();
  if (!/^\d+$/.test(port)) return false;
  const host = String(hostHeader || '').trim().toLowerCase();
  if (!host) return false;
  return (
    host === `127.0.0.1:${port}` ||
    host === `localhost:${port}` ||
    host === `[::1]:${port}`
  );
}

/**
 * 校验独立控制台页面及脚本请求是否来自受信任的本机回环同源环境。
 */
function isAllowedConsoleRequest(req, actualPort) {
  if (!req || !req.headers) return false;
  if (!isAllowedConsoleHostHeader(req.headers.host, actualPort)) return false;

  const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') return false;

  const origin = String(req.headers.origin || '').trim();
  if (origin) {
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== 'http:') return false;
      const hostname = String(parsed.hostname || '').toLowerCase();
      const loopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
      if (!loopback) return false;
      const originPort = parsed.port || '80';
      if (originPort !== String(actualPort)) return false;
    } catch (_) {
      return false;
    }
  }
  return true;
}

/**
 * 独立控制台响应安全头：禁缓存、禁嗅探、禁嵌 iframe、同源策略，不带 CORS 允许头。
 */
function consoleSecurityHeaders(contentType) {
  return {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "frame-ancestors 'none'",
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
}

/**
 * 创建一次性控制台脚本 Nonce 存储：限制总量、自动过期、消费即作废，防止跨页重放。
 */
function createConsoleNonceStore({ ttlMs = 30000, maxEntries = 32 } = {}) {
  const entries = new Map();
  const safeTtl = Math.max(1000, Number(ttlMs) || 30000);
  const safeMax = Math.max(1, Number(maxEntries) || 32);

  function prune(now) {
    for (const [nonce, expiresAt] of entries) {
      if (expiresAt <= now) entries.delete(nonce);
    }
    while (entries.size >= safeMax) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  }

  return {
    issue(now = Date.now()) {
      prune(now);
      const nonce = crypto.randomBytes(32).toString('hex');
      entries.set(nonce, now + safeTtl);
      return nonce;
    },
    consume(nonce, now = Date.now()) {
      const key = String(nonce || '').trim().toLowerCase();
      if (!NONCE_HEX_RE.test(key)) return false;
      const expiresAt = entries.get(key);
      if (expiresAt === undefined) return false;
      entries.delete(key);
      return expiresAt > now;
    },
    size() {
      return entries.size;
    },
  };
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeInlineJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * 渲染独立控制台自包含 HTML 页面。
 * 脚本逻辑直接复用 daemon 的 buildInjectScript()（通过一次性 nonce 拉取 /console-app.js），
 * 不维护第二套平行前端代码。
 */
function renderStandaloneConsoleHtml(options = {}) {
  const brand = String(options.brand || 'keepWork');
  const version = String(options.version || '');
  const profileId = String(options.profileId || 'workbuddy-cn');
  const profileName = String(options.profileName || 'WorkBuddy');
  const port = Number(options.port) || 47832;
  const hostVersion = String(options.hostVersion || '');
  const cdpBlocked = Boolean(options.cdpBlocked);
  const cdpConnected = Boolean(options.cdpConnected);
  const needsDebugRelaunch = Boolean(options.needsDebugRelaunch);
  const targetMismatch = Boolean(options.targetMismatch);
  const logoDataUrl = String(options.logoDataUrl || '');
  const scriptNonce = String(options.scriptNonce || '');

  const config = {
    enabled: true,
    hostVersion,
    cdpBlocked,
    cdpConnected,
    profileId,
    profileName,
    port,
    consoleUrl: `http://127.0.0.1:${port}/`,
  };

  // 仅旧版（非官方封禁 CDP）掉线时显示一键恢复横幅，向下兼容 5.13.x。
  const legacyWarnBanner = (!cdpBlocked && targetMismatch)
    ? '<div class="wbs-console-banner">调试端口可达，但未找到与当前配置匹配的客户端页面。请检查所选客户端路径与 profile 配置。</div>'
    : (!cdpBlocked && needsDebugRelaunch)
    ? '<div class="wbs-console-banner">' +
      '<strong>⚠ 检测到客户端需要恢复</strong>' +
      '<span>WorkBuddy 正在运行，但未以调试模式启动（通常是官方自动更新后自行重启导致）。点击按钮将以调试模式重启客户端，恢复右下角机器人按钮。</span>' +
      '<button id="wbs-relaunch" type="button">重新启动客户端并恢复</button>' +
      '<em id="wbs-relaunch-msg"></em>' +
      '</div>' +
      '<script>(function(){var b=document.getElementById("wbs-relaunch"),m=document.getElementById("wbs-relaunch-msg");' +
      'if(!b)return;b.onclick=function(){b.disabled=true;m.textContent="正在重启客户端…";' +
      'fetch("/api/client/relaunch",{method:"POST"}).then(function(r){return r.json();}).then(function(j){' +
      'm.textContent=j.ok?"已发送重启指令，请等待客户端重新出现":"恢复失败："+(j.error||"未知错误");b.disabled=false;}).catch(function(e){' +
      'm.textContent="请求失败："+e.message;b.disabled=false;});};})();</script>'
    : '';

  const faviconLink = logoDataUrl
    ? `<link rel="icon" type="image/svg+xml" href="${escapeHtml(logoDataUrl)}">`
    : '';
  const loadingLogo = logoDataUrl
    ? `<img src="${escapeHtml(logoDataUrl)}" width="40" height="40" alt="">`
    : '';
  const titleText = escapeHtml(`${brand} 控制台`);
  const loadingVersion = version ? `v${escapeHtml(version)}` : '';

  return [
    '<!doctype html>',
    '<html lang="zh-CN" data-wbs-standalone="1">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${titleText}</title>`,
    faviconLink,
    '<script>(function(){try{var saved=localStorage.getItem("keepwork.console.theme");var dark=saved==="dark"||(saved!=="light"&&window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches);document.documentElement.setAttribute("data-theme",dark?"dark":"light");}catch(_){}})();</script>',
    '<style>',
    ':root{color-scheme:light;--wb-bg-primary:#f4f5f7;--wb-bg-secondary:#ffffff;--wb-bg-tertiary:#eff1f5;--wb-bg-popover:#ffffff;--wb-bg-input:#ffffff;--wb-bg-hover:#f2f4f7;--wb-bg-active:#e6e9ef;--wb-border-subtle:#e8ebf0;--wb-border-default:#dcdfe6;--wb-border-hover:#c5cbd6;--wb-border-strong:#b8bfcc;--wb-color-text-primary:#1f2329;--wb-color-text-secondary:#5b6270;--wb-color-text-tertiary:#8a92a0;--wb-icon-secondary:#5b6270;--wb-icon-tertiary:#8a92a0;--wb-button-primary-bg:#1f2329;--wb-button-primary-fg:#ffffff;--wb-button-primary-bg-hover:#343a44;--wb-button-primary-bg-disabled:#e8ebf0;--wb-button-primary-fg-disabled:#9aa1ad;--wb-accent-blue:#2563eb}',
    'html[data-theme="dark"]{color-scheme:dark;--wb-bg-primary:#0f1115;--wb-bg-secondary:#171a21;--wb-bg-tertiary:#21252f;--wb-bg-popover:#171a21;--wb-bg-input:#1c2029;--wb-bg-hover:rgba(255,255,255,.07);--wb-bg-active:rgba(255,255,255,.11);--wb-border-subtle:#262b36;--wb-border-default:#303644;--wb-border-hover:#434b5e;--wb-border-strong:#4d566b;--wb-color-text-primary:#eceef2;--wb-color-text-secondary:rgba(236,238,242,.74);--wb-color-text-tertiary:rgba(236,238,242,.52);--wb-icon-secondary:rgba(236,238,242,.74);--wb-icon-tertiary:rgba(236,238,242,.52);--wb-button-primary-bg:#eceef2;--wb-button-primary-fg:#111318;--wb-button-primary-bg-hover:#ffffff;--wb-button-primary-bg-disabled:rgba(236,238,242,.18);--wb-button-primary-fg-disabled:rgba(236,238,242,.42);--wb-accent-blue:#60a5fa}',
    'html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:var(--wb-bg-primary);color:var(--wb-color-text-primary);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased}',
    '.wbs-console-loading{position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;color:var(--wb-color-text-secondary);font-size:13px;z-index:10}',
    '.wbs-console-loading img{border-radius:10px;box-shadow:0 6px 18px rgba(18,38,86,.18)}',
    '.wbs-console-loading strong{color:var(--wb-color-text-primary);font-size:16px;font-weight:700}',
    '.wbs-console-loading small{color:var(--wb-color-text-tertiary);font-size:11px}',
    '.wbs-console-banner{position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;max-width:min(680px,calc(100vw - 24px));display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;padding:10px 14px;border:1px solid #d99326;border-radius:10px;background:#2a1c0e;color:#f5d5a3;font-size:12px;line-height:1.5;box-shadow:0 10px 28px rgba(0,0,0,.28)}',
    '.wbs-console-banner strong{color:#ffca70}',
    '.wbs-console-banner button{padding:5px 12px;border:0;border-radius:7px;background:#1f8a4c;color:#fff;font-size:12px;cursor:pointer}',
    '.wbs-console-banner em{font-style:normal;color:#cfc4b2}',
    '</style>',
    `<script>window.__WBS_STANDALONE__=${safeInlineJson(config)};</script>`,
    '</head>',
    '<body>',
    legacyWarnBanner,
    `<div id="wbs-standalone-loading" class="wbs-console-loading">${loadingLogo}<strong>${escapeHtml(brand)} 控制台</strong><span>正在连接本机守护进程…</span>${loadingVersion ? `<small>${loadingVersion}</small>` : ''}</div>`,
    `<script src="/console-app.js?n=${encodeURIComponent(scriptNonce)}" defer></script>`,
    '</body>',
    '</html>',
  ].join('\n');
}

/**
 * 查找可用于 --app 独立桌面应用窗口模式的 Chromium 内核浏览器（Windows 优先 Edge、次选 Chrome）。
 */
function findChromiumAppBrowser(platform = process.platform, env = process.env, existsSync = fs.existsSync) {
  if (platform !== 'win32') return '';
  const pfX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const localAppData = env.LOCALAPPDATA || '';
  const candidates = [
    path.join(pfX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pfX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    localAppData ? path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
  ].filter(Boolean);
  for (let i = 0; i < candidates.length; i += 1) {
    try {
      if (existsSync(candidates[i])) return candidates[i];
    } catch (_) {}
  }
  return '';
}

/**
 * 打开本机独立控制台窗口：
 *   - Windows 默认优先以 Edge/Chrome `--app=` 独立桌面窗口打开，并隔离 user-data-dir 避免影响日常浏览器；
 *   - 若指定 preferBrowser 或未找到 Chromium 浏览器，则回退系统默认浏览器。
 */
function openStandaloneConsole({ url, dataDir, platform = process.platform, preferBrowser = false, log = () => {} } = {}) {
  const targetUrl = String(url || '').trim();
  if (!CONSOLE_URL_RE.test(targetUrl)) {
    throw new Error('独立控制台地址无效：仅允许 http://127.0.0.1:<port>/');
  }
  if (platform === 'win32' && !preferBrowser) {
    const browser = findChromiumAppBrowser(platform);
    if (browser) {
      const profileDir = path.join(dataDir || process.cwd(), 'console-browser');
      try { fs.mkdirSync(profileDir, { recursive: true }); } catch (_) {}
      const args = [
        '--app=' + targetUrl,
        '--window-size=1020,780',
        '--user-data-dir=' + profileDir,
      ];
      try {
        const child = spawn(browser, args, {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        });
        child.once('error', (error) => {
          try { log('独立窗口启动失败: ' + (error && error.message || error)); } catch (_) {}
        });
        child.unref();
        return { ok: true, method: 'chromium-app', browser };
      } catch (error) {
        try { log('尝试以应用窗口打开失败，回退默认浏览器: ' + (error && error.message || error)); } catch (_) {}
      }
    }
  }

  let command = '';
  let args = [];
  if (platform === 'win32') {
    command = 'rundll32';
    args = ['url.dll,FileProtocolHandler', targetUrl];
  } else if (platform === 'darwin') {
    command = 'open';
    args = [targetUrl];
  } else {
    command = 'xdg-open';
    args = [targetUrl];
  }
  const child = spawn(command, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: platform !== 'win32' ? undefined : true,
  });
  child.once('error', (error) => {
    try { log('打开系统默认浏览器失败: ' + (error && error.message || error)); } catch (_) {}
  });
  child.unref();
  return { ok: true, method: 'system-browser', browser: command };
}

module.exports = {
  readInstalledWorkBuddyVersion,
  isHostCdpBlockedVersion,
  shouldUseStandaloneMode,
  isAllowedConsoleHostHeader,
  isAllowedConsoleRequest,
  consoleSecurityHeaders,
  createConsoleNonceStore,
  renderStandaloneConsoleHtml,
  findChromiumAppBrowser,
  openStandaloneConsole,
};
