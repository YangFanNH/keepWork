#!/usr/bin/env node
'use strict';
/**
 * 宣传页截图采集（只读，不改任何持久数据）
 *
 * 为什么要有这个脚本：site/ 的落地页需要面板四页签的真实截图，而截图里
 * 必然带账号昵称、手机号、真实会话标题。手工截图 + 手工打码既不可复现，
 * 也容易漏；下次改版还得重来一遍。这里把「打开面板 → 打码 → 隔离宿主背景 →
 * 按面板实际几何裁切截图 → 还原」固化成一条命令。
 *
 * 设计约束（改动前先读）：
 *   1. 只走本机回环 CDP：不写 %APPDATA%、不碰会话库、不发任何网络请求。
 *      所有改动都是页面 DOM 上的临时替换，结束会写回原文。
 *   2. 打码是**通用规则**，不是硬编码某个账号：任何机器上跑都只会得到
 *      「账号 A / 账号 B」「155****2810」「需求梳理与方案对比」这类占位值，
 *      因此本文件可以安全入库，不含任何个人信息。
 *   3. 宿主背景用一层 <style> 隐藏（display:none），比逐个改 visibility 稳：
 *      React 重渲染也不会把它改回来，而且不会让宿主布局回流。结束移除 style 即还原。
 *   4. 截图裁切按面板真实几何算，四周留 56px 给 box-shadow（0 20px 60px）。
 *   5. 中途失败也要还原：宿主界面若停在隐藏状态，用户只能重启客户端。
 *
 * 用法：
 *   node tools/capture-site-shots.js                        # 输出到 output/site-shots/
 *   node tools/capture-site-shots.js --out output/shots     # 指定目录
 *   node tools/capture-site-shots.js --port 9222            # 指定 CDP 端口
 *   node tools/capture-site-shots.js --scale 2              # 2x（默认）
 *   node tools/capture-site-shots.js --tab account          # 只截某几个页签
 *
 * 前置条件：WorkBuddy 正在运行、keepWork 已注入（面板能正常打开）。
 * 产物为 PNG，落地页用的 WebP 由 docs/宣传页方案-20261219.md 里的命令转换。
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const argValue = (name, fallback) => {
  const at = argv.indexOf(name);
  return at >= 0 && argv[at + 1] && !argv[at + 1].startsWith('--') ? argv[at + 1] : fallback;
};
const argList = (name) => {
  const out = [];
  argv.forEach((item, i) => { if (item === name && argv[i + 1] && !argv[i + 1].startsWith('--')) out.push(argv[i + 1]); });
  return out;
};

const OUT_DIR = path.resolve(ROOT, argValue('--out', path.join('output', 'site-shots')));
const SCALE = Number(argValue('--scale', '2')) || 2;
const ONLY = argList('--tab');
// 面板 box-shadow 是 0 20px 60px，左右与顶部留 56 才不切边；
// 底部多留一截，用来放连拍气泡（气泡落在面板外沿下方）
const SHADOW_PAD = 56;
const SHADOW_PAD_BOTTOM = 104;

/** CDP 端口：命令行 > %APPDATA%/keepWork/cdp-port.json > 9222 */
function resolvePort() {
  const explicit = argValue('--port', null);
  if (explicit) return Number(explicit);
  try {
    const home = process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming');
    const port = JSON.parse(fs.readFileSync(path.join(home, 'keepWork', 'cdp-port.json'), 'utf8')).port;
    if (Number(port) > 0) return Number(port);
  } catch { /* 回落到默认端口 */ }
  return 9222;
}

/**
 * 舞台样式：隐藏宿主、给 body 铺一层柔和底色。
 * 用 display:none 而不是 visibility:hidden —— 后者仍参与绘制，截图会慢一个数量级。
 */
const STAGE_CSS = [
  'body > *:not(.wbs-root){display:none !important;}',
  'html,body{background:linear-gradient(152deg,#eff4ff 0%,#e7eeff 46%,#e2eaff 100%) !important;}',
  'body{background-attachment:fixed !important;}',
  '*,*::before,*::after{animation:none !important;transition:none !important;scroll-behavior:auto !important;}',
].join('\n');

