# TT-PRECISION-V1 交付报告（P05）

- 分支：`feat/tt-precision-v1`
- 基线：`origin/main@673555c50de35cf8c533910b1410292f6e72cec3`（package 1.61.0）
- 交付形态：Draft PR（不合并、不部署、不发布）
- 关联：PR #52（TT-UPSTREAM-V1，冻结）与 PR #53（TT-OAI-V3，进行中）集成优先级高于本专项

## 1. 已完成工作包

| 工作包 | 结论 | 产物 |
| --- | --- | --- |
| P01 冻结精度契约 | 完成。7 值枚举、`null=unknown`、合并规则、聚合四分项、组件级精度、成本精度独立 | `src/lib/precision-contract.js`、`docs/precision/TT-PRECISION-V1-CONTRACT.md` |
| P02 生产端与传递链 | 完成。queue / writeback / session-analytics / session-archive 全部走契约；不新增适配器打标、不改 Token 数值 | `docs/precision/TT-PRECISION-V1-IMPACT-MATRIX.md` |
| P03 可信展示 | 完成。新增独立端点 `/functions/tokentracker-usage-precision`；hero 一行标识 + 分项展开；会话徽标按枚举；缺失显示为未知而非 0。既有 summary/daily/model 负载零改动 | `dashboard/src/lib/precision-display.js`、`precision-api.ts`、`UsageOverview.jsx`、`SessionsPage.jsx`、`SessionDetailModal.jsx` |
| P04 云端一致性 | 完成"审计 + 客户端降级"。云端聚合无精度字段（已核实），精度端点对 `account=1` 返回 `scope:"cloud"` 且不推测分项 | `docs/precision/TT-PRECISION-V1-CLOUD.md` |
| P05 反例测试与交付 | 完成。15 条契约反例 + 11 条展示用例 + 2 条 hero 用例；定向回归全绿 | 本文件 |

## 2. 明确未做（与启动令一致）

- 未修改 main、未合并/解除 PR #52 的 Draft、未接管 TT-OAI-V3；
- 未接入正式产品、未新增 Doubao adapter（豆包采集继续 HOLD）；
- 未修改生产账本 / 云配置 / 现役安装树，未执行历史回补；
- 未改变任何 Token 数值、费用数值、时间桶、去重与 `conversation_count`；
- 未对 36 个未打标 adapter 批量认定精度；
- 未运行全量测试与发布门禁。

## 3. 反例测试覆盖（P05 要求逐条对应）

| 要求的反例 | 对应用例 |
| --- | --- |
| `null` 被错误认定为精确 | `legacy null is unknown — never exact, never reported`；`normalizePrecision` 前端用例 |
| `reported + estimated` 聚合后丢失分项 | `reported + estimated aggregation keeps both buckets` |
| 缺失输出被显示成 0 | `missing tokens are not zeros`；`input-only rows still describe themselves` |
| 估算总量错误显示为严格下界 | `an estimated total is never a strict lower bound`（`is_complete=false`） |
| 未定价模型显示为免费 | `unpriced usage is unavailable, never a $0 free reading` |
| 部分定价掩盖未定价来源 | 同上（`reported_incomplete`） |
| 云端旧协议导致精度误升级 | `never claims measurement for a cloud aggregate`（前端）+ `precision endpoint reports cloud scope instead of inventing a split`（后端） |
| 重启/重放/跨设备合并导致漂移 | `replay and restart are idempotent`；`queue merge keeps the legacy contract` |
| 旧客户端读不到新增可选字段 | `archiving keeps tokens byte-identical and the optional split optional` |

## 4. 测试结果（定向）

后端 `node --test`（17 个文件，214 项）：213 pass / 0 fail / 1 skipped（skip 为既有环境相关用例）；含 E3-D 冻结基线 58 项全绿——既有 API 负载零改动的直接证据。

前端 `vitest`（10 个文件，131 项）：全部通过（precision-display 11、UsageOverview 36、device 2、kiro 2、DashboardView、SessionsPage、details、summary-cost）。

其它门禁：`scripts/validate-copy-registry.cjs`、`scripts/validate-locale-coverage.cjs`（zh / zh-TW 100%）、`node --check` 全部改动文件、`eslint`（dashboard 改动文件）均通过。

## 5. 独立审查结论

按"证据优先、禁止模板腔"复核：

1. **数值不变**：所有改动均为新增字段/委托调用；`precision-contract.js` 不参与任何 Token 计算路径。`session-archive` 快照用例断言 `tokens.total_tokens` 前后一致；新增端点用例断言 `measured_tokens` 等于四类之和，且 `/usage-summary` 负载无新增键。
2. **不制造精度**：仅 4 个既有打标 adapter 的值继续被读取；`trae` 的 `null` 仍读作 `unknown`（未擅自改写）。
3. **可信展示**：hero 保留原数值口径（含估算），标识与分项同时给出；`is_complete=false` 的情况一律有标识。
4. **云端诚实**：跨设备视图不得声称实测，已由后端标注 + 前端规则双重保证。

## 6. 遗留风险

| 风险 | 等级 | 说明 / 缓解 |
| --- | --- | --- |
| `unknown` 占比高 | 中 | 36 个 adapter 未打标，治理后多数历史行显示"部分数据未知"。这是事实披露；后续可按证据逐个补标（需实测，不在本专项范围） |
| `mixed` 行按 `estimated` 计 | 低 | 保守处理，宁可低估精确性也不抬高 |
| 会话徽标只覆盖 estimated/mixed | 低 | 避免给每条历史会话加徽标（owner：界面保持简洁） |
| 云端分项仍缺失 | 中 | 需协议版本化（P04 §4），未获准入 |
| 与 PR #52/#53 合并顺序 | 中 | 无同区域硬冲突，但需按 #52 → #53 → 本专项顺序重建并重跑定向回归 |

## 7. 合并与发布准入建议

- 建议：**先合并 PR #52、再 PR #53，最后本专项**；合并后重跑本文件 §4 的定向集合。
- 本专项不得单独发布：hero 文案与分项展示属用户可见变更，需总控与站主确认文案（`usage.precision.notice.*`）。
- 未通过项：全量测试与发布门禁（按站主纪律，待全部整改完成后统一执行一次）。