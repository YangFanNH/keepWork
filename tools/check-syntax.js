#!/usr/bin/env node
'use strict';
/**
 * 语法检查：对 scripts/ 与 tools/ 下全部 .js 跑 node --check。
 *
 * 用途：提交前 / CI 的第一道哨兵。node --check 只解析不执行，
 *       能挡住漏括号、错引号这类「改完忘了跑」的低级错误。
 *
 * 用法：
 *   node tools/check-syntax.js
 *   node tools/check-syntax.js --quiet     # 只打印失败项
 *
 * 退出码：0 全部通过；1 有文件语法错误。
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const QUIET = process.argv.includes('--quiet');

function collect(dir, out = []) {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return out;
  for (const item of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = path.join(dir, item.name);
    if (item.isDirectory()) {
      // 运行时与依赖是二进制的，不参与语法检查
      if (['runtime', 'node_modules', 'builtin', 'assets'].includes(item.name)) continue;
      collect(rel, out);
    } else if (item.name.endsWith('.js')) {
      out.push(rel);
    }
  }
  return out;
}

const files = [...collect('scripts'), ...collect('tools')].sort();
const failed = [];

for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', path.join(ROOT, file)], { stdio: 'pipe' });
    if (!QUIET) console.log(`  ok    ${file}`);
  } catch (error) {
    failed.push({ file, message: String(error.stderr || error.message).trim() });
  }
}

if (failed.length) {
  console.error('');
  for (const item of failed) {
    console.error(`  FAIL  ${item.file}`);
    console.error(item.message.split('\n').slice(0, 4).map((line) => `        ${line}`).join('\n'));
  }
  console.error(`\n语法检查失败：${failed.length} / ${files.length}`);
  process.exit(1);
}

console.log(`语法检查通过：${files.length} 个文件`);
