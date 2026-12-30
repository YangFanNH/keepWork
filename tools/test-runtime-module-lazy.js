#!/usr/bin/env node
'use strict';
/**
 * 运行时大模块按需懒加载回归（2026-12-30）。
 *
 * 背景：markdown-preview(89KB) / i18n-en(91KB) / toast-runtime(160KB) /
 * automation-picker(23KB) 原本全部同步拼进 buildInjectScript()，每次注入 ~1.95MB。
 * 改为按需经鉴权 POST /api/runtime-module 下发后，必须守住：
 *
 *   1. daemon 路由存在、受 X-keepWork-Token 鉴权保护（不在 PUBLIC_API_PATHS），
 *      且支持 CDP / CodeBuddy IDE / 独立控制台三条分发路径与源码指纹缓存
 *   2. inject.js 不含「通知组件未加载抛错」的强依赖，三块都有懒加载入口与降级兜底
 *   3. 英文词典文件结构与条数完整、重复执行幂等
 *   4. 默认注入产物不内嵌四大模块，但保留 KEEPWORK_INLINE_RUNTIME_ASSETS=1 回滚路径
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const scripts = path.join(ROOT, 'scripts');

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log(`  [PASS] ${name}`); }
  else { failed += 1; console.log(`  [FAIL] ${name}${detail ? ` —— ${detail}` : ''}`); }
}

const daemon = fs.readFileSync(path.join(scripts, 'daemon.js'), 'utf8');
const inject = fs.readFileSync(path.join(scripts, 'inject.js'), 'utf8');
const i18nFile = fs.readFileSync(path.join(scripts, 'i18n-en.js'), 'utf8');
const macBuild = fs.readFileSync(path.join(scripts, 'build-mac-dmg.sh'), 'utf8');

console.log('运行时大模块懒加载回归');

// ---- 1. daemon 路由与鉴权 ----
check('daemon 声明四个运行时模块的来源规格',
  daemon.includes('RUNTIME_MODULE_SPECS') &&
  daemon.includes("i18n-en.js") && daemon.includes("markdown-preview.js") &&
  daemon.includes("toast-runtime.js") && daemon.includes("automation-picker.js"));
check('daemon 运行时模块源码按指纹缓存',
  daemon.includes('function loadRuntimeModuleSource(name)') && daemon.includes('runtimeModuleCache'));
check('daemon 提供 POST /api/runtime-module 路由',
  daemon.includes("req.method === 'POST' && p === '/api/runtime-module'"));
check('路由不在 PUBLIC_API_PATHS（需要 X-keepWork-Token）', (function () {
  const m = /const PUBLIC_API_PATHS = new Set\(\[([\s\S]*?)\]\);/.exec(daemon);
  return !!m && !m[1].includes("'/api/runtime-module'") && daemon.includes('function isApiRequestAuthorized(req, p)');
})());
check('路由支持 CDP Runtime.evaluate 推送',
  daemon.includes("delivered: 'cdp'") && daemon.includes('cdpSend(\'Runtime.evaluate\', { expression: code, returnByValue: false })'));
check('路由支持 CodeBuddy IDE 页面推送',
  daemon.includes("delivered: 'inline'") && daemon.includes('ideSend(entry, \'Runtime.evaluate\''));
check('路由对独立控制台返回源码（declines: inline）并校验异常细节',
  daemon.includes("delivered: 'inline', code") && daemon.includes('sent && sent.exceptionDetails'));
check('构建脚本默认不把大模块拼进主注入串',
  daemon.includes("const inlineRuntime = process.env.KEEPWORK_INLINE_RUNTIME_ASSETS === '1'") &&
  daemon.includes("const markdownScript = inlineRuntime ? loadRuntimeModuleSource('markdown') : ''") &&
  daemon.includes("const toastScript = inlineRuntime ? loadRuntimeModuleSource('toast') : ''"));
check('保留 KEEPWORK_INLINE_RUNTIME_ASSETS=1 回滚内联能力',
  daemon.includes("process.env.KEEPWORK_INLINE_RUNTIME_ASSETS === '1'") &&
  daemon.includes("i18nScript") && daemon.includes("loadRuntimeModuleSource('picker')"));
check('buildInjectScript 缓存键包含 i18n-en.js 指纹与 inline/lazy 模式',
  daemon.includes("statFile(path.join(__dirname, 'i18n-en.js'))") && daemon.includes('inline') && daemon.includes('lazy'));

// ---- 2. inject.js 懒加载接线与降级 ----
check('inject.js 提供统一懒加载器 ensureRuntimeModule 与内容 script 注入',
  inject.includes('function ensureRuntimeModule(name)') &&
  inject.includes('function injectRuntimeModuleScript(name, code)') &&
  inject.includes('/api/runtime-module'));
check('不再在启动时因 toast 运行时缺失直接抛错',
  !inject.includes("if (!toastRuntime) throw new Error('通知组件未加载')"));
check('toast 懒加载有排队补弹与轻量 DOM 兜底',
  inject.includes('function enqueueToastLazy(') && inject.includes('function fallbackToastShow(') && inject.includes('toastLazyQueue'));
check('收到的异步通知在运行时未就绪时可延迟返回 ok（不破坏 daemon 通知调用）',
  inject.includes('deferred: true'));
check('Markdown 预览懒加载且保留纯文本兜底',
  inject.includes("ensureRuntimeModule('markdown')") && inject.includes('responseNode.textContent = response;'));
check('英文词典懒加载入口与加载后补扫',
  inject.includes("ensureRuntimeModule('i18n-en')") && inject.includes('function ensureI18nDictionary()') &&
  inject.includes('WBS_I18N_EN = window.__wbsI18nEnDict;'));
check('英文词典未加载时翻译安全返回原文',
  inject.includes('if (!WBS_I18N_EN) return source;'));
check('主脚本保留 automation-picker 注入锚点（控制台按需加载 picker 时使用）',
  inject.includes('return { destroy: lifecycle.destroy, alive: lifecycle.alive };'));
check('暴露 window.__wbsEnsureRuntimeModule 供控制台/排查按需加载',
  inject.includes('window.__wbsEnsureRuntimeModule = ensureRuntimeModule;'));

// ---- 3. 英文词典文件 ----
{
  const sandbox = { window: {} };
  vm.runInNewContext(i18nFile, sandbox, { timeout: 5000 });
  const dict = sandbox.window.__wbsI18nEnDict;
  const entries = dict && typeof dict === 'object' ? Object.keys(dict).length : 0;
  // 源对象字面量有 1850 个属性，但存在重复 key（JS 语义后者覆盖），运行时唯一键为 1816。
  check('i18n-en.js 加载后设置 window.__wbsI18nEnDict', !!dict && entries === 1816, `entries=${entries}`);
  check('词典包含切号英文文案与若干关键翻译（后定义覆盖行为与原对象一致）',
    dict && dict['停止运行'] === 'Stop running' && dict['账号'] === 'Account' && dict['会话'] === 'Sessions' && dict['主题'] === 'Theme');
  // 幂等：重复执行不应替换已有对象引用
  const before = sandbox.window.__wbsI18nEnDict;
  sandbox.window.__wbsI18nEnDict = { sentinel: true };
  vm.runInNewContext(i18nFile, sandbox, { timeout: 5000 });
  check('i18n-en.js 重复加载幂等（已有对象不覆盖）', sandbox.window.__wbsI18nEnDict.sentinel === true && sandbox.window.__wbsI18nEnDict !== before);
  check('i18n-en.js 语法可执行、不含未替换占位符', !/__WBS_[A-Z_]+__/.test(i18nFile));
}

// ---- 4. 打包清单 ----
check('macOS 枚举打包清单加入 i18n-en.js', macBuild.includes('i18n-en.js'));

// ---- 5. 目录/大小基线提示（仅信息，不断言硬阈值） ----
const sizes = {
  'inject.js': Buffer.byteLength(inject),
  'i18n-en.js': Buffer.byteLength(i18nFile),
  'markdown-preview.js': fs.statSync(path.join(scripts, 'markdown-preview.js')).size,
  'toast-runtime.js': fs.statSync(path.join(scripts, 'toast-runtime.js')).size,
};
console.log('  参考体积：' + Object.entries(sizes).map(([k, v]) => `${k}=${(v / 1024).toFixed(1)}KB`).join('，'));

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
