# TT-QUWORK-V1｜PR #27 复审补正交付说明

- 分支：`feat/tt-quwork-v1`（未合并 main、未发布、未启动 W06、未改写生产账本/游标）
- 补正前复审 HEAD：`ada5f108a039537d93d28e1e9b6045f7ed7f1ae7`
- 补正代码/测试提交：`80678cc5b07200499f44e9f0e8acca6827c16e20`
- 冻结标识：`TT-QUWORK-V1-PR27-CORRIGENDUM-20261216T2022Z`
- Draft PR：`https://github.com/01UNCLEDOG01/TokenTracker-Plus/pull/27`

## 1. 逐项整改结果

### P1-01｜session-analytics 增量缓存重写检测

- 移除仅按 `size:mtime:ctime` 命中 `dshRowCache` 的快路径；每次读取都进入增量缓存校验。
- `fullDshSession` 在解析后重新读取稳定快照原始字节，记录 `bytesConsumed` 与整段 `consumedDigest`（SHA-256）；解析期间 stat 变化或读长与 stat 不符时返回 `stale` 且不写缓存。
- 增量路径先校验前 `bytesConsumed` 字节的摘要，再区分 ZSTD frame 与 JSONL：
  - JSONL 等长原地重写 / 截断 / 前缀改写：摘要不符 → 全量重解析；追加时仍走增量并更新摘要。
  - ZSTD 同 frame 数重写：前缀摘要不符 → 全量重解析；同 frame 数且出现未消费尾字节 → 返回旧行并标记 `stale`；新增 frame 要求 `frameRanges[cached.frames].start === bytesConsumed`，否则全量重解析。
- 补充测试（`test/session-analytics-dsh.test.js`）：
  - 普通 JSONL 等长重写并保持 mtime 不变 → 重新解析；随后追加走增量；删除重建身份变化可恢复。
  - ZSTD 单 frame 同压缩长度重写、同 frame 数但大小变化重写 → 均重新解析；重复扫描稳定。
  - QuWork 等长重写与追加后，`readDshSessions({source:'quwork'})` 会话统计与主用量账本逐次一致（`test/quwork.test.js`）。

### P1-02｜完整重写的贡献替换边界

- 不再使用旧的“候选必须逐字段覆盖旧贡献”判定；改为可信完整重写才允许替换，同时保留全部既有保护。
- `dshReplacementRejectionReason` 对替换执行以下校验，任一不满足即 defer：
  - `replacement-incomplete`（torn/不完整）
  - `replacement-session-id-missing`
  - `replacement-session-changed`
  - `replacement-has-no-usage`（旧贡献非空但新文件无 usage）
  - `replacement-unverifiable-seq`（seq 非安全非负整数）
  - `replacement-duplicate-seq`
  - `replacement-unstable-snapshot`（mtime 非正/不稳定）
- 保留 `stored-contribution-not-in-bucket`；新增项目贡献预检：旧项目 metadata 不可完整读取 → `stored-project-contribution-invalid`；旧项目贡献不落桶 → `stored-project-contribution-not-in-bucket`。预检在扣减 hourly 之前完成，避免半替换。
- 可信替换执行：逐桶扣减旧贡献 → 写入新贡献（支持降低更正、跨桶移动）→ 同步扣减/写入项目贡献 → 删除旧路径状态；重复运行幂等。
- 旧 DSH 兼容保护：新增摘要字段仅在 `captureModelRoutes`（QuWork）时写入 cursor，确保 DSH cursor 形态与冻结 parity 基线逐字节一致。
- 专项测试（`test/quwork.test.js`）：
  - 三事件重写 777/70 跨桶修正、旧桶清零、`conversation_count=3`、cursor 贡献账本仅保留新桶、重复扫描 0 新增且 queue 字节完全一致。
  - 完整可信重写可向下更正（300/30 → 5/1），无双重计数且重复扫描幂等。
  - 不完整/不可验证替换（torn 尾、仅 header、重复 seq）均 defer 并保留旧账。
  - 项目贡献替换：旧项目桶清零、新项目桶 777/70、`conversation_count=3`、重复运行 project queue 字节完全一致。

