# W5-R2｜统一计价验收与冻结证据

日期：2026-12-13 至 2026-12-14
基线：`6cfad46af5e86826da2ec855f32b807245b39ace`（W5-R1 正式结项）
状态：已被 [28-W5R2R-remediation.md](./28-W5R2R-remediation.md) 取代；本文件保留首轮候选证据。

## 1. 改动范围

### 新增受限入口

- `migrations/20261213210000_account-pricing-components.sql`（self-host step 42）
- `supabase/migrations/20261213210000_account_pricing_components.sql`
- `dashboard/edge-patches/_shared/account-pricing-components.ts`
- `scripts/self-host/manifest.cjs`：登记 step 42
- `scripts/supabase/build-functions.cjs`：生成托管共享模块并修正相对导入

`account_trae_pricing_components` 复用 `account_usage_grouped_cached` 的账号数据域，在 UTC hour grain 取 canonical 行，逐行计算 `eligible_fold_input_tokens`，再卷到调用方请求的 hour/day/month bucket 与时区。它不读取 `leaderboard_canonical_hourly`，避免把排行榜设备语义直接套到账号页。

同时新增 `account_reported_cost_components`，把 `grok/cline/qoder` 的权威报告成本带入账号入口；T07 证明旧 wire 会丢掉真实报告成本。

### 账号入口

已接入统一分量的入口：

- `tokentracker-account-summary.ts`
- `tokentracker-account-model-breakdown.ts`
- `tokentracker-account-daily.ts`
- `tokentracker-account-hourly.ts`
- `tokentracker-account-monthly.ts`
- `tokentracker-account-heatmap.ts`
- `tokentracker-leaderboard-profile.ts`

未改：`tokentracker-account-devices.ts` 原本不输出金额，不借价格整改扩大设备可见范围。设备金额仍由 `account-summary?device_id=` 与自托管写入器使用同一 handler 计价。

### 证据读取

- 所有账号入口改用共享 `readTraeEvidenceRows()`：稳定排序 `edition, model`；按实际返回行数推进 offset；空页才结束；重复键报错；最多 1000 页。
- 服务端返回上限低于 1000 行时仍能完整读取；T05 用 100 行上限 + 1201 条证据验证 13 页。
- 证据读取失败改为 fail-closed；不再把空证据池的 ceiling 金额当作完整结果返回。

### 自托管

- `scripts/self-host/local-backend.cjs`：平台初始化补 `service_role`，兼容 step 42 权限；金额仍通过真实 `tokentracker-account-summary` handler 的 `summaryCost()` 计算，不维护第二套 TRAE 折算。
- 自托管仍保留“设备独立排名”的旧结构差异；本轮只统一金额，未重构榜单结构，待 Business 另行裁定。

## 2. R2-A 反例（修改前）

原始失败日志：`D:/TokenTrackerPlus/.ci-logs/w5-r2-r2a-counterexamples.log`

- 50% 阈值：`dim-level fold 0.000600 != per-row reference 0.00033539999999999997`
- Math.min：`aggregate Math.min fold 0.000185 != per-row reference 0.00023831999999999998`

详细入口调查见 [26-W5R2-R2A-entry-audit.md](./26-W5R2-R2A-entry-audit.md)。

## 3. 最终专项测试

```bash
cd D:/TokenTrackerPlus/worktrees/tt-lb-02
NODE_PATH="D:/TokenTrackerPlus/repo/node_modules;D:/TokenTrackerPlus/repo/dashboard/node_modules" \
  node --test test/w5-r2-unified-pricing.test.js
# # tests 12 / # pass 12 / # fail 0 / duration_ms 153106.4637
```

