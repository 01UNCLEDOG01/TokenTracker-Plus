# W9-PRE｜上线前最终准备与现役生产只读对账档案

最后更新：2026-12-15 03:10（Asia/Shanghai）
当前状态：**W9 CUTOVER READY — AWAITING OWNER APPROVAL**（含实测发现的两项切流前置执行约束：维护 Step 6.5 须先运行 `leaderboard_rollup_daily_replace_v2` 同步 pre-W4 `agent2api` 日 rollup，并确认 `fbd017f52` 中 `rebuild-pricing-history.cjs` 对 `canonical_empty` 空闲日的计数处理方式）

- W9-PRE 代码冻结 SHA：`fbd017f5206982c19af2b4e093d12c31bae8123c`（基于 W8 已验收冻结态 `75be4a87cc8aa1b9c2a9a4497eed71d95b8fa0ee`；已包含最新 `origin/main` 基线 `bfcdb2d2fc9d2cc77b90fbe993b3805cfa0721cb`）
- 本阶段未推 `main`、未部署生产、未修改生产迁移/账本/cron、未修改正式版本号、未打包客户端、未重写 Git 历史（no force-push）。

---

## 0. 现役生产目标核实（纠偏此前误记项目 ID）

- 通过本机已登录合法 Supabase CLI 会话（`supabase projects list`）、客户端配置（`config.json`）与现役只读 SQL/函数清单三方交叉核实：
  - **现役正确生产项目**：`hgnaqiskhcwpehbjqcer`（`tokentracker-plus`，`ap-southeast-1`，`db.hgnaqiskhcwpehbjqcer.supabase.co`，PostgreSQL `17.12.0.002`，与 `01-W0-baseline.md:40` 一致）；
  - **客户端实连目标**：`hgnaqiskhcwpehbjqcer.supabase.co`（`25` 个活跃 Edge 函数）；
  - **数据库只读身份实测**：`supabase db query --remote=hgnaqiskhcwpehbjqcer --read-only` 以 `supabase_read_only_user`（`default_transaction_read_only=on`）执行，确认 `db = postgres`、`tokentracker_self_host_installations = 39`、`supabase_migrations.schema_migrations = 5`、`cron.job = 2`（`jobid=2` 正常、 `jobid=3` 持续报错）；
  - **纠偏说明**：前序初稿文档曾误写入无关标识 `nxyiyzggscxcihjnqejk`，已彻底移除并锁定 `hgnaqiskhcwpehbjqcer`。

---

## P01｜生产数据本机隔离全量重放与最终对账（DONE）

### 1. 只读导出与本机全隔离重放方法

- 使用合法授权的 `supabase db query --remote=hgnaqiskhcwpehbjqcer --read-only` 固定统一截点 `2026-12-14 18:52:41.015675+00`，将现役全量 `tokentracker_hourly`（`O(10^4)` 行）、`tokentracker_devices`、`tokentracker_account_trae_evidence`、`tokentracker_account_session_states`、`tokentracker_leaderboard_rollup_*` 及 `tokentracker_leaderboard_snapshots` 仅保存至本机仓库外受控目录 `D:/TokenTrackerPlus/.ci-logs/w9-private/`，**零真实行、零凭据上传至 GitHub Actions 或任何第三方服务**。
- 在本机离线 WASM PostgreSQL（`PGlite`）加载完整 `steps 01..51` + 真实编译 Edge Handler，执行历史计价分量重建并实际调用 `tokentracker-leaderboard-refresh`（`week`/`month`/`total`）、`tokentracker-leaderboard`、`tokentracker-leaderboard-profile` 与 5 个账号聚合接口。

### 2. 脱敏对账结论（具体单账号原始数值/消费实额留本机私有档案）

- **全链路口径完全闭合**：同一截点下，隔离重放后的 `tokentracker-leaderboard` 与 `tokentracker-account-summary` / `account_usage_canonical_rows` 在 `week`、`month`、`total` 三个周期均实现 **`0` Token 差异、`$0.00` 四舍五入美分差异**；`PC + Mac` 两台设备子行之和精确等于账号总计；`account-summary` / `account-model-breakdown` / `account-daily` / `account-monthly` / `account-heatmap` 全部返回 `HTTP 200`。
- **详情页 365 天窗口对齐**：`tokentracker-leaderboard-profile`（`period=total`）按近 365 天明细窗口统计，与 `total` 全历史快照的唯一差额精确对应 2025-06/07 的 `cursor` 历史（`[REDACTED_TOKENS]`，`10` 天），未遗漏或重复任何近期用量。
- **原始记录 vs 规范行差额逐项解释**：
  - 现役统一截点总原始求和减去 W9 规范行总和的差额 **`100%` 归因于 `agent2api` 跨双设备同小时/模型合并去重**（`raw = ~2x -> canonical = 1x`）；同集群去重 `0`、`agent2api vs antigravity` `0`、`trae vs trae-cn` `0`；
  - 前序 W8 报告中提及的 `0.0039%` 差额经时序切片核实为 `16:23Z` 旧快照刷新与 `16:47Z` 只读查库之间的 **24 分钟新入库实时增量**，非数据丢失或去重异常。
