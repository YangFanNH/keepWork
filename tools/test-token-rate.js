'use strict';
// 生成速率（TPS）采样块的行为测试（2026-12-28 重构版）。
// 把 inject.js 里的「生成速率」整块源码抠出来，在假 DOM + 可控时钟 + 假 store 订阅沙箱里跑。
// 核心验收口径（来自用户反馈与 5.13.2 实测）：
//   1. 只在模型流式生成 token（agentPhase === 'model_streaming'）时显示速率；
//      刚进会话在跑工具、预填充 model_requesting、等工具执行、等权限、结束收尾一律隐藏。
//   2. 绝不回退「本轮均速」；刚进正在流式的会话也要先预热 ≥0.8s，且不把进入前的存量字符算进分子。
//   3. 速率计入思考(reasoning)、正文(text)、工具参数(tool.args)，但不计工具结果(tool.result)。
//   4. 停顿 >1s、切后台、切会话后恢复都要重新预热干净窗口；outputTokens 精确跳变用于在线校准尺度。

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

const inject = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'inject.js'), 'utf8');
const START = '// ===== 生成速率（TPS）=====';
const END = 'setBuildInterval(pollTokenRate, TOKEN_RATE_INTERVAL);';
const from = inject.indexOf(START);
const to = inject.indexOf(END, from);
if (from < 0 || to < 0) {
  console.error('没找到生成速率源码块（inject.js 结构已变）');
  process.exit(1);
}
const block = inject.slice(from, to + END.length);

