#!/usr/bin/env node
'use strict';
/**
 * 宣传页一致性校验
 *
 * 为什么需要：site/ 里的页面写死了两处会漂移的事实——
 *   1. 版本号（`v2.6.2`），真源是 scripts/daemon.js 的 DAEMON_VERSION；
 *   2. 宿主兼容「口径」——页面只写「跟随官方最新版」，**不允许再列举具体宿主版本号**。
 *
 * 第 2 条刻意反过来守：列举版本清单看似「透明」，实际上宿主每升一版就得回来改页面，
 * 而且一旦忘记改，宣传页就在陈述错误事实。所以这里只检查「有没有偷偷写回版本号」——
 * 一旦有人把清单加回来，CI 会失败并提示改回「跟随最新版」。
 *
 * 把它挂进 `npm run check`：升版本后忘改页面，或有人把版本清单写回来，都会直接失败。
 *
 * 用法：
 *   node tools/check-site.js            # 人类可读
 *   node tools/check-site.js --json     # 机器可读
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SITE = path.join(ROOT, 'site');
const JSON_OUT = process.argv.includes('--json');

const failures = [];
const notes = [];
const ok = (msg) => notes.push({ level: 'ok', msg });
const bad = (msg) => failures.push(msg);

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

/** daemon.js 的 DAEMON_VERSION 是唯一真源 */
function daemonVersion() {
  const src = read('scripts/daemon.js');
  const m = /DAEMON_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(src);
  if (!m) throw new Error('读不到 DAEMON_VERSION');
  return m[1];
}

