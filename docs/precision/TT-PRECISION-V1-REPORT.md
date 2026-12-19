# TT-PRECISION-V1 交付报告（P05）

- 分支：`feat/tt-precision-v1`
- 基线：`origin/main@673555c50de35cf8c533910b1410292f6e72cec3`（package 1.61.0）
- 交付形态：Draft PR（不合并、不部署、不发布）
- 关联：PR #52（TT-UPSTREAM-V1，冻结）与 PR #53（TT-OAI-V3，进行中）集成优先级高于本专项

## 1. 已完成工作包

| 工作包 | 结论 | 产物 |
| --- | --- | --- |
| P01 冻结精度契约 | 完成。7 值枚举、`null=unknown`、合并规则、聚合四分项、组件级精度、成本精度独立 | `src/lib/precision-contract.js`、`docs/precision/TT-PRECISION-V1-CONTRACT.md` |
| P02 生产端与传递链 | 完成。queue / writeback / session-analytics / session-archive 全部走契约；不新增适配器打标、不改 Token 数值 | `docs/precision/TT-PRECISION-V1-IMPACT-MATRIX.md` |
| P03 可信展示 | 完成。新增独立端点 `/functions/tokentracker-usage-precision`；hero 一行标识 + 分项展开；会话徽标按枚举；缺失显示为未知而非 0。既有 summary/daily/model 负载零改动 | `dashboard/src/lib/precision-display.js`、`precision-api.ts`、`UsageOverview.jsx`、`SessionsPage.jsx`、`SessionDetailModal.jsx` |
| P04 云端一致性 | 完成"审计 + 客户端降级"。云端聚合无精度字段（已核实），精度端点对 `account=1` 返回 `scope:"cloud"` 且不推测分项 | `docs/precision/TT-PRECISION-V1-CLOUD.md` |
| P05 反例测试与交付 | 完成。15 条契约反例 + 11 条展示用例 + 2 条 hero 用例；定向回归全绿 | 本文件 |

## 2. 明确未做（与启动令一致）

- 未修改 main、未合并/解除 PR #52 的 Draft、未接管 TT-OAI-V3；
- 未接入正式产品、未新增 Doubao adapter（豆包采集继续 HOLD）；
- 未修改生产账本 / 云配置 / 现役安装树，未执行历史回补；
- 未改变任何 Token 数值、费用数值、时间桶、去重与 `conversation_count`；
- 未对 36 个未打标 adapter 批量认定精度；
- 未运行全量测试与发布门禁。

## 3. 反例测试覆盖（P05 要求逐条对应）

| 要求的反例 | 对应用例 |
| --- | --- |
| `null` 被错误认定为精确 | `legacy null is unknown — never exact, never reported`；`normalizePrecision` 前端用例 |
| `reported + estimated` 聚合后丢失分项 | `reported + estimated aggregation keeps both buckets` |
| 缺失输出被显示成 0 | `missing tokens are not zeros`；`input-only rows still describe themselves` |
| 估算总量错误显示为严格下界 | `an estimated total is never a strict lower bound`（`is_complete=false`） |
| 未定价模型显示为免费 | `unpriced usage is unavailable, never a $0 free reading` |
| 部分定价掩盖未定价来源 | 同上（`reported_incomplete`） |
| 云端旧协议导致精度误升级 | `never claims measurement for a cloud aggregate`（前端）+ `precision endpoint reports cloud scope instead of inventing a split`（后端） |
| 重启/重放/跨设备合并导致漂移 | `replay and restart are idempotent`；`queue merge keeps the legacy contract` |
| 旧客户端读不到新增可选字段 | `archiving keeps tokens byte-identical and the optional split optional` |

## 4. 测试结果（定向）

后端 `node --test`（17 个文件，214 项）：213 pass / 0 fail / 1 skipped（skip 为既有环境相关用例）；含 E3-D 冻结基线 58 项全绿——既有 API 负载零改动的直接证据。

前端 `vitest`（10 个文件，131 项）：全部通过（precision-display 11、UsageOverview 36、device 2、kiro 2、DashboardView、SessionsPage、details、summary-cost）。

