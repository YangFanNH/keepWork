'use strict';
// 验证 lineage 成员互斥：同一账号下只允许一个活跃物理会话。
// 直接调用 lib.js 的真实实现，避免测试与生产逻辑漂移。
const fs = require('fs');
const path = require('path');
const os = require('os');

const LIB = path.resolve(__dirname, '..', 'scripts', 'lib.js');
const lib = require(LIB);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-lineage-'));
const DATA = tmp;
fs.mkdirSync(path.join(DATA), { recursive: true });

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ✅', name); }
  else { fail++; console.log('  ❌', name, detail ? '— ' + detail : ''); }
}

const UID_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const UID_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

// ---- 场景 1：branching 追加新成员后，旧成员被标记 superseded ----
console.log('场景 1：连续 branch 不再累积活跃成员');
const lineageId = lib.ensureAutoCopySession(DATA, UID_A, 'sess-1', { enabled: true });
// 模拟 destination 账号先有一个成员
lib.addAutoCopySessionMember(DATA, lineageId, UID_B, 'dest-1');
check('初始：目标账号 1 个活跃成员',
  lib.getAutoCopySessionMembers(DATA, lineageId, UID_B).length === 1);

// 第一次 branch → 新 UUID
lib.addAutoCopySessionMember(DATA, lineageId, UID_B, 'dest-2');
let live = lib.getAutoCopySessionMembers(DATA, lineageId, UID_B);
check('branch 后仍只有 1 个活跃成员', live.length === 1, `实际 ${live.length}`);
check('活跃成员是最新 id', live[0] === 'dest-2', `实际 ${live[0]}`);

// 反复 branch 10 次 —— 旧逻辑会涨到 11 个
for (let i = 3; i <= 12; i++) lib.addAutoCopySessionMember(DATA, lineageId, UID_B, 'dest-' + i);
live = lib.getAutoCopySessionMembers(DATA, lineageId, UID_B);
check('连续 10 次 branch 后仍只有 1 个活跃成员', live.length === 1, `实际 ${live.length}`);
check('活跃成员是最后一次的 id', live[0] === 'dest-12', `实际 ${live[0]}`);

// ---- 场景 2：superseded 成员仍在记录中（可审计/回滚） ----
console.log('\n场景 2：历史成员保留但不被当作候选');
const meta = JSON.parse(fs.readFileSync(path.join(DATA, 'meta.json'), 'utf8'));
const members = meta.autoCopy.sessions[lineageId].members.filter((m) => m.uid === UID_B);
check('记录中保留全部 12 个成员', members.length === 12, `实际 ${members.length}`);
check('其中 11 个标记 superseded', members.filter((m) => m.superseded === true).length === 11);
check('仅 1 个未标记', members.filter((m) => !m.superseded).length === 1);

// ---- 场景 3：成员记录不参与 aliases（rebind 不会替换成废弃 id） ----
console.log('\n场景 3：memberRecords 过滤 superseded');
const records = lib.getAutoCopySessionMemberRecords(DATA, lineageId);
const bRecords = records.filter((r) => r.uid === UID_B);
check('memberRecords 只返回活跃成员', bRecords.length === 1, `实际 ${bRecords.length}`);
check('返回的是活跃 id', bRecords[0] && bRecords[0].id === 'dest-12');

// ---- 场景 4：重复检测不再误报 ----
console.log('\n场景 4：duplicates 不把 superseded 当重复');
const config = meta.autoCopy;
// 复算 duplicates（用内部逻辑等价实现）
const dups = [];
for (const [lid, lineage] of Object.entries(config.sessions)) {
  const seen = new Set();
  for (const m of lineage.members || []) {
    if (m.superseded === true) continue;
    const uid = String(m.uid || '').trim(), id = String(m.id || '').trim();
    if (!uid || !id) continue;
    if (!seen.has(uid)) { seen.add(uid); continue; }
    dups.push({ lineageId: lid, uid, id });
  }
}
check('活跃成员无重复 → duplicates 为空', dups.length === 0, `实际 ${dups.length}`);

// ---- 场景 5：源账号成员不受影响 ----
console.log('\n场景 5：源账号成员独立');
check('源账号仍是 sess-1', lib.getAutoCopySessionMembers(DATA, lineageId, UID_A)[0] === 'sess-1');
lib.addAutoCopySessionMember(DATA, lineageId, UID_A, 'sess-2');
check('源账号 branch 后也只有 1 个活跃', lib.getAutoCopySessionMembers(DATA, lineageId, UID_A).length === 1);
check('目标账号未受影响', lib.getAutoCopySessionMembers(DATA, lineageId, UID_B).length === 1);

