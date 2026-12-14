# W6｜历史 rollup 调查与设计

日期：2026-12-14
基线：`cfceecdb635c5779f04dfa06b9e2be4362fd9ded`

## 1. 实际链路清单

| 对象 | 实际语义 | 历史可重估性 |
|---|---|---|
| `leaderboard_canonical_hourly` | 机器簇、Cursor owner、Agent2API owner、TRAE span guard 去重后的规范行 | 有原始小时行时可重算 |
| `leaderboard_hourly_dedup_v2` | 规范行按 `user,source,model,hour` SUM | 只有 Token，无 eligible/金额 |
| `leaderboard_usage_grouped` | 读 total rollup + 实时尾部，按 user/source/model/tier 聚合 | 依赖 total rollup |
| `leaderboard_usage_grouped_total_shard` | 按 UUID 分片读 total rollup；原实现 `p_to < through` 仍读全量 total | 已由 step45 修复 |
| `leaderboard_usage_compact` | 周/月读 daily rollup + 实时尾部 | 无 tier/device/eligible |
| `leaderboard_usage_compact_by_device` | 从 canonical 行按 device 聚合 | 全量小时扫描，≈98% 覆盖边界 |
| `leaderboard_rollup_daily_replace_v2` | 按 UTC 日 DELETE + 从 `leaderboard_hourly_dedup_v2` 重建 | 只有六列 Token |
| `leaderboard_rollup_total_v2` | daily 的 all-time 聚合，按 user/source/model/tier | 无 day/device/eligible |
| `leaderboard_rollup_meta_v2` | `through` 为已闭合历史边界，`repair_from` 为下一轮修复起点 | 控制历史/尾部边界 |
| 三个 total 触发器 | daily INSERT/UPDATE/DELETE 增量维护 total | 只维护六列 Token |

结论：

1. 当前历史写入函数使用 `leaderboard_hourly_dedup_v2`，即 step39 规范行再按 user/source/model/hour 合并。
2. `through` 是已闭合到该时刻之前的历史边界；实时尾部从 `through` 开始。
3. `repair_from` 是循环修复窗口起点，不是历史完整性证明。
4. 历史汇总、实时尾部边界在 week/month 路径上按 `LEAST(through,p_to)` 切日；total 路径原实现没有正确裁剪 `p_to < through`。
5. 哪些历史区间仍有原始小时记录：**UNKNOWN**，需要生产只读核验；不能因某天有原始行就认定该日完整。
6. 哪些区间只剩历史汇总：**UNKNOWN**，同上。
7. 当前历史是否存在 Token/金额/设备归属重复或缺失：**UNKNOWN**；旧 daily/total 无 device/eligible，无法从旧表反推。
8. Cursor/Agent2API/机器簇变化/撤销设备对旧历史的影响：旧 daily 已丢失 device/owner 维度，无法无损重建；只能标记覆盖缺口。

## 2. W6-A 修复：p_to 早于 through

RED：through=`2026-05-11`，p_to=`2026-05-10`，total rollup 存 2000（含 5 月 10 日 12:00 的未来行），实际 total shard 返回 2000；正确 1000。

修复：step45 在 `p_to < through` 时不再读 total rollup，直接从 `leaderboard_canonical_hourly(1970-01-01,p_to)` 重建该历史窗口。GREEN 返回 1000。

代价：历史 total 查询会走 canonical 扫描；只在 `p_to < through` 的罕见路径发生。生产查询计划 UNKNOWN。

## 3. W6-B 历史分量设计

新增 `tokentracker_leaderboard_pricing_daily_v1`，独立于旧 daily/total 主键：

- 维度：`user_id, device_id, day, source, model, pricing_tier, fold_class`
- Token：total/input/output/cached/cache_creation/reasoning/cache_observed
- 逐规范行 `eligible_fold_input_tokens` 的可加和
- `reported_cost_usd`
- `unreported_*_tokens` 完整分项
- `conversations, credits, cost_cny`
- `coverage_status, data_version, rebuilt_at`

不存最终美元估价；价格/证据变化时由 Edge 价格模块重新计算。