### P1-03｜三事件聚合测试缺口

- 原“两事件重写”用例已替换为三事件聚合用例：旧三事件为 350/35；新三事件为 500+200+77=777 输入、40+20+10=70 输出；断言两个时间桶（旧桶归零、新桶为唯一用量）、`conversation_count=3`、cursor 贡献账本、重复扫描零新增且队列字节不变。详见 `test/quwork.test.js` 第 9 项。

### P2-01｜实际路由模型端到端追踪

实际隔离追踪证据：`evidence/P2-01-model-route-trace.json`；真实渲染截图：`screenshots/p201-quwork-model-route-trace.png`。

| 链路层 | 原始 `source.model` | 实际路由 `responseModel` | 记录 |
| --- | --- | --- | --- |
| 解析结果 `extractQuWorkSessionUsage` | `deepseek-flash` | `deepseek-v4-1-flash-261214` | 119 事件均保留在 delta 的 `rawModel` / `responseModel` |
| QuWork cursor（file/session `modelRoutes`） | `sourceModels:["deepseek-flash"]` | `responseModels:["deepseek-v4-1-flash-261214"]` | 已保留 |
| 主队列 `queue.jsonl` | `model:"deepseek-flash"` | 不写入队列行 | 队列行仅 12 个既有字段，字节中不存在路由模型 |
| API `/functions/tokentracker-usage-model-breakdown` | `models` 仅 `deepseek-flash` | 未返回 | 200；QuWork 聚合 17,606,073 与黄金值一致 |
| Dashboard 真实渲染 | 页面显示 `deepseek-flash`、`QuWork` | 页面文本不含 `deepseek-v4-1-flash-261214` | 截图已提交 |

**限制说明（不得宣称全维度展示）**：现有 queue 行 schema、模型聚合 API 与 Dashboard 模型卡片均只按归一化 `row.model` 建键；`responseModel` 目前仅保留在 QuWork cursor 的 `modelRoutes` 元数据中，未作为独立队列维度、API 模型维度或 Dashboard 展示项。该字段完整展示需要后续扩展队列 schema、聚合层和 Dashboard 模型明细，不属于本轮已声明完成项。

## 2. 回归与门禁统计

| 项目 | 结果 |
| --- | --- |
| 后端定向回归（38 份核心定向 + 全部 15 份 `session-analytics*.test.js`，共 53 文件） | 945 tests：938 PASS / 0 FAIL / 7 SKIP |
| QuWork 专项 `test/quwork.test.js` | 13/13 PASS |
| `test/session-analytics-dsh.test.js` | 17/17 PASS |
| Dashboard 全量测试 | 176 files / 1566 tests：1566 PASS / 0 FAIL |
| Dashboard `tsc --noEmit` / `eslint` / `vite build` | PASS / PASS / PASS；fingerprint `1e358884917256d6` |
| `validate:copy`、`validate:locale`、`validate:guardrails`、`validate:ui-hardcode`、`validate:readme`、`validate:docs` | 全部 PASS |
| `validate:fast` | 仅 `validate:about` FAIL，属 ENV：GitHub About 远端仍为 59 tools，本地已为 60 |

- 7 个 SKIP 为原有 Windows 平台目录符号链接/权限位测试，保持 SKIP 口径，未计入 PASS。
- 后端日志：`D:\qw-p201-regression-final.log`；Dashboard 日志：`D:\qw-p201-dashboard-test.log`（临时证据，不在 Git 仓库内）。
- 未发起额外真实付费模型请求，未读取或写入生产账本/游标/凭据。

## 3. 独立复现命令

