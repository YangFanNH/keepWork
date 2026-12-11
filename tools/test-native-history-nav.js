#!/usr/bin/env node
'use strict';
/**
 * 「宿主右侧对话栏」与品牌图标回归。
 *
 * 1. 宿主只在 5 轮以上才挂载 conversation-history-navigation，且换会话会重建；
 *    隐藏必须用属性 + 通用选择器，不能只在注入时删一次节点。
 * 2. About 页曾把旧机器人 SVG 硬编码成 base64，换 logo 文件也不会更新；
 *    这里锁死它必须走 __WBS_LOGO__ 注入的 WBS_LOGO。
 * 3. ICO/ICNS/面板必须同源：SVG 里必须出现新品牌色，不能再回到机器人渐变。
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

console.log('宿主右侧对话栏 / 品牌图标回归');

try {
  check('存在宿主右侧对话栏开关键',
    inject.includes("keepwork.session.nativeHistoryNavEnabled"));
  check('隐藏属性不绑定具体标签',
    inject.includes('html[data-wbs-hide-native-history-nav] .conversation-history-navigation') &&
    !inject.includes('html[data-wbs-message-nav] aside.conversation-history-navigation'));
  check('保留旧属性兼容旧注入',
    inject.includes("html.setAttribute('data-wbs-message-nav', '')"));
  check('切换时同时调整原生栏与 keepWork 消息索引',
    /function applyNativeHistoryNavigationPreference\(\)[\s\S]{0,400}setOfficialConversationHistoryNavigationHidden\(!sessState\.nativeHistoryNav\)[\s\S]{0,200}messageNavigation\.setEnabled\(messageNavOn\(\)\)/.test(inject));
  check('原生栏出现时会被探测（轻量轮询）',
    inject.includes("document.querySelector('.conversation-history-navigation')") &&
    inject.includes('检测到宿主右侧对话栏'));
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
