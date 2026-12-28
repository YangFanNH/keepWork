#!/usr/bin/env node
'use strict';
/**
 * 生成速率（TPS）字段只读探针。
 *
 * 用途：确认渲染进程里有没有「本轮确切 output token 数」与「流式增量」这两个前提，
 *      决定 TPS 走精确路线还是字符估算路线。
 *
 * **只读**：只读 messageStore / DOM 的类名与数值，不点击、不发送、不改页面状态。
 * **不取正文**：字符串一律只报长度（string(N)），绝不回传消息内容、提示词、命令。
 *
 * 用法：
 *   node tools/probe-token-fields.js            # 人类可读
 *   node tools/probe-token-fields.js --json     # 机器可读
 *   node tools/probe-token-fields.js --port 9223
 *   node tools/probe-token-fields.js --watch    # 连采 6 次，验证 outputTokens 是否在涨
 *
 * 前置：宿主带 --remote-debugging-port 启动（keepWork 启动宿主时默认会开）。
 * 退出码：0 探测成功；2 连不上宿主；3 没有会话控制器（宿主结构已变）。
 */

const PORT_DEFAULT = 9222;

// 单点采样：只取计数字段与时间戳，同样不碰正文。
const SAMPLE = String.raw`(function () {
  var compat = window.__wbsWorkBuddyCompat;
  if (!compat || typeof compat.findConversationControllers !== 'function') return { error: '兼容层缺失' };
  var selected = typeof compat.getSelectedConversationId === 'function' ? String(compat.getSelectedConversationId(document) || '') : '';
  var controllers = compat.findConversationControllers(document) || [];
  var controller = controllers.filter(function (c) { return String(c.conversationId) === selected; })[0] || controllers[0];
  if (!controller) return { error: '没有会话控制器' };
  var state = controller.messageStore.getState();
  var messages = Array.isArray(state.messages) ? state.messages : [];
  var assistants = messages.filter(function (m) { return (m.messageType || m.role) === 'assistant' && !/^timeline:/.test(String(m.id || '')); });
  var streamingId = String(state.streamingRequestId || '');
  var target = assistants.filter(function (m) { return String(m.requestId || '') === streamingId; })[0] || assistants[assistants.length - 1];
  if (!target) return { error: '没有 assistant 消息' };
  var usage = target.usage || {};
  var extra = target.extra || {};
  function textLength(content) {
    if (typeof content === 'string') return content.length;
    if (Array.isArray(content)) {
      var total = 0;
      for (var i = 0; i < content.length; i += 1) total += textLength(content[i] && (content[i].text || content[i].content || content[i]));
      return total;
    }
    if (content && typeof content === 'object') return textLength(content.text || content.value || '');
    return 0;
  }
  var phase = '';
  try { phase = (controller.sessionStore && controller.sessionStore.getState().agentPhase) || ''; } catch (_) {}
  var argsChars = 0;
  if (Array.isArray(target.content)) {
    for (var bi = 0; bi < target.content.length; bi += 1) {
      var blk = target.content[bi];
      if (blk && (blk.type === 'tool-call' || blk.type === 'tool_use')) {
        var a = blk.tool ? blk.tool.args : null;
        try { argsChars += typeof a === 'string' ? a.length : JSON.stringify(a || {}).length; } catch (_) {}
      }
    }
  }
  return {
    at: Date.now(),
    phase: String(phase),
    requestId: String(target.requestId || ''),
    complete: target.complete === true,
    isEnd: target.isEnd === true,
    chars: textLength(target.content),
    argsChars: argsChars,
    inputTokens: Number(usage.inputTokens) || 0,
    outputTokens: Number(usage.outputTokens) || 0,
    lastTokens: Number(usage.lastTokens) || 0,
    maxAllowedSize: Number(usage.maxAllowedSize) || 0,
    executorStartedAt: Number(extra.executorStartedAt) || 0,
    processingStartedAt: Number(extra.processingStartedAt) || 0,
    createTime: Number(target.createTime) || 0,
    finishTime: Number(target.finishTime) || 0,
  };
})()`;

async function connect(port) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page' && /index\.html/.test(t.url || ''));
  if (!page) throw new Error('找不到 WorkBuddy 页面（index.html）');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  });
  const evaluate = (expression) => new Promise((resolve, reject) => {
    const current = ++id;
    pending.set(current, (msg) => {
      if (msg.result && msg.result.exceptionDetails) {
        const detail = msg.result.exceptionDetails;
        reject(new Error((detail.exception && detail.exception.description) || detail.text || 'evaluate failed'));
        return;
      }
      resolve(msg.result && msg.result.result ? msg.result.result.value : undefined);
    });
    ws.send(JSON.stringify({
      id: current,
      method: 'Runtime.evaluate',
      params: { expression, returnByValue: true, awaitPromise: true },
    }));
  });
  return { ws, evaluate };
}

