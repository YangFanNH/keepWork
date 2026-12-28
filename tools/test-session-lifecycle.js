'use strict';
// 会话生命周期（删除/归档/未读）与删除备份回归。
// 重点保证：软删除升级为真删除、一直存活不算复活、显式恢复才算复活、删除必须先备份。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  normalizeLifecycle, planLifecycleMerge,
} = require('../scripts/session-lifecycle-sync.js');
const {
  createDeleteBackup, readDeleteBackup, listDeleteBackups, pruneDeleteBackups, removeDeleteBackup, clearDeleteBackups,
} = require('../scripts/session-delete-backup.js');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

const live = (id, extra = {}) => normalizeLifecycle(Object.assign({
  id, deleted_at: -1, status: 'completed', unread: 0, updated_at: 100,
}, extra));

console.log('场景 1：两侧一致 → 无删除/恢复动作');
{
  const plan = planLifecycleMerge({ a: live('a1'), b: live('b1') });
  check('不删除', !plan.actions.a.delete && !plan.actions.b.delete);
  check('状态与未读不变', plan.actions.a.setStatus === null && plan.actions.b.setUnread === null);
}

console.log('场景 2：一侧软删除 → 两侧都升级为真删除');
{
  const a = live('a1', { deleted_at: 500, updated_at: 500 });
  const b = live('b1');
  const plan = planLifecycleMerge({ a, b });
  check('合并结果为已删除', plan.merged.deleted === true && plan.merged.deletedAt === 500);
  check('存活侧也要真删除', plan.actions.b.delete === true);
  check('软删除侧升级为真删除', plan.actions.a.delete === true);
}

console.log('场景 3：基线已删除且两侧行都已消失 → 无动作（幂等）');
{
  const base = { deleted: true, deletedAt: 500, status: 'completed', unread: 0 };
  const gone = Object.assign(normalizeLifecycle(null), { exists: false, deleted: true, deletedAt: 500 });
  const plan = planLifecycleMerge({ a: gone, b: gone, base });
  check('不重复删除', !plan.actions.a.delete && !plan.actions.b.delete);
  check('删除状态保持', plan.merged.deleted === true && plan.merged.deletedAt === 500);
}

console.log('场景 4：一直存活不算复活（关键回归）');
{
  const base = { deleted: false, deletedAt: 0, status: 'completed', unread: 0 };
  const a = live('a1', { deleted_at: 500, updated_at: 500 });
  const b = live('b1', { updated_at: 9000 });
  const plan = planLifecycleMerge({ a, b, base });
  check('删除必须传播过去', plan.merged.deleted === true);
  check('存活侧被真删除', plan.actions.b.delete === true);
  check('未误判复活', plan.resurrected === false);
}

console.log('场景 5：显式恢复才算复活');
{
  const base = { deleted: true, deletedAt: 500, status: 'completed', unread: 0 };
  const a = Object.assign(normalizeLifecycle(null), { exists: false, deleted: true, deletedAt: 500 });
  const b = live('b1', { updated_at: 900 });
  const plan = planLifecycleMerge({
    a, b, base,
    observed: { a: { deleted: { value: true, at: 500 } }, b: { deleted: { value: false, at: 1000 } } },
  });
  check('复活', plan.merged.deleted === false && plan.resurrected === true);
  check('已删除侧需要从备份恢复', plan.actions.a.restore === true);
}

console.log('场景 6：归档传播');
{
  const a = live('a1', { status: 'archived' });
  const b = live('b1');
  const plan = planLifecycleMerge({ a, b });
  check('两侧都归档', plan.merged.status === 'archived');
  check('未归档侧被改', plan.actions.b.setStatus === 'archived');
}

