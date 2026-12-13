# W5 实施设计（提前准备，不在 W4 实施）

日期：2026-12-13 17:48（Asia/Shanghai）

## 1. 必须先解决的折算粒度

`foldTraeRowCost` 有“覆盖率 ≥ 50% 即视为已测量、不再折算”的分支，因此**先折算后聚合 ≠ 先聚合后折算**。

反例（W5 必须写成测试）：

- 同模型两行，各 1,000 input：
  - 行 A：`cache_observed_input_tokens = 1,000`（完全观测）→ 直接按实测 cache 计费；
  - 行 B：`cache_observed_input_tokens = 0`（完全未观测）→ 需要证据折算。
- 合并后：observed=1,000 / inputSide=2,000 → coverage=50% → 整行不再折算，行 B 的未测量部分被漏折。
- 逐行折算再相加：行 A 保持，行 B 按证据折算，结果不同。

**W5 规范**：先按原始行折算，再做账号/设备聚合；或在正确粒度先计算“符合折算条件的未测量输入量”，再按相同价格与证据维度安全聚合。

**仅保存聚合后的 `observed` 与 `inputSide` 两个分母仍不够**：它无法恢复哪些原始行达到了 50% 阈值。不得只把 `cache_observed_input_tokens` 求和后套阈值，也不得仅追加该字段就宣称解决全部计价差异。必须同时核对本机、账号页、排行榜三处实际 fold 粒度是否一致。

## 2. 字段与传输

### 2.1 已保留

W4 的 `leaderboard_canonical_hourly` 已保留 `cache_observed_input_tokens`、`credits`、`cost_cny`，且去重时按整行获胜记录保留，不分别对不同字段取 MAX。

### 2.2 compact wire 现状

- `leaderboard-usage-v1`：11 槽（0–10），最后一槽是 `total_cost_usd`。
- `leaderboard-usage-device-v1`：13 槽（0–12），最后一槽是 `total_cost_usd`。

两者结构不同，不能都用“第 12 槽”。

### 2.3 兼容方案

优先新增格式版本，而不是原地改 v1：

- `leaderboard-usage-v2`：在 v1 11 槽后追加 `cache_observed_input_tokens`（槽 11）；如需账单再加 `credits`/`cost_cny`。
- `leaderboard-usage-device-v2`：在 v1 13 槽后追加（槽 13+）。
- SQL 同时保留 v1 packer 与 v2 packer；Edge 先支持双格式解码，再切换 SQL 输出；旧 Edge 遇到 v2 可拒绝（但不影响 v1）。
- 现有 Edge 对 `format` 有严格检查，**不得**直接把 SQL 输出改成 v2 后未经 Edge 兼容就上线。

### 2.4 rollup

`rollup_daily_v2` / `rollup_total_v2` 需新增 `cache_observed_input_tokens`（以及可选的 credits/cost_cny）；旧行 NULL 表示未测量，不得填 0 冒充已测量。

## 3. 排行榜刷新

1. 刷新开始时按本次涉及用户 ID **一次批量**读取 `tokentracker_account_trae_evidence`（`user_id IN (...)`），建立内存映射；禁止逐行查询。
2. 聚合循环调用与账号 Edge 完全相同的 `foldTraeRowCost`。
3. 删除 `row.source === "trae-cn" ? 0 : computeRowCost(row)`。
4. 列表与详情共用同一 fold 结果；详情已有实现，改为同一映射/函数。
5. 公开接口不新增账单/积分字段；隐私过滤不变。

## 4. 验收（W5）

- A 当前榜单一、B 无折算、C 折算、D 账号页、E 本机页：固定截点、统一价格版本/汇率，逐来源逐模型对拍。
- 逐条折算 vs 合并折算反例必须红→绿。
- 有完整观测/无观测/部分观测/无证据四种行分别验证。
- 已折算行不重复折算；TRAE 与 TRAE CN 证据隔离；不同用户隔离。
- 旧 Edge + 新 SQL、新 Edge + 旧 SQL 均不崩溃。
