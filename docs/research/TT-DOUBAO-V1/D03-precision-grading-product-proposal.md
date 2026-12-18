# D03｜精度分级与产品方案研究

本文件只提出产品与数据契约方案，**不修改现有首页、账本、队列 schema 或统计代码**；后续由正式研发工作包落地。

## 1. 现有 TokenTracker-Plus 精度与费用契约（源码事实）

为避免另起一套重复体系，先列出当前主线的既有字段与语义：

- Queue/hourly bucket：`src/lib/rollout/core/writeback.js` 将 bucket 的 `usage_precision` 原样写入 queue row；当前适配器实际使用值：`exact`（本地精确计算/完整覆盖，如 Antigravity 全覆盖、token-monitor 精确归档）、`reported`（工具/提供方上报，如 AStudio/JoyCode/Raccoon）、`estimated`（推断/估算，如 Grok/Trae/Qoder CN）。
- 合并规则：`src/lib/rollout/core/queue.js::mergeGrokUsagePrecision(current,next)` 相同值保留，不同值合并为 `mixed`；`session-analytics.js` 也使用 `reported_incomplete`（部分上报/不完整）、`unavailable`（无有效用量），合并不同精度为 `mixed`。
- 费用契约：pricing 状态为 `priced | unpriced | free`；queue/session 用 `cost_is_partial` 标识费用不完整；dashboard `CostAnalysisModal`/`SessionDetailModal` 已有 "unpriced / partial" 文案。当前 homepage `summary-cost` 规则是“只有全部未定价且金额为 0 才显示未定价标签，存在未定价用量但已有部分正金额时显示普通金额”——这意味着**未定价部分在首页可能被隐藏**，D03 建议在 Doubao 接入时明确补强展示，而不是依赖 `$0`。
- 已知契约缺口：`dashboard/src/lib/sessions-api.ts` 的 `usage_precision` 类型仅列 `reported | reported_incomplete | mixed | unavailable | null`，但后端 `session-analytics.js` 实际写 `exact` / `estimated`；且 `local-api.js` 的首页聚合与 `/usage-model-breakdown` 目前不读取 `usage_precision`，也不做精确/估算拆分。**上游 PR 只把 `usage_precision` 写进 queue row，本身不足以让首页正确展示精度。**

## 2. 研究态四分类与既有契约的映射

研究令中的 `EXACT / ESTIMATED / PARTIAL / UNAVAILABLE` 作为概念分级保留在研究与文档层；写入产品数据时**复用现有 `usage_precision` 枚举**，不新增重复顶层枚举。映射与展示语义如下：

| 研究态 | 产品契约值（复用既有） | 判定条件 | 展示语义 |
|---|---|---|---|
| EXACT（可核验精确） | `exact` 或 `reported` | 有明确、可核验的精确数值。来源为本机完整精确测量/完整覆盖时用 `exact`；为客户端/工具自报的精确字段（如豆包 `context_window_usage`）时用 `reported`，不冒充服务端账单 | 显示精确数值与来源；`reported` 必须注明“客户端/工具报告”，不写“计费账单” |
| ESTIMATED（估算） | `estimated` | 由字符/规则/上下文重建设算得到、无精确真值 | 数值带 `≈`/“估算”徽标，不参与“精确合计”，不作为费用真值 |
| PARTIAL（部分可靠） | `reported_incomplete` + 组件明细 | 只有部分维度/部分调用/部分时间覆盖有可靠数据，其他维度缺失或覆盖不全 | 显示可用维度；缺失维度 `—`；合计标“不完整/≥”，不把缺失当 0 |
| UNAVAILABLE（不可获取） | `unavailable`（或没有数据行） | 无有效用量或数据源不可读/未启用/结构不兼容 | 显示 `—` / “暂无可用数据”；**绝不显示 0 tokens 或 $0** |
| 混合维度 | `mixed` + 组件明细 | 同一行/会话同时包含不同精度维度（如豆包 reported 输入 + estimated 输出） | 显示“混合精度”，分列精确/估算/缺失；不整体标 exact |

补充规则：

