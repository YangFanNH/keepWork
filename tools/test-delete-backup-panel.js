'use strict';
// 验证「已删除会话的备份」在会话面板可见、可搜索、可恢复。
// 后端 API 早已存在（/api/sessions/delete-backups 与 /restore），
// 但此前只有 tools/restore-deleted-session.js 这个 CLI 入口，用户在面板里看不到。

const fs = require('node:fs');
const path = require('node:path');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

const inject = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'inject.js'), 'utf8');
const daemon = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'daemon.js'), 'utf8');

console.log('场景 1：工具栏有常驻入口');
{
  check('工具栏有「删除备份」按钮', /id="wbs-sess-backups"/.test(inject));
  check('按钮带数量徽章', /id="wbs-sess-backups-count"/.test(inject));
  // 备份入口必须常驻：分叉按钮是 display:none（无冲突时隐藏），备份按钮不能这样，
  // 否则用户永远找不到「我删掉的会话还能不能救回来」的答案。
  const backupBtnLine = (inject.match(/<button[^>]*id="wbs-sess-backups"[^>]*>/) || [])[0] || '';
  check('入口不随数量隐藏（0 份也要看得见）',
    backupBtnLine.length > 0 && !/display:\s*none/.test(backupBtnLine), backupBtnLine);
  check('有弹窗骨架', /id="wbs-bk-modal"/.test(inject) && /id="wbs-bk-body"/.test(inject));
  check('有搜索框与汇总', /id="wbs-bk-search"/.test(inject) && /id="wbs-bk-summary"/.test(inject));
}

console.log('场景 2：列表与交互');
{
  check('读取备份列表 API', /api\('\/api\/sessions\/delete-backups'\)/.test(inject));
  check('恢复走 restore API', /api\('\/api\/sessions\/delete-backups\/restore'/.test(inject));
  check('显示剩余天数（到期提醒）', /剩余 ' \+ remaining \+ ' 天/.test(inject) || /剩余/.test(inject));
  check('临近清理有强调样式', /wbs-bk-left is-urgent|is-urgent/.test(inject));
  check('显示标题 / 账号 / 文件数 / 大小', /wbs-bk-title/.test(inject) && /wbs-bk-account/.test(inject) && /个文件/.test(inject));
  check('恢复前有确认并说明不会覆盖', /恢复不会覆盖任何现有会话/.test(inject));
  check('恢复中禁用按钮防重复提交', /backupState\.busyDir/.test(inject));
  check('恢复成功后刷新会话列表', /恢复成功[\s\S]{0,400}?loadSessions/.test(inject) || /loadSessions\(\)/.test(inject));
  check('支持按标题/账号搜索', /function filteredBackups\(\)/.test(inject));
  check('搜索无结果时给出下一步', /换个关键词或清空搜索框/.test(inject));
  check('空状态说明备份从哪来', /在会话列表里删除会话后/.test(inject));
}

console.log('场景 3：事件绑定与样式');
{
  check('按钮绑定打开弹窗', /backupsBtn\.addEventListener\('click', openBackupsModal\)/.test(inject));
  check('搜索框实时过滤', /backupsSearch\.addEventListener\('input'/.test(inject));
  check('恢复按钮走事件委托', /data-bk-restore/.test(inject) && /closest\('\[data-bk-restore\]'\)/.test(inject));
  check('面板构建后预取数量', /refreshBackupsBadge\(\)/.test(inject));
  check('有面板样式', /'\.wbs-bk-dialog\{/.test(inject) && /'\.wbs-bk-item\{/.test(inject));
  check('徽章空态弱化显示', /wbs-sess-trash\.is-empty b/.test(inject));
}

console.log('场景 4：后端契约仍成立');
{
  check('列表接口存在', /p === '\/api\/sessions\/delete-backups'/.test(daemon));
  check('恢复接口存在', /p === '\/api\/sessions\/delete-backups\/restore'/.test(daemon));
  check('恢复校验备份路径不越界', /resolved\.startsWith\(root \+ path\.sep\)/.test(daemon));
  check('备份保留 30 天', /DEFAULT_RETENTION_MS/.test(
    fs.readFileSync(path.join(__dirname, '..', 'scripts', 'session-delete-backup.js'), 'utf8')));
}

console.log('场景 5：主动彻底删除（单条 + 清空全部）');
{
  const backupMod = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'session-delete-backup.js'), 'utf8');
  check('每条备份有「彻底删除」按钮', /data-bk-delete=/.test(inject) && /彻底删除/.test(inject));
  check('底部有「清空全部备份」按钮', /id="wbs-bk-clear-all"/.test(inject) && /清空全部备份/.test(inject));
  check('删除与清空走事件绑定',
    /closest\('\[data-bk-delete\]'\)/.test(inject) && /clearAllBackups/.test(inject));
  check('删除与清空均有二次确认且提示无法恢复',
    /确定彻底删除备份/.test(inject) && /确定彻底清空全部/.test(inject) && /删除后无法恢复/.test(inject));
  check('前端调用主动删除 API', /api\('\/api\/sessions\/delete-backups\/delete'/.test(inject));
  check('后端提供主动删除路由', /p === '\/api\/sessions\/delete-backups\/delete'/.test(daemon));
  check('后端备份删除模块导出 removeDeleteBackup 与 clearDeleteBackups',
    /function removeDeleteBackup\(/.test(backupMod) && /function clearDeleteBackups\(/.test(backupMod));
  check('后端删除前校验路径不越界与清单有效',
    /resolveSafeBackupDir/.test(backupMod) && /keepWork-session-delete-backup/.test(backupMod));
  check('清空全部不受默认列表 200 条上限限制', /limit:\s*Number\.MAX_SAFE_INTEGER/.test(backupMod));
}

console.log('场景 6：兼容旧品牌 WorkDaddy 清单，失败原因透传前端');
{
  const backupMod = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'session-delete-backup.js'), 'utf8');
  check('接受旧品牌 WorkDaddy-session-delete-backup', /WorkDaddy-session-delete-backup/.test(backupMod) && /VALID_BACKUP_KINDS/.test(backupMod));
  check('读取/删除统一走 isValidBackupManifest', (backupMod.match(/isValidBackupManifest\(/g) || []).length >= 3);
  check('删除接口回传 errors 数组', /failed: result\.failed \|\| 0, errors: result\.errors \|\| \[\]/.test(daemon));
  check('清空失败 toast 展示具体原因', /result\.errors\[0\]/.test(inject) && /份失败' \+ \(firstErr/.test(inject));
}

console.log('');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
