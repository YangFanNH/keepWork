#!/usr/bin/env node
'use strict';
/**
 * 自动更新链路回归：资产分流 + 静默安装脚本契约。
 *
 * 锁定四件事：
 *   1. 便携版只能拿 Portable ZIP、安装版只能拿 Setup.exe。串包会分别导致
 *      「另装一份到 %LOCALAPPDATA%\Programs」和「绕开 Inno 回滚」。
 *   2. 下载地址必须落在发布源前缀下（Release 里的 URL 不能被站外地址顶替）。
 *   3. 包名带空格时正则不能被拆开（'keepWork AI'）。
 *   4. apply-update.ps1 必须能结束原生启动器、把 Setup.exe 装回原目录，
 *      且 daemon.js 的更新源指向本仓库 —— 这几处被「官方整包覆盖」冲掉时就静默失效。
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { selectUpdateAsset } = require('../scripts/update-assets.js');

const ROOT_URL = 'https://github.com/YangFanNH/keepWork/releases/download';
const LATEST = 'v2.5.0';

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log(`  [PASS] ${name}`); }
  else { failed += 1; console.log(`  [FAIL] ${name}${detail ? ` —— ${detail}` : ''}`); }
}
function nameOf(asset) { return asset ? asset.name : '(null)'; }

// 与 v2.5.0 真实 Release 一致的资产组合
function releaseAssets(extra = []) {
  return [
    { name: 'keepWork-Setup-2.5.0.exe', browser_download_url: `${ROOT_URL}/${LATEST}/keepWork-Setup-2.5.0.exe`, size: 28062134, digest: 'sha256:1dc8' },
    { name: 'keepWork-Portable-2.5.0.zip', browser_download_url: `${ROOT_URL}/${LATEST}/keepWork-Portable-2.5.0.zip`, size: 39649314, digest: 'sha256:709a' },
    { name: 'keepWork_2.5.0_amd64.deb', browser_download_url: `${ROOT_URL}/${LATEST}/keepWork_2.5.0_amd64.deb`, size: 34817076 },
    ...extra,
  ];
}

console.log('场景 1：Windows 安装版选 Setup.exe');
{
  const asset = selectUpdateAsset({ assets: releaseAssets(), downloadRoot: ROOT_URL, packageName: 'keepWork', platform: 'win32', portable: false });
  check('安装版拿到 Setup.exe', nameOf(asset) === 'keepWork-Setup-2.5.0.exe', nameOf(asset));
  check('不会拿到便携 ZIP', !/Portable/.test(nameOf(asset)));
  // 早期发布只有 win64.zip 时回退
  const legacy = selectUpdateAsset({
    assets: [{ name: 'keepWork-2.4.9-win64.zip', browser_download_url: `${ROOT_URL}/v2.4.9/keepWork-2.4.9-win64.zip` }],
    downloadRoot: ROOT_URL, packageName: 'keepWork', platform: 'win32', portable: false,
  });
  check('无 Setup.exe 时回退 win64.zip', nameOf(legacy) === 'keepWork-2.4.9-win64.zip', nameOf(legacy));
  // 只有 Setup.exe 可退而 ZIP 更新时也不能选 ZIP
  const zipOnly = selectUpdateAsset({
    assets: [{ name: 'keepWork-2.4.9-win64.zip', browser_download_url: `${ROOT_URL}/v2.4.9/keepWork-2.4.9-win64.zip` }],
    downloadRoot: ROOT_URL, packageName: 'keepWork', platform: 'win32', portable: true,
  });
  check('便携版也能用 win64.zip 回退', nameOf(zipOnly) === 'keepWork-2.4.9-win64.zip', nameOf(zipOnly));
}

console.log('场景 2：Windows 便携版只选 Portable ZIP');
{
  const asset = selectUpdateAsset({ assets: releaseAssets(), downloadRoot: ROOT_URL, packageName: 'keepWork', platform: 'win32', portable: true });
  check('便携版拿到 Portable ZIP', nameOf(asset) === 'keepWork-Portable-2.5.0.zip', nameOf(asset));
  check('便携版绝不拿 Setup.exe', nameOf(asset) !== 'keepWork-Setup-2.5.0.exe');
  // 关键负例：只有安装器时不能"凑合"用它
  const onlySetup = selectUpdateAsset({
    assets: [{ name: 'keepWork-Setup-2.5.0.exe', browser_download_url: `${ROOT_URL}/${LATEST}/keepWork-Setup-2.5.0.exe` }],
    downloadRoot: ROOT_URL, packageName: 'keepWork', platform: 'win32', portable: true,
  });
  check('只有 Setup.exe 时便携版返回 null（上层提示手动下载）', onlySetup === null, nameOf(onlySetup));
}

console.log('场景 3：macOS 只选 dmg');
{
  const dmg = { name: 'keepWork-2.5.0.dmg', browser_download_url: `${ROOT_URL}/${LATEST}/keepWork-2.5.0.dmg` };
  const asset = selectUpdateAsset({ assets: [...releaseAssets(), dmg], downloadRoot: ROOT_URL, packageName: 'keepWork', platform: 'darwin', portable: false });
  check('macOS 拿到 dmg', nameOf(asset) === 'keepWork-2.5.0.dmg', nameOf(asset));
  check('macOS 不会拿到 exe/zip', !/\.(exe|zip)$/i.test(nameOf(asset)));
}

console.log('场景 4：下载地址必须落在发布源前缀下');
{
  const forged = selectUpdateAsset({
    assets: [
      { name: 'keepWork-Setup-2.5.0.exe', browser_download_url: 'https://evil.example.com/keepWork-Setup-2.5.0.exe' },
      { name: 'keepWork-Portable-2.5.0.zip', browser_download_url: 'https://github.com/attacker/keepWork/releases/download/v2.5.0/keepWork-Portable-2.5.0.zip' },
    ],
    downloadRoot: ROOT_URL, packageName: 'keepWork', platform: 'win32', portable: false,
  });
  check('站外地址被丢弃', forged === null, nameOf(forged));
}

console.log('场景 5：包名带空格/连字符时正则不被拆开');
{
  const assets = [
    { name: 'keepWork AI-Setup-2.5.0.exe', browser_download_url: `${ROOT_URL}/${LATEST}/keepWork AI-Setup-2.5.0.exe` },
    { name: 'keepWork-Setup-2.5.0.exe', browser_download_url: `${ROOT_URL}/${LATEST}/keepWork-Setup-2.5.0.exe` },
  ];
  const asset = selectUpdateAsset({ assets, downloadRoot: ROOT_URL, packageName: 'keepWork AI', platform: 'win32', portable: false });
  check('keepWork AI 命中自己的安装包', nameOf(asset) === 'keepWork AI-Setup-2.5.0.exe', nameOf(asset));
  const none = selectUpdateAsset({ assets, downloadRoot: ROOT_URL, packageName: 'CodeDaddy', platform: 'win32', portable: false });
  check('无关 profile 不会误取别人的包', none === null, nameOf(none));
}

console.log('场景 6：daemon.js 更新源指向本仓库');
{
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'daemon.js'), 'utf8');
  check('更新源已启用', /const UPDATE_SOURCES = \[/.test(source) && !/const UPDATE_SOURCES = \[\];/.test(source), 'UPDATE_SOURCES 仍是空数组');
  check('指向 YangFanNH/keepWork', /const UPDATE_REPO = 'YangFanNH\/keepWork'/.test(source));
  check('使用 releases/latest', /releases\/latest/.test(source));
  check('便携版检查不再早退', !/if \(IS_PORTABLE_WIN\) return Promise\.resolve\(updateState\);/.test(source), '便携版仍在 checkUpdate 里早退');
  check('便携版路由不再 409', !/便携版请从发布页手动下载新版 ZIP/.test(source));
  check('Windows 走静默脚本而非可见安装器', /resolveApplyUpdateVbs\(\)/.test(source) && !/launchWindowsInstaller\(/.test(source));
  check('安装包形态必须与运行形态一致', /shapeMatches/.test(source));
}

console.log('场景 7：apply-update.ps1 契约');
{
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'apply-update.ps1'), 'utf8');
  check('存在 Stop-NativeLauncherForUpdate', /function Stop-NativeLauncherForUpdate/.test(source));
  check('按绝对路径精确匹配启动器', /Test-SameWindowsPath -Left \(\[string\]\$record\.ExecutablePath\) -Right \$expected/.test(source), '缺少精确路径校验');
  check('静默安装参数完整', /\/VERYSILENT \/SUPPRESSMSGBOXES \/NORESTART \/DIR="/.test(source), '缺少 /DIR，会装到默认目录');
  check('先停原生启动器再停 daemon', (() => {
    const stopLauncher = source.indexOf("Stop-NativeLauncherForUpdate -LauncherPath (Join-Path $AppDir 'keepWork.exe')");
    const stopLifecycle = source.indexOf('Stop-WatchdogAndPort', stopLauncher);
    return stopLauncher > 0 && stopLifecycle > stopLauncher;
  })(), '顺序错误：先停 daemon 会让启动器弹「启动失败」');
  check('回滚路径也释放启动器锁', /function Rollback-App[\s\S]{0,260}Stop-NativeLauncherForUpdate/.test(source));
  check('仍是 GBK/UTF8-BOM 可读的中文脚本', source.includes('原生启动器'));
}

console.log('场景 8：面板不再要求手动点安装向导');
{
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'inject.js'), 'utf8');
  check('已移除「打开安装程序」交互', !/openWindowsInstallerAfterDownload/.test(source) && !/showWindowsInstallerReady/.test(source));
  check('下载完成直接 fireApply', /appendUpdateLog\(prog, '下载完成，开始自动安装…'\);\s*\n\s*if \(btn\) btn\.textContent = '安装中…';\s*\n\s*fireApply\(\);/.test(source));
  check('便携版提示替换当前目录', /便携版：更新会替换当前 keepWork 目录/.test(source));
}

console.log('');
if (failed) {
  console.log(`更新链路回归失败：${failed} 项未通过（共 ${passed + failed} 项）`);
  process.exit(1);
}
console.log(`更新链路回归通过：${passed} 项全部通过`);
