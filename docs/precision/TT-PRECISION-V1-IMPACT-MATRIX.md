# TT-PRECISION-V1 P02 — 生产端与传递链整改 / 兼容矩阵

基线：`origin/main@673555c5`。分支：`feat/tt-precision-v1`。

## 1. 改动清单（数据生产端与传递链）

| 文件 | 改动 | 是否改动 Token 数值 |
| --- | --- | --- |
| `src/lib/precision-contract.js` | 新增：枚举、归一、合并、聚合分项、组件精度、成本精度 | 否（纯新增模块） |
| `src/lib/rollout/core/queue.js` | `mergeGrokUsagePrecision` 委托契约模块；两侧皆空仍返回 `null` | 否 |
| `src/lib/rollout/core/writeback.js` | 可选 `usage_precision_by_component` 原样透传到 queue 行（4 处写入点） | 否 |
| `src/lib/session-analytics.js` | 跨行合并改用契约（`unknown` 不得被升级）；组件精度按 key 合并 | 否 |
| `src/lib/session-archive.js` | 档案快照保留可选组件精度；旧档案（无该字段）解析不受影响 | 否 |
| `src/lib/local-api.js` | 新增 `/functions/tokentracker-usage-precision` 独立路由与 `computeUsagePrecisionReport`；**未改** summary / daily / hourly / model-breakdown 负载 | 否（既有负载零改动） |

明确未做：
- 未修改任何 adapter 的 Token 提取逻辑；
- 未修改 `computeRowCost` / 定价表 / 计费规则；
- 未修改时间桶、去重、`conversation_count`、`billable_total_tokens`；
- 未在 `/usage-summary`、`/usage-daily`、`/usage-model-breakdown` 上新增任何字段（E3-D 冻结基线 `d5c4c83b` 零改动，见 §5）；
- 未修改 `trae.js` 的 `reported → null` 行为（见契约 §8 未决项）；
- 未对 36 个未打标 adapter 进行批量"认定为 exact/reported"。

## 2. 精度在生产链中的传播

```
adapter (usage_precision | null)
  -> queue row (usage_precision, 可选 usage_precision_by_component)
  -> session-analytics 行合并 (mergeUsagePrecision)
  -> session-archive 快照 (保留可选字段)
  -> local-api 聚合 (exact/reported/estimated/unknown 四分项)
  -> dashboard (hero 标识 / 会话徽标)
```

`null` 在整条链路上保持 `null` 存储、`unknown` 语义，不被升级。

## 3. 与在途专项的兼容矩阵（核验于 2026-12-18）

| 专项 | 分支 / PR | Head | 变更文件数 | 与本专项重叠文件 |
| --- | --- | --- | --- | --- |
| TT-UPSTREAM-V1 | `codex/tt-upstream-v1` / PR #52（Draft，冻结） | `6ae6a5887` | 48 | `src/lib/local-api.js`、`src/lib/session-analytics.js`、`dashboard/src/pages/SessionsPage.jsx`、`dashboard/src/lib/sessions-api.ts` |
| TT-OAI-V3 | `feat/tt-oai-v3` / PR #53（OPEN） | `230094ae1` | 56 | `dashboard/src/content/copy.csv`、`dashboard/src/pages/DashboardPage.jsx`、`dashboard/src/ui/dashboard/views/DashboardView.jsx`、`dashboard/src/ui/dashboard/components/UsageOverview.jsx` |

逐文件判定（hunk 级别）：