- **本机 PC 快照 vs 云端规范行差额逐项解释**：
  - 本机 PC 压缩快照（`queue.jsonl.snapshot.json`）与云端规范行在 **24/31 个来源上精确为 `0` 差值**；
  - 其余 7 个来源总差额精确闭环于三项：`+Mac 设备独立增量`（`zcode`/`dsh`/`antigravity`/`codex`/`qoder-cn`）、`-trae 跨批防重守卫入库抑制`（`cloud_ingest_usage` 已记录原因）以及 `-PC 最新未 flush 实时尾差`（`antigravity`/`workbuddy`/`codex`）。
- **人民币等价与 TRAE CN 账单/积分独立性**：
  - `week`/`month`/`total` 均先算得精确 USD API 等价估价，再按代码默认 `DEFAULT_RATES.CNY = 7.2` 与实时源 `https://open.er-api.com/v6/latest/USD`（`Mon, 14 Dec 2026 00:02:31 +0000`：`1 USD = 6.687954 CNY`）独立展示人民币等价参考；
  - `trae-cn` 实付人民币账单与实际积分（云端与本机 `100%` 零差异）及 `qoder` 报告 USD 成本保持完全独立，**零混入 API 估算模型**。

### 3. 真实重放暴露的两项切流前关键发现（务必列入维护执行约束）

1. **发现一（必选切流前置步骤：pre-W4 `rollup_daily_v2` 跨设备同步）**：
   - 经对现役 `hgnaqiskhcwpehbjqcer` 全表校验，`tokentracker_leaderboard_rollup_daily_v2` 对原始 `tokentracker_hourly` **零缺失行**（0 天出现 `rollup > raw`），但包含 `7` 个存在双设备 `agent2api` 历史天（`2026-10-13`, `14`, `15`, `18`, `28`, `11-01`, `11-09`）按 pre-W4 未去重口径写入的旧汇总。
   - 若直接安装 `step 39..51` 后立即调用 `leaderboard_pricing_daily_rebuild_v1`，函数会将合法减量的 `agent2api` 误判为原料缺失，导致 `2026-10-13` 标记 `incomplete` 并使 `total` 刷新返回 `500: leaderboard pricing coverage gap for day 2026-10-13 (status incomplete)`。
   - **实测解决方案（复用已审 `step 50` 函数，无需改核心 SQL）**：在安装 `step 39..51` 后、历史计价重建前（Step 6.5），先行执行 `SELECT public.leaderboard_rollup_daily_replace_v2('2025-06-23T00:00:00Z'::timestamptz, '2026-12-14T00:00:00Z'::timestamptz);`，随后重建即达成全部 **`192` 活跃日 `complete`、`348` 无用量日 `canonical_empty`、`0` 日 `incomplete`**，`week`/`month`/`total` 全链路 `HTTP 200` 闭环。
2. **发现二（`fbd017f52` CLI 门禁对 `canonical_empty` 空闲日的判定差异）**：
   - SQL 端 `leaderboard_pricing_components_combined_v1`（`20261214150000:622`）合法放行 `coverage_status IN ('complete', 'canonical_empty')`；
   - 但已冻结代码候选 `fbd017f52` 的 `scripts/leaderboard/rebuild-pricing-history.cjs` 第 126–127/136 行使用 `coverage_status <> 'complete'`，会在真实生产 `348` 个空闲日上计为 `incomplete_days: 348` 并以退出码 `2` 拒绝。
   - **处置建议（由 Business/站主切流前批复择一）**：A) 维护窗口授权对 `rebuild-pricing-history.cjs` 仅放行 `NOT IN ('complete', 'canonical_empty')` 的 2 行最小补丁；或 B) 维护时保留 `fbd017f52` 不变，由维护窗口直接分批调用 `leaderboard_pricing_daily_rebuild_v1` 并显式 SQL 校验 `count(*) FILTER (WHERE coverage_status = 'incomplete') = 0`。

---

## P02｜真实生产 CLI 升级工具、现役实体实证与 PG 17 演练（DONE）

