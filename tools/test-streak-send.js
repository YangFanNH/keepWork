'use strict';
// 验证「连续登录手动发送（免切号云端直发）」的纯逻辑与源码不变量：
//   1. 配置读写与归一化（仅保留消息内容与模型，平滑忽略旧版分组/绑定字段，默认官方免费模型）
//   2. 模型免费判定（优先官方 credits 倍率）、过滤本地 custom-local 模型与默认免费模型选择
//   3. renderer 只读模型读取函数（直调 SDK window.wb.models.list，零 DOM 点击）
//   4. 后端免切号云端直发与前端状态刷新源码不变量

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

console.log('场景 1：配置读写与归一化');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keepwork-streak-send-'));
  try {
    const initial = streakSend.readConfig(dir);
    check('默认模型是官方免费模型 hy4.1-flash', initial.model === 'hy4.1-flash', initial.model);
    check('默认内容为空', initial.message === '');
    const saved = streakSend.writeConfig(dir, {
      message: '今日运势',
      model: '',
      groupPath: 'E:\\Legacy\\ignored',
      bindings: { a: { conversationId: 'old' } },
    });
    check('空模型回退默认免费模型', saved.model === 'hy4.1-flash', saved.model);
    check('保存消息内容', saved.message === '今日运势');
    check('不再持久化冗余分组或会话绑定字段', !Object.prototype.hasOwnProperty.call(saved, 'groupPath') && !Object.prototype.hasOwnProperty.call(saved, 'bindings'));
    check('写入 updatedAt', saved.updatedAt > 0);
    const reread = streakSend.readConfig(dir);
    check('重新读取内容一致', reread.message === '今日运势' && reread.model === 'hy4.1-flash');
    const merged = streakSend.writeConfig(dir, { model: 'glm-5.3-flash' });
    check('只改模型时保留消息内容', merged.message === '今日运势' && merged.model === 'glm-5.3-flash');
    const customRejected = streakSend.normalizeConfig({ message: 'x'.repeat(5000), model: 'custom-local:foo:free' }, {});
    check('内容超长截断', customRejected.message.length === streakSend.MAX_MESSAGE_LENGTH);
    check('本地自定义模型回退官方默认免费模型', customRejected.model === 'hy4.1-flash', customRejected.model);
    const badModel = streakSend.normalizeConfig({ model: 'bad\nmodel' }, {});
    check('非法模型字符回退默认', badModel.model === 'hy4.1-flash');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log('场景 2：模型免费判定、云端过滤与默认选择');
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
  check('自动过滤 custom-local 并去重', models.length === 3 && !models.some((m) => m.id.startsWith('custom-local:')), String(models.length));
  check('官方 credits x0.00 标记为免费', models.find((m) => m.id === 'hy4.1-flash').free === true);
  check('官方 credits x0.11 标记为非免费', models.find((m) => m.id === 'deepseek-v4.1-flash').free === false);
  check('默认优先选中官方免费模型 hy4.1-flash', streakSend.pickDefaultModel(models) === 'hy4.1-flash', streakSend.pickDefaultModel(models));
  check('没有任何免费模型时回退内置免费模型',
    streakSend.pickDefaultModel([{ id: 'pro-model', name: 'Pro', credits: 'x1.00' }]) === 'hy4.1-flash');
  check('isFreeModel 识别中文免费', streakSend.isFreeModel({ id: 'x', name: '免费模型' }) === true);
}

console.log('场景 3：renderer 只读模型列表函数');
{
  const modelSrc = streakSend.readModelOptionsFromRenderer.toString();
  check('直接调用官方 SDK window.wb.models.list', modelSrc.includes('window.wb.models.list'));
  check('完全只读不点击 DOM 模型选择器', !modelSrc.includes('.click()') && !modelSrc.includes('cr-model-selector__trigger'));
  check('过滤本地自定义与多媒体模型', modelSrc.includes('custom-local:') && modelSrc.includes('text-to-image'));
  check('按 credits 字段识别免费模型', modelSrc.includes('item.credits') && modelSrc.includes('cost === 0'));
}

console.log('场景 4：后端免切号云端直发与通用安全不变量');
{
  const daemon = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'daemon.js'), 'utf8');
  const growthActive = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'growth-active.js'), 'utf8');
  const inject = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'inject.js'), 'utf8');
  const runStart = daemon.indexOf("if (req.method === 'POST' && p === '/api/growth/streak-send/run')");
  const runBlock = daemon.slice(runStart, runStart + 2400);
  check('streak-send/run 使用目标账号备份凭据直发，不走账号切换',
    runBlock.includes('startStreakSendCloudRun(uid, token, config)') &&
    !runBlock.includes('startAutomationRun') &&
    !runBlock.includes('switchAccountForProfile'));
  check('后台直发调用 activateGrowthAccount 并传自定义模型与内容',
    daemon.includes("purpose: 'streak-send'") && daemon.includes('prompt: config.message') && daemon.includes('model: config.model'));
  check('发完后轮询确认今日活跃并延后补刷连续登录天数缓存',
    daemon.includes('fetchGrowthTodayActive(token, { apiHost: PROFILE.apiHost })') &&
    daemon.includes('growthStreakCache.get(uid, { force: true })') &&
    daemon.includes('35000'));
  check('growth-active 允许 streak-send 最多 2000 字消息',
    growthActive.includes("options.purpose === 'streak-send'") && growthActive.includes('2000'));
  check('支持按 id 与列表查询 streak-send/status',
    daemon.includes("p === '/api/growth/streak-send/status'") && daemon.includes('streakSendRuns.get(id)'));
  check('/api/growth/streak 支持 force 强制刷新',
    daemon.includes('growthStreakCache.get(uid, { force: body && body.force === true })'));
  check('ws.onclose 清理所有悬挂的 cdp.pending', daemon.includes("item.reject(new Error('CDP 连接已断开'))"));
  check('assertSessionSyncIdle 具备超时保护防挂死', daemon.includes('确认会话状态超时，请稍后重试'));
  check('全量补齐无冲突无失败时解除非冲突切号屏障', daemon.includes('function clearResolvedAccountSyncFailures(targetUid)') && daemon.includes('clearResolvedAccountSyncFailures(target)'));
  check('前端配置弹窗只保留消息内容与模型（无分组/会话）',
    inject.includes('id="wbs-streak-send-message"') &&
    inject.includes('id="wbs-streak-send-model"') &&
    !inject.includes('id="wbs-streak-send-group"') &&
    !inject.includes('id="wbs-streak-send-conversation"'));
  check('前端轮询走 /api/growth/streak-send/status 并支持 35 秒延迟补刷天数',
    inject.includes("/api/growth/streak-send/status?id='") &&
    inject.includes('function syncActiveStreakSendRuns') &&
    inject.includes('35000'));
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