// 在渲染进程里跑：只产出「结构摘要」，字符串只留长度。
const PROBE = String.raw`(function () {
  var INTEREST = /token|usage|cost|credit|duration|elapsed|latency|speed|rate|char|length|finish|reason|model|stream/i;

  function shape(value, depth, seen) {
    if (value === null) return 'null';
    var t = typeof value;
    if (t === 'string') return 'string(' + value.length + ')';
    if (t !== 'object') return t;
    if (seen.indexOf(value) >= 0) return 'circular';
    if (depth <= 0) return Array.isArray(value) ? 'array(' + value.length + ')' : 'object';
    seen.push(value);
    var out;
    if (Array.isArray(value)) {
      out = { __array: value.length };
      if (value.length) out[0] = shape(value[0], depth - 1, seen);
    } else {
      out = {};
      Object.keys(value).slice(0, 120).forEach(function (k) { out[k] = shape(value[k], depth - 1, seen); });
    }
    seen.pop();
    return out;
  }

  function harvest(value, prefix, depth, seen, out) {
    if (!value || typeof value !== 'object' || depth > 4) return;
    if (seen.indexOf(value) >= 0) return;
    seen.push(value);
    Object.keys(value).slice(0, 120).forEach(function (k) {
      var v = value[k], name = prefix ? prefix + '.' + k : k;
      if (typeof v === 'number' && INTEREST.test(k)) out[name] = v;
      else if (v && typeof v === 'object') harvest(v, name, depth + 1, seen, out);
    });
    seen.pop();
  }

  function textLength(content) {
    if (typeof content === 'string') return content.length;
    if (Array.isArray(content)) {
      var total = 0;
      for (var i = 0; i < content.length; i += 1) total += textLength(content[i] && (content[i].text || content[i].content || content[i]));
      return total;
    }
    if (content && typeof content === 'object') return textLength(content.text || content.value || '');
    return 0;
  }

  var out = {
    compat: !!(window.__wbsWorkBuddyCompat && typeof window.__wbsWorkBuddyCompat.findConversationControllers === 'function'),
    selected: '', controllers: 0, error: '',
    streaming: {}, messages: [], lastShape: null, footer: {}, storeKeys: [],
  };
  if (!out.compat) { out.error = 'window.__wbsWorkBuddyCompat.findConversationControllers 不存在'; return out; }

  try {
    if (typeof window.__wbsWorkBuddyCompat.getSelectedConversationId === 'function') {
      out.selected = String(window.__wbsWorkBuddyCompat.getSelectedConversationId(document) || '');
    }
    var controllers = window.__wbsWorkBuddyCompat.findConversationControllers(document) || [];
    out.controllers = controllers.length;
    var controller = controllers.filter(function (c) { return String(c.conversationId) === out.selected; })[0] || controllers[0];
    if (!controller) { out.error = '没有会话控制器（可能没打开会话）'; return out; }

    var state = controller.messageStore.getState();
    out.storeKeys = Object.keys(state).slice(0, 60);
    out.streaming = {
      streamingRequestId: String(state.streamingRequestId || ''),
      streamingMessageId: String(state.streamingMessageId || ''),
      isStreaming: !!state.isStreaming,
    };

    var messages = Array.isArray(state.messages) ? state.messages : [];
    var assistants = messages.filter(function (m) { return (m.messageType || m.role) === 'assistant' && !/^timeline:/.test(String(m.id || '')); });
    var picked = assistants.slice(-3);
    out.messages = picked.map(function (m) {
      var numbers = {};
      harvest(m, '', 0, [], numbers);
      return {
        keys: Object.keys(m).slice(0, 60),
        extraKeys: m.extra && typeof m.extra === 'object' ? Object.keys(m.extra) : null,
        providerDataKeys: m.providerData && typeof m.providerData === 'object' ? Object.keys(m.providerData) : null,
        contentKeys: m.content && typeof m.content === 'object' ? Object.keys(m.content).slice(0, 30) : null,
        contentLength: textLength(m.content),
        requestId: String(m.requestId || ''),
        complete: m.complete === true,
        numbers: numbers,
      };
    });
    if (picked.length) {
      var last = picked[picked.length - 1];
      out.lastShape = shape(last, 3, []);
    }
    out.turns = messages.length;

    var footer = document.querySelector('.conversation-streaming-footer');
    var finished = document.querySelectorAll('.conversation-finished-footer');
    out.footer = {
      streaming: !!footer,
      streamingClasses: footer ? Array.prototype.map.call(footer.querySelectorAll('*'), function (n) {
        return String(n.className || '').split(/\s+/).filter(Boolean)[0] || '';
      }).filter(function (v, i, all) { return v && all.indexOf(v) === i; }).slice(0, 30) : [],
      finishedCount: finished.length,
    };
  } catch (e) {
    out.error = String((e && e.message) || e);
  }
  return out;
})()`;