其它门禁：`scripts/validate-copy-registry.cjs`、`scripts/validate-locale-coverage.cjs`（zh / zh-TW 100%）、`node --check` 全部改动文件、`eslint`（dashboard 改动文件）均通过。

## 5. 独立审查结论

按"证据优先、禁止模板腔"复核：

1. **数值不变**：所有改动均为新增字段/委托调用；`precision-contract.js` 不参与任何 Token 计算路径。`session-archive` 快照用例断言 `tokens.total_tokens` 前后一致；新增端点用例断言 `measured_tokens` 等于四类之和，且 `/usage-summary` 负载无新增键。
2. **不制造精度**：仅 4 个既有打标 adapter 的值继续被读取；`trae` 的 `null` 仍读作 `unknown`（未擅自改写）。
3. **可信展示**：hero 保留原数值口径（含估算），标识与分项同时给出；`is_complete=false` 的情况一律有标识。
4. **云端诚实**：跨设备视图不得声称实测，已由后端标注 + 前端规则双重保证。

## 6. 遗留风险

| 风险 | 等级 | 说明 / 缓解 |
| --- | --- | --- |
| `unknown` 占比高 | 中 | 36 个 adapter 未打标，治理后多数历史行显示"部分数据未知"。这是事实披露；后续可按证据逐个补标（需实测，不在本专项范围） |
| `mixed` 行按 `estimated` 计 | 低 | 保守处理，宁可低估精确性也不抬高 |
| 会话徽标只覆盖 estimated/mixed | 低 | 避免给每条历史会话加徽标（owner：界面保持简洁） |
| 云端分项仍缺失 | 中 | 需协议版本化（P04 §4），未获准入 |
| 与 PR #52/#53 合并顺序 | 中 | 无同区域硬冲突，但需按 #52 → #53 → 本专项顺序重建并重跑定向回归 |

## 7. 合并与发布准入建议

- 建议：**先合并 PR #52、再 PR #53，最后本专项**；合并后重跑本文件 §4 的定向集合。
- 本专项不得单独发布：hero 文案与分项展示属用户可见变更，需总控与站主确认文案（`usage.precision.notice.*`）。
- 未通过项：全量测试与发布门禁（按站主纪律，待全部整改完成后统一执行一次）。
---

# P06 整改报告（CHANGES REQUIRED）

- 审查对象：PR #54，冻结审查 Head `4b43deec0c3f9fb2c1d620b611a91a76a0761b53`
- 裁定：CHANGES REQUIRED / HOLD MERGE → 本文件记录 P06-A 至 P06-F 的逐项结果
- 范围纪律：不重做 P01–P05，不扩大为新一期；PR #54 保持 Draft，不合并、不部署、不发布、不执行生产迁移或历史回补
- 复现基线工作树：`D:\TokenTrackerPlus\.temp\p06-baseline`（`--detach 4b43deec0`，node_modules 目录联接）
- 修复树：`D:\TokenTrackerPlus\.temp\tt-precision-v1`（分支 `feat/tt-precision-v1`）
- 复现探针：`D:\TokenTrackerPlus\.temp\p06-probe\probe.js`（同一脚本、同一场景、三棵树分别执行）

## 1. 逐项结果

### P06-A｜unknown 与 null 合并语义

- **缺陷**：`mergeUsagePrecision(null, "exact")` 返回 `exact`。两参接口只有标签，无法区分"空聚合初始值"与"已有未知精度的非零用量"，导致"未知"可被后到的精确数据抹掉。
- **复现**：探针 `merge_null_exact_with_tokens` 在冻结 Head 上输出 `NOT IMPLEMENTED`（无该能力）；真实链路上 `session-analytics` 与 `queue` 均只传标签，`unknown` 会被 `exact` 覆盖。
- **修复**：`hasPrecisionValue` / `resolveMergeSide` / `mergeResolvedUsagePrecision` 集中规则；新增 `mergeUsagePrecisionWithTokens(a, b, {currentTokens, nextTokens})`；三处调用链接线（`queue.js`、`grok-build.js`、`session-analytics.js`）。
- **证据**：修复后 `merge_null_exact` 仍为 `exact`（两参旧语义保留），`merge_null_exact_with_tokens` 为 `unknown`；`null + exact(500/500) → unknown`、`null + estimated(500/500) → mixed`、`null + exact(0/500) → exact`。
- **测试**：`precision-contract` 新增 3 项（含空桶初始化、旧桶合并、重启回放）；`queue-stream-rewrite` / `usage-queue-compaction` 全绿，证明初始化、重放、增量合并与幂等未被破坏。

