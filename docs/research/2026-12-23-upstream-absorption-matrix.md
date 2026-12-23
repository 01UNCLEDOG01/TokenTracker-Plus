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
