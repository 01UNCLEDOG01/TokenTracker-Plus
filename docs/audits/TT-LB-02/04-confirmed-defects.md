# 已确认缺陷清单（W1/W2 阶段）

日期：2026-12-13 17:24（Asia/Shanghai）
状态：仅确认与定级，未修；W3 继续补生产对账。

| ID | 缺陷 | 严重度 | 证据 | 影响 |
|---|---|---|---|---|
| D1 | step 38 的 trae-cn 支路按 `(user, hour, model)` 取 MAX，忽略 `device_id`，把独立设备的本地 TRAE CN 用量合并 | P1 | `migrations/20261213160000...` 的 trae-cn 分支；小时表 PK 含 `device_id`；W2 疑点 1 | 多设备用户少计 Token；T03 缺位 |
| D2 | 排行榜 compact wire 无 `cache_observed_input_tokens`，refresh 不读证据池、不跑 `foldTraeRowCost` | P1 | `20261209000700...:809-817`；`leaderboard-refresh.ts:900,1601`；生产 `compact_has_cache=false` | 列表按未缓存牌价上限估价，金额虚高 |
| D3 | 排行榜列表与详情金额语义不一致：详情有 fold，列表没有 | P1 | `leaderboard-profile.ts:966` vs `leaderboard-refresh.ts:900` | 同一账号在列表和详情看到不同金额 |
| D4 | 设备子行整体排除 `cursor` / `trae-cn`，连有 `device_id` 的本地 TRAE CN 也不显示 | P1 | `leaderboard_usage_compact_by_device` 的 `NOT (source = ANY(account_sources))` | 设备归属缺失；设备行之和加不回账号行 |
| D5 | 排行榜 dedup 缺少 Agent2API/Antigravity 跨来源守卫（账号链路有） | P1/P2 | 生产 `self_host_usage_hourly_dedup` 含 agent2api=true；`leaderboard_hourly_dedup_v2`=false；`20261130150000` 实际改的是前者 | 可能重复计 Agent2API 与 Antigravity |
| D6 | 排行榜 dedup 缺旧 TRAE 与 TRAE CN 的跨来源守卫（仅 ingest/span guard 在账号链路） | P2 | ingest `traeCnCoverage`；`20261120200000` 改 `account_usage_grouped` | trae/trae-cn 重叠可能重复 |
| D7 | 前次修复用 `row.source === "trae-cn" ? 0 : computeRowCost(row)` 把 TRAE CN 美元估价整体归零 | P1（已识别，待替换） | `leaderboard-refresh.ts:1601,1922` | 违反 2026-11-15 裁定；列表金额偏低 |
| D8 | 排行榜快照表无 `credits` / `cost_cny` 列，榜单无法独立展示 TRAE CN 账单/积分 | P2 | information_schema 无此二列 | 违反“账单/积分独立统计”展示要求 |
| D9 | M01：step 36/37/38 生效但未登记；重跑安装器会重复执行 37 的 DELETE | P1 | W0/M01 文档；`install.cjs` 逻辑 | 未来安装/升级有二次清空设备行风险 |
| D10 | M01：托管 cron job `tokentracker-leaderboard-devices` 仍存在，但函数已删，05:33Z 起每小时失败 | P2 | `cron.job` jobid=3；`job_run_details` failed | 持续失败任务；若函数被重建会恢复旧口径 |
| D11 | total 周期使用历史 rollup + 实时尾部；仅改 dedup/刷新不能保证历史全部重算 | P2 | `leaderboard_rollup_daily_*`；W6 待查 | total 与 week/month 可能继续不一致 |

## 优先级说明

- P1：直接影响用户看到的 Token/金额或存在数据二次删除风险。
- P2：口径/展示/运维缺陷，不立即破坏数据，但会造成持续偏差或告警。

## 未确认项

- 335 行会话状态与 2,373 行小时桶的逐会话映射：**UNKNOWN**（小时表无 session_id）。
- 已撤销设备的账号级 TRAE CN 历史是否应剔除：**UNKNOWN**（产品口径待裁定）。
- total rollup 水位与可恢复范围：**UNKNOWN**（W6）。
- 旧客户端是否曾写会话状态：**UNKNOWN**（W3 查历史队列）。