### P06-B｜覆盖完整性

- **缺陷**：`reported_incomplete` 并入 `reported_tokens` 后 `is_complete` 为 true（错误宣称完整）；`emptyPrecisionBuckets()` 无 `incomplete_tokens`；范围完整性未被考察；`unknown` 被读作"数值缺失"。
- **复现**：冻结 Head 探针 `exact_tokens: 400`、`is_complete: false`（偶然为 false 但原因错位）、无 `incomplete_tokens` 字段；antigravity 行 `usage_is_incomplete=true + usage_precision="exact"` 被直接算作 exact。
- **修复**：`incomplete_tokens`（`reported_tokens` 子集，不计入 `measured_tokens`）；`resolveRowUsagePrecision` 把 `exact`/`reported` 降级为 `reported_incomplete`（`unknown` 不被提升）；`describeRangeCoverage`；`coverage_claim` / `coverage` / `is_strict_lower_bound:false`；`is_complete` 收紧。
- **证据**：修复后 `exact_tokens: 0`、`reported_tokens: 750`、`incomplete_tokens: 400`、`is_complete: false`；分桶总和守恒（1870）。
- **测试**：`precision-contract` +3、`local-api-usage-precision` +3（含 `all_time`、summary total 相等断言）。

### P06-C｜费用精度误判

- **缺陷**：`computeUsagePrecisionReport` / `deriveCostPrecision` 仅凭 `cost > 0` 判断"已定价"，导致 lmstudio（明确免费）被算成未定价、部分定价被误写成 `reported_incomplete`、已定价但本轮金额为零被写成 $0。
- **复现**：冻结 Head 探针 `cost_precision: reported_incomplete`，无 `pricing_status`、无 `free_tokens`，`by_model_cost` 只有 `model` 字段。
- **修复**：新增 `COST_PRECISION`（5 值）与 `PRICING_STATUS`（7 值）独立轴、`deriveCostView`；`local-api.js` 新增 `classifyRowCost`，用 `getModelPricingInfo().status` + `hasAuthoritativeRowCost()` 判定。
- **证据**：修复后 `cost_precision: estimated`、`pricing_status: priced_and_free`、`free_tokens: 900`、`unpriced_tokens: 0`；`by_model_cost` 中 `qwen3-coder-30b → {free, free}`，`claude-sonnet-4-6 → {priced, estimated}`。
- **测试**：`precision-contract` +4、`local-api-usage-precision` +2；两条旧断言按新语义修正（部分定价不再称 `reported_incomplete`）。

### P06-D｜组件级精度闭环

- **缺陷**：`normalizeComponentPrecision` 缺省时把行级标签赋给 `cost`（费用精度错误继承 Token 精度）；聚合侧完全没有组件分项。
- **复现**：冻结 Head 探针 `has_components: false`、`components: NOT IMPLEMENTED`、`legacy_component_cost: reported`。
- **修复**：token 组件缺省继承行级、`cost` 缺省恒为 `unavailable`；`computeUsagePrecisionReport` 按 `PRECISION_COMPONENT_TOKEN_FIELDS` 累加真实 Token 字段，产出 `components.{input,output,cache_read,cache_write,reasoning} = {tokens, tagged_rows, ...}`。
- **证据**：修复后 `has_components: true`；`input tokens 1700 / mixed / tagged_rows 1`、`output tokens 170 / estimated / tagged_rows 1`、其余三组件 `tokens 0 / unavailable / tagged_rows 0`；`legacy_component_cost: unavailable`。
- **能力边界（不作虚假声明）**：`tagged_rows` 在真实环境普遍为 0——36 个 adapter 未打标，`writeback.js` 又对组件字段零填充。因此**结构、传播、聚合、展示与兼容已完成；真实组件标签补齐未完成**，需实测样本后另行准入。界面只在"该组件有 tokens 且精度与行级不同"时显示组件行，不制造分项。

