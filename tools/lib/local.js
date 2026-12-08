'use strict';
/**
 * 本地数据位置解析（诊断与维护工具共用）
 *
 * keepWork 的运行时数据不在仓库里，分布在两处：
 *   1. keepWork 数据目录：meta.json（账号、lineage、分组）、日志、更新缓存
 *   2. WorkBuddy 数据目录：workbuddy.db（会话库）、projects/（transcript）
 *
 * 这两个位置因操作系统和用户名而异，所以不写死。取值优先级：
 *   命令行参数 > 环境变量 > 平台默认约定
 *
 *   --data <dir>       / KEEPWORK_DATA_DIR
 *   --wb <dir>         / WORKBUDDY_HOME
 *   --db <file>        （默认 <wb>/workbuddy.db）
 *   --meta <file>      （默认 <data>/meta.json）
 *   --uid-a / --uid-b  / WD_UID_A / WD_UID_B
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const argv = process.argv.slice(2);

function argValue(name, fallback) {
  const at = argv.indexOf(name);
  return at >= 0 && argv[at + 1] && !argv[at + 1].startsWith('--') ? argv[at + 1] : fallback;
}

function home() {
  return os.homedir();
}

/** keepWork 数据目录（meta.json / 日志 / 更新缓存） */
function dataDir() {
  const fallback = process.platform === 'win32'
    ? path.join(process.env.APPDATA || path.join(home(), 'AppData', 'Roaming'), 'keepWork')
    : process.platform === 'darwin'
      ? path.join(home(), 'Library', 'Application Support', 'keepWork')
      : path.join(process.env.XDG_CONFIG_HOME || path.join(home(), '.config'), 'keepWork');
  return path.resolve(argValue('--data', process.env.KEEPWORK_DATA_DIR || fallback));
}

/** WorkBuddy 宿主数据目录（workbuddy.db / projects） */
function workbuddyDir() {
  return path.resolve(argValue('--wb', process.env.WORKBUDDY_HOME || path.join(home(), '.workbuddy')));
}

function dbPath() {
  return path.resolve(argValue('--db', path.join(workbuddyDir(), 'workbuddy.db')));
}

function metaPath() {
  return path.resolve(argValue('--meta', path.join(dataDir(), 'meta.json')));
}

/** 会话 transcript 根目录（<wb>/projects/<profile>/<sessionId>.jsonl） */
function projectsDir() {
  return path.join(workbuddyDir(), 'projects');
}

/** 读取 meta.json；不存在时给出可执行的提示而不是抛栈 */
function readMeta() {
  const file = metaPath();
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    console.error(`读不到 keepWork 数据：${file}`);
    console.error('  用 --data <目录> 或环境变量 KEEPWORK_DATA_DIR 指向安装后的数据目录。');
    console.error(`  原始错误：${error.message}`);
    process.exit(2);
  }
}

/** meta.json 里登记的全部账号（uid + 昵称） */
function accounts(meta) {
  const source = meta || readMeta();
  return Object.values(source.accounts || {})
    .map((item) => ({ uid: String(item.uid || ''), name: String(item.nickname || item.uid || '') }))
    .filter((item) => item.uid);
}

/**
 * 取两个待比对账号。
 * 显式给了 --uid-a / --uid-b（或 WD_UID_A / WD_UID_B）就用给定的，
 * 否则按 meta.json 里的账号顺序取前两个。
 */
function pickAccounts(meta) {
  const list = accounts(meta);
  const a = argValue('--uid-a', process.env.WD_UID_A || '') || (list[0] && list[0].uid) || '';
  const b = argValue('--uid-b', process.env.WD_UID_B || '') || (list[1] && list[1].uid) || '';
  if (!a || !b) {
    console.error(`账号不足两个，无法对比（已发现 ${list.length} 个）。`);
    console.error('  用 --uid-a <uid> --uid-b <uid> 显式指定。');
    process.exit(2);
  }
  const nameOf = (uid) => (list.find((item) => item.uid === uid) || { name: uid }).name;
  return { a, b, label: (uid) => `${nameOf(uid)}(${uid.slice(0, 8)})` };
}

module.exports = {
  argv,
  argValue,
  home,
  dataDir,
  workbuddyDir,
  dbPath,
  metaPath,
  projectsDir,
  readMeta,
  accounts,
  pickAccounts,
};