| 文件 | 对方改动位置 | 本专项改动位置 | 冲突风险 |
| --- | --- | --- | --- |
| `src/lib/local-api.js` | PR #52：`createLocalApiHandler` 内新增块、account-view 区域（`applyAccountViewQoderIntlMerge` 附近） | 顶部 require、`computeUsageModelBreakdownSources`、`buildDailyAggregates`、`aggregateHourlyByDay`、`annotateCloudPrecision`、usage-summary 返回值 | 中——同文件不同函数；account-view 区域邻近，合并需人工确认上下文 |
| `src/lib/session-analytics.js` | PR #52：`buildSessionAnalyticsInternal` 与归档扫描函数 | 跨行合并处（原 6167 行） | 低——不同函数 |
| `dashboard/src/pages/SessionsPage.jsx` | PR #52：SWR `refreshing` 轮询与按钮状态 | 行组件徽标计算 | 低——不同区域 |
| `dashboard/src/lib/sessions-api.ts` | PR #52：`SessionsResponse.refreshing`、`awaitInflight` | 顶部新增 `UsagePrecision` 类型、`SessionRow.usage_precision` 拓宽 | 低——不同区块 |
| `dashboard/src/content/copy.csv` | PR #53：新增 32 行 | 新增 8 行（精确键名互不相同） | 低——同文件追加，Git 可自动合并 |
| `dashboard/src/pages/DashboardPage.jsx` | PR #53：`RIGHT_CARD_ORDER_DEFAULTS`、移除 `showOfficialAccount` | 新增 `summaryPrecision` 两个 prop | 极低 |
| `dashboard/src/ui/dashboard/views/DashboardView.jsx` | PR #53：解构与 `rightVisible.officialAccount` | 解构 + 透传 `summaryPrecision` | 低 |
| `dashboard/src/ui/dashboard/components/UsageOverview.jsx` | PR #53：import 一行 + Provider expanded 区 | 顶部 import、hero 内 memo 与提示块 | 低——不同区域 |

结论：**无同函数/同区域硬冲突**；PR #52/#53 的集成优先级高于本专项，本专项保持 Draft、不合并、不改其分支。合并顺序建议：PR #52 → PR #53 → 本专项（rebuild 后重跑定向回归）。

### 合并可行性实测（本专项提交 `e01f3e0db` 上执行）

在独立临时 worktree（`--detach e01f3e0db`）内分别试合并，只读验证、随后 `merge --abort` 并删除 worktree：

| 试合并目标 | 结果 |
| --- | --- |
| `origin/codex/tt-upstream-v1`（PR #52，`6ae6a5887`） | `Automatic merge went well`，冲突文件 0（自动合并 `local-api.js`、`session-analytics.js`、`sessions-api.ts`、`SessionsPage.jsx`） |
| `origin/feat/tt-oai-v3`（PR #53，`230094ae1`） | `Automatic merge went well`，冲突文件 0（自动合并 `copy.csv`、`zh/zh-TW dashboard.json`、`DashboardPage.jsx`、`DashboardView.jsx`、`UsageOverview.jsx`） |

该实测替代了仅按行号推断的风险等级；语义冲突（同函数内逻辑耦合）仍需在正式合并后重跑定向回归确认。

## 4. 数据契约兼容性

- 新增字段全部可选：`precision`（summary / daily / hourly / sources / models）、`usage_precision_by_component`（行/档案）。
- 旧账本、旧云端负载、旧客户端：缺字段 → 读取侧 `unknown` 或不显示标识，不报错、不猜测。
- `/api` 响应形状未删改任何既有字段。

## 5. 定向回归（本专项执行）

后端（node --test，17 文件 / 214 项：213 pass / 0 fail / 1 skipped）：
`precision-contract`、`local-api-usage-precision`、`session-archive`、`session-analytics`（含 trae/qoder/antigravity）、`queue-stream-rewrite`、`upload-queue`、`usage-queue-compaction`、`rollout-e3a2-behavioral-parity`、`rollout-modular-parity`、`local-api-account-view`、`local-api-queue-cache`、`local-api-zero-token-visibility`、`local-api-source-scope`、`local-api-e3d-behavioral-parity`。

其中 E3-D 冻结基线（baseline `d5c4c83b`）58 项全绿——这是"既有负载零改动"的直接证据，也是精度数据走独立路由的原因。

前端（vitest，120+ 项）：`precision-display`、`summary-cost`、`UsageOverview`（含 device / kiro-estimate）、`DashboardView`、`SessionsPage`（含 details） → 全部通过。