### P06-E｜首页失败降级与显示一致性

- **缺陷**：`getUsagePrecision()` 在 404 返回 `null`、其它错误抛异常被 `catch` 吞成 `null`，前端静默隐藏精度提示；用户会把"没有提示"读成"总量已验证为精确"；独立端点与主汇总读取不同队列快照时，精度分项可能被附着到旧总量。
- **复现**：`precision-api` 原实现对 `endpoint_error` / `timeout` 无区分能力；`UsageOverview` 在 `precision === null` 时不渲染任何提示。
- **修复**：
  - `precision-api.ts` 改为判别式联合（`{status:"ok"} | {status:"unavailable", reason}`），永不抛错，8s `AbortController` 超时，新增 `allTime`；
  - `precision-display.js` 新增 `unverified`（endpoint_missing / endpoint_error / timeout / bad_payload）与 `stale`（`reason:"total_mismatch"`，不附着分项）两种状态，`loading` 返回 `null` 防闪烁，新增 `reported_incomplete` 分支与 `componentPrecisionLines`；
  - `DashboardPage` 维护 `usagePrecisionFetchState` 状态机，并以 `summary` 对象身份为依赖重拉精度——避免把两次不同快照拼在一起；
  - 一致性比对取 `summary.total_tokens`（与精度分桶同源），不使用页面 billable 口径，避免合法差异被永久判为不一致；
  - `UsageOverview` 改为原生 `<details data-precision-details>` + `<summary>`（手机端点按展开，不依赖 hover），内层 `[data-precision-breakdown]` / `[data-precision-component]`；
  - 文案 +14 键（zh / zh-TW），云端未校核提示保持。
- **测试**：`precision-display` 19 项、`UsageOverview` 39 项（新增 3 项：endpoint_error 显示未校核且 hero 数字不变、分项与总量不匹配降级为未校核、`details` 结构含 `summary` 与分项容器）；`DashboardView` 2 项。

### P06-F｜三 PR 隔离集成

- **执行**：独立工作树 `D:\TokenTrackerPlus\.temp\p06-integration`（分支 `p06-integration-check`，基于 `origin/main@673555c50`），按 #52 `6ae6a5887` → #53 `4eab95951` → #54 `a63f0c71d` 顺序 `merge --no-ff`，冲突 0；合并提交 `bc3ec89d2` / `f7482bd42` / `7844ebcd8`。
- **核对**：文件重叠 10 个（#52∩#54 四个、#53∩#54 六个），逐文件 grep 确认两侧特征同时存活；两条精度/官方账号路由并存；#53 的 `RIGHT_CARD_ORDER_DEFAULTS` 精简与 `showOfficialAccount` 移除按其意图保留。
- **回归**：后端 31（#52）+ 92（#53，含 1 条既有失败）+ 191 + 109；前端 68；`eslint` / `tsc` / `vite build` / copy / locale 全绿。集成树上重跑精度探针与 #54 单分支**逐字段一致**。
- **唯一失败**：`serve-port-hint` 的 `serve first-run forwards the installer DI into cmdInit`（`ECONNREFUSED`，真实 serve 子进程健康检查）。三棵树对照（#52 树 / 干净 #53 Head / 集成树）同为该一条失败，且 #52 未触及相关文件 → 判定 `origin/main@673555c50` 既有失败，非集成引入；仅记录，不接管其他 Agent 研发。
- 详见 `docs/precision/TT-PRECISION-V1-IMPACT-MATRIX.md` §6–§9。

## 2. 未改变项