- `exact` 在本项目既有语义里表示本地测量/完整覆盖精确值；豆包 `context_window_usage` 属于客户端自报，**建议用 `reported`，不要用 `exact`**，除非未来拿到可核验的官方账单/接口对账。
- `unavailable` 不能写成 `0` 的有效用量行；缺失字段在 API 中用 `null`/缺省或组件精度 `unavailable` 表达，保持“缺失 ≠ 零”。
- 旧数据没有 `usage_precision` 时沿用现状（`null`/隐含 `reported` 兼容规则），不追溯伪造精度。

## 3. 组件级精度与缺失值表达（建议的最小契约扩展）

现有 `usage_precision` 是 bucket/session 单一字符串，无法表达“输入精确/客户端上报、输出估算”。建议在现有契约上做**可选、向后兼容**扩展（**本阶段仅设计，不实现**）：

```json
{
  "usage_precision": "mixed",
  "usage_precision_by_component": {
    "input": "reported",
    "output": "estimated"
  }
}
```

- 字段名与取值复用既有 enum：`exact | reported | estimated | reported_incomplete | mixed | unavailable`。
- `usage_precision_by_component` 可选；缺省时视作各已存在维度继承顶层 `usage_precision`，旧消费者不受影响。
- 建议纳入的组件键：`input`、`output`、`cache_read`、`cache_write`、`reasoning`、`cost`（没有数据的组件标 `unavailable`，不要写 0 作为“已知 0”）。
- 顶层汇总规则：
  - 各存在组件同一已知精度 → 该值；
  - 各存在组件均为已知但精度不同 → `mixed`；
  - 存在组件缺失/覆盖不完整且有可用上报 → `reported_incomplete`（同时保留组件明细）；
  - 全部为估算 → `estimated`；全部为上报/精确 → `reported`/`exact`；全部缺失 → `unavailable`。
- 豆包典型组合：
  - 有精确输入 + 有 transcript 估算输出：`usage_precision="mixed"`，明细 `{input:"reported", output:"estimated"}`；
  - 有精确输入、无输出轨迹：`usage_precision="reported_incomplete"`，明细 `{input:"reported", output:"unavailable"}`；
  - 只有 transcript 估算：`estimated`（输入、输出均带估算）；
  - 无任何有效数据：`unavailable`，不建有效用量行。
- 队列行的数值列可继续保留 `output_tokens=0` 以兼容既有数值 schema，但所有展示/合计必须读取组件精度：`unavailable` 组件显示 `—`，不参与“已知精确值”合计，总 token 标为已知部分的下界；不能仅凭数值 0 推断为零用量。

## 4. 精确输入与估算输出的展示规则

- 数据层：永远把输入/输出分列保留，不把两者拼成一个无标识的 `exact total`。
- 详情/来源卡片：至少显示
  - 输入：`2,642,033（客户端报告）`
  - 输出：`108,148（估算）`
  - 总量：`混合精度 / 已知下界`（若有缺失维度则加 `≥`），不写“精确总量”。
- 单位/格式：估算值加 `≈` 或“估算”徽标；精确/上报值注明来源；不在估算值上显示虚假小数精度（费用尤其禁止）。
- 时间归属：精确输入按消息 `create_time` 的 UTC 半小时桶入账并由前端按本地时区展示；transcript 估算若只有文件 mtime，必须带“时间按文件写入估算”提示或在后续版本用可控事件时间校正，不伪装为精确调用时间。

## 5. 估算数据是否计入首页总量，以及如何标识

**建议：允许计入本地观测总量，但不得静默混入；必须可拆分、可标识。** 理由：当前首页已经把 Grok/Trae/Qoder CN 等 `estimated` 行计入总量，若 Doubao 单独排除会造成不同来源口径不一致；但让估算无声混入精确总数会制造虚假精度。

具体规则：

1. 首页总量保留当前“纳入本地已观测用量”的口径，但当所选时间范围包含任何 `estimated` / `mixed` / `reported_incomplete` 行时：
   - 总量必须带“含估算”或“混合精度”徽标，数值可显示 `≈`（含估算时）；
   - 提供分项：`精确/上报 X`、`估算 Y`、`缺失维度 —`；
   - 精确子合计单独可读，不把估算部分算进“精确小计”。
