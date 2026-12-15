# TT-LB-02 交接入口（START HERE）

最后更新：2026-12-15 22:15（Asia/Shanghai）
状态：**TT-LB-02 CLOSED / V1.59.0 RELEASED（双平台发行完成）**（已完成 `hgnaqiskhcwpehbjqcer` 生产切流验收、R01/R02 主线 CI 修复与适配器边界说明、`v1.59.0` tag/Release 正式发布；macOS universal 双资产已由 Mac 会话补传完成，四资产齐，`Latest` 已翻至 `v1.59.0`，Business 已通过 macOS 发行验收）。
- **正式代码载荷与 tag SHA**：`a93899ca3b6e9daa127a9c561992e0a9bbcc1604`（annotated tag **`v1.59.0`**；包含 `506c8c09a` R01/R02、`59ec6a9f5` `v1.59.0` RC 与 `CHANGELOG`、`a93899ca3` `self-host-fixture` 编译缓存优化）。
- **CI / 安全门禁实绿**：CI Run **`49513000090`**（Linux `test + validate + build` 与 Windows `Windows build` 含 `EmbeddedServer` Node 22 全量测试、`TokenTracker-plus-Setup-v1.59.0.exe` 及审阅制品上传）全部通过；CodeQL Run **`49513000074`** 通过。
- **官方 Windows 正式发行**：`release Windows` Run **`49536177196`** 基于 `refs/tags/v1.59.0` 构建并上传至 Release `483167610`（https://github.com/01UNCLEDOG01/TokenTracker-Plus/releases/tag/v1.59.0 ）：`TokenTracker-Setup.exe`（`89,969,970 B` / `84a73d55…`）与 `TokenTracker-win-x64.zip`（`124,706,176 B` / `805e71d4…`），匿名 Page 200 & Range 206 验证通过。
- **macOS 正式发行（Mac 会话，2026-12-15 完成）**：从同一 tag 干净工作树按既有链构建，verify `{sourceSha=a93899ca, matchedInputs 736, packageFiles 1106, node 22.22.2}`；`TokenTracker-plus-1.59.0.dmg`（`123,834,526 B` / `c7aa0009…`）与 `TokenTracker-plus-macos-universal-1.59.0.zip`（`105,366,623 B` / `7eb6301a…`）已上传，GitHub digest 与本地逐位一致；装机冒烟 10 端点 200 + 账号视图/排行榜/成就功能级验证通过；四资产齐后 `Latest` 已翻至 `v1.59.0`（匿名 `releases/latest` 实核）。
- **生产与工作树收口**：切流后 15 小时只读复核（至 `runid=198` / `2026-12-15T11:23Z`）`jobid=2` 与三周期快照完全正常；原主工作树未提交 `AGENTS.md` 完好保留，生产恢复备份与私有对账档案留存本机 `.ci-logs/`；完整结项记录见 [39-v1.59.0-release-and-closeout.md](./39-v1.59.0-release-and-closeout.md)。

## 1. 项目目标与授权边界

目标：让同一份规范用量、同一价格版本、同一缓存证据、同一时间范围，在本机、账号页、排行榜列表/详情中产生一致的 API 等效美元估价；credits 与人民币账单独立展示。

授权边界：

- 只使用隔离工作树/分支；不推 `main`，不部署生产，不改正式版本号，不打包客户端。
- 不修改已安装迁移（step38 及以前）；step39–50 为未发布候选。
- 公开档案只用合成/脱敏数据；原始证据留在本地受控目录。
- 不删除当前工作树、分支或审查历史；不 force-push。

## 2. 当前代码位置