const STAGE_SCRIPT = `(function () {
  var style = document.getElementById('pub-stage-style');
  if (!style) {
    style = document.createElement('style');
    style.id = 'pub-stage-style';
    document.head.appendChild(style);
  }
  style.textContent = ${JSON.stringify(STAGE_CSS)};
  return true;
})()`;

const RESTORE_SCRIPT = `(function () {
  var style = document.getElementById('pub-stage-style');
  if (style) style.remove();
  // 文本打码写回原文（React 若已重渲染过，节点可能已被换掉，那就本来就干净）
  var list = (window.__pubMasks || []);
  for (var i = 0; i < list.length; i++) {
    try {
      if (list[i].attr) list[i].el.setAttribute(list[i].attr, list[i].value);
      else list[i].el.textContent = list[i].text;
    } catch (e) { /* 节点已被移除 */ }
  }
  window.__pubMasks = [];
  Array.prototype.forEach.call(document.querySelectorAll('[data-pub-bubble]'), function (el) { el.remove(); });
  return true;
})()`;

/**
 * 打码：所有替换值都是占位常量，与真实账号无关。
 * 把原文记进 window.__pubMasks，结束后写回。
 */
const MASK_SCRIPT = `(function () {
  var root = document.querySelector('.wbs-root');
  if (!root) return { masked: 0, accounts: 0 };
  var GENERIC_NAMES = ['账号 A', '账号 B', '账号 C', '账号 D'];
  var GENERIC_TITLES = [
    '需求梳理与方案对比', '接口联调记录', '发布前自检清单', '数据口径对齐',
    '脚本批量重命名', '文档整理与归档', '构建失败排查', '多环境配置核对'
  ];
  var GENERIC_SPACES = ['空间 项目/子项目 A', '空间 团队/资料', '空间 仓库示例', '空间 归档/旧版本'];
  var store = window.__pubMasks = window.__pubMasks || [];
  var masked = 0;

  function setText(el, text) {
    if (!el) return;
    var now = (el.textContent || '').trim();
    if (!now || now === text) return;
    store.push({ el: el, text: el.textContent });
    el.textContent = text;
    masked += 1;
  }

  // 1) 账号昵称：名称映射，保证同一账号处处显示同一代号。
  //    注意必须改 .wbs-name 这个 span，不能改外层 <button>——那会把编辑铅笔图标一起清掉。
  var nameMap = {};
  var seq = 0;
  Array.prototype.forEach.call(root.querySelectorAll('.wbs-account-name .wbs-name'), function (el) {
    var raw = (el.textContent || '').trim();
    if (!raw) return;
    if (!(raw in nameMap)) nameMap[raw] = GENERIC_NAMES[seq++ % GENERIC_NAMES.length];
    setText(el, nameMap[raw]);
  });

  // 2) 手机号：整段隐藏（不留前三后四，避免被反查）
  Array.prototype.forEach.call(root.querySelectorAll('.wbs-phone-cell .wbs-val'), function (el) {
    var text = (el.textContent || '').trim();
    if (!/^1\\d{10}$/.test(text)) return;
    setText(el, '•••••••••••');
  });

  // 3) 会话标题 / 空间名 / 账号色点首字
  Array.prototype.forEach.call(root.querySelectorAll('.wbs-sess-title'), function (el, i) {
    setText(el, GENERIC_TITLES[i % GENERIC_TITLES.length]);
  });
  Array.prototype.forEach.call(root.querySelectorAll('.wbs-sess-group-name'), function (el, i) {
    setText(el, GENERIC_SPACES[i % GENERIC_SPACES.length]);
  });
  var initialMap = {};
  Array.prototype.forEach.call(root.querySelectorAll('.wbs-sess-acct-initial'), function (el) {
    var raw = (el.textContent || '').trim();
    if (!raw) return;
    if (!(raw in initialMap)) initialMap[raw] = String.fromCharCode(65 + Object.keys(initialMap).length);
    setText(el, initialMap[raw]);
  });

  // 4) 工作目录：会带出本机用户名与真实项目名，必须换掉
  Array.prototype.forEach.call(root.querySelectorAll('.wbs-sess-cwd'), function (el, i) {
    setText(el, ['项目/示例目录', '团队/资料', '仓库/示例', '归档/旧版本'][i % 4]);
  });

  // 5) 账号筛选下拉的选项文本也是昵称
  Array.prototype.forEach.call(root.querySelectorAll('.wbs-sess-select option'), function (opt) {
    var raw = (opt.textContent || '').trim();
    if (!raw || raw === '全部账号') return;
    if (!(raw in nameMap)) nameMap[raw] = GENERIC_NAMES[seq++ % GENERIC_NAMES.length];
    store.push({ el: opt, text: opt.textContent });
    opt.textContent = nameMap[raw];
  });

  // 6) title 属性里藏着昵称、真实标题与绝对路径——截图看不见，但没必要留着
  Array.prototype.forEach.call(root.querySelectorAll('[title]'), function (el) {
    var value = el.getAttribute('title');
    if (!value) return;
    store.push({ attr: 'title', el: el, value: value });
    el.setAttribute('title', '');
  });

  // 7) 额度数字：换成中性值，避免暴露个人用量
  Array.prototype.forEach.call(root.querySelectorAll('.wbs-credit-left, .wbs-credit-total'), function (el, i) {
    setText(el, i % 2 === 0 ? '1,200.00' : '860.00');
  });
  var statSeed = ['2', '2,060.00'];
  Array.prototype.forEach.call(root.querySelectorAll('.wbs-acct-stat'), function (el, i) {
    if (i < statSeed.length) setText(el, statSeed[i]);
  });

  return { masked: masked, accounts: Object.keys(nameMap).length };
})()`;

