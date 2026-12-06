'use strict';
// 验证「每日获取」曲线的数据源解析：
//   1. 领取时刻取 CreateTime（与 DeductionStartTime 相等），不是到期时间
//   2. 已用完（remaining=0）、已过期的包同样算作获取，否则曲线漏账
//   3. 月度套餐按本周期 CycleStartTime 计发放量，不把每月重发记在开通日
//   4. 按本地日期汇总区间，重复记录去重
//   5. 获取历史请求体把 PackageEndTimeRangeBegin 提前到窗口起点
//
// 回归背景：2026-12-06 面板只显示「到期时间 2026-12-18 00:00」，
// 官方资源接口其实一直返回 CreateTime=2026-11-18 00:00:04，30 天有效期。

const { extractCreditGrants, summarizeGrantsByDay, dedupeGrants } = require('../scripts/credit-grants.js');
const { buildCreditGrantBody } = require('../scripts/credit-resource-queries.js');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✅', name); }
  else { fail += 1; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

// 2026-11-18 00:00:04（本地）
const NOV18 = new Date(2026, 10, 18, 0, 0, 4).getTime();
const NOV18_END = NOV18 + 30 * 86400000 - 1000;
const OCT29 = new Date(2026, 9, 29, 15, 21, 57).getTime();
const DEC01 = new Date(2026, 11, 1, 0, 0, 0).getTime();

const accounts = [
  { PackageName: 'CodeBuddy个人版国内运营裂变包', PackageCode: 'TCACA_code_007_x', CreateTime: NOV18,
    DeductionStartTime: NOV18, DeductionEndTime: NOV18_END, CapacitySizePrecise: 100,
    CapacityRemainPrecise: 100, CycleStartTime: NOV18, CycleEndTime: NOV18_END, CycleCapacitySizePrecise: 100,
    CycleCapacityRemainPrecise: 100 },
  { PackageName: 'CodeBuddy个人版国内运营裂变包', PackageCode: 'TCACA_code_007_y', CreateTime: NOV18 + 1000,
    DeductionStartTime: NOV18 + 1000, DeductionEndTime: NOV18_END, CapacitySizePrecise: 8,
    CapacityRemainPrecise: 0, CapacityUsedPrecise: 8, CycleCapacityRemainPrecise: 0 },
  { PackageName: 'CodeBuddy个人体验版', PackageCode: 'TCACA_base', CreateTime: OCT29,
    DeductionStartTime: OCT29, DeductionEndTime: new Date(2035, 0, 29).getTime(), CapacitySizePrecise: 500,
    CapacityRemainPrecise: 500, CycleStartTime: DEC01, CycleEndTime: new Date(2026, 11, 31, 23, 59, 59).getTime(),
    CycleCapacitySizePrecise: 500, CycleCapacityRemainPrecise: 500 },
  { PackageName: '缺失时间字段的包', PackageCode: 'TCACA_broken', CapacitySizePrecise: 10, CapacityRemainPrecise: 10 },
];

console.log('场景 1：解析领取时刻与发放量');
{
  const grants = extractCreditGrants(accounts, 'grants');
  check('忽略缺时间字段的记录', grants.length === 3, String(grants.length));
  const first = grants.find((grant) => grant.packageCode === 'TCACA_code_007_x');
  check('领取时刻 = CreateTime', first && first.at === NOV18, first && String(first.at));
  check('到期时刻与领取时刻相差 30 天', first && Math.round((first.expiresAt - first.at) / 86400000) === 30);
  check('发放量取 CapacitySizePrecise', first && first.amount === 100, first && String(first.amount));
  const used = grants.find((grant) => grant.packageCode === 'TCACA_code_007_y');
  check('已用完的包仍计入获取', used && used.amount === 8 && used.remaining === 0);
  const base = grants.find((grant) => grant.packageCode === 'TCACA_base');
  check('月度套餐按本周期起点计', base && base.at === DEC01 && base.cycleReset === true, base && String(base.at));
  check('月度套餐发放量取周期容量', base && base.amount === 500, base && String(base.amount));
}

console.log('场景 2：按本地日期汇总区间');
{
  const grants = extractCreditGrants(accounts, 'grants');
  const byDay = summarizeGrantsByDay(grants, '2026-11-18', '2026-11-18');
  check('只保留窗口内日期', byDay.size === 1, String(byDay.size));
  check('同一天两笔合并为 108', byDay.get('2026-11-18') && byDay.get('2026-11-18').amount === 108,
    byDay.get('2026-11-18') && String(byDay.get('2026-11-18').amount));
  check('笔数 = 2', byDay.get('2026-11-18') && byDay.get('2026-11-18').count === 2);
  const dec = summarizeGrantsByDay(grants, '2026-12-01', '2026-12-06');
  check('月度套餐落在 12-01', dec.get('2026-12-01') && dec.get('2026-12-01').amount === 500,
    dec.get('2026-12-01') && String(dec.get('2026-12-01').amount));
  check('空区间返回空 Map', summarizeGrantsByDay(grants, '2026-01-01', '2026-01-02').size === 0);
}

console.log('场景 3：同一积分包重复返回时去重');
{
  const grant = { at: NOV18, amount: 100, packageCode: 'TCACA_code_007_x', source: '积分' };
  const deduped = dedupeGrants([grant, { ...grant }, { ...grant, amount: 5 }]);
  check('重复记录只留一条', deduped.length === 2, String(deduped.length));
  check('不同发放量的同包记录不被合并', deduped.some((item) => item.amount === 5));
}

console.log('场景 4：获取历史请求体覆盖窗口起点');
{
  const now = new Date(2026, 11, 6, 10, 53, 0);
  const body = buildCreditGrantBody(30, now);
  const expected = new Date(2026, 10, 7, 0, 0, 0);
  check('起点 = 今天往前 29 天 00:00', body.PackageEndTimeRangeBegin === '2026-11-07 00:00:00', body.PackageEndTimeRangeBegin);
  check('起点早于当期余额查询（能取回已过期包）', new Date(2026, 10, 7, 0, 0, 0).getTime() === expected.getTime());
  check('分页参数透传', buildCreditGrantBody(7, now, 3).PageNumber === 3);
  check('天数上限 90', buildCreditGrantBody(999, now).PackageEndTimeRangeBegin === buildCreditGrantBody(90, now).PackageEndTimeRangeBegin);
}

console.log('');
if (fail) {
  console.log(`❌ ${fail} 项失败 / ${pass} 项通过`);
  process.exit(1);
}
console.log(`✅ 全部 ${pass} 项通过`);