| 项 | 值 |
|---|---|
| 工作树 | `D:/TokenTrackerPlus/worktrees/tt-lb-02` |
| 分支 | `fix/leaderboard-accounting-parity` |
| 交接基线 HEAD | `3434c202405b088a3ba1c5196c2fa44fee5ad241`（前序 W6 候选代码 `88598f8a1865b1074800aeb56ad9c9085fd8ae7c`） |
| W6-R 代码冻结 | `a79a1b376cc36624d38af1a315b7e32ce07e2d68`（文档 `bebfabde1140b62c79ae8511892de734d82a50d9`） |
| W6-CLOSE 冻结 SHA | `d45b2d9d8803abbb07955614b672a7812a2a52da`（step 48 冷热读写、归档校验、擦除兼容、报告成本双向门禁与确定性 V07） |
| W6-CLOSE 文档 SHA | `cd6b8199cb5f79d4f6945a4d4a18af775688a1f6` |
| W7 代码冻结 SHA | `f60986463f80ef4745f15c399bc860910f372f8b`（step 49：`P0-A`、`P0-B`、`L02`、W7-D、W7-E 全门禁 + 25 Edge 函数/manifest/init 同步） |
| W7 文档 SHA | `aec946abaec233123259b7b69fbd1feb34586338` |
| W7-CLOSE 终版代码冻结 SHA | `cbd4d3c7474623a472a08f3a880328f09266c4f7`（step 50：64 槽 `FOR SHARE` 提交屏障、过渡表触发器、全路径触发、混合无主归属及 `verify-pg-concurrency.cjs`） |
| W7-CLOSE 终版文档 SHA | `812bda4eb281a4e80eae5e957c073f804f2ad67a`（[35-W7-close-evidence.md](./35-W7-close-evidence.md)） |
| W8 代码冻结 SHA | `75be4a87cc8aa1b9c2a9a4497eed71d95b8fa0ee`（step 51 触发器精度、`W8-C` 自托管 `device_id=''` 全账号读取、`M01` hosted 账本与 `.github/workflows/w8-pg-concurrency.yml`；全量 `5308` Node 测于前置代码态 `9c5630194`） |
| W8 文档 SHA | `44474595e1ad2dffb4ccea6820b77ddc5f5c3bf8`（[36-W8-final-verification.md](./36-W8-final-verification.md)） |
| W9-PRE 最终代码冻结 SHA | `fbd017f5206982c19af2b4e093d12c31bae8123c`（`--pg-url` 生产升级工具、精确 `31/33` 漂移白名单、PG 17 遗留升级/重建/13,040 行 `STABLE EXPLAIN` 演练、`P05` 与 Run `49361016056`） |
| W9-PRE 最终文档 SHA | `b8061750cc24f5f7ebdac96bbf4806f31927b45c`（[37-W9-pre-cutover-readiness.md](./37-W9-pre-cutover-readiness.md)） |
| W9 切流最终代码冻结 SHA | `8b04ef032279b9470413802563c013fdaf71058a`（含 `rebuild-pricing-history.cjs` 方案 A `d0d845c73` 与 `remote-db-adapter.cjs` 写入型 RPC 修复） |
| W9 切流最终文档 SHA | 见 [38-W9-production-cutover.md](./38-W9-production-cutover.md) 所在提交 |
| 已合入 `origin/main` 基线 | `bfcdb2d2fc9d2cc77b90fbe993b3805cfa0721cb`（含成就阈值版本化 `1893f6051` 及文档收尾；即将合入本分支） |

> 注意：文档交接 SHA 与研发冻结 SHA 必须分别报告，不得混写。

## 3. W0–W4 已验收成果

- W0/W1/W2：链路图、历史取证、step38 归零与 Agent2API 重复根因。
- W4：`leaderboard_canonical_hourly` 统一账号/设备行；TRAE CN 机器簇语义；Cursor 账号级全行 MAX + owner 仅展示；Agent2API 完整元组与 Antigravity 守卫；旧 TRAE 正 Token 覆盖；total shard UUID 范围。
- W4 结论：旧历史无法无损拆成官方/本地，按兼容口径保留，不宣称身份治理完成。
- 档案：`01`–`16`，验收 SHA `bfdaee98f`。

## 4. W5 已完成计价算法与代码坐标

### 算法

1. 规范行去重（W4 canonical）。
2. 每行预计算 `eligible_fold_input_tokens`：
   `0` if inputSide<=0 或 coverage>=50%，否则 `max(0, min(inputSide-observed, input))`。
