'use strict';
// CDP 实测冲突解决向导的渲染与交互（用假数据，不动真实会话）。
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
    if (res.result && res.result.exceptionDetails) throw new Error(JSON.stringify(res.result.exceptionDetails).slice(0, 500));
    return res.result && res.result.result ? res.result.result.value : undefined;
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  await evaluate(`(function(){ var f=document.querySelector('.wbs-fab'); if(f) f.click(); })()`);
  await wait(600);
  await evaluate(`(function(){
    var t = Array.from(document.querySelectorAll('[data-tab]')).find(function(x){return x.getAttribute('data-tab')==='sessions';});
    if (t) t.click();
  })()`);
  await wait(2000);

  console.log('--- 向导弹窗骨架存在 ---');
  console.log(JSON.stringify(await evaluate(`(function(){
    var mask = document.querySelector('#wbs-wiz-modal');
    return { exists: !!mask, hasBody: !!document.querySelector('#wbs-wiz-body'), hasFoot: !!document.querySelector('#wbs-wiz-foot') };
  })()`)));

  // 注入假 diff 数据，绕过真实 API（不构造真实冲突，避免误覆盖一侧）
  console.log('\n--- 注入假差异数据渲染 ---');
  const injected = await evaluate(`(function(){
    var body = document.querySelector('#wbs-wiz-body');
    var foot = document.querySelector('#wbs-wiz-foot');
    var mask = document.querySelector('#wbs-wiz-modal');
    if (!body) return { error: 'no body' };
    mask.style.display = '';
    var diff = {
      lineageId: 'fake', prefix: 12,
      source: { uid: 'u1', nickname: '杨帆纳海', messages: 15 },
      target: { uid: 'u2', nickname: '工作账号', messages: 14 },
      onlySource: [
        { index: 13, digest: 'd1', role: 'user', text: '帮我把登录改成 JWT 方案' },
        { index: 14, digest: 'd2', role: 'assistant', text: '好的，先改造 token 签发逻辑' },
        { index: 15, digest: 'd3', role: 'user', text: '再补一个刷新接口' },
      ],
      onlyTarget: [
        { index: 13, digest: 'd4', role: 'user', text: '保持 session 方案，只加超时' },
        { index: 14, digest: 'd5', role: 'assistant', text: '已加上 30 分钟超时' },
      ],
      truncated: false, sameContentDifferentOrder: false,
    };
    var state = { diff: diff, picks: {} };
    window.__wizFake = state;
    // 复用页面里的渲染逻辑不可直接调用，这里按同样结构手工构造用于视觉验证
    var rows = [];
    diff.onlySource.forEach(function(i){ rows.push({side:'source', index:i.index, digest:i.digest, role:i.role, text:i.text}); });
    diff.onlyTarget.forEach(function(i){ rows.push({side:'target', index:i.index, digest:i.digest, role:i.role, text:i.text}); });
    state.rows = rows;
    rows.forEach(function(r){ state.picks[r.side+':'+r.digest] = 'both'; });
    body.innerHTML = '<div class="wbs-wiz-ancestor"><span class="wbs-wiz-ancestor-label">共同祖先</span>' +
      '<span class="wbs-wiz-ancestor-text">前 <b>' + diff.prefix + '</b> 条两边完全一致，从第 <b>' + (diff.prefix+1) + '</b> 条开始各自继续</span></div>' +
      '<div class="wbs-wiz-sides">' +
      '<div class="wbs-wiz-side is-source"><div class="wbs-wiz-side-head"><span class="wbs-wiz-initial">杨</span><span class="wbs-wiz-side-name">杨帆纳海</span><span class="wbs-wiz-side-count">15 条</span></div><div class="wbs-wiz-side-stat">独有 <b>3</b> 条</div></div>' +
      '<div class="wbs-wiz-side is-target"><div class="wbs-wiz-side-head"><span class="wbs-wiz-initial">工</span><span class="wbs-wiz-side-name">工作账号</span><span class="wbs-wiz-side-count">14 条</span></div><div class="wbs-wiz-side-stat">独有 <b>2</b> 条</div></div></div>' +
      '<div class="wbs-wiz-bulk"><span class="wbs-wiz-bulk-label">批量选择</span>' +
      '<button class="wbs-sess-bbtn" type="button" data-wiz-bulk="all-both">全部都保留</button>' +
      '<button class="wbs-sess-bbtn" type="button" data-wiz-bulk="all-source">全留「杨帆纳海」</button>' +
      '<button class="wbs-sess-bbtn" type="button" data-wiz-bulk="all-target">全留「工作账号」</button>' +
      '<button class="wbs-sess-bbtn" type="button" data-wiz-bulk="reset">清空选择</button></div>' +
      '<div class="wbs-wiz-list">' + rows.map(function(r){
        var from = r.side === 'source' ? '杨帆纳海' : '工作账号';
        var cls = r.side === 'source' ? 'is-source' : 'is-target';
        return '<div class="wbs-wiz-row is-picked"><div class="wbs-wiz-row-head">' +
          '<span class="wbs-wiz-row-from ' + cls + '">' + from + '</span>' +
          '<span class="wbs-wiz-row-role">' + (r.role==='user'?'我':'AI') + '</span>' +
          '<span class="wbs-wiz-row-index">第 ' + r.index + ' 条</span></div>' +
          '<div class="wbs-wiz-row-text">' + r.text + '</div>' +
          '<div class="wbs-wiz-row-actions">' +
          '<button class="wbs-wiz-pick" type="button" data-wiz-pick="source">留「杨帆纳海」</button>' +
          '<button class="wbs-wiz-pick" type="button" data-wiz-pick="target">留「工作账号」</button>' +
          '<button class="wbs-wiz-pick active" type="button" data-wiz-pick="both">都留</button></div></div>';
      }).join('') + '</div>' +
      '<div class="wbs-wiz-preview"><div class="wbs-wiz-preview-main">合并后共 <b>22</b> 条消息' +
      '<span class="wbs-wiz-preview-sub">（共同 12 + 保留 10）</span></div>' +
      '<div class="wbs-wiz-preview-warn">有 5 处选择「都留」，合并后可能出现重复内容，请检查后再继续。</div></div>';
    foot.innerHTML = '<span class="wbs-wiz-progress"><b>已全部选择</b></span>' +
      '<span class="wbs-wiz-foot-actions"><button class="wbs-modal-btn" type="button" data-wiz-act="cancel">取消</button>' +
      '<button class="wbs-modal-btn wbs-modal-ok" type="button" data-wiz-act="apply">应用并统一两侧</button></span>';
    var d = document.querySelector('.wbs-wiz-dialog').getBoundingClientRect();
    return { dialogW: Math.round(d.width), dialogH: Math.round(d.height), rows: body.querySelectorAll('.wbs-wiz-row').length };
  })()`);
  console.log(JSON.stringify(injected));

  await wait(400);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(__dirname + '/.ui-wizard.png', Buffer.from(shot.result.data, 'base64'));
  console.log('截图已保存 tools/.ui-wizard.png');

  await evaluate(`(function(){
    var m = document.querySelector('#wbs-wiz-modal'); if (m) m.style.display='none';
    window.localStorage.removeItem('wbs.panel.geometry.v1');
  })()`);
  ws.close();
}
main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
