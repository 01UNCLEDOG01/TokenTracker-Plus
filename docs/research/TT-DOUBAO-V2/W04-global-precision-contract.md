# V2-W04｜全局用量精度契约研究（源码级）

> 范围：`origin/main` `673555c50de35cf8c533910b1410292f6e72cec3`（package 1.61.0，40 个 adapter）。
> 本工作包**只做源码研究、契约设计与影响评估**，未修改任何产品文件、首页或全局账本。

## 1. 现状：精度是“存在的”，但不是“可用的”

| 层 | 现状 |
|---|---|
| 枚举 | 后端实际出现 `exact / reported / estimated / reported_incomplete / mixed / unavailable / null` 七种；`null` 兼具“legacy reported”与“未知”两义 |
| 生产端 | 40 个 adapter 中只有 4 个会写 `usage_precision`（antigravity、grok-build、qoder、trae），另有 7 个非 adapter 模块写入。**36/40 无精度标记** |
| 传递 | `writeback.js` 原样透传，`queue.js` 只做“相同保留 / 不同→mixed” |
| 聚合 | `local-api.js` 的首页与模型拆分**完全不读** `usage_precision`，只读 `cost_is_partial` |
| 前端类型 | `sessions-api.ts` 的联合类型只有 `reported / reported_incomplete / mixed / unavailable / null`，**缺 `exact` 与 `estimated`** |
| 前端展示 | `usage_precision` 实际上只在 Grok 运行时行出现；会话页的“估算”徽标只对 qoder 信用估算生效；其余靠 copy.csv 里按来源硬编码的说明文字 |
| 云端 | `src/lib/cloud-*.js`、`upload-throttle.js` 等均未引用 `usage_precision`，**跨设备聚合无法携带精度** |
| 费用 | `cost_is_partial` 只在“存在未定价用量”时置位；估算用量不会让它置位；首页在有部分金额时**显示普通金额**（≥ 只出现在 CostAnalysisModal） |

结论：**精度字段目前是一条断链**——生产端稀疏、传输端丢信息、聚合端不消费、展示端靠硬编码文案。

## 2. 语义冲突（必须先解决，否则治理无效）

1. `null` 双义：trae 把 `reported` 写成 `null`，qoder 普通行也是 `null`；而 36 个未标记 adapter 同样落 `null`。下游无法区分“上报但没打标”和“根本不知道”。
2. `mixed` 无语义：只表示“两种精度混过”，不知道是输入精确+输出估算，还是部分会话缺失；`mixed` 既不能当上界也不能当下界。
3. `exact` 与 `reported` 边界模糊：Antigravity 的 `exact` 是本地完整解析（可核验测量），豆包的 `context_window_usage` 是客户端自报。两者可靠度不同，但当前同名或同表。
4. `usage_is_incomplete` 与 `usage_precision` 双轨：一个布尔 + 一个枚举，组合出未定义状态（如 `exact` + `usage_is_incomplete=true`）。

## 3. 三个具体危害

1. **虚假精度**：首页把 `estimated` 行（Trae/Qoder CN/Kiro 等）与 `reported` 行一起加总，且不带任何徽标；用户会把它当成精确账单。
2. **下界被误当等式**：“有估算值的合计”在数学上是下界/近似，但 `summary-cost.js` 只有在“全部未定价且为 0”时才提示；`≥` 只在弹窗里。跨来源覆盖范围不同（有的 sources 只有部分历史）时直接相加，连下界都不成立。
3. **未定价被吞**：部分金额为正时显示普通金额，用户看不到“还有一部分没算钱”。

## 4. 统一治理方案（建议，本期不实施）

### 4.1 枚举收敛（保留兼容，不新增顶层枚举）

| 语义 | 取值 | 判定 |
|---|---|---|
| 本地可核验精确测量 | `exact` | 完整解析 + 覆盖齐全 + 可复核（如 Antigravity 全覆盖） |
| 工具/客户端上报的精确字段 | `reported` | 字段明确、单位明确、非账单（如豆包 `context_window_usage`） |
| 估算 | `estimated` | 由字符/比例/规则推算 |
| 部分可靠 | `reported_incomplete` | 有可靠数据但覆盖/维度不全 |
| 混合维度 | `mixed` **+ 组件明细** | 不同维度精度不同 |
| 不可获取 | `unavailable` | 无数据；**禁止用 0 表达** |
| 未知（legacy） | `null` → 迁移为 `unknown` 语义 | 明确“不知道”，不得按 `exact` 处理 |

新增可选字段（向后兼容、缺省不影响旧消费者）：

```json
{
  "usage_precision": "mixed",
  "usage_precision_by_component": {
    "input": "reported",
    "output": "estimated",
    "cache_read": "unavailable",
    "cache_write": "unavailable",
    "reasoning": "unavailable",
    "cost": "unavailable"
  }
}
```

