#!/usr/bin/env node
/**
 * keepWork 源码不变量校验
 *
 * 用途：keepWork 官方更新/重装会整包覆盖 scripts/，可能把本仓库的自有修复
 *       静默冲掉。更新后跑一次本脚本，立刻知道哪几处修复丢了。
 *
 * 用法：
 *   node tools/verify-sources.js            # 人类可读
 *   node tools/verify-sources.js --json     # 机器可读（CI / 脚本调用）
 *
 * 退出码：全部通过 0；有缺失 1；文件不存在 2。
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCRIPTS = path.join(ROOT, 'scripts');

/**
 * 每条规则锁定一处「必须存在」的修复特征。
 * id      —— 稳定标识，脚本与文档共用
 * file    —— 相对 scripts/ 的路径
 * needle  —— 必须出现的源码片段（区分大小写，容忍 CRLF）
 * min     —— 最少出现次数，默认 1
 * title   —— 人类可读标题
 * why     —— 丢失后的后果
 */
const RULES = [
  {
    id: 'lib-versioned-layout',
    file: 'lib.js',
    needle: 'const versionsDir',
    title: '版本化布局取钥（WorkBuddy 5.12+）',
    why: '取钥失败，账号额度/会话同步全线不可用',
  },
  {
    id: 'lib-credential-acl',
    file: 'lib.js',
    needle: 'icacls',
    title: '凭据文件 ACL 收紧',
    why: '凭据文件对同机其他用户可读',
  },
  {
    id: 'lib-lineage-exclusive',
    file: 'lib.js',
    needle: 'function supersedeOtherMembers',
    title: 'lineage 成员互斥',
    why: '同一账号在一条 lineage 下重新分叉，重复会话复发',
  },
  {
    id: 'daemon-log-redaction',
    file: 'daemon.js',
    needle: 'function redactDiagnosticText',
    title: '诊断日志脱敏',
    why: 'wbSeedToken / COS 签名明文落盘',
  },
  {
    id: 'daemon-credit-force',
    file: 'daemon.js',
    needle: 'async function syncCurrentCreditUsage(uid, accessToken, options = {})',
    title: '额度强制同步（后端）',
    why: '面板打开时读数仍受 15s 节流，显示旧余额',
  },
  {
    id: 'daemon-credit-live-settle-day',
    file: 'daemon.js',
    needle: 'LIVE_CREDIT_USAGE.settle(uid, dayRecords)',
    min: 2,
    title: '实时额度用当天全量账本结算（防重复计数虚高）',
    why: '增量里不再带回已消费的账本记录，done 晚到时 pending 挂到 TTL，今日已使用虚高',
  },
  {
    id: 'store-credit-day-records',
    file: 'credit-usage-store.js',
    needle: 'async function listUsageRecordsForUid(uid, date)',
    title: '按天读取全量账本原始记录（结算数据源）',
    why: 'settle 拿不到 requestTime / agentPurpose，无法撤掉已进账的实时额度',
  },
  {
    id: 'inject-credit-done-explicit-start',
    file: 'inject.js',
    needle: "sendLiveCredit('done', creditLiveState.value, creditLiveState.startedAt)",
    title: 'done 上报绑定本轮 startedAt（防跨轮幽灵额度）',
    why: '上一轮 done 被新一轮覆盖后永远停在 running，叠加到账本造成虚高',
  },
  {
    id: 'live-credit-free-conversation-settle',
    file: 'credit-live-usage.js',
    needle: 'function isFreeConversationRecord(record)',
    title: '0 积分的真实对话记录兜底结算 running（免费模型不虚增今日已使用）',
    why: '免费模型 footer 仍显示等价消耗，done 丢失时 pending 挂到 TTL，今日已使用凭空多出积分',
  },
  {
    id: 'live-credit-running-covered-by-ledger',
    file: 'credit-live-usage.js',
    needle: 'const covered = buckets.concat(freeBuckets);',
    title: '账本已记本轮时撤掉 running 估值（官方实时落账，再叠加就是重复计数）',
    why: '只有 done 才结算会放任「账本已含本轮 + 实时估值」相加，2026-12-12 面板比账本多出 3.27',
  },
  {
    id: 'inject-fab-click-rehome-panel',
    file: 'inject.js',
    needle: 'setOpen(true, { fromFab: true })',
    title: '点击悬浮球打开时面板贴回悬浮球周边',
    why: '记忆坐标仍可用但远离悬浮球时，弹窗出现在与悬浮窗无关的位置',
  },
  {
    id: 'lib-lineage-superseded',
    file: 'lib.js',
    needle: 'member.superseded === true',
    min: 2,
    title: 'superseded 成员排除出同步候选',
    why: '历史重复成员被当作同步候选，继续分支',
  },
  {
    id: 'daemon-lineage-reuse',
    file: 'daemon.js',
    needle: 'const liveTargetMembers = getAutoCopySessionMembers',
    title: '内容冲突时复用既有成员（不新建副本）',
    why: '持久冲突的会话对每切换一次就多一个副本',
  },
  {
    id: 'session-sync-rebind',
    file: 'session-sync.js',
    needle: 'stale expectation',
    title: 'rebind 期 hash 期望修正',
    why: '活跃会话同步时报「校验失败」并重试空转',
  },
  {
    id: 'inject-credit-poll',
    file: 'inject.js',
    needle: '20s 轮询重新拉取',
    title: '额度面板 20s 轮询（前端）',
    why: '面板停留时不刷新，用量滞后',
  },
  {
    id: 'credit-grants-parse',
    file: 'credit-grants.js',
    needle: 'function extractCreditGrants',
    title: '积分领取时刻/发放记录解析',
    why: '积分只显示到期时间，获取曲线无数据源',
  },
  {
    id: 'daemon-credit-grants-api',
    file: 'daemon.js',
    needle: "'/api/credit-grants'",
    title: '积分获取曲线接口',
    why: '用量统计拿不到发放记录，无法叠加获取曲线',
  },
  {
    id: 'inject-credit-grant-curve',
    file: 'inject.js',
    needle: 'creditTrendState.compare',
    title: '获取/消耗双曲线叠加',
    why: '用量统计只画消耗，看不到差额（剩余）来源',
  },
  {
    id: 'daemon-switch-conflict-gate',
    file: 'daemon.js',
    needle: 'assertNoAccountSwitchConflict',
    min: 2,
    title: '切换账号的会话分叉硬闸门',
    why: '带分叉切号会覆盖一侧内容，且没有任何提示',
  },
  {
    id: 'inject-switch-conflict-gate',
    file: 'inject.js',
    needle: 'requestAccountSwitch(',
    min: 5,
    title: '切换入口统一走冲突闸门（前端）',
    why: '某个入口绕开闸门后，冲突仍会被静默忽略',
  },
  {
    id: 'space-merge-three-way',
    file: 'session-space-sync.js',
    needle: 'function mergePair(',
    title: '分组三向合并（base/ours/theirs）',
    why: '分组退化成单向覆盖，目标账号的改名/排序被静默回滚',
  },
  {
    id: 'space-merge-union',
    file: 'session-space-sync.js',
    needle: '只在一侧存在的墓碑不补建',
    title: '分组并集补建（不因对方缺少而删除）',
    why: '对方没有的分组被误删，或已删分组被反复带回来',
  },
  {
    id: 'daemon-space-sync-hook',
    file: 'daemon.js',
    needle: 'syncAccountSpaces(',
    min: 4,
    title: '切号 / 复制 / 迁移 / 手动接口触发分组合并',
    why: '某个入口漏掉合并，副本会掉进「最近」或指向不存在的分组',
  },
  {
    id: 'daemon-space-bind',
    file: 'daemon.js',
    needle: 'sessionTargetSpaceId(',
    min: 3,
    title: '复制与更新时重映射 space_id',
    why: '副本的分组归属与源账号不一致，「分组 / 最近」两边对不上',
  },
  {
    id: 'lifecycle-three-way',
    file: 'session-lifecycle-sync.js',
    needle: 'function planLifecycleMerge(',
    title: '删除/归档/未读三向合并',
    why: '删除与归档退化成单向覆盖，或一直存活的一侧被误判成复活',
  },
  {
    id: 'lifecycle-backup-first',
    file: 'daemon.js',
    needle: 'backupAndDeleteSession(',
    min: 2,
    title: '真删除前必须先备份',
    why: '会话被抹掉后无法恢复（行与文件都不可再生）',
  },
  {
    id: 'lifecycle-pending-gate',
    file: 'daemon.js',
    needle: 'pendingDelete',
    min: 3,
    title: '真删除需显式确认（默认只登记待删）',
    why: '历史删除差异会在首次同步时被静默批量抹掉',
  },
  {
    id: 'delete-backup-module',
    file: 'session-delete-backup.js',
    needle: 'function createDeleteBackup(',
    title: '删除备份模块（行 + 文件 + 清单）',
    why: '备份结构丢失后，恢复接口拿到的是不完整数据',
  },
  {
    id: 'delete-backup-retention',
    file: 'session-delete-backup.js',
    needle: 'expiresAt',
    min: 2,
    title: '删除备份 30 天保留与过期清理',
    why: '备份永久堆积占满磁盘，或未到期就被清掉',
  },
  {
    id: 'delete-backup-prune-timer',
    file: 'daemon.js',
    needle: 'pruneDeleteBackupsNow(',
    min: 2,
    title: '删除备份启动 + 每日清理',
    why: '过期备份不会自动消失，30 天窗口形同虚设',
  },
  {
    id: 'session-reconcile-sweep',
    file: 'daemon.js',
    needle: 'reconcileSessionSets(',
    min: 4,
    title: '切号后 + 定时双向补齐会话集合',
    why: '运行中结束的会话永远补不到另一侧，两侧列表长期不一致',
  },
  {
    id: 'session-purge-api',
    file: 'daemon.js',
    needle: 'purgeSoftDeletedSessions(',
    min: 2,
    title: '孤立软删除行全量清理（先备份）',
    why: '软删除行与文件长期占空间，且真删除语义不成立',
  },
  {
    id: 'divergence-suppress',
    file: 'daemon.js',
    needle: 'suppressDivergence(',
    min: 4,
    title: '分叉处理后抑制重复登记（防「处理完仍显示冲突」）',
    why: '处理完下一轮 auto-copy 又重新登记冲突，切号闸门永远拦，用户反复处理无效',
  },
  {
    id: 'divergence-suppress-gate',
    file: 'daemon.js',
    needle: 'isDivergenceSuppressed(',
    min: 2,
    title: '抑制表在登记与上报两处生效',
    why: '只抑制登记不上报，或只上报不抑制，都会让已处理的冲突继续卡住切换',
  },
  {
    id: 'inject-busy-ignore-hydrating',
    file: 'inject.js',
    needle: 'ignoreHydrating',
    min: 3,
    title: '按会话判定忙碌时忽略 hydrating（历史恢复）',
    why: '处理冲突要读会话必然触发 hydrating，被算作 busy 后处理永远失败，登记簿清不掉',
  },
  {
    id: 'inject-ws-key-normalized',
    file: 'inject.js',
    needle: 'sessionWsKey(s)',
    min: 3,
    title: '面板分组键按归一化路径（正/反斜杠不拆成两个空间）',
    why: '同一目录两种斜杠写法会被拆成两个「空间」，两侧分组看起来不一致（实测 8 个目录）',
  },
  {
    id: 'inject-delete-backup-panel',
    file: 'inject.js',
    needle: 'wbs-bk-',
    min: 12,
    title: '删除备份在会话面板可见、可搜索、可恢复',
    why: '备份此前只有 CLI 入口，用户在面板里看不到删过什么、还能不能救回',
  },
  {
    id: 'inject-session-search',
    file: 'inject.js',
    needle: 'wbs-sess-search',
    min: 8,
    title: '会话面板有搜索（标题 + 工作目录）',
    why: '95+ 条会话没有搜索只能肉眼翻，是「不方便」的首要来源',
  },
  {
    id: 'inject-session-account-dot',
    file: 'inject.js',
    needle: 'accountDotHtml',
    min: 2,
    title: '每行显示账号标记（跨账号可辨认）',
    why: '跨账号查看时行内看不出属于哪个账号，两侧差异无法定位',
  },
  {
    id: 'inject-session-groupby',
    file: 'inject.js',
    needle: 'data-groupby',
    min: 3,
    title: '会话列表支持按空间/时间/账号分组',
    why: '只有「空间」一种分组，无法按「最近在做什么」或「哪个账号」组织',
  },
  {
    id: 'inject-conflict-sticky-alert',
    file: 'inject.js',
    needle: 'wbs-sess-alert',
    min: 6,
    title: '冲突待办 sticky 常驻列表顶部',
    why: '冲突只藏在工具栏小按钮里，容易被忽略而卡住切换',
  },
  {
    id: 'inject-panel-window',
    file: 'inject.js',
    needle: 'wbs-resize-handle',
    min: 3,
    title: '面板可拖拽 / 拉伸 / 最大化 / 记住尺寸',
    why: '面板此前写死右下角 720x650，既不能移动也不能拉伸',
  },
  {
    id: 'inject-panel-fixed-viewport',
    file: 'inject.js',
    needle: "'.wbs-panel{position:fixed;",
    min: 1,
    title: '面板用 fixed 相对视口定位',
    why: '用 absolute 时 left/top 相对 .wbs-root 偏移点算，拖拽方向完全反了',
  },
  {
    id: 'inject-panel-no-drag-app-region',
    file: 'inject.js',
    needle: '-webkit-app-region:no-drag;app-region:no-drag',
    min: 2,
    title: '面板与浮层显式声明 app-region:no-drag（防宿主顶栏拖拽区拦截点击）',
    why: '宿主顶栏与菜单栏带 app-region:drag，默认 none 的高 z-index 浮层无法穿透挖空，面板贴近顶部时右上角缩放/关闭按钮完全点不动',
  },
  {
    id: 'inject-modal-not-tiny',
    file: 'inject.js',
    needle: "'.wbs-modal{width:420px",
    min: 1,
    title: '子弹窗基础宽度 420px（不再是 300px）',
    why: '300px 连一行完整中文说明都放不下，子弹窗比面板还小',
  },
  {
    id: 'sync-transcript-local-refs',
    file: 'session-sync.js',
    needle: 'RECORD_LOCAL_REF_KEYS',
    min: 2,
    title: '消息指纹忽略本机记录 uuid / 外键（防假冲突）',
    why: '两账号副本各自续写后同一段内容会拿到不同记录 id，旧算法判「内容已分叉」，用户看到两侧消息一模一样却必须二选一',
  },
  {
    id: 'sync-artifact-identity-path',
    file: 'session-sync.js',
    needle: 'normalizeArtifactIdentityPath',
    min: 2,
    title: '产物索引身份按真实路径归一（file-changes:// 与 file:/// 视为同一文件）',
    why: '同一文件被两侧不同工具记成不同类型，身份分裂 → 每次同步都报「各有独有产物」的内容冲突',
  },
  {
    id: 'sync-artifact-not-conflict',
    file: 'session-sync.js',
    needle: '产物索引的差异永远不是「对话分叉」',
    title: '产物索引差异不再判为内容冲突',
    why: '回退成冲突会让「两侧消息完全一致」再次弹出冲突处理，用户无从判断',
  },
  {
    id: 'daemon-divergence-selfheal',
    file: 'daemon.js',
    needle: 'divergenceStillDiverged',
    min: 2,
    title: '登记簿自愈（两侧已一致就摘掉条目）',
    why: '历史/假冲突条目没有时间上限地拦住切号，表现为「每次切号都弹冲突」',
  },
  {
    id: 'inject-session-row-open',
    file: 'inject.js',
    needle: 'openSessionRow',
    min: 2,
    title: '会话列表点击打开对应会话',
    why: '点击会话行毫无反应，用户以为面板坏了，只能去宿主侧栏翻',
  },
  {
    id: 'inject-message-nav-verify',
    file: 'inject.js',
    needle: 'verifyScroll',
    min: 3,
    title: '消息导航点击后复核滚动结果（scrollToMessage 会假成功）',
    why: '宿主对未渲染消息返回 true 却不滚动，表现为「点索引条毫无反应」且没有任何提示',
  },
  {
    id: 'inject-message-nav-retry',
    file: 'inject.js',
    needle: 'scheduleSyncRetry',
    min: 2,
    title: '消息导航绑定失败自动重试（注入后不会整条消失到下次切会话）',
    why: '注入瞬间页面骨架未就绪时 sync 空跑一次就再也不会回来',
  },
  {
    id: 'inject-message-nav-row-clamp',
    file: 'inject.js',
    needle: 'wbs-message-nav-row-text',
    min: 2,
    title: '消息导航浮层两行预览（内层 span + line-clamp）',
    why: '单行 30px 只显示十几个字，长提示词全被省略号吞掉，用户认不出是哪一轮',
  },
  {
    id: 'inject-message-nav-locate',
    file: 'inject.js',
    needle: 'locateTurnNode',
    min: 3,
    title: '消息导航自己把目标帧滚出来（宿主锚点对未渲染消息无效）',
    why: '长会话里 scrollToMessage 返回 true 却不滚动，点索引条只弹一句「找不到」',
  },
  {
    id: 'inject-message-nav-prefetch',
    file: 'inject.js',
    needle: 'historyPrefetch',
    min: 6,
    title: '进入会话自动补齐历史消息（loadMoreRequests 分页预取）',
    why: '宿主默认只给最后几条，索引条只有一两个站点、跳转还要边跳边加载',
  },
  {
    id: 'inject-conflict-wizard',
    file: 'inject.js',
    needle: 'wbs-wiz-',
    min: 20,
    title: '冲突解决向导（共同祖先 / 逐条选择 / 结果预览）',
    why: '只能整边二选一，用户看不清差异就盲选，容易丢内容',
  },
  {
    id: 'sync-diff-transcript',
    file: 'session-sync.js',
    needle: 'diffTranscript',
    min: 2,
    title: '逐条差异计算（向导数据来源）',
    why: '向导需要共同前缀与两侧独有记录，否则无法逐条选择',
  },
  {
    id: 'daemon-divergence-diff-api',
    file: 'daemon.js',
    needle: 'describeDivergenceDiff',
    min: 2,
    title: '向导差异接口（只读）',
    why: '前端拿不到逐条差异，向导无法工作',
  },
  {
    id: 'inject-host-event-isolation',
    file: 'inject.js',
    needle: 'isolateHostEvents',
    min: 2,
    title: '面板内事件不再冒泡到宿主（防点击穿透）',
    why: '宿主在 document 上的全局监听会响应面板内点击，表现为「点面板却穿透到 WorkBuddy」',
  },
  {
    id: 'inject-fab-free-position',
    file: 'inject.js',
    needle: 'wbs-fab-position-v4-',
    min: 1,
    title: '悬浮球可任意放置（right+bottom 双坐标持久化）',
    why: '释放后强制吸回右边缘，用户无法把它停在顺手的位置',
  },
  {
    id: 'inject-panel-home-anchor',
    file: 'inject.js',
    needle: 'function panelGeometryUsable',
    min: 1,
    title: '面板记忆坐标不可用时贴回悬浮球（双屏切单屏）',
    why: '屏幕变小后旧坐标会只剩一条窄边卡在窗口边上，露出来的正好是品牌按钮，既读不到也拖不动',
  },
  {
    id: 'inject-rate-limit-live-uid',
    file: 'inject.js',
    needle: 'function acReportingUid',
    min: 1,
    title: '模型限制上报使用「此刻」的当前账号',
    why: '缓存首个 uid 后，切换账号会把新账号的限流记录记到上一个账号头上（多账号串账）',
  },
  {
    id: 'store-rate-limit-per-account',
    file: 'credit-usage-store.js',
    needle: "return { saved: false, reason: 'older-than-existing'",
    min: 1,
    title: '模型限制按账号独立存储，且不缩短已记录的解封时间',
    why: '跨账号「重复上报」判定会吞掉第二个账号的标识；更早的解封时间覆盖会把真正限制时间缩短',
  },
  {
    id: 'inject-rate-limit-healthy-clear',
    file: 'inject.js',
    needle: 'function acRecordHealthyModel',
    min: 1,
    title: '同一模型跑通了就清掉旧限制标识（正向证据）',
    why: '一次瞬时 6004 会被记成「解封 8 小时后」，可用户 18 秒后就成功用了同一模型，标识却一直挂着',
  },
  {
    id: 'daemon-task-flag-align',
    file: 'daemon.js',
    needle: 'async function alignSessionTaskFlags',
    min: 1,
    title: '任务会话标记（is_playground）跨账号对齐',
    why: '同一会话在一侧落进「最近」、另一侧落在分组里，两边侧边栏长期不一致',
  },
  {
    id: 'daemon-task-flag-in-space-sync',
    file: 'daemon.js',
    needle: 'alignSessionTaskFlags(a, b)',
    min: 1,
    title: '任务标记对齐挂在分组合并链路上（切号/复制/巡检都会跑）',
    why: '只在手动接口里对齐，日常切号与 15 分钟巡检都不会自动收敛',
  },
  {
    id: 'attr-sync-plan',
    file: 'session-attr-sync.js',
    needle: 'function planTaskFlagAlign',
    min: 1,
    title: '任务标记三向合并（基线 + 非任务优先）',
    why: '直接按一侧覆盖会把用户新标的任务会话静默改回去',
  },
  {
    id: 'automation-read-cache',
    file: 'automation.js',
    needle: 'readCache.get(file)',
    min: 1,
    title: '自动化任务读缓存（按 mtime+size 失效，写后清缓存）',
    why: '1s 调度 + 2.5s 轮询会每秒读盘解析约 1.4 次同一份 automations.json',
  },
  {
    id: 'automation-read-cache-clone',
    file: 'automation.js',
    needle: 'return clone(cached.tasks);',
    min: 1,
    title: '读缓存返回副本（防调用方原地修改污染缓存）',
    why: 'daemon 里有 allTasks[i]=… / task.enabled=… 原地修改，共享引用会让缓存变脏',
  },
  {
    id: 'inject-automation-poll-gate',
    file: 'inject.js',
    needle: 'function canRefreshAutomations()',
    min: 1,
    title: '自动化面板轮询门控（面板关闭/后台/切走时不请求）',
    why: 'pane 懒构建且永不销毁，无门控会整个应用生命周期每 2.5s 请求并重建列表',
  },
  {
    id: 'inject-automation-signature',
    file: 'inject.js',
    needle: 'automationListSignature',
    min: 2,
    title: '自动化列表按签名比对，数据未变不重建 DOM',
    why: '每 2.5s 全量 innerHTML 重建会打断键盘焦点、hover 与按下态',
  },
  {
    id: 'inject-session-copy-label-single',
    file: 'inject.js',
    needle: 'function sessionCopyAccountLabel(uid, fallbackName) {',
    max: 1,
    title: '会话复制账号名函数只定义一次（防同作用域重复定义互相覆盖）',
    why: '同一 IIFE 内定义两次时后者静默覆盖前者，改被覆盖的那份不报错也不生效',
  },
  {
    id: 'checkin-issuer-single-source',
    file: 'checkin-result.js',
    needle: "const { tokenIssuerOrigin } = require('./lib.js');",
    min: 1,
    title: '签到 issuer 解析复用 lib.js（同一概念单一真源）',
    why: '两份实现返回值与归一化规则不同，安全判定会各自演化',
  },
  {
    id: 'checkin-no-local-issuer',
    file: 'checkin-result.js',
    needle: 'function tokenIssuerOrigin(accessToken) {',
    max: 0,
    title: '签到模块不再自带 issuer 解析副本',
    why: '自带副本会与 lib.js 的 normalizeAuthDomain 语义分叉',
  },
  {
    id: 'port-files-single-source',
    file: 'ui-port.js',
    needle: 'function writeCdpPortFile(file, port, options = {})',
    min: 1,
    title: '端口文件读写集中在 ui-port.js（daemon 与 win-launcher 共用）',
    why: '两侧各自实现已出现签名漂移：一个返回布尔、一个没有，一个返回 null、一个 0',
  },
  {
    id: 'wait-exit-default-timeout',
    file: 'win-launcher.js',
    needle: 'async function waitForWorkBuddyExit(timeoutMs = 10000, binary = null) {',
    min: 1,
    title: 'waitForWorkBuddyExit 必须有默认超时',
    why: '缺省时 Date.now()+undefined=NaN，循环一次都不执行，等于「不等待」',
  },
  {
    id: 'mac-package-session-sync',
    file: 'build-mac-dmg.sh',
    needle: 'session-lifecycle-sync.js',
    min: 1,
    title: 'mac 打包清单含会话同步家族（枚举式清单会漂移）',
    why: 'daemon 顶层 require 这些模块，漏了会在 macOS 安装后 MODULE_NOT_FOUND',
  },
  {
    id: 'mac-package-credit',
    file: 'build-mac-dmg.sh',
    needle: 'credit-grants.js',
    min: 1,
    title: 'mac 打包清单含额度模块',
    why: 'credit-grants / credit-live-usage 是 daemon 顶层依赖，漏了 mac 启动即崩',
  },
  {
    id: 'no-dead-plist-require',
    file: 'daemon.js',
    needle: "require('./plist-reader.js')",
    max: 0,
    title: '不得 require 不存在的 plist-reader.js',
    why: '该文件仓库内不存在，require 必抛异常；结果变量也从未使用（死代码）',
  },
  {
    id: 'api-token-empty-guard',
    file: 'daemon.js',
    needle: 'if (!expected.length) return false;',
    min: 1,
    title: '空 API token 一律拒绝（timingSafeEqual 对两个空 Buffer 返回 true）',
    why: '若 loadApiToken 意外返回空串，鉴权会变成「任何请求都通过」',
  },
  {
    id: 'automation-run-log-cap',
    file: 'daemon.js',
    needle: 'run.logs.length >= 500',
    min: 1,
    title: '自动化运行日志有上限（500 条，保留最近）',
    why: '任务可 retry / 按账号循环，无上限会持续涨 daemon 内存并撑大面板渲染',
  },
  {
    id: 'profiles-auth-file-migration',
    file: 'profiles.js',
    needle: 'function resolveAuthFile',
    min: 1,
    title: '登录凭据位跟随官方迁移（5.13.0 起 <dataRoot>/auth，旧的扩展目录仅兜底）',
    why: '读旧文件会把另一个账号当成「当前」：切换按钮挂到当前账号上、点了切换静默无效',
  },
  {
    id: 'lib-switch-write-readback',
    file: 'lib.js',
    needle: '切换未生效：写入后读回的账号是',
    min: 1,
    title: '切换写完登录文件后读回核对 uid',
    why: '写入成功但官方不读该文件时，旧实现只打一行「已切换」，用户看到的是没反应',
  },
  {
    id: 'lib-logout-marker-param',
    file: 'lib.js',
    needle: "if (fs.existsSync(marker)) throw new Error('标记仍然存在');",
    min: 1,
    title: '清理退出标记后校验的是本次目标文件（不是全局 AUTH_FILE）',
    why: '传了自定义 file 时旧的校验读错路径，可能误报「标记仍然存在」',
  },
  {
    id: 'lib-brand-migration',
    file: 'lib.js',
    needle: 'migratePreviousBrandDataDir(dataDir, log);',
    min: 1,
    title: '旧品牌数据目录一次性导入（WorkDaddy → keepWork）',
    why: '老用户升级后账号、额度账本、会话备份全留在旧目录，界面上看起来是「数据全没了」',
  },
  {
    id: 'process-boundary-versioned-app',
    file: 'windows-process-boundary.js',
    needle: 'function workBuddyInstallRoot',
    min: 1,
    title: '进程边界识别 5.13+ versions/<ver>/<名字>-app.exe',
    why: '只认安装根 stub 时，宿主已运行会被当成没启动，keepWork 被单实例锁吞掉后空等 60 秒',
  },
  {
    id: 'win-launcher-versioned-app',
    file: 'win-launcher.js',
    needle: 'allowVersionedApp: true',
    min: 2,
    title: 'Windows 启动器按版本化主程序识别/重启 WorkBuddy',
    why: '运行中 app 进程识别不到，stop 会跳过旧实例，新 stub 启动后立即 exit=0',
  },
  {
    id: 'win-launcher-versioned-retry',
    file: 'win-launcher.js',
    needle: '启动进程已退出且没有运行实例',
    min: 1,
    title: 'stub 启动后被单实例锁吞掉时快速重试',
    why: '旧实例刚退出时 stub 可能 exit=0 且不留进程，不重试只能等满 CDP 超时',
  },
  {
    id: 'win-launcher-empty-handoff-by-process',
    file: 'win-launcher.js',
    needle: 'const silentHandoff = silentSince > 0 && Date.now() - silentSince >= EMPTY_HANDOFF_SILENT_MS;',
    min: 1,
    title: '空交接检测基于真实进程静默窗口，不只看 exit 事件',
    why: '同步 CIM 查询阻塞事件循环时 stub 的 exit 事件会迟到，仅靠 exit 事件会让重试分支整个 60 秒窗口都不触发',
  },
  {
    id: 'win-launcher-startup-progress',
    file: 'win-launcher.js',
    needle: "writeStartupProgress(8, '正在准备启动端口…');",
    min: 1,
    title: '原生启动路径显示可见进度窗口',
    why: '启动慢时最长等 60 秒且无任何反馈，用户只会认为点了没反应；进度窗口 detached + 超时兜底，不阻塞启动链',
  },
  {
    id: 'win-launcher-stop-lifecycle-caller',
    file: 'win-launcher.js',
    needle: "'--caller-pid', String(process.pid)",
    min: 1,
    title: '启动器请求停止 lifecycle 时声明调用者身份',
    why: '原生 helper 会结束安装目录里的 keepWork.exe，那是启动器的父进程；父进程一死，子进程 stdout 管道断开，Node 以 EPIPE 崩溃，启动停在半路（2026-12-12 首次启动失败）',
  },
  {
    id: 'win-launcher-stdio-epipe-guard',
    file: 'win-launcher.js',
    needle: "stream.on('error', () => {})",
    min: 1,
    title: '标准流挂空 error 监听器，父进程管道断开不致命',
    why: 'Node 对没有监听器的 stream error 会直接退出；父进程用管道转发日志时，父进程被杀就等于启动器被杀',
  },
  {
    id: 'win-launcher-daemon-status-diff',
    file: 'win-launcher.js',
    needle: 'function daemonStatusDifferences(status)',
    min: 1,
    title: 'daemon 不匹配时按字段写入日志',
    why: '只写「身份或版本不匹配」的话，日志停在半路也无从判断是版本、权限还是路径问题',
  },
  {
    id: 'win-launcher-daemon-wait-logging',
    file: 'win-launcher.js',
    needle: '等待后台服务就绪',
    min: 1,
    title: '等待后台服务期间定期写日志',
    why: '以前 60 秒一声不响，只能从「日志停在哪一行」反推卡点',
  },
  {
    id: 'native-stop-lifecycle-caller-chain',
    file: 'windows-native/main.go',
    needle: 'func callerAncestors(',
    min: 1,
    title: '原生 helper 按调用者祖先链排除自身启动链',
    why: '--stop-lifecycle 若不排除调用者，会把刚请求它干活的启动器一起结束',
  },
  {
    id: 'native-terminate-exited-child',
    file: 'windows-native/main.go',
    needle: 'if processHandleSignaled(handle) {',
    min: 1,
    title: '结束多进程宿主时把已退出子进程按成功处理',
    why: 'WorkBuddy 5.13 的 Electron 子进程会随主进程退出；对刚退出的进程调用 TerminateProcess 返回 ERROR_ACCESS_DENIED，误判成权限不足会弹错误码 11 并中断重启（2026-12-15）',
  },
  {
    id: 'native-kill-roots-first',
    file: 'windows-native/main.go',
    needle: 'func rootFirstWorkBuddyMatches(',
    min: 1,
    title: '结束宿主时先杀 stub/主进程再清子进程',
    why: '先杀 gpu/renderer 子进程会被 Electron 立即拉起，且更容易撞上子进程退出竞态',
  },
  {
    id: 'native-elevated-consent-prompt',
    file: 'windows-native/main.go',
    needle: 'func promptElevatedSessionConsent(',
    min: 1,
    title: '首次提权兼容运行弹原生风险确认框并自动记录许可',
    why: '便携包没有安装程序，UAC 关闭的桌面首次运行若只报错退出，用户只能手工敲 --accept-elevated-session（2026-12-15）',
  },
  {
    id: 'native-elevated-consent-multidir',
    file: 'windows-native/main.go',
    needle: 'func mergeElevatedConsent(',
    min: 1,
    title: '提权兼容许可按目录列表保存并兼容旧版单条记录',
    why: '单条许可记录切目录就失效，仓库目录与便携目录来回切换时反复报「无法自动切换到普通用户权限」',
  },
  {
    id: 'win-launcher-dir-switch-confirm',
    file: 'win-launcher.js',
    needle: 'function confirmSwitchDaemonDirectory(',
    min: 1,
    title: '跨目录旧后台服务：原生确认后自动停止并切换',
    why: '原先只抛「请先从原目录停止后台服务」，用户必须自己回旧目录退出；确认后自动 stop-lifecycle 并等待 daemon 消失',
  },
  {
    id: 'win-zip-native-icon-resources',
    file: 'build-win-zip.sh',
    needle: 'go-winres',
    min: 1,
    title: 'Windows 便携包构建先跑 go-winres 生成图标/版本资源',
    why: '不生成 .syso 就打出来的 keepWork.exe 没有图标与版本信息（2026-12-15 用户反馈便携版图标不正确）',
  },
  {
    id: 'win-zip-native-package-mode',
    file: 'build-win-zip.sh',
    needle: '-C "$DIR/scripts/windows-native" build',
    min: 1,
    title: 'Windows 便携包用包模式 go build 链接 .syso',
    why: '文件模式 go build main.go 不会链接同目录的 rsrc_windows_amd64.syso，图标与版本信息会静默丢失',
  },
  {
    id: 'build-go-toolchain-autodetect',
    file: 'build-win-zip.sh',
    needle: '.keepwork-toolchains',
    min: 1,
    title: '构建脚本自动探测本机 Go 工具链，不写死版本路径',
    why: '原先写死 go1.27.0 / go1.27.5：本机工具链一升级就报「找不到 Go 1.24+」，'
      + '报错看着像环境缺失。三个入口（build-win-zip.sh / build-win-release.ps1 / '
      + 'build-windows-native.ps1）都要按「显式参数 → PATH → 工具链目录里版本号最大」的顺序找',
  },
  {
    id: 'push-bat-git-bash-only',
    file: '../push-to-github.bat',
    needle: 'KEEPWORK_GITBASH',
    min: 1,
    title: '推送脚本只用 Git for Windows 的 bash 重写历史',
    why: '改用 where bash 时，装了 WSL 的机器会先命中 C:\Windows\System32\bash.exe；'
      + 'WSL 把反斜杠当转义、也没有 git/node，scrub-history-git.sh 必定失败并中止发布'
      + '（2026-12-22 实测：本机 where bash 解析到 WSL，Git Bash 其实在 %ProgramFiles%\\Git\\bin）',
  },
  {
    id: 'inno-runtime-skip-only-when-present',
    file: 'win/keepwork.iss',
    needle: "not FileExists(ExpandConstant('{app}\\scripts\\runtime\\node\\node.exe'))",
    min: 1,
    title: '安装器仅在目标已存在 node.exe 时才跳过 runtime 复制',
    why: 'ShouldReplaceRuntime 原来只判 not PreserveExistingLifecycle：旧 daemon 在别的目录运行'
      + '（错误码 13）就会让全新安装也跳过 runtime\\node，装出一个空目录，启动即报'
      + '「安装文件不完整：找不到内置 Node.js」（2026-12-22 实测）',
  },
  {
    id: 'daemon-versioned-app',
    file: 'daemon.js',
    needle: 'PROFILE_QUERY_PROCESS_NAMES',
    min: 2,
    title: 'daemon 的 CIM/轻量探测同时查询版本化 app 进程',
    why: '只查 stub 会让面板与切换闸门误判 WorkBuddy 未运行，重启/切换会放行到错误状态',
  },
  {
    id: 'native-versioned-app',
    file: 'windows-native/main.go',
    needle: 'func workBuddyInstallRoot',
    min: 1,
    title: '原生 helper 按安装根结束 stub / 版本化 app',
    why: 'Node 侧识别到旧实例后，真正的 taskkill 由原生 helper 执行；helper 不认 app 就杀不掉',
  },
  {
    id: 'inject-about-logo-injected',
    file: 'inject.js',
    needle: 'wbs-about-logo" src="\' + WBS_LOGO',
    min: 1,
    title: '关于页 logo 走注入变量，不再硬编码旧图标 base64',
    why: '换品牌图标后关于页仍显示旧机器人（2026-12-11 用户截图）',
  },
  {
    id: 'inject-fab-logo-intrinsic-size',
    file: 'inject.js',
    needle: 'wbs-fab-logo" src="\' + WBS_LOGO + \'" width="72" height="72"',
    min: 1,
    title: '悬浮球图标带固有尺寸兜底',
    why: '图源 SVG 固有尺寸 1024×1024，尺寸只靠 CSS；启动阶段样式表短暂失配一帧就会闪出全尺寸大图标（2026-12-15 用户反馈），删掉 width/height 属性即复现',
  },
  {
    id: 'inject-root-reveal-when-styled',
    file: 'inject.js',
    needle: "cs.position === 'fixed' && cs.transform !== 'none'",
    min: 1,
    title: '面板挂在样式就绪后才解除初始隐藏',
    why: '仅靠 img 的 width/height 只能把闪帧从 1024px 压到 72px（用户实测「闪得小了但还在闪」）；root 必须先用内联 visibility:hidden 挂上，确认计算样式吃到面板规则（fixed + scale）再解锁，删掉这段就会退回逐帧闪烁',
  },
  {
    id: 'inject-native-history-nav',
    file: 'inject.js',
    needle: 'nativeHistoryNavPresent',
    min: 4,
    title: '右侧对话栏无开关：原生优先，keepWork 索引在同样位置备用',
    why: '原生栏只在 5 轮以上挂载；没有备用时短会话完全没有右侧导航，有开关时又容易出现双栏',
  },
  {
    id: 'inject-nav-brand-color',
    file: 'inject.js',
    needle: '--wbs-nav-accent',
    min: 2,
    title: 'keepWork 右侧栏用品牌蓝，与 WorkBuddy 原生中性色区分',
    why: '两栏视觉相同，用户分不清当前看到的是原生栏还是 keepWork 备用栏',
  },
  {
    id: 'inject-fab-brand-icon',
    file: 'inject.js',
    needle: 'wbs-fab-logo',
    min: 2,
    title: '悬浮球使用品牌图标（不再渲染旧机器人）',
    why: '图标统一后悬浮球仍是绿色机器人，用户一眼就能看出品牌没换干净',
  },
  {
    id: 'assets-brand-icon',
    file: 'assets/keepwork-logo.svg',
    needle: '#4c8dff',
    min: 1,
    title: '面板/关于页图标是新品牌蓝底 K',
    why: 'SVG 资源被换回旧机器人时，ICO 新、面板旧，品牌不一致',
  },
  {
    id: 'session-empty-shell-transcript',
    file: 'session-sync.js',
    needle: 'function hasSessionTranscript',
    min: 1,
    title: '空壳会话判定：只看有没有消息文件，不读内容',
    why: '官方首页预热行没有 transcript；判定丢了，复制管线又会拿它读快照并报「双方会话消息文件均缺失」',
  },
  {
    id: 'daemon-skip-empty-shell',
    file: 'daemon.js',
    needle: 'isEmptyShellSessionRow',
    min: 3,
    title: '空壳会话不进复制计划、不记成同步失败',
    why: '过滤丢失后空壳会话重新出现在计划里，浮层每轮多一条永远重试不掉的失败项（2026-12-13 实测）',
  },
  {
    id: 'host-compat-tested-versions',
    file: 'host-compat.js',
    needle: "var TESTED = ['5.12.3', '5.13.0', '5.13.1', '5.13.2']",
    min: 1,
    title: '宿主实测版本清单（兼容判定的唯一真源）',
    why: '清单丢了或被改错，角标要么永不出现，要么对着已验证的宿主天天告警',
  },
  {
    id: 'host-compat-classify',
    file: 'host-compat.js',
    needle: 'function classifyHostVersion',
    min: 1,
    title: '宿主版本分级判定（ok / untested / unsupported / unknown）',
    why: '读不到版本时必须判 unknown 且不提示，否则人人都在看一个无法关闭的假警告',
  },
  {
    id: 'daemon-inject-host-compat',
    file: 'daemon.js',
    needle: 'hostCompatScript',
    min: 2,
    title: 'host-compat.js 随面板一起注入',
    why: '判定模块没被注入时面板拿不到 API，宿主版本对不上也不会有任何提示',
  },
  {
    id: 'inject-host-compat-badge',
    file: 'inject.js',
    needle: 'wbs-host-compat',
    min: 2,
    title: '面板标题右侧的宿主版本常驻角标',
    why: '宿主次版本一变，右侧栏/会话跳转/停止判定会静默失效；没有角标用户只会以为是 keepWork 坏了',
  },
  {
    id: 'daemon-update-source',
    file: 'daemon.js',
    needle: "const UPDATE_REPO = 'YangFanNH/keepWork'",
    min: 1,
    title: '自动更新源指向本仓库 Releases',
    why: '更新源被清空或指回上游时，面板永远显示「已是最新」，用户只能手动下载',
  },
  {
    id: 'daemon-update-asset-picker',
    file: 'daemon.js',
    needle: "require('./update-assets.js')",
    min: 1,
    title: '更新资产选择走 update-assets.js（便携版拿 ZIP、安装版拿 Setup.exe）',
    why: '串包会让便携版另装一份到 %LOCALAPPDATA%\\Programs，或让安装版绕开 Inno 回滚',
  },
  {
    id: 'daemon-update-silent-apply',
    file: 'daemon.js',
    needle: 'shapeMatches',
    min: 1,
    title: 'Windows 更新交给 apply-update.ps1 静默执行，并校验资产形态',
    why: '退回「打开可见安装器」等于又要用户点一遍向导，且形态校验丢失后会串包执行',
  },
  {
    id: 'update-assets-portable-pattern',
    file: 'update-assets.js',
    needle: 'Portable-\\\\d+',
    min: 1,
    title: '便携版资产匹配 Portable ZIP',
    why: '发布产物改名为 -Portable- 后匹配不上，便携版会一直检查不到更新',
  },
  {
    id: 'apply-update-stop-native-launcher',
    file: 'apply-update.ps1',
    needle: 'Stop-NativeLauncherForUpdate',
    min: 2,
    title: '替换前结束原生启动器释放安装目录文件锁',
    why: 'keepWork.exe 常驻前台并锁着自身，不结束它既不能 Move 目录也不能覆盖 exe，更新必然失败',
  },
  {
    id: 'apply-update-setup-dir',
    file: 'apply-update.ps1',
    needle: '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR="',
    min: 1,
    title: '静默安装显式指定 /DIR 安装目录',
    why: 'Inno 的 DefaultDirName 是 %LOCALAPPDATA%\\Programs，用户装在别处时静默安装会另装一份，旧目录残留',
  },
  {
    id: 'inject-token-rate',
    file: 'inject.js',
    needle: '// ===== 生成速率（TPS）=====',
    min: 1,
    title: '生成速率徽标：outputTokens 算均速、正文字符增量算瞬时',
    why: '官方更新整包覆盖 scripts/ 后徽标会静默消失；outputTokens 只在分段边界跳变，改成直接差分它会长期显示 0',
  },
  {
    id: 'inject-avatar-no-override',
    file: 'inject.js',
    needle: 'avatarTimer = setBuildInterval(applyAvatar',
    max: 0,
    title: '不再做头像替换（账号原生头像由 WorkBuddy 自己渲染）',
    why: '头像替换入口已删除：旧版默认品牌 logo 会覆盖多账号各自的微信/账号头像，原生头像已由宿主提供',
  },
  {
    id: 'inject-no-quiet-mode',
    file: 'inject.js',
    needle: 'wbs-no-disturb-card',
    max: 0,
    title: '免打扰放行入口已删除（由 WorkBuddy 原生安全中心提供）',
    why: 'keepWork 的 5 个免打扰开关写的是宿主 sandbox 配置，原生安全中心已可视化提供同一批规则，避免双入口互相覆盖',
  },
  {
    id: 'daemon-no-quiet-mode',
    file: 'daemon.js',
    needle: '/api/no-disturb',
    max: 0,
    title: 'daemon 不再写入宿主 sandbox 免打扰预设',
    why: '免打扰功能已移除，宿主权限策略统一走原生安全中心',
  },
  {
    id: 'daemon-no-sleep-mode',
    file: 'daemon.js',
    needle: 'applySleepMode(',
    max: 0,
    title: '电脑休眠策略已删除（原生「熄屏后保持唤醒」已覆盖）',
    why: 'keepWork 的休眠模式与宿主原生通用→权限设置重叠，已整体移除',
  },
  {
    id: 'inject-no-fork-button',
    file: 'inject.js',
    needle: 'wbs-fork-button',
    max: 0,
    title: '不再注入自建分支按钮（用 WorkBuddy 原生「从此处开始新对话」）',
    why: '原生工具条已有分支入口，keepWork 再插一个会重复；重复的分支实现与 daemon 分支接口已移除',
  },
  {
    id: 'inject-no-fork-startup',
    file: 'inject.js',
    needle: 'scheduleForkButtons',
    max: 0,
    title: '不再调用已删除的分支启动函数（防注入脚本顶层中断）',
    why: '移除分支功能时若漏删启动调用，会让 inject.js 顶层抛 ReferenceError，面板拖拽/打开全部失效',
  },
  {
    id: 'native-elevated-mode-detect',
    file: 'windows-native/main.go',
    needle: 'func hostRequiresElevation(',
    min: 1,
    title: '管理员模式：宿主被设为 RUNASADMIN 时不再报错误码 14，改为提权自启动',
    why: '2026-12-18 WorkBuddy.exe 被设「以管理员身份运行」后，普通权限 launch 得到 EACCES → 错误码 14「请等待官方更新」误导；需要 keepWork 保持管理员并拉起提权宿主',
  },
  {
    id: 'native-elevated-mode-relaunch',
    file: 'windows-native/main.go',
    needle: 'func relaunchElevated(',
    min: 1,
    title: '普通权限 keepWork 遇到管理员模式请求时通过 ShellExecute runas 自提权',
    why: 'UAC 开启的桌面上提权入口会主动降权，普通权限进程又拉不起 RUNASADMIN 宿主；必须由 keepWork 自己请求 UAC 才能「全部管理员」',
  },
  {
    id: 'native-elevated-mode-consent',
    file: 'windows-native/main.go',
    needle: 'func promptElevatedModeConsent(',
    min: 1,
    title: '管理员模式首次运行弹风险确认框（默认否），许可写入 windows-elevated-consent.json',
    why: '提权运行会放大宿主内命令/插件/自动操作的风险，不能静默提权；必须显式确认并按用户 SID + 目录留痕',
  },
  {
    id: 'win-launcher-elevated-state',
    file: 'win-launcher.js',
    needle: '--elevation-state',
    min: 1,
    title: 'JS 启动器读取原生提权状态并识别管理员模式',
    why: '管理员模式由原生 helper 读注册表/标记判定，JS 不自行猜测；缺了这一步 legacy 入口与原生入口会分叉',
  },
  {
    id: 'win-launcher-elevated-host-upgrade',
    file: 'win-launcher.js',
    needle: 'nativeWorkBuddyElevationState()',
    min: 2,
    title: '管理员模式下把普通权限的宿主升级为提权宿主',
    why: '此前按普通权限运行的 WorkBuddy（标准 PID）必须先精确停止再以管理员重新拉起，否则「全部管理员」不成立',
  },
  {
    id: 'native-elevated-migration-oneway',
    file: 'windows-native/main.go',
    needle: 'currentElevated && !targetElevated',
    min: 1,
    title: '只允许提权启动器结束普通权限旧生命周期（标准→管理员升级迁移）',
    why: '管理员模式从标准模式切换过来时旧 daemon/watchdog/宿主是普通权限；只放行这一方向，普通进程仍不得结束提权进程',
  },
  {
    id: 'lib-metacache-invalidated-on-write',
    file: 'lib.js',
    needle: 'autoCopyConfigCache.delete(dataDir);',
    min: 1,
    title: 'meta.json 写入后显式作废 autoCopy 读缓存',
    why: '缓存指纹是 mtimeMs+size：同一毫秒内、字节数相同的两次写入（只翻转 superseded 标记）指纹完全一致，缓存会继续返回旧配置，表现为「刚加入的成员查不到」，回归会偶发失败',
  },
  {
    id: 'daemon-cdp-close-reject-pending',
    file: 'daemon.js',
    needle: "item.reject(new Error('CDP 连接已断开'))",
    min: 1,
    title: 'CDP 断连时统一 reject 悬挂请求',
    why: 'ws.onclose 不清理 cdp.pending 会让等待中的 assertSessionSyncIdle 与账号切换任务永久挂死',
  },
  {
    id: 'daemon-sync-idle-timeout',
    file: 'daemon.js',
    needle: '确认会话状态超时，请稍后重试',
    min: 1,
    title: 'assertSessionSyncIdle 加超时保护',
    why: '切号二次重载吞掉 CDP 响应时，无超时的 Runtime.evaluate 会把同步队列与自动切号永久锁死',
  },
  {
    id: 'daemon-reconcile-clears-nonconflict-barrier',
    file: 'daemon.js',
    needle: 'function clearResolvedAccountSyncFailures(targetUid)',
    min: 1,
    title: '全量会话补齐成功后解除非冲突同步屏障',
    why: 'CDP 瞬态断连留下的 accountSyncFailures 否则永不过期，导致后续自动切号与恢复原账号全部被拦死',
  },
  {
    id: 'daemon-streak-send-cloud-direct',
    file: 'daemon.js',
    needle: 'function startStreakSendCloudRun(uid, token, config)',
    min: 1,
    title: '连续登录手动发送走免切号云端直发（不切账号、不建本地冗余会话）',
    why: '退回切号发本地会话会刷新窗口、打断当前账号任务，并在本地数据库生成冗余会话或受侧栏悬停遮挡影响',
  },
  {
    id: 'streak-send-free-model-credits',
    file: 'streak-send.js',
    needle: 'function parseCreditsCost(credits)',
    min: 1,
    title: '连续登录发送按官方 credits 倍率判定免费模型',
    why: '硬编码旧模型 ID 会把收费模型当免费默认选中，消耗用户积分',
  },
  {
    id: 'inject-streak-send-reload-recovery',
    file: 'inject.js',
    needle: 'function syncActiveStreakSendRuns()',
    min: 1,
    title: '连续登录跨账号重载后恢复追踪并强制刷新连续登录状态',
    why: '切号重载会销毁旧页面轮询，导致前端丢失发送进度、无结果提示且不刷新连续登录圆环',
  },
  {
    id: 'shared-sessions-engine',
    file: 'shared-sessions.js',
    needle: 'function projectSwitch(',
    min: 1,
    title: '共享单份会话引擎提供切号 ID 投影与 WAL 自愈',
    why: '缺少投影逻辑会导致多账号共享会话退回双份复制或触发云端 edge-sync 403',
  },
  {
    id: 'shared-sessions-daemon-hook',
    file: 'daemon.js',
    needle: 'sharedSessions.projectSwitch({',
    min: 1,
    title: '切号链路在写入凭据前执行共享会话单份投影',
    why: '不在 switchTo 前投影会造成当前账号与本地 DB/磁盘会话 ID 错位',
  },
  {
    id: 'shared-sessions-daemon-routes',
    file: 'daemon.js',
    needle: "'/api/sessions/shared/enable'",
    min: 1,
    title: '守护进程暴露共享会话设置/预演/开启/关闭 API',
    why: '缺少接口会让会话页无法预览和切换共享模式',
  },
  {
    id: 'shared-sessions-inject-ui',
    file: 'inject.js',
    needle: 'id="wbs-sess-shared-bar"',
    min: 1,
    title: '会话页提供共享会话模式状态条与确认弹窗入口',
    why: '缺少面板入口用户无法在界面开启或退出共享会话模式',
  },
  {
    id: 'delete-backup-manual-purge',
    file: 'session-delete-backup.js',
    needle: 'function removeDeleteBackup(',
    min: 1,
    title: '删除备份支持单条彻底删除（安全边界 + 空日期目录清理）',
    why: '缺少主动删除接口时，用户只能等待 30 天自动清理，无法及时释放磁盘',
  },
  {
    id: 'delete-backup-clear-all',
    file: 'session-delete-backup.js',
    needle: 'function clearDeleteBackups(',
    min: 1,
    title: '删除备份支持批量删除与清空全部（不受 200 条限制）',
    why: '备份超过 200 份时清空全部会残留未删除目录',
  },
  {
    id: 'delete-backup-delete-api',
    file: 'daemon.js',
    needle: "'/api/sessions/delete-backups/delete'",
    min: 1,
    title: '守护进程暴露删除备份主动彻底删除接口',
    why: '面板「彻底删除」与「清空全部备份」按钮会返回 404',
  },
  {
    id: 'session-delete-complete-files',
    file: 'daemon.js',
    needle: 'function deleteSessionSubtableRows(',
    min: 1,
    title: '真删除补全附属表（session_usage / interruptions / model_switch）清理',
    why: '仅删 sessions 行会留下孤立附属表记录',
  },
  {
    id: 'session-delete-edge-sync',
    file: 'daemon.js',
    needle: 'function deleteEdgeSyncMappings(',
    min: 1,
    title: '真删除顺带清理 edge-sync-mapping-v4.db 本地映射记录',
    why: '遗留旧会话 ID 映射会污染云端同步表',
  },
  {
    id: 'session-delete-file-tree-manifest',
    file: 'daemon.js',
    needle: "'file-tree-manifests'",
    min: 1,
    title: '真删除覆盖 WorkBuddy 5.13.x 新增关联目录（meta / plans / changes / display / manifests）',
    why: '遗漏目录会让磁盘残留已删除会话的数据文件',
  },
  {
    id: 'inject-panel-modal-containment',
    file: 'inject.js',
    needle: 'bindModalScrollIsolation',
    min: 5,
    title: '面板内二级弹窗提升挂载并隔离滚轮/触摸事件穿透',
    why: '弹窗嵌套在 backdrop-filter 卡片内且未隔离滚轮会导致展示不全与双滚动冲突',
  },
  {
    id: 'inject-session-row-actions',
    file: 'inject.js',
    needle: 'wbs-sess-row-del',
    min: 3,
    title: '会话行内提供直接导出与彻底删除按钮',
    why: '缺少行内操作按钮时每次删单个会话都要先进入批量模式再勾选',
  },
  {
    id: 'inject-shared-bar-footer',
    file: 'inject.js',
    needle: "'.wbs-sess-shared-bar.is-shared{order:99;",
    min: 1,
    title: '共享会话开启后状态条沉底弱化到角落',
    why: '顶部大绿条长期占用首屏高度，挤压搜索框与会话列表空间',
  },
];

