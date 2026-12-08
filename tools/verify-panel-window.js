'use strict';
// CDP 实测：面板拖拽 / 拉伸 / 最大化 / 尺寸记忆，以及弹窗实际尺寸。
// 关键：必须用 Input.dispatchMouseEvent 发「真实」鼠标事件。
// 合成 PointerEvent 直接 dispatch 到 window 上，会绕过 .wbs-root 的冒泡隔离，
// 于是「pointerup 被吞掉 → 窗口黏在鼠标上」这类 bug 完全测不出来（实测踩过）。
const PORT = 9222;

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
  ws.addEventListener('close', () => { console.error('CDP 连接断开（页面可能重新加载了），测试中止'); process.exit(1); });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const current = ++id;
    const timer = setTimeout(() => { pending.delete(current); reject(new Error(method + ' 超时')); }, 15000);
    pending.set(current, (msg) => { clearTimeout(timer); resolve(msg); });
    ws.send(JSON.stringify({ id: current, method, params }));
  });
  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.result && res.result.exceptionDetails) throw new Error(JSON.stringify(res.result.exceptionDetails).slice(0, 500));
    return res.result && res.result.result ? res.result.result.value : undefined;
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // CDP 的 mouseMoved 默认 buttons=0，对页面来说等于「没按住」——
  // 拖拽过程中的移动必须显式带 buttons:1，否则会被 movePanelDrag 的
  // buttons===0 兜底逻辑当场收尾（这是我们想要的真实行为，不是 bug）。
  const mouse = (type, x, y, buttons) => send('Input.dispatchMouseEvent', {
    type, x, y,
    button: type === 'mouseMoved' ? (buttons ? 'left' : 'none') : 'left',
    buttons: type === 'mousePressed' ? 1 : (buttons === undefined ? 0 : buttons),
    clickCount: type === 'mouseMoved' ? 0 : 1,
    pointerType: 'mouse',
  });
  const click = async (x, y) => { await mouse('mouseMoved', x, y); await mouse('mousePressed', x, y); await mouse('mouseReleased', x, y); };
  const pointOf = (selector) => evaluate(`(function(){
    var el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    var r = el.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);

  const snap = () => evaluate(`(function(){
    var p = document.querySelector('.wbs-panel');
    var r = p.getBoundingClientRect();
    return {
      left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height),
      maximized: p.classList.contains('wbs-maximized'),
      dragging: p.classList.contains('wbs-dragging') || p.classList.contains('wbs-resizing'),
      bodyLocked: document.body.classList.contains('wbs-window-dragging'),
      handles: p.querySelectorAll('.wbs-resize-handle').length,
      vw: window.innerWidth, vh: window.innerHeight,
    };
  })()`);

  let failures = 0;
  const check = (name, cond, detail) => {
    if (cond) console.log('  ✅', name);
    else { failures += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
  };

  // 复位：关掉面板并清掉记忆，从头开始
  await evaluate(`(function(){
    localStorage.removeItem('wbs.panel.geometry.v2');
    localStorage.removeItem('wbs.panel.geometry.v1');
    window.dispatchEvent(new CustomEvent('keepwork:panel-open', { detail: { open: false } }));
  })()`);
  await wait(300);

  console.log('--- 打开面板 ---');
  const fab = await pointOf('.wbs-fab .button.up') || await pointOf('.wbs-fab');
  await click(fab.x, fab.y);
  await wait(800);
  // 面板几何在内存里跨开合保留：上一轮若停在最大化，这里必须先还原，
  // 否则手柄是 display:none，后面的拉伸根本点不到。
  if ((await snap()).maximized) {
    const restoreBtn = await pointOf('[data-act="maximize"]');
    await click(restoreBtn.x, restoreBtn.y);
    await wait(500);
  }
  await evaluate(`(function(){
    localStorage.removeItem('wbs.panel.geometry.v2');
    localStorage.removeItem('wbs.panel.geometry.v1');
  })()`);
  const initial = await snap();
  console.log(JSON.stringify(initial));
  check('打开后无残留手势', !initial.dragging && !initial.bodyLocked);
  check('拉伸手柄只有 8 个（重新注入不叠加）', initial.handles === 8, '实际 ' + initial.handles);

  console.log('\n--- 真实拖动标题栏（拖到 (80,120)，顺带验证位置跟随）---');
  const headPoint = await evaluate(`(function(){
    var h = document.querySelector('.wbs-head');
    var r = h.getBoundingClientRect();
    var from = Math.max(6, Math.round(r.left) + 8);
    var to = Math.min(window.innerWidth - 6, Math.round(r.right) - 8);
    for (var x = from; x < to; x += 24) {
      var y = Math.round(r.top + r.height / 2);
      var el = document.elementFromPoint(x, y);
      if (el && el.classList && el.classList.contains('wbs-head')) return { x: x, y: y };
    }
    return null;
  })()`);
  // 拖到固定目标点，后续步骤才有确定性（面板可能停在任意历史位置）
  const dragDx = 80 - initial.left;
  const dragDy = 120 - initial.top;
  await mouse('mouseMoved', headPoint.x, headPoint.y);
  await mouse('mousePressed', headPoint.x, headPoint.y);
  for (let i = 1; i <= 5; i += 1) {
    await mouse('mouseMoved', Math.round(headPoint.x + dragDx * i / 5), Math.round(headPoint.y + dragDy * i / 5), 1);
  }
  await mouse('mouseReleased', headPoint.x + dragDx, headPoint.y + dragDy);
  await wait(250);
  const dragged = await snap();
  console.log(JSON.stringify(dragged));
  check('拖拽结束立即解除 dragging（黏鼠标的根因）', !dragged.dragging);
  check('body 的 user-select 锁解除', !dragged.bodyLocked);
  check('位置精确跟随指针到 (80,120)', Math.abs(dragged.left - 80) <= 2 && Math.abs(dragged.top - 120) <= 2,
    `实际 ${dragged.left},${dragged.top}`);

  console.log('\n--- 松手后仅移动鼠标，面板不应跟随 ---');
  const beforeHover = await snap();
  for (const [x, y] of [[260, 320], [420, 200], [180, 460]]) {
    await mouse('mouseMoved', x, y);
    await wait(120);
  }
  const afterHover = await snap();
  check('悬停不移动面板', afterHover.left === beforeHover.left && afterHover.top === beforeHover.top,
    `${beforeHover.left},${beforeHover.top} → ${afterHover.left},${afterHover.top}`);

  console.log('\n--- 拖拽后立刻点「会话」页签（验证点击没被锁死）---');
  const tab = await pointOf('[data-tab="sessions"]');
  await click(tab.x, tab.y);
  await wait(700);
  const tabActive = await evaluate(`(function(){
    var t = document.querySelector('[data-tab="sessions"]');
    return !!(t && t.classList.contains('active'));
  })()`);
  check('拖拽后点击面板内控件仍有效（pointer-events 没被锁死）', tabActive === true);
  const afterClick = await snap();
  check('点击后也没有进入 dragging', !afterClick.dragging && !afterClick.bodyLocked);

  console.log('\n--- 真实拉伸右下角 (+100, +60) ---');
  const seBefore = await snap();
  // 角柄中心正压在面板边界上，面板还可能有一部分在屏外：
  // 取点时向内收 2px 并校验命中，避免点到宿主页面（那会被判定为「点面板外面」并关掉面板）。
  const se = await evaluate(`(function(){
    var panel = document.querySelector('.wbs-panel');
    var h = document.querySelector('.wbs-resize-se');
    if (!h) return { miss: true, reason: 'no handle' };
    var pr = panel.getBoundingClientRect();
    var hr = h.getBoundingClientRect();
    var x = Math.min(Math.round(hr.left + hr.width / 2), Math.round(pr.right) - 2, window.innerWidth - 2);
    var y = Math.min(Math.round(hr.top + hr.height / 2), Math.round(pr.bottom) - 2, window.innerHeight - 2);
    var at = document.elementFromPoint(x, y);
    if (!at || !at.classList || !at.classList.contains('wbs-resize-se')) {
      return { miss: true, x: x, y: y, hit: at ? (at.className || at.tagName) : null };
    }
    return { x: x, y: y };
  })()`);
  if (!se || se.miss) {
    check('右下角手柄可命中（面板没被拖到屏外）', false, JSON.stringify(se));
  } else {
    await mouse('mouseMoved', se.x, se.y);
    await mouse('mousePressed', se.x, se.y);
    for (let i = 1; i <= 5; i += 1) await mouse('mouseMoved', se.x + i * 20, se.y + i * 12, 1);
    await mouse('mouseReleased', se.x + 100, se.y + 60);
    await wait(250);
  }
  const seAfter = await snap();
  console.log(JSON.stringify(seAfter));
  check('拉伸结束立即解除 resizing', !seAfter.dragging && !seAfter.bodyLocked);
  check('尺寸确实变大', seAfter.width > seBefore.width && seAfter.height > seBefore.height,
    `${seBefore.width}x${seBefore.height} → ${seAfter.width}x${seAfter.height}`);

  console.log('\n--- 拖到顶部：不能压住宿主窗口栏（菜单/搜索/窗口按钮）---');
  const chromeBottom = await evaluate(`(function () {
    var sels = ['.workbuddy-window-controls', '.workbuddy-topbar', '.layout-window-frame__titlebar', '.titlebar-row'];
    var bottom = 0;
    sels.forEach(function (s) {
      document.querySelectorAll(s).forEach(function (n) {
        if (n.closest('.wbs-panel')) return;
        var r = n.getBoundingClientRect();
        if (!r.height || r.top > 56 || r.bottom > 220) return;
        bottom = Math.max(bottom, r.bottom);
      });
    });
    return Math.round(bottom);
  })()`);
  const upHead = await evaluate(`(function () {
    var h = document.querySelector('.wbs-head');
    var r = h.getBoundingClientRect();
    for (var x = Math.round(r.left) + 10; x < r.right - 10; x += 20) {
      var y = Math.round(r.top + r.height / 2);
      var el = document.elementFromPoint(x, y);
      if (el && el.classList && el.classList.contains('wbs-head')) return { x: x, y: y };
    }
    return null;
  })()`);
  await mouse('mouseMoved', upHead.x, upHead.y);
  await mouse('mousePressed', upHead.x, upHead.y);
  for (let i = 1; i <= 6; i += 1) await mouse('mouseMoved', upHead.x, Math.round(upHead.y - i * 70), 1);
  await mouse('mouseReleased', upHead.x, upHead.y - 420);
  await wait(300);
  const atTop = await snap();
  console.log('   窗口栏下沿', chromeBottom, '| 面板', JSON.stringify({ l: atTop.left, t: atTop.top, w: atTop.width, h: atTop.height }));
  check('顶边停在窗口栏下沿（不会压住窗口按钮）', atTop.top >= chromeBottom - 1,
    `top=${atTop.top}，窗口栏下沿=${chromeBottom}`);
  const chromeClickable = await evaluate(`(function () {
    var box = document.querySelector('.workbuddy-window-controls');
    if (!box) return true;
    var r = box.getBoundingClientRect();
    var el = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2));
    return !!(el && !el.closest('.wbs-root'));
  })()`);
  check('窗口按钮位置仍命中宿主（点击不被面板吃掉）', chromeClickable === true);

  console.log('\n--- 最大化 ---');
  const maxBtn = await pointOf('[data-act="maximize"]');
  await click(maxBtn.x, maxBtn.y);
  await wait(500);
  const maximized = await snap();
  console.log(JSON.stringify(maximized));
  check('最大化铺满工作区（顶栏仍露出）', maximized.maximized && maximized.left === 0
    && maximized.top === chromeBottom && maximized.width === maximized.vw
    && maximized.height === maximized.vh - chromeBottom,
    JSON.stringify({ l: maximized.left, t: maximized.top, w: maximized.width, h: maximized.height, chromeBottom: chromeBottom }));
  check('最大化时窗口按钮仍命中宿主', (await evaluate(`(function () {
    var box = document.querySelector('.workbuddy-window-controls');
    if (!box) return true;
    var r = box.getBoundingClientRect();
    var el = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2));
    return !!(el && !el.closest('.wbs-root'));
  })()`)) === true);
  check('最大化状态干净（没有 dragging 残留）', !maximized.dragging && !maximized.bodyLocked);

  console.log('\n--- 最大化后移动鼠标（不能再跟手）---');
  for (const [x, y] of [[300, 300], [800, 500]]) {
    await mouse('mouseMoved', x, y);
    await wait(120);
  }
  const stillMax = await snap();
  check('最大化后悬停不动', stillMax.left === 0 && stillMax.top === chromeBottom
    && stillMax.width === stillMax.vw && stillMax.height === stillMax.vh - chromeBottom,
    JSON.stringify({ l: stillMax.left, t: stillMax.top, w: stillMax.width, h: stillMax.height }));

  console.log('\n--- 还原 ---');
  const maxBtn2 = await pointOf('[data-act="maximize"]');
  await click(maxBtn2.x, maxBtn2.y);
  await wait(500);
  const restored = await snap();
  console.log(JSON.stringify(restored));
  check('还原回拉伸后的尺寸', !restored.maximized && restored.width === seAfter.width && restored.height === seAfter.height,
    `${seAfter.width}x${seAfter.height} → ${restored.width}x${restored.height}`);

  console.log('\n--- 打开备份弹窗，量实际尺寸 ---');
  const backupBtn = await pointOf('#wbs-sess-backups');
  if (backupBtn) {
    await click(backupBtn.x, backupBtn.y);
    await wait(1200);
    console.log(JSON.stringify(await evaluate(`(function(){
      var d = document.querySelector('.wbs-bk-dialog');
      if (!d) return { error: 'no dialog' };
      var r = d.getBoundingClientRect();
      var p = document.querySelector('.wbs-panel').getBoundingClientRect();
      return { dialogW: Math.round(r.width), dialogH: Math.round(r.height),
               panelW: Math.round(p.width), panelH: Math.round(p.height),
               items: d.querySelectorAll('.wbs-bk-item').length };
    })()`)));
    const closeBtn = await pointOf('#wbs-bk-close');
    if (closeBtn) { await click(closeBtn.x, closeBtn.y); await wait(300); }
  } else {
    console.log('  （会话页签还没渲染完，跳过弹窗量尺）');
  }

  console.log('\n--- 尺寸是否已记忆（localStorage v2）---');
  const saved = await evaluate(`localStorage.getItem('wbs.panel.geometry.v2')`);
  console.log(saved);
  let parsed = null;
  try { parsed = JSON.parse(saved); } catch (_) {}
  check('几何已落盘', !!parsed);
  check('落盘尺寸是整数且不越界', !!parsed && Number.isInteger(parsed.width)
    && parsed.width <= initial.vw && parsed.height <= initial.vh, saved);

  // 收尾：回到默认几何并关闭面板，避免影响用户手动使用
  await evaluate(`(function(){
    localStorage.removeItem('wbs.panel.geometry.v2');
    localStorage.removeItem('wbs.panel.geometry.v1');
    window.dispatchEvent(new CustomEvent('keepwork:panel-open', { detail: { open: false } }));
  })()`);
  await wait(300);
  console.log('\n完成，已清除面板记忆几何');
  console.log(failures ? `失败 ${failures} 项` : '全部通过');
  ws.close();
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
