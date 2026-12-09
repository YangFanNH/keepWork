'use strict';

const INACTIVE_MESSAGE = /未开启|未开始|未开放|已过期|无.*活动|活动.*(?:结束|关闭|暂停)/i;
const ALREADY_MESSAGE = /已签到|已领取|已经.*(?:签到|领取)|重复签到|already\s*(?:checked[- ]?in|claimed)|already/i;
const CHECKIN_PATHS = ['/billing/meter/daily-checkin', '/v2/billing/meter/daily-checkin'];
const ISSUER_HOST_MAP = new Map([
  ['https://www.workbuddy.ai', 'https://www.workbuddy.ai'],
  ['https://www.workbuddy.cn', 'https://www.workbuddy.cn'],
  ['https://www.codebuddy.cn', 'https://www.codebuddy.cn'],
  ['https://www.codebuddy.ai', 'https://www.codebuddy.ai'],
]);

// issuer 解析与 lib.js 共用同一实现：这里曾有一份独立副本，归一化规则与返回值
// 都和 lib.js 不同（这份要求 iss 必须已带协议，且失败返回 null）。同一 concept
// 两套判定在安全路径上会各自演化，已收敛到 lib.js 的 normalizeAuthDomain/`''` 语义。
// 调用点都是 `issuerOrigin ? ... : null` 的真值判断，'' 与 null 行为一致；
// ISSUER_HOST_MAP 只含官方域名，未命中即回退 profile.apiHost，不会放宽到任意主机。
const { tokenIssuerOrigin } = require('./lib.js');

function numericCode(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * Accept only an explicit successful response from the official check-in API.
 * A successful HTTP status alone is insufficient because gateways can return
 * an empty or non-JSON 200 response. Code 10001 is accepted only when its
 * message proves that today's check-in was already completed.
 */
function classifyCheckinResult({ httpOk, code, message }) {
  const normalizedCode = numericCode(code);
  const text = String(message || '');
  const inactive = INACTIVE_MESSAGE.test(text);
  const already = normalizedCode === 10001 && !inactive && ALREADY_MESSAGE.test(text);
  const ok = !inactive && ((normalizedCode === 0 && !!httpOk) || already);
  return { ok, already, inactive, code: normalizedCode, message: text };
}

function checkinEndpointsForToken(accessToken, profile = {}) {
  const issuerOrigin = tokenIssuerOrigin(accessToken);
  const issuerHost = issuerOrigin ? ISSUER_HOST_MAP.get(issuerOrigin) : null;
  const hosts = issuerHost ? [issuerHost] : [String(profile.apiHost || 'https://www.workbuddy.cn').replace(/\/+$/, '')];
  if (!issuerHost && profile.region === 'cn') {
    for (const host of ['https://www.codebuddy.cn', 'https://www.workbuddy.cn']) {
      if (!hosts.includes(host)) hosts.push(host);
    }
  }
  return hosts.flatMap((host) => CHECKIN_PATHS.map((pathname) => host + pathname));
}

module.exports = { classifyCheckinResult, tokenIssuerOrigin, checkinEndpointsForToken, ISSUER_HOST_MAP, INACTIVE_MESSAGE, ALREADY_MESSAGE };
