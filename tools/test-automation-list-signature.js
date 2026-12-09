#!/usr/bin/env node
'use strict';
/**
 * 自动化列表「签名比对」回归。
 *
 * 背景：自动化面板每 2.5s 轮询一次，修复前无条件 `innerHTML` 全量重建，
 * 会打断键盘焦点、hover 与按下态。改为「数据没变就不重绘」后，必须守住：
 *
 *   1. 数据完全相同 → 不重绘
 *   2. 运行状态/进度变化 → 必须重绘（否则进度条静止）
 *   3. force（用户操作后）→ 即使无变化也要重绘
 *
 * 这里是按 inject.js 的实际逻辑复刻一份可执行规格，避免依赖 DOM 环境。
 * 若 inject.js 的签名字段变了，本测试不会自动跟着变 —— 所以才要把
 * 「哪些字段必须进签名」写成断言，改签名时先看这里。
 */

const fs = require('fs');
const path = require('path');

const injectPath = path.resolve(__dirname, '..', 'scripts', 'inject.js');
const source = fs.readFileSync(injectPath, 'utf8');

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log(`  [PASS] ${name}`); }
  else { failed += 1; console.log(`  [FAIL] ${name}${detail ? ` —— ${detail}` : ''}`); }
}

// ---- 第一部分：静态核对 inject.js 是否仍包含必需结构 ----
const sigBody = source.match(/function automationListSignature\(\)[\s\S]*?\n      \}/);
check('inject.js 存在 automationListSignature()', !!sigBody);

const loadBody = source.match(/function load\(options\)[\s\S]*?\n      \}/);
check('inject.js 存在 load(options)', !!loadBody);

check('load 支持 force 参数', /var force = !!\(options && options\.force\)/.test(loadBody ? loadBody[0] : ''));
check('load 后台轮询走门控', /if \(!force && !canRefreshAutomations\(\)\) return/.test(loadBody ? loadBody[0] : ''));
check('load 先落状态再算签名（防读到旧 runs）',
  loadBody ? loadBody[0].indexOf('automationState.tasks = result.tasks') < loadBody[0].indexOf('automationListSignature(') : false);
check('load 有「签名相同则跳过渲染」分支',
  /signature !== null && signature === previousSignature\) return;/.test(loadBody ? loadBody[0] : ''));

// 签名必须覆盖运行中的进度字段，否则进度条静止
const requiredRunFields = ['run.status', 'run.phase', 'run.sync'];
for (const field of requiredRunFields) {
  check(`签名覆盖 ${field}`, sigBody ? sigBody[0].includes(field) : false);
}
const requiredTaskFields = ['task.id', 'task.name', 'task.enabled', 'task.compatible', 'task.trigger', 'task.schedule'];
for (const field of requiredTaskFields) {
  check(`签名覆盖 ${field}`, sigBody ? sigBody[0].includes(field) : false);
}

// 轮询必须经过 load()（而不是直接 render），且定时器回调不带参数
check('轮询经 load() 且受门控', /setInterval\(function \(\) \{ load\(\); \}, 2500\)/.test(source));
check('初始加载用 force 放行', /load\(\{ force: true \}\);\n      loadAgentInfo\(\);/.test(source));

// 用户操作路径必须带 force（保存/启停/运行/停止/删除）
const forceCalls = (source.match(/load\(\{ force: true \}\)/g) || []).length;
check('用户操作路径均带 force（≥6 处）', forceCalls >= 6, `实际 ${forceCalls} 处`);

// ---- 第二部分：行为仿真 ----
function makeHarness() {
  const state = { tasks: [], runs: [], signature: null, batchMode: false, reviewingId: null };
  function runFor(taskId) {
    let latest = null;
    for (const item of state.runs) {
      if (!item || item.taskId !== taskId) continue;
      if (item.status === 'running') return item;
      if (!latest || Number(item.startedAt || 0) > Number(latest.startedAt || 0)) latest = item;
    }
    return latest;
  }
  function signature() {
    try {
      return JSON.stringify([
        state.tasks.map((task) => {
          task = task || {};
          const run = runFor(task.id);
          return [
            task.id, task.name, task.description, task.enabled, task.manualRunnable,
            task.compatible, task.trigger, task.schedule, task.updatedAt,
            run ? [run.id, run.status, run.stopRequested, run.startedAt, run.finishedAt, run.error, run.phase, run.sync ? [run.sync.processed, run.sync.total] : null] : null,
          ];
        }),
        state.batchMode, state.reviewingId,
      ]);
    } catch (_) { return null; }
  }
  return {
    state,
    load(result, force) {
      const previous = state.signature;
      state.tasks = result.tasks || [];
      state.runs = result.runs || [];
      const next = signature();
      state.signature = next;
      if (!force && next !== null && next === previous) return 'skip';
      return 'render';
    },
  };
}

const tasks = [{ id: 'task_a', name: '任务A', enabled: true }];
const h = makeHarness();

check('首次加载重绘', h.load({ tasks, runs: [] }) === 'render');
check('数据完全相同不重绘', h.load({ tasks, runs: [] }) === 'skip');
check('run 开始重绘', h.load({ tasks, runs: [{ id: 'r1', taskId: 'task_a', status: 'running', phase: 'queued', startedAt: 1 }] }) === 'render');
check('进度 1/10 重绘', h.load({ tasks, runs: [{ id: 'r1', taskId: 'task_a', status: 'running', phase: 'syncing', sync: { processed: 1, total: 10 }, startedAt: 1 }] }) === 'render');
check('进度 5/10 重绘', h.load({ tasks, runs: [{ id: 'r1', taskId: 'task_a', status: 'running', phase: 'syncing', sync: { processed: 5, total: 10 }, startedAt: 1 }] }) === 'render');
check('进度不变不重绘', h.load({ tasks, runs: [{ id: 'r1', taskId: 'task_a', status: 'running', phase: 'syncing', sync: { processed: 5, total: 10 }, startedAt: 1 }] }) === 'skip');
check('运行结束重绘', h.load({ tasks, runs: [{ id: 'r1', taskId: 'task_a', status: 'success', phase: 'done', startedAt: 1, finishedAt: 2 }] }) === 'render');
check('任务改名重绘', h.load({ tasks: [{ id: 'task_a', name: '任务A改名', enabled: true }], runs: [] }) === 'render');
check('任务数增减重绘', h.load({ tasks: [{ id: 'task_a', name: '任务A改名', enabled: true }, { id: 'task_b', name: '任务B', enabled: true }], runs: [] }) === 'render');
check('force 即使无变化也重绘', h.load({ tasks: [{ id: 'task_a', name: '任务A改名', enabled: true }, { id: 'task_b', name: '任务B', enabled: true }], runs: [] }, true) === 'render');

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
