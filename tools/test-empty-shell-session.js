'use strict';
// 空壳会话（官方首页预热行）不该被当成同步失败。
//
// 依据实测：2026-12-13 11:20 切换账号后浮层提示「同步完成，1 个会话失败」，
// 原因是「双方会话消息文件均缺失，未同步」，会话 c9b4e830 的
// session_settings 带 conversationTags.wbHomeTaskPrewarm，title/custom_title 皆空，
// session_usage 0 条，projects/ 下没有任何 <id>.jsonl —— 它从未产生消息，
// 「重试失败项」永远失败，且 sessions-reconcile 每 15 分钟重复报一次。
//
// 本套测试锁三件事：
// 1) hasSessionTranscript 的判定与快照语义一致（只认 <id>.jsonl，且非空）；
// 2) 空壳会话不进复制计划、copySessionRecord 也直接跳过；
// 3) 「双方会话消息文件均缺失」归入 skipped 而不是 failed。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

const sessionSync = require('../scripts/session-sync.js');
const daemon = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'daemon.js'), 'utf8');
const inject = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'inject.js'), 'utf8');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-empty-shell-'));
const SID = 'c9b4e830-fd86-424d-bec6-d3919f9470f2';

console.log('场景 1：hasSessionTranscript 与快照语义一致');
{
  // 目录结构照搬宿主：<root>/projects/<项目目录>/<id>.jsonl
  const projA = path.join(ROOT, 'projects', 'proj-a');
  fs.mkdirSync(projA, { recursive: true });
  check('没有任何消息文件 → false', sessionSync.hasSessionTranscript(ROOT, SID) === false);

  // 只有同名目录（附属文件目录）不算有消息：快照只把 __session__.jsonl 当 transcript
  fs.mkdirSync(path.join(projA, SID), { recursive: true });
  fs.writeFileSync(path.join(projA, SID, 'center.backup.lock'), 'x');
  check('只有同名附属目录 → 仍为 false', sessionSync.hasSessionTranscript(ROOT, SID) === false);

  // 空文件也不代表有消息（官方会先建空 journal）
  fs.writeFileSync(path.join(projA, SID + '.jsonl'), '');
  check('空 journal → false', sessionSync.hasSessionTranscript(ROOT, SID) === false);

  fs.writeFileSync(path.join(projA, SID + '.jsonl'), '{"type":"message"}\n');
  check('有内容的 journal → true', sessionSync.hasSessionTranscript(ROOT, SID) === true);

  // 消息文件在任意项目目录下都算（会话 cwd 变了会新建项目目录）
  const projB = path.join(ROOT, 'projects', 'proj-b');
  fs.mkdirSync(projB, { recursive: true });
  const other = 'bdef2764-3e26-406d-b93b-9c464d4387ff';
  fs.writeFileSync(path.join(projB, other + '.jsonl'), '{"type":"message"}\n');
  check('换项目目录也能找到 → true', sessionSync.hasSessionTranscript(ROOT, other) === true);

  check('非法会话 id 直接 false', sessionSync.hasSessionTranscript(ROOT, '../etc') === false);
  check('空 root 直接 false', sessionSync.hasSessionTranscript('', SID) === false);
  check('不存在的 root 直接 false',
    sessionSync.hasSessionTranscript(path.join(ROOT, 'nope'), SID) === false);
}

console.log('场景 2：空壳判定只在「标题也为空」时生效');
{
  const fn = daemon.slice(daemon.indexOf('function isEmptyShellSessionRow'), daemon.indexOf('function isTaskSessionRecord'));
  check('先看自定义标题/标题', /if \(String\(row\.custom_title \|\| row\.title \|\| ''\)\.trim\(\)\) return false;/.test(fn));
  check('无 transcript 才判空壳', /!sessionSync\.hasSessionTranscript\(PROFILE\.dataRoot/.test(fn));
  check('读文件异常时不误判（返回 false）', /catch \(_\) \{ return false; \}/.test(fn));
}

console.log('场景 3：空壳会话不进复制计划');
{
  const plan = daemon.slice(daemon.indexOf('async function buildAutoCopyPlan'), daemon.indexOf('function startAutoCopyJob'));
  check('计划在选中后过滤空壳', /isAutoCopySessionSelected\(rules, row\)\)[\s\S]{0,200}?\.filter\(\(row\) => !isEmptyShellSessionRow\(row\)\)/.test(plan));
  check('切号补齐的 missing 也排除空壳',
    /if \(isEmptyShellSessionRow\(row\)\) return false;/.test(daemon));
}

console.log('场景 4：复制入口直接跳过空壳（自动/补齐/手动共用）');
{
  const copy = daemon.slice(daemon.indexOf('async function copySessionRecord'), daemon.indexOf('function startAutoCopyJob'));
  check('读出行后判定空壳', /if \(isEmptyShellSessionRow\(sourceRow\)\) \{/.test(copy));
  check('返回 skipped 而不是抛错', /status: 'skipped', sourceId: sourceRow\.id, targetId: null[\s\S]{0,120}?skipReason: 'empty-shell'/.test(copy));
  check('跳过时清脏标记（否则每轮重复判定）', /if \(isEmptyShellSessionRow\(sourceRow\)\) \{\s*\n\s*finishAutoDirty\(null\);/.test(copy));
}

console.log('场景 5：「双方消息文件均缺失」是跳过项，不是失败项');
{
  check('worker 的 skip 名单包含第三种缺失',
    /'会话消息文件没有消息，未同步', '会话消息文件为空，未同步', '双方会话消息文件均缺失，未同步'\]\.includes\(errorText\)/.test(daemon));
  check('跳过仍清脏标记', /detail\.skipReason = 'empty-message-file';/.test(daemon));
  check('原因文案仍保留（日志可追溯）', /双方会话消息文件均缺失，未同步/.test(daemon));
  // 浮层只把 failed 计入失败；skipped 不弹「N 个会话失败」
  check('浮层失败计数只来自 failed 分组',
    /var failureCount = failures\.length/.test(inject) && /item\.status \|\| ''\) !== 'conflict'/.test(inject));
}

fs.rmSync(ROOT, { recursive: true, force: true });

console.log('');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
if (fail) process.exitCode = 1;
