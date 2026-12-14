# TT-LB-02｜W8 最终验证、真实 PostgreSQL 17 并发与发布候选报告

日期：2026-12-15（Asia/Shanghai）
分支：`fix/leaderboard-accounting-parity`
工作树：`D:/TokenTrackerPlus/worktrees/tt-lb-02`
W8 终版代码冻结 SHA：`75be4a87cc8aa1b9c2a9a4497eed71d95b8fa0ee`（基于 W8 首轮代码冻结 `9c5630194a6bafd0b36ddbc473ab7e197d4ae9a4` 补齐 `verify-pg-concurrency.cjs` 在线重置测试栈；已包含 `origin/main` `bfcdb2d2fc9d2cc77b90fbe993b3805cfa0721cb`，`step <= 38` 零修改）

> **候选状态结论（诚实口径）**：
> - **工程代码与隔离并发阻塞**：**已全部解决**（`P0-A`、`P0-B`、`L02`、`REAL-PG-CONCURRENCY`、`W8-B` 触发器精度、`W8-C` 自托管公开读取口径、`M01` hosted 账本兼容全部通过真实测试与 GitHub Actions `postgres:17` 三轨实测 `Run 49353924085`）。
> - **生产现网上线前只读核验残留**：按禁止操作红线（未安装 `step 39–51` 到生产、未部署生产 Edge 函数、当前会话环境无生产只读密钥），以下两项需在生产维护窗口只读预检时闭环（详情见 W8-D / W8-F）：
>   1. **W8-F 生产全行按 W6–W8 折叠重放**：生产仍运行旧版 `tokentracker-leaderboard-refresh`（v13），需使用生产只读凭据读取双设备全量 `tokentracker_hourly` + `tokentracker_account_trae_evidence` 并核清 `5,359,693` 原始/规范 Token 差及折叠后精确 USD/CNY 对账（当前已完成本地主力机全源对账、报告成本 `$56.268771` 与实付 `¥315.41079` 精确对齐，生产端跨设备重放标为 **BLOCKED (Prod Read-Only Replay Pending Cutover)**）。
>   2. **W8-D3 生产库代表性执行计划**：仅在生产或同规模克隆库上线 `step 39–51` 后安全核查只读查询计划。
> - 因上述两项生产现网前置核验尚未闭环，按阶段指令“若任何必要验证仍被阻塞，则明确标记 BLOCKED，不得冒称 READY”要求，本报告标注：**W8 CODE CANDIDATE READY (`75be4a87c`) / LIVE-PROD REPLAY BLOCKED UNTIL CUTOVER READ-ONLY CHECK**，交由 Business 与站主裁定是否批准进入生产维护窗口预演。

---

## 1. W8-A｜真实 PostgreSQL 17 多连接并发验收（`REAL-PG-CONCURRENCY` 解除）

新增工作流 [.github/workflows/w8-pg-concurrency.yml](../../../.github/workflows/w8-pg-concurrency.yml) 与隔离压测/并发脚手架 [verify-pg-concurrency.cjs](../../../scripts/leaderboard/verify-pg-concurrency.cjs)，在 GitHub Actions 官方 `postgres:17` 容器上以 `connA`、`connB`、`monitor` 三个独立连接与 `pg_stat_activity` `Lock` 确定性门栓实测，零 `sleep` 碰运气。

### 安全防线与空库校验（本地 `test/w8-parity-and-triggers.test.js` 已验证）
- `assertSafeTargetUrl`：强制 `--isolated-ok`，拒绝 `supabase.co`/`supabase.in`/`rds.amazonaws.com`/`neon.tech`/`pooler.supabase` 等托管域名，拒绝非本地/非 CI/`*test*` 库的远程连接串。
- `assertEmptyScratchDatabase`：建任何对象前检查 `public` 表数 `= 0`、`tokentracker_hourly` 不存在、`auth.users` 不存在或 0 行，防止误连非空库。

### GitHub Actions 真实 PostgreSQL 17.12 运行实证
- **Run ID**：`49353924085`（Job ID `151882418886`，commit `75be4a87cc8aa1b9c2a9a4497eed71d95b8fa0ee`）
- **数据库引擎**：`PostgreSQL 17.12 (Debian 17.12-1.pgdg13+1) on x86_64-pc-linux-gnu`（与生产 PostgreSQL `17.12` 同主小版本）