未执行全量测试与发布门禁（遵站主纪律：整改完成后统一跑一次）。
---

# P06 增补：整改范围与三 PR 集成实测

审查 Head：`4b43deec0c3f9fb2c1d620b611a91a76a0761b53`。本文件 §1–§5 为 P02 记录，保持原样；以下为 P06 增量。

## 6. P06 改动清单（17 文件）

| 文件 | P06 改动 | Token/费用/会话数 |
| --- | --- | --- |
| `src/lib/precision-contract.js` | 整篇重写：`hasPrecisionValue`/`resolveMergeSide`/`mergeResolvedUsagePrecision`/`mergeUsagePrecisionWithTokens`、`incomplete_tokens`、`resolveRowUsagePrecision`、`describeRangeCoverage`、`coverage_claim`/`coverage`、`COST_PRECISION`/`PRICING_STATUS`/`deriveCostView`、`TOKEN_PRECISION_COMPONENTS`、cost 不继承 | 否（无计算路径） |
| `src/lib/local-api.js` | 重写 `computeUsagePrecisionReport`（组件累加、覆盖、成本视图）、新增 `classifyRowCost`、精度端点支持 `all_time`；既有 summary/daily/hourly/model 负载零改动 | 否 |
| `src/lib/rollout/core/queue.js` | `mergeGrokUsagePrecision` 第三参带 tokens；导出 `mergeUsagePrecisionWithTokens` | 否 |
| `src/lib/rollout/adapters/grok-build.js` | bucket 合并改为带 tokens 的成对语义 | 否 |
| `src/lib/session-analytics.js` | 跨行合并带 tokens；`unknown` 不被 `exact` 覆盖 | 否 |
| `dashboard/src/lib/precision-api.ts` | 判别式联合结果（`ok` / `unavailable` + reason）、8s `AbortController`、`allTime` 参数、类型补齐 | 否 |
| `dashboard/src/lib/precision-display.js` | `isPrecisionConsistentWithTotal`、`fetchState`/`summaryTotalTokens` 选项、`unverified`/`stale` 两种状态、`reported_incomplete` 分支、`componentPrecisionLines` | 否 |
| `dashboard/src/pages/DashboardPage.jsx` | 精度抓取状态机；依赖汇总对象身份重拉；`precisionTotalTokens` 取 `total_tokens` | 否 |
| `dashboard/src/ui/dashboard/views/DashboardView.jsx` | 透传 `summaryPrecisionFetchState` / `summaryPrecisionTotalTokens` | 否 |
| `dashboard/src/ui/dashboard/components/UsageOverview.jsx` | hero 提示改为原生 `<details>` 可展开分项 + 组件行；新增两个 props | 否（数值渲染不变） |
| `dashboard/src/content/copy.csv` | +14 行（`usage.precision.*`） | 否 |
| `dashboard/src/content/i18n/zh/dashboard.json` | +14 键 | 否 |
| `dashboard/src/content/i18n/zh-TW/dashboard.json` | +14 键 | 否 |
| `test/precision-contract.test.js` | 15 → 28 项（P06 新增 13 项；2 条旧断言按新语义修正） | 否 |
| `test/local-api-usage-precision.test.js` | 4 → 11 项 | 否 |
| `dashboard/src/lib/precision-display.test.js` | 11 → 19 项 | 否 |
| `dashboard/src/ui/dashboard/components/__tests__/UsageOverview.test.jsx` | 36 → 39 项 | 否 |

## 7. 新旧接口与调用点矩阵（P06-A/D）