| 用例 | 覆盖 | 结果 |
|---|---|---|
| R2-A 50% | 账号概要逐行 50% 门禁 | PASS |
| R2-A Math.min | 聚合 clamp 不替代逐行 eligible | PASS |
| T01/T02/T03 | 概要、模型明细、日/月/热力图同参考金额 | PASS |
| T03 | Asia/Shanghai 跨 UTC 午夜 | PASS |
| T04 | 单设备、同机器簇、撤销设备、跨账号设备拒绝 | PASS |
| T05 | 100 行服务上限、1201 条证据、13 页 | PASS |
| T06 | 零 Token 非零 credits/¥，不虚构 USD | PASS |
| T07 | 权威报告成本、本地推理、未定价、峰谷价 | PASS |
| T08 | 真实刷新后列表/详情同截点金额 | PASS |
| T09 | 证据读取失败 fail-closed | PASS |
| T10 | 关闭公开同意的账号列表/详情不可见 | PASS |
| T11 | 自托管写入器使用的真实 account-summary handler | PASS |

## 4. 对账（固定截点）

固定同一用户、同一设备集合、UTC 2026-12-01、同一价格版本、同一证据版本。50% 反例场景：

| 入口 | 金额（USD） | 差额 |
|---|---|---|
| 本机逐行参考 | 0.0003354 | 0 |
| 账号概要 | 0.0003354 | < 1e-6 |
| 模型明细 | 0.0003354 | < 1e-6 |
| 日统计 | 0.0003354 | < 1e-6 |
| 月统计 | 0.0003354 | < 1e-6 |
| 热力图 | 0.0003354 | < 1e-6 |
| 排行榜详情 | 0.0003354 | < 1e-6 |

Math.min 场景：本机参考 `0.00023832`；所有账号入口一致，差额 < 1e-6。

容差区分：逐行/接口数学比较用 `1e-6`；快照两位小数展示用 `0.01`。没有用宽泛容差掩盖计算错误。

## 5. 性能与查询

- 每个账号入口新增 2 次受限 RPC（TRAE 分量、报告成本）；证据读取由原来的单次无分页读取改为按实际行数分页。
- 账号聚合仍复用 `account_usage_grouped_cached` 的 5 分钟共享缓存；没有新增 N+1 用户查询。设备金额仍按设备逐个调用 account-summary（既有行为），本轮未扩大。
- 查询计划：本地 PGlite 未采集生产级 `EXPLAIN`，标记 **UNKNOWN**；正式发布前需在目标托管服务以真实数据量采集。
- V07 正式服务 `db-max-rows` 仍未核实，保留为发布前必查项；本轮 T05 已证明 handler 能适配低于 1000 行的服务上限。

## 6. 门禁结果

```bash
NODE_PATH="..." node --test <W5-R2 + W5-R1-VERIFY + W4 + 隐私 + parity + 自托管>
# # tests 208 / # pass 208 / # fail 0

NODE_PATH="..." node --test test/supabase-self-host.test.js test/self-host-runtime-bundles.test.js
# # tests 4 / # pass 4 / # fail 0

NODE_PATH="..." node scripts/validate-fast.cjs
# validate-fast: 11 项全部通过

git diff --check
# exit 0
```

原始日志：`w5-r2-final.log`、`w5-r2-final-regression2.log`、`w5-r2-generated-artifacts3.log`、`w5-r2-validate-fast.log`。

## 7. 两个 P0 RELEASE BLOCKER

完整保留，未删除、未降级、未宣称解决：

- **A：跨 RPC 读取版本一致性**。W5-R1 已建立真实反例；W5-R2 新增的分量 RPC 仍与主聚合/证据/设备读取分离，没有引入跨 RPC 版本机制。
- **B：账号、设备快照发布非原子**。W5-R2 未改快照发布架构；账号 upsert 成功、设备 upsert 失败仍可能留下部分代次。

移交 W6/W7 集成治理。本轮新增设计不妨碍后续修复：分量 RPC 只读、无状态；快照写入边界未被扩大。

## 8. 未实施 / 待裁定

- 生产历史 rollup 重建、生产迁移登记补偿、旧 cron 退役：W6。
- 跨 RPC 一致性、快照原子发布：W6/W7。
- 自托管榜单结构由“设备独立排名”改为“账号排名 + 设备展开”：未强行重构，待 Business 单独裁定。
- 正式生产部署：未执行。

## 9. 状态

**W5-R2 CANDIDATE READY FOR BUSINESS REVIEW**。等待 Business 独立验收，不自动进入 W6。
