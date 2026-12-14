# TT-LB-02｜W7-CLOSE 最终并发事务收口验收证据

- **W7-CLOSE 终版代码冻结 SHA**：`cbd4d3c7474623a472a08f3a880328f09266c4f7`
- **隔离分支**：`fix/leaderboard-accounting-parity`
- **前序 W7 审查基线**：代码 `f60986463f80ef4745f15c399bc860910f372f8b` / 文档 `aec946abaec233123259b7b69fbd1feb34586338`
- **已合入 `origin/main` 基线**：`bfcdb2d2fc9d2cc77b90fbe993b3805cfa0721cb`（step 38 及以前迁移与校验和零差异）
- **当前状态**：**W7 FINAL CANDIDATE READY FOR BUSINESS REVIEW**

---

## 1. 四项交付边界总览（严格区分已完成与待核验）

| 类别 | 真实状态说明 |
| --- | --- |
| **1. 已完成代码整改** | step 50（[20261214200000_leaderboard-w7-close.sql](../../../migrations/20261214200000_leaderboard-w7-close.sql) + [20261214200000_leaderboard_w7_close.sql](../../../supabase/migrations/20261214200000_leaderboard_w7_close.sql)）、[tokentracker-account-summary.ts](../../../dashboard/edge-patches/tokentracker-account-summary.ts)、[local-backend.cjs](../../../scripts/self-host/local-backend.cjs)、[manifest.cjs](../../../scripts/self-host/manifest.cjs)（`50-leaderboard-w7-close`）、[self-host-fixture.cjs](../../../test/helpers/self-host-fixture.cjs)、生成产物与 [verify-pg-concurrency.cjs](../../../scripts/leaderboard/verify-pg-concurrency.cjs) / [w7-close-concurrency.test.js](../../../test/w7-close-concurrency.test.js) 已全部落地并冻结。 |
| **2. 已完成隔离实测** | PGlite 隔离夹具及真实子进程 `local-backend.cjs` 测试全部通过（`C01`、`C02`、`C03`、`C04`、`W7`、`W6-CLOSE`、`W5-R1-VERIFY`、全量 `5304` Node 用例与 `187` Vitest 用例 `0` 失败）。说明：PGlite WASM 单进程本质串行执行，不能替代真实 PostgreSQL 多连接并发交错证明。 |
| **3. 尚待真实 PostgreSQL 并发验证** | **REAL-PG-CONCURRENCY BLOCKED**：本机无 `postgres`/`pg_ctl`/`initdb`/`psql`/`docker`/`supabase`/`wsl`（或标准目录安装），无法在本机启动双连接 PostgreSQL 实例完成 `T01`–`T06` 真实网络并发交错；已交付可重复双连接脚本 [verify-pg-concurrency.cjs](../../../scripts/leaderboard/verify-pg-concurrency.cjs) 并移交 W8 在隔离 PostgreSQL 执行。 |
| **4. W8 正式生产只读核验** | 真实生产环境历史覆盖率、生产 PostgreSQL 查询计划、`db-max-rows`、`M01` 迁移补偿口径核验、`M02` 生产 cron 核验、正式价格版本、汇率来源及同截点全量金额对账保留 W8（未申请/使用生产写权限）。 |

---

## 2. 已完成代码整改详述（C01 / C03 / C04）

### 2.1 `C01`｜最终发布提交屏障与全路径版本触发与锁顺序分析

