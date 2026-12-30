#!/usr/bin/env node
'use strict';
/**
 * 日志尾读 64KB 窗口与 rendererLog 微批回归（2026-12-30）。
 *
 * 背景：readLogTail 原实现 fs.readFileSync 整份 daemon.log（本机已 6MB+，上限 10MB）
 * 再 split 只为取最后 120 行；rendererLog 每条宿主 console 事件同步 appendFileSync。
 * 改完后守住：
 *   1. 只读文件末尾 64KB，返回行数受 maxLines 限制，最后一行为真实末行
 *   2. token/authorization 脱敏保持生效
 *   3. 窗口落在行中间/多字节边界时丢弃残行，不返回半截乱码
 *   4. rendererLog 批量写入、级别过滤默认只落 error/warning/assert（可用 env 放开）
 *   5. 定时修复与 cwd 定时器受 env 门控，revision 单一真源
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log(`  [PASS] ${name}`); }
  else { failed += 1; console.log(`  [FAIL] ${name}${detail ? ` —— ${detail}` : ''}`); }
}

const daemonFile = path.resolve(__dirname, '..', 'scripts', 'daemon.js');
const daemon = fs.readFileSync(daemonFile, 'utf8');

// 抽取 readLogTail 可执行源码（从 function readLogTail 到下一个顶层函数前）
const start = daemon.indexOf('function readLogTail(maxLines = 120)');
const end = daemon.indexOf('\nasync function collectDiagnostics', start);
if (start < 0 || end < 0) {
  console.error('无法抽取 readLogTail');
  process.exit(1);
}
const readLogTailCode = daemon.slice(start, end);
check('readLogTail 不再整文件 readFileSync', !/readFileSync\(\s*logFile\(/.test(readLogTailCode));
check('readLogTail 使用 64KB 窗口与 fstat/readSync', readLogTailCode.includes('MAX_TAIL_BYTES = 64 * 1024') && readLogTailCode.includes('fs.fstatSync') && readLogTailCode.includes('fs.readSync'));
const readLogTail = new Function('fs', 'logFile', 'DATA_DIR', `${readLogTailCode}\nreturn readLogTail;`)(fs, () => currentFile, '');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-log-tail-'));
let currentFile = path.join(dir, 'daemon.log');

console.log('readLogTail 64KB 窗口回归');
try {
  // 1. 大文件：前 100 行旧日志 + 2000 行较新日志，总量远超 64KB
  const lines = [];
  for (let i = 0; i < 100; i++) lines.push(`old-${i}`);
  for (let i = 0; i < 2000; i++) lines.push(`recent-${i} ${'x'.repeat(60)}`);
  lines.push('authorization: Bearer secret-token-12345 accessToken=abc999');
  fs.writeFileSync(currentFile, lines.join('\n') + '\n');
  const got = readLogTail(120);
  check('大文件只返回 maxLines=120 行', got.length === 120, `len=${got.length}`);
  check('最后一行是文件真实末行', got[got.length - 1].includes('<redacted>'));
  check('authorization Bearer 被脱敏', !got[got.length - 1].includes('secret-token-12345') && got[got.length - 1].includes('Bearer <redacted>'));
  check('accessToken 值被脱敏', !got[got.length - 1].includes('abc999'));
  check('没有把过早的旧日志带回来', !got.some((l) => l.startsWith('old-')));

  // 2. 小文件（<64KB）：全部按行返回
  fs.writeFileSync(currentFile, 'a\nb\nc\n');
  const small = readLogTail(120);
  check('小文件全部行返回', small.length === 3 && small[2] === 'c');

  // 3. 超过 64KB 且窗口起点落在某行中间：丢弃首残行，返回的每行都是完整行
  const longLines = [];
  for (let i = 0; i < 200; i++) longLines.push(`line-${i} ${'y'.repeat(700)}`);
  fs.writeFileSync(currentFile, longLines.join('\n') + '\n');
  const tail = readLogTail(1000);
  check('窗口起点落行中时返回的第一行不是半截行',
    tail.length > 0 && /^line-\d+ /.test(tail[0]), `first=${tail[0] && tail[0].slice(0, 30)}`);
  check('尾行正常（完整读完所有可见完整行）', tail[tail.length - 1].startsWith('line-199 '));

  // 4. 空文件返回空数组不抛错
  fs.writeFileSync(currentFile, '');
  check('空文件返回空数组', readLogTail(120).length === 0);

  // 5. 文件不存在不抛错
  currentFile = path.join(dir, 'missing.log');
  check('文件不存在返回空数组', readLogTail(120).length === 0);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('rendererLog 微批与过滤回归');
check('rendererLog 使用缓冲队列 + 250ms 定时 flush',
  daemon.includes('function flushRendererLog()') && daemon.includes('RENDERER_LOG_FLUSH_MS = 250') && daemon.includes('rendererLogPending'));
check('rendererLog 缓冲超限会丢弃并记录 dropped 计数（64KB 上限）',
  daemon.includes('RENDERER_LOG_BUFFER_LIMIT = 64 * 1024') && daemon.includes('rendererLogDropped'));
check('daemon 退出前同步 flush 残余缓冲（SIGTERM/SIGINT/exit）',
  daemon.includes("process.on('exit', () => { flushRendererLog();") && (daemon.match(/flushRendererLog\(\);/g) || []).length >= 3);
check('console 默认只落 error/warning/assert，可用 KEEPWORK_RENDERER_LOG_ALL=1 放开',
  daemon.includes("type !== 'error' && type !== 'warning' && type !== 'assert' && process.env.KEEPWORK_RENDERER_LOG_ALL !== '1'"));
check('rendererLog 单条内容有 4000 字上限防巨行撑爆缓冲',
  daemon.includes("redactDiagnosticText(args.join(' ')).slice(0, 4000)"));
check('sessionCwdRepairTimer 受 env 门控（默认环境零空转定时器）',
  daemon.includes("if (process.env.KEEPWORK_REPAIR_MISSING_SESSION_WORKSPACES === '1') {") && daemon.includes('const sessionCwdRepairTimer'));
check('revision 计算单一真源：lib 导出、daemon 委托',
  daemon.includes('return autoCopyTargetRowRevision(row);') && daemon.includes('return autoCopyTargetStateRevision(row);') &&
  fs.readFileSync(path.resolve(__dirname, '..', 'scripts', 'lib.js'), 'utf8').includes('autoCopyTargetRowRevision,'));

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
