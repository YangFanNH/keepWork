#!/usr/bin/env node
'use strict';
/**
 * 真实界面回归：会话消息导航（左侧竖条 + 右侧提示词浮层）点击后是否真的跳转。
 *
 * 背景：宿主的 scrollToMessage 对「没渲染出来的消息」返回 true 却不滚动，
 * 且 pointerdown 里的 preventDefault 会吞掉 click。这里用真实鼠标事件逐个点，
 * 断言目标帧真的进入视口 —— 只看 scrollTop 变化会被「假滚动」骗过。
 *
 * 用法：
 *   node tools/verify-message-nav.js            # 当前会话
 *   node tools/verify-message-nav.js --all      # 每个 marker 都点一遍
 *
 * 会真的滚动页面（不会改任何数据）。
 */

const PORT = Number((process.argv.includes('--cdp') ? process.argv[process.argv.indexOf('--cdp') + 1] : 9222)) || 9222;
const ALL = process.argv.includes('--all');

async function main() {
  const targets = await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json();
  const page = targets.find((t) => t.type === 'page' && /index\.html/.test(t.url || ''));
  if (!page) throw new Error('找不到 WorkBuddy 页面');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  });
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject); });
  const send = (method, params = {}) => new Promise((resolve) => {
    const current = ++id;
    pending.set(current, resolve);
    ws.send(JSON.stringify({ id: current, method, params }));
  });
  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.result && res.result.exceptionDetails) throw new Error(JSON.stringify(res.result.exceptionDetails).slice(0, 400));
    return res.result && res.result.result ? res.result.result.value : undefined;
  };
  await send('Runtime.enable');
  await send('Page.enable');

  const state = await evaluate(`(function(){
    var C = window.__wbsWorkBuddyCompat;
    var surface = C.findMessageNavigationSurface(document);
    var adapter = surface ? C.findMessageNavigationAdapter(document, surface) : null;
    var markers = document.querySelectorAll('.wbs-message-nav-marker');
    var root = document.querySelector('.wbs-message-nav-root');
    return {
      markers: markers.length,
      nav: root ? getComputedStyle(root).display : null,
      turns: adapter ? C.collectMessageNavigationTurnsFromMessages(adapter.messageStore.getState().messages).length : 0,
      top: surface ? Math.round(surface.scrollElement.scrollTop) : null,
      height: surface ? surface.scrollElement.scrollHeight : null,
    };
  })()`);
  console.log('导航状态:', JSON.stringify(state));
  if (!state || state.markers < 2) { console.log('⚠️ 当前会话不足两条提示词，跳过'); ws.close(); return; }

  const coords = await evaluate(`(function(){
    return Array.from(document.querySelectorAll('.wbs-message-nav-marker')).map(function(n){
      var b = n.getBoundingClientRect();
      return { x: Math.round(b.left + b.width/2), y: Math.round(b.top + b.height/2), id: n.getAttribute('data-wbs-message-nav-id') };
    });
  })()`);

  const clickAt = async (x, y) => {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 });
    await new Promise((r) => setTimeout(r, 300));
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1, buttons: 1 });
    await new Promise((r) => setTimeout(r, 140));
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1, buttons: 0 });
    await new Promise((r) => setTimeout(r, 1600));
  };
  // 目标帧是否进入消息视口
  const frameVisible = (turnId) => evaluate(`(function(){
    var C = window.__wbsWorkBuddyCompat;
    var surface = C.findMessageNavigationSurface(document);
    var adapter = surface ? C.findMessageNavigationAdapter(document, surface) : null;
    if (!adapter) return null;
    var turns = C.collectMessageNavigationTurnsFromMessages(adapter.messageStore.getState().messages);
    var turn = turns.filter(function(t){ return t.id === ${JSON.stringify(turnId)}; })[0];
    if (!turn) return null;
    var frame = surface.conversationElement.querySelector('.cr-document__virtual-item[data-index="' + turn.messageIndex + '"]');
    if (!frame) return false;
    var f = frame.getBoundingClientRect();
    var a = surface.scrollElement.getBoundingClientRect();
    return f.bottom > a.top + 1 && f.top < a.bottom - 1;
  })()`);

  const picks = ALL ? coords.map((c, i) => i) : [0, coords.length - 1];
  let fail = 0;
  for (const index of picks) {
    // 先滚到底部，保证点击需要「往上找」
    await evaluate(`(function(){ var C = window.__wbsWorkBuddyCompat; var s = C.findMessageNavigationSurface(document); s.scrollElement.scrollTop = s.scrollElement.scrollHeight; return 1; })()`);
    await new Promise((r) => setTimeout(r, 600));
    const item = coords[index];
    await clickAt(item.x, item.y);
    const visible = await frameVisible(item.id);
    if (visible) console.log('  ✅ 第 ' + (index + 1) + ' 个索引 → 目标消息已进入视口');
    else { fail += 1; console.log('  ❌ 第 ' + (index + 1) + ' 个索引 → 目标消息不在视口内'); }
  }
  console.log(fail ? `失败 ${fail} 项` : '全部通过');
  ws.close();
  process.exit(fail ? 1 : 0);
}

main().catch((error) => { console.error('验证失败:', error.message); process.exit(1); });
