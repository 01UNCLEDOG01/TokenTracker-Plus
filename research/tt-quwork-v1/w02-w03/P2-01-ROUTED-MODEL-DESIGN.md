# TT-QUWORK-V1｜P2-01 后续设计：将实际路由模型安全接入模型统计与 Dashboard

状态：**后续设计，未实施产品展示**。本轮不改变现有 Token 总量、账本结构或 Dashboard 模型展示。

## 1. 已核实事实与边界

- QuWork 解析结果保留了三层模型信息：`source.model`（原始客户端模型标识，如 `deepseek-flash`）、解析后的展示/账务维度模型 `model`（当前同为 `deepseek-flash`）、以及 `message.source.replayState.response.responseModel`（实际路由模型，如 `deepseek-v4-1-flash-261214`）。
- `src/lib/rollout/core/dsh-core.js` 仅在 `captureModelRoutes=true`（QuWork adapter）时将 `modelRoutes` 写入 cursor 的 file/session 状态：`{ [displayModel]: { sourceModels: [...], responseModels: [...] } }`。DSH 主路径不写该字段，既有 parity/cursor 形态保持不变。
- 当前 queue 行只含 `model` 维度；`/functions/tokentracker-usage-model-breakdown` 与 Dashboard 模型卡均按 `row.model` 聚合。已冻结证据 `evidence/P2-01-model-route-trace.json` 显示：queue、API `quworkModelKeys`、Dashboard 文本均只出现 `deepseek-flash`，不含 `deepseek-v4-1-flash-261214`。
- 因此 **实际路由模型尚未在产品中展示**；cursor 中的 `modelRoutes` 只证明解析与持久化未丢失，不等于产品维度已接入。
- 现有模型参考价格估算只可按展示模型计算；QuWork 真实积分扣费与人民币成本仍未获得可靠契约数据，任何新展示都不得把估算值标成实际扣费。

## 2. 设计目标与非目标

目标：
1. 在**不改变任何 Token 总量、不新增重复用量**的前提下，为模型统计与 Dashboard 提供可核对的“展示模型 → 实际路由模型”二级视图。
2. 路由归属来自同一次解析事件，不按模型名或 Token 数值猜测。
3. 数据缺失、不完整或无法对账时明确降级为“路由归属不可用”，不伪造、不拆分主账本。
4. 保持旧版本兼容：旧 cursor、旧 queue、旧 API 消费方和 DSH/其他工具行为不变。

非目标：
- 不把 `responseModel` 塞入现有 `row.model` 替换主维度。
- 不按路由模型重算或复制 token/cost 总额。
- 不读取账户凭据、不调用未公开接口、不接入真实积分扣费。
- 不在本轮修改采集/聚合/Dashboard 代码。

## 3. 数据契约建议（下一阶段实施）

### 3.1 独立、可选的路线归属账本

新增 append-only 辅助账本（例如 `model-route-queue.jsonl`），由解析事件在写用量队列的同一事务/同一快照贡献更新中产生。每条记录建议字段：

- `schema`: `tt-model-route-v1`
- `source`: `quwork`
- `route_namespace`: 数据源/设备/数据根命名空间（沿用现有 source 归属键，避免跨设备/账户冲突）
- `session_key`: 现有会话命名空间 key
- `seq`: 事件 seq（或同一会话内已定义的稳定事件序号）
- `event_digest`: 该用量事件稳定内容的 SHA-256，避免同 seq 改写/截断后旧新事件混淆
- `hour_start`: 所属小时桶
- `model`: 展示/账务维度模型（与主账本一致）
- `source_model`: 原始 `source.model`
- `response_model`: 实际路由模型（缺失为 `null`）
- `provider`: 原始 provider（如 `qurwork`）
- token 字段：`input_tokens`、`output_tokens`、`cached_input_tokens`、`cache_creation_input_tokens`、`reasoning_output_tokens`、`total_tokens`（仅作路由覆盖核对，不进入主账本累加）
- `observed_at`: 采集时间

仅当工具具备已核实的路由字段（首期仅 QuWork）时写入。DSH 主账本不写此账本，避免改变既有 cursor/parity 基线。

### 3.2 贡献替换与并发安全

- 路由记录使用与主用量贡献相同的稳定快照资格：`readDshSessionSnapshot()` 证明文件身份/尺寸/时间/内容摘要稳定后才解析；`snapshot-unstable` 时主账本与路由账本一起 defer，不扣减旧贡献。
- 可信完整重写时，按 `route_namespace + session_key` 原子替换旧路由记录并写入新记录，旧桶减、新桶加，与主用量账本的贡献替换保持同一快照版本；重复扫描幂等。
- 无法可靠判断路由完整性（torn/重复 seq/旧账不可对账/路由字段缺失）时：主账本照既有规则处理；路由账本标记该会话/桶为 `partial` 或不写，读取端不得用不完整路由记录做扣减。
- 清理/轮转：随文件删除/会话迁移保留与主账本一致的保留策略；不凭时间自动清零。

