'use strict';
// 生成速率（TPS）采样块的行为测试。
// 把 inject.js 里的「生成速率」整块源码抠出来，在假 DOM + 可控时钟沙箱里跑，
// 验证：瞬时值走字符增量、均速走 outputTokens/executorStartedAt、完成后保留 5s 再隐藏、
// 字符系数由已完成消息自动校准、切轮次立刻收起、漏发 complete 时靠停滞 8s 兜底。
// 这些结论来自 5.13.1 实测：outputTokens 只在分段边界跳变，只有正文字数平滑增长。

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
  check('只读 usage.outputTokens 与 extra.executorStartedAt（不读正文内容本身）',
    /Number\(targetUsage\.outputTokens\)/.test(block) && /Number\(extra\.executorStartedAt\)/.test(block));
  check('采样间隔 1s 且走 setBuildInterval（随注入生命周期销毁）',
    /TOKEN_RATE_INTERVAL = 1000/.test(block) && /setBuildInterval\(pollTokenRate, TOKEN_RATE_INTERVAL\)/.test(block));
  check('徽标挂在 composer 工具栏、贴在官方上下文用量左边',
    /findComposerToolbar\(document\)/.test(block) && /cr-context-usage-tooltip-trigger/.test(block));
  check('校准系数只取已完成消息（流式中 tokens 还在涨，会算小）',
    /item\.complete === true && tokens > 0 && chars > 0/.test(block));
  check('CSS 规则存在且带 is-active 高亮', /'\.wbs-token-rate\{/.test(inject) && /'\.wbs-token-rate\.is-active\{/.test(inject));
}

// ---- 沙箱 ----
function createSandbox(initial) {
  const clock = { now: 1700000000000 };
  const toolbar = makeElement('div');
  const anchor = makeElement('span');
  anchor.className = 'cr-context-usage-tooltip-trigger';
  toolbar.appendChild(anchor);
  toolbar.querySelector = (selector) => (selector === '.cr-context-usage-tooltip-trigger' ? anchor : null);
  const document = {
    querySelector(selector) {
      if (selector === '.wbs-token-rate') return toolbar.children.find((c) => c.className === 'wbs-token-rate') || null;
      if (selector === '.cr-context-usage-tooltip-trigger') return anchor;
      if (selector === '.cr-enhance-button-tooltip') return null;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === '.wbs-token-rate') return toolbar.children.filter((c) => c.className === 'wbs-token-rate');
      return [];
    },
    createElement(tag) { return makeElement(tag); },
  };
  const state = { messages: initial.messages || [] };
  const controller = { messageStore: { getState: () => ({
    messages: state.messages,
    streamingRequestId: state.streamingRequestId || '',
  }) } };
  const sandbox = {
    Date: { now: () => clock.now },
    Object,
    Math,
    Number,
    String,
    Array,
    isFinite,
    document,
    alive: true,
    WBS_PROFILE_IS_AI: false,
    WBS_COMPAT: {
      findConversationControllers: () => [controller],
      getSelectedConversationId: () => 'conv-1',
      findComposerToolbar: () => ({ element: toolbar }),
    },
    usageController: () => controller,
    setBuildInterval: () => null,
  };
  vm.createContext(sandbox);
  vm.runInContext(block, sandbox);
  return { sandbox, clock, state, controller, toolbar, anchor, document };
}

function makeElement(tag) {
  const el = {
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
    classList: { toggle(name, on) { this._set = on; } },
    get firstChild() { return this.children[0] || null; },
    querySelector() { return null; },
  };
  return el;
}

function assistant(overrides) {
  return {
    id: 'm-' + (overrides.requestId || 'x'),
    messageType: 'assistant',
    requestId: overrides.requestId || 'req-1',
    content: [{ type: 'text', text: 'x'.repeat(overrides.chars || 0) }],
    complete: !!overrides.complete,
    isEnd: false,
    finishTime: overrides.finishTime,
    usage: { inputTokens: 100, outputTokens: overrides.tokens || 0 },
    extra: { executorStartedAt: overrides.startedAt || 0 },
  };
}

console.log('场景 1：流式中 —— 瞬时走字符增量、均速走 outputTokens');
{
  const startedAt = 1700000000000;
  const env = createSandbox({ messages: [assistant({ requestId: 'req-1', chars: 0, tokens: 0, startedAt, complete: false })], streamingRequestId: 'req-1' });
  const msg = env.state.messages[0];
  const tick = (chars) => {
    msg.content = [{ type: 'text', text: 'x'.repeat(chars) }];
    env.clock.now += 1000;
    env.sandbox.pollTokenRate();
  };
  tick(300);
  tick(600);
  tick(900);
  msg.usage.outputTokens = 200;
  tick(1200);
  const badge = env.document.querySelector('.wbs-token-rate');
  check('徽标已创建并插入上下文用量之前',
    !!badge && env.toolbar.children.indexOf(badge) === env.toolbar.children.indexOf(env.anchor) - 1);
  check('流式时可见且带 is-active', !!badge && badge.style.display === '' && badge.classList._set === true);
  // 最近 4s：从 tick1 到 tick4，Δchars=900/3s=300 字/s ÷ 3.3 ≈ 90.9 tok/s
  check('瞬时值按字符增量计算（300 字/s ÷ 3.3 ≈ 90.9）', /^9[0-9]\.\d tok\/s$/.test(badge.textContent), badge.textContent);
  check('tooltip 含瞬时与均速两项说明', /瞬时 /.test(badge.getAttribute('title')) && /本轮均速 /.test(badge.getAttribute('title')), badge.getAttribute('title'));
  check('均速 = outputTokens ÷ (now - executorStartedAt)', /本轮均速 5[0-9]\.\d tok\/s/.test(badge.getAttribute('title')), badge.getAttribute('title'));
  check('tooltip 带已输出 token 数', /已输出 200 tokens/.test(badge.getAttribute('title')));
}

