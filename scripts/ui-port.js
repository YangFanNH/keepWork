'use strict';

const fs = require('fs');
const path = require('path');
const { replaceFileWithRetry } = require('./atomic-file-write.js');

const PROFILE_UI_PORTS = Object.freeze({
  'workbuddy-cn': Object.freeze([47832, 17832, 27832, 37832]),
  'workbuddy-ai': Object.freeze([47833, 17833, 27833, 37833]),
  'codebuddy-cn': Object.freeze([47834, 17834, 27834, 37834]),
  'codebuddy-intl': Object.freeze([47835, 17835, 27835, 37835]),
});

function validUiPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

function profileUiPortCandidates(profileId, options = {}) {
  const fixed = PROFILE_UI_PORTS[profileId] || PROFILE_UI_PORTS['workbuddy-cn'];
  const ports = [];
  const add = (port) => {
    const value = Number(port);
    if (validUiPort(value) && !ports.includes(value)) ports.push(value);
  };
  if (fixed.includes(Number(options.persistedPort))) add(options.persistedPort);
  add(options.preferredPort);
  fixed.forEach(add);
  return ports;
}

function selectPersistedUiPort(profileId, state) {
  if (!state || state.profileId !== profileId) return null;
  const port = Number(state.port);
  return (PROFILE_UI_PORTS[profileId] || []).includes(port) ? port : null;
}

function parseUiPortState(text, profileId) {
  try { return selectPersistedUiPort(profileId, JSON.parse(String(text || ''))); } catch (_) { return null; }
}

// ===== 端口文件读写（daemon 与 win-launcher 共用） =====
// 这两个进程各自持有 DATA_DIR / PROFILE，但读写逻辑完全相同。此前各自实现一份，
// 已经出现签名漂移：writeCdpPortFile 一个带 logFn/log 参数并返回布尔，另一个没有；
// readCdpPortFile 一个非法端口返回 null、另一个返回 0。这里统一成「显式传路径」的
// 纯函数，不引入全局状态，由调用方各自适配自己的日志与返回值约定。

function validCdpPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

// 读 CDP 端口。返回 0 表示「没有可用端口」——沿用 win-launcher 侧的既有约定
// （它的 cdpPortCandidates 用 `profilePorts.includes(savedPort)` 判断，0 不命中）；
// daemon 侧原本返回 null，调用点全是 `|| 兜底` 与 `filter(validCdpPort)`，
// 0 与 null 等价，因此统一为 0 不改变任何行为。
function readCdpPortFile(file) {
  try {
    const port = JSON.parse(fs.readFileSync(file, 'utf8')).port;
    return validCdpPort(port) ? port : 0;
  } catch (_) { return 0; }
}

function writeCdpPortFile(file, port, options = {}) {
  if (!validCdpPort(port)) return false;
  const logFn = typeof options.log === 'function' ? options.log : null;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ port, updatedAt: new Date().toISOString() }) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch (error) {
    try { fs.unlinkSync(`${file}.tmp.${process.pid}`); } catch (_) {}
    if (logFn) logFn(`[cdp] 保存端口配置失败: ${error.message}`);
    return false;
  }
}

function readUiPortFile(file, profileId) {
  try { return parseUiPortState(fs.readFileSync(file, 'utf8'), profileId); } catch (_) { return null; }
}

function writeUiPortFile(file, profileId, port, options = {}) {
  const logFn = typeof options.log === 'function' ? options.log : null;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    replaceFileWithRetry(file, JSON.stringify({
      profileId,
      port,
      updatedAt: new Date().toISOString(),
    }) + '\n', 0o600);
    return true;
  } catch (error) {
    if (logFn) logFn(`[http] 保存 UI 端口配置失败: ${error.message}`);
    return false;
  }
}

module.exports = {
  PROFILE_UI_PORTS,
  parseUiPortState,
  profileUiPortCandidates,
  selectPersistedUiPort,
  validUiPort,
  validCdpPort,
  readCdpPortFile,
  writeCdpPortFile,
  readUiPortFile,
  writeUiPortFile,
};
