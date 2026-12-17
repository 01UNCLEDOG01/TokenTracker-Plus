# TT-QUWORK-V1｜PR #27 第三轮独立审查补正交付说明

状态：**停留在候选冻结点，交 ChatGPT 总控复审**。未合并 main、未正式发布、未修改生产账本/游标、未发起额外付费模型请求。

## 1. 基线与最新 main 集成

- 研发分支：`feat/tt-quwork-v1`
- 独立工作树：`D:\TokenTrackerPlus\worktrees\tt-quwork-v1`
- 上一轮候选 HEAD：`2e03ac5e92d01cfdbc712c40f38177fb8be1f5a9`
- 最新 `origin/main`：`484650aff0d0a6aa9aa78f5d11310cb937b4c02c`
- 集成 merge commit：`0c3ec9b8311ecbddb41e925213b1eb0e8a15fb9a`（`git merge --no-ff origin/main`，无冲突）
- P1-04 代码/测试提交：`da8c4421f228820eab0d293136dd7b8e9447612b`
- 候选 HEAD 以本报告冻结提交的 PR #27 head 为准；本报告不覆盖主工作树已有 `AGENTS.md` 修改或其他 Agent 在途资产。

### 1.1 main 新增差异审查（`6bc84ccb7..484650aff`）

新增 3 个提交：
- `daafb54ea` refactor(e3e): remove 25 dead src/lib exports (TT-ENG-V1 E3-E Batch 1)
- `1cd0cc7c1` refactor(e3e): drop 4 unused edge crypto exports via authoritative regeneration (TT-ENG-V1 E3-E Batch 4)
- `484650aff` Merge PR #28 from tt-eng-v1/e3e-phase2

统计：20 files changed，+4 / -163，均为未使用导出/死代码删除。与 QuWork 相关文件的交集仅：
- `src/lib/session-analytics.js`：删除未使用的 `readSessionSidecarAsync` 导出，不触及 P1-01 的 digest/缓存逻辑。
- `src/lib/terminal-sources.js`：删除未使用的 `resetTerminalSourceWarningsForTests` 导出。

其余为 `badge-thresholds`、`browser-auth`、`cli-ui`、`codex-config`、`codex-rollout-parser`、`deepseek-status`、`devin-session`、`instance-ca`、`loomy-paths`、`minimax-session`、`omp-session`、`proxy-env`、`teleagent-paths`、`trae-db`、`trae-requests`、`zcode-limits` 及两份 edge cryptography 文件的导出清理。未覆盖任何其他 Agent 代码，合并后既有验证入口保持可用。

## 2. P1-04｜主采集器稳定快照并发安全

### 2.1 修复内容（`src/lib/rollout/core/dsh-core.js`）

- 新增内部全量元数据 `dshSnapshotMetadata()`：`dev`、`ino`、`size`、`mtimeMs`、`ctimeMs`、`birthtimeMs`（不写入持久 cursor，保持既有 cursor 形态与 DSH parity）。
- 重写 `readDshSessionSnapshot()`：
  1. 通过读取句柄在读前捕获初始全量元数据；`size` 与读取字节数一致仍只是必要条件。
  2. `handle.readFile()` 后再次通过同一句柄 `handle.stat()`，要求全量元数据完全一致、且 `data.length === initial.size`；否则返回 `unstable:true`。
  3. 在异步解码前关闭读取句柄，为并发写入/替换留出可控竞态窗口。
  4. 解码完成后再按路径重新打开验证句柄，验证读前/读后全量元数据、长度、以及字节内容 SHA-256 与首次读取完全一致；任一条不满足返回 `{ stable:false, unstable:true, text:null }`。
  5. 未变化快路径也要求路径当前全量元数据与句柄初始元数据一致，否则按变更文件重新读取，不再仅凭 `inode/size/mtime` 三元组跳过。
- `dshReplacementRejectionReason()` 改为要求 `snapshot.stable === true` 且非 `unstable`，不再以 `mtimeMs > 0` 作为稳定性证明。
- `parseDshIncremental()` 遇到 `snapshot.unstable`：加入 `deferredFilePaths`、设置 `deferredMigrationPaths` 原因 `snapshot-unstable`、调用 `deferStaleMigrationPaths()` 并直接 `continue`；**不修改小时账本/项目账本、不扣减旧贡献**，等待下一次干净读取重试。
- 增加仅供测试透传的 `snapshotTestHooks`（`afterFirstRead` / `afterDecode`），实际适配器调用不传入；不改变生产 API 默认行为与 DSH cursor 持久字段。

