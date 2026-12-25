'use strict';
// 验证两件事：
//   1) 面板内的指针/滚轮/键盘事件不再冒泡到 WorkBuddy（宿主 document 级监听）
//   2) 悬浮球可任意放置，不吸回右边缘，位置按 right+bottom 持久化并兼容旧数据

const fs = require('node:fs');
const path = require('node:path');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

const inject = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'inject.js'), 'utf8');

console.log('场景 1：事件隔离（点击不再穿透到宿主）');
{
  check('有隔离函数并在初始化时调用', /function isolateHostEvents\(\)/.test(inject) && /isolateHostEvents\(\);/.test(inject));
  check('隔离指针事件（pointerdown/mousedown/mouseup/pointerup/click/dblclick/contextmenu）',
    /'pointerdown', 'mousedown', 'mouseup', 'pointerup', 'click', 'dblclick', 'contextmenu'/.test(inject));
  check('隔离滚轮与触摸滚动', /'wheel', 'touchmove'/.test(inject));
  check('隔离时只 stopPropagation，不 preventDefault',
    /function isolateHostEvents[\s\S]{0,1800}?event\.stopPropagation\(\)/.test(inject)
    && !/function isolateHostEvents[\s\S]{0,1800}?event\.preventDefault\(\)/.test(inject));
  check('Escape 不隔离（面板/弹窗仍能关闭）',
    /if \(event\.key === 'Escape'\) return;/.test(inject));
  // 关键回归：不能用 dataset 做「已安装」守卫。root 跨注入保留，监听器却在
  // cleanup 时被移除 —— 守卫残留会导致重新注入后隔离静默失效（实测过）。
  check('不用 dataset 守卫（避免重注入后失效）',
    !/root\.dataset\.hostIsolated/.test(inject));
  check('用 AbortController 精确解绑', /AbortController/.test(inject) && /registerDisposer\(function \(\) \{ controller\.abort\(\); \}\)/.test(inject));
  check('隔离作用域限于 root（面板外点击仍到宿主）', /root\.addEventListener\(type, function \(event\)/.test(inject));
  check('拖拽开始也隔离（避免宿主 dragstart）',
    /root\.addEventListener\('dragstart'/.test(inject));
}

console.log('场景 1b：拖拽时不会选中宿主文本');
{
  check('拖拽开始给 body 加类', /document\.body\.classList\.add\('wbs-window-dragging'\)/.test(inject));
  check('拖拽结束移除类', /document\.body\.classList\.remove\('wbs-window-dragging'\)/.test(inject));
  check('拉伸也加/移除（两处 set，收尾全部 remove）',
    (inject.match(/document\.body\.classList\.add\('wbs-window-dragging'\)/g) || []).length === 2
    && (inject.match(/document\.body\.classList\.remove\('wbs-window-dragging'\)/g) || []).length >= 2
    // 统一收尾也必须摘掉，否则手势异常结束时整个宿主页面都选不中文字
    && /function resetPanelGesture[\s\S]{0,400}?classList\.remove\('wbs-window-dragging'\)/.test(inject));
  check('有对应样式禁用整页选中', /body\.wbs-window-dragging,body\.wbs-window-dragging \*\{user-select:none!important/.test(inject));
  check('setPointerCapture 失败不阻断', /try \{ panel\.setPointerCapture\(event\.pointerId\); \} catch \(_\) \{\}/.test(inject));
}

console.log('场景 2：悬浮球不吸附边缘');
{
  check('释放时不再吸回右边缘',
    !/释放后水平吸附回右边/.test(inject)
    && /停在用户放下的位置，不再吸回右边缘/.test(inject));
  check('结束时不再强制使用锚点 right',
    !/applyFabPosition\(fab, fabAnchorOffsets\(\)\.right, bottom\)/.test(inject));
  check('结束时同时夹紧 right 与 bottom（兜底尺寸随 36×36 原生布局）',
    /var right = clampFabRight\(window\.innerWidth - rect\.right, rect\.width \|\| 36\)/.test(inject)
    && /var bottom = clampFabBottom\(window\.innerHeight - rect\.bottom, rect\.height \|\| 36\)/.test(inject));
  check('结束时写入双坐标', /writeFabPosition\(right, bottom\)/.test(inject));
  check('不再添加吸附动画类', !/fab\.classList\.add\('is-snapping'\)/.test(inject));
  check('拖拽态被清理（防止 pointer-events 残留）', /fab\.classList\.remove\('is-dragging', 'is-snapping'\)/.test(inject));
}

console.log('场景 3：位置持久化格式与迁移');
{
  check('存储键升级到 v4', /FAB_POSITION_KEY = 'wbs-fab-position-v4-' \+ PROFILE_ID/.test(inject));
  check('旧 v3 键保留为迁移来源', /FAB_LEGACY_BOTTOM_KEY = 'wbs-fab-bottom-v3-' \+ PROFILE_ID/.test(inject));
  check('读取返回 {right, bottom}', /function readFabPosition\(\)/.test(inject) && /return \{ right, bottom \};/.test(inject));
  check('v3 纯数值可迁移（right 由调用方补默认）', /return \{ right: null, bottom: legacy \};/.test(inject));
  check('写入为 JSON 双坐标', /JSON\.stringify\(\{\s*right: Math\.round\(right\), bottom: Math\.round\(bottom\),/.test(inject));
  check('迁移后清理旧键', /localStorage\.removeItem\(fabLegacyBottomKey\(\)\)/.test(inject));
  check('新任务页使用独立键位', /FAB_POSITION_KEY \+ '-new-task'/.test(inject));
  check('定位时用保存的双坐标', /var right = saved && saved\.right != null \? saved\.right : anchor\.right;/.test(inject));
  check('localStorage 异常不阻断', /catch \(_\) \{\}/.test(inject));
}

console.log('场景 4：边界与安全');
{
  check('位置仍被夹紧在可视区（不会拖出屏幕）',
    /function clampFabRight/.test(inject) && /function clampFabBottom/.test(inject));
  check('拖动阈值仍生效（点击不误判为拖拽）', /FAB_DRAG_THRESHOLD = 6/.test(inject));
  check('拖拽中不放行位置重算', /if \(fabDrag\) return;/.test(inject));
  check('点击抑制仍保留（拖完不误开面板）',
    /if \(fabDragSuppressClick \|\| fabDragMoved\)/.test(inject));
}

console.log('');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
