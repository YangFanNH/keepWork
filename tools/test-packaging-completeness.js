#!/usr/bin/env node
'use strict';
/**
 * 打包完整性回归。
 *
 * 2026-12-09 复查发现：macOS 打包脚本用**逐个列文件名**的方式拷贝运行时 JS，
 * 而账套里陆续新增的 8 个模块没同步进清单（credit-grants / credit-live-usage /
 * session-attr-sync / session-space-sync / session-lifecycle-sync /
 * session-delete-backup / session-divergence / session-sync-cache）。
 * daemon.js 在**顶层** require 它们，所以干净的 macOS 构建会启动即崩
 * MODULE_NOT_FOUND；而本地测试全部直接 require 仓库文件，永远发现不了。
 *
 * 本测试固定三件事：
 *   1. check-packaging.js 必须通过（枚举清单覆盖依赖闭包 + 无死引用）
 *   2. 曾经缺失的 8 个模块必须仍在 mac 清单里（防被"清理"掉）
 *   3. 清单内不得有重复项（重复说明是手工拼接，容易再漂移）
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPTS = path.join(ROOT, 'scripts');

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log(`  [PASS] ${name}`); }
  else { failed += 1; console.log(`  [FAIL] ${name}${detail ? ` —— ${detail}` : ''}`); }
}

console.log('打包完整性回归');

// 1. check-packaging 本身必须通过
const result = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'check-packaging.js'), '--json'], {
  encoding: 'utf8',
});
let parsed = null;
try { parsed = JSON.parse(result.stdout || '{}'); } catch (_) { parsed = null; }
check('check-packaging.js 可执行且输出 JSON', !!parsed);
check('打包完整性检查通过', !!parsed && parsed.ok === true,
  parsed && parsed.problems ? parsed.problems.map((p) => `${p.script}:${p.file}`).join(', ') : 'no output');

// 2. 抽查 mac 清单
const macBuild = fs.readFileSync(path.join(SCRIPTS, 'build-mac-dmg.sh'), 'utf8');
const listMatch = macBuild.match(/for f in ([\s\S]*?); do/);
check('mac 打包清单可解析', !!listMatch);
const listed = listMatch ? listMatch[1].split(/\s+/).filter(Boolean) : [];
const listedSet = new Set(listed);

const mustHave = [
  'daemon.js',
  'credit-grants.js',
  'credit-live-usage.js',
  'session-attr-sync.js',
  'session-space-sync.js',
  'session-lifecycle-sync.js',
  'session-delete-backup.js',
  'session-divergence.js',
  'session-sync-cache.js',
  'session-sync.js',
  'ui-port.js',
  'atomic-file-write.js',
  'checkin-result.js',
  'lib.js',
];
for (const file of mustHave) {
  check(`mac 清单含 ${file}`, listedSet.has(file));
}

// 3. 清单不该有重复项
const seen = new Set();
const dups = [];
for (const f of listed) {
  if (seen.has(f)) dups.push(f);
  seen.add(f);
}
check('mac 清单无重复项', dups.length === 0, dups.join(', '));

// 4. 清单里的文件必须真实存在（拼错文件名会被 [ -f ] && cp 静默跳过）
const ghost = listed.filter((f) => !fs.existsSync(path.join(SCRIPTS, f)));
check('清单条目不指向不存在的文件', ghost.length === 0, ghost.join(', '));

// 5. daemon.js 顶层 require 的模块都必须在清单里（这是本次缺陷的直接形式）
const daemonSrc = fs.readFileSync(path.join(SCRIPTS, 'daemon.js'), 'utf8');
const refs = new Set();
const re = /require\(\s*['"]\.\/([A-Za-z0-9._-]+(?:\.js|\.json)?)['"]\s*\)/g;
let m;
while ((m = re.exec(daemonSrc))) {
  const ref = m[1];
  if (ref === 'package.json') continue; // app 壳可选提供
  const resolved = [ref, `${ref}.js`, `${ref}.json`].find((c) => fs.existsSync(path.join(SCRIPTS, c)));
  if (resolved) refs.add(resolved);
}
const missing = [...refs].filter((f) => !listedSet.has(f) && f.endsWith('.js')).sort();
check('daemon 全部本地依赖都在 mac 清单里', missing.length === 0, missing.join(', '));

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