const BUBBLE_SCRIPT = (text) => `(function () {
  var panel = document.querySelector('.wbs-root .wbs-panel');
  if (!panel) return false;
  var r = panel.getBoundingClientRect();
  var d = document.createElement('div');
  d.setAttribute('data-pub-bubble', '1');
  // 放在面板下沿之外（正好落在留白的 56px 阴影区里），不会盖住任何内容
  d.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;' +
    'left:' + (r.left + 24) + 'px;top:' + (r.top + r.height + 12) + 'px;' +
    'padding:9px 15px;border-radius:999px;letter-spacing:.2px;' +
    'background:linear-gradient(135deg,#4c8dff,#1e3fa8);color:#fff;' +
    'font:600 13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;' +
    'box-shadow:0 10px 28px rgba(30,63,168,.38)';
  d.textContent = ${JSON.stringify(text)};
  // 必须挂在 .wbs-root 里：舞台样式会把 body 的其它直属子节点 display:none 掉
  document.querySelector('.wbs-root').appendChild(d);
  return true;
})()`;

/**
 * prepare：进入页签后、打码前的准备动作（尽量少动，只把要展示的口径调对）。
 * 会话页要「全部账号 + 按账号分组」，否则只会显示当前账号，讲不出多账号的故事。
 */
const SHOTS = [
  { tab: 'account', file: 'panel-accounts', bubble: '两个账号 · 额度各算各的' },
  {
    tab: 'sessions',
    file: 'panel-sessions',
    bubble: '按账号分组 · 会话双向同步',
    prepare: `(function () {
      var pane = document.querySelector('.wbs-pane.active');
      var select = pane.querySelector('.wbs-sess-select');
      if (select) {
        select.value = '*';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
      var segs = Array.prototype.slice.call(pane.querySelectorAll('.wbs-sess-seg-btn'));
      var byAccount = segs.filter(function (b) { return b.textContent.trim() === '按账号'; })[0];
      if (byAccount && !byAccount.classList.contains('active')) byAccount.click();
      return true;
    })()`,
  },
  { tab: 'enhance', file: 'panel-enhance', bubble: null },
  { tab: 'about', file: 'panel-about', bubble: null },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function connect(port) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page' && /index\.html/.test(t.url || ''));
  if (!page) throw new Error(`在 127.0.0.1:${port} 上找不到 WorkBuddy 页面；宿主没起或没带 CDP？`);

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} 超时`)); }, 30000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.result && res.result.exceptionDetails) {
      throw new Error(`页面内执行失败: ${JSON.stringify(res.result.exceptionDetails).slice(0, 300)}`);
    }
    return res.result && res.result.result ? res.result.result.value : undefined;
  };
  return { ws, send, evaluate };
}

async function ensurePanelOpen(send, evaluate) {
  const open = await evaluate(`(function () {
    var p = document.querySelector('.wbs-panel');
    return !!p && getComputedStyle(p).display !== 'none';
  })()`);
  if (open) return false;
  const fab = await evaluate(`(function () {
    var f = document.querySelector('.wbs-fab');
    if (!f) return null;
    var r = f.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
  if (!fab) throw new Error('找不到悬浮球（.wbs-fab），无法打开面板');
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', {
      type, x: fab.x, y: fab.y,
      button: type === 'mouseMoved' ? 'none' : 'left',
      buttons: type === 'mousePressed' ? 1 : 0,
      clickCount: type === 'mouseMoved' ? 0 : 1,
    });
  }
  await sleep(1000);
  return true;
}

