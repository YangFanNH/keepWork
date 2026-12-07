'use strict';
// 分组跨账号三向合并回归（session-space-sync.js）
//
// 覆盖：并集补建、路径身份配对、同名字段三向、冲突取新、软删除传播、
// 墓碑 vs 复活按时间线、文件夹并集、创建后登记基线、状态文件读写。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  planSpaceMerge, registerCreatedSpace, createSpaceMergeStore, matchSpaces, normalizeSpace, spaceForCwd,
} = require('../scripts/session-space-sync.js');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

function space(id, overrides = {}) {
  return normalizeSpace(Object.assign({
    id, name: 'G-' + id, primary_folder_path: 'E:\\Repo\\' + id,
    create_folder_path: 'C:\\Users\\x\\WorkBuddy\\spaces\\' + id,
    pinned: 0, sort_order: 0, status: 'active', deleted_at: -1,
    created_at: 1, updated_at: 10, last_activity_at: 10,
  }, overrides), overrides.folders);
}

console.log('场景 1：并集补建 —— A 两组、B 只有一组');
{
  const a = [space('a1'), space('a2')];
  const b = [space('b1', { primary_folder_path: 'E:\\Repo\\a1' })];
  const plan = planSpaceMerge({ aSpaces: a, bSpaces: b });
  check('先按路径配对，不误判成两个分组', plan.mapAtoB.a1 === 'b1' && plan.mapBtoA.b1 === 'a1');
  const created = plan.creates.filter(item => item.side === 'b');
  check('A 独有的 a2 补建到 B', created.length === 1 && created[0].sourceId === 'a2');
  check('不会因为 B 缺少 a2 就删除 A 的分组', !plan.creates.some(item => item.side === 'a' && item.sourceId === 'a1'));
}

console.log('场景 2：B 独有分组也要补到 A（双向并集）');
{
  const a = [space('a1')];
  const b = [space('b1'), space('b2', { primary_folder_path: 'E:\\Repo\\only-b' })];
  const plan = planSpaceMerge({ aSpaces: a, bSpaces: b });
  const toA = plan.creates.filter(item => item.side === 'a').map(item => item.sourceId);
  check('B 独有的 b2 补建到 A', toA.includes('b2'), JSON.stringify(toA));
}

console.log('场景 3：同名不同目录 —— 不配对，各自保留');
{
  const a = [space('a1', { name: '剪辑', primary_folder_path: 'E:\\Repo\\剪辑A' })];
  const b = [space('b1', { name: '剪辑', primary_folder_path: 'E:\\Repo\\剪辑B' })];
  const matched = matchSpaces(a, b);
  check('路径不同则不算同一分组', matched.pairs.length === 0);
  const plan = planSpaceMerge({ aSpaces: a, bSpaces: b });
  check('两边各补建一组', plan.creates.length === 2);
}

console.log('场景 4：三向合并 —— 只有一侧改名 → 采纳改名');
{
  const a = space('a1', { name: '新名字', updated_at: 100, primary_folder_path: 'E:////Repo////same' });
  const b = space('b1', { name: '旧名字', updated_at: 10, primary_folder_path: 'E:////Repo////same' });
  const plan = planSpaceMerge({ aSpaces: [a], bSpaces: [b] });
  const writeB = plan.pairWrites.find(item => item.side === 'b');
  check('B 被写成新名字', writeB && writeB.values.name === '新名字', JSON.stringify(plan.pairWrites));
  check('A 无需写回', !plan.pairWrites.some(item => item.side === 'a'));
}

console.log('场景 5：两侧改成不同值 → 取较新一侧并登记冲突');
{
  const base = { version: 1, entries: { 'a1|b1': {
    aId: 'a1', bId: 'b1', key: 'e:/repo/a1', name: '旧', pinned: 0,
    sortOrder: 0, primaryFolderPath: 'E:\\Repo\\a1', alive: true, deletedAt: -1, folders: [],
  } } };
  const a = space('a1', { name: 'A 新', updated_at: 200, primary_folder_path: 'E:////Repo////same' });
  const b = space('b1', { name: 'B 新', updated_at: 100, primary_folder_path: 'E:////Repo////same' });
  const plan = planSpaceMerge({ aSpaces: [a], bSpaces: [b], baseline: base });
  check('取较新的 A', plan.pairWrites.some(item => item.side === 'b' && item.values.name === 'A 新'));
  check('冲突被登记而不是静默覆盖', plan.conflicts.some(item => item.field === 'name' && item.winner === 'a'));
}

