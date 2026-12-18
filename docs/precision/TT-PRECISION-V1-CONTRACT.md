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
---

# P06 契约增补（CHANGES REQUIRED 整改，向后兼容）

审查依据：TT-PRECISION-V1 P06 总控源码审查整改令（审查 Head `4b43deec0`）。本节修订 §3（合并）、§4（聚合）、§5（组件）、§6（成本），不改动任何已冻结的 Token 数值、时间桶与去重口径。

## 9.1 合并语义：区分"空聚合初始值"与"已有未知精度用量"

原 §3 的 `mergeUsagePrecision(current, next)` 只有标签，无法区分两件事：

- 累加器尚未拿到任何用量（初始 `null`）——此时另一侧的 `exact` 应当直接落位；
- 累加器里已经躺着**非零的真实用量**，只是没有精度标签——此时把 `exact` 盖上去等于凭空升级。

因此新增"带用量"的成对接口：

```
hasPrecisionValue(v)                      // null / undefined / "" 视为无值
resolveMergeSide(precision, tokens)       // 无标签且 tokens > 0 -> "unknown"；否则 normalize
mergeResolvedUsagePrecision(a, b)         // 标签级合并（唯一权威规则表）
mergeUsagePrecision(current, next)        // 两参：保留旧语义，供纯标签场景
mergeUsagePrecisionWithTokens(current, next, { currentTokens, nextTokens })
```

二维（当前侧 × 下一侧）解析结果：

| 当前侧 | 下一侧 | 结果 |
| --- | --- | --- |
| 无值 / tokens=0 | `exact` | `exact`（空初始值消失，不制造 unknown） |
| 无值 / tokens=0 | `reported` / `estimated` | 同该值 |
| 无值但 tokens>0 | `exact` | `unknown`（**不得升级**） |
| 无值但 tokens>0 | `estimated` | `mixed`（未知 + 估算并存） |
| `unknown` | `exact` | `mixed`（未知属性不被精确数据抹掉） |
| 同值 | 同值 | 该值 |
| `exact` | `reported` | `mixed` |
| 其它组合 | | 按 §3 规则表 |

接入点（三处真实调用链，均已用探针复现后修复）：

| 调用点 | 修复前 | 修复后 |
| --- | --- | --- |
| `rollout/core/queue.js` `mergeGrokUsagePrecision(cur, next, usage)` | 只传标签 | 第三参带 `total_tokens`，转调 `mergeUsagePrecisionWithTokens` |
| `rollout/adapters/grok-build.js` pendingBucketDeltas 循环 | 先 `addTotals` 后合并（用量已被覆盖） | 先取 `priorTokens` / `deltaTokens`，`addTotals` 后带 tokens 合并 |
| `session-analytics.js` 跨行合并 | 标签合并，`unknown` 可被 `exact` 覆盖 | 累加前取 `curTokensBefore` / `rowTokens`，带 tokens 合并 |

旧队列的初始化、重放、增量合并与幂等由 `queue-stream-rewrite`、`usage-queue-compaction` 与 `replay and restart are idempotent` 覆盖，P06 未改变其语义。

## 9.2 覆盖完整性：数值精度 ≠ 统计完整性

新增独立维度，**不得由数值精度推断**：

```
emptyPrecisionBuckets()
  exact_tokens / reported_tokens / estimated_tokens / unknown_tokens
  incomplete_tokens          // reported_tokens 的子集，不计入 measured_tokens

resolveRowUsagePrecision(row)
  usage_is_incomplete === true 且精度为 exact|reported -> reported_incomplete
  unknown 保持 unknown（不因 flag 被"提升"）

describeRangeCoverage(range)
  无 from+to -> null（不阻拦）
  无任何观测 -> false
  requestedFrom >= observedFrom 才算完整
  窗口尾部晚于最后有数据日 -> 不判不完整（属"尚无用量"）

describeAggregatePrecision(buckets, options)
  追加 incomplete_tokens / contains_incomplete
  coverage_claim: complete | partial | unavailable
  coverage: { precision_complete, incomplete_tokens, incomplete_rows,
              time_range_complete, observed_from, observed_to, dimensions_verified }
  is_strict_lower_bound: false         // 常数：估算合计永远不是严格下界
  is_complete 收紧为 measured>0 且 unknown/estimated/incomplete 均为 0
                 且 incompleteRows===0 且 time_range_complete!==false
```

`dimensions_verified` 恒为 `false` 的事实依据：队列行由 `writeback.js` 写盘时对 `input/cached/cache_creation/output/reasoning` 一律零填充，"输出缺失"与"输出为 0"在行级不可区分。唯一硬信号是 `usage_is_incomplete`，目前仅 `antigravity` 在 `writeback.js` 写入。因此：

1. `reported_incomplete` 不得成为完整统计；
2. 输入准确不构成"会话完整"的理由；
3. `unknown` 只表示**精度来源未知**，不表示 Token 数缺失；
4. 估算/覆盖缺失一律不得描述为严格下界。

## 9.2.1 收口修正（P06-B 收紧）：三轴分列，禁止"有记录即完整"

总控最终收口裁定：**账本存在某日数据只证明该日有记录，不能证明时间窗口内无漏采**；`dimensions_verified:false` 时不得对所有 Token 维度作出完整覆盖声明。故 9.2 中"`requestedFrom >= observedFrom` 才算完整"与"`is_complete` 可因 range 完整而为 true"两处收紧如下（向后兼容：字段只增不减，旧读者忽略新增字段）。

