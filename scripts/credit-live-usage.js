'use strict';

// 官方计费是「先跑后结算」：请求结束后要过几分钟才在用量接口里出现，数值还可能被上调。
// 但客户端在运行中就会实时显示本轮「已消耗」，结束时报出「共消耗」，这两个值来自
// 同一套计费，足够用来把「今日已使用」提前显示出来。
//
// 这里维护每个账号「已经发生、但还没进官方账本」的临时额度：
//   - running：运行中的估值，持续刷新；**不参与结算**
//   - done：本轮结束时的最终值，等官方账本出现对应记录后清除
// 同一账号可能连续跑多轮，而每轮进账时间不同，所以按 startedAt 分开记录、分别结算。
//
// 两个必须守住的约束：
//   1. **只有真实对话记录能结算**。标题/摘要生成（conversation_topic，credit=0）的
//      request_time 与本轮相同，用它结算会让数字「涨上去又掉下来」（2026-12-05 实测）。
//   2. 结算过的轮次记住 startedAt，后续迟到/重试的 running 上报不得把它重新加回来，
//      否则会出现「加回来 → 下次同步又清掉」的锯齿。
//
// 2026-12-12 更正：**running 也要结算**。官方账本不是「跑完才落一条」，而是本轮一开始
// 就落一条、随后把金额往上调（实测 09:29 的轮次在跑，账本 3.61 → 5.00 → 6.20，
// 同时 footer 也报 3.26 → 6.33）。这一轮已经由官方记账，再叠加实时估值就是同一笔钱
// 记两次：面板 49.42 而账本只有 46.15，多出来的 3.27 正是本轮估值。
// 早期版本规定「running 绝不结算」，那是为了躲 conversation_topic 误伤；那条误伤已经
// 由约束 1 堵住，用 done 兜底反而放过了真正的重复计数。

const DEFAULT_TTL_MS = 20 * 60 * 1000;
const MAX_CREDIT = 1e7;
const MINUTE_MS = 60 * 1000;

function round2(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.round(number * 100) / 100;
}

// 官方 request_time 精确到分钟（18:30:45 的请求会记成 18:30:00）。按「分钟桶」比较，
// 不能用固定容差：容差等于 60s 时，T 时刻的记录会把 T+60s 才开始的下一轮也误判为已进账。
function minuteBucket(timestamp) {
  const value = Number(timestamp);
  return Number.isFinite(value) ? Math.floor(value / MINUTE_MS) * MINUTE_MS : NaN;
}

// 只认真正的对话请求。标题/摘要生成记为 conversation_topic、credit=0，它的 request_time
// 与本轮相同，用它结算会让本轮临时额度提前消失。
function isConversationRecord(record) {
  const purpose = String(record && record.agentPurpose || '');
  if (purpose === 'conversation') return true;
  if (purpose) return false;
  return Number(record && record.credit) > 0;
}

// 免费模型（hy4-flash-free / wb-lite 等）在官方账本里以 conversation + credit=0 出现，
// 但 WorkBuddy 的对话 footer 仍会显示一个「等价消耗」数字，inject 会把它当实时额度上报。
// 若 done 因页面重载 / 观察窗口丢失而没到达，这一轮会一直停在 running 直到 TTL，
// 表现为「用了免费模型，今日已使用却多了 8.66」（2026-12-12 实测）。
// 0 积分的真实对话记录是「本轮确实没扣费」的权威证据，可用来兜底结算 running 轮次；
// conversation_topic（标题生成）不算，它不是对话。
function isFreeConversationRecord(record) {
  return String(record && record.agentPurpose || '') === 'conversation'
    && Number(record && record.credit) === 0;
}