### 2.2 可控并发测试（`test/quwork.test.js`，新增 3 项）

| 场景 | 并发注入点 | 不稳定期间断言 | 重试后断言 | 重复扫描 |
|---|---|---|---|---|
| 读取过程中同大小原地重写 | 首次读取后写入等字节数新旧 transcript（跨小时桶） | 事件 0、`deferredMigrations=1`；小时/项目账本保持 350/40 | 3 事件；小时与项目账本均为 777/70、`conversation_count=3`；旧桶被扣减 | 0 事件、0 桶，不重复 |
| 读取过程中追加 | 首次读取后 `appendFileSync` 新事件 | 事件 0、`deferredMigrations=1`；小时/项目账本保持 100/10 | 增量 1 事件；小时/项目账本 300/30 | 0 事件，不重复 |
| 读取过程中文件替换 | 首次读取后临时文件 + `renameSync` 原子替换 | 事件 0、`deferredMigrations=1`；小时/项目账本保持 100/10 | 按可信完整重写替换为 500/40（非累加为 600/50） | 0 事件，不重复 |
| 正常稳定读取 | 无注入 / 基线读取 | 基线 3 事件无 defer；黄金样本稳定读取保持精确一致 | 同上 | 幂等 |

QuWork 专项：**16/16 PASS**（原 13 项 + 新增 3 项并发测试）。

## 3. P2-01｜后续模型路由展示独立设计

- 已核实事实保持不变：解析 delta 与 QuWork cursor `modelRoutes` 保留 `sourceModel=deepseek-flash`、`responseModel=deepseek-v4-1-flash-261214`；当前 queue 行、usage model API 与 Dashboard 只展示归一化 `deepseek-flash`，**实际路由模型尚未产品展示**。证据：`evidence/P2-01-model-route-trace.json`、`screenshots/p201-quwork-model-route-trace.png`。
- 本轮提交独立后续设计：`P2-01-ROUTED-MODEL-DESIGN.md`。核心方案：
  - 新增可选、append-only 的路由归属辅助账本（不复用/不改变主 token 账本）；记录 source 命名空间、会话 key、seq、事件内容摘要、小时桶、展示模型、sourceModel、responseModel 与逐事件 token 核对字段。
  - 路由账本与主账本共享稳定快照资格与贡献替换/defer 规则；仅当逐桶逐模型 token 与主账本可完全对账时返回 `complete`，否则降级 `partial/unavailable`，不展示猜测拆分。
  - API 保持现有 `modelKeys` 与旧字段语义不变，新增独立只读 `routeBreakdown`/端点；Dashboard 主统计/趋势/日历/会话/项目/导出/成本仍只读主账本，模型区以二级展开/详情展示“展示模型 → 实际路由模型”，不影响总 Token 总量与参考估算口径。
  - 分阶段实施（契约→影子写入→API→Dashboard 可回退展示）与验收门禁见设计文档；本轮未扩大改造范围。

## 4. 回归与门禁结果