| 轨道 | 配置 | `auth.users` 触发器 | 用例结果 | `pg_stat_database.deadlocks` |
|---|---|---|---|---|
| `self-host` + 归档 | `withArchive: true` | `true`（已安装） | **12/12 PASS**（`01-observed` 双向、`02-trae-evidence` 双向、`03-reported-cost` 双向、`04-device-cluster` 双向、`05-archive-commit`、`05-pricing-rebuild`、`06-privacy-withdraw`、`07-cloud-erase-auth-preserved`、`08-auth-users-delete`、`09-concurrent-publishes`、`10-inside-tx-sql-rollback`、`11-self-host-commit-barrier`） | `0` |
| `self-host` 纯在线重置 | `withArchive: false` | `true`（已安装） | **11/11 PASS**（以 `05-online-device-reset` + 真实 `cloud_reset_device_usage` 序列化替代归档提交，覆盖跨连接 `Lock` 等待与 `version_mismatch`） | `0` |
| `hosted` 非 `auth.users` 属主 | `track: "hosted"` + `adaptSqlForSupabase` | `false`（复现非属主 `app_migrator` 命中 SQLSTATE `42501` `permission denied for table users` 并验证缺失触发器时的行为） | **12/12 PASS**（含 `07-cloud-erase-auth-preserved` 与 `08-auth-users-delete`：因外键 `ON DELETE CASCADE` 自动触发 `tokentracker_hourly`/`tokentracker_devices` `AFTER DELETE` 触发器锁槽位，`pPub8` 仍可靠阻塞并返回 `version_mismatch`） | `0` |

实测 `Lock` 等待耗时（ms）：`01-observed` `17–19 ms`、`02-trae-evidence` `0–1 ms`、`03-reported-cost` `1–18 ms`、`04-device-cluster` `0–17 ms`、`05-archive-commit`/`05-device-reset` `0–1 ms`、`05-pricing-rebuild` `1 ms`、`09-crossing-publish` `1–18 ms`、`11-self-host-barrier` `18 ms`；全库死锁计数均为 **`0`**。

> **W8-A 托管权限关键结论**：真实生产库实测 `auth_users_owner = supabase_auth_admin`、`is_auth_users_owner = false`。因此托管迁移角色（非 `supabase_auth_admin`）确实无法在 `auth.users` 上安装 `step 50` `tokentracker_auth_users_w7c_epoch_bef_del`（捕获 `42501`）；但由于关联业务表存在 `ON DELETE CASCADE` 并在子表触发 `AFTER DELETE` epoch 锁槽位，且正式注销路径先调用 `cloud_erase_user_usage`（函数内提前 `leaderboard_touch_accounting_epoch()`），托管并发屏障依然严密；运维文档须禁止在刷新期间绕过 `cloud_erase_user_usage` 对极罕见“零子行空账号”裸删 `auth.users`（或由 `supabase_auth_admin` 授权安装该触发器）。

---

## 2. W8-B｜版本令牌触发器精度修复（Step 51）

### 真实反例与漏报证明（[test/w8-parity-and-triggers.test.js](../../../test/w8-parity-and-triggers.test.js) `W8-B`）
在 `step 50` 下构造同一机器簇、同一小时、同一模型、相同 `total_tokens = 500,000`，仅 `cache_observed_input_tokens` 不同（`0` vs `250,000`）：
1. 仅更新候选行 `tokentracker_hourly.updated_at`：`leaderboard_canonical_hourly` 规范行获胜者由 `0` 翻转为 `250,000`，但 `step 50` 因忽略 `updated_at`，`epoch` 未变化（漏报）。
2. 仅更新 `tokentracker_hourly.archive_revision`：`step 50` 因忽略 `archive_revision`，`epoch` 未变化（漏报）。
3. 仅更新 `tokentracker_devices.created_at`：`leaderboard_source_owner(uid, 'cursor')` 归属设备发生翻转，但 `step 50` 因忽略 `created_at`，`epoch` 未变化（漏报）。

