# D01｜上游 TT #1295 实现研究

研究对象：`xiufengsun/TokenTracker` PR #1295 `feat(doubao): add opt-in Doubao desktop usage tracking`
核验对象：`ad35042905c69456518349bc7cc827589a5d3de3`（`feat/doubao-support`，2026-12-18T11:25:19+08:00）
Base：`fe093813e06c7696613259e29c885e47bb574889`；11 files / +7708 / -0
状态：OPEN、MERGEABLE、`reviewDecision = CHANGES_REQUESTED`（截至 2026-12-18T17:38+08:00）

## 1. 上游采集架构与数据来源

上游由两条相互协调的本地只读采集链路组成，均以 `TOKENTRACKER_DOUBAO_ESTIMATE=1` 为总开关，默认关闭：

| 链路 | 文件/入口 | 数据来源 | 产出 |
|---|---|---|---|
| 精确输入（客户端报告） | `src/lib/doubao-idb.js` + `rollout.js::parseDoubaoUsageIncremental` | Chromium IndexedDB LevelDB（`.log` WAL + `.ldb` SSTable）中 `mainTaskDataMap` 会话/消息 `extra.ext.context_window_usage` | 每个模型调用的精确**输入**拆分（systemPrompt/messages/skills/tools） |
| 估算链（输入+输出） | `rollout.js::parseDoubaoIncremental` | 工作区 `.sessions/<conversation>/agents/<agent>/system/trajectory.jsonl`（JSONL，每条 user/assistant/tool 记录，无时间戳、无 usage） | 按 assistant 记录重建每轮模型往返，字符近似估算输入与输出 |

同步入口：`src/commands/sync.js` 调用两条 parser，`src/commands/status.js` 展示状态；审计工具 `scripts/doubao-usage-audit.cjs` 仅打印 `context_window_usage` 聚合，不输出消息正文。上游无任何网络上传或云端调用。

上游默认发现路径与 store 白名单（`doubao-idb.js` / `rollout.js`）：

- Windows 默认 IndexedDB 根：`%LOCALAPPDATA%\Doubao\User Data\Default\IndexedDB`
- 固定 4 个 store：`chrome_doubao-general-agent-cot_0`、`chrome_doubao-launcher_0`、`chrome_doubao-text-picker_0`、`chrome_doubao-chat_0`
- 工作区默认：`%LOCALAPPDATA%\Doubao\User Data\Default\.doubao\agent_mode\workspace`（macOS 回退 `~/.doubao/agent_mode/workspace`）
- 环境变量可覆盖：`TOKENTRACKER_DOUBAO_INDEXEDDB`、`TOKENTRACKER_DOUBAO_HOME`、`TOKENTRACKER_DOUBAO_MODEL`、`TOKENTRACKER_DOUBAO_SYSTEM_TOKENS`、`TOKENTRACKER_DOUBAO_SKILL_CATALOG`、`TOKENTRACKER_DOUBAO_IMAGE_TOKENS`、`TOKENTRACKER_DOUBAO_EXACT=0`

**版本适用范围（源码核实）**：上游 PR 基于 `package.json` version `1.5.57`，只识别 `Doubao`（经典版）目录与 `chrome_doubao-*` store 命名。本机同时存在经典豆包 2.34.6 与豆包工作 2.41.19，二者数据根目录/store 前缀不同（`Doubao` vs `DoubaoWork`，`chrome_doubao-*` vs `chrome_doubaowork-*`）；上游代码在本机不会扫描豆包工作的任何 store 或 `.doubaowork` 工作区。详见 D02。

## 2. 输入 Token 字段语义

`context_window_usage` 位于接收消息的 `extra.ext`，值为 JSON 字符串，解析后含 4 个数值字段：`system_prompt`、`messages`、`skills`、`tools`（`parseContextWindowUsage` 要求四项均为有限非负数）。