2. 若用户选择“仅精确”筛选（可作为后续增强），只显示 `exact`/`reported` 行，并明确提示“已隐藏估算 N tokens”；默认不隐藏。
3. Provider/模型卡片中，Doubao 行固定显示输入/输出两套精度徽标；混合行不显示绿色“精确”单一徽标。
4. 缺失数据：provider 无有效行时显示 `— / 暂无可用数据`，不出现 `0 tokens`、`$0.00`；部分缺失时显示 `≥`/“部分数据”。
5. 任何聚合（首页、日/小时、模型拆分、provenance）都必须保留/汇总 `usage_precision_by_component`，不能在聚合时丢失；`mixed` 无明细时按保守口径归入“含估算/混合”，不得升级为精确。

## 6. 未知模型与未知价格展示

- 豆包解析出的 `model_id` 本机样本为 `"38"`，上游未映射真实模型，统一入 bucket `doubao-agent`。建议：
  - 不在无法核验映射时猜测模型名/价格；保留 `doubao-agent`（或 `doubao-unknown`）并记录原始 `model_id` 仅在内部 provenance（若未来纳入），前端显示“豆包（模型未识别）”。
  - 定价解析结果必须落到 `pricing.status="unpriced"`；费用显示“未定价 / 未知”，不能以 `$0` 表示免费，也不能用同组其他模型的单价替代；`cost_is_partial=true`。
  - 若范围里混有已定价模型 + 未定价 Doubao，首页/费用分解需显示“含未定价用量/费用不完整”，不能只显示普通金额而隐藏缺口（对现有 `summary-cost` 行为在后续工作包中按此补强）。
  - 估算 token 若未来有价格，算出的费用只能标为“估算费用（按模型牌价）”，与 provider 实际上报费用分列，不能记为已计费金额。
  - 禁止按 `model_id="38"` 或其他数字 ID 模糊匹配到某个价格条目；价格映射需显式、可审计、可版本化。
- 模型未知但 token 已知：token 照常计数并展示；属于“用量已知、费用未知”，`usage_precision` 与 `cost_precision` 分离（`cost` 组件为 `unavailable`），不因未定价丢掉 token 行。

## 7. 避免重复统计（跨采集源）

- Doubao 精确输入（IndexedDB）与 transcript 估算输入是同一会话的候选源，**同一 conversation 只允许一个输入权威源**：exact/reported 优先时 transcript 仅贡献估算输出；estimate 权威时 exact 输入不重复入账；禁止两条链都计输入。
- 去重键需保证同一真实调用唯一且不同调用可区分；上游 `(sessionId,messageId,usageSignature)` 对“同 message 同数值的两次调用”有碰撞风险，正式实现需评估加入调用序号/轮次/发生时间或 store 事件序号，且用真实多调用样本回归。
- 多 store/多 agent transcript：以 conversation 为归属，汇总同一会话所有 agent transcript 的 turns 后做 authority 判定；跨 product variant（经典豆包 vs 豆包工作）分别保留来源，不因同名会话误合并；跨源重复必须显式记录 provenance，不做“总额相加”。
- 事件去重表/覆盖标记持久化且跨重启幂等；cap 淘汰旧 key 时不得让仍可重读的旧快照重复计费；无法保证时降低 cap 或持久化压缩水位并在 UI 标覆盖不完整。
- 不并入官方账户额度融合路径，不与 QQ/Cloud 账户统计混算，保持来源独立（与既有 TT-OAI-V3 HOLD 边界一致）。

## 8. 后续实现验收清单（供正式工作包）

- [ ] `usage_precision` 规范统一：queue row、session analytics、dashboard `sessions-api.ts` 类型、聚合 API 全部支持同一 enum 并覆盖 `exact/reported/estimated/reported_incomplete/mixed/unavailable`。
- [ ] 可选 `usage_precision_by_component` 持久化、聚合、前端展示闭环；旧行向后兼容。
- [ ] 缺失维度显示 `—`/`≥`，测试断言不会出现把缺失当 0 或 `$0` 的 UI/API 响应。
- [ ] Doubao 输入/输出分别展示；混合总量带徽标和分项；首页包含估算时标识清晰，精确子合计独立。
- [ ] 未定价模型展示为“未定价/未知”，`cost_is_partial=true`；`summary-cost` 对部分未定价有可见提示；不生成虚假费用。
- [ ] 同会话 exact/estimate 互斥、跨店/多代理去重、重复快照重放、cap 淘汰、时间桶边界回归测试全部通过。
- [ ] 不改变现有来源统计口径；若首页口径调整，附带对比截图/快照与测试证据。