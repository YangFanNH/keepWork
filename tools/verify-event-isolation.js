'use strict';
// CDP 实测两件事：
//   1) 面板内的指针事件不再冒泡到 document（宿主监听器收不到）
//   2) 悬浮球拖动后可停在任意位置，不吸回右边缘，且位置能持久化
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
  const send = (method, params = {}) => new Promise((resolve) => {
    const current = ++id;
    pending.set(current, resolve);
    ws.send(JSON.stringify({ id: current, method, params }));
  });
  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.result && res.result.exceptionDetails) throw new Error(JSON.stringify(res.result.exceptionDetails).slice(0, 500));
    return res.result && res.result.result ? res.result.result.value : undefined;
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  await evaluate(`(function(){ var f=document.querySelector('.wbs-fab'); if(f) f.click(); })()`);
  await wait(700);

  console.log('=== 1. 事件隔离验证 ===');
  // 在 document 上挂计数监听（冒泡阶段），模拟宿主监听器
  const escaped = await evaluate(`(function(){
    window.__hostHits = { pointerdown:0, click:0, mousedown:0, wheel:0 };
    if (!window.__hostProbeInstalled) {
      window.__hostProbeInstalled = true;
      ['pointerdown','click','mousedown','wheel'].forEach(function(type){
        document.addEventListener(type, function(){ if(window.__hostHits) window.__hostHits[type]++; }, false);
      });
    }
    var pane = document.querySelector('.wbs-panel').getBoundingClientRect();
    var x = Math.round(pane.left + pane.width/2), y = Math.round(pane.top + 60);
    var el = document.elementFromPoint(x, y);
    if (!el) return { error: 'no element at point' };
    // 在面板内元素上派发事件（会冒泡）
    ['pointerdown','mousedown','click'].forEach(function(type){
      el.dispatchEvent(new MouseEvent(type, { bubbles:true, clientX:x, clientY:y }));
    });
    el.dispatchEvent(new WheelEvent('wheel', { bubbles:true, clientX:x, clientY:y, deltaY:10 }));
    return { hits: JSON.parse(JSON.stringify(window.__hostHits)), targetClass: String(el.className||'').slice(0,50) };
  })()`);
  console.log('面板内派发事件后，document 收到的次数:', JSON.stringify(escaped));

  const outsideHits = await evaluate(`(function(){
    window.__hostHits = { pointerdown:0, click:0, mousedown:0, wheel:0 };
    // 在面板外（body 上）派发，应当正常冒泡到 document
    document.body.dispatchEvent(new MouseEvent('click', { bubbles:true, clientX:5, clientY:5 }));
    return JSON.parse(JSON.stringify(window.__hostHits));
  })()`);
  console.log('面板外派发 click 后，document 收到:', JSON.stringify(outsideHits), '（应 >0，说明隔离只作用于面板内）');

  console.log('\n=== 2. 悬浮球自由放置 ===');
  // 面板打开时 fab 是隐藏的（尺寸 0×0），先关掉再拖。
  await evaluate(`(function(){
    var close = document.querySelector('.wbs-panel [data-act="close"]');
    if (close) close.click();
  })()`);
  await wait(500);

  const before = await evaluate(`(function(){
    var fab = document.querySelector('.wbs-fab');
    var r = fab.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height),
             right: Math.round(window.innerWidth - r.right), bottom: Math.round(window.innerHeight - r.bottom),
             left: Math.round(r.left), top: Math.round(r.top),
             hidden: fab.classList.contains('hidden') };
  })()`);
  console.log('拖动前:', JSON.stringify(before));

  // 拖拽监听挂在 .wbs-fab .button.up 上，必须对它派发事件。
  const dragged = await evaluate(`(function(){
    var fab = document.querySelector('.wbs-fab');
    var handle = fab.querySelector('.button.up');
    if (!handle) return { error: 'handle not found', html: fab.innerHTML.slice(0,160) };
    var r = fab.getBoundingClientRect();
    var startX = Math.round(r.left + r.width/2), startY = Math.round(r.top + r.height/2);
    var targetX = startX - 420, targetY = startY - 260;
    function fire(type, x, y){
      handle.dispatchEvent(new PointerEvent(type, { bubbles:true, cancelable:true, clientX:x, clientY:y, pointerId:7, button:0, pointerType:'mouse' }));
    }
    fire('pointerdown', startX, startY);
    fire('pointermove', startX - 30, startY - 20);
    fire('pointermove', targetX, targetY);
    fire('pointerup', targetX, targetY);
    var nr = fab.getBoundingClientRect();
    return { right: Math.round(window.innerWidth - nr.right), bottom: Math.round(window.innerHeight - nr.bottom),
             left: Math.round(nr.left), top: Math.round(nr.top),
             dragging: fab.classList.contains('is-dragging'),
             stored: window.localStorage.getItem('wbs-fab-position-v4-workbuddy-cn') };
  })()`);
  console.log('拖动后:', JSON.stringify(dragged));

  console.log('\n=== 3. 位置持久化（模拟重新定位）===');
  const reloaded = await evaluate(`(function(){
    // 触发一次位置重算（等价于窗口 resize 后的重新定位）
    window.dispatchEvent(new Event('resize'));
    return new Promise(function(resolve){
      setTimeout(function(){
        var fab = document.querySelector('.wbs-fab');
        var r = fab.getBoundingClientRect();
        resolve({ right: Math.round(window.innerWidth - r.right), bottom: Math.round(window.innerHeight - r.bottom),
                  left: Math.round(r.left), top: Math.round(r.top) });
      }, 600);
    });
  })()`);
  console.log('重算后:', JSON.stringify(reloaded));

  ws.close();
}
main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
