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