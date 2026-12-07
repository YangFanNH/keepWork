'use strict';
// 验证冲突解决向导的「逐条差异」计算（只读）。
// 依据：VS Code 三方合并必须显示共同祖先；syncthis chunk-by-chunk 逐条决定；
// OneDrive「不确定时 Keep both」—— 绝不自动丢弃任何一侧。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sync = require('../scripts/session-sync.js');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-diff-'));
// readSnapshot 只把 projects/<项目>/__session__.jsonl 认作 transcript。
const PROJECT = 'demo';

function writeSession(id, records) {
  const dir = path.join(ROOT, 'projects', PROJECT);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, id + '.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}
function rec(sessionId, text, role = 'user') {
  return { type: 'message', sessionId, role, content: text };
}
function snapshotOf(id, records, aliases) {
  writeSession(id, records);
  return sync.readSnapshot(ROOT, id, aliases || [id, 'A', 'B'], null);
}

console.log('场景 1：共同祖先与两侧独有');
{
  const common = [rec('A', '共同 1'), rec('A', '共同 2')];
  const a = snapshotOf('A', common.concat([rec('A', 'A 独有 1'), rec('A', 'A 独有 2')]));
  const b = snapshotOf('B', common.concat([rec('B', 'B 独有 1')]));
  const diff = sync.diffTranscript(a, b);
  check('共同前缀长度正确', diff.prefix === 2, String(diff.prefix));
  check('两侧总数正确', diff.sourceTotal === 4 && diff.targetTotal === 3, `${diff.sourceTotal}/${diff.targetTotal}`);
  check('A 独有 2 条', diff.onlySource.length === 2, String(diff.onlySource.length));
  check('B 独有 1 条', diff.onlyTarget.length === 1, String(diff.onlyTarget.length));
  check('独有记录带摘要文本', diff.onlySource[0].text.includes('A 独有 1'), diff.onlySource[0].text);
  check('独有记录带角色', diff.onlySource[0].role === 'user', diff.onlySource[0].role);
  check('独有记录带序号（从 1 起）', diff.onlySource[0].index === 3, String(diff.onlySource[0].index));
  check('未截断', diff.truncated === false);
}

console.log('场景 2：完全一致 / 无差异');
{
  const same = [rec('A', 'x'), rec('A', 'y')];
  const a = snapshotOf('A', same);
  const b = snapshotOf('B', same);
  const diff = sync.diffTranscript(a, b);
  check('前缀等于全部', diff.prefix === 2);
  check('两侧都无独有', diff.onlySource.length === 0 && diff.onlyTarget.length === 0);
}

console.log('场景 3：源是目标的祖先（单侧扩展）');
{
  const a = snapshotOf('A', [rec('A', '1'), rec('A', '2')]);
  const b = snapshotOf('B', [rec('B', '1'), rec('B', '2'), rec('B', '3')]);
  const diff = sync.diffTranscript(a, b);
  check('A 无独有', diff.onlySource.length === 0, String(diff.onlySource.length));
  check('B 独有 1 条', diff.onlyTarget.length === 1, String(diff.onlyTarget.length));
  check('前缀为 2', diff.prefix === 2);
}

console.log('场景 4：重复记录不算分叉');
{
  // B 侧重复了 A 已有的记录：不是分叉，只是重复，不应出现在 onlyTarget。
  const shared = rec('A', '共享');
  const a = snapshotOf('A', [shared, rec('A', 'A 新增')]);
  const b = snapshotOf('B', [shared, shared, rec('B', 'B 新增')]);
  const diff = sync.diffTranscript(a, b);
  check('重复记录被跳过', diff.onlyTarget.length === 1, String(diff.onlyTarget.length));
  check('只有真正独有的才算差异', diff.onlyTarget[0].text.includes('B 新增'), diff.onlyTarget[0].text);
}

console.log('场景 5：两侧独有内容相同（可安全自动融合）');
{
  // 注意：canonicalTranscriptRecord 会把 sessionId 归一化，所以两侧「同内容」
  // 的记录 digest 相同 —— 这在真实场景是正确的（同一内容不算分叉）。
  // 真正可自动融合的是：两侧独有记录互为对方已有内容，即纯顺序差异。
  const x = rec('A', 'X');
  const y = rec('A', 'Y');
  const a = snapshotOf('A', [rec('A', '共同'), x, y]);
  const b = snapshotOf('B', [rec('B', '共同'), y, x]);
  const diff = sync.diffTranscript(a, b);
  check('顺序差异时目标侧不产生「真独有」', diff.onlyTarget.length === 0, String(diff.onlyTarget.length));
  // 源侧前缀后已含 X/Y，目标侧同内容只是顺序不同：不产生真独有，也不会重复计数。
  check('不误判为内容分叉', diff.sameContentDifferentOrder === false);
  check('reordered 字段存在（供向导判断纯顺序差异）', Array.isArray(diff.reordered));
}

console.log('场景 5b：单侧扩展不是顺序差异');
{
  const a = snapshotOf('A', [rec('A', '共同')]);
  const b = snapshotOf('B', [rec('B', '共同'), rec('B', '新增')]);
  const diff = sync.diffTranscript(a, b);
  check('单侧扩展不误判为顺序差异', diff.sameContentDifferentOrder === false);
}

console.log('场景 6：截断保护');
{
  const many = [];
  for (let i = 0; i < 30; i += 1) many.push(rec('A', 'A' + i));
  const a = snapshotOf('A', [rec('A', '共同')].concat(many));
  const b = snapshotOf('B', [rec('B', '共同')]);
  const diff = sync.diffTranscript(a, b, { limit: 5 });
  check('按 limit 截断', diff.onlySource.length === 5, String(diff.onlySource.length));
  check('标记截断', diff.truncated === true);
}

console.log('场景 7：异常路径');
{
  const a = snapshotOf('A', [rec('A', 'x')]);
  let threw = false;
  try { sync.diffTranscript(a, { transcriptKey: 'other', files: new Map(), id: 'B', aliases: [] }); } catch (_) { threw = true; }
  check('消息文件位置不一致时报错', threw);
  let threw2 = false;
  try { sync.diffTranscript(a, { transcriptKey: a.transcriptKey, files: new Map(), id: 'B', aliases: [] }); } catch (_) { threw2 = true; }
  check('消息文件缺失时报错', threw2);
}

console.log('场景 8：摘要提取健壮性');
{
  check('字符串 content', sync.transcriptLinePreview(JSON.stringify({ role: 'user', content: '你好' })).text === '你好');
  check('数组 content', sync.transcriptLinePreview(JSON.stringify({ role: 'assistant', content: [{ text: 'A' }, { text: 'B' }] })).text === 'A B');
  check('嵌套 message', sync.transcriptLinePreview(JSON.stringify({ role: 'user', message: { content: '嵌套' } })).text === '嵌套');
  check('空白折叠', sync.transcriptLinePreview(JSON.stringify({ role: 'user', content: 'a\n\n  b' })).text === 'a b');
  check('超长截断到 400 字', sync.transcriptLinePreview(JSON.stringify({ role: 'user', content: 'x'.repeat(900) })).text.length === 400);
  check('非法 JSON 不抛', sync.transcriptLinePreview('{not json').role === 'unknown');
  check('非对象不抛', sync.transcriptLinePreview('null').role === 'unknown');
}

console.log('场景 9：只读保证');
{
  const a = snapshotOf('A', [rec('A', '1'), rec('A', '2')]);
  const b = snapshotOf('B', [rec('B', '1'), rec('B', '9')]);
  const before = fs.readFileSync(path.join(ROOT, 'projects', PROJECT, 'A.jsonl'), 'utf8');
  sync.diffTranscript(a, b);
  const after = fs.readFileSync(path.join(ROOT, 'projects', PROJECT, 'A.jsonl'), 'utf8');
  check('diffTranscript 不修改任何文件', before === after);
}

console.log('场景 10：向导源码不变量');
{
  const inject = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'inject.js'), 'utf8');
  const daemon = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'daemon.js'), 'utf8');
  check('有向导弹窗骨架', /id="wbs-wiz-modal"/.test(inject) && /id="wbs-wiz-body"/.test(inject));
  check('显示共同祖先', /wbs-wiz-ancestor/.test(inject) && /共同祖先/.test(inject));
  // 命名必须用真实账号昵称，不能用「本地/远端/我方/对方」——
  // VS Code 官方警告 ours/theirs 在 rebase 下会反转，用户会选错边。
  const wizardCode = inject.slice(inject.indexOf('var wizardState'), inject.indexOf('function openWizard'));
  check('两侧用真实账号昵称（不用本地/远端）',
    /wizardSideLabel/.test(wizardCode)
    && !/['"`]本地['"`]|['"`]远端['"`]|['"`]我方['"`]|['"`]对方['"`]/.test(wizardCode));
  check('默认全部「都留」（不自动丢弃）',
    /wizardRows\(\)\.forEach\(function \(row\) \{ wizardState\.picks\[wizardRowKey\(row\)\] = 'both'; \}\)/.test(inject));
  check('未选完时应用按钮禁用', /\(pending \|\| wizardState\.submitting \? ' disabled' : ''\)/.test(inject));
  check('有结果预览与条数', /wbs-wiz-preview/.test(inject) && /合并后共/.test(inject));
  check('「都留」有重复内容警告', /可能出现重复内容/.test(inject));
  check('应用前二次确认', /确认按当前选择统一两侧/.test(inject));
  check('有批量选择', /data-wiz-bulk="all-both"/.test(inject) && /data-wiz-bulk="all-source"/.test(inject));
  check('入口在冲突列表里', /data-div-act="wizard"/.test(inject));
  check('后端有 diff 接口', /p === '\/api\/sessions\/diverged\/diff'/.test(daemon));
  check('后端 diff 为只读实现', /async function describeDivergenceDiff/.test(daemon) && /sessionSync\.diffTranscript/.test(daemon));
}

try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (_) {}

console.log('');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
