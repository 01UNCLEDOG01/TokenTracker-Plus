# W9-PRE｜上线前最终准备与只读重放门禁档案

最后更新：2026-12-15 02:35（Asia/Shanghai）
当前状态：**W9-PRE CODE & SCRIPTS READY (`fbd017f52`) / P01 & P04 LIVE-PROD READ-ONLY REPLAY BLOCKED UNTIL READ-ONLY TOKEN OR CUTOVER WINDOW**

- W9-PRE 代码冻结 SHA：`fbd017f5206982c19af2b4e093d12c31bae8123c`（基于 W8 已验收冻结态 `75be4a87cc8aa1b9c2a9a4497eed71d95b8fa0ee`；已包含最新 `origin/main` 基线 `bfcdb2d2fc9d2cc77b90fbe993b3805cfa0721cb`）
- 本阶段未推 `main`、未部署生产、未修改生产迁移/账本/cron、未修改正式版本号、未打包客户端、未重写 Git 历史（no force-push）。

---

## P01｜生产数据隔离重放与最终对账（状态：BLOCKED）

### 1. 阻塞原因（实测工具与权限核查）

- 会话环境变量仅含 `ANTIGRAVITY_CSRF_TOKEN`、`TOKENTRACKER_RACCOON_ACCOUNT_ID`、`TOKENTRACKER_TRAE_CN_USAGE`；**无** `SUPABASE_ACCESS_TOKEN`、`TT_PG_URL` 或生产只读 DB 连接串。
- `npx supabase inspect db --help` 验证 Supabase CLI inspect 仅暴露锁、统计、膨胀与慢查询摘要，不支持导出 `tokentracker_hourly`、`tokentracker_account_trae_evidence` 等业务明文行。
- 严格遵守安全边界：禁止读取 Windows Credential Manager（`Supabase CLI:supabase`）或其他会话凭据旁路，亦不使用写权限替代只读导出。
- 因此，生产双设备 `13,079` 行 + `tokentracker_account_trae_evidence` 导入独立 PG 17 重放、精确拆解 `5,359,693` Token 原始 vs 规范行差值（当前已知 `dup_trae_hours = 0`）以及折叠后最终 USD / CNY 精确对账仍为 **`BLOCKED (Missing Read-Only Prod Credential)`**。

### 2. 最小只读权限申请（任选其一）

1. **Supabase Management API 只读 Token**：`SUPABASE_ACCESS_TOKEN`（仅配合 `/v1/projects/nxyiyzggscxcihjnqejk/database/query` 的 `{"read_only": true}` 参数执行只读查询）。
2. **独立 PostgreSQL 只读角色连接串**（`TT_PROD_READONLY_PG_URL`）：仅授予以下 8 张表的 `SELECT` 权限与无副作用 `STABLE` RPC `EXECUTE` 权限：
   - `public.tokentracker_hourly`
   - `public.tokentracker_devices`
   - `public.tokentracker_device_machine`
   - `public.tokentracker_account_trae_evidence`
   - `public.tokentracker_user_settings`
   - `public.tokentracker_leaderboard_rollup_meta_v2` / `_daily_v2` / `_total_v2`
   - `public.tokentracker_leaderboard_snapshots`
   - `public.tokentracker_self_host_installations`

### 3. 获得只读权限后的隔离重放与对账步骤（可即刻执行）

> 目标截点建议统一固定为维护前最近整点 `p_cutoff`（或复用 W8 截点 `2026-12-14T16:30:00Z` 对比）：

1. 运行只读 SQL 拆解 `5,359,693` 原始与规范行差额：
   - `agent2api` vs `antigravity` 同小时/模型守卫剔除量；
   - `cursor` / `agent2api` 多设备同小时 MAX 合并量；
   - `trae` vs `trae-cn` 跨源覆盖差；
   - 同 `machine_cluster_id` 跨设备去重差；
   - `cutoff` 之后迟到入库行增量。