console.log('场景 0：源码不变量');
{
  check('不出现旧的 tokenRateAverage / 渲染「本轮 xx」均速回退',
    !/tokenRateAverage/.test(block) && !/tokenRateRender\('本轮/.test(block));
  check('以 agentPhase === model_streaming 为流式判定主依据',
    /sample\.phase === 'model_streaming'/.test(block) && /agentPhase/.test(block));
  check('同时订阅 messageStore 与 sessionStore（阶段切换即时停止）',
    /messageStore\.subscribe/.test(block) && /sessionStore\.subscribe/.test(block));
  check('计入 tool.args 而不用 tool.result 文本算输出',
    /tool\.args/.test(block) && !/result\.text/.test(block));
  check('按块缓存已扫描长度（tokenRateTextStats）且非流式轮询间隔 500ms',
    /function tokenRateTextStats\(/.test(block) && /TOKEN_RATE_INTERVAL = 500/.test(block)
    && /setBuildInterval\(pollTokenRate, TOKEN_RATE_INTERVAL\)/.test(block));
  check('徽标挂在 composer 工具栏、贴在官方上下文用量左边',
    /findComposerToolbar\(document\)/.test(block) && /cr-context-usage-tooltip-trigger/.test(block));
  check('CSS 规则存在且带 is-active 高亮', /'\.wbs-token-rate\{/.test(inject) && /'\.wbs-token-rate\.is-active\{/.test(inject));
}

// ---- 沙箱 ----
function makeElement(tag) {
  return {
    tagName: String(tag).toUpperCase(), className: '', textContent: '', style: {}, attributes: {}, children: [], parentElement: null,
    setAttribute(key, value) { this.attributes[key] = String(value); },
    getAttribute(key) { return this.attributes[key] === undefined ? null : this.attributes[key]; },
    insertBefore(node, ref) {
      const at = this.children.indexOf(ref);
      if (at < 0) this.children.push(node); else this.children.splice(at, 0, node);
      node.parentElement = this;
      return node;
    },
    appendChild(node) { this.children.push(node); node.parentElement = this; return node; },
    classList: { toggle(name, on) { this._set = !!on; } },
    get firstChild() { return this.children[0] || null; },
    querySelector() { return null; },
  };
}

function makeStore(initial) {
  let state = initial;
  const listeners = new Set();
  return {
    getState: () => state,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    set(next) { state = next; listeners.forEach((fn) => fn(state)); },
    emit() { listeners.forEach((fn) => fn(state)); },
    listenerCount() { return listeners.size; },
  };
}

function createSandbox(opts = {}) {
  const clock = { now: 1700000000000 };
  const toolbar = makeElement('div');
  const anchor = makeElement('span');
  anchor.className = 'cr-context-usage-tooltip-trigger';
  toolbar.appendChild(anchor);
  toolbar.querySelector = (selector) => (selector === '.cr-context-usage-tooltip-trigger' ? anchor : null);
  const document = {
    hidden: false,
    querySelector(selector) {
      if (selector === '.wbs-token-rate') return toolbar.children.find((c) => c.className === 'wbs-token-rate') || null;
      if (selector === '.cr-context-usage-tooltip-trigger') return anchor;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === '.wbs-token-rate') return toolbar.children.filter((c) => c.className === 'wbs-token-rate');
      return [];
    },
    createElement(tag) { return makeElement(tag); },
  };
  const timers = [];
  let timerSeq = 1;
  const msgStore = makeStore({ messages: opts.messages || [], streamingRequestId: opts.streamingRequestId || '', streamingMessageId: opts.streamingMessageId || '', version: 1 });
  const sessStore = makeStore(Object.assign({ agentPhase: 'model_streaming', state: 'working', isBusy: true, isTurnActive: true, isPending: false, model: 'kimi-k3.2-flash' }, opts.session || {}));
  const controller = {
    conversationId: 'conv-1',
    messageStore: msgStore,
    sessionStore: sessStore,
  };
  const env = {
    clock, document, toolbar, anchor, msgStore, sessStore, controller,
    selected: 'conv-1',
    controllers: { 'conv-1': controller },
    timers,
  };
  const sandbox = {
    Date: { now: () => clock.now },
    Object, Math, Number, String, Array, Map, isFinite, JSON, RegExp,
    document,
    alive: true,
    WBS_PROFILE_IS_AI: false,
    WBS_COMPAT: {
      findConversationControllers: () => Object.values(env.controllers),
      getSelectedConversationId: () => env.selected,
      findComposerToolbar: () => ({ element: toolbar }),
    },
    usageController: (id) => env.controllers[id] || null,
    setBuildInterval: () => null,
    setBuildTimeout: (fn, delay) => {
      const id = timerSeq++;
      timers.push({ id, at: clock.now + Math.max(0, delay), fn });
      return id;
    },
    clearTimeout: (id) => {
      const i = timers.findIndex((t) => t.id === id);
      if (i >= 0) timers.splice(i, 1);
    },
    registerDisposer: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(block, sandbox);
  env.sandbox = sandbox;

  // 手动推进时钟：每个小步触发 store 订阅（模拟流式更新），并跑完到期定时器
  env.advance = (ms, stepMs, stepFn) => {
    const flushTimers = () => {
      for (let guard = 0; guard < 50; guard += 1) {
        const due = timers.filter((t) => t.at <= clock.now).sort((a, b) => a.at - b.at);
        if (!due.length) break;
        const t = due[0];
        const idx = timers.indexOf(t);
        if (idx >= 0) timers.splice(idx, 1);
        t.fn();
      }
    };
    if (ms <= 0) {
      if (stepFn) stepFn(0, clock.now);
      msgStore.emit();
      flushTimers();
      return;
    }
    const target = clock.now + ms;
    const step = stepMs || ms;
    while (clock.now < target - 1e-6) {
      const dt = Math.min(step, target - clock.now);
      clock.now += dt;
      if (stepFn) stepFn(dt / 1000, clock.now);
      msgStore.emit();
      flushTimers();
    }
  };
  env.badge = () => document.querySelector('.wbs-token-rate');
  env.visible = () => {
    const b = env.badge();
    return !!b && b.style.display !== 'none';
  };
  env.text = () => (env.badge() ? env.badge().textContent : '');
  sandbox.pollTokenRate(); // 对应启动后首次定时轮询（挂载订阅）
  return env;
}

function assistant(opts) {
  const content = [];
  if (opts.reasoning != null) content.push({ id: (opts.id || 'm1') + '-r', type: 'reasoning', text: opts.reasoning });
  if (opts.text != null) content.push({ id: (opts.id || 'm1') + '-x', type: 'text', text: opts.text });
  if (opts.tools) {
    opts.tools.forEach((t, i) => content.push({
      type: 'tool-call',
      tool: { id: 'tool-' + i, name: t.name || 'Bash', status: t.status || 'pending', createTime: t.createTime, args: t.args || {}, result: t.result },
    }));
  }
  return {
    id: opts.id || 'msg-1',
    messageType: 'assistant',
    requestId: opts.requestId || 'req-1',
    content,
    complete: !!opts.complete,
    isEnd: false,
    usage: { outputTokens: opts.tokens || 0 },
    extra: { processingStartedAt: opts.startedAt || 1700000000000, modelId: 'kimi-k3.2-flash' },
  };
}

console.log('场景 1：刚进会话在等工具 / 预填充 / 权限确认 / 已完成 → 一律不显示速率');
{
  for (const phase of ['tool_executing', 'tool_start', 'tool_end', 'model_requesting', 'model_done', 'idle', 'await_input']) {
    const msg = assistant({
      id: 'm-' + phase, requestId: 'req-p', complete: false, tokens: 4200, startedAt: Date.now() - 45000,
      text: '中文正文内容'.repeat(300),
      tools: [{ name: 'Bash', status: 'pending', createTime: 1700000005000, args: { command: 'npm test' } }],
    });
    const env = createSandbox({ messages: [msg], streamingRequestId: 'req-p', session: { agentPhase: phase, state: 'working', isBusy: true } });
    for (let i = 0; i < 10; i += 1) {
      env.advance(500);
      env.sandbox.pollTokenRate();
    }
    check(`agentPhase=${phase}（complete=false 且有存量 token）时徽标隐藏`, !env.visible(), env.text());
  }
  // 会话已空闲但残留 streamingRequestId / complete=false（宿主未发 complete 的僵尸态）
  const orphan = assistant({ id: 'm-orphan', requestId: 'req-z', complete: false, tokens: 3200, text: '旧正文'.repeat(500) });
  const envZ = createSandbox({ messages: [orphan], streamingRequestId: 'req-z', session: { agentPhase: '', state: 'idle', isBusy: false, isTurnActive: false, isRunActive: false } });
  for (let i = 0; i < 5; i += 1) { envZ.advance(500); envZ.sandbox.pollTokenRate(); }
  check('无 agentPhase 但会话 idle（complete=false 残留）也隐藏', !envZ.visible());

  // 已完成消息绝不凭空显示
  const doneMsg = assistant({ id: 'm-done', requestId: 'req-d', complete: true, tokens: 500, text: '已完成回复', tools: [] });
  const envD = createSandbox({ messages: [doneMsg], streamingRequestId: '', session: { agentPhase: 'idle', state: 'idle', isBusy: false } });
  envD.advance(1000);
  envD.sandbox.pollTokenRate();
  check('已完成旧会话不显示', !envD.visible());
}

console.log('场景 2：刚进入正在流式的会话 —— 预热 ≥0.8s 才出数，且不计入进入前的存量字符');
{
  // 进入前已经生成了 20,000 个 ASCII 字符（若误用存量/时间当分子会虚高数倍）
  const msg = assistant({ id: 'm-entry', requestId: 'req-e', complete: false, tokens: 5000, reasoning: 'a'.repeat(20000) });
  const env = createSandbox({ messages: [msg], streamingRequestId: 'req-e' });
  env.sandbox.pollTokenRate(); // t=0
  check('进入首帧不显示（预热中）', !env.visible());
  // 真实速率：每 100ms 增加 200 字 ASCII → 2000 字/s ÷ 4.0 = 500 tok/s？改成 ASCII 300 字/100ms? 取 320 字/100ms = 3200字/s ÷ 4 = 800 tok/s 太大；
  // 目标真实速度 = 200 tok/s → 800 ASCII 字/s → 每 100ms 增加 80 字
  env.advance(400, 100, () => { msg.content[0].text += 'a'.repeat(80); });
  check('0.4s 时仍在预热、未出数', !env.visible());
  env.advance(600, 100, () => { msg.content[0].text += 'a'.repeat(80); });
  check('1.0s 时已出数（预热完成）', env.visible(), env.text());
  const val = parseInt(env.text(), 10);
  check('速率约为真实生成速度 200 tok/s（不受进入前 2 万存量字影响）', Math.abs(val - 200) <= 12, env.text());
  check('tooltip 注明流式窗口与已输出 tokens，且不含本轮均速',
    /流式生成速率/.test(env.badge().getAttribute('title')) && !/本轮均速/.test(env.badge().getAttribute('title')));
}

console.log('场景 3：中文正文（CJK）与工具参数（args）计入速率，工具结果（result）不计入');
{
  // 纯中文正文按 CJK 系数 1.22 字/token 估算
  const msg2 = assistant({ id: 'm-cjk2', requestId: 'req-cjk2', complete: false, tokens: 0, text: '启' });
  const env2 = createSandbox({ messages: [msg2], streamingRequestId: 'req-cjk2' });
  // 目标 122 tok/s → 每秒 149 汉字（149/1.22≈122.1），每 100ms 14.9 字 → 用累计长度四舍五入
  for (let step = 1; step <= 15; step += 1) {
    msg2.content[0].text = '字'.repeat(Math.round(step * 14.9));
    env2.advance(100);
  }
  check('中文正文按 CJK 系数估算（≈122 tok/s）', env2.visible() && Math.abs(parseInt(env2.text(), 10) - 122) <= 5, env2.text());

  // 工具参数流式：tool.args 增长时，即使 agentPhase 回退为空也靠增长驱动
  const tMsg = assistant({
    id: 'm-toolargs', requestId: 'req-ta', complete: false, tokens: 0,
    tools: [{ name: 'Edit', status: 'pending', args: { file_path: 'a.js', new_string: '' } }],
  });
  const env3 = createSandbox({ messages: [tMsg], streamingRequestId: 'req-ta' });
  const argPool = '0123456789'.repeat(200);
  for (let step = 1; step <= 15; step += 1) {
    // JSON.stringify({file_path:'a.js', new_string:...}) 结构开销固定；每 100ms 追加 80 个 ASCII 字符 → 800 字/s ÷ 4 = 200 tok/s（含少量 envelope）
    tMsg.content[0].tool.args.new_string = argPool.slice(0, step * 80);
    env3.advance(100);
  }
  check('工具调用参数 args 流式增长计入速率（≈200 tok/s）', env3.visible() && Math.abs(parseInt(env3.text(), 10) - 200) <= 25, env3.text());

  // 工具结果增长不计入 estRaw
  const beforeEst = vm.runInContext('readTokenRate().estRaw', env3.sandbox);
  tMsg.content[0].tool.result = { type: 'text', text: '工具输出结果'.repeat(500) };
  const afterEst = vm.runInContext('readTokenRate().estRaw', env3.sandbox);
  check('tool.result 新增 3000 字结果时 estRaw 完全不变', Math.abs(afterEst - beforeEst) < 1e-6, String(afterEst - beforeEst));
}

console.log('场景 4：AI 开始等待工具执行 → 立即隐藏（不等 8s、不残留 5s 均速），恢复流式重新预热');
{
  const msg = assistant({
    id: 'm-toolwait', requestId: 'req-tw', complete: false, tokens: 100,
    reasoning: 'abc',
    tools: [{ name: 'Bash', status: 'pending', args: { command: 'sleep 30' } }],
  });
  const env = createSandbox({ messages: [msg], streamingRequestId: 'req-tw' });
  for (let step = 1; step <= 20; step += 1) {
    msg.content[0].text = 'a'.repeat(step * 80);
    env.advance(100);
  }
  check('流式阶段正常显示速率', env.visible(), env.text());

  // 模型输出完毕进入工具执行（先 model_done，随后 tool_executing；args 不再增长，token 未 complete）
  env.sessStore.set({ agentPhase: 'model_done', state: 'working', isBusy: true, isTurnActive: true });
  check('切到 model_done 立即（订阅驱动）隐藏', !env.visible());
  env.sessStore.set({ agentPhase: 'tool_executing', state: 'working', isBusy: true, isTurnActive: true });
  msg.content[1].tool.createTime = env.clock.now;
  msg.content[1].tool.status = 'running';
  for (let i = 0; i < 60; i += 1) { env.advance(500); env.sandbox.pollTokenRate(); }
  check('工具执行 30s 全程隐藏、无「本轮」残留', !env.visible() && !/本轮/.test(env.text()));

  // 工具结果返回（result 很长），紧接着下一轮预填充：仍然隐藏
  msg.content[1].tool.result = { type: 'text', text: 'x'.repeat(8000) };
  msg.content[1].tool.status = 'executed';
  env.sessStore.set({ agentPhase: 'model_requesting', state: 'working', isBusy: true });
  for (let i = 0; i < 6; i += 1) { env.advance(500); env.sandbox.pollTokenRate(); }
  check('工具完成后的下一轮预填充仍隐藏', !env.visible());

  // 下一轮 model_streaming 恢复：以 150 tok/s 增长（每秒 600 ASCII 字）
  env.sessStore.set({ agentPhase: 'model_streaming', state: 'working', isBusy: true });
  env.sandbox.pollTokenRate(); // 首帧
  check('恢复流式首帧不直接沿用旧速率（重新预热）', !env.visible());
  for (let step = 1; step <= 12; step += 1) {
    // 纯新 text 块增长，避开旧 reasoning
    if (!msg.content.find((b) => b.type === 'text')) msg.content.push({ id: 'new-text-1', type: 'text', text: '' });
    const tb = msg.content.find((b) => b.type === 'text');
    tb.text += 'b'.repeat(60);
    env.advance(100);
  }
  check('恢复流式预热后显示新速度（≈150 tok/s，不含上一轮存量）', env.visible() && Math.abs(parseInt(env.text(), 10) - 150) <= 10, env.text());
}

console.log('场景 5：流式中停顿 >1s 隐藏；后台切回不跨段求斜率；切会话立即清空');
{
  const msg = assistant({ id: 'm-stall', requestId: 'req-s', complete: false, tokens: 0, reasoning: '' });
  const env = createSandbox({ messages: [msg], streamingRequestId: 'req-s' });
  for (let step = 1; step <= 20; step += 1) {
    msg.content[0].text = 'a'.repeat(step * 80); // 200 tok/s
    env.advance(100);
  }
  check('正常流式显示', env.visible(), env.text());

  // 停滞 0.5s 仍在平滑窗口内保持显示；再停滞 1.2s（累计 1.7s > 1s 阈值）→ 隐藏
  for (let step = 1; step <= 5; step += 1) env.advance(100);
  check('字数短暂停滞 0.5s 仍保持显示（正常网络抖动不误隐藏）', env.visible());
  for (let step = 1; step <= 12; step += 1) env.advance(100);
  check('字数停滞超过 1s 后隐藏（即便 complete=false）', !env.visible());

  // 恢复增长：先 0.8s 预热隐藏，随后以 80 tok/s（320 字/s）显示，不受停滞前 200 tok/s 影响
  let total = msg.content[0].text.length;
  for (let step = 1; step <= 6; step += 1) {
    total += 32; msg.content[0].text = 'a'.repeat(total);
    env.advance(100);
  }
  check('停顿恢复后 0.6s 仍在重新预热', !env.visible());
  for (let step = 7; step <= 15; step += 1) {
    total += 32; msg.content[0].text = 'a'.repeat(total);
    env.advance(100);
  }
  check('停顿恢复后速率反映新速度（≈80 tok/s，不被停顿前 200 拉高）', env.visible() && Math.abs(parseInt(env.text(), 10) - 80) <= 12, env.text());

  // 切到后台：立即不清 DOM 也无所谓，回到前台必须重新预热
  env.document.hidden = true;
  env.advance(10000); // 后台 10s（假定字符也有增长，但隐藏期间未采样）
  total += 20000; msg.content[0].text = 'a'.repeat(total);
  env.document.hidden = false;
  env.sandbox.pollTokenRate();
  check('切后台再回前台首帧不冒速率', !env.visible());
  for (let step = 1; step <= 10; step += 1) { total += 80; msg.content[0].text = 'a'.repeat(total); env.advance(100); }
  check('回前台预热后恢复（≈200 tok/s）', env.visible() && Math.abs(parseInt(env.text(), 10) - 200) <= 12, env.text());

  // 切到另一个已完成的会话 → 立刻隐藏
  const doneOther = assistant({ id: 'm-other', requestId: 'req-other', complete: true, tokens: 999, text: 'hi' });
  env.controllers['conv-2'] = { conversationId: 'conv-2', messageStore: makeStore({ messages: [doneOther] }), sessionStore: makeStore({ agentPhase: '', state: 'idle', isBusy: false }) };
  env.selected = 'conv-2';
  env.sandbox.pollTokenRate();
  check('切到别的会话立即隐藏且退订旧 controller', !env.visible() && env.msgStore.listenerCount() === 0);
}

console.log('场景 6：精确 outputTokens 跳变在线校准尺度（scale）');
{
  // 模型 tokenizer 实际每 token 对应字符比默认系数多出 20%（即同样 estRaw 实际 token 是其 1.2 倍）
  const msg = assistant({ id: 'm-calib', requestId: 'req-cal', complete: false, tokens: 0, reasoning: '' });
  const env = createSandbox({ messages: [msg], streamingRequestId: 'req-cal' });
  // 第一段：每次 +80 ASCII（estRaw +20/s*? 80/4=20 tokens per 100ms → 200 tok/s 估算）
  let len = 0;
  let tok = 0;
  for (let step = 1; step <= 30; step += 1) {
    len += 80; msg.content[0].text = 'a'.repeat(len);
    if (step % 15 === 0) {
      // 子调用边界跳变：输出真实 tokens = estRaw 的 1.2 倍（第一次跳变用于对齐基线，第二次用于校准）
      tok = Math.round((len / 4) * 1.2);
      msg.usage.outputTokens = tok;
    }
    env.advance(100);
  }
  // 再跑一个完整子调用段让校准生效
  for (let step = 31; step <= 60; step += 1) {
    len += 80; msg.content[0].text = 'a'.repeat(len);
    if (step === 45) { tok = Math.round((len / 4) * 1.2); msg.usage.outputTokens = tok; }
    env.advance(100);
  }
  const scale = vm.runInContext("tokenRateState.scales['kimi-k3.2-flash'] || 1", env.sandbox);
  check('scale 向 1.2 方向在线收敛（>1.05）', scale > 1.05 && scale <= 1.2, String(scale));
  check('校准后徽标速率高于未校准裸字符估算', parseInt(env.text(), 10) > 200, env.text());
}

console.log('场景 6b：outputTokens 在 model_done（非流式）跳变时也必须触发跨子调用校准');
{
  // 真实时序特征：一个 assistant 消息内 content 不断追加块，outputTokens 在 model_done 一次性跳增 Δtok。
  // 每子调用产 400 ASCII（裸 est 100 tokens）+ 120 CJK（裸 est ≈98.4 tokens）→ 裸 estRaw ≈ 198.4，
  // 而真实 ΔoutputTokens 恒为 240 tokens → dTok/dEst ≈ 1.21，验证 scale 向其收敛。
  const msg = assistant({ id: 'm-dn', requestId: 'req-dn', complete: false, tokens: 0 });
  msg.content = [];
  const env = createSandbox({ messages: [msg], streamingRequestId: 'req-dn', session: { agentPhase: 'model_requesting', state: 'working', isBusy: true } });
  let cumTok = 0;
  for (let sub = 0; sub < 6; sub += 1) {
    msg.complete = false;
    env.sessStore.set({ agentPhase: 'model_streaming', state: 'working', isBusy: true });
    const rb = { id: 'rb-sub-' + sub, type: 'reasoning', text: '' };
    const tb = { id: 'tb-sub-' + sub, type: 'text', text: '' };
    msg.content.push(rb, tb);
    msg.usage.outputTokens = cumTok;
    for (let step = 1; step <= 10; step += 1) {
      rb.text += 'a'.repeat(40); tb.text += '字'.repeat(12);
      env.advance(100);
    }
    // 完成该子调用：model_done + outputTokens 跳变 + complete=true
    env.sessStore.set({ agentPhase: 'model_done', state: 'working', isBusy: true });
    cumTok += 240;
    msg.usage.outputTokens = cumTok;
    msg.complete = true;
    env.advance(50); // 触发 store 订阅
    env.sandbox.pollTokenRate();
    check(`子调用 ${sub + 1} 在 model_done 后徽标隐藏`, !env.visible());
    // 模拟工具执行 1s（期间无新块增长）
    env.sessStore.set({ agentPhase: 'tool_executing', state: 'working', isBusy: true });
    env.advance(1000);
  }
  const scale = vm.runInContext("tokenRateState.scales['kimi-k3.2-flash'] || 1", env.sandbox);
  check('跨 6 个子调用后 scale 向真实 dTok/dEst 收敛（接近 1.2）', scale > 1.08 && scale <= 1.25, String(scale));
}

console.log('场景 7：只读约束与块缓存性能');
{
  const blocks = [];
  for (let i = 0; i < 60; i += 1) {
    blocks.push({ id: 'rb' + i, type: 'reasoning', text: '思考内容'.repeat(200) });
    blocks.push({
      type: 'tool-call',
      tool: { id: 'tb' + i, name: 'Read', status: 'executed', args: { file_path: '/tmp/f' + i }, result: { type: 'text', text: 'r'.repeat(5000) } },
    });
  }
  const msg = assistant({ id: 'm-ro', requestId: 'req-ro', complete: false, tokens: 800 });
  msg.content = blocks;
  const env = createSandbox({ messages: [msg], streamingRequestId: 'req-ro' });
  const s1 = vm.runInContext('readTokenRate()', env.sandbox);
  check('采样结果不含正文 content/text 字段', s1 && !('content' in s1) && !('text' in s1) && !('reasoning' in s1));
  // 第二次采样：已 executed 的 60 个工具块不应再触发 JSON.stringify（通过把 args 换成不可序列化循环引用仍不报错来验证缓存命中）
  msg.content[1].tool.args.self = msg.content[1].tool.args; // 循环引用：若重新 JSON.stringify 会 throw（被捕获成 '{}'），而缓存命中则 estRaw 不变
  const s2 = vm.runInContext('readTokenRate()', env.sandbox);
  check('已完成工具块的 args 命中缓存（不重复序列化）', Math.abs(s2.estRaw - s1.estRaw) < 1e-6, (s2.estRaw - s1.estRaw) + '');
}

console.log('');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
