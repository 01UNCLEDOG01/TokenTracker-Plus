# TT-LB-02｜W7 集成可靠性治理验收证据

- W7 代码冻结 SHA：`f60986463f80ef4745f15c399bc860910f372f8b`
- 隔离分支：`fix/leaderboard-accounting-parity`
- 已合入最新 `origin/main` 基线：`bfcdb2d2fc9d2cc77b90fbe993b3805cfa0721cb`（含成就系统阈值版本化修复 `1893f6051a3c597962e16da87aa63741d33063e1` 及文档收尾；step `<= 38` 已上线迁移及校验和与 `origin/main` 零差异）
- 前序 W6-CLOSE 冻结：`d45b2d9d8803abbb07955614b672a7812a2a52da`（文档 `cd6b8199cb5f79d4f6945a4d4a18af775688a1f6`）
- 当前状态：**W7 CANDIDATE READY FOR BUSINESS REVIEW**

---

## 1. 已解决发布阻塞与 RED → GREEN 证据

### 1.1 `P0-A`（W7-A）｜跨 RPC 读取一致性

- **历史 RED 基线**：主聚合读取（如 `leaderboard_usage_compact` / `leaderboard_usage_compact_total_shard` / 账号 RPC）完成后，若 `cache_observed_input_tokens`、TRAE 缓存证据、reported cost、UUID 分片区间、设备归属/`machine_cluster_id`、`through` 水位、冷归档世代或用户删除在读取中途发生变化（即使六项 Token 数值不变），旧实现仍可能发布或返回混合版本的金额。
- **实现架构（step 49 + Edge 共享契约）**：
  - 数据库层（[20261214180000_leaderboard-w7-reliability.sql](../../../migrations/20261214180000_leaderboard-w7-reliability.sql)）：新增 64 槽位分片表 `public.tokentracker_accounting_epoch_slots`、单调序列 `tokentracker_accounting_epoch_seq`、`tokentracker_leaderboard_read_seq`、触发函数 `leaderboard_bump_accounting_epoch()` 与只读令牌 RPC `leaderboard_read_version_token(p_include_seq boolean DEFAULT false)`；在 `tokentracker_hourly`、`tokentracker_devices`、`tokentracker_device_machine`、`tokentracker_user_settings`（含 `leaderboard_public`/`leaderboard_anonymous`/`github_url`/`show_github_url`）、`tokentracker_user_profiles`、`tokentracker_account_trae_evidence`、`tokentracker_leaderboard_rollup_meta_v2`、`tokentracker_leaderboard_pricing_meta_v1`、`tokentracker_usage_archive_manifest`/`generations` 等全部影响计价、归属、隐私与归档语义的表上挂载语句级触发器；升级 `account_usage_grouped_cached` 使用 `cache_epoch` 并保留 `'v2-ttl5m'` 键格式；允许 `account_usage_grouped_v2` 在 `0` 个激活设备（如纯 `cursor`/`agent2api` 账号级历史）下按 `p_device_id IS NULL` 读取。
  - Edge 层（[_shared/account-pricing-components.ts](../../../dashboard/edge-patches/_shared/account-pricing-components.ts)、[tokentracker-leaderboard-refresh.ts](../../../dashboard/edge-patches/tokentracker-leaderboard-refresh.ts)、[tokentracker-leaderboard-profile.ts](../../../dashboard/edge-patches/tokentracker-leaderboard-profile.ts) 及全部 6 个 `tokentracker-account-{summary,model-breakdown,daily,hourly,monthly,heatmap}`）：
    - 账号及排行榜详情接口通过 `runConsistentAccountRead(..., maxAttempts = 3)` 在读取前后核对 `fetchAccountingEpoch(client, false)`，冲突时有界重试至多 `3` 次，持续漂移则 fail closed 返回 `500`（并对 `profile` / `model-breakdown` 错误体保持脱敏消息）。
    - `tokentracker-leaderboard-refresh` 在每个周期执行至多 `MAX_CONSISTENCY_ATTEMPTS = 3` 轮：先推进 `leaderboard_pricing_daily_advance_v1`，获取 `epochStart = readLeaderboardVersionToken(client, true)`（同时绑定单调 `read_seq`），完成主聚合、TRAE/reported 组件及设备明细读取；若覆核缺口或前后 `epoch` 变化则判定为 `period_version_conflict` 并重试，超过重试上限返回 `409`（`stage: "read_version_consistency"`）并保留上一有效快照。
