#!/usr/bin/env node
'use strict';
/**
 * 回归测试汇总：跑 tools/test-*.js 全部用例。
 *
 * 每个 test-*.js 自己负责断言与退出码，这里只做调度与汇总，
 * 这样一个命令就能看到「哪套挂了」，不用记 20 个文件名。
 *
 * 用法：
 *   node tools/run-tests.js              # 全部
 *   node tools/run-tests.js session       # 只跑文件名含 session 的
 *   node tools/run-tests.js --bail        # 第一个失败就停
 *
 * 退出码：0 全部通过；1 有失败。
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const BAIL = args.includes('--bail');
const filters = args.filter((arg) => !arg.startsWith('--'));

const suites = fs.readdirSync(__dirname)
  .filter((name) => /^test-.*\.js$/.test(name))
  .filter((name) => !filters.length || filters.some((needle) => name.includes(needle)))
  .sort();

if (!suites.length) {
  console.error(`没有匹配的测试文件${filters.length ? `：${filters.join(' ')}` : ''}`);
  process.exit(1);
}

const started = Date.now();
const failures = [];

for (const [index, suite] of suites.entries()) {
  const label = `[${index + 1}/${suites.length}] ${suite}`;
  const result = spawnSync(process.execPath, ['--experimental-sqlite', path.join(__dirname, suite)], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
  const lastLine = output.split('\n').filter(Boolean).pop() || '';
  if (result.status === 0) {
    console.log(`${label}  ✓  ${lastLine}`);
  } else {
    console.log(`${label}  ✗  ${lastLine || `退出码 ${result.status}`}`);
    failures.push({ suite, output, status: result.status });
    if (BAIL) break;
  }
}

const seconds = ((Date.now() - started) / 1000).toFixed(1);

if (failures.length) {
  console.error('');
  for (const item of failures) {
    console.error(`===== ${item.suite}（退出码 ${item.status}）=====`);
    console.error(item.output.split('\n').slice(-25).join('\n'));
    console.error('');
  }
  console.error(`回归失败：${failures.length} / ${suites.length} 套，用时 ${seconds}s`);
  process.exit(1);
}

console.log(`\n全部通过：${suites.length} 套，用时 ${seconds}s`);