非线性规则：

- 50% 门禁和 Math.min 在规范行上算完，只保存可加和的 eligible。
- `pricing_tier` 保留为维度，避免把峰谷价合并。
- reported 与 unreported 分开，避免一笔报告成本覆盖整个 dim。

## 4. W6-C 组合读取

新增 `leaderboard_pricing_components_combined_v1(p_from,p_to,p_user_from,p_user_to)`：

- 历史：`[p_from, min(through,p_to))` 读 daily 分量表；
- 实时尾部：`[min(through,p_to), p_to)` 读 canonical 行并逐行算 eligible；
- 两段按相同维度 UNION ALL 后 SUM，不重叠、不遗漏；
- 历史日缺 meta 或 `coverage_status` 非 complete/canonical_empty 时直接 RAISE `coverage gap`，拒绝发布不完整金额；
- 保留 UUID 用户分片参数，不按分片重扫全用户。

旧 daily/total 表不改主键、不改读取合同；新表是独立兼容轨道。

## 5. W6-D 重建工具

`scripts/leaderboard/rebuild-pricing-history.cjs`：

- `--dir` 已安装的 PGlite 目录；生产 DSN 执行未实现。
- `--from --to --batch-days` 分批调用 `leaderboard_pricing_daily_rebuild_v1`。
- `.pricing-rebuild-checkpoint.json` 断点续跑。
- 首次运行保存 `.pricing-rebuild-backup.json`；`--rollback` 删除范围并恢复备份。
- 重建按 UTC 日 DELETE + INSERT，重复执行不累计。
- 只重建计价分量，不 TRUNCATE 生产全表。

## 6. W6-E 迁移登记

现状：

- `manifest.cjs` 的 step36/37/38 已登记，但生产实际执行与登记可能不一致；step39–46 为候选。
- `install.cjs` 以 `(step, checksum)` 记录；checksum 不匹配直接 RAISE；整个安装在一个事务 + advisory lock 内。
- 两条轨道：self-host manifest/install 与 `supabase/migrations` + 生成 init。

隔离演练：

- A 全新安装：ledger 行数等于 manifest 步数。
- B 已完整登记升级：重复安装行数不变。
- C step36/37/38 未登记但实际已执行：删除 ledger 后在隔离库重放成功，函数/表仍在。
- F checksum 篡改：安装器拒绝，不重放。
- D 中途失败：install 使用单事务，失败整体回滚；未单独注入断点，标记为**事务保证，未做故障注入演练**。

生产补偿：只提交方案与前置检查，不写生产 ledger。不得仅凭函数存在认定迁移完整执行。

## 7. W6-F 旧 cron

沿用 `10-M02-cron-remediation-plan.md` 的取证：

- jobid=3 `tokentracker-leaderboard-devices`，`33 * * * *`，调用已删除的 `leaderboard_device_snapshot_refresh()`；05:33Z 起每小时失败。
- jobid=2 `tokentracker-leaderboard-refresh-hourly` 正常，必须保留。
- 安装器 manifest/迁移中没有任何 `cron.schedule` 重建 jobid=3；重复安装不会复活。
- 正式操作只允许 `cron.unschedule(3)`，执行前重新核对 jobid/jobname/command/database/username/active/schedule/最近结果；禁止 `DELETE FROM cron.job` 或按名称模糊删除。

本轮未连接生产 cron，未执行退役。

## 8. 覆盖与性能

- 本地 PGlite 测试：W6 历史 SQL 4 项 12.5s；W6-A0 15.6s；H13 16.2s；ledger 12.8s；重建工具 27s。
- 生产数据规模、查询次数、扫描范围、响应体大小、分片边界、重建批次耗时、峰值资源、查询计划：**UNKNOWN**，需生产只读核验。
- 生产 `db-max-rows`、历史原始行保留率、历史汇总覆盖：**UNKNOWN/BLOCKED**。
- 最小只读核验权限：对 `tokentracker_hourly`、`tokentracker_leaderboard_rollup_*`、`tokentracker_leaderboard_pricing_*` 的 SELECT，及 `EXPLAIN`；不申请写权限。