- **GREEN 实测证据（[test/w7-reliability.test.js](../../../test/w7-reliability.test.js) `W7-A.3`）**：
  - 六项 Token 不变仅 `cache_observed_input_tokens` 持续漂移 → 拒绝发布返回 `409`，保留原有 `week` 快照一字不差；
  - 仅 TRAE 证据在 `leaderboard_trae_pricing_components` 前瞬态变化 → 自动重试收敛到新版本（`200`）；
  - 仅 reported cost 在 `leaderboard_reported_cost_components` 前瞬态变化 → 自动重试收敛到正确总金额（`200`）；
  - `total` 周期第 1 与第 7 个 UUID 分片之间发生 `cache_observed_input_tokens` 修订 → 触发重试并产出同一新版本（`200`）；
  - 设备归属/名称持续变动 → 拒绝发布（`409`）并保留旧快照；`rollup_meta_v2.through` 推进与 `cloud_commit_usage_archive` 均实测推进 `epoch`；读取中途发生 `cloud_erase_user_usage` 时重试并确保已删用户不再上榜；全部 7 个账号及 `leaderboard-profile` 端在持续漂移下均 fail closed 返回 `500`。

### 1.2 `P0-B`（W7-B）｜快照原子发布与读写代次隔离

- **历史 RED 基线**：`tokentracker-leaderboard-refresh` 旧实现先写账号快照、失败时或设备写入失败前可能已清空或残留部分周期数据，导致跨表/跨设备裂开世代、延迟刷新覆盖新世代、或已删/已退出用户被在途刷新重新公开。
- **原子发布方案（step 49 + refresh/local-backend）**：
  - 新增私有暂存表 `public.tokentracker_leaderboard_snapshot_staging` 与周期水位表 `public.tokentracker_leaderboard_publish_watermarks`，禁止 `PUBLIC`、`anon`、`authenticated` 访问。
  - 新增内部事务 RPC `public.leaderboard_publish_snapshot_generation(...)`（仅 `service_role`/`project_admin` 可执行）与清理 RPC `leaderboard_discard_staged_generation(p_generation_id uuid)`。
  - `refresh` 先将当前周期全部账号与设备行分批（每批 `200` 行）写入 `tokentracker_leaderboard_snapshot_staging`，期间公开读取完全不可见；再调用 `leaderboard_publish_snapshot_generation` 在**单数据库事务**中完成：
    1. `pg_advisory_xact_lock(hashtextextended('leaderboard-publish:' || p_period || ':' || p_from_day || ':' || p_to_day, 0))` 串行化同周期/同窗口发布；
    2. 事务内再次核对 `leaderboard_read_version_token(false)->>'epoch'` 与 `p_expected_epoch` 一致，不一致则清空本 `generation_id` staging 并返回 `published: false, reason: 'version_mismatch'`；
    3. 核对水位 `last_generated_at` 与 `last_read_seq` 单调递增，拒绝迟到/乱序世代（`reason: 'stale_generation'`）；
    4. 核对 staged 账号行数、设备行数及窗口边界完整性，任何不匹配抛异常回滚；
    5. 事务内按实时 `auth.users`、`tokentracker_user_settings`（`leaderboard_public`/`leaderboard_anonymous`/`github_url`/`show_github_url`）、`tokentracker_devices`（非撤销）、异常标记与屏蔽名单复核并删除已删用户、同步实时隐私可见性与匿名规则；
    6. 单事务内原子删除该 `(period, from_day, to_day)`（或 `total`）旧快照并插入完整新代次、推进水位并清理 staging。
- **GREEN 实测证据（[test/w7-reliability.test.js](../../../test/w7-reliability.test.js) `W7-B.3`）**：
  - `anon`/`authenticated` 对 staging 表、watermark 表及 `leaderboard_publish_snapshot_generation` 权限校验全部为 `false`；
  - 账号 staging 写入注入 `500`、设备 staging 写入注入 `500` → 返回 `500`、逐字段保持原有完整 `week` 快照、staging 清零；
  - 在第 2 批 staging 写入期间并发调用 `tokentracker-leaderboard` 公开接口 → 只读取到旧完整世代；
  - 直接以缺失行调用 `leaderboard_publish_snapshot_generation` → 拒绝（`incomplete staged generation`）且旧快照完整；以过期 `generated_at`/`read_seq` 调用 → 返回 `published: false, reason: 'stale_generation'`；
  - 重复刷新不累加；发布提交前一刻将 `u2` 设为 `leaderboard_public = false` 并删除 `u1` → 提交事务后 `u1` 为 `0` 行、`u2` `is_public = false`，公开榜单为 `0` 条目。

### 1.3 `L02`（W7-C）｜独立自托管机器簇计价与失败保护