```powershell
cd D:\TokenTrackerPlus\worktrees\tt-quwork-v1

# QuWork 专项（13 项，含黄金样本、三事件重写、defer 边界、项目替换、会话统计/账本一致）
node --test test\quwork.test.js

# session-analytics 重写缓存 + DSH 核心回归
node --test test\session-analytics-dsh.test.js test\deepseek-harness.test.js test\deepseek-harness-migration.test.js test\dsh-project-usage.test.js

# 后端定向全集（53 文件；含全部 session-analytics*.test.js）
$files = @(
  'test\quwork.test.js','test\deepseek-harness.test.js','test\deepseek-harness-migration.test.js','test\deepseek-status.test.js','test\dsh-project-usage.test.js','test\session-analytics-dsh.test.js',
  'test\workbuddy-ai.test.js','test\workbuddy-homes.test.js','test\workbuddy-project-usage.test.js','test\workbuddy-trace-file-race.test.js','test\sync-workbuddy.test.js','test\sync-workbuddy-repair.test.js','test\session-analytics-workbuddy.test.js',
  'test\rollout-parser.test.js','test\rollout-modular-parity.test.js','test\rollout-cursor-durability.test.js','test\rollout-e3a-behavioral-parity.test.js','test\rollout-e3a2-behavioral-parity.test.js','test\rollout-e3a2-default-deps.test.js',
  'test\scan-roots.test.js','test\scan-roots-sync.test.js','test\install-resolver.test.js','test\discovery-metadata.test.js','test\status.test.js','test\provider-status.test.js','test\session-sources-extended.test.js','test\sessions-response.test.js',
  'test\terminal-sources.test.js','test\model-breakdown.test.js','test\pricing.test.js','test\routed-model-pricing.test.js','test\source-usage-gap.test.js','test\source-metadata.test.js','test\init-banner.test.js','test\init-dry-run.test.js',
  'test\telemetry.test.js','test\queue-stream-rewrite.test.js','test\usage-queue-compaction.test.js'
)
$analytics = Get-ChildItem test -Filter 'session-analytics*.test.js' | ForEach-Object { 'test\' + $_.Name }
node --test @($files + $analytics | Select-Object -Unique)

# Dashboard 全量 + 类型 + lint + 构建
cd dashboard; npm test; npx tsc --noEmit; npx eslint "src/**/*.{js,jsx,ts,tsx}"; npm run build
cd ..

# 冻结制品校验（以 w02-w03 为根）
Push-Location research\tt-quwork-v1\w02-w03
Get-Content SHA256SUMS.txt | ForEach-Object {
  $parts = $_ -split '\s+', 2
  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $parts[1]).Hash.ToLower()
  if ($actual -ne $parts[0]) { throw "SHA256 mismatch: $($parts[1])" }
}
Pop-Location
```

## 4. 剩余风险与 ENV

- **P2-01 展示缺口**：`responseModel` 已保留在 cursor，但未进入 queue/API/Dashboard 模型维度；本轮如实受限说明，未声称全维度展示。
- **DSH 兼容约束**：DSH 既有 `parseDshIncremental accepts a replacement session whose seq restarts` 回归与 E3-A parity 基线保持不变；摘要字段仅限 QuWork cursor。
- **ENV-01**：GitHub About 远端仍为 59 tools，需授权 PATCH 才能让 `validate:fast` / `validate:about` 通过；本地 60 tools 已同步。
- **ENV-02**：未发起额外真实付费模型请求；未接入未公开账户接口或读取凭据。
- **RISK-01**：Dashboard 美元金额仍为模型参考估算，不代表 QuWork 实际积分/扣费；真实积分金额保持 UNKNOWN。

## 5. 停止点

本次补正提交并推送 `feat/tt-quwork-v1`，更新 Draft PR #27；停在补正候选冻结点，等待 ChatGPT 总控独立复审。未合并 main、未正式发布、未修改生产账本、未启动 W06。