2. 导出单/全部测试账号的 `tokentracker_hourly`、`tokentracker_devices`、`tokentracker_device_machine`、`tokentracker_account_trae_evidence`、`tokentracker_user_settings` 与旧 `rollup_*` 到本地受控 JSON（仅存 `D:/TokenTrackerPlus/.ci-logs/w9-private/`，禁止入库）。
3. 启动本地/CI 隔离 `PostgreSQL 17` 临时空库，运行 `steps 01..35` + `34b` + `36..38` 复刻当前生产基线，导入导出集，再通过升级脚本升级到 `step 51`（`fbd017f52`）。
4. 运行 `rebuild-pricing-history.cjs` 与实际 `leaderboard_pricing_components_combined_v1` + Edge `foldTraeComponentCost`，输出并核对：
   - 本机原始 vs 云端规范 Token（三周期 `week`/`month`/`total`）；
   - 历史分量 + 实时尾部闭合性；
   - 账号概要（`account-summary`）、模型/日/时/月/热力图明细与榜单账号/设备行一致度；
   - `qoder` 正报告 USD 与未报告估价分项累加；
   - `trae-cn` 实付 CNY 账单、credits 与 API 等价 USD（分别按 `DEFAULT_RATES.CNY = 7.2` 与实时源 `https://open.er-api.com/v6/latest/USD` 当日汇率独立折算，不反推汇率或折扣）。

---

## P02｜真实生产 CLI 升级工具与 PG 17 遗留升级演练（DONE）

### 1. [reconcile-ledger.cjs](../../../scripts/self-host/reconcile-ledger.cjs) 真实 PG 改造与安全收紧

- **原生 PostgreSQL 支持**：新增 `--pg-url <dsn>`（经 `pg` 客户端执行，`@electric-sql/pglite` 改为仅 `--dir` 模式延迟加载，无 wasm/PGlite 依赖即可在生产或 CI Linux 节点执行）。
- **精确 `(step, sha256)` 漂移白名单**：将宽泛 `allowKnownPreW4Drift` 替换为 `KNOWN_PRE_W4_DRIFT_ALLOWLIST`，仅允许已与 2025-12-09 历史托管脚本核实的两个精确 `(step, digest(adaptSqlForSupabase(sql)))`：
  - `31-account-cache-ttl`: `28426e2321ea21e363b5bccfc153f22ffe9cdb1f6dcae374b95d5312716dd47a`
  - `33-account-daily-wire-names`: `c6d1e0c53f283d75d5ba5e9c1f9ecd8a52082587c5912cc26ad1c2475a13c366`
  - 其余任意未登记 pre-W4 step 或不同校验和一律 **fail-closed** 拒绝。
- **M01 实体、权限、索引与数据效果全核验（`dry-run` 先行）**：
  - `step 36`：`credits`/`cost_cny` numeric 列存在、`cloud_ingest_usage(uuid,...,numeric,numeric)` & `account_usage_grouped(...)` 不对 `anon`/`authenticated` 开放且授予 `adminRole`（`service_role` 或 `project_admin`）；
  - `step 37`：`tokentracker_leaderboard_snapshots.device_label` 存在、唯一索引 `tokentracker_leaderboard_snapshots_device_key` 存在、`leaderboard_device_snapshot_refresh` 已移除、`leaderboard_public_page` 含 `device_label`；
  - `step 38`：`leaderboard_hourly_dedup_v2` 读 `source='trae-cn'` 且不再读取 `tokentracker_account_session_states`；
  - 同步检查：若 `cron.job` 中废弃任务（`jobid = 3` 或 `leaderboard_device_snapshot_refresh`）仍 `active = true`，直接阻断写入；仅登记账本，**严禁重放 `36–38` SQL**。

### 2. [rebuild-pricing-history.cjs](../../../scripts/leaderboard/rebuild-pricing-history.cjs) 真实 PG 分批/断点/门禁改造