- **64 槽位 `FOR SHARE` 提交序列化屏障**：
  - 新增私有 `public.leaderboard_lock_and_read_epoch()`（`REVOKE ALL FROM PUBLIC, anon, authenticated; GRANT EXECUTE TO service_role, project_admin`），按确定性升序 `ORDER BY slot ASC` 对全部 64 个槽位（`0..63`）加行级 `FOR SHARE` 锁并同时返回 MD5 版本号。
  - 在 `leaderboard_publish_snapshot_generation` 与自托管 `local-backend.cjs` 周期提交事务内（均位于读取全部统计之后、仅在最终提交事务内短暂持有），先后获取窗口级 `pg_advisory_xact_lock('leaderboard-publish:...')` 与 `leaderboard_lock_and_read_epoch()`：
    - 若竞争写入事务 `T_write` 先行修改计价表并触发 `leaderboard_touch_accounting_epoch()`（持目标槽位 `FOR NO KEY UPDATE` 行锁直至 `COMMIT`），发布事务阻塞于对应槽位，待 `T_write` 提交后 PostgreSQL `READ COMMITTED` EvalPlanQual（EPQ）重读到最新 `rev`，`v_current_epoch IS DISTINCT FROM p_expected_epoch` 立即拒绝发布（`version_mismatch`），绝不以未经校验的旧版本覆盖快照；
    - 若发布事务先于 `T_write` 取得 64 槽 `FOR SHARE` 并通过版本校验，任何并发写入的 `AFTER` 触发器在 `UPDATE tokentracker_accounting_epoch_slots` 处等待直至发布事务 `COMMIT`，从而建立严格的双向序列化屏障，同时完全不在漫长的多 RPC 读取阶段持有全站写锁。
- **全输入路径版本覆盖补全**：
  - 补全 [20261214180000_leaderboard-w7-reliability.sql](../../../migrations/20261214180000_leaderboard-w7-reliability.sql) 遗漏的直接写入/重建/回滚触发点：
    1. `tokentracker_leaderboard_rollup_daily_v2`；
    2. `tokentracker_leaderboard_rollup_total_v2`；
    3. `tokentracker_leaderboard_pricing_daily_v1`；
    4. `tokentracker_leaderboard_pricing_user_days_v1`；
    5. `tokentracker_agent2api_antigravity_model_aliases`；
    6. `auth.users` 挂载受权限保护的 `BEFORE DELETE OR TRUNCATE` 语句级触发器 `tokentracker_auth_users_w7c_epoch_bef_del`。
  - 通过新增无返回值安全函数 `leaderboard_touch_accounting_epoch()` 修复触发器函数不可直接 `PERFORM` 的 PostgreSQL 约束，并在 `cloud_erase_user_usage`、`cloud_reset_device_usage` 中前置调用。
- **死锁与锁顺序分析（无锁反转）**：
  - 严格统一全局锁获取偏序：**发布窗口锁 `leaderboard-publish:<period>:<from>:<to>` → `tokentracker_accounting_epoch_slots`（发布按 `0..63` 升序 `FOR SHARE`；普通写入或擦除按单一 `slot = abs(pg_backend_pid()) % 64` 更新）→ `tokentracker_leaderboard_snapshots` / `tokentracker_leaderboard_snapshot_staging` / `tokentracker_leaderboard_publish_watermarks`**。
  - `T_publish` 在最终事务内对全部上游源表（`auth.users`、`user_settings`、`devices`、`anomaly_flags`）仅执行纯只读 `SELECT`（仅 `INSERT snapshots` 对已存在 `auth.users` 行持外键 `FOR KEY SHARE`），而 `auth.users` 删除经 `BEFORE DELETE` 语句触发器在锁定任何 `auth.users` 行或级联删除 `snapshots` 之前先行取得 `slot k`；`cloud_erase_user_usage` / `cloud_reset_device_usage` 亦在删除 `staging`/`snapshots` 前先行取得 `slot k`。各事务间不存在反向持锁环路。

### 2.2 `C03`｜自托管混合归属（活跃机器簇 + 无合法设备归属账号历史）