### 1. 现役生产 `hgnaqiskhcwpehbjqcer` M01/M02 实测结果（不再依赖模拟推测）

- **Ledger 校验和**：现役 `tokentracker_self_host_installations` 共 `39` 行，其中 `01..35` **全部 38 步精确匹配 `adaptSqlForSupabase(manifest)` 的 SHA-256（`0` 处 pre-W4 漂移！）**，另含 `34b-leaderboard-public-privacy-grants` (`518edc16e9da...`)。
- **`reconcile-ledger.cjs` 精确签名与实体校验**：
  - 现役 `step 36/37/38` 函数签名、定义文本、`tokentracker_leaderboard_snapshots_device_key` 唯一索引、`anon`/`authenticated` 拒绝执行、仅授权 `service_role`、零 NULL `device_id` 快照及零负账单行**全部实测 `true`**；
  - 实测发现 `cron.job` `jobid=3`（`tokentracker-leaderboard-devices`）仍在现役每小时失败运行，确认 M02 退役仍为必需前置步骤。
- **PostgREST 角色运行限制**：现役 `authenticator` 配置 `statement_timeout = 8s`、`lock_timeout = 8s`，`authenticated` `statement_timeout = 8s`，`anon` `3s`（未在 `pg_db_role_setting` 覆盖 `pgrst.db_max_rows`，受项目默认 PostgREST 行分页上限约束，W5-R1 分页改造已完整覆盖）。

### 2. [reconcile-ledger.cjs](../../../scripts/self-host/reconcile-ledger.cjs) 与 [rebuild-pricing-history.cjs](../../../scripts/leaderboard/rebuild-pricing-history.cjs)

- 两脚本均支持 `--pg-url <dsn>`（原生 `pg` 连接，`@electric-sql/pglite` 仅 `--dir` 延迟加载）；`reconcile-ledger.cjs` 严格收紧 `KNOWN_PRE_W4_DRIFT_ALLOWLIST`；`rebuild-pricing-history.cjs` 每批调用 `leaderboard_pricing_daily_rebuild_v1` 并做指纹/覆盖核验。
- GitHub Actions Run **`49361016056`**（SHA `fbd017f52`，`PostgreSQL 17.12`）：三轨并发（`deadlocks_detected = 0`）与 `verify-pg-upgrade-and-scale.cjs`（`13,040` 行遗留升级、`810 ms` 重建、删行触发退出码 `2`）4 步全绿通过。

---

## P03｜正式维护窗口操作清单、停止条件、回滚与 Hosted 删除合同

### 0. Hosted `auth.users` 非 Owner (`42501`) 正式删除/擦除/重置合同

- 实证边界：现役 `auth.users` 属 `supabase_auth_admin`，部署角色执行 `step 50` 时 `tokentracker_auth_users_w7c_epoch_bef_del` 捕获 `42501` 跳过；全部业务子表均已安装 `ON DELETE CASCADE` 外键及 `w7c_epoch`/`w8b_epoch` 语句级屏障触发器；正式入口 `cloud_erase_user_usage` / `cloud_reset_device_usage`（Edge `tokentracker-device-usage-reset.ts`）持有 64 槽 epoch 锁并原子清理 `pricing_*`/`snapshots`/`staging`。
- **运维禁令**：严禁绕过正式擦除/重置入口直接孤立删除 `tokentracker_hourly` 后手改快照。

### 1. 维护窗口十一步顺序（含 Step 6.5 实测必需同步步骤）

