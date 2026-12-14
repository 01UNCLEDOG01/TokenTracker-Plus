# TT-LB-02｜排行榜统计准确性专项整改

> **接手会话请先读 [START-HERE.md](./START-HERE.md)**。其中含当前 SHA、W0–W5 成果、V01–V10 待办、force 字段错误、原子性阻塞、测试方式与禁止操作。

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
| W5 | 金额缓存折算修复 | 完成（候选，含未解决项） | [17](./17-W5-pricing-contract.md) [18](./18-W5-components-and-refresh.md) [19](./19-W5-reconciliation-and-rollup.md) [20](./20-W6-handoff.md) |
| W5-R1 | 分量非线性/覆盖/分片/真实 refresh 整改 | 完成（候选） | [21](./21-W5R1-review-remediation.md) |
| W5-R1-CLOSE | 设备门禁/夹具/异常路径收口 | 完成（最终候选，含 UNVERIFIED） | [22](./22-W5R1-CLOSE.md) |
| 交接 | START-HERE + Business 指令原文 | 完成 | [START-HERE](./START-HERE.md) [23](./23-Business-W5R1-CLOSE-instruction.md) |
| W5-R1-VERIFY | V01–V10、并发/原子反例、定向回归 | Business 已验收结项 | [24 正式合同](./24-Business-W5R1-VERIFY-instruction.md) [25 证据](./25-W5R1-VERIFY-evidence.md) |
| W5-R2 | 账号/详情/自托管统一计价 | 完成候选，待 Business 审查 | [26 入口调查](./26-W5R2-R2A-entry-audit.md) [27 验收证据](./27-W5R2-acceptance.md) |
| W5-R2-R | R01–R07 定向整改 | 完成最终候选，待 Business 审查 | [28 整改证据](./28-W5R2R-remediation.md) |
| W6 | 历史 rollup、迁移及 cron 治理 | 完成候选，待 Business 审查 | [29 调查设计](./29-W6-audit-and-design.md) [30 证据](./30-W6-remediation-evidence.md) |
| W6-R | 历史分量集成收口与护栏修复 | Business 已审（`a79a1b37`） | [31 交接](./31-W6R-handoff.md) [32 W6-R 验收证据](./32-W6R-remediation-evidence.md) |
| W6-CLOSE | 冷热历史兼容与最终收口 | Business 已审结项（`d45b2d9d`） | [33 W6-CLOSE 验收证据](./33-W6-close-evidence.md) |
| W7 | 集成可靠性治理与全门禁 | Business 已审（`f6098646`） | [34 W7 验收证据](./34-W7-reliability-evidence.md) |
| W7-CLOSE | 最终并发事务收口与全门禁 | Business 已审（`cbd4d3c7` / `812bda4e`） | [35 W7-CLOSE 验收证据](./35-W7-close-evidence.md) |
| W8 | PG17 并发、触发器精度、自托管对账、只读/M01 治理 | Business 已验收（`75be4a87c` / `44474595e`） | [36 W8 最终验证](./36-W8-final-verification.md) |
| W9-PRE | `--pg-url` 真实工具、PG17 遗留升级/规模演练、十步维护/回滚清单、`P05` 脱敏 | 代码/脚本就绪（`fbd017f52`）；**P01/P04 生产只读重放 BLOCKED** | [37 W9-PRE 上线前准备](./37-W9-pre-cutover-readiness.md) |
| W9 | 切流维护窗口执行、生产只读采点与结项 | 待 Business/站主最终授权 | — |

## 附属记录

- [04-confirmed-defects.md](./04-confirmed-defects.md)：已确认缺陷 D1–D11。
- [05-M01-migration-governance.md](./05-M01-migration-governance.md)：step 36/37/38 未登记与生产 cron 失败调查。

## 当前状态

**W9-PRE CODE & SCRIPTS READY (`fbd017f52`) / P01 & P04 LIVE-PROD READ-ONLY REPLAY BLOCKED UNTIL READ-ONLY TOKEN OR CUTOVER WINDOW**。W9-PRE 代码冻结于 `fbd017f5206982c19af2b4e093d12c31bae8123c`（基于 Business 已验收的 W8 冻结 `75be4a87c` / `44474595e`：`reconcile-ledger.cjs` 与 `rebuild-pricing-history.cjs` 支持真实 `--pg-url`、`KNOWN_PRE_W4_DRIFT_ALLOWLIST` 收紧、`verify-pg-upgrade-and-scale.cjs` 在 GitHub Actions `PostgreSQL 17.12` Run `49361016056` 四步全绿通过、`P03` 维护/无损回滚与 hosted `auth.users` 合同及 `P05` 全量脱敏完成），详见 [37-W9-pre-cutover-readiness.md](./37-W9-pre-cutover-readiness.md)。本地定向回归 `35/35` 与 `validate-fast` `11/11` 于终版 `fbd017f52` 通过（W8 既有 `5308` 全量于 `9c5630194` `5266 pass / 0 fail / 42 skipped`）；因缺少生产只读凭据，`P01` 生产双设备导入重放与 `P04` 生产 `STABLE EXPLAIN` 仍标记 **`BLOCKED`**，待站主/Business 授权。未推 `main`、未部署生产、未改版本、未打包。

前序阶段：W7（代码 `f60986463f80ef4745f15c399bc860910f372f8b`，文档 `aec946abaec233123259b7b69fbd1feb34586338`）及 W6-CLOSE（代码 `d45b2d9d8803abbb07955614b672a7812a2a52da`，文档 `cd6b8199cb5f79d4f6945a4d4a18af775688a1f6`）已由 Business 审查通过。

设备覆盖校验前移到快照写入前，账号分量反向覆盖检查；夹具支持 1000 行分页与 DELETE；真实 refresh E2E 验证账号/设备金额与重复刷新。定向 79/79、回归 62/62、安装器 22/22、validate 11/11。C01 失败注入、C02 51 用户/多页、C03 历史部分覆盖/失败路径/month/total/并发修订仍未验证；原子发布未实现。

W5-R1 增加逐行 `eligible_fold_input_tokens`，Edge 不再对聚合分量重跑 50%/Math.min；分量带完整 Token 覆盖校验，不完整即拒绝发布；total 分量按 UUID 分片；证据读取稳定排序、失败即保留旧快照；夹具已挂载真实 refresh 并验证账号/设备金额与逐行 fold 一致。定向 78/78、回归 112 通过 + 1 既有 SKIP、安装器 22/22、validate 11/11。部分覆盖 E2E、>50 用户分页、账号页 W5-R2、自托管/rollup 仍未完成。

W5 用 `leaderboard_trae_pricing_components` 在规范行先分 measured/unmeasured，再聚合可加分量；Edge refresh 批量读证据、逐分量 fold，已删除两处 TRAE CN 归零。F01–F15 15/15；W5+W4 定向 75/75；相关回归 112 通过 + 1 既有 SKIP；安装器 22/22；validate 11/11。

**未解决**：账号概要/模型明细/详情的 dim 级聚合 fold 仍有 F01 非线性误差；refresh 端到端受夹具限制 UNVERIFIED；自托管写入器仍用 account-summary 且设备独立排名；历史 rollup 无分量列（W6）；CNY 汇率来源未锁定。未部署生产、未推 main、未改版本。
