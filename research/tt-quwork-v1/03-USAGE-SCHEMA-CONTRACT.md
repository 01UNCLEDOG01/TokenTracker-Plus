# 03｜USAGE SCHEMA CONTRACT（W00-L03 字段语义契约）

## 1. 数据载体与格式

| 项 | 内容 |
| --- | --- |
| 容器 | zstd 压缩 JSONL：`sessions/<project-key>/<session-id>/session.v4.jsonl.zstd` |
| 首行（header） | `{"type":"session","version":4,"id":"<uuid>","createdAt":<epoch-ms>,"cwd":"<path>","isSeeded":false,"delegationDepth":0,"agentPreset":"standard"}`（字段按本机真值脱敏） |
| 后续行 | `SessionEvent`：`{"type":"<event-type>","seq":<int>,"time":<epoch-ms>,"data":{...}}`，部分事件带 `surfaceOp`/`sourceEventSeqs` |
| 事件类型总数 | 主会话 24 种：`session`(1)、`assistant/message`(119)、`step/start`(119)、`step/end`(119)、`tool/call`(140)、`tool/result`(140)、`job/registered`(86)、`job/settled`(86)、`user/message`(7)、`agent/inbox/spliced`(8) 等 |
| 用量事件 | **仅** `assistant/message`（`data.usage`），每个模型调用 1 条；`session/title-llm-request` 事件**没有** usage 字段 |
| DSH 版本 | QuWork 内嵌 `@deepseek-ai/dsh@0.2.3-alpha.4`，会话 `version: 4` |
| 现有 TT-Plus 文件名匹配 | `isDshSessionLogName("session.v4.jsonl.zstd") === true`（`/^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/`） |

### 1.1 用量事件最小契约（脱敏示例）

```json
{
  "type": "assistant/message",
  "seq": 26,
  "time": 1797439678978,
  "surfaceOp": "append",
  "data": {
    "turn": 1,
    "step": 1,
    "message": {
      "role": "assistant",
      "content": [],
      "source": {
        "kind": "model",
        "provider": "qurwork",
        "model": "deepseek-flash",
        "replayState": {
          "response": {
            "kind": "model",
            "version": 2,
            "api": "openai-completions",
            "provider": "qurwork",
            "model": "deepseek-flash",
            "responseModel": "deepseek-v4-1-flash-261214",
            "responseId": "resp-0001",
            "stopReason": "toolUse"
          }
        }
      }
    },
    "usage": {
      "inputTokens": 4174,
      "outputTokens": 634,
      "totalTokens": 23240,
      "cacheReadTokens": 18432
    },
    "stream": []
  }
}
```

> `content`/`stream` 在真实样本中有内容，本样本已脱敏；上例省略了无关的 `request/header.tools` 等大字段。

### 1.2 DSH 上游语义（来自 QuWork 内嵌 DSH 源码，只读）

- `app.asar/dsh-runtime/node_modules/@deepseek-ai/dsh-llm/src/types.ts` 的 `TokenUsage` 注释明确：
  - `inputTokens` = **uncached input only**；
  - `cacheReadTokens` / `cacheWriteTokens` = 缓存读取/写入（独立列）；
  - `outputTokens` = 输出 Token（“Already includes `reasoningTokens` as a subset when the provider reports it”）；
  - `reasoningTokens?` = 提供方上报的推理 Token（包含在 `outputTokens` 内）；
  - `totalTokens` = 一次调用的全量合计 = uncached input + output + cacheRead + cacheWrite。
- `dsh-token-meter/src/turn-usage.ts`、`dsh-client-ui-chat/src/client/performance-usage.ts` 与 `TurnUsagePanel.tsx` 进一步印证字段映射：`uncachedInputTokens = usage.inputTokens`、`cacheRead = usage.cacheReadTokens`、`cacheWriteTokens`/`reasoningTokens` 为可选拆分。
- 本机会话所有 119 条事件均满足：`totalTokens === inputTokens + outputTokens + cacheReadTokens`（无 cacheWrite、无 reasoning 字段，见 §2）。

## 2. 本机实测数值形态（主会话 QW-MAIN-01）

| 指标 | 首条（seq 26） | 末条（seq 838） | 119 条求和 | 投影缓存 `tokenUsage.val.totals` |
| --- | --- | --- | --- | --- |
| inputTokens（uncached） | 4,174 | 607 | **143,267** | 143,267 |
| outputTokens | 634 | 1,308 | **54,038** | 54,038 |
| cacheReadTokens | 18,432 | 206,080 | **17,408,768** | 17,408,768 |
| cacheWriteTokens | 缺失 | 缺失 | 0（未出现字段） | 0 |
| reasoningTokens | 缺失 | 缺失 | 0（未出现字段） | 无 |
| totalTokens | 23,240 | 207,995 | **17,606,073** | 无（由三项相加得出） |
| 校验 | 4174+634+18432=23240 ✓ | 607+1308+206080=207995 ✓ | 与投影缓存四项全等 ✓ | — |

- 首条与末条数值差异大（4k → 0.6k 非缓存输入；18k → 206k 缓存读取），明确是**每次调用独立计量**，不是累积值。
- 会话累计值只在派生投影缓存 `session_projcache...rows.tokenUsage.val.totals` 出现（`seq: 841` 快照），与逐条求和一致。

## 3. 字段语义矩阵（W00-L03 必选 15 项）

状态口径：`VERIFIED`=真实日志直接证实；`PARTIAL`=字段/语义部分可得或仅间接证据；`UNKNOWN`=无法确认；`NOT_AVAILABLE`=该数据源不存在此数据。

