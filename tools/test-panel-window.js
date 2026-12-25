'use strict';
// 验证面板窗口管理：拖拽移动 / 边缘拉伸 / 最大化 / 尺寸记忆，以及子弹窗不再被压小。
// 用户反馈 1：面板只能钉在右下角、不能拉伸，子弹窗更小，完全不方便使用。
// 用户反馈 2：点放大后窗口「黏在鼠标上」跟随移动，且点面板里任何地方都没反应 ——
//   根因是 isolateHostEvents() 在 .wbs-root 冒泡阶段 stopPropagation(pointerup)，
//   而收尾逻辑挂在 window 冒泡阶段，pointerup 永远到不了，手势状态永久残留。

const fs = require('node:fs');
const path = require('node:path');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

const inject = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'inject.js'), 'utf8');

console.log('场景 1：面板定位基准（fixed 相对视口）');
{
  // 根因：.wbs-root 是 position:fixed;right:22px;bottom:22px，面板用 absolute 时
  // left/top 相对这个偏移点算 —— 实测拖拽方向完全反了（+200 却往右下走）。
  check('面板用 position:fixed 直接相对视口',
    /'\.wbs-panel\{position:fixed;/.test(inject)
    && !/'\.wbs-panel\{position:absolute;/.test(inject));
  check('默认尺寸已放大（不再是 720x650）',
    /'\.wbs-panel\{[^']*width:960px/.test(inject) && /'\.wbs-panel\{[^']*height:720px/.test(inject));
  check('应用几何时清掉 right/bottom，避免四角约束打架',
    /panel\.style\.right = 'auto'[\s\S]{0,120}?panel\.style\.bottom = 'auto'/.test(inject));
  check('最大化时也显式写 left/top/width/height（清空会回落 CSS 旧值）',
    !/if \(geometry\.maximized\) \{[\s\S]{0,260}?panel\.style\.left = ''/.test(inject));
}

