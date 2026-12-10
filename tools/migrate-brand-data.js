#!/usr/bin/env node
'use strict';
/**
 * 旧品牌数据导入的独立入口。
 *
 * 正常流程不需要它：keepWork 启动时 daemon 会自己跑一遍（见 lib.js 的
 * migratePreviousBrandDataDir）。这个 CLI 用于：
 *   - 先看清楚会导入什么（--dry-run，不写任何文件）
 *   - 旧版 daemon 一直不退出时手动兜底（--force，自己确认旧版已停写）
 *
 * 用法：
 *   node tools/migrate-brand-data.js                # 按默认规则导入
 *   node tools/migrate-brand-data.js --dry-run      # 只看计划，不落盘
 *   node tools/migrate-brand-data.js --force        # 忽略「旧版仍在运行」的判定
 *   node tools/migrate-brand-data.js --data <dir>   # 指定目标数据目录
 */

const path = require('node:path');
const {
  migrateBrandDataDir,
  migratePreviousBrandDataDir,
  PREVIOUS_BRAND_DATA_DIR,
  PLATFORM_DATA_DIR,
} = require('../scripts/lib.js');

const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const valueOf = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

const dataDir = valueOf('--data') || PLATFORM_DATA_DIR;
const dryRun = has('--dry-run');
const force = has('--force');

console.log(`源目录: ${PREVIOUS_BRAND_DATA_DIR}`);
console.log(`目标:   ${dataDir}`);
console.log(`模式:   ${dryRun ? '试运行（不写盘）' : '实际导入'}${force ? ' + 强制（忽略运行中判定）' : ''}`);
console.log('');

const result = migrateBrandDataDir(PREVIOUS_BRAND_DATA_DIR, dataDir, {
  allowCustomDir: true,
  dryRun,
  force,
  log: (line) => console.log(line),
});

const mb = (result.bytes / 1048576).toFixed(1);
console.log('');
console.log(`结果: ${result.reason}`);
console.log(`文件: ${result.files} 个（${mb} MB）  跳过: ${result.skipped}  失败: ${result.failed}`);

if (result.reason === 'source-running') {
  console.log('');
  console.log('旧版 daemon 还活着。先完全退出旧版（WorkBuddy + 旧 daemon），再重跑本命令；');
  console.log('确认旧版已经停写、但进程还在时，可以用 --force。');
} else if (result.reason === 'done') {
  console.log('');
  console.log('已经导入过（存在 .brand-migration.json）。要重新导入先删掉该标记。');
} else if (result.reason === 'migrated' || result.reason === 'partial') {
  console.log('');
  console.log('完成。旧目录保留原样，没有删除任何东西。');
}

process.exit(result.failed ? 1 : 0);
