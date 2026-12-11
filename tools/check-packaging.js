#!/usr/bin/env node
'use strict';
/**
 * 打包完整性检查。
 *
 * 背景：大部分打包脚本用 `cp -R scripts` 或 `cp scripts/*.js` 通配拷贝，
 * 但 macOS 打包脚本（build-mac-dmg.sh）是**逐个列文件名**的。
 * 通配拷贝不会漏，枚举清单会漂移 —— 新增模块后忘了加进清单，
 * 本地测试全过（测试直接 require 仓库里的文件），
 * 只有到了 macOS 真机才 `MODULE_NOT_FOUND`。
 *
 * 本工具做两件事：
 *   1. 对每个「枚举式」打包脚本，计算其运行时入口的依赖闭包，
 *      要求闭包里每个文件都出现在清单里。
 *   2. 扫描 scripts/ 下所有本地 require，报告指向不存在文件的死引用。
 *
 * 用法：
 *   node tools/check-packaging.js            # 人类可读
 *   node tools/check-packaging.js --json     # 机器可读
 *
 * 退出码：0 通过；1 有问题。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCRIPTS = path.join(ROOT, 'scripts');

// 枚举式清单里出现这些，说明该脚本负责打包运行时 JS。
const RUNTIME_ENTRY_HINTS = ['daemon.js'];

// 允许缺失的本地 require：这些不是仓库内文件，由 app 壳提供或本身可选。
const OPTIONAL_REFERENCES = new Set(['package.json']);

function readLocalRequires(file) {
  const abs = path.join(SCRIPTS, file);
  if (!fs.existsSync(abs)) return [];
  const src = fs.readFileSync(abs, 'utf8');
  const out = [];
  // 匹配 require('./x') / require('./x.js')，不匹配 ../ 或包名
  const re = /require\(\s*['"]\.\/([A-Za-z0-9._-]+(?:\.js|\.json)?)['"]\s*\)/g;
  let m;
  while ((m = re.exec(src))) out.push(m[1]);
  // 注入脚本走的是 readFileSync(path.join(__dirname, 'x.js'))，不是 require ——
  // 只看 require 会漏掉整条注入链（inject.js / workbuddy-compat.js / host-compat.js …），
  // 于是「新增一个注入模块但忘了写进 mac 清单」这类问题查不出来（2026-12-11 实测踩到）。
  const injectedRe = /readFileSync\(\s*path\.join\(\s*__dirname\s*,\s*'([A-Za-z0-9._-]+\.js)'\s*\)/g;
  while ((m = injectedRe.exec(src))) out.push(m[1]);
  return out;
}

function resolveLocal(name) {
  for (const candidate of [name, `${name}.js`, `${name}.json`]) {
    if (fs.existsSync(path.join(SCRIPTS, candidate))) return candidate;
  }
  return null;
}

// 依赖闭包（仅沿仓库内可解析的本地 require 展开）
function dependencyClosure(entries) {
  const seen = new Set();
  const queue = [...entries];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    if (!fs.existsSync(path.join(SCRIPTS, file))) continue;
    seen.add(file);
    for (const ref of readLocalRequires(file)) {
      const resolved = resolveLocal(ref);
      if (resolved && !seen.has(resolved)) queue.push(resolved);
    }
  }
  return seen;
}

// 从构建脚本里取出 `.sh`/`.ps1` 的枚举清单
function readEnumeratedLists(text) {
  const lists = [];
  // bash: for f in a.js b.js; do
  const bashRe = /for\s+f\s+in\s+([^;]+);\s*do/g;
  let m;
  while ((m = bashRe.exec(text))) {
    const items = m[1].split(/\s+/).filter((x) => x && !x.startsWith('$'));
    if (items.length) lists.push({ syntax: 'bash', items });
  }
  return lists;
}

function main() {
  const json = process.argv.includes('--json');
  const problems = [];
  const checks = [];

  // ---- 1. 枚举式打包清单必须覆盖依赖闭包 ----
  const pkgScripts = fs.readdirSync(SCRIPTS)
    .filter((f) => /^build-.*\.(sh|ps1|cmd)$/.test(f))
    .sort();

  for (const script of pkgScripts) {
    const text = fs.readFileSync(path.join(SCRIPTS, script), 'utf8');
    const lists = readEnumeratedLists(text);
    for (const list of lists) {
      const runtimeEntries = list.items.filter((f) => RUNTIME_ENTRY_HINTS.includes(f));
      if (!runtimeEntries.length) continue; // 不是运行时 JS 清单
      const listed = new Set(list.items);
      const closure = dependencyClosure(runtimeEntries);
      const missing = [...closure].filter((f) => !listed.has(f)).sort();
      checks.push({ script, kind: 'closure', entries: runtimeEntries, closure: closure.size, missing });
      for (const f of missing) {
        problems.push({
          type: 'missing-in-package',
          script,
          file: f,
          detail: `运行时依赖闭包里有 ${f}，但 ${script} 的拷贝清单没列它 → 该平台安装后 MODULE_NOT_FOUND`,
        });
      }
    }
  }

  // ---- 2. 指向不存在文件的本地 require ----
  const files = fs.readdirSync(SCRIPTS).filter((f) => f.endsWith('.js'));
  for (const file of files) {
    for (const ref of readLocalRequires(file)) {
      if (OPTIONAL_REFERENCES.has(ref)) continue;
      if (resolveLocal(ref)) continue;
      problems.push({
        type: 'dead-require',
        script: file,
        file: ref,
        detail: `${file} 里 require('./${ref}')，但仓库内不存在该文件`,
      });
    }
  }
  checks.push({ script: '(all js)', kind: 'dead-require', scanned: files.length });

  if (json) {
    console.log(JSON.stringify({ ok: problems.length === 0, problems, checks }, null, 2));
  } else {
    console.log('打包完整性检查');
    for (const c of checks) {
      if (c.kind === 'closure') {
        const status = c.missing.length ? 'FAIL' : 'PASS';
        console.log(`  [${status}] ${c.script.padEnd(24)} 入口 ${c.entries.join(',')} · 闭包 ${c.closure} 项`);
        for (const f of c.missing) console.log(`         └─ 缺 ${f}`);
      }
    }
    const deadReq = problems.filter((p) => p.type === 'dead-require');
    console.log(`  [${deadReq.length ? 'FAIL' : 'PASS'}] 死引用扫描                    ${checks.find((c) => c.kind === 'dead-require').scanned} 个文件`);
    for (const p of deadReq) console.log(`         └─ ${p.script}: ${p.detail}`);
    console.log('');
    if (problems.length) {
      console.log(`发现 ${problems.length} 个问题。`);
    } else {
      console.log('全部通过。');
    }
  }

  process.exit(problems.length ? 1 : 0);
}

main();