- **它是每次模型调用的上下文占用拆分，不是账户计费账单**：代码注释明确 `tools` 是累积的工具/子代理输出，不是工具 schema；四项相加是该次请求发送给模型的上下文 token 数（输入侧）。
- **不是单次请求的独立增量**：多轮对话每轮会附带此前累积的 messages/tools；`messages` 随对话增长，`tools` 随工具/子代理输出累积，因此同一会话后续调用的输入天然包含历史上下文。
- **不是真实计费用量**：没有服务端账单、缓存命中/写入、折扣、token 计费口径；客户端上报的是 `context_window_usage`（窗口占用拆分），不能直接等同于 API 账单 tokens 或费用。
- **没有输出侧精确字段**：上游与本地存储均未发现输出 token 账本；`output_tokens` 完全来自 transcript 估算。
- 其他元数据：`user_question_round`（轮次）、`agent_name`、`model_id`、`create_time`（毫秒）；上游事件使用 `create_time`（缺失时退回 `localInfo.create_time`/`message.create_time`），模型归属当前并未使用 `model_id`，统一按配置的 `doubao-agent` 入桶。

## 3. 输出 Token 估算方法、误差来源与边界

`parseDoubaoIncremental` 的逐条轨迹处理：

1. 读取新增行（从 cursor offset 起），对每条消息：`estimateDoubaoTextTokens(text)`，CJK 字符约 1 token/字，其他文本约 1 token/3.6 字符；每条加 `DOUBAO_MESSAGE_OVERHEAD_TOKENS = 6`；`image_link_list` 每张图按 1000 tokens；
2. 遇到 `role === "assistant"`：把当时累计的 `contextTokens`（受 `contextLimit=232000` 截断）计为一次输入，把该 assistant 记录估算文本计为输出，然后累计 assistant 文本进入下一轮上下文；
3. user/tool/其他记录只增加上下文，不产生独立轮次；
4. 固定开销：主 agent 默认 `systemTokens=4000` + 扫描本地已安装 `SKILL.md` 描述生成的 skill catalog tokens；sub-agent 不计 skill catalog；启动时 `fixedModelVersion=2` 按角色重算基线；
5. bucket 归属：transcript 行没有时间戳，整批新增 turn 记在文件 `mtime` 所在的 UTC 半小时桶（代码注释明确“sync regularly to keep buckets close to real time”，回填/迟读/跨日会话会落到错误时间桶）。

主要误差来源：

- 字符比例近似不是模型真实 tokenizer，CJK/ASCII/代码/JSON 混合文本误差大且不稳定；
- `tools` 内容按 transcript 文本重新估算，与真实工具 schema/注入格式可能不一致；`skills` 依赖本机 `SKILL.md` 当前状态，历史轮次会被按“当前 skill 清单”重算；
- 系统提示、平台隐藏提示、特殊 token、图片实际视觉 token 未知（固定 4000 / 1000）；
- 服务器上下文压缩/摘要、截断策略仅用一个固定 `232000` 上限近似；
- transcript 无时间戳，跨日/回填归属只能依赖文件 mtime；
- 输出估算无任何本地真值可比对，误差无法量化（D02 实测仅有精确输入样本，无精确输出样本）。
- 本机真实样本（2 个会话、2 条 transcript）显示估算输入 7,738,207 vs 保留的精确输入 2,642,033（2.9289×），但对应 transcript 有 128 条 assistant 记录而精确源只有 21 个调用——说明**保留窗口/历史覆盖不匹配**，不能把该比值当作纯估算误差；它也直接触发上游 authority 逻辑将旧会话判为 estimate authoritative。

## 4. 多轮对话、工具调用、子代理与重复事件口径

