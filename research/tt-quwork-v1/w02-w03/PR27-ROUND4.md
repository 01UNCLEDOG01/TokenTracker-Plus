# TT-QUWORK-V1｜PR #27 集成收口交付说明

状态：**停留在 PR #27 集成收口候选冻结点，交 ChatGPT 总控进行集成验收**。未合并 main、未正式发布、未修改生产账本/游标、未读取凭据、未发起额外付费模型请求、未 PATCH 远端 GitHub About。

## 1. 研发基线与最新 main 集成

- 研发分支：`feat/tt-quwork-v1`
- 独立工作树：`D:\TokenTrackerPlus\worktrees\tt-quwork-v1`
- 集成前候选 HEAD：`29689ee5f7569c55ec6debd24dc17312a64ee082`
- 最新 `origin/main`：`dc960303d7e851ada9fc0db323abdf32a092ac9f`
- 上一集成分支基线：`484650aff0d0a6aa9aa78f5d11310cb937b4c02c`
- 集成 merge commit：`61c681f6199c5dd00ce98db404932116a67e3ff0`（`git merge --no-ff origin/main`；父提交为 `29689ee5f7569c55ec6debd24dc17312a64ee082` 与 `dc960303d7e851ada9fc0db323abdf32a092ac9f`）
- 最终冻结候选 HEAD 以包含本报告的 PR #27 head 为准；未触碰原工作树 `D:\TokenTrackerPlus\repo` 已有的 `AGENTS.md` 修改或其他 Agent 在途资产。

### 1.1 最新 main 新增差异审查（`484650aff..dc960303d`）

- 共 32 个提交，20 files changed，+4120 / -1499。
- TT-ENG-V1 E3-C 同步模块化：`src/commands/sync.js` 大量逻辑提取至新模块 `src/lib/sync/{helpers,auto-retry,codex-scan,queue-upload,repair-planning,run-guards}.js`；新增 `test/sync-e3c-behavioral-parity.test.js`、`test/sync-e3c-queue-errors.test.js`、`test/sync-e3c2-repair-planning-parity.test.js`。
- E4 安全准入：新增 `.github/workflows/security-admission.yml`、`scripts/check-security-admission.cjs`、`scripts/lib/codeql-applicability.cjs`、`test/security-admission.test.js`，并更新 `.github/workflows/ci.yml`。
- 其他修复：`src/commands/status.js` resolver import（新增 `test/status-session-resolvers.test.js`）、`test/account-usage-dedup.test.js`、`test/rollout-e3a2-behavioral-parity.test.js`、`test/sync-trae-cn.test.js`。

### 1.2 冲突解决与 QuWork 入口核查

- 唯一冲突文件：`src/commands/sync.js`。冲突原因：PR 分支仍保留旧 `AUTO_SYNC_SOURCE_ALIASES` / `AUTO_SYNC_SOURCES` 常量块，而 main 已将其移入 `src/lib/sync/helpers.js` 并由 `sync.js` 导入。
- 解决方式：删除 `sync.js` 中重复常量块，保留 main 的 E3-C 模块导入与调用结构；在 `src/lib/sync/helpers.js` 的 `AUTO_SYNC_SOURCES` 中加入 `"quwork"`（第 77 行）。未覆盖、未回退 main 的任何提取模块或安全准入文件。
- 合并后 QuWork 入口完整保留：
  - import：`resolveQuWorkSessionFiles`、`parseQuWorkIncremental`（`src/commands/sync.js` 第 258–259 行）
  - 采集：`if (sourceAllowed("quwork")) { ... parseQuWorkIncremental({...}) ... }`（第 1972 行起）
  - 统一汇总：`totalParsed` 加 `quworkResult.recordsProcessed`（第 3983 行），`totalBuckets` 加 `quworkResult.bucketsQueued`（第 4043 行）
- 模块化契约核查：
  - `AUTO_SYNC_SOURCES.has("quwork") === true`；`normalizeSyncSource(" QuWork ") === "quwork"`；`resolveAutoSourceScope({auto:true,fromNotify:true,source:"quwork"}) === "quwork"`。
  - 普通非 auto `--source=quwork` 按既有 `sourceAllowed()` 契约属于全量扫描；指定 source 的定向同步沿用既有 CLI 契约 `--auto --from-notify --source=quwork`。
  - 后台轻量同步 `--auto --background` 仅扫描 `BACKGROUND_AUTO_SYNC_SOURCES`，QuWork 与 DSH 一样不在该列表；`--auto --background --all-local-sources` 按 `AUTO_SYNC_SOURCES` 包含 QuWork 与 DSH。
  - E3-C 的 `repair-planning.js` 仅涉及 WorkBuddy 家族判断，无 QuWork 专属遗漏；`queue-upload.js` 等模块与 QuWork 无冲突。
- DSH、WorkBuddy、WorkBuddy AI 的原有采集路径未被改动；E4 安全准入工作流文件原样集成。

## 2. 集成专项测试（`test/sync-quwork-integration.test.js`）

使用隔离临时目录、`withHome(tmp)` 与独立 QuWork/DSH 数据根，未触碰生产账本。共 5 项：

1. `specified source=quwork sync persists independent cursors, hourly buckets and project buckets across restart`
   - `--auto --from-notify --source=quwork` 只采集 QuWork，不创建 DSH cursor；验证 2 个小时桶、2 个项目桶、QuWork 独立 cursor、fresh process 重启不重放、重复同步字节级不变。
2. `auto sync recognizes QuWork and produces the same ledgers as manual source sync`
   - 验证 `AUTO_SYNC_SOURCES`、`normalizeSyncSource`、`resolveAutoSourceScope`；对比定向自动同步与手动全量同步（`cmdSync([])`）的小时/项目账本一致；`--auto --from-notify` 全量自动同步同样识别 QuWork。