| 符号 | 旧形态 | P06 形态 | 调用方是否需改 |
| --- | --- | --- | --- |
| `mergeUsagePrecision(a, b)` | 两参标签合并 | 语义不变（保留给纯标签场景） | 否 |
| `mergeUsagePrecisionWithTokens(a, b, {currentTokens, nextTokens})` | 无 | 新增；`queue.js` / `grok-build.js` / `session-analytics.js` 使用 | 是（已改三处） |
| `mergeGrokUsagePrecision(a, b)` | 两参 | 第三参 `usage` 可选，缺省沿用旧行为 | 向后兼容 |
| `deriveCostPrecision({...})` | 以 `cost>0` 推断 | 兼容 façade，返回 `cost_precision` | 否 |
| `deriveCostView({...})` | 无 | 新增，返回成本精度 + 定价状态 + 来源 | 新增调用 |
| `normalizeComponentPrecision(map, fallback)` | cost 缺省继承行级 | cost 缺省 `unavailable` | 是（已改） |
| `describeAggregatePrecision(buckets, opts)` | 4 桶 | 4 桶 + `incomplete_tokens` + `coverage` + `coverage_claim` + `is_strict_lower_bound:false`；`is_complete` 收紧 | 消费侧均已适配 |
| `getUsagePrecision()`（前端） | 失败返回 `null` | 返回 `{status:"ok"|"unavailable", reason}`，永不抛错 | 是（已改） |

## 8. 三 PR 隔离集成实测（P06-F）

拉取时刻（2026-12-18）三 PR 实际 Head：

| PR | 分支 | Head | 是否 Draft |
| --- | --- | --- | --- |
| #52 | `codex/tt-upstream-v1` | `6ae6a5887ec55de8813bbfcc0623fd9dda3aa413` | 是 |
| #53 | `feat/tt-oai-v3` | `4eab9595165573e619c21fdefd1f4ca7525529cc`（**旧 `230094ae1` 作废**） | 否 |
| #54 | `feat/tt-precision-v1` | `a63f0c71d`（P06 候选，基于冻结 Head `4b43deec0` + 17 文件整改） | 是 |

集成在独立工作树 `D:\TokenTrackerPlus\.temp\p06-integration`（分支 `p06-integration-check`，基于 `origin/main@673555c50`）按 #52 → #53 → #54 顺序 `merge --no-ff` 执行，**未修改 #52 / #53 任何分支，未推送集成分支**：

| 步骤 | 合并提交 | 结果 | 文件变更 |
| --- | --- | --- | --- |
| 1. PR #52 | `bc3ec89d2` | 自动合并，冲突 0 | 48 文件，含 8 个 `test/upstream-w0*` |
| 2. PR #53 | `f7482bd42` | 自动合并，冲突 0 | 56 文件，+7201/−181 |
| 3. PR #54 | `7844ebcd8` | 自动合并，冲突 0 | 28 文件，+2840/−13 |

集成结果：`673555c50..7844ebcd8` 共 34 个提交（11 + 18 + 2 + 3 个合并提交），122 文件，+13778/−385；三个 Head 均为集成 Head 的祖先（`merge-base --is-ancestor` 逐一校验为真）。

### 8.1 文件重叠与语义核对

| 重叠集合 | 文件 | 两侧特征是否同时存活（grep 实测） |
| --- | --- | --- |
| #52 ∩ #54 | `src/lib/local-api.js` | #52 的 `SESSIONS_RESULT_CACHE_MAX` / `buildSessionsForBrowserSnapshot` / `scheduleSessionsRebuild` / `await_inflight`（12 处）+ #54 的 `computeUsagePrecisionReport` / `classifyRowCost` / `deriveCostView`（6 处） |
| #52 ∩ #54 | `src/lib/session-analytics.js` | #52 的 `peekCachedSessionAnalytics` / `awaitInflightSessionAnalytics` / `INCOMPLETE_MARKER_SUFFIXES`（6 处）+ #54 的 `mergeUsagePrecisionWithTokens` / `resolveRowUsagePrecision` |
| #52 ∩ #54 | `dashboard/src/pages/SessionsPage.jsx` | precision 5 处 + SWR `stale/refreshing/await_inflight` 8 处 |
| #52 ∩ #54 | `dashboard/src/lib/sessions-api.ts` | precision 6 处 + `revision/stale/refreshing` 4 处 |
| #53 ∩ #54 | `dashboard/src/ui/dashboard/components/UsageOverview.jsx` | `data-precision-details` / `summaryPrecisionFetchState` / `componentPrecisionLines` 6 处 + `officialAccount` 卡片通路 2 处 |
| #53 ∩ #54 | `dashboard/src/pages/DashboardPage.jsx` | `precisionTotalTokens` / `summaryPrecisionTotalTokens` + #53 的 `RIGHT_CARD_ORDER_DEFAULTS = ["usageOverview","dataDetails"]` 与 `showOfficialAccount` 已移除（按 #53 意图保留） |
| #53 ∩ #54 | `dashboard/src/ui/dashboard/views/DashboardView.jsx` | 精度透传 4 处 + `officialAccount` case / `OfficialAccountActivityCard` 5 处 |
| #53 ∩ #54 | `copy.csv`、`zh`、`zh-TW` | 键并集：`Copy registry ok: 2554 entries`，zh / zh-TW 均 2554/2554（100%） |

