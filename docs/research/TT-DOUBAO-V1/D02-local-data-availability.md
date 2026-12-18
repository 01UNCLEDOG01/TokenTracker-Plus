# D02｜本机豆包桌面端数据可用性只读研究

核验时间：2026-12-18 17:30–17:38（Asia/Shanghai），Windows 本机。
方式：有限、只读、最小必要元数据；未读取/归档/上传消息正文、系统提示词、登录凭据或会话令牌；未修改豆包应用、数据库、登录状态或配置。
证据文件：`evidence/local-audit-2026-12-18.json`；只读探针：`prototype/doubao-readonly-probe.cjs`。

> 修正说明：W06 阶段只按上游默认路径检查了 `%LOCALAPPDATA%\Doubao`（经典豆包），因此得到空结果；本轮同时检查了本机独立的**豆包工作桌面版**数据根后，发现真实历史用量数据。以下为完整结论。

## 1. 本机安装与数据根

本机同时安装两个独立桌面应用（安装目录与用户数据根均不同）：

| 产品 | 进程/安装 | 版本 | 用户数据根 | 工作区根 |
|---|---|---|---|---|
| 豆包桌面版（经典） | `D:\Doubao\Doubao.exe` | 2.34.6 | `%LOCALAPPDATA%\Doubao\User Data\Default` | `...\Default\.doubao\agent_mode\workspace` |
| 豆包工作桌面版 | `D:\DoubaoWork\DoubaoWork.exe` | 2.41.19 | `%LOCALAPPDATA%\DoubaoWork\User Data\Default` | `...\Default\.doubaowork\agent_mode\workspace` |

检查时 `DoubaoWork` 有 22 个运行中进程（文件会被占用，需处理共享读取/重试）；经典 `Doubao` 未运行。

## 2. IndexedDB 结构与用量字段实测

### 2.1 经典豆包 2.34.6

IndexedDB store：`chrome_doubao-background_0`、`chat_0`、`launcher_0`、`text-picker_0`、`voice-chat_0`、`chrome-extension_...`。

- 结构探针：`launcher_0` / `text-picker_0` 使用旧式 `state.chatTaskDataMap` / `state.subAgentTaskDataMap`；`chat_0` 仅 1 个空 `mainTaskDataMap`（sessions/tasks/receivedMessages 均 0）。
- 所有 store 用上游 `harvestDoubaoIdbStore` 解码：**0 个 usage 事件**；原始字节扫描 `context_window_usage` 命中 0。
- 结论：2.34.6 经典版的数据结构不是上游所需的 `mainTaskDataMap` + `receivedMessages[].extra.ext.context_window_usage` 结构；这是**版本/产品数据结构差异**，不是路径错误。

### 2.2 豆包工作 2.41.19

IndexedDB store：`chrome_doubaowork-background_0`、`chat_0`、`launcher_0`、`text-picker_0`、`chrome-extension_...`；没有 `general-agent-cot_0`，也没有 `chrome_doubao-*` 命名。

- `chrome_doubaowork-chat_0`（文件最后更新 2026-12-18 17:30，1.27 MB）：结构为通用聊天 UI 状态，**无 `mainTaskDataMap`**，0 个 usage 事件。
- `chrome_doubaowork-launcher_0`（最后更新 2026-10-20，3.91 MB）：117 个解码状态值含 `state.mainTaskDataMap` 与 `receivedMessages[].extra.ext.context_window_usage` 字符串；按 `(session, message, usageSignature)` 去重得 **16 个调用、1 个会话、2 条消息、rounds {5,18}**；`model_id="38"`、`agent_name="Agent-GeneralTask"`；时间 2026-10-19T20:46:34.090Z–22:20:18.248Z（UTC）；输入合计 **1,991,132**（min 116,110 / max 178,986 / avg 124,446）；0 个解码错误。
- `chrome_doubaowork-text-picker_0`（最后更新 2026-10-08，8.27 MB）：322 个状态值含 usage；去重得 **5 个调用、1 个会话、2 条消息、round {4}**；`model_id="38"`、`Agent-GeneralTask`；时间 2026-10-07T16:32:54.623Z–16:33:05.798Z；输入合计 **650,901**（min 120,861 / max 149,193 / avg 130,180）；0 个解码错误。
- 两 store 合并跨店去重：原始 **439** 条 → **21** 条唯一调用（去重 418 条）；3 个 distinct sessionId、2 个 conversationId；总输入 **2,642,033**，拆分为 `system_prompt 177,698 / messages 760,916 / skills 18,596 / tools 1,684,823`；时间范围 2026-10-07T16:32:54.623Z–2026-10-19T22:20:18.248Z。
- 这 21 个事件可直接由上游 `doubao-idb.js` 解析并在本地工作区 `.sessions` 找到对应的 2 个会话目录与 2 条 `trajectory.jsonl`。

## 3. 为何上游依赖的结构“看似缺失”

结论分三层，均已由本机实测区分：