function createLiveCreditUsage(options = {}) {
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : DEFAULT_TTL_MS;
  const nowOf = typeof options.now === 'function' ? options.now : () => Date.now();
  // uid -> Map(startedAt -> entry)
  const accounts = new Map();
  // `${uid}|${startedAt}` -> 结算时间，防止同一轮被重新加回
  const settled = new Map();

  function prune(now = nowOf()) {
    for (const [uid, runs] of accounts) {
      for (const [startedAt, entry] of runs) {
        if (now - entry.updatedAt > ttlMs) runs.delete(startedAt);
      }
      if (!runs.size) accounts.delete(uid);
    }
    for (const [key, at] of settled) {
      if (now - at > ttlMs) settled.delete(key);
    }
  }

  function set(uid, input = {}) {
    const key = String(uid || '').trim();
    if (!key) return null;
    const now = nowOf();
    prune(now);
    const credit = Number(input.credit);
    if (!Number.isFinite(credit) || credit < 0 || credit > MAX_CREDIT) return null;
    const phase = input.phase === 'done' ? 'done' : 'running';
    const rawStartedAt = Number(input.startedAt);
    const startedAt = Number.isFinite(rawStartedAt) && rawStartedAt > 0 ? rawStartedAt : now;
    // 已结算的轮次不再接受任何上报（迟到的 running / 重试的 done）。
    if (settled.has(key + '|' + startedAt)) return null;
    const runs = accounts.get(key) || new Map();
    const previous = runs.get(startedAt);
    // 运行中的估值按块刷新，偶尔会小幅回退；同一轮取最大值避免数字抖动。
    const value = phase === 'running' && previous && previous.credit > credit ? previous.credit : credit;
    const entry = {
      credit: round2(value),
      phase,
      startedAt,
      updatedAt: now,
      sessionId: String(input.sessionId || (previous && previous.sessionId) || '').slice(0, 200),
    };
    runs.set(startedAt, entry);
    accounts.set(key, runs);
    return { ...entry };
  }

  function pendingEntries(uid, now = nowOf()) {
    const key = String(uid || '').trim();
    const runs = accounts.get(key);
    if (!runs || !runs.size) return [];
    const result = [];
    for (const [startedAt, entry] of runs) {
      if (now - entry.updatedAt > ttlMs) {
        runs.delete(startedAt);
        continue;
      }
      result.push(entry);
    }
    if (!runs.size) accounts.delete(key);
    return result.sort((a, b) => a.startedAt - b.startedAt);
  }

  // 官方账本出现「本轮所在分钟及之后」的对话记录，说明这一轮已经进账，临时额度必须撤掉。
  // 不区分 running / done：账本对本轮是实时落账、逐次上调的（见文件头 2026-12-12 更正）。
  function settle(uid, records) {
    const key = String(uid || '').trim();
    const runs = accounts.get(key);
    if (!runs || !runs.size) return 0;
    const list = Array.isArray(records) ? records : [];
    if (!list.length) return 0;
    const buckets = list
      .filter(isConversationRecord)
      .map((record) => minuteBucket(record && record.requestTime))
      .filter((value) => Number.isFinite(value));
    const freeBuckets = list
      .filter(isFreeConversationRecord)
      .map((record) => minuteBucket(record && record.requestTime))
      .filter((value) => Number.isFinite(value));
    // 真实对话记录（付费或免费）都是「本轮已由官方记账」的证据。
    const covered = buckets.concat(freeBuckets);
    if (!covered.length) return 0;
    const now = nowOf();
    let removed = 0;
    for (const [startedAt, entry] of runs) {
      const runBucket = minuteBucket(entry.startedAt);
      if (!Number.isFinite(runBucket)) continue;
      if (!covered.some((bucket) => bucket >= runBucket)) continue;
      runs.delete(startedAt);
      settled.set(key + '|' + startedAt, now);
      removed += 1;
    }
    if (!runs.size) accounts.delete(key);
    return removed;
  }

  function merge(uid, summary, now = nowOf()) {
    if (!summary) return summary;
    const entries = pendingEntries(uid, now);
    if (!entries.length) return summary;
    const pendingCredit = round2(entries.reduce((sum, entry) => sum + entry.credit, 0));
    return {
      ...summary,
      used: round2(Number(summary.used || 0) + pendingCredit),
      live: true,
      pendingCredit,
    };
  }

  function snapshot() {
    const result = {};
    for (const [uid, runs] of accounts) result[uid] = [...runs.values()].map((entry) => ({ ...entry }));
    return result;
  }

  return { set, settle, merge, prune, snapshot, pendingEntries };
}

module.exports = { createLiveCreditUsage, DEFAULT_TTL_MS };
