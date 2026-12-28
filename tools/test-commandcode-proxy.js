'use strict';
// Command Code 内置本地代理回归：
//   1. 会话 ID 生成规则（首条 user 消息稳定、跨会话不同、/responses input、兜底、透传入站头）
//   2. 真实 HTTP 转发集成（Authorization 透传、UA 改写、Cloudflare 规避、SSE 流式、非流式、防绝对 URI 劫持、/health）
//   3. 管理器开关与配置持久化（默认启用、applyConfig 开关停启、重启实例读取持久化配置、默认配置 enabled=true）
//   4. daemon.js / inject.js / 打包清单源码不变量

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const {
  DEFAULT_UPSTREAM,
  DEFAULT_PORT,
  SERVICE_TAG,
  createCommandCodeProxy,
  extractSessionId,
} = require('../scripts/commandcode-proxy.js');

let pass = 0;
function ok(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    pass += 1;
    console.log('  PASS', name);
  });
}

function httpRequest(port, method, pathName, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: pathName,
      headers: Object.assign({}, payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) } : {}, headers),
      timeout: 8000,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('client timeout')));
    req.on('error', reject);
    req.end(payload || undefined);
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function main() {
  console.log('场景 1：CommandCode-Session-Id 生成规则');
  const bodyA1 = { messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '你好，第一条' }, { role: 'assistant', content: 'a' }] };
  const bodyA2 = { messages: [{ role: 'user', content: '你好，第一条' }, { role: 'assistant', content: 'b' }, { role: 'user', content: '追问' }] };
  const bodyB = { messages: [{ role: 'user', content: '另一个会话' }] };
  const sidA1 = extractSessionId(JSON.stringify(bodyA1));
  const sidA2 = extractSessionId(Buffer.from(JSON.stringify(bodyA2)));
  const sidB = extractSessionId(JSON.stringify(bodyB));
  await ok('格式为 wb- + 32 位十六进制', () => {
    assert.match(sidA1, /^wb-[0-9a-f]{32}$/);
    assert.strictEqual(sidA1.length, 35);
  });
  await ok('同一首条 user 消息哈希稳定，不受后续轮次影响', () => {
    assert.strictEqual(sidA1, sidA2);
  });
  await ok('不同首条 user 消息生成不同会话 ID', () => {
    assert.notStrictEqual(sidA1, sidB);
  });
  await ok('/responses 的 input 字段也参与哈希，空/异常体走稳定兜底', () => {
    assert.notStrictEqual(extractSessionId(JSON.stringify({ input: '你好' })), extractSessionId(JSON.stringify({ input: '别的' })));
    assert.match(extractSessionId('not json'), /^wb-[0-9a-f]{32}$/);
    assert.strictEqual(extractSessionId(''), extractSessionId(''));
  });

  console.log('场景 2：真实上游转发集成（SSE 流式 + 请求头透传）');
  const received = [];
  const upstreamServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      received.push({ method: req.method, url: req.url, headers: req.headers, rawBody });
      if (req.url.endsWith('/stream')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write('data: {"delta":"你"}\n\n');
        setTimeout(() => {
          res.write('data: {"delta":"好"}\n\n');
          res.end('data: [DONE]\n\n');
        }, 30);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, echoedSession: req.headers['commandcode-session-id'] || null }));
    });
  });
  await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
  const upstreamUrl = 'http://127.0.0.1:' + upstreamServer.address().port + '/provider/';

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-cc-proxy-'));
  const configFile = path.join(tmpDir, 'commandcode-proxy.json');
  const modelsFile = path.join(tmpDir, 'models.json');
  fs.writeFileSync(modelsFile, JSON.stringify([{ id: 'm1', url: 'http://127.0.0.1:8787/v1' }, { id: 'm2', url: 'https://api.example.com/v1' }]));

  const proxy = createCommandCodeProxy({
    configFile,
    defaults: { port: 0, upstream: upstreamUrl },
    getModelsFile: () => modelsFile,
  });

  try {
    await ok('默认配置 enabled=true，端口默认 8787，上游默认官方地址', () => {
      assert.strictEqual(DEFAULT_PORT, 8787);
      assert.strictEqual(DEFAULT_UPSTREAM, 'https://api.commandcode.ai/provider');
      const fresh = createCommandCodeProxy({});
      assert.strictEqual(fresh.config().enabled, true);
      assert.strictEqual(fresh.config().port, 8787);
    });

    await ok('启动后绑定 127.0.0.1 并响应 /health', async () => {
      assert.strictEqual(await proxy.start(), true);
      const status = proxy.getStatus();
      assert.strictEqual(status.running, true);
      assert(status.boundPort > 0);
      const health = await httpRequest(status.boundPort, 'GET', '/health');
      assert.strictEqual(health.status, 200);
      assert.strictEqual(JSON.parse(health.body).service, SERVICE_TAG);
    });

    const port = proxy.getStatus().boundPort;
    await ok('转发注入会话头、改写 UA 为 curl/8.10.1 并原样透传 Authorization 与路径', async () => {
      const auth = 'Bearer sk-test-secret-key-12345';
      const resp = await httpRequest(port, 'POST', '/v1/chat/completions?foo=bar', bodyA1, { Authorization: auth, 'User-Agent': 'node-fetch/1.0' });
      assert.strictEqual(resp.status, 200);
      const rec = received[received.length - 1];
      assert.strictEqual(rec.url, '/provider/v1/chat/completions?foo=bar');
      assert.strictEqual(rec.headers.authorization, auth);
      assert.strictEqual(rec.headers['user-agent'], 'curl/8.10.1');
      assert.strictEqual(rec.headers['commandcode-session-id'], sidA1);
      assert.strictEqual(rec.headers.host, new URL(upstreamUrl).host);
      assert.strictEqual(rec.rawBody, JSON.stringify(bodyA1));
      assert.strictEqual(JSON.parse(resp.body).echoedSession, sidA1);
    });

    await ok('客户端自带 CommandCode-Session-Id 时不覆盖', async () => {
      await httpRequest(port, 'POST', '/v1/chat/completions', bodyA1, { 'CommandCode-Session-Id': 'custom-session-999' });
      assert.strictEqual(received[received.length - 1].headers['commandcode-session-id'], 'custom-session-999');
    });

    await ok('SSE 流式响应分块完整透传', async () => {
      const resp = await httpRequest(port, 'POST', '/v1/stream', bodyA2);
      assert.strictEqual(resp.status, 200);
      assert.strictEqual(resp.headers['content-type'], 'text/event-stream');
      assert(resp.body.includes('data: {"delta":"你"}'));
      assert(resp.body.includes('data: {"delta":"好"}'));
      assert(resp.body.trim().endsWith('data: [DONE]'));
    });

    await ok('绝对 URI 请求不能劫持上游主机', async () => {
      await httpRequest(port, 'POST', 'http://evil.example.com/v1/chat/completions', bodyB);
      const rec = received[received.length - 1];
      assert(rec.url.startsWith('/provider/'));
      assert.strictEqual(rec.headers.host, new URL(upstreamUrl).host);
    });

    await ok('configuredModelsCount 统计指向本代理端口的自定义模型', async () => {
      // 测试代理用的是临时端口，把模型指过去应计 1 个
      fs.writeFileSync(modelsFile, JSON.stringify([{ id: 'm1', url: 'http://127.0.0.1:' + port + '/v1' }, { id: 'm2', url: 'https://api.example.com/v1' }]));
      assert.strictEqual(proxy.getStatus().configuredModelsCount, 1);
    });

    await ok('applyConfig 关闭即停止监听，重新开启恢复监听并持久化', async () => {
      const off = await proxy.applyConfig({ enabled: false });
      assert.strictEqual(off.enabled, false);
      assert.strictEqual(off.running, false);
      const savedOff = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      assert.strictEqual(savedOff.enabled, false);

      const fixedPort = await getFreePort();
      const on = await proxy.applyConfig({ enabled: true, port: fixedPort, upstream: upstreamUrl });
      assert.strictEqual(on.enabled, true);
      assert.strictEqual(on.running, true);
      assert.strictEqual(on.boundPort, fixedPort);
      const h = await httpRequest(fixedPort, 'GET', '/healthz');
      assert.strictEqual(h.status, 200);

      // 新实例不带 defaults 读取配置文件，应恢复 enabled / port / upstream
      const reopened = createCommandCodeProxy({ configFile });
      assert.strictEqual(reopened.config().enabled, true);
      assert.strictEqual(reopened.config().port, fixedPort);
      assert.strictEqual(reopened.config().upstream, upstreamUrl.replace(/\/+$/, ''));
      await proxy.stop();
      assert.strictEqual(await reopened.start(), true);
      assert.strictEqual((await httpRequest(fixedPort, 'GET', '/health')).status, 200);
      await reopened.stop();

      // 端口被非本服务 HTTP 程序占用时报告冲突且不抛异常导致 daemon 崩溃
      const blocker = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/plain' }); s.end('other service'); });
      await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
      const blockedPort = blocker.address().port;
      const conflictProxy = createCommandCodeProxy({ configFile: path.join(tmpDir, 'conflict.json'), defaults: { port: blockedPort, upstream: upstreamUrl } });
      const st = await conflictProxy.applyConfig({ enabled: true });
      assert.strictEqual(st.enabled, true);
      assert.strictEqual(st.running, false);
      assert.strictEqual(st.portConflict, true);
      assert(st.error && st.error.includes(String(blockedPort)));
      if (typeof blocker.closeAllConnections === 'function') blocker.closeAllConnections();
      await new Promise((resolve) => blocker.close(resolve));
    });

    await ok('非法端口与非法上游协议被拒绝', async () => {
      await assert.rejects(() => proxy.applyConfig({ port: 99999 }), /端口/);
      await assert.rejects(() => proxy.applyConfig({ upstream: 'ftp://x' }), /http/);
    });
  } finally {
    await proxy.stop();
    await new Promise((resolve) => upstreamServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('场景 3：源码与打包不变量');
  await ok('daemon.js 引入模块、默认启动并注册 GET/POST 接口', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'daemon.js'), 'utf8');
    assert(src.includes("require('./commandcode-proxy.js')"));
    assert(src.includes("'/api/commandcode-proxy'"));
    assert(src.includes("'/api/commandcode-proxy-set'"));
    assert(src.includes('commandCodeProxy.start()'));
  });
  await ok('inject.js 增强页包含开关卡片、同步与复制逻辑', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'inject.js'), 'utf8');
    for (const needle of ['id="wbs-cc-proxy-switch"', 'id="wbs-cc-proxy-card"', 'function syncCommandCodeProxySwitch', 'wireCommandCodeProxySwitch()', "'/api/commandcode-proxy-set'"]) {
      assert(src.includes(needle), '缺少特征: ' + needle);
    }
  });
  await ok('macOS 打包脚本枚举清单包含 commandcode-proxy.js', () => {
    const sh = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'build-mac-dmg.sh'), 'utf8');
    assert(/for f in [^;]*\bcommandcode-proxy\.js\b/.test(sh));
  });

  console.log('\nCommand Code 代理测试全部通过（' + pass + ' 项）');
}

main().catch((err) => {
  console.error(err && err.stack || err);
  process.exit(1);
});
