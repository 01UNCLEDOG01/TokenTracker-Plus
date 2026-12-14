# W5-R2 R2-A｜入口调查与真实反例

日期：2026-12-13
基线：`6cfad46af5e86826da2ec855f32b807245b39ace`（W5-R1 正式结项冻结）
状态：R2-A 完成；8 个入口已逐一实测，50% 与 Math.min 反例已固化在 `test/w5-r2-unified-pricing.test.js`。

## 1. 入口现状（修改前）

| 入口 | 鉴权与范围 | 数据来源 | 设备/机器簇 | 时区/日期 | 原计价粒度 | 缓存/失效 | 金额字段 |
|---|---|---|---|---|---|---|---|
| `tokentracker-account-summary.ts` | 验证 JWT；仅当前用户；`device_id` 必须合法且属主 | `account_summary_wire` → `account_summary_compact` → `account_usage_grouped_cached` | RPC 内 active devices + machine cluster dedup；cursor owner 只用于归属 | `tz` / `tz_offset_minutes`；day bucket；rolling windows 另取扩展范围 | `(source,model,tier)` dim 上再 fold（**偏差**） | Edge 30s + PG 5min；`__ttAccountDataVersion` 参与 key | `totals.total_cost_usd` |
| `tokentracker-account-model-breakdown.ts` | 同上 | `account_model_breakdown_wire` → 同一 cached scan | 同上 | `from/to` + 本地 day bucket | 每 `(source,model,tier)` dim fold（**偏差**） | 同上 | `sources[].models[].totals.total_cost_usd` |
| `tokentracker-account-daily.ts` | 同上 | `account_daily_wire` → 同一 cached scan | 同上 | 本地 day bucket | day/source/model/tier dim fold（**偏差**） | 同上 | `data[].total_cost_usd` |
| `tokentracker-account-hourly.ts` | 同上 | `account_usage_grouped_cached(p_trunc='hour')` | 同上 | 本地 hour bucket | hour/source/model/tier dim fold（**偏差**） | 同上 + 数据版本 key | `data[].total_cost_usd` |
| `tokentracker-account-monthly.ts` | 同上 | `account_usage_grouped_cached(p_trunc='month')`；UTC 语义 | 同上 | month bucket；无 tz | month/source/model/tier dim fold（**偏差**） | 同上 | `data[].total_cost_usd` |
| `tokentracker-account-heatmap.ts` | 同上 | `account_heatmap_wire` + `account_daily_wire` | 同上 | 本地 day，支持非整小时偏移 | 每 dim fold 后按 day 求和（**偏差**） | 两个 wire 共享 30s/PG 缓存 | `weeks[].total_cost_usd` |
| `tokentracker-account-devices.ts` | 验证 JWT；当前用户 | `account_usage_grouped_cached` + `tokentracker_devices` | active devices；该入口原本不输出金额 | 本地 day bucket | **原无金额输出** | 共享 cached scan | 仅 `total_tokens` |
| `tokentracker-leaderboard-profile.ts` | 公开详情；私密用户 404；匿名 view 收窄 | `account_usage_grouped_cached`，无 active device 时回退 `account_usage_grouped(p_device_ids=[])` | 设备详情先查归属；匿名/他人不开放 device scope | `tz` / `tz_offset_minutes`；day bucket | day dim fold（**偏差**） | 共享 PG 5min 缓存 | `totals.estimated_cost_usd`、`daily_trend`、`best_day`、`models`、`by_provider` |

结论：8 个入口里 7 个已有金额但都在聚合 dim 上重跑 50%/Math.min，存在 W5-R1 已修的同类非线性偏差；`account-devices` 原不输出金额，不能借价格整改扩大可见设备数据范围。

## 2. 真实反例（未改代码时）

命令：

```bash
NODE_PATH="D:/TokenTrackerPlus/repo/node_modules;D:/TokenTrackerPlus/repo/dashboard/node_modules" \
  node --test test/w5-r2-unified-pricing.test.js
```

原始失败输出保存于 `D:/TokenTrackerPlus/.ci-logs/w5-r2-r2a-counterexamples.log`：

- 50% 阈值反例（一行 `observed=1000`、一行 `observed=0`，各 1000 input）：
  `dim-level fold 0.000600 != per-row reference 0.00033539999999999997`
- Math.min 反例（一行 `input=1000,cacheWrite=1000,observed=0`，另一行 `input=1000,observed=400`）：
  `aggregate Math.min fold 0.000185 != per-row reference 0.00023831999999999998`

两条反例均通过真实 handler、真实 wire RPC、真实 evidence 表与真实本地逐行 fold 参考函数得到；没有使用源码正则或文档说明替代调用。

## 3. R2-B 数据域裁定

`account_usage_grouped` 的设备集合筛选、machine cluster 去重、cursor/agent2api 账号级归属与 `leaderboard_canonical_hourly` 的“全账号规范去重”不同。因此新增的受限 RPC `account_trae_pricing_components` 复用 `account_usage_grouped_cached(..., p_trunc='hour', tz=NULL, offset=NULL)` 的 hour-grain canonical 行，再按调用方所需 bucket/时区汇总，而不是把排行榜分量按 `device_id` 过滤后用于账号页。

小时行仍保留逐行 `eligible_fold_input_tokens`，50% 与 Math.min 在 UTC hour grain 计算；只有可加分量被卷到 day/hour/month。旧 Token 口径未改。