3. SQL 分量按 `(user,device,source,model,pricing_tier,fold_class)` 聚合，SUM eligible。
4. Edge `foldTraeComponentCost` 只读 eligible，不再对聚合值重跑 50%/Math.min。
5. 分量覆盖校验：完整 Token 分项 + eligible；账号/设备分别校验；缺失/部分覆盖拒绝发布。

### 代码坐标

| 文件/函数 | 作用 |
|---|---|
| `migrations/20261213180000_leaderboard-canonical-usage.sql` | canonical、v2、device、total shard |
| `migrations/20261213190000_leaderboard-trae-coverage-and-cursor.sql` | Cursor 解耦、ingest/account 正 Token 覆盖 |
| `migrations/20261213200000_leaderboard-pricing-components.sql` | `leaderboard_trae_pricing_components`、eligible |
| `dashboard/edge-patches/tokentracker-leaderboard-refresh.ts` | `foldTraeComponentCost`、`buildComponentCostMaps`、设备预检、证据分页 |
| `supabase/functions/tokentracker-leaderboard-refresh/index.ts` | 生成产物 |
| `test/w5-pricing-components.test.js` | F01–F17、R01–R04 |
| `test/w5-r1-refresh.test.js` | 真实 refresh E2E、鉴权 |
| `test/helpers/self-host-fixture.cjs` | 隔离夹具；1000 行分页、DELETE、真实 refresh 挂载 |

## 5. W5-R1-VERIFY：V01–V10 正式验收清单

**重要**：上一 WorkBuddy 自行重建的 V01–V10 全部作废。Business 最新正式原文已归档为 [24-Business-W5-R1-VERIFY-instruction.md](./24-Business-W5-R1-VERIFY-instruction.md)。

正式编号与含义：

- 正式合同原文优先于本文件任何旧描述。
- V01 设备部分覆盖；V02 账号反向覆盖；V03 历史部分覆盖；V04 分量 RPC 失败；V05 证据读取失败（首页/后续页）；V06 设备聚合 RPC 失败；V07 真实多用户分页及证据隔离；V08 三个正常统计周期；V09 隐私与鉴权；V10 旧快照清理。
- 所有 V 项必须执行实际 refresh handler；失败场景必须先生成有效旧快照，再注入故障并逐字段对比 `user_id`、`device_id`、`total_tokens`、`estimated_cost_usd`、`rank`、`generated_at`。
- 执行状态及命令/证据见 [25-W5R1-VERIFY-evidence.md](./25-W5R1-VERIFY-evidence.md)，不在本文件用旧编号标记。
- 本轮结果：V01–V10 隔离端到端 13/13 PASS；V07 正式服务 `db-max-rows` 证据缺口 BLOCKED；并发/原子性两个真实反例登记为 P0 RELEASE BLOCKER，未解决。

## 5A. W5-R2 统一计价（已完成候选）

- 新增受限 RPC `account_trae_pricing_components`（self-host step 42）与 `account_reported_cost_components`；复用账号 `account_usage_grouped_cached` 数据域，逐小时计算 eligible，再卷到 hour/day/month。
- 7 个有金额的账号入口已接入统一分量：summary、model-breakdown、daily、hourly、monthly、heatmap、leaderboard-profile。
- 证据读取改为按实际返回行数分页，兼容低于 1000 行服务上限；失败 fail-closed。
- 自托管金额继续调用真实 account-summary handler，不维护第二套 TRAE 折算；榜单结构差异未重构。
- R01：新增 step43 `account_usage_canonical_rows`，账号聚合与计价分量共用去重后的规范行；eligible 在原始 `hour_start` 上逐行计算。同小时跨设备 50%/Math.min 反例已从 RED 转 GREEN。
- R02：保留原始分钟，统一峰谷判定；Kolkata 18:30Z 次日、New York DST、跨年、真实 hourly handler 已测。
- R03：refresh 复用共享证据分页；100 行服务上限、1201 条证据、后续页失败保留旧快照已测；类型合同与反向覆盖补齐。
- R04：混合 reported/unreported 同 dim 反例从 `1.25` 修复到 `4.25`；逐来源精确断言。
- R05：真实启动 local-backend 并触发 `refreshSelfHostLeaderboard`，单设备/双设备快照直接查表验证；结构差异保留。
- R06：两用户两版型隔离通过；现行产品无独立金额公开开关，未发明新设置。
- 专项 19/19 PASS；全量回归 196/196 + 生成产物 4/4 + validate:fast 11/11。
- 详见 [26 入口调查](./26-W5R2-R2A-entry-audit.md)、[27 首轮证据](./27-W5R2-acceptance.md)、[28 整改证据](./28-W5R2R-remediation.md)。

