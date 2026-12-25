'use strict';
/**
 * 回归测试：WorkBuddy 多账号单份共享会话核心引擎（shared-sessions.js）
 * 全程使用 os.tmpdir() 下的隔离临时目录，绝不接触真实用户数据。
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ss = require('../scripts/shared-sessions.js');

const UID_A = '11111111-1111-4111-8111-111111111111';
const UID_B = '22222222-2222-4222-8222-222222222222';
const UID_ENT = 'ent-scope-9999';

function makeTempEnv() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-shared-test-'));
  const dataRoot = path.join(base, 'wb');
  const backupRoot = path.join(base, 'kw');
  fs.mkdirSync(dataRoot, { recursive: true });
  fs.mkdirSync(backupRoot, { recursive: true });
  fs.writeFileSync(path.join(backupRoot, 'meta.json'), JSON.stringify({ accounts: [] }), 'utf8');
  const dbPath = path.join(dataRoot, 'workbuddy.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      cwd TEXT NOT NULL,
      user_id TEXT NOT NULL,
      title TEXT,
      custom_title TEXT,
      status TEXT NOT NULL DEFAULT 'completed',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_activity_at INTEGER,
      deleted_at INTEGER,
      transport TEXT NOT NULL DEFAULT 'local',
      space_id TEXT
    );
    CREATE TABLE spaces (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      name TEXT NOT NULL,
      primary_folder_path TEXT,
      create_folder_path TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER,
      status TEXT NOT NULL DEFAULT 'active',
      transport TEXT NOT NULL DEFAULT 'local',
      deleted_at INTEGER NOT NULL DEFAULT -1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE space_folders (
      space_id TEXT NOT NULL,
      path TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (space_id, path)
    );
    CREATE TABLE session_usage (
      session_id TEXT PRIMARY KEY,
      used INTEGER NOT NULL,
      size INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE session_turn_interruptions (
      session_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      PRIMARY KEY (session_id, request_id)
    );
    CREATE TABLE session_model_switch_events (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      anchor_request_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      from_model_id TEXT NOT NULL,
      from_model_name TEXT NOT NULL,
      to_model_id TEXT NOT NULL,
      to_model_name TEXT NOT NULL
    );
    CREATE TABLE automations (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT,
      name TEXT NOT NULL
    );
  `);
  db.close();
  return { base, dataRoot, backupRoot, dbPath };
}

function writeJsonl(dataRoot, slug, sid, messages) {
  const dir = path.join(dataRoot, 'projects', slug);
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, `${sid}.jsonl`);
  const lines = messages.map((m, i) => JSON.stringify({
    type: 'message',
    id: `msg-${i}`,
    sessionId: sid,
    role: m.role,
    status: 'completed',
    timestamp: 1700000000000 + i * 1000,
    content: [{ type: m.role === 'assistant' ? 'output_text' : 'input_text', text: m.text }],
  }));
  fs.writeFileSync(fp, lines.join('\n') + '\n', 'utf8');
  return fp;
}

function writeFullSidecars(dataRoot, slug, sid, spaceId) {
  const mk = (p, content) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  };
  mk(path.join(dataRoot, 'projects', slug, sid, 'note.txt'), 'sub');
  mk(path.join(dataRoot, 'projects', slug, `${sid}.meta.json`), JSON.stringify({ ok: true }));
  mk(path.join(dataRoot, 'workspace', 'sessions', sid, 'a.txt'), 'ws');
  mk(path.join(dataRoot, 'tasks', sid, 't.json'), '{}');
  mk(path.join(dataRoot, 'file-history', sid, 'h.txt'), 'hist');
  mk(path.join(dataRoot, 'plans', sid, 'p.md'), '# plan');
  mk(path.join(dataRoot, 'changes-detail', sid, 'cd.json'), '{}');
  mk(path.join(dataRoot, 'user-display', `${sid}.json`), JSON.stringify({ version: 1, snapshots: [] }));
  mk(path.join(dataRoot, 'artifact-index', `${sid}.json`), JSON.stringify({
    version: 1,
    artifacts: [{ id: `art-${sid}`, uri: `agent:///${sid}/tasks/${sid}`, _meta: { ownerConversationId: sid } }],
  }));
  mk(path.join(dataRoot, 'changes-index', `${sid}.json`), JSON.stringify({
    version: 2,
    changes: [{ id: `${sid},req1`, conversationId: sid, requestId: 'req1' }],
  }));
  mk(path.join(dataRoot, 'space-history', 'conversations', `${sid}.json`), JSON.stringify({
    version: 1,
    sessionId: sid,
    spaceIdHistory: [{ spaceId, at: 1, reason: 'create' }],
  }));
  mk(path.join(dataRoot, 'space-history', 'spaces', `${spaceId}.json`), JSON.stringify({
    version: 1,
    spaceId,
    snapshots: [],
  }));
}

function sha256(fp) {
  return crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex');
}

async function main() {
  const accounts = [
    { uid: UID_A, nickname: '账号A' },
    { uid: UID_B, nickname: '账号B' },
    { uid: UID_ENT, rawUid: 'raw-ent-id', nickname: '企业号' },
  ];

  let passed = 0;
  async function test(name, fn) {
    const env = makeTempEnv();
    try {
      await fn(env);
      passed += 1;
      console.log(`  [PASS] ${name}`);
    } finally {
      fs.rmSync(env.base, { recursive: true, force: true });
    }
  }

  // 测试 1：预演 + 开启迁移（血缘配对保留原 idA/idB、B 侧更长胜出、真分叉双留、企业号排除、云会话与定时任务不动、热备份与归档）
  await test('预演与开启迁移：收敛重复、真分叉双留、排除企业号', ({ dataRoot, backupRoot, dbPath }) => {
    const db = new DatabaseSync(dbPath);
    const spA = 'sp-a-1';
    const spB = 'sp-b-1';
    const ssPairA = '10000000-0000-4000-8000-000000000001';
    const ssPairB = '20000000-0000-4000-8000-000000000001';
    const ssForkA = '10000000-0000-4000-8000-000000000002';
    const ssForkB = '20000000-0000-4000-8000-000000000002';
    const ssOnlyB = '20000000-0000-4000-8000-000000000003';
    const ssCloudA = 'cloud-a-1';
    const ssEnt = 'ent-s-1';
    const projPath = 'E:\\Demo\\Proj';
    const slug = 'e-Demo-Proj';

    db.prepare('INSERT INTO spaces VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(spA, UID_A, 'dev', 'Demo', projPath, projPath, 0, 1, 'active', 'local', -1, 1, 100);
    db.prepare('INSERT INTO spaces VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(spB, UID_B, 'dev', 'Demo-New', projPath, projPath, 1, 1, 'active', 'local', -1, 1, 200);
    db.prepare('INSERT INTO space_folders VALUES (?,?,?)').run(spA, projPath, 0);
    db.prepare('INSERT INTO space_folders VALUES (?,?,?)').run(spB, projPath, 0);

    const ins = db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
    ins.run(ssPairA, projPath, UID_A, '配对会话', null, 'completed', 10, 100, 100, null, 'local', spA);
    ins.run(ssPairB, projPath, UID_B, '配对会话', null, 'completed', 10, 200, 200, null, 'local', spB);
    ins.run(ssForkA, projPath, UID_A, '分叉会话', null, 'completed', 20, 200, 200, null, 'local', spA);
    ins.run(ssForkB, projPath, UID_B, '分叉会话', null, 'completed', 20, 210, 210, null, 'local', spB);
    ins.run(ssOnlyB, projPath, UID_B, 'B独有', null, 'completed', 30, 300, 300, null, 'local', spB);
    ins.run(ssCloudA, '', UID_A, '云会话', null, 'completed', 40, 400, 400, -1, 'cloud', null);
    ins.run(ssEnt, projPath, UID_ENT, '企业会话', null, 'completed', 50, 500, 500, null, 'local', null);
    db.prepare('INSERT INTO automations VALUES (?,?,?)').run('auto-1', UID_B, '定时任务');
    db.close();

    // B 的配对副本多一轮（right-extends），应胜出并保留双方 ID 映射
    writeJsonl(dataRoot, slug, ssPairA, [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'hello' }]);
    const pairBFile = writeJsonl(dataRoot, slug, ssPairB, [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'hello' }, { role: 'user', text: 'more' }]);
    const pairBSha = sha256(pairBFile);
    // 分叉会话内容不同 -> 两条都保留
    writeJsonl(dataRoot, slug, ssForkA, [{ role: 'user', text: 'base' }, { role: 'assistant', text: 'branch A' }]);
    writeJsonl(dataRoot, slug, ssForkB, [{ role: 'user', text: 'base' }, { role: 'assistant', text: 'branch B' }]);
    writeJsonl(dataRoot, slug, ssOnlyB, [{ role: 'user', text: 'only B' }]);

    const metaAutoCopy = {
      sessionIndex: {
        [UID_A]: { [ssPairA]: 'lin-pair', [ssForkA]: 'lin-fork' },
        [UID_B]: { [ssPairB]: 'lin-pair', [ssForkB]: 'lin-fork' },
      },
      sessions: {
        'lin-pair': { members: [{ uid: UID_A, id: ssPairA }, { uid: UID_B, id: ssPairB }] },
        'lin-fork': { members: [{ uid: UID_A, id: ssForkA }, { uid: UID_B, id: ssForkB }] },
      },
    };

    const pv = ss.previewEnableSharedMode({ dataRoot, backupRoot, currentUid: UID_A, accounts, metaAutoCopy, dbPath });
    assert.equal(pv.paired, 1);
    assert.equal(pv.conflictsKeptBoth, 1);
    assert.equal(pv.unique, 1);
    assert.equal(pv.kept, 4); // 1 合并 + 2 分叉双留 + 1 独有
    assert.equal(pv.spacesMerged, 1);
    assert.equal(pv.excludedAccounts.length, 1);
    assert.equal(pv.excludedAccounts[0].uid, UID_ENT);

    const res = ss.enableSharedMode({ dataRoot, backupRoot, currentUid: UID_A, accounts, metaAutoCopy, confirmed: true, dbPath });
    assert.equal(res.ok, true);
    assert.ok(fs.existsSync(path.join(res.migration.backupDir, 'workbuddy.db')));
    assert.ok(fs.existsSync(path.join(res.migration.backupDir, 'meta.json')));
    assert.ok(fs.existsSync(path.join(res.migration.backupDir, 'duplicates', UID_A, ssPairA)));

    // 胜出的 ssPairB 字节零修改地改名为 ssPairA（因为 currentUid = UID_A 侧保留了原 idA）
    const renamedPairFile = path.join(dataRoot, 'projects', slug, `${ssPairA}.jsonl`);
    assert.ok(fs.existsSync(renamedPairFile));
    assert.equal(sha256(renamedPairFile), pairBSha);

    // 验证 DB：所有 4 条共享本地会话均归 UID_A；云会话与企业会话与定时任务未动
    const db2 = new DatabaseSync(dbPath, { readOnly: true });
    const localRows = db2.prepare("SELECT id, user_id, space_id FROM sessions WHERE transport = 'local' AND user_id IN (?, ?)").all(UID_A, UID_B);
    assert.equal(localRows.length, 4);
    assert.ok(localRows.every((r) => r.user_id === UID_A && r.space_id === spA));
    assert.equal(db2.prepare("SELECT user_id FROM sessions WHERE id = ?").get(ssCloudA).user_id, UID_A);
    assert.equal(db2.prepare("SELECT user_id FROM sessions WHERE id = ?").get(ssEnt).user_id, UID_ENT);
    assert.equal(db2.prepare("SELECT owner_user_id FROM automations WHERE id = 'auto-1'").get().owner_user_id, UID_B);
    const spRow = db2.prepare('SELECT id, name, pinned FROM spaces WHERE id = ?').get(spA);
    assert.equal(spRow.name, 'Demo-New'); // B 侧 updated_at 较新
    assert.equal(spRow.pinned, 1);
    db2.close();

    // 验证 .keepwork-shared-aliases.json
    const aliases = JSON.parse(fs.readFileSync(path.join(dataRoot, ss.ALIASES_FILE_NAME), 'utf8'));
    assert.equal(aliases.mode, 'shared');
    assert.equal(aliases.activeUid, UID_A);
    assert.equal(aliases.groups.length, 4);
    assert.ok(aliases.groups.some((g) => g.includes(ssPairA) && g.includes(ssPairB)));
  });

  // 测试 2：A -> B -> A 切号投影往返（全部 9 类路径、sidecar 重写、.jsonl 字节零修改、UI 缓存同步）
  await test('A -> B -> A 切号往返：全路径改名、sidecar 重写、jsonl 字节零改动', ({ dataRoot, backupRoot, dbPath }) => {
    const slug = 'e-Demo-App';
    const cwd = 'E:\\Demo\\App';
    const spA = 'sp-round-a';
    const spB = 'sp-round-b';
    const sidA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const sidB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    const db = new DatabaseSync(dbPath);
    db.prepare('INSERT INTO spaces VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(spA, UID_A, 'dev', 'App', cwd, cwd, 0, 1, 'active', 'local', -1, 1, 100);
    db.prepare('INSERT INTO space_folders VALUES (?,?,?)').run(spA, cwd, 0);
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(sidA, cwd, UID_A, '往返测试', null, 'completed', 10, 100, 100, null, 'local', spA);
    db.prepare('INSERT INTO session_usage VALUES (?,?,?,?)').run(sidA, 123, 1000, 100);
    db.prepare('INSERT INTO session_turn_interruptions VALUES (?,?)').run(sidA, 'req-1');
    db.prepare('INSERT INTO session_model_switch_events VALUES (?,?,?,?,?,?,?,?,?)').run('ms-1', sidA, UID_A, 'req-1', 100, 'm1', 'M1', 'm2', 'M2');
    db.close();

    const jsonlA = writeJsonl(dataRoot, slug, sidA, [{ role: 'user', text: 'q1' }, { role: 'assistant', text: 'a1' }]);
    const origSha = sha256(jsonlA);
    writeFullSidecars(dataRoot, slug, sidA, spA);

    // 准备 UI 缓存
    fs.mkdirSync(path.join(dataRoot, UID_A), { recursive: true });
    fs.mkdirSync(path.join(dataRoot, UID_B), { recursive: true });
    fs.writeFileSync(path.join(dataRoot, UID_B, 'sidebar-list-snapshot.json'), '{"stale":true}', 'utf8');
    fs.writeFileSync(path.join(dataRoot, UID_A, 'startup-route.json'), JSON.stringify({ path: `/conversation/${sidA}`, savedAt: 1 }), 'utf8');
    const scopedA = path.join(dataRoot, 'storage', `user-${UID_A}-personal`, 'scoped', 'hash1');
    fs.mkdirSync(scopedA, { recursive: true });
    fs.writeFileSync(path.join(scopedA, 'conversation-list.json'), JSON.stringify({ 'space-order:v1': [`space:${spA}`] }), 'utf8');
    fs.writeFileSync(path.join(scopedA, 'conversationContextUsage.json'), JSON.stringify({ [sidA]: { used: 42 } }), 'utf8');

    ss.writeSharedSessionSettings(backupRoot, {
      version: 1,
      mode: 'shared',
      activeUid: UID_A,
      memberUids: [UID_A, UID_B],
      sessions: { ss_1: { ids: { [UID_A]: sidA, [UID_B]: sidB } } },
      spaces: { sp_1: { ids: { [UID_A]: spA, [UID_B]: spB } } },
      lastMigration: null,
    });

    // A -> B
    const p1 = ss.projectSwitch({ dataRoot, backupRoot, fromUid: UID_A, toUid: UID_B, accounts, dbPath });
    assert.equal(p1.changed, true);
    assert.equal(p1.sessionsProjected, 1);
    assert.equal(p1.spacesProjected, 1);
    assert.ok(!fs.existsSync(jsonlA));
    const jsonlB = path.join(dataRoot, 'projects', slug, `${sidB}.jsonl`);
    assert.ok(fs.existsSync(jsonlB));
    assert.equal(sha256(jsonlB), origSha);

    // 验证全部 sidecar 均已改名且 JSON ID 字段更新
    assert.ok(fs.existsSync(path.join(dataRoot, 'projects', slug, sidB, 'note.txt')));
    assert.ok(fs.existsSync(path.join(dataRoot, 'projects', slug, `${sidB}.meta.json`)));
    assert.ok(fs.existsSync(path.join(dataRoot, 'workspace', 'sessions', sidB, 'a.txt')));
    assert.ok(fs.existsSync(path.join(dataRoot, 'tasks', sidB, 't.json')));
    assert.ok(fs.existsSync(path.join(dataRoot, 'file-history', sidB, 'h.txt')));
    assert.ok(fs.existsSync(path.join(dataRoot, 'plans', sidB, 'p.md')));
    assert.ok(fs.existsSync(path.join(dataRoot, 'changes-detail', sidB, 'cd.json')));
    assert.ok(fs.existsSync(path.join(dataRoot, 'user-display', `${sidB}.json`)));
    const artIdx = JSON.parse(fs.readFileSync(path.join(dataRoot, 'artifact-index', `${sidB}.json`), 'utf8'));
    assert.equal(artIdx.artifacts[0].uri, `agent:///${sidB}/tasks/${sidB}`);
    assert.equal(artIdx.artifacts[0]._meta.ownerConversationId, sidB);
    const chgIdx = JSON.parse(fs.readFileSync(path.join(dataRoot, 'changes-index', `${sidB}.json`), 'utf8'));
    assert.equal(chgIdx.changes[0].conversationId, sidB);
    assert.equal(chgIdx.changes[0].id, `${sidB},req1`);
    const spHist = JSON.parse(fs.readFileSync(path.join(dataRoot, 'space-history', 'conversations', `${sidB}.json`), 'utf8'));
    assert.equal(spHist.sessionId, sidB);
    assert.equal(spHist.spaceIdHistory[0].spaceId, spB);
    const spSpaceHist = JSON.parse(fs.readFileSync(path.join(dataRoot, 'space-history', 'spaces', `${spB}.json`), 'utf8'));
    assert.equal(spSpaceHist.spaceId, spB);

    // 验证 UI 缓存
    assert.ok(!fs.existsSync(path.join(dataRoot, UID_B, 'sidebar-list-snapshot.json')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataRoot, UID_B, 'startup-route.json'), 'utf8')).path, `/conversation/${sidB}`);
    const scopedB = path.join(dataRoot, 'storage', `user-${UID_B}-personal`, 'scoped', 'hash1');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(scopedB, 'conversation-list.json'), 'utf8'))['space-order:v1'], [`space:${spB}`]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(scopedB, 'conversationContextUsage.json'), 'utf8'))[sidB].used, 42);

    // 验证新建会话在 B 下创建后切回 A 自动纳管，同时验证 sidB -> sidA 完整还原
    const newInB = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const dbB = new DatabaseSync(dbPath);
    assert.equal(dbB.prepare('SELECT user_id FROM sessions WHERE id = ?').get(sidB).user_id, UID_B);
    assert.equal(dbB.prepare('SELECT space_id FROM sessions WHERE id = ?').get(sidB).space_id, spB);
    assert.equal(dbB.prepare('SELECT session_id FROM session_usage').get().session_id, sidB);
    assert.equal(dbB.prepare('SELECT user_id FROM session_model_switch_events').get().user_id, UID_B);
    dbB.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(newInB, cwd, UID_B, '新建', null, 'completed', 50, 500, 500, null, 'local', spB);
    dbB.close();
    writeJsonl(dataRoot, slug, newInB, [{ role: 'user', text: 'from B' }]);

    const p2 = ss.projectSwitch({ dataRoot, backupRoot, fromUid: UID_B, toUid: UID_A, accounts, dbPath });
    assert.equal(p2.sessionsProjected, 2);
    assert.ok(fs.existsSync(jsonlA));
    assert.equal(sha256(jsonlA), origSha);
    assert.equal(ss.readSharedSessionSettings(backupRoot).activeUid, UID_A);
    assert.equal(Object.keys(ss.readSharedSessionSettings(backupRoot).sessions).length, 2);

    // 删除摘除测试
    assert.equal(ss.removeDeletedSessions(backupRoot, dataRoot, [sidA]), true);
    assert.equal(Object.keys(ss.readSharedSessionSettings(backupRoot).sessions).length, 1);

    // 切换回独立模式测试
    ss.disableSharedMode({ dataRoot, backupRoot });
    assert.equal(ss.isSharedSessionsMode(backupRoot), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataRoot, ss.ALIASES_FILE_NAME), 'utf8')).groups, []);
  });

  // 测试 3：磁盘改名中途失败自动回滚（不留半成品、DB 不变）
  await test('磁盘改名中途失败完整回滚', ({ dataRoot, backupRoot, dbPath }) => {
    const slug = 'e-Demo-Fail';
    const sidA = '11111111-aaaa-4aaa-8aaa-111111111111';
    const sidB = '22222222-bbbb-4bbb-8bbb-222222222222';
    const db = new DatabaseSync(dbPath);
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(sidA, 'E:\\Demo\\Fail', UID_A, '回滚测试', null, 'completed', 1, 1, 1, null, 'local', null);
    db.close();
    const fpA = writeJsonl(dataRoot, slug, sidA, [{ role: 'user', text: 'x' }]);
    fs.mkdirSync(path.join(dataRoot, 'user-display'), { recursive: true });
    fs.writeFileSync(path.join(dataRoot, 'user-display', `${sidA}.json`), '{}', 'utf8');
    fs.mkdirSync(path.join(dataRoot, 'tasks', sidA), { recursive: true });
    fs.writeFileSync(path.join(dataRoot, 'tasks', sidA, 'a.txt'), '1', 'utf8');

    ss.writeSharedSessionSettings(backupRoot, {
      version: 1, mode: 'shared', activeUid: UID_A, memberUids: [UID_A, UID_B],
      sessions: { ss_1: { ids: { [UID_A]: sidA, [UID_B]: sidB } } }, spaces: {},
    });

    assert.throws(() => ss.projectSwitch({
      dataRoot, backupRoot, fromUid: UID_A, toUid: UID_B, accounts, dbPath,
      options: { failAfterFileRenameCount: 2 },
    }), /模拟改名中途失败/);

    assert.ok(fs.existsSync(fpA));
    assert.ok(fs.existsSync(path.join(dataRoot, 'user-display', `${sidA}.json`)));
    assert.ok(fs.existsSync(path.join(dataRoot, 'tasks', sidA, 'a.txt')));
    assert.equal(fs.existsSync(path.join(backupRoot, ss.JOURNAL_FILE_NAME)), false);
    const db2 = new DatabaseSync(dbPath, { readOnly: true });
    assert.equal(db2.prepare('SELECT user_id FROM sessions WHERE id = ?').get(sidA).user_id, UID_A);
    db2.close();
  });

  // 测试 4：WAL journal 崩溃自愈（stage='files' 与 stage='db'）
  await test('WAL journal 崩溃自愈：files 回滚与 db 补提交', ({ dataRoot, backupRoot, dbPath }) => {
    const slug = 'e-Demo-Crash';
    const sidA = '33333333-aaaa-4aaa-8aaa-333333333333';
    const sidB = '44444444-bbbb-4bbb-8bbb-444444444444';
    const db = new DatabaseSync(dbPath);
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(sidA, 'E:\\Demo\\Crash', UID_A, '崩溃测试', null, 'completed', 1, 1, 1, null, 'local', null);
    db.close();
    const fpA = writeJsonl(dataRoot, slug, sidA, [{ role: 'user', text: 'hello' }]);
    const fpB = path.join(dataRoot, 'projects', slug, `${sidB}.jsonl`);

    // 4a. stage='files'：模拟改名了一半就崩溃
    fs.renameSync(fpA, fpB);
    fs.writeFileSync(path.join(backupRoot, ss.JOURNAL_FILE_NAME), JSON.stringify({
      version: 1, stage: 'files', fromUid: UID_A, toUid: UID_B,
      movedRecords: [{ src: fpA, dst: fpB }], sidecarBackups: [],
    }), 'utf8');
    const r1 = ss.recoverInterruptedSwitch({ dataRoot, backupRoot, dbPath });
    assert.equal(r1.recovered, true);
    assert.equal(r1.stage, 'files');
    assert.ok(fs.existsSync(fpA));
    assert.ok(!fs.existsSync(fpB));

    // 4b. stage='db'：模拟磁盘全改完但 DB 还没提交就崩溃
    fs.renameSync(fpA, fpB);
    const nextState = {
      version: 1, mode: 'shared', activeUid: UID_B, memberUids: [UID_A, UID_B],
      sessions: { ss_1: { ids: { [UID_A]: sidA, [UID_B]: sidB } } }, spaces: {},
    };
    fs.writeFileSync(path.join(backupRoot, ss.JOURNAL_FILE_NAME), JSON.stringify({
      version: 1, stage: 'db', fromUid: UID_A, toUid: UID_B,
      movedRecords: [{ src: fpA, dst: fpB }], sidecarBackups: [],
      sessionPairs: [{ fromId: sidA, toId: sidB, spaceId: null }], spacePairs: [], nextState,
    }), 'utf8');
    const r2 = ss.recoverInterruptedSwitch({ dataRoot, backupRoot, dbPath });
    assert.equal(r2.recovered, true);
    assert.equal(r2.stage, 'db');
    assert.equal(r2.committedDb, true);
    const db2 = new DatabaseSync(dbPath, { readOnly: true });
    assert.equal(db2.prepare('SELECT user_id FROM sessions WHERE id = ?').get(sidB).user_id, UID_B);
    db2.close();
    assert.equal(ss.readSharedSessionSettings(backupRoot).activeUid, UID_B);
  });

  // 测试 5：异步预演/开启 + autoCopy 精确版本快路径与分叉登记簿绕过保护
  await test('异步预演与快路径：精确版本命中合并、分叉登记簿强制回落双留', async ({ dataRoot, backupRoot, dbPath }) => {
    const slug = 'e-Demo-Fast';
    const cwd = 'E:\\Demo\\Fast';
    const ssFastA = '50000000-0000-4000-8000-000000000001';
    const ssFastB = '60000000-0000-4000-8000-000000000001';
    const ssDivA = '50000000-0000-4000-8000-000000000002';
    const ssDivB = '60000000-0000-4000-8000-000000000002';

    const db = new DatabaseSync(dbPath);
    const ins = db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
    ins.run(ssFastA, cwd, UID_A, '快路径会话', null, 'completed', 10, 100, 100, null, 'local', null);
    ins.run(ssFastB, cwd, UID_B, '快路径会话', null, 'completed', 10, 100, 100, null, 'local', null);
    ins.run(ssDivA, cwd, UID_A, '分叉登记会话', null, 'completed', 20, 200, 200, null, 'local', null);
    ins.run(ssDivB, cwd, UID_B, '分叉登记会话', null, 'completed', 20, 200, 200, null, 'local', null);
    db.close();

    // 快路径对：两侧 jsonl 字节数一致且版本串精确匹配
    writeJsonl(dataRoot, slug, ssFastA, [{ role: 'user', text: 'same' }, { role: 'assistant', text: 'reply' }]);
    writeJsonl(dataRoot, slug, ssFastB, [{ role: 'user', text: 'same' }, { role: 'assistant', text: 'reply' }]);
    // 登记在 session-diverged.json 中的对：即使版本串匹配也必须回落完整快照并识别为真分叉双留
    writeJsonl(dataRoot, slug, ssDivA, [{ role: 'user', text: 'base' }, { role: 'assistant', text: 'ans-A' }]);
    writeJsonl(dataRoot, slug, ssDivB, [{ role: 'user', text: 'base' }, { role: 'assistant', text: 'ans-B' }]);

    const rev = (id, uid, ts, title) => JSON.stringify([id, uid, ts, ts, 'completed', title, '']);
    const metaAutoCopy = {
      sessionIndex: {
        [UID_A]: { [ssFastA]: 'lin-fast', [ssDivA]: 'lin-div' },
        [UID_B]: { [ssFastB]: 'lin-fast', [ssDivB]: 'lin-div' },
      },
      sessions: {
        'lin-fast': { members: [{ uid: UID_A, id: ssFastA }, { uid: UID_B, id: ssFastB }] },
        'lin-div': { members: [{ uid: UID_A, id: ssDivA }, { uid: UID_B, id: ssDivB }] },
      },
      copies: {
        [JSON.stringify(['lin-fast', UID_B])]: {
          targetId: ssFastB,
          sourceRevision: rev(ssFastA, UID_A, 100, '快路径会话'),
          targetRevision: rev(ssFastB, UID_B, 100, '快路径会话'),
        },
        [JSON.stringify(['lin-div', UID_B])]: {
          targetId: ssDivB,
          sourceRevision: rev(ssDivA, UID_A, 200, '分叉登记会话'),
          targetRevision: rev(ssDivB, UID_B, 200, '分叉登记会话'),
        },
      },
    };
    fs.writeFileSync(path.join(backupRoot, 'session-diverged.json'), JSON.stringify({
      version: 1,
      entries: {
        'lin-div': {
          lineageId: 'lin-div',
          sourceUid: UID_A,
          targetUid: UID_B,
          sourceId: ssDivA,
          targetId: ssDivB,
          detectedAt: 200,
        },
      },
    }), 'utf8');

    const syncCache = new Map();
    const pv = await ss.previewEnableSharedModeAsync({
      dataRoot, backupRoot, currentUid: UID_A, accounts, metaAutoCopy, dbPath, syncCache,
    });
    assert.equal(pv.paired, 1);
    assert.equal(pv.conflictsKeptBoth, 1);
    assert.equal(pv.kept, 3);
    assert.equal(pv.unique, 0);

    const res = await ss.enableSharedModeAsync({
      dataRoot, backupRoot, currentUid: UID_A, accounts, metaAutoCopy, confirmed: true, dbPath, syncCache,
    });
    assert.equal(res.ok, true);
    const db2 = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db2.prepare("SELECT id, user_id FROM sessions WHERE transport = 'local'").all();
    assert.equal(rows.length, 3);
    assert.ok(rows.every((r) => r.user_id === UID_A));
    db2.close();
  });

  console.log(`\n全部通过：${passed} 项共享会话回归`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