console.log('场景 7：取消归档按时间线生效');
{
  const base = { deleted: false, deletedAt: 0, status: 'archived', unread: 0 };
  const a = live('a1', { status: 'archived' });
  const b = live('b1', { status: 'completed' });
  const plan = planLifecycleMerge({
    a, b, base,
    observed: { a: { status: { value: 'archived', at: 100 } }, b: { status: { value: 'completed', at: 2000 } } },
  });
  check('较晚的取消归档生效', plan.merged.status === 'completed');
  check('归档侧被取消', plan.actions.a.setStatus === 'completed');
}

console.log('场景 8：未读同步');
{
  const a = live('a1', { unread: 1 });
  const b = live('b1');
  const plan = planLifecycleMerge({ a, b });
  check('未读传播到另一侧', plan.merged.unread === 1 && plan.actions.b.setUnread === 1);
  check('已读侧不需要写', plan.actions.a.setUnread === null);
}

console.log('场景 9：在一侧读过 → 另一侧也变已读');
{
  const base = { deleted: false, deletedAt: 0, status: 'completed', unread: 1 };
  const a = live('a1', { unread: 0 });
  const b = live('b1', { unread: 1 });
  const plan = planLifecycleMerge({
    a, b, base,
    observed: { a: { unread: { value: 0, at: 300 } }, b: { unread: { value: 1, at: 100 } } },
  });
  check('已读生效', plan.merged.unread === 0);
  check('未读侧被改成已读', plan.actions.b.setUnread === 0);
}

console.log('场景 10：两侧同时删除 → 取较晚墓碑');
{
  const a = live('a1', { deleted_at: 500, updated_at: 500 });
  const b = live('b1', { deleted_at: 900, updated_at: 900 });
  const plan = planLifecycleMerge({ a, b });
  check('保留较晚删除时刻', plan.merged.deleted === true && plan.merged.deletedAt === 900);
}

