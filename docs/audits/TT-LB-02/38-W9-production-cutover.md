# TT-LB-02｜W9 正式生产切流与最终验收档案（已脱敏）

状态：**W9 PRODUCTION CUTOVER ACCEPTANCE READY**  
执行日期：2026-12-15（UTC `2026-12-14T20:28Z .. 21:24Z`）  
生产目标：`hgnaqiskhcwpehbjqcer`（`tokentracker-plus`，`ap-southeast-1`，PostgreSQL `17.12.0.002`）  
分支 / 工作树：`fix/leaderboard-accounting-parity` / `D:/TokenTrackerPlus/worktrees/tt-lb-02`（本阶段工作树与本地备份均完整保留）  

> 说明：个人账号原始 Token 数额、真实账单、积分及私人消耗金额依据保密纪律仅保存于本机仓库外受控档案（`D:/TokenTrackerPlus/.ci-logs/w9-private/`）及私人回执中；本公开文档仅记录工程代码版本、脱敏校验结论、真实迁移/部署登记与运行态验收证据。

---

## 1. 最后一处工具修复与最终代码冻结

按 Business 批准的 **方案 A** 修复 `scripts/leaderboard/rebuild-pricing-history.cjs` 的 `canonical_empty` 判定，并在切流过程中补强 `scripts/self-host/remote-db-adapter.cjs` 对写入型 RPC（如 `net.http_post`、`cron.*`）的事务包装例外：

- **`rebuild-pricing-history.cjs`**：
  - 由 `coverage_status <> 'complete'` 收口为严格 `verifyRangeCoverage`：仅 `complete`（`daily_rows > 0 && daily_incomplete_rows = 0`）或经 `meta_row_count = 0 && daily_rows = 0 && canonical_rows = 0` 双重验证的 `canonical_empty` 合法；
  - 对 `incomplete`、未知状态、`NULL`、`missing_meta_days`、伪造 `canonical_empty`（存在规范行却标记为空）统一 fail-closed 退出码 `2` 并保留既有快照；新增 `--remote <project-ref>` 支持正式 Supabase CLI 会话分批执行。
- **`test/w6-rebuild-tool.test.js`**：新增 `W9-CUTOVER (canonical_empty)` 用例覆盖伪造空闲日、未知状态、缺失 meta 日、真实缺失日及跨空闲日断点续跑。
- **定向验证**：`test/w6-installer-ledger.test.js`、`test/w6-rebuild-tool.test.js`、`test/w8-parity-and-triggers.test.js`、`test/backend-hot-path-guardrails.test.js` **36/36 PASS** + `scripts/validate-fast.cjs` **11/11 PASS**。
- **最终代码冻结 SHA**（`fix/leaderboard-accounting-parity`）：`8b04ef032279b9470413802563c013fdaf71058a`（含核心修复 `d0d845c736901aa2f7c4ce7abf2ec2d07c7f2148` 与适配器 RPC 例外）。

---

## 2. 维护窗口 Step A–J 执行实录（`hgnaqiskhcwpehbjqcer`）

