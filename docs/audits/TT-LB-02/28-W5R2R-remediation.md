# W5-R2-R｜定向审查整改证据

日期：2026-12-14
基线：`30e8441e335e77c89010bcd5cc7902a9a0cbd6f5`
状态：**W5-R2 FINAL CANDIDATE READY FOR BUSINESS REVIEW**

## 1. R01｜规范行 eligible

### RED

同一账号、同一模型、同一 UTC 小时、同一价格档位、两台独立设备：

- 设备 A：input=1000，observed=1000
- 设备 B：input=1000，observed=0

实际账号概要：`0.000300`；本机逐规范行参考：`0.0001677`。
日志：`D:/TokenTrackerPlus/.ci-logs/w5-r2-r01-red.log`。

### 修复

新增候选 step 43：`migrations/20261213220000_account-canonical-pricing.sql`。

- `account_usage_canonical_rows` 提取 step 40 的 base、machine cluster、Cursor owner、Agent2API owner、TRAE span guard，返回 `located/grouped` SUM 之前的规范行。
- `account_usage_grouped` 改为消费同一规范行函数，Token 输出由 W4/W5 回归逐项对拍。
- `account_trae_pricing_components` 改为读取规范行，在原始 `hour_start` 上逐行计算 50% 与 Math.min，再按请求 bucket 汇总。
- 不再从已经 SUM 的 hour JSON 反推 eligible；不再按 device_id 过滤全站排行榜规范行。

### GREEN

专项 `R01 RED/GREEN` 通过，覆盖：

1. 本机逐规范行参考
2. 账号概要
3. 模型明细
4. 日级
5. 小时
6. 月级
7. 热力图
8. 排行榜详情
9. 排行榜快照（按快照分位精度 0.01）
10. 两台独立设备各自金额

两台独立设备金额之和等于账号金额；同机器簇重复记录由 T04 验证只采用获胜行、不相加。

## 2. R02｜原始时间精度

- step 43 直接使用规范行 `hour_start`，不再由 UTC 小时字符串重建。
- 新增 `account_pricing_tier(model,hour_start)`，账号聚合与计价分量共用同一峰谷判定。
- 实际测试通过：
  - UTC 18:30 → Asia/Kolkata 次日 00:00，日统计落在次日；
  - 真实 `account-hourly` handler 返回 18:00 小时桶且金额正确；
  - America/New_York 2026-03-08 DST 日金额正确；
  - 跨月、跨年（2026-12-31 → 2027-01-01）；
  - TRAE 半小时偏移记录保留原始分钟参与日期/时区判定。

## 3. R03｜统一证据分页与类型

- 新增共享 `readTraeEvidenceRowsForUsers`：稳定排序、按实际返回行数推进、空页结束、完整 `(user,edition,model)` 唯一键、最多 1000 页/批次。
- 账号侧 `readTraeEvidenceRows` 与排行榜 refresh `fetchTraeEvidence` 共用该 helper；refresh 仍保留 50 用户分批。
- 真实 refresh 测试：服务端上限 100 行、1201 条证据、目标模型在后续页；快照金额与账号一致。
- 后续页失败测试：refresh 非 200，旧快照金额与 `generated_at` 完全保留。
- `componentCostForRow` options 类型补齐 `checkTotalTokens`；账号侧增加反向覆盖检查，正 Token 分量无主聚合项时抛错，不静默漏算。

## 4. R04｜权威报告成本混合边界

### RED

同一 `grok/grok-4` dim：一行 reported cost=1.25，另一行 reported cost=0、input=1,000,000。
本机逐行合同：`1.25 + 3.00 = 4.25`；实际账号概要：`1.250000`。
日志：`D:/TokenTrackerPlus/.ci-logs/w5-r2-r04-red.log`。

### 修复

`account_reported_cost_components` 同时返回：

- `reported_cost_usd`：正报告成本行之和；
- `unreported_*_tokens`：无报告成本行的完整 Token 分项。

Edge 侧 `reportedOrEstimated` = 报告成本 + 对未报告 Token 逐行 `computeRowCost`。不再因为 dim 内有一笔正报告成本就忽略其他行。

### GREEN

- 混合场景 `4.25` 精确通过。
- T07 对 grok、cline、qoder、lmstudio、codex、未定价来源逐来源断言实际金额，不只断言汇总。

## 5. R05｜真实自托管写入器

新增 `test/w5-r2-self-host-writer.test.js`，真实启动 `scripts/self-host/local-backend.cjs`：

1. `--create-user` 创建账号；
2. 真实 HTTP 登录、设备签发、ingest；
3. 重启后端触发真实 `refreshSelfHostLeaderboard`；
4. 停止后直接用 PGlite 查 `tokentracker_leaderboard_snapshots`。

结果：

- 单设备：一条账号快照，Token=1,000,000，金额与本机参考一致。
- 两台独立设备：两条设备快照，Token 合计 2,000,000，设备金额之和等于逐行参考。
- 自托管保留“设备独立排名”结构：两设备时没有账号行，这是既有结构差异，不是金额回退；本轮未重构排名结构。
- 金额仍通过真实 `tokentracker-account-summary` handler 的 `summaryCost()`，没有第二套 TRAE 折算。

## 6. R06｜隔离、缓存与隐私

- 新增两用户、两 TRAE 版型、不同模型证据测试：各自金额等于对应版型逐行参考，且互不相等，无跨账号/跨版型借用。
- 账号切换由两用户独立请求覆盖；共享 30s/5min 缓存未改。
- 隐私合同核对：`tokentracker_user_settings` 现行字段只有 `leaderboard_public`、`leaderboard_anonymous`、`github_url`、`show_github_url`，**没有独立金额公开开关**。本轮未发明新设置，也未修改既有隐私政策。
  - 私密账号：公开列表不出现，详情 404，无金额字段。
  - 公开账号：按现有产品合同可返回 `estimated_cost_usd`；真实人民币账单和积分仍不公开。
- T10 继续验证私密账号列表/详情不可见；未把“搜索人民币/积分字符串”当作金额隐私证明。

## 7. 门禁结果

```bash
node --test test/w5-r2-unified-pricing.test.js test/w5-r2-self-host-writer.test.js
# # tests 19 / # pass 19 / # fail 0

node --test <W5-R1-VERIFY + W4 + 隐私 + parity + 自托管 + 安装器>
# # tests 196 / # pass 196 / # fail 0

node --test test/supabase-self-host.test.js test/self-host-runtime-bundles.test.js
# # tests 4 / # pass 4 / # fail 0

node scripts/validate-fast.cjs
# validate-fast: 11 项全部通过
```

原始日志：`w5-r2-r01-red.log`、`w5-r2-r01-all3.log`、`w5-r2-r02b.log`、`w5-r2-r03.log`、`w5-r2-r04-red.log`、`w5-r2-r04-green.log`、`w5-r2-r05b.log`、`w5-r2-r05-single.log`、`w5-r2r-special.log`、`w5-r2r-regression2.log`、`w5-r2r-generated.log`、`w5-r2r-validate-fast.log`。

## 8. 保留项

- P0-A：跨 RPC 读取版本一致性，完整保留。
- P0-B：账号/设备快照发布非原子，完整保留。
- V07 正式托管服务 `db-max-rows` 仍为发布前必查项。
- 自托管榜单结构重构、正式历史 rollup 重建、生产迁移补偿、生产部署：未实施，归 W6/W7 或单独裁定。

## 9. 状态

**W5-R2 FINAL CANDIDATE READY FOR BUSINESS REVIEW**。暂停等待独立审查，不进入 W6。
