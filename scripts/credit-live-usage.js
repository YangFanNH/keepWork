'use strict';

// 官方计费是「先跑后结算」：请求结束后要过几分钟才在用量接口里出现，数值还可能被上调。
// 但客户端在运行中就会实时显示本轮「已消耗」，结束时报出「共消耗」，这两个值来自
// 同一套计费，足够用来把「今日已使用」提前显示出来。
//
// 这里维护每个账号「已经发生、但还没进官方账本」的临时额度：
//   - running：运行中的估值，持续刷新
//   - done：本轮结束时的最终值，等官方账本出现对应记录后清除
// 同一账号可能连续跑多轮，而每轮进账时间不同，所以按 startedAt 分开记录、分别结算，
// 避免新一轮覆盖掉上一轮还没进账的额度（那会让「今日已使用」先降后升）。
// merge() 把未结算的临时额度求和叠加到账本汇总；settle() 在账本出现对应记录后逐条清除。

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

function createLiveCreditUsage(options = {}) {
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : DEFAULT_TTL_MS;
  const nowOf = typeof options.now === 'function' ? options.now : () => Date.now();
  // uid -> Map(startedAt -> entry)
  const accounts = new Map();

  function prune(now = nowOf()) {
    for (const [uid, runs] of accounts) {
      for (const [startedAt, entry] of runs) {
        if (now - entry.updatedAt > ttlMs) runs.delete(startedAt);
      }
      if (!runs.size) accounts.delete(uid);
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
    const runs = accounts.get(String(uid || '').trim());
    if (!runs || !runs.size) return [];
    const result = [];
    for (const [startedAt, entry] of runs) {
      if (now - entry.updatedAt > ttlMs) {
        runs.delete(startedAt);
        continue;
      }
      result.push(entry);
    }
    if (!runs.size) accounts.delete(String(uid || '').trim());
    return result.sort((a, b) => a.startedAt - b.startedAt);
  }

  // 官方账本出现「本轮所在分钟之后」的记录，说明这一轮已经进账，临时额度必须撤掉。
  function settle(uid, records) {
    const runs = accounts.get(String(uid || '').trim());
    if (!runs || !runs.size) return 0;
    const list = Array.isArray(records) ? records : [];
    if (!list.length) return 0;
    const buckets = list
      .map((record) => minuteBucket(record && record.requestTime))
      .filter((value) => Number.isFinite(value));
    if (!buckets.length) return 0;
    let removed = 0;
    for (const [startedAt, entry] of runs) {
      const runBucket = minuteBucket(entry.startedAt);
      if (!Number.isFinite(runBucket)) continue;
      if (buckets.some((bucket) => bucket >= runBucket)) {
        runs.delete(startedAt);
        removed += 1;
      }
    }
    if (!runs.size) accounts.delete(String(uid || '').trim());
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
