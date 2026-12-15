'use strict';
/**
 * 更新资产选择（纯函数，便于回归）。
 *
 * 一个 Release 里会同时挂 Setup.exe（安装版）、Portable ZIP（便携版）、.deb 与 .dmg，
 * 必须按「当前这份 keepWork 的形态」挑且只挑一个：
 *   - Windows 安装版 → <包名>-Setup-X.Y.Z.exe（由 Inno 静默安装）
 *   - Windows 便携版 → <包名>-Portable-X.Y.Z.zip（解压后镜像替换安装目录）
 *   - macOS        → <包名>-X.Y.Z.dmg
 *
 * 便携版绝不能拿到 Setup.exe：Inno 的 DefaultDirName 是 %LOCALAPPDATA%\Programs\<产品名>，
 * 喂它安装器会另装一份，与原便携目录并存，用户下次双击的仍是旧的。
 * 反向也不行：安装版拿到 ZIP 就绕过了 Inno 的卸载登记与升级回滚。
 *
 * 下载地址只从发布源的白名单前缀派生：Release 资产里的 browser_download_url 本身
 * 无法被第三方改写，但 API 响应在中间人场景下可伪造，前缀校验让安装包不会被指到站外。
 */

const WINDOWS_INSTALLED_PATTERNS = [
  // 当前发布形态：Inno Setup 安装器
  (prefix) => new RegExp('^' + prefix + 'Setup-\\d+\\.\\d+\\.\\d+\\.exe$', 'i'),
  // 早期发布只有 ZIP（供人工解压），保留回退
  (prefix) => new RegExp('^' + prefix + '\\d+\\.\\d+\\.\\d+-win64\\.zip$', 'i'),
];

const WINDOWS_PORTABLE_PATTERNS = [
  // 便携形态：release.yml 把 build-win-zip.sh 的产物重命名为 -Portable-
  (prefix) => new RegExp('^' + prefix + 'Portable-\\d+\\.\\d+\\.\\d+\\.zip$', 'i'),
  (prefix) => new RegExp('^' + prefix + '\\d+\\.\\d+\\.\\d+-win64\\.zip$', 'i'),
];

const MAC_PATTERNS = [
  (prefix) => new RegExp('^' + prefix + '\\d+\\.\\d+\\.\\d+\\.dmg$', 'i'),
];

// 包名里可能带空格（'keepWork AI'）与连字符，直接进正则会被当成量词/分组。
function escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * @param {object} options
 * @param {Array<{name:string,browser_download_url:string}>} options.assets Release 资产
 * @param {string} options.downloadRoot 发布源下载前缀（如 https://github.com/o/r/releases/download）
 * @param {string} options.packageName 当前 profile 的包名（keepWork / keepWork-AI / …）
 * @param {string} options.platform 'win32' | 'darwin' | 'linux'
 * @param {boolean} options.portable 是否便携形态（仅 Windows 有意义）
 * @returns {object|null} 命中的资产对象
 */
function selectUpdateAsset({ assets, downloadRoot, packageName, platform, portable } = {}) {
  if (!packageName || !downloadRoot) return null;
  const prefix = escapeRegExp(packageName) + '-';
  const candidates = (Array.isArray(assets) ? assets : []).filter((asset) =>
    asset && typeof asset.name === 'string' &&
    typeof asset.browser_download_url === 'string' &&
    asset.browser_download_url.startsWith(downloadRoot + '/')
  );
  const patterns = platform === 'win32'
    ? (portable ? WINDOWS_PORTABLE_PATTERNS : WINDOWS_INSTALLED_PATTERNS)
    : MAC_PATTERNS;
  for (const buildPattern of patterns) {
    const pattern = buildPattern(prefix);
    const hit = candidates.find((asset) => pattern.test(asset.name));
    if (hit) return hit;
  }
  return null;
}

module.exports = { escapeRegExp, selectUpdateAsset };
