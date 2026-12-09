#!/usr/bin/env node
'use strict';
/**
 * 共享模块回归：端口文件读写（ui-port.js）+ 签到 issuer 解析（lib.js 单一真源）。
 *
 * 这两处都是「同一逻辑两份实现」的收敛，风险不在新代码本身，而在：
 *   1. 收敛时悄悄改了返回值语义（null vs 0、'' vs null）
 *   2. 收敛后打包清单漏了新增依赖，运行期 MODULE_NOT_FOUND
 *   3. 未来官方整包覆盖 scripts/ 时，两份实现又各自长回来
 *
 * 前两点在下面断言，第三点由 verify-sources 的不变量兜住。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ui = require(path.join(ROOT, 'scripts', 'ui-port.js'));
const checkin = require(path.join(ROOT, 'scripts', 'checkin-result.js'));
const lib = require(path.join(ROOT, 'scripts', 'lib.js'));

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log(`  [PASS] ${name}`); }
  else { failed += 1; console.log(`  [FAIL] ${name}${detail ? ` —— ${detail}` : ''}`); }
}

function token(iss) {
  const part = Buffer.from(JSON.stringify({ iss })).toString('base64url');
  return `x.${part}.y`;
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-shared-'));
const cdpFile = path.join(dir, 'cdp-port.json');
const uiFile = path.join(dir, 'ui-port.json');

console.log('共享模块回归');

try {
  // ---------- ui-port.js：端口文件 ----------
  console.log('\n[端口文件读写]');

  check('文件缺失返回 0（falsy，与旧 daemon 的 null 等价）', ui.readCdpPortFile(cdpFile) === 0);

  fs.writeFileSync(cdpFile, JSON.stringify({ port: 9333 }));
  check('正常端口读取正确', ui.readCdpPortFile(cdpFile) === 9333);

  fs.writeFileSync(cdpFile, JSON.stringify({ port: 80 }));
  check('非法端口（<1024）归零', ui.readCdpPortFile(cdpFile) === 0);

  fs.writeFileSync(cdpFile, JSON.stringify({ port: 70000 }));
  check('非法端口（>65535）归零', ui.readCdpPortFile(cdpFile) === 0);

  fs.writeFileSync(cdpFile, '{ 坏 JSON');
  check('损坏 JSON 归零且不抛异常', ui.readCdpPortFile(cdpFile) === 0);

  check('写合法端口返回 true', ui.writeCdpPortFile(cdpFile, 9444) === true);
  check('写入后可回读', ui.readCdpPortFile(cdpFile) === 9444);

  check('写非法端口返回 false', ui.writeCdpPortFile(cdpFile, 80) === false);
  check('写非法端口不破坏原值', ui.readCdpPortFile(cdpFile) === 9444);

  // 日志回调必须被调用（daemon 侧依赖它把失败写进业务日志）
  const logs = [];
  fs.chmodSync(cdpFile, 0o444);
  let wroteReadonly = true;
  try { wroteReadonly = ui.writeCdpPortFile(cdpFile, 9555, { log: (m) => logs.push(m) }); }
  catch (_) { wroteReadonly = false; }
  check('写入失败时回调日志（不静默）', logs.length > 0 || wroteReadonly, `logs=${logs.length}`);
  try { fs.chmodSync(cdpFile, 0o644); } catch (_) {}

  // UI 端口：必须带 profile 白名单校验
  check('UI 端口写入成功', ui.writeUiPortFile(uiFile, 'workbuddy-cn', 47832) === true);
  check('同 profile 回读正确', ui.readUiPortFile(uiFile, 'workbuddy-cn') === 47832);
  check('异 profile 回读为 null（白名单不匹配）', ui.readUiPortFile(uiFile, 'workbuddy-ai') === null);
  check('UI 文件缺失返回 null', ui.readUiPortFile(path.join(dir, 'nope.json'), 'workbuddy-cn') === null);

  // ---------- checkin：issuer 单一真源 ----------
  console.log('\n[签到 issuer 解析]');

  check('checkin 与 lib 共用同一 tokenIssuerOrigin 实现', checkin.tokenIssuerOrigin === lib.tokenIssuerOrigin);

  const cases = [
    ['官方 cn', 'https://www.workbuddy.cn', 'https://www.workbuddy.cn'],
    ['末尾斜杠', 'https://www.workbuddy.cn/', 'https://www.workbuddy.cn'],
    ['大小写归一', 'HTTPS://WWW.WORKBUDDY.CN', 'https://www.workbuddy.cn'],
    ['带路径只取 origin', 'https://www.workbuddy.cn/path', 'https://www.workbuddy.cn'],
    ['无协议补 https', 'www.codebuddy.cn', 'https://www.codebuddy.cn'],
    ['空 iss 归空串', '', ''],
  ];
  for (const [label, iss, expect] of cases) {
    check(`${label} → ${expect || "''"}`, checkin.tokenIssuerOrigin(token(iss)) === expect,
      `实际 ${JSON.stringify(checkin.tokenIssuerOrigin(token(iss)))}`);
  }

  check('非 JWT 输入不抛异常', (() => {
    try { return checkin.tokenIssuerOrigin('not-a-jwt') === ''; } catch (_) { return false; }
  })());
  check('空 token 不抛异常', (() => {
    try { return checkin.tokenIssuerOrigin('') === ''; } catch (_) { return false; }
  })());

  // 端点选择：未知 issuer 必须回退官方主机，不能指向任意主机（防 SSRF）。
  // 注意 cn 区回退列表本身就含 codebuddy.cn，所以断言的是「不出现攻击者主机」，
  // 而不是「全部是 workbuddy.cn」。
  const unknown = checkin.checkinEndpointsForToken(token('https://evil.example.com'), {
    region: 'cn', apiHost: 'https://www.workbuddy.cn',
  });
  check('未知 issuer 不指向攻击者主机（防 SSRF）',
    unknown.every((u) => !u.includes('evil.example.com')), unknown[0]);
  check('未知 issuer 回退到官方主机',
    unknown.every((u) => /^https:\/\/www\.(workbuddy|codebuddy)\.(cn|ai)\//.test(u)), unknown[0]);

  const official = checkin.checkinEndpointsForToken(token('https://www.workbuddy.ai'), { region: 'intl' });
  check('官方 ai issuer 选中 ai 端点', official.every((u) => u.startsWith('https://www.workbuddy.ai/')), official[0]);

  // ---------- 打包依赖：checkin-result 新增 require('./lib.js') 后，
  // 其依赖链必须都在 mac 打包清单里（该清单是唯一逐个列文件的地方）
  console.log('\n[打包依赖完整性]');
  const macBuild = fs.readFileSync(path.join(ROOT, 'scripts', 'build-mac-dmg.sh'), 'utf8');
  const listed = (macBuild.match(/for f in ([\s\S]*?); do/) || ['', ''])[1].split(/\s+/).filter(Boolean);
  const chain = ['checkin-result.js', 'lib.js', 'profiles.js', 'platform.js', 'account-identity.js', 'workbuddy-target.js', 'atomic-file-write.js', 'ui-port.js'];
  for (const file of chain) {
    check(`mac 打包清单含 ${file}`, listed.includes(file));
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
