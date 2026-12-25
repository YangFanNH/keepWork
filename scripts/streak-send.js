'use strict';

// 连续登录手动发送：配置读写、目标解析、临时任务构造，以及注入 renderer 的
// 打开会话 / 撤销会话到第一条 / 读取模型列表三个辅助函数。
// 这里只放纯逻辑与 renderer 函数源码，daemon 负责 CDP 与账号切换。

const fs = require('fs');
const path = require('path');

const CONFIG_FILE = 'streak-send.json';
const DEFAULT_MODEL = 'hy4.1-flash';
// 已知官方免费模型（0 积分：credits 为 x0.00）。
const FREE_MODEL_IDS = ['hy4.1-flash', 'hy4flash-free', 'hy4-flash-free'];
const MAX_MESSAGE_LENGTH = 2000;
const MAX_MODEL_LENGTH = 120;
const MAX_BINDINGS = 500;
const UID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function boundedText(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function normalizeModelId(value) {
  const text = boundedText(value, MAX_MODEL_LENGTH);
  if (!text || /[\x00-\x1f\x7f]/.test(text)) return '';
  return text;
}

function parseCreditsCost(credits) {
  if (typeof credits === 'number' && Number.isFinite(credits)) return credits;
  if (typeof credits !== 'string') return null;
  const match = credits.trim().match(/^x?\s*(\d+(?:\.\d+)?)$/i);
  return match ? Number(match[1]) : null;
}

function isFreeModel(model) {
  if (!model || typeof model !== 'object') return false;
  // 优先认官方返回的实时积分倍率（如 "x0.00" 免费、"x0.11" 收费），避免把已收费模型误判为免费。
  const cost = parseCreditsCost(model.credits);
  if (cost !== null) return cost === 0;
  if (model.free === true || model.isFree === true || model.tier === 'free') return true;
  const id = String(model.id || '').trim();
  const name = String(model.name || '').trim();
  if (FREE_MODEL_IDS.includes(id)) return true;
  if (/free/i.test(id) || /免费/.test(name)) return true;
  return false;
}

function normalizeModels(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    if (!raw || typeof raw !== 'object') continue;
    const id = normalizeModelId(raw.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = boundedText(raw.name, 120) || id;
    const credits = boundedText(raw.credits, 32);
    out.push({
      id,
      name,
      credits,
      disabled: raw.disabled === true,
      free: isFreeModel({ ...raw, id, name, credits }),
    });
  }
  return out;
}

function pickDefaultModel(models) {
  const list = Array.isArray(models) ? models : [];
  // 优先选已知官方免费模型（按顺序匹配，避免误选用户第三方 custom-local:...:free）。
  for (const preferredId of FREE_MODEL_IDS) {
    const matched = list.find((item) => item && item.id === preferredId && item.disabled !== true && item.free !== false);
    if (matched) return matched.id;
  }
  const officialFree = list.find((item) => item && item.free === true && item.disabled !== true && !String(item.id || '').startsWith('custom-local:'));
  if (officialFree) return officialFree.id;
  const anyFree = list.find((item) => item && item.free === true && item.disabled !== true);
  if (anyFree) return anyFree.id;
  return DEFAULT_MODEL;
}

function normalizeBindings(input, previous) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : previous && typeof previous === 'object' ? previous : {};
  const out = {};
  let count = 0;
  for (const uid of Object.keys(source)) {
    if (count >= MAX_BINDINGS) break;
    if (!UID_PATTERN.test(uid)) continue;
    const raw = source[uid];
    if (!raw || typeof raw !== 'object') continue;
    const conversationId = CONVERSATION_ID_PATTERN.test(String(raw.conversationId || '').trim())
      ? String(raw.conversationId).trim() : '';
    const conversationTitle = boundedText(raw.conversationTitle, 200);
    if (!conversationId && !conversationTitle) continue;
    out[uid] = { conversationId, conversationTitle };
    count += 1;
  }
  return out;
}

