# TT-DOUBAO-V1｜豆包桌面端用量采集与精度分级治理（研究阶段）

- 专项：TT-DOUBAO-V1｜豆包桌面端用量采集与精度分级治理
- 阶段：D01–D04 研究完成，**仅授权研究阶段，未授权正式产品集成**
- 研究分支：`research/tt-doubao-v1`（基于 `origin/main` `673555c50de35cf8c533910b1410292f6e72cec3`）
- 研究对象：`xiufengsun/TokenTracker` PR #1295 `feat(doubao): add opt-in Doubao desktop usage tracking`，head `ad35042905c69456518349bc7cc827589a5d3de3`（OPEN / `CHANGES_REQUESTED`）
- 本机只读审计时间：2026-12-18（Asia/Shanghai），Windows
- 研究结论状态：**D01–D04 完成；正式产品集成 HOLD — `BLOCKED — EVIDENCE GAP`**（研究阶段无阻断，但有活跃版本样本/输出真值/跨平台证据缺口）

## 报告索引

| 文档 | 内容 |
|---|---|
| [D01-upstream-implementation-analysis.md](D01-upstream-implementation-analysis.md) | 上游 TT #1295 架构、数据来源、`context_window_usage` 语义、估算误差、多轮/工具/子代理口径、增量/去重/历史/跨日、TTP 兼容性、隐私与性能、评审状态 |
| [D02-local-data-availability.md](D02-local-data-availability.md) | 本机经典豆包 2.34.6 与豆包工作 2.41.19 只读核验、真实 21 个精确输入调用证据、为何上游扫描不到、其他来源核查、样本充分性与阻断 |
| [D03-precision-grading-product-proposal.md](D03-precision-grading-product-proposal.md) | EXACT/ESTIMATED/PARTIAL/UNAVAILABLE 与既有 `usage_precision` 映射、组件级精度、首页总量与估算标识、缺失值/未知模型/未定价、防重复统计、验收清单（仅方案，不改代码） |
| [D04-prototype-and-acceptance-design.md](D04-prototype-and-acceptance-design.md) | 隔离只读原型说明与结果、已证实/未证实能力、数据源兼容性、实机验收条件、TT-DOUBAO-V2 后续工作包建议、重写而非整体吸收的技术裁定建议 |
| [prototype/doubao-readonly-probe.cjs](prototype/doubao-readonly-probe.cjs) | 默认关闭的研究用只读探针（显式 `--module`/`--store`，只输出聚合元数据，不写生产账本、不上传） |
| [evidence/local-audit-2026-12-18.json](evidence/local-audit-2026-12-18.json) | 脱敏证据 JSON：两应用版本/路径/store 元数据、跨店去重 21 calls、transcript 对比、其他来源、性能探针、隐私边界 |

## 核心结论摘要

1. **上游确实能解出豆包精确输入**，但仅限客户端上报的 `context_window_usage`（每调用输入上下文占用拆分，**不是服务端计费账单**，没有输出/缓存/推理 token）；输出只能按 transcript 字符估算，且无真值，误差不可量化。
2. **本机并非没有数据**：豆包工作桌面版 2.41.19 的 `chrome_doubaowork-launcher_0` 与 `chrome_doubaowork-text-picker_0` 存在真实历史精确输入数据（21 个调用、2 个会话、2,642,033 input tokens，UTC 2026-10-07 至 2026-10-19），0 解码错误；上游硬编码经典 `Doubao` / `chrome_doubao-*` / `.doubao` 路径与 store 白名单，故默认扫不到本机真实数据。
3. **经典豆包 2.34.6 不兼容**：store 用 `chatTaskDataMap` / `subAgentTaskDataMap`，无 `mainTaskDataMap` 与 `context_window_usage`，只能 transcript 估算（3 个 trajectory）。
4. **当前活跃版本精确数据未证实**：豆包工作 `.sessions` 有 30 会话、44 条 `trajectory.jsonl`（77.7 MB，最新 2026-12-18），但当前活跃 `chat_0` 无任务 usage 结构；精确样本均来自 10 月旧 store。无法证明当前版本活跃对话持续落盘精确字段。
5. **首轮真实对照**：匹配 2 个会话/2 条 trajectory，transcript 有 128 条 assistant 行、估算输入 7,738,207、输出 108,148；精确源仅保留 21 个调用、输入 2,642,033。二者覆盖轮次不一致，2.9289× 不是受控误差率；上游 authority 规则 `128 > 2×21` 会将此类会话判为 estimate 权威并忽略精确输入，暴露保留窗口/归属风险。
6. **架构不兼容，不能整体移植**：上游基于 1.5.57 单文件 `rollout.js`（1.14 MB）且与本仓库无共同历史；当前 main 1.61.0 为模块化 adapter 架构。上游 PR 仍 `CHANGES_REQUESTED`（含 WAL partial-checkpoint 等评审问题）。
7. **现有精度契约缺口**：后端 queue/session 已有 `usage_precision`（`exact/reported/estimated/reported_incomplete/mixed/unavailable`），但 dashboard 类型缺 `exact`/`estimated` 且首页聚合未消费精度；单靠上游写 queue row 不足以正确展示。D03 建议复用既有枚举并增加可选组件级精度 `usage_precision_by_component`，首页允许计入估算但必须标识+分项，缺失值不得当 0，未知模型/价格 `unpriced` 且费用部分标记，禁止虚构费用。
8. **推荐技术裁定：选择性重写（新 adapter），不整体吸收 PR #1295**；仅借鉴 LevelDB/SSV 只读解码、去重、字段解析思路并重写测试。后续正式研发另立 **TT-DOUBAO-V2**（未授权）。