console.log('场景 6：删除按时间线传播');
{
  const base = { version: 1, entries: { 'a1|b1': {
    aId: 'a1', bId: 'b1', key: 'e:/repo/a1', name: 'G-a1', pinned: 0, sortOrder: 0,
    primaryFolderPath: 'E:\\Repo\\a1', alive: true, deletedAt: -1, folders: [],
  } } };
  const a = space('a1', { deleted_at: 500, updated_at: 500, primary_folder_path: 'E:////Repo////same' });
  const b = space('b1', { primary_folder_path: 'E:////Repo////same' });
  const plan = planSpaceMerge({ aSpaces: [a], bSpaces: [b], baseline: base });
  const writeB = plan.pairWrites.find(item => item.side === 'b');
  check('墓碑更晚 → B 同步软删除', writeB && writeB.values.alive === false && writeB.values.deletedAt === 500,
    JSON.stringify(plan.pairWrites));
}

console.log('场景 7a：一侧显式复活（删除后被改回存活）→ 按字段三向复活');
{
  const base = { version: 1, entries: { 'a1|b1': {
    aId: 'a1', bId: 'b1', key: 'e:/repo/a1', name: 'G', pinned: 0, sortOrder: 0,
    primaryFolderPath: 'E:\\Repo\\a1', alive: false, deletedAt: 500, folders: [],
  } } };
  const a = space('a1', { deleted_at: 500, updated_at: 500, primary_folder_path: 'E:\\Repo\\same' });
  const b = space('b1', { name: 'B 复活并改名', updated_at: 900, primary_folder_path: 'E:\\Repo\\same' });
  const plan = planSpaceMerge({ aSpaces: [a], bSpaces: [b], baseline: base });
  const writeA = plan.pairWrites.find(item => item.side === 'a');
  check('A 被复活', writeA && writeA.values.alive === true, JSON.stringify(plan.pairWrites));
}

console.log('场景 7b：源删除、对方之后只是改名 → 删除生效，改名不构成复活');
{
  const base = { version: 1, entries: { 'a1|b1': {
    aId: 'a1', bId: 'b1', key: 'e:/repo/a1', name: 'G', pinned: 0, sortOrder: 0,
    primaryFolderPath: 'E:\\Repo\\a1', alive: true, deletedAt: -1, folders: [],
  } } };
  const a = space('a1', { deleted_at: 500, updated_at: 500, primary_folder_path: 'E:\\Repo\\same' });
  const b = space('b1', { name: 'B 只是改名', updated_at: 900, primary_folder_path: 'E:\\Repo\\same' });
  const plan = planSpaceMerge({ aSpaces: [a], bSpaces: [b], baseline: base });
  const writeB = plan.pairWrites.find(item => item.side === 'b');
  check('B 同步删除（改名不算复活）', writeB && writeB.values.alive === false, JSON.stringify(plan.pairWrites));
}

console.log('场景 8：文件夹只增不丢（并集）');
{
  const a = space('a1', { folders: [{ path: 'E:\\Repo\\a1', sort_order: 0 }, { path: 'E:\\Repo\\a1\\sub', sort_order: 1 }] });
  const b = space('b1', { folders: [{ path: 'E:\\Repo\\a1', sort_order: 0 }, { path: 'E:\\Repo\\a1\\other', sort_order: 2 }] });
  const plan = planSpaceMerge({ aSpaces: [a], bSpaces: [b] });
  const merged = (plan.pairWrites.find(item => item.side === 'b') || {}).values;
  const paths = merged ? merged.folders.map(item => item.path) : [];
  check('两侧独有文件夹都保留', paths.includes('e:/repo/a1/sub') && paths.includes('e:/repo/a1/other'), JSON.stringify(paths));
}

console.log('场景 9：补建后登记基线 —— 下次合并不再误判为首次');
{
  const a = [space('a1', { primary_folder_path: 'E:////Repo////a1' })];
  const b = [];
  const plan = planSpaceMerge({ aSpaces: a, bSpaces: b });
  const created = plan.creates[0];
  check('生成补建计划', created && created.side === 'b');
  registerCreatedSpace(plan.baseline, { sourceId: 'a1', createdId: 'new-b', side: 'b', values: created.values });
  check('基线写入新 id 对', !!plan.baseline.entries['a1|new-b']);
  const second = planSpaceMerge({ aSpaces: [space('a1', { primary_folder_path: 'E:////Repo////a1' })], bSpaces: [space('new-b', { primary_folder_path: 'E:////Repo////a1' })], baseline: plan.baseline });
  check('第二次合并不再重复补建', second.creates.length === 0);
  check('第二次合并不误报改名冲突', second.conflicts.length === 0, JSON.stringify(second.conflicts));
}

