'use strict';

// 启动器 / 看门狗日志的轮转。
//
// 这两个进程只写少量日志（launcher.log 82 KB、watchdog.log 21 KB），但长期驻留、
// 只增不减。daemon.log 已有自己的轮转，这里给另外两个补上同一套语义：
// 超过 maxBytes 就滚动，保留 keep 份历史（.1 最新）。
//
// checkLogRotation 带写入计数节流：每 every 次写才 stat 一次，避免每条日志都
// 打一次文件系统。

const fs = require('node:fs');

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_KEEP = 2;
const counters = new Map();

function rotateLogFile(file, { maxBytes = DEFAULT_MAX_BYTES, keep = DEFAULT_KEEP } = {}) {
  try {
    if (fs.statSync(file).size < maxBytes) return false;
  } catch (_) {
    return false;
  }
  try {
    for (let i = keep - 1; i >= 1; i -= 1) {
      try { fs.unlinkSync(`${file}.${i + 1}`); } catch (_) {}
      try { fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`); } catch (_) {}
    }
    fs.renameSync(file, `${file}.1`);
    return true;
  } catch (_) {
    return false;
  }
}

function checkLogRotation(file, options = {}) {
  const every = Number.isInteger(options.every) && options.every > 0 ? options.every : 200;
  const next = (counters.get(file) || 0) + 1;
  counters.set(file, next % every);
  if (next % every !== 0) return false;
  return rotateLogFile(file, options);
}

module.exports = { rotateLogFile, checkLogRotation };
