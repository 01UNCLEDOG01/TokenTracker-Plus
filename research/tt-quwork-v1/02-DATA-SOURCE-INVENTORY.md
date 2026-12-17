# 02｜DATA SOURCE INVENTORY（W00-L03 数据面盘点）

> 所有路径为只读核实。样本中的真实 session ID 一律以别名表示；原始文件 SHA256 记录在 `isolated-reconcile/reconciliation.json`。

## 1. QuWork 内嵌 DSH 数据根：`<USERPROFILE>\.qurwork-desktop-dsh\.dsh`

### 1.1 顶层结构

| 条目 | 类型 | 与用量关系 |
| --- | --- | --- |
| `sessions/` | 目录 | **权威源**：3 个 DSH v4 会话日志 |
| `storages/session_projcache/sessions/*.json` | 派生投影缓存 | 含累计 `tokenUsage` 快照（仅用于交叉核对，不是独立记录源） |
| `storages/qurwork-session-search/index.db` | SQLite + FTS5 | 会话文本搜索索引；**无 usage 表** |
| `profiles/web/` | 目录 | DSH web profile 与插件包（`qurwork-dsh-bridge`、`qurwork-session-search` 等） |
| `attachments/`、`trash/sessions/` | 目录 | 本机为空/无待处理会话；`trash` 仅有 `.purging`/`.staging` 空目录 |
| `.credentials.yaml`、`settings.yaml.imported` 等 | 隐藏配置 | **未读取**（凭据/配置边界） |

### 1.2 会话日志（权威源）

| 别名 | 项目目录（DSH project key） | 大小 | 行数/事件数 | 用量事件 | 最后修改（UTC+8） | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| **QW-MAIN-01** | `--D-TokenTrackerPlus--` | 610,909 B | 843 行（1 header + 842 事件，seq 0..841） | **119** 条 `assistant/message` | 2026-12-17 01:03:57 | 真实研发会话（本次取证对象） |
| QW-SEED-01 | `--C-Users-<USER>-.qurwork-desktop-dsh-QuWork--` | 772 B | 10 行（9 事件） | 0 | 2026-12-17 00:45:57 | seed 会话，无用量的配置事件 |
| QW-SEED-02 | 同上 | 621 B | 7 行（6 事件） | 0 | 2026-12-17 00:42:55 | seed 会话，无用量 |

- 文件名：`session.v4.jsonl.zstd`（每个会话目录一个）。
- 压缩：zstd 容器；当前样本为单帧可正常解码（610,909 B → 1,918,458 B 明文）。现有 TT-Plus DSH 解码器已支持多帧拼接容器。
- 日志是 append-only 事件流；`seq` 单调递增（实测 0..841，无重复/逆序）。
- 写入时间范围（主会话）：首个用量事件 `2026-12-16T16:47:58.978Z`，最后一条 `2026-12-16T17:03:57.006Z`（本地 00:47:58–01:03:57）。

### 1.3 派生投影缓存（仅交叉核对）

`...\storages\session_projcache\sessions\session-<id>.json`（主会话文件 28,886 B，`record.formatVersion=4`）：

- `rows.tokenUsage`（`ver:2, seq:841`）是**会话累计快照**：
  - `val.totals`: `uncachedInputTokens=143267`、`outputTokens=54038`、`cacheReadTokens=17408768`、`cacheWriteTokens=0`
  - `val.last`: `turn=1, step=119`，`buckets` 为最后一次调用
- 与逐事件求和完全一致（见 05），证明 119 条事件无遗漏、无重复；但它属于派生缓存，不应用作采集源（可能随投影重建而重写）。
- `rows.contextPressure`（`surfaceTokens/contextWindow/pressureTokens/sampledSurfaceTokens`）、`rows.sessionStats`（`steps/turns/llmMs/...`）、`rows.tokenMeasurement`（`anchor.usage`）是**上下文/性能状态**，不是累计用量，禁止当作用量累计。
- `rows.subagentCatalog` 仅 `{ inheritedEventCount: 0 }`；`subagentTiming.descriptorSeen=false`；`rows.modelSelection.lastUsed = {provider:"qurwork", model:"deepseek-flash", reasoningEffort:"high"}`。
- `rows.turnOutline` 含对话文本（隐私），本次未复制到交付物。