- 新增 `--pg-url <dsn>` 与 `--state-dir <path>`；支持通过表驱动原生 `pg` 连接对真实数据库执行分批历史重建（每批调用 `rebuild_leaderboard_pricing_daily_range_v1`）。
- 断点保护：记录 `targetFingerprint`（禁止跨环境/不同 DSN 续跑错位进度），备份至状态文件（`backup`），异常支持 `--rollback`。
- 发布门禁（fail-closed）：每批执行 `verifyRangeCoverage`，输出 `"publishable": totalIncomplete === 0`；一旦存在任意 `coverage_status <> 'complete'` 日或 `daily_incomplete_rows > 0`，默认直接以 **退出码 `2`** 终止并拒绝发布（保留此前完整有效 `tokentracker_leaderboard_snapshots`），需排障解决或显式审计 `--allow-incomplete` 方可放行。

### 3. 隔离 PostgreSQL 17 遗留状态升级全链路演练

脚本：[verify-pg-upgrade-and-scale.cjs](../../../scripts/leaderboard/verify-pg-upgrade-and-scale.cjs)
GitHub Actions Run：**`49361016056`**（4 项全绿，`PostgreSQL 17.12`）：

| 步骤 | 模拟状态 / 操作 | 实测结果 |
|---|---|---|
| 1. 遗留生产基线构造 | 安装托管 `01..35` + `34b`，带入 `step 31`/`33` 12-09 实测哈希，绕过账本直接执行 `36..38`，保留激活 `cron.job` `jobid=2,3`，写入 `13,040` 条跨 150 天多来源合成小时数据 + 既有 `total` 快照 | 成功建立与生产一致的待升级状态 |
| 2. M01 阻断与 M02 退役 | 在 `jobid=3` `active=true` 下运行 `--apply` -> 被阻断；置 `jobid=3` `active=false` -> `reconcile-ledger.cjs --pg-url ... --track auto --allow-known-pre-w4-drift --apply` | 首次按预期失败拒绝；退役 M02 后识别 `track="hosted"`、`preW4DriftSteps=[]` 并登记 `36`/`37`/`38` |
| 3. 升级 `step 39..51` | 按托管轨执行 `39..51` 并模拟 hosted 非 `auth.users` owner `42501` 跳过 `tokentracker_auth_users_w7c_epoch_bef_del` | 全部迁移平滑安装，现有历史快照未被清空 |
| 4. P02 断点/回滚/覆盖门禁 | `--batch-days 50 --stop-after-batches 1` 暂停 -> 续跑至 `149` 天全覆盖 -> `--rollback` 归零检验 -> `810 ms` 全量重建（`9,685` 行 `publishable=true`）-> 注入 `tokentracker_leaderboard_rollup_daily_v2` 高值并真实 `DELETE` `tokentracker_hourly` 触发 `delete_observed` | 缺失真实原始数据天数触发 `incomplete`，`rebuild-pricing-history.cjs` **退出码 `2`、`publishable=false`**，既有有效快照（`1` 条）完好保留 |

---

## P03｜正式维护窗口操作清单、停止条件、回滚与 Hosted 删除合同

### 0. Hosted `auth.users` 非 Owner (`42501`) 正式删除/擦除/重置合同

- 实证边界：托管 Supabase 中 `auth.users` 属 `supabase_auth_admin`，部署角色执行 `step 50` 时 `tokentracker_auth_users_w7c_epoch_bef_del` 捕获 `insufficient_privilege (42501)` 并跳过；`verify-pg-concurrency.cjs` `hosted` 轨已验证（Run `49361016056` `12/12` PASS，`deadlocks_detected = 0`）：
  1. `public.tokentracker_hourly`、`tokentracker_devices`、`tokentracker_user_settings`、`tokentracker_user_profiles`、`tokentracker_account_trae_evidence` 等全部业务子表均已安装 `ON DELETE CASCADE` 外键及 `w7c_epoch`/`w8b_epoch` 语句级提交屏障触发器；
  2. 正式用户擦除入口 `public.cloud_erase_user_usage(uuid, uuid, uuid)`、设备重置入口 `public.cloud_reset_device_usage(uuid, text, uuid, uuid)`（由 Edge `tokentracker-device-usage-reset.ts` 调用）与用户设置开关均在事务内持有 `64` 槽 epoch 锁，并同步清理 `pricing_*`、`snapshots` 与 `staging`；
  3. 仅当某个 `auth.users` 账户在全部业务子表均**零行**时才不触发子表级联触发器（此类空账户本来也不存在公开榜单数据）。
