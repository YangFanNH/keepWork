'use strict';
// 用 CDP 实测会话面板的交互：搜索、分组切换、清除筛选。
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
    if (res.result && res.result.exceptionDetails) throw new Error(JSON.stringify(res.result.exceptionDetails).slice(0, 400));
    return res.result && res.result.result ? res.result.result.value : undefined;
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // 打开面板 + 切会话页
  await evaluate(`(function(){ var f=document.querySelector('.wbs-fab'); if(f) f.click(); })()`);
  await wait(600);
  await evaluate(`(function(){
    var tabs = Array.from(document.querySelectorAll('[data-tab]'));
    var hit = tabs.find(function(t){ return t.getAttribute('data-tab')==='sessions'; });
    if (hit) hit.click();
  })()`);
  await wait(2500);

  const snap = `function(){
    var pane = document.querySelector('[data-pane="sessions"]');
    var list = pane.querySelector('#wbs-sess-list');
    var heads = Array.from(list.querySelectorAll('.wbs-sess-group-head .wbs-sess-group-name')).map(function(n){ return n.textContent.trim().slice(0,40); });
    return {
      rows: list.querySelectorAll('.wbs-sess-row').length,
      groups: list.querySelectorAll('.wbs-sess-group').length,
      heads: heads.slice(0,6),
      empty: (list.querySelector('.wbs-empty')||{}).textContent || '',
    };
  }`;

  console.log('--- 初始（按空间）---');
  console.log(JSON.stringify(await evaluate(`(${snap})()`), null, 1));

  console.log('\n--- 切到「按时间」---');
  await evaluate(`(function(){
    var seg = document.querySelector('#wbs-sess-groupby-seg');
    var btn = Array.from(seg.querySelectorAll('.wbs-sess-seg-btn')).find(function(b){ return b.getAttribute('data-groupby')==='time'; });
    btn.click();
  })()`);
  await wait(500);
  console.log(JSON.stringify(await evaluate(`(${snap})()`), null, 1));

  console.log('\n--- 切到「按账号」---');
  await evaluate(`(function(){
    var seg = document.querySelector('#wbs-sess-groupby-seg');
    var btn = Array.from(seg.querySelectorAll('.wbs-sess-seg-btn')).find(function(b){ return b.getAttribute('data-groupby')==='account'; });
    btn.click();
  })()`);
  await wait(500);
  console.log(JSON.stringify(await evaluate(`(${snap})()`), null, 1));

  console.log('\n--- 搜索「分组」---');
  await evaluate(`(function(){
    var seg = document.querySelector('#wbs-sess-groupby-seg');
    Array.from(seg.querySelectorAll('.wbs-sess-seg-btn')).find(function(b){ return b.getAttribute('data-groupby')==='space'; }).click();
    var input = document.querySelector('#wbs-sess-search');
    input.value = '分组';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await wait(500);
  console.log(JSON.stringify(await evaluate(`(${snap})()`), null, 1));
  const clearVisible = await evaluate(`(function(){ var c=document.querySelector('#wbs-sess-search-clear'); return c ? !c.hidden : null; })()`);
  console.log('清除按钮可见:', clearVisible);

  console.log('\n--- 搜索不存在的内容（空状态）---');
  await evaluate(`(function(){
    var input = document.querySelector('#wbs-sess-search');
    input.value = 'zzz-不存在的会话-xyz';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await wait(400);
  console.log(JSON.stringify(await evaluate(`(${snap})()`), null, 1));

  console.log('\n--- 点「清除搜索与筛选」---');
  await evaluate(`(function(){
    var btn = document.querySelector('[data-action="clear-filters"]');
    if (btn) btn.click(); else return 'no button';
  })()`);
  await wait(2500);
  console.log(JSON.stringify(await evaluate(`(${snap})()`), null, 1));
  const afterReset = await evaluate(`(function(){
    return { keyword: (document.querySelector('#wbs-sess-search')||{}).value, clearHidden: (document.querySelector('#wbs-sess-search-clear')||{}).hidden };
  })()`);
  console.log('重置后搜索框:', JSON.stringify(afterReset));

  ws.close();
}
main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