- **历史 RED 基线**：`scripts/self-host/local-backend.cjs` 曾按单个 `device_id` 循环调用 `summaryCost` 并累加或依赖不完整的设备维归属，存在同 `machine_cluster_id` 多 `device_id` Token 去重但金额未去重、部分查询失败继续写部分快照或回退到 `total_cost_usd` 存储值的问题。
- **统一数据域与失败保护（step 49 + [local-backend.cjs](../../../scripts/self-host/local-backend.cjs)）**：
  - 数据库侧升级 `public.self_host_usage_hourly_dedup(p_user_id uuid)` 为冷热规范行语义（支持 `cursor`/`agent2api` 全历史 owner、`trae-cn`/`trae` 与 `agent2api`/`antigravity` overlap guard 及机器簇去重）；新增 `public.account_usage_cluster_scope(uuid, text)` 与 `public.account_cluster_pricing_payload(uuid, text, timestamptz, timestamptz, text, integer)`，使每个 `machine_cluster_id` 作为独立规范计价域一次计算金额。
  - 自托管写入器新增 `summaryClusterCost(fromDay, toDay, clusterId)`（经 `&cluster_id=...&tz=UTC` 调用权威账号计价逻辑），按 `active_clusters` 仅对仍未撤销的激活机器簇每簇计价一次；当某用户无激活设备但存在 `cursor`/`agent2api` 账号级历史时，按 `device_id = ''` 发布账号级快照。
  - 任一 `summaryClusterCost` 或 `summaryCost` 返回 `null` 时立即检查 `epoch`（若漂移则按 `MAX_CONSISTENCY_ATTEMPTS` 重试），非漂移或耗尽重试直接抛错中止，绝不写入部分快照、绝不回退存储成本。
  - 写入侧复用 `leaderboard_read_version_token` 与单事务 `pg_advisory_xact_lock(hashtextextended('leaderboard-publish:' || period || ':' || fromDay || ':' || toDay, 0))`、watermark 校验及实时 `auth.users`/`leaderboard_public`/`leaderboard_anonymous` 检查。
- **GREEN 实测证据（[test/w7-reliability.test.js](../../../test/w7-reliability.test.js) `W7-C.4` & [test/self-host-leaderboard-device-rows.test.js](../../../test/self-host-leaderboard-device-rows.test.js)）**：
  - 实际启动 `scripts/self-host/local-backend.cjs` 子进程并连接真实 PGlite：同 `machine_cluster_id` 下 `c1a`、`c1b` 重复上传相同 `trae-cn` 1M 小时行并夹带被覆盖 `trae` 行，叠加独立设备 `c2` 500k 与已撤销设备 `revDev` 999k；重启触发真实刷新与重复刷新后，快照表仅保留 `c1ClusterId`（`1,000,000` tokens，严格等于单倍 `foldTraeRowCost` 金额）与 `c2`（`500,000` tokens），无双倍计价、无重复累加、`revDev` 被排除；
  - 向 `account_cluster_pricing_payload` 注入 `c2` 部分失败 → 日志记录 `leaderboard snapshot refresh failed`，快照表逐行保留上一完整世代；
  - 全部设备撤销后补入 `cursor` 250k 账号级历史 → 正常产出 `device_id = ''` 账号快照与正成本。

### 1.4 `W7-D`｜历史修订与删除安全补强（D1 / D2 / D3）

