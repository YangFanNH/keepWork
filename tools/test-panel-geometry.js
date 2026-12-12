'use strict';
// 用「真实源码」验算面板几何夹紧：把 inject.js 里的几何段抽出来放进沙箱执行，
// 直接断言各种视口/记忆坐标下的结果，而不是只做字符串匹配。
//
// 回归背景：用户从双屏切回笔记本单屏后，面板只剩右侧一条窄边卡在窗口边上，
// 既看不到内容也拖不动（露出来的正好是品牌按钮，拖拽逻辑排除 button）。
// 实测当时的记忆值：视口 1707×912，left=1585 / top=547 / width=960 / height=720。

const fs = require('node:fs');
const path = require('node:path');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'inject.js'), 'utf8');

function extract(startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  if (start < 0) throw new Error('找不到起点: ' + startNeedle);
  const end = source.indexOf(endNeedle, start);
  if (end < 0) throw new Error('找不到终点: ' + endNeedle);
  return source.slice(start, end + endNeedle.length);
}

// 从函数开头做花括号配平，切出完整函数体（不依赖缩进）。
function extractFunction(needle) {
  const start = source.indexOf(needle);
  if (start < 0) throw new Error('找不到函数: ' + needle);
  const braceStart = source.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error('函数没有闭合: ' + needle);
}

// 从 `var PANEL_GEOMETRY_KEY` 直接切到 panelGeometry 声明，拿到全部常量；
// 再按花括号配平切出每个几何函数。
const constStart = source.indexOf('var PANEL_GEOMETRY_KEY =');
const geometryStart = source.indexOf('var panelGeometry = { left: null,');
if (constStart < 0 || geometryStart < 0) throw new Error('找不到几何段落');
const consts = source.slice(constStart, geometryStart);
const declEnd = source.indexOf('};', geometryStart);
const declaration = source.slice(geometryStart, declEnd + 2);

const geometrySource = consts
  + declaration
  + '\n' + extractFunction('function panelVisibleSize')
  + '\n' + extractFunction('function panelGeometryUsable')
  + '\n' + extractFunction('function fabBoxInViewport')
  + '\n' + extractFunction('function panelHomeGeometry')
  + '\n' + extractFunction('function rehomePanelToFab')
  + '\n' + extractFunction('function clampPanelGeometry');

function makeHarness(options) {
  const opts = options || {};
  const fab = {
    style: { right: opts.fabRight == null ? '' : String(opts.fabRight) + 'px', bottom: opts.fabBottom == null ? '' : String(opts.fabBottom) + 'px' },
    getBoundingClientRect() {
      // 面板打开时机器人被隐藏（rect 归零），这里用 rectVisible 模拟两种时机。
      if (!opts.fabRectVisible) return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
      const w = 52, h = 44;
      return { left: opts.vw - opts.fabRight - w, top: opts.vh - opts.fabBottom - h, right: opts.vw - opts.fabRight, bottom: opts.vh - opts.fabBottom, width: w, height: h };
    },
  };
  const window = { innerWidth: opts.vw, innerHeight: opts.vh };
  const root = { querySelector: (sel) => (sel === '.wbs-fab' ? (opts.fab === false ? null : fab) : null) };
  const document = { querySelector: () => null, querySelectorAll: () => [] };
  const finiteOr = (value, fallback) => {
    if (value === null || value === undefined || value === '') return fallback;
    const num = Number(value);
    return Number.isFinite(num) ? num : fallback;
  };
  const hostTopChromeBottom = () => opts.chromeBottom;
  const factory = new Function(
    'window', 'root', 'document', 'finiteOr', 'hostTopChromeBottom',
    geometrySource + '\nreturn { panelGeometry: panelGeometry, clampPanelGeometry: clampPanelGeometry, panelGeometryUsable: panelGeometryUsable, panelHomeGeometry: panelHomeGeometry, rehomePanelToFab: rehomePanelToFab };'
  );
  const api = factory(window, root, document, finiteOr, hostTopChromeBottom);
  return api;
}

function place(options, saved) {
  const api = makeHarness(options);
  if (saved) {
    api.panelGeometry.left = saved.left;
    api.panelGeometry.top = saved.top;
    api.panelGeometry.width = saved.width;
    api.panelGeometry.height = saved.height;
  }
  api.clampPanelGeometry();
  const g = api.panelGeometry;
  return { left: g.left, top: g.top, width: g.width, height: g.height };
}

const visibleOf = (g, vw, vh) => ({
  width: Math.max(0, Math.min(vw, g.left + g.width) - Math.max(0, g.left)),
  height: Math.max(0, Math.min(vh, g.top + g.height) - Math.max(0, g.top)),
});

console.log('场景 1：双屏切回单屏（实测 1707×912，记忆值 left=1585）');
{
  const vw = 1707, vh = 912;
  const g = place({ vw, vh, chromeBottom: 94, fabRight: 1123, fabBottom: 235 }, { left: 1585, top: 547, width: 960, height: 720 });
  const visible = visibleOf(g, vw, vh);
  console.log('   → 面板', JSON.stringify(g), '可见', JSON.stringify(visible));
  check('整块面板回到可视区', g.left >= 0 && g.top >= 0 && g.left + g.width <= vw && g.top + g.height <= vh, JSON.stringify(g));
  check('不再是 122px 窄边（头部完整可见）', visible.width >= 960 && visible.height >= 720, JSON.stringify(visible));
  check('顶边仍停在宿主窗口栏下沿', g.top === 94, String(g.top));
}