// ---- 场景 6：重新激活已 superseded 的 id ----
console.log('\n场景 6：重新加入旧 id 会恢复其活跃状态');
lib.addAutoCopySessionMember(DATA, lineageId, UID_B, 'dest-3');
const live2 = lib.getAutoCopySessionMembers(DATA, lineageId, UID_B);
check('恢复后仍只有 1 个活跃', live2.length === 1, `实际 ${live2.length}`);
check('活跃的是重新加入的 dest-3', live2[0] === 'dest-3', `实际 ${live2[0]}`);


// ---- 场景 7：自动守卫自愈 ----
console.log('\n场景 7：normalizeAutoCopyLineages 自动自愈');
const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-guard-'));
const l2 = lib.ensureAutoCopySession(tmp2, UID_A, 'src-1', { enabled: true });
// 直接写 meta 制造 3 个活跃成员（绕过 addAutoCopySessionMember 的互斥）
const mf = path.join(tmp2, 'meta.json');
const m2 = JSON.parse(fs.readFileSync(mf, 'utf8'));
m2.autoCopy.sessions[l2].members.push({ uid: UID_B, id: 'd-1' });
m2.autoCopy.sessions[l2].members.push({ uid: UID_B, id: 'd-2' });
m2.autoCopy.sessions[l2].members.push({ uid: UID_B, id: 'd-3' });
fs.writeFileSync(mf, JSON.stringify(m2, null, 1));
check('自愈前：3 个活跃成员', lib.getAutoCopySessionMembers(tmp2, l2, UID_B).length === 3);
lib.normalizeAutoCopyLineages(tmp2);
const after = lib.getAutoCopySessionMembers(tmp2, l2, UID_B);
check('自愈后：只剩 1 个活跃成员', after.length === 1, `实际 ${after.length}`);
check('活跃的是最后加入的 d-3', after[0] === 'd-3', `实际 ${after[0]}`);
const m3 = JSON.parse(fs.readFileSync(mf, 'utf8'));
check('历史成员仍在记录中', m3.autoCopy.sessions[l2].members.filter(x=>x.uid===UID_B).length === 3);
check('duplicates 已清空', (m3.autoCopy.duplicates||[]).length === 0);
try { fs.rmSync(tmp2, { recursive: true, force: true }); } catch (_) {}

// ---- 场景 8：同长度 + 同 mtime 的写入也必须立刻可见（读缓存失效） ----
// readAutoCopyConfig 用 mtimeMs+size 当缓存指纹；只翻转 superseded 标记时
// 两次写入的字节数完全相同，同一毫秒内 mtimeMs 也可能不变 —— 缓存若不显式
// 作废就会继续返回旧配置，实测表现为「刚加入的成员查不到」（回归偶发失败）。
console.log('\n场景 8：同长度同 mtime 的写入立即生效');
const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-cache-'));
const l3 = lib.ensureAutoCopySession(tmp3, UID_A, 'cache-src', { enabled: true });
lib.addAutoCopySessionMember(tmp3, l3, UID_B, 'cand-1');
lib.addAutoCopySessionMember(tmp3, l3, UID_B, 'cand-2');
// 冻结 stat 指纹：无论真实 mtime/size 如何变化，读缓存都认为「文件没变」。
const realStatSync = fs.statSync;
fs.statSync = function patchedStatSync(target, ...rest) {
  const stat = realStatSync.call(fs, target, ...rest);
  if (String(target).endsWith('meta.json')) {
    return Object.assign({}, stat, { mtimeMs: 1700000000000, size: 4096 });
  }
  return stat;
};
let cacheOk = true;
try {
  for (let i = 3; i <= 8; i += 1) {
    const id = 'cand-' + i;
    lib.addAutoCopySessionMember(tmp3, l3, UID_B, id);
    const liveNow = lib.getAutoCopySessionMembers(tmp3, l3, UID_B);
    if (liveNow.length !== 1 || liveNow[0] !== id) {
      cacheOk = false;
      console.log(`    第 ${i} 次写入后读到 ${JSON.stringify(liveNow)}，期望 ["${id}"]`);
      break;
    }
  }
} finally {
  fs.statSync = realStatSync;
}
check('指纹不变时写入仍立即可见（writeMeta 显式作废缓存）', cacheOk);
try { fs.rmSync(tmp3, { recursive: true, force: true }); } catch (_) {}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
process.exit(fail ? 1 : 0);
