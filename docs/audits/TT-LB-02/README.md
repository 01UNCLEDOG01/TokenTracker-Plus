# TT-LB-02｜排行榜统计准确性专项整改

## 身份与边界

- 执行端：WorkBuddy（时宪）
- 独立验收：Business ChatGPT
- 仓库：`01UNCLEDOG01/TokenTracker-Plus`
- 基线：`0276716399ce68dc180a4baeaa0311194923dc00`（`origin/main`，含 step 38）
- 研发工作树：`D:/TokenTrackerPlus/worktrees/tt-lb-02`
- 研发分支：`fix/leaderboard-accounting-parity`
- 当前版本：`1.58.1`

**纪律**：未经站主或 Business 最终批准，不部署生产、不推送 `main`、不发布客户端、不改正式版本号。生产 DB 在研发阶段只做必要只读调查。

## 不可变更的产品裁定

1. 排行榜继续展示模型使用的预估价值，不改成实际支付金额排行榜。
2. TRAE CN 历史 Token 必须保留。
3. TRAE CN 实际人民币账单与积分独立统计，不混入 API 等效价值。
4. 同一指标在本机、账号、排行榜、排行榜详情中使用一致统计语义。
5. 既有缓存估价、跨设备去重、跨来源去重、隐私规则必须保留。
6. 不得靠人为归零、固定折扣、调低单价使数字接近。
7. 未知 Token 不得当零用量，未知成本不得当零成本。
8. 不得针对某个账号写特殊逻辑。
9. 不得修改已安装迁移及其校验和。

## 阶段索引

| 阶段 | 内容 | 状态 | 记录 |
|---|---|---|---|
| W0 | 隔离研发与基线建立 | 完成 | [01-W0-baseline.md](./01-W0-baseline.md) |
| W1 | 阅读历史设计与既有规则 | 完成 | [02-W1-history.md](./02-W1-history.md) |
| W2 | 六条统计链路地图 | 完成 | [03-W2-chain-map.md](./03-W2-chain-map.md) |
| W3 | 只读生产对账与根因 | 完成 | [06](./06-W3-reconciliation.md) [07](./07-W3-token-analysis.md) [08](./08-W3-pricing-analysis.md) [09](./09-W3-rollup-analysis.md) [10](./10-M02-cron-remediation-plan.md) [11](./11-W4-W6-proposed-design.md) |
| W4 | RED 测试与 Token 聚合修复 | 完成（候选） | [12](./12-W4-statistical-contract.md) [13](./13-W4-implementation-and-tests.md) [14](./14-W5-design.md) |
| W4-R | 独立审查整改（R01–R05） | 完成（候选） | [15](./15-W4R-review-remediation.md) |
| W4-R2 | Cursor 解耦 + TRAE 正 Token 覆盖 | 完成（最终候选） | [16](./16-W4R2-cursor-decouple-and-trae-coverage.md) |
| W5 | 金额缓存折算修复 | 待开始 | — |
| W6 | 历史 rollup 与缓存一致性 | 待开始 | — |
| W7 | 完整测试与门禁 | 待开始 | — |
| W8 | 验收标准核对 | 待开始 | — |
| W9 | 冻结候选与 Draft PR | 待开始 | — |

## 附属记录

- [04-confirmed-defects.md](./04-confirmed-defects.md)：已确认缺陷 D1–D11。
- [05-M01-migration-governance.md](./05-M01-migration-governance.md)：step 36/37/38 未登记与生产 cron 失败调查。

## 当前状态

**W4 FINAL CANDIDATE READY FOR BUSINESS REVIEW**。

Cursor 统计与展示归属已解耦：账号统计读全设备副本并沿用全行 MAX，固定 owner 仅决定设备展示。TRAE CN 零 Token 账单不再覆盖正 Token 旧 TRAE，四处判断与真实 ingest 端到端验证通过。定向 60/60、相关回归 99/99、安装器幂等 22/22、validate:fast 11/11。历史 3 条候选是否曾丢失仍 UNKNOWN；金额临时归零保留，W5 未开始。未部署生产、未推 main、未改版本。