function readSource(file) {
  const abs = path.join(SCRIPTS, file);
  if (!fs.existsSync(abs)) return null;
  return fs.readFileSync(abs, 'utf8');
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) break;
    count += 1;
    from = at + needle.length;
  }
  return count;
}

function main() {
  const json = process.argv.includes('--json');
  const results = [];
  const cache = new Map();

  for (const rule of RULES) {
    if (!cache.has(rule.file)) cache.set(rule.file, readSource(rule.file));
    const source = cache.get(rule.file);
    // 规则可选 max：用于「只允许出现 N 次」的断言（如防同一作用域重复定义）。
    // 只写 max 时应视为「0 到 max 次都可以」，不能套用 min 的默认值 1，
    // 否则 `max: 0` 会自相矛盾（既要求至少 1 处又要求不超过 0 处）。
    const hasMax = Number.isInteger(rule.max);
    const max = hasMax ? rule.max : null;
    const min = hasMax && rule.min === undefined ? 0 : (rule.min || 1);

    if (source === null) {
      results.push({ ...rule, ok: false, found: 0, min, reason: '文件不存在' });
      continue;
    }

    const found = countOccurrences(source, rule.needle);
    const withinMin = found >= min;
    const withinMax = max === null || found <= max;
    const ok = withinMin && withinMax;
    results.push({
      ...rule,
      ok,
      found,
      min,
      reason: ok ? ''
        : !withinMax ? `期望 ≤${max} 处，实际 ${found} 处` : `期望 ≥${min} 处，实际 ${found} 处`,
    });
  }

  const missingFiles = results.filter((r) => r.reason === '文件不存在');
  const failed = results.filter((r) => !r.ok);
  const exitCode = missingFiles.length ? 2 : failed.length ? 1 : 0;

  if (json) {
    console.log(JSON.stringify({ ok: exitCode === 0, exitCode, results }, null, 2));
  } else {
    console.log('keepWork 源码不变量校验');
    console.log('源目录: ' + SCRIPTS);
    console.log('');
    for (const r of results) {
      const mark = r.ok ? 'PASS' : 'FAIL';
      const detail = r.ok ? `×${r.found}` : r.reason;
      console.log(`  [${mark}] ${r.id.padEnd(24)} ${r.title}  ${detail}`);
      if (!r.ok) console.log(`         └─ 影响：${r.why}`);
    }
    console.log('');
    if (exitCode === 0) {
      console.log(`全部 ${results.length} 项通过。`);
    } else {
      console.log(`缺失 ${failed.length} 项 —— 源码可能被官方更新覆盖，见 docs/源码维护与版本管理-20261205.md「更新后恢复」。`);
    }
  }

  process.exit(exitCode);
}

main();