3. `DSH and QuWork keep same session ids separate without duplicate collection`
   - 同一 `sessionId` 在 QuWork 与 DSH 各自独立 cursor/账本中保持分离；互不重复采集；全量同步后队列不变。
4. `background lightweight sync preserves the existing source contract and all-local escalation includes QuWork`
   - 轻量后台不采集 QuWork/DSH；`--all-local-sources` 同时采集二者并持久化独立 cursor/项目桶；重复同步幂等。
5. `E3-C facade preserves QuWork rows versus the direct parser and recovers deferred rewrites idempotently`
   - E3-C 模块化后的 `cmdSync` 小时/项目账本与直接 `parseQuWorkIncremental` 完全一致；head-only 不完整重写触发 `replacement-has-no-usage` defer 且保留旧贡献；可信完整重写扣减旧桶、写入新桶、跨桶修正项目账本；重复扫描幂等。

## 3. 回归与门禁结果

原始日志保留于本机 `D:\`，汇总证据冻结于 `research/tt-quwork-v1/w02-w03/evidence/PR27-ROUND4-TESTS.json`。

### 3.1 QuWork 专项

- 命令：`node --test test/quwork.test.js test/sync-quwork-integration.test.js`
- 结果：**21 tests / 21 PASS / 0 FAIL / 0 SKIP**，exit 0（日志 `D:\qw-r4-quwork-special.log`）。

### 3.2 后端集成回归

- 范围：102 个测试文件，覆盖 QuWork 专项与集成、DSH 及 rollout 迁移/parity、全部 `session-analytics*.test.js`、WorkBuddy 家族、项目统计与归属、全部 `sync*.test.js`（含 E3-C 三组新测试）、`security-admission.test.js`、`status-session-resolvers.test.js`、`account-usage-dedup.test.js`、价格/模型/usage 读模型、异步队列、本地 API source scope、Dashboard 源码守卫等。
- 结果：**102 files / 1251 tests / 1246 PASS / 0 FAIL / 5 SKIP**，exit 0，耗时约 263.4s（日志 `D:\qw-r4-backend-regression.log`）。
- 5 个 SKIP 均为既有平台/权限门控用例（Windows 目录 symlink / permission bits 不适用），未计为 PASS。

### 3.3 Dashboard 全量门禁

- 执行环境审查：20 逻辑核；执行前可用内存约 6.18 GB / 33.46 GB；后台存在 Chrome、编辑器等常驻进程。现有用例保留 5s 默认超时及若干 30s/15s 显式超时；前一轮高负载下曾在无关用例出现 5s/30s 超时。本轮不删除测试、不跳过文件、不降低断言、不放宽超时，仅以 `--maxWorkers=4` 受控低并发执行一次完整全量。
- 命令：`cd dashboard && npx vitest run --maxWorkers=4`
- 结果：**176 test files / 1566 tests / 1566 PASS / 0 FAIL**，exit 0；Vitest duration 2043.96s，wall elapsed 2077s（日志 `D:\qw-r4-dashboard-full.log`）。
- 本次单次全量完整通过并 exit 0，按指令记录 **PASS**，不再重复执行。

### 3.4 TypeScript、ESLint、Build

- `npm --prefix dashboard run typecheck`：PASS，exit 0（`D:\qw-r4-tsc.log`）
- `npm --prefix dashboard run lint`：PASS，exit 0（`D:\qw-r4-eslint.log`）
- `npm --prefix dashboard run build`：PASS，exit 0；fingerprint `1e358884917256d6`（`D:\qw-r4-build.log`）

### 3.5 架构与数据治理校验

- PASS（exit 0）：`validate:copy`、`validate:locale`、`validate:guardrails`、`validate:ui-hardcode`、`validate:readme`、`validate:docs`（日志 `D:\qw-r4-validate-*.log`）。
- `validate:fast`：**FAIL，唯一原因是 `validate:about` ENV**——远端 GitHub About 仍为 59 tools，本地代码事实为 60 tools；按要求未擅自修改远端 About，不记为 PASS（日志 `D:\qw-r4-validate-fast.log`、`D:\qw-r4-validate-about.log`）。

### 3.6 冻结制品及 SHA-256

- 冻结定义：`PR27-ROUND4-FREEZE.json`
- 证据 JSON：`evidence/PR27-ROUND4-TESTS.json`
- 校验清单：`SHA256SUMS.txt`（以 `research/tt-quwork-v1/w02-w03` 为根，覆盖本轮新增/更新文件及既有冻结资产）
- 校验结果：清单生成后逐文件重算，mismatches=0。

## 4. 后续事项、ENV、风险与未验证能力

- P2-01 实际路由模型展示：保持独立待办，不纳入本次集成冲突修复；既有真实路由追踪证据与后续设计保留在 `evidence/P2-01-model-route-trace.json`、`P2-01-ROUTED-MODEL-DESIGN.md`；**不宣称产品已完成路由模型展示**。
- QuWork 真实积分、账户额度、人民币实际成本：UNKNOWN；现有成本字段仅为模型参考估算，不冒充 QuWork 实际扣费。
- `validate:about`：ENV，需授权 PATCH 远端 GitHub About；保持未改。
- 未验证能力：macOS QuWork 路径、账户归属、子代理独立用量结构；未读取账户凭据或内部认证信息。
- 本次合并没有以覆盖文件或丢弃他人提交方式消除冲突；E3-C 提取模块与安全准入工作流保持完整。

## 5. 停止点

已停止于 PR #27 集成收口候选冻结点，等待 ChatGPT 总控进行集成验收。未合并 main、未正式发布、未修改生产账本/游标、未启动 W06、未发起额外付费模型请求。