function normalizeConfig(input, previous) {
  const src = input && typeof input === 'object' ? input : {};
  const prev = previous && typeof previous === 'object' ? previous : {};
  const has = (key) => Object.prototype.hasOwnProperty.call(src, key);
  return {
    groupPath: has('groupPath') ? boundedText(src.groupPath, 500) : boundedText(prev.groupPath, 500),
    groupName: has('groupName') ? boundedText(src.groupName, 120) : boundedText(prev.groupName, 120),
    message: has('message') ? boundedText(src.message, MAX_MESSAGE_LENGTH) : boundedText(prev.message, MAX_MESSAGE_LENGTH),
    model: normalizeModelId(has('model') ? src.model : prev.model) || DEFAULT_MODEL,
    bindings: normalizeBindings(has('bindings') ? src.bindings : prev.bindings, prev.bindings),
    updatedAt: Number(src.updatedAt) || Number(prev.updatedAt) || 0,
  };
}

function configPath(dataDir) {
  return path.join(String(dataDir || ''), CONFIG_FILE);
}

function readConfig(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath(dataDir), 'utf8'));
    return normalizeConfig(raw, {});
  } catch (_) {
    return normalizeConfig({}, {});
  }
}

function writeConfig(dataDir, input) {
  const previous = readConfig(dataDir);
  const config = normalizeConfig(input, previous);
  config.updatedAt = Date.now();
  const file = configPath(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch (_) {}
  return config;
}

function normalizeGroups(rows) {
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const id = boundedText(row.id, 128);
    const name = boundedText(row.name, 120);
    const groupPath = boundedText(row.path, 500);
    if (!groupPath && !name) continue;
    const key = (id || '') + '|' + groupPath.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id, name: name || groupPath.split(/[\\/]/).filter(Boolean).pop() || groupPath, path: groupPath });
  }
  return out;
}

function normalizeConversations(rows) {
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const id = boundedText(row.id, 128);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      title: boundedText(row.title, 200) || '(无标题)',
      cwd: boundedText(row.cwd, 500),
      spaceId: boundedText(row.spaceId, 128),
      updatedAt: Number(row.updatedAt) || 0,
    });
  }
  return out;
}