async function main() {
  const port = resolvePort();
  const { ws, send, evaluate } = await connect(port);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const opened = await ensurePanelOpen(send, evaluate);
  const shotted = [];
  try {
    // 上一次异常中断可能留下气泡或舞台样式，先清一遍再开工
    await evaluate(RESTORE_SCRIPT).catch(() => {});
    // 舞台样式先套上：气泡只在 .wbs-root 内可见，如果不先隔离，气泡会被盖住
    await evaluate(STAGE_SCRIPT);
    // 2x 设备像素比：Panel 是 960 宽的 CSS 像素，输出 1920 宽，落地页里再缩回 960 显示
    const viewport = await evaluate('({ w: window.innerWidth, h: window.innerHeight })');
    await send('Emulation.setDeviceMetricsOverride', {
      width: viewport.w, height: viewport.h, deviceScaleFactor: SCALE, mobile: false,
    });
    await sleep(400);

    const shots = ONLY.length ? SHOTS.filter((s) => ONLY.includes(s.tab)) : SHOTS;
    for (const shot of shots) {
      const clicked = await evaluate(`(function () {
        var btn = document.querySelector('.wbs-tab[data-tab="${shot.tab}"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      if (!clicked) { console.warn(`  ! 跳过 ${shot.tab}：找不到对应页签`); continue; }
      await sleep(1500); // 等这一页的数据渲染完（会话页要拉列表）
      if (shot.prepare) {
        await evaluate(shot.prepare);
        await sleep(900);
      }

      // 上一轮截图后 RESTORE_SCRIPT 把舞台样式撤掉了，每轮必须重新套一次
      await evaluate(STAGE_SCRIPT);
      const mask = await evaluate(MASK_SCRIPT);
      if (shot.bubble) {
        await evaluate(BUBBLE_SCRIPT(shot.bubble));
        await evaluate(STAGE_SCRIPT);
      }
      await sleep(350);

      const rect = await evaluate(`(function () {
        var p = document.querySelector('.wbs-root .wbs-panel');
        var r = p.getBoundingClientRect();
        return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
      })()`);
      const res = await send('Page.captureScreenshot', {
        format: 'png',
        clip: {
          x: Math.max(0, rect.x - SHADOW_PAD),
          y: Math.max(0, rect.y - SHADOW_PAD),
          width: rect.width + SHADOW_PAD * 2,
          height: rect.height + SHADOW_PAD + SHADOW_PAD_BOTTOM,
          scale: 1,
        },
        captureBeyondViewport: true,
      });
      const file = path.join(OUT_DIR, `${shot.file}.png`);
      fs.writeFileSync(file, Buffer.from(res.result.data, 'base64'));
      shotted.push({ file, tab: shot.tab, rect });
      console.log(`  ✓ ${path.basename(file)}  ${rect.width}×${rect.height} → ${rect.width * SCALE}×${rect.height * SCALE}  打码 ${mask ? mask.masked : 0} 处`);
      await evaluate(RESTORE_SCRIPT);
    }
  } finally {
    await evaluate(RESTORE_SCRIPT).catch(() => {});
    await send('Emulation.clearDeviceMetricsOverride').catch(() => {});
    if (opened) {
      await evaluate(`(function () { var b = document.querySelector('.wbs-btn-close'); if (b) b.click(); return true; })()`).catch(() => {});
    }
    ws.close();
  }

  console.log(`\n产物目录：${OUT_DIR}（${shotted.length} 张 @${SCALE}x）`);
  return shotted;
}

main().catch((err) => {
  console.error('采集失败：', err && err.message ? err.message : err);
  process.exit(1);
});
