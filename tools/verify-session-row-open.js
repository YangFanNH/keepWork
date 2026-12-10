#!/usr/bin/env node
'use strict';
/**
 * 真实界面回归：面板「会话」页点击会话行 → 切到宿主对应会话，且面板收起。
 *
 * 背景：会话行只绑了「同步/自动同步/勾选/展开」几个按钮的点击，行本身没有任何
 * 处理，用户点标题毫无反应。而宿主的会话激活 API 在 5.13 上「返回成功但不跳转」，
 * 光靠它永远确认不了，所以走官方路由 /conversation/<id>。
 *
 * 用法（需要 WorkBuddy 正在运行且 keepWork 已注入）：
 *   node tools/verify-session-row-open.js
 *   node tools/verify-session-row-open.js --cdp 9222
 *
 * 会真的切换一次会话（选一条「不是当前」的会话）。
 */

const PORT = Number((process.argv.includes('--cdp') ? process.argv[process.argv.indexOf('--cdp') + 1] : 9222)) || 9222;

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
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
  await send('Page.enable');
  await send('Runtime.enable');

  const boot = await evaluate(`(function(){
    var fab = document.querySelector('.wbs-fab');
    if (fab && !document.querySelector('.wbs-panel.show')) fab.click();
    return {
      fab: !!fab,
      setOpen: typeof window.__wbsPanelSetOpen,
      openById: typeof window.__wbsOpenSessionById,
      routeGoto: !!(window.wb && window.wb.navigation && typeof window.wb.navigation.goto === 'function'),
    };
  })()`);
  console.log('注入状态:', JSON.stringify(boot));
  if (boot.setOpen !== 'function' || boot.openById !== 'function') throw new Error('面板未注入，先 POST /api/inject');
  await new Promise((r) => setTimeout(r, 900));

  await evaluate(`(function(){
    var hits = Array.from(document.querySelectorAll('[data-tab], .wbs-tab, .wbs-nav-item, [role="tab"]'));
    var target = hits.filter(function(t){ return /会话|session/i.test((t.textContent||'') + ' ' + (t.getAttribute('data-tab')||'')); })[0];
    if (target) target.click();
  })()`);
  await new Promise((r) => setTimeout(r, 2600));

  const rows = await evaluate(`(function(){
    var cur = document.querySelector('.cr-document[data-root-id]');
    var curId = cur ? cur.getAttribute('data-root-id') : '';
    var list = Array.from(document.querySelectorAll('.wbs-sess-row'));
    var pick = list.filter(function(n){ return n.getAttribute('data-sess-id') && n.getAttribute('data-sess-id') !== curId; })[0];
    if (!pick) return { n: list.length, skip: true };
    var box = pick.getBoundingClientRect();
    var title = pick.querySelector('.wbs-sess-title');
    return {
      n: list.length,
      id: pick.getAttribute('data-sess-id'),
      uid: pick.getAttribute('data-sess-uid'),
      hasTitleAttr: !!(title && title.getAttribute('title')),
      box: [Math.round(box.left), Math.round(box.top + box.height / 2), Math.round(box.width)],
    };
  })()`);
  console.log('目标会话:', JSON.stringify(rows));
  if (!rows || rows.skip || !rows.id) { console.log('⚠️ 没有可选会话行，跳过'); ws.close(); return; }

  const x = rows.box[0] + Math.min(120, rows.box[2] / 3);
  const y = rows.box[1];
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1, buttons: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1, buttons: 0 });
  await new Promise((r) => setTimeout(r, 1600));

  const after = await evaluate(`(function(){
    var root = document.querySelector('.cr-document[data-root-id]');
    var panel = document.querySelector('.wbs-panel');
    return {
      activeId: root ? root.getAttribute('data-root-id') : null,
      panelShown: panel ? panel.classList.contains('show') : null,
    };
  })()`);
  let fail = 0;
  const check = (name, cond, detail) => {
    if (cond) console.log('  ✅', name);
    else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
  };
  check('标题带完整 title（长标题可悬停看全）', rows.hasTitleAttr);
  check('点击后切到该会话', after.activeId === rows.id, '实际 ' + after.activeId);
  check('面板已收起', after.panelShown === false);
  console.log(fail ? `失败 ${fail} 项` : '全部通过');
  ws.close();
  process.exit(fail ? 1 : 0);
}

main().catch((error) => { console.error('验证失败:', error.message); process.exit(1); });