1. **产品命名/路径差异（主因）**：本机真正有工作代理用量数据的是豆包工作 2.41.19，位于 `%LOCALAPPDATA%\DoubaoWork\...`，store 为 `chrome_doubaowork-*`，工作区为 `.doubaowork`；上游硬编码 `Doubao` / `chrome_doubao-*` / `.doubao`，所以默认扫描必然为空。即便用 `--dir` 覆盖根目录，上游 store 白名单仍不含 `doubaowork-*`，仍扫不到。
2. **版本数据结构差异**：经典豆包 2.34.6 的 store 使用 `chatTaskDataMap` / `subAgentTaskDataMap`，没有 `mainTaskDataMap` 与 `context_window_usage`；上游针对的是另一产品/版本系的数据结构。`general-agent-cot_0` 在两个应用里都不存在。
3. **当前最新数据未进入所查 store**：豆包工作 `.sessions` 有 30 个会话目录、44 个 `trajectory.jsonl`（77.7 MB，最新 2026-12-18 17:32，23 个近 7 天修改），但 `chat_0` 当前无任务 usage 结构，`launcher_0`/`text-picker_0` 最后写入停在 10 月；即当前活跃对话的精确 usage 没有在已扫描 store 中出现。原因可能是新版本改了持久化路径/只在旧 store 保留历史、或当前这类会话（包括我/工具会话）不写入该字段——**本轮未证实是哪一种**，需后续版本/样本验证，不能假定当前活跃会话可被精确采集。

## 4. 其他潜在用量来源核查

- 经典豆包 `.sessions`：3 个 `trajectory.jsonl`（1.77 MB），只能用于 transcript 估算，无精确 usage。
- 豆包工作 `.sessions`：44 个 `trajectory.jsonl`，有 assistant 记录但没有 usage/时间戳字段；仅可用于估算。
- `saman_shell_db_storage`（豆包工作当前活跃 LevelDB）：解析 343 个 JSON 值，其中 9 个字符串值包含字面量 `context_window_usage`，逐层结构检查均为工具 command/input/result 文本引用（历史命令输出），**没有结构化 `context_window_usage` 字段，也没有 `mainTaskDataMap`**；不能作为用量源。
- `Tea` 目录不存在；未读取 `sdk_storage` 日志正文（隐私最小化），无已验证的结构化用量来源。
- 结论：**当前本机没有第二个可靠、合规、结构化的用量来源**；transcript 只能估算，不能替代精确输入或验证输出准确率。

## 5. 真实样本与验证能力评估

### 5.1 已获得的真实样本

- **精确输入**：21 个调用 / 2 个会话 / 439 条原始快照；输入 2,642,033 tokens；均有 `create_time`，跨 2026-10-07 与 2026-10-19 两天；可验证解码、去重、字段拆分、时间转换、会话匹配。
- **精确输出**：**0 条**。本地任何 store/轨迹均无输出 token 账本；无法获得输出真值。
- **当前版本活跃样本**：**0 条**可用精确 usage（最新 12 月的 44 个轨迹/当前 chat store 均无结构化 usage）。
- **对照估算试算**（只读、隔离、临时输出，不写生产账本）：对匹配的 2 个会话/2 条 trajectory 运行上游 `parseDoubaoIncremental` 估算模式，得到 128 条 assistant transcript 行、估算输入 7,738,207、估算输出 108,148、2 个半小时桶；与保留的 21 个精确调用/2,642,033 输入相比为 **2.9289×**。这不是严格误差率（128 个 assistant turn 与 21 个保留调用覆盖范围不同），但实证说明：旧会话存在保留窗口差异，上游 authority 规则会把此类会话判为 estimate 优先（`128 > 2×21`），此时精确输入不会被采用。

### 5.2 能否获得足以验证统计正确性的样本

- 足以验证：**最小精确输入采集链路**（解码、字段语义、去重、会话关联、时间范围）可以在真实历史数据上跑通，已由 D04 隔离探针验证。
- 不足以验证：
  - 当前版本/当前活跃会话的精确字段是否持续产生（当前样本为 10 月历史）；
  - 输出估算准确度（无任何精确输出样本/官方账单对照）；
  - 多代理、工具调用密集、重复 bucket、跨 store 重复会话、压缩/重启/长历史下的覆盖率与去重正确性（本轮仅 2 会话、单一 `Agent-GeneralTask`、无跨店重复）；
  - macOS 路径/命名/文件锁行为。

## 6. D02 结论与阻断

- **不是“本机没有任何豆包用量数据”**：豆包工作 2.41.19 的历史 `doubaowork-launcher/text-picker` store 存在真实的 21 个精确输入调用，可验证最小采集链。
- **上游默认实现无法覆盖本机真实数据**：产品/store 命名硬编码不匹配，且当前活跃 store 无精确 usage；`general-agent-cot` 不存在。
- **正式产品准入仍存在证据缺口**：缺少当前版本活跃会话精确样本、缺少输出真值、缺少跨平台/多代理样本，不能宣称已完成可靠完整统计；按 D04 条件先做隔离原型，不接入正式产品。
- 隐私边界：本轮只输出聚合数值与字段结构，未提取/落盘/上传任何消息正文、提示词或凭据；临时对比队列文件在系统临时目录生成并随即删除，未写入项目或 GitHub。

## 7. 本机证据索引

| 项 | 值 |
|---|---|
| 证据 JSON | `evidence/local-audit-2026-12-18.json` |
| 只读探针脚本 | `prototype/doubao-readonly-probe.cjs` |
| 上游探针来源 | `ad35042905c69456518349bc7cc827589a5d3de3` `src/lib/doubao-idb.js` |
| 跨店去重总数 | 21 calls / 2 conversations / 3 sessions / 2,642,033 input tokens |
| 时间范围（UTC） | 2026-10-07T16:32:54.623Z – 2026-10-19T22:20:18.248Z |
| 经典/工作 store 结构 | `chatTaskDataMap` vs `mainTaskDataMap`（仅 launcher/text-picker 有 usage） |
| 轨迹元数据 | 豆包工作 30 会话目录、44 trajectories、77,725,891 bytes、最新 2026-12-18T17:32:29+08:00 |
| 隐私 | 只读；无正文/ID/凭据输出、无上传、无修改 |