## 5B. W6 历史计价治理（候选）

- W6-A0/L01：step44 `leaderboard_reported_cost_components`；排行榜 refresh 账号/设备均使用 reported + unreported 分项，真实反例 $1.25+$3.00=$4.25。
- W6-A：step45 修复 `p_to < through` 时 total shard 读未来 rollup；RED 2000→GREEN 1000。
- W6-B/C：step46 独立历史分量表 `tokentracker_leaderboard_pricing_daily_v1` + meta；保存逐行 eligible、reported/unreported、credits/cost_cny；combined 读取历史+尾部，覆盖缺口拒绝发布。
- W6-D：`scripts/leaderboard/rebuild-pricing-history.cjs` 分批/断点/幂等/回滚演练通过。
- W6-E：ledger A/B/C/F 隔离演练通过；D 为 install 单事务回滚，未单独故障注入。
- W6-F：旧 cron jobid=3 退役方案保留；安装器不会重建；本轮未操作生产 cron。
- 详见 [29 调查设计](./29-W6-audit-and-design.md)、[30 证据](./30-W6-remediation-evidence.md)。

## 5C. W6-R 整改收口（反重力接续完成，待 Business 审查）

- **前序交接**：`88598f8a1865b1074800aeb56ad9c9085fd8ae7c`（WorkBuddy 代码冻结）/ `3434c202405b088a3ba1c5196c2fa44fee5ad241`（交接 HEAD）。
- **W6-R 代码冻结 SHA**：`a79a1b376cc36624d38af1a315b7e32ce07e2d68`（step 47 历史分量接入、`incomplete` 缺口阻断、`device_id IS NULL` 索引、自动失效触发器、`rebuild-pricing-history.cjs` 断点/校验/事务回滚、`reconcile-ledger.cjs`、`backend-hot-path-guardrails.test.js:311`/`:620` 适配）。
- **已验证（真实夹具/handler，冻结代码态）**：`validate-fast` 11/11、W6/W5/护栏/W5-R1-refresh 58/58、`w5-r1-verify` 13/13、W4/W5-R2/Self-Host 61/61（混合跑 `task-248` 曾暴露既有 `V07` 随机 UUID 偶发缺陷 `test/w5-r1-verify.test.js:331-338`，已如实记录待 Business 评估）。
- **继续保留阻塞与未知项**：`P0-A`、`P0-B`、`L02`；生产历史覆盖、生产查询计划、`db-max-rows` UNKNOWN；未推 `main`、未部署生产、未进入 W7。
- 详见 [32-W6R-remediation-evidence.md](./32-W6R-remediation-evidence.md) 与 [31-W6R-handoff.md](./31-W6R-handoff.md)。

## 5D. W7 集成可靠性治理（完成候选，待 Business 审查）

- **W7 代码冻结 SHA**：`f60986463f80ef4745f15c399bc860910f372f8b`（已合入最新 `origin/main` `bfcdb2d2fc9d2cc77b90fbe993b3805cfa0721cb`，step `<= 38` 零差异）。
- **已解决阻塞**：
  - `P0-A`（W7-A）：64 槽单调 `accounting_epoch` + `read_seq` 版本令牌、有界重试（`MAX_ATTEMPTS = 3`）及 `runConsistentAccountRead` 覆盖 `refresh` 与全部 7 个账号/详情 Edge 接口。
  - `P0-B`（W7-B）：私有 `tokentracker_leaderboard_snapshot_staging` + `leaderboard_publish_snapshot_generation`（事务内 `pg_advisory_xact_lock`、epoch/水位校验、实时隐私/删除复核、单事务周期替换）。
  - `L02`（W7-C）：自托管 `local-backend.cjs` 通过 `account_cluster_pricing_payload` + `summaryClusterCost` 对激活 `machine_cluster_id` 一次计价、部分/全失败 fail closed 拒绝回退零值、单事务水位提交；[test/w7-reliability.test.js](../../../test/w7-reliability.test.js) 启动真实后端子进程验证。
  - `W7-D`：`tokentracker_leaderboard_pricing_user_days_v1` `(user_id, day)` 隔离防交叉污染、逐自然键 committed archive payload 删除证明、`cloud_erase_user_usage`/`cloud_reset_device_usage` 日锁与防复活护栏。