- **数据库规范行分区合同（零重复实现）**：
  - 抽取统一带域函数 `account_usage_canonical_rows_scoped(p_user_id, p_device_ids, p_from, p_to, p_unowned_mode)`（保留 4 参 `account_usage_canonical_rows` 向后兼容默认 `'none'`）与 `account_usage_grouped_scoped(..., p_unowned_mode)`：
    - 完整账号查询（`account_usage_grouped_v2(..., p_device_id IS NULL, ...)`）：传 `p_unowned_mode = 'include'`，修复活跃设备与已撤销设备遗留未归属 `cursor`/`agent2api` 并存时，即使全账号查询此前也会漏算未归属用量的隐性缺口；
    - 机器簇/单设备查询（`account_cluster_pricing_payload` 等）：传 `'none'`，绝不将未归属历史虚构挂到任一激活簇；
    - 新增 `account_unowned_pricing_payload(p_user_id, p_from, p_to, p_tz, p_offset_min)`：通过 `'only'` 模式结合共享 `account_pricing_payload_from_rows` 严格返回未归属（`o.cursor_id IS NULL` / `o.gateway_id IS NULL`）规范行及分项证据（保留 `antigravity` shadow guard）。
- **Edge 与 `local-backend.cjs` 兼容写盘**：
  - [tokentracker-account-summary.ts](../../../dashboard/edge-patches/tokentracker-account-summary.ts) 抽取共享计价辅助函数 `priceScopedPayload` 同时服务 `&cluster_id=...` 与 `&scope=unowned`。
  - [local-backend.cjs](../../../scripts/self-host/local-backend.cjs) 新增 `summaryUnownedCost(fromDay, toDay)`；在 `deviceRowsRaw.length >= 2` 分支保留既有活跃集群各自独立行，同时汇总非活跃集群归属桶 `unownedBucket`：
    - 若存在合法未归属账号历史（`unownedBucket.total_tokens > 0`），按 `summaryUnownedCost` 权威计价并写入一条兼容的账号级行（`device_id = ''`，仅承载未归属用量与金额），`fail closed` 拒绝失败回退；
    - 不再在无未归属数据时额外写出 `''` 行（完全兼容既有 `w5-r2-self-host-writer.test.js` 契约）；多簇共写同一账号源时由 `leaderboard_source_owner` 单归属去重，源设备撤销后自动重新归属或转入未归属。

### 2.3 `C04`｜空更新 / 零行 / 无关遥测抑制与负载均衡

- 以 PostgreSQL `REFERENCING NEW TABLE` / `OLD TABLE` 语句级过渡表触发器（`leaderboard_epoch_ins_trig`、`leaderboard_epoch_del_trig`、`leaderboard_epoch_upd_trig`、`leaderboard_epoch_archive_gen_trig`）替换 step 49 无条件触发器：
  - **0 行 DML**（`NOT EXISTS (SELECT 1 FROM new_rows / old_rows)`）不再触发 `epoch` 更新；
  - **元数据/幂等重传空更新**：对 `UPDATE` 比较 `(to_jsonb(row) - v_ignore)` 多重集对称差（`EXCEPT ALL`），忽略 `updated_at`/`created_at`/`archive_revision`（`tokentracker_hourly`）、`platform`/`machine_id`/`last_seen_at`/`updated_at`（`tokentracker_devices`）、`rebuilt_at`（`rollup_meta_v2`/`pricing_meta_v1`），并跳过仅 `status = 'prepared'` 的未提交归档；
  - **移除遥测误触发**：卸除对 `tokentracker_account_session_states` 的 `tokentracker_sessions_w7_epoch_trig`（该表不参与任何规范计价与榜单读取）。

---

## 3. `C02` 实机 PostgreSQL 能力核查与阻塞说明（`REAL-PG-CONCURRENCY BLOCKED`）

- **实机环境核查记录**：
  - `Get-Command postgres, pg_ctl, initdb, psql, docker, supabase` 均返回 `NOT_FOUND`；
  - `C:\Program Files\PostgreSQL`、`C:\Program Files\Docker`、`C:\Program Files (x86)\PostgreSQL` 均返回 `MISSING`；
  - `wsl -l -q` 退出码 `1`；本机仅有 PGlite WASM（`node_modules/@electric-sql/pglite`）与 Node `pg` 客户端驱动（`node_modules/pg`）。
  - 执行无隔离 URL 的 `node scripts/leaderboard/verify-pg-concurrency.cjs` 明确返回 `exit 2` 并打印 `REAL-PG-CONCURRENCY BLOCKED: set TT_TEST_PG_URL (isolated non-production PostgreSQL) + --isolated-ok`。
