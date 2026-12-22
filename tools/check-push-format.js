#!/usr/bin/env node
'use strict';
/**
 * 推送前的哈希算法预检。
 *
 * GitHub 的仓库对象格式（SHA-1 / SHA-256）在建仓时就定了、之后不能改。
 * 本地与远程不一致时，git 会报：
 *     fatal: the receiving end does not support this repository's hash algorithm
 * 这条错误说的是协议层不兼容，但字面完全看不出「格式不同」，很容易被误判成
 * 认证失败或网络问题，然后一头钻进凭据排查。
 *
 * 判据：远程 ref 的哈希长度。40 位 = SHA-1，64 位 = SHA-256。
 * 空仓库没有 ref，无法判断，按通过处理。
 *
 * 用法：
 *   node tools/check-push-format.js
 *   node tools/check-push-format.js --remote-refs <ls-remote 输出文件>
 *
 * 退出码：0 一致或无法判断；1 不一致；2 git 调用失败。
 */

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const FORMAT_NAME = { sha1: 'SHA-1', sha256: 'SHA-256' };

function readLocalFormat() {
  try {
    return execFileSync('git', ['rev-parse', '--show-object-format'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    console.error(`读本地对象格式失败：${String(err.stderr || err.message).trim()}`);
    process.exit(2);
  }
}

function readRemoteRefs(file) {
  if (file) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      // 文件读不到就退回自己请求
    }
  }
  try {
    return execFileSync('git', ['ls-remote', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    console.error(`读取远程引用失败：${String(err.stderr || err.message).trim()}`);
    process.exit(2);
  }
}

function detectRemoteFormat(refsText) {
  // 行形如 `<hash>\t<refname>`；取第一行的哈希长度
  const match = refsText.match(/^([0-9a-f]{40,64})\s/m);
  if (!match) return null;
  return match[1].length === 64 ? 'sha256' : 'sha1';
}

function main() {
  const args = process.argv.slice(2);
  const idx = args.indexOf('--remote-refs');
  const refsFile = idx >= 0 ? args[idx + 1] : null;

  const local = readLocalFormat();
  const remote = detectRemoteFormat(readRemoteRefs(refsFile));

  if (!remote) {
    // 提示用 ASCII：这个脚本在 GBK 代码页的 cmd 里跑，中文输出会变乱码
    console.log(`hash format: local ${FORMAT_NAME[local] || local}; remote repo has no refs, format check skipped`);
    return;
  }

  if (local === remote) {
    console.log(`hash format ok: ${FORMAT_NAME[local] || local}`);
    return;
  }

  const localName = FORMAT_NAME[local] || local;
  const remoteName = FORMAT_NAME[remote] || remote;
  console.error(`哈希算法不一致：本地 ${localName}，远程 ${remoteName}`);
  console.error('Git 协议不支持跨对象格式推送，认证再正确也会被拒。两条路：');
  console.error('');
  console.error(`  一、把本地转成 ${remoteName}（保留全部提交历史，改完重推）`);
  console.error('      本地 .git 先备份到 .backup/，再用 fast-export / fast-import 重建：');
  console.error('        bash tools/convert-object-format.sh ' + remote);
  console.error('');
  console.error(`  二、在 GitHub 网页上删掉仓库、重建一个 ${localName} 的空仓库`);
  console.error('      建仓时不要勾 README / .gitignore / License，否则又多一条无关提交');
  console.error('      之后重跑本脚本');
  process.exit(1);
}

main();