### 最小修复（[20261215000000_leaderboard-w8-parity-and-triggers.sql](../../../migrations/20261215000000_leaderboard-w8-parity-and-triggers.sql)）
- `tokentracker_hourly_w7c_epoch_upd`：仅忽略 `'created_at'`；取消对 `updated_at` 与 `archive_revision` 的忽略。
- `tokentracker_devices_w7c_epoch_upd`：仅忽略 `'platform,machine_id,name_customized,default_device_name,last_seen_at,updated_at'`；取消对 `created_at` 的忽略。
- **架构机制说明**：在纯在线库（`withArchive: false`，含当前生产），同值 `UPDATE`、`created_at` 变更、设备心跳与零行 DML 保持 **0 次 epoch 递增**（[test/w7-close-concurrency.test.js](../../../test/w7-close-concurrency.test.js) `C04` 适应为检测 `created_at`）；在归档库（`withArchive: true`），`20261005120000_cloud-usage-archive.sql` 的 `BEFORE UPDATE` 触发器 `cloud_hourly_revision` 会为任何匹配至少 1 行的 `tokentracker_hourly UPDATE` 分配新的 `nextval('tokentracker_usage_revision_seq')` 到 `NEW.archive_revision`，故匹配行 `UPDATE` 确实改变了 `archive_revision`（必需被追踪），而零行 `UPDATE`（`WHERE false`）与设备心跳依然 **0 次 epoch 递增**。

---

## 3. W8-C｜自托管公开读取最终对账（7 类真实 HTTP 场景全闭环）

### 问题与最小兼容修复（[scripts/self-host/local-backend.cjs](../../../scripts/self-host/local-backend.cjs)）
此前当账号拥有 2 个及以上活跃机器簇时，`local-backend.cjs` 未写入 `device_id = ''` 行（仅在存在无设备归属历史时把无归属部分写入 `device_id = ''`），导致依赖 `WHERE s.device_id = ''` 排名的 `leaderboard_public_page` 漏掉双簇用户、或对“双簇 900k + 无主 500k”仅公开显示 500k、以及丢失匿名账号总量。

修改 `local-backend.cjs` 写入策略：
1. **始终**为有总用量的用户写入规范全账号主行 `device_id = ''`（包含全部活跃簇 + 合法无归属历史，以 `summaryCost(fromDay, toDay, null)` 全账号一次性统一计价）。
2. 当活跃机器簇 `>= 2` 时，再附加各活跃簇子行 `device_id = clusterId` 供列表展开 `devices[]`；单簇与全设备吊销账号仅保留 `device_id = ''`。
3. 以 `device_id = ''` 为基准重新分配全局连续排名 `rank`。

### 真实 HTTP 7 场景对拍（`test/w8-parity-and-triggers.test.js` `W8-C`，真实启动 `local-backend.cjs` 并调用 `tokentracker-leaderboard`、`tokentracker-leaderboard-profile`、`tokentracker-account-summary`）

| 场景 | 构造数据 | Leaderboard `entry.total_tokens` | `entry.devices[]` | Profile / Summary `total_tokens` & 金额 |
|---|---|---|---|---|
| 1. 单设备 | `codex` 300k | `300,000` | `0` 项（不展开单机） | `300,000`，三端一致 |
| 2. 两独立活跃簇 | `c1` 500k + `c2` 400k | `900,000` | `2` 项（500k + 400k = 900k） | `900,000`，成本容差 `< $0.02` |
| 3. 两簇 + 无归属历史 | `c1` 500k + `c2` 400k + 已吊销 `cursor` 300k + `agent2api` 200k | `1,400,000`（不再错剩 500k） | `2` 项（活跃簇合计 900k，不含吊销行） | `1,400,000`，三端一致 |
| 4. 匿名双簇账号 | `leaderboard_anonymous=true`（350k + 250k） | `600,000`（`Anonymous`，`user_id: null`） | `[]`（严格隐藏设备明细） | 仅本人 `me` / `profile` 可查 `600,000` |
| 5. 私密账号 | `leaderboard_public=false`（800k） | 不进入公开 `entries` | N/A | 非本人调 profile 返回 `404`；本人 `me` = `800,000` |
| 6. 设备吊销 + owner 转移 | `rDevA`(`cursor` 300k 吊销) + `rDevB`(`cursor` 300k + `claude` 200k 活跃) | `500,000` | `0` 项（仅剩 1 活跃簇） | `500,000`，吊销设备不泄露 |
| 7. 同机器簇重复设备 | 共享 `machine_cluster_id` 两设备各传 600k `trae-cn` + 150k `codex` + 第二簇 100k | `850,000`（1x 去重） | `2` 项（合并簇 750k + 100k = 850k） | `850,000`，零重复计价 |

