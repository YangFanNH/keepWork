#!/usr/bin/env node
'use strict';
/**
 * readAutomations 缓存回归。
 *
 * 背景：daemon 的 1s 调度与前端 2.5s 轮询会反复读同一份 automations.json，
 * 无缓存时每秒读盘解析约 1.4 次。加了按 (mtimeMs, size) 的读缓存后，
 * 必须守住三件事，否则会出现「改了任务但界面/调度还是旧值」的幽灵故障：
 *
 *   1. 写入后必须能立刻读到新值（不能依赖 mtime 精度）
 *   2. 返回的必须是副本 —— daemon.js 里有 allTasks[i] = ... / task.enabled = ...
 *      这类原地修改，共享引用会污染缓存
 *   3. 文件被外部改动（换 mtime/size）后必须失效
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const automation = require(path.resolve(__dirname, '..', 'scripts', 'automation.js'));

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log(`  [PASS] ${name}`); }
  else { failed += 1; console.log(`  [FAIL] ${name}${detail ? ` —— ${detail}` : ''}`); }
}

function task(id, extra) {
  return Object.assign({
    schemaVersion: 3,
    id,
    name: '任务 ' + id,
    description: '',
    enabled: true,
    trigger: { type: 'manual' },
    schedule: { type: 'manual' },
    variables: {},
    steps: [{ op: 'logic.delay', ms: 1000 }],
    onSuccess: [],
    onFailure: [],
    updatedAt: 1700000000000,
  }, extra || {});
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-automation-cache-'));
const storeFile = path.join(dir, 'automations.json');

console.log('readAutomations 读缓存回归');

try {
  // 基线写入
  automation.writeAutomations(dir, [task('task_a'), task('task_b')]);

  // 1. 连续读两次，内容一致（缓存命中路径）
  const first = automation.readAutomations(dir);
  const second = automation.readAutomations(dir);
  check('连续读结果一致', JSON.stringify(first) === JSON.stringify(second));
  check('读到 2 个任务', first.length === 2);

  // 2. 调用方原地修改返回值，不能污染缓存
  first[0].name = '被调用方改掉的名字';
  first[0].enabled = false;
  first.push(task('task_injected'));
  const third = automation.readAutomations(dir);
  check('原地修改数组长度不污染缓存', third.length === 2, `实际 ${third.length}`);
  check('原地修改字段不污染缓存', third[0].name === '任务 task_a', `实际 ${third[0].name}`);
  check('原地修改 enabled 不污染缓存', third[0].enabled === true);

  // 3. 写入后立刻读到新值（同一 mtime 粒度内也要成立）
  const before = automation.readAutomations(dir);
  const updated = before.map((item) => Object.assign({}, item, { name: item.name + '（改名）' }));
  automation.writeAutomations(dir, updated);
  const after = automation.readAutomations(dir);
  check('写入后立刻读到新值', after[0].name === '任务 task_a（改名）', `实际 ${after[0].name}`);

  // 4. 删除任务后读到的是新集合，不是缓存的旧集合
  automation.writeAutomations(dir, [task('task_only')]);
  const shrunk = automation.readAutomations(dir);
  check('写入后集合规模更新', shrunk.length === 1, `实际 ${shrunk.length}`);
  check('写入后集合内容更新', shrunk[0].id === 'task_only', `实际 ${shrunk[0].id}`);

  // 5. 外部改动文件（绕过 writeAutomations）后必须失效
  const external = [task('task_external', { name: '外部写入', description: 'x'.repeat(200) })];
  fs.writeFileSync(storeFile, JSON.stringify(external, null, 2) + '\n');
  const reread = automation.readAutomations(dir);
  check('外部改动内容后缓存失效', reread.length === 1 && reread[0].id === 'task_external',
    `实际 ${reread.map((t) => t.id).join(',')}`);

  // 6. 文件不存在时返回空数组，且不残留缓存
  fs.unlinkSync(storeFile);
  check('文件缺失返回空数组', Array.isArray(automation.readAutomations(dir)) && automation.readAutomations(dir).length === 0);

  // 7. 文件损坏时不抛异常
  fs.writeFileSync(storeFile, '{ 这不是 JSON');
  let corruptOk = false;
  try { corruptOk = Array.isArray(automation.readAutomations(dir)); } catch (_) { corruptOk = false; }
  check('文件损坏返回空数组不抛异常', corruptOk);

  // 8. 多目录互不串味（缓存按文件路径区分）
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-automation-cache-b-'));
  automation.writeAutomations(dir, [task('task_dir_a')]);
  automation.writeAutomations(dirB, [task('task_dir_b'), task('task_dir_b2')]);
  const readA = automation.readAutomations(dir);
  const readB = automation.readAutomations(dirB);
  check('多目录缓存互不干扰', readA.length === 1 && readB.length === 2,
    `A=${readA.length} B=${readB.length}`);
  fs.rmSync(dirB, { recursive: true, force: true });
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