- **D1｜按 `(user_id, day)` 隔离失效与修订状态**：新增 `public.tokentracker_leaderboard_pricing_user_days_v1(user_id, day)`（带 `auth.users(id) ON DELETE CASCADE`）与 `tokentracker_leaderboard_pricing_daily_v1_user_id_fkey` 外键级联；`leaderboard_pricing_invalidate_hourly_trigger()` 对插入/更新记录 `(user_id, day)` 的 `needs_rollup_sync = true`，且 `leaderboard_pricing_daily_rebuild_v1` 仅对 `ud.needs_rollup_sync AND NOT ud.delete_observed` 的特定用户刷新 `tokentracker_leaderboard_rollup_daily_v2`，绝不用用户 A 的合法向下修订冲刷同日用户 B 的缺失证据。
- **D2｜逐键归档删除证明**：`leaderboard_pricing_invalidate_hourly_trigger()` 在 `DELETE FROM tokentracker_hourly` 时不再仅凭 `generation.max_revision >= deleted.archive_revision` 放行，而是要求对应 `(user_id, device_id, day)` 存在已提交且经 `md5(payload::text)` / `jsonb_array_length(payload)` 校验通过的归档世代，且该世代 `payload` 内**逐自然键** `(user_id, device_id, hour_start, source, model)` 存在且 `payload.archive_revision >= deleted.archive_revision` 才认定为合法冷归档下沉；否则置 `delete_observed = true` 与日级 `incomplete`。
- **D3｜删除/重置与重建并发护栏**：`cloud_erase_user_usage` 与 `cloud_reset_device_usage` 按受影响 UTC 日逐日加 `pg_advisory_xact_lock(hashtextextended('pricing-rebuild:' || day, 0))`，同时清理 `tokentracker_leaderboard_snapshots`、`tokentracker_leaderboard_snapshot_staging`、`tokentracker_leaderboard_pricing_daily_v1`、`tokentracker_leaderboard_pricing_user_days_v1`（及 `tokentracker_account_trae_evidence`），设置上下文变量后重建受影响日期并调用 `leaderboard_bump_accounting_epoch()`，确保并发或迟到刷新/重建不复活已删用户、不影响其他用户。
- **GREEN 实测证据（[test/w7-reliability.test.js](../../../test/w7-reliability.test.js) `W7-D1/D2/D3`）**：
  - 同日 `userB` 丢失原始行后 `userA` 向下修订并执行 `leaderboard_pricing_daily_rebuild_v1`：`userA` `rollup_daily_v2` 精确同步为 `400,000`、`needs_rollup_sync = false`，同时 `userB` `delete_observed = true`、旧 rollup `1,000,000` 与 `meta_v1.coverage_status = 'incomplete'` 完整保留；
  - 90 天以上日期仅归档 `03:00` 后再插入低版本号的未归档 `04:00` 并删除 → 触发 `udC.delete_observed = true`，未被 `cMaxRev` 误放行；
  - `cloud_erase_user_usage` 后执行 `leaderboard_pricing_daily_rebuild_v1` 与 `refresh("total")` → `userB` 在 `pricing_daily_v1`、`pricing_user_days_v1`、`snapshots` 全为 `0` 行且不复活，`userA` 数据完全不受影响。

---

## 2. 架构与可靠性合同摘要

| 维度 | 工程实现说明 |
| --- | --- |
| **实际事务边界** | ① 写入触发器同步记 `epoch` 槽位递增与 `pricing_user_days_v1`（随写入事务提交）；② `leaderboard_pricing_daily_rebuild_v1` 按 UTC 日粒度持 `pricing-rebuild:<day>` 事务锁原子重算该日历史分量；③ `leaderboard_publish_snapshot_generation`（托管）与 `local-backend` 周期提交块在单事务内原子验证 `epoch` + 水位 + 实时隐私/用户状态并替换该周期整批快照。 |
| **并发控制方案** | 周期发布按 `(period, from_day, to_day)` 取 `pg_advisory_xact_lock`；历史重建与用户/设备擦除按 `pricing-rebuild:<day>` 取 `pg_advisory_xact_lock`；跨 RPC 读取采用乐观版本令牌检测 + 有界重试（`MAX_ATTEMPTS = 3`），不引入全库长时间写锁。 |
| **版本令牌语义** | `tokentracker_accounting_epoch_slots` 按 `abs(pg_backend_pid()) % 64` 更新 `tokentracker_accounting_epoch_seq`，`leaderboard_read_version_token(p_include_seq)` 返回 `epoch = md5(string_agg(rev::text, ',' ORDER BY slot))` 与可选严格单调 `read_seq = nextval('tokentracker_leaderboard_read_seq')`。 |
| **原子发布方案** | 托管：`tokentracker_leaderboard_snapshot_staging`（`generation_id` 隔离、仅内部角色可写）分批落盘 → `leaderboard_publish_snapshot_generation` 事务内整代切换并写 `tokentracker_leaderboard_publish_watermarks`。自托管：全簇计价成功且 `epoch` 一致后单事务替换整周期。 |
| **失败恢复及回滚** | 任何阶段失败调用 `leaderboard_discard_staged_generation` 清理未提交 staging（或事务回滚），公开快照表保持上一完整世代；`step 49` 迁移全为增量对象与 `CREATE OR REPLACE` 函数，保留 step `<= 38` 及既有 `step 48` 兼容路径，未变更既有表删除契约。 |
| **查询次数及资源开销** | 语句级 64 槽触发器避免全库单行锁竞争；账号/详情端每次请求仅增加读前/读后 `2` 次 `leaderboard_read_version_token(false)`（`statement_timeout = 5s`）；`refresh` 每周期增加 `1` 次 `read_version_token(true)`、`200` 行分批 staging upsert 与 `1` 次 `leaderboard_publish_snapshot_generation`；冲突重试上限 `3` 次；`total` 保留 8 个 UUID 分片；自托管仅对存在小时数据的激活簇调用一次计价。 |