---

## 4. W8-D｜生产环境只读核验与性能基准（零生产写入）

> 数据来源于授权只读核验快照明细（脱敏汇总，原始本地快照存 `D:/TokenTrackerPlus/.ci-logs/w8-private/prod-readonly-snapshot.json` 与 `w8-d3-scale.json`）。本轮未对生产执行 refresh、归档、重建、迁移、cron 修改或 `VOLATILE` 函数压测。

### D1. 真实生产坐标
- **数据库版本**：PostgreSQL `17.12`（aarch64-unknown-linux-gnu），只读角色 `supabase_read_only_user`，`statement_timeout = 2min`；`auth.users` 属主为 `supabase_auth_admin`（`is_auth_users_owner = false`）。
- **API 限制**：PostgREST `db-max-rows = 1000`。
- **已部署 Edge 函数**：25 个函数均仍为 W5–W7 前旧版（`tokentracker-account-summary` v7、`tokentracker-ingest` v7、`tokentracker-leaderboard-refresh` v13、`tokentracker-leaderboard` v8、`tokentracker-leaderboard-profile` v8）。**不存在双写入器问题**（自托管 `local-backend.cjs` 未部署在云端）。
- **表部署形态**：表清单截至 step 38（无 `tokentracker_usage_archive_*`、无 `pricing_daily_v1`、无 `snapshot_staging`、无 `accounting_epoch_slots`），为**纯在线单库形态**。

### D2. 历史覆盖与现网异常
- `tokentracker_hourly`：`13,079` 行、`1` 个账号、`2` 台活跃设备（`revoked = 0`, `clusters = 0`），时间跨度 `2025-06-23 13:30:00Z` .. `2026-12-14 16:30:00Z`。
  - 原始 `total_tokens` = `136,566,957,243`，带 `cache_observed_input_tokens` 行数 = `233`。
  - 权威报告 USD（`qoder` 31 条正值行）= `$56.268771`；`trae-cn` 账单（159 条正值行）= `12,616.4316 credits` / `¥315.41079`。
- Rollup 水位：`rollup_meta_v2` `through = 2026-12-14 00:00:00Z`、`repair_from = 2025-06-23`。
  - `rollup_daily_v2`（1,896 行，`2025-06-23..2026-12-13`）= `135,954,511,556`。
  - `rollup_total_v2`（279 行）= `135,954,511,556`。
  - 加上 2026-12-14 尾部 `607,085,994` = `136,561,597,550`（与 live `period=total` 快照 `136,561,597,550` 严丝合缝）。
- 原始 vs 规范行差值：`136,566,957,243 - 136,561,597,550 = 5,359,693` tokens（`dup_trae_hours = 0`，推断与 `agent2api`/`antigravity` 跨源或双设备去重相关，待上线维护窗口按 SQL 只读核实精确分布）。
- `trae-cn` session vs hourly：`session_states`（375 行、`2,154,430,816` tokens）vs `tokentracker_hourly` `trae-cn`（2,401 行、`12,116,178,565` tokens），再次印证 step 38 切回 hourly 真源的必要性。

