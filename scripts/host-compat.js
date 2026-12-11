'use strict';

// 宿主版本兼容判定。
//
// 背景：面板用的 DOM 选择器、aria-label 判定、CDP 流程都是按具体 WorkBuddy 版本一个个
// 实测出来的（见 docs/宿主版本化进程与图标及右栏-20261211.md）。宿主一升级，某些能力
// 会「静默失效」——不报错、只是点不动或永远显示旧值。所以这里给出一个明确的判定，
// 由面板渲染成常驻角标，用户至少知道该怀疑什么。
//
// 这个模块只做判定与措辞，不改任何行为；daemon 与注入侧共用同一份结论。

(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.__wbsHostCompat = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // 实测过的宿主版本。同一 minor 的补丁版视为已验证：补丁版极少动 DOM 与协议。
  var TESTED = ['5.12.3', '5.13.0'];
  // 按 minor 放行的白名单（major → 允许的 minor 列表）
  var OK_MINORS = { 5: [12, 13] };

  // 4 段版本（5.13.0.0）与 3 段都能解析；只取前三段做判定。
  function parseHostVersion(value) {
    var match = /^\s*(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(value == null ? '' : value));
    if (!match) return null;
    var major = Number(match[1]);
    var minor = Number(match[2]);
    var patch = match[3] === undefined ? 0 : Number(match[3]);
    if (!isFinite(major) || !isFinite(minor) || !isFinite(patch)) return null;
    return {
      major: major,
      minor: minor,
      patch: patch,
      text: major + '.' + minor + '.' + patch,
    };
  }

  function classifyHostVersion(value) {
    var tested = TESTED.slice();
    var parsed = parseHostVersion(value);
    if (!parsed) {
      // 读不到版本时不提示：宁可安静，也不要对着「不知道」弹一个常驻警告。
      return { level: 'unknown', version: '', tested: tested };
    }
    var minors = OK_MINORS[parsed.major];
    var level;
    if (!minors) level = 'unsupported';
    else if (minors.indexOf(parsed.minor) >= 0) level = 'ok';
    else level = 'untested';
    return {
      level: level,
      version: parsed.text,
      // 用户看到的是 4 段版本号时，回显原始写法更利于对照安装包
      reported: String(value == null ? '' : value).trim(),
      tested: tested,
    };
  }

  function describeHostCompat(result, language) {
    if (!result || !result.level || result.level === 'ok' || result.level === 'unknown') {
      return { label: '', title: '', level: 'ok' };
    }
    var en = language === 'en';
    var version = result.version || '';
    var tested = (result.tested || []).join(' / ');
    if (result.level === 'unsupported') {
      return {
        level: 'unsupported',
        label: en ? 'Host ' + version + ' unsupported' : '宿主 ' + version + ' 不支持',
        title: en
          ? 'keepWork is built for WorkBuddy 5.x (verified on ' + tested + '). Host ' + version +
            ' is outside that range, so most panel features may stop working. Install WorkBuddy 5.13.x to recover.'
          : 'keepWork 适配 WorkBuddy 5.x（实测 ' + tested + '）。当前宿主 ' + version +
            ' 不在该范围内，面板多数功能可能不可用；换回 5.13.x 即可恢复。',
      };
    }
    return {
      level: 'untested',
      label: en ? 'Host ' + version + ' untested' : '宿主 ' + version + ' 未验证',
      title: en
        ? 'Panel selectors were verified on WorkBuddy ' + tested + '. This host (' + version +
          ') is untested: the right sidebar, session jump, message navigation and the “still generating” check may silently fail.'
        : '面板的选择器与判定按 WorkBuddy ' + tested + ' 实测。当前宿主 ' + version +
          ' 未验证：右侧对话栏、会话跳转、消息导航、「仍在生成」判定可能静默失效。',
    };
  }

  return {
    TESTED_HOST_VERSIONS: TESTED.slice(),
    OK_MINORS: OK_MINORS,
    parseHostVersion: parseHostVersion,
    classifyHostVersion: classifyHostVersion,
    describeHostCompat: describeHostCompat,
  };
});
