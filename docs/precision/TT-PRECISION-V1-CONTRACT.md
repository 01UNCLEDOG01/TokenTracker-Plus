# TT-PRECISION-V1 P01 — 冻结精度契约（TokenTracker-Plus）

- 签发依据：TT-PLUS-05《TT-PRECISION-V1｜全局 Token 用量精度治理启动令》
- 基线：`origin/main` @ `673555c50de35cf8c533910b1410292f6e72cec3`（package 1.61.0）
- 实现单点：`src/lib/precision-contract.js`（后端唯一权威），`dashboard/src/lib/precision-display.js`（读侧展示规则）
- 继承来源：`research/tt-doubao-v2` @ `2230bead6` 的 W04 契约草案（已 ACCEPTED），按其口径重新在当前 main 上核验后冻结

本契约先定"怎么表达精度"，不改变任何 Token 数值、计费规则、时间桶与去重口径。

## 1. 枚举（唯一权威）

| 值 | 含义 | 允许出现的位置 |
| --- | --- | --- |
| `exact` | 有明确、可核验的精确 Token 用量（如客户端自身账本/归档） | 行级、聚合 |
| `reported` | 客户端/提供方上报的计数，非独立核验 | 行级、聚合 |
| `estimated` | 由合理方法估算（信用换算、文本长度、上下文占用等） | 行级、聚合 |
| `reported_incomplete` | 上报值已知不完整（部分窗口/部分组件缺失） | 行级、聚合 |
| `mixed` | 同一桶内并存多种来源，已无法还原比例 | 行级、聚合 |
| `unavailable` | 该维度无可用测量（**不得显示为 0**） | 行级、聚合 |
| `unknown` | 未打标 / 历史遗留（`null`）/ 非法值的读侧映射 | 行级、聚合、云端降级 |

`null`（历史行）**一律读作 `unknown`**：既不自动升为 `exact`，也不视为 `reported`。
现有 40 个 adapter 中仅 4 个打标（antigravity / grok-build / qoder 信用路径 / trae），其余 36 个在契约下就是 `unknown`——这是事实描述，不是缺陷。

## 2. 归一化

```
normalizeUsagePrecision(v):
  v 非字符串            -> unknown
  trim + lower 后不在枚举 -> unknown
  否则                  -> 该值
```

## 3. 合并规则（行/桶级）

`mergeUsagePrecision(current, next)`：

| 情形 | 结果 | 理由 |
| --- | --- | --- |
| 两侧皆空（`null`/`undefined`/`""`） | `null` | 历史行原样保留，不制造精度 |
| 一侧为空 | 另一侧归一化值 | 显式标签可跨越未打标的兄弟行；**不从空值推断** |
| 相同 | 该值 | 幂等（重放/重启不漂移） |
| 含 `unavailable` | 另一侧 | 无测量的行不稀释有测量的行 |
| `unknown` + `estimated` | `mixed` | 部分估算、部分未知 |
| `unknown` + `exact`/`reported` | `unknown` | 不得对整桶声称精确 |
| 其余不同组合 | `mixed` | 来源混杂 |

## 4. 聚合分项（读侧核心）

每个聚合体（总计 / 日 / 小时 / 来源 / 模型）输出四类 Token 分项，而不是单一标签：

```
exact_tokens / reported_tokens / estimated_tokens / unknown_tokens
measured_tokens = 四者之和
precision       = derive(buckets)
contains_estimated / contains_unknown
is_complete     = measured > 0 且 estimated == 0 且 unknown == 0
is_partial      = measured > 0 且 (estimated > 0 或 unknown > 0)
```

`derive` 规则：`estimated>0 且有精确类` → `mixed`；仅 `estimated` → `estimated`；`unknown>0 且有精确类` → `mixed`；仅 `unknown` → `unknown`；`exact+reported` 并存 → `mixed`；`exact` 独有 → `exact`；`reported` 独有 → `reported`；全空 → `unavailable`。

**硬约束**
1. 有估算的合计不是严格下界，也不是完整总量（`is_complete=false`）。
2. 缺失不是零：无 Token 的桶是 `unavailable`，不是 `reported 0`。
3. `mixed` 行按 `estimated` 计（比例不可还原），因此绝不会抬高"精确"部分。
4. 只统计输入、输出缺失时不得补 0，也不得据此声称 `reported` 完整。

## 5. 组件级精度（可选）

`usage_precision_by_component: { input, output, cache_read, cache_write, reasoning, cost }`
- 缺省 = 继承行级 `usage_precision`（`normalizeComponentPrecision`）。
- 合并按组件独立执行（`mergeComponentPrecision`），避免一个笼统 `mixed` 丢掉"输入精确、输出估算"这类关键信息。
- 该字段**可选**：旧档案、旧客户端、旧队列行不含它，读取侧不得因此报错（已由 `test/precision-contract.test.js` 覆盖）。

## 6. 成本精度独立

`deriveCostPrecision({costSource, costIsPartial, unpricedTokens, pricedTokens, totalUsd})`：
- 提供方累计账单 → `reported`（部分 → `reported_incomplete`）
- 仅有未定价 Token 且金额为 0 → `unavailable`（**禁止显示 $0/免费**）
- 部分定价 + 部分未定价 → `reported_incomplete`（部分金额不得掩盖未定价来源）
- 目录价计算 → `estimated`

成本精度不参与 Token 精度判定，反之亦然。

## 7. 向后兼容

- 不新增必填字段；`precision`、`usage_precision_by_component` 均为附加字段。
- 历史账本不批量改写；`null` 保持 `null` 存储，读侧映射 `unknown`。
- 旧客户端忽略新增字段仍可正常渲染（字段为纯附加）。
- 现存 `usage_is_incomplete` 保留原语义（"该行覆盖不完整"），与 `usage_precision` 冲突时：`unavailable` > `reported_incomplete` > 其他枚举；`usage_is_incomplete=true` 且精度为 `exact` 时，展示层按"部分数据"处理。

## 8. 未决（需总控/站主拍板）

1. `trae.js` 将 `reported` 写为 `null`（`trae.js:592` 区）是否改为显式 `reported`：本专项**未改**，按契约读作 `unknown`。属"精度表达"层面的可选修正，需实测证据后再定。
2. 首页"含估算"具体形态（是否显示 `≈`）已实现为文字标识 + 分项展开，未使用 `≈`，避免与既有费用口径冲突。