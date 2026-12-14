# TT-LB-02｜W6-R 历史分量集成收口验收证据

> 本记录仅含合成夹具与脱敏测试证据；代码与迁移严格隔离在 `fix/leaderboard-accounting-parity`，未触及 `main`、未部署生产、未写入生产库/cron/台账。

## 1. 冻结锚点与范围

| 项目 | 值 |
|---|---|
| 隔离分支 | `fix/leaderboard-accounting-parity` |
| 前序 W6 候选（88598f8a） | `88598f8a1865b1074800aeb56ad9c9085fd8ae7c` |
| 交接基线（3434c202） | `3434c202405b088a3ba1c5196c2fa44fee5ad241` |
| **W6-R 代码冻结 SHA** | `a79a1b376cc36624d38af1a315b7e32ce07e2d68` |
| 同期观测 `origin/main` HEAD | `bfcdb2d2fc9d2cc77b90fbe993b3805cfa0721cb` |
| 保留正式发布阻塞 | `P0-A`、`P0-B`、`L02` |

## 2. 独立核查发现与 W6-R 逐项整改

### 2.1 历史计价分量接入真实 refresh（W6-R #1）
- **原问题**：`88598f8a` 中 `tokentracker-leaderboard-refresh.ts` 未调用 `leaderboard_pricing_components_combined_v1`，也未推进 `pricing_daily_v1`；`buildReportedCostMaps` 第 1167 行遗漏 `row.device_id`，同设备混合 reported/unreported 无法正确拆分；`test/helpers/self-host-fixture.cjs` 的 `installRefreshSchema()` 会用 step 39 覆盖 step 45 `leaderboard_usage_grouped_total_shard`。
- **修复**：
  - [tokentracker-leaderboard-refresh.ts](../../../dashboard/edge-patches/tokentracker-leaderboard-refresh.ts) 在读取聚合/分量前 fail-closed 调用 `leaderboard_pricing_daily_advance_v1`（失败返回 500 `stage: "pricing_history_advance"`）；修正 `buildReportedCostMaps` 使用 `pricingComponentKeys(row, row.device_id || undefined)`。
  - [self-host-fixture.cjs](../../../test/helpers/self-host-fixture.cjs) `installRefreshSchema()` 补齐应用 `20261214120000`–`20261214150000` Supabase 迁移。
  - 通过 `node scripts/supabase/build-migrations.cjs` 与 `node scripts/supabase/build-functions.cjs` 同步生成物（`supabase/migrations/20261209000000_tokentracker_init.sql` 与 `supabase/functions/tokentracker-leaderboard-refresh/index.ts`）。

### 2.2 原始历史部分/全部缺失不得误标 complete（W6-R #2）
- **原问题**：step 46 在 `v_rows > 0` 时即标 `coverage_status = 'complete'`、`0` 行时标 `'canonical_empty'`，忽略 `tokentracker_leaderboard_rollup_daily_v2` 与已提交 `tokentracker_usage_archive_manifest` 的原始记录缺失。
- **修复**：新增 step 47（[20261214150000_leaderboard-pricing-history-integration.sql](../../../migrations/20261214150000_leaderboard-pricing-history-integration.sql) 及托管镜像 [20261214150000_leaderboard_pricing_history_integration.sql](../../../supabase/migrations/20261214150000_leaderboard_pricing_history_integration.sql)，登记于 [manifest.cjs](../../../scripts/self-host/manifest.cjs)），替换 `leaderboard_pricing_daily_rebuild_v1(date, date)` 与 `tokentracker_leaderboard_rollup_daily_v2` / `tokentracker_usage_archive_manifest` 对账，存在缺失时标为 `'incomplete'`；`combined_v1` 命中非 `'complete'`/`'canonical_empty'` 历史日 fail-closed 报错阻断发布（实测：`leaderboard pricing coverage gap for day 2026-12-10 (status incomplete)`）。

### 2.3 历史分量与实时尾部统计边界（W6-R #3）
- **原问题**：step 46 `combined_v1` 对 `period='total'` (`1970-01-01`) 执行 `generate_series` 全日连续校验必败；`p_from > v_through` 时错误向尾部传递 `v_cut`；缺少非零点边界处理；`tokentracker_leaderboard_rollup_meta_v2` 缺表或空表时崩溃。
- **修复**：step 47 重写 `leaderboard_pricing_components_combined_v1(timestamptz, timestamptz, uuid, uuid, text[])`，增加 `leaderboard_pricing_min_history_day(date)`，修复 `1970-01-01`、`p_from > v_through`、非零点时间窗、`p_sources` 过滤及 `to_regclass('tokentracker_leaderboard_rollup_meta_v2') IS NOT NULL` 兜底；`leaderboard_trae_pricing_components` 与 `leaderboard_reported_cost_components` 统一委托 `leaderboard_pricing_components_combined_v1`。

### 2.4 无设备归属账号历史（W6-R #4）
- **原问题**：`tokentracker_leaderboard_pricing_daily_v1.device_id` 原主键为 `NOT NULL`，遇到 `R01-D`（全设备已吊销的 `cursor`/`agent2api`）返回 `device_id IS NULL` 时 `rebuild_v1` 崩溃。
- **修复**：step 47 移除旧主键及 `device_id` `NOT NULL` 约束，改为唯一索引 `(user_id, COALESCE(device_id, '00000000-0000-0000-0000-000000000000'::uuid), (device_id IS NULL), day, source, model, pricing_tier, fold_class)`，通过真实 handler 链路 `W6-R-04` 验证。