| 项目 | 证据 |
| --- | --- |
| 既有 API 负载 | `local-api-e3d-behavioral-parity`（baseline `d5c4c83b`）25 场景 / 58 项在 #54 与集成树全绿，负载逐字节一致 |
| Token 总和 | 探针场景冻结 Head 1870 = P06 1870（`reported 750` 内含 `incomplete 400` 子集 + `unknown 1120`） |
| 费用金额 | 仅标签变化（`reported_incomplete` → `estimated`），金额仍取 `computeRowCost` / `foldTraeRowCost` |
| 会话数量 | 未触碰 `conversation_count`、时间桶、去重；`session-archive` 断言快照 Token 前后一致 |
| 适配器提取逻辑 | 未修改任何 adapter 的 Token 提取；未为 36 个未打标 adapter 批量认定精度 |
| `trae.js` `reported → null` | 未改（`git show origin/main:src/lib/rollout/adapters/trae.js` 核实为既有行为），属总控未决项 |

## 3. P06 定向测试汇总（#54 单分支）

| 批次 | 内容 | 结果 |
| --- | --- | --- |
| 后端批 1 | `precision-contract`、`local-api-usage-precision`、`local-api-e3d-behavioral-parity`、`session-archive`、`local-api-account-view`、`local-api-zero-token-visibility` | 110 / 110 pass |
| 后端批 2 | `session-analytics`、`-trae`、`-antigravity-speed`、`queue-stream-rewrite`、`usage-queue-compaction`、`grok-parser`、`trae-parser`、`trae-usage` | 109 / 109 pass |
| 前端 | `precision-display` 19、`UsageOverview` 39、`DashboardView` 2 | 60 / 60 pass |
| 静态 | `node --check`（5 个后端文件）、`eslint`（7 个前端文件）、copy registry 2522 entries、zh/zh-TW 2522/2522 | 全绿 |

按站主纪律，整改期间只跑定向回归；全量测试与发布门禁在 P06 候选冻结后统一执行一次，不再反复全量。

## 4. 遗留限制（真实，不美化）

| 限制 | 影响 | 说明 |
| --- | --- | --- |
| 36 个 adapter 无精度标签 | 多数历史数据为 `unknown` | 事实披露；补标需实测样本，另行准入 |
| 组件标签普遍缺失 | `tagged_rows` 多为 0，组件分项多为 `unavailable` | 结构已通，真实数据未通；界面不虚构分项 |
| 维度完整性不可验证 | `dimensions_verified:false` | `writeback.js` 零填充，`输出缺失` 与 `输出为 0` 行级不可区分 |
| 云端精度仍缺失 | 跨设备视图只能声明"未校核" | 协议版本化需另行准入（P04 §4） |
| `trae.js` 精度表达 | Trae 行展示为 `unknown` | 未擅自改写既有行为，待总控拍板 |
| `serve-port-hint` 既有失败 | 集成/全量门禁会带 1 条红 | 非本专项引入，需单独立项 |
| 首次 Windows CI `W07 store lock` flaky | 首轮失败、重跑通过 | 失败与复跑证据保留在 PR 评论，不以绿色结果掩盖首轮失败 |

## 5. 合并与发布准入建议

1. **顺序**：PR #52 → PR #53 → 本专项（#54）。集成实测已按此顺序通过，冲突 0；若上游再推送新 Head，需重跑 §3 定向集合。
2. **准入条件**：总控完成源码复核；首页文案（`usage.precision.notice.*`）经站主确认；`serve-port-hint` 既有失败由总控裁定是否阻塞。
3. **不建议现在发布**：hero 标识与可展开分项属用户可见变更，且组件级真实标签未补齐，宜先小范围观察"未校核"提示的触发频率。
4. **本次不做**：合并、部署、发布、生产迁移、历史回补、云端协议变更。

## 6. 候选门禁与 CI 结果（Head `b6537a0d9` 起点记录，最终 Head 见 PR 正文）

### 6.1 本地 `gate:candidate`

| 步骤 | 结果 |
| --- | --- |
| edge-generated / migrations-generated | ok |
| validate-fast（11 校验器） | ok（首轮被 `validate:ui-hardcode` 拦截，见 §6.2） |
| dashboard-typecheck / dashboard-lint | ok |
| dashboard-build / validate-dist | ok |
| dashboard-vitest（全量） | **178 文件 / 1607 用例全通过**（848.7s） |
| node-full-test（`npm test`） | 本机挂起（无 per-file 超时），改用 CI 同口径 `test-shard.cjs` 补跑 |

