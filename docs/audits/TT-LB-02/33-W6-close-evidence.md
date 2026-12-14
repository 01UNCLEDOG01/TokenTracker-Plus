# TT-LB-02｜W6-CLOSE 冷热历史兼容与最终收口验收证据

- 代码冻结 SHA：`d45b2d9d8803abbb07955614b672a7812a2a52da`
- 隔离分支：`fix/leaderboard-accounting-parity`
- 前序 W6-R 冻结：`a79a1b376cc36624d38af1a315b7e32ce07e2d68`（文档 `bebfabde1140b62c79ae8511892de734d82a50d9`）
- 当前状态：**W6 CLOSED-HISTORY CANDIDATE READY FOR BUSINESS REVIEW**

## 1. W6-CLOSE 交付清单（C01–C05）

### C01｜冷热历史读取合同恢复（step 48）
- 新增迁移 [20261214160000_leaderboard-cold-hot-close.sql](../../../migrations/20261214160000_leaderboard-cold-hot-close.sql)、托管同步迁移 [20261214160000_leaderboard_cold_hot_close.sql](../../../supabase/migrations/20261214160000_leaderboard_cold_hot_close.sql) 并登记于 [manifest.cjs](../../../scripts/self-host/manifest.cjs)（`48-leaderboard-cold-hot-close`，不修改 step 38 及以前任何已上线迁移或其校验和）。
- 实现 `leaderboard_source_hourly` 与 `leaderboard_source_owner`：
  - 仅在线环境（无 `tokentracker_usage_archive_manifest` / `generations` 表）直接走 `tokentracker_hourly` 快路径，不强制依赖归档表。
  - 启用归档环境按 `user_id` 分片、`p_user_id`、`p_device_id`、`p_from`..`p_to` 与 `p_sources` 边界仅解压对应切片已提交归档，并与在线行按 `archive_revision DESC, updated_at DESC` 去重。
- 同步恢复冷热读取链路：`leaderboard_canonical_hourly`、`account_usage_canonical_rows`（与 `account_usage_grouped` 串接）、Cursor/Agent2API 全历史 owner 查询、TRAE 与 Agent2API overlap guard、`leaderboard_hourly_dedup_v2`、历史 daily/total 修复（`leaderboard_rollup_daily_advance_v2`）及账号/排行榜详情视图。
- 同步修复 [self-host-fixture.cjs](../../../test/helpers/self-host-fixture.cjs) 中 `installRefreshSchema` 回放顺序（补入 `20261213210000` 与 `20261213220000`），避免回放 `20261213190000` 时把 `account_usage_grouped` 覆盖回直读 `tokentracker_hourly` 的旧版；同时新增 `withArchive` 按时间顺序安装真实 `20261005120000_cloud-usage-archive.sql` 与 step `01..48`。

### C02｜合法冷归档与真实丢失区分（A–H 实测通过）
- 在 `leaderboard_pricing_daily_rebuild_v1` 与 `leaderboard_pricing_components_combined_v1` 中取消对 committed archive manifest 的一刀切拦截，改为校验：归档世代存在且 `status = 'committed'`、`payload` 非空数组、`md5(payload::text) = checksum`、`jsonb_array_length(payload) = row_count` 及与目标日期的修订一致性；损坏或丢失时 fail closed 拒绝发布，并保留上一有效快照及原有完整历史分量。
- `leaderboard_pricing_daily_advance_v1` 优先将无任何在线/归档/定价/rollup 证据的真正空历日快速结算为 `canonical_empty`，避免 7 日批处理额度被历史空窗耗尽。
- 在 [w6-close-cold-hot.test.js](../../../test/w6-close-cold-hot.test.js) 使用真实 `cloud_prepare_usage_archive` / `cloud_commit_usage_archive` 验证场景 A–H（纯冷归档统计、`week`/`month`/`total` refresh、账号汇总、模型明细、排行榜详情、`dedup_v2`、`p_to < through` 分片、归档后延迟上传/向下修订、热冷重叠不重复计价、分片损坏隔离及校验和破坏拒发并保旧快照）。

### C03｜历史修订同步、丢失证据留存与用户删除安全
- 为 `tokentracker_leaderboard_pricing_meta_v1` 增加 `needs_rollup_sync` 与 `delete_observed`；语句级触发器在保留在线未封口日轻量的同时，对 `rollup_daily_v2` / `meta_v1` 已有日期记录修订同步需求，并区分已提交归档下沉、`cloud_erase_user_usage`（`tokentracker.erasing_user_id`）、`cloud_reset_device_usage`（`tokentracker.resetting_user_id`）与未归档原始删除（`delete_observed = true`）。
- 修复 `leaderboard_rollup_daily_replace_v2` 中 `COALESCE(current_setting('tokentracker.in_pricing_rebuild', true), '') = '1'`（消除未设置时 `NOT NULL` 为假导致的保护失效），防止外部 `rollup_daily_replace_v2` 抹平 `incomplete` 或 `delete_observed` 缺失证据，同时在合法修订时同步更新 `rollup_daily_v2` 与 `pricing_daily_v1`。
- 将 `tokentracker_leaderboard_pricing_daily_v1`、`tokentracker_account_trae_evidence` 与剩余用户 `meta_v1` 对齐接入 `cloud_erase_user_usage`（及维护/设备重置辅助链路），并通过真实 `cloud_erase_user_usage` 调用验证删除后零残留且其他用户 100% 不受影响。

