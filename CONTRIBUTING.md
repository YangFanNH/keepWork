# 参与开发

欢迎提交 issue 与 PR。这个仓库的代码密度很高（`daemon.js` 800 KB、`inject.js` 1.5 MB），
改动前先读一遍 `docs/源码维护与版本管理-20261205.md`，能省掉很多来回。

## 先跑起来

```bash
git clone https://github.com/YangFanNH/keepWork.git keepWork
cd keepWork

# 内置 Node 运行时 / node_modules 不入库，从官方发行包补齐；
# 原生启动器用 scripts/build-windows-native.ps1 编译到 output/ 再复制到根目录
cp -r "/path/to/keepWork/scripts/runtime"      scripts/runtime
cp -r "/path/to/keepWork/scripts/node_modules" scripts/node_modules
pwsh -File scripts/build-windows-native.ps1 -OutputPath output/keepWork.exe
cp    output/keepWork.exe .

git config core.hooksPath tools/hooks     # 启用 pre-commit（克隆后必须做一次）
node tools/verify-sources.js              # 应输出「全部 92 项通过」
```

## 代码地图

| 文件 | 职责 | 改动风险 |
|------|------|---------|
| `scripts/daemon.js` | 后台守护：CDP、同步调度、额度、HTTP API、更新 | 高，牵一发动全身 |
| `scripts/inject.js` | 面板 UI（注入宿主渲染进程），1.6 MB 压缩写法 | 高，别格式化、别重排 |
| `scripts/lib.js` | 账号、凭据、lineage、路径 | 高，多账号的地基 |
| `scripts/session-sync.js` | 单会话同步与指纹比较 | 中 |
| `scripts/session-space-sync.js` | 分组三向合并 | 中 |
| `scripts/session-lifecycle-sync.js` | 删除 / 归档 / 未读 | 中 |
| `scripts/session-divergence.js` | 真分叉登记簿 | 中 |
| `scripts/credit-*.js` | 额度账本、积分、实时用量 | 中 |
| `scripts/codebuddy-session-store.js` | 会话库（SQLite / 内存两种后端） | 中 |

## 改动流程

```bash
# 1. 起点干净
npm run check          # 语法 + 版本号 + 92 项不变量 + 打包完整性
npm test               # 28 套回归

# 2. 改代码（直接改 scripts/*.js，没有 patch 层）

# 3. 补测试：修缺陷就加一条能复现的断言
#    tools/test-*.js 每套自己打印「通过 N 项 / 失败 M 项」

# 4. 升版本号：改动关键或较多时先问用户、给推荐版本号，由用户决定是否升
#    AI 协作者不要自行决定；确认后再执行
node tools/bump-version.js <new-version>
#    然后在 CHANGELOG.md 把自动生成的小节写清楚

# 5. 复跑 + 提交
npm run ci
git commit -m "fix(session-sync): rebind 期不再误判校验失败"

# 6. 仅当用户确认升级版本后：执行一次推送脚本（幂等 + 单实例锁，不要重复跑）
#    push-to-github.bat
```

### 什么时候用 `verify-sources`

`tools/verify-sources.js` 把每处关键修复编码成一条「源码里必须存在的特征」（目前 92 条）。
它有两个用途：

1. **官方更新后自检** —— 上游会整包覆盖 `scripts/`，跑一次就知道丢了哪几处修复；
2. **新增修复时登记** —— 如果这次改的是「丢了会静默退化」的逻辑，就往 `RULES` 里加一条，
   并在 `why` 里写清丢失后果。

### 版本号

版本号只有一个真源：`scripts/daemon.js` 的 `DAEMON_VERSION`。六个平台的构建脚本都从它 grep，
所以升级走工具、不要手改：

```bash
node tools/bump-version.js <new-version>
node tools/check-version.js      # daemon.js / package.json / README / CHANGELOG 四处一致
```

- 加功能 → 次版本 +1；只修缺陷 → 修订号 +1；破坏兼容 → 主版本 +1
- **改动关键或较多时**，先向用户说明并推荐版本号，由用户决定是否升级；不要自行 `bump-version`
- **只有用户确认升级后**才执行一遍 `push-to-github.bat`；脚本已做幂等与单实例锁，
  重复执行不会有副作用，但会多跑一次 CI，不要重复执行或并发启动
- 一次 PR 至少要有一个 CHANGELOG 条目，写「为什么」而不是「改了什么」

### 文档

改完结构性逻辑，顺手更新 `docs/` 下对应篇章（或新增一篇，文件名格式 `主题-YYYYMMDD.md`），
再把新文件挂到 `docs/README.md` 索引。`AGENTS.md` 是给 AI 协作者看的项目速览，架构有变动也要同步。

## 提交规范

```
feat(credit): 额度面板支持按账号分组
fix(session-sync): rebind 期不再误判校验失败
perf(daemon): 会话扫描改为增量
refactor(lib): 抽出 lineage 成员解析
docs: 新增源码维护与版本管理
chore(repo): 忽略构建产物
test: 补充冲突复用场景
```

- 一次提交只做一件事；跨 `daemon.js` + `lib.js` + `inject.js` 的联动修复可以合并，
  但正文要列出三处改动点
- 正文写动机与副作用，别复述 diff
- 不要提交二进制：`scripts/runtime/`、`node_modules/`、`*.exe`、`release/`
  （例外：`scripts/assets/keepWork.ico` / `.icns` 是图标**源文件**，构建时链进 exe，必须入库）

## 代码风格

- 2 空格缩进，UTF-8，LF；`scripts/inject.js` 保持原排版，不跑格式化
- CommonJS（`require` / `module.exports`），与现有代码一致
- 注释写「为什么这么做」和「踩过什么坑」，现有代码里大量这类注释，是有意保留的
- 不要引入构建步骤：所有 `.js` 都是运行时直接加载的

## 安全问题

涉及凭据、token、日志脱敏的改动，请先看 `SECURITY.md`，并在 PR 描述里说明影响面。