async function main() {
  const argv = process.argv.slice(2);
  const json = argv.includes('--json');
  const portAt = argv.indexOf('--port');
  const port = portAt >= 0 ? Number(argv[portAt + 1]) || PORT_DEFAULT : PORT_DEFAULT;

  let session;
  try {
    session = await connect(port);
  } catch (error) {
    console.error(`连不上宿主（端口 ${port}）：${error.message}`);
    process.exit(2);
  }

  if (argv.includes('--watch')) {
    const at = argv.indexOf('--watch');
    const times = Math.max(2, Math.min(30, Number(argv[at + 1]) || 6));
    const intervalMs = Math.max(200, Math.min(5000, Number(argv[at + 2]) || 1000));
    let previous = null;
    let lastRow = null;
    console.log(`采样 ${times} 次，间隔 ${intervalMs}ms（只读 usage 计数、阶段与字符长度）`);
    console.log('  序号   阶段              完成  输出token   正文+思考字  工具args字  字TPS');
    for (let index = 0; index < times; index += 1) {
      const sample = await session.evaluate(SAMPLE);
      if (sample && sample.error) {
        session.ws.close();
        console.error(`采样失败：${sample.error}`);
        process.exit(3);
      }
      const delta = previous && sample.at > previous.at ? (sample.at - previous.at) / 1000 : 0;
      const charRate = previous && delta > 0 ? ((sample.chars + (sample.argsChars || 0)) - (previous.chars + (previous.argsChars || 0))) / delta : null;
      lastRow = { ...sample, charRate };
      console.log(`  ${String(index + 1).padStart(3)}  ${(sample.phase || '-').padEnd(16)}  ${sample.complete ? '是' : '否'}   ${String(sample.outputTokens).padStart(8)}  ` +
        `${String(sample.chars).padStart(10)}  ${String(sample.argsChars || 0).padStart(10)}  ${charRate == null ? '    -' : charRate.toFixed(1).padStart(6)}`);
      previous = sample;
      if (index < times - 1) await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    session.ws.close();
    console.log('');
    const grew = lastRow ? lastRow.outputTokens : 0;
    console.log(grew > 0 ? '结论：outputTokens 可读，作为精确校准值使用。'
      : '结论：outputTokens 恒为 0 → 该模型不回报用量，只能字符估算。');
    if (lastRow && lastRow.charRate != null) {
      console.log(`正文字符增量速率：${lastRow.charRate.toFixed(1)} 字/秒（用于流式期间的实时估算）`);
    }
    process.exit(0);
  }

  const report = await session.evaluate(PROBE);
  session.ws.close();

  if (json) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.error && !report.controllers ? 3 : 0);
  }

  if (!report.compat) {
    console.error(`兼容层缺失：${report.error}`);
    process.exit(3);
  }
  console.log(`兼容层: 可用 · 控制器 ${report.controllers} 个 · 当前会话 ${report.selected || '（未取到）'}`);
  console.log(`消息总数: ${report.turns == null ? '?' : report.turns}`);
  console.log(`流式状态: ${report.streaming.isStreaming ? '生成中' : '空闲'}` +
    (report.streaming.streamingRequestId ? ` · requestId ${report.streaming.streamingRequestId}` : ''));
  if (report.error) console.warn(`注意: ${report.error}`);
  console.log('');

  console.log('最近 3 条 assistant 消息：');
  for (const item of report.messages) {
    console.log(`  requestId=${item.requestId || '-'} complete=${item.complete} 正文长度=${item.contentLength}`);
    console.log(`    keys: ${item.keys.join(', ')}`);
    if (item.extraKeys) console.log(`    extra: ${item.extraKeys.join(', ') || '(空对象)'}`);
    if (item.providerDataKeys) console.log(`    providerData: ${item.providerDataKeys.join(', ')}`);
    const numbers = Object.entries(item.numbers || {});
    console.log(`    数值字段: ${numbers.length ? numbers.map(([k, v]) => `${k}=${v}`).join(', ') : '（无 token/usage 类数值）'}`);
  }
  console.log('');
  console.log('流式 footer DOM：');
  console.log(`  .conversation-streaming-footer: ${report.footer.streaming ? '存在' : '不存在'}`);
  if (report.footer.streamingClasses && report.footer.streamingClasses.length) {
    console.log(`  子元素类名: ${report.footer.streamingClasses.join(', ')}`);
  }
  console.log(`  .conversation-finished-footer: ${report.footer.finishedCount} 个`);
  console.log('');
  console.log('判定：');
  const hasUsage = report.messages.some((m) => Object.keys(m.numbers || {}).some((k) => /token/i.test(k)));
  console.log(`  确切 token 字段: ${hasUsage ? '有 → 可做精确 TPS' : '无 → 只能字符估算 + 完成时校准'}`);
  const hasLength = report.messages.some((m) => m.contentLength > 0);
  console.log(`  流式正文可测长度: ${hasLength ? '是 → 可做实时增量采样' : '否 → 需要改用 DOM 文本节点'}`);
  if (!json && report.lastShape) {
    console.log('');
    console.log('最后一条消息结构（depth 3，字符串只留长度）：');
    console.log(JSON.stringify(report.lastShape, null, 2).split('\n').map((line) => '  ' + line).join('\n'));
  }
}

main();