| 步骤 | 执行动作 | 真实生产验证结果 |
|---|---|---|
| **A. 备份与隔离恢复** | 导出生产表/函数/cron/Edge 清单并在本地 WASM PG（`PGlite`）恢复 | 备份 `pre-cutover-prod-backup.json`（SHA-256 `3cade346b62e9137785991daaf11a86aa16408df2377efb1ecc3dd0d5a6b9bec`）及 `pre-cutover-edge-functions.json`（`04cff6a2...100c1d`）；隔离恢复行数严格吻合，零丢行 |
| **B. 暂停正常刷新** | `SELECT cron.alter_job(2, active => false)` | `jobid=2` (`23 * * * *`) 暂停，`running_jobs = 0` |
| **C. 停用废弃 Cron（M02）** | `SELECT cron.alter_job(3, active => false)` | `jobid=3` (`tokentracker-leaderboard-devices`, `33 * * * *`) **可逆停用**，`cron.job` 保留完整原配置便于秒级回退 |
| **D. M01 账本补偿** | `reconcile-ledger.cjs --remote hgnaqiskhcwpehbjqcer --track hosted --apply`（先 dry-run，**未启用** `--allow-known-pre-w4-drift`，禁重放 `36–38`） | `activeObsoleteCron=false`、`preW4DriftSteps=[]`；仅补登 `36-trae-cn-bill-credits` (`2fc942a5...`)、`37-leaderboard-account-first` (`112be934...`)、`38-leaderboard-trae-cn-hourly-source` (`5c67646e...`) |
| **E. 安装 `step 39–51`** | 逐步安装 `hosted` 轨 13 步迁移并核验登记/权限/触发器 | `tokentracker_self_host_installations = 55` 行；9 个内部敏感 RPC `anon_exec=false, auth_exec=false, svc_exec=true`；56 个 epoch 触发器就绪 |
| **F. Step 6.5 历史 Rollup 同步** | 先备份 `rollup_daily`/`rollup_total`（SHA-256 `e0eaa021...ce4c35`），逐 `(user_id, day, source, model, pricing_tier)` 校验减量后分 18 批同步 | `rollup > raw` 为 **0 组**；全部差异严格集中在 pre-W4 7 个双设备 `agent2api` 历史日；同步后 `daily_tuple_mismatches = 0`，`new_daily_sum == new_total_sum` |
| **G. 正式分批历史重建** | `rebuild-pricing-history.cjs --remote hgnaqiskhcwpehbjqcer --batch-days 30`（未用 `--allow-incomplete`） | **exit 0**：`18` 批、`540` 应覆盖天（`192` `complete` + `348` verified `canonical_empty`）、`incomplete_days = 0`、`missing_meta_days = 0`、`spoofed_empty_days = 0`、`publishable = true` |
| **H. 部署 25 个 Edge 函数** | `build-functions --check` 后全量 `--use-api` 部署 | 25 个函数全部 `status=ACTIVE, verify_jwt=false`（`tokentracker-leaderboard-refresh v13->v14`、`tokentracker-leaderboard v8->v9`、`tokentracker-leaderboard-profile v8->v9`、`account-summary/daily/hourly/monthly/heatmap v7->v8`、`account-model-breakdown v9->v10` 等） |
| **I. 受保护刷新与接口对账** | 经 `pg_net` + Vault 触发刷新并对比切流前后快照、公开/账号 SQL 与 live PG 17 EXPLAIN | 三周期均 `HTTP 200 (upserted=1)`，切换为统一规范口径（修复前版设备总和缺口与 `agent2api` 重复），详情 365 天窗口、`account_usage_grouped_v2` (`day`/`hour`/`month`)、`qoder` 报告成本与 `trae-cn` 独立账单全部闭环 |
| **J. 恢复 `jobid=2` 与实测定时运行** | `SELECT cron.alter_job(2, active => true)` 并守候下一真实 `23 * * * *` 调度（`2026-12-14T21:23:00Z`） | `runid=184` (`21:23:00.197Z .. 21:23:00.277Z`) **`status='succeeded'`**；`net._http_response id=117` **`status_code=200`**，`watermarks` 推进至 `read_seq 10/11/12` |

---

## 3. 已安装托管迁移实际登记与校验和前缀（Steps 36–51）

