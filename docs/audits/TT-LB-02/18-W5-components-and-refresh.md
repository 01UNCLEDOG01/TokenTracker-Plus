# W5-C/D/E｜分量、传输与排行榜刷新

日期：2026-12-13 18:54（Asia/Shanghai）

## 1. 为什么用分量侧车

50% 阈值是逐行判断。把同组 Token 汇总后再 fold 会产生 F01 误差。`leaderboard_trae_pricing_components` 在 SQL 内先按规范行分类再聚合；`foldTraeRowCost` 对同一 `(user, device, source, model, tier)` 的未测量量线性，因此“分类后聚合 + 分量 fold 求和”与逐行 fold 等价（F01/F02）。

不修改 `leaderboard-usage-v1` 11 槽 / `leaderboard-usage-device-v1` 13 槽，避免旧 Edge 解析失败。分量 RPC 是独立、可版本化的侧车；旧 Edge 不调用它，新 Edge 才使用。

## 2. 刷新链路

1. 每周期一次 `leaderboard_trae_pricing_components`。
2. 有分量时按本次用户集合**批量**读取 `tokentracker_account_trae_evidence`：50 用户/批、1000 行/页，循环到不足一页；按 user_id 隔离、edition 隔离。
3. 构建 account/device 两个 cost map；分量先 fold 再求和。
4. 账号行：TRAE 用 account map，其他来源 `computeRowCost`；设备行：TRAE 用 device map。
5. 删除两处 `row.source === "trae-cn" ? 0 : computeRowCost(row)`。
6. 分量 RPC 失败 → refresh 失败（不写错误金额）；证据读取失败 → 记录 `trae_evidence_failed`，按无证据保守估价（不归零）。
7. 缺失分量的 TRAE 行（如历史 rollup 无小时源）回退基础价并计数，不静默当 0。

## 3. F01–F15 结果（真实 SQL + 本机实际 fold）

| 编号 | 结果 |
|---|---|
| F01 50% 反例 | 分量精确值 < 合并后错误值；分类正确 |
| F02 混合观测 | 分量成本 = 逐行参考（同 tier） |
| F03 字段缺失 | NULL 视为未测量，fold 生效 |
| F04 模型证据优先 | 同模型高/低命中率产生不同折扣，未用总体均值 |
| F05 版型隔离 | trae / trae-cn 池互不借用 |
| F06 用户隔离 | 分用户分量独立 |
| F07 无证据 | 保留基础价 |
| F08 无缓存价 | 不构造折扣 |
| F09 已测量 | 不再 fold |
| F10 零 Token 账单 | API 成本 0；credits/cost_cny 保留 |
| F11 峰谷 | pricing_tier 保留并分组成不同档 |
| F12 其他来源 | 不进入 TRAE 分量 RPC |
| F13 账号/设备 | 可归属设备成本之和 = 账号成本（本测试） |
| F14/F15 区间 | 不重叠子区间成本之和 = 全区间 |

测试：`test/w5-pricing-components.test.js` **15/15 pass**（含 W5-E 接线断言）。

## 4. 未验证/限制

- **refresh 端到端未在夹具中执行**：self-host fixture 只挂 private functions，refresh 是 cron/secret 入口，直接 HTTP 返回 404；因此“真实 refresh 写快照”标记 **UNVERIFIED**。SQL 分量、实际 fold、Edge 源码接线与编译均已验证。
- 账号概要/模型明细/详情仍使用范围聚合后 fold；F01 对它们是已证实风险，未在 W5 改造。
- 历史 rollup 无分量；total 的历史 TRAE 若存在会走基础价回退。
