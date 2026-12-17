# TT-QUWORK-V1｜W02–W03 联合研发交付报告

- 分支：`feat/tt-quwork-v1`
- 隔离工作树：`D:\TokenTrackerPlus\worktrees\tt-quwork-v1`
- 初始基线：`d5c4c83b57bcb03dee2bb3d6adb6239ebebe9b2e`
- 合并前最新 `origin/main`：`6bc84ccb705e998d7dbcd9b14b75d84f352e3733`（2026-12-17 02:49:14 +0800，含 TT-ENG-V1 模块化批次）
- 集成提交：`b41b9ce89`（QuWork 实现）→ `8218279d1`（合并最新 origin/main，仅 `src/lib/rollout.js` 需手工重挂载 QuWork facade）
- 冻结标识：`TT-QUWORK-V1-W02-W03-FREEZE-20261217T0320Z`（详见本目录 `FREEZE.json` / `SHA256SUMS.txt`）

## 1. 基线、现场保护与资产冻结

1. 已回读 `D:\TokenTrackerPlus\research\tt-quwork-v1\` 冻结资产：`FREEZE.json`、`SHA256SUMS.txt`（校验 mismatches=0）及样本哈希；将 31 个脱敏研究文件导入工作树 `research/tt-quwork-v1/`，用户目录路径脱敏为 `<USERPROFILE>`/`<USER>`，并生成 `SHA256SUMS.git-import.txt`。
2. 原仓库 `D:\TokenTrackerPlus\repo` 仅有任务前已有的 `M AGENTS.md`，本次未触碰；其他 worktree 未触碰；生产账本/游标/配置未被本任务写入。
3. 最终只读复核生产状态：`queue.jsonl` 16,198 行（核查期间其他工具后台同步从 16,184 增至 16,198），`source=quwork` 行数为 **0**；`cursors.json` 无 `quwork` 段；`cursors.dsh.files` 中 QuWork 路径计数 **0**。
4. 所有隔离运行均使用独立 `TOKENTRACKER_HOME` / `QUWORK_DSH_HOME`；隔离 `sync` 显示 `Uploaded: skipped (no device token)`，未触发云端上传。
5. 最终门禁发现远端 main 已从 `d5c4c83b` 前进到 `6bc84ccb`（TT-ENG-V1 E3-A.2 大规模模块化等 32 个文件变更）。已执行 `git merge origin/main`：自动合并 `src/commands/init.js`，手工将 QuWork facade 重新挂载进重构后的 `src/lib/rollout.js`（仅此一个冲突文件），合并后重新跑完整核心回归与校验。

## 2. W02-B/W02-C 架构、发现、游标与去重

### 2.1 架构设计

- 新增 `src/lib/rollout/core/dsh-core.js`：抽取并共享 DeepSeek Harness 日志解析内核（多 frame zstd 解码、`seq` 水位、`assistant/message` usage 解析、逐会话贡献账本、替换/截断校验、模型路由采集、session 文件收集）。DSH 与 QuWork 共用该内核，未复制整套解析器。
- `src/lib/rollout/adapters/dsh.js`：仅保留 DSH 数据根解析/排除逻辑并重导出共享内核，原有导出接口与默认行为兼容。
- 新增 `src/lib/rollout/core/quwork-paths.js`：QuWork 数据根发现与 Windows 路径规范化（`realpath`、大小写折叠、父子目录嵌套折叠、同一物理目录去重）。
- 新增 `src/lib/rollout/adapters/quwork.js`：独立 `source="quwork"`、`displayName="QuWork"`、`cursorKey="quwork"`；`quworkUsageToTotals` 映射；`createQuWorkAdapter` 生成 `parseQuWorkIncremental`；会话命名空间为 `${canonicalRoot}\0${sessionId}`；cursor 保留 `modelRoutes { sourceModels, responseModels }`。
- 外围接入：`sync.js` 注册并执行 QuWork 解析；`status.js` 报告 QuWork homes/files/状态；`init.js` 工具列表加入 `QuWork`（60 项）；`session-analytics.js` 参数化 DSH/QuWork 数据源读取；`terminal-sources.js` 将 `quwork` 归入非终端源；`test/helpers/with-home.js` 清理 QuWork 环境变量。

### 2.2 数据源发现与归属规则

- 默认仅发现已验证的 Windows 根：`~/.qurwork-desktop-dsh/.dsh/sessions`；覆盖变量 `TOKENTRACKER_QUWORK_HOME` / `QUWORK_DSH_HOME`（显式根优先，可多根去重）。
- 路径统一 `realpath` 规范化，Windows 使用大小写不敏感键；同一物理目录的多个入口只保留一次；父子嵌套 data root 折叠到最外层根。
- DSH 默认发现按 canonical sessions root 排除 QuWork 根：即使把 `DSH_HOME` 指向 QuWork 根，`resolveDshSessionFiles` 也返回 `[]`；不依赖模型名判定工具归属。
- 先确定唯一数据源及 canonical root，再在 `${canonicalRoot}\0${sessionId}` 命名空间内去重；同一 session ID 出现在两个数据根时视为两个独立会话，不折叠、不全局以 `sessionId+seq` 去重。
- 历史 DSH 兼容：若未来发现 DSH 旧记录可能来自 QuWork，仅生成审计证据/迁移建议，不自动删除、重标或冲销历史。

### 2.3 游标、去重、追加/截断/损坏恢复

- 每文件游标记录 `inode/size/mtime/lastSeq/contributions/modelRoutes`；`queuedKey` 防止同一桶内容未变时重复写队列。
- 追加：按 `lastSeq` 水位只聚合新增事件；同桶以追加式绝对快照行覆盖（下游按 source/model/hour 取最新行）。
- 多 frame ZSTD：逐 frame 解码；未完整写入的尾部 frame 不推进水位，等待补全后仅聚合新事件。
- 截断/重写：文件变小/身份变化触发全量重解析，仅在候选贡献可覆盖旧贡献时替换并扣减旧贡献；否则标记 `deferredMigrations`，保留旧贡献，避免重复或丢失。
- 重启恢复：游标持久化在状态 JSON；进程重启后相同游标重复扫描 `eventsAggregated=0`；从空游标全量重建与增量结果一致。
- 模型路由：队列 `model` 保留 `message.source.model`（`deepseek-flash`），cursor 保存 `sourceModels:["deepseek-flash"]`、`responseModels:["deepseek-v4-1-flash-261214"]`，展示归一化不丢失原始路由信息。

## 3. 字段语义矩阵（来自冻结研究契约，实现已按此映射）

| 字段 | 真实位置 | 语义 | 状态 |
| --- | --- | --- | --- |
| 输入 Token | `data.usage.inputTokens` | 非缓存输入（uncached） | VERIFIED |
| 输出 Token | `data.usage.outputTokens` | 单次调用输出，包含推理子集 | VERIFIED |
| 缓存读取 | `data.usage.cacheReadTokens` | 独立列，119/119 存在 | VERIFIED |
| 缓存写入 | `data.usage.cacheWriteTokens` | 本机样本未出现；解析器按可选字段转发 | NOT_AVAILABLE（样本）/ schema PARTIAL |
| 推理 Token | `data.usage.reasoningTokens` | 本机无独立字段，包含于输出；不重复计入 output | PARTIAL |
| 总 Token | `data.usage.totalTokens` | 单次调用增量，`input+output+cacheRead(+cacheWrite)`；非累计快照 | VERIFIED |
| 实际模型 | `message.source.model` / `replayState.response.responseModel` | 逻辑模型与路由模型同时保留 | VERIFIED |
| 请求 ID | `response.responseId` | 单次请求唯一标识 | VERIFIED |
| 会话 ID | `header.id` | 会话标识 | VERIFIED |
| 事件序列 | 顶层 `seq` | 单调递增，用于水位去重 | VERIFIED |
| 主代理/子代理 | `delegationDepth` 等 | 仅验证主代理会话；子代理日志结构未验证 | PARTIAL |
| 后台任务 | `job/registered` / `job/settled` | 有 job 元数据，无 job 级 Token 归因 | PARTIAL |
| 项目/工作目录 | `header.cwd` | 项目归因键 | VERIFIED |
| 时间戳 | 顶层 `time` | epoch ms，用于半小时桶 | VERIFIED |
| 积分消耗 | 无字段 | 日志只有 Token，无 credits/cost | NOT_AVAILABLE / UNKNOWN |

实现结论：`reasoningTokens` 作为 `outputTokens` 子集处理（`min(reasoning, output)`，不重复加总）；`cacheWriteTokens` 仅在有值时计入 `total_tokens`；零用量 seed 会话不产生队列事件；投影缓存 `tokenUsage` 累计快照不作为独立用量事件。

## 4. 黄金样本逐字段对账（W02-D）

冻结样本：`research/tt-quwork-v1/samples/quwork-main-session/session.v4.jsonl.zstd`（SHA256 `3cbb6f2b...8c379c`）。测试 `test/quwork.test.js` 10 项全部 PASS。

| 项目 | 黄金基线 | 新采集器输出 | 一致性 |
| --- | ---: | ---: | --- |
| 用量事件数 | 119 | 119 | 一致 |
| 非缓存输入 | 143,267 | 143,267 | 一致 |
| 输出 | 54,038 | 54,038 | 一致 |
| 缓存读取 | 17,408,768 | 17,408,768 | 一致 |
| 缓存写入 | 0 | 0 | 一致 |
| 推理 | 0 | 0 | 一致 |
| 总量 | 17,606,073 | 17,606,073 | 一致 |
| 模型 / 路由 | deepseek-flash / deepseek-v4-1-flash-261214 | 同左（modelRoutes 保留） | 一致 |

| hour_start (UTC) | 事件 | input | output | cacheRead | total |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2026-12-16T16:30:00.000Z | 87 | 127,670 | 35,354 | 11,231,488 | 11,394,512 |
| 2026-12-16T17:00:00.000Z | 32 | 15,597 | 18,684 | 6,177,280 | 6,211,561 |

验证覆盖：首次扫描（1 文件、119 事件、2 桶）→ 重复扫描（0 事件/0 桶/队列字节不变）→ JSON 游标重启复扫（0 事件）→ 空游标全量重建（与增量逐字段一致）→ 两个零用量 seed 不产生事件。

## 5. 真实增量与异常恢复验证（W02-D）

1. **真实客户端自然增量（未发起任何付费请求）**：只读观察 QuWork 主会话文件从冻结基线 610,909 B / mtime `2026-12-16T17:03:57.042Z` / 119 事件，自然增长到 1,643,643 B / mtime `2026-12-16T19:09:59Z` / 281 事件（maxSeq 2038），`deepseek-flash` / `deepseek-v4-1-flash-261214` 不变。
2. **隔离实时采集**：在独立 `TOKENTRACKER_HOME` 下首扫 3 文件：`eventsAggregated=281`，5 个半小时桶，四列合计 287,967 / 187,842 / 74,309,248 / 74,785,057；约 49 秒后复扫：`eventsAggregated=0, bucketsQueued=0`，队列字节不变。
3. **真实追加回放**：隔离环境先载入 119 事件基线（仅临时对齐 session id），再替换为当前真实 1,643,643 B 文件：`eventsAggregated=162, bucketsQueued=3`，新增 3 个桶（18:00 71 事件 / 70,322 / 54,149 / 19,516,416 / 19,640,887；18:30 73 / 68,439 / 66,664 / 29,030,528 / 29,165,631；19:00 18 / 5,939 / 12,991 / 8,353,536 / 8,372,466），最新桶合计 281 事件 / 74,785,057 与真实文件独立解析完全一致；再次扫描 0 新增。
4. **异常恢复测试**：`test/quwork.test.js` 覆盖多 frame 追加、截断尾部 frame 等待补全、截断重写替换旧贡献、替换掉旧用量时 defer 保留旧贡献、跨根 sessionId 冲突命名空间、DSH/WorkBuddy 隔离等，全部 PASS。

## 6. 回归与质量门禁

### 6.1 后端定向回归（合并最新 main 后最终结果）

- 38 个测试文件，`756 tests / 751 pass / 0 fail / 5 skipped`。5 个 skipped 均为 Windows 平台不支持目录符号链接/权限位语义的既有 SKIP（非 ENV，不计 PASS）。
- 覆盖：QuWork、DSH（`deepseek-harness`、迁移、状态、项目用量、session-analytics）、WorkBuddy 家族、统一同步 `sync-workbuddy*`、`rollout-*`（含 TT-ENG-V1 新增 `rollout-e3a2-*`）、`scan-roots*`、`install-resolver`、`discovery-metadata`、`status`、`provider-status`、`session-sources`/`sessions-response`、`terminal-sources`、`model-breakdown`、`pricing`/`routed-model-pricing`、`source-*`、`init-*`、`telemetry`、队列重写/压缩。
- QuWork 专项：`test/quwork.test.js` 10/10 PASS。

### 6.2 Dashboard 回归与构建

- `vitest` 全量：176 文件 / 1566 tests；首次并行运行 1565 pass / 1 fail（`LeaderboardPage.test.jsx` 一个时序敏感用例，与本任务无关）；该文件单独重跑 19/19 PASS，确认为高并发下的既有时序抖动。
- QuWork 相关 Dashboard 定向：8 文件 / 165 tests 全部 PASS（ProviderIcon、provider-display、SessionsPage、UsageOverview、model-breakdown、sessions-insights 等）。
- `tsc --noEmit` PASS；`eslint src/**/*.{js,jsx,ts,tsx}` PASS；`vite build` PASS（dashboard fingerprint `1e358884917256d6…`）。
- 校验脚本：`validate:copy`、`validate:locale`、`validate:guardrails`、`validate:ui-hardcode`、`validate:readme`、`validate:docs` 全部 PASS；`validate:fast` 仅 `validate:about` 失败：GitHub 仓库 About 远端元数据仍写 59 tools（本地 surfaces 已是 60 并在 sync），需有权限者 PATCH GitHub About，记为 ENV。

## 7. Dashboard 真实渲染截图与账本对账

- 隔离账本：在临时目录将冻结样本按真实目录结构放入 `QUWORK_DSH_HOME`，运行 `node bin/tracker.js sync --source=quwork`（独立 `TOKENTRACKER_HOME`，无 device token、未上传），隔离 `queue.jsonl` 中 QuWork 恰好 2 行，数值与黄金桶完全一致。
- 使用构建后的真实 Dashboard（`node bin/tracker.js serve --no-sync --no-open --port 7691`，指向该隔离账本）真实渲染并截屏：
  - `screenshots/dashboard-overview.png`：总览工具卡独立显示 `QuWork 0.13% · 1 个模型`，官方托盘图标正常。
  - `screenshots/dashboard-quwork-tool.png`：选中 QuWork 后显示 `17.6M`、`143.3K` 输入、`54K` 输出、`17.4M` 缓存、推理 `0`、`119 个请求`、模型 `deepseek-flash`；并显示中文提示：Token 来自本地日志实测、美元金额是 API 参考估算、**不代表 QuWork 积分扣费**、真实积分保持未知。
  - `screenshots/sessions-quwork-filter.png`：`/sessions?source=quwork` 过滤器显示 QuWork 1 个会话、17.6M。
- 对账：界面显示与隔离账本逐项一致（17.6M=17,606,073；143.3K=143,267；54K=54,038；17.4M=17,408,768；119=119）；QuWork 成本仅展示参考估算（总览 $0.10 / 会话 $0.21 为现有模型价格估算的不同视图口径），均非 QuWork 实际扣费，实际积分/人民币成本保持 UNKNOWN。

## 8. W04/W05 剩余研究事项

- W04 额度：公开资料仅见官网积分套餐/注册 1000 积分/邀请 1000 积分；未验证到官方用量 API 或官方导出；客户端窗口不可见，账户套餐、余额、免费额度、重置周期、历史消费均 `UNKNOWN`，自动额度采集 `NOT_AVAILABLE`。继续禁止凭据提取或未公开账户接口。
- W05 云端/跨设备：`source=quwork` 沿用现有 queue 行 schema，隔离同步未测试真实云端上传/迁移；跨设备按现有 source/model/hour 聚合语义合并，未执行生产云端兼容性或账务改写测试。

## 9. ENV、风险、未验证能力与待授权事项

| 编号 | 类型 | 内容 |
| --- | --- | --- |
| ENV-01 | ENV | QuWork 客户端窗口未暴露给 GUI 工具，账户/积分界面不可读 → 额度字段 UNKNOWN |
| ENV-02 | ENV | 无合法官方积分用量 API/导出 → 自动额度采集 NOT_AVAILABLE |
| ENV-03 | ENV | GitHub About 远端仍为 59 tools，导致 `validate:fast` 的 `validate:about` 失败；需授权 PATCH GitHub About |
| ENV-04 | ENV | macOS QuWork 路径、子代理/后台任务独立用量结构未验证，未假定支持 |
| ENV-05 | 待授权 | 未经授权发起额外真实付费模型请求；本次改用站主现有会话自然增量完成验证；若需主动增量试验仍需授权 |
| RISK-01 | 风险 | Dashboard 参考美元估算在总览与会话视图口径不同（$0.10/$0.21），已明确标注为 API 参考估算、非 QuWork 实际扣费；W04 可统一估算口径 |
| RISK-02 | 风险 | 本机主会话存在 `session/title-llm-request` 无 usage 事件，标题生成调用是否计入 QuWork 积分未证实 |
| RISK-03 | 风险 | 旧版本若曾把 QuWork 根通过 `DSH_HOME` 接入 DSH，升级后 DSH 排除 QuWork 根可能造成历史归属差异；本实现仅审计、不自动改写生产历史 |

## 10. 变更文件清单

新增：
- `src/lib/rollout/core/dsh-core.js`
- `src/lib/rollout/core/quwork-paths.js`
- `src/lib/rollout/adapters/quwork.js`
- `test/quwork.test.js`
- `dashboard/public/brand-logos/quwork.ico`
- `research/tt-quwork-v1/`（31 个脱敏研究资产 + `SHA256SUMS.git-import.txt`）
- `research/tt-quwork-v1/w02-w03/`（本报告、证据 JSON、截图、冻结清单）

修改：
- `src/lib/rollout/adapters/dsh.js`（轻量适配层 + 排除 QuWork 根 + 重导出共享内核）
- `src/lib/rollout.js`（QuWork facade 导入/实例/导出，已适配最新模块化 main）
- `src/commands/sync.js`、`src/commands/status.js`、`src/commands/init.js`
- `src/lib/session-analytics.js`、`src/lib/terminal-sources.js`
- `test/helpers/with-home.js`
- `package.json`（描述 59→60 tools）
- Dashboard：`ProviderIcon.jsx`、`provider-display.js/.test.js`、`session-source-labels.js`、`sessions-insights.js`、`SessionsPage.jsx`、`UsageOverview.jsx`、`copy.csv`、`i18n/zh/core.json`、`i18n/zh-TW/core.json`、`agent-logos.js`、`dashboard/index.html`、`dashboard/public/llms.txt`
- 六语 README：`README.md`、`README.en.md`、`README.zh-TW.md`、`README.ja.md`、`README.ko.md`、`README.pt-BR.md`

## 11. 独立复现方式

```powershell
# 1) QuWork 专项（含黄金样本逐字段、append/torn/rewrite、隔离）
cd D:\TokenTrackerPlus\worktrees\tt-quwork-v1
node --test test\quwork.test.js