- **全门禁验证（冻结代码态）**：`npm run dashboard:build` + Vitest 12 文件 `187 passed`；`w7-reliability` `4/4`；`w6-close-cold-hot` `4/4`；契约回归批 `55/55`；全量 Node 套件 `5300` tests / `163` suites / `5258` pass / `0` fail / `42` skipped（`BASELINE MATCH: no new failures`）；`build-functions --check` 25 函数；`validate-fast` 11/11。
- **移交 W8 生产专项**：实际历史覆盖率、生产 PostgreSQL 查询计划、`db-max-rows`、`M01` 精确迁移补偿核验、`M02` 实际 cron 核验、正式价格版本、汇率来源、同截点最终金额对账。
- 详见 [34-W7-reliability-evidence.md](./34-W7-reliability-evidence.md)。

## 5E. W7-CLOSE 最终并发事务收口（终版候选，待 Business 审查）

- **W7-CLOSE 终版代码冻结 SHA**：`cbd4d3c7474623a472a08f3a880328f09266c4f7`（基于已审 W7 `f6098646` / `aec946ab`，保留 `origin/main` `bfcdb2d2` 与 step `<= 38` 零差异）。
- **四项区分报告**：
  - **已完成代码整改**：step 50 `leaderboard_lock_and_read_epoch()` `FOR SHARE` 64 槽提交屏障、过渡表去噪触发器（覆盖 `rollup_daily_v2`/`rollup_total_v2`/`pricing_daily_v1`/`pricing_user_days_v1`/`a2a_aliases`/`auth.users` 并卸除遥测 `session_states` 触发）、`account_usage_canonical_rows_scoped` + `account_unowned_pricing_payload` + `local-backend.cjs` 混合无主归属（`C03`）与双连接脚本 [verify-pg-concurrency.cjs](../../../scripts/leaderboard/verify-pg-concurrency.cjs)。
  - **已完成隔离实测**：`w7-close-concurrency.test.js` `4/4`、9 份定向批 `91/91`、Vitest 12 文件 `187 passed`、全量 Node `5304` 用例 `5262` pass / `0` fail / `42` pre-existing skipped、`build-functions --check`、`validate-fast` `11/11`。
  - **尚待真实 PostgreSQL 并发验证**：`REAL-PG-CONCURRENCY BLOCKED`（本机无 `postgres`/`docker`/`wsl`），已留 `verify-pg-concurrency.cjs` 交由 W8 在隔离 PostgreSQL 完成 `T01`–`T06` 双连接测试。
  - **W8 生产只读核验**：历史覆盖率、生产 PostgreSQL 查询计划、`db-max-rows`、`M01`/`M02`、正式价格版本/汇率与同截点金额对账。
- 详见 [35-W7-close-evidence.md](./35-W7-close-evidence.md)。

## 6. force 与 force_refresh 字段错误

正式字段只有 `force_refresh`：

```ts
const forceRefresh = body.force_refresh === true;
```

Business 裁定：只修复错误的测试调用，**不新增 `force` 别名**，除非另有实际兼容证据并获批准。旧 `test/w5-r1-refresh.test.js` 的 `force:true` 是测试缺陷，已列入 W5-R1-VERIFY 修复项；重复刷新必须断言没有 `skipped:true`，并以真实 RPC 与快照写入证明刷新确实执行。

## 7. 并发一致性与快照原子性发布阻塞

