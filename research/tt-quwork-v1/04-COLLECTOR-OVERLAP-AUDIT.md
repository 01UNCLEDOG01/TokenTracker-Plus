# 04｜COLLECTOR OVERLAP AUDIT（W01-L01 现有采集器重叠调查）

审查基线：`D:\TokenTrackerPlus\repo` @ `d5c4c83b57bcb03dee2bb3d6adb6239ebebe9b2e`；生产安装版 1.59.0（`a93899c`，自带 EmbeddedServer 中检索 `qurwork` 命中 0）。

## 1. 源码路径审计

| 模块/函数 | 实际行为 | 是否覆盖 QuWork |
| --- | --- | --- |
| `src/lib/rollout/adapters/dsh.js` `resolveDshHome()`（61-68 行） | 优先 `TOKENTRACKER_DSH_HOME` → `DSH_HOME` → `os.homedir()/.dsh`；**只有一个默认根** | **否**。QuWork 数据在 `~/.qurwork-desktop-dsh/.dsh`，不在候选内 |
| 同文件 `resolveDshHomes()`（74-100 行） | Win32 下在 `~/.dsh` 与 WSL `~/.dsh` 之间解析；环境变量覆盖时只返回显式根 | **否**（仍不包含 QuWork 根） |
| 同文件 `DSH_SESSION_LOG_PATTERN` / `isDshSessionLogName()`（102-106 行） | `/^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/` | **文件名匹配为 true**：`session.v4.jsonl.zstd` 符合模式 |
| 同文件 `resolveDshSessionFiles()`（116-171 行） | 遍历 `<dshHome>/sessions/<project>/<session>/`，每会话选一个日志（多文件时按 mtime/版本/zstd 择一） | 只要根正确即可发现；默认根下发现 0 个 QuWork 文件 |
| 同文件 `normalizeDshModelName()`（459-465 行） | 仅去掉 provider 前缀并 trim；**无别名映射** | 返回 `deepseek-flash` 原样；不会取 `responseModel`（`deepseek-v4-1-flash-261214`） |
| 同文件 `dshUsageToTotals()`（470-491 行） | `input_tokens=inputTokens`，`cached_input_tokens=cacheReadTokens`，`cache_creation_input_tokens=cacheWriteTokens`，`output_tokens=outputTokens`，`reasoning_output_tokens=reasoningTokens`，`total_tokens=输入+输出+cacheRead+cacheWrite+reasoning` | **与 QuWork usage 契约完全兼容**（119 条逐项验证，见 05） |
| 同文件 `extractDshSessionUsage()`（611-692 行） | 从 `assistant/message`（及 `message/assistant`）的 `data.usage` 取数；模型取 `data.message.source.model`，回退 `request/header.config.model`；以每文件 `lastSeq` 水位去重 | 兼容；但默认不被调用到 QuWork 文件 |
| `rollout.js` `createDshAdapter` / `parseDshIncremental`（19164-19171；导出 19555） | DSH 增量解析，队列 source=`dsh`；半小时间桶；项目 pass 用 cwd | 兼容；仅发现层缺失 |
| `commands/sync.js`（2137-2164 行） | `resolveDshSessionFiles(process.env)` → `parseDshIncremental`；sourceKey `dsh` | 默认只解析到 `~/.dsh` 的 151 个文件 |
| `rollout.js` `resolveWorkbuddyHome(s)`（12041-12113 行） | 根固定为 `~/.workbuddy` 与 `~/.workbuddy-ai`（或 `WORKBUDDY_HOME`/`WORKBUDDY_AI_HOME`），不识别 QuWork | **否** |
| `rollout.js` `collectWorkbuddyFilesForHome()` / `resolveWorkbuddyProjectFiles*()`（12116-12213 行） | 只递归 `<workbuddyHome>/projects/**/*.jsonl` 与 `<workbuddyHome>/traces/**/trace_*.json` | **否**（不扫描 `.qurwork-desktop-dsh`；也不读 `.zstd`） |
| `rollout.js` `workbuddyUsageFromRawUsage()`（11979-12039 行） | 只识别 `providerData.rawUsage` 的 OpenAI/Anthropic 形态（`prompt_tokens`/`completion_tokens`/cache 明细），带 `credit` 字段 | **否**：QuWork 事件无 `providerData.rawUsage`，为 DSH `data.usage` |
| `rollout.js` `parseWorkbuddyIncremental()`（12316 起） | 逐行按 WorkBuddy 记录结构聚合，去重见 `seenIds`；JSONL 优先、trace 兜底；SQLite `session_usage` 仅上下文，不作 Token | **否**（隔离测试 0 条，见 05） |
| `rollout.js` `workbuddySqliteUsageSnapshot()`（12216 起） | 仅当未来 WorkBuddy SQLite 出现显式 token 列才消费；QuWork 应用库无用量表 | **否** |
| `src/lib/scan-roots.js` | 额外扫描根仅支持 `PROVIDERS = { codex: CODEX_HOME, claude: CLAUDE_CONFIG_DIR }`（36-40、163-202 行）；`config.scanRoots` 只认 codex/claude | **否**：DSH 不在此配置体系，QuWork 更无法通过 `scanRoots` 加入 |
| `src/lib/install-resolver.js` | 处理 Codex/Claude/ZCode/MiMo 等安装路径解析；不含 DSH、WorkBuddy、QuWork | **否** |
| `src/commands/sync.js`（3113-3185 行） | `workbuddy` 与 `workbuddy-ai` 各自调用 `parseWorkbuddyIncremental`，source 分别为 `workbuddy`/`workbuddy-ai` | **否** |
| 安装版 `D:\TokenTrackerPlus\app\EmbeddedServer\tokentracker\` | 只读字符串检索 `qurwork`/`.qurwork` 命中 0 | **否** |

## 2. 运行态发现覆盖（只读实测）

在真实环境调用现有导出函数：

| 检查 | 结果 |
| --- | --- |
| `resolveDshHomes(process.env)` | `["<USERPROFILE>\\.dsh"]`（只有 1 个根） |
| `await resolveDshSessionFiles(process.env)` | **151** 个文件；路径含 `qurwork` 的 **0** 个 |
| `resolveWorkbuddyHomes(process.env)` | `["<USERPROFILE>\\.workbuddy", "<USERPROFILE>\\.workbuddy-ai"]` |
| `resolveWorkbuddyProjectFilesAll(process.env)` | **444** 个条目；路径含 `qurwork` 的 **0** 个 |
| `DSH_HOME` / `TOKENTRACKER_DSH_HOME` / `WORKBUDDY_HOME` | 均未设置 |
| 目录链接属性 | `~/.dsh`、`~/.qurwork-desktop-dsh`、`~/.qurwork-desktop-dsh/.dsh`、`~/.workbuddy`、`~/.workbuddy-ai` 均非 symlink/junction（`LinkType` 为空） |
| 指向 QuWork 根做显式覆盖：`resolveDshSessionFiles({...env, DSH_HOME: '~/.qurwork-desktop-dsh/.dsh'})` | 返回 **3** 个文件（2 个 seed + QW-MAIN-01），说明只差**发现层根路径**，文件名/目录布局已兼容 |
| 生产游标 `cursor-store-v2`（只读；核查期间生产同步持续轮转 generation） | 初次读取 `gen-1797440928959-ef2e2778`（`updatedAt=17:08:40Z`），最终读取 `manifest.current=gen-1797441655769-9d6f0278`（`manifest.updatedAt=2026-12-16T17:20:57.261Z`，`dsh.updatedAt=17:18:29.828Z`）：两次均为 `cursors.dsh.files` 追踪 **151** 个文件、含 `qurwork` 路径 **0** 个、不含 QW-MAIN-01。轮转由安装版既有同步写入，非本任务写入 |

## 3. 目录别名 / 软链接 / 镜像 / 重复采集可能性

1. **当前无重叠**：`~/.dsh` 与 `~/.qurwork-desktop-dsh/.dsh` 是互不嵌套的真实目录，文件 inode/路径集合不相交；QuWork 没有把会话镜像到 `~/.dsh`（`~/.dsh/sessions` 中 151 个文件均与 QuWork 3 个会话无关）。WorkBuddy 根与 QuWork 无交集。
2. **潜在路径重叠（未来实现必须防）**：
   - 若用户/环境设置 `DSH_HOME=~/.qurwork-desktop-dsh/.dsh`，现有 `dsh` 采集器会直接扫到 QuWork 日志并以 source=`dsh` 计入；如果 W02 再新增 `quwork` source 且同时扫描，**同一日志会被双记**。
   - 若未来用户把 QuWork 会话目录做成 junction/复制到 `~/.dsh/sessions`，按文件路径去重不够，需要会话级/事件级去重。
3. **不应按模型名称归属**：生产 queue 历史上存在 `source: dsh/zcode/claude` + `model: deepseek-flash` 的既有行（最近 2026-12-10），同一窗口还存在 `workbuddy` 的 `deepseek-v4.1-flash` 行；QuWork 逻辑模型同为 `deepseek-flash`，但路由后 `responseModel=deepseek-v4-1-flash-261214`。仅凭模型名判工具归属会误判/重复。
4. **事件级去重建议**：采用 `(sessionId, seq, responseId)` 或 `(sessionId, responseId)` 作为跨根去重键（responseId 为每次调用唯一）；现有 per-file `lastSeq` 保留，用于文件内增量。如果同一会话文件在两个根 realpath 相同，先按 realpath 去重；不同 realpath 但 `sessionId` 相同，按贡献账本择一，避免镜像双计。
5. **无“已采集未展示”的可能**：生产 queue.jsonl 全文检索 `qurwork`、QW-MAIN-01 session id 均 0 命中；`cursor-store-v2`、`queue-state.json`、`session.queue.jsonl`、`session-index / snapshot.json` 等受检 tracker 文件也无 QuWork/session id 文本命中（见 05）。因此不是前端未展示，而是上游未发现。

## 4. 模型归一化与展示口径（现状）

- `normalizeDshModelName` 只做去前缀；QuWork 日志可提供两个模型标识：
  - 逻辑模型（现有解析器采用）：`message.source.model = deepseek-flash`
  - 路由后实际模型（现有解析器忽略）：`message.source.replayState.response.responseModel = deepseek-v4-1-flash-261214`
- 现有代码库 `src/` 内无针对 `deepseek-flash` 的硬编码别名表；W02 若需要价格/展示归并，必须建立显式映射表并记录依据，不能仅凭模型名推断来源。建议队列继续保留原始逻辑模型名，另在可扩展字段/展示层保留 `responseModel`，或至少在报告中披露映射。