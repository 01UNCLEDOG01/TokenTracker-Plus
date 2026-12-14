# W1｜TRAE CN 历史规则与数据来源调查

日期：2026-12-13 17:24（Asia/Shanghai）
基线：`027671639`，只读调查；未改业务代码、未动生产。

## A. TRAE CN 两条采集路径

### A1 官方 API 路径

- `src/lib/rollout.js:27340-27512`：读取 TRAE CN 官方会话行，按 `session_id` 维护 `cursors.traeCn`，核对/修订会话的 Token、模型、半小时桶。
- `src/lib/rollout.js:27493` 先把变更桶排入小时队列；`:27502` 再追加 `kind: "account_session_state"` 队列记录（`appendTraeCnSessionStates`，`:27285`）。
- 会话状态身份：`(user_id, source, session_id)`；`device_id` 不是身份（`src/lib/account-usage-dedup.js:12-30`）。
- 语义：同一会话的新观测按 `snapshot_verified_at` 严格更新（LWW），可表达向下修订、模型修订、时间桶修订；缺席不删除。

### A2 本地数据库路径

- `src/lib/trae-db.js` 的 `readTraeCnUsageRows` 读取本机 Trae CN SQLite（`chat_session`/`chat_turn`），`trae-db.js:147-163` 能读到本地 `session_id`。
- `src/lib/rollout.js:27520-27860` 的本地库同步只调用 `enqueueTouchedBuckets`（`:27855`）；**没有**调用 `appendTraeCnSessionStates`。
- 全仓 `appendTraeCnSessionStates` 唯一调用点是 `rollout.js:27502`（官方 API 路径）。

**结论 A1：本地数据库采集不产生 `account_session_state`。** 它只产生 `source='trae-cn'` 的小时桶行。

### A3 ingest 与小时表

- `dashboard/edge-patches/tokentracker-ingest.ts:102-130` 同时接收 `buckets` 与 `account_session_states`；状态最多 500 条。
- 小时表写入：`migrations/20261213060000_self-host-trae-cn-bill-credits.sql:118-160`。
- 同一批内 `DISTINCT ON (hour_start, source, model)` 去重；不同设备各自上传时仍是不同行。
- 所有行（含账号级 TRAE CN 快照）都写入**上传设备的 `device_id`**（`:133`：`v_token.device_id`）。
- 小时表主键：`(user_id, device_id, hour_start, source, model)`（`scripts/self-host/baseline.sql:38-56`）。
- 小时表**没有** `session_id`，也**没有**采集路径字段；唯一可区分维度是 `source`、`device_id` 和模型/时间。

### A4 五个问题的直接回答

| # | 问题 | 结论 | 证据 |
|---|---|---|---|
| 1 | 本地数据库采集是否产生 `account_session_state`？ | **否** | 唯一调用点 `rollout.js:27502` 在官方 API 路径；本地库路径 `:27855` 只排桶 |
| 2 | 官方 API 与本地库生成的小时行能否区分来源？ | **否（当前 schema 不能）** | `tokentracker_hourly` 无采集路径字段；两路都写 `source='trae-cn'`，并都带上传设备 `device_id` |
| 3 | 不同设备的本地 TRAE CN 是否可能是独立用量？ | **是** | 本地库逐机读取；小时表 PK 含 `device_id`；两台设备可各写各的桶 |
| 4 | 是否有稳定身份判断两条记录属于同一实际会话？ | **只有官方 API 会话状态有 `session_id`；小时表没有** | 会话状态 PK `(user, source, session_id)`；小时表 PK 无 `session_id`；本地库虽有本地 `session_id`，但未写入小时表 |
| 5 | 机器簇去重与跨来源去重分别在哪一层？ | 机器簇在 SQL 聚合；TRAE/TRAE CN 在 ingest 与 span guard；Agent2API 只在账号聚合 | 见 D 节 |

### A5 335 行与 2,373 行的含义（只读生产证据）

- `tokentracker_account_session_states`：335 行 / `[REDACTED_TOKENS]`，最早 `2026-07-31 15:30Z`，最晚 `2026-12-12 22:00Z`。
- `tokentracker_hourly`（`source='trae-cn'`）：2,373 行 / `[REDACTED_TOKENS]`，最早 `2026-06-16 19:00Z`，最晚 `2026-12-13 00:00Z`。
- 小时表按 `(user, hour, model)` 去重后仍 2,373 行，说明**不是同一批数据的重复行**，而是会话状态表覆盖不全。
- 会话状态覆盖期内（7-31 之后）与覆盖期外的小时表均有大量未覆盖历史（精确 Token 拆解已迁至本地受控私有档案）。
- **判断**：335 行是“有稳定 session_id 的官方会话观测”；2,373 行是“官方 API + 本地库 + 旧客户端”的桶级历史。两者不是同一粒度的完整/残缺关系，不能简单 UNION ALL，也不能把小时表全部当 MAX 快照。

## B. 缓存估价链路

### B1 本机/账号链路（有效）

```text
rollout 桶 v5 cache_observed_input_tokens
  -> tokentracker_hourly.cache_observed_input_tokens
  -> cloud_ingest_usage（5 参函数携带；6 参 wrapper 委托）
  -> tokentracker_account_trae_evidence (edition, model, hits, volume)
  -> account_usage_grouped（携带 cache_observed_input_tokens / credits / cost_cny）
  -> 账号 Edge foldTraeRowCost
  -> 页面金额
```

关键位置：