- **运维禁令**：维护或生产售后严禁绕过 `cloud_erase_user_usage` / `cloud_reset_device_usage` 直接对 `tokentracker_hourly` 执行孤立 `DELETE` 后依赖手工改快照；执行后台账户注销应先调用正式注销/擦除入口或先置 `show_on_leaderboard = false`。

### 1. 维护窗口十步顺序（每步对应可量化停止条件）

| 步 | 操作 | 停止条件（触发即中止并保持旧状态/回滚） |
|---|---|---|
| 1 | **基线与只读核对**（授权边界、Migrations 表、`cron.job`、P01 截点与导出） | 生产 `step > 38` 已存在非预期迁移，或备份未验证完成 |
| 2 | **热备份与恢复演练**（逻辑转储含 schema+functions+tables，并在隔离测试库验证可恢复） | 备份校验失败或恢复演练失败 |
| 3 | **暂停正常刷新调度**（禁用 `jobid=2` `tokentracker-leaderboard-refresh-hourly`，保留 ingest 上传） | 正在运行的刷新任务未等待结束前不得进第 5 步 |
| 4 | **退役 M02 废弃 cron**（`UPDATE cron.job SET active = false WHERE jobid = 3;` 或 `cron.unschedule(3)`） | `jobid=3` 仍显示 `active=true` |
| 5 | **执行 M01 账本补偿**（先 `reconcile-ledger.cjs --pg-url ... --track hosted --allow-known-pre-w4-drift` dry-run，核清无 `preW4DriftSteps` 异常后 `--apply`） | dry-run 报告未知 checksum 漂移、`36–38` 任一实体/权限/索引缺失或 M02 仍活跃 |
| 6 | **安装托管迁移 `step 39..51`**（严格按托管路径 `20261213180000`–`20261215000000` 顺序单步校验执行并写账本） | 任一步迁移报错（除明确捕获的 `42501` `auth.users` 触发器外） |
| 7 | **分批重建历史计价分量**（`rebuild-pricing-history.cjs --pg-url ... --state-dir ... --batch-days 30`） | 退出码非 `0`（尤其退出码 `2`：`incomplete_days > 0`、`publishable=false`） |
| 8 | **部署匹配的 `25` 个 Edge 函数**（含 `_shared/account-pricing-components.ts` 与新版 `tokentracker-leaderboard-refresh`） | 任一函数部署失败、版本号不匹配或健康检查非 200 |
| 9 | **受保护刷新与全链路只读对账**（触发 `week`/`month`/`total` 受保护刷新 + P01/P04 核对 + 账号/公开详情/公开列表对账） | 任一周期发布失败、出现 `stale_epoch` 持久拒绝或公开/账号金额不一致 |
| 10 | **恢复正常刷新调度并观察首个真实周期**（重新启用 `jobid=2`，观察下一小时 `cron.job_run_details` 真实 `succeeded`） | `jobid=2` 下一周期报错 |

### 2. 无损回滚方案（保留维护窗口期间的新上传）

> **严禁**以“整库还原备份覆盖”方式回滚（会丢失第 3–9 步期间客户端仍在写入 `tokentracker_hourly` 的新用量）。

