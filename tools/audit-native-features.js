#!/usr/bin/env node
'use strict';
/**
 * WorkBuddy 原生能力漂移 / 与 keepWork 功能重叠审计（只读探针）。
 *
 * 用途：WorkBuddy 每次升级后跑一遍，快速回答两件事：
 *   1. 原生界面新增了哪些入口/设置（与上次基线对比）；
 *   2. 原生现有能力是否已覆盖 keepWork 的某个模块（命中 OVERLAP_RULES）。
 *
 * 做法：通过本机回环 CDP 连接宿主主窗口，读取侧栏/输入栏按钮；再打开独立的原生
 *       「设置」窗口遍历各分类，记录「分类名 + 内容哈希」。不落盘任何设置正文或个人信息，
 *       基线只保存标签与哈希。运行期间会短暂打开再关闭设置窗口，不修改任何设置。
 *
 * 用法：
 *   node tools/audit-native-features.js                  # 人类可读报告（并更新本地基线）
 *   node tools/audit-native-features.js --json           # 机器可读
 *   node tools/audit-native-features.js --port 9223      # 指定调试端口
 *   node tools/audit-native-features.js --no-save        # 只报告，不更新基线
 *
 * 基线位置：%APPDATA%/keepWork/native-feature-baseline.json（本地，不入库）
 * 退出码：0 完成；2 连不上宿主或页面。
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const PORT_ARG = process.argv.indexOf('--port');
const PORT = PORT_ARG > 0 ? Number(process.argv[PORT_ARG + 1]) || 9222 : 9222;
const AS_JSON = process.argv.includes('--json');
const NO_SAVE = process.argv.includes('--no-save');

// 原生能力 -> keepWork 模块重叠规则。signals 为原生界面里应出现的词，
// 命中数量 >= minHits 就视为「原生已提供」。升级后新增规则即可覆盖新模块。
const OVERLAP_RULES = [
  {
    id: 'quiet-mode',
    retired: true,
    module: '增强 · 免打扰放行',
    native: '设置 → 安全中心（AI 智能审批 / 沙箱安全 / 文件安全 / 命令安全 / 批量删除审批 / 自动备份）',
    signals: ['AI 智能审批', '沙箱安全', '命令安全', '文件安全', '批量删除审批'],
    minHits: 3,
    advice: '原生已能逐项配置同一批沙箱策略：移除重复开关，最多保留「一键预设」并跳转原生安全中心',
  },
  {
    id: 'models',
    retired: true,
    module: '模型 · 模型清单增删改',
    native: '设置 → 模型（自定义模型 / 添加模型）',
    signals: ['自定义模型', '添加模型'],
    minHits: 2,
    advice: '基础增删改交还原生；keepWork 只保留备份/还原、CC Switch 导入、批量启停、单模型限流',
  },
  {
    id: 'themes',
    retired: true,
    module: '主题 · 主题外观 / 接管主题',
    native: '设置 → 外观（浅色 / 深色 / 跟随系统 + 主题库）',
    signals: ['全部主题', '跟随系统', '浅色', '深色'],
    minHits: 3,
    advice: '深浅色/主题切换交还原生；keepWork 保留自定义壁纸、视频壁纸、毛玻璃与文字阴影',
  },
  {
    id: 'sleep',
    retired: true,
    module: '电脑 · 休眠策略',
    native: '设置 → 通用 → 权限（允许锁屏运行 / 熄屏后保持唤醒）',
    signals: ['熄屏后保持唤醒', '允许锁屏运行'],
    minHits: 2,
    advice: '基础保持唤醒交原生；keepWork 只保留「全部会话结束后自动恢复」这类自动化增强',
  },
  {
    id: 'automation',
    retired: true,
    module: '自动化 · 普通定时任务入口',
    native: '侧栏 → 定时任务（新建 + 任务模板）',
    signals: ['定时任务'],
    minHits: 1,
    advice: '普通定时任务让位原生；keepWork 自动化重新定位为 V3 页面脚本/批量/导入导出/跨账号同步',
  },
  {
    id: 'avatar',
    retired: true,
    module: '主题 · 头像替换',
    native: '个人主页 / 账号原生头像（微信绑定）',
    signals: ['个人主页', '绑定微信', '微信'],
    minHits: 2,
    advice: '默认已改回原生头像（2.5.2）；预设 logo 仅保留为显式可选项',
  },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function baselinePath() {
  const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(base, 'keepWork', 'native-feature-baseline.json');
}

function sha(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex');
}

async function listPages(port) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  return targets.filter((t) => t.type === 'page' && /renderer\/index\.html/.test(t.url || ''));
}

// 主窗口 URL 带 wbSeedToken；设置窗口是另一个独立窗口，URL 带 colorScheme/appearanceSkin
//（两个窗口的 URL 都可能带 accountSnapshot，不能只靠它区分）。
function isSettingsPage(page) {
  return /[?&](colorScheme|appearanceSkin)=/.test(page.url || '') && !/[?&]wbSeedToken=/.test(page.url || '');
}

function findPages(pages) {
  const main = pages.find((p) => /[?&]wbSeedToken=/.test(p.url || '')) ||
    pages.find((p) => !isSettingsPage(p)) || pages[0] || null;
  const settings = pages.find((p) => isSettingsPage(p) && (!main || p.id !== main.id)) || null;
  return { main, settings };
}

async function connectTarget(page) {
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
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
    const current = ++id;
    pending.set(current, (msg) => {
      if (msg.result && msg.result.exceptionDetails) {
        const detail = msg.result.exceptionDetails;
        reject(new Error((detail.exception && detail.exception.description) || detail.text || 'request failed'));
        return;
      }
      resolve(msg.result);
    });
    ws.send(JSON.stringify({ id: current, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    return result && result.result ? result.result.value : undefined;
  };
  const fire = (expression) => {
    ws.send(JSON.stringify({ id: ++id, method: 'Runtime.evaluate', params: { expression, returnByValue: false } }));
  };
  return { ws, evaluate, send, fire };
}

async function collectMain(evaluate) {
  return evaluate(`(() => {
    const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
    const isOwn = (el) => !!(el && el.closest && el.closest('.wbs-root')) ||
      !!(el && /(^|\\s)wbs-/.test(String(el.className || ''))) ||
      !!(el && /^wbs-/.test(String(el.id || '')));
    const text = clean(document.body.innerText);
    const versionMatch = text.match(/WorkBuddy\\s+(\\d+\\.\\d+\\.\\d+)/) ||
      String(navigator.userAgent || '').match(/WorkBuddy\\/(\\d+\\.\\d+\\.\\d+)/);
    const sidebar = [...new Set(
      [...document.querySelectorAll('button.conversation-list-tab-button')]
        .filter((el) => !isOwn(el))
        .map((el) => clean(el.innerText || el.getAttribute('aria-label')))
        .filter((v) => v && v.length <= 20)
    )];
    const composerControls = [...new Set(
      [...document.querySelectorAll('div.cr-input-toolbar__right button, div.cr-input-toolbar__right [role="button"]')]
        .filter((el) => !isOwn(el))
        .map((el) => clean(el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText))
        .filter((v) => v && v.length <= 60)
    )];
    return {
      hostVersion: versionMatch ? versionMatch[1] : 'unknown',
      sidebar,
      composerControls,
      pageTitle: document.title,
    };
  })()`);
}

async function collectSettings(evaluate) {
  return evaluate(`(async () => {
    const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const settings = {};
    const modal = document.querySelector('.settings-modal, .settings-window-root');
    if (!modal) return settings;
    const navs = [...modal.querySelectorAll('.settings-navigation__item')];
    for (const nav of navs) {
      const name = clean(nav.innerText);
      if (!name) continue;
      nav.click();
      await sleep(450);
      const content = document.querySelector('.settings-modal__content');
      settings[name] = content ? clean(content.innerText) : '';
    }
    return settings;
  })()`);
}

function toBaseline(main, settings) {
  const hashes = {};
  for (const [name, content] of Object.entries(settings || {})) {
    hashes[name] = { length: String(content || '').length, hash: sha(content).slice(0, 16) };
  }
  return {
    version: main.hostVersion,
    updatedAt: new Date().toISOString(),
    sidebar: main.sidebar,
    composerControls: main.composerControls,
    settingsNav: Object.keys(settings || {}),
    settings: hashes,
  };
}

function diffArrays(prev, next) {
  const a = prev || [];
  const b = next || [];
  return { added: b.filter((x) => !a.includes(x)), removed: a.filter((x) => !b.includes(x)) };
}

function printList(title, items) {
  if (!items.length) return;
  console.log(`  ${title}:`);
  for (const item of items) console.log(`    + ${item}`);
}

async function main() {
  let pages = await listPages(PORT);
  if (!pages.length) throw new Error('找不到 WorkBuddy 页面（index.html）');
  let { main: mainPage, settings: settingsPage } = findPages(pages);
  if (!mainPage) throw new Error('找不到 WorkBuddy 主窗口');

  const mainConn = await connectTarget(mainPage);
  let mainInfo = null;
  let settingsInfo = {};
  let openedByUs = false;
  let settingsError = null;

  try {
    mainInfo = await collectMain(mainConn.evaluate);

    if (!settingsPage) {
      openedByUs = true;
      // 主窗口：打开用户菜单 → 点击「设置」。
      await mainConn.evaluate(`(async () => {
        const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
        await sleep(250);
        const trigger = document.querySelector('.user-menu-trigger-avatar');
        if (!trigger) return false;
        trigger.click();
        await sleep(600);
        const labels = [...document.querySelectorAll('.user-menu-item-label, [role="menuitem"], button, [role="button"]')]
          .filter((el) => !el.closest('.wbs-root') && clean(el.innerText) === '设置');
        const label = labels[labels.length - 1];
        const clickable = label && (label.closest('button,[role="menuitem"],li,[class*="user-menu-item"]') || label.parentElement || label);
        if (!clickable) return false;
        clickable.click();
        return true;
      })()`);
      // 设置是独立窗口目标，轮询目标列表等待它出现。
      const deadline = Date.now() + 8000;
      while (!settingsPage && Date.now() < deadline) {
        await sleep(250);
        pages = await listPages(PORT);
        settingsPage = findPages(pages).settings;
      }
      if (!settingsPage) settingsError = '设置窗口未出现';
    }

    if (settingsPage) {
      const settingsConn = await connectTarget(settingsPage);
      try {
        // 等设置导航渲染完成
        let ready = false;
        for (let i = 0; i < 24 && !ready; i++) {
          ready = await settingsConn.evaluate("!!document.querySelector('.settings-navigation__item')");
          if (!ready) await sleep(250);
        }
        settingsInfo = await collectSettings(settingsConn.evaluate);
        if (openedByUs) {
          // 独立窗口，关掉即可；点火后不等返回（窗口销毁会断上下文）。
          settingsConn.fire("(function(){var b=document.querySelector('.settings-window-close');if(b)b.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,view:window}));})()");
          await sleep(300);
        }
      } finally {
        try { settingsConn.ws.close(); } catch (_) {}
      }
    }
    if (openedByUs) {
      await mainConn.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }))");
    }
  } finally {
    try { mainConn.ws.close(); } catch (_) {}
  }

  const baselineFile = baselinePath();
  let previous = null;
  try { previous = JSON.parse(fs.readFileSync(baselineFile, 'utf8')); } catch (_) {}
  const next = toBaseline(mainInfo, settingsInfo);

  const diff = {
    previousVersion: previous ? previous.version : null,
    sidebar: previous ? diffArrays(previous.sidebar, next.sidebar) : { added: [], removed: [] },
    settingsNav: previous ? diffArrays(previous.settingsNav, next.settingsNav) : { added: [], removed: [] },
    composerControls: previous ? diffArrays(previous.composerControls, next.composerControls) : { added: [], removed: [] },
    settingsChanged: [],
  };
  // 设置正文里混有设备在线状态、审计日志等动态内容；同一宿主版本不比较内容哈希，
  // 只在版本变化时把「内容有变化」的分类列出来供人工复核。
  if (previous && previous.settings && previous.version !== next.version) {
    for (const name of next.settingsNav) {
      const now = next.settings[name];
      const before = previous.settings[name];
      if (before && before.hash !== now.hash) diff.settingsChanged.push(name);
    }
  }

  const haystack = [
    ...next.sidebar,
    ...next.composerControls,
    ...Object.entries(settingsInfo || {}).flatMap(([name, content]) => [name, content]),
  ].join('\n');
  const overlaps = OVERLAP_RULES.map((rule) => {
    const hits = rule.signals.filter((signal) => haystack.includes(signal));
    return {
      id: rule.id,
      module: rule.module,
      native: rule.native,
      hits,
      threshold: rule.minHits,
      detected: hits.length >= rule.minHits,
      retired: !!rule.retired,
      advice: rule.advice,
    };
  });

  const report = {
    hostVersion: mainInfo.hostVersion,
    collectedAt: new Date().toISOString(),
    settingsOpened: Object.keys(settingsInfo || {}).length > 0,
    settingsError,
    baselineFile: NO_SAVE ? null : baselineFile,
    baselineExisted: !!previous,
    diff,
    overlaps,
    featureSummary: {
      sidebar: next.sidebar,
      composerControls: next.composerControls,
      settingsNav: next.settingsNav,
      settings: next.settings,
    },
  };

  if (!NO_SAVE && report.settingsOpened) {
    try {
      fs.mkdirSync(path.dirname(baselineFile), { recursive: true });
      fs.writeFileSync(baselineFile, JSON.stringify(next, null, 2) + '\n');
    } catch (error) {
      report.baselineSaveError = String(error && error.message || error);
    }
  }

  if (AS_JSON) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log('WorkBuddy 原生能力漂移 / 重叠审计');
  console.log(`宿主版本: ${report.hostVersion}`);
  console.log(`设置采集: ${report.settingsOpened ? '成功' : '失败' + (report.settingsError ? '（' + report.settingsError + '）' : '')}`);
  console.log('');
  if (!previous) {
    console.log('[基线] 首次建立本地基线（仅标签与哈希，不含设置正文）');
  } else {
    console.log(`[版本] ${diff.previousVersion} → ${next.version}`);
    const anyDiff = diff.sidebar.added.length || diff.sidebar.removed.length ||
      diff.settingsNav.added.length || diff.settingsNav.removed.length ||
      diff.composerControls.added.length || diff.composerControls.removed.length ||
      diff.settingsChanged.length;
    if (!anyDiff) console.log('[漂移] 原生界面与上次基线一致');
    else {
      console.log('[漂移] 检测到原生界面变化：');
      printList('侧栏新增', diff.sidebar.added);
      printList('侧栏移除', diff.sidebar.removed);
      printList('设置分类新增', diff.settingsNav.added);
      printList('设置分类移除', diff.settingsNav.removed);
      printList('输入栏控件新增', diff.composerControls.added);
      printList('输入栏控件移除', diff.composerControls.removed);
      if (diff.settingsChanged.length) console.log('  设置内容有变化: ' + diff.settingsChanged.join('、'));
    }
  }
  console.log('');
  console.log('[重叠] keepWork 模块 ↔ WorkBuddy 原生能力：');
  for (const item of overlaps) {
    console.log(`  ${item.retired ? '[已移除]' : item.detected ? '!!' : 'ok'} ${item.module}`);
    console.log(`     原生: ${item.native}`);
    console.log(`     命中: ${item.hits.length ? item.hits.join(' / ') : '（未检测到）'} (${item.hits.length}/${item.threshold})`);
    if (item.detected && !item.retired) console.log(`     建议: ${item.advice}`);
  }
  if (report.baselineFile && report.settingsOpened) console.log(`\n本地基线已更新: ${report.baselineFile}`);
}

main().catch((error) => {
  console.error('审计失败: ' + (error && error.message || error));
  process.exit(2);
});