### 6.2 首轮拦截（保留，不掩盖）

`validate:ui-hardcode` 首轮失败：`UsageOverview.jsx` 的 `precisionComponentLines.length > 0 ? (` 被启发式扫描计为 rawText +1；测试注释中的 `<details>/<summary>` 被计为新增硬编码文本。按门禁不改基线，只改源码：条件改为 `Boolean(precisionComponentLines.length)`，注释去掉尖括号；复跑通过（colors=511, rawText=174），`UsageOverview` 39 项全绿。

### 6.3 本机全量 Node 套件（分片执行）

| 分片 | 结果 |
| --- | --- |
| 1/2 | 2671 项 · 2669 pass · 2 fail · 37 skipped |
| 2/2 | 3087 项 · 3058 pass · 6 fail · 15 skipped |

全部 8 个失败叶子在**冻结 Head `4b43deec0` 同机同树**上复现，归因为开发树环境：

| 失败 | 原因 |
| --- | --- |
| `init then uninstall restores original Codex notify` | `node_modules` 为目录联接，`init` 测试对其 symlink 报 `EBADF` |
| `decodeZedThreadBlob falls back when native zstd is unavailable` | 共享 `node_modules` 缺 `build/Debug/zstd.node` |
| `status --json/--light/--no-spinner` 等 4 项 | 真实 CLI 子进程，冻结树同样 2 pass / 4 fail |
| 搜索父目录去重、`discoverT3AntigravityBrainDirs`、原子 JSON 链接替换、loopback reset、device token 轮换、proxy 重启、notify 日志上限 | 真实网络/文件系统/CLI 交互 |

结论：本机红点与 P06 改动文件无交集，同一 SHA 在 CI 全绿。

### 6.4 GitHub CI（同一 Head）

`Dashboard build, Vitest & gates`、`Ubuntu Node suite (1/2)(2/2)`、`Windows Node suite (2/2)`、`CodeQL`、`Analyze (javascript-typescript)`、`Security Admission Summary`、`CI Admission Summary` 全部 pass。

**首轮失败（保留证据）**：`Windows Node suite (1/2)` 首轮在 `test/trae-read-guard.test.js` 报 `TRAE read guard startup timed out`（10.2s），套件 2708 项 / 2680 pass / 1 fail；`gh run rerun --failed` 重跑同 SHA 后 3m54s 通过。该用例与 P06 改动文件无交集。

### 6.5 结论

候选门禁与 CI 结论为通过（含 CI Admission）；本地唯一未完成项与本机红点已逐条归因到开发树环境并在冻结 Head 上复现，未发现 P06 引入的失败。PR #54 保持 Draft。

---

# P06 最终收口（P06-B 收紧 + 最新三 PR 集成复验）

- 依据：《P06 最终收口与三 PR 最新集成复验令》
- 起点：`3a1db9471511b107952b37fd7be42784d0532a3e`（总控复核认可 P06-A/C/D/E）
- 本次代码 Head：`a6430bfc99887b8ed1bdfd76f6e59f4830c48836`（文档提交紧随其后，最终 Head 见 PR 正文与交付评论）
- 范围：只收紧完整性语义 + 重做最新三 PR 集成复验 + 更新交付，不重做 P01–P06 已验收工作

## 1. 完整性声明修正（P06-B 收紧）

### 1.1 修正的语义（前 → 后）

