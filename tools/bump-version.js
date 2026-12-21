#!/usr/bin/env node
'use strict';
/**
 * 版本号升级（仓库里唯一该被手工调用的版本工具）
 *
 * 版本号的唯一真源是 scripts/daemon.js 的 `DAEMON_VERSION`：
 * 六个构建脚本（win/mac/linux/deb/zip/installer）都从这里 grep 版本，
 * 所以升级必须改它，再同步到其它位置。
 *
 * 本脚本一次改完：
 *   1. scripts/daemon.js   DAEMON_VERSION + DAEMON_BUILD_ID 的版本段
 *   2. package.json        version
 *   3. README.md / README.en.md  正文里的版本号（含徽章）
 *   4. site/index.html、site/en/index.html  宣传页的 softwareVersion 与 vX.Y.Z
 *   5. CHANGELOG.md        插入新版本小节（已存在则跳过）
 *
 * 用法：
 *   node tools/bump-version.js 1.3.1
 *   node tools/bump-version.js 1.4.0 --build-id release-1.4.0-repo-layout
 *   node tools/bump-version.js 1.3.1 --dry-run
 *
 * 退出码：0 成功；1 参数非法或目标文件缺失。
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DAEMON = path.join(ROOT, 'scripts', 'daemon.js');
const PACKAGE = path.join(ROOT, 'package.json');
const README = path.join(ROOT, 'README.md');
// 英文版 README 同样写死了版本号（徽章 + 正文），升版本时必须一起改，
// 否则英文读者会看到旧版本。check-version.js 不校验它，所以漏改不会报错。
const README_EN = path.join(ROOT, 'README.en.md');
const CHANGELOG = path.join(ROOT, 'CHANGELOG.md');
// 宣传页（GitHub Pages）里写着 softwareVersion 与页头 `vX.Y.Z`，check-site.js 会拿它
// 和 DAEMON_VERSION 逐个比对。漏改就会在 `npm run check` 直接打挂，所以放在这里统一同步。
const SITE_PAGES = [path.join(ROOT, 'site', 'index.html'), path.join(ROOT, 'site', 'en', 'index.html')];

const argv = process.argv.slice(2);
const DRY = argv.includes('--dry-run');
const target = argv.find((arg) => !arg.startsWith('--')) || '';
const buildIdAt = argv.indexOf('--build-id');
const buildIdArg = buildIdAt >= 0 ? String(argv[buildIdAt + 1] || '') : '';

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!/^\d+\.\d+\.\d+$/.test(target)) {
  fail('用法：node tools/bump-version.js <x.y.z> [--build-id <id>] [--dry-run]');
}

const semver = (value) => String(value).split('.').map(Number);
function compare(a, b) {
  const [x, y] = [semver(a), semver(b)];
  for (let i = 0; i < 3; i += 1) {
    if (x[i] !== y[i]) return x[i] - y[i];
  }
  return 0;
}

const daemonSource = fs.readFileSync(DAEMON, 'utf8');
const versionMatch = daemonSource.match(/const DAEMON_VERSION = '([^']+)'/);
if (!versionMatch) fail('scripts/daemon.js 里找不到 DAEMON_VERSION');
const current = versionMatch[1];

if (compare(target, current) <= 0) {
  fail(`新版本必须大于当前版本 ${current}（当前规则：每次改动都要升版本号）`);
}

// DAEMON_BUILD_ID 形如 release-1.2.23-sidebar-indexed-sessions，保留后缀语义
const buildIdMatch = daemonSource.match(/const DAEMON_BUILD_ID = '([^']+)'/);
const currentBuildId = buildIdMatch ? buildIdMatch[1] : `release-${current}`;
const suffix = currentBuildId.replace(/^release-\d+\.\d+\.\d+-?/, '') || 'repo';
const nextBuildId = buildIdArg || `release-${target}-${suffix}`;
if (!/^release-\d+\.\d+\.\d+(-[^']+)?$/.test(nextBuildId)) {
  fail(`DAEMON_BUILD_ID 必须以 release-x.y.z 开头：${nextBuildId}`);
}

const writes = [];

function plan(file, next) {
  const before = fs.readFileSync(file, 'utf8');
  if (before === next) return;
  writes.push({ file, before, next });
}

const daemonNext = daemonSource
  .replace(/const DAEMON_VERSION = '[^']+';/, `const DAEMON_VERSION = '${target}';`)
  .replace(/const DAEMON_BUILD_ID = '[^']+';/, `const DAEMON_BUILD_ID = '${nextBuildId}';`);
plan(DAEMON, daemonNext);

if (fs.existsSync(PACKAGE)) {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE, 'utf8'));
  pkg.version = target;
  plan(PACKAGE, `${JSON.stringify(pkg, null, 2)}\n`);
}

for (const file of [README, README_EN]) {
  if (!fs.existsSync(file)) continue;
  const text = fs.readFileSync(file, 'utf8');
  const escaped = current.replace(/\./g, '\\.');
  const next = text.replace(new RegExp(`\\b${escaped}\\b`, 'g'), target);
  plan(file, next);
}

// 宣传页里的版本号不带词边界可用（`v2.6.2` 的 v 与 2 之间没有 \b），
// 直接按完整旧版本串替换：既能命中 "softwareVersion": "x.y.z"，也能命中 vX.Y.Z。
for (const file of SITE_PAGES) {
  if (!fs.existsSync(file)) continue;
  const text = fs.readFileSync(file, 'utf8');
  plan(file, text.split(current).join(target));
}

if (fs.existsSync(CHANGELOG)) {
  const log = fs.readFileSync(CHANGELOG, 'utf8');
  if (!log.includes(`## [${target}]`)) {
    const today = new Date().toISOString().slice(0, 10);
    const anchor = log.indexOf('\n## [');
    const section = `\n## [${target}] - ${today}\n\n### 变更\n\n- （待补充：一句话说明这次改了什么、为什么）\n`;
    const next = anchor >= 0
      ? `${log.slice(0, anchor)}${section}${log.slice(anchor)}`
      : `${log.trimEnd()}\n${section}`;
    plan(CHANGELOG, next);
  }
}

if (!writes.length) {
  console.log(`已经是 ${target}，无需改动。`);
  process.exit(0);
}

for (const item of writes) {
  if (!DRY) fs.writeFileSync(item.file, item.next);
  console.log(`${DRY ? '[dry-run] ' : ''}${path.relative(ROOT, item.file)}`);
}

console.log(`\n版本：${current} → ${target}`);
console.log(`构建号：${nextBuildId}`);
console.log('\n接下来：node tools/check-version.js && node tools/verify-sources.js');