组件枚举与顶层同词表；顶层由组件推导（全同→该值；不同→`mixed`；有缺失但有可靠值→`reported_incomplete`；全缺失→`unavailable`）。

### 4.2 聚合规则（首页/日/模型/来源）

1. 聚合结果必须**同时**产出：`known_exact_tokens` / `known_reported_tokens` / `estimated_tokens` / `missing_dimensions`，以及总 `total_tokens`。
2. 只要聚合范围内出现 `estimated` 或 `mixed`：
   - 总量**不得**标为精确，必须带“含估算”标识，并可显示 `≈`；
   - “精确小计”只汇总 `exact` + `reported`，且单独呈现。
3. 只要出现缺失维度或覆盖范围不一致：
   - 不得宣称“严格下界”；应表述为“已知部分合计”，并列出缺失维度。
4. 不同覆盖范围的数据不得直接相加：按 source 给出覆盖时间窗与是否连续，聚合层需带 `coverage_complete` 标志。
5. `mixed` 若缺组件明细，按“含估算 + 不可作下界”处理；**默认降级，不得升级为精确**。

### 4.3 费用与未定价

- 未定价模型：`pricing.status="unpriced"`、`cost_is_partial=true`，显示“未定价/未知”，金额不得写 `$0`、不得套用同组其他模型单价。
- 费用精度单独表达（`cost` 组件）：`provider_reported` / `model_pricing` / `estimated` / `unavailable`，与 token 精度解耦（token 已知 ≠ 费用已知）。
- 有估算参与的费用必须标“估算费用”，不得与供应商实际账单合并成“已计费”。

### 4.4 首页与详情展示

| 位置 | 规则 |
|---|---|
| Hero 总量 | 含估算 → `≈` + 徽标；有缺失 → `≥`/“已知部分”；全未定价且 0 → 保留现有 `unpriced_label` |
| 精确/估算分项 | 固定展示两个数字 + 缺失维度列表，不做折叠 |
| 模型卡 | 每模型独立精度徽标；`mixed` 显示“输入上报/输出估算”之类组件文案 |
| 会话列表 | 徽标由 `usage_precision_by_component` 推导，不再只认 qoder 信用估算 |
| 未定价 | 金额旁“费用不完整”提示常驻，而不是只在弹窗 |

### 4.5 历史数据与迁移

1. 旧行 `usage_precision=null`：迁移期语义定为 `unknown`，**聚合按“含未知”处理**，不得计入精确小计；不追溯伪造精度。
2. 旧行 `exact`/`reported`：保留原值，不回填组件明细；聚合时缺组件按顶层值继承。
3. 迁移只做读取侧解释（不改写历史行），避免大范围重写账本；如需物化，走独立迁移任务并在报告中留证据。
4. `usage_is_incomplete` 与 `usage_precision` 的冲突状态必须定义优先级（建议：`unavailable` > `reported_incomplete` > 枚举值），并在测试中固定。

### 4.6 云端与多设备

- 云端 payload 需携带 `usage_precision` 与（可选）组件明细，或至少携带 `estimated_tokens` / `known_tokens` 两个聚合量。
- 跨设备合并规则：同一 `(source, model, bucket)` 精度不同 → `mixed`；不同设备覆盖不同时，不得把“本机没有”当“全账号没有”。
- 若云端暂不扩展：前端必须把“云端聚合”标记为 `unknown` 精度，不能显示为精确总量。

## 5. 影响评估

| 影响面 | 说明 |
|---|---|
| 数据契约 | queue row 增加可选字段；`session-archive.js` 白名单需扩展；无破坏性变更 |
| 聚合 API | `local-api.js` 首页/模型/日聚合需新增分项与覆盖标志（改动面最大） |
| 前端 | `sessions-api.ts` 类型补齐；Hero/模型卡/会话徽标/费用提示需统一 |
| 云端 | payload 与合并逻辑扩展，需要版本兼容策略 |
| 测试 | 需覆盖：枚举一致性、`null` 迁移、mixed 降级、缺失当 `—`、未定价不写 `$0`、云端跨设备合并、组件明细继承 |
| 风险 | 首页口径变化会影响既有截图/对比基线；需 owner 明确“总量是否含估算”的最终口径 |

## 6. W04 结论

1. 精度问题**不是豆包独有**，而是全局断链：36/40 adapter 无标记、前端类型漂移、聚合不消费、云端不携带。
2. 治理不能只加字段，必须同时定义：枚举语义（尤其 `null` 与 `mixed`）、组件级精度、聚合分项、首页标识、未定价展示、迁移与云端一致性。
3. 在 owner 裁定“首页总量是否包含估算”之前，任何实现都会重演当前“虚假精度”问题；建议先定契约再动代码。
4. 本期仅提出方案与影响评估，未修改任何产品文件。