回滚路径（保持所有 `tokentracker_hourly` / `tokentracker_devices` / `tokentracker_account_trae_evidence` 增量数据完整保留）：
1. 再次暂停 `jobid=2`；
2. 将第 8 步部署的 Edge 函数回切为维护前保留的旧版本 Bundle；
3. 从第 2 步备份中提取并恢复 `step 38` 时点的函数定义（`account_usage_grouped*`、`leaderboard_usage_*`、`leaderboard_public_page`、`cloud_erase_user_usage`、`cloud_reset_device_usage` 等）；
4. 清理 `step 39..51` 引入的新建辅助触发器、staging/pricing 状态表及水位（`tokentracker_leaderboard_snapshot_staging`、`tokentracker_leaderboard_publish_watermarks`、`tokentracker_leaderboard_pricing_*`），**保留**原有效 `tokentracker_leaderboard_snapshots` 与历史 `rollup_*`；
5. 删除 `tokentracker_self_host_installations` 中仅因 `step >= 39` 新增的记录（保留 M01 `36–38` 若实体未回退），并触发一次旧版 `refresh` 与核验，再恢复 `jobid=2`。

---

## P04｜PG 17 代表性规模性能基准与上线后只读采点清单

### 1. PG 17 (`13,040` 小时行 / `150` 天合成全库) 实测指标（Run `49361016056`）

| 项目 / `STABLE` 查询 | 计划耗时 | 实际执行 / 吞吐 | 返回行数 / 共享缓冲命中 |
|---|---|---|---|
| **全量分批重建 (`149` 天 / `5` 批 / `9,685` 日分量行)** | — | **`810 ms`** | `complete_days = 149`, `incomplete_days = 0`, `publishable = true` |
| **`8` 个 UUID 分片并行扫描预算（串行求和）** | — | **`137 ms`** | 覆盖 `13,028` 条规范行 |
| **`total` 单事务原子快照发布** | — | **`4 ms`** | staging 校验 + 替换 + 水位提交 |
| `STABLE EXPLAIN`: `leaderboard_canonical_hourly` (单 shard 覆盖全 150 天) | `0.014 ms` | **`159.196 ms`** | `actual_rows = 13,028`, `shared_hit_blocks = 49,517` |
| `STABLE EXPLAIN`: `leaderboard_pricing_components_combined_v1` (30d `month`) | `0.032 ms` | **`7.213 ms`** | `actual_rows = 1`, `shared_hit_blocks = 1,034` |
| `STABLE EXPLAIN`: `account_usage_grouped_v2` (单用户 `150d`) | `0.009 ms` | **`247.2 ms`** | `actual_rows = 1`, `shared_hit_blocks = 34,266` |
| `STABLE EXPLAIN`: `leaderboard_public_page` (`total`) | `0.026 ms` | **`1.373 ms`** | `actual_rows = 1`, `shared_hit_blocks = 77` |
| 并发 3 轨 (`self-host+archive`、`self-host --no-archive`、`hosted`) | — | Run `49361016056` 全绿 | `deadlocks_detected = 0`，锁等待 `0–17 ms` |

### 2. 上线后生产只读性能验收清单（严格限定 `STABLE` 只读 RPC）

> **禁止**对任何 `VOLATILE` 写入/发布/重建函数在生产库执行 `EXPLAIN (ANALYZE, ...)`（即使只读查询计划也会真实执行副作用写入）。

第 9 步切流后，仅允许在只读交易块或只读凭据下采集以下 `STABLE` 查询的 `EXPLAIN (ANALYZE, BUFFERS)`：
1. `leaderboard_canonical_hourly(p_from, p_to, p_shard_lo, p_shard_hi)`（分片 0–7 最大分片）；
2. `leaderboard_pricing_components_combined_v1(p_from, p_to, NULL, NULL, ARRAY['trae','trae-cn'])`（`week`/`month`/`total`）；
3. `leaderboard_reported_cost_components_combined_v1(...)`；
4. `account_usage_grouped_v2(user_id, NULL, p_from, p_to, 'day', 'UTC', 0)` 与 `account_trae_pricing_components_v1`；
5. `leaderboard_public_page('total', '1970-01-01', current_date, 20, 0, ARRAY[]::uuid[], user_id)`；
6. 并由维护日志实测记录 Edge `refresh` 在生产 `db-max-rows`、Edge 内存与 25s SQL超时预算内的实际耗时。