function main() {
  const version = daemonVersion();
  ok(`真源：版本 ${version}`);

  // 1) 页面文件必须存在
  const pages = ['site/index.html', 'site/en/index.html'];
  for (const rel of pages) {
    if (!fs.existsSync(path.join(ROOT, rel))) { bad(`缺页面：${rel}`); continue; }
    ok(`页面存在：${rel}`);
  }
  if (failures.length) return report();

  // 2) 版本号必须与 DAEMON_VERSION 一致
  for (const rel of pages) {
    const html = read(rel);
    const seen = new Set(html.match(/v\d+\.\d+\.\d+/g) || []);
    if (!seen.size) { bad(`${rel} 里没有任何 vX.Y.Z 版本号`); continue; }
    for (const token of seen) {
      if (token.slice(1) !== version) bad(`${rel} 版本号 ${token} 与 DAEMON_VERSION ${version} 不一致`);
    }
    if (seen.has(`v${version}`)) ok(`${rel} 版本号一致：v${version}`);
  }

  // 2b) 中英两份 README 也要与 DAEMON_VERSION 一致。
  //     bump-version.js 会同时改它们，但 check-version.js 只校验 README.md，
  //     英文版漏改不会报错——那就会让英文读者长期看到旧版本。
  for (const rel of ['README.md', 'README.en.md']) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) { bad(`缺文件：${rel}`); continue; }
    const text = fs.readFileSync(abs, 'utf8');
    // 只认「版本语境」里的数字：徽章 version-x.y.z 与正文的 vX.Y.Z。
    // 不能用裸 \d+\.\d+\.\d+，否则 127.0.0.1 会被当成版本号。
    const found = new Set();
    const badge = /badge\/version-(\d+\.\d+\.\d+)/g;
    const prefixed = /\bv(\d+\.\d+\.\d+)\b/g;
    let m;
    while ((m = badge.exec(text))) found.add(m[1]);
    while ((m = prefixed.exec(text))) found.add(m[1]);
    if (!found.size) { bad(`${rel} 里找不到版本号（徽章 version-x.y.z 或 vX.Y.Z）`); continue; }
    const stale = [...found].filter((v) => v !== version);
    if (stale.length) bad(`${rel} 出现过期版本号：${stale.slice(0, 3).join(', ')}（应为 ${version}）`);
    else ok(`${rel} 版本号一致：${version}`);
  }

  // 3) 兼容口径：只允许写「跟随官方最新版」，不允许列举具体宿主版本号。
  //    列举清单会随宿主升级立刻变成过期信息，而页面维护者很难记得回来改。
  for (const rel of pages) {
    const html = read(rel);
    const hostVersions = new Set(
      (html.match(/WorkBuddy\s+v?(\d+\.\d+\.\d+)/g) || []).map((s) => s.replace(/^WorkBuddy\s+v?/, '')),
    );
    if (hostVersions.size) {
      bad(`${rel} 又列举了具体宿主版本（${[...hostVersions].join(' / ')}）：兼容区只写「跟随官方最新版」，不列版本清单`);
    } else {
      ok(`${rel} 未硬编码宿主版本号`);
    }
  }

  // 4) 引用到的本地资源必须真实存在（相对路径写错在 Pages 上就是 404）
  for (const rel of pages) {
    const dir = path.dirname(path.join(ROOT, rel));
    const html = read(rel);
    const refs = new Set();
    const re = /(?:src|href)="(\.\.?\/[^"]+)"/g;
    let m;
    while ((m = re.exec(html))) {
      const value = m[1];
      if (value.startsWith('./#') || value.includes('#')) continue;
      refs.add(value);
    }
    for (const ref of refs) {
      const abs = path.resolve(dir, ref);
      if (!fs.existsSync(abs)) bad(`${rel} 引用不存在的本地文件：${ref}`);
    }
    if (refs.size) ok(`${rel} 本地引用 ${refs.size} 个，全部存在`);
  }

  // 5) 绝对根路径是项目子站点最常见的坑（/keepWork/ 部署后 /assets/x 会 404）
  for (const rel of pages) {
    const html = read(rel);
    const rootAbsolute = html.match(/(?:src|href)="\/(?!\/)[^"]*"/g) || [];
    if (rootAbsolute.length) bad(`${rel} 出现根绝对路径（项目子路径部署会 404）：${rootAbsolute.slice(0, 3).join(', ')}`);
    else ok(`${rel} 无根绝对路径引用`);
  }

  // 5b) 站内链接必须显式写到 index.html，不能只写目录。
  //     GitHub Pages 会把 ./en/ 补成 ./en/index.html，但本地双击（file://）不会：
  //     浏览器列出目录内容，读者点「EN」就停在文件列表上——本地预览时最容易被当成 bug。
  for (const rel of pages) {
    const html = read(rel);
    const dirLinks = (html.match(/(?:href)="(\.{1,2}\/(?:[\w-]+\/)*)"/g) || []);
    if (dirLinks.length) {
      bad(`${rel} 有只写目录的站内链接（本地 file:// 打开会停在目录列表）：${[...new Set(dirLinks)].slice(0, 3).join(', ')}，请显式写 index.html`);
    } else {
      ok(`${rel} 站内链接均显式指向 index.html`);
    }
  }

  // 6) 合规红线：这几句话必须出现在页脚
  const mustHave = {
    'site/index.html': ['非官方', 'MIT'],
    'site/en/index.html': ['not affiliated', 'MIT'],
  };
  for (const [rel, needles] of Object.entries(mustHave)) {
    const html = read(rel).toLowerCase();
    for (const needle of needles) {
      if (!html.includes(needle.toLowerCase())) bad(`${rel} 页脚缺少合规声明关键词：${needle}`);
    }
  }
  if (!failures.length) ok('页脚合规声明齐全（非官方 + 许可）');

  // 6b) 结构化数据：JSON-LD 必须能被 JSON.parse 解析，且关键字段齐全。
  //     语法错的 JSON-LD 不会让页面报错，只会静默失去富媒体结果——最难发现的一类问题。
  for (const rel of pages) {
    const html = read(rel);
    const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
    if (!blocks.length) { bad(`${rel} 缺少 JSON-LD 结构化数据`); continue; }
    for (const block of blocks) {
      let data;
      try {
        data = JSON.parse(block[1]);
      } catch (err) {
        bad(`${rel} 的 JSON-LD 不是合法 JSON：${err.message}`);
        continue;
      }
      const flat = JSON.stringify(data);
      const need = ['SoftwareApplication', 'FAQPage', 'codeRepository', 'downloadUrl', 'softwareVersion'];
      const missing = need.filter((key) => !flat.includes(key));
      if (missing.length) bad(`${rel} 的结构化数据缺少：${missing.join(', ')}`);
      else ok(`${rel} JSON-LD 合法且含 ${need.length} 个关键字段`);

      // softwareVersion 必须与页面可见版本号一致，否则富媒体会展示错误版本
      const ver = /"softwareVersion":\s*"([^"]+)"/.exec(flat);
      if (ver && ver[1] !== version) bad(`${rel} 结构化数据版本 ${ver[1]} 与 DAEMON_VERSION ${version} 不一致`);
    }
  }

  // 7) 页面不加载任何站外资源（零统计、零外部字体）。
  //    只看「会真的发起请求」的标签：script/link(stylesheet、preload、icon)/img/iframe。
  //    canonical 与 alternate 是给爬虫看的声明，不产生请求；og:image 同理。
  for (const rel of pages) {
    const html = read(rel);
    const offenders = [];
    const tagRe = /<(script|link|img|iframe)\b([^>]*)>/gi;
    let tag;
    while ((tag = tagRe.exec(html))) {
      const name = tag[1].toLowerCase();
      const attrs = tag[2];
      if (name === 'link' && /rel="(?:canonical|alternate)"/i.test(attrs)) continue;
      // JSON-LD 是数据不是资源，不发起请求
      if (name === 'script' && /type="application\/ld\+json"/i.test(attrs)) continue;
      const urlMatch = /(?:src|href)="(https?:\/\/[^"]+)"/i.exec(attrs);
      if (!urlMatch) continue;
      offenders.push(urlMatch[1]);
    }
    if (offenders.length) bad(`${rel} 加载了站外资源：${[...new Set(offenders)].slice(0, 3).join(', ')}`);
  }
  if (!failures.length) ok('页面无第三方资源请求');

  // 8) 站点元文件齐全
  for (const rel of ['site/robots.txt', 'site/sitemap.xml', 'site/.nojekyll', 'site/assets/og.png', 'site/assets/site.css']) {
    if (fs.existsSync(path.join(ROOT, rel))) ok(`存在：${rel}`);
    else bad(`缺文件：${rel}`);
  }

  // 9) 截图必须齐全（页面里引用了哪几张就要求哪几张）
  const shots = ['panel-accounts', 'panel-sessions', 'panel-enhance', 'panel-about'];
  for (const name of shots) {
    const rel = `site/assets/shots/${name}.webp`;
    if (fs.existsSync(path.join(ROOT, rel))) ok(`截图存在：${rel}`);
    else bad(`缺截图：${rel}（用 tools/capture-site-shots.js 重新采集）`);
  }

  return report();
}

function report() {
  if (JSON_OUT) {
    console.log(JSON.stringify({ ok: failures.length === 0, failures, notes }, null, 2));
  } else {
    for (const note of notes) console.log('  ✓', note.msg);
    for (const item of failures) console.log('  ✗', item);
    console.log(failures.length ? `\n宣传页校验失败：${failures.length} 项` : `\n宣传页校验通过：${notes.length} 项`);
  }
  process.exit(failures.length ? 1 : 0);
}

try {
  main();
} catch (err) {
  console.error('宣传页校验异常：', err && err.message ? err.message : err);
  process.exit(1);
}
