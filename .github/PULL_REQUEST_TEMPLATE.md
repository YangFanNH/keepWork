## 改了什么

<!-- 一段话。改了什么、为什么现在要改 -->

## 涉及模块

- [ ] `daemon.js`（后台 / API / 同步调度）
- [ ] `inject.js`（面板 UI）
- [ ] `lib.js`（账号 / 凭据 / lineage）
- [ ] 会话同步（`session-*.js`）
- [ ] 额度 / 积分（`credit-*.js`）
- [ ] 安装 / 构建 / 工具链
- [ ] 文档

## 验证

```
node tools/check-syntax.js
node tools/check-version.js
node tools/verify-sources.js
node tools/check-packaging.js
node tools/run-tests.js
```

- [ ] 以上五条全部通过（或说明哪条为什么过不了）
- [ ] 修缺陷时补了能复现的断言（哪个 `tools/test-*.js`、第几项）
- [ ] 面板/交互改动附了截图或 CDP 实测输出

## 版本号

- [ ] 已执行 `node tools/bump-version.js <x.y.z>`，并在 `CHANGELOG.md` 写明动机
- 新版本号：

## 风险与回滚

<!-- 影响哪类用户、丢了会怎样、怎么退回去 -->
