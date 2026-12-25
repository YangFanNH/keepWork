'use strict';

// 连续登录手动发送（免切号云端直发）：
//   - 配置读写（仅保留消息内容与模型，默认选中官方免费模型 hy4.1-flash）
//   - 官方 credits 倍率免费判定与默认模型选择
//   - 只读读取 WorkBuddy SDK 模型列表（不点击 DOM、不切账号、不建本地会话）

const fs = require('fs');
const path = require('path');

const CONFIG_FILE = 'streak-send.json';
const DEFAULT_MODEL = 'hy4.1-flash';
// 已知官方免费模型（0 积分：credits 为 x0.00）。
const FREE_MODEL_IDS = ['hy4.1-flash', 'hy4flash-free', 'hy4-flash-free'];
const MAX_MESSAGE_LENGTH = 2000;
const MAX_MODEL_LENGTH = 120;

function boundedText(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function normalizeModelId(value) {
  const text = boundedText(value, MAX_MODEL_LENGTH);
  if (!text || /[\x00-\x1f\x7f]/.test(text)) return '';
  // 云端会话接口只支持官方云端模型，过滤掉本地自定义模型前缀。
  if (text.startsWith('custom-local:')) return '';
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
  for (const preferredId of FREE_MODEL_IDS) {
    const matched = list.find((item) => item && item.id === preferredId && item.disabled !== true && item.free !== false);
    if (matched) return matched.id;
  }
  const anyFree = list.find((item) => item && item.free === true && item.disabled !== true);
  if (anyFree) return anyFree.id;
  return DEFAULT_MODEL;
}

function normalizeConfig(input, previous) {
  const src = input && typeof input === 'object' ? input : {};
  const prev = previous && typeof previous === 'object' ? previous : {};
  const has = (key) => Object.prototype.hasOwnProperty.call(src, key);
  return {
    message: has('message') ? boundedText(src.message, MAX_MESSAGE_LENGTH) : boundedText(prev.message, MAX_MESSAGE_LENGTH),
    model: normalizeModelId(has('model') ? src.model : prev.model) || DEFAULT_MODEL,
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

// ---- 以下函数通过 toString() 注入 WorkBuddy renderer 只读执行，不能引用模块变量 ----
// 完全只读调用官方 SDK window.wb.models.list()，不模拟点击任何菜单，零闪屏、不依赖当前页面形态。
async function readModelOptionsFromRenderer() {
  var knownFreeIds = ['hy4.1-flash', 'hy4flash-free', 'hy4-flash-free'];
  function parseCost(credits) {
    if (typeof credits === 'number' && isFinite(credits)) return credits;
    if (typeof credits !== 'string') return null;
    var m = credits.trim().match(/^x?\s*(\d+(?:\.\d+)?)$/i);
    return m ? Number(m[1]) : null;
  }
  function evalFree(id, name, item) {
    var cost = parseCost(item && item.credits);
    if (cost !== null) return cost === 0;
    if (item && (item.free === true || item.isFree === true || item.tier === 'free')) return true;
    if (knownFreeIds.indexOf(id) >= 0) return true;
    return /free/i.test(id) || /免费/.test(name);
  }
  var arr = [];
  try {
    if (window.wb && window.wb.models && typeof window.wb.models.list === 'function') {
      var rawList = await window.wb.models.list();
      arr = Array.isArray(rawList) ? rawList : (rawList && (rawList.items || rawList.models || rawList.data) || []);
    }
  } catch (_) {}
  var options = [];
  var seen = {};
  for (var i = 0; i < arr.length; i++) {
    var m = arr[i];
    if (!m || !m.id) continue;
    var id = String(m.id).trim();
    if (!id || seen[id]) continue;
    var tags = Array.isArray(m.tags) ? m.tags : [];
    var isCustom = tags.indexOf('custom') >= 0 || id.indexOf('custom-local:') === 0;
    var isMedia = tags.some(function (t) { return /text-to-image|image-to-image|text-to-video|image-to-video/i.test(String(t)); });
    if (isCustom || isMedia || m.disabled === true) continue;
    // 只保留官方云端对话模型（排除无计费字段的内部补全模型及实验灰度分桶）。
    if (!m.credits || /^hy4(ctrl|dev|preview)|-paid$|^quick-answer$|^hy4flash-free$|^hy4flash$/i.test(id)) continue;
    seen[id] = true;
    var name = String(m.name || id).trim();
    options.push({
      id: id,
      name: name,
      credits: String(m.credits || ''),
      disabled: false,
      free: evalFree(id, name, m),
    });
  }
  return { ok: options.length > 0, options: options };
}

module.exports = {
  CONFIG_FILE,
  DEFAULT_MODEL,
  FREE_MODEL_IDS,
  MAX_MESSAGE_LENGTH,
  configPath,
  isFreeModel,
  normalizeConfig,
  normalizeModelId,
  normalizeModels,
  parseCreditsCost,
  pickDefaultModel,
  readConfig,
  readModelOptionsFromRenderer,
  writeConfig,
};