| 步 | 操作 | 停止条件（触发即中止并保持旧状态/回滚） |
|---|---|---|
| 1 | **基线与只读核对**（确认项目为 `hgnaqiskhcwpehbjqcer`，核对 `cron.job`、39 行账本及最新备份点） | 项目标识非 `hgnaqiskhcwpehbjqcer`、存在非预期 `step > 38` 或备份未就绪 |
| 2 | **热备份与隔离恢复演练**（转储 schema+functions+tables，并在本机隔离验证恢复） | 备份校验或恢复演练失败 |
| 3 | **暂停正常刷新调度**（禁用 `jobid=2` `tokentracker-leaderboard-refresh-hourly`，保留客户端写入） | 正在运行的刷新未结束 |
| 4 | **退役 M02 废弃 cron**（`UPDATE cron.job SET active = false WHERE jobid = 3;`） | `jobid=3` 仍 `active=true` |
| 5 | **执行 M01 账本补偿**（先 `reconcile-ledger.cjs --pg-url ... --track hosted` dry-run 后 `--apply`） | 发现未知漂移、`36–38` 校验失败或 M02 仍活跃 |
| 6 | **安装托管迁移 `step 39..51`**（按托管路径 `20261213180000`–`20261215000000` 顺序执行并写账本） | 任一步报错（除捕获的 `42501` `auth.users` 触发器外） |
| 6.5 | **【实测新增】同步 pre-W4 历史日 rollup**（`SELECT public.leaderboard_rollup_daily_replace_v2('2025-06-23T00:00:00Z'::timestamptz, (SELECT through FROM public.tokentracker_leaderboard_rollup_meta_v2 WHERE id = 1));`） | 执行失败或触发异常 `incomplete` |
| 7 | **分批重建历史计价分量**（按 Business/站主批复的 `canonical_empty` 处理方案分批重建历史日，并校验 `coverage_status = 'incomplete'` 为 `0`） | 任意日呈 `incomplete` |
| 8 | **部署匹配的 `25` 个 Edge 函数**（含 `_shared/account-pricing-components.ts` 与新版 `tokentracker-leaderboard-refresh`） | 任一函数部署失败或版本号/健康检查异常 |
| 9 | **受保护刷新与全链路只读对账**（刷新 `week`/`month`/`total`，对比 P01 重放结果与 P04 `STABLE EXPLAIN` 采集） | 任一周期失败或账号/榜单/详情金额不一致 |
| 10 | **恢复正常刷新调度并观察首个真实周期**（启用 `jobid=2`，检查下一整点 `23 *` `cron.job_run_details` 为 `succeeded`） | `jobid=2` 下一周期报错 |

### 2. 无损回滚方案（保留维护窗口期间新上传）

> **严禁**整库还原覆盖（会丢失维护窗口期间新上传 `tokentracker_hourly`）。

回滚顺序：暂停 `jobid=2` -> 回切维护前保存的旧版 25 个 Edge Bundle -> 从第 2 步备份恢复 `step 38` 函数定义 -> 清理 `step 39..51` 新增触发器、`tokentracker_leaderboard_snapshot_staging`、`tokentracker_leaderboard_publish_watermarks` 与 `tokentracker_leaderboard_pricing_*`（保留原有效快照与历史 `hourly`/`rollup`）-> 删除 `step >= 39` 账本记录并触发一次旧版刷新核验 -> 恢复 `jobid=2`。

---

## P04｜PG 17 基准与上线后只读采点清单

- GitHub Actions Run `49361016056`（`PostgreSQL 17.12`，`13,040` 行 / `150` 天合成数据）：全量重建 **`810 ms`**、`8` 分片读取 **`137 ms`**、`total` 发布 **`4 ms`**；`STABLE EXPLAIN (ANALYZE, BUFFERS)` 执行耗时 `leaderboard_canonical_hourly` `159.196 ms`、`leaderboard_pricing_components_combined_v1` `7.213 ms`、`account_usage_grouped_v2` `247.2 ms`、`leaderboard_public_page` `1.373 ms`。
- 上线后仅允许在只读事务中对上述 `STABLE` 函数采集 `EXPLAIN (ANALYZE, BUFFERS)`，**严禁**对 `VOLATILE` 函数执行 `EXPLAIN ANALYZE`。

---

## P05｜隐私审查、回归记录与授权需求

- 全部真实个人单账号行数、Token 总数、美元/人民币等价明细、TRAE CN 实付人民币与积分及 `qoder` 报告成本均已安全归档至工作区外本机目录：[prod-private-reconciliation-archive.md](../../../../.ci-logs/w9-private/prod-private-reconciliation-archive.md)；公开文档 `01`..`37`、`START-HERE.md` 与 `README.md` 均完成脱敏且未改写 Git 历史（no force-push）。
- 本地定向回归 `35/35 PASS`、GitHub Actions `PostgreSQL 17.12` Run `49361016056` 4 步全绿、`validate-fast` `11/11 PASS`（代码候选 `fbd017f52` 保持未改；本轮后置仅脱敏并补充 `37`/`START-HERE`/`README` 文档与私有只读归档，遵循“无需再运行未发生相关代码变化的全量回归”）。
- **待站主与 Business 最终批复**：
  1. 对 **发现二**（`rebuild-pricing-history.cjs` 计数 `'canonical_empty'` 问题）选定处置方式（仅微调该 CLI 2 行或第 7 步直接调用重建 RPC + SQL 断言）；
  2. 批准正式切流维护窗口（按 P03 含 Step 6.5 顺序执行 M02 -> M01 -> `step 39..51` -> `leaderboard_rollup_daily_replace_v2` -> 重建 -> Edge 部署 -> 验证），以及后续 `main` 合入与正式发版窗口。