- 桶字段：`src/lib/rollout.js:27540`、`:27733`。
- ingest 字段：`migrations/20261213060000...:125,130-133`。
- 证据池：`src/lib/trae-fold-evidence.js:1-140`；上传在 `src/commands/sync.js`（证据行由 `evidenceRowsForUpload` 生成）。
- 账号聚合：`migrations/20261213060000...:192-390`（`account_usage_grouped` 携带 `cache_observed_input_tokens` / `credits` / `cost_cny`）。
- 账号折算：`dashboard/edge-patches/tokentracker-account-summary.ts:1223`（`foldTraeRowCost`），调用 `:1240` 附近。
- 详情折算：`dashboard/edge-patches/tokentracker-leaderboard-profile.ts:966`，证据读取 `:916`。

生产证据池实测（只读）：`trae-cn` 9 个模型，命中率约 96.6%（精确 `volume`/`hits` 已迁本地受控私有档案）。

### B2 排行榜刷新链路（缺失）

```text
leaderboard_usage_compact / total_shard
  -> leaderboard_usage_pack（wire 只有 11 个槽，无 cache_observed_input_tokens）
  -> tokentracker-leaderboard-refresh decode
  -> computeRowCost（只按 input/output/cache 牌价）
  -> 快照 estimated_cost_usd
```

证据：

- wire 槽位：`supabase/migrations/20261209000700_tokentracker_leaderboard_refresh_rpcs.sql:809-817`；生产函数 `compact_has_cache=false`。
- refresh 计价：`dashboard/edge-patches/tokentracker-leaderboard-refresh.ts:900`（`computeRowCost`），聚合循环 `:1601`；全文件无 `foldTraeRowCost`、无 `tokentracker_account_trae_evidence` 读取。
- 对比：`tokentracker-leaderboard-profile.ts` 有 fold 与证据读取，所以**同一产品的榜单列表与详情使用了不同金额语义**。

**结论 B：排行榜在 compact wire 丢了 `cache_observed_input_tokens`，refresh 又没有读取证据池，因此无法应用 2026-11-15 的缓存折算。这是大额美元估价虚增（精确值已迁本地受控私有档案）的直接原因，不是价格表本身的问题。**

## C. 账单与积分裁定

`migrations/20261213060000_self-host-trae-cn-bill-credits.sql:1-35` 明确：

- 2026-12-12 后官方 API 会话 Token 字段出现零值，账单转向 `credits_float` / `cost_money_float`。
- `credits`、`cost_cny` 是独立展示指标；**不得进入 `total_cost_usd`**。
- API 等效价值仍由价格表 + 缓存证据折算决定。

因此前次 `row.source === "trae-cn" ? 0 : computeRowCost(row)` 是**错误推论**：它把“积分不是美元账单”误当成“API 等效价值为零”。正确做法是：

1. `computeRowCost` 给基础 API 等效价值；
2. 用 `foldTraeRowCost` + 证据池折算未观测缓存；
3. `credits` / `cost_cny` 独立展示，不混入美元估价。

## D. 既有规则与生效位置

| 规则 | 生效位置 | 测试 | 现状 |
|---|---|---|---|
| TRAE 与 TRAE CN 同小时/模型不重复计 | ingest `tokentracker-ingest.ts:280-310`（`traeCnCoverage` 跳过 `trae`）；`migrations/20261120200000_self-host-trae-span-guard.sql` | `test/local-api-trae-dedup.test.js`、`test/sync-trae-cn.test.js` | 账号链路有效；排行榜 dedup v2 无此守卫（见 W2） |
| 跨批次 TRAE 重复 | `migrations/20261120210000_self-host-ingest-trae-cross-batch-guard.sql` | `test/local-api-trae-dedup.test.js` | 生效 |
| Agent2API 与 Antigravity 重复 | `self_host_usage_hourly_dedup`（生产定义含 `agent2api`）；`migrations/20261130100000`、`20261130150000` | `test/agent2api-*`、`test/gateway-*` | **账号链路有效；排行榜链路缺失**（生产 `leaderboard_hourly_dedup_v2` 不含 `agent2api`） |
| Cursor 账号级去重 | `leaderboard_hourly_dedup_v2` cursor 分支；`account_usage_grouped` | `test/account-usage-dedup.test.js`、`test/leaderboard-machine-cluster-parity.test.js` | 生效 |
| 物理机器簇去重 | `leaderboard_hourly_dedup_v2` 第一支（`COALESCE(dm.machine_cluster_id, device_id)`）；`account_usage_grouped` 机器支路 | `test/leaderboard-machine-cluster-parity.test.js` | 生效，但仅对非账号级来源 |
| 撤销设备处理 | 第一支 `d.revoked_at IS NULL`；账号级来源（cursor/trae-cn）不走该支 | `test/leaderboard-machine-cluster-parity.test.js` | 机器级生效；账号级历史不做撤销过滤（需 W3 确认口径） |
| 历史修订 | `tokentracker_upsert_account_session_states` LWW；`account_usage_grouped` trae-cn 会话支路 | `test/account-usage-dedup.test.js` | 账号链路有效；**step 38 后排行榜不再读会话状态，修订能力丢失** |
| 金额隐私 | `leaderboard_public_page` 匿名/公开过滤；`tokentracker-leaderboard.ts` 的 device_id='' 与匿名设备不下发 | `test/leaderboard-privacy.test.js` | 生效 |

## E. W1 未决/UNKNOWN

- 335 行与 2,373 行的逐会话对应关系：**UNKNOWN**。小时表无 `session_id`，无法证明哪些桶属于同一官方会话。
- 本地库采集是否在其它版本/平台也写会话状态：**当前代码为否**；历史旧客户端是否曾写过，**UNKNOWN**（需 W3 查 archived queue/legacy 数据）。
- 撤销设备对账号级 TRAE CN 历史的正确口径：**UNKNOWN**，需 Business 裁定是否应剔除已撤销设备的本地独立用量。