- **多轮**：精确源按 `mainTaskDataMap` 的每个 `receivedMessages` 条目 + 每次状态快照中的 `context_window_usage` 拆分；同一轮内模型可能多次调用，中间状态保存在 WAL 中，故可从 117/322 个原始快照恢复出 16/5 个调用。去重键为 `sessionId|messageId|usageSignature(四项数值)`。
- **工具调用**：工具/子代理输出通过 `tools` 字段计入输入上下文；transcript 侧 assistant 记录的 tool-call 文本计入输出估算，后续上下文继续累积。无独立工具调用计数入账。
- **子代理**：transcript 发现路径覆盖 `.sessions/<conv>/agents/<agent>/system/trajectory.jsonl`；authority 统计时汇总同一 conversation 下所有 agent transcript 的 turns；sub-agent 固定开销不计 skill catalog，主 agent 计。exact 侧 `receivedMessages` 若含子代理/session 区分，按 message/session 键参与去重；本机样本只观察到 `Agent-GeneralTask`，未验证多子代理样本。
- **重复事件**：同一快照多次写入、WAL 重放、压缩后 `.ldb` 再读到同一消息，通过 `(session, message, usageSignature)` 去重；event dedup cap 20,000，conversation cap 5,000，pending cap 5,000。**风险**：若同一 messageId 内两次真实调用恰好产生完全相同的四项数值，会被合并且少计；跨 store/跨会话若 ID 不稳定会产生重复或漏记（本机两店会话 ID 不同，未见重复）。
- **exact 与 estimate 合并口径**：按 conversation 维护 `authority`：
  - 无 transcript → exact 直接计输入；
  - transcript 存在且尚未决定 → exact 事件先挂起 `pending`，等 estimate 首次为该会话计费后判定；
  - 若 transcript 总 assistant turns `> 2 ×` 可用 exact 事件数 → 保持 estimate authoritative（估计输入全量，exact 仅保留不用）；否则 exact authoritative，transcript 只计输出（`output_tokens`），输入不再估算；
  - 用时间 fence `estimateInputThrough` 防止旧 estimate 已计费的轮次再被 exact 重复计费；
  - bucket：exact 输入标 `usage_precision="reported"`，estimate 标 `"estimated"`，同桶合并为 `"mixed"`。

## 5. 增量采集、去重、历史与跨日归属

- IDB 文件按大小/游标记录在 `cursors.doubaoUsage.files`：`.ldb` 不变则跳过，`.log` 增量读+处理尾部不完整记录；WAL 被替换/缩短/重写有 hash/offset 复核；单文件失败保留旧 cursor 重试。
- 原始事件按 eventOrder FIFO 淘汰（>20,000），会话元数据按 conversationOrder 淘汰（>5,000），pending 溢出会退回 estimate。**风险**：超大历史/长期运行后，FIFO 淘汰可能让仍留在 LevelDB/SSTable 的旧快照被重新收获并重复计费（上游注释称 cap 应覆盖保留历史，但没有硬保证）；升级/首次全量扫描会一次性回填全部保留事件。
- 精确事件跨日按 `createTimeMs` 转 UTC half-hour bucket，再由前端按本地时区展示；无 `createTime` 时以 `nowMs` 兜底，可能落错日期。
- transcript 批量按文件 mtime 落桶；回填历史/跨日修改/延迟同步均会把历史用量记到同步时刻或文件最后写入时刻，不能保证原始调用时间归属。
- 精确源保留窗口有限（本机实测 21 个调用 vs 128 个 transcript assistant turn），旧对话只能靠 estimate；因此同一会话历史可能从 estimate 切换为 exact 或以 estimate 为准，必须依赖 authority/fence 防止重复。

## 6. 与 TokenTracker-Plus 现有采集架构的兼容性

当前 `main`（`673555c50de35cf8c533910b1410292f6e72cec3`，package `1.61.0`）与上游 PR 的架构差异：

