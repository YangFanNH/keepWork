'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let checks = 0;
function check(ok, message) {
  checks += 1;
  if (!ok) throw new Error(message);
  console.log('  [PASS] ' + message);
}

// isolated: test the synchronous cached reader in each process to avoid port data.
const root = path.join(os.tmpdir(), 'kw-cache-' + process.pid);
fs.mkdirSync(root, { recursive: true });
try {
  // The production module is allowed to read files, but this fixture uses a
  // synthetic data file only. Never touch real account/session stores here.
  const automation = require(path.resolve('scripts/automation.js'));
  const task = { schemaVersion: 3, id: 'task_probe', name: '缓存测试', trigger: { type: 'manual' }, schedule: { type: 'manual' }, steps: [] };
  automation.writeAutomations(root, [task]);
  const snap = automation.readAutomationsSnapshot(root);
  check(Array.isArray(snap) && snap.length === 1, '只读快照返回任务数组');
  check(snap[0].name === '缓存测试', '快照内容与写入一致');
  check(automation.readAutomations(root)[0] !== snap[0], '普通读取返回副本（不污染缓存）');
  automation.writeAutomations(root, [{ ...task, name: '改名后' }]);
  check(automation.readAutomationsSnapshot(root)[0].name === '改名后', '写入后快照读取立即失效');
  const first = automation.readAutomations(root);
  first[0].name = '调用方修改';
  check(automation.readAutomations(root)[0].name === '改名后', '调用方原地修改不污染缓存');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
void fs;
void os;
void path;
console.log(`通过 ${checks} 项`);