- **已完成可复用脚本（[verify-pg-concurrency.cjs](../../../scripts/leaderboard/verify-pg-concurrency.cjs)）**：
  - 使用两个独立 `pg.Client` 业务连接（`connA`, `connB`）加监控连接 `monitor`（通过 `pg_stat_activity.wait_event_type = 'Lock'` 确定性门栓协调交错顺序，不依赖随机 `sleep`），覆盖 `T01`（observed 双向顺序）、`T02`（证据/reported cost）、`T03`（`auth.users` 删除与 `epoch` 屏障）、`T04`/`T05`（跨连接 watermark）、`T06`（`local-backend` 提交等价语句）。
- **W8 隔离 PostgreSQL 并发验收计划**：
  1. 在 W8 准备完全隔离的非生产 PostgreSQL 16/17 容器或 CI `postgres` service（严禁连接生产库）；
  2. 运行 `TT_TEST_PG_URL="postgres://postgres:postgres@127.0.0.1:5432/tt_lb02_w8_test" node scripts/leaderboard/verify-pg-concurrency.cjs --isolated-ok`；
  3. 逐项确认 `T01`–`T06` 在真实 PostgreSQL 多进程 MVCC/EPQ 下全部输出 `REAL-PG-CONCURRENCY PASS` 且零死锁、零 torn read/write。

---

## 4. 阻塞台账更新（P0-A / P0-B / L02）

| 阻塞项 | 代码整改态 | 隔离实测态（PGlite / 子进程） | 待核验边界（真实 PG / W8 生产） |
| --- | --- | --- | --- |
| **`P0-A`** | **已完成**：64 槽位单调 `epoch` + `read_seq`、读前后有界重试 + step 50 过渡表去噪 + `FOR SHARE` 终提交屏障与全路径触发 | **已通过**：[w7-reliability.test.js](../../../test/w7-reliability.test.js) `W7-A.3` + [w7-close-concurrency.test.js](../../../test/w7-close-concurrency.test.js) `C01`/`C04`（含 6 用户负载 `2602ms`、`0` 冲突超时） | **待真实 PG**：双连接交错验证 `T01`/`T02`/`T03`（`REAL-PG-CONCURRENCY BLOCKED` 移交 W8 隔离 PG） |
| **`P0-B`** | **已完成**：私有 `staging` + `leaderboard_publish_snapshot_generation` 单事务水位/隐私/删改复核 + step 50 `FOR SHARE` 提交屏障与防死锁锁序 | **已通过**：[w7-reliability.test.js](../../../test/w7-reliability.test.js) `W7-B.3` + [w7-close-concurrency.test.js](../../../test/w7-close-concurrency.test.js) `C02`（真实 SQL 触发 `cleanup`/`account_insert`/`device_insert` 事务内回滚、`T03 auth_preserved`、窗口切换水位） | **待真实 PG**：跨连接同时竞争发布与删改交错验证 `T04`/`T05`（移交 W8 隔离 PG） |
| **`L02`** | **已完成**：[local-backend.cjs](../../../scripts/self-host/local-backend.cjs) 活跃簇单次权威计价 + `summaryUnownedCost` 未归属兼容行 + 全/部分失败 fail closed + 单事务 `leaderboard_lock_and_read_epoch()` | **已通过**：真实启动子进程完成 [w7-reliability.test.js](../../../test/w7-reliability.test.js) `W7-C.4` + [w7-close-concurrency.test.js](../../../test/w7-close-concurrency.test.js) `C03`（2 活跃簇+已撤销 `cursor`/`agent2api` 精确合算 `1.4M`、双簇同源去重、撤销转移、全失败保旧快照） | **待真实 PG**：`T06` 双连接并发写对标测试；当前 PGlite 结论明确标注为单进程串行化执行 |

---

## 5. 终版冻结代码（`cbd4d3c7474623a472a08f3a880328f09266c4f7`）全量实测证据

以下全部命令均针对 W7-CLOSE 终版代码在实际隔离环境运行（退出码均 `0`，未删改既有跳过项）：