所有原始日志保留在本机绝对路径 `D:\`，关键证据同步冻结到 `research/tt-quwork-v1/w02-w03/evidence/PR27-ROUND3-TESTS.json`。

### 4.1 后端定向回归

- 范围：QuWork 专项、DSH 及项目/迁移测试、全部 `rollout-*.test.js`（含 E3-A/E3-A2 behavioral parity）、全部 `session-analytics*.test.js`、WorkBuddy 家族、项目统计及同步、异步队列、模型/价格与本地 API 相关回归。
- 结果：**56 files / 955 tests / 952 PASS / 0 FAIL / 3 SKIP**（3 个为既有平台/权限类 skip，未计入 PASS；日志 `D:\qw-p104-regression-final.log`）。
- 其中 QuWork 专项 16/16 PASS；DSH parity 全部 PASS；WorkBuddy IPC 单文件在首次高并发探测中曾因超时失败，隔离复跑 13/13 PASS，最终并发度 4 的完整定向回归 0 FAIL（原始日志均已保留）。
- 说明：首次 50 文件高并发探测出现 1 项 `workbuddy-ipc` 既有超时抖动（`D:\qw-p104-targeted.log`），隔离复跑 PASS（`D:\qw-p104-workbuddy-ipc-rerun.log`）；最终 56 文件完整重跑无失败。

### 4.2 Dashboard 全量 + 类型 + Lint + Build

- Dashboard 全量 Run 1：176 files / 1566 tests / 1563 PASS / 3 FAIL（均为高负载下既有超时：`PerksPage.account-isolation.test.jsx` 5s、`PerksPage.claims.test.jsx` 5s、`src/lib/bot/skins.test.ts` 30s；日志 `D:\qw-p104-dashboard-test.log`）。
- 3 个失败文件隔离复跑：`PerksPage.account-isolation` 1/1 PASS、`PerksPage.claims` 13/13 PASS、`skins.test.ts` 6/6 PASS（日志 `D:\qw-p104-dash-perks-account.log`、`D:\qw-p104-dash-perks-claims.log`、`D:\qw-p104-dash-skins.log`）。
- Dashboard 全量 Run 2（`npx vitest run --maxWorkers=4`）：176 files / 1566 tests / 1565 PASS / 1 FAIL（仅 `PerksPage.claims.test.jsx` 5s 超时，其余全部通过；日志 `D:\qw-p104-dashboard-test-rerun.log`）。该文件已隔离复跑 13/13 PASS。
- Dashboard 汇总口径：两次全量与隔离复跑合计覆盖全部 176 文件 / 1566 tests，所有断言失败数为 0；完整测试中出现的 4 次失败均为既有 5s/30s 超时（与本次 P1-04 改动文件无关），均通过隔离复跑验证。**未取得单次全量 exit 0，报告不将超时 FAIL 记作 PASS**；完整原始日志全部保留。
- `tsc --noEmit` PASS（`D:\qw-p104-tsc.log`，空输出 exit 0）；`eslint "src/**/*.{js,jsx,ts,tsx}"` PASS（`D:\qw-p104-eslint.log`，空输出 exit 0）；`npm run build` PASS（`D:\qw-p104-build.log`；fingerprint `1e358884917256d6`）。

### 4.3 架构与数据治理校验

- 结果：`validate:fast` 仅 `validate:about` FAIL（ENV：GitHub About 远端仍为 59 tools，本地代码事实 60 tools；未擅自 PATCH 远端）；`validate:copy`、`validate:locale`、`validate:guardrails`、`validate:ui-hardcode`、`validate:readme`、`validate:docs` 全部 PASS（原始日志 `D:\qw-p104-validators.log`）。

### 4.4 冻结制品及 SHA-256

- 冻结定义：`PR27-ROUND3-FREEZE.json`
- 校验清单：`SHA256SUMS.txt`（覆盖本阶段新增/更新制品及既有冻结文件）
- 校验结果：清单生成后逐文件重算，mismatches=0（原始输出见交付回执；清单以 `research/tt-quwork-v1/w02-w03` 为根）。

## 5. ENV、剩余风险与未验证能力

- `validate:about`：ENV（GitHub About 远端仍为 59 tools，本地已 60；需额外授权修改远端 About，未擅自修改）。
- 真实积分及人民币成本：UNKNOWN；现有 `total_cost_usd` 为参考估算，不冒充 QuWork 实际扣费；未调用账户接口、未读取凭据、未发起额外付费模型请求。
- macOS QuWork 路径、账户归属及子代理独立用量结构：未验证、未宣称支持。
- P1-04 代价：变更文件/稳定读取需二次打开与 SHA-256 校验，存在额外 I/O；优先正确性，未做无关重构。
- 不可稳定文件会持续 defer，直到下一次读取能够证明身份/尺寸/时间元数据与内容摘要一致；期间保留旧贡献不扣减，这是预期安全行为。
- 实际路由模型仍仅保留在 cursor/证据与后续设计文档中，产品尚未展示；不宣称已完成全维度路由展示。

## 6. 停止点

已停止于 W02–W03 + PR #27 第三轮补正联合候选冻结点，等待 ChatGPT 总控独立源码复审与下一阶段裁定。未合并 main、未正式发布、未修改生产账本/游标、未启动 W06、未发起真实模型请求。