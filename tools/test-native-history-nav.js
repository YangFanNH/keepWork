#!/usr/bin/env node
'use strict';
/**
 * 右侧对话栏 / 品牌图标回归。
 *
 * 1. 右侧栏没有开关：WorkBuddy 自带 conversation-history-navigation 出现时优先，
 *    不出现时 keepWork 的索引在同样的右侧位置接管。
 * 2. keepWork 索引必须贴会话区右边缘、向左展开，UI 与原生栏同向。
 * 3. About 页与悬浮球都不能再出现旧机器人：一个曾硬编码 base64，一个是 CSS 机器人。
 * 4. ICO/ICNS/面板必须同源：SVG 里必须出现新品牌色，不能再回到机器人渐变。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const inject = fs.readFileSync(path.join(ROOT, 'scripts', 'inject.js'), 'utf8');
const logo = fs.readFileSync(path.join(ROOT, 'scripts', 'assets', 'keepwork-logo.svg'), 'utf8');
const appIcon = fs.readFileSync(path.join(ROOT, 'scripts', 'assets', 'keepwork-app-icon.svg'), 'utf8');
const sourceIcon = fs.readFileSync(path.join(ROOT, 'scripts', 'assets', 'keepwork-app-icon-source.svg'), 'utf8');

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log(`  [PASS] ${name}`); }
  else { failed += 1; console.log(`  [FAIL] ${name}${detail ? ` —— ${detail}` : ''}`); }
}

console.log('右侧对话栏 / 品牌图标回归');

try {
  check('不再提供宿主右侧对话栏开关',
    !inject.includes('nativeHistoryNavEnabled') && !inject.includes('wbs-sess-native-nav'));
  check('原生栏出现时 keepWork 索引让位',
    /function messageNavOn\(\)\s*\{\s*return fallbackVisible;\s*\}/.test(inject));
  check('默认先隐藏，宽限期后才补位',
    inject.includes('FALLBACK_GRACE_MS') && inject.includes('restartFallbackClock'));
  check('原生栏挂载时同帧收起备用栏',
    inject.includes('MutationObserver') && inject.includes('已收起 keepWork 备用栏'));
  check('探测原生栏是否真的挂载',
    inject.includes("document.querySelector('.conversation-history-navigation')") &&
    inject.includes('getBoundingClientRect().width > 0'));
  check('原生栏变化时切换 keepWork 备用栏',
    /nativeHistoryNavPresent = present;[\s\S]{0,400}(setFallbackVisible\(false\)|restartFallbackClock\(\))/.test(inject));
  check('keepWork 索引贴会话区右边缘',
    inject.includes('rightEdge - NAV_RAIL_WIDTH - 12') && inject.includes('var NAV_RAIL_WIDTH = 40'));
  check('浮层从右侧栏向左展开',
    inject.includes('rootRect.left - gap - listWidth'));
  check('keepWork 栏用品牌蓝与系统栏区分',
    inject.includes('--wbs-nav-accent:#4c8dff') &&
    inject.includes('border-top:2px solid #4c8dff'));
  check('面板使用独立蓝白渐变，不混宿主绿色底',
    inject.includes('rgba(226,237,255,.98)') &&
    !inject.includes('color-mix(in srgb,#4c8dff 4%,color-mix(in srgb,var(--wb-bg-popover'));
  check('索引条不再隐藏 WorkBuddy 原生栏',
    !inject.includes('html[data-wbs-hide-native-history-nav]'));

  check('悬浮球使用品牌图标',
    inject.includes('class="wbs-fab-logo" src="\' + WBS_LOGO + \'"') &&
    inject.includes('.wbs-fab .wbs-fab-logo{'));
  check('悬浮球旧机器人外观设置已移除',
    !inject.includes('name="wbs-robot-style"') && !inject.includes('var fabAppearance'));

  check('About 页不再硬编码旧图标 base64',
    !/wbs-about-logo" src="data:image\/svg\+xml;base64,/.test(inject) &&
    inject.includes('wbs-about-logo" src="\' + WBS_LOGO + \'"'));

  for (const [name, svg] of [['logo', logo], ['app-icon', appIcon], ['app-icon-source', sourceIcon]]) {
    check(`${name} 使用新品牌色 #4c8dff/#1e3fa8`,
      svg.includes('#4c8dff') && svg.includes('#1e3fa8'));
    check(`${name} 不再包含旧机器人渐变`,
      !svg.includes('#34363d') && !svg.includes('robot-shadow') && !svg.includes('shell-side'));
    check(`${name} 有白色 K 字标`, svg.includes('stroke="#ffffff"') && (svg.match(/M353\.28/g) || []).length === 3);
  }
} catch (error) {
  failed += 1;
  console.log(`  [FAIL] 未捕获异常：${error && error.stack || error}`);
}

console.log(`\n${failed ? '失败' : '通过'}：${passed} 项通过，${failed} 项失败`);
process.exit(failed ? 1 : 0);