| # | 要求字段 | 真实路径 / 字段 | 语义与证据 | 状态 |
| --- | --- | --- | --- | --- |
| 1 | 输入 Token | `data.usage.inputTokens` | **不含缓存的输入**（uncached input）；与 cacheRead/cacheWrite 互斥，DSH `TokenUsage` 注释 + 119 条 `total=sum` 证明 | **VERIFIED** |
| 2 | 输出 Token | `data.usage.outputTokens` | 单次调用输出；DSH 类型说明其**包含**提供方上报的 reasoning 子集；本会话无单独 reasoning 值，输出总数可验证 | **VERIFIED**（总数）/ 推理拆分见 #5 |
| 3 | 缓存读取 | `data.usage.cacheReadTokens` | 单次调用缓存命中 Token；119/119 存在 | **VERIFIED** |
| 4 | 缓存写入 | `data.usage.cacheWriteTokens`（可选） | 本机 119 条事件**均无此字段**；投影缓存显式为 0；DSH schema 支持但本提供方未上报非零值 | **NOT_AVAILABLE（本机实测）**；schema 支持（PARTIAL） |
| 5 | 推理 Token | `data.usage.reasoningTokens`（可选） | 本机 119 条事件无此字段；DSH 类型定义说明推理已包含在 `outputTokens` 内，无法从本日志拆出数值；`reasoningEffort=high` 不提供数值 | **PARTIAL**（包含于 output，无独立值） |
| 6 | 总 Token | `data.usage.totalTokens`（单次调用） | 单次调用总和：`input+output+cacheRead+cacheWrite(+reasoning 已在 output 内)`；119 条全部可复算；**不是会话累计**。会话累计仅在投影缓存 `tokenUsage.val.totals` | **VERIFIED**（单次增量） |
| 7 | 实际模型 | `message.source.model` = `deepseek-flash`；`message.source.replayState.response.responseModel` = `deepseek-v4-1-flash-261214`；`request/header.config.model` = `deepseek-flash`；`provider=qurwork`；`api=openai-completions` | 逻辑模型名与路由后实际模型快照同时存在；现有 TT-Plus DSH 解析器只取 `message.source.model`（输出 `deepseek-flash`） | **VERIFIED** |
| 8 | 请求 ID | `message.source.replayState.response.responseId`（如 `021797...` 长链；脱敏样本 `resp-0001`）；辅：`message.id`（UUID） | 每个 assistant/message 一个提供方 responseId；不是 HTTP header 级 request-id，但可作单次请求唯一标识 | **VERIFIED**（responseId） |
| 9 | 会话 ID | `header.id`（`<uuid>`）及目录名中 `session-<uuid>` | 主会话 `delegationDepth:0`, `agentPreset:"standard"` | **VERIFIED** |
| 10 | 事件序列 | 顶层 `seq` | 主会话 0..841 单调递增，无重复；用量事件 119 个不同 seq；TT-Plus DSH 解析器以 `lastSeq` 做去重水位 | **VERIFIED** |
| 11 | 主代理及子代理 | header `delegationDepth`、`agentPreset`；projection `subagentCatalog`/`subagentTiming` | 本会话为 `delegationDepth=0` 主代理会话；未观察到子代理日志或子代理事件；子代理是否落独立会话/独立文件无法由本机单会话证明 | **PARTIAL** |
| 12 | 后台任务 | `job/registered` / `job/settled`：`jobId, owner, kind, label, startedAt, finishedAt, status, toolCall` | 各 86 条；`owner` 全部等于当前 session id；`kind` 仅 `"pwsh"`；**没有** job 级 token 用量，Token 只挂在 assistant/message 上 | **PARTIAL**（有 job 元数据，无 job 级用量归因） |
| 13 | 项目及工作目录 | `header.cwd`（`D:\TokenTrackerPlus`）；目录名 `--D-TokenTrackerPlus--`；projection `workingDirectory` | 任务工作目录可作为项目归因键；TT-Plus 的 project pass 会按 `cwd` 归属 | **VERIFIED** |
| 14 | 时间戳 | 顶层 `time`（epoch ms）；header `createdAt`；job `startedAt/finishedAt` | 单事件毫秒时间；用量事件首尾 `2026-12-16T16:47:58.978Z` → `17:03:57.006Z`；用于半小时间桶 | **VERIFIED** |
| 15 | 积分消耗 | 无字段（会话、投影缓存、应用 SQLite 均无） | QuWork 计费按积分（官网说明），但本机用量记录只提供 Token，**没有 credits/cost/price 字段**；`total_cost_usd` 由 TT-Plus 默认 0；无法从日志换算积分 | **NOT_AVAILABLE / UNKNOWN** |

### 3.1 “单次增量 vs 累计快照”结论

- **`assistant/message.data.usage`：单次调用增量**。每条只覆盖该 step 的模型调用；`totalTokens` 是该次调用的总量；会话累计需按 `seq` 累加（TT-Plus DSH 解析器即如此）。
- **投影缓存 `tokenUsage.val.totals`：会话累计快照**（派生、可被重建覆写），只作校验；`val.last` 是最后一次调用桶。
- **禁止误用**：`contextPressure.pressureTokens`、`contextWindow`、`sessionStats.steps/llmMs/ttftMs/decodeTokens`、`tokenMeasurement.anchor.usage` 均为上下文/性能状态，非累计用量；不得以运行时长、生成速度、缓存命中率推算 Token。

### 3.2 标题生成请求的缺口提示

- 主会话存在 1 条 `session/title-llm-request`（`titleProvider`、`route`、`messages` 等），随后产生 `session/title`，但**没有**对应的 `assistant/message` 或 `usage` 事件。
- 因此会话日志的 119 条用量**不包含标题生成调用的 Token**；QuWork 是否将标题请求计费但未落 usage 日志，需在 W02/后续用官方界面或主动测试进一步核实（当前记为已知缺口，不臆测数值）。