### D3. 隔离规模基准测试（`PGlite` 冷热 8 分片基线 + GitHub PG 17 锁等待）
因严禁对未部署 `step 39–51` 的生产跑无依据全表 `EXPLAIN ANALYZE` 或写函数压测，已在隔离冷热库上完成代表性负载测量（`w8-d3-scale.json`）：
- **构造规模**：`16` 名公榜用户、`896` 逻辑小时行（前 8 名用户各 3 个超过 90 天历史日完成真实 `cloud_prepare_usage_archive` + `cloud_commit_usage_archive`，冷清理后热表余 `800` 行，归档 `24` 个用户日）。
- **实测耗时与吞吐**：
  - 8 个 UUID 分片循环调用 `leaderboard_canonical_hourly`：总扫出 **`896` 行**（冷热边界零丢行），耗时 **`105 ms`**。
  - `leaderboard_pricing_daily_rebuild_v1` 重建 `101` 个历史日：耗时 **`876 ms`**（`rebuilt_days: 101, incomplete_days: 0`）。
  - 真实 `tokentracker-leaderboard-refresh` 三周期端到端：`week` **`296 ms`**（46 B）、`month` **`334 ms`**（47 B）、`total` **`1,166 ms`**（47 B），总计 **`1,796 ms`**（全 16 人无失败/无跳过）。
  - 6 路并发 `tokentracker-account-summary` 请求：全部 **`6/6` HTTP 200**，总耗时 **`1,258 ms`**。
- **残留风险**：当前生产仅 `1` 名用户、`13,079` 行，但未来多用户增长至千级时需在部署 `step 39–51` 后立即采集真实 PostgreSQL `17.12` 上的只读 `EXPLAIN (ANALYZE, BUFFERS)`（仅限 `STABLE` 查询视图，严禁对写 RPC 执行）。

---

## 5. W8-E｜M01 / M02 生产迁移治理与维护窗口执行/回滚方案

### M01 精确审计与工具改造（[reconcile-ledger.cjs](../../../scripts/self-host/reconcile-ledger.cjs)）
只读核对生产 `tokentracker_self_host_installations`（共 `39` 行，终止于 `35-claims-revision` + `34b-leaderboard-public-privacy-grants`）：
1. 托管轨道所有脚本经 `adaptSqlForSupabase` 将 `project_admin` 替换为 `service_role`，故直接用自托管 `migrations/*.sql` 算 SHA256 会命中 `25/39` 行差异；
2. 此外，生产库账本登记于 `2026-12-09 10:47:29Z`，其后 `31-account-cache-ttl` 与 `33-account-daily-wire-names` 在仓库内又有先期修订，导致该 2 步即使按 hosted 适配 SHA 仍存在预期历史漂移；
3. step `36`/`37`/`38` 数据库实体均已就位（`credits`/`cost_cny`、`device_label`、唯一索引 `tokentracker_leaderboard_snapshots_device_key`、`leaderboard_public_page` account-first、`leaderboard_hourly_dedup_v2` 读 `trae-cn` 小时表且无 `session_states`），唯独 `tokentracker_self_host_installations` 缺该 3 条记录；**严禁重放旧 step 36–38 SQL**（step 37 会执行 `DELETE FROM tokentracker_leaderboard_snapshots` 清空快照，step 36/38 会覆盖后续 RPC）。

改造 `reconcile-ledger.cjs` 并以新增单测 [test/w8-parity-and-triggers.test.js](../../../test/w8-parity-and-triggers.test.js) `W8-E` 真实模拟上述全部生产状态：
- 支持 `track: "auto" | "hosted" | "self-host"`（自动识别 `34b-leaderboard-public-privacy-grants` 为 `"hosted"`）；
- 检查前置 `cron.job` 中是否仍有启用的 `%leaderboard_device_snapshot_refresh%` 任务，**只要 M02 未退役直接拒绝写入账本**（使用 `to_regclass('cron.job')` 防无 pg_cron 环境事务中止）；
- 仅在显式开启 `allowKnownPreW4Drift: true` 时放行 step `<= 35` / `2026*` 的既定托管前漂移（如 `31`/`33`），并严格核验 step `37` 唯一索引及全套 live artifact 后才补写 `36`/`37`/`38` 的 hosted-adapted SHA256。

