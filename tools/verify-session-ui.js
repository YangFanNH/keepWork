'use strict';
// 用 CDP 打开会话面板，验证新 UI 真实渲染并截图。
const fs = require('node:fs');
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

  // 打开面板并切到「会话」页
  const opened = await evaluate(`(async function(){
    var btn = document.querySelector('.wbs-fab, [class*="wbs-launch"], #wbs-open');
    var root = document.getElementById('wbs-root') || document.querySelector('.wbs-panel');
    return { hasRoot: !!root, fab: btn ? btn.className : null, bodyClasses: document.body.className.slice(0,120) };
  })()`);
  console.log('面板状态:', JSON.stringify(opened));

  // 尝试多种方式打开面板
  const tryOpen = await evaluate(`(function(){
    var selectors = ['.wbs-fab','.wbs-trigger','#wbs-toggle','.wbs-launch-btn','[data-wbs-open]'];
    for (var i=0;i<selectors.length;i++){
      var el = document.querySelector(selectors[i]);
      if (el) { el.click(); return 'clicked ' + selectors[i]; }
    }
    // 退而求其次：直接找面板根并显示
    var root = document.querySelector('.wbs-panel, #wbs-root, .wbs-root');
    if (root) { root.classList.add('open'); root.style.display=''; return 'forced open'; }
    return 'not found';
  })()`);
  console.log('打开面板:', tryOpen);
  await new Promise((r) => setTimeout(r, 800));

  // 切到「会话」标签页：面板骨架是懒构建的，不切过去拿不到元素。
  const tabResult = await evaluate(`(function(){
    var tabs = Array.from(document.querySelectorAll('[data-tab], .wbs-tab, .wbs-nav-item, [role="tab"]'));
    var hit = tabs.find(function(t){ return /会话|session/i.test((t.textContent||'') + ' ' + (t.getAttribute('data-tab')||'')); });
    if (hit) { hit.click(); return 'clicked tab: ' + (hit.getAttribute('data-tab') || hit.textContent.trim().slice(0,20)); }
    return 'no tab found; tabs=' + tabs.map(function(t){return t.getAttribute('data-tab')||t.textContent.trim().slice(0,8);}).join('|');
  })()`);
  console.log('切换标签:', tabResult);
  await new Promise((r) => setTimeout(r, 2500));

  const info = await evaluate(`(function(){
    var pane = document.querySelector('[data-pane="sessions"]');
    if (!pane) return { error: 'no sessions pane' };
    var search = pane.querySelector('#wbs-sess-search');
    var groupSeg = pane.querySelector('#wbs-sess-groupby-seg');
    var alert = pane.querySelector('#wbs-sess-alert');
    var backups = pane.querySelector('#wbs-sess-backups');
    var list = pane.querySelector('#wbs-sess-list');
    return {
      built: pane.dataset.built || '',
      paneActive: pane.classList.contains('active'),
      hasSearch: !!search,
      hasGroupSeg: !!groupSeg,
      groupButtons: groupSeg ? Array.from(groupSeg.querySelectorAll('.wbs-sess-seg-btn')).map(function(b){return b.textContent.trim();}) : [],
      hasAlert: !!alert,
      alertHidden: alert ? alert.hidden : null,
      hasBackupsBtn: !!backups,
      backupsCount: backups ? (backups.querySelector('b')||{}).textContent : null,
      rows: list ? list.querySelectorAll('.wbs-sess-row').length : 0,
      groups: list ? list.querySelectorAll('.wbs-sess-group').length : 0,
      acctDots: list ? list.querySelectorAll('.wbs-sess-acct').length : 0,
      statusBadges: list ? list.querySelectorAll('.wbs-sess-status').length : 0,
      firstRowHtml: list && list.querySelector('.wbs-sess-row') ? list.querySelector('.wbs-sess-row').outerHTML.slice(0,500) : '',
    };
  })()`);
  console.log('会话面板结构:', JSON.stringify(info, null, 1));

  const shot = await send('Page.captureScreenshot', { format: 'png' });
  if (shot.result && shot.result.data) {
    fs.writeFileSync(__dirname + '/.ui-verify.png', Buffer.from(shot.result.data, 'base64'));
    console.log('截图已保存 tools/.ui-verify.png');
  }
  ws.close();
}
main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
