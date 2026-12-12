#!/usr/bin/env node
'use strict';
/**
 * 宿主钩子只读探针。
 *
 * 用途：WorkBuddy 每升一个版本（含补丁版），先跑这个确认 keepWork 依赖的 DOM 钩子还在。
 *       **只读**：只做 querySelector / getBoundingClientRect，不点击、不改页面状态。
 *
 * 为什么单独有它：单测验的是「源码里有没有这段逻辑」，验不了「宿主的类名还叫不叫这个」。
 * 5.13.0 → 5.13.1 这种补丁版也会改文案与类名，实测一次比猜一次便宜。
 *
 * 用法：
 *   node tools/probe-host-hooks.js              # 人类可读
 *   node tools/probe-host-hooks.js --json       # 机器可读
 *   node tools/probe-host-hooks.js --port 9223  # 换调试端口
 *
 * 前置：宿主带 --remote-debugging-port 启动（keepWork 启动宿主时默认会开）。
 * 退出码：0 关键钩子齐全；1 有关键钩子缺失；2 连不上宿主。
 */

const PORT_DEFAULT = 9222;

// context: 只在特定页面状态下才存在，0 命中不算问题（探针会标注出来）
const HOOKS = [
  // 宿主只在「会话 5 轮以上 + 窗口足够宽」时才挂载这条栏，轮数不够时 0 命中是正常上下文，
  // 不能当缺失报错（2026-12-12 在 2 轮会话上误报过，白查一轮）。
  { key: 'nativeHistoryNav', selector: '.conversation-history-navigation', critical: true, minTurns: 5, context: '会话满 5 轮且窗口足够宽时才挂载', why: '右侧对话栏：原生优先，缺了会退回 keepWork 备用栏' },
  { key: 'toolbar', selector: 'div.cr-input-toolbar__right', critical: true, why: '输入操作栏：快捷短语/暂存/分支按钮的落点' },
  { key: 'legacyToolbar', selector: '[class*="_inputBottom_"]', critical: false, context: '旧版布局才会出现' },
  { key: 'conversationShell', selector: '.conversation-shell', critical: true, why: '会话壳：面板定位与消息导航的根节点' },
  { key: 'chatContainer', selector: '.chat-container', critical: false, context: '只在会话壳/文档节点都缺失时才作为回退' },
  { key: 'detailPanel', selector: '.detail-panel-container', critical: false },
  { key: 'messageList', selector: 'div.cr-message-list', critical: true, why: '消息列表：消息导航的目标容器' },
  { key: 'messageListMask', selector: '.cr-message-list__bottom-mask', critical: false, context: '仅在历史消息可上翻时出现' },
  { key: 'conversationRows', selector: '.conversation-item[data-conversation-id]', critical: true, why: '会话行：面板列表与「点击打开会话」' },
  { key: 'conversationList', selector: '.conversation-list', critical: false },
  { key: 'sectionGroups', selector: '.conversation-section-groups', critical: false, context: '有分组时才出现' },
  { key: 'flatRows', selector: '[data-flat-row-id]', critical: false, context: '有折叠分组时才出现' },
  { key: 'documents', selector: '.cr-document[data-root-id]', critical: false, context: '打开会话/文档时才出现' },
  { key: 'slateEditor', selector: '[data-slate-editor="true"]', critical: false },
  { key: 'voiceMic', selector: '.voice-mic-wrap', critical: false, context: '新版布局没有它，findComposer 有回退链' },
  { key: 'homeRoute', selector: 'main.wb-home-route', critical: false, context: '只在首页路由挂载' },
];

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

  const report = await session.evaluate(`(function () {
    var hooks = ${JSON.stringify(HOOKS.map((h) => ({ key: h.key, selector: h.selector })))};
    var out = { ua: navigator.userAgent, hostVersion: '', hooks: {}, stopButton: false, panel: null };
    var m = /(?:^|\\s)WorkBuddy\\/([0-9][0-9.]*)/.exec(navigator.userAgent);
    out.hostVersion = m ? m[1] : '';
    // 宿主的消息帧数：小于 5 轮时原生右侧栏不挂载，属于上下文而非缺陷。
    out.turns = document.querySelectorAll('.cr-frame').length;
    hooks.forEach(function (h) {
      var nodes = document.querySelectorAll(h.selector);
      var visible = 0;
      for (var i = 0; i < nodes.length && i < 30; i += 1) {
        var r = nodes[i].getBoundingClientRect();
        if (r.width > 0 && r.height > 0) visible += 1;
      }
      out.hooks[h.key] = { count: nodes.length, visible: visible };
    });
    out.stopButton = Array.prototype.some.call(document.querySelectorAll('button'), function (b) {
      return (b.getAttribute('aria-label') || '').trim() === '停止';
    });
    var chip = document.getElementById('wbs-host-compat');
    out.panel = {
      mounted: !!document.querySelector('.wbs-root'),
      chip: chip ? { text: chip.textContent, level: chip.className, display: chip.style.display } : null,
    };
    return out;
  })()`);
  session.ws.close();

  // 有 minTurns 的钩子：轮数不够时 0 命中是上下文，不算缺失（报出来供人工核对）。
  const contextSkipped = HOOKS.filter((h) =>
    h.minTurns && report.turns < h.minTurns && (!report.hooks[h.key] || report.hooks[h.key].count === 0)
  );
  report.contextSkipped = contextSkipped.map((h) => ({
    key: h.key, selector: h.selector, turns: report.turns, need: h.minTurns, context: h.context,
  }));
  const missing = HOOKS.filter((h) =>
    h.critical && !contextSkipped.includes(h) && (!report.hooks[h.key] || report.hooks[h.key].count === 0)
  );
  report.missingCritical = missing.map((h) => ({ key: h.key, selector: h.selector, why: h.why }));
  report.ok = missing.length === 0;

  if (json) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
  }

  console.log(`宿主版本: ${report.hostVersion || '未知'} · 当前会话约 ${report.turns} 轮`);
  console.log(`keepWork 面板: ${report.panel.mounted ? '已注入' : '未注入'}` +
    (report.panel.chip ? ` · 角标「${report.panel.chip.text || '（未显示）'}」(${report.panel.chip.level})` : ''));
  console.log(`「停止」按钮: ${report.stopButton ? '当前存在（生成中）' : '当前无（空闲）'}`);
  console.log('');
  console.log('钩子：');
  for (const hook of HOOKS) {
    const stat = report.hooks[hook.key] || { count: 0, visible: 0 };
    const mark = stat.count > 0 ? 'OK ' : (hook.context ? '·  ' : (hook.critical ? 'MISS' : '·  '));
    const note = stat.count > 0 ? `${stat.count} 个（可见 ${stat.visible}）` : (hook.context ? `0 — ${hook.context}` : '0');
    console.log(`  ${mark} ${hook.key.padEnd(18)} ${hook.selector}  → ${note}`);
  }
  console.log('');
  if (report.ok) {
    console.log('关键钩子齐全：右侧栏、操作栏、会话壳、消息列表、会话行都在。');
  } else {
    console.error('关键钩子缺失（keepWork 的相关功能很可能已失效）：');
    for (const item of report.missingCritical) console.error(`  - ${item.key}  ${item.selector}\n    ${item.why}`);
  }
  process.exit(report.ok ? 0 : 1);
}

main();
