'use strict';
// 验证旧品牌（WorkDaddy）数据目录的一次性导入：
//   1. 用户数据（账号、meta、自动化、会话备份）被复制到新目录
//   2. 可再生/机器相关的条目被跳过（client-tmp、update、日志、锁、提权许可）
//   3. 目标已存在的文件不被覆盖
//   4. 导入后写标记，重复调用不再动手
//   5. 旧版 daemon 还在跑时整轮跳过，且不写标记（下次启动重试）

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { migrateBrandDataDir, finishBrandMigration, BRAND_MIGRATION_MARKER } = require('../scripts/lib.js');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

function tmpdir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `keepwork-${label}-`));
}

function write(file, content = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function cleanup(...dirs) {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
}

console.log('场景 1：用户数据被完整复制');
{
  const source = tmpdir('src');
  const target = tmpdir('dst');
  write(path.join(source, 'accounts', 'uid-a.info'), '{"uid":"a"}');
  write(path.join(source, 'accounts', 'uid-b.info'), '{"uid":"b"}');
  write(path.join(source, 'meta.json'), '{"sessions":3}');
  write(path.join(source, 'automations.json'), '[]');
  write(path.join(source, 'session-delete-backups', '2026-12-01', 'uid8-sess-1', 'payload.json'), '{}');
  write(path.join(source, 'themes', 'dark.css'), 'body{}');

  const result = migrateBrandDataDir(source, target, { allowCustomDir: true });
  check('reason = migrated', result.reason === 'migrated', result.reason);
  check('统计到 6 个文件', result.files === 6, `实际 ${result.files}`);
  check('账号文件到位', fs.readFileSync(path.join(target, 'accounts', 'uid-a.info'), 'utf8') === '{"uid":"a"}');
  check('嵌套备份目录到位',
    fs.existsSync(path.join(target, 'session-delete-backups', '2026-12-01', 'uid8-sess-1', 'payload.json')));
  check('写入迁移标记', fs.existsSync(path.join(target, BRAND_MIGRATION_MARKER)));
  cleanup(source, target);
}

console.log('场景 2：可再生与机器相关的条目被跳过');
{
  const source = tmpdir('src');
  const target = tmpdir('dst');
  write(path.join(source, 'meta.json'), '{}');
  write(path.join(source, 'client-tmp', 'blob.bin'), 'cache');
  write(path.join(source, 'update', 'setup.exe'), 'pkg');
  write(path.join(source, 'telemetry', 'event.json'), '{}');
  write(path.join(source, 'daemon.log'), 'log');
  write(path.join(source, 'renderer.log.1'), 'log');
  write(path.join(source, 'native-launcher.log'), 'log');
  write(path.join(source, '.daemon.lock'), '{"pid":1}');
  write(path.join(source, 'cdp-port.json'), '{}');
  write(path.join(source, 'windows-elevated-consent.json'), '{}');
  write(path.join(source, 'credit-usage.db-shm'), 'shm');
  write(path.join(source, 'credit-usage.db-wal'), 'wal');
  write(path.join(source, 'credit-usage.db'), 'db');

  const result = migrateBrandDataDir(source, target, { allowCustomDir: true });
  check('只复制 meta.json 与 db', result.files === 2, `实际 ${result.files}`);
  for (const name of ['client-tmp', 'update', 'telemetry', 'daemon.log', 'renderer.log.1',
    'native-launcher.log', '.daemon.lock', 'cdp-port.json', 'windows-elevated-consent.json',
    'credit-usage.db-shm', 'credit-usage.db-wal']) {
    check(`未导入 ${name}`, !fs.existsSync(path.join(target, name)));
  }
  check('credit-usage.db 已导入', fs.existsSync(path.join(target, 'credit-usage.db')));
  cleanup(source, target);
}

console.log('场景 3：目标已有同名文件时不覆盖');
{
  const source = tmpdir('src');
  const target = tmpdir('dst');
  write(path.join(source, 'meta.json'), '{"from":"old"}');
  write(path.join(source, 'mask.json'), '{"from":"old"}');
  write(path.join(target, 'meta.json'), '{"from":"new"}');

  const result = migrateBrandDataDir(source, target, { allowCustomDir: true });
  check('meta.json 保持新值',
    fs.readFileSync(path.join(target, 'meta.json'), 'utf8') === '{"from":"new"}');
  check('mask.json 被导入',
    fs.readFileSync(path.join(target, 'mask.json'), 'utf8') === '{"from":"old"}');
  check('跳过计数 >= 1', result.skipped >= 1, `实际 ${result.skipped}`);
  cleanup(source, target);
}

console.log('场景 4：幂等');
{
  const source = tmpdir('src');
  const target = tmpdir('dst');
  write(path.join(source, 'meta.json'), '{}');
  migrateBrandDataDir(source, target, { allowCustomDir: true });
  write(path.join(source, 'late.json'), '{}');

  const again = migrateBrandDataDir(source, target, { allowCustomDir: true });
  check('第二次 reason = done', again.reason === 'done', again.reason);
  check('第二次不再复制', !fs.existsSync(path.join(target, 'late.json')));
  cleanup(source, target);
}

console.log('场景 5：旧版仍在运行时跳过，且不写标记');
{
  const source = tmpdir('src');
  const target = tmpdir('dst');
  write(path.join(source, 'meta.json'), '{}');
  write(path.join(source, '.daemon.lock'), JSON.stringify({ pid: process.pid }));

  const result = migrateBrandDataDir(source, target, { allowCustomDir: true });
  check('reason = source-running', result.reason === 'source-running', result.reason);
  check('未复制任何文件', !fs.existsSync(path.join(target, 'meta.json')));
  check('未写标记（下次启动重试）', !fs.existsSync(path.join(target, BRAND_MIGRATION_MARKER)));
  cleanup(source, target);
}

console.log('场景 6：边界');
{
  const source = tmpdir('src');
  const target = tmpdir('dst');
  check('源目录不存在 → no-source',
    migrateBrandDataDir(path.join(source, 'missing'), target, { allowCustomDir: true }).reason === 'no-source');
  check('源与目标相同 → same-dir',
    migrateBrandDataDir(source, source, { allowCustomDir: true }).reason === 'same-dir');
  check('非默认数据目录且未显式允许 → custom-dir',
    migrateBrandDataDir(source, target).reason === 'custom-dir');
  cleanup(source, target);
}

console.log('场景 7：大目录延后，再由 finishBrandMigration 补齐');
{
  const source = tmpdir('src');
  const target = tmpdir('dst');
  write(path.join(source, 'accounts', 'uid-a.info'), '{}');
  write(path.join(source, 'session-delete-backups', 'd1', 's1', 'payload.json'), '{}');
  write(path.join(source, 'session-sync-backups', 'd1', 's1.json'), '{}');

  const first = migrateBrandDataDir(source, target, { allowCustomDir: true, deferHeavy: true });
  check('首轮 reason = deferred', first.reason === 'deferred', first.reason);
  check('延后清单含两个备份目录',
    first.deferred.includes('session-delete-backups') && first.deferred.includes('session-sync-backups'),
    JSON.stringify(first.deferred));
  check('账号已同步导入', fs.existsSync(path.join(target, 'accounts', 'uid-a.info')));
  check('备份目录尚未导入', !fs.existsSync(path.join(target, 'session-delete-backups')));
  check('首轮不写标记', !fs.existsSync(path.join(target, BRAND_MIGRATION_MARKER)));

  const second = finishBrandMigration(source, target);
  check('补齐 reason = migrated', second.reason === 'migrated', second.reason);
  check('删除备份已到位',
    fs.existsSync(path.join(target, 'session-delete-backups', 'd1', 's1', 'payload.json')));
  check('同步备份已到位',
    fs.existsSync(path.join(target, 'session-sync-backups', 'd1', 's1.json')));
  check('补齐后写标记', fs.existsSync(path.join(target, BRAND_MIGRATION_MARKER)));
  cleanup(source, target);
}

console.log('场景 8：试运行不落盘');
{
  const source = tmpdir('src');
  const target = tmpdir('dst');
  write(path.join(source, 'meta.json'), '{}');
  write(path.join(source, 'accounts', 'a.info'), '{}');

  const result = migrateBrandDataDir(source, target, { allowCustomDir: true, dryRun: true });
  check('reason = dry-run', result.reason === 'dry-run', result.reason);
  check('统计到 2 个文件', result.files === 2, `实际 ${result.files}`);
  check('目标目录未被写入', fs.readdirSync(target).length === 0);
  cleanup(source, target);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