console.log('场景 2：拖拽移动');
{
  check('标题栏绑定 pointerdown 拖拽', /head\.addEventListener\('pointerdown', startPanelDrag/.test(inject));
  check('拖拽有 3px 阈值（避免点击被当成拖拽）', /Math\.abs\(dx\) < 3 && Math\.abs\(dy\) < 3/.test(inject));
  check('标题栏上的按钮不触发拖拽',
    /target\.closest\('button,input,select,textarea,a,\[data-no-drag\]'\)/.test(inject));
  check('最大化时禁止拖拽', /function startPanelDrag[\s\S]{0,200}?if \(panelGeometry\.maximized\) return;/.test(inject));
  check('拖拽结束保存几何', /if \(drag\.moved\) savePanelGeometry\(\)/.test(inject));
  check('标题栏光标为 move', /'\.wbs-panel \.wbs-head\{cursor:move/.test(inject));
}

console.log('场景 2b：手势必须能收尾（黏鼠标 / 面板点不动的根因）');
{
  // isolateHostEvents() 为了防点击穿透，在 .wbs-root 冒泡阶段对 pointerup 做了
  // stopPropagation —— 冒泡到 window 的 pointerup 根本不存在。收尾挂冒泡阶段就
  // 永远不执行：面板跟着鼠标跑，且 .wbs-dragging 让面板内全部 pointer-events:none。
  check('window 上的手势监听走捕获阶段',
    /var onWindow = signal \? \{ capture: true, signal: signal \} : true;/.test(inject)
    && /window\.addEventListener\('pointerup', function \(event\) \{[\s\S]{0,200}?endPanelResize\(event\);[\s\S]{0,60}?\}, onWindow\)/.test(inject));
  check('捕获目标（面板 / 手柄）上也收尾',
    /panel\.addEventListener\('pointerup', endPanelDrag/.test(inject)
    && /handle\.addEventListener\('pointerup', endPanelResize/.test(inject));
  check('丢捕获时靠 lostpointercapture 收尾',
    /lostpointercapture[\s\S]{0,120}?endPanelDrag\(event\)/.test(inject)
    && /lostpointercapture[\s\S]{0,120}?endPanelResize\(event\)/.test(inject));
  check('buttons===0 立即结束拖拽（鼠标其实早已松开）',
    /if \(event\.buttons === 0\) \{ endPanelDrag\(event\); return; \}/.test(inject));
  check('buttons===0 立即结束拉伸',
    /if \(event\.buttons === 0\) \{ endPanelResize\(event\); return; \}/.test(inject));
  check('窗口失焦兜底收尾', /window\.addEventListener\('blur', resetPanelGesture/.test(inject));
  check('统一收尾会摘掉 wbs-dragging（指针事件不被锁死）',
    /function resetPanelGesture[\s\S]{0,420}?classList\.remove\('wbs-dragging', 'wbs-resizing'\)/.test(inject));
  check('最大化前清手势（否则最大化按钮自己都点不动）',
    /function togglePanelMaximize[\s\S]{0,240}?resetPanelGesture\(\)/.test(inject));
  check('关面板时清手势（body 的 user-select:none 不残留）',
    /if \(!open\) \{[\s\S]{0,200}?resetPanelGesture\(\);/.test(inject));
  check('重新注入不叠监听 / 不叠手柄',
    /__wbsWindowAbort[\s\S]{0,260}?controller\.abort\(\)/.test(inject)
    && /querySelectorAll\('\.wbs-resize-handle'\)/.test(inject));
  check('不再用 dataset 做「已绑定」守卫（跨注入残留会静默失效）',
    !/panel\.dataset\.windowBound/.test(inject));
}

console.log('场景 3：边缘与角落拉伸');
{
  check('八个方向手柄齐全', /'e', 'w', 'n', 's', 'ne', 'nw', 'se', 'sw'/.test(inject));
  check('左侧拉伸同时移动原点', /direction\.indexOf\('w'\) >= 0[\s\S]{0,120}?left = state\.originLeft \+ dx/.test(inject));
  check('上侧拉伸同时移动原点', /direction\.indexOf\('n'\) >= 0[\s\S]{0,120}?top = state\.originTop \+ dy/.test(inject));
  check('拖到最小尺寸后锁定原点（不反向漂移）',
    /if \(width < PANEL_MIN_WIDTH\)[\s\S]{0,220}?left = state\.originLeft \+ \(state\.originWidth - PANEL_MIN_WIDTH\)/.test(inject));
  check('有最小宽高约束', /var PANEL_MIN_WIDTH = 520/.test(inject) && /var PANEL_MIN_HEIGHT = 420/.test(inject));
  check('手柄命中区够大（边缘 7px / 角落 16px）',
    /\.wbs-resize-e\{[^}]*width:7px/.test(inject) && /\.wbs-resize-se\{[^}]*width:16px/.test(inject));
  check('最大化时隐藏手柄', /\.wbs-panel\.wbs-maximized \.wbs-resize-handle\{display:none\}/.test(inject));
}

console.log('场景 4：最大化与还原');
{
  check('标题栏有最大化按钮', /data-act="maximize"/.test(inject));
  check('双击标题栏切换最大化', /head\.addEventListener\('dblclick'[\s\S]{0,240}?togglePanelMaximize\(\)/.test(inject));
  check('最大化前记录原尺寸', /panelGeometry\.restore = \{[\s\S]{0,160}?width: panelGeometry\.width/.test(inject));
  check('还原时恢复原尺寸（不会变成整屏）',
    /if \(!next && panelGeometry\.restore\)[\s\S]{0,240}?panelGeometry\.width = panelGeometry\.restore\.width/.test(inject));
  check('还原时恢复原位置', /panelGeometry\.left = panelGeometry\.restore\.left/.test(inject));
  // 最大化只铺满「窗口栏以下的工作区」：铺到 0 会把工作区外的宿主顶栏一起盖掉，
  // 用户既点不到窗口按钮，也看不到 WorkBuddy 任何界面（实测反馈）。
  check('最大化铺满工作区而不是整个视口（顶栏留出来）',
    /if \(panelGeometry\.maximized\) \{[\s\S]{0,520}?panelGeometry\.top = chromeBottom;/.test(inject)
    && /panelGeometry\.height = Math\.max\(PANEL_MIN_HEIGHT, vh - chromeBottom\)/.test(inject));
  check('窗口太矮时最大化仍留出最小高度',
    /Math\.min\(hostTopChromeBottom\(\), Math\.max\(0, vh - PANEL_MIN_HEIGHT\)\)/.test(inject));
  check('最大化时有一条分隔线（贴住顶栏不糊在一起）',
    /\.wbs-panel\.wbs-maximized\{border-radius:0;border:none;border-top:1px solid/.test(inject));
}

console.log('场景 5：尺寸记忆与越界保护');
{
  check('几何写入 localStorage', /PANEL_GEOMETRY_KEY = 'wbs\.panel\.geometry\.v2'/.test(inject) && /window\.localStorage\.setItem\(PANEL_GEOMETRY_KEY/.test(inject));
  check('旧版脏几何直接丢弃（v1 → v2）',
    /PANEL_GEOMETRY_KEY_LEGACY = 'wbs\.panel\.geometry\.v1'/.test(inject)
    && /removeItem\(PANEL_GEOMETRY_KEY_LEGACY\)/.test(inject));
  check('读盘先做 finite 校验（一个 NaN 就能让面板消失）',
    /function finiteOr[\s\S]{0,320}?Number\.isFinite/.test(inject)
    // null/'' 不能当 0：Number(null) === 0 会把面板钉到左上角
    && /if \(value === null \|\| value === undefined \|\| value === ''\) return fallback;/.test(inject));
  check('restore 一并持久化（重启后仍能还原）',
    /restore: restore \? \{/.test(inject) && /maximized: panelGeometry\.maximized/.test(inject));
  check('读取时用 restore 覆盖整屏尺寸',
    /if \(panelGeometry\.maximized && panelGeometry\.restore\) \{[\s\S]{0,240}?panelGeometry\.width = panelGeometry\.restore\.width/.test(inject));
  check('restore 也按当前视口夹紧（还原不会落到屏外）',
    /var restore = panelGeometry\.restore;[\s\S]{0,400}?restore\.width = Math\.max\(PANEL_MIN_WIDTH/.test(inject));
  check('窗口缩小时重新夹紧', /window\.addEventListener\('resize'[\s\S]{0,160}?applyPanelGeometry\(\)/.test(inject));
  check('打开面板时按当前视口夹紧一次', /if \(panelGeometry\) applyPanelGeometry\(\)/.test(inject));
  check('头部拖拽区必须露够宽度（只露 80px 时正好压在品牌按钮上，拖不动）',
    /PANEL_HEAD_GRAB_WIDTH = 200/.test(inject)
    && inject.includes('Math.max(-(width - PANEL_HEAD_GRAB_WIDTH), Math.min(panelGeometry.left, vw - PANEL_HEAD_GRAB_WIDTH))'));
  check('顶边不会把标题栏拖出屏幕',
    inject.includes('Math.min(panelGeometry.top, vh - PANEL_MIN_VISIBLE_HEIGHT)'));
  check('localStorage 异常不阻断（隐私模式）', /function savePanelGeometry\(\) \{[\s\S]{0,120}?try \{/.test(inject));
}

console.log('场景 5c：双屏切回单屏后必须重新安放（面板躲在角落、拖不动的根因）');
{
  // 实测：1707×912 的单屏窗口里 localStorage 存着 left=1585 / width=960，
  // 面板只剩右侧 122px 一条边；那条边恰好是品牌按钮（拖拽逻辑排除 button），
  // 于是「看不见内容、点哪都没反应、也拖不回来」，而且与悬浮球完全脱节。
  check('会判断记住的坐标是否还站得住', /function panelGeometryUsable/.test(inject));
  check('可用性同时看头部宽度与可见高度',
    /visible\.width >= Math\.min\(width, PANEL_HEAD_GRAB_WIDTH\)/.test(inject)
    && /visible\.height >= Math\.min\(height, PANEL_MIN_VISIBLE_HEIGHT\)/.test(inject));
  check('不可用时贴着悬浮球重新展开',
    /if \(!panelGeometryUsable\(panelGeometry\.left/.test(inject)
    && /panelHomeGeometry\(width, height, vw, vh, topLimit\)/.test(inject));
  check('面板右下角贴机器人右下角（文件头写的原始设计）',
    /function panelHomeGeometry[\s\S]{0,420}?vw - box\.right - width/.test(inject)
    && /vh - box\.bottom - height/.test(inject));
  check('机器人隐藏后仍能拿到坐标（优先读内联 right/bottom）',
    /function fabBoxInViewport[\s\S]{0,760}?parseFloat\(fab\.style\.right\)/.test(inject));
  check('贴回时整块留在可视区（不会又贴到屏外）',
    /var maxLeft = Math\.max\(0, vw - width - PANEL_EDGE_MARGIN\)/.test(inject)
    && /var maxTop = Math\.max\(topLimit, vh - height - PANEL_EDGE_MARGIN\)/.test(inject));
  check('没有机器人时退化为右下角留边', /var fallback = \{ right: PANEL_EDGE_MARGIN, bottom: PANEL_EDGE_MARGIN \}/.test(inject));
  check('先摆好位置再显示（不闪上一次的坐标）',
    /if \(open\) \{[\s\S]{0,520}?applyPanelGeometry\(\);[\s\S]{0,120}?panel\.classList\.toggle\('show', open\)/.test(inject));
  check('点击悬浮球打开时贴回悬浮球周边（不沿用远处的记忆坐标）',
    /options && options\.fromFab && typeof rehomePanelToFab === 'function'\) rehomePanelToFab\(\)/.test(inject)
    && /setOpen\(true, \{ fromFab: true \}\)/.test(inject)
    && /function rehomePanelToFab\(\)/.test(inject));
  check('注入时面板没打开就不定位（否则会把默认右下角当成用户坐标）',
    /if \(panel\.classList\.contains\('show'\)\) applyPanelGeometry\(\);/.test(inject));
}

console.log('场景 5b：顶边不压住宿主窗口栏');
{
  // 面板是半透明的：压住菜单 / 搜索 / 分享 / 最小化·最大化·关闭时，用户看着按钮还在，
  // 点击却被面板吃掉 —— 实测用户反馈「拖到顶部后 WorkBuddy 顶部就点不动了」。
  check('能测出宿主顶部窗口栏高度', /function hostTopChromeBottom/.test(inject)
    && /\.workbuddy-topbar/.test(inject) && /\.workbuddy-window-controls/.test(inject));
  check('顶边按窗口栏下沿夹紧', /var topLimit = Math\.min\(hostTopChromeBottom\(\)/.test(inject)
    && /panelGeometry\.top = Math\.max\(topLimit/.test(inject));
  check('还原位置同样受窗口栏约束', /restore\.top = Math\.max\(topLimit/.test(inject));
  check('宿主改版量不到时退化为 32px（宁可多留，不压死窗口按钮）',
    /HOST_TOP_CHROME_FALLBACK = 32/.test(inject) && /return bottom > 0 \? Math\.round\(bottom\) : HOST_TOP_CHROME_FALLBACK/.test(inject));
  check('面板撑满视口时不再强行留白（否则会顶出屏幕）',
    /Math\.min\(hostTopChromeBottom\(\), Math\.max\(0, vh - height - 8\)\)/.test(inject));
}

console.log('场景 5d：贴近宿主顶部时不被 Electron app-region:drag 拦截');
{
  // WorkBuddy 顶栏（.titlebar-row.workbuddy-topbar，y:30..94）与菜单栏（#workbuddy-menubar-container，y:0..30）
  // 均声明 app-region:drag；Electron 中上层浮层若未显式声明 no-drag，点击会被系统窗口拖拽区直接吞掉，
  // 表现为面板贴近顶部时右上角关闭/缩放按钮不可点击。
  const noDragMatch = inject.match(/'([^']*\{-webkit-app-region:no-drag;app-region:no-drag\})'/);
  const noDragRule = noDragMatch ? noDragMatch[1] : '';
  check('面板与右上角缩放/关闭按钮显式声明 app-region:no-drag',
    noDragRule.includes('.wbs-panel,')
    && noDragRule.includes('.wbs-panel .wbs-head,')
    && noDragRule.includes('.wbs-panel .wbs-btn-icon,')
    && noDragRule.includes('.wbs-panel .wbs-btn-close,')
    && noDragRule.includes('.wbs-panel .wbs-resize-handle,'));
  check('悬浮球、弹窗遮罩与气泡浮层一并声明 app-region:no-drag',
    noDragRule.includes('.wbs-fab,')
    && noDragRule.includes('.wbs-modal-mask,')
    && noDragRule.includes('.wbs-status-popover,')
    && /\.wbs-cg-mask\{[^']*-webkit-app-region:no-drag;app-region:no-drag;/.test(inject));
}

console.log('场景 6：子弹窗不再被压小');
{
  check('基础弹窗从 300px 提到 420px', /'\.wbs-modal\{width:420px/.test(inject) && !/'\.wbs-modal\{width:300px/.test(inject));
  check('基础宽度定义在具体弹窗之前（否则具体宽度被压回基础值）',
    inject.indexOf("'.wbs-modal{width:420px") < inject.indexOf("'.wbs-bk-dialog{width:min(820px"));
  check('会话弹窗 mask 挂到面板容器内',
    /class="wbs-modal-mask wbs-modal-mask-panel" id="wbs-bk-modal"/.test(inject)
    && /class="wbs-modal-mask wbs-modal-mask-panel" id="wbs-div-modal"/.test(inject));
  check('mask 显式 100% 宽高（纯 inset:0 在 flex 容器会塌成内容高度）',
    /'\.wbs-modal-mask\.wbs-modal-mask-panel\{[^']*width:100%;height:100%/.test(inject));
  check('弹窗高度用 vh 而非百分比（百分比在 flex 里解析不稳定）',
    /'\.wbs-modal\{[^']*max-height:calc\(100vh - 36px\)/.test(inject)
    && !/'\.wbs-modal\{[^']*max-height:calc\(100% - 36px\)/.test(inject));
  check('列表区特异性压过 .wbs-modal-body 的 280px 上限',
    /'\.wbs-modal \.wbs-bk-body\{[\s\S]{0,200}?max-height:none/.test(inject)
    && /'\.wbs-modal \.wbs-bk-body\{[\s\S]{0,200}?overscroll-behavior:contain/.test(inject));
  check('分叉弹窗列表区同样放开并隔离滚动链',
    /'\.wbs-modal\.wbs-div-dialog \.wbs-modal-body\{[\s\S]{0,200}?max-height:none/.test(inject)
    && /'\.wbs-modal\.wbs-div-dialog \.wbs-modal-body\{[\s\S]{0,200}?overscroll-behavior:contain/.test(inject));
  check('面板内通用弹窗上限改为相对面板 100%（不再用 100vh 撑出面板）',
    /'\.wbs-modal-mask\.wbs-modal-mask-panel \.wbs-modal\{max-width:100%;max-height:100%;overscroll-behavior:contain\}'/.test(inject));
  check('三大列表弹窗外层禁滚且高度相对面板 100%',
    /'\.wbs-bk-dialog\{width:min\(820px,100%\);height:min\(100%,820px\);max-height:100%;display:flex;flex-direction:column;overflow:hidden\}'/.test(inject)
    && /'\.wbs-div-dialog\{width:min\(760px,100%\);height:min\(100%,760px\);max-height:100%;display:flex;flex-direction:column;overflow:hidden\}'/.test(inject)
    && /'\.wbs-wiz-dialog\{width:min\(900px,100%\);height:min\(100%,860px\);max-height:100%;display:flex;flex-direction:column;overflow:hidden\}'/.test(inject));
  check('5 个会话二级弹窗提升挂载到 .wbs-panel 直接子元素下',
    /\['#wbs-div-modal', '#wbs-wiz-modal', '#wbs-bk-modal', '#wbs-sess-modal', '#wbs-shared-modal'\]\.forEach/.test(inject)
    && /modalPanel\.appendChild\(m\)/.test(inject));
  check('统一弹窗滚轮隔离阻止背景滚动冲突',
    /function bindModalScrollIsolation\(mask\)/.test(inject)
    && /event\.preventDefault\(\)/.test(inject));
  check('具体弹窗宽度改为跟随面板（不再用 vw 超出面板）',
    !/'\.wbs-bk-dialog\{width:min\(820px,94vw\)/.test(inject)
    && /'\.wbs-bk-dialog\{width:min\(820px,100%\)/.test(inject));
}

console.log('场景 7：面板拉高时内容区要跟着铺满');
{
  // 面板高度由窗口几何独占管理，body 只负责吃掉剩余空间。
  // 早期写死 height:calc(650px - 170px) + max-height:calc(min(78vh,660px)-118px)，
  // 面板一拉高/最大化，下面就会空出一大块（实测最大化后 body 只有 542px，下面 700px 全空白）。
  check('body 不再写死高度', !/\.wbs-body\{[^']*height:calc\(650px - 170px\)/.test(inject));
  check('body 不再按 660px 封顶', !/\.wbs-body\{[^']*max-height:calc\(min\(78vh,660px\)/.test(inject));
  check('body 用 flex 吃掉剩余高度', /\.wbs-body\{[^']*flex:1;min-height:0;max-height:none/.test(inject));
}

console.log('');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