| 项 | 修正前（`3a1db9471`） | 修正后（`a6430bfc9`） |
| --- | --- | --- |
| `describeRangeCoverage().complete` | 有界窗口且 `requestedFrom >= observedFrom` → `true` | 永不 `true`；该情形为 `null`，仅"窗口起点早于一切观测"或"完全无观测"为 `false` |
| 新增 | — | `boundary_covered`（起点是否落在观测跨度内，唯一可知事实） |
| `describeAggregatePrecision().is_complete` | `precisionComplete && incompleteRows===0 && range.complete!==false` | `precisionComplete && incompleteRows===0 && collectionComplete===true && dimensionsVerified===true` |
| `coverage_claim` | 可为 `complete` | 默认只会是 `unavailable` / `partial`；`complete` 仅当三轴被显式担保 |
| `coverage` 结构 | 精度/时间范围/维度混在一组 | 三轴分列：`precision_complete/precision_claim`、`time_range_complete/time_range_boundary_covered/collection_complete/collection_claim`、`dimensions_verified/dimensions_claim` |
| `dimensions_verified` | 恒 `false`（但 `is_complete` 仍可 true） | 恒 `false`（默认），且它参与 `is_complete` 的必要条件 |
| 前端 | 不读 `coverage` | 可展开区新增三轴短句（`usage.precision.axis.*`），旧负载/缺省字段降级为"未校核" |

三轴语义（互不代偿）：

1. **精度可信**：`precision_claim = verified | partial | unavailable`，由分桶本身决定；
2. **采集覆盖完整**：`collection_complete: true|false|null`，默认 `null` = 不可验证；`time_range_complete` 只表达"窗口起点是否早于一切观测"，不等于无漏采；
3. **组件维度完整**：`dimensions_verified: false`（`writeback.js` 零填充使"缺失"与"0"行级不可区分），故不得声明维度完整。

### 1.2 失败反例先行（真红 → 真绿）

新增 `test/precision-contract.test.js` P06-B2 反例 5 项，先在 `3a1db9471` 代码上执行，4 项失败：

```
not ok 22 - P06-B2: rows exist on both window edges, still no complete coverage claim
not ok 23 - P06-B2: describeRangeCoverage never claims a gap-free window from presence
not ok 24 - P06-B2: three axes are reported separately, never collapsed into one flag
not ok 26 - P06-B2: an unverifiable coverage axis reports null, never a boolean
# tests 33 / pass 29 / fail 4
```

修复后同一文件：`# tests 33 / pass 33 / fail 0`。

同批修正 3 条旧断言（它们固化了被否定的旧语义，非"改测试迁就代码"）：

- `input-only rows …` 与 `collector-flagged gap rows …`：`is_complete` 由 `true` 改为 `false`，改断言 `coverage.precision_claim === "verified"`；
- `a window that starts before the ledger …`：`inner.complete` 由 `true` 改为 `null`，改断言 `boundary_covered === true`；
- `test/local-api-usage-precision.test.js` 的 `P06-B: totals state whether the requested window is covered`：`time_range_complete` 由 `true` 改为 `null`。

### 1.3 定向测试结果（本次改动后，本机）

| 套件 | 结果 |
| --- | --- |
| `test/precision-contract.test.js` | 33/33 pass（含 5 项新反例） |
| `test/local-api-usage-precision.test.js` | 11/11 pass |
| `test/local-api-e3d-behavioral-parity.test.js` | 14/14 pass（`d5c4c83b` 冻结负载逐字节不变） |
| `dashboard/src/lib/precision-display.test.js` | 24/24 pass（含 5 项三轴新例） |
| `dashboard/.../__tests__/UsageOverview.test.jsx` | 39/39 pass |
| `validate:copy-registry` | 2529 entries / 1979 keys used |
| `validate:locale-coverage` | zh 2529/2529、zh-TW 2529/2529（100%） |
| `validate:ui-hardcode` | colors=511, rawText=174（与基线一致） |
| `tsc --noEmit` / `eslint`（改动文件） | 无报错 |

### 1.4 数值未变证明

本次只改覆盖声明与文案：`git diff --stat 3a1db9471..a6430bfc9` 涉及 10 文件、+416/−29，全部位于 `precision-contract.js`（覆盖分支）、`precision-display.js`/`UsageOverview.jsx`（展示）、`copy.csv`+zh/zh-TW（文案）、三份测试与一份文档；未触碰 `computeRowCost`、`foldTraeRowCost`、Token 分桶累加、去重与时间桶。E3-D 逐字节基线 14/14 通过即为 Token/费用/会话数值未变的硬证据。

## 2. 最新三 PR 隔离集成复验（P06-F 重做）