- 上游 PR 修改 `src/lib/rollout.js`（1,143,536 bytes 单文件）以及旧版 `src/commands/sync.js`/`status.js`；当前主线的 `rollout.js` 已拆成 `src/lib/rollout/core/*` + `src/lib/rollout/adapters/*`（`rollout.js` 仅 47,478 bytes 导入/组装 facade），当前已有 ~40 个 adapter。
- 上游仓库与本仓库历史无共同基线（`merge-base` 为空；`git rev-list --left-right --count` 显示 1,340 vs 2,271 独立提交），不是可直接 cherry-pick/merge 的补丁；上游通过“整块函数粘贴 + 改 sync/status”的方式接入，不能直接移植。
- 数据契约：当前 queue bucket 已支持可选 `usage_precision`（`src/rollout/core/writeback.js` 写入 queue row；现网适配器使用 `exact`/`reported`/`estimated`，`mergeGrokUsagePrecision` 合并不同值为 `mixed`；`session-analytics` 还使用 `reported_incomplete`/`unavailable`）。上游恰好对 exact 输入标 `reported`、estimate 标 `estimated`、同桶合并 `mixed`，**在 bucket 级别可对齐现有 `usage_precision`**。
- 但当前 `local-api.js` 的聚合和 homepage/model-breakdown 读取路径**尚未读取/透出 `usage_precision`**（`rg usage_precision src/lib/local-api.js` 无命中；dashboard `sessions-api.ts` 类型有精度字段，但 queue 行汇总/首页总额未使用精度）。上游只写入 queue row 的 `usage_precision`，不会自动让现有首页正确区分精确/估算；需要 D03 的产品契约改造。
- 当前 queue 写回对 `unknown` model 有“对齐到同组 dominant model”的默认行为；上游统一使用非默认 `doubao-agent` 模型名，避免被当 unknown 对齐，但会落到未定价模型，需要 D03 的未知模型/价格显示规则。
- 上游只新增 11 个文件，不改 pricing/dashboard/source 注册；接入当前主线还需新增 adapter、同步调度、source 展示元数据、pricing/未定价处理及测试。

## 7. 隐私保护、数据最小化与性能影响

- 本地处理、无网络上传；审计/采集只持久化数字 usage、时间、轮次/会话计数等元数据，不把消息正文写入 queue 或云端（上游测试覆盖通过）。
- **但解码器读取整个 IndexedDB V8 序列化对象到内存**：`decodeIdbValue` 解析完整的任务状态（含消息内容/提示词等），虽只提取 `context_window_usage` 数值，仍在进程内短暂持有完整内容；对隐私敏感用户需要明确告知，并在重写时评估能否只做受限字段提取/避免打印日志、崩溃转储。
- 访问范围小：只读固定 store 目录与 workspace `.sessions` 下 `trajectory.jsonl`，不读登录凭据/token，不修改应用配置或数据库。当前上游没有对 DoubaoWork 做目录扫描（故本机完全扫不到真实数据）。
- 性能：按文件大小/游标增量扫描；首次全量需解码大 `.ldb`。本机对 DoubaoWork 三个 store（约 13.4MB）做单次只读 probe（含 Node 启动）约 1.23s，launcher 377ms / text-picker 524ms / chat 323ms（单次非正式基准）；内存随每次解码的单条大状态值上升，需在正式实现中设置文件大小/记录长度上限与超时/错误诊断。
- 上游评审状态：`CHANGES_REQUESTED`，评审指出 WAL 部分 checkpoint 在 WAL 被替换/截断时可能不重放等边缘问题；说明上游尚未达到可直接采用的成熟度。

## 8. D01 结论

1. 上游机制**技术上成立且已在本机豆包工作 2.41.19 的历史数据上验证可解出 21 个精确输入调用**（2 会话，2,642,033 输入 token）；但它只找出 `Doubao` classic 路径/store，本机会完全漏掉豆包工作数据，且 classic 2.34.6 数据结构不兼容（无结构化 usage）。
2. 精确仅限**客户端上报的每调用输入上下文占用**，不是账单；输出只能估算且无真值；回填/保留窗口冲突会触发 estimate 优先，必须保留精度边界。
3. 上游实现基于旧单文件架构，不能整体移植；建议**条件性重写为独立 adapter**，选择性复用已验证的解析/去重算法，而不是吸收整个 7700 行 PR。
4. 产品接入前必须补齐 D03 精度契约与 D04 实机验收条件；本阶段不修改 TokenTracker-Plus 运行时代码、首页、账本或测试契约。