- `36-trae-cn-bill-credits`：`2fc942a57c723217`（M01 补偿登记）
- `37-leaderboard-account-first`：`112be9341fc070c8`（M01 补偿登记）
- `38-leaderboard-trae-cn-hourly-source`：`5c67646ee605e068`（M01 补偿登记）
- `39-leaderboard-canonical-usage`：`c6ce56bf539579c3`
- `40-trae-coverage-cursor-decouple`：`473b26e75f18e782`
- `41-leaderboard-trae-pricing-components`：`5383ff69e35d955c`
- `42-account-pricing-components`：`3c141df545189ca3`
- `43-account-canonical-pricing`：`dd472b563eb98bf3`
- `44-leaderboard-reported-costs`：`08209ecdc9e63926`
- `45-leaderboard-total-cut`：`4f5ff575ccc30539`
- `46-leaderboard-pricing-history`：`e40fe69029d425b7`
- `47-leaderboard-pricing-history-integration`：`a89b327ae8aaf2d6`
- `48-leaderboard-cold-hot-close`：`321911085e476a56`
- `49-leaderboard-w7-reliability`：`a6b280cd6ec767fe`
- `50-leaderboard-w7-close`：`89f03d265c391ace`
- `51-leaderboard-w8-parity-and-triggers`：`063c476163951078`

---

## 4. 生产运行态口径、权限与性能实测

1. **新快照确认为规范合同**：对比切流前后快照 `generated_at`（`20:23Z v13` -> `20:45Z v14` -> `21:23Z cron runid=184`），消除了旧版未同步的跨设备 `agent2api` 重复、消除了设备之和与账号总行的缺口，并在所有测试周期中实现 `账号行 == 全部活跃设备行之和`（`0` Token 偏差、四舍五入 `$0.00` 美分偏差）。
2. **多维口径与隐私**：
   - `tokentracker-leaderboard-profile`（`week`/`month`/`total`）分来源 `by_provider`、`daily_trend`、`365d heatmap` 与对应窗口 `account_usage_grouped_v2` (`day`/`hour`/`month`) 全闭环；`total` 365 天明细窗与全历史快照的唯一差异精确对应 2025-06/07 超出 365 天的历史部分。
   - `trae-cn` 实付人民币与积分继续完全独立保存，`tokentracker-leaderboard` / `tokentracker-leaderboard-profile` 响应均通过无 `cost_cny`/`credits` 泄露扫描；`qoder` 正报告成本精确按分项归集。
   - 未认证请求调用 `tokentracker-leaderboard-refresh` 返回 `401`，调用 `tokentracker-account-summary` 遭拒绝（无 JWT 返回 `400`，非用户令牌返回 `400`），隐私表及私有 RPC 对 `anon`/`authenticated` 全部不可执行。
   - 维护窗口期间客户端持续上传（`tokentracker_hourly` 由切流前增至实时最新小时），**零丢失、零中断**；当日实时活跃日 (`2026-12-14`) 在新上传后自动标 `stale` 并经实时尾部按规范计价发布，`through` 之前 539 个历史日保持 `100%` `complete`/`canonical_empty`（`0` incomplete）。
3. **真实生产 PostgreSQL 17 `STABLE EXPLAIN (ANALYZE, BUFFERS)`**：
   - `leaderboard_canonical_hourly(shard0)`：`962.344 ms`（`13,050` 行，`64,916` shared hit blocks）
   - `leaderboard_pricing_components_combined_v1(total)`：`35.349 ms`
   - `leaderboard_reported_cost_components(total)`：`50.348 ms`
   - `account_usage_grouped_v2(owner,day,all)`：`1,090.016 ms`
   - `leaderboard_public_page(total)`：`5.580 ms`

---

## 5. 备份保留与后续发布边界

- **本地备份与工作树保留**：`D:/TokenTrackerPlus/.ci-logs/w9-cutover-backup/` 全套导出、`pre-cutover-prod-backup.json`、`pre-step6_5-rollup-backup.json`、`pre-cutover-edge-functions.json`、断点状态 `rebuild-state/` 及隔离工作树 `D:/TokenTrackerPlus/worktrees/tt-lb-02` 均完整保留，待 Business 验收结项与站主指令再作后续清理处理。
- **尚未发布事项**：正式桌面客户端版本号变更、客户端打包构建及 GitHub Release **本次未执行**，留待站主收到本最终回执后统一裁定。