### 2.5 历史分量的修订、失效、删除及重建（W6-R #5）
- **修复**：step 47 新增 `leaderboard_pricing_daily_invalidate_v1(date, date)`，并在 `tokentracker_hourly`、`tokentracker_devices`、`tokentracker_device_machine` 上挂接语句级触发器将对应历史日 `coverage_status` 置为 `'stale'`；下一次 `refresh` 通过 `leaderboard_pricing_daily_advance_v1` 优先重算 `'stale'` 与未覆盖闭日，通过 `W6-R-05` 验证。

### 2.6 重建断点、校验和备份与事务回滚（W6-R #6）
- **原问题**：[rebuild-pricing-history.cjs](../../../scripts/leaderboard/rebuild-pricing-history.cjs) 重复以相同 `--from/--to` 执行时会因 `checkpoint.next === to` 跳过全部批次；JSON 写入非原子；缺少备份 SHA-256 校验；`--rollback` 未用行级恢复与行数核验。
- **修复**：补充严格 CLI 校验、`--stop-after-batches`、Postgres `to_jsonb` 备份与 SHA-256 校验、临时文件原子 rename、checkpoint `in_progress`/`complete` 状态隔离（同参数重跑真执行、冲突活动区间拒绝）及基于 `jsonb_populate_recordset` + 行数校验的事务回滚（`W6-D / W6-R` 验证）。

### 2.7 step 36–38 生产迁移登记安全补偿（W6-R #7）
- **原问题**：直接重跑 step 36/37/38 会由 step 37 删除 `device_id <> ''` 快照并把 step 39+ 函数体回退至 W4/W5 前实现，且原 D 项未做安装中途故障回滚。
- **修复**：新增只校不重跑的 [reconcile-ledger.cjs](../../../scripts/self-host/reconcile-ledger.cjs)（校验既有校验和与库内真实对象），并在 [w6-installer-ledger.test.js](../../../test/w6-installer-ledger.test.js) 增加补偿安全（C）与中途故障注入事务回滚（D）实测。

### 2.8 `027671639` 继承护栏门禁（`backend-hot-path-guardrails.test.js:311` 与 `:620`）
- **核查结论**：
  - `:311` 原意是确保全量分片行经过 Edge TypeScript 规范计价并禁止旧版对 `trae-cn` 人为归零；W5/W6 改为组件/reported 路由后仍 100% 在 Edge 侧完成规范计价且不归零。未删除或放宽原防归零意图，适配为检验 component/reported 路由与反归零约束。
  - `:620` 原意是确保账号计价副本查询 `tokentracker_account_trae_evidence`；W5-R2 已将该读取收口到 `_shared/account-pricing-components.ts` 的 `readTraeEvidenceRows(client, userId)`，据此适配对应断言并验证。

## 3. 代码冻结态实际验证输出

以下均在代码冻结提交 `a79a1b376cc36624d38af1a315b7e32ce07e2d68` 最终落盘状态（LF/CRLF 规范化完成、`git diff --check` 零空白错误）之后实跑取得：

1. **快速门禁**：
   - `node scripts/validate-fast.cjs` -> **11/11 PASS**（exit code 0）
2. **W6 / W5 / 护栏与 W5-R1 刷新套件**：
   - `node --test test/backend-hot-path-guardrails.test.js test/w5-pricing-components.test.js test/w6-pricing-history.test.js test/w6-rebuild-tool.test.js test/w6-installer-ledger.test.js test/w5-r1-refresh.test.js` -> **58/58 PASS**（0 fail, 0 skip, exit code 0）
3. **W5-R1 正式合同验证（真实 handler E2E）**：
   - `node --test test/w5-r1-verify.test.js` -> **13/13 PASS**（0 fail, 0 skip, exit code 0）
   - **偶发问题如实披露**：此前 7 文件混合跑（70/71）曾命中 1 次 `V07` 随机 UUID 排序偶发失败（`1.32 != 0.035399999999999994`）。根因为既有 [w5-r1-verify.test.js](../../../test/w5-r1-verify.test.js#L331-L338) 未排除 `users[0]`（`isolation.owner` 含额外 `glm-5.2` 1000000 tokens）随机按 UUID 升序落入第 2 页 `tailIds` 的情况（约 4% 概率），非 W6-R 引入；尊重 W5-R1-VERIFY 已结项边界未擅改该测试文件，提交 Business 评估是否纳入 W7 修复。
4. **W4 / W5-R2 / Self-Host / Supabase 回归**：
   - `node --test test/w5-r2-unified-pricing.test.js test/w5-r2-self-host-writer.test.js test/leaderboard-canonical-usage.test.js test/leaderboard-trae-cn-hourly-source.test.js test/leaderboard-error-response.test.js test/supabase-self-host.test.js test/self-host-runtime-bundles.test.js` -> **61/61 PASS**（0 fail, 0 skip, exit code 0）

## 4. 仍保留的阻塞与未验证项

- **正式发布阻塞保留**：`P0-A`（跨 RPC 读取一致性）、`P0-B`（快照发布非原子）、`L02`（自托管机器簇重复计价及失败保护）。
- **生产只读/配置未知项保留**：未连接生产写入，生产历史覆盖率、生产执行计划及 `db-max-rows` 保持 UNKNOWN。
- **未执行禁止项**：未推 `main`、未部署生产、未跑生产历史重建/迁移补偿、未改生产 cron/版本号、未进入 W7。