- 主聚合、分量 RPC、设备聚合是三次独立读取；中间可能发生上传/修订。
- 当前只用六项 Token 覆盖校验；`cache_observed_input_tokens` 变化不会被覆盖校验识别（R01/C03-C）。
- 账号 upsert 与设备 upsert 分批写入，非单事务；设备预检已前移到写入前，但后续写失败仍可能留下部分代次。
- 结论：**未实现原子发布**；按 Business 正式合同必须建立真实反例并登记为 **P0 RELEASE BLOCKER**，移交 W6/W7 集成治理，不得宣称已解决。
- W5-R2-R 状态：两个 P0 当时保留；至 **W7 / W7-CLOSE（step 49–50 / `cbd4d3c74`）**，`P0-A`、`P0-B` 与 `L02` 代码整改及隔离实测均已完成（含 `FOR SHARE` 最终提交屏障与真实 SQL 事务回滚），尚待 W8 隔离双连接 PostgreSQL 实测（`REAL-PG-CONCURRENCY BLOCKED`），详见 [35-W7-close-evidence.md](./35-W7-close-evidence.md)。
- L01：排行榜权威报告成本混合计价，W6-A0 已修复并有真实 refresh 反例。
- L02：自托管机器簇统一计价、混合无主归属兼容与失败保护，**W7-C + W7-CLOSE C03 已完成代码与隔离实测**。
- 剩余移交 W8 验证项：隔离双连接 PostgreSQL `T01`–`T06` 并发、生产历史覆盖率、生产 PostgreSQL 查询计划、`db-max-rows`、`M01` 生产补偿核验、`M02` 生产 cron 核验、正式价格版本、汇率来源、同截点最终金额对账。

## 8. 后续安排

### W5-R2（Business 已选方案 A；本轮禁止进入）

- 账号概要、模型明细、详情复用严格限定 user/device/range 的内部计价分量入口。
- 自托管写入器统一计价仍属于 W5-R2；较大结构迁移另行裁定。
- 保留账号 compact wire 前缀与共享缓存失效。
- 不改排行榜为账号页的聚合 fold。

### W6

- 历史 rollup 必须保留逐行 `eligible_fold_input_tokens` 等可加分量，不能只保存 observed 和 fold_class；本轮 V03 只构造反例，不实施正式历史 rollup 分量重建。
- 分批重建、逐日校验、迟到/修订处理；不 TRUNCATE。
- M01 迁移登记补偿、M02 jobid=3 退役；生产操作需授权。

### W7–W9

- W7：账号页/详情/自托管写入器统一与兼容。
- W8：全站规模、性能、分页/超时/查询计划。
- W9：发布、回滚、监控、最终对账与结项。

## 9. 测试运行方式与证据

工作树无 `node_modules`，用主仓依赖：

```bash
cd D:/TokenTrackerPlus/worktrees/tt-lb-02
NODE_PATH="D:/TokenTrackerPlus/repo/node_modules;D:/TokenTrackerPlus/repo/dashboard/node_modules" \
  node --test test/w5-pricing-components.test.js test/w5-r1-refresh.test.js \
  test/w5-r1-verify.test.js test/w5-r2-unified-pricing.test.js test/w5-r2-self-host-writer.test.js
NODE_PATH="...": node scripts/validate-fast.cjs
```

原始证据：

- `docs/audits/TT-LB-02/06`–`22`：W3–W5-R1-CLOSE。
- 本地 `.ci-logs/`、`D:/TokenTrackerPlus/.ci-logs/`：查询/试算原始输出（不提交）。
- 早期公开提交含脱敏前内容，清理由站主另行裁定；不要重写历史。

## 10. 已知限制与禁止操作

限制：

- 账号页/模型明细/详情仍是 dim 级 fold，F01 非线性误差未修。
- 自托管写入器仍用 account-summary、设备独立排名。
- 历史 rollup 无分量列；CNY 汇率来源未锁定。
- refresh 的 month/total、证据多页、失败注入、并发修订未验证。
- 旧历史身份无法无损还原；3 条旧 TRAE 候选是否曾丢失 UNKNOWN。

禁止：

- 部署生产、推 main、改版本、打包客户端。
- 修改 step38 及以前迁移/校验和；force-push；删除工作树/分支/审查证据。
- 用固定折扣、全局命中率、汇率反推或金额归零对齐数字。
- 把部分覆盖/未验证路径宣称为通过。
