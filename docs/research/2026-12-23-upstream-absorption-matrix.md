# 上游 TokenTracker / Token Monitor 吸收研究矩阵（2026-12-23）

- **本地基线 Commit**：`a5851145dca068652ef571e784cfcb7b44e1b985`（`main` = `origin/main`，`v1.63.6`）
- **状态**：研究归档与 4 条独立 **Draft PR**（全部未合并、未发布、未改变生产环境）
- **范围说明**：本文件仅记录本次源码核查结论、真实缺口、对应 Draft PR、已验证与未验证边界，以及后续待办；不重复既有的设计、架构或隐私文档。

## 一、源码级研究矩阵

| 优先级 | 候选主题 | 上游证据 | 仓库相对源码位置 | 当前基线实现（`a5851145`） | 真实缺口 | 处置 / Draft PR |
|---|---|---|---|---|---|---|
| **P0** | DSH zstd 异步有界解压与上下界分离 | `xiufengsun/TokenTracker` `#1304` (`cd5cdf3f`) | `src/lib/rollout/core/zstd.js`、`test/deepseek-harness.test.js` | 已保留异步 `zlib.zstdDecompress` 与 `128 MiB` `DEFAULT_ZSTD_TEXT_MAX_BYTES` 上限，含 `frameUpperBound` 预检与 `@mongodb-js/zstd` 回退。 | ① 缺 `minTotalContentBytes`（raw/RLE 下界与 compressed 块上界未分离），合法无 FCS（帧内容长度头）压缩帧易误拒；② 原生异步解压未传 `{ maxOutputLength }` 按剩余总预算逐帧限制；③ 回退 `@mongodb-js/zstd` 缺保守上界预检拦截。 | Draft PR [#74](https://github.com/01UNCLEDOG01/TokenTracker-Plus/pull/74)（`fix/dsh-zstd-bounded` @ `b49a15407d47225adc8f678839c8133732e41fd3`） |
| **P1** | Command Code 月度额度窗口 | `xiufengsun/TokenTracker` `#1308` (`a1eabef5`) | `src/lib/commandcode-limits.js`、`dashboard/src/ui/dashboard/components/usage-limits-provider-specs.js`、`dashboard/src/content/copy.csv`、`dashboard/src/content/i18n/{zh,zh-TW,ja,ko,de}/core.json` | 仅展示 `5h`（`primary_window`）与 `weekly`（`secondary_window`）滚动窗口，套餐表仅存显示名。 | 缺内置套餐月额表与活跃套餐月度积分池反算（`pool = max(planMonthly, monthlyRemaining) + purchased + free`）、非 `active`/未知套餐/非有限数保护（`normalizeCommandcodeWindow` 与 `deriveCommandcodeMonthlyWindow` 的 `numeric()` 需拒绝 `±Infinity`/`NaN`）及六语 `limits.label.command_code_monthly` 行。 | Draft PR [#75](https://github.com/01UNCLEDOG01/TokenTracker-Plus/pull/75)（`feat/commandcode-monthly-window` @ `d835fd641864678d929b357021224eaae253da9f`） |
| **P1** | Antigravity 被周额度禁用的 5h 窗口 | `Javis603/token-monitor` `#2193`（`probe.js` / `presentation.js`） | `src/lib/usage-limits.js` (`normalizeAntigravityQuotaSummary`)、`test/antigravity-partial-windows.test.js`、`dashboard/src/ui/dashboard/components/UsageLimitsPanel.test.jsx` | `makeWindow` 仅接受直接 `typeof remainingFraction === "number"`，缺失即返回 `null`；忽略 `disabled`/`description` 及嵌套 `remaining` 字段。 | 当同组周桶原始剩余 `<= 0` 且 `5h` 桶显式标记 `disabled: true` + 周限说明前缀时，会直接丢弃 `3p-5h` / `gemini-5h` 窗口及自带 `resetTime`。必须严防把未知缺失值或四舍五入显示为 `100%` 的周桶（如 `0.004` 剩余）误判为耗尽。 | Draft PR [#76](https://github.com/01UNCLEDOG01/TokenTracker-Plus/pull/76)（`fix/antigravity-blocked-5h` @ `db8d32662e3464889a4bcaee4c59fe2ca7d9add0`） |
| **P1** | MiniMax Code `advisor` `toolResult.details` 用量漏计 | `Javis603/token-monitor` `#2210` / `Javis603/tokscale@8ec6738d` (`mcode.rs`) | `src/lib/rollout/adapters/pi-family.js`、`src/lib/minimax-session.js`、`test/minimax-code-parser.test.js`、`test/minimax-session.test.js` | 两处仅计 `role === "assistant"`；`minimax-session.js` 对 `role === "toolResult"` 仅记 `tool_calls`/`tool_failures` 后跳过，丢弃 `toolName === "advisor"` 的 `details.{providerId, modelId, inputTokens, outputTokens}`。 | 漏计顾问模型用量；升级前旧游标已扫描完前缀，需通过**按文件**原子暂存且失败即停（fail-closed）的 `advisorBackfillVersion: 1` 仅回填 `advisor` 行，避免 `seenIds` 淘汰后双计历史 `assistant` 行或尾部 `advisor` 行，且单文件失败不影响其他文件进度。 | Draft PR [#77](https://github.com/01UNCLEDOG01/TokenTracker-Plus/pull/77)（`fix/minimax-advisor-usage` @ `0fa6dfcd45ec38772104759ae73370e3b743b990`） |
| **P2** | CLI 热路径记忆化缓存 | `xiufengsun/TokenTracker` `#1325` (`3c3cb322`) | `src/lib/pricing/index.js`、`src/lib/pricing/matcher.js`、`src/lib/local-api.js`、`src/lib/static-server.js` | `getModelPricingInfo()` **已存在**按 `revision` 管理的 `pricingInfoCache` 正向缓存（并返浅拷贝）；并非完全缺失。 | 剩余 4 项独立缺口：① `getModelPricing()` 正向命中未缓存；② `matcher.js` LiteLLM/正则预索引；③ `local-api.js` 时区日期键缓存；④ `static-server.js` 注入版 `index.html` 缓存与压缩。 | 后续待办（先建本机性能基线，防限时促销价误缓存） |
| **P2** | macOS 菜单栏 Core Animation 图层动画 | `xiufengsun/TokenTracker` `#1331` (`cbaf8b10`) | `TokenTrackerMac/TokenTrackerBar/TokenTrackerBar/Services/{StatusBarController,MenuBarAnimator}.swift` | 正式打包工程为 `TokenTrackerBar`（非旧目录 `TokenTrackerMac/Sources/`）；已支持 `accessibilityDisplayShouldReduceMotion` 与 `DynamicIslandController` 联动，但仍每帧写 `button.image`。 | 未迁至 Core Animation 子图层关键帧播放。 | 后续待办（保留 Reduce Motion 与 Dynamic Island 联动；本机实测 CPU 与 WindowServer） |
| **P3 / 按需** | 新模型定价独立核价、会话 SWR、其他工具源 | TT `#1318–#1330`、TT `#1291`/`#1315`、TT `#1189`/`#934`、TM `#2203`/`#2111` | `src/lib/pricing/curated-overrides.json`、`dashboard/edge-patches/**`、`src/lib/session-analytics.js` | 已有 `gpt-6-cyber`、`step-5-preview`、`mimo-v2.6-flash(-free)`；`glm-5.3-flashx` 仅在 `model-debuts.json` 有首发日。其余模型、SWR、FreePi、豆包、Raven、Augment、Codex 云任务未接入。 | 不可批量搬运上游价格或吸收 `-free` 归零规则；不可无性能基线盲目引入 SWR。 | 后续待办：定价逐模型核官方价单（不可核实标 `UNKNOWN`）并同步 Edge 与总额对账；SWR 先建基线；其余新源按需另议 |

## 二、已验证事项（Verified）

- **4 条 Draft PR 均已通过 TDD（先失败后通过）+ 针对性测试 + `npm run validate:fast`（11/11）+ 最终独立只读代码审查（4/4 SHIP）**：
  - **PR #74 (`fix/dsh-zstd-bounded`)**：`test/deepseek-harness.test.js` `34/35` → `35/35`（含 `maxOutputLength` 参数断言与 `remaining === 0` 下 0/1/2 字节尾帧校验）、`test/rollout-modular-parity.test.js` `3/3`、`test/rollout-parser.test.js` 通过。
  - **PR #75 (`feat/commandcode-monthly-window`)**：`test/commandcode-limits.test.js` `29/35` → `37/37`（含 `±Infinity`/`NaN`/`""`/`true`/`past_due`/不活跃省略 `tertiary_window`）、`UsageLimitsPanel.test.jsx` `88/88`、`dashboard` `typecheck` 通过；六语 `limits.label.command_code_monthly` 齐备（`ja`/`ko` 保持 `"Monthly"`，与既有 `opencode_go_monthly` 一致）。
  - **PR #76 (`fix/antigravity-blocked-5h`)**：`test/antigravity-partial-windows.test.js` `3/5` → `7/7`（含原始 `weeklyFrac <= 0` 判断、`0.004` 剩余不误触发、陈旧 `remainingFraction: 1` 覆盖、跨组隔离、嵌套结构与 `[0, 1]` 钳位）、`test/usage-limits.test.js` 通过、`UsageLimitsPanel.test.jsx` 定向 `1/1`（验证 `Cl 5h` 显示 `100%` 及自身重置时间且不同于 `Cl 7d`）。
  - **PR #77 (`fix/minimax-advisor-usage` @ `0fa6dfcd`)**：`test/minimax-code-parser.test.js`（`13/13`，TDD 修复前 `9/13` 失败 4 条：打开失败读尾、中途出错读尾、多文件 B 失败读尾、回填中追加漏尾）+ `test/minimax-session.test.js`（`3/3`）+ `test/rollout-modular-parity.test.js`（`3/3`）共 **`19/19`** 通过（已覆盖按文件原子暂存、`open`/`EIO` 失败即停不读尾不推偏移不打标、`>10,000` `seenIds` 淘汰后重试不双计、多文件隔离、回填期间追加文件、截断/`inode` 变化/不完整尾行、严格非负整数校验、`tool_calls`/`tool_failures` 保留）；`npm run validate:fast` `11/11`。

## 三、未验证事项与真实环境限制（Unverified）

- **MiniMax Code 真实本机样本缺失（PR #77）**：构建机不存在 `~/.minimax` 或 `~/.mavis` 历史数据，全部验证仅基于对齐 `tokscale@8ec6738d` 源码契约的合成夹具，**不构成真实 MiniMax Code 桌面端/CLI 数据验收**。SQLite `local_runtime_token_usage`（`proactive`/`final` 审查模式与缓存拆分）暂缓接入，待取得真实样本确认重试去重策略后再评估。
- **Node 20 真实运行时回退（PR #74）**：`@mongodb-js/zstd` 回退分支是在 Node `v22.23.4` 下通过将 `zlib.zstdDecompress` 置为 `undefined` 模拟验证，尚未在原生 Node 20 运行时上实测；且恶意伪造 FCS 头在 Node 20 回退路径仍属既有边界（Node 22+ 受 `maxOutputLength` 硬拦截）。
- **在线鉴权接口联调（PR #75 / #76）**：Command Code 月度额度与 Antigravity 被禁用 `5h` 窗口均基于单元/组件夹具与既有真实结构样本验证，本轮未对真实在线鉴权账号发起实时接口验收。
- **macOS Intel 性能（后续待办 `#1331`）**：上游 `#1331` 仅在 Apple Silicon 上验证，最初报障的 Intel 机型未验证；不可将 Apple Silicon 结果外推至全部 Mac。
- **已闭环的历史风险（PR #77 `0fa6dfcd`）**：原「旧前缀回填失败仍继续处理新增尾部并推进 offset，导致 `seenIds` 淘汰后重试双计尾部 advisor 行」的账本一致性风险已关闭（改为原子暂存 + fail-closed 失败即停 + 按文件 `advisorBackfillVersion: 1` + 成功后 re-stat 处理并发追加）。
- **既有非阻断观察**：`limits.codex_credits.detail` 缺德语翻译（回退英文 `copy.csv`）；若文件在**前缀回填期间**被并发原地截断并写入全新 advisor 行，则仅在两次同步间 `seenIds` 淘汰超过 10,000 条时存在理论重计边界（正常并发追加、回填失败、预存截断与 `inode` 替换均已覆盖）。

## 四、后续待办

1. 视站主决策按序审核、跑完 CI/CodeQL 后再决定是否合并 Draft PR #74–#77。
2. 取得真实 MiniMax Code 会话样本后完成 PR #77 真实验收，并评估是否补充 SQLite `local_runtime_token_usage`。
3. 独立开展第三阶段：`#1325` 剩余 4 项性能基线与优化、`TokenTrackerBar` Core Animation（含本机实测）、新模型逐项官方核价（剔除 `-free` 归零）、会话 SWR 本机性能基线。

## 五、第五阶段（TT-UPSTREAM-V1）发布准入与全量盘点（2026-12-24）

基线：`main` @ `a5851145dca068652ef571e784cfcb7b44e1b985`（Latest Release `v1.63.6`）。本表基于实时 Git / GitHub API 核验，**全部保持 Draft，未合并、未发布、未改生产环境或 Supabase**。

### 5.1 待合并成果实时盘点矩阵

| PR | 分支 | HEAD SHA | CI / CodeQL 实时状态 | 独立审查 | 文件交叉 / 冲突提醒 | 准入裁定 |
|---:|---|---|---|---|---|---|
| `#74` | `fix/dsh-zstd-bounded` | `b49a1540` | `CLEAN`（11 ✅ / 3 ⏭️） | `SHIP` | 与 `#52` 重叠 `zstd.js` | **GO**（Wave 2） |
| `#75` | `feat/commandcode-monthly-window` | `d835fd64` | `CLEAN`（11 ✅ / 3 ⏭️） | `SHIP` | 与 `#76` 同改 `UsageLimitsPanel.test.jsx`（`changed in both`） | **GO**（Wave 2，触发 `MINOR` `v1.64.0`） |
| `#76` | `fix/antigravity-blocked-5h` | `db8d3266` | `CLEAN`（11 ✅ / 3 ⏭️） | `SHIP` | 与 `#75` 同改 `UsageLimitsPanel.test.jsx`；与 `#52` 重叠 `usage-limits.js` | **GO**（Wave 2） |
| `#77` | `fix/minimax-advisor-usage` | `0fa6dfcd` | `UNSTABLE`（5 ❌） | `SHIP`（代码逻辑） | 无本批内部冲突 | **HOLD**（3 项阻塞，见 5.2） |
| `#78` | `docs/upstream-research-matrix-20261223` | 本提交 | Docs gate `CLEAN` | — | 仅研究索引文档 | **GO**（Wave 1 文档归档） |
| `#79` | `perf/macos-menubar-core-animation` | `efc6784d` | `CLEAN`（11 ✅ / 3 ⏭️） | `SHIP` | 仅 `TokenTrackerMac` 客户端 | **GO**（Wave 2 macOS 独立打包；Intel/物理双屏 `UNVERIFIED`） |
| `#80` | `docs/new-model-pricing-audit-20261224` | `f19333a3` | Docs gate `CLEAN` | — | 仅核价清单，零定价代码改动 | **HOLD**（等待站主逐 SKU 裁定；与 `#52` 涉及同一组定价/Edge 文件） |
| `#81` | `perf/cli-hot-path-memoization` | `c6a4f0c1` | `CLEAN`（11 ✅ / 3 ⏭️） | `SHIP` | 与 `#83` 同改 `local-api.js`（自动无冲突合并）；与 `#52` 重叠 | **GO**（Wave 2，可与 `#86` 择一） |
| `#82` | `docs/sessions-swr-baseline-20261224` | `171f3a11` | Docs gate `CLEAN` | — | 仅基线研究文档 | **GO**（Wave 1 文档归档） |
| `#83` | `fix/sessions-l1-stale-latch` | `9b7e51eb` | `CLEAN`（11 ✅ / 3 ⏭️） | `SHIP` | 已修复 CI 时序抖动；与 `#81`/`#52` 同改 `local-api.js` | **GO**（Wave 2） |
| `#84` | `perf/codex-session-index-decouple` | `d698a24d` | `CLEAN`（11 ✅ / 3 ⏭️） | `SHIP` | 与 `#85` 在 `session-analytics.js` 约 5684 行有 1 处小重叠（已在 `#86` 解决）；与 `#52` 重叠 | **GO**（Wave 2） |
| `#85` | `perf/antigravity-per-session-cache` | `3a845c8a` | `CLEAN`（11 ✅ / 3 ⏭️） | `SHIP` | 已修复 Windows `EBUSY` 与 NTFS `chmod` 测试；与 `#84`/`#52` 同改 `session-analytics.js` | **GO**（Wave 2） |
| `#86` | `integration/perf-joint-81-83-84-85` | `13a50b87` | W02 联合验收候选中（见回执） | `SHIP` | 整合 `#81+#83+#84+#85` 替代逐个解冲突 | **联合候选 Draft**（勿与 `#81/#83/#84/#85` 重复合入） |
| `#52` | `codex/tt-upstream-v1`（外部在途） | `efa83dd9` | `CLEAN`（11 ✅ / 3 ⏭️） | 外部自有 | 改 52 文件，重叠 `zstd.js`、`usage-limits.js`、`pricing/*`、`local-api.js`、`session-analytics.js` 及全部 8 个 Edge 副本 | **Wave 0 先协调**（禁止擅改） |

*注：Dependabot 开放 PR `#4`（`CONFLICTING/DIRTY`）、`#8`（`UNSTABLE`）、`#62`（`UNSTABLE`）、`#63`（`CLEAN`）属独立依赖维护，未纳入本次上游功能批次。*

### 5.2 W04 既有成果再裁定与 W02/W03/W05 验收摘要

- **PR `#77` HOLD 的 3 项真实阻塞**：① 本机仍无真实 `~/.minimax`/`~/.mavis` 样本（合成夹具不代表真实验收）；② CI 失败：`test/rollout-e3a-behavioral-parity.test.js:1354`（`19 !== 20`）；③ CodeQL 失败：`test/minimax-code-parser.test.js` 5 条 TOCTOU 告警（`536/635/729/916/950`）。单独冻结，不拖累其余 PR。
- **W02 联合验收（PR `#86` @ `13a50b87`）**：`local-api.js` 自动无冲突；`session-analytics.js` 单处 overlay 合并已保留双源；`test/joint-perf-acceptance.test.js` `3/3`（冷/暖 `27.9ms → 1.5ms`，`positiveCache=4096/4096`，70,050 时间戳 `rssDelta=49.2MiB`）；关联测试集 `207+` 既有项通过、`validate:fast` `11/11`、与 `main` 账务/身份/金额对比 `PARITY EXACT MATCH: true`；独立审查 `SHIP`。
- **W03 macOS 隔离应用实测（PR `#79` @ `efc6784d`）**：独立构建 `TokenTrackerPlus-W03.app`（`com.tokentracker.bar.w03test`，无 `EmbeddedServer`，零影响现役 PID `28661`），全部 7 种菜单栏图标（`clawd`/`cat`/`bot`/`pet`/`gengxu`/`yeacat`/`static`）+ 灵动岛开关 + 深浅主题均正常启动与退出（RSS `105.8–123.4 MiB`）。重负载 `bot` 风格 12 秒稳态 CPU 为 **`0.040s`（`0.33%`）**，同窗现役 `v1.63.6` 进程为 **`0.590s`（`4.92%`，累计已耗 `69:54.72`）**，CPU 下降约 **`93.2%`**。**未验证边界**：Intel Mac 与物理双屏因硬件缺失仍为 `UNVERIFIED`。
- **W05 定价隔离（PR `#80` @ `f19333a3`）**：零定价代码/Edge 改动；已补全逐 SKU 裁定表、限时免费/2× 推导/历史重算提示及 Tier 2 `UNKNOWN` 清单；已核实 `antigravity::gemini-4-helium` 的 `output_tokens` 与 `reasoning_output_tokens` 严格互斥（`antigravity.js:552-562,924-958`、`pricing/index.js:328-355`、`60/60` 本地行核验），更新后 61 行含推理投影为 **`$115.55`**（较不含推理高 `$4.47`），全部候选 128 行合计差额 **`+$168.84`**。

### 5.3 最小充分合并顺序与版本建议

1. **Wave 0（合并前置协调）**：由站主先裁定外部在途 PR `#52` 与本批 `#74`–`#86` 的先后顺序及冲突归属。
2. **Wave 1（研究归档，不升版）**：`#78`、`#82`。
3. **Wave 2（修复 + 性能 + 新窗口，合并后建议升 `MINOR` `v1.64.0`）**：
   - `#74` → `#76` → `#75`（`UsageLimitsPanel.test.jsx` 合入时对齐测试块）→ `#86`（或按序 `#81` → `#83` → `#84` → `#85`）→ `#79`（macOS 独立打包并在发布说明注明 Intel/物理双屏未验证）。
4. **Wave 3（HOLD / 站主裁定后再立项）**：`#80`（签核 SKU 后单开代码 PR 同步 8 个 Edge 副本）；`#77`（补齐真实 MiniMax 样本 + E3-A 断言 + CodeQL 测试修复）。

## 六、第六阶段主线协调与最终发布准入（2026-12-24）

基线：`main` @ `a5851145dca068652ef571e784cfcb7b44e1b985`（`v1.63.6`，零漂移）。全部保持 **Draft**，未合并、未打 Tag、未发布、未改动定价代码/Edge 副本或生产 Supabase。

### 6.1 PR `#52`（`codex/tt-upstream-v1` @ `efa83dd9`）跨专项协调裁定

`#52` 基于 **`v1.62.0`（`aad06648e`）**，落后主线 **6 个版本**，共 52 文件（`+4,363 / -191`）。**结论：严禁整枝合并或强行 rebase；按如下处置表拆解，原分支未作任何改动。**

| `#52` 子项 | 提交 | 分类 | 最终处置 |
|---|---|---|---|
| W01-C（DSH 无 FCS zstd） | `7fd08a45` | 等价重复（`#74` 更严） | 由 `#74`（已合入 `#87`）替代；`#74` 在回退路径额外做解压后上限校验 |
| W01-A（Codex/Grok 东时区 `offsetMinutes`） | `dfeb43d6` | 独有有效修复 | 已 cherry-pick 合入 **`#87`**（`4d26b548`） |
| W01-B（Qoder 不可读/部分扫描保护） | `78d741de` + `37d541f0` | 独有有效修复 | 已 cherry-pick 合入 **`#87`**（`20a5cae7` + `9e38e2f4`） |
| W01-D（Codex TOML 注释忽略） | `e485958c` | 独有有效修复 | 已 cherry-pick 合入 **`#87`**（`11aa3822`） |
| W03（非 Antigravity SQLite `-shm`/0 字节 `-wal`） | `e346f434` | 部分重复 + 独有缺口 | 已手术式移植进 **`#87`**（`7870451e`），**完整保留** `#86` 的 `ctimeMs`、Antigravity `-journal`/chunks/summaries 与 `.antigravity-incomplete` |
| W04（Antigravity `hub_*.json` 与 `agy` CLI） | `678cdb9f` / `6ae6a588` / `310f0b8f` / `efa83dd9` | 语义冲突 + 未实测 | **暂缓**：`agy` CLI 缺真机验证，且 `parseAntigravityCliUsage()` 会丢弃 `disabled` 桶与 `description`（直接回归 `#76`）；后续单开 PR 仅先做 2.34+ hub 发现 |
| W05/W06（扩展 Sessions SWR + `SessionsPage` UI） | `7d02e59f` / `6ae6a588` | 语义冲突（碰撞 `#83`/`#85`） | **暂缓**：重写 `/api/sessions` 且 `INCOMPLETE_MARKER_SUFFIXES` 漏 `.antigravity-incomplete`；后续基于 `#87` 独立立项 |
| W02（`MiniMax-M4-Highspeed` 与 Healthcare 定价） | `5861d6a8` / `506d1bd9` | 高风险定价/Edge | **排除 / HOLD**：未经站主批准；`src/lib/pricing/index.js:358` 误加 `model.includes("gpt-6.1-terra")` 静默开启存量模型 >272K 长上下文溢价；16 个 Edge/Supabase 文件落后 6 个版本。后续并入 `#80` 签核后统一修复 |
| W07 文档 | `67c1498e` / `13678ed2` | 过时文档 | 丢弃（面向 `v1.62.0`/`v1.63.0`） |

### 6.2 唯一最终发布候选：Draft PR `#87`（`integration/release-v1.64.0-rc1` @ `7870451e`）

- **集成范围**：`#74` + `#76` + `#75` + `#86`（含 `#81/#83/#84/#85`，不再重复单独合并）+ `#79` + `#52` 安全回移（W01-A、W01-B、W01-D、W03 手术移植）。**零定价/Edge 文件改动**。
- **验证证据**：
  - 隔离原生 **Node `v20.20.2`**（`zlib.zstdDecompress: undefined`，SHA-256 校验）：`deepseek-harness` + `rollout-modular-parity` **`34 pass / 0 fail / 4 skip`**。
  - `#75 + #76` 联合 UI：`UsageLimitsPanel.test.jsx` **`89/89 pass`**、`tsc --noEmit` 通过。
  - 综合 Node 回归（含 `TOKENTRACKER_E3A_REQUIRE_BASELINE=1` **`20/20`**、E3-D、`#86`、`#52` 回移、`pricing*`、`edge-pricing*`、`static-server*`）：**`798 pass / 0 fail / 2 skip`**；`check:edge-generated`、`check:migrations-generated`、`validate:fast` `11/11` 全过。
  - 本机真实账本零漂移（`4,141` 行 RC1 vs `main`）：`tokDrift: 0`、`costDriftUsd: 0`（`$6,095.176197`）、`exactMatch: true`。
  - 独立只读审查：`SHIP`。
  - **macOS 全量打包与隔离升级**：`bundle-node.sh` → `package-macos.sh` → `verify-macos-package.cjs` 通过（universal `x86_64 + arm64`，`matchedInputs=845`，`packageFiles=1215`，DMG `125,658,718 B` SHA-256 `3b1f554c...2dee`，ZIP `105,782,310 B` SHA-256 `02de1d66...f357`）；端口 `17699` 隔离升级冒烟（旧 v52 sidecar 升至 v53，`USAGE_SUMMARY` 精确 `11800 tok / $0.038850`，`SESSIONS` `cold 7.1ms -> warm 0.5ms`，`pet.html` `200`）；隔离 GUI `bot` 启动与退出正常（`RSS 118 MiB`）。
  - **未验证边界**：Windows `.exe` 安装包因 macOS 无 `.NET SDK`（`NO_DOTNET`）未在本地构建，需由 Windows 主机或 `release-windows.yml` workflow 完成；macOS Intel 与物理双屏仍为 `UNVERIFIED`。

### 6.3 HOLD 项与最终合并顺序

- **PR `#77` @ `994db659`（已修阻塞，仍 HOLD）**：E3-A `20/20` 双跑一致性与 5 条 CodeQL `js/file-system-race` 告警已修复（独立审查 `SHIP`，GitHub CI **`CLEAN` 11/11**，开放 CodeQL 告警 **`0`**）。因本机无真实 `~/.minimax`/`~/.mavis` 样本，继续独立 **HOLD**，未混入 `#87`。
- **PR `#80` @ `f19333a3`（独立 HOLD）**：[2026-12-24-new-model-pricing-audit.md](https://github.com/01UNCLEDOG01/TokenTracker-Plus/blob/f19333a3/docs/research/2026-12-24-new-model-pricing-audit.md)，零代码改动，待站主逐 SKU 签核后与 `#52` W02 合并立项。
- **最终推荐合并顺序**：
  1. **Wave 1（文档归档，不升版）**：`#78`、`#82`。
  2. **Wave 2（`v1.64.0` MINOR 发布）**：确认 `#87` CI 全绿后合入 `#87` 并升版至 `v1.64.0`（同步关闭已包含的 `#74/#75/#76/#79/#81/#83/#84/#85/#86`，勿重复合并；按 6.1 处置表关闭 `#52`）。
  3. **Wave 3（独立 HOLD）**：`#80`、`#77`、`#52` W04 hub / W05 扩展 SWR 后续专项。