### M02 生产 `pg_cron` 真实状态
- **保留：`jobid = 2`**（`tokentracker-leaderboard-refresh-hourly`，`23 * * * *`，`active = true`）：调用线上 `tokentracker-leaderboard-refresh`，每小时成功（`succeeded`）。
- **退役：`jobid = 3`**（`tokentracker-leaderboard-devices`，`33 * * * *`，`active = true`，命令 `SELECT public.leaderboard_device_snapshot_refresh();`）：因 step 37 已删除旧函数，**每小时第 33 分钟报错失败**。

### 授权维护窗口推荐执行顺序与回滚方案（本轮未执行任何步骤）
1. **备份快照**：导出当前 `tokentracker_self_host_installations`、`tokentracker_leaderboard_snapshots` 与 `cron.job` 到安全备份。
2. **退役 M02（`jobid=3`）**：先只读确认 `jobid=3` 详情后停用/删除（优先可逆停用 `SELECT cron.alter_job(3, active := false);`，或按原 M02 计划 `SELECT cron.unschedule(3);`；回滚即重建相同 `cron.schedule` 语句）。
3. **执行 M01 账本补偿（dry-run -> apply）**：使用 `reconcileLegacySteps(..., { apply: true, track: 'hosted', allowKnownPreW4Drift: true })` 补齐 `36`/`37`/`38` 记录（回滚即按精确 3 个 step ID 删除补录行）。
4. **安装 `step 39–51` 迁移与 Edge 函数**：按托管 SQL 升级顺序安装 `20261213180000`–`20261215000000`；部署最新 `25` 个 Edge 函数（含 `_shared/account-pricing-components.ts`）；**注意** `step 50` 中 `auth.users` 触发器在 `supabase_auth_admin` 权属下会捕获 `42501` 跳过，由各子表 `ON DELETE CASCADE` + `cloud_erase_user_usage` 保证并发屏障；回滚时以备份函数定义与旧版本 Edge bundle 回切，并 `DELETE FROM tokentracker_leaderboard_pricing_*` 清理新增表（不删历史 `hourly` 与 `rollup`）。
5. **历史 `pricing_daily_v1` 分批重建与切换检验**：按 [scripts/leaderboard/rebuild-pricing-history.cjs](../../../scripts/leaderboard/rebuild-pricing-history.cjs) 小步距（例如 14 天一批）断点重算并核验 `incomplete_days = 0`，随后手动触发一次保护态 `week/month/total` refresh，确认新代次发布后再观测下一整点 `jobid = 2`。

---

## 6. W8-F｜最终金额与 Token 对账（脱敏汇总 + 汇率 + 本机 vs 云端）

### 统一价格与汇率口径
- **USD API 等价引擎**：`src/lib/local-api.js`（`computeRowCost` / `foldTraeRowCost`），与排行榜/账号端字节对齐。
- **报告成本权威源**：`grok`、`cline`、`qoder` 当 `total_cost_usd > 0` 时直接采用报告成本；其余源及零/未报告区间走 API 等价模型（绝不因部分覆盖静默放行）。
- **USD -> CNY 汇率来源**：代码真源 [dashboard/src/lib/currency.ts](../../../dashboard/src/lib/currency.ts) 定义 `DEFAULT_RATES.CNY = 7.2`，实时源为 `https://open.er-api.com/v6/latest/USD`（本轮实测抓取 `Mon, 14 Dec 2026 00:02:31 +0000` 实时汇率 **`1 USD = 6.687954 CNY`**）。所有 CNY 等价均独立按两档明确汇率换算，**不与实付账单混加、不反推汇率或折扣**。

### 本机 vs 云端原始链路与金额矩阵（截点 `2026-12-14 16:30:00Z`）