### 1.4 只读 SQLite 结构核验

| 数据库 | 表 | 行数 | 结论 |
| --- | --- | --- | --- |
| `...\.dsh\storages\qurwork-session-search\index.db` | `docs`（doc_id, session_id, seq, event_type, event_time, surface, text, search_text） | 126 | 会话搜索文档；无 usage 字段/表 |
| 同上 | `docs_fts`（FTS5 虚表）及 `docs_fts_*` 辅助表 | — | 文本检索索引 |
| 同上 | `meta` | 1 | 元数据 |
| 同上 | `sessions`（session_id, source_revision, updated_at, indexed_at, doc_count, status） | 3 | 3 个会话（与日志数一致） |
| `%APPDATA%\qurwork-desktop\qurwork-desktop.sqlite` | `app_settings` | 1 | 应用设置 |
| 同上 | `auth_session` | 1 | **认证表，未读取内容、未查询行数据** |
| 同上 | `generic_upload_cache` | 0 | 上传缓存 |
| 同上 | `marketing_card_state` | 2 | 营销卡片状态 |
| 同上 | `onboarding_install_state` / `onboarding_state` | 1 / 1 | 引导状态 |
| 同上 | `schema_migrations` | 11 | 迁移记录 |

> 结论：QuWork 的应用 SQLite 与搜索索引均**不保存模型 Token 用量**；没有非敏感 SQLite 用量表可采。唯一结构化用量在 DSH 会话日志（及派生 `session_projcache`）。

### 1.5 日志目录

| 路径 | 观察 |
| --- | --- |
| `<USERPROFILE>\AppData\Roaming\qurwork-desktop\logs\main-2026-12-17.log` | 108,409 B，2026-12-17 01:16:33 更新；仅有 `main-*.log` 一个文件。检索 `dshHome|sessions|usage|credit|积分` 无命中（日志未记录用量明细） |
| `...\.dsh\logs` / `storages`（其他） | 无独立 usage/cost 日志 |

## 2. 其他数据根（确认边界，不是 QuWork）

| 根目录 | 内容摘要 | 与 QuWork 关系 |
| --- | --- | --- |
| `<USERPROFILE>\.dsh\` | 独立 DSH：151 个会话日志、`.dshw-usage.json`（47,379 B）、`.credentials.yaml`（**未读**）、`profiles`、`storages` 等 | 独立运行/历史数据；与 QuWork `.qurwork-desktop-dsh\.dsh` 无软链接、无共享文件（目录 inode 不同；会话集合不相交） |
| `<USERPROFILE>\.workbuddy\` | 186,401 文件；WorkBuddy CN 数据根 | 独立产品；TT-Plus `workbuddy` source 的来源 |
| `<USERPROFILE>\.workbuddy-ai\` | 211,679 文件；WorkBuddy AI 数据根 | 独立产品；TT-Plus `workbuddy-ai` source 的来源 |

## 3. 数据源优先级（采集建议）

1. **P0 权威增量源**：`~/.qurwork-desktop-dsh/.dsh/sessions/*/*/session.v4.jsonl.zstd` 中 `assistant/message` 的 `data.usage`。
2. **P2 校验/恢复辅助（非采集主源）**：`session_projcache` 的 `tokenUsage.val.totals`（只读校验累计值或日志损坏时对账；不作为队列输入）。
3. **不采集**：`qurwork-session-search/index.db`（文本，无用量）、`qurwork-desktop.sqlite`（含认证表，无用量）、`main-*.log`（无用量）、`attachments`、`trash` 空目录、`turnOutline` 会话文本。