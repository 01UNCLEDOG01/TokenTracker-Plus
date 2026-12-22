# W5-A/B｜统一计价合同

日期：2026-12-13 18:54（Asia/Shanghai）
基线：`bfdaee98f` + W5 未提交改动。

## 1. 入口与粒度

| 入口 | 数据来源 | 计价粒度 | 缓存证据 | 折算位置 | 最终字段 |
|---|---|---|---|---|---|
| 本机页 | cursor queue / 本地小时桶 | 原始规范行 | 本机 `trae-fold-evidence` | 逐行 `foldTraeRowCost` | `total_cost_usd` |
| 账号概要 | `account_usage_grouped(_cached)` → cost_dims | **整个范围聚合后** | 云端证据池 | dim 级 fold | `totals.total_cost_usd` |
| 账号日/时/月/热图/模型明细 | 对应 compact dims | **整个范围聚合后** | 云端证据池 | dim 级 fold | 各 wire 金额 |
| 排行榜列表 | `leaderboard_usage_compact(_total_shard)` | (user,source,model,tier) 聚合 | **W5 新增分量 RPC** | 分量级 fold 后求和 | snapshot `estimated_cost_usd` |
| 排行榜详情 | `account_usage_grouped_cached` 日粒度 | 日级 dim | 云端证据池 | 日 dim fold | profile 金额 |
| 自托管本地写入器 | `self_host_usage_hourly_dedup` + account-summary | 设备/账号聚合 | account-summary | 调 account-summary | snapshot 金额 |

## 2. 合同

1. 基础金额 = `computeRowCost`（价格表 + 时间档位 + 权威报告成本）。
2. 仅 `trae` / `trae-cn` 应用缓存证据 fold。
3. 每规范行先判 50% 覆盖率：≥50% 视为已测量，保留基础价；<50% 进入 fold。
4. 未测量量 `min(inputSide - observed, input)`；证据只看同用户/同版型/同模型，不跨用户/版型。
5. 输出/推理 Token 不参与缓存输入折算。
6. 命中率口径（站主裁定 2026-12-22，两级，取代原「保持基础价」）：
   有证据就用证据（本用户、本版型、本模型的实测命中率，原值采信，不设地板、不用其他模型推）；
   无证据就用社区常态中位数 90%（trace 加权 prefix 命中 95.7%、61/68 组 agent×model ≥90%、Copilot 生产 trace 90%）。
   版型中位率不参与估价（只用于版型隔离），官方牌价 `cache_read/input` 是价格比、只用于折算缓存段价格，不得当命中率。
   无官方 cache 价或无输入成本时仍保持基础价，不构造折扣。
7. `credits` / `cost_cny` 独立，不进入美元估价。
8. 顺序：规范行去重 → 分行判 50% → 分量 fold → 金额求和。禁止先汇总再判 50%。

## 3. 缺失语义

| 状态 | 处理 |
|---|---|
| `cache_observed_input_tokens` NULL | 视为未测量（兼容旧客户端） |
| observed=0 | 未测量，全输入侧可折算 |
| Token 未知 | 不伪造 0；按现有行缺失规则保守处理 |
| 真实 0 Token | 保留行；金额 0；credits/cost_cny 独立 |
| 未定价模型 | 基础价 0/保守，不构造折扣 |
| 已折算金额 | 不再次 fold（通过 measured class / 一次性流水） |

## 4. 数据合同

新增 `leaderboard_trae_pricing_components`（step41）：

- 输入：`p_from,p_to,p_user_from,p_user_to`。
- 对 `leaderboard_canonical_hourly` 的 TRAE 行先分 `measured/unmeasured`，再按 `(user,device,source,model,pricing_tier,class)` 聚合。
- 输出完整 Token 分项、`cache_observed_input_tokens`、`total_cost_usd`、`conversations`、`credits`、`cost_cny`。
- 账户/设备共用同一 RPC；Edge 按 account/device key 求和，避免改 compact wire 版本。

## 5. 明确未完成

- 账号概要/模型明细/详情仍是“范围聚合后 fold”，F01 反例证明存在非线性误差；未在本轮改造，列为 W5 未解决缺陷。
- 历史 rollup 无分量列，正式重建留 W6。
- 金额临时代码已由 refresh 替换；其他入口未删旧逻辑。
