# W4-R｜独立审查整改记录

日期：2026-12-13 17:59（Asia/Shanghai）
基线：`71de35fbd`；继续隔离分支，未部署生产、未推 main、未改版本。

## R01｜Cursor / Agent2API owner 归属

### 代码差异

- `leaderboard_canonical_hourly` 的 `cursor_owner` / `gateway_owner` 删除 `hour_start >= p_from AND < p_to` 限制；保留 `p_user_from/p_user_to` UUID 分片范围、活跃设备、实际存在对应来源、`created_at, device_id` 确定性排序。
- Cursor 规范行：有 owner 时只保留 owner 的行；无 owner 时保留账号级全部行，`device_id=NULL`。与账号函数 `cursor_owner` 分支一致。
- 账号/设备仍同源；设备行不伪造归属。

### 测试

| 编号 | 场景 | 结果 |
|---|---|---|
| R01-A | 旧 owner 只有旧月份，新设备本周有记录 | owner 不随周期变化；周范围按 owner-only 语义为空（记录为历史限制） |
| R01-B | 两设备同桶 Cursor 1000/1500 | 账号函数 1000 = 排行榜 1000；归属最早 owner |
| R01-C | 旧 owner 撤销 | 归属切换到下一活跃设备；总额 500 |
| R01-D | 无活跃 owner | 账号行保留 1000；设备行 0；`device_id=NULL` |
| R01-E | Agent2API owner 跨 week/month/total | 三个周期均归属同一最早 owner |

**R01.8 记录**：owner-only 规则会丢失“非 owner 设备独有”的 Cursor 历史（R01-A 周范围即 0）。本轮不改变账号页 Cursor 历史选取规则；如需修复，需 Business 另裁定。

## R02｜Agent2API 完整元组

### 代码差异

- `base` 增加 `h.conversations`；规范函数返回 `conversations`。
- `agent_rows` 的 `DISTINCT ON` 与 `ORDER BY` 加入 `conversations`，与最新 `account_usage_grouped` 的完整元组一致（Token 分项 + conversations + cache_observed + credits/cost_cny + total_cost_usd）。
- 保留别名归一化与 Antigravity 一小时跨度守卫。

### 测试

| 编号 | 场景 | 结果 |
|---|---|---|
| R02-A | 两设备 Token 分项与 conversations 全同 | 只计 1000 |
| R02-B | Token 相同、conversations 1/2 | 账号 2000 = 排行榜 2000 |
| R02-C | Token 总量相同、input/output 分项不同 | 账号 2000 = 排行榜 2000 |
| R02-D | 同一 Agent2API 用户跨 UUID 分片 | 不重复、不丢失；范围外用户不进入 |

## R03｜零 Token 账单与旧 TRAE 重叠

**结论：存在真实不一致，未擅自修改跨来源合同。**

| 环节 | 行为 | 证据 |
|---|---|---|
| 本机 `local-api` | 只有 `total_tokens > 0` 的 trae-cn 行进入覆盖率集合 | `src/lib/local-api.js:1311-1318` |
| ingest | 只有 `total_tokens > 0` 的 trae-cn 行进入 `traeCnCoverage` | `tokentracker-ingest.ts:280-310` |
| `account_usage_grouped` | span guard 只判断存在，无 Token 过滤 → 会排除旧 trae 1000 | SQL 实现 |
| `leaderboard_canonical_hourly` | 同样无 Token 过滤 → 排除旧 trae 1000 | W4 候选 |

RED 测试：旧 trae 1000 + trae-cn 0 Token/10 credits/¥2，同模型时间重叠；当前 `sumV2=0`、账号 `=0`，而 ingest/local 会保留旧 1000。

**最小方案（未实施，待批准）**：在两处 span guard 增加 `AND tc.total_tokens > 0`。这会改变账号页既有跨来源去重合同，需 Business 批准；ingest 无需改动。

## R04｜旧/新真实函数对拍

两个独立 PGlite：旧库安装全量后重放 step37+38 函数；新库装到 step39。同一合成数据调用真实 `leaderboard_hourly_dedup_v2` 与 `leaderboard_usage_compact_by_device`。

| 场景 | 旧 | 新 |
|---|---:|---:|
| 独立 TRAE CN 1000+600 | 1000 | **1600** |
| TRAE CN 设备子行 | 0（缺失） | **1000** |
| Agent2API + Antigravity 重叠 | 2000 | **1000** |
| Cursor 1000+1500 同桶 | 1500（全设备 MAX） | **1000（owner-only，与账号一致）** |
| 两设备相同 Agent2API 元组 | 2000 | **1000** |

测试：`test/leaderboard-w4r-parity.test.js` **5/5 pass**。

## R05｜权限与性能

- 权限：`anon` / `authenticated` 对 `leaderboard_canonical_hourly` 的 EXECUTE 均为 **false**；既有 `leaderboard-privacy` 回归通过。
- 分片：`leaderboard_usage_grouped_total_shard` 重写，把 `p_user_from/p_user_to` 传入 `leaderboard_canonical_hourly(v_cut,p_to,p_user_from,p_user_to)`；R05-B/R02-D 验证范围外用户不进入、边界不重复。
- 查询计划（生产只读，2026-12-01~12-13 基础扫描）：`Index Scan using tokentracker_hourly_user_time_idx` + `Memoize` on `tokentracker_device_machine_pkey` + `Hash Join` devices；外层 `Function Scan`。**不声称全函数只扫一次表**；以实际计划为准。
- 保留 `statement_timeout`（canonical 25s、device 120s、total shard 8s）、`work_mem`、`search_path`。
- 账号行与设备行同一次刷新、同一规范函数派生；T15 对拍 1600=1600。

## 迁移纪律

- step 39 **未安装于生产**：`to_regprocedure(leaderboard_canonical_hourly) IS NULL`；`tokentracker_self_host_installations` 无 step 39。
- 因此修订未发布的 step 39 候选；原 `71de35fbd` 保留为审查历史。
- step 38 及以前未修改；校验和：

| step | SHA-256 |
|---|---|
| 36 | `c3a0be92e3586f584415acc329412ec1494b48a834226e269da87735cdf7b860` |
| 37 | `112be9341fc070c85c47b62e4f002630b683d1db1d97aad7c5dbec19aa4493ea` |
| 38 | `5c67646ee605e0682f1e016382b67b3df02b6610b6e33a1de95dde715b9705ed` |

- step 39 新校验和：self-host `d1a4dab8589e4a68bc513e3a6e867433255b7d43cee176aca6e5254bbc563841`；hosted `dce0a587906b4e5a6ab761f9df355d72be9e159e1f329b5f87f20022d68c70d7`。
- 两轨道仅授权角色不同（忽略换行）。
- 未 force-push。

## 测试汇总

| 测试 | 结果 |
|---|---|
| W4 场景（含 R01/R02/R03/R05） | **24/24 pass** |
| 旧/新对拍 | **5/5 pass** |
| 最终 W4 定向（canonical+trae+account-first+parity） | **44/44 pass** |
| 相关回归 | **99/99 pass** |
| 自托管安装器幂等 | **22/22 pass** |
| validate:fast | **11/11 pass** |
| git diff --check | exit 0 |

## 状态

**W4-R CANDIDATE READY FOR BUSINESS REVIEW**。R03 未决合同变更等待批准；W5 未开始。
