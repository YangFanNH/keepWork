#!/usr/bin/env node
'use strict';
/**
 * 历史隐私清洗：把仓库里残留的本机标识替换成占位符。
 *
 * 为什么需要它：早期提交（v1.3.x 之前）在 README、docs、诊断脚本里写过
 * 本机的 Windows 用户名与主机名，后来虽然在现代码里清干净了，但历史提交
 * 仍然留着旧版本 —— 推到公开仓库后翻历史就能看到。所以在首次推送之前
 * 用 git filter-branch 逐提交跑一遍本脚本，把旧内容一起换掉。
 *
 * 为什么按字节替换而不是按字符串：仓库里同时存在 UTF-8 源码与 GBK 的
 * .cmd/.bat，用 utf8 读 GBK 文件会得到替换字符、写回就把历史文件改坏了。
 * 待清洗的标识全是 ASCII，字节级 indexOf 对任何编码都安全。
 *
 * 为什么标识要拆开拼：脚本本身会入库，如果直接写死用户名，清洗完脚本
 * 自己又成了一个泄露点。
 *
 * 用法：
 *   node tools/scrub-history.js              # 清洗当前仓库工作树
 *   node tools/scrub-history.js <dir>        # 清洗指定目录（filter-branch 用）
 *   node tools/scrub-history.js --check      # 只检查不修改，有残留则退出码 1
 *   node tools/scrub-history.js --history --check   # 检查全部历史提交
 *
 * 退出码：0 干净 / 已清洗；1 发现残留；2 路径或 git 错误。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// 本机标识（拆开写，避免脚本自身被命中）
const USER = 'YF' + 'NH';
const HOST = 'LAPTOP-' + USER;

// 顺序即优先级：长串先替换，否则裸用户名会把 `C:\Users\<用户名>` 提前拆碎。
const RULES = [
  [`${HOST}\\${USER}`, '<host>\\<user>'],
  [HOST, '<host>'],
  [`C:\\Users\\${USER}`, 'C:\\Users\\<user>'],
  [`C:/Users/${USER}`, 'C:/Users/<user>'],
  [`/Users/${USER}`, '/Users/<user>'],
  [USER, '<user>'],
].map(([from, to]) => [Buffer.from(from, 'utf8'), Buffer.from(to, 'utf8')]);

// 不进入的目录：版本库内部、依赖、内置运行时、构建产物
const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'runtime', 'output', 'release',
  'dist', 'out', 'stage', 'update', '.backup', '.tmp', '.workbuddy',
]);

// 单文件上限：仓库里最大的是 inject.js（1.5 MB），留余量
const MAX_BYTES = 8 * 1024 * 1024;

function replaceInBuffer(buf) {
  let changed = false;
  for (const [from, to] of RULES) {
    let idx = buf.indexOf(from);
    while (idx !== -1) {
      buf = Buffer.concat([buf.subarray(0, idx), to, buf.subarray(idx + from.length)]);
      idx = buf.indexOf(from, idx + to.length);
      changed = true;
    }
  }
  return changed ? buf : null;
}

function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

/**
 * 检查历史提交（不只是当前工作树）。
 *
 * 判据用 `git log -S`：某串在历史里出现过、后来被删掉，仍会留下一条记录，
 * 正好对应「当前干净但旧版本能看到」这种最难发现的情况。
 * 只查最宽泛的那条规则（裸用户名），其余规则都是它的子串。
 */
function checkHistory(root) {
  const needle = RULES[RULES.length - 1][0].toString('utf8');
  const res = spawnSync('git', ['log', '--all', '--oneline', '-S', needle], {
    cwd: root,
    encoding: 'utf8',
  });
  if (res.error || res.status !== 0) {
    console.error(`git 调用失败：${(res.stderr || (res.error && res.error.message) || '').trim()}`);
    process.exit(2);
  }
  const commits = (res.stdout || '').trim().split('\n').filter(Boolean);
  if (commits.length) {
    console.error(`历史提交里有本机标识残留，涉及 ${commits.length} 个提交：`);
    for (const line of commits.slice(0, 10)) console.error(`  ${line}`);
    if (commits.length > 10) console.error(`  ...其余 ${commits.length - 10} 个`);
    console.error('跑 tools/scrub-history-git.sh 重写历史，再重新检查。');
    process.exit(1);
  }
  console.log('历史提交未发现本机标识');
}

function main() {
  const args = process.argv.slice(2);
  const checkOnly = args.includes('--check');
  const historyMode = args.includes('--history');
  const target = args.find((a) => !a.startsWith('--')) || path.resolve(__dirname, '..');
  const root = path.resolve(target);

  if (!fs.existsSync(root)) {
    console.error(`路径不存在：${root}`);
    process.exit(2);
  }

  if (historyMode) {
    checkHistory(root);
    return;
  }

  const files = [];
  walk(root, files);

  const hits = [];
  let written = 0;

  for (const file of files) {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    if (!stat.size || stat.size > MAX_BYTES) continue;

    let buf;
    try {
      buf = fs.readFileSync(file);
    } catch {
      continue;
    }

    const next = replaceInBuffer(buf);
    if (!next) continue;

    hits.push(path.relative(root, file) || file);
    if (!checkOnly) {
      try {
        fs.writeFileSync(file, next);
        written += 1;
      } catch (err) {
        console.error(`写入失败 ${file}：${err.message}`);
      }
    }
  }

  if (checkOnly) {
    if (hits.length) {
      console.error(`发现 ${hits.length} 个文件残留本机标识：`);
      for (const f of hits.slice(0, 20)) console.error(`  ${f}`);
      if (hits.length > 20) console.error(`  ...其余 ${hits.length - 20} 个`);
      process.exit(1);
    }
    console.log('未发现残留本机标识');
    return;
  }

  console.log(`扫描 ${files.length} 个文件，清洗 ${written} 个`);
}

main();