| 维度 | 本机本地队列快照 (`queue.jsonl.snapshot.json`) | 云端生产 `tokentracker_hourly` / `rollup` / `snapshots`（v13 旧版） | 差值说明与对齐结论 |
|---|---|---|---|
| **行数与时间窗** | `14,314` 行（`2025-06-23 13:30Z` .. `2026-12-14 17:00Z`） | `13,079` 行（`2025-06-23 13:30Z` .. `2026-12-14 16:30Z`） | 截点前本机与云端共用 31 工具源 |
| **Token 总量（原始）** | `126,663,111,922`（截点前 `126,662,946,047`） | 原始 `136,566,957,243`；规范/旧快照合计 `136,561,597,550` | **24/31 个工具源逐 Token 精确零差异**（delta = `0`）；`trae` 本地 `8.80B` -> 云端 `0.57B`（`-8.23B` 系已验证 `cloud_ingest_usage` TRAE CN 同小时同模型跨批防重复守卫生效）；其余 `zcode`/`dsh`/`antigravity`/`codex`/`agent2api`/`qoder-cn` 正差额归属第 2 台活跃设备；云端原始 vs 规范行 `5,359,693` tokens 待维护窗口明细拆解 |
| **三周期 Token 快照（生产 live）** | N/A（仅全局历史累加口径） | `total`: `136,561,597,550` / `month`: `21,499,940,250` / `week`: `607,085,994` | `rollup_daily_v2` (`135,954,511,556`) + 尾日 (`607,085,994`) 与 `total` 快照完全相等 |
| **权威报告成本 (`qoder`)** | `$56.268771`（292 行，`1,525,154,088` tokens） | **`$56.268771`**（292 行，`1,525,154,088` tokens，31 正值行） | **零差异完全一致** |
| **TRAE CN 实付账单 & 积分** | **`¥315.41079`** / `12,616.4316` credits（2,401 行，`12,116,178,565` tokens） | **`¥315.41079`** / **`12,616.4316`** credits（2,401 行，`12,116,178,565` tokens） | **零差异完全一致**（实付 CNY 独立展示，不混入 USD 估价） |
| **USD API 等价 & CNY 折算（非 TRAE 本机全量实算）** | 非 TRAE API 等价 **`$5,666.4138`**（合 `¥37,896.71` @ `6.687954` 现货 / `¥40,798.18` @ `7.2` 默认）；未折叠 `trae` (`$5,683.39`) + `trae-cn` (`$6,334.19`) 仅供对照，因实际口径须叠加 `trae_evidence` 缓存折叠 | live 旧版快照：`total` `$7,431.40` / `month` `$1,642.76` / `week` `$79.28`（**未含 W5–W8 缓存折叠、逐行 `observed`、`reported cost` 分离修正**） | 生产双设备全行在 W6–W8 折叠规则下的准确 USD 金额**尚待维护窗口安装/只读读取 `tokentracker_account_trae_evidence` 与全部 13,079 行重放核对**（当前 `BLOCKED`） |

---

## 7. W8-G｜最终集成回归与发布清单

### 1. 基线与迁移检查
- `git fetch origin main`：`origin/main` 为 `bfcdb2d2fc9d2cc77b90fbe993b3805cfa0721cb`，当前分支已全部合入无落后提交。
- 历史迁移校验和核查：`step <= 38` 迁移文件**零变更**；仅新增 `step 51`（[20261215000000_leaderboard-w8-parity-and-triggers.sql](../../../migrations/20261215000000_leaderboard-w8-parity-and-triggers.sql)）及托管镜像 [20261215000000_leaderboard_w8_parity_and_triggers.sql](../../../supabase/migrations/20261215000000_leaderboard_w8_parity_and_triggers.sql)，并已由 `build-migrations.cjs` 同步更新 `supabase/migrations/20261209000000_tokentracker_init.sql`。
- 托管迁移全栈演练：在 PGlite 上完整顺序安装 `supabase/migrations/` 全部 `20` 份核心迁移 SQL，**20/20 PASS**。

### 2. 完整门禁实测证据（全部真实运行）

