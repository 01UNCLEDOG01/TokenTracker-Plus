# 05｜REAL USAGE RECONCILIATION（W01-L02 离线对账 + W01-L03 增量观察）

## 1. 方法与隔离边界

- 真实来源：QuWork 主会话 QW-MAIN-01（`session.v4.jsonl.zstd`，610,909 B，843 行，119 条 `assistant/message` 用量事件）。
- 脱敏样本：`samples/quwork-main-session/`。保留事件类型、`seq`、`time`、`model/provider`、`usage` 四字段；所有正文、工具参数、标题、标签、cwd、session/response/job/call ID 均替换为占位符/别名；已校验样本中 **0 个 CJK 字符**、无原始路径/session/response ID（`build-sample.cjs` 自检）。
- 隔离对账目录：`D:\TokenTrackerPlus\research\tt-quwork-v1\isolated-reconcile\`。所有解析输出队列/游标只写在该目录；**未调用生产 `tt sync`、未运行迁移/修复/云同步、未写 `<USERPROFILE>\.tokentracker`**。
- 直接调用仓库导出函数（`require("D:/TokenTrackerPlus/repo/src/lib/rollout.js")`）：
  - `extractDshSessionUsage()` / `parseDshIncremental()`
  - `parseWorkbuddyIncremental()` / `resolveWorkbuddyProjectFiles()` / `resolveWorkbuddyProjectFilesAll()`
  - `resolveDshSessionFiles()` / `resolveDshHomes()`
- 机器可读完整结果：`isolated-reconcile/reconciliation.json`；样本哈希：`samples/quwork-main-session/manifest.json`。

## 2. QuWork 原始用量（基线）

| 项目 | 数值 |
| --- | --- |
| 会话别名 | QW-MAIN-01（project `D:\TokenTrackerPlus`） |
| 用量事件数 | **119** 条 `assistant/message`（`seq` 26…838，互不重复） |
| provider / 逻辑模型 / 路由模型 | `qurwork` / `deepseek-flash` / `deepseek-v4-1-flash-261214` |
| 时间范围 | 2026-12-16T16:47:58.978Z – 2026-12-16T17:03:57.006Z（本地 00:47:58–01:03:57） |
| inputTokens（uncached） | **143,267** |
| outputTokens | **54,038** |
| cacheReadTokens | **17,408,768** |
| cacheWriteTokens | 0（字段未出现） |
| reasoningTokens | 无独立字段（包含于 output） |
| totalTokens | **17,606,073** |

### 半小时间桶（UTC，与 TT-Plus `hour_start` 口径一致）

| hour_start | 事件数 | input | output | cacheRead | total |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2026-12-16T16:30:00.000Z | 87 | 127,670 | 35,354 | 11,231,488 | 11,394,512 |
| 2026-12-16T17:00:00.000Z | 32 | 15,597 | 18,684 | 6,177,280 | 6,211,561 |
| **合计** | **119** | **143,267** | **54,038** | **17,408,768** | **17,606,073** |

### 独立交叉核验

- 脱敏样本的 `usage-events.json` 119 条逐条求和 = 上表合计。
- QuWork 投影缓存 `session_projcache...tokenUsage.val.totals`：`uncachedInputTokens 143267`、`outputTokens 54038`、`cacheReadTokens 17408768`、`cacheWriteTokens 0` — 与逐条求和**逐项全等**。
- 每条事件 `totalTokens === inputTokens + outputTokens + cacheReadTokens`，119/119 成立。

## 3. 四方对账

| 对照项 | 结果 | 数值/证据 |
| --- | --- | --- |
| **A. QuWork 原始用量记录** | 基线存在 | 119 事件；143,267 / 54,038 / 17,408,768 / 17,606,073；2 个半小时桶 |
| **B. 现有 DSH 解析器（隔离样本）** | **完全识别** | `extractDshSessionUsage` 产出 119 个 delta，maxSeq=841，complete=true；模型 `["deepseek-flash"]`；合计 input_tokens 143,267 / cached 17,408,768 / cache_creation 0 / output 54,038 / reasoning 0 / total 17,606,073；`parseDshIncremental`：recordsProcessed=1，eventsAggregated=119，bucketsQueued=2，deferredMigrations=0；写出 2 条 queue 行，合计与原始全等；示例 queue 行 `source:"dsh", model:"deepseek-flash", hour_start:"2026-12-16T16:30:00.000Z", conversation_count:87` |
| **B2. 现有 DSH 解析器（真实原文件只读 + DSH_HOME 指向 QuWork 根 + 隔离队列）** | **完全识别** | files=3（2 seed 不计用量），recordsProcessed=3，eventsAggregated=119，bucketsQueued=2；合计同上；真实文件 SHA256 `15fee0874191754c5cb96baca98178d52db8cdc2e2bfb7351b6c4aa4b6b8ad2b` |
| **C. 现有 WorkBuddy 家族解析器（隔离样本）** | **完全不能识别** | 把脱敏 JSONL 放进隔离 `wb-home/projects/SampleProject/session.jsonl` 并调用 `parseWorkbuddyIncremental`：recordsProcessed=0，eventsAggregated=0，bucketsQueued=0，queue 行 0；`resolveWorkbuddyProjectFiles` 能按 `.jsonl` 发现该文件（1 个），但解析器按 `providerData.rawUsage` 结构读取，结果 0 条 → 证明即使路径命中也不会被误归入 WorkBuddy |
| **D. TT-Plus 本地已有相关聚合记录（生产只读）** | **完全没有 QuWork** | `queue.jsonl` 最终只读快照 16,184 行（初次 16,182 行；核查期间安装版后台同步追加了 2 行 WorkBuddy 数据，证明生产在并发更新）；全文无 `qurwork`、无 QW-MAIN-01 session id；`source=dsh` 共 534 行，最后一条 `hour_start=2026-12-03T20:30:00Z`（模型 `sensenova-6.8-flash-lite`），12-16 窗口内 **0** 条 dsh；`workbuddy`+`workbuddy-ai` 共 3033 行；12-16 16:00–18:00Z 有 17 行，全部为 workbuddy/workbuddy-ai 的其他数据（见 §4；初次 15 行，后随同步增至 17 行）；生产游标 `cursors.dsh.files` 151 个文件、0 个 QuWork 路径、未追踪 QW-MAIN-01；对 tracker 目录受检文件（≤30 MB）做 `qurwork` / session id 检索无命中 |
| **E. 对应日期及设备账户汇总记录** | **未获取（无合法只读访问）** | 未登录 QuWork 云端、未调用账户接口、未读凭据；本机无官方导出文件；客户端窗口未暴露给 GUI 工具（见 06/08）→ 账户侧汇总对账为 UNKNOWN / NOT_AVAILABLE |

### 隔离目录中 DSH 解析器写入的 queue 行（节选，仅隔离队列）

```json
{
  "source": "dsh",
  "model": "deepseek-flash",
  "hour_start": "2026-12-16T16:30:00.000Z",
  "input_tokens": 127670,
  "cached_input_tokens": 11231488,
  "cache_creation_input_tokens": 0,
  "output_tokens": 35354,
  "reasoning_output_tokens": 0,
  "total_tokens": 11394512,
  "conversation_count": 87
}
```

> `conversation_count=87` 是该桶内用量事件数（每个 delta 记 1），不是独立“会话数”；若未来 QuWork 同日多会话合并，同一桶会出现多个会话贡献累加，TT-Plus 现有语义如此。

## 4. 同一时间窗口的生产 queue 行（避免误把 WorkBuddy 当 QuWork）

生产 `queue.jsonl` 在最终只读快照中 `2026-12-16T16:00Z–18:00Z` 共 17 行（初次 15 行；核查期间新增 2 行 workbuddy-ai），全部来自 WorkBuddy 家族，与 QuWork 会话重叠但数据源不同：

| source | model（去重） | 行数 | 说明 |
| --- | --- | ---: | --- |
| `workbuddy` | `deepseek-v4.1-flash`、`minimax-m3.1-flash` | 7 | 来自 `~/.workbuddy` 的 WorkBuddy 会话；模型名带点号 `v4.1`，与 QuWork 路由模型 `deepseek-v4-1-flash-261214` 不同 |
| `workbuddy-ai` | `hy4-flash-free` | 10 | 来自 `~/.workbuddy-ai`（初次 8 行，后台同步追加 2 行） |

这些行不包含 QW-MAIN-01 的 responseId/sessionId，且数量级与 QuWork 原始 119 次调用不一致；不能用来冲抵 QuWork 漏记。

## 5. 明确结论（六类逐项判定）

| 结论类别 | 判定 | 证据摘要 |
| --- | --- | --- |
| **完全漏记** | **成立** | 原始 119 事件 / 17,606,073 total；生产 queue 最终快照 16,184 行中 0 条 QuWork、游标 151 个 dsh 文件均来自 `~/.dsh`、tracker 全检无 `qurwork` 或 session id 命中；100% 未入账 |
| 部分漏记 | **不成立** | 未发现任何 QuWork 部分入账记录（0% 入账） |
| 已归入 DSH | **生产不成立**（能力上可实现） | 生产 `cursors.dsh` 无 QuWork 路径，queue 12-16 无 dsh 行；隔离环境把根指向 QuWork 后 DSH 解析器可精确识别全部 119 事件——差异只在发现层根路径，不在解析器兼容性 |
| 已归入 WorkBuddy 家族 | **不成立** | WorkBuddy 解析器对样本输出 0；生产窗口内的 WorkBuddy 行来自 `.workbuddy*` 其他会话；QuWork 数据结构与 `providerData.rawUsage` 不兼容 |
| 已采集但未展示 | **不成立** | 上游 queue/cursor/tracker 文件均无 QuWork 记录，非展示层过滤问题 |
| 证据不足，无法判定 | **仅限账户侧汇总对账**（以及标题生成调用的计费口径、增量写入行为） | 未获授权访问 QuWork 账户/云端；`session/title-llm-request` 无 usage；观察窗内无自然新增用量（见 §6） |

**综合判定：完全漏记（100%），未归入 DSH，未归入 WorkBuddy 家族，未“已采集但未展示”。**

## 6. W01-L03 真实增量观察

| 项 | 观察结果 |
| --- | --- |
| 观察窗口 | 2026-12-17 约 01:05–01:21（Asia/Shanghai）；取证开始时主会话已于 01:03:57 停止写入（间隔约 1–3 分钟）；QuWork 8 个进程全程运行，未暂停/重启/关闭 |
| 基线文件状态 | 主会话 `session.v4.jsonl.zstd`：610,909 B，mtime `2026-12-16T17:03:57.042Z`（本地 01:03:57）；末事件 `2026-12-16T17:03:57.006Z`；119 条用量事件；会话 createdAt `16:46:24.333Z`（本地 00:46:24） |
| 多次快照（UTC） | `2026-12-16T17:17:57.626Z` 与 `2026-12-16T17:21:34.863Z` 两次精确记录：size=610,909、mtime=17:03:57.042Z 不变；3 个会话文件大小/mtime 均不变（772/621/610909） |
| 是否自然产生新事件 | **否**。观察期内无新用量、无新文件、无 seq 增长 |
| Token 分项变化 | 0（无新增） |
| 会话归属/模型标识/采集器覆盖变化 | 无变化 |
| 结论 | 自然事件不足以完成增量验证。**不把上下文窗口/投影状态变化当累计用量**；未发起额外付费模型请求。**主动测试列为待授权事项**（见 07/09）：获授权后用 1 次最小 QuWork 请求，记录调用前后文件 size/mtime/seq、新增 `assistant/message.data.usage`、隔离 DSH 解析增量与生产采集差异；当前不执行 |
| 观察局限 | 主会话最后写入于 01:03:57，QuWork 可能处于任务结束/空闲；不能据此推断 QuWork 写入机制失效，仅说明本次窗口无自然增量 |