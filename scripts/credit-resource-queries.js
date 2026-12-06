'use strict';

function formatLocalDateTime(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function startOfLocalDay(date) {
  const start = new Date(date.getTime());
  start.setHours(0, 0, 0, 0);
  return start;
}

function buildCreditResourceBody(now = new Date()) {
  const end = new Date(now.getTime());
  end.setFullYear(end.getFullYear() + 101);
  return {
    PageNumber: 1,
    PageSize: 100,
    ProductCode: 'p_tcaca',
    Status: [0, 3],
    PackageEndTimeRangeBegin: formatLocalDateTime(now),
    PackageEndTimeRangeEnd: formatLocalDateTime(end),
  };
}

/**
 * 获取（发放）历史的请求体：把 PackageEndTimeRangeBegin 提前到窗口起点，
 * 接口就会连「已过期」的积分包一起返回，最近 N 天的发放记录可整段重建。
 * 只用于统计获取曲线，不参与余额汇总。
 */
function buildCreditGrantBody(days, now = new Date(), pageNumber = 1) {
  const span = Number.isSafeInteger(Number(days)) && Number(days) > 0 ? Math.min(90, Number(days)) : 7;
  const begin = startOfLocalDay(now);
  begin.setDate(begin.getDate() - (span - 1));
  const end = new Date(now.getTime());
  end.setFullYear(end.getFullYear() + 101);
  return {
    PageNumber: Number.isSafeInteger(Number(pageNumber)) && Number(pageNumber) > 0 ? Number(pageNumber) : 1,
    PageSize: 100,
    ProductCode: 'p_tcaca',
    Status: [0, 3],
    PackageEndTimeRangeBegin: formatLocalDateTime(begin),
    PackageEndTimeRangeEnd: formatLocalDateTime(end),
  };
}

module.exports = { buildCreditResourceBody, buildCreditGrantBody, formatLocalDateTime };