---

## 3. W7-E 集成与全门禁实测记录

### 3.1 主线集成与两条迁移轨道同步

- 已将最新 `origin/main`（`bfcdb2d2fc9d2cc77b90fbe993b3805cfa0721cb`，含 `1893f6051a3c597962e16da87aa63741d33063e1` 成就系统阈值版本化修复与文档收尾）通过正常合并纳入隔离分支，无冲突、无回退他人在途成果。
- step `<= 38` 已上线迁移文件及校验和与 `origin/main` 零差异；同步更新 [migrations/20261214180000_leaderboard-w7-reliability.sql](../../../migrations/20261214180000_leaderboard-w7-reliability.sql)、[supabase/migrations/20261214180000_leaderboard_w7_reliability.sql](../../../supabase/migrations/20261214180000_leaderboard_w7_reliability.sql)、[manifest.cjs](../../../scripts/self-host/manifest.cjs)（`49-leaderboard-w7-reliability`）、[20261209000000_tokentracker_init.sql](../../../supabase/migrations/20261209000000_tokentracker_init.sql) 与全部 25 个 [supabase/functions](../../../supabase/functions)。

### 3.2 实测命令与结果（全部为代码冻结 `f60986463f80ef4745f15c399bc860910f372f8b` 对应终版代码实测）

| 检查项 | 实际运行命令 / 范围 | 实测结果 | 状态 |
| --- | --- | --- | --- |
| Dashboard 构建 + Vitest 套件 | `npm run dashboard:build`（`vite v7.3.7`）+ `vitest` 12 个测试文件（含 `use-achievements.test.js` 等 CI 前端表面） | `Test Files 12 passed (12)`，`Tests 187 passed (187)`（`exit 0`） | PASS |
| W7 可靠性专项 | `node --test test/w7-reliability.test.js` | `4/4` 通过，0 失败，0 跳过（`77.27s`） | PASS |
| W6-CLOSE 冷热历史回归 | `node --test test/w6-close-cold-hot.test.js` | `4/4` 通过，0 失败，0 跳过（`68.55s`） | PASS |
| 契约与护栏回归批（9 文件） | `test/backend-hot-path-guardrails.test.js`、`test/w5-r1-verify.test.js`、`test/w5-r1-refresh.test.js`、`test/account-*-cost/wire/gzip.test.js`、`test/cloud-access-edges.test.js`、`test/leaderboard-read-error-response.test.js`、`test/self-host-leaderboard-device-rows.test.js` | `55/55` 通过，0 失败（`11.42s`，`exit 0`） | PASS |
| 全量 Node 测试套件（CI 等价） | `TT_TEST_CONCURRENCY=8 TT_TEST_TIMEOUT_MS=300000 node scripts/run-full-tests.cjs --keep-tap`（545 个 Node 测试文件） | `tests 5300`、`suites 163`、`pass 5258`、`fail 0`、`cancelled 0`、`skipped 42`（`BASELINE MATCH: no new failures`; `red now 0, baseline 0, known-flaky 0`，`exit 0`） | PASS |
| Edge 生成产物校验 | `node scripts/supabase/build-functions.cjs --check` | `Generated 25 Supabase Edge Functions + config.toml`（`exit 0`） | PASS |
| 快速门禁与空白检查 | `node scripts/validate-fast.cjs && git diff --check` | `validate-fast: 11 项全部通过`（`exit 0`） | PASS |

> 注：全量 Node 套件中 `42` 个 `skipped` 为既定环境/基线跳过项（与主线基线一致，`BASELINE MATCH: no new failures`）；远端 GitHub Actions / CodeQL 将随隔离分支推送后在 CI 中自动触发。

---

## 4. 阻塞清零情况与剩余 W8 生产门禁

### 4.1 W7 已解决阻塞
- `P0-A`（跨 RPC 读取一致性）：**已解决（GREEN）**
- `P0-B`（快照原子发布与读写/删除隔离）：**已解决（GREEN）**
- `L02`（自托管机器簇统一计价与失败保护）：**已解决（GREEN）**

### 4.2 保留移交 W8 的生产专项核验（本轮未触碰生产写权限）
1. 生产真实环境历史覆盖率实测；
2. 生产 PostgreSQL 查询计划核验；
3. 生产 `db-max-rows` 与响应预算核验；
4. `M01` 精确生产迁移补偿口径、权限、影响面与执行核验；
5. `M02` 实际生产 cron 调度与参数核验；
6. 正式线上价格版本核验；
7. 正式汇率来源与结算口径核验；
8. 同截点生产前/后全量金额对账。
