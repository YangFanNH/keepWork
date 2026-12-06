'use strict';

// 「每日获取」曲线的数据源：官方资源接口 /v2/billing/meter/get-user-resource
// 对每一个积分包返回 CreateTime（领取到账时刻）与 CapacitySize（发放量），
// 把 PackageEndTimeRangeBegin 提前到 N 天前还能取回已到期的历史包，因此
// 最近 90 天的获取历史不必本地累积快照也能重建。
//
// 与 credit-segments.js 的分工：
//   credit-segments  —— 只看「还有余额」的段，用于余额/到期展示
//   credit-grants    —— 看全部包（含已用完、已过期），用于获取曲线
const { parseTimestamp, firstNumber, firstText } = require('./credit-segments.js');

const PACKAGE_SIZE_FIELDS = [
  'CapacitySizePrecise',
  'CapacitySize',
  'TotalCapacityPrecise',
  'TotalCapacity',
  'PackageCapacity',
  'Quota',
  'Amount',
];
const CYCLE_SIZE_FIELDS = [
  'CycleCapacitySizePrecise',
  'CycleCapacitySize',
  'CycleCapacity',
  'CycleCapacityPrecise',
];
const GRANT_AT_FIELDS = [
  'CreateTime',
  'DeductionStartTime',
  'PackageStartTime',
  'SlicePeriodStartTime',
  'StartTime',
  'BeginTime',
  'EffectiveTime',
];
const REMAIN_FIELDS = [
  'CycleCapacityRemainPrecise',
  'CycleCapacityRemain',
  'CapacityRemainPrecise',
  'CapacityRemain',
  'RemainPrecise',
  'Remain',
  'Remaining',
  'Balance',
];
const EXPIRY_FIELDS = [
  'DeductionEndTime',
  'ExpiredTime',
  'SlicePeriodEndTime',
  'PackageEndTime',
  'EndTime',
  'CycleEndTime',
  'ExpireTime',
  'ExpirationTime',
  'ValidEndTime',
  'ValidPeriodEndTime',
  'EndAt',
  'ExpireAt',
];
const LABEL_FIELDS = ['PackageName', 'SubProductName', 'ProductName', 'Name', 'RuleName', 'Description'];

// 月度/周期性套餐（如体验版基础 500）的 CycleStartTime 会每月前移，
// 而 CreateTime 停在开通那天。这类包的「本周期发放」应按 CycleStartTime 计，
// 否则获取曲线会把一个每月重发的额度只记在开通日。
const CYCLE_RESET_MIN_GAP_MS = 3600000;

function dayKey(ts) {
  const date = new Date(Number(ts));
  return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
}

function earliest(value, fields) {
  let earliestTs = null;
  for (const field of fields) {
    const parsed = parseTimestamp(value && value[field]);
    if (parsed === null) continue;
    if (earliestTs === null || parsed < earliestTs) earliestTs = parsed;
  }
  return earliestTs;
}

/**
 * 从资源接口的 Accounts 里提取「发放记录」。
 * 与余额段不同，这里保留已用完（remaining=0）和已过期（endTime<now）的包，
 * 否则获取曲线会漏掉「领了但用光了」的那部分。
 */
function extractCreditGrants(accounts, source) {
  return (Array.isArray(accounts) ? accounts : [])
    .flatMap((account) => {
      const details = Array.isArray(account && account.SlicePeriodUsageDetails) && account.SlicePeriodUsageDetails.length
        ? account.SlicePeriodUsageDetails.map((detail) => Object.assign({}, account, detail))
        : [account];
      return details.map((item) => {
        const created = earliest(item, GRANT_AT_FIELDS);
        const cycleStart = parseTimestamp(item && item.CycleStartTime);
        const cycleReset = created !== null && cycleStart !== null && cycleStart - created >= CYCLE_RESET_MIN_GAP_MS;
        const at = cycleReset ? cycleStart : created;
        if (at === null) return null;
        const packageSize = firstNumber(item, PACKAGE_SIZE_FIELDS);
        const cycleSize = firstNumber(item, CYCLE_SIZE_FIELDS);
        const amount = cycleReset ? (cycleSize === null ? packageSize : cycleSize) : (packageSize === null ? cycleSize : packageSize);
        if (amount === null || !(amount > 0)) return null;
        const remaining = firstNumber(item, REMAIN_FIELDS);
        return {
          at,
          amount: Number(amount.toFixed(2)),
          remaining: remaining === null ? 0 : Number(Math.max(0, remaining).toFixed(2)),
          expiresAt: earliest(item, EXPIRY_FIELDS),
          source: firstText(item, LABEL_FIELDS) || source || '积分',
          packageCode: item && item.PackageCode ? String(item.PackageCode) : '',
          cycleReset: cycleReset === true,
        };
      });
    })
    .filter(Boolean);
}

/** 同一积分包在分页或多账号请求里可能重复出现，按「包 + 到账时刻 + 数量」去重。 */
function dedupeGrants(grants) {
  const seen = new Set();
  const list = [];
  for (const grant of Array.isArray(grants) ? grants : []) {
    if (!grant || !Number.isFinite(Number(grant.at))) continue;
    const key = [grant.packageCode || grant.source, grant.at, grant.amount].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(grant);
  }
  return list.sort((a, b) => a.at - b.at);
}

/**
 * 按本地日期汇总获取量。from/to 为 'YYYY-MM-DD'（含端点）。
 * 返回 Map<'YYYY-MM-DD', { amount, count }>，只包含区间内的记录。
 */
function summarizeGrantsByDay(grants, from, to) {
  const result = new Map();
  for (const grant of dedupeGrants(grants)) {
    const day = dayKey(grant.at);
    if (from && day < from) continue;
    if (to && day > to) continue;
    const row = result.get(day) || { amount: 0, count: 0 };
    row.amount = Number((row.amount + grant.amount).toFixed(2));
    row.count++;
    result.set(day, row);
  }
  return result;
}

module.exports = {
  extractCreditGrants,
  dedupeGrants,
  summarizeGrantsByDay,
  dayKey,
  CYCLE_RESET_MIN_GAP_MS,
};