路由层面两条链路并存：`/functions/tokentracker-official-account`（#53）与 `/functions/tokentracker-usage-precision`（#54）。

### 8.2 集成后定向回归

| 批次 | 内容 | 结果 |
| --- | --- | --- |
| #52 专项 | 8 个 `test/upstream-w0*` | 31/31 pass |
| #53 专项 | 11 个 `official-account-*` + `serve-port-hint` | 92 项：86 pass / 1 fail（见 §8.3）/ 5 skip |
| 精度 + 冻结基线 | `precision-contract`、`local-api-usage-precision`、`local-api-e3d-behavioral-parity`、`session-archive`、`local-api-account-view`、`local-api-zero-token-visibility`、`ark-plan-limits-e3b-parity`、`rollout-e3a`、`rollout-e3a2`、`generation-frozen-migration` | 191/191 pass |
| 会话/队列 | `session-analytics`（含 trae/antigravity）、`queue-stream-rewrite`、`usage-queue-compaction`、`grok-parser`、`trae-parser`、`trae-usage` | 109/109 pass |
| 前端 | `UsageOverview`、`precision-display`、`DashboardView`、`CodexOfficialAccountPanel` | 68/68 pass |
| 静态门禁 | `eslint src/**`、`tsc --noEmit`、`vite build`、copy / locale 校验 | 全部通过 |

集成树上重跑精度探针（`p06-probe`），输出与 #54 单分支**逐字段一致**（`merge_null_exact_with_tokens: unknown`、`incomplete_tokens: 400`、`reported_tokens: 750`、`pricing_status: priced_and_free`、`free_tokens: 900`、五个组件分项、`legacy_component_cost: unavailable`），证明后合并的三方代码没有覆盖精度语义。

### 8.3 唯一失败项：既有环境依赖，非集成引入

`test/serve-port-hint.test.js` 的 `serve first-run forwards the installer DI into cmdInit` 在集成树上失败：

```
error: 'real serve process never became healthy: connect ECONNREFUSED 127.0.0.1:52820'
location: test/serve-port-hint.test.js:632 (waitForLocalAuth)
```

三棵树对照（同机同环境、同一用例）：

| 树 | 版本 | 结果 |
| --- | --- | --- |
| `D:\TokenTrackerPlus\.temp\w06-review-wt` | `6ae6a5887`（PR #52，未触及 `src/serve.js` 与该测试文件，diff 为空） | 12 pass / 1 fail（同一条） |
| `D:\TokenTrackerPlus\.temp\p06-pr53-ref` | `4eab95951`（干净 PR #53 Head） | 13 pass / 1 fail（同一条） |
| `D:\TokenTrackerPlus\.temp\p06-integration` | `7844ebcd8`（三 PR 集成） | 13 pass / 1 fail（同一条） |

判定：该用例启动真实 `serve` 子进程并等待健康检查，在本机开发树上 `ECONNREFUSED`；由于在没有本专项、没有 #53 的 #52 树上同样失败，属 **`origin/main@673555c50` 既有失败**，不是集成或 P06 引入。按整改令"不擅自接管其他 Agent 研发"，仅记录、不修复，交由总控裁定是否单独立项。

## 9. 数值未变证明

