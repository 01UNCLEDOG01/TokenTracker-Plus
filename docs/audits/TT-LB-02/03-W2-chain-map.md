# W2｜六条统计链路对照表

日期：2026-12-13 17:24（Asia/Shanghai）
基线：`027671639`；只读代码/生产调查，未修改。

## 1. 对照表

| 链路 | 数据源 | SQL / RPC | Edge | 去重 | 价格与缓存折算 | 账单/积分 | 时间范围 | 隐私过滤 | 关键文件:行 |
|---|---|---|---|---|---|---|---|---|---|
| A 本机页 | 本机 cursor 小时桶（官方 API + 本地库） | 本机 `local-api` 聚合 | 无（本地 Node） | 机器簇 + 账号级（本地实现） | `computeRowCost` + `foldTraeRowCost`（证据池） | `credits` / `cost_cny` 独立 | 本机全历史 | 无（本机） | `src/lib/local-api.js:410,434,844,859` |
| B 云端账号页 | `tokentracker_hourly` + 会话状态 + 证据池 | `account_usage_grouped(_cached)` | account-summary/daily/hourly/monthly/heatmap/model-breakdown | 机器簇；cursor MAX；trae-cn 会话 LWW；agent2api 守卫 | `computeRowCost` + `foldTraeRowCost` | `credits` / `cost_cny` 经 grouped 携带 | 云端可读窗口 | 登录用户本人 | `migrations/20261213060000...:192-390`；`tokentracker-account-summary.ts:1057,1223` |
| C 排行榜账号行 | `leaderboard_usage_compact` / `_total_shard` | `leaderboard_usage_grouped` + `leaderboard_hourly_dedup_v2` | leaderboard-refresh | 机器簇；cursor MAX；**trae-cn 跨设备 MAX（step 38）**；**无 agent2api 守卫** | 仅 `computeRowCost`，**无 cache_observed、无证据、无 fold** | 快照表无 credits/cost_cny 列 | total=rollup+实时尾部；week/month=小时表 | `leaderboard_public_page` 匿名过滤 | `tokentracker-leaderboard-refresh.ts:900,1601`；`supabase/.../20261209000700...:775-825` |
| D 排行榜设备子行 | `leaderboard_usage_compact_by_device` | 同设备支路 | leaderboard-refresh | 机器簇；**排除 cursor/trae-cn** | 仅 `computeRowCost`，无 fold | 无 credits/cost_cny | week/month/total | 匿名账号不下发 devices | `migrations/20261213120000...:131`；refresh `:1857-1922` |
| E 排行榜账号详情 | `account_usage_grouped(_cached)`（账号级） | 账号 RPC | leaderboard-profile | 账号 RPC 内完整去重 | `computeRowCost` + `foldTraeRowCost` + 证据池 | `credits` / `cost_cny` | 详情窗口（日粒度） | 公开资料按授权字段 | `tokentracker-leaderboard-profile.ts:916,966,1007,1223` |
| F 排行榜设备详情 | 同上，`p_device_id` 固定机器支路 | 账号 RPC | leaderboard-profile | 账号级来源仍账号级；机器级按设备 | 同 E | 同 E | 同 E | 同 E | `tokentracker-leaderboard-profile.ts:1186-1230` |

## 2. 四个疑点的裁定

### 疑点 1：step 38 是否让独立设备的 TRAE CN 本地用量被 MAX 错误合并？

**CONFIRMED。**

- `migrations/20261213160000_leaderboard-trae-cn-hourly-source.sql` 的 trae-cn 支路使用 `DISTINCT ON (h.user_id, h.source, h.model, h.hour_start) ... ORDER BY total_tokens DESC`，**没有 `device_id`**。
- 小时表主键含 `device_id`（`scripts/self-host/baseline.sql:55`），两台设备各自本地库产生的独立用量会各占一行。
- 因此同一账号、同一小时、同一模型下，两台设备的独立用量会被 MAX 成一份。应保留“设备独有本地用量相加”，只对“同一物理机器/同一官方会话的重复上报”去重。
- 现有 `test/leaderboard-trae-cn-hourly-source.test.js` 只覆盖“两台设备同一官方快照取最大”，**没有覆盖两台设备独立用量应相加**（T03 缺位）。

### 疑点 2：排行榜是否遗漏 2026-11-15 的缓存证据折算？

**CONFIRMED（列表/账号行）；详情为部分例外。**

