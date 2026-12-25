'use strict';
// 验证会话面板重做后的可发现性与可操作性。
// 依据：8 个主流 harness 的会话 UI 调研（Claude Code / Cursor / Cline / VS Code
// Agents / OpenCode / ChatGPT / Gmail / Obsidian Sync），聚焦「不方便、不直观、不易操作」。

const fs = require('node:fs');
const path = require('node:path');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

const inject = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'inject.js'), 'utf8');

console.log('场景 1：搜索（找得到）');
{
  check('有搜索框且置于筛选器之上', /id="wbs-sess-search"/.test(inject));
  check('搜索框在 filters 之前', inject.indexOf('wbs-sess-searchbar') < inject.indexOf('class="wbs-sess-filters"'));
  check('搜标题与工作目录（不只标题）',
    /function filteredSessions\(\)[\s\S]{0,600}?session\.custom_title[\s\S]{0,300}?session\.cwd/.test(inject));
  check('输入即筛（不必回车）', /searchInput\.addEventListener\('input'/.test(inject));
  check('有清除按钮且仅在有内容时出现', /id="wbs-sess-search-clear"/.test(inject) && /searchClear\.hidden = !sessionsState\.keyword/.test(inject));
}

console.log('场景 2：账号可见性（每行都看得出属于谁）');
{
  check('有账号色点渲染函数', /function accountDotHtml\(uid\)/.test(inject));
  check('每行都渲染账号标记', /accountDotHtml\(owner\)/.test(inject));
  check('颜色按 uid 稳定散列（账号顺序变化不跳色）', /hash = \(hash \* 31 \+ key\.charCodeAt\(i\)\) >>> 0/.test(inject));
  check('色点带 title 显示账号昵称', /title="' \+ escAttr\(visual\.name\) \+ '"/.test(inject));
}

console.log('场景 3：三种分组方式（空间 / 时间 / 账号）');
{
  check('有分组切换控件', /id="wbs-sess-groupby-seg"/.test(inject));
  check('三个选项齐全', /data-groupby="space"/.test(inject) && /data-groupby="time"/.test(inject) && /data-groupby="account"/.test(inject));
  check('时间分组固定顺序（今天→昨天→近7天→近30天→更早）',
    /var TIME_BUCKET_ORDER = \['今天', '昨天', '近 7 天', '近 30 天', '更早'\]/.test(inject));
  check('按时间分组会排序而非按首次出现顺序', /wsOrder\.sort\(function \(a, b\) \{ return rank\(a\) - rank\(b\); \}\)/.test(inject));
  check('切换分组只重渲染不重拉数据', /sessionsState\.groupBy = b\.getAttribute\('data-groupby'\)/.test(inject));
  check('切换分组清空旧展开状态', /换分组方式后旧展开状态无意义[\s\S]{0,120}?sessionsState\.wsExpanded = \{\}/.test(inject));
  check('非空间分组不显示空间级自动同步开关',
    /groupBy !== 'space' \|\| group\.cwd === '\(未指定空间\)'/.test(inject));
}

console.log('场景 4：运行状态可见');
{
  check('有运行中状态标记', /wbs-sess-status is-busy/.test(inject));
  check('有出错状态标记', /wbs-sess-status is-error/.test(inject));
  check('运行中有脉动动画', /@keyframes wbs-sess-pulse/.test(inject));
  check('状态判定覆盖 working/running/planning',
    /status === 'working' \|\| status === 'running' \|\| status === 'planning'/.test(inject));
}

console.log('场景 5：冲突待办常驻视线内');
{
  check('有 sticky 冲突待办区', /id="wbs-sess-alert"/.test(inject) && /position:sticky/.test(inject));
  check('待办区与徽章同源更新', /divergedBadgeUpdate[\s\S]{0,900}?wbs-sess-alert/.test(inject));
  check('无冲突时隐藏', /alert\.hidden = total2 === 0/.test(inject));
  check('文案说明「切换账号前需要先处理」', /切换账号前需要先处理/.test(inject));
  check('待办区可直接进处理弹窗', /alertBtn\.addEventListener\('click', openDivergedModal\)/.test(inject));
}

console.log('场景 6：空状态写明下一步');
{
  check('搜索无结果时说明原因与范围', /没有匹配「[\s\S]{0,200}?当前筛选：/.test(inject));
  check('空状态提供一键清除按钮', /data-action="clear-filters"/.test(inject));
  check('重置函数清搜索与筛选', /function resetSessionFilters\(\)/.test(inject) && /sessionsState\.keyword = ''/.test(inject));
  check('重置后重新拉取列表', /resetSessionFilters[\s\S]{0,1400}?loadSessions\(\)/.test(inject));
  check('空状态按钮已绑定', /closest\('\[data-action="clear-filters"\]'\)/.test(inject));
}

console.log('场景 7：行渲染统一（避免多处重复实现漂移）');
{
  check('有统一 renderRow', /var renderRow = function \(s\)/.test(inject));
  check('任务分组与空间分组共用 renderRow',
    (inject.match(/html \+= renderRow\(s\);/g) || []).length === 2,
    String((inject.match(/html \+= renderRow\(s\);/g) || []).length));
  check('非空间分组时行内补充目录信息', /groupBy === 'space' \? '' : '<span class="wbs-sess-cwd"/.test(inject));
}

console.log('场景 8：布局不出现横向滚动与截断');
{
  check('筛选行允许换行（不再 nowrap + overflow-x）',
    /'\.wbs-sess-filters\{[^']*flex-wrap:wrap/.test(inject)
    && !/'\.wbs-sess-filters\{[^']*flex-wrap:nowrap/.test(inject));
  check('账号下拉有最小宽度（昵称不被截断）',
    /'\.wbs-sess-account-filter\{flex:1 1 190px;min-width:170px\}'/.test(inject));
}

console.log('场景 9：单条会话行内直接操作（导出 + 删除）');
{
  check('渲染函数包含内联自包含行内操作按钮',
    /function sessRowActionsHtml\(s\)/.test(inject)
    && /wbs-sess-row-export/.test(inject)
    && /wbs-sess-row-del/.test(inject));
  check('行内删除按钮走 openDeleteModal 且阻止冒泡不触发打开会话',
    /closest\('\.wbs-sess-row-del'\)[\s\S]{0,200}?e\.stopPropagation\(\);[\s\S]{0,160}?openDeleteModal\(\[delId\]\)/.test(inject));
  check('行内导出按钮走 openSessionExportModal 且阻止冒泡',
    /closest\('\.wbs-sess-row-export'\)[\s\S]{0,200}?e\.stopPropagation\(\);[\s\S]{0,160}?openSessionExportModal\(\[expId\]\)/.test(inject));
}

console.log('场景 10：共享会话开启后提示沉底弱化与汇总精简');
{
  check('已开启共享状态条使用 order:99 沉底弱化',
    /'\.wbs-sess-shared-bar\.is-shared\{order:99;/.test(inject));
  check('共享会话模式下汇总栏隐藏无意义的「自动同步 N」',
    /function updateSessionSummary\(countEl\)[\s\S]{0,300}?sharedOn \? '' : '<span class="wbs-sess-summary-tag wbs-sess-summary-auto">/.test(inject));
}

console.log('');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