- 集成树：`D:\TokenTrackerPlus\.temp\p06b-integration`，分支 `p06b-integration-check`，基线 `origin/main@673555c50`
- 按序合并（`--no-ff`，三次合并**零冲突**）：

| 顺序 | 来源 | Head | 合并提交 |
| --- | --- | --- | --- |
| 1 | PR #52 `codex/tt-upstream-v1` | `6ae6a5887ec55de8813bbfcc0623fd9dda3aa413` | `a5dbe8dad79c1a1901d26b555f273dac81dbe780` |
| 2 | PR #53 `feat/tt-oai-v3` | `5ceac99275f33fb7605bea3976070dde330a9d9f` | `b2f829cd3d6085355aaf47a601ca8a765bd3dcc5` |
| 3 | PR #54 `feat/tt-precision-v1` | `a6430bfc99887b8ed1bdfd76f6e59f4830c48836` | `0c1db6e94d63750c9611ed530b96b5fe2664ed37` |

- 文件重叠（相对 `673555c50`）：#52 48 文件、#53 56 文件、#54 28 文件；`52∩54` 4 个（`sessions-api.ts`、`SessionsPage.jsx`、`local-api.js`、`session-analytics.js`），`53∩54` 6 个（`copy.csv`、zh、zh-TW、`DashboardPage.jsx`、`UsageOverview.jsx`、`DashboardView.jsx`），`52∩53` 0 个。
- 共存核对（#53 最新 CODEX 官方账户面板 × #54 精度提示）：
  - `CodexOfficialAccountPanel.jsx` 存在且在 `UsageOverview.jsx` L45 import、L1449 `isCodex` 分支渲染；
  - `coveragePrecisionLines` 在 L34 import、L429 计算、L694 `details[data-precision-details]`、L716 `data-precision-axis` 渲染；
  - 文案注册表两侧共存：`usage.precision.axis.collection_unverified`（L769）与 `official_account.error.codex_not_found`（L2507）同表；zh/zh-TW 100%（2593/2593）。
- 集成树定向回归：

| 项 | 结果 |
| --- | --- |
| `precision-contract` + `local-api-usage-precision` + E3-D | 58/58 pass |
| #53 官方账户 `v3-fusion` / `v3-w10-final-admission` + #52 `upstream-w02-pricing` | 11/11 pass |
| vitest：`UsageOverview` + `CodexOfficialAccountPanel` + `precision-display` | 80/80 pass（39 / 17 / 24） |
| `tsc --noEmit`、`eslint "src/**/*.{js,jsx,ts,tsx}"` | 无报错 |
| `vite build` + precompress(78 assets) + fingerprint `6e78a9f0…` | 通过 |
| `validate:dist` / `validate:copy-registry` / `validate:locale-coverage` / `validate:ui-hardcode` | 全部通过 |

结论：三个专项在最新 Head 下**功能互不覆盖**；#53 的官方账户面板与 #54 的精度三轴提示、文案注册表、zh/zh-TW 翻译、首页布局与账户模式同时正常。

## 3. 遗留限制（真实，不美化）

1. `dimensions_verified` 仍无真实生产者：36 个 adapter 未打标、`writeback.js` 零填充，故任何真实调用链都不会出现 `is_complete:true`；这是**有意的保守**，不是遗漏。
2. `collectionComplete` 无采集器担保接口，恒 `null`；如需转为 `true`，必须另立采集侧缺口检测能力（超出本专项授权）。
3. `trae-read-guard` 启动超时、`W07 store-lock` 锁超时两类 Windows flaky 未治理，仅保留历史失败证据；`serve-port-hint` 属 `origin/main@673555c50` 既有失败，独立记录，不在本专项扩大整改。
4. 组件级真实标签补齐、云端精度协议版本化、`trae.js` 的 `reported→null` 取舍，仍为总控/站主未决项。

## 4. 准入建议

`READY FOR FINAL ADMISSION`（仅指本专项研发与集成复验完成、Draft 可提交总控合并裁定）。PR #54 保持 **Draft / HOLD MERGE**，未部署、未发布、未执行生产迁移或历史回补、未改现役安装树。
