#!/usr/bin/env node
'use strict';
/**
 * buildInjectScript 缓存行为回归。
 *
 * 背景：2026-12-25 落地「注入脚本按源文件指纹缓存」时，`injectScriptCache = ...`
 * 被写在 `return (...)` 之后（不可达语句），而且本来缓存的还是未替换占位符的
 * `source`；`verify-sources` 只查字面量 `injectScriptCache` 存在，因此长期假绿：
 * 每次页面对 CDP 注入 / 独立控制台刷新都同步读 9 个文件、重做 11 次全串替换，
 * 实测单次 28-34ms。本测试盯住三件事：
 *
 *   1. 连续调用第二次命中缓存：不读盘（readFileSync 次数为 0）且返回同一个字符串引用
 *   2. 返回的是「所有占位符替换完成后」的最终串，不含 __WBS_*__ 残留
 *   3. 源文件指纹（mtime/size/ctime）变化后缓存失效重建，但第二次重新缓存生效
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const daemonFile = path.join(ROOT, 'scripts', 'daemon.js');

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log(`  [PASS] ${name}`); }
  else { failed += 1; console.log(`  [FAIL] ${name}${detail ? ` —— ${detail}` : ''}`); }
}

const source = fs.readFileSync(daemonFile, 'utf8');
const start = source.indexOf('function buildInjectScript()');
const endMarker = '\nfunction injectWidgetManual()';
const end = source.indexOf(endMarker, start);
if (start < 0 || end < 0) {
  console.error('无法从 daemon.js 抽取 buildInjectScript（锚点缺失），测试失效');
  process.exit(1);
}
const fnCode = source.slice(start, end).trim();
// 只抽取函数 + 紧邻的 let injectScriptCache 声明；若未来代码移动需同步锚点。
if (!fnCode.includes('let injectScriptCache = null;')) {
  console.error('抽取片段缺少 injectScriptCache 声明');
  process.exit(1);
}

let statCalls = 0;
let readCalls = 0;
let bumpStamp = false;
const fakeFs = Object.create(fs);
fakeFs.statSync = (file, opts) => {
  statCalls += 1;
  const info = fs.statSync(file, opts);
  if (bumpStamp) {
    // 不改真实文件，只在测试内模拟一个源文件的 mtime 变化以触发缓存失效
    return Object.assign(Object.create(info), info, { mtimeMs: info.mtimeMs + 1234, ctimeMs: info.ctimeMs + 1234 });
  }
  return info;
};
fakeFs.readFileSync = (file, opts) => {
  readCalls += 1;
  const text = fs.readFileSync(file, opts);
  // 模拟源文件内容也一起变化（不触碰真实磁盘）：用于证明失效后返回的是新内容
  if (bumpStamp && typeof file === 'string' && file.endsWith('inject.js') && typeof text === 'string') {
    return `${text}\n/* cache-rebuild-probe */`;
  }
  return text;
};

const scriptsDir = path.join(ROOT, 'scripts');
const runner = new Function(
  'fs', 'path', 'HOST', 'ACTUAL_PORT', 'API_TOKEN', 'PROFILE', 'DAEMON_VERSION',
  'process', 'rendererBridgeSource', '__dirname', '__filename',
  `${fnCode}\nreturn { buildInjectScript, getCache: () => injectScriptCache };`
);
const env = runner(
  fakeFs, path, '127.0.0.1', 19876, 'test-token-abc123',
  { id: 'workbuddy-cn', kind: 'workbuddy', capabilities: {}, appName: 'keepWork' },
  '2.8.2', process, () => '', scriptsDir, path.join(scriptsDir, 'daemon.js')
);

console.log('buildInjectScript 缓存行为回归');

try {
  // 1. 首次调用：允许读盘并拼接
  statCalls = 0; readCalls = 0;
  const first = env.buildInjectScript();
  check('首次调用返回字符串', typeof first === 'string' && first.length > 500000, `length=${first && first.length}`);
  check('首次调用完成写入缓存', !!env.getCache() && env.getCache().script === first);
  check('返回的是占位符替换后的最终串',
    first.includes('http://127.0.0.1:19876') && first.includes('test-token-abc123') &&
    !/__WBS_(?:API|VERSION|API_TOKEN|DIAGNOSTICS_ENABLED|PROFILE|CAPS|AVATAR_LOGO|LOGO|BUDDY_MARK|PLATFORM)__/.test(first));
  check('首次调用确实读入注入源文件', readCalls >= 5, `readCalls=${readCalls}`);

  // 2. 第二次调用：缓存命中，不能读盘，返回同一引用
  statCalls = 0; readCalls = 0;
  const second = env.buildInjectScript();
  check('缓存命中时不再读取任何注入源文件', readCalls === 0, `readCalls=${readCalls}`);
  check('缓存命中仍做指纹校验（statSync）', statCalls > 0, `statCalls=${statCalls}`);
  check('缓存命中返回同一个字符串引用', second === first);

  // 3. 指纹变化（模拟源文件 mtime 变动）：必须失效重建，而不是永久返回旧字符串
  bumpStamp = true;
  statCalls = 0; readCalls = 0;
  const rebuilt = env.buildInjectScript();
  check('指纹变化后缓存失效并重新读盘拼接', readCalls >= 5, `readCalls=${readCalls}`);
  check('指纹变化后返回重新拼接的新内容（不再是旧串）', rebuilt !== first && rebuilt.includes('cache-rebuild-probe'));
  check('重建结果仍是完整最终串（无占位符残留）',
    rebuilt.includes('http://127.0.0.1:19876') && !rebuilt.includes('__WBS_API_TOKEN__'));
  check('重建后缓存已更新为最新串', !!env.getCache() && env.getCache().script === rebuilt);

  // 4. 随后同一指纹再调：恢复缓存命中
  readCalls = 0;
  const fourth = env.buildInjectScript();
  check('重建后同一指纹再次命中缓存', fourth === rebuilt && readCalls === 0, `readCalls=${readCalls}`);

  // 5. 关键回归：旧实现把缓存写在 return 后，getCache 恒为 null
  check('cache 不为空（旧实现此处为 null）', env.getCache() !== null);
} catch (error) {
  failed += 1;
  console.error(`  [FAIL] 测试抛出异常 —— ${error && error.stack || error}`);
}

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