# 2) 核心定向回归
node --test test\deepseek-harness.test.js test\deepseek-harness-migration.test.js test\deepseek-status.test.js test\dsh-project-usage.test.js test\session-analytics-dsh.test.js test\workbuddy-ai.test.js test\workbuddy-homes.test.js test\workbuddy-project-usage.test.js test\workbuddy-trace-file-race.test.js test\sync-workbuddy.test.js test\sync-workbuddy-repair.test.js test\session-analytics-workbuddy.test.js test\rollout-parser.test.js test\rollout-modular-parity.test.js test\rollout-cursor-durability.test.js test\rollout-e3a-behavioral-parity.test.js test\rollout-e3a2-behavioral-parity.test.js test\rollout-e3a2-default-deps.test.js test\scan-roots.test.js test\scan-roots-sync.test.js test\install-resolver.test.js test\discovery-metadata.test.js test\status.test.js test\provider-status.test.js test\session-sources-extended.test.js test\sessions-response.test.js test\terminal-sources.test.js test\model-breakdown.test.js test\pricing.test.js test\routed-model-pricing.test.js test\source-usage-gap.test.js test\source-metadata.test.js test\init-banner.test.js test\init-dry-run.test.js test\telemetry.test.js test\queue-stream-rewrite.test.js test\usage-queue-compaction.test.js

# 3) Dashboard
cd dashboard; npm test; npx tsc --noEmit; npx eslint "src/**/*.{js,jsx,ts,tsx}"; npm run build
```

## 12. 停止点声明

本交付止于 W02–W03 联合候选冻结点。未合并 main、未正式发布、未修改生产账本/游标、未启动 W06、未发起真实付费模型请求或消耗 QuWork 积分；交 ChatGPT 总控独立复审及下一阶段裁定。