- `leaderboard_usage_pack` 的 wire 只有 11 槽，没有 `cache_observed_input_tokens`（`supabase/.../20261209000700...:809-817`）；生产函数 `compact_has_cache=false`。
- `tokentracker-leaderboard-refresh.ts:900` 的 `computeRowCost` 没有 fold；全文件无证据池读取。
- `tokentracker-leaderboard-profile.ts:966` 有 `foldTraeRowCost`，并在 `:916` 读取 `tokentracker_account_trae_evidence`。
- 结论：**同一个排行榜，列表与详情金额语义不一致**；列表把未观测缓存按牌价上限计，详情按证据折算。

### 疑点 3：设备子行是否仍错误排除有实际设备归属的 TRAE CN？

**CONFIRMED（排除事实）；归属正确性需 Business 裁定。**

- `leaderboard_usage_compact_by_device` 的 `cfg.account_sources = ['cursor','trae-cn']`，设备支路 `NOT (h.source = ANY(cfg.account_sources))`（`migrations/20261213120000...:131` 起）。
- 结果：设备子行完全不含 trae-cn，即使该行来自某台设备的本地库（`tokentracker_hourly.device_id` 有值）。
- 官方 API 账号级快照确实不可归属到设备；但本地库行是可归属的。当前实现把两类一起排除了。
- 公开接口实测：total 有 2 台设备子行，但 trae-cn Token 只出现在账号行；设备行之和加不回账号行（差额对应全量 trae-cn 账号级历史，精确值已迁本地受控私有档案）。

### 疑点 4：排行榜是否遗漏后续新增的跨来源去重？

**CONFIRMED（Agent2API/Antigravity 与旧 TRAE 重叠守卫）。**

只读生产函数对比：

| 检查 | 账号链路 `self_host_usage_hourly_dedup` | 排行榜 `leaderboard_hourly_dedup_v2` |
|---|---|---|
| 含 `agent2api` 守卫 | **true** | **false** |
| 含 TRAE 旧来源处理 | 由 ingest + span guard 覆盖 | 只有 trae-cn 分支；无旧 TRAE 跨来源守卫 |
| 含 cursor 账号级去重 | true | true |
| 含机器簇去重 | true | true（仅非账号级） |

- `migrations/20261130150000_self-host-leaderboard-agent2api-dedup.sql` 实际改的是 `self_host_usage_hourly_dedup`，不是排行榜 dedup v2；标题里的 “leaderboard” 指账号榜单聚合，易误导。
- 因此排行榜可能把 Agent2API 与 Antigravity 的重复用量各计一次；需 W4 用 T11 固化 RED 测试。

## 3. 链路差异汇总

| 差异 | 影响 | 状态 |
|---|---|---|
| trae-cn 小时行跨设备 MAX | 独立设备用量被吞 | CONFIRMED |
| compact wire 缺 cache_observed | 列表金额按未缓存上限 | CONFIRMED |
| refresh 无证据池/fold | 列表与详情金额不一致 | CONFIRMED |
| 设备子行排除 trae-cn | 可归属设备用量缺失 | CONFIRMED（归属规则待裁定） |
| 排行榜无 agent2api 守卫 | 跨来源重复可能计两次 | CONFIRMED |
| 排行榜 dedup 无旧 TRAE 跨来源守卫 | trae/trae-cn 可能重叠 | CONFIRMED（需 T09 量化） |
| total 用 rollup + 尾部 | 只改 dedup 不足以重算历史 | CONFIRMED（W6） |
| 快照表无 credits/cost_cny | 榜单无法独立展示账单/积分 | CONFIRMED（产品规则要求独立统计） |

## 4. 行号索引

- 机器簇/cursor/trae 分支：`migrations/20261213160000...` 全文；`leaderboard_hourly_dedup_v2` 生产定义。
- compact wire：`supabase/migrations/20261209000700_tokentracker_leaderboard_refresh_rpcs.sql:775-825`。
- 设备支路：`migrations/20261213120000_leaderboard-account-first.sql:131`；refresh `:1857-1922`。
- 账号聚合：`migrations/20261213060000...:192-390`。
- 本机 fold：`src/lib/local-api.js:844`。
- 账号 fold：`tokentracker-account-summary.ts:1223`。
- 详情 fold：`tokentracker-leaderboard-profile.ts:966`。
- 列表计价：`tokentracker-leaderboard-refresh.ts:900,1601`。

## 5. UNKNOWN

- 335 行会话状态与 2,373 行小时桶的逐会话映射：无 `session_id`，**UNKNOWN**。
- 已撤销设备是否应剔除其账号级 TRAE CN 历史：产品口径未定，**UNKNOWN**。
- total rollup 的起始水位与可恢复范围：待 W6 只读调查，**UNKNOWN**。
- 旧客户端是否曾写入会话状态：需 W3 查历史队列，**UNKNOWN**。