## 证据索引（关键事实 → 来源）

| 关键事实 | 证据来源 |
|---|---|
| 上游 PR #1295 状态/Head/Base/改动文件/评审结论 | `gh pr view 1295 -R xiufengsun/TokenTracker --json ...`；上游临时 clone commit `ad35042905c69456518349bc7cc827589a5d3de3` |
| 上游数据来源/字段语义/估算/authority/去重/路径硬编码 | 上游文件 `src/lib/doubao-idb.js`、`src/lib/rollout.js`、`src/commands/sync.js`、`scripts/doubao-usage-audit.cjs`、`docs/doubao-agent-estimate.zh-CN.md`、`test/doubao-parser.test.js` |
| 上游与当前仓库无共同历史 | 临时 clone 上 `git merge-base` 为空；当前 main `673555c50de35cf8c533910b1410292f6e72cec3`，package 1.61.0 vs 上游 1.5.57 |
| 本机两应用版本/路径/store 元数据 | `evidence/local-audit-2026-12-18.json`；D02 第 1–2 节 |
| 21 calls 跨店去重、字段拆分、时间、去重 418 条、0 错误 | `evidence/local-audit-2026-12-18.json`；由只读探针 `prototype/doubao-readonly-probe.cjs` 调用上游 `doubao-idb.js` 复现 |
| 经典豆包结构不兼容 | `evidence/local-audit-2026-12-18.json` 中 classic store schema/probe 字段；D02 第 2.1、3 节 |
| 当前 chat_0 无 usage / 其他来源核查 | 同证据 JSON 的 `doubaowork_stores`、`other_sources`；D02 第 2.2、3、4 节 |
| transcript 估算对比与 authority 风险 | 临时对比脚本（仅输出聚合，未入库；使用上游 `parseDoubaoIncremental`）；D02 第 5.1 节、D01 第 3/4 节 |
| TTP 既有精度/费用字段 | 当前 main 源码：`src/lib/rollout/core/queue.js`、`src/lib/rollout/core/writeback.js`、`src/lib/rollout/adapters/antigravity.js`、`src/lib/session-analytics.js`、`dashboard/src/lib/sessions-api.ts`、`src/lib/local-api.js`、`dashboard/src/lib/summary-cost.js` |
| 隔离原型命令与结果 | D04 第 1 节；`prototype/doubao-readonly-probe.cjs` |

注：本机临时探针/对比脚本位于 Windows 临时目录 `D:\TokenTrackerPlus\.temp\`（未纳入仓库）；研究所需的核心证据已固化为上述 JSON 与报告，后续会话可仅凭 GitHub 研究分支无损接管，无需依赖临时目录。上游 clone 与临时脚本未永久删除（CLEAN-GOV 有限清场要求）。

## 技术裁定建议（提交总控）

- **是否吸收上游 PR #1295**：否，不整体吸收，不 cherry-pick；上游未验收、架构不兼容、路径/命名漏掉本机真实产品。
- **是否重写**：建议在 `TT-DOUBAO-V2` 中重写独立 adapter，选择性复用只读解码/去重/字段解析算法；默认关闭、只读、最小元数据；通过 D04 验收条件后再考虑产品集成。
- **精度分级**：研究态四分类映射到既有 `usage_precision`（`reported` 表示客户端精确上报，`exact` 保留给本地完整精确测量；`estimated`/`reported_incomplete`/`unavailable`/`mixed` 复用），组件级精度用可选 `usage_precision_by_component` 补充；精确输入与估算输出分别展示，缺失当 `—`，未定价不得伪造费用。
- **当前准入**：正式产品集成 HOLD，不修改生产账本/首页/安装树；本研究分支可与 TT-UPSTREAM-V1、TT-OAI-V3 解耦推进。

## 交接说明（后续会话/总控）

- 研究分支：`research/tt-doubao-v1`，远端仓库 `01UNCLEDOG01/TokenTracker-Plus`；与 PR #52 无提交混入。
- 共享 repo `D:\TokenTrackerPlus\repo` 仍由其他专项使用（`feat/tt-oai-v3`），本研究未切换/修改；研究 worktree 位于 `D:\TokenTrackerPlus\.temp\tt-doubao-v1`（临时目录，非交付依赖）。
- 下一步仅由总控决定：是否启动 TT-DOUBAO-V2、是否追加当前版本样本/跨平台验证。
- 禁止事项保持有效：不合并或解除 PR #52 Draft、不改 main、不接管 TT-OAI-V3、不将豆包采集接入正式产品、不改生产数据库/真实账本/现役安装树、不发布正式版本、不永久删除研发资产、不清空回收站。

## CLEAN-GOV 有限清场回执（研究阶段）

- 本专项仅在独立 worktree / 独立研究分支产生文件：`docs/research/TT-DOUBAO-V1/`（4 份报告 + README + 1 个只读原型 + 1 份脱敏证据 JSON）。
- 未改动 `D:\TokenTrackerPlus\repo` 工作树（保持 `feat/tt-oai-v3`）、未触碰 PR #52 分支/正文/评论、未修改 main、未触碰 TT-OAI-V3 分支。
- 未修改豆包/豆包工作应用、数据库、登录状态、配置或现役安装树；未写入真实账本；未上传任何数据到云端；未永久删除研发资产，未清空回收站。
- 研究用临时对比队列文件在系统临时目录生成后已即时删除；临时脚本与上游 clone 保留在 `.temp` 供审计，不纳入交付依赖。