console.log('场景 2：记忆值本来就正常（右下半屏），不能被强制挪走');
{
  const vw = 2560, vh = 1392;
  const saved = { left: 1500, top: 520, width: 960, height: 720 };
  const g = place({ vw, vh, chromeBottom: 94, fabRight: 22, fabBottom: 22 }, saved);
  check('原样保留用户放下的位置', g.left === saved.left && g.top === saved.top, JSON.stringify(g));
  check('尺寸不变', g.width === 960 && g.height === 720);
}

console.log('场景 3：首次打开贴着悬浮球（机器人右下角默认位置）');
{
  const vw = 1707, vh = 912;
  const g = place({ vw, vh, chromeBottom: 94, fabRight: 22, fabBottom: 22 }, null);
  check('靠右下角留 22px 边距（与旧默认一致）', g.left === vw - 960 - 22 && g.top === vh - 720 - 22, JSON.stringify(g));
}

console.log('场景 4：机器人被拖到中间/左下，面板跟着它展开');
{
  const vw = 1707, vh = 912;
  const g = place({ vw, vh, chromeBottom: 94, fabRight: 1123, fabBottom: 235 }, null);
  console.log('   → 面板', JSON.stringify(g));
  check('仍然整块在可视区内', g.left >= 0 && g.top >= 0 && g.left + g.width <= vw && g.top + g.height <= vh, JSON.stringify(g));
  check('面板在机器人所在的左半边', g.left === 0 || g.left + g.width >= vw - 1123, JSON.stringify(g));
}

console.log('场景 5：用户故意半挂在左边，头部够抓就保留');
{
  const vw = 1707, vh = 912;
  const saved = { left: -760, top: 200, width: 960, height: 720 };
  const g = place({ vw, vh, chromeBottom: 94, fabRight: 22, fabBottom: 22 }, saved);
  check('可见宽度刚好 200px 头部时保留原位', g.left === -760, JSON.stringify(g));
  const tooFar = place({ vw, vh, chromeBottom: 94, fabRight: 22, fabBottom: 22 }, { left: -880, top: 200, width: 960, height: 720 });
  // 拖拽过程里 already 被夹在 -760，-880 只可能来自旧版本写坏的记录 → 直接贴回机器人。
  check('只剩 80px（旧版脏坐标）时贴回可视区', tooFar.left === vw - 960 - 22, JSON.stringify(tooFar));
}

console.log('场景 6：窗口很矮/很窄时不越界');
{
  const vw = 800, vh = 600;
  const g = place({ vw, vh, chromeBottom: 94, fabRight: 22, fabBottom: 22 }, { left: 640, top: 380, width: 960, height: 720 });
  check('尺寸被压到视口以内', g.width <= vw && g.height <= vh, JSON.stringify(g));
  check('面板已撑满视口时不再留白（否则会把自己顶出屏幕）', g.top === 0, JSON.stringify(g));
  check('整块仍在屏内', g.left >= 0 && g.left + g.width <= vw, JSON.stringify(g));
}

console.log('场景 7：没有悬浮球（隐藏/未挂载）时退化到右下角');
{
  const vw = 1600, vh = 900;
  const g = place({ vw, vh, chromeBottom: 94, fab: false }, null);
  check('右下角留边', g.left === vw - 960 - 22 && g.top === vh - 720 - 22, JSON.stringify(g));
}

console.log('场景 8：机器人隐藏后靠内联 right/bottom 仍能定位');
{
  const vw = 1600, vh = 900;
  const g = place({ vw, vh, chromeBottom: 94, fabRight: 400, fabBottom: 300, fabRectVisible: false }, null);
  check('用内联坐标贴住机器人（顶边仍受窗口栏约束）', g.left === vw - 400 - 960 && g.top === 94, JSON.stringify(g));
}

console.log('场景 9：点击悬浮球打开 —— 记忆值虽可用但离悬浮球很远，也要贴回');
{
  const vw = 2560, vh = 1392;
  const saved = { left: 1500, top: 520, width: 960, height: 720 };
  const api = makeHarness({ vw, vh, chromeBottom: 94, fabRight: 1200, fabBottom: 900, fabRectVisible: true });
  api.panelGeometry.left = saved.left;
  api.panelGeometry.top = saved.top;
  api.panelGeometry.width = saved.width;
  api.panelGeometry.height = saved.height;
  api.panelGeometry.restore = { left: saved.left, top: saved.top, width: saved.width, height: saved.height };
  check('记忆坐标本身是「可用」的（所以只靠可用性判断不会动它）', api.panelGeometryUsable(saved.left, saved.top, saved.width, saved.height, vw, vh));
  api.rehomePanelToFab();
  api.clampPanelGeometry();
  const g = api.panelGeometry;
  console.log('   → 面板', JSON.stringify(g));
  check('不再停在旧记忆位置', g.left !== saved.left, JSON.stringify(g));
  check('面板右边贴住悬浮球右边', g.left + g.width === vw - 1200, JSON.stringify(g));
  check('顶边仍受宿主窗口栏约束', g.top === 94, String(g.top));
  check('最大化还原点也跟着贴回', g.restore.left === g.left && g.restore.top === g.top, JSON.stringify(g.restore));
}

console.log('');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