console.log('场景 10：状态文件按无序账号对持久化');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-space-store-'));
  const file = path.join(dir, 'state.json');
  const store = createSpaceMergeStore(file);
  const plan = planSpaceMerge({ aSpaces: [space('a1', { primary_folder_path: 'E:////Repo////same' })], bSpaces: [space('b1', { primary_folder_path: 'E:////Repo////same' })] });
  store.put('uid-b', 'uid-a', plan.baseline, plan.conflicts);
  const reopened = createSpaceMergeStore(file);
  check('正向可取回基线', Object.keys(reopened.get('uid-a', 'uid-b').entries).length === 1);
  check('反向也能取回', Object.keys(reopened.get('uid-b', 'uid-a').entries).length === 1);
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('场景 11：顺序按「最后改动方」统一重编号，两侧序号一致');
{
  const a = [
    space('a1', { name: '甲', primary_folder_path: 'E:\\Repo\\p1', sort_order: 0, updated_at: 100 }),
    space('a2', { name: '乙', primary_folder_path: 'E:\\Repo\\p2', sort_order: 1, updated_at: 100 }),
  ];
  const b = [
    space('b1', { name: '甲', primary_folder_path: 'E:\\Repo\\p1', sort_order: 1, updated_at: 900 }),
    space('b2', { name: '乙', primary_folder_path: 'E:\\Repo\\p2', sort_order: 0, updated_at: 900 }),
  ];
  const plan = planSpaceMerge({ aSpaces: a, bSpaces: b });
  const orderA = {};
  const orderB = {};
  for (const write of plan.pairWrites) {
    if (write.side === 'a') orderA[write.values.name] = write.values.sortOrder;
    else orderB[write.values.name] = write.values.sortOrder;
  }
  // B 最后改动过顺序（updated_at 更大），因此以 B 的顺序为准：乙=0、甲=1
  check('A 侧被改成 B 的顺序', orderA['乙'] === 0 && orderA['甲'] === 1, JSON.stringify(orderA));
  check('两侧得到同一套序号', JSON.stringify(orderA) === JSON.stringify(orderB) || !Object.keys(orderB).length,
    JSON.stringify({ orderA, orderB }));
}

console.log('场景 12：未归组会话按 cwd 最长前缀就近归组（与客户端同判据）');
{
  const spaces = [
    space('root', { name: 'AI', primary_folder_path: 'E:////Repo' }),
    space('sub', { name: '量化', primary_folder_path: 'E:////Repo////量化' }),
    space('dead', { name: '旧', primary_folder_path: 'E:////Repo////量化////old', deleted_at: 100 }),
  ];
  check('命中更长的子目录', spaceForCwd(spaces, 'E:////Repo////量化////src')?.id === 'sub');
  check('命中父目录', spaceForCwd(spaces, 'E:////Repo////other')?.id === 'root');
  check('不相关 cwd 不归组', spaceForCwd(spaces, 'D:////Elsewhere') === null);
  check('已删分组不参与归组', spaceForCwd(spaces, 'E:////Repo////量化////old////x')?.id !== 'dead');
}

console.log('场景 13：面板分组键归一化（正/反斜杠不得拆成两个空间）');
{
  // 实测：库里 8 个目录同时存在正斜杠与反斜杠两种写法，按原始 cwd 分组会把
  // 同一个空间拆成两个「空间」，两侧看起来就不一致（A 41+10 vs B 40+11）。
  const inject = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'inject.js'), 'utf8');
  check('分组键走统一归一化函数', /function normalizeWsKey\(cwd\)/.test(inject) && /function sessionWsKey\(s\)/.test(inject));
  check('渲染用 sessionWsKey 而不是原始 cwd', /var groupKey = sessionWsKey\(s\);/.test(inject));
  check('归一化复用 canonicalWorkspaceUI 并转小写',
    /function normalizeWsKey\(cwd\) \{\s*return canonicalWorkspaceUI\(cwd\)\.toLowerCase\(\);/.test(inject));
  check('勾选与展开用同一分组键',
    (inject.match(/return sessionWsKey\(s\) === w2?;/g) || []).length === 2,
    String((inject.match(/return sessionWsKey\(s\) === w2?;/g) || []).length));
  check('自动同步开关与分组同口径（不出现第二套判据）',
    !/canonicalWorkspaceUI\(s\.cwd\) === canonicalWorkspaceUI\(key\)/.test(inject)
    && /normalizeWsKey\(s\.cwd\) === normalizeWsKey\(key\)/.test(inject));
  // 后端 canonicalPath 已含小写归一化，前端不得比它更宽松。
  check('后端分组身份仍按 canonicalPath 归一化',
    /function canonicalPath\(value\) \{[\s\S]{0,160}?\.toLowerCase\(\)/.test(
      fs.readFileSync(path.join(__dirname, '..', 'scripts', 'session-space-sync.js'), 'utf8')));
}

console.log('');
console.log(`结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
