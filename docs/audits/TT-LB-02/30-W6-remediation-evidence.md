# W6｜实施与验收证据

日期：2026-12-14
状态：**W6 CANDIDATE READY FOR BUSINESS REVIEW**

## 1. W6-A0 / L01

新增 step44 `leaderboard_reported_cost_components`：

- 从 `leaderboard_canonical_hourly` 读取 grok/cline/qoder；
- 正报告成本行累加 `reported_cost_usd`；
- 无报告成本行保留完整 `unreported_*_tokens`；
- 不在混合聚合 dim 上直接用 `total_cost_usd > 0` 覆盖整维金额。

Edge refresh：

- `buildReportedCostMaps` 同时构建账号/设备映射；
- 账号与设备金额均使用 `reportedCostForRow`；
- 分量失败返回 500，不写部分金额。

真实 refresh 反例：

- 同用户、同 grok-4、同价格档位；
- 设备 A reported=$1.25；
- 设备 B 未报告，按价格估算=$3.00；
- 账号快照/详情 = $4.25；设备金额分别 $1.25/$3.00。
- 测试：`W6-A0: leaderboard refresh prices reported + unreported rows separately` PASS。

## 2. W6-A 历史调查与 p_to 修复

RED：through=`2026-05-11`，p_to=`2026-05-10`，total rollup=2000，实际返回 2000；正确 1000。

修复：step45 `leaderboard_usage_grouped_total_shard` 在 `p_to < through` 时改读 canonical 历史，不再读全量 total rollup。

GREEN：`W6-A RED: total shard must not read future total rollup when p_to < through` PASS。

完整链路调查见 [29-W6-audit-and-design.md](./29-W6-audit-and-design.md)。

## 3. W6-B/C 历史分量

新增 step46：

- `tokentracker_leaderboard_pricing_daily_v1`
- `tokentracker_leaderboard_pricing_meta_v1`
- `leaderboard_pricing_daily_rebuild_v1(date,date)`
- `leaderboard_pricing_components_combined_v1(from,to,user_from,user_to)`

测试（真实 SQL）：

| 用例 | 覆盖 | 结果 |
|---|---|---|
| H01/H02/H03/H04/H09/H12 | 历史 50%/Math.min、reported+unreported、重复重建、覆盖缺口 | PASS |
| H05/H06 | through 边界无重叠/无遗漏；p_to 早于 through 不含未来 | PASS |
| H07/H10 | observed-only 修订更新 eligible、Token 不变、可重估 | PASS |
| H11 | UUID 分片不跨用户 | PASS |

关键断言：

- H01 历史 total=7,000,000，eligible=4,600,000，reported=1.25，unreported total=6,000,000。
- 重复 rebuild 后数值不变，不累计。
- 删除某日 meta 后 combined 抛 `coverage gap`，不发布不完整金额。
- H05 through 前后历史+尾部 total=7,000,000；p_to 早于 through 只返回 1,000,000。

## 4. W6-D 重建工具

`scripts/leaderboard/rebuild-pricing-history.cjs` 真实演练：

- 3 天数据、`--batch-days 1`，分批完成；
- 重复执行 `--batch-days 2`，行数仍为 3，不累计；
- `--rollback` 后 daily/meta 行数归零；
- 测试：`W6-D: rebuild tool is batched, resumable, idempotent and rollbackable` PASS。

未在生产执行。

## 5. W6-E 安装器 ledger

测试：`test/w6-installer-ledger.test.js`

- A 全新安装：ledger 行数=manifest 步数 PASS。
- B/E 重复安装：行数不变 PASS。
- C 删除 step36/37/38 ledger 后在隔离库重放：成功，关键函数仍存在 PASS。
- F 篡改 checksum：安装器拒绝，不重放 PASS。
- D 中途失败：install 单事务回滚；未单独注入故障，标记为**事务保证，未做故障注入演练**。

## 6. W6-F 旧 cron

- 安装器 manifest/迁移无 `cron.schedule` 重建旧 jobid=3。
- 正式退役方案仍为 `cron.unschedule(3)`，执行前必须重新核对 jobid/jobname/command/database/username/active/schedule/最近结果。
- 本轮未连接生产 cron、未执行退役。

## 7. W6-G 其他

- H13：week/month/total 真实 refresh + 公开详情均为 $4.25 PASS。
- H14：ledger A/B/C/F PASS。
- H15：仅方案与隔离核对，生产 cron 未操作。
- H08：daily INSERT/UPDATE/DELETE 与 total 同步沿用 W4 回归（`leaderboard-rollup-correction` 等）PASS；W6 新表不修改旧触发器。
- 两个 P0 反例继续保留，成功复现不代表修复。

## 8. 性能与覆盖

本地 PGlite：

- W6 历史 SQL 4 项：12.5s
- W6-A0：15.6s
- H13：16.2s
- ledger：12.8s
- 重建工具：27s

生产数据规模、查询次数、扫描范围、响应体大小、分片边界、重建批次耗时、峰值资源、查询计划：**UNKNOWN**。
生产 `db-max-rows`、历史原始行保留率、历史覆盖：**UNKNOWN/BLOCKED**。
本地 PGlite 不代表正式 PostgreSQL 性能。

## 8A. 总门禁

```bash
node --test test/w6-pricing-history.test.js test/w6-rebuild-tool.test.js \
  test/w6-installer-ledger.test.js test/w5-r2-unified-pricing.test.js \
  test/w5-r2-self-host-writer.test.js
# # tests 29 / # pass 29 / # fail 0

node --test <W5-R1-VERIFY + W4 + 隐私 + parity + 自托管 + 安装器>
# # tests 197 / # pass 197 / # fail 0

node --test test/supabase-self-host.test.js test/self-host-runtime-bundles.test.js
# # tests 4 / # pass 4 / # fail 0

node scripts/validate-fast.cjs
# validate-fast: 11 项全部通过
```

原始日志：`w6-special.log`、`w6-regression2.log`、`w6-generated.log`、`w6-validate-fast2.log`。

## 9. 台账

- P0-A：跨 RPC 读取版本一致性，保留。
- P0-B：账号/设备快照发布非原子，保留。
- L01：排行榜权威报告成本混合计价，W6-A0 已修复。
- L02：独立自托管机器簇计价/失败保护，保留 W7。
- W7 交接：P0-A、P0-B、L02、统一发布/回滚/缓存失效、生产配置证据缺口。

## 10. 状态

**W6 CANDIDATE READY FOR BUSINESS REVIEW**。未推 main、未生产部署、未执行正式历史重建、未修改生产 cron、未 force-push。