console.log('场景 2：完成后显示最终均速 5s，随后隐藏');
{
  const startedAt = 1700000000000;
  const env = createSandbox({ messages: [assistant({ requestId: 'req-2', chars: 0, tokens: 0, startedAt, complete: false })], streamingRequestId: 'req-2' });
  const msg = env.state.messages[0];
  msg.content = [{ type: 'text', text: 'x'.repeat(500) }];
  env.clock.now += 1000;
  env.sandbox.pollTokenRate();

  // 结束：3300 字 / 1000 tokens / 10s → 100 tok/s
  msg.content = [{ type: 'text', text: 'x'.repeat(3300) }];
  msg.usage.outputTokens = 1000;
  msg.complete = true;
  msg.finishTime = startedAt + 10000;
  env.clock.now = startedAt + 11000;
  env.sandbox.pollTokenRate();
  const badge = env.document.querySelector('.wbs-token-rate');
  check('完成后显示「本轮 100 tok/s」', badge.textContent === '本轮 100 tok/s', badge.textContent);
  check('完成后取消高亮（is-active=false）', badge.classList._set === false);

  env.clock.now += 4900;
  env.sandbox.pollTokenRate();
  check('4.9s 时仍可见（保留窗口内）', badge.style.display === '');
  env.clock.now += 200;
  env.sandbox.pollTokenRate();
  check('超过 5s 自动隐藏', badge.style.display === 'none');
}

console.log('场景 3：字符系数由已完成消息自动校准');
{
  const env = createSandbox({
    messages: [
      assistant({ requestId: 'old', chars: 2000, tokens: 1000, startedAt: 1, complete: true, finishTime: 2 }),
      assistant({ requestId: 'req-3', chars: 0, tokens: 0, startedAt: 1700000000000, complete: false }),
    ],
    streamingRequestId: 'req-3',
  });
  env.clock.now = 1700000001000;
  env.sandbox.pollTokenRate();
  const badge = env.document.querySelector('.wbs-token-rate');
  // 校准后系数变成 2.0：再喂一段增量，瞬时值应按 2.0 换算而不是 3.3。
  const msg = env.state.messages[1];
  msg.content = [{ type: 'text', text: 'x'.repeat(100) }];
  env.clock.now += 1000;
  env.sandbox.pollTokenRate();
  msg.content = [{ type: 'text', text: 'x'.repeat(200) }];
  env.clock.now += 1000;
  env.sandbox.pollTokenRate();
  // 2s 内 Δchars=200 → 100 字/s ÷ 2.0 = 50 tok/s（若仍用默认 3.3 会显示 30.3）
  check('校准后瞬时值改用实测系数（100 字/s ÷ 2.0 = 50 tok/s）', badge.textContent === '50.0 tok/s', badge.textContent);
}

console.log('场景 4：切换轮次立刻收起，不拿旧值冒充新轮');
{
  const env = createSandbox({ messages: [assistant({ requestId: 'req-4a', chars: 0, tokens: 0, startedAt: 1700000000000, complete: false })], streamingRequestId: 'req-4a' });
  const msg = env.state.messages[0];
  msg.content = [{ type: 'text', text: 'x'.repeat(400) }];
  env.clock.now += 1000;
  env.sandbox.pollTokenRate();
  const badge = env.document.querySelector('.wbs-token-rate');
  check('先正常显示', badge.style.display === '');
  // 用户切到别的会话，最后一条是已完成消息
  env.state.messages = [assistant({ requestId: 'req-4b', chars: 100, tokens: 50, startedAt: 1700000000000, complete: true, finishTime: 1700000005000 })];
  env.state.streamingRequestId = '';
  env.clock.now += 1000;
  env.sandbox.pollTokenRate();
  check('切到未跟踪的轮次后立即隐藏', badge.style.display === 'none');
}

console.log('场景 5：宿主漏发 complete 时靠停滞 8s 兜底');
{
  const startedAt = 1700000000000;
  const env = createSandbox({ messages: [assistant({ requestId: 'req-5', chars: 0, tokens: 0, startedAt, complete: false })], streamingRequestId: 'req-5' });
  const msg = env.state.messages[0];
  msg.content = [{ type: 'text', text: 'x'.repeat(600) }];
  env.clock.now += 1000;
  env.sandbox.pollTokenRate();
  msg.usage.outputTokens = 300;
  const badge = env.document.querySelector('.wbs-token-rate');
  check('生成中可见', badge.style.display === '');
  // 字符不再增长，但 complete 一直是 false（停滞判定是严格大于 8s）
  env.clock.now += 8100;
  env.sandbox.pollTokenRate();
  check('停滞 8s 后转为「本轮」终值', /^本轮 /.test(badge.textContent), badge.textContent);
  env.clock.now += 6000;
  env.sandbox.pollTokenRate();
  check('再过 5s 隐藏（不会永久卡住）', badge.style.display === 'none');
}

console.log('场景 6：只读约束 —— 不返回正文内容');
{
  const env = createSandbox({ messages: [assistant({ requestId: 'req-6', chars: 1234, tokens: 300, startedAt: 1700000000000, complete: false })], streamingRequestId: 'req-6' });
  const sample = vm.runInContext('readTokenRate()', env.sandbox);
  check('采样结果不含 content 字段（只报长度）', sample && !('content' in sample));
  check('只包含计数与时间戳字段', Object.keys(sample).sort().join(',') === 'active,chars,finishedAt,ratio,requestId,startedAt,tokens', Object.keys(sample).join(','));
}

console.log('');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
