'use strict';
// 验证「无标题与冗余会话检测及一键清除」全链路：
// 1) scripts/session-cleanup.js 的四分类规则、保护期、运行态/未知体积排除、重复内容 SHA-256 校验；
// 2) scripts/daemon.js 的 GET /api/sessions/cleanup/scan 契约、共享模式与删除后刷新宿主列表；
// 3) scripts/inject.js 的常驻工具栏按钮、二级弹窗挂载与滚动隔离、秒清/二次确认分支及样式顺序。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

const cleanup = require('../scripts/session-cleanup.js');
const daemon = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'daemon.js'), 'utf8');
const inject = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'inject.js'), 'utf8');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-session-cleanup-'));
const projDir = path.join(tmpRoot, 'projects', 'proj-1');
fs.mkdirSync(projDir, { recursive: true });

function writeJsonl(id, content) {
  const file = path.join(projDir, id + '.jsonl');
  fs.writeFileSync(file, content, 'utf8');
  return Buffer.byteLength(content, 'utf8');
}

const NOW = 1_798_200_000_000;
const MIN = 60 * 1000;

try {
  console.log('场景 1：纯检测模块分类规则与防误删护栏');
  {
    const idPrewarmOld = 'prewarm-old';
    const idPrewarmNew = 'prewarm-new';
    const idEmptyOld = 'empty-old';
    const idEmptyNew = 'empty-new';
    const idEmptyTitled = 'empty-titled';
    const idUntitledContent = 'untitled-content';
    const idBusy = 'busy-empty';
    const idUnknown = 'unknown-size';
    const idDupNew = 'dup-new';
    const idDupOld = 'dup-old';
    const idSameMetaDiffA = 'diff-a';
    const idSameMetaDiffB = 'diff-b';
    const idLinKeep = 'lin-keep';
    const idLinDup = 'lin-dup';
    const idLinForkA = 'lin-fork-a';
    const idLinForkB = 'lin-fork-b';

    const contentUntitled = '{"role":"user","text":"hello"}\n';
    const sizeUntitled = writeJsonl(idUntitledContent, contentUntitled);

    const dupBody = '{"role":"user","text":"same content"}\n{"role":"assistant","text":"ok"}\n';
    const sizeDupNew = writeJsonl(idDupNew, dupBody);
    const sizeDupOld = writeJsonl(idDupOld, dupBody);

    const sizeDiffA = writeJsonl(idSameMetaDiffA, '{"role":"user","text":"version A"}\n');
    const sizeDiffB = writeJsonl(idSameMetaDiffB, '{"role":"user","text":"version B"}\n');

    const linBody = '{"role":"user","text":"lineage same"}\n';
    const sizeLinKeep = writeJsonl(idLinKeep, linBody);
    const sizeLinDup = writeJsonl(idLinDup, linBody);

    const sizeForkA = writeJsonl(idLinForkA, '{"role":"user","text":"branch one"}\n');
    const sizeForkB = writeJsonl(idLinForkB, '{"role":"user","text":"branch two"}\n');

    const rows = [
      { id: idPrewarmOld, user_id: 'u1', title: '', custom_title: '', status: 'active', cwd: 'E:\\Repo\\A', last_activity_at: NOW - 5 * MIN, session_settings: JSON.stringify({ conversationTags: { wbHomeTaskPrewarm: true } }) },
      { id: idPrewarmNew, user_id: 'u1', title: '', custom_title: '', status: 'active', cwd: 'E:\\Repo\\A', last_activity_at: NOW - 30 * 1000, session_settings: JSON.stringify({ conversationTags: { wbHomeTaskPrewarm: true } }) },
      { id: idEmptyOld, user_id: 'u1', title: '', custom_title: '', status: 'active', cwd: 'E:\\Repo\\A', last_activity_at: NOW - 15 * MIN },
      { id: idEmptyNew, user_id: 'u1', title: '', custom_title: '', status: 'active', cwd: 'E:\\Repo\\A', last_activity_at: NOW - 3 * MIN },
      { id: idEmptyTitled, user_id: 'u1', title: '空壳有标题', custom_title: '', status: 'active', cwd: 'E:\\Repo\\A', last_activity_at: NOW - 20 * MIN },
      { id: idUntitledContent, user_id: 'u1', title: '', custom_title: '', status: 'active', cwd: 'E:\\Repo\\A', last_activity_at: NOW - 30 * MIN },
      { id: idBusy, user_id: 'u1', title: '', custom_title: '', status: 'working', cwd: 'E:\\Repo\\A', last_activity_at: NOW - 60 * MIN },
      { id: idUnknown, user_id: 'u1', title: '', custom_title: '', status: 'active', cwd: 'E:\\Repo\\A', last_activity_at: NOW - 60 * MIN },
      { id: idDupNew, user_id: 'u1', title: '重复标题', custom_title: '', status: 'active', cwd: 'E:/Repo/B/', last_activity_at: NOW - 10 * MIN },
      { id: idDupOld, user_id: 'u1', title: '重复标题', custom_title: '', status: 'active', cwd: 'e:\\Repo\\B', last_activity_at: NOW - 40 * MIN },
      { id: idSameMetaDiffA, user_id: 'u1', title: '同名不同内容', custom_title: '', status: 'active', cwd: 'E:\\Repo\\B', last_activity_at: NOW - 10 * MIN },
      { id: idSameMetaDiffB, user_id: 'u1', title: '同名不同内容', custom_title: '', status: 'active', cwd: 'E:\\Repo\\B', last_activity_at: NOW - 20 * MIN },
      { id: idLinKeep, user_id: 'u1', title: '同源会话A', custom_title: '', status: 'active', cwd: 'E:\\Repo\\C', last_activity_at: NOW - 5 * MIN },
      { id: idLinDup, user_id: 'u1', title: '同源会话A旧', custom_title: '', status: 'active', cwd: 'E:\\Repo\\C', last_activity_at: NOW - 25 * MIN },
      { id: idLinForkA, user_id: 'u1', title: '真分叉A', custom_title: '', status: 'active', cwd: 'E:\\Repo\\D', last_activity_at: NOW - 5 * MIN },
      { id: idLinForkB, user_id: 'u1', title: '真分叉B', custom_title: '', status: 'active', cwd: 'E:\\Repo\\D', last_activity_at: NOW - 25 * MIN },
    ];

    const sizes = new Map([
      [idPrewarmOld, 0], [idPrewarmNew, 0], [idEmptyOld, 0], [idEmptyNew, 0],
      [idEmptyTitled, 0], [idUntitledContent, sizeUntitled], [idBusy, 0],
      [idUnknown, null], [idDupNew, sizeDupNew], [idDupOld, sizeDupOld],
      [idSameMetaDiffA, sizeDiffA], [idSameMetaDiffB, sizeDiffB],
      [idLinKeep, sizeLinKeep], [idLinDup, sizeLinDup],
      [idLinForkA, sizeForkA], [idLinForkB, sizeForkB],
    ]);

    const hasTranscript = (id) => {
      try {
        const st = fs.lstatSync(path.join(projDir, id + '.jsonl'));
        return st.isFile() && st.size > 0;
      } catch (_) { return false; }
    };

    const res = cleanup.classifyRedundantSessions({
      rows,
      sizes,
      hasTranscript,
      readTranscriptHash: (id) => cleanup.hashSessionTranscript(tmpRoot, id),
      lineageGroups: [
        { lineageId: 'lin-1', uid: 'u1', memberIds: [idLinKeep, idLinDup] },
        { lineageId: 'lin-2', uid: 'u1', memberIds: [idLinForkA, idLinForkB] },
      ],
      now: NOW,
    });

    const byId = new Map(res.items.map((item) => [item.id, item]));
    check('预热空壳(>2分钟)归入 empty-untitled 且默认勾选',
      byId.get(idPrewarmOld)?.category === 'empty-untitled' && byId.get(idPrewarmOld)?.reasonCode === 'prewarm-empty' && byId.get(idPrewarmOld)?.defaultSelected === true);
    check('预热空壳(<2分钟)列出但默认不勾选',
      byId.get(idPrewarmNew)?.category === 'empty-untitled' && byId.get(idPrewarmNew)?.defaultSelected === false);
    check('普通无标题空会话(>10分钟)默认勾选',
      byId.get(idEmptyOld)?.category === 'empty-untitled' && byId.get(idEmptyOld)?.defaultSelected === true);
    check('普通无标题空会话(<10分钟)保护期内不默认勾选',
      byId.get(idEmptyNew)?.category === 'empty-untitled' && byId.get(idEmptyNew)?.reasonLabel === '刚刚新建' && byId.get(idEmptyNew)?.defaultSelected === false);
    check('有标题空内容(>10分钟)归入 empty-titled 且默认勾选',
      byId.get(idEmptyTitled)?.category === 'empty-titled' && byId.get(idEmptyTitled)?.defaultSelected === true);
    check('无标题但含内容归入 untitled-content 且绝不默认勾选',
      byId.get(idUntitledContent)?.category === 'untitled-content' && byId.get(idUntitledContent)?.defaultSelected === false);
    check('运行中会话被完全排除', !byId.has(idBusy));
    check('体积未知(null)会话不误判为空壳', !byId.has(idUnknown));
    check('同账号同空间(大小写/斜杠归一)同标题同内容只删旧份',
      !byId.has(idDupNew) && byId.get(idDupOld)?.category === 'duplicate' && byId.get(idDupOld)?.duplicateOf === idDupNew && byId.get(idDupOld)?.defaultSelected === true);
    check('同标题同大小但内容不同不误判为重复',
      !byId.has(idSameMetaDiffA) && !byId.has(idSameMetaDiffB));
    check('同 lineage+uid 内容一致的冗余成员保留最新份并标记旧份',
      !byId.has(idLinKeep) && byId.get(idLinDup)?.category === 'duplicate' && byId.get(idLinDup)?.duplicateOf === idLinKeep);
    check('同 lineage+uid 内容不同的真分叉不误判',
      !byId.has(idLinForkA) && !byId.has(idLinForkB));
    check('汇总 counts 与 recommendedCount 准确',
      res.counts['empty-untitled'] === 4 && res.counts['empty-titled'] === 1 && res.counts.duplicate === 2 && res.counts['untitled-content'] === 1 && res.recommendedCount === 5,
      JSON.stringify({ counts: res.counts, recommendedCount: res.recommendedCount }));
    check('非法会话 ID 无法触发路径穿越哈希',
      cleanup.hashSessionTranscript(tmpRoot, '../secret') === null && cleanup.hashSessionTranscript(tmpRoot, 'a/b') === null);
  }

  console.log('场景 2：daemon.js 扫描路由与删除后列表刷新契约');
  {
    check('daemon 引入 session-cleanup.js', /require\('\.\/session-cleanup\.js'\)/.test(daemon));
    check('暴露 GET /api/sessions/cleanup/scan 路由',
      /req\.method === 'GET' && p === '\/api\/sessions\/cleanup\/scan'/.test(daemon));
    check('扫描接口适配共享会话模式',
      /p === '\/api\/sessions\/cleanup\/scan'[\s\S]{0,600}?sharedSessions\.readSharedSessionSettings/.test(daemon));
    check('仅 WorkBuddy 单独读取 session_settings 并容错降级',
      /SELECT id, session_settings FROM sessions WHERE [\s\S]{0,120}?\.catch\(\(\) => \[\]\)/.test(daemon));
    check('POST /api/sessions/delete 删除当前账号会话后刷新 WorkBuddy 原生列表',
      /await refreshWorkBuddySessionList\(currentUid, 'sessions-delete'\)/.test(daemon));
  }

  console.log('场景 3：inject.js UI、弹窗规范与安全删除协议');
  {
    const btnLine = (inject.match(/<button[^>]*id="wbs-sess-cleanup"[^>]*>/) || [])[0] || '';
    check('工具栏有常驻「清理冗余」按钮与徽章',
      btnLine.length > 0 && !/display:\s*none/.test(btnLine) && /id="wbs-sess-cleanup-count"/.test(inject));
    check('弹窗骨架完整（快捷选择/主体/底部一键清除按钮）',
      /id="wbs-cleanup-modal"/.test(inject)
      && /id="wbs-cleanup-sel-rec"/.test(inject)
      && /id="wbs-cleanup-body"/.test(inject)
      && /id="wbs-cleanup-apply"/.test(inject));
    check('弹窗独立提升挂载到 .wbs-panel 并绑定滚轮隔离',
      /modalPanel\.appendChild\(cleanupModalEl\)/.test(inject)
      && /bindModalScrollIsolation\(cleanupModalEl\)/.test(inject));
    check('批量模式同步禁用清理按钮',
      /#wbs-sess-import,#wbs-sess-cleanup/.test(inject));
    check('复用 /api/sessions/delete 两阶段 previewToken 删除协议',
      /function applyCleanupSelected\(\)[\s\S]{0,1400}?preview: true[\s\S]{0,500}?previewToken: token/.test(inject));
    check('含内容/重复项弹窗二次确认，纯 0B 空壳一键清除',
      /hasContent = picked\.some/.test(inject)
      && /window\.confirm\(msgLines\.join\('\\n'\)\)/.test(inject));
    check('针对旧 daemon 404 给出友好重启提示',
      /function cleanupErrorText\(error\)[\s\S]{0,300}?\/not found\|404\/i/.test(inject));
    check('openCleanupModal / refreshCleanupBadge 已接入且基础样式顺序正确',
      /function openCleanupModal\(\)/.test(inject)
      && /refreshCleanupBadge\(\)/.test(inject)
      && inject.indexOf("'.wbs-modal{width:420px") < inject.indexOf("'.wbs-cleanup-dialog{"));
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log('');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