---

## P05｜隐私审查、回归测试与剩余授权需求

### 1. 公开档案隐私清理范围（未改写 Git 历史、无 `force-push`）

- 全部真实个人单账号行数/百亿级精确 Token 总量、`qoder` 报告美元实额、`trae-cn` 实付人民币与积分账单以及 W0–W8 单账号中间金额，已统一归档至仓库外本机受控路径：`D:/TokenTrackerPlus/.ci-logs/w9-private/prod-private-reconciliation-archive.md`。
- 公开目录 `docs/audits/TT-LB-02/` 已全面核查并脱敏清理：[01](./01-W0-baseline.md)、[02](./02-W1-history.md)、[03](./03-W2-chain-map.md)、[05](./05-M01-migration-governance.md)、[06](./06-W3-reconciliation.md)、[07](./07-W3-token-analysis.md)、[09](./09-W3-rollup-analysis.md)、[13](./13-W4-implementation-and-tests.md)、[16](./16-W4R2-cursor-decouple-and-trae-coverage.md)、[19](./19-W5-reconciliation-and-rollup.md)、[36](./36-W8-final-verification.md)、[START-HERE.md](./START-HERE.md)、[README.md](./README.md) 仅保留合成夹具数值、量级对比及工程校验结论；全目录扫描未遗留私人实付/个人账号明文数额。

### 2. 本轮实测回归记录

| 验证项 | 命令 / Run | 结果 | 说明 |
|---|---|---|---|
| **PG17 四轨联合演练** | `gh run watch 49361016056`（SHA `fbd017f52`） | **PASS (`36s`)** | `self-host+archive`、`self-host --no-archive`、`hosted`（`deadlocks=0`）及 `W9-PRE P02/P04 13k-row upgrade & scale` 4 步全绿 |
| **本地 PGlite/CLI/护栏定向** | `node --test test/w6-installer-ledger.test.js test/w6-rebuild-tool.test.js test/w8-parity-and-triggers.test.js test/backend-hot-path-guardrails.test.js` | **35/35 PASS** | 含 `W9-PRE (P02)` 真实删行触发 `incomplete` 退出码 `2` 且保留旧快照校验、`W8-C` `7/7`、`W8-E` strict drift 校验 |
| **快速门禁** | `node scripts/validate-fast.cjs` | **11/11 PASS** | README / Guardrails / Versions / Docs / Perks / About 全过 |
| **既有全量与基线说明** | 参见 W8 记录 | 未重复运行 `5308` 全量 | W8 既有 `5308`（`5266 pass / 0 fail / 42 pre-existing skipped`）已在 `9c5630194` 验证；`fbd017f52` 仅改 CLI 工具、PG17 基准与测试，Edge/SQL/前端/Dashboard 未变 |

### 3. 待 Business 与站主批复的剩余授权清单

1. **只读授权（解除 P01 阻塞）**：提供只读 `SUPABASE_ACCESS_TOKEN`（`read_only: true`）或最小 `SELECT` 只读数据库连接串，完成生产双设备全量重放及 `5,359,693` 拆解。
2. **切流维护窗口正式批复**（当前仍保持禁止，待单独审批）：
   - 批准按 P03 顺序操作生产（暂停 `jobid=2` -> 退役 `jobid=3` -> 执行 M01 -> 安装 `step 39..51` -> 分批重建 `pricing_daily_v1` -> 部署 Edge -> 受保护刷新 & `P04 STABLE EXPLAIN` 采集 -> 恢复 `jobid=2`）；
   - 批准后续合并 `fix/leaderboard-accounting-parity` 至 `main` 及正式发版/打包窗口。