```
describeRangeCoverage(range)  // complete 三值，永不返回 true
  bounded=false                    -> boundary_covered=null, complete=null
  bounded 且无任何观测              -> boundary_covered=false, complete=false
  requestedFrom < observedFrom     -> boundary_covered=false, complete=false
  requestedFrom >= observedFrom    -> boundary_covered=true,  complete=null
                                      （起点在观测跨度内 ≠ 窗口无漏采）

describeAggregatePrecision(buckets, options)
  options = { incompleteRows, range,
              collectionComplete: true|false|null,   // 采集器对整窗无漏采的显式担保
              dimensionsVerified: boolean }          // 逐维度存在性的显式担保
  coverage = {
    // 轴一 精度
    precision_complete, precision_claim: verified|partial|unavailable,
    incomplete_tokens, incomplete_rows,
    // 轴二 采集覆盖
    time_range_complete: true|false|null, time_range_boundary_covered: true|false|null,
    observed_from, observed_to,
    collection_complete: true|false|null,
    collection_claim: complete|partial|unverified,
    // 轴三 组件维度
    dimensions_verified: boolean, dimensions_claim: verified|unverified }

  is_complete = precision_complete && incompleteRows===0
                && collectionComplete===true && dimensionsVerified===true
  coverage_claim = measured===0 ? unavailable : is_complete ? complete : partial
  is_strict_lower_bound = false
```

要点：

1. 默认参数下 `collectionComplete=null`、`dimensionsVerified=false`，因此**任何真实调用链都不会产出 `is_complete:true` / `coverage_claim:"complete"`**；`complete` 仅为显式担保预留（前向兼容），不是当前能力声明。
2. 无法验证的轴一律返回 `null` / `false`，不虚构 `true`；`reported_incomplete` 即使三轴全部被担保也不完整（`incomplete_tokens>0` 使 `precision_complete=false`）。
3. 前端只在可展开区新增三轴短句（`usage.precision.axis.*`），精度轴为 `verified` 时不再重复——一行提示已承载该结论；`collection_complete` 缺省读作"采集覆盖：未校核"，旧负载（无 `coverage`）同样降级为"未校核"。
4. 未经担保的"精度可信 / 采集覆盖完整 / 组件维度完整"三者互不代偿，UI 也不得合并成单一结论。

## 9.3 成本精度：独立轴，禁止从 Token 精度继承

```
COST_PRECISION   = reported | reported_incomplete | estimated | free | unavailable
PRICING_STATUS   = priced | free | unpriced | partially_unpriced
                 | priced_and_free | priced_zero | unknown

deriveCostView({ providerReportedCost, estimatedCost, costIsPartial,
                 freeTokens, pricedTokens, unpricedTokens })
  -> { cost_precision, pricing_status, cost_source, cost_is_partial,
       priced_tokens, unpriced_tokens, free_tokens }
deriveCostPrecision(...)   // 兼容 façade，仅返回 cost_precision
```

`local-api.js` 的 `classifyRowCost(row, { source, model })` 以 `getModelPricingInfo()` 的 `status`（priced / free / unpriced）加 `hasAuthoritativeRowCost()` 判定，**不再以 `cost > 0` 作为"已定价"的证据**：

| 情形 | `pricing_status` | `cost_precision` |
| --- | --- | --- |
| 提供方权威账单且金额>0 | `priced` | `reported` / `reported_incomplete` |
| 目录价计算 | `priced` | `estimated` |
| 本轮金额为 0 但模型已定价 | `priced_zero` | `estimated` |
| 明确免费源（如 `lmstudio`） | `free` | `free` |
| 未定价模型 | `unpriced` | `unavailable`（禁止 $0 / 免费） |
| 已定价与未定价并存 | `partially_unpriced` / `priced_and_free` | `estimated` + 保留 `unpriced_tokens` |
| 无任何费用来源 | `unknown` | `unavailable` |

成本金额仍取原 `computeRowCost` / `foldTraeRowCost`，数值口径未变。

## 9.4 组件级精度：token 组件继承行级，cost 永不继承

```
TOKEN_PRECISION_COMPONENTS = input | output | cache_read | cache_write | reasoning

normalizeComponentPrecision(map, fallback)
  token 组件缺省 -> 继承行级 fallback
  cost 缺省      -> unavailable（即使行级为 reported/exact 也不继承）
```

聚合侧 `computeUsagePrecisionReport()` 对每个组件独立累加真实 Token 字段（`input_tokens` / `output_tokens` / `cached_input_tokens` / `cache_creation_input_tokens` / `reasoning_output_tokens`），产出：

```
components.<key> = { tokens, tagged_rows, ...describeAggregatePrecision }
```

`tagged_rows` 记录该组件**真正被打标**的行数。当前仅有 claude 等少数路径写入组件标签，因此多数环境该值为 0——这是能力边界的事实披露，不得在文档或界面宣称"组件级闭环已完成"。P06 明确区分：

- **已完成**：结构、传播、聚合、展示与旧数据兼容；
- **未完成**：为 36 个未打标 adapter 与 `writeback.js` 零填充字段补真实组件标签（需实测样本，另行准入）。

## 9.5 兼容性补充

| 场景 | 行为 |
| --- | --- |
| 旧队列行无 `usage_precision` | 读作 `unknown`，写入侧不被升级为 `exact` |
| 旧档案无 `usage_precision_by_component` | 组件视图按行级继承（cost 为 `unavailable`） |
| 旧桶缺 `incomplete_tokens` | 视为 0；`reported` 桶不被误判为完整 |
| 旧客户端忽略新增字段 | 展示退回行级标签，不报错 |
| 云端旧协议 | 精度端点对 `account=1` 仍返回 `scope:"cloud"` / `cloud_verified:false`，**不推测分项**（P04 结论未变） |
