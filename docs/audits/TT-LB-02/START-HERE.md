# TT-LB-02 交接入口（START HERE）

最后更新：2026-12-13 19:50（Asia/Shanghai）
状态：**HANDOVER COMPLETE**；研发会话停止，不自动进入 W5-R2/W6。

## 1. 项目目标与授权边界

目标：让同一份规范用量、同一价格版本、同一缓存证据、同一时间范围，在本机、账号页、排行榜列表/详情中产生一致的 API 等效美元估价；credits 与人民币账单独立展示。

授权边界：

- 只使用隔离工作树/分支；不推 `main`，不部署生产，不改正式版本号，不打包客户端。
- 不修改已安装迁移（step38 及以前）；step39/40/41 为未发布候选。
- 公开档案只用合成/脱敏数据；原始证据留在本地受控目录。
- 不删除当前工作树、分支或审查历史；不 force-push。

## 2. 当前代码位置

| 项 | 值 |
|---|---|
| 工作树 | `D:/TokenTrackerPlus/worktrees/tt-lb-02` |
| 分支 | `fix/leaderboard-accounting-parity` |
| 本地 HEAD | `fc96097d614a42e005b5226d6db1baa0d2d2a27c` |
| 远端 HEAD | 同 SHA（`origin/fix/leaderboard-accounting-parity`） |
| 工作树状态 | clean（交接前核对） |
| 主仓 | `D:/TokenTrackerPlus/repo`，`main=027671639`，未动 |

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

## 5. W5-R1-VERIFY：V01–V10 待办

**重要**：Business 的 V01–V10 原文未在本工作树/历史检索中找到。以下为根据最新 C01–C04 与未完成项重建的验收清单，执行前须向 Business 确认编号与措辞。

| 编号 | 待办 | 当前状态 |
|---|---|---|
| V01 | 真实 refresh handler 挂载、隔离 DB、真实鉴权 | PASS（基础路径 + 401） |
| V02 | 账号/设备分量完整覆盖、双向检查、失败不发布 | 代码 PASS；C01-A/B/C/E 注入未做 |
| V03 | R01 eligible 逐行数学、cache_creation 反例 | PASS（SQL + E2E） |
| V04 | 历史 rollup 1000 + 尾部 500 部分覆盖拒绝 | UNVERIFIED |
| V05 | 分量/证据/设备失败保留旧快照 | UNVERIFIED（代码返回 500） |
| V06 | >50 用户分批、>1000 证据分页、第二页失败 | UNVERIFIED |
| V07 | 读取期间 Token/分项/observed/归属变化的一致性 | UNKNOWN；无跨 RPC 版本机制 |
| V08 | week/month/total 正常路径、重复刷新不累计 | week PASS；month/total UNVERIFIED |
| V09 | F06/F12/F13/F15 实际入口金额对拍 | 部分 PASS（F13 设备快照；F06/F12/F15 部分） |
| V10 | 权限最小化、迁移校验和、两轨道/产物一致 | PASS（现有测试；未做生产权限证明） |

## 6. force 与 force_refresh 字段错误

`tokentracker-leaderboard-refresh.ts` 只读取：

```ts
const forceRefresh = body.force_refresh === true;
```

调用方若发送 `{ "force": true }` 会被静默忽略；现有 `test/w5-r1-refresh.test.js` 也发送 `force`。首次刷新因 30s claim 未命中而通过，重复刷新会被 throttle，不能证明 force 生效。

待办：统一字段名（建议同时接受 `force` 与 `force_refresh`，或只保留一个并修所有调用方），补测试证明 throttle 被绕过、非 privileged 不能 force。

## 7. 并发一致性与快照原子性发布阻塞

- 主聚合、分量 RPC、设备聚合是三次独立读取；中间可能发生上传/修订。
- 当前只用六项 Token 覆盖校验；`cache_observed_input_tokens` 变化不会被覆盖校验识别（R01/C03-C）。
- 账号 upsert 与设备 upsert 分批写入，非单事务；设备预检已前移到写入前，但后续写失败仍可能留下部分代次。
- 结论：**未实现原子发布**；这是 W5-R1-VERIFY/W5-R2 的发布门禁，不得宣称已解决。
- 最小方向：同一 DB 快照/读版本、bounded version recheck + retry，或先 staging 后原子切换；不引入全站大锁。

## 8. 后续安排

### W5-R2（Business 已选方案 A）

- 账号概要、模型明细、详情复用严格限定 user/device/range 的内部计价分量入口。
- 保留账号 compact wire 前缀与共享缓存失效。
- 不改排行榜为账号页的聚合 fold。

### W6

- 历史 rollup 增加 `cache_observed_input_tokens` + `fold_class`（或独立分量表）及触发器。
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
  node --test test/w5-pricing-components.test.js test/w5-r1-refresh.test.js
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
