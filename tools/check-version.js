#!/usr/bin/env node
'use strict';
/**
 * 版本号一致性校验
 *
 * 版本号散落在「唯一真源 daemon.js」和几处需要同步的展示位置，漏改一处就会
 * 出现「关于页 1.3.0、安装包 1.2.23」这类错位。本脚本把它们放在一起比：
 *
 *   scripts/daemon.js   DAEMON_VERSION / DAEMON_BUILD_ID
 *   package.json        version
 *   README.md           正文里的版本号
 *   CHANGELOG.md        是否有对应版本小节
 *
 * 用法：node tools/check-version.js
 * 退出码：0 一致；1 不一致或缺文件。
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const semverPattern = /^\d+\.\d+\.\d+$/;

function read(rel) {
  const file = path.join(ROOT, rel);
  if (!fs.existsSync(file)) return null;
  return fs.readFileSync(file, 'utf8');
}

const problems = [];
const seen = {};

const daemon = read('scripts/daemon.js');
if (!daemon) {
  problems.push('缺少 scripts/daemon.js');
} else {
  const version = daemon.match(/const DAEMON_VERSION = '([^']+)'/);
  const buildId = daemon.match(/const DAEMON_BUILD_ID = '([^']+)'/);
  if (!version) problems.push('daemon.js 缺少 DAEMON_VERSION');
  else seen['daemon.js'] = version[1];
  if (!buildId) problems.push('daemon.js 缺少 DAEMON_BUILD_ID');
  else if (seen['daemon.js'] && !buildId[1].startsWith(`release-${seen['daemon.js']}`)) {
    problems.push(`DAEMON_BUILD_ID 与版本不一致：${buildId[1]} ≠ release-${seen['daemon.js']}-*`);
  }
}

const version = seen['daemon.js'];

const pkgRaw = read('package.json');
if (!pkgRaw) {
  problems.push('缺少 package.json');
} else {
  try {
    const pkg = JSON.parse(pkgRaw);
    seen['package.json'] = String(pkg.version || '');
    if (!semverPattern.test(seen['package.json'])) {
      problems.push(`package.json 版本号不是 x.y.z：${seen['package.json']}`);
    }
  } catch (error) {
    problems.push(`package.json 解析失败：${error.message}`);
  }
}

const readme = read('README.md');
if (!readme) {
  problems.push('缺少 README.md');
} else if (version && !readme.includes(version)) {
  problems.push(`README.md 没有出现当前版本 ${version}`);
}

const changelog = read('CHANGELOG.md');
if (!changelog) {
  problems.push('缺少 CHANGELOG.md');
} else if (version && !changelog.includes(`## [${version}]`)) {
  problems.push(`CHANGELOG.md 缺少 ${version} 小节`);
}

const values = Object.entries(seen);
for (const [file, value] of values) {
  if (version && value && value !== version) {
    problems.push(`${file} 版本 ${value} ≠ daemon.js ${version}`);
  }
}

if (problems.length) {
  console.error('版本号一致性检查未通过：');
  for (const item of problems) console.error(`  - ${item}`);
  console.error('\n升级版本用：node tools/bump-version.js <x.y.z>');
  process.exit(1);
}

console.log(`版本号一致：${version}（daemon.js / package.json / README / CHANGELOG）`);
