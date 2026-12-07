#!/usr/bin/env node
'use strict';

// 查看 / 恢复「真删除」前的会话备份。
//
//   node tools/restore-deleted-session.js --list
//   node tools/restore-deleted-session.js --restore <备份目录名或绝对路径> [--account <uid>]
//
// 通过本地 daemon API 操作（与 UI 使用同一套恢复逻辑）；令牌从 %APPDATA%\keepWork\.api-token 读取。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function dataDir() {
  if (process.env.WBSWITCH_DATA_DIR) return process.env.WBSWITCH_DATA_DIR;
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'keepWork');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'keepWork');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'keepwork');
}

function token() {
  const file = path.join(dataDir(), '.api-token');
  try { return fs.readFileSync(file, 'utf8').trim(); }
  catch (_) { throw new Error('找不到 API 令牌：' + file); }
}

async function findPort() {
  const value = token();
  for (let port = 47832; port <= 47842; port += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/sessions/delete-backups`, {
        headers: { 'X-keepWork-Token': value }, signal: AbortSignal.timeout(1500),
      });
      if (response.ok) return { port, token: value };
    } catch (_) {}
  }
  throw new Error('未找到运行中的 keepWork daemon');
}

async function main() {
  const args = process.argv.slice(2);
  const restoreAt = args.indexOf('--restore');
  const accountAt = args.indexOf('--account');
  const { port, token: value } = await findPort();
  const headers = { 'Content-Type': 'application/json', 'X-keepWork-Token': value };
  if (restoreAt >= 0) {
    const dir = args[restoreAt + 1];
    if (!dir) throw new Error('用法：--restore <备份目录名或绝对路径>');
    const account = accountAt >= 0 ? args[accountAt + 1] : '';
    const response = await fetch(`http://127.0.0.1:${port}/api/sessions/delete-backups/restore`, {
      method: 'POST', headers, body: JSON.stringify({ dir, targetUid: account }),
    });
    console.log(JSON.stringify(await response.json(), null, 2));
    return;
  }
  const response = await fetch(`http://127.0.0.1:${port}/api/sessions/delete-backups`, { headers });
  const data = await response.json();
  if (!data.backups || !data.backups.length) { console.log('没有删除备份。'); return; }
  for (const item of data.backups) {
    const when = new Date(item.deletedAt || item.createdAt).toLocaleString();
    const left = item.remainingDays === undefined ? '' : `剩余 ${item.remainingDays} 天`;
    console.log([when, left, item.uid.slice(0, 8), item.id.slice(0, 8), item.files + ' 文件', (item.bytes / 1024).toFixed(1) + ' KB', item.title || '(无标题)'].filter(Boolean).join('  '));
    console.log('  ' + item.dir);
  }
}

main().catch((error) => { console.error(error.message); process.exit(1); });
