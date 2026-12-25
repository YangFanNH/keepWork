'use strict';
// 验证「连续登录手动发送」的纯逻辑与源码不变量：
//   1. 配置读写与归一化（默认官方免费模型、按账号绑定会话）
//   2. 模型免费判定（优先官方 credits 倍率）与默认模型选择（不误选第三方 custom-local）
//   3. 分组/会话归一化与归属匹配
//   4. 目标解析：绑定会话存在 / 按标题匹配 / 新建
//   5. 临时任务构造：复用会话带 open+rewind，新建会话带 cwd
//   6. renderer 辅助函数：打开等待 hydrate、撤销等待加载并检测回填、读取模型结合 SDK credits
//   7. 源码安全不变量：跨账号运行中会话/冲突闸门、CDP 断连清理、同步超时、补齐解除屏障、前端路径归一与重载恢复

const fs = require('fs');
const os = require('os');
const path = require('path');
const streakSend = require('../scripts/streak-send.js');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

const UID = 'aaaaaaaa-0000-4000-8000-000000000001';
const OTHER_UID = 'bbbbbbbb-0000-4000-8000-000000000002';

console.log('场景 1：配置读写与归一化');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keepwork-streak-send-'));
  try {
    const initial = streakSend.readConfig(dir);
    check('默认模型是官方免费模型 hy4.1-flash', initial.model === 'hy4.1-flash', initial.model);
    check('默认内容为空', initial.message === '');
    const saved = streakSend.writeConfig(dir, {
      groupPath: 'E:\\Workspace\\demo-group',
      groupName: '示例分组',
      message: '1+1=',
      model: '',
      bindings: { [UID]: { conversationId: 'conv-1', conversationTitle: '测试会话' } },
    });
    check('空模型回退默认免费模型', saved.model === 'hy4.1-flash', saved.model);
    check('保存分组路径', saved.groupPath === 'E:\\Workspace\\demo-group');
    check('保存按账号绑定会话', saved.bindings[UID].conversationId === 'conv-1');
    check('写入 updatedAt', saved.updatedAt > 0);
    const reread = streakSend.readConfig(dir);
    check('重新读取内容一致', reread.message === '1+1=' && reread.bindings[UID].conversationTitle === '测试会话');
    const merged = streakSend.writeConfig(dir, { message: '你好' });
    check('只改内容时保留分组与绑定', merged.groupPath === 'E:\\Workspace\\demo-group' && merged.bindings[UID].conversationId === 'conv-1');
    const invalid = streakSend.normalizeConfig({ message: 'x'.repeat(5000), model: 'bad\nmodel', bindings: { 'bad uid!': { conversationId: 'x' } } }, {});
    check('内容超长截断', invalid.message.length === streakSend.MAX_MESSAGE_LENGTH);
    check('非法模型回退默认', invalid.model === 'hy4.1-flash');
    check('非法 uid 绑定被丢弃', Object.keys(invalid.bindings).length === 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log('场景 2：模型免费判定与默认选择');
{
  check('解析 x0.00 为 0', streakSend.parseCreditsCost('x0.00') === 0);
  check('解析 x0.11 为 0.11', streakSend.parseCreditsCost('x0.11') === 0.11);
  check('带非零 credits 的 deepseek-v4.1-flash 不判定为免费',
    streakSend.isFreeModel({ id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', credits: 'x0.11' }) === false);
  check('带 x0.00 credits 的 hy4.1-flash 判定为免费',
    streakSend.isFreeModel({ id: 'hy4.1-flash', name: 'Hy4.1 flash', credits: 'x0.00' }) === true);
  const models = streakSend.normalizeModels([
    { id: 'custom-local:third-party:free', name: 'third-party:free', free: true },
    { id: 'pro-model', name: 'Pro', credits: 'x0.50' },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', credits: 'x0.11' },
    { id: 'hy4.1-flash', name: 'Hy4.1 flash', credits: 'x0.00' },
    { id: 'hy4.1-flash', name: '重复项', credits: 'x0.00' },
  ]);
  check('模型去重', models.length === 4, String(models.length));
  check('官方 credits x0.00 标记为免费', models.find((m) => m.id === 'hy4.1-flash').free === true);
  check('官方 credits x0.11 标记为非免费', models.find((m) => m.id === 'deepseek-v4.1-flash').free === false);
  check('默认优先选中官方免费模型而非 custom-local', streakSend.pickDefaultModel(models) === 'hy4.1-flash', streakSend.pickDefaultModel(models));
  check('没有官方免费模型时再选其他可用免费模型',
    streakSend.pickDefaultModel([{ id: 'pro', credits: 'x1.00' }, { id: 'custom-local:x:free', free: true }]) === 'custom-local:x:free');
  check('没有任何免费模型时回退内置免费模型',
    streakSend.pickDefaultModel([{ id: 'pro-model', name: 'Pro', credits: 'x1.00' }]) === 'hy4.1-flash');
  check('isFreeModel 识别中文免费', streakSend.isFreeModel({ id: 'x', name: '免费模型' }) === true);
}

console.log('场景 3：分组/会话归一化与归属匹配');
{
  const groups = streakSend.normalizeGroups([
    { id: 'g1', name: '示例分组', path: 'E:\\Workspace\\demo-group' },
    { id: 'g2', name: '', path: 'E:/Workspace/demo-other' },
    { id: 'g3', name: '', path: '' },
  ]);
  check('丢弃空分组', groups.length === 2, String(groups.length));
  check('空名称回退目录名', groups[1].name === 'demo-other', groups[1].name);
  const conversations = streakSend.normalizeConversations([
    { id: 'c1', title: '会话一', cwd: 'E:\\Workspace\\demo-group', spaceId: 'g1' },
    { id: 'c2', title: '会话二', cwd: 'E:/Workspace/demo-group/sub', spaceId: '' },
    { id: 'c3', title: '会话三', cwd: 'E:/Workspace/other', spaceId: 'g9' },
  ]);
  check('会话归一化', conversations.length === 3);
  check('spaceId 匹配分组', streakSend.conversationMatchesGroup(conversations[0], groups[0]) === true);
  check('子目录 cwd 匹配分组', streakSend.conversationMatchesGroup(conversations[1], groups[0]) === true);
  check('其他目录不匹配', streakSend.conversationMatchesGroup(conversations[2], groups[0]) === false);
  check('路径归一化统一斜杠与大小写',
    streakSend.normalizePathForMatch('E:\\Workspace\\Demo-Group\\') === streakSend.normalizePathForMatch('e:/workspace/demo-group'));
}

console.log('场景 4：目标解析');
{
  const conversations = [
    { id: 'c1', title: '签到会话', cwd: 'E:/Workspace/demo-group', spaceId: 'g1' },
    { id: 'c2', title: '其他会话', cwd: 'E:/Workspace/other', spaceId: 'g2' },
  ];
  const config = streakSend.normalizeConfig({
    groupPath: 'E:/Workspace/demo-group',
    message: '1+1=',
    bindings: { [UID]: { conversationId: 'c1', conversationTitle: '签到会话' } },
  }, {});
  const byId = streakSend.resolveTarget(UID, config, conversations);
  check('绑定会话存在时复用', byId.conversationId === 'c1' && byId.create === false);
  const byTitle = streakSend.resolveTarget(UID, streakSend.normalizeConfig({
    groupPath: 'E:/Workspace/demo-group',
    bindings: { [UID]: { conversationId: 'missing', conversationTitle: '签到会话' } },
  }, {}), conversations);
  check('绑定 id 失效时按标题匹配', byTitle.conversationId === 'c1' && byTitle.create === false);
  const created = streakSend.resolveTarget(OTHER_UID, config, conversations);
  check('其他账号没有绑定会话时新建', created.conversationId === '' && created.create === true);
  check('新建会话带上分组路径', created.cwd === 'E:/Workspace/demo-group');
  const bound = streakSend.bindConversation(config, OTHER_UID, 'c2', '其他会话');
  check('新会话写回账号绑定', bound.bindings[OTHER_UID].conversationId === 'c2');
  check('原账号绑定保留', bound.bindings[UID].conversationId === 'c1');
}

console.log('场景 5：临时任务构造');
{
  const config = streakSend.normalizeConfig({ groupPath: 'E:/Workspace/demo-group', message: '1+1=', model: 'hy4.1-flash' }, {});
  const reuse = streakSend.buildTask(UID, config, { conversationId: 'c1', conversationTitle: '签到会话', cwd: 'E:/Workspace/demo-group', create: false });
  const reuseLoop = reuse.steps[0];
  check('账号循环只针对目标账号并切换', reuseLoop.op === 'account.forEach' && reuseLoop.switch === true && reuseLoop.accounts[0] === UID);
  const sendStep = reuseLoop.steps.find((step) => step.op === 'session.send');
  check('复用会话带 open', sendStep && sendStep.open === true);
  check('复用会话带 rewind', sendStep && sendStep.rewind === true);
  check('复用会话带 conversationId', sendStep && sendStep.conversationId === 'c1');
  check('复用会话带模型与内容', sendStep && sendStep.model === 'hy4.1-flash' && sendStep.message === '1+1=');
  check('发送后等待回复', reuseLoop.steps.some((step) => step.op === 'session.wait'));
  const fresh = streakSend.buildTask(UID, config, { conversationId: '', conversationTitle: '', cwd: 'E:/Workspace/demo-group', create: true });
  const createStep = fresh.steps[0].steps.find((step) => step.op === 'session.create');
  check('新建会话带 cwd', createStep && createStep.cwd === 'E:/Workspace/demo-group');
  check('新建会话不带 rewind', createStep && createStep.rewind === undefined);
  check('新建会话带模型与内容', createStep && createStep.model === 'hy4.1-flash' && createStep.message === '1+1=');
  check('不设置自动触发或定时', fresh.trigger.type === 'manual' && fresh.schedule.type === 'manual');
}

console.log('场景 6：renderer 辅助函数');
{
  const openSrc = streakSend.openConversationInRenderer.toString();
  check('打开会话走官方路由', openSrc.includes("nav.goto('/conversation/'"));
  check('打开会话等待 controller 挂载与 hydrate 完成', openSrc.includes('findConversationControllers') && openSrc.includes('isHydrating'));
  const rewindSrc = streakSend.rewindConversationToFirst.toString();
  check('撤销会话前等待历史加载完成', rewindSrc.includes('isHydrating'));
  check('撤销会话找第一条 user 消息', rewindSrc.includes("(message.messageType || message.role) === 'user'"));
  check('撤销会话调用 controller.rewind', rewindSrc.includes('controller.rewind(firstUser.requestId)'));
  check('撤销会话检测是否回填输入框', rewindSrc.includes('composerFilledAfterRewind'));
  const modelSrc = streakSend.readModelOptionsFromRenderer.toString();
  check('读取模型列表结合 SDK models.list 获取 credits', modelSrc.includes('window.wb.models.list') && modelSrc.includes('credits'));
  check('读取模型列表对齐模型选择器并支持回退', modelSrc.includes('cr-model-selector__trigger') && modelSrc.includes('cr-model-selector__item'));
}

console.log('场景 7：后端与前端安全不变量');
{
  const daemon = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'daemon.js'), 'utf8');
  const inject = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'inject.js'), 'utf8');
  const runStart = daemon.indexOf("if (req.method === 'POST' && p === '/api/growth/streak-send/run')");
  const runBlock = daemon.slice(runStart, runStart + 3600);
  check('跨账号发送前检查运行中会话闸门', runBlock.includes('listRunningSessions(sourceUid)') && runBlock.includes("code: 'session-busy'"));
  check('跨账号发送前检查会话分叉冲突闸门', runBlock.includes('assertNoAccountSwitchConflict(sourceUid, uid)') && runBlock.includes("code: 'session-conflict'"));
  check('跨账号发送前检查切换锁与历史同步失败屏障', runBlock.includes('accountSwitchInProgress') && runBlock.includes('accountSyncFailures.get(sourceUid)'));
  check('ws.onclose 清理所有悬挂的 cdp.pending', daemon.includes("item.reject(new Error('CDP 连接已断开'))"));
  check('assertSessionSyncIdle 具备超时保护防挂死', daemon.includes('确认会话状态超时，请稍后重试'));
  check('全量补齐无冲突无失败时解除非冲突切号屏障', daemon.includes('function clearResolvedAccountSyncFailures(targetUid)') && daemon.includes('clearResolvedAccountSyncFailures(target)'));
  check('撤销后若回填草稿则清空再发送', daemon.includes('rewindResult.composerFilledAfterRewind === true') && daemon.includes('session:rewind:cleared-composer'));
  check('绑定校验统一路径斜杠与大小写', daemon.includes('const boundCwd = automationWorkspaceComparePath(surface.boundWorkspaceCwd)'));
  check('支持查询进行中与刚完成的 streak-send 状态', daemon.includes("p === '/api/growth/streak-send/status'"));
  check('/api/growth/streak 支持 force 强制刷新', daemon.includes('growthStreakCache.get(uid, { force: body && body.force === true })'));
  check('前端分组匹配使用路径归一化', inject.includes('function streakSendNormPath') && inject.includes('streakSendNormPath(g.path) === wantedPath'));
  check('前端跨账号重载后自动恢复追踪并强制刷新连续登录', inject.includes('function syncActiveStreakSendRuns') && inject.includes('function streakSendRefreshAccountGrowth'));
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