| 检查批次 | 命令 / 覆盖内容 | 实测输出摘要 | 状态 |
| --- | --- | --- | --- |
| Dashboard 构建 + Vitest | `npm run dashboard:build` + `vitest` 12 文件（含 `ci.yml` 11 项 + `use-achievements.test.js`） | `Test Files 12 passed (12)`，`Tests 187 passed (187)`（`63.25s`，`exit 0`） | PASS |
| W7-CLOSE 并发专项 | `node --test test/w7-close-concurrency.test.js`（`C01`, `C02 T04/T05`, `C03`, `C04`） | `4/4` 通过，0 失败，0 跳过（`96.64s`，含 `C04`: 6 用户 / 12 账号查询 / 3 周期 refresh `579ms` / 总耗时 `2602ms`） | PASS |
| 定向集成回归（9 文件） | `w7-close-concurrency`、`w7-reliability`、`w6-close-cold-hot`、`w5-r1-verify`、`leaderboard-privacy`、`cloud-usage-archive`、`self-host-leaderboard-device-rows`、`w5-r2-self-host-writer`、`backend-hot-path-guardrails` | `tests 91` / `pass 91` / `fail 0` / `skipped 0`（`198.59s`，`exit 0`） | PASS |
| 全量 Node 套件（CI 等价） | `TT_TEST_CONCURRENCY=8 TT_TEST_TIMEOUT_MS=300000 node scripts/run-full-tests.cjs --keep-tap` | `tests 5304`、`suites 163`、`pass 5262`、`fail 0`、`cancelled 0`、`skipped 42`（`BASELINE MATCH: no new failures`; `red now 0, baseline 0, known-flaky 0`，`615.1s`，`exit 0`） | PASS |
| 生成产物校验 | `node scripts/supabase/build-functions.cjs --check` | `Generated 25 Supabase Edge Functions + config.toml`（`exit 0`） | PASS |
| 快速门禁与空白检查 | `node scripts/validate-fast.cjs && git diff --check` | `validate-fast: 11 项全部通过`（`exit 0`） | PASS |
| 多连接 PG 专项脚本检查 | `node --check scripts/leaderboard/verify-pg-concurrency.cjs` + 无环境变量试跑 | 语法通过；无隔离库诚实拒绝并返回 `REAL-PG-CONCURRENCY BLOCKED`（`exit 2`） | BLOCKED（按预期，移交 W8） |

### 既有 42 项 `SKIP` 核对（零新增无依据跳过）
全量 TAP（`tt-full-49736.tap`）全部 `42` 项 `# skipped 42` 均为 Windows 环境及跨平台条件既有跳过：Linux Secret Service/keyring 6 项、macOS Finder/Xcode/TCC/Devin/darwin 路径与 POSIX symlinks/fd/shebang/umask/nvm/procfs/Unix 权限测试 21 项、无 `lsof` 5 项、Windows 权限位未强制执行 3 项、无 `sqlite3` CLI 2 项、无安装包纯源码检出 (`pricing-mirror`) 1 项、私有 HTTPS 自签证书引导测试夹具条件 6 项（跨文件合计以 `node:test` TAP `# skipped 42` 汇总为准，含 `wsl-probe` 等平台环境条件跳过；W7 / W7-CLOSE 新增用例跳过数为 `0`）。

---

## 6. 移交 W8 清单（禁止越权前移）
1. **W8 隔离 PostgreSQL 并发验收**：对非生产 PostgreSQL 16/17 执行 `verify-pg-concurrency.cjs --isolated-ok` 完成 `T01`–`T06` 双连接真实交错实测；
2. 生产真实历史覆盖率实测；
3. 生产 PostgreSQL 查询计划核验；
4. 生产 `db-max-rows` 与传输预算核验；
5. `M01` 精确生产迁移补偿核验；
6. `M02` 实际生产 cron 核验；
7. 正式线上价格版本核验；
8. 正式汇率来源与结算口径核验；
9. 同截点生产前/后全量金额对账。
