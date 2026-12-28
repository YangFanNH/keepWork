'use strict';
/**
 * Command Code 本地转发代理（keepWork 内置版，纯 Node 实现，无 Python 依赖）。
 *
 * 背景：WorkBuddy 自定义模型（OpenAI 兼容协议）不支持自定义请求头，无法发送
 * Command Code 自 2026-12-23 起强制要求的 `CommandCode-Session-Id`。
 * 本模块在 127.0.0.1:8787（默认）监听并转发到 https://api.commandcode.ai/provider：
 *   1. 注入 `CommandCode-Session-Id`（按首条 user 消息哈希生成，同会话稳定、跨会话不同）；
 *   2. 设置 `User-Agent: curl/8.10.1`，避免脚本默认 UA 触发 Cloudflare 403 (error code: 1010)；
 *   3. 原样透传 `Authorization` 与请求/响应体，支持 SSE 流式输出；不存储 API Key。
 *
 * 安全约束：
 *   - 只绑定 127.0.0.1，拒绝绝对 URI（防开放代理）；
 *   - 不记录、不回显 Authorization 与请求体内容。
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const DEFAULT_UPSTREAM = 'https://api.commandcode.ai/provider';
const DEFAULT_PORT = 8787;
const SERVICE_TAG = 'keepwork-commandcode-proxy';
const FALLBACK_SESSION_ID = crypto.createHash('sha256').update('workbuddy-default-session').digest('hex').slice(0, 32);
const MAX_BODY_BYTES = 128 * 1024 * 1024; // 128 MB，兼容带图请求
const UPSTREAM_TIMEOUT_MS = 600 * 1000;

const HOP_BY_HOP_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailers', 'trailer', 'transfer-encoding', 'upgrade',
  'content-length', 'accept-encoding',
]);

// 与 Python json.dumps(value, ensure_ascii=False, sort_keys=True) 默认分隔符保持一致的稳定序列化，
// 使同一首条 user 消息在 Python 版与 Node 版代理下生成相同的会话哈希。
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(', ') + ']';
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ': ' + stableStringify(value[k])).join(', ') + '}';
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 按会话首条 user 消息哈希生成稳定的会话 ID（兼容 /chat/completions、/messages 与 /responses）。 */
function extractSessionId(body) {
  try {
    const raw = Buffer.isBuffer(body) ? body.toString('utf8') : String(body || '');
    if (raw) {
      const payload = JSON.parse(raw);
      if (payload && typeof payload === 'object') {
        if (Array.isArray(payload.messages)) {
          const firstUser = payload.messages.find((m) => m && typeof m === 'object' && m.role === 'user');
          if (firstUser) return 'wb-' + sha256Hex(stableStringify(firstUser.content)).slice(0, 32);
        }
        if (typeof payload.input === 'string' || Array.isArray(payload.input)) {
          return 'wb-' + sha256Hex(stableStringify(payload.input)).slice(0, 32);
        }
      }
    }
  } catch (_) { /* 非 JSON 或结构异常时走兜底哈希 */ }
  return 'wb-' + FALLBACK_SESSION_ID;
}

function normalizeUpstream(value) {
  const raw = String(value || '').trim().replace(/\/+$/, '');
  const u = new URL(raw);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('上游地址只支持 http:// 或 https://');
  return raw;
}

function isLocalBaseUrl(url, port) {
  const s = String(url || '').trim().toLowerCase();
  return s.startsWith('http://127.0.0.1:' + port + '/') || s.startsWith('http://localhost:' + port + '/');
}

