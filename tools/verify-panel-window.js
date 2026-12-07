'use strict';
// CDP 实测：面板拖拽 / 拉伸 / 最大化 / 尺寸记忆，以及弹窗实际尺寸。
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
  const rectOf = `(function(){
    var p = document.querySelector('.wbs-panel');
    var r = p.getBoundingClientRect();
    return { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height),
             maximized: p.classList.contains('wbs-maximized'),
             handles: p.querySelectorAll('.wbs-resize-handle').length,
             vw: window.innerWidth, vh: window.innerHeight };
  })()`;

  await evaluate(`(function(){ var f=document.querySelector('.wbs-fab'); if(f) f.click(); })()`);
  await wait(700);
  await evaluate(`(function(){
    var t = Array.from(document.querySelectorAll('[data-tab]')).find(function(x){return x.getAttribute('data-tab')==='sessions';});
    if (t) t.click();
  })()`);
  await wait(2000);

  console.log('--- 初始几何 ---');
  console.log(JSON.stringify(await evaluate(rectOf)));

  console.log('\n--- 拖拽标题栏 (+200, -150) ---');
  await evaluate(`(function(){
    var panel = document.querySelector('.wbs-panel');
    var head = panel.querySelector('.wbs-head');
    var r = head.getBoundingClientRect();
    var x = r.left + 60, y = r.top + 12;
    head.dispatchEvent(new PointerEvent('pointerdown', { bubbles:true, clientX:x, clientY:y, pointerId:1, button:0 }));
    window.dispatchEvent(new PointerEvent('pointermove', { bubbles:true, clientX:x+200, clientY:y-150, pointerId:1 }));
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles:true, clientX:x+200, clientY:y-150, pointerId:1 }));
  })()`);
  await wait(300);
  console.log(JSON.stringify(await evaluate(rectOf)));

  console.log('\n--- 拉伸右下角 (+180, +120) ---');
  await evaluate(`(function(){
    var panel = document.querySelector('.wbs-panel');
    var h = panel.querySelector('.wbs-resize-se');
    var r = h.getBoundingClientRect();
    var x = r.left + 4, y = r.top + 4;
    h.dispatchEvent(new PointerEvent('pointerdown', { bubbles:true, clientX:x, clientY:y, pointerId:2, button:0 }));
    window.dispatchEvent(new PointerEvent('pointermove', { bubbles:true, clientX:x+180, clientY:y+120, pointerId:2 }));
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles:true, clientX:x+180, clientY:y+120, pointerId:2 }));
  })()`);
  await wait(300);
  console.log(JSON.stringify(await evaluate(rectOf)));

  console.log('\n--- 最大化 ---');
  await evaluate(`(function(){ document.querySelector('[data-act="maximize"]').click(); })()`);
  await wait(400);
  console.log(JSON.stringify(await evaluate(rectOf)));

  console.log('\n--- 还原 ---');
  await evaluate(`(function(){ document.querySelector('[data-act="maximize"]').click(); })()`);
  await wait(400);
  console.log(JSON.stringify(await evaluate(rectOf)));

  console.log('\n--- 打开备份弹窗，量实际尺寸 ---');
  await evaluate(`(function(){ document.querySelector('#wbs-sess-backups').click(); })()`);
  await wait(1500);
  console.log(JSON.stringify(await evaluate(`(function(){
    var d = document.querySelector('.wbs-bk-dialog');
    if (!d) return { error: 'no dialog' };
    var r = d.getBoundingClientRect();
    var panel = document.querySelector('.wbs-panel').getBoundingClientRect();
    return { dialogW: Math.round(r.width), dialogH: Math.round(r.height),
             panelW: Math.round(panel.width), panelH: Math.round(panel.height),
             items: d.querySelectorAll('.wbs-bk-item').length,
             scrollable: d.querySelector('.wbs-bk-body') ? d.querySelector('.wbs-bk-body').scrollHeight > d.querySelector('.wbs-bk-body').clientHeight : null };
  })()`)));

  console.log('\n--- 最大化后弹窗跟随变大 ---');
  await evaluate(`(function(){ document.querySelector('#wbs-bk-close').click(); })()`);
  await wait(300);
  await evaluate(`(function(){ document.querySelector('[data-act="maximize"]').click(); })()`);
  await wait(400);
  await evaluate(`(function(){ document.querySelector('#wbs-sess-backups').click(); })()`);
  await wait(1500);
  console.log(JSON.stringify(await evaluate(`(function(){
    var d = document.querySelector('.wbs-bk-dialog');
    var r = d.getBoundingClientRect();
    return { dialogW: Math.round(r.width), dialogH: Math.round(r.height), vw: window.innerWidth, vh: window.innerHeight };
  })()`)));

  console.log('\n--- 尺寸是否已记忆（读 localStorage）---');
  console.log(JSON.stringify(await evaluate(`window.localStorage.getItem('wbs.panel.geometry.v1')`)));

  // 复位，避免影响后续手动使用
  await evaluate(`(function(){
    document.querySelector('#wbs-bk-close').click();
    window.localStorage.removeItem('wbs.panel.geometry.v1');
  })()`);
  await wait(200);
  console.log('\n已清除记忆的几何，回退到默认');
  ws.close();
}
main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