function normalizePathForMatch(value) {
  return String(value || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function conversationMatchesGroup(conversation, group) {
  if (!conversation || !group) return false;
  const spaceId = String(group.id || group.spaceId || '').trim();
  if (spaceId && String(conversation.spaceId || '').trim() === spaceId) return true;
  const groupPath = normalizePathForMatch(group.path);
  const cwd = normalizePathForMatch(conversation.cwd);
  if (!groupPath || !cwd) return false;
  return cwd === groupPath || cwd.startsWith(groupPath + '/');
}

function resolveTarget(uid, config, conversations) {
  const list = Array.isArray(conversations) ? conversations : [];
  const binding = config && config.bindings && config.bindings[uid] ? config.bindings[uid] : {};
  const byId = binding.conversationId ? list.find((item) => item.id === binding.conversationId) : null;
  if (byId) {
    return {
      conversationId: byId.id,
      conversationTitle: byId.title || binding.conversationTitle || '',
      cwd: byId.cwd || (config && config.groupPath) || '',
      create: false,
    };
  }
  const title = String(binding.conversationTitle || '').trim();
  if (title) {
    const sameTitle = list.filter((item) => item.title === title);
    const preferred = sameTitle.find((item) => conversationMatchesGroup(item, { path: config && config.groupPath })) || sameTitle[0];
    if (preferred) {
      return {
        conversationId: preferred.id,
        conversationTitle: preferred.title || title,
        cwd: preferred.cwd || (config && config.groupPath) || '',
        create: false,
      };
    }
  }
  return {
    conversationId: '',
    conversationTitle: title,
    cwd: String((config && config.groupPath) || '').trim(),
    create: true,
  };
}

function bindConversation(config, uid, conversationId, conversationTitle) {
  const next = normalizeConfig(config, {});
  if (!UID_PATTERN.test(String(uid || ''))) return next;
  const id = CONVERSATION_ID_PATTERN.test(String(conversationId || '').trim()) ? String(conversationId).trim() : '';
  const title = boundedText(conversationTitle, 200);
  if (!id && !title) return next;
  next.bindings[uid] = { conversationId: id, conversationTitle: title };
  return next;
}

function buildTask(uid, config, target) {
  const steps = [];
  if (target && target.conversationId) {
    steps.push({
      op: 'session.send',
      conversationId: target.conversationId,
      message: config.message,
      model: config.model,
      open: true,
      rewind: true,
      saveAs: 'receipt',
    });
  } else {
    const create = {
      op: 'session.create',
      message: config.message,
      model: config.model,
      saveAs: 'receipt',
    };
    if (target && target.cwd) create.cwd = target.cwd;
    if (config.groupName) create.workspace = config.groupName;
    steps.push(create);
  }
  steps.push({ op: 'session.wait', receipt: '{{vars.receipt}}', timeoutMs: 180000 });
  return {
    schemaVersion: 3,
    id: 'streak-send-' + uid,
    name: '连续登录发送消息',
    description: '手动触发：向指定账号发送配置的消息',
    enabled: true,
    trigger: { type: 'manual', types: [] },
    schedule: { type: 'manual' },
    variables: {},
    steps: [
      {
        op: 'account.forEach',
        accounts: [uid],
        switch: true,
        steps: [
          { op: 'logic.delay', ms: 1200 },
          ...steps,
        ],
      },
    ],
  };
}

// ---- 以下函数通过 toString() 注入 WorkBuddy renderer 执行，不能引用模块变量 ----

async function openConversationInRenderer(conversationId) {
  var id = String(conversationId || '');
  var compat = window.__wbsWorkBuddyCompat;
  function activeId() {
    try {
      var root = document.querySelector('.cr-document[data-root-id]');
      if (root) return String(root.getAttribute('data-root-id') || '');
    } catch (_) {}
    try {
      if (compat && typeof compat.getSelectedConversationId === 'function') {
        return String(compat.getSelectedConversationId(document) || '');
      }
    } catch (_) {}
    return '';
  }
  function findController() {
    try {
      var list = compat && typeof compat.findConversationControllers === 'function'
        ? compat.findConversationControllers(document) : [];
      return list.find(function (item) { return String(item.conversationId) === id; }) || null;
    } catch (_) { return null; }
  }
  // 打开历史会话后必须等历史消息 hydrate 完成，否则紧接着的 rewind 会看到空列表而静默跳过撤销。
  function controllerReady(controller) {
    if (!controller) return false;
    try {
      var view = typeof controller.getSessionViewState === 'function' ? controller.getSessionViewState() : null;
      if (view && (view.isHydrating === true || view.historySyncWaiting === true)) return false;
      if (view && Object.prototype.hasOwnProperty.call(view, 'hasReceivedConversationInfo') && view.hasReceivedConversationInfo === false) return false;
    } catch (_) {}
    return true;
  }
  var initial = findController();
  if (activeId() === id && controllerReady(initial)) return { ok: true, already: true };
  if (activeId() !== id) {
    var nav = window.wb && window.wb.navigation;
    if (nav && typeof nav.goto === 'function') {
      try { Promise.resolve(nav.goto('/conversation/' + id)).catch(function () {}); } catch (_) {}
    } else {
      try {
        var el = document.querySelector('.conversation-item[data-conversation-id="' + id.replace(/"/g, '\\"') + '"]');
        if (el) el.click();
      } catch (_) {}
    }
  }
  for (var i = 0; i < 120; i++) {
    await new Promise(function (resolve) { setTimeout(resolve, 150); });
    var ctrl = findController();
    if (activeId() === id && controllerReady(ctrl)) return { ok: true };
  }
  if (activeId() === id && findController()) return { ok: true, hydratingTimeout: true };
  return { ok: false, error: '会话未打开' };
}

async function rewindConversationToFirst(conversationId) {
  var id = String(conversationId || '');
  var compat = window.__wbsWorkBuddyCompat;
  function findController() {
    var controllers = compat && typeof compat.findConversationControllers === 'function'
      ? compat.findConversationControllers(document) : [];
    return controllers.find(function (item) { return String(item.conversationId) === id; }) || null;
  }
  function readComposerText() {
    try {
      var nodes = Array.from(document.querySelectorAll('.chat-container [contenteditable="true"], [contenteditable="true"], textarea')).filter(function (el) {
        if (!el || el.closest('.wbs-root')) return false;
        var r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      var el = nodes[0];
      if (!el) return '';
      if (el.tagName === 'TEXTAREA') return String(el.value || '').trim();
      var clone = el.cloneNode(true);
      clone.querySelectorAll('[data-slate-placeholder="true"],[data-slate-zero-width]').forEach(function (n) { n.remove(); });
      return String(clone.innerText || clone.textContent || '').replace(/[\uFEFF\u200B]/g, '').trim();
    } catch (_) { return ''; }
  }
  var controller = findController();
  if (!controller) return { ok: false, error: '目标会话未挂载' };
  // 如果历史消息仍在加载，等待 hydrate 完成再判断是否为空，避免漏撤销。
  for (var h = 0; h < 60; h++) {
    var view = null;
    try { view = typeof controller.getSessionViewState === 'function' ? controller.getSessionViewState() : null; } catch (_) {}
    if (!view || (view.isHydrating !== true && view.historySyncWaiting !== true)) break;
    await new Promise(function (resolve) { setTimeout(resolve, 100); });
    controller = findController() || controller;
  }
  var state = controller.messageStore.getState();
  var messages = Array.isArray(state.messages) ? state.messages : [];
  var firstUser = null;
  for (var i = 0; i < messages.length; i++) {
    var message = messages[i];
    if (message && (message.messageType || message.role) === 'user' && message.requestId) {
      firstUser = message;
      break;
    }
  }
  if (!firstUser) return { ok: true, skipped: true, reason: 'empty', wasComposerEmpty: !readComposerText(), composerFilledAfterRewind: false };
  if (typeof controller.rewind !== 'function') return { ok: false, error: '当前客户端不支持撤销会话' };
  var wasComposerEmpty = !readComposerText();
  var result = await controller.rewind(firstUser.requestId);
  if (!result || result.ok !== true) {
    var error = result && result.error;
    return { ok: false, error: (error && (error.message || error.code)) || '撤销会话失败' };
  }
  var pending = true;
  for (var j = 0; j < 80; j++) {
    await new Promise(function (resolve) { setTimeout(resolve, 100); });
    try {
      var next = controller.messageStore.getState();
      var list = Array.isArray(next.messages) ? next.messages : [];
      var hasUser = list.some(function (item) { return item && (item.messageType || item.role) === 'user'; });
      if (!hasUser) { pending = false; break; }
    } catch (_) {
      pending = false;
      break;
    }
  }
  // 等短暂一帧，观察 WorkBuddy 是否把被撤销的首条消息自动回填到输入框。
  await new Promise(function (resolve) { setTimeout(resolve, 120); });
  var composerFilledAfterRewind = wasComposerEmpty && !!readComposerText();
  return { ok: true, removed: messages.length, pending: pending, wasComposerEmpty: wasComposerEmpty, composerFilledAfterRewind: composerFilledAfterRewind };
}

async function readModelOptionsFromRenderer() {
  var knownFreeIds = ['hy4.1-flash', 'hy4flash-free', 'hy4-flash-free'];
  function parseCost(credits) {
    if (typeof credits === 'number' && isFinite(credits)) return credits;
    if (typeof credits !== 'string') return null;
    var m = credits.trim().match(/^x?\s*(\d+(?:\.\d+)?)$/i);
    return m ? Number(m[1]) : null;
  }
  function evalFree(id, name, raw, meta) {
    var credits = (meta && meta.credits !== undefined && meta.credits !== '') ? meta.credits : (raw && raw.credits);
    var cost = parseCost(credits);
    if (cost !== null) return cost === 0;
    if ((raw && (raw.free === true || raw.isFree === true || raw.tier === 'free')) ||
        (meta && (meta.free === true || meta.isFree === true || meta.tier === 'free'))) return true;
    if (knownFreeIds.indexOf(id) >= 0) return true;
    return /free/i.test(id) || /免费/.test(name);
  }
  // 优先读取官方 SDK 的 models.list() 获取权威 credits 倍率，避免仅靠 DOM 属性漏判免费模型。
  var metaById = {};
  var sdkItems = [];
  try {
    if (window.wb && window.wb.models && typeof window.wb.models.list === 'function') {
      var rawList = await window.wb.models.list();
      var arr = Array.isArray(rawList) ? rawList : (rawList && (rawList.items || rawList.models || rawList.data) || []);
      for (var k = 0; k < arr.length; k++) {
        var item = arr[k];
        if (!item || !item.id) continue;
        var itemId = String(item.id);
        metaById[itemId] = item;
        sdkItems.push(item);
      }
    }
  } catch (_) {}
  var trigger = Array.from(document.querySelectorAll('button.cr-model-selector__trigger')).find(function (el) {
    var rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  });
  var options = [];
  if (trigger) {
    var sleep = function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); };
    var wasOpen = !!document.querySelector('.cr-model-selector__popover');
    if (!wasOpen) trigger.click();
    var items = [];
    for (var i = 0; i < 40; i++) {
      items = Array.from(document.querySelectorAll('.cr-model-selector__item'));
      if (items.length) break;
      await sleep(50);
    }
    for (var j = 0; j < items.length; j++) {
      var el = items[j];
      var fiberKey = Object.keys(el).find(function (key) { return key.indexOf('__reactFiber$') === 0; });
      var fiber = fiberKey && el[fiberKey];
      var option = null;
      for (var depth = 0; fiber && depth < 10; depth++, fiber = fiber.return) {
        var props = fiber.memoizedProps;
        if (props && props.option && props.option.id && typeof props.onSelect === 'function') {
          option = props.option;
          break;
        }
      }
      if (!option) continue;
      var id = String(option.id || '');
      var name = String(option.name || option.id || '');
      var meta = metaById[id] || null;
      var credits = String((meta && meta.credits) || option.credits || '');
      options.push({
        id: id,
        name: name,
        credits: credits,
        disabled: option.disabled === true,
        free: evalFree(id, name, option, meta),
      });
    }
    if (!wasOpen && document.querySelector('.cr-model-selector__popover')) {
      try { trigger.click(); } catch (_) {}
    }
  }
  // 当前页不在对话界面（无模型选择器）时，回退使用 SDK 对话模型列表。
  if (!options.length && sdkItems.length) {
    for (var s = 0; s < sdkItems.length; s++) {
      var m = sdkItems[s];
      var mid = String(m.id || '');
      var mname = String(m.name || mid);
      var tags = Array.isArray(m.tags) ? m.tags : [];
      var isMedia = tags.some(function (t) { return /text-to-image|image-to-image|text-to-video|image-to-video/i.test(String(t)); });
      var isCustom = tags.indexOf('custom') >= 0 || mid.indexOf('custom-local:') === 0;
      if (isMedia || m.disabled === true) continue;
      if (!isCustom && (!m.credits || /^hy4(ctrl|dev|preview)|-paid$|^quick-answer$/i.test(mid))) continue;
      options.push({
        id: mid,
        name: mname,
        credits: String(m.credits || ''),
        disabled: m.disabled === true,
        free: evalFree(mid, mname, m, m),
      });
    }
  }
  return { ok: options.length > 0, options: options };
}

module.exports = {
  CONFIG_FILE,
  DEFAULT_MODEL,
  FREE_MODEL_IDS,
  MAX_MESSAGE_LENGTH,
  bindConversation,
  buildTask,
  configPath,
  conversationMatchesGroup,
  isFreeModel,
  normalizeConfig,
  normalizeConversations,
  normalizeGroups,
  normalizeModels,
  normalizePathForMatch,
  openConversationInRenderer,
  parseCreditsCost,
  pickDefaultModel,
  readConfig,
  readModelOptionsFromRenderer,
  resolveTarget,
  rewindConversationToFirst,
  writeConfig,
};