function createCommandCodeProxy(options = {}) {
  const configFile = options.configFile || '';
  const log = typeof options.log === 'function' ? options.log : () => {};
  const getModelsFile = typeof options.getModelsFile === 'function' ? options.getModelsFile : null;
  let readModels = options.readModelsFile || null;
  if (!readModels && getModelsFile) {
    try { readModels = require('./lib.js').readModelsFile; } catch (_) { readModels = null; }
  }

  let cfg = { enabled: true, port: DEFAULT_PORT, upstream: DEFAULT_UPSTREAM };
  if (configFile && fs.existsSync(configFile)) {
    try {
      const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      if (saved && typeof saved === 'object') {
        cfg.enabled = saved.enabled !== false;
        const p = Number(saved.port);
        if (Number.isInteger(p) && p >= 1 && p <= 65535) cfg.port = p;
        if (saved.upstream) {
          try { cfg.upstream = normalizeUpstream(saved.upstream); } catch (_) {}
        }
      }
    } catch (e) {
      log('[commandcode-proxy] 读取配置失败，使用默认值: ' + e.message);
    }
  }
  if (options.defaults && typeof options.defaults === 'object') {
    if (options.defaults.enabled !== undefined) cfg.enabled = options.defaults.enabled !== false;
    if (options.defaults.port !== undefined) cfg.port = Number(options.defaults.port);
    if (options.defaults.upstream) cfg.upstream = normalizeUpstream(options.defaults.upstream);
  }

  let server = null;
  let running = false;
  let boundPort = null;
  let lastError = '';
  let portConflict = false;
  let startPromise = null;
  const stats = { totalRequests: 0, activeRequests: 0, lastRequestAt: null, lastStatusCode: 0 };

  function saveConfig() {
    if (!configFile) return;
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    const tmp = configFile + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify({ enabled: cfg.enabled, port: cfg.port, upstream: cfg.upstream }, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, configFile);
  }

  function sendJson(res, status, data) {
    if (res.writableEnded || res.destroyed) return;
    const raw = Buffer.from(JSON.stringify(data), 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(raw.length),
      'Connection': 'close',
    });
    res.end(raw);
  }

  function forward(req, res) {
    const startedAt = Date.now();
    let pathname = '/';
    try {
      // 用固定基准解析，避免 `http://evil.com/...` 形式的绝对 URI 劫持上游主机
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      pathname = parsed.pathname + parsed.search;
    } catch (_) {
      return sendJson(res, 400, { error: { message: 'Bad request path', type: 'proxy_error' } });
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': '*', 'Connection': 'close' });
      return res.end();
    }

    let upstreamBase;
    try { upstreamBase = new URL(cfg.upstream); } catch (_) {
      return sendJson(res, 500, { error: { message: 'Invalid upstream URL', type: 'proxy_error' } });
    }
    const upstreamPath = (upstreamBase.pathname || '').replace(/\/+$/, '') + pathname;

    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        aborted = true;
        sendJson(res, 413, { error: { message: 'Request body too large', type: 'proxy_error' } });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => { aborted = true; });
    req.on('end', () => {
      if (aborted || res.writableEnded) return;
      const body = Buffer.concat(chunks);
      const sessionId = req.headers['commandcode-session-id'] || extractSessionId(body);
      const outHeaders = {};
      for (const [k, v] of Object.entries(req.headers)) {
        const lk = k.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lk) || lk === 'user-agent') continue;
        outHeaders[lk] = v;
      }
      outHeaders.host = upstreamBase.host;
      outHeaders['content-length'] = String(body.length);
      outHeaders['accept-encoding'] = 'identity';
      outHeaders['commandcode-session-id'] = String(sessionId);
      outHeaders['user-agent'] = 'curl/8.10.1';

      const clientMod = upstreamBase.protocol === 'https:' ? https : http;
      stats.totalRequests += 1;
      stats.activeRequests += 1;
      stats.lastRequestAt = new Date().toISOString();
      let finishedCounting = false;
      const finishCount = () => {
        if (finishedCounting) return;
        finishedCounting = true;
        stats.activeRequests = Math.max(0, stats.activeRequests - 1);
      };

      const upReq = clientMod.request({
        protocol: upstreamBase.protocol,
        hostname: upstreamBase.hostname,
        port: upstreamBase.port || (upstreamBase.protocol === 'https:' ? 443 : 80),
        method: req.method,
        path: upstreamPath,
        headers: outHeaders,
        timeout: UPSTREAM_TIMEOUT_MS,
      }, (upRes) => {
        stats.lastStatusCode = upRes.statusCode || 0;
        if (res.writableEnded || res.destroyed) { upRes.resume(); return finishCount(); }
        const headers = {};
        for (const [k, v] of Object.entries(upRes.headers)) {
          if (HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue;
          headers[k] = v;
        }
        headers.connection = 'close';
        res.writeHead(upRes.statusCode || 502, headers);
        // 流式原样转发（SSE 分块随上游到达即写出）
        upRes.on('data', (chunk) => {
          if (res.writableEnded || res.destroyed) return;
          const ok = res.write(chunk);
          if (!ok) {
            upRes.pause();
            res.once('drain', () => { if (!res.destroyed) upRes.resume(); });
          }
        });
        upRes.on('end', () => { finishCount(); if (!res.writableEnded) res.end(); });
        upRes.on('error', () => { finishCount(); if (!res.writableEnded) res.destroy(); });
        upRes.resume();
      });

      upReq.on('timeout', () => { upReq.destroy(new Error('upstream timeout')); });
      upReq.on('error', (err) => {
        finishCount();
        lastError = '上游连接失败: ' + (err && err.message || err);
        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          sendJson(res, 502, { error: { message: 'Local proxy upstream error: ' + (err && err.message || err), type: 'proxy_error' } });
        } else if (!res.writableEnded && !res.destroyed) {
          try { res.destroy(); } catch (_) {}
        }
        log('[commandcode-proxy] 上游错误 ' + req.method + ' ' + pathname + ': ' + (err && err.message || err));
      });

      // 客户端主动断开（例如取消生成）时立即终止上游请求，避免继续消耗额度
      res.on('close', () => {
        if (!res.writableEnded) {
          upReq.destroy();
          finishCount();
        }
      });

      upReq.end(body);
      log('[commandcode-proxy] ' + req.method + ' ' + pathname + ' session=' + String(sessionId).slice(0, 10) + '... (' + (Date.now() - startedAt) + 'ms)');
    });
  }

  function createServerInstance() {
    const s = http.createServer((req, res) => {
      let pathname = '';
      try { pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname; } catch (_) {}
      if (req.method === 'GET' && (pathname === '/health' || pathname === '/healthz')) {
        return sendJson(res, 200, { ok: true, service: SERVICE_TAG, upstream: cfg.upstream });
      }
      return forward(req, res);
    });
    // 长 SSE 流不能受 Node 默认 requestTimeout / headersTimeout 限制被中途掐断
    s.requestTimeout = 0;
    s.timeout = 0;
    s.headersTimeout = 65 * 1000;
    return s;
  }

  function probePortHolder(port) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (val) => { if (!settled) { settled = true; resolve(val); } };
      const r = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 1500 }, (resp) => {
        let text = '';
        resp.on('data', (c) => { if (text.length < 65536) text += c; });
        resp.on('end', () => {
          try { finish(JSON.parse(text)); } catch (_) { finish(null); }
        });
        resp.on('error', () => finish(null));
      });
      r.on('timeout', () => { r.destroy(); finish(null); });
      r.on('error', () => finish(null));
    });
  }

  function start() {
    if (running && server) return Promise.resolve(true);
    if (startPromise) return startPromise;
    startPromise = new Promise((resolve) => {
      const s = createServerInstance();
      let settled = false;
      const done = (ok) => { if (!settled) { settled = true; startPromise = null; resolve(ok); } };
      s.once('error', (err) => {
        running = false;
        server = null;
        try { s.close(); } catch (_) {}
        if (err && err.code === 'EADDRINUSE') {
          portConflict = true;
          probePortHolder(cfg.port).then((info) => {
            if (info && info.upstream && info.service !== SERVICE_TAG) {
              lastError = '端口 ' + cfg.port + ' 被旧的 Python 代理占用，请关闭该代理窗口后再开启';
            } else if (info && info.service === SERVICE_TAG) {
              lastError = '端口 ' + cfg.port + ' 已被另一个 keepWork 代理实例占用';
            } else {
              lastError = '端口 ' + cfg.port + ' 已被其他程序占用';
            }
            log('[commandcode-proxy] ' + lastError);
            done(false);
          });
          return;
        }
        portConflict = false;
        lastError = (err && err.message) || String(err);
        log('[commandcode-proxy] 启动失败: ' + lastError);
        done(false);
      });
      s.listen(cfg.port, '127.0.0.1', () => {
        server = s;
        running = true;
        boundPort = s.address() && s.address().port || cfg.port;
        lastError = '';
        portConflict = false;
        s.on('error', (err) => {
          log('[commandcode-proxy] 运行期服务异常: ' + (err && err.message || err));
        });
        log('[commandcode-proxy] 已监听 http://127.0.0.1:' + boundPort + '/v1 -> ' + cfg.upstream);
        done(true);
      });
    });
    return startPromise;
  }

  function stop() {
    const s = server;
    server = null;
    running = false;
    boundPort = null;
    if (!s) return Promise.resolve();
    return new Promise((resolve) => {
      try {
        s.close(() => resolve());
        if (typeof s.closeAllConnections === 'function') s.closeAllConnections();
      } catch (_) { resolve(); }
    });
  }

  function countConfiguredModels(port) {
    if (!getModelsFile || typeof readModels !== 'function') return 0;
    try {
      const file = getModelsFile();
      const parsed = readModels(file);
      const list = (parsed && parsed.models) || [];
      return list.filter((m) => m && isLocalBaseUrl(m.url, port)).length;
    } catch (_) { return 0; }
  }

  function getStatus() {
    const effectivePort = boundPort || cfg.port;
    return {
      enabled: cfg.enabled,
      running,
      port: cfg.port,
      boundPort,
      baseUrl: 'http://127.0.0.1:' + effectivePort + '/v1',
      upstream: cfg.upstream,
      portConflict,
      error: lastError || null,
      totalRequests: stats.totalRequests,
      activeRequests: stats.activeRequests,
      lastRequestAt: stats.lastRequestAt,
      lastStatusCode: stats.lastStatusCode,
      configuredModelsCount: countConfiguredModels(effectivePort),
    };
  }

  async function applyConfig(patch = {}) {
    const next = { enabled: cfg.enabled, port: cfg.port, upstream: cfg.upstream };
    if (patch.enabled !== undefined) next.enabled = !!patch.enabled;
    if (patch.port !== undefined) {
      const p = Number(patch.port);
      if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error('端口必须是 1-65535 的整数');
      next.port = p;
    }
    if (patch.upstream !== undefined && String(patch.upstream).trim()) {
      next.upstream = normalizeUpstream(patch.upstream);
    }
    const portChanged = next.port !== cfg.port || next.upstream !== cfg.upstream;
    cfg = next;
    saveConfig();
    if (!cfg.enabled) {
      await stop();
      lastError = '';
      return getStatus();
    }
    if (portChanged && server) await stop();
    if (!running) {
      await start();
      // 默认端口被旧 Python 代理占用时，若端口配置未变，返回状态供 UI 明确提示（由 UI 触发用户感知）
    }
    return getStatus();
  }

  return { start, stop, applyConfig, getStatus, close: stop, config: () => ({ ...cfg }) };
}

module.exports = {
  DEFAULT_UPSTREAM,
  DEFAULT_PORT,
  SERVICE_TAG,
  createCommandCodeProxy,
  extractSessionId,
  stableStringify,
};