### 3.3 对账不变量

在 API/聚合层增加只读校验：
- 对每个 `(source, hour_start, model)`，路由账本记录的 token 总和不得超过主账本对应桶；仅当路由覆盖率 `complete` 且各项 token 与主账本逐项相等时，展示“实际路由模型”拆分。
- 不满足不变量时，Dashboard/model API 返回 `route_status: "partial" | "unavailable"`，只展示主模型行与原因提示，不展示可能误导的拆分。
- 主账本 `total_tokens`、cached/input/output、`conversation_count`、成本参考估算完全不因路由账本存在而变化；对账测试断言 `route_ledger_enabled` 开关前后主账本字节/汇总一致。

## 4. API 与 Dashboard 方案

### 4.1 API（新增可选字段，不改旧字段语义）

- 保留 `/functions/tokentracker-usage-model-breakdown` 现有 `model`/`model_id`/token 字段与排序，不把路由模型混入 `modelKeys`，避免旧客户端把路由模型当成额外模型行造成重复计数。
- 新增独立只读端点或在现有响应中加可选 `routeBreakdown`（建议新端点 `/functions/tokentracker-usage-model-routes`，按 `source/hour/model` 返回）：
  - `primary`: `{ model, tokens... }`
  - `routes`: `[{ sourceModel, responseModel, tokens..., share }]`
  - `routeStatus`: `complete | partial | unavailable`
  - `coverage`: 对账摘要（用于 UI tooltip 与测试）
- 端点默认受现有本地 API 鉴权/来源范围约束；不新增账户接口调用。

### 4.2 Dashboard

- 总览/工具卡/时间趋势/日历/会话/项目/Token 分类/导出/成本区：**全部继续使用主账本金额与 Token 总量**，不因路由模型新增统计行或重复计数。
- 模型统计区：主表仍显示 `deepseek-flash`；当 `routeStatus=complete` 时，在该模型行提供可展开的二级明细或在详情抽屉中显示 `原始模型 → 实际路由模型` 映射及覆盖 Token/占比；当 `partial/unavailable` 时明确显示“路由归属不可用/不完整”，不展示猜测值。
- 工具筛选器：路由明细随 QuWork 工具筛选联动，不新增独立“路由模型工具”。
- 成本展示：路由明细不计算/不展示实际积分或人民币扣费；如复用展示模型参考估算，必须明确标注“参考估算（非 QuWork 实际扣费）”，并与实际扣费字段保持分离。
- 导出：主 CSV/JSON 不变；新增可选“含路由列”导出仅作附加列/旁路文件，不改变原总计行。
- 可回退：UI/API 用独立 feature flag 或响应缺省字段控制；未启用时与当前产品完全一致。

## 5. 分阶段实施与验收

1. **阶段 0（契约定稿）**：确定 `model-route-queue.jsonl` schema、稳定键、完整性状态；补充 DSH parity 不写路由账本的负向断言。
2. **阶段 1（采集影子写入）**：QuWork 在稳定快照上写路由账本，与主用量队列同源；测试覆盖黄金样本 119 事件、双桶、三事件重写、向下更正、并发 defer/重试、重复扫描幂等、跨桶/项目不受影响、主账本 token 不变。
3. **阶段 2（聚合与 API）**：实现只读 route breakdown 与对账状态；测试 routeStatus 三态、缺失/损坏降级、旧响应兼容、source scope 隔离。
4. **阶段 3（Dashboard 二级展示）**：模型行/详情展示实际路由模型，回归总览/工具/趋势/日历/会话/项目/导出/成本；截图与底层主账本逐字段对账，验证切换前后主账本数值一致。
5. 验收门禁：route 账本无法对账时不得标 complete；任何情况下不得改变 `total_tokens` 或把参考估算标为实际成本；iOS/macOS/账户归属/子代理等未验证能力不纳入该设计。

## 6. 风险与待授权

- 若未来发现 QuWork `responseModel` 并不总等于计费路由（例如服务端二次路由、fallback、缓存命中无 responseModel），必须在阶段 0 重新核实后再上线；届时 `routeStatus` 应降级并保留主模型口径。
- 路由账本会增加少量磁盘写入与聚合查询维度，需在阶段 1 评估体积/性能但不改变主队列 schema。
- 真实积分/人民币成本需要官方可靠契约或用户授权的数据源，当前保持未知；本设计不授权任何账户接口或额外付费模型请求。