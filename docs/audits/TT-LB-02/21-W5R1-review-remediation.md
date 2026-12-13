# W5-R1｜独立审查整改

日期：2026-12-13 19:22（Asia/Shanghai）
基线：`b3de9d929`；隔离分支；未部署生产、未推 main、未改版本。

## R01 第二个非线性：eligible_fold_input_tokens

**RED**：A `input=1000, cache_creation=1000, observed=0`；B `input=1000, cache_creation=0, observed=400`。逐行可折算 1000+600=1600；旧 SQL 聚合后 `min(3000-400,2000)=2000`，多折 400。

**修复**：step41 在每条规范行预计算：

```text
inputSide = input + cached + cache_creation
eligible = 0                                  if inputSide<=0 or observed/inputSide>=0.5
         = max(0, min(inputSide-observed, input)) otherwise
```

分量 SUM eligible。Edge 新增 `foldTraeComponentCost`，只读 eligible，不再重跑 50% 判断或 `Math.min`；按输入侧有效单价与证据折扣计算。F/R01 断言 eligible=1600；真实 refresh 端到端金额与逐行参考一致。

## R02 覆盖校验

- 分量保留完整 Token 分项 + eligible；Edge 的 `ComponentCoverage` 同时累计 total/input/output/cached/cache_creation/reasoning。
- `coverageMatches` 与主聚合逐字段比较；不一致或缺失时 `traeMissingComponents` 增加，账号刷新返回 500 `trae_pricing_components_coverage`，不写部分金额。
- 合法无数据与查询失败区分：分量 RPC 失败 → 500；证据读取失败 → 500（保留旧快照），不再静默空证据。
- **部分覆盖 E2E 未执行**（历史 rollup 1000 + 尾部 500 场景），标记 UNVERIFIED；代码门禁已就位。

## R03 全历史分片

- total 分量按现有 `TOTAL_USER_SHARDS` 两两并发，传入 `p_user_from/p_user_to`；week/month 单次全站查询。
- 分量分片与账号分片同边界；R03 测试验证范围外用户不进入、不重叠。
- 未测 >50 用户/大响应；查询计划沿用 canonical 索引扫描。

## R04 证据分页

- `fetchTraeEvidence` 增加 `order(user_id, edition, model)` 稳定排序 + 1000 行分页。
- 读取失败改为 refresh 500，保留上一有效快照；日志 `trae_evidence_failed`。
- **>50 用户 / >1000 条证据 / 中途失败未做真实大数据测试**，标记 UNVERIFIED；分页边界代码已固定。

## R05 测试补正

- F01/F02/R01：eligible 与逐行参考；F05 使用真实模型 + 两种版型不同证据，断言折扣不同；F11 实际峰谷成本与逐行参考相等；F17 覆盖字段/分片/稳定排序。
- W5 组件测试 **17/17 pass**。
- F06 用户隔离仍为 SQL 分量级，未直接调用 Edge 映射；F12 其他来源为静态边界 + 既有 parity 回归，未逐路径重算；标记部分覆盖。
- F13 由 R06 E2E 的设备快照金额验证。

## R06 真实 refresh 端到端

- 夹具新增编译并挂载真实 `tokentracker-leaderboard-refresh` handler（非重实现），使用隔离 DB、service token、真实鉴权。
- 测试：合成账号/设备/两行 TRAE（R01 反例）+ 证据 → refresh week → snapshot。
- 结果：账号金额 >0、等于逐行 fold 参考；设备金额与账号一致；重复刷新不累计（快照 1 行）。
- **未覆盖**：匿名/金额隐私、total 历史部分覆盖、分量失败不覆盖旧快照、无 secret 拒绝；分别由既有 privacy 测试/门禁代码/鉴权代码覆盖，未做本轮 E2E。

## R07 迁移

- step41 未上线，可修订；step38 及以前未改。
- step41 self-host `c5399286cf5a6a1f0436015550101ed36f66c6df7c45346a12edff28b626878b`；hosted `c5e5f5443ea6fd70329cc56a0d19ee34a93d23a6a9eff54993c07de58bad5730`。
- 两条轨道同步；manifest/init/Edge 生成产物已更新；旧 compact wire 不变。

## 测试汇总

| 测试 | 结果 |
|---|---|
| W5-R1 定向（组件+E2E+W4） | **78/78 pass** |
| 相关回归 | **112 pass + 1 既有 SKIP** |
| 安装器幂等 | **22/22 pass** |
| validate:fast | **11/11 pass** |
| git diff --check | exit 0 |

## 未完成/风险

1. 部分覆盖 E2E（历史 rollup + 尾部）未执行。
2. >50 用户、>1000 证据、中途失败未做真实规模测试。
3. 账号概要/模型明细/详情仍是 dim 级 fold；W5-R2 方案 A 处理。
4. 自托管写入器仍用 account-summary、设备独立排名。
5. 历史 rollup 无分量列（W6）；CNY 汇率未锁定。
6. R06 未覆盖匿名/金额隐私与 total 历史；不得宣称全场景通过。

## 状态

**W5-R1 CANDIDATE READY FOR BUSINESS REVIEW**
