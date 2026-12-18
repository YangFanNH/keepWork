'use strict';
// 宿主版本兼容判定：面板常驻角标的依据。
//
// 回归背景：面板的 DOM 与 aria-label 断言是按 5.12.3 / 5.13.0 / 5.13.1 / 5.13.2 实测的，宿主动了次版本
// 就会静默失效（不报错、只是点不动）。角标必须只在「确实对不上」时出现，
// 读不到版本时宁可安静——否则一个天天亮着的警告等于没有警告。

const { classifyHostVersion, describeHostCompat, parseHostVersion, TESTED_HOST_VERSIONS } = require('../scripts/host-compat.js');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

console.log('场景 1：版本解析');
{
  check('5.13.0 → 5/13/0', JSON.stringify(parseHostVersion('5.13.0')) === JSON.stringify({ major: 5, minor: 13, patch: 0, text: '5.13.0' }));
  check('4 段版本取前三段', parseHostVersion('5.11.3.0').text === '5.11.3', JSON.stringify(parseHostVersion('5.11.3.0')));
  check('两段版本补 0', parseHostVersion('5.14').text === '5.14.0');
  check('空值返回 null', parseHostVersion('') === null && parseHostVersion(null) === null);
  check('非版本串返回 null', parseHostVersion('unknown-build') === null);
}

console.log('场景 2：只有精确匹配才算已验证');
{
  for (const version of TESTED_HOST_VERSIONS) {
    check('实测 ' + version + ' → ok', classifyHostVersion(version).level === 'ok', classifyHostVersion(version).level);
  }
  check('4 段写法也精确命中（5.13.0.0）', classifyHostVersion('5.13.0.0').level === 'ok');
  // 回归：2026-12-11 升到 5.13.1 时用「同 minor 放行」把它判成 ok，面板一声不吭；
  // 2026-12-12 系统性实测后把它加入 TESTED，下一个补丁版仍不得自动放行。
  // 5.13.2 已于 2026-12-18 系统性实测并纳入清单，回归改由 5.13.3 承接。
  check('5.13.1 实测后纳入清单 → ok', classifyHostVersion('5.13.1').level === 'ok', classifyHostVersion('5.13.1').level);
  check('5.13.2 实测后纳入清单 → ok', classifyHostVersion('5.13.2').level === 'ok', classifyHostVersion('5.13.2').level);
  check('补丁版不自动放行（5.13.3 → untested）', classifyHostVersion('5.13.3').level === 'untested', classifyHostVersion('5.13.3').level);
  check('5.13.3 标记为同 minor（措辞更温和）', classifyHostVersion('5.13.3').sameMinor === true);
}

console.log('场景 3：对不上时给 level');
{
  check('5.14.0 → untested', classifyHostVersion('5.14.0').level === 'untested', classifyHostVersion('5.14.0').level);
  check('5.14.0 不是同 minor', classifyHostVersion('5.14.0').sameMinor === false);
  check('5.11.3.0 → untested', classifyHostVersion('5.11.3.0').level === 'untested');
  check('4.9.0 → unsupported', classifyHostVersion('4.9.0').level === 'unsupported');
  check('6.0.0 → unsupported', classifyHostVersion('6.0.0').level === 'unsupported');
  check('读不到 → unknown（不提示）', classifyHostVersion('').level === 'unknown');
}

console.log('场景 4：措辞');
{
  const zhUntested = describeHostCompat(classifyHostVersion('5.14.0'), 'zh');
  check('未验证的角标带版本号', zhUntested.label === '宿主 5.14.0 未验证', zhUntested.label);
  check('未验证的提示一句话说清风险', /部分功能可能失效/.test(zhUntested.title), zhUntested.title);
  check('精简措辞不再逐条罗列功能', !/右侧对话栏|会话跳转|消息导航/.test(zhUntested.title), zhUntested.title);
  check('未验证的提示回显实测版本', zhUntested.title.includes(TESTED_HOST_VERSIONS.join(' / ')));

  const zhPatch = describeHostCompat(classifyHostVersion('5.13.3'), 'zh');
  check('补丁版角标同样带版本号', zhPatch.label === '宿主 5.13.3 未验证', zhPatch.label);
  check('补丁版说明「同属一个次版本、通常兼容」', /同属一个次版本/.test(zhPatch.title) && /通常兼容/.test(zhPatch.title));
  check('补丁版仍说明没逐项验证', /未逐项验证/.test(zhPatch.title));
  check('跨次版本说「另一个次版本」', /另一个次版本/.test(zhUntested.title));

  const enPatch = describeHostCompat(classifyHostVersion('5.13.3'), 'en');
  check('英文补丁版措辞不含中文', !/[\u4e00-\u9fff]/.test(enPatch.label + enPatch.title), enPatch.label);
  check('英文补丁版说明 shares a minor line', /shares a minor line/.test(enPatch.title));

  const zhUnsupported = describeHostCompat(classifyHostVersion('6.0.0'), 'zh');
  check('不支持时说清主版本范围', zhUnsupported.label === '宿主 6.0.0 不支持' && /5\.13\.x/.test(zhUnsupported.title), zhUnsupported.label);

  check('ok 不出角标（5.13.0）', describeHostCompat(classifyHostVersion('5.13.0'), 'zh').label === '');
  check('5.13.1 实测后也不出角标', describeHostCompat(classifyHostVersion('5.13.1'), 'zh').label === '');
  check('5.13.2 实测后也不出角标', describeHostCompat(classifyHostVersion('5.13.2'), 'zh').label === '');
  check('unknown 不出角标', describeHostCompat(classifyHostVersion(''), 'zh').label === '');
  check('null 入参不抛错', describeHostCompat(null, 'zh').label === '');
}

console.log('场景 5：接线（模块必须真的被注入、角标必须真的存在）');
{
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.resolve(__dirname, '..');
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  const daemon = read('scripts/daemon.js');
  const inject = read('scripts/inject.js');
  const macBuild = read('scripts/build-mac-dmg.sh');

  check('daemon 读取 host-compat.js', /path\.join\(__dirname, 'host-compat\.js'\)/.test(daemon));
  check('注入顺序 compat → host-compat → inject', /hostCompatScript \+ '\\n' \+ injectScript/.test(daemon));
  check('面板有角标容器', /id="wbs-host-compat"/.test(inject));
  check('面板调用判定模块', /window\.__wbsHostCompat/.test(inject));
  check('角标点击跳到关于页', /\.wbs-tab\[data-tab="about"\]/.test(inject));
  check('角标默认隐藏（只有对不上才亮）', /class="wbs-host-compat"[^>]*style="display:none"/.test(inject));
  // macOS 打包是枚举清单，漏一行到真机才 MODULE_NOT_FOUND
  check('mac 打包清单含 host-compat.js', /host-compat\.js/.test(macBuild));
}

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
