# TT-LB-02 交接入口（START HERE）

最后更新：2026-12-14 19:26（Asia/Shanghai）
状态：**W6 CLOSED-HISTORY CANDIDATE READY FOR BUSINESS REVIEW**。代码冻结于 `d45b2d9d8803abbb07955614b672a7812a2a52da`（step 48 冷热历史兼容与最终收口），保留 `P0-A`/`P0-B`/`L02`、W8 生产补偿移交及生产未知项；未推 `main`、未部署生产、未进入 W7。验收证据见 [33-W6-close-evidence.md](./33-W6-close-evidence.md)。

## 1. 项目目标与授权边界

目标：让同一份规范用量、同一价格版本、同一缓存证据、同一时间范围，在本机、账号页、排行榜列表/详情中产生一致的 API 等效美元估价；credits 与人民币账单独立展示。

授权边界：

- 只使用隔离工作树/分支；不推 `main`，不部署生产，不改正式版本号，不打包客户端。
- 不修改已安装迁移（step38 及以前）；step39–48 为未发布候选。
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
| W6-CLOSE 文档 SHA | 见 [33-W6-close-evidence.md](./33-W6-close-evidence.md) 所在后续文档提交 |
| 同期观测 `origin/main` | `bfcdb2d2fc9d2cc77b90fbe993b3805cfa0721cb`，未合入、未动 |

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
- W5-R2-R 状态：两个 P0 完整保留，未删除、未降级；规范行函数与分量 RPC 均为只读/无状态，未改变快照发布边界，不妨碍后续版本一致性/原子发布修复。
- L01：排行榜权威报告成本混合计价，W6-A0 已修复并有真实 refresh 反例。
- L02：独立自托管机器簇重复计价/部分失败保护，保留 W7 发布阻塞；本轮未重构自托管排名结构。
- W6 状态：历史分量/组合读取/重建工具为候选；生产历史覆盖、查询计划、db-max-rows 仍 UNKNOWN/BLOCKED。
- 最小方向：同一 DB 快照/读版本、bounded version recheck + retry，或先 staging 后原子切换；本轮不引入全站大锁，不全面重写快照发布架构。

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
