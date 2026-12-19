# W07-C 最终门禁实测记录（TT-UPSTREAM-V1）

本文件只记录在冻结候选上**实际执行过**的命令与其真实结果，作为 W07-C 的证据附件。
未在本机执行的项目一律标注 `ENV` / `NOT RUN`，不写成通过。

基线事实（实测，非引用令文）：

- 仓库：`01UNCLEDOG01/TokenTracker-Plus`
- 集成基线 main：`aad06648e8f568193c945009fe94bd0ebe54eb9f`（= Merge PR #54）
- 旧审查基线：`673555c50de35cf8c533910b1410292f6e72cec3`（package 1.61.0）
- 正式版本：v1.62.0，tag `a50225ea6c3037827c841c8ae546e2fb4e2dd255`

## 1. 前端与静态门禁（Windows 本机，冻结候选树）

| 项目 | 命令 | 结果 |
| --- | --- | --- |
| TypeScript | `npx tsc --noEmit`（dashboard） | exit 0 |
| ESLint | `npx eslint "src/**/*.{js,jsx,ts,tsx}"` | exit 0 |
| Vitest | `npx vitest run` | 179 files / 1629 tests，全 pass（977s） |
| 前端构建 | `npm --prefix dashboard run build` | exit 0 |
| dist 资产校验 | `node scripts/validate-dist-assets.cjs dashboard/dist` | `dist assets ok (3 referenced)` |
| 文案注册表 | `node scripts/validate-copy-registry.cjs` | ok，2593 entries / 2043 keys used |
| 简繁中文覆盖 | `node scripts/validate-locale-coverage.cjs` | ok，zh 2593/2593、zh-TW 2593/2593 |
| UI 硬编码 | `node ops/validate-ui-hardcode.cjs` | ok（colors=511, rawText=174） |
| 架构护栏 | `node scripts/validate-architecture-guardrails.cjs` | ok |
| 版本一致性 | `node scripts/validate-versions.cjs` | 全为 v1.62.0 |

文案注册表中仍有若干未被引用的 `official_account.error.*` 键提示，属 #53 既有状态，本专项未新增/未清理。

## 2. Node 全量测试（Windows 本机，分片执行）

`npm test` 在本机会挂起，故按仓库自带分片器执行：

```
node scripts/test-shard.cjs --shard 1/2 --concurrency 4 --timeout 120000
node scripts/test-shard.cjs --shard 2/2 --concurrency 4 --timeout 120000
```

| 分片 | tests | pass | fail | cancelled |
| --- | --- | --- | --- | --- |
| 1/2 | 2688 | 2648 | 1 | 1 |
| 2/2 | 3181 | 3154 | 6 | 7 |

失败与取消逐条归因如下，全部为**本机环境性**，不是 #52 引入：

| 测试 | 现象 | 归因证据 |
| --- | --- | --- |
| `discoverT3AntigravityBrainDirs` | `fs.symlink` `EBADF` | 本机无符号链接权限；在真实 `node_modules` 基线克隆 `D:\TokenTrackerPlus\repo` 复跑同样失败 |
| `atomic JSON writes replace a swapped link…` | 同上 | 同上 |
| `init handles background sync spawn errors` | 同上 | 同上 |
| `notify debug log is gated…` | 同上 | 同上 |
| `init then uninstall restores original Codex notify`（`test/init-uninstall.test.js:1221`） | `EBADF`（工作树 junction） | 基线克隆同一测试 pass，属工作树 `node_modules` junction 造成，仅影响本机工作树 |
| `decodeZedThreadBlob falls back when native zstd is unavailable`（`test/zed-parser.test.js:95`） | 缺原生 binding | 本机 `@mongodb-js/zstd` 无 `build/Debug/zstd.node`；基线克隆同样失败 |
| `real loopback reset and spawned production sync drain…`（`test/cloud-usage-reset.test.js:191`） | `500 !== 503` | 基线克隆 `main@673555c50` 同样 `500 !== 503`，属既有环境性失败 |
| `local-api-e3d-behavioral-parity.test.js`（shard1 内） | 120s 超时 | 该文件单跑约 273s，超过分片 120s 上限；单独执行 14/14 pass |
| `local-device-token-cache`、device-token 相关、`status-json-light` | 15s / 120s 超时 | 并发 4 路负载下的超时，非断言失败 |

首轮分片 1 的结果因与 Vitest、前端构建并发执行导致大面积超时，已作废并重跑，本表采用重跑结果。

## 3. 冻结基线与跨专项兼容

- E3-D 冻结基线（`test/local-api-e3d-behavioral-parity.test.js`，`BASELINE_SHA=d5c4c83b57bcb03dee2bb3d6adb6239ebebe9b2e`）：合并树上 `contract=25/25 dualRunBaseline=25/25`，14 个顶层 test 全 pass（273s）。
- 精度与 SWR 定向：`precision-contract`、`local-api-usage-precision`、`upstream-w05`、`upstream-w06` 合计 52/52 pass。
- 最终 Head 树上 W01–W07 upstream 全量 + `precision-contract` + `local-api-usage-precision`：82/82 pass。

## 4. 平台覆盖与限制

| 平台 | 状态 |
| --- | --- |
| Windows（本机） | 已实测，结果见上 |
| macOS | `ENV / NOT RUN`：本轮无 macOS 主机，未取得实测证据 |
| Linux | 仅经 GitHub Actions Ubuntu runner 的 CI 结果覆盖 |

`agy` 真机 CLI 验收：`NOT RUN`——本机 PATH 无 `agy` / `agy.exe`，CLI 账户身份逻辑仅有单测覆盖（`test/upstream-w07-account-identity.test.js`）。

## 5. 历史 flaky 记录（保留，不删除）

- `test/trae-read-guard.test.js` 的 `TRAE shared read guard ...`：历史 Windows 失败记录保留；本轮重跑该文件两条用例均 pass（shard1 `ok 2134`、`ok 2160`）。
- `test/official-account-v2-w07-remediation.test.js:38` 的 `W07 store lock ...`：历史超时记录保留；本轮重跑 pass（shard2 `ok 1314`）。
- `test/serve-port-hint.test.js`（`ECONNREFUSED 127.0.0.1:52820`）：判为 `origin/main@673555c50` 既有缺陷，非本专项引入，保留独立缺陷记录，不在本专项扩大整改。

## 6. CI 侧观察

合并 main 进 PR 分支后，`Security Admission Summary` 曾三次失败，原因均为 GitHub 侧证据时序问题，而非代码问题：

1. `codeql-workflow-context-mismatch`：CodeQL run 记录的 `base.sha` 落后于当时 main（PR base 元数据滞后）。
2. `codeql-check-queued`：`github-advanced-security` 的 `CodeQL` check-run 长时间停留 `queued`。
3. `codeql-check-awaiting-current-run`：人工重跑 CodeQL 工作流后，check-run 的 `started_at` 落在上一轮 attempt 的时间窗内，脚本要求 check-run 与当前 Analyze job 时间窗对齐，遂无法收敛。

结论：该脚本的不变量（check-run 时间窗必须落在 pull_request 工作流 run 的 Analyze job 窗内）在"同一 run 的 rerun"场景下天然不可满足；正确做法是让该 head 产生一次全新的 CodeQL pull_request run，而不是重复 rerun。