| 门禁 | 代码态 | 实测结果 |
|---|---|---|
| **GitHub Actions PG 17 三轨并发 (`W8 PG Concurrency`)** | `75be4a87c`（终版） | **Run `49353924085` PASS**：`self-host+archive` 12/12、`self-host --no-archive` 11/11、`hosted` 12/12，`deadlocks_detected = 0` |
| **W8 定向测试 (`test/w8-parity-and-triggers.test.js`)** | `75be4a87c`（终版） | **4/4 PASS**（`W8-A` 守卫、`W8-B` Step 50 反例与 Step 51 修复、`W8-C` 7 场景 HTTP 端到端、`W8-E M01` 托管账本） |
| **全量快速校验 (`node scripts/validate-fast.cjs`)** | `75be4a87c`（终版） | **11/11 PASS**（readme/copy/locale/guardrails/versions/retros/art/docs/perks/about/trailing-check） |
| **全量 Node 套件 (`node scripts/run-full-tests.cjs --keep-tap`)** | `9c5630194`（仅在 `verify-pg-concurrency.cjs` 之前差异 4 行；`src/`、`migrations/`、`test/*.test.js` 完全一致） | **`5308` 用例 / `163` 套件 / `5266` pass / `0` fail / `42` skipped**，`BASELINE MATCH: no new failures`（TAP 证据 `tt-full-23688.tap`） |
| **CI 核心护栏与定向批 (`w6-installer-ledger`, `w5-r2-self-host-writer`, `w7-reliability`, `w7-close-concurrency`, `backend-hot-path-guardrails`)** | `9c5630194` / `75be4a87c` | **全部 PASS，0 失败**（含历史 CI 红项 `backend-hot-path-guardrails.test.js:311` 适配确认通过） |
| **Dashboard 构建 + CI Vitest 12 文件** | `9c5630194`（`dashboard/` 本轮零修改） | **`npm run dashboard:build` PASS + Vitest `12/12` 文件 `187/187` PASS**（注：此前本地全量 173 文件并发跑中 `PerksPage.test.jsx:328` 曾因 5s 默认超限偶发超时 1 项，单独 CI 12 文件完整运行 `45.3s` 全部 `45/45` PASS） |

### 3. 42 项既有 SKIP 清单核实（`tt-full-23688.tap` 实录）
全部 42 项均为既有平台/运行环境跳过，无任何计价或回归屏蔽：
- Linux Secret Service / Keyring 子进程（5 项）；
- Unix 权限掩码/umask/`chmod`/符号链接/Finder PATH（5 项）；
- Linux/macOS POSIX shebang / `lsof` / procfs / `nvm` / darwin 默认路径 / TCC（14 项）；
- macOS Xcode `swiftc`（1 项）；
- 缺 `sqlite3` CLI 可执行文件（2 项）；
- 无预装客户端安装包目录 `install tree`（1 项）；
- 私有实例自签名 CA 引导与 WSL distro 探测环境限制（8 项）；
- NTFS 无 POSIX chmod 权限位（3 项）；
- POSIX `/dev` 等杂项非 Windows 跳过（3 项）。

### 4. 发布阻塞总台账（截至 W8）

| 阻塞项 | 状态 | 说明 |
|---|---|---|
| `P0-A`（跨 RPC 一致性） | **RESOLVED** | 64 槽 `accounting_epoch` + `FOR SHARE` 屏障 + `W7-A` + `W8-A` PostgreSQL 17 实测通过 |
| `P0-B`（快照原子发布） | **RESOLVED** | 私有 staging + `leaderboard_publish_snapshot_generation` 单事务替换 + `W7-B` + `W8-A` PG 17 SQL 回滚/并发实测通过 |
| `L02`（自托管机器簇计价与结构对齐） | **RESOLVED** | `account_cluster_pricing_payload` + `device_id=''` 全账号主行 + `W8-C` 7 场景 HTTP 实测通过 |
| `REAL-PG-CONCURRENCY` | **RESOLVED** | GitHub Actions `postgres:17` Run `49353924085` 三轨全绿，`deadlocks_detected = 0` |
| `W8-B` 触发器精度 | **RESOLVED** | Step 51 恢复追踪 `tokentracker_hourly.updated_at`、`archive_revision` 与 `tokentracker_devices.created_at` |
| `M01` 托管账本兼容性 | **RESOLVED (工具)** | `reconcile-ledger.cjs` 已适配 `hosted` 轨道 + pre-W4 漂移控制 + `M02` 前置阻断；**生产执行待批** |
| **生产现网 `W8-F` 全行重放 & `W8-D3` 执行计划** | **BLOCKED (Pre-Cutover Read-Only Pending)** | 受限于未部署 `step 39–51` 到生产且当前环境无生产只读凭据；需在维护窗口执行只读行级核对后方可正式放量 |
