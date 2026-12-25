#!/usr/bin/env node
'use strict';
/**
 * 悬浮球防放大回归（2026-12-25 换方案重做）。
 *
 * 历史回顾：
 * - 37d295b：img 补 width/height=72，把 1024px 闪帧压成 72px，但仍在闪；
 * - c08ad0e：root 先内联 visibility:hidden，轮询 cs.position==='fixed' && cs.transform!=='none'
 *   后一次性撤掉隐藏。问题：
 *     1) 尺寸结构仍是 72px × scale(0.5)，transform 未生效/被覆盖/正在过渡就放大一倍；
 *     2) none → scale(0.5) 过渡第一帧 transform 就是 matrix(0.999,...)，!== 'none' 立即命中，
 *        提前撤掉隐藏，把「大 → 小」的 0.22s 过渡播给用户；
 *     3) 只守首次挂载，切号/切主题替换 <head> 样式表或 root 重挂到 body 时完全无保护。
 *
 * 本测试不做纯字符串断言：从 inject.js 抽出真实的 createFabSizeGuard 与 createFabQuietMode
 * 在模拟 DOM / CSS 优先级 / transition-origin 环境中执行，验证：
 *   1. 原生 36×36 无 scale 布局 + 内联 !important 挡住宿主后到的普通与 !important 样式；
 *   2. 模拟连内联 !important 都压不住的活动动画（transition/animation origin）把渲染框拉大时，
 *      任何一帧只要 fab 处于可见状态，logo 实测包围盒就必须是 36×36（先藏再修、修好才显示）；
 *   3. root 只在面板样式就绪后解除初始隐藏（2.5s 兜底只放开 root，不放水 fab 尺寸）；
 *   4. 切号/切主题常见的 <head> 替换、#wbs-style 被摘、root 被摘下重挂、.hidden 开关、吸边平移
 *      全流程不出现非 36px 可见帧；
 *   5. 守护写内联样式幂等，不会自触发 MutationObserver 死循环；destroy 彻底清理。
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'scripts', 'inject.js'), 'utf8');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

function extractFunction(needle) {
  const start = source.indexOf(needle);
  if (start < 0) throw new Error('找不到函数: ' + needle);
  const braceStart = source.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error('函数没有闭合: ' + needle);
}

const guardSource = extractFunction('function createFabSizeGuard(options)');
const quietSource = extractFunction('function createFabQuietMode(options)');

function createEnvironment(options) {
  const opts = options || {};
  const env = {
    vw: 1440,
    vh: 900,
    styleConnected: opts.styleConnected !== false,
    panelShown: false,
    hostLogoCss: {},      // 外部 <style> 对 .wbs-fab-logo / img 的规则（非 !important）
    hostButtonCss: {},    // 外部对 button 的规则
    hostFabCss: {},       // 外部对 .wbs-fab 的规则
    forcedFabScale: 1,    // 模拟 transition/animation origin 强制的父级缩放（内联 !important 也压不住）
    writeCount: 0,
    mutationLog: [],
    timeouts: new Map(),
    intervals: new Map(),
    nextTimerId: 1,
    observers: [],
    rafs: [],
  };

  function makeStyle(node) {
    const map = Object.create(null);
    const api = {
      setProperty(prop, value, priority) {
        map[prop] = { value: String(value), priority: priority || '' };
        if (prop.indexOf('--') !== 0 && /^[a-zA-Z]+$/.test(prop)) api[prop] = String(value);
        env.writeCount += 1;
        env.mutationLog.push({ node: node._name, prop, value: String(value), priority: priority || '' });
        // 模拟浏览器把 style 属性变化排队给 MutationObserver
        if (node._attrObserver) node._attrObserver.queue.push({ target: node, type: 'attributes', attributeName: 'style' });
      },
      getPropertyValue(prop) {
        if (map[prop]) return map[prop].value;
        if (typeof api[prop] === 'string') return api[prop];
        return '';
      },
      getPropertyPriority(prop) {
        return map[prop] ? map[prop].priority : '';
      },
      removeProperty(prop) {
        const old = map[prop] ? map[prop].value : (api[prop] || '');
        delete map[prop];
        if (prop.indexOf('--') !== 0 && /^[a-zA-Z]+$/.test(prop)) api[prop] = '';
        if (node._attrObserver) node._attrObserver.queue.push({ target: node, type: 'attributes', attributeName: 'style' });
        return old;
      },
      _map: map,
      right: '',
      bottom: '',
      left: '',
      top: '',
    };
    return api;
  }

  function makeNode(name, tagName) {
    const classes = new Set();
    const attrs = Object.create(null);
    const node = {
      _name: name,
      tagName: (tagName || 'div').toUpperCase(),
      children: [],
      parentNode: null,
      isConnected: false,
      _attrObserver: null,
      style: null,
      classList: {
        add(...names) {
          names.forEach((n) => classes.add(n));
          if (node._attrObserver) node._attrObserver.queue.push({ target: node, type: 'attributes', attributeName: 'class' });
        },
        remove(...names) {
          names.forEach((n) => classes.delete(n));
          if (node._attrObserver) node._attrObserver.queue.push({ target: node, type: 'attributes', attributeName: 'class' });
        },
        contains(n) { return classes.has(n); },
        toggle(n, force) {
          const next = force === undefined ? !classes.has(n) : !!force;
          if (next) classes.add(n); else classes.delete(n);
          if (node._attrObserver) node._attrObserver.queue.push({ target: node, type: 'attributes', attributeName: 'class' });
          return next;
        },
      },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
      appendChild(child) {
        if (child.parentNode) {
          child.parentNode.children = child.parentNode.children.filter((c) => c !== child);
        }
        child.parentNode = node;
        node.children.push(child);
        setConnected(child, isNodeConnected(node));
        if (node._childObserver) node._childObserver.queue.push({ type: 'childList', addedNodes: [child] });
        return child;
      },
      remove() {
        if (node.parentNode) {
          const p = node.parentNode;
          p.children = p.children.filter((c) => c !== node);
          node.parentNode = null;
          setConnected(node, false);
          if (p._childObserver) p._childObserver.queue.push({ type: 'childList', removedNodes: [node] });
        }
      },
    contains(target) {
      if (!target) return false;
      if (target === node) return true;
      return node.children.some((c) => c.contains(target));
    },
    querySelector(sel) {
      return queryAll(node, sel)[0] || null;
    },
      getBoundingClientRect() {
        // 按当前真实 inline 计算模型尺寸（供 fab 等使用）
        const w = parseFloat(node.style.getPropertyValue('width')) || 0;
        const h = parseFloat(node.style.getPropertyValue('height')) || 0;
        return { width: w, height: h, top: 0, left: 0, right: w, bottom: h };
      },
    };
    node.style = makeStyle(node);
    return node;
  }

  function setConnected(node, value) {
    node.isConnected = value;
    node.children.forEach((c) => setConnected(c, value));
  }

  function isNodeConnected(node) {
    let cur = node;
    while (cur && cur.parentNode) cur = cur.parentNode;
    return cur === doc.documentElement;
  }

  function matches(node, sel) {
    if (sel[0] === '.') return node.classList.contains(sel.slice(1));
    return node.tagName === sel.toUpperCase();
  }

  function queryAll(node, sel) {
    const out = [];
    for (const child of node.children) {
      if (matches(child, sel)) out.push(child);
      out.push(...queryAll(child, sel));
    }
    return out;
  }

  class MockObserver {
    constructor(cb) {
      this.cb = cb;
      this.queue = [];
      this.disconnected = false;
      this.targets = [];
      env.observers.push(this);
    }
    observe(target, opts) {
      // 与浏览器一致：disconnect() 后再次 observe() 会重新激活同一个 MutationObserver
      this.disconnected = false;
      if (!this.targets.some((t) => t.target === target)) this.targets.push({ target, opts });
      if (opts && opts.attributes) target._attrObserver = this;
      if (opts && opts.childList) target._childObserver = this;
    }
    disconnect() {
      this.disconnected = true;
      this.queue = [];
      for (const node of [root, fab, logo, button, doc.head, doc.documentElement]) {
        if (!node) continue;
        if (node._attrObserver === this) node._attrObserver = null;
        if (node._childObserver === this) node._childObserver = null;
      }
      this.targets = [];
    }
    takeRecords() {
      const q = this.queue.slice();
      this.queue = [];
      return q;
    }
    flush() {
      if (this.disconnected || this.queue.length === 0) return;
      // 与浏览器一致：回调拿到非空记录快照，然后回调内若再产生新记录会排到下一轮微任务。
      let rounds = 0;
      while (!this.disconnected && this.queue.length > 0 && rounds < 20) {
        const batch = this.queue.splice(0, this.queue.length);
        this.cb(batch);
        rounds += 1;
      }
      if (rounds >= 20) throw new Error('MutationObserver 疑似自触发死循环（超过 20 轮未收敛）');
    }
  }

  class MockResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      env.ro = this;
    }
    observe() {}
    disconnect() { this.disconnected = true; }
    trigger() { if (!this.disconnected) this.cb([]); }
  }

  const doc = {
    documentElement: makeNode('html', 'html'),
    head: null,
    body: makeNode('body', 'body'),
    getElementById(id) {
      const all = [doc.head, doc.body].filter(Boolean);
      for (const rootNode of all) {
        const stack = [rootNode];
        while (stack.length) {
          const n = stack.pop();
          if (n.getAttribute('id') === id) return n;
          stack.push(...n.children);
        }
      }
      return null;
    },
  };
  doc.head = makeNode('head', 'head');
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  setConnected(doc.head, true);
  setConnected(doc.body, true);

  const root = makeNode('root');
  root.classList.add('wbs-root');
  const fab = makeNode('fab');
  fab.classList.add('wbs-fab');
  const button = makeNode('button', 'button');
  button.classList.add('button', 'up');
  const logo = makeNode('logo', 'img');
  logo.classList.add('wbs-fab-logo');
  logo.setAttribute('width', opts.logoAttrWidth || '36');
  logo.setAttribute('height', opts.logoAttrHeight || '36');
  const click = makeNode('click');
  click.classList.add('click');
  click.appendChild(button);
  button.appendChild(logo);
  fab.appendChild(click);
  const panel = makeNode('panel');
  panel.classList.add('wbs-panel');
  root.appendChild(fab);
  root.appendChild(panel);

  const styleNode = makeNode('wbs-style', 'style');
  styleNode.setAttribute('id', 'wbs-style');
  if (env.styleConnected) doc.head.appendChild(styleNode);
  setConnected(styleNode, env.styleConnected);

  // 模拟 CSS 级联：外部普通规则 < 外部 !important < 内联普通 < 内联 !important；
  // 但 CSS transition/animation 运行期间属于 transition/animation origin，高于内联 !important。
  function cascadeProp(node, hostRules, prop, defaultValue) {
    const inlineVal = node.style.getPropertyValue(prop);
    const inlinePrio = node.style.getPropertyPriority(prop);
    const host = hostRules && hostRules[prop];
    if (inlineVal && inlinePrio === 'important') return inlineVal;
    if (host && host.value !== undefined && (host.important || !inlineVal)) return host.value;
    if (inlineVal) return inlineVal;
    return defaultValue;
  }

  function getComputedStyle(node) {
    if (node === panel) {
      return {
        position: env.styleConnected ? 'fixed' : 'static',
        display: env.panelShown ? 'flex' : (env.styleConnected ? 'none' : 'block'),
      };
    }
    if (node === fab) {
      let display = cascadeProp(fab, env.hostFabCss, 'display', 'block');
      if (fab.classList.contains('hidden') || fab.classList.contains('is-area-hidden')) display = 'none';
      return {
        position: cascadeProp(fab, env.hostFabCss, 'position', 'static'),
        display,
        getPropertyValue(prop) { return fab.style.getPropertyValue(prop); },
      };
    }
    return {
      position: 'static',
      display: 'block',
      getPropertyValue(prop) { return node.style.getPropertyValue(prop); },
    };
  }

  logo.getBoundingClientRect = function () {
    // 1) 固有尺寸：HTML width/height 属性，缺失时退回 SVG 固有 1024
    let w = parseFloat(logo.getAttribute('width')) || 1024;
    let h = parseFloat(logo.getAttribute('height')) || 1024;
    // 2) 外部 CSS（仅当内联 !important 不存在时生效）
    const hostW = env.hostLogoCss.width && env.hostLogoCss.width.value;
    const hostH = env.hostLogoCss.height && env.hostLogoCss.height.value;
    const inlineW = logo.style.getPropertyValue('width');
    const inlineH = logo.style.getPropertyValue('height');
    const inlineWPrio = logo.style.getPropertyPriority('width');
    const inlineHPrio = logo.style.getPropertyPriority('height');
    if (hostW && !(inlineW && inlineWPrio === 'important')) w = parseFloat(hostW);
    if (hostH && !(inlineH && inlineHPrio === 'important')) h = parseFloat(hostH);
    if (inlineW && inlineWPrio === 'important') w = parseFloat(inlineW);
    if (inlineH && inlineHPrio === 'important') h = parseFloat(inlineH);
    // 3) transform / 独立 scale：外部规则（内联 !important 可压普通外部 transform，但压不住活动动画）
    let scale = 1;
    const hostTransform = env.hostLogoCss.transform && env.hostLogoCss.transform.value;
    if (hostTransform && hostTransform.indexOf('scale(') >= 0 && logo.style.getPropertyPriority('transform') !== 'important') {
      const m = hostTransform.match(/scale\(([\d.]+)\)/);
      if (m) scale *= parseFloat(m[1]);
    }
    const inlineLogoTransform = logo.style.getPropertyValue('transform');
    if (inlineLogoTransform && inlineLogoTransform.indexOf('scale(') >= 0) {
      const m = inlineLogoTransform.match(/scale\(([\d.]+)\)/);
      if (m) scale *= parseFloat(m[1]);
    }
    if (env.forcedFabScale !== 1) scale *= env.forcedFabScale;
    w *= scale;
    h *= scale;
    return { width: w, height: h, top: 0, left: 0, right: w, bottom: h };
  };

  const win = {
    innerWidth: env.vw,
    innerHeight: env.vh,
    getComputedStyle,
  };

  // 「用户实际看到」判定：祖先链 visibility 均非 hidden 且自身 display 非 none。
  function isVisibleToUser() {
    if (!root.isConnected || !fab.isConnected) return false;
    const rootVis = root.style.getPropertyValue('visibility');
    const fabVis = fab.style.getPropertyValue('visibility');
    if (rootVis === 'hidden' || fabVis === 'hidden') return false;
    const cs = getComputedStyle(fab);
    if (cs.display === 'none') return false;
    return true;
  }

  function assertNeverBigVisible(label, sink) {
    if (isVisibleToUser()) {
      const rect = logo.getBoundingClientRect();
      const ok = Math.abs(rect.width - 36) <= 0.5 && Math.abs(rect.height - 36) <= 0.5;
      sink.push({ label, w: rect.width, h: rect.height, ok });
      return ok;
    }
    return true;
  }

  function fireMutations() {
    for (const obs of env.observers) obs.flush();
  }

  return {
    env, doc, root, fab, logo, button, panel, styleNode, win,
    MockObserver, MockResizeObserver,
    isVisibleToUser, assertNeverBigVisible, fireMutations, setConnected,
    makeNode, queryAll,
  };
}

function makeGuard(h, extra) {
  const o = Object.assign({
    root: h.root,
    fab: h.fab,
    logo: h.logo,
    panel: h.panel,
    styleNode: h.styleNode,
    document: h.doc,
    window: h.win,
    MutationObserver: h.MockObserver,
    ResizeObserver: h.MockResizeObserver,
    setInterval: (fn, ms) => { const id = h.env.nextTimerId++; h.env.intervals.set(id, { fn, ms }); return id; },
    clearInterval: (id) => { h.env.intervals.delete(id); },
    setTimeout: (fn, ms) => { const id = h.env.nextTimerId++; h.env.timeouts.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { h.env.timeouts.delete(id); },
  }, extra || {});
  const factory = new Function(guardSource + '\nreturn createFabSizeGuard;');
  return factory()(o);
}

function runTimeout(h, ms) {
  for (const [id, t] of Array.from(h.env.timeouts.entries())) {
    if (t.ms === ms) {
      h.env.timeouts.delete(id);
      t.fn();
    }
  }
}

console.log('场景 1：启动时样式表晚到 + 原生 36 无 scale（不再有 1024/72 闪帧与过渡首帧放大）');
{
  const h = createEnvironment({ styleConnected: false });
  h.root.style.setProperty('visibility', 'hidden');
  h.doc.body.appendChild(h.root);
  const guard = makeGuard(h);
  check('样式表未就绪时 root 仍内联隐藏（连未排版的 panel 也不画出）',
    h.root.style.getPropertyValue('visibility') === 'hidden' &&
    h.root.style.getPropertyPriority('visibility') === 'important');
  check('即便样式表未就绪，fab 也被内联钉死在 36×36（不靠 scale(0.5)）',
    h.logo.getBoundingClientRect().width === 36 && h.logo.getBoundingClientRect().height === 36 &&
    h.fab.style.getPropertyValue('transform') === 'none');
  h.env.styleConnected = true;
  h.doc.head.appendChild(h.styleNode);
  h.setConnected(h.styleNode, true);
  h.fireMutations();
  check('样式表挂载且 panel 计算样式 position:fixed 后，root 自动解除隐藏',
    h.root.style.getPropertyValue('visibility') === '');
  check('解锁后 fab 可见且实测恰好 36×36',
    h.isVisibleToUser() && h.logo.getBoundingClientRect().width === 36 && h.logo.getBoundingClientRect().height === 36);

  // 模拟旧方案真正出事的场景：外部样式试图让 fab transform 从 none 过渡，或改写 logo 尺寸
  h.env.hostLogoCss = { width: { value: '144px' }, height: { value: '144px' } };
  h.env.hostButtonCss = { transform: { value: 'scale(3)' } };
  h.env.hostFabCss = { transform: { value: 'scale(2)' } };
  h.fireMutations();
  h.env.ro.trigger();
  check('宿主后插入覆盖样式（img 144px、button scale(3)、fab scale(2)）全部被内联 !important 压住，无闪帧',
    h.isVisibleToUser() && h.logo.getBoundingClientRect().width === 36 && h.logo.getBoundingClientRect().height === 36);
  guard.destroy();
}

console.log('场景 2：活动动画期（transition/animation origin 高于 !important）也绝不让大图标上屏');
{
  const h = createEnvironment({ styleConnected: true });
  h.doc.body.appendChild(h.root);
  const guard = makeGuard(h);
  const samples = [];
  check('正常态初始可见且 36×36', h.assertNeverBigVisible('init', samples) && samples[0].ok && h.isVisibleToUser());

  // 模拟外部 CSS 动画强制在 fab 上缩放（内联 !important 在动画运行期也压不住 transform 的情况）
  for (const scale of [1.2, 2.0, 1.6, 1.05, 1.0]) {
    h.env.forcedFabScale = scale;
    // RO 在 paint 前触发
    h.env.ro.trigger();
    h.fireMutations();
    const visible = h.isVisibleToUser();
    const w = h.logo.getBoundingClientRect().width;
    h.assertNeverBigVisible('scale=' + scale, samples);
    if (scale !== 1.0) {
      check(`外部动画强制 scale=${scale}（图标渲染宽 ${(36 * scale).toFixed(1)}px 超容差）时被当场藏住，用户看不到`,
        !visible);
    } else {
      check(`外部动画恢复 scale=${scale} 后当帧自动恢复显示且实测 36×36`,
        visible && Math.abs(w - 36) <= 0.5);
    }
  }
  check('全序列没有任何一帧在「可见但尺寸 ≠ 36」状态下绘制', samples.every((s) => s.ok));

  // 模拟过渡期间的中间态外部逻辑：持续强拉尺寸 + RO/MO 交替触发，检查可见性不变量
  let invariantHeld = true;
  for (let i = 0; i < 120; i++) {
    h.env.forcedFabScale = 1 + ((i * 37) % 80) / 40; // 在 1.0 ~ 2.975 间跳变
    if (i % 2 === 0) h.env.ro.trigger();
    else {
      // 外部脚本试图改内联 width（不带 important 或带 important）
      h.logo.style.setProperty('width', (50 + i) + 'px', i % 4 === 1 ? 'important' : '');
      h.fireMutations();
    }
    if (h.isVisibleToUser()) {
      const r = h.logo.getBoundingClientRect();
      if (Math.abs(r.width - 36) > 0.5 || Math.abs(r.height - 36) > 0.5) invariantHeld = false;
    }
  }
  h.env.forcedFabScale = 1;
  h.env.ro.trigger();
  check('120 次随机尺寸扰动 + 内联篡改中，任何可见帧的实测尺寸恒为 36×36', invariantHeld);
  check('扰动结束后自动恢复可见 36×36', h.isVisibleToUser() && h.logo.getBoundingClientRect().width === 36);
  guard.destroy();
}

console.log('场景 3：切号/切主题的高危路径（<head> 替换、#wbs-style 被摘、root 摘下重挂、面板开关）');
{
  const h = createEnvironment({ styleConnected: true });
  h.doc.body.appendChild(h.root);
  const guard = makeGuard(h);
  check('首次就绪后 root 可见', h.root.style.getPropertyValue('visibility') === '' && h.isVisibleToUser());

  // 模拟宿主切主题整体替换 <head>：#wbs-style 随旧 head 一起脱离文档
  const oldHead = h.doc.head;
  const newHead = h.makeNode('head2', 'head');
  h.doc.documentElement.appendChild(newHead);
  oldHead.remove(); // 连带 styleNode 一起 isConnected=false
  h.doc.head = newHead;
  check('head 替换瞬间 #wbs-style 确实已脱离文档（前置条件成立）', !h.styleNode.isConnected);
  h.fireMutations();
  check('#wbs-style 脱离文档后被守护自动补回（重挂 head）', h.styleNode.isConnected);
  check('head 替换过程中悬浮球实测仍是 36×36 且不会放大', h.logo.getBoundingClientRect().width === 36);

  // 模拟 preserveNativePanelMount：body 被替换，root 被摘下来 append 到新 body
  const oldBody = h.doc.body;
  const newBody = h.makeNode('body2', 'body');
  h.doc.documentElement.appendChild(newBody);
  oldBody.remove(); // root 与 fab 随之 isConnected=false
  h.doc.body = newBody;
  check('root 脱离期间不对用户显示', !h.isVisibleToUser());
  h.doc.body.appendChild(h.root);
  h.fireMutations();
  check('root 重挂到新 body 后立即可见且仍是 36×36（内联几何随节点保留）',
    h.isVisibleToUser() && h.logo.getBoundingClientRect().width === 36);

  // 面板打开（.hidden 加在 fab 上）→ 关闭面板（移除 .hidden）
  h.fab.classList.add('hidden');
  h.fireMutations();
  check('面板打开时 fab 保持隐藏（不被守护强制显示）', !h.isVisibleToUser() && h.fab.style.getPropertyValue('visibility') === 'hidden');
  h.fab.classList.remove('hidden');
  h.fireMutations();
  check('面板关闭移除 .hidden 后同批微任务恢复显示且尺寸 36×36', h.isVisibleToUser() && h.logo.getBoundingClientRect().width === 36);

  // 幂等性：稳态下再手动触发一次 check，不应产生新的 style 写入
  const before = h.env.writeCount;
  guard.check();
  check('稳态 check 幂等零写入（不会自触发 MutationObserver 死循环）', h.env.writeCount === before,
    `新增写入 ${h.env.writeCount - before} 次`);

  // 2.5s 兜底只放开 root 不放水 fab
  h.fab.classList.add('hidden');
  h.fireMutations();
  runTimeout(h, 2500);
  check('2.5s 兜底后功能隐藏类仍生效，不会被兜底强行点亮', !h.isVisibleToUser());

  guard.destroy();
  h.logo.style.setProperty('width', '300px');
  h.fireMutations();
  h.env.ro && h.env.ro.trigger();
  check('destroy 后 observer 断开、定时器清空，不再把外部写入的 300px 修回 36px',
    h.logo.style.getPropertyValue('width') === '300px' && h.env.intervals.size === 0 && h.env.timeouts.size === 0 &&
    h.env.observers.every((obs) => obs.disconnected));
}

console.log('场景 4：吸边模式（纯 translateX 无 scale）与裁剪几何精确对齐');
{
  const h = createEnvironment({ styleConnected: true });
  h.doc.body.appendChild(h.root);
  const guard = makeGuard(h);

  const listeners = [];
  const fakeWin = {
    innerWidth: 1440,
    innerHeight: 900,
  };
  const timers = [];
  const quietFactory = new Function('setTimeout', 'clearTimeout', quietSource + '\nreturn createFabQuietMode;');
  let timeoutFn = null;
  const quiet = quietFactory(
    (fn, ms) => { if (ms === 5000) timeoutFn = fn; return 1; },
    () => {}
  )({
    fab: h.fab,
    window: fakeWin,
    document: { activeElement: null },
    storage: { getItem: () => '1', setItem: () => {} },
    listen: (target, type, fn) => { listeners.push({ target, type, fn }); },
    isDragging: () => false,
    rightEdge: () => fakeWin.innerWidth,
  });

  // 用无内联 transform 锁的初态触发吸边定时器，然后让 guard 计算 transform
  timeoutFn();
  h.fireMutations();
  const shift = parseFloat(h.fab.style.getPropertyValue('--wbs-fab-quiet-shift'));
  const clip = parseFloat(h.fab.style.getPropertyValue('--wbs-fab-quiet-clip'));
  const inlineTransform = h.fab.style.getPropertyValue('transform');
  check('吸边时守护写入的 transform 是纯 translateX，不含任何 scale',
    /^translateX\([^)]+\)$/.test(inlineTransform) && inlineTransform.indexOf('scale') < 0,
    inlineTransform);
  check('吸边期间 fab 保持可见且 logo 实测包围盒仍为 36×36（平移不改变尺寸）',
    h.isVisibleToUser() && h.logo.getBoundingClientRect().width === 36);

  // 验证几何公式：默认 right=22、视口右缘 edge=1440 时，平移后图标左缘距视口右缘恰好 4px，裁切边界恰在 edge
  const fabRightAfter = fakeWin.innerWidth - 22 + shift; // fab 右边界平移后的视口 x 坐标
  const logoLeftAfter = fabRightAfter - 36;
  const clipBoundaryX = fabRightAfter - clip;
  check(`视口右缘吸边：图标平移后左缘露出的内侧宽度恰好 4px（实际 ${fakeWin.innerWidth - logoLeftAfter}px），裁切线恰在视口右缘`,
    Math.abs((fakeWin.innerWidth - logoLeftAfter) - 4) < 0.001 && Math.abs(clipBoundaryX - fakeWin.innerWidth) < 0.001,
    JSON.stringify({ shift, clip, logoLeftAfter, clipBoundaryX }));

  // 会话区右缘在窗口内部（edge=1200）
  fakeWin.innerWidth = 1440; // window 宽度不变，只是会话区右缘在 1200
  const quietInnerFactory = new Function('setTimeout', 'clearTimeout', quietSource + '\nreturn createFabQuietMode;');
  let timeoutFn2 = null;
  quietInnerFactory((fn, ms) => { if (ms === 5000) timeoutFn2 = fn; return 2; }, () => {})({
    fab: h.fab, window: fakeWin, document: { activeElement: null },
    storage: { getItem: () => '1', setItem: () => {} },
    listen: () => {}, isDragging: () => false,
    rightEdge: () => 1200,
  });
  h.fab.style.right = '22px';
  timeoutFn2();
  const shift2 = parseFloat(h.fab.style.getPropertyValue('--wbs-fab-quiet-shift'));
  const clip2 = parseFloat(h.fab.style.getPropertyValue('--wbs-fab-quiet-clip'));
  const fabRightAfter2 = fakeWin.innerWidth - 22 + shift2;
  const clipBoundaryX2 = fabRightAfter2 - clip2;
  check('窗口内部会话区右缘（1200px）吸边：裁切边界精确落在会话区右缘而不是视口外',
    Math.abs(clipBoundaryX2 - 1200) < 0.001, `clipBoundaryX=${clipBoundaryX2}`);

  guard.destroy();
  quiet.destroy();
}

console.log('场景 5：静态结构约束（旧的一次性方案与 scale(0.5) 尺寸链已移除）');
{
  check('旧 revealWhenStyled 执行体已删除', !source.includes('(function revealWhenStyled()') && !source.includes("cs.position === 'fixed' && cs.transform !== 'none'"));
  check('悬浮球 CSS 不再出现 scale(0.5)',
    !/\.wbs-fab(?:[^']*)\{[^']*scale\(0\.5\)/.test(source));
  check('悬浮球 img 固有属性为 36×36',
    source.includes('<img class="wbs-fab-logo" src="\' + WBS_LOGO + \'" width="36" height="36"'));
  check('build 内挂载 createFabSizeGuard 并注册生命周期销毁',
    /var fabSizeGuard = createFabSizeGuard\(\{[\s\S]{0,400}?registerDisposer\(function \(\) \{ fabSizeGuard\.destroy\(\); \}\);/.test(source));
}

console.log(`\n${fail ? '失败' : '通过'}：${pass} 项通过，${fail} 项失败`);
process.exit(fail ? 1 : 0);