console.log('场景 11：真删除备份（行 + 文件 + 清单）');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-del-backup-'));
  const dataRoot = path.join(dir, 'data');
  const id = '11111111-2222-3333-4444-555555555555';
  const transcript = path.join(dataRoot, 'projects', 'p1', id + '.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, '{"type":"message"}\n');
  const artifact = path.join(dataRoot, 'artifact-index', id + '.json');
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  fs.writeFileSync(artifact, '{"artifacts":[]}');
  const backup = createDeleteBackup({
    root: path.join(dir, 'backups'),
    uid: 'uid-aaaa',
    record: { id, title: '测试会话', user_id: 'uid-aaaa' },
    files: [
      { path: 'projects/p1/' + id + '.jsonl', source: transcript, size: fs.statSync(transcript).size },
      { path: 'artifact-index/' + id + '.json', source: artifact, size: fs.statSync(artifact).size },
    ],
    reason: 'test',
  });
  check('备份目录已生成', fs.existsSync(path.join(backup.dir, 'record.json')));
  check('文件按相对路径保留', fs.existsSync(path.join(backup.dir, 'files', 'projects', 'p1', id + '.jsonl')));
  const listed = listDeleteBackups(path.join(dir, 'backups'));
  check('列表能读到备份', listed.length === 1 && listed[0].id === id && listed[0].files === 2);
  const restored = readDeleteBackup(backup.dir);
  check('恢复载荷包含记录与文件', restored.record.id === id && restored.files.length === 2);
  check('恢复文件指向备份副本', fs.existsSync(restored.files[0].source));
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('场景 12：非法路径拒绝备份（不允许 ../ 或反斜杠）');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-del-backup-bad-'));
  const file = path.join(dir, 'x.bin');
  fs.writeFileSync(file, 'x');
  let threw = false;
  try {
    createDeleteBackup({
      root: path.join(dir, 'backups'), uid: 'u', record: { id: 'a'.repeat(20) },
      files: [{ path: '../escape/x.bin', source: file, size: 1 }],
    });
  } catch (_) { threw = true; }
  check('拒绝越界路径', threw);
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('场景 13：备份满 30 天自动彻底删除');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-del-prune-'));
  const dataRoot = path.join(dir, 'data');
  const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const file = path.join(dataRoot, 'projects', 'p', id + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x');
  const root = path.join(dir, 'backups');
  const day = 24 * 60 * 60 * 1000;
  const created = createDeleteBackup({
    root, uid: 'u1', record: { id }, files: [{ path: 'projects/p/' + id + '.jsonl', source: file, size: 1 }],
    now: 1000,
  });
  check('未到期时保留', pruneDeleteBackups(root, { now: 1000 + 10 * day }).removed === 0);
  check('备份仍在磁盘', fs.existsSync(created.dir));
  const result = pruneDeleteBackups(root, { now: 1000 + 31 * day });
  check('满 30 天被删除', result.removed === 1 && !fs.existsSync(created.dir));
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('场景 14：主动彻底删除单条备份（安全边界 + 清理空日期目录）');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-del-manual-'));
  const dataRoot = path.join(dir, 'data');
  const root = path.join(dir, 'backups');
  const id = 'bbbbbbbb-cccc-dddd-eeee-111111111111';
  const file = path.join(dataRoot, 'projects', 'p', id + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'hello world');
  const created = createDeleteBackup({
    root, uid: 'u1', record: { id, title: '测试单删' },
    files: [{ path: 'projects/p/' + id + '.jsonl', source: file, size: 11 }],
    now: Date.now(),
  });
  const dayDir = path.dirname(created.dir);
  const res = removeDeleteBackup(root, created.dir);
  check('单条删除成功并统计字节', res.removed === 1 && res.bytes === 11);
  check('备份目录已从磁盘移除', !fs.existsSync(created.dir));
  check('空的日期父目录被顺带清理', !fs.existsSync(dayDir));
  let outsideThrew = false;
  try { removeDeleteBackup(root, dataRoot); } catch (_) { outsideThrew = true; }
  check('拒绝越界目录删除', outsideThrew);
  const fakeDir = path.join(root, '2099-01-01', 'not-a-backup');
  fs.mkdirSync(fakeDir, { recursive: true });
  let fakeThrew = false;
  try { removeDeleteBackup(root, fakeDir); } catch (_) { fakeThrew = true; }
  check('拒绝非备份目录（缺少有效 record.json）', fakeThrew);
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('场景 15：批量删除与清空全部备份');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-del-clear-'));
  const dataRoot = path.join(dir, 'data');
  const root = path.join(dir, 'backups');
  const dirs = [];
  for (let i = 0; i < 3; i += 1) {
    const id = `cccccccc-dddd-eeee-ffff-00000000000${i}`;
    const file = path.join(dataRoot, 'projects', 'p', id + '.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '12345');
    const created = createDeleteBackup({
      root, uid: 'u1', record: { id },
      files: [{ path: 'projects/p/' + id + '.jsonl', source: file, size: 5 }],
      now: Date.now() + i * 1000,
    });
    dirs.push(created.dir);
  }
  const partial = clearDeleteBackups(root, { dirs: [dirs[0]] });
  check('批量删指定 1 份成功', partial.removed === 1 && partial.bytes === 5 && partial.failed === 0);
  check('其余 2 份仍保留', listDeleteBackups(root).length === 2);
  const all = clearDeleteBackups(root);
  check('清空全部删除剩余 2 份', all.removed === 2 && all.bytes === 10 && all.failed === 0);
  check('清空后列表为空', listDeleteBackups(root).length === 0);
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('场景 16：彻底删除覆盖 WorkBuddy 5.13.x 全部关联路径与附属表');
{
  const daemon = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'daemon.js'), 'utf8');
  for (const needle of [
    "id + '.meta.json'",
    "'plans'",
    "'changes-detail'",
    "'changes-index'",
    "'user-display'",
    "'assistant-display'",
    "'space-history', 'conversations'",
    "'file-tree-manifests'",
    'function deleteSessionSubtableRows(',
    'session_turn_interruptions',
    'session_model_switch_events',
    'function deleteEdgeSyncMappings(',
    'edge_sync_mapping',
    'edge_sync_image_mapping',
  ]) {
    check(`彻底删除覆盖 ${needle}`, daemon.includes(needle));
  }
}

console.log('场景 17：旧品牌 WorkDaddy 删除备份兼容删除/恢复，且拒绝伪造清单');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-legacy-kind-'));
  const dataRoot = path.join(dir, 'data');
  const root = path.join(dir, 'backups');
  const dirs = [];
  for (let i = 0; i < 3; i += 1) {
    const id = `dddddddd-eeee-ffff-0000-00000000000${i}`;
    const file = path.join(dataRoot, 'projects', 'p', id + '.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'abcde');
    const created = createDeleteBackup({
      root, uid: 'u1', record: { id, title: '旧品牌备份' + i },
      files: [{ path: 'projects/p/' + id + '.jsonl', source: file, size: 5 }],
      now: Date.now() + i * 1000,
    });
    // 模拟 WorkDaddy → keepWork 品牌迁移：record.json 原样保留旧 kind
    const mf = path.join(created.dir, 'record.json');
    const meta = JSON.parse(fs.readFileSync(mf, 'utf8'));
    meta.kind = 'WorkDaddy-session-delete-backup';
    fs.writeFileSync(mf, JSON.stringify(meta));
    dirs.push(created.dir);
  }
  check('旧品牌 kind 的备份仍在列表可见', listDeleteBackups(root).length === 3);
  check('旧品牌 kind 的备份可读取用于恢复', readDeleteBackup(dirs[0]).meta.kind === 'WorkDaddy-session-delete-backup');
  const single = removeDeleteBackup(root, dirs[0]);
  check('旧品牌 kind 单条彻底删除成功', single.removed === 1 && !fs.existsSync(dirs[0]));

  // 伪造 kind / 非普通目录不得被列表收录，也不得删除
  const fakeDir = path.join(root, '2099-01-01', 'fake-kind');
  fs.mkdirSync(fakeDir, { recursive: true });
  fs.writeFileSync(path.join(fakeDir, 'record.json'), JSON.stringify({
    kind: 'someone-else', version: 1, id: 'x', files: [], record: { id: 'x' },
  }));
  check('伪造 kind 的目录不出现在备份列表', listDeleteBackups(root).length === 2);
  let badKindRejected = false;
  try { removeDeleteBackup(root, fakeDir); } catch (e) { badKindRejected = e && e.code === 'INVALID_BACKUP_PATH'; }
  check('删除仍拒绝伪造 kind（安全边界不放宽）', badKindRejected && fs.existsSync(fakeDir));
  let readRejected = false;
  try { readDeleteBackup(fakeDir); } catch (_) { readRejected = true; }
  check('恢复读取仍拒绝伪造 kind', readRejected);

  // 把其中一份改成未知 version，验证批量删除失败时返回去重后的原因
  const badVerMf = path.join(dirs[1], 'record.json');
  const badVerMeta = JSON.parse(fs.readFileSync(badVerMf, 'utf8'));
  badVerMeta.version = 99;
  fs.writeFileSync(badVerMf, JSON.stringify(badVerMeta));
  const mixed = clearDeleteBackups(root, { dirs: [dirs[1], dirs[2]] });
  check('有效备份被删除、未知版本号被拒绝', mixed.removed === 1 && mixed.failed === 1 && !fs.existsSync(dirs[2]) && fs.existsSync(dirs[1]));
  const dedup = clearDeleteBackups(root, { dirs: [dirs[1], fakeDir] });
  check('批量失败原因去重且非空', dedup.removed === 0 && dedup.failed === 2 && dedup.errors.length === 1 && /不是有效的删除备份/.test(dedup.errors[0]));
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('');
console.log(`结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
