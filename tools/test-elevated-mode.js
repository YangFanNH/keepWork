#!/usr/bin/env node
'use strict';
/**
 * 管理员模式（elevated mode）回归。
 *
 * 背景（2026-12-18）：WorkBuddy.exe 被用户设为「以管理员身份运行」（AppCompatFlags
 * Layers = ~ RUNASADMIN）。非提权进程对它 CreateProcess 返回 ERROR_ELEVATION_REQUIRED，
 * libuv 映射成 EACCES，keepWork 报「错误码 14：请等待官方更新完成后重试」。
 * keepWork 自己提权又会被「降回桌面令牌」的逻辑拉回普通权限。
 *
 * 锁定：
 *   1. 管理员模式的触发信号：宿主 RUNASADMIN / keepWork 自身 RUNASADMIN /
 *      --elevated-mode / keepWork.elevated 标记；没有信号时不得误触发。
 *   2. 普通权限入口遇到请求时经 ShellExecuteW runas 自提权（UAC），不是静默提权。
 *   3. 提权实例首次必须弹风险确认框（默认按钮「否」）并写 windows-elevated-consent.json。
 *   4. 只允许「提权启动器结束普通权限的旧生命周期」这一方向迁移；反向仍 fail-closed。
 *   5. JS 侧：管理员模式下把仍为普通权限的宿主（包括已带 CDP 的）精确重启为提权宿主；
 *      legacy 入口遇到管理员模式请求时转交原生入口，不绕过确认。
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const goSource = fs.readFileSync(path.join(ROOT, 'scripts', 'windows-native', 'main.go'), 'utf8');
const goTest = fs.readFileSync(path.join(ROOT, 'scripts', 'windows-native', 'main_test.go'), 'utf8');
const jsSource = fs.readFileSync(path.join(ROOT, 'scripts', 'win-launcher.js'), 'utf8');

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log(`  [PASS] ${name}`); }
  else { failed += 1; console.log(`  [FAIL] ${name}${detail ? ` —— ${detail}` : ''}`); }
}

function sliceOf(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  const end = source.indexOf(endNeedle, start);
  if (start < 0 || end < 0) return '';
  return source.slice(start, end);
}
function slice(startNeedle, endNeedle) {
  return sliceOf(jsSource, startNeedle, endNeedle);
}

console.log('管理员模式（elevated mode）回归');

// ---- Go：触发信号 ----
check('Go 判定宿主 RUNASADMIN（hostRequiresElevation）',
  /func hostRequiresElevation\(/.test(goSource) && /layersRequireAdmin\(compatLayersFor\(target\.Binary\)\)/.test(goSource));
check('Go 检查版本化主程序（versions/<ver>/*-app.exe）的兼容性层',
  /versionedWorkBuddyAppName\(target\.Binary\)/.test(goSource) &&
  /filepath\.Join\(installDir, "versions", entry\.Name\(\), appName\)/.test(goSource));
check('RUNASADMIN 判定不接受 RunAsInvoker / 相似词',
  /token == "RUNASADMIN"/.test(goSource) && /strings\.Fields\(upper\)/.test(goSource));
check('Go 支持 --elevated-mode / KEEPWORK_ELEVATED_MODE / keepWork.elevated / 自身 RUNASADMIN',
  /hasArgument\("--elevated-mode"\)/.test(goSource) &&
  /KEEPWORK_ELEVATED_MODE/.test(goSource) &&
  /"keepWork\.elevated"/.test(goSource) &&
  /layersRequireAdmin\(compatLayersFor\(exe\)\)/.test(goSource));
check('管理员模式是 opt-in：只有 host/self 任一信号成立才是 wantElevatedMode',
  /wantElevatedMode := hostNeedsElevation \|\| selfNeedsElevation/.test(goSource));
check('提权但非管理员模式仍走原「降回桌面令牌」逻辑',
  /relaunchErr = relaunchWithDesktopToken\(appDir\)/.test(goSource) &&
  /desktopTokenElevated := errors\.Is\(relaunchErr, errDesktopTokenElevated\)/.test(goSource));
check('未获许可的提权入口不会继续（exitElevated）',
  /if !allowed \{\s*\n\s*os\.Exit\(exitElevated\)/.test(goSource));

// ---- Go：自提权 ----
const relaunch = sliceOf(goSource, 'func relaunchElevated(', 'func processElevation(');
check('自提权使用 ShellExecuteW 的 runas 动词（触发 UAC）',
  /procShellExecuteW\.Call/.test(relaunch) && /utf16Ptr\("runas"\)/.test(relaunch));
check('自提权只转发正常启动参数（--elevated-mode/--profile/--cdp-port），不透传 helper 参数',
  /args := \[\]string\{"--elevated-mode"\}/.test(relaunch) &&
  !/for _, arg := range os\.Args\[1:\] \{\s*args = append\(args, arg\)/.test(relaunch) &&
  /strings\.HasPrefix\(arg, "--cdp-port="\)/.test(relaunch));
check('普通权限 + 管理员模式请求 → 自动 UAC 自提权；失败给出明确提示并 exitElevated',
  /else if wantElevatedMode \{/.test(goSource) &&
  /relaunchErr := relaunchElevated\(appDir\)/.test(goSource) &&
  /需要管理员权限才能启动当前配置的 WorkBuddy/.test(goSource));
check('ShellExecuteW 返回值 ≤32 视为失败（含用户拒绝 UAC=1223）',
  /result <= 32/.test(relaunch) && /1223/.test(relaunch));

// ---- Go：确认与许可 ----
const prompt = sliceOf(goSource, 'func promptElevatedModeConsent(', 'func relaunchElevated(');
check('管理员模式风险确认框默认按钮是「否」',
  /mbYesNo\|mbIconQuestion\|mbDefButton2/.test(prompt));
check('确认框说明全部提权范围与后果（宿主/后台服务/插件命令）',
  /管理员权限运行/.test(prompt) && /插件/.test(prompt) && /UAC/.test(prompt));
check('管理员模式的许可写入同一份 windows-elevated-consent.json',
  /elevatedSessionAllowed\(profile, appDir\)/.test(goSource) &&
  /saveElevatedConsent\(profile, appDir\)/.test(goSource));
check('elevatedSessionEligible 同时接受桌面提权兼容与管理员模式',
  /func elevatedSessionEligible\(appDir string\) bool/.test(goSource) &&
  /desktopSessionSupportsElevated\(\)/.test(goSource) &&
  /return hostRequiresElevation\(appDir\) \|\| selfRequiresElevation\(appDir\)/.test(goSource));

// ---- Go：迁移方向 ----
check('verifySameProcessSecurity 只放行「提权→普通」的旧生命周期迁移',
  /currentElevated && !targetElevated/.test(goSource) &&
  !/targetElevated != currentElevated && currentElevated && !targetElevated/.test(goSource) &&
  /targetElevated != currentElevated && !\(currentElevated && !targetElevated\)/.test(goSource));
check('会话 ID 仍必须一致（迁移不放宽会话边界）',
  /if kind == tokenElevation \{\s*\n\s*continue/.test(goSource) && /tokenSessionID/.test(goSource));
check('反向（普通进程结束提权进程）仍拒绝',
  /errors\.New\("process privilege or session differs from launcher"\)/.test(goSource));

// ---- Go：helper 探测 ----
check('--elevation-state 输出 hostRequiresAdmin / selfRequiresAdmin / elevated / elevatedAllowed',
  /hasArgument\("--elevation-state"\)/.test(goSource) &&
  /"hostRequiresAdmin":\s*hostRequiresElevation\(dir\)/.test(goSource) &&
  /"elevatedAllowed":\s*elevated && elevatedSessionAllowed\(profile, dir\)/.test(goSource));
check('--workbuddy-elevated 三态报告运行中宿主的提权状态（allElevated / allStandard / unknownPids）',
  /hasArgument\("--workbuddy-elevated"\)/.test(goSource) &&
  /"allElevated":\s*len\(matches\) > 0 && len\(elevatedPIDs\) == len\(matches\)/.test(goSource) &&
  /"allStandard":\s*len\(matches\) > 0 && len\(standardPIDs\) == len\(matches\)/.test(goSource) &&
  /"unknownPids":/.test(goSource) &&
  /case "elevated":/.test(goSource) && /case "standard":/.test(goSource) &&
  !/processIsElevated\(/.test(goSource));
check('打不开令牌的进程按 unknown 处理，绝不当作 standard',
  /func processElevation\(pid uint32\) string/.test(goSource) &&
  /OpenProcessToken[\s\S]{0,400}?return "unknown"/.test(goSource) &&
  /if err != nil \{\s*\n\s*return "unknown"/.test(goSource));
check('JS 只在 allStandard === true 时升级宿主；unknown 时 fail-closed 不重启',
  /hostState\.allStandard === true/.test(jsSource) &&
  /hostState\.allElevated !== true/.test(jsSource) &&
  /保持现状不重启宿主/.test(jsSource) &&
  !/hostState\.allElevated === false/.test(jsSource));

// ---- JS：状态探测 ----
check('JS 通过原生 helper 查询提权状态（不在 JS 里猜注册表）',
  /function queryElevationState\(\)/.test(jsSource) && /'--elevation-state'/.test(jsSource) &&
  /function elevationModeRequested\(state\)/.test(jsSource) &&
  /state\.hostRequiresAdmin \|\| state\.selfRequiresAdmin/.test(jsSource));
check('JS 通过原生 helper 查询运行中宿主的提权状态',
  /function nativeWorkBuddyElevationState\(\)/.test(jsSource) && /'--workbuddy-elevated'/.test(jsSource));

// ---- JS：管理员模式下升级普通权限宿主 ----
const nativeMain = slice('async function nativeStartupMain()', '// ---------- legacy script entry ----------');
check('管理员模式下检测运行中宿主是否仍为普通权限（即使已带 CDP 也要升级）',
  /if \(WINDOWS_PRIVILEGE === 'elevated'\) \{/.test(nativeMain) &&
  /nativeWorkBuddyElevationState\(\)/.test(nativeMain) &&
  /hostState\.allStandard === true/.test(nativeMain) &&
  /upgradeHostPrivilege = true/.test(nativeMain));
check('升级宿主权限：先精确停止旧宿主、等其完全退出、再以管理员重新拉起',
  /stopNativeWorkBuddy\(\);/.test(slice('if (upgradeHostPrivilege) {', 'if (await isWorkBuddyCdp())')) &&
  /waitForVerifiedWorkBuddyExit\(wb, 12000\)/.test(slice('if (upgradeHostPrivilege) {', 'if (await isWorkBuddyCdp())')));
check('旧宿主已带 CDP 时升级前补做客户端定位（wb 为空会导致崩溃）',
  /if \(!wb\) \{[\s\S]{0,300}?wb = findWorkBuddyNative\(\)/.test(nativeMain));
check('升级路径先于「已带 CDP 则直接注入」的提前返回',
  nativeMain.indexOf('if (upgradeHostPrivilege) {') > 0 &&
  nativeMain.indexOf('if (upgradeHostPrivilege) {') < nativeMain.indexOf('if (await isWorkBuddyCdp()) {'));

// ---- JS：legacy 入口委派 ----
const legacy = slice('} else if (require.main === module) (async () => {', 'module.exports = {');
check('legacy 入口遇到管理员模式请求时转交原生启动器，不绕过 UAC / 确认',
  /elevationModeRequested\(elevationState\)/.test(legacy) &&
  /spawn\(nativeExe, args/.test(legacy) &&
  /转交原生启动入口处理/.test(legacy));
check('legacy 入口委派原生 keepWork.exe 时带 --profile、detached、非 windowsHide GUI',
  /const args = \['--profile', PROFILE\.id\]/.test(legacy) &&
  /detached: true, stdio: 'ignore', windowsHide: false/.test(legacy));
check('legacy 入口只在管理员模式请求时才委派（普通模式保持原路径）',
  /if \(process\.platform === 'win32' && elevationState && elevationModeRequested\(elevationState\)\) \{/.test(legacy));

// ---- Go 单测存在 ----
check('Go 单测覆盖 layersRequireAdmin / 迁移方向 / hostRequiresElevation',
  /func TestLayersRequireAdminDetection\(/.test(goTest) &&
  /func TestProcessPrivilegeMigrationIsOneWay\(/.test(goTest) &&
  /func TestHostRequiresElevationReadsCompatLayers\(/.test(goTest));

console.log(`\n${failed ? '失败' : '通过'}：${passed} 项通过，${failed} 项失败`);
process.exit(failed ? 1 : 0);
