#!/usr/bin/env node
'use strict';
/**
 * 打包资产去重回归（2026-12-30）。
 *
 * 守住：
 *   1. builtin-overrides / nebula/background.webp / 另两份同字节图标已合并删除
 *   2. daemon 内置壁纸只从 builtin/wallpapers 读取；__WBS_AVATAR_LOGO__/__WBS_LOGO__ 都读 keepwork-logo.svg
 *   3. Windows 便携包按 profile 裁剪壁纸（WorkBuddy 不预置），staging 排除原生源码与开发脚本
 *   4. mac/linux 构建脚本同步改为从 wallpaper-06 生成 nebula/background.webp
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log(`  [PASS] ${name}`); }
  else { failed += 1; console.log(`  [FAIL] ${name}${detail ? ` — ${detail}` : ''}`); }
}
const root = path.resolve(__dirname, '..');
const scripts = path.join(root, 'scripts');
const read = (f) => fs.readFileSync(path.join(scripts, f), 'utf8');
const exists = (f) => fs.existsSync(path.join(scripts, f));
const daemon = read('daemon.js');
const winZip = read('build-win-zip.sh');
const mac = read('build-mac-dmg.sh');
const linux = read('build-linux-deb.sh');

console.log('打包资产去重回归');
check('重复的 builtin-overrides 目录不存在', !exists('builtin-overrides'));
check('仓库不再单独存 nebula/background.webp（由 wallpaper-06 生成）', !exists('builtin/nebula/background.webp'));
check('重复的两份 SVG 已删除，仅保留 keepwork-logo.svg', !exists('assets/keepwork-app-icon.svg') && !exists('assets/keepwork-app-icon-source.svg') && exists('assets/keepwork-logo.svg'));
check('内置壁纸源文件仍保留 wallpaper-06.webp', exists('builtin/wallpapers/wallpaper-06.webp'));

check('daemon 内置壁纸不再走 builtin-overrides 覆盖分支',
  !daemon.includes("path.join(__dirname, 'builtin-overrides'") &&
  daemon.includes("return path.join(baseDir, 'wallpapers', fileName);"));
check('daemon 头像与 logo 占位符都读取同一个 keepwork-logo.svg',
  (daemon.match(/path\.join\(__dirname, 'assets', 'keepwork-logo\.svg'\)/g) || []).length >= 3 &&
  !daemon.includes('keepwork-app-icon-source.svg') && !daemon.includes("'keepwork-app-icon.svg'"));
check('build-mac-dmg 从 wallpaper-06 生成 nebula 背景且不再复制已删 SVG',
  mac.includes("cp scripts/builtin/wallpapers/wallpaper-06.webp") && !mac.includes('builtin-overrides') &&
  !mac.includes('keepwork-app-icon.svg') && !mac.includes('keepwork-app-icon-source.svg'));
check('build-linux-deb 从 wallpaper-06 生成 nebula 背景且不再复制 builtin-overrides',
  linux.includes('wallpaper-06.webp') && linux.includes('background.webp') && !linux.includes('builtin-overrides') &&
  !linux.includes('keepwork-app-icon-source.svg'));

check('Windows 包按 profile 决定是否预置壁纸（WorkBuddy 不预置）',
  winZip.includes('workbuddy-cn|workbuddy-ai) PROFILE_HAS_THEME=0 ;;') &&
  winZip.includes('PROFILE_HAS_THEME=1') && winZip.includes('rm -rf "$STAGE/scripts/builtin/wallpapers"'));
check('Windows 包 staging 排除 windows-native 与本地强停脚本',
  winZip.includes('rm -rf "$STAGE/scripts/windows-native"') &&
  winZip.includes('"$STAGE/scripts/Stop-keepWork-Force.cmd"') &&
  winZip.includes('"$STAGE/scripts/stop-keepwork-force.ps1"'));
check('Windows 包 staging 排除 Linux/macOS 构建与安装脚本',
  ['build-linux-deb.sh', 'build-mac-dmg.sh', 'install-linux.sh', 'uninstall-linux.sh', 'make-icon.py'].every((n) => winZip.includes('$STAGE/scripts/' + n)));
check('Windows 包保留运行时依赖的 PowerShell 脚本不被误删',
  ['windows-process-boundary.ps1', 'prepare-win-install.ps1', 'apply-update.ps1'].every((n) => !winZip.includes('$STAGE/scripts/' + n)));
check('mac 枚举清单包含 i18n-en.js 且不再枚举已删 SVG',
  mac.includes('i18n-en.js') && !mac.includes('keepwork-app-icon.svg') && !mac.includes('keepwork-app-icon-source.svg'));
check('内置 wallpaper-06 与合并前字节一致（SHA-1 未变）',
  crypto.createHash('sha1').update(fs.readFileSync(path.join(scripts, 'builtin/wallpapers/wallpaper-06.webp'))).digest('hex') === '11d91009c671e18187b00aa841671bed404b8de5');
check('keepwork-logo.svg 与合并前三份 SVG 字节一致（SHA-1 未变）',
  crypto.createHash('sha1').update(fs.readFileSync(path.join(scripts, 'assets/keepwork-logo.svg'))).digest('hex') === 'f623ba9890bbd8bc53872f402ad59124f7a80bf8');

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