1. **冻结负载逐字节**：`local-api-e3d-behavioral-parity`（baseline `d5c4c83b`）在 #54 与集成树上均全绿——`/usage-summary`、`/usage-daily`、hourly、model-breakdown 的 25 场景 / 58 项负载无任何新增键与数值变化。
2. **精度分桶守恒**：同一探针场景，冻结 Head 为 `exact 400 + reported 350 + unknown 1120 = 1870`；P06 为 `reported 750（含 incomplete 400 子集）+ unknown 1120 = 1870`。总和不变，仅把"不完整"从精确桶移出并单列。
3. **费用数值不变**：成本只改标签（`reported_incomplete` → `estimated` + `pricing_status`），金额仍来自 `computeRowCost` / `foldTraeRowCost`，未改定价表。
4. **会话数量不变**：未触碰 `conversation_count`、时间桶与去重逻辑；`session-archive` 用例继续断言快照 Token 前后一致。

---

# P06 收口增补：最新三 PR 集成矩阵（2026-12-18 复验）

基线 `origin/main@673555c50de35cf8c533910b1410292f6e72cec3`，集成树 `D:\TokenTrackerPlus\.temp\p06b-integration`（分支 `p06b-integration-check`）。§8 记录的旧集成（#53 `4eab95951`）已作废，以本节为准。

| 顺序 | PR | 分支 | Head（本次 fetch 实测） | 合并提交 | 冲突 |
| --- | --- | --- | --- | --- | --- |
| 1 | #52 | `codex/tt-upstream-v1` | `6ae6a5887ec55de8813bbfcc0623fd9dda3aa413` | `a5dbe8dad79c1a1901d26b555f273dac81dbe780` | 0 |
| 2 | #53 | `feat/tt-oai-v3` | `5ceac99275f33fb7605bea3976070dde330a9d9f` | `b2f829cd3d6085355aaf47a601ca8a765bd3dcc5` | 0 |
| 3 | #54 | `feat/tt-precision-v1` | `a6430bfc99887b8ed1bdfd76f6e59f4830c48836` | `0c1db6e94d63750c9611ed530b96b5fe2664ed37` | 0 |

文件重叠（相对 `673555c50`；#52 48 文件 / #53 56 文件 / #54 28 文件）：

| 交集 | 文件 | 结论 |
| --- | --- | --- |
| `52∩54` | `dashboard/src/lib/sessions-api.ts`、`dashboard/src/pages/SessionsPage.jsx`、`src/lib/local-api.js`、`src/lib/session-analytics.js` | #54 的精度字段均为**新增键**，#52 的 Sessions SWR 逻辑保留；`local-api.js` 的 `/usage-summary`、`/usage-daily`、hourly、model-breakdown 负载逐字节未变（E3-D 14/14） |
| `53∩54` | `dashboard/src/content/copy.csv`、`i18n/zh/dashboard.json`、`i18n/zh-TW/dashboard.json`、`pages/DashboardPage.jsx`、`ui/dashboard/components/UsageOverview.jsx`、`ui/dashboard/views/DashboardView.jsx` | 文案键两侧并存（2593 entries，zh/zh-TW 100%）；`UsageOverview.jsx` 同时保留 #53 的 `CodexOfficialAccountPanel`（L45 import / L1449 渲染）与 #54 的 `details[data-precision-details]`（L694）+ 三轴行（L716） |
| `52∩53` | 无 | — |

集成树定向回归：Node 58/58（precision 契约 33 + local-api 精度 11 + E3-D 14）、#52/#53 相关 11/11、vitest 80/80（UsageOverview 39 / CodexOfficialAccountPanel 17 / precision-display 24）、`tsc`/`eslint`/`vite build`/`validate:dist`/`validate:copy-registry`/`validate:locale-coverage`/`validate:ui-hardcode` 全部通过。

责任边界：#52/#53 分支未被修改；集成仅发生在隔离工作树 `p06b-integration-check`，未推送、未合并入任何 PR。本轮无跨专项缺陷需要上报。