### C04｜权威报告成本（grok/cline/qoder）双向覆盖门禁
- 扩展 `account_reported_cost_components`、`leaderboard_reported_cost_components`、`leaderboard_pricing_daily_rebuild_v1` 与 `leaderboard_pricing_components_combined_v1`，同时返回 `reported_cost_usd` 及 6 列 `reported_*` + 6 列 `unreported_*` Token 分项。
- 更新 [_shared/account-pricing-components.ts](../../../dashboard/edge-patches/_shared/account-pricing-components.ts)、[tokentracker-leaderboard-refresh.ts](../../../dashboard/edge-patches/tokentracker-leaderboard-refresh.ts)、[tokentracker-leaderboard-profile.ts](../../../dashboard/edge-patches/tokentracker-leaderboard-profile.ts)、全部 6 个账号端 Edge Handler 及生成的 [supabase/functions](../../../supabase/functions)（25 个函数）与 [20261209000000_tokentracker_init.sql](../../../supabase/migrations/20261209000000_tokentracker_init.sql)：在快照写入前对账号与设备主聚合执行正向、反向及 reported+unreported Token 一致性校验，任一缺失、部分覆盖或额外残留立即 fail closed。

### C05｜确定性 V07 修复、W8 移交与保留项
- 修复 [w5-r1-verify.test.js](../../../test/w5-r1-verify.test.js) `V07` 随机 UUID 分页缺陷：`isolation.owner` 落在分页第 2 页时仍按完整 `expectedIsolation` 精确比对金额与 Token，无跳过、无放宽容差、无删除隔离断言。
- 保留 `scripts/leaderboard/reconcile-ledger.cjs`（`M01`）；精确生产补偿口径、权限、数据影响与 cron 核验移交 **W8**，本轮未在生产执行任何补偿、归档或重建。
- 明确保留 W7 正式发布阻塞：`P0-A`（跨 RPC 读取一致性）、`P0-B`（快照非原子发布）、`L02`（自托管机器簇重复计价及失败保护）。

## 2. 最终冻结代码（`d45b2d9d8803abbb07955614b672a7812a2a52da`）后实测验证记录

所有以下命令均在最后一次代码改动后于 `D:/TokenTrackerPlus/worktrees/tt-lb-02`（带 `NODE_PATH="D:/TokenTrackerPlus/repo/node_modules;D:/TokenTrackerPlus/repo/dashboard/node_modules"`）实际运行并观察到退出码为 `0`、失败数为 `0`、跳过数为 `0`：

| 批次 | 命令 | 结果 |
| --- | --- | --- |
| 快速门禁与空白检查 | `node scripts/validate-fast.cjs && git diff --check` | `11` 项全部通过，`exit 0` |
| Batch A（W6-CLOSE / W6 / W5 / 护栏） | `node --test test/w6-close-cold-hot.test.js test/w6-pricing-history.test.js test/w6-rebuild-tool.test.js test/w6-installer-ledger.test.js test/w5-pricing-components.test.js test/w5-r1-refresh.test.js test/w5-r1-verify.test.js test/backend-hot-path-guardrails.test.js` | `75/75` 通过，0 失败，0 跳过（`exit 0`） |
| Batch B（Archive / Reset / W5-R2 / Supabase / Bundles） | `node --test test/cloud-usage-archive.test.js test/cloud-usage-archive-runner.test.js test/cloud-device-usage-reset-database.test.js test/w5-r2-unified-pricing.test.js test/w5-r2-self-host-writer.test.js test/leaderboard-canonical-usage.test.js test/leaderboard-trae-cn-hourly-source.test.js test/leaderboard-error-response.test.js test/supabase-self-host.test.js test/self-host-runtime-bundles.test.js` | `107/107` 通过，0 失败，0 跳过（`exit 0`） |
| Batch C（隐私 / W4 / 安装器 / 产物校验） | `node scripts/supabase/build-migrations.cjs ...`（后清理临时 `--check`）`&& node scripts/supabase/build-functions.cjs --check && node --test test/leaderboard-privacy.test.js test/leaderboard-w4r-parity.test.js test/leaderboard-w4r2-cursor-trae.test.js test/leaderboard-machine-cluster-parity.test.js test/leaderboard-rollup-correction.test.js test/self-host-backend.test.js test/self-host-acceptance.test.js test/self-host-leaderboard-account-first.test.js test/self-host-leaderboard-device-rows.test.js test/self-host-cursor-grok-cost-migration.test.js test/validate-fast.test.js` | `89/89` 通过，0 失败，0 跳过（`exit 0`） |
