# Changelog

本文件记录 TokenTracker Plus 的**用户面要点**（新功能 / 修复 / 变更）。

- 内部工程台账（交接、门禁、已知问题、详细变更记录）不在本仓库内维护，本文件为唯一对外变更日志。
- 版本号遵循 SemVer：MINOR（x.y.0）为功能版本，PATCH（x.y.z）为修复版本。标注「热更批次」的版本未单独发布安装包，其内容随后续安装包进入安装器。
- 本项目与上游 [xiufengsun/TokenTracker](https://github.com/xiufengsun/TokenTracker)（MIT）的演进历史自 2026-10-29 起完全独立，上游吸收的功能一律显式移植并单独记账。

## [1.65.4] - 2027-01-02

- **Official pricing corrections for new SKUs**: Hy4 (50% launch rate through 2027-03-31 Beijing, restoring the list rate on 2027-04-01), Gemini 3.6/3.7 Flash (rates double on 2027-01-01; 3.7 is deprecated and routes to 3.8), LongCat 2.5, Grok 5 Beta (separate short and long-context tiers), and Arka 1.3 Max/1.2 Max/short id now resolve from published vendor rates instead of falling back to another model's card or $0.
- **Date-effective prices are chosen by each record's own usage day**, so records before an effective date keep the older rate while newer records use the new one, and an unpriced new SKU no longer inherits a neighbour's rate.
- **Kimi Code quota windows**: read the new `usages` response (weekly, 5-hour and monthly windows with used ratio and reset time), keep the legacy payload working, and never invent a window the plan does not have.
- **Codex user-fork replay**: identify user-created Codex forks by their thread origin so the first replayed turn and cross-batch cursor states are counted once, without dropping real usage when identity is uncertain.
- **Pi side-chain usage and Codex archive diagnostics**: count Pi side-chain model calls with their own provider and model, and report unreadable or oversized Codex compression archives (size limit, decode error, invalid UTF-8, read error) instead of silently skipping them.
- **Outcome totals use only models with outcomes**: the outcomes denominators no longer mix in models that have no outcome record, while cost-only totals stay available when no model has one.

## [1.65.3] - 2027-01-01

- **Official model pricing corrections**: reconcile curated and cloud price tables with the latest published rates across affected SKUs and close router-alias gaps that left some rows unpriced or mispriced.
- **Codex Priority pricing consistency**: carry Priority token subsets through local collection, upload, ingest and account rollups, and apply Priority/UltraFast premiums only to Codex-sourced usage using each model's own price-card multiplier.
- **Gemini 3.8 Flash usage-day pricing**: select Gemini 3.8 Flash rates by the record's own usage day on both local and cloud pricing, so records before 2027-01-01 keep the old rate and newer records use the new rate.
- **Leaderboard straddling-period pricing**: split weekly and cumulative leaderboard windows at price effective-date boundaries before pricing, avoiding double-counted or missed tokens in rankings.
- **Windows tray watchdog**: add an independent Windows watchdog utility that restarts a stopped tray process so usage collection can recover after crashes or sleep.
- **Cross-platform test stability**: remove real-clock and upstream-price dependencies from year-boundary and pricing-drift tests, and make the Windows Cline parser append-failure test deterministic.

## [1.65.2] - 2026-12-30

- **Codex Priority (Fast) billing reaches the cloud (#112)**: the CLI records the Priority token subset (input, cached, cache write, output, reasoning) per hour, persists it in the queue, and uploads it behind a length-conditional wire trailer; ingest and the seven account endpoints price that subset at the Codex Priority multiplier, so the cloud account view matches the local ledger. `sync --backfill-priority-cost` re-sends already-uploaded history once.
- **gpt-6.1-terra and gpt-6-luna Priority rows are priced at the published 2x**: both model pages state Fast mode costs 2x Standard, but neither carried a multiplier, so their recorded Priority subsets were billed at Standard locally and in the cloud while the private-account settlement path already assumed 2x. Standard, pure-Priority and mixed rows now agree across the local ledger, the account endpoints and settlement.
- **Decorated gpt-6-luna ids no longer fall to $0**: the local fuzzy table and the cloud matcher only recognised the bare id, so `gpt-6-luna-high`, `-fast`, `-priority` or an `openai/` prefix priced as unpriced. They now resolve to the same card as the bare id, matching how terra and sol already behaved.

## [1.65.1] - 2026-12-29

- Improve local usage attribution and reconciliation: unverified gateway observations are shown separately and never added to verified totals; preserve native session usage and existing history.
- Keep legacy CSV exports compatible, with optional usage-precision metadata; improve diagnostic accounting across day and account boundaries.
- Preserve existing cached quota information during temporary provider failures, with clearer unavailable and stale states.
- Harden historical Codex repair, derived caches and Windows update handoff; improve test fixture cleanup and privacy regression coverage.

## [1.65.0] - 2026-12-28

- **Signed Windows in-app updates (`#103`)**: After confirmation, the tray update check downloads `TokenTracker-Setup.exe` with its ECDSA P-256 signed `windows-update.json` manifest, verifies the version, size and SHA-256, installs silently into the current folder and relaunches. Without a bundled public key or a signed manifest it keeps opening the release page.

## [1.64.6] - 2026-12-28

- Improve usage accuracy for Antigravity forks, partial session records and Codex archives, preserve dashboard date links, exclude transient Git entries from outcome estimates, and refresh official Codex usage daily.

## [1.64.5] - 2026-12-28

- Keep official OpenAI and local Codex totals in the selected date range, preserve the range when refreshing, and distinguish missing official usage from zero supplement.

## [1.64.4] - 2026-12-27

- Keep the account heatmap on account data during fallback, show daily average cost for historical months, and hide unverified standalone Grok Bot quota readings.

## [1.64.3] - 2026-12-27

- **Grok shared quotas and account cache isolation (`#96`)**: Report the official shared Grok Build/Grok Bot usage pool once, separate legacy and on-demand readings, and prevent stale quota from crossing account switches.

## [1.64.2] - 2026-12-26

- **Cursor / Grok Build Windows auth and limits (`#95`)**: Decrypt Electron `safeStorage` session tokens in-process through the shared command runner, show Cursor usage as Grok Build, keep the Grok limits card labeled Grok, reuse Antigravity CSRF on HTTP fallback probes, and skip a stale official Cursor export so newer local ledger rows are not zeroed.

## [1.64.1] - 2026-12-26

- **Local midnight refresh**: The usage dashboard and heatmap now switch to the new local day automatically and catch up when the window resumes after sleep.
- **Official supplement snapshot consistency (`#88`)**: Pinned a single `getSupplementView()` snapshot per local API request in `/functions/tokentracker-usage-summary` (shared across `totals`, `official_supplement`, cost estimation, and rolling `last_7d`/`last_30d` windows) and memoized it across `supplement_range` and `settlement` in `/functions/tokentracker-official-account` GET so concurrent background syncs cannot tear one response across revisions.
- **Same-root official-account cache & snapshot fixes**: Reused inline `officialPayload.supplement` (including explicit `null`) in `/functions/tokentracker-official-account` GET to avoid a second `getDashboardPayload()` snapshot read; cleared derived supplement/fusion caches whenever `!current` in `getDashboardPayload()` (preventing ghost supplements after unbinding the last workspace without an explicit binding) and on `selectWorkspace`, `unbindWorkspace`, `rebindWorkspace`, and completed `syncNow()` state transitions; invalidated both in-memory and on-disk achievements caches on official-account mutation POST actions. No pricing, Edge function, or database schema changes are included in this release.
- **Windows provenance & ledger lock hardening**: Treated transient `EPERM`/`EACCES`/`EBUSY` on `win32` during exclusive lock creation (`STATUS_DELETE_PENDING` while concurrent readers hold handles) and lock unlink as retryable contention in both `append-only-store.js` and `ledger.js`, bounded stale lock/guard reclaim loops against deadline when quarantine or unlink fails, and preserved real filesystem errors when lock creation never observes `EEXIST`.
- **Session snapshot recovery, persistence hardening & Cursor CSV import (`f1fa18208` + `#91`)**: Added verified `.previous` snapshot rotation, in-process per-file CAS locking with temp-file cleanup, single-descriptor generation write/verify in `cursor-store.js`, activity-only Cursor Composer session visibility (no titles/spend), explicit local `sync --cursor-csv <file>` unified usage export import with account binding and redaction, and Linux custom-home `XDG_CONFIG_HOME` isolation in `resolveCursorPaths`.

## [1.64.0] - 2026-12-24

- **Command Code monthly credit window (`#75`)**: Added the plan-based monthly credit pool (`tertiary_window`) alongside existing 5-hour and weekly rolling windows, with six-language labels and guards for inactive or unknown plans.
- **Antigravity weekly-blocked 5h window preservation (`#76`)**: Kept weekly-exhausted 5-hour quota buckets visible at 100% used with their own reset countdown instead of hiding them, while keeping genuinely unknown missing fractions hidden.
- **DeepSeek Harness bounded async zstd decode (`#74`)**: Separated raw/RLE lower bounds from compressed block upper bounds for frames without content-size headers, added per-frame `maxOutputLength` on native async decode, and preserved output-limit checks on the Node 20 `@mongodb-js/zstd` fallback.
- **macOS menu bar Core Animation (`#79`)**: Replaced per-frame `button.image` redraws with Core Animation keyframe sublayers across all seven menu bar icon styles while keeping Reduce Motion, Dynamic Island, and theme support intact (Apple Silicon verified; Intel/physical dual-display unverified).
- **CLI & session-analytics performance (`#86`: `#81` + `#83` + `#84` + `#85`)**: Added bounded positive pricing lookup cache, pre-indexed LiteLLM/fuzzy matchers, bounded timezone date-key memoization, cached gzipped runtime `index.html`, fixed L1 sessions stale-latch on failed background SWR rebuilds, decoupled Codex `session_index.jsonl` title overlays from rollout re-parsing, and added Antigravity per-session WAL/journal/chunk caching with `.antigravity-incomplete` recovery.
- **Safe upstream backports from `#52`**: Fixed positive-east `offsetMinutes` day attribution in Codex/Grok parsers (`W01-A`), guarded Qoder partial/unreadable directory scans (`W01-B`), ignored TOML `#` comments in Codex `notify` array scans (`W01-D`), and ignored SQLite `-shm` and 0-byte `-wal` churn across non-Antigravity adapters (`W03`). No pricing, Edge function, or database schema changes are included in this release.

## [1.63.6] - 2026-12-22

- **Cloud account TRAE cache fold unified to two-tier 90% norm**: Updated the shared cloud pricing helper (`account-pricing-components.ts`) so `foldTraeComponentCost` uses the same two-tier rule as local pricing (own model measured hit rate when available, otherwise 90% community norm), fixing unfolded uncached list-price totals on account views and leaderboard profiles for accounts without prior TRAE cache history.
- **Model breakdown metadata aligned**: `local-api.js` and `tokentracker-account-model-breakdown` now emit edition-scoped `cache_observed_hit_rate` and mark folded TRAE rows with published cache pricing as `estimated` / `equivalent_folded` (keeping `equivalent_ceiling_cache_unknown` only for models without cache pricing).
- **Dashboard server-folded cache stats & notices fixed**: Switched `applyTraeEstimatedCacheStats` to the same two-tier rule (removing official price-ratio and edition-median fallbacks that displayed 10% for `kimi-k3.1-pro` and 26% for TRAE CN), populated `traeEstimate` so estimated notices and `(est.)` labels display consistently without fabricating a `$0.00` ceiling line, updated six-language copy, and stopped doubling `cache_observed_input_tokens` during alias merging.
- **TRAE parser coercion guard**: `trae-db.js` and `trae-requests.js` now reject `null`, booleans, and empty/whitespace strings before numeric conversion so missing cache-read fields are never coerced to `0`.

## [1.63.5] - 2026-12-22

- **P0-A｜修复 OpenAI 官方空间指纹与观察时间透传**：`sync-service.js` `_buildView()` 校验并透传 `identity.observed_scope_hash`（绝不以 `workspace_scope_key` 或设备身份替代）与 `official_observed_at`，确保跨设备同空间产出一致指纹、不同空间保持隔离。
- **P0-B｜旧无指纹记录证据化安全退役与防复活（step 60）**：客户端与 `sync.js` 新增单空间（Path A）及多空间严格消歧（Path B）退休证明，`upload-queue` / `queue-upload` / `tokentracker-ingest` 跨离线修订与批处理安全传递一次性证明并严隔墓碑；新增 `step 60`（`cloud_ingest_usage`，仅 `CREATE OR REPLACE FUNCTION`）校验精确匹配、写入乱序 0-token 墓碑哨兵并拦截旧客户端延迟重发复活已退役记录；归属不明或歧义日默认 fail-closed 保留不误删。
- **测试夹具资源回收修复**：`test/helpers/self-host-fixture.cjs` 初始化异常时完整关闭 HTTP server、PGlite 句柄并清理临时目录，避免缺依赖时挂起。

## [1.63.4] - 2026-12-22

- **排行榜金额虚高（TRAE 积分制来源）修复**：此前当平台没有记录缓存命中率时，折价直接按「零缓存」全价估算，积分制账号因此被算出天价（匿名账号显示 ¥1,242）。现改为两级口径：有本用户本模型的实测命中率就用实测，没有就用社区常态中位数 90% 兜底；官方 `cache_read / input` 只作为价格比（折扣率）使用，绝不再冒充命中率。该匿名账号 172,095,302 Token 由 $196.02 落到 **$43.92（约 ¥316）**。
- **账户行金额与两台设备合计对齐**：账户汇总路径漏投影 `total_cost_usd`，OpenAI 官方补充量又被聚成占位模型按 $0 计，导致「账户金额 ≠ 各设备金额之和」。修复后站主账户 **$27,439.66 = macOS $12,076.58 + Windows $15,363.08**（差值 0.00），月榜 $20,185.38、周榜 $2,001.62 同步一致。
- **模型明细页同一口径**：明细页折价采用同样的「有证据用证据、无证据用社区 90%」两级规则；已测满（无折扣）的行提前返回、不再被误折；成本区间的上界改为与下界一致的点估计，不再把最高值当上界。
- **数据侧防御性归一**：新增迁移把排行榜小时表里 `cache_observed_input_tokens` 的 NULL 归一为 0，防止「未知当零」的旧语义回潮；6 个账户类 Edge 函数与排行榜 `profile` / `refresh` 共 8 个函数按同源补丁重新部署。
- **验收**：模型明细页单测 39/39、TRAE 折价与边界一致性定向回归 34/34；周 / 月 / 全历史三个周期核账差值均为 0.00；Windows 与 macOS 双端制品按冻结提交 `bed392106` 重新打包并通过各自 `verify` 门禁。
## [1.63.3] - 2026-12-22

- **OpenAI 官方补充量跨设备同空间单计与账本语义升级**：新增 `official_space_hash` 空间指纹与六列主键，按 `(space, UTC day)` 独立计算 `max(0, 官方当日 − Σ设备重叠)`；同批与跨批改为按 `official_observed_at` 单调决胜，不再用 MAX-token 或 `active > tombstone` 吞噬下调修订与撤回；严格区分显式 `0` 撤回、设备墓碑与 `NULL`；`official_ledger_unavailable` 不再误发清空墓碑；补充量同步进入排行榜账号行、`wrapped` 及全站实际消费总量，并按 `cloud_environment` 严格隔离 `sandbox` / `live`。
- **等效成本口径、Auto 路由隔离与缓存未知态**：移除全局 `auto -> composer-1` 别名并严格限定 `cursor` 来源，未解析的 `auto`/`Auto` 不再借用 Cursor 价格或落入 `openrouter/auto ($0)`；对齐 `kimi-k3.1-pro` / `kimi-k3.1-pro-highspeed` 价表与 `trae-cn`/`autoclaw`/`cola` 推理免双计；补齐 `cache_observed_input_tokens` 透传与未知缓存 `cost_is_partial` 标记，不丢弃 Token、不伪造零成本；统一前端等效成本文案并加固 `account_view_fallback` 防污染缓存守卫。
- **排行榜不可变快照一致性与来源规范化**：快照表新增 `snapshot_id uuid` 与原子切换机制，清理陈旧 `period='total'` 多窗口，确保账号行、设备行、分页与 `me` 读取同一快照；规范化 `trae_cn`/`qoder_cn`/`workbuddy_ai` 等来源别名并补齐 10 个具名来源列，消除 `trae_cn_tokens` 与 `other_tokens` 错归桶。
- **修复 `tracker status` 挂起（真实缺陷）**：被动模式检测里的目录探测函数注释写着「只下探一层」，实现却是不设边界的全树递归。当 provider 日志目录是一棵大树（例如 `~/.gemini` 这种几万个条目的目录）又迟迟命不中判定条件时，`tracker status` 会同步走完整棵树——实测空夹具下 45 秒仍未输出、CPU 满载（42.88s/45s）。改为按文档语义硬限一层后，同一命令 9.7 秒正常退出（退出码 0、输出 7945 B）。
- **修复装机定价表与源码不同源**：`app` 安装树与 `~/.tokentracker/tracker/app` 运行副本里的 `model-debuts.json` 仍是 10 月的旧版本（27,714 B），源码已是 28,304 B。旧表会让本地面板在云端数据到达前先按旧价格算出高价（即 2026-11-13 spark-x2.6 事故的同型风险），现已把两棵运行副本同步为源码版本，价表镜像门禁恢复通过。
- **修正自建迁移台账的校验契约（测试契约错误，不是迁移漂移）**：`w6` / `w8` 两个测试自己用裸 `sha256(sql)` 算台账摘要，而安装器写入台账的摘要先做 CRLF 归一。工作树行尾为 CRLF 的机器上（`.gitattributes` 声明 `eol=lf`，但旧检出副本不受 git 约束）两者不等，于是把「校验契约不一致」误报成 `Installed step has changed: 36-trae-cn-bill-credits`。现两个测试统一复用安装器导出的 `digest`，未改动任何已执行迁移的 SQL 内容。
- **修正下载入口与签名状态说明**：六语 README 与上手指南原先写死 Windows 资产名 `TokenTracker-Setup.exe` 和 macOS 资产名 `TokenTracker-plus-1.26.0.dmg`，与 Release 实际资产名不符。现统一改为「以 Releases 页最新一条为准」的版本占位写法，并如实写明 Windows 安装包当前**未做代码签名**（可能触发 SmartScreen）、校验方式是 Release 附带的 `SHA256SUMS-<版本>.txt`。
- **同步 README 门禁的资产名判据**：`scripts/validate-readme-stats.cjs` 里仍把 `TokenTracker-Setup.exe` 当成必须出现的「当前功能」字面量，而 Release 实际资产名已是 `TokenTracker-plus-Setup-<版本>.exe`（v1.63.2 实测）。文档按上一条改成版本占位后，该门禁反而在六语 README 上各报一条 missing feature，使 `validate:fast` 与 CI 的 dashboard job 变红。判据改为版本无关的 `TokenTracker-plus-Setup` 前缀，`validate:fast` 恢复 11 项全绿。

## [1.63.1] - 2026-12-19

- **TT-OAI-V4 P0｜官方补充量按正常消费计入统计与金额**：去重后的官方补充量不再只是独立展示的「额外数据」，而是 CODEX 的正常用量——`CODEX 实际用量 = 本地 CODEX 用量 + 去重后的官方补充量`，全站实际用量同理应用。官方补充的来源属性只用于追溯、精度说明与去重，不改变它属于正常消费的定性。
- **补充量参与金额统计**：新增可解释的估算链——优先用同一自然日的本地 CODEX 混合单价（要求当日本地样本与补充量同量级），样本不足时退到官方窗口单价，再退到全历史单价；三者都无证据时明确返回「暂无法估算」并说明原因，不会把官方补充量当 0 元，也不会无依据指定高价模型或虚构账单。金额口径区分「模型消耗估算价值」与真实订阅支出（订阅费不重复计入）。
- **模型构成与金额归属**：模型明细新增独立的「官方补充（估算）」归属项，带估算金额与 `estimated` 标记，不伪造 input/output/cache/推理拆分、会话数与设备归属。
- **CODEX 详情面板按区间取数**：面板原先用「全历史补充量」与当日统计并列展示，导致当日视图看起来有 60 亿补充。现在面板请求携带当前区间，区间补充量与本区间估算金额单独显示，全历史账目仍保留在核对区并明确标注为累计。
- **公式回归**：补充量实际扣减始终为「官方累计 − 官方补充」，候选重叠量仅作为独立证据字段展示，不进入减法公式；新增回归断言防止再次混用。
- **热力图补齐 OpenAI 归属行**：热力图格子的 tooltip（2D 与 3D）此前只列本地出现过模型的明细，补充量缺失。现在每个含补充量的格子都会带上「OpenAI」归属行，数值与日视图一致，补充量只计一次；格值（当日总量、当日花费）口径不变。
- **结算模型可选**：CODEX 官方补充详情区新增「结算模型」块——`自动估算`（默认）或`指定模型`（含生效日期与历史规则），按官方工作空间独立配置，可随时恢复自动估算；修改后金额立即重算，Token 与去重结果不变。
- **缓存率、输出占比与服务档位可配**：缓存命中率与输出占比支持自动推算或手动指定；结算详情直接展示实际采用的服务档位倍率与推断来源（规则 / 本工作空间观测 / 同模型观测 / 标准价默认），并给出金额实时预览。
- **归属行统一命名 OpenAI**：模型榜、首页概览、详情面板与热力图 tooltip 的归属项目统一显示「OpenAI」，中文与繁中文案同步；品牌名不参与本地化替换，校验器已加白名单。
- **验收与发布**：本次为 v1.63.0 的补丁修复，未撤销也未改动既有 v1.63.0 Tag；Linux/Windows CI 全绿后按站主签发令正式发布 v1.63.1（含 Mac DMG/ZIP 与 Windows 安装器）。

## [1.63.0] - 2026-12-19

- **TT-OAI-V4｜官方账本补充量计入实际用量**：官方 OpenAI 账本里本地永远扫不到的消耗（Dot、云端任务、其他设备）现在按「逐日去重后的差量」计入实际 Token 用量，公式为 `Σ max(0, 官方当日 − 本地当日重叠)`。首页累计、7/30 天、当月、自定义区间、每日明细、月度、热力图、模型构成、排行榜与 Token 类成就使用同一口径，且只算一次；本地采集记录与官方原始账本都不被改写。
- **官方账本按机器显式绑定**：统计账本不再跟着 Codex 当前活跃工作空间走。绑定以工作空间标识、账号/空间指纹与后端来源为识别依据，套餐名只作展示；切换活跃空间不会再让首页总量跳动，绑定解析失败时只显示本地数据并明确说明，不会悄悄换用另一本账。命令行 `official-account status|workspaces|bind|unbind|verify|boundary` 与 Dashboard 操作等价。
- **CODEX 卡片三段拆分**：卡片显示「累计 Token（本地 + 官方补充）＝ 本地 Codex 账本 ＋ 官方补充」，并标注补充量属于「本地采不到的用量：其他设备、云端任务、Dot」；官方账本的来源空间、覆盖天数与精度状态收在展开明细里，首页不再出现额外说明文案。
- **成就口径分界**：累计、单日峰值、最重周与周增速按补全后用量判定；活跃天数、连续天数、周末、模型、缓存、推理、费用、会话与速率类徽章仍只用本地证据，官方账本无法证明的维度一律不虚构。
- **精度与边界**：官方日桶不公开时区与日界，因此补充量按「保守估算」呈现并保留 caveat，不做日桶平移、不补造缺失日、不生成小时级数据；官方账本身份稳定性未证实时不宣称精确去重，两本官方账本也不相加。热力图覆盖最近 52 周，早于窗口的用量不计入热力图。
- 统计口径与既有版本兼容：其他工具的绝对用量与费用口径不变，占比按补全后总量重算；升级后首次使用需为每台机器绑定本机官方账本，未绑定时行为与旧版本一致。
- 发布物：本版本为发布准备状态，Windows 安装器与 macOS 制品随正式 Tag 构建，不在此次提交内。

## [1.62.0] - 2026-12-18

- **TT-OAI-V3｜CODEX 卡片整合 OpenAI 官方账户活动**：首页不再单独挂一块「OpenAI 官方账户活动」模块，官方账户活动直接并入 CODEX 卡片，与本地 Codex 账本并列展示——上方官方累计（含账户方案、客户端版本、刷新状态与出错原因），下方本地 Codex 账本、来源构成与逐日覆盖。官方数据仍保存在独立账本 `official-account`，不计入全工具总量、排行榜、成就与费用，写入链路与 `queue.jsonl` 隔离。
- **六类 Codex 来源构成一眼可见**：本地 Codex 总量只由六类互斥来源构成——首方已绑定、首方未绑定、其他账户、第三方端点、未验证代理、未知归属，新增水平构成条按真实比例展示；「其他工具」独立成行并明确写出不计入 Codex；来源明细缺失时显示「来源明细缺失，暂不绘制构成比例」，不猜、不补、不画假比例。
- **可信融合区间与 UNKNOWN 表达**：官方与本地两本账在满足准入条件时给出融合结果——已是精确口径时直接显示精确值，只能证明区间时用区间条区分「已确认」与「未确认重叠」并给出可能上界，不给区间中点伪精度；未满足融合条件时明示「独立账本，尚未满足融合条件」并说明官方数据未计入本地总量。无法归属的用量始终标为 UNKNOWN，而不是当成错误或静默丢弃。
- **日桶覆盖与数据质量可视化**：官方日桶改为按统计窗口逐日渲染的覆盖小格，活跃日、零用量日、缺失日三态可分辨，不补造缺失日的 Token，并保留活跃天数、缺失天数与统计窗口；数据质量改为摘要式信息条（账户身份、工作空间、时区、历史覆盖、未知归属、最近同步），审计原因收进展开明细，不再把技术审计报告平铺在界面上。
- **文案与可读性**：CODEX 卡片文案重写为普通用户可读的表达，新增 33 条中英繁三语文案；指标层级重新分层（官方累计为主、本地账本次之、第三方端点与代理降为辅助说明），窄窗口与展开状态下均不出现横向溢出。
- **兼容性与安全修复**：`parseServeScriptPath` 支持含空格 Node 安装路径并保留拒绝边界；provenance 保护文件哈希改为单描述符读取，消除 CodeQL check-then-use（TOCTOU）high 告警；serve 默认只传 proof/provenance 目录，不注入隐式证据适配器，无显式可信来源时 fail-closed。Mac 与 Windows 双端实机验收通过，完整测试 5808 项（5783 通过 / 0 失败 / 25 跳过，与上一版本基线逐项一致）。
- **说明**：全历史精确融合仍受证据条件限制——只有在存在可验证的非重叠证明时才进入精确口径，否则只给出区间或独立账本状态。本版本不宣称已实现全量精确去重，也不执行生产历史 provenance 回补。

## [1.60.0] - 2026-12-17

- **TT-OAI-V1｜OpenAI 官方账户活动接入（默认停用、独立统计）**：Windows 桌面端新增独立「OpenAI 官方账户活动」卡片，通过本机已登录 Codex 客户端的官方 App Server 只读读取个人 ChatGPT 账户的官方活动/用量日桶；功能默认停用，需用户主动启用，启用后支持手动同步与默认 30 分钟自动同步。官方账户数据保存在独立账本 `official-account`，不计入现有全部工具 Token 总量，不影响排行榜、成就、费用及设备统计，也不写入原有 `queue.jsonl`。已实机验证范围为 **Windows 个人 ChatGPT Plus**；Business 工作空间、macOS 实机、官方个人资料页精确对照、官方统计时区/刷新延迟、Work/Dot/子代理及纯云任务、跨设备账户统一与官方账本合并仍为未验证范围，不作已支持宣称。TT-Plus 不读取或复制令牌、不调用付费模型请求、不修改 Codex 登录/认证/代理配置。
- **TT-QUWORK-V1｜QuWork 工具接入**：新增独立 `quwork` 来源，识别 QuWork 客户端（内嵌 DeepSeek Harness）写入本机独立目录的 DSH v4 会话用量日志，复用既有 DSH 解析内核并保持独立游标、独立来源归属与会话/用量展示；不误归并至 DSH 或 WorkBuddy。QuWork 暂无已核实的官方额度/积分接口，卡片明确说明 Token 来自本地会话日志，美元数字仅为按模型牌价估算，不代表 QuWork 积分扣费。
- **TT-ENG-V1｜E3-D 工程架构升级与存储/安装门禁加固**：将本地 API 的查询与聚合逻辑按职责拆分至 `src/lib/local-api/` 模块（诊断、通用助手、排行榜、桌宠、项目、路由、会话、技能、趋势等），保持既有 HTTP 路由、请求参数与响应语义等价，并固化冻结请求行为对照测试；同时继承主线已合入的 E4-B 存储生成/迁移校验与安装流程环境绕过修复，不改变任何既有工具统计口径。
- 兼容性与统计边界：既有配置、历史账本、Codex/WorkBuddy/WorkBuddy AI 与其他工具采集行为及 Dashboard 既有统计口径保持等价；OpenAI 官方账户数据与 QuWork 数据均独立归属，不产生重复计入。工具总数保持 60 款。
- 发布物：Windows x64 安装器与便携 ZIP 由正式发布工作流基于合并后的 `main` 与正式 Tag `v1.60.0` 构建并上传 GitHub Release；本版本未在 Mac 实机构建或验收 macOS 制品。

## [1.59.0] - 2026-12-15

- **全端统计与计价口径统一**：
  - **账号视图、排行榜与个人详情页口径一致**：账号页（总览、模型明细、按日/小时/月及 365 天热力图）、排行榜榜单与详情页共用统一的规范去重行（同一机器簇、跨设备同小时 `agent2api` 等不重复计价）以及逐行 TRAE 缓存折算 / 权威报告成本分项模型；修复账号总行与活跃设备子行之和存在差额的历史问题，`trae-cn` 实付人民币账单与积分继续完全独立展示、不混入 USD API 等价估值。
  - **冷热历史兼容与原子快照发布**：云端统计与历史分量全面兼容冷归档与在线小时记录按最新修订版本合并；排行榜改为私有暂存 + 64 槽位版本屏障单事务原子切换快照代次，异常或缺口时完整保留上一有效代次，并封闭用户数据清理/撤榜后迟到刷新复活旧数据的边界。
  - **自托管与云端同步生效**：自托管写入器同步切换至机器簇统一计价与混合无设备归属兼容口径；托管后端已完成迁移、历史分量重建与新版本边缘函数上线（含废弃设备独立定时任务退役）。
- **成就高水位按单枚门槛版本化与文档/About 计数同步**（提交 `1893f6051`，并入本次安装包候选）：前端为云端并集与本机视图分别新增独立伴生键保存每枚徽章的门槛签名，门槛调整或从旧版无签名存储升级时仅失效并重算受影响徽章、保留其余徽章高水位且不误弹通知；同步 GitHub 仓库 About 成就计数（`65 → 74`）与上手指南福利家数（`53/43 → 95`），并在 `validate:about` 与 `validate:docs` 门禁补齐对应代码真值锁。
- **跨平台 CI 与脚本健壮性加固**：修复 PostgreSQL 并发验证脚本在未安装可选 `pg` 依赖的常规测试环境中顶层导入提前退出的问题，将其延迟至真实数据库并发运行入口并保留明确的缺驱阻断提示；补全远端 CLI 适配器事务边界文档说明。
- 发布物：Windows `TokenTracker-Setup.exe` **89,969,970 B**（SHA-256 `84a73d55…`）、`TokenTracker-win-x64.zip` **124,706,176 B**（SHA-256 `805e71d4…`）；macOS `TokenTracker-plus-1.59.0.dmg` **123,834,526 B**（SHA-256 `c7aa0009…`）、`TokenTracker-plus-macos-universal-1.59.0.zip` **105,366,623 B**（SHA-256 `7eb6301a…`）。Release `483167610` 已 Publish（`release Windows` Run `49536177196`，tag `v1.59.0` = `a93899ca3`）；macOS 双资产由 Mac 会话从同一 tag 构建上传（verify `{sourceSha=a93899ca, version 1.59.0, matchedInputs 736, packageFiles 1106, node 22.22.2}`，Universal 双架构 + 本机签名，装机冒烟 10 端点 200），四资产齐后 `Latest` 已翻至 `v1.59.0`。

## [1.58.1] - 2026-12-13（云端修复批次，无客户端安装包）

- **榜单 TRAE CN 统计修正**：排行榜账号行此前只读会话状态表（335 行 / 21.5 亿 Token），漏掉小时表里的完整历史（2,373 行 / 121.2 亿），导致榜单总量少 99.6 亿、金额同步偏低。现改为读小时表并按「账号 + 小时 + 模型」去重，多设备重复上报仍只取一份；修复后账号行总量与本机用量对齐。
- **TRAE CN 不计入美元预估花费**：该来源按积分计费，账单在成本/积分列而非 API 价目表；把它按 Token 牌价硬估会虚增约 $6.5k。榜单保留其 Token，美元预估跳过该来源，避免把积分当账单。
- **云端已生效**：新迁移与刷新函数已部署并重刷，三个周期快照已按新口径重建。

## [1.58.0] - 2026-12-13

- **排行榜改为按账号排名，设备行可展开**：一个账号的多台设备不再占多个名次；账号行右侧新增设备数按钮，点开后缩进显示该账号的设备子行，点子行直接进入该设备资料。桌面与移动端一致，六语文案齐。
- **榜单金额口径统一**：此前设备行的花费取小时桶里少数厂商自带的成本列（其余恒为 0），与账号行的价格表估价相差两个数量级；现在设备行由刷新函数用与账号行同一份价格表逐设备估价，同一账号的账号行与设备行金额对齐。
- **云端已同步**：新迁移与榜单三函数（刷新/榜单/资料）已部署到托管后端，旧设备行已按新口径重建；公开的排行榜接口已返回账号内嵌设备子行。

## [1.57.5] - 2026-12-13（热更批次）

- **积分行金额挪入 cost 列**：站主裁决——Token 格只放「积分 X · N 个请求」，¥ 金额与 token 计费行一样独占 cost 列（此前 1.57.4 把 ¥ 挤在 Token 格内，撤销）。Token 格为空的积分行由 cost 列回退渲染 ¥ 金额（costCny 原始账单币种）。删除不再使用的 copy 键 `usage.overview.credits_line`。
- 发布物：Windows `TokenTracker-Setup.exe` **89,972,104 B**（SHA-256 `2a203e3c…`）、`TokenTracker-win-x64.zip` **124,705,386 B**（SHA-256 `443f87d9…`）。Release `480036803` 双资产齐（CI 构建，digest 为 GitHub 服务端字段），Latest=v1.56.0（待 macOS 资产补齐后翻）。

## [1.57.4] - 2026-12-13（热更批次）

- **积分行单元内排列顺序对齐 WorkBuddy 行模板**：站主裁决「tokens → 请求数 → 钱」。积分行无 tokens，积分顶替 tokens 位置打头，排列为「积分 X · N 个请求 · ¥Y」（1.57.3 曾把请求数排在积分前，撤销）。无请求数时退化为「积分 X · ¥Y」不变。新增五语 copy 键 `usage.overview.credits_value`。

## [1.57.3] - 2026-12-13（热更批次）

- **积分行也恢复请求数**：模型明细行的积分行恢复「积分 X · ¥Y · N 个请求」后缀（站主裁决 glm=9 也是请求，全部请求数都恢复；此前「积分行不带请求数」的例外取消）。TRAE CN 积分卡卡片副行维持「N 个模型」不变。
- **TRAE 展开说明改两段式排版**：TRAE 卡片的缓存口径说明从「标题与长句挤一行的灰字」改为 WorkBuddy 积分横幅同款排版——粗体摘要行与灰色小字解释行分开，且移入展开区标题下方（与其他来源横幅同位），不再悬浮在标题上方。

## [1.57.2] - 2026-12-13（热更批次）

- **请求数全面复原**：1.57.1 把全部来源的请求数一并撤掉属过度执行，站主裁决复原。卡片副行恢复原变体链：有花销的零 Token 卡片恢复「N 个模型 · 金额」（Qoder 国际版），纯会话计数来源恢复「N 个模型 · N 个请求」（Qoder CN）。唯一例外不变：零 Token 积分卡（TRAE CN）卡片照常只读「N 个模型」，钱数显示在模型明细行、积分行不附带请求数——积分计费会话的官方账单不记 Token，会话计数不可信，「宁愿不写也别写错」原则维持。
- **账户视图模型行恢复请求数**：账户汇总的压缩线协议此前在 compact 层把每模型会话数丢弃（分组层一直有、重聚合时没带），账户模式下模型行只剩 Token、没有「N 个请求」。线协议新增第 13 槽位（会话数，尾零裁剪；旧边缘/新 SQL 与新边缘/旧 SQL 双向兼容，缺槽降级为 0），边缘函数解码并聚合进来源/模型 totals。客户端本地缓存对缺 `model_conversations` 标记的旧载荷按失效处理（自愈重拉，不再整天挂着零请求数的旧快照）。云端聚合 SQL 函数与 `tokentracker-account-model-breakdown` 边缘函数已于 2026-12-13 部署，并完成 12-13 当日数据验证（kuka-t 34、glm 9、codex 1313、workbuddy 99 全部落载荷）。

## [1.57.1] - 2026-12-13（热更批次）

- **用量总览卡片口径统一**：全部来源卡片副行只显示「N 个模型」，零 Token 来源不再在卡片上拼「积分 X · ¥Y · N 个请求」——积分与金额细节移入卡片下方的模型明细行（零 Token 积分行在 Token 格位显示「积分 X · ¥Y」）。TRAE CN 的会话计数自官方接口 12-12 改版后不可靠（会话≠请求），按「宁愿不写也别写错」原则积分行不再附带请求数；本地实测的请求口径来源不受影响。
- **修复账户明细展开在空账本时整树崩溃**：Qoder CN 官方消费横幅在 limits 端点返回空 `qoderCn`（null）时直接读属性导致下钻区白屏；现在空账本渲染「暂无消费数据」提示行，带 Cookie 过期横幅的判断一并空值安全。
- **文档更正**：六语 README 与 GitHub About 撤回「官方接口自 2026-12-12 起不再上报会话 Token」的错误归因——Token 缺失只发生在按积分计费的那类会话（官方账单不记 Token、仅报积分），其余会话照常上报完整 Token（2026-12-13 实测会话 1214 万 Token 落库实锤）。

## [1.57.0] - 2026-12-13

- **TRAE CN 积分口径出卡**：按积分计费的 TRAE CN 会话在官方账单中不上报 Token（字段仍返回但恒为 0），只报积分计费（credits / 花费金额）；其余会话 Token 不受影响（2026-12-13 实测会话输入/输出拆分俱全）。用量总览新增积分卡片：零 Token 来源保持诚实的 0.00% 占比，卡片子行显示「积分 82.53 · ¥2.06」与请求计数；积分只做展示口径，**不进入成本合计**（成本上限折算口径不变）。云端账户视图同步支持积分卡片（新旧服务端双向兼容，未升级的云端不显示积分也不报错）。
- **删除「无 Token 数据的活跃源」脚注**：用量总览卡片网格下方的整行提示（原 TRAE CN 显示「TRAE CN · 4 个请求，模型明细见『全部模型』」）移除——零 Token 来源直接出卡片，不再需要脚注转引。原脚注机制（三处渲染逻辑与五语文案）一并清理。
- **修复每日细目把「加载中/加载失败」谎报成「还没有数据」**：账户模式下每日细目固定拉 30 天窗口，云端冷启动需要数秒；此前请求进行中或失败的空态都显示「还没有数据。先使用 AI CLI…」。现在加载中显示「加载中…」、失败显示错误提示，只有真正拉完且无数据才显示引导文案。五种语言同步。
- **云端写入链路同步**：小时表新增积分/金额两列（可空、向后兼容）；上传边缘函数同批去重追加积分平局裁决（零 Token 时代同一桶的 Token 数持平、只有积分在增长——旧的严格大于判定会让带积分的新行永远落不了地）；账户模型明细的压缩线协议新增两个尾槽位，旧客户端按缺槽降级为 0。
- 发布物：Windows `TokenTracker-Setup.exe` **89,965,735 B**（SHA-256 `74f6758d…`）、`TokenTracker-win-x64.zip` **124,702,520 B**（SHA-256 `6ac99390…`）。Release `479894922` 双资产齐（CI 构建，digest 为 GitHub 服务端字段），Latest=v1.56.0（待 macOS 资产补齐后翻）。云端积分迁移与 `tokentracker-ingest`、`tokentracker-account-model-breakdown` 两个边缘函数已于 2026-12-13 部署并完成数据链验证；新旧客户端保持双向兼容。

## [1.56.0] - 2026-12-12

- **新增 GPT-6.3 Astra 价格**：新增 `gpt-6.3-astra`。短上下文输入 / 缓存读取 / 30 分钟缓存写入 / 输出分别为 **$8 / $0.4 / $10 / $40**；请求输入超过 272K 时全请求按 **$16 / $0.8 / $20 / $60** 计价（每百万 token）；长 / 短均可叠加 Fast 2x（仅对已记录的 Fast 请求子集计价）。本地与全部云端价格表同步；云端汇总记录 Standard short-context。Batch、12 小时缓存保留、Ultrafast 未单独建模。官方来源：[GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra)。
- **TRAE CN 自动选择有效登录目录**：未设置 `TOKENTRACKER_TRAE_CN_HOME` 时，Windows 会在多个 TRAE CN 安装目录（含 `Trae CN`、`TRAE SOLO CN` 等）中选择一个 JWT 尚未过期且可读取的安装；`Trae CN` 有效时优先，其余目录作为单一回退，不会从多个目录重复采集。手工设置 `TOKENTRACKER_TRAE_CN_HOME` 仍然最高优先，不会被静默改选；macOS `TRAE SOLO CN` legacy root 保持不变。
- **排行榜可以按设备看了**：公开榜单原本只有账号级一行，现在会额外写出每台设备的快照行（显示为「账号 · 设备名」），排名、头像、公开性继承账号行。口径与账号行一致——按机器簇去重、只算未撤销设备、账号级来源（cursor / trae-cn）不重复计入；本周与本月两台设备之和与账号行完全相等。累计（total）周期只覆盖小时表仍留存的历史（约 98%），更早的已归档进汇总表且没有设备维度，差额不会自行补齐。
- **排行榜定时刷新恢复**：定时任务此前每小时都返回 401（把共享密钥发在 `Authorization` 头，而函数只在 `x-refresh-secret` 头认它），榜单自 12-10 起没有更新。现已改发 `x-refresh-secret` 并重挂任务，榜单每小时 23 分重算账号行、33 分拆分设备行。
- **成就文案**：势头徽章改为明确说明「本周用量是上一周的多少倍（2 倍即青铜），算倍数不是增幅」，六种语言同步。
- 发布物：Windows `TokenTracker-Setup.exe` **89,965,251 B**（SHA-256 `aece32a7…`）、`TokenTracker-win-x64.zip` **124,700,230 B**（SHA-256 `6cd11117…`）；macOS universal dmg **121,900,212 B**（SHA-256 `e2f4cfac…`）、zip **105,360,179 B**（SHA-256 `717f1866…`）。Release `479530325` 四资产齐，Latest=v1.56.0。云端 8 个账户/榜单函数已同步部署，账户汇总大数字与模型明细同价。

## [1.55.0] - 2026-12-12

- 六枚新增厂商徽章的钻石档统一为 10B Token，「百灵齐鸣」徽章换成银色蚂蚁浮雕。

- 「大模型信仰」新增中国移动「九天揽云」和中国联通「元景织网」。盘古开天、天翼巡星、九天揽云、元景织网全部达到青铜后解锁「山河开物」。

- **跨设备汇总的并发读取不再一起失败**：仪表盘一次会并发读多个账户汇总接口，各接口的等待时间不同（普通汇总 12 秒、跨设备模型明细 20 秒）。此前这些请求共用同一次凭据刷新，先到的那个请求超时会把刷新一起取消，导致所有并发请求在**同一毫秒**一起失败，面板整片退回本机数据。现在刷新任务有自己的存活上限，每个请求各按自己的时限退出——慢的那路会等到自己的时限，不再被快的拖累。

- 发布物：Windows Setup **89,967,043 B**（SHA-256 `ddfbf6b0…`）、便携 ZIP **121,047,484 B**（SHA-256 `fa63d2a7…`）；macOS universal dmg **124,643,360 B**（SHA-256 `9c0ef678…`）、zip **105,358,892 B**（SHA-256 `38da388f…`）。Release `478545693` 四资产齐，Latest=v1.55.0。

## [1.54.0] - 2026-12-12

- 成就墙新增「盘古开天」「天翼巡星」「百灵齐鸣」「文心点墨」「一笔成章」「百宝匣」「玻璃柜藏家」，以及「百工巧匠」「算力考古学家」两枚称号。
- **修复福利卡册连续标记时偶发回退**：云同步合并前会重读本机领取记录，避免早先发出的请求覆盖后点的卡。
- **加快成就页首次显示**：有可用快照时直接显示徽章，后台更新。云端和本机同时打开时共用一次本机冷启动计算。
- **减少大型会话历史对仪表盘的阻塞**：读取本机会话缓存时分批处理，让用量接口能同时响应。
- **改善 Supabase 跨设备读取的超时恢复**：单个请求达到等待时限后，已开始的凭据刷新可以继续完成，供后续请求复用。
- **跨设备汇总的并发读取不再一起失败**：仪表盘一次会并发读多个账户汇总接口，各接口的等待时间不同（普通汇总 12 秒、跨设备模型明细 20 秒）。此前这些请求共用同一次凭据刷新，先到的那个请求超时会把刷新一起取消，导致所有并发请求在**同一毫秒**一起失败，面板整片退回本机数据。现在刷新任务有自己的存活上限，每个请求各按自己的时限退出——慢的那路会等到自己的时限，不再被快的拖累。

## [1.53.0] - 2026-12-11

- **桌宠限额勾选新增「重置勾选」**：限额页顶部一键清空全部已勾选行，弹窗确认后宠物悬浮窗不再显示限额条目，可以重新勾选；解决旧勾选隐形占满 6 行名额、导致第 5 行勾不上的问题。
- **失效来源自动取消勾选**：鉴权或订阅失效（例如 OpenCode Go 提示 `subscription required`）的旧勾选会自动清掉并释放名额；超时、限流、解析失败等瞬时错误仍保留用户勾选。
- **OpenCode Go 设置区默认收束**：冗长的四步说明收成一行，点击再展开；未连接状态仍默认展开，方便直接配置。
- **新增会话索引影子对账工具（仅开发/验证路径）**：`npm run session-index:shadow` 只读地把会话 sidecar 折成合并会话索引，与会话页投影逐项对账；本机真实样本 50 项 0 差异，主查询路径未改。
- 发布物：Windows Setup **89,648,924 B**（SHA-256 `04ae8563…`）、便携 ZIP **124,380,680 B**（SHA-256 `94284f9e…`）；macOS universal dmg **124,047,073 B**（SHA-256 `16d303d9…`）、zip **105,037,705 B**（SHA-256 `047b4cb6…`）。Release `477414032` 四资产齐，Latest=v1.53.0。

## [1.52.1] - 2026-12-10

- **修复 Loomy 新旧库迁移期重复计数**：把老库已计的会话索引并入新库的去重索引，同一条消息不会在迁移窗口里被算两遍。
- **用量对账影子工具（仅开发/验证路径，不改用量页数据）**：新增 `npm run usage:shadow`，按天/模型/来源与现有用量接口逐项对账；TRAE 证据预热后金额口径一致，当前样本 38 处预期差、0 处真差。
- **云端刷新密钥与运维**：排行榜刷新密钥改为独立随机 secret（不再与 service_role 共用），pg_cron 每小时刷新；Supabase 徽章 RPC 与自部署迁移同步。
## [1.52.0] - 2026-12-10 - 2026-12-09

- **新增 Supabase 免费云端一键自部署支持（与既有 InsForge 自托管完全双兼容）**：
  - 数据库与边缘函数生成器：`npm run supabase:build`（[build-migrations.cjs](file:///d:/TokenTrackerPlus/repo/scripts/supabase/build-migrations.cjs)、[build-functions.cjs](file:///d:/TokenTrackerPlus/repo/scripts/supabase/build-functions.cjs)）自动从既有自部署 SQL 与 `dashboard/edge-patches/*.ts` 生成标准 Supabase 迁移（`supabase/migrations/20261209000000_tokentracker_init.sql`，角色映射 `service_role`）、25 个开箱即用的 Deno Edge Functions（`supabase/functions/*/index.ts` + `_shared/insforge-compat.ts`）与 `supabase/config.toml`（关闭网关旧版 HS256 拦截，同时兼容 ES256/RS256/HS256 用户 JWT 与设备 SHA-256 令牌）。
  - 客户端与桌面回环无缝适配：CLI/桌面端与前端均支持自动识别 `.supabase.co` / `.supabase.in`、`sb_publishable_*` 公开密钥、`cloudProvider: "supabase"` 及 `TOKENTRACKER_SUPABASE_*` / `VITE_SUPABASE_*` 环境变量；函数地址自动路由至 `/functions/v1/<slug>`；前端按需动态加载 `@supabase/supabase-js` 认证适配器（[supabase-auth-adapter.ts](file:///d:/TokenTrackerPlus/repo/dashboard/src/lib/supabase-auth-adapter.ts)），桌面端本地代理新增 `/api/cloud/supabase/*` 并自动回传刷新令牌给托盘与后台同步；附详细部署文档 [SUPABASE-DEPLOY.md](file:///d:/TokenTrackerPlus/repo/docs/SUPABASE-DEPLOY.md)。
- **商汤小浣熊 (Office Raccoon) 增量入队并纳入云同步**：`tracker sync`（含自动同步与后台同步）现按 `0x0a` 原始字节偏移增量扫描 `~/.office-raccoon/agent/log/sessions/*.jsonl`（`parseRaccoonIncremental`），将 `llm.response` 用量以 30 分钟桶写入 `queue.jsonl`（source=`raccoon`）并上传云端；本机接口在队列已有 `raccoon` 行时自动改读队列、无队列行时保留会话目录回退读取，避免重复计费或重扫数百 MB 日志；定价口径保持不变（`sn-deepseek-v4-1-flash*` 按 DeepSeek 官方牌价 `$0.30/$1.20/$0.006` 计费，官方未挂牌的 `sn-sensenova-6-8-flash` 与 `sensenova-6.8-flash-lite` 保持诚实 `$0`）。
- **福利指南撤回卡内权益叠层并恢复独立拆卡（共 95 家条目）**：移除 `huawei_codearts`、`qwen_work`、`qoder_cn`、`qoder`、`teleagent`、`mobileclaw`、`monkeycode` 的卡内 `offers` 叠层，按 `tencent_ima` / `tencent_ima_once` 先例拆出 7 张独立卡片（`huawei_codearts_new`、`huawei_codearts_student`、`mobileclaw_once`、`monkeycode_once`、`qoder_cn_gift`、`qwen_work_once`、`teleagent_once`），并恢复 `huawei_codearts` 的 `monthly_claim` 与 `zcode` / `zcode_intl` 的 `once` 周期（保留 27 亿/周算术修正与 MobileClaw/CodeArts/TeleAgent 审计单价修正）；`v1.50.0`–`v1.51.1` 期间的 16 个 `offerId` 领取键通过 `OFFER_CARD_ALIASES` 无损折回对应卡片与周期，历史计数不丢失。

## [1.51.1] - 2026-12-08

- **桌面宠物 hover 卡只显示你在限额页勾选的行**；macOS 菜单栏 Antigravity 从 1 个窗口扩到 4 个窗口（Claude 7d / Claude 5h / Gemini 7d / Gemini 5h）。把勾选行全部取消后，宠物卡按「一行都不要」处理，不再回落默认行。
- **AStudio 限额卡口径修正**：有线上余额时用「累计授予 − 剩余余额」画进度条（两者来自同一接口）；余额没读到时只显示本地实际消耗文字，**不再画一条假的 0%**。窗口标签不再出现 `{{balance}}` 字面量，hover 明细补齐 i18n 占位符与数字格式。
- **限额源断连才自动取消勾选**：网络超时、限流、会话过期等一次失败**不再**清掉你给宠物卡配好的勾选行；只有明确「未连接」才会清。
- **AStudio 日账按最近活跃日归属**：跨午夜或老会话今天还在用，现在算到今天，而不是创建那天。没有逐日 token，日内分布仍为近似。
- **福利卡 CodeArts 创新赛报名福利已结束**：状态改为已结束，不再计入「今日可领」。
- **修复英文/德语/日语/韩语的 AStudio hover 文案**（英文基础文案误写成中文、部分语言缺 `{{turns}}` 占位符），并给宠物精灵图的「文件在读取前消失」补 404 守卫，避免本地服务进程被未捕获异常带崩。
- 补打漏掉的 `v1.51.0` 标签，并补齐 1.51.0 的对外变更记录。

## [1.51.0] - 2026-12-08

- **MiniMax 新版牌价入表**：新增 MiniMax-M4 国际版牌价（input $0.80 / output $3.10 / cache hit $0.05）；MiniMax-M3.1-Flash 从首发价更新为当前国际版牌价（input $0.15 / output $0.60 / cache hit $0.015），消除旧版缓存命中价高估。
- **Gemini 4 Antigravity serving-arm 计价覆盖**：Gemini 4 Neon/Carbon/Hydrogen 的 `-control` / `-tiered` Antigravity 后端变体现正确按基础 SKU 牌价计价，不再判为 unpriced；Antigravity 模型归一化新增 `minimal` 推理层级；`gpt-oss-120b` 排除 `-free` 后缀避免误计价。
- **Kiro CLI 3.x 用量面板适配**：kiro-cli 3.x 需传 `--v2` 才能输出 V2 用量面板；旧版无此参数时自动回退，仅当 `--v2` 被明确拒绝时才重试无 v2 路径，避免每次刷新误启动 V3 会话；bonus credits 正则兼容 `Trial credits` 格式。
- **Pet 精灵图流式读取守卫**：本地 API 流式输出 pet spritesheet 时文件消失或不可读不再导致服务器进程崩溃，改为安全销毁响应。
- **TeleAgent 积分池接入限额面板**：新增 TeleAgent 积分余额与消耗窗口（本地 DPAPI 解密、异步读取，读不到时回退最近一次快照），并支持为 TeleAgent 路由出来的模型手动指定真实计价 SKU——会话里不再把「routed-model」当成一个没有牌价的假模型。
- **AStudio 会话通道与用量卡**：桌面端 AStudio 的会话现在进入「会话」页，按真实路由模型计价；用量页新增 AStudio 积分卡。没有逐条时间戳，所以速度列显示「—」而不是拿整个会话时长硬算。
- **中国电信 Xing4.1-Preview 入表**：按标准费率加入牌价表，路由模型示例可直接引用。

## [1.50.0] - 2026-12-05

- **排行榜隐私门禁升级（服务端实时生效）**：公开榜单、用户详情、徽章与嵌入 SVG 全部改为读取实时隐私开关——关闭「公开上榜」立即从榜单、总数、名次中消失（不再等快照刷新），他人查看私密用户详情返回 404，本人不受影响；匿名上榜时榜单与详情一律不再返回真实昵称、头像、GitHub 链接和设备标识。服务端按实时开关过滤后才分页计数，榜单名次连续、总数不再混入隐藏用户。
- **福利卡账本可靠性重写**：领取记录改用服务端合并与版本校验（CAS），多设备同时领取不再互相覆盖丢记录；旧客户端写入不会删除新数据；同步改为持久化队列（关闭面板也不丢、恢复后自动补传）；账号切换严格隔离，前一账号的本地记录不再串进新账号；旧版领取历史折叠到新权益条目时保留最新状态，取消不再被旧数据「复活」。
- **福利卡首批权益拆分**：MobileClaw、ZCode、CodeArts、Qoder CN、QwenWork、MonkeyCode、TeleAgent 等 7 家按「每日/每月/新人/邀请」拆成 24 个独立权益条目，各自显示状态、资格与精确截止（支持带时区倒计时）；金额与单位换算修正（MobileClaw 估值放大 100 倍等 8 处错误纠正，DeepSeek ¥6 无官方出处暂停估值），顶部「今日可领」改为纯函数估算、不再把已结束/付费/未核实优惠算进金额。
- **排行榜数字口径讲清楚**：榜单区分「榜单条目 / 去重用户 / 活跃设备」三个数（不再把设备行当用户数），费用标明「预估」，社区总量标明「抽样下界」与 UTC 口径；隐私开关切换后立即清空本地预加载缓存，不再显示旧身份。
- **用量页先显示日账**。打开「速度」页签才读取速度数据。会话文件按块读取，聚合期间让出本地服务的处理时间，减少大文件对其他请求的阻塞。
- **Windows 首屏让后台同步稍后开始**。桌面窗口的自动同步由托盘统一调度，首次等待面板数据显示，未打开窗口时仍会自动启动。后台同步期间点「立即同步」会排队补做一次。
- **自部署升级验证实际加载的函数包**。部署构建和启动使用同一套源码指纹，包含共享代码和锁文件。输入发生变化时重新打包，全部函数通过加载检查后再更新指纹。
- **自部署（J2900 类实例）升级须知**：本版含数据库迁移（新增隐私 RPC 与领取账本版本列）与函数包更新，需先跑安装器再更新函数包；隐私相关接口在迁移缺失时按安全策略返回 503（fail-closed），不会回退到无隐私过滤的旧查询。

## [1.49.2] - 2026-12-02

- **修复后台云同步与徽章同步偶发失败（无证书变量报错、120 秒超时、错误码丢失）**：
  - **自建实例证书自适应**：在桌面应用嵌入服务等未继承 `NODE_EXTRA_CA_CERTS`（额外根证书路径环境变量）的环境下，刷新云端访问令牌与成就徽章同步（`syncAccountBadges`）、本地后台发证原本仍调用普通 `fetch`，会报 `fetch failed`（底层为自签名证书不受信任）；现统一默认走 `instanceFetch`（实例私有 CA 引导与缓存传输），并在报错日志中保留底层 `cause` 信息方便排查。
  - **消除 TRAE 大库每次 47–58 秒无谓重扫**：修复 `trae-requests` 指纹（`fingerprint`）比对漏读嵌套字段导致每次后台同步都全量重解密 SQLCipher 库的问题，并为单库增加轻量 `.json.gz` 侧车缓存（单个 TRAE 库变动时不连带重解密未变化的另一个历史大库）。本机实测（3.67GB `TRAE SOLO CN` 历史库 + 活跃 `Trae` 库）：TRAE 解析阶段从 46,174ms（46 秒）降到 1,397ms（1.4 秒），不再把 10 分钟后台同步拖过 120 秒超时红线。
  - **规范后台同步瞬态错误码**：本地同步接口（`/functions/tokentracker-local-sync`）不再把子进程数字退出码（`1`）放进字符串 `code` 字段引发 `code=none`；同步超时（`SYNC_TIMEOUT`）改为返回可重试的 `HTTP 503`，本次上传网络异常（`CLOUD_UPLOAD_NETWORK_ERROR`）返回 `HTTP 502`，真实子进程崩溃返回 `HTTP 500` 与明确字符串码 `SYNC_FAILED`，桌面端可准确区分「瞬态延后重试」与「真实失败」。

## [1.49.1] - 2026-12-02

- **成就页打开更快、不再长时间显示空白圆片**：成就数据生成后会在本地存一份快照（`~/.tokentracker/tracker/achievements-cache.json`，约 20KB，带版本号；版本或时区不符自动忽略）；应用重启后首次进入成就页直接出内容，后台重算延后到页面资源加载之后再跑，避免把 66 张徽章图压在 CPU 后面。本机实测：重启后首进成就页到 66 张徽章图全部加载完成，由 6.5 秒降到约 1 秒。会话侧车只提取「最长会话 / 最快输出」两项用于成就，不再每次全量解析 54MB。
- **福利卡 WorkBuddy 国内版补充积分有效期提示**：2026-12-01 起，成长计划内任务激励、抽奖、连登、猫猫旅行等奖励积分有效期由 30 天缩短为 **7 个自然日**，月初 500 基础积分与每日签到 100 积分不受影响；卡片描述、提示与标签已同步，国际版未见同项调整。
- **福利指南、全球模型榜首次打开明显变快**：两个榜单的数据快照改为「有旧的就先显示、新的在后台刷新」（术语：stale-while-revalidate，先用上次的快照保证页面不卡，刷新完下次打开即新）。上游断网或被墙时，60 秒内再打开直接返回上次结果或明确错误，不再每次苦等 25 秒超时；手动点「刷新」仍会强制访问上游。服务启动后也会在后台预热这三个快照源。
- **全球模型榜的 AIHOT 五个分类改为进页后后台预热**：打开 AIHOT 榜后，其余四个分类（编程 / 科研 / 专业办公 / 知识问答）会逐个预取进本地缓存；切换分类不再等服务器临时抓取（原先每个约 0.5 秒）。预取只在第一次进入 AIHOT 榜时发生一次，失败不影响正在看的榜。
- **福利指南首屏不再为几十张卡逐张量高度**：只测量即将进入屏幕的卡片，并把同一帧内的测量合并成一次；首屏最长单帧卡顿从约 1.26 秒降到约 0.48 秒，总阻塞时长约减半。滚动时「展开全文」按钮仍按真实截断补出。
- **用量页打开时不再整页卡死**：限额接口原本每次请求都同步读取约 54MB 的会话索引（约 3.6–5.2 秒）并在 Windows 同步调用 PowerShell 读凭据管理器（约 2.5 秒），容易把单线程本地服务堵过宿主 3 秒健康检查阈值触发重启断流；现在会话索引改为异步流式分片读取并按版本缓存 5 分钟、凭据管理器读取改为异步、过期侧车重建迁回子进程，避免阻塞「用量」页并发请求与 `/healthz`。刷新按钮的旋转改用 CSS 动画，空闲时样式重算从每 5 秒约 720 次降到约 80 次。

## [1.49.0] - 2026-12-01

- **趋势图可下钻到当天会话**：趋势图钉住某一天后，右上角出现「查看会话」，模型明细里的模型名也变成链接；点击直接跳到会话页并按当天日期（点模型名则再按该模型）过滤。浏览器返回后回到原来的时间范围与滚动位置。仅在本机模式提供（公开链接、模拟数据、截图、跨设备视图不出该入口）。
- **跨设备汇总补齐本机还没上传的用量**：跨设备汇总（账户视图，把各设备用量合并的视图）原先只显示已经上传的部分，本机上传有间隔与配额，当天数据因此可能一直显示 0。现在会把本机已记录、但还没上传的那部分加回去，且只在「云端确实已持有同一水位」时折算，避免把同一笔用量算两次。
- **新增 Kimi 配额 HTTP 源（给 T3 Code 之类的外部客户端用）**：可选开启，把 Kimi 编程套餐的三个窗口（每周 / 5 小时 / 总量）按 T3 Code 的 HTTP 配额源格式对外提供。默认关闭，需自设访问令牌（至少 32 位、无空白）；只读、只取 Kimi 一家、数据过期或窗口已重置就返回错误而不是冒充新值。用法见 `docs/t3-quota-source.md`。
- **Antigravity 限额窗口顺序调整**：每个渠道内 5 小时窗口排在每周窗口之上——它先耗尽、更需要盯着（吸收上游 TT #1162）。限额页与桌面端同步生效。
- **跨设备汇总读取期间遇到云端重建会重新读取**：读取过程中若恰好发生设备用量重置（云端重建），本次不返回可能拼接了重建前后两段的汇总，下次加载即为干净数据（吸收上游 TT #1120）。
- **账户视图日账与热力图的金额和总花费对齐**：云端日账 wire 漏发来源/价格档字典，导致 TRAE 缓存折算只作用于汇总和模型明细，日账与热力图浮层仍按未缓存牌价显示（同一天 ¥776.91 vs 总额 ¥319.46）。补齐字典后三个入口使用同一折算口径。

- **福利指南新增「天翼 AI 开放平台」限时卡**：中国电信天翼 AI 开放平台限时发放 Xing4.1-Preview **10 亿 Tokens 资源包券**（官方标价 ¥999，活动期 2026-11-27 00:00 至 2026-12-15 23:59）。每个账号限领一次，**领到的是券不是额度**，需在领取后 10 天内到 PC 端核销（星辰 MaaS 模型服务平台 → 开通管理 → 用券 0 元购买 ¥999 资源包），逾期失效；额度专用于 Xing4.1-Preview。卡片带截止倒计时，到期后自动进入绝版玻璃柜。福利指南家数 87→88，六语 README 与 GitHub About 已同步。

- **重启后首次「跨设备汇总」不再超时回退**：安装或重启后的第一次账户读，原本可能被启动期的会话扫描（本机实测约 109 秒）占住事件循环而超时，面板退回单机数据。现在会话扫描改在独立子进程里预热，服务进程不再被阻塞，首读照常返回跨设备汇总。
- **打开页面即同步，刷新按钮也能手动同步**：面板打开（或从别的窗口切回）时，若距上次上传已超过 5 分钟，会先上传本机最新用量再读跨设备汇总；跨设备视图下的刷新按钮同样先上传再刷新，不必再等最多 15 分钟的后台节奏。
- **修复账户视图热力图单日花费与右侧总花费不一致**：云端模型明细已经折算 TRAE 的缓存估算，却没有告诉前端“已折算”，前端又扣了一次上限差额，导致右侧总花费被低估（截图单日 ¥757.19 vs 右侧 ¥272.42）；现在云端明确标记，两个入口使用同一份折算后成本。
- **修复 TRAE 国际版 Seed-2.1-Turbo 被记成 dola-seed-2.0-code**：TRAE 内部部署名映射回公开的 Seed-2.1-Turbo，并升级 TRAE 账本版本重建历史行；补齐该公开 SKU 的价格别名，费用继续按 token 牌价估算（$1 是套餐额度上限，不等于自动记账金额）。
- **Windows 面板刷新改成 Mac 式节奏**：自动全量刷新从 30 秒放宽到 5 分钟；本机 `queue.jsonl` 通过 5 秒一次的轻量指纹轮询触发近实时刷新，打开页面/切回时静默同步，手动刷新按钮保留。自动刷新复用已有数据，不再整页清空。
- **福利卡 2026-12-01 复核批**：WorkBuddy AI 国际版保持绝版卡，补 2026-12-01 至 2026-12-14 的 DeepSeek-V4.1-Flash 免费窗口；WorkBuddy 双版 Hy4 flash 限免延长至 2026-12-31 23:59；玻璃柜绝版卡改为显示“N 个绝版活动”而非领取次数；讯飞 Loomy 因仅剩 Spark X2.6 / X2.6 4B 两款模型，档位由 rose 再降为 purple；千问办公补官方 MiniMax-M3.1-Flash 限免（2026-11-26 11:00 至 2026-12-02 23:59，个人版/企业标准版）；搜索「千问」不再误命中已移除千问模型的 Loomy。TokenTracker 仍按 DeepSeek 公开牌价折算免费/限免用量的真实算力价值，不归零。
- 发布物：Windows Setup **89,474,185 B**（SHA-256 `196ffb5a…`）、便携 ZIP **120,450,053 B**（SHA-256 `4b0e79d5…`）；macOS universal dmg **124,591,097 B**（SHA-256 `2cd6a0a7…`）、zip **104,748,544 B**（SHA-256 `6a721812…`）。Release `464412691` 四资产齐，Latest=v1.49.0。

## [1.48.2] - 2026-12-01

- **修复 Windows 端「账户汇总」长期提示云端汇总不可达**：自建后端的账户汇总缓存原本只保存 30 秒，而面板每 2 分钟刷新一次，缓存几乎来不及被复用，每次都要现算；本地给它的时间预算也经常被现算耗尽，于是面板退回只显示这台机器的数据。现在缓存有效期放宽到 5 分钟、读取预算放宽到 12 秒；云端读取失败时继续显示上一次成功取到的云端数据，并在面板上明确说明数据偏旧，不再悄悄换成单机口径。Mac 端此前不出现该提示的原因同步查明（它只在手动同步时上传，缓存一直是热的）。
- **跨设备汇总不再频繁过期**：自建后端此前每次请求都重新求值整个云端函数模块，缓存等于没有；现在模块只求值一次、缓存真正生效，并在用量上传成功后立即失效（不会再遮蔽新上传的数据）。同时把五分钟的新鲜度契约放到真正按写入失效的数据库缓存层，Windows 托盘的后台上传间隔由 5 分钟放宽到 10 分钟——上传时本机的扫描开销减半。跨设备汇总比本机数据最多滞后约十五分钟（一次上传间隔 10 分钟 + 面板本地缓存 5 分钟），本机数据仍然实时。
- **修复云端 Agent2API 重复计入 Antigravity**：自建后端在读取和上传重放两侧增加模型键归一化与历史别名映射守卫；已入云的 798 行重复/残留数据通过四份备份表安全清理，PC/Mac 完全相同的 Agent2API 快照在账户聚合、自建排行榜与云端成就指标中只算一次，云端仅保留 944,648,893 真实未归属 tokens，与本地一致。
- **修复大队列下 Agent2API 历史重建失败**：队列超过 Node 单字符串 512MB 上限时，历史重建改为流式读写，不再一次性加载整队；旧版本已存在重复行的安装会在下次同步自动重建。
- **TRAE 国际版免费档口径复核**：2026-12-01 端内 Usage 页实测 Free plan 为 $1.00/月，当前 $0.00，重置时间 2027-01-01 08:00；免费账号模型选择仅开放 Auto Mode / Seed-2.1-Turbo，GPT-6.x 等付费模型锁定。卡片维持“每月 $1”，并注明官方 FAQ 的一次性说法与实机不一致。
- 发布物：Windows Setup **89,460,887 B**（SHA-256 `0b9f9097…`）、便携 ZIP **120,433,276 B**（SHA-256 `5fb03900…`）；Release `463995030` 已 Publish（Windows 双资产）。macOS 不单独出包：v1.48.2 已包含在 v1.49.0 中，mac 用户直接升级 Latest v1.49.0 即含全部修复。

## [1.48.1] - 2026-11-30

- **修复 Agent2API 重复计算 Antigravity 等客户端消耗**：网关归属表补齐 Antigravity、Amp、DeepAI、Devin、Grok、Hermes、JCode、OpenSquilla、Vibe、WorkBuddy AI 等独立账本来源；历史 Agent2API 卡片会在下次同步自动重建，已计入的重复行不再叠加。
- **会话页补齐 MiniMax、Qoder、CodeArts 与 TRAE CN 数据**：MiniMax 增加明确标注的墙钟速率；Qoder 没有 `usage` 字段的真实助手回合也计入轮次和速率；CodeArts 接入与用量卡同源的 OpenCode 数据库；TRAE CN 改读每次请求账本，不再只统计回合最后一次调用；来源下拉同步补齐这些来源。
- **修复 Qoder CN 用量卡在官方日结停更后显示 0**：官方每日数据缺失或过旧时，使用本地已记录请求数与历史实测锚点生成明确标注的 token 估算；请求数仍显示真实值，估算不会覆盖已有真实 token。
- **修复 macOS 成就等级回退**：成就缓存仍在但历史最高等级键缺失时，先用缓存初始化最高等级，避免下一次实时读数回落把已解锁等级改写低；本机与账户并集视图继续使用独立水位。
- **福利指南按 2026-11-30 最新信息修订**。AIHOT 快照刷新至北京时间 11-30 00:18，43 张映射卡逐条对比；只对现有正文仍被当前证据支持的卡片更新核对日期，未覆盖或映射不适用的卡不盲目刷日期。
- **福利指南六张卡按站主实测修订**：七牛活动延至 12-31、单笔充值 >¥100 才提至每日 10 亿；SCNet 免费新户礼修正为 1,000 万 Tokens 并由 purple 降 success，0.1 元 5,000 万秒杀仍至 11-30；TokenRhythm 改为满 ¥10 赠 25%、满 ¥50 赠 50%；Cerebras 改为 $5 一次性额度且必须绑卡、列 neutral 不推荐；ZCode 双版 Start Plan 改为 GLM-5.4 300 万 + GLM-5.3-Flash 500 万/日；QwenWork 改为新户 1,000、日签 100、邀请双方各 1,000，仍为 success。
- **Loomy 取消顶配档**：积分票面仍约 ¥597/月，但端内仅剩 2 款星火模型，按受限实用性从 amber 保守降为 rose。
- **CodeArts 修正为新套餐口径**：新户 300、学生 4,000；日签按套餐 50 / 100 / 150，站主当前账号实测 100；Skill 赛报名 2,000、赛期日签 100，废止旧的“赛期 1,100/日”。
- **TRAE CN 新户与邀请口径更新**：标准新户 1,500，邀请合计 2,500（500 + 2,000），每月登录 500、日签 100/200。
- **ACE Music 以官方积分规则为准**：免费档每天 10 积分、每次 2 积分出 2 版；AIHOT“每天 4 首”与官方推算不一致，卡面明确以端内为准。
- **Qoder 双版补 HungerG 限免**：至 11-30 24:00（UTC+8），结束后按届时系数计费；OpenCode 限免名单、Raccoon SenseNova 限免、Ant Ling 过期促销文案同步清理。
- **Vyce AI 直接绝版**：11-30 端内复核已无免费模型，每日签到积分仍发放但当前无可消耗场景；主福利失效，不降档，仅保留玻璃柜存档与历史领取记录。
- 发布物：Windows Setup **89,459,665 B**（SHA-256 `64ce7417…`）、便携 ZIP **120,430,434 B**（SHA-256 `961689a0…`）；macOS universal dmg **124,163,395 B**（SHA-256 `e8989b51…`）、zip **104,728,013 B**（SHA-256 `b8cf7474…`）。Release `462821992` 四资产齐，Latest=v1.48.1。

## [1.48.0] - 2026-11-29

- **安全：本机 API 的四个副作用入口补齐鉴权**。限额强制刷新、默认成就视图的云上报、宠物悬浮窗偏好写入都必须携带本机令牌；云端函数代理增加同源/跨站校验，外源页面不能再借 loopback 服务触发持凭据请求。
- **无障碍：限额错误会主动播报，键盘可跳过侧栏**。限额状态错误使用 `role="alert"`，全局新增“跳到主内容”链接；六语文案齐备。语言标签原本已随界面动态同步，本次体检报告中的 `lang` 错配判定为误报。
- **定价：补齐四个精确模型 ID，并保留专业版本边界**。`gpt-6.2-astra-healthcare`、`gpt-6.2-sol-healthcare`、`grok-4.7-latest`、`qwen4-max-preview` 不再显示零价；Healthcare 的 Fast 2 倍和长上下文溢价按官方口径计算，未知/旧版 Healthcare ID 不继承普通型号价格。本地与 8 个云端端点同步。
- **采集：吸收上游 correctness 修复**。Claude CLI/SDK 同一响应按消息 ID 与请求 ID 双键去重，旧会话缓存自动重建；OMP 无用量记录在解码前跳过；WSL 分发列表自动识别 UTF-8/UTF-16LE；Windows Claude hook 可跨 PowerShell/cmd/bash 启动；Antigravity 支持 Windows 凭据管理器，并避免 HTTPS 已应答后误试 HTTP。
- **工程：退役 `deno.lock` 陈旧遗留**。文件已可恢复归档，仓内无现役 Deno 配置或引用；测试数量注释改为动态描述，不再随用例增长漂移。
- **云端：7 个受影响的私有定价函数已部署到自建后端**。为保持 stamp 与运行时一致，整组 21 个私有函数包统一重建；部署后 `/healthz` 返回 21 个函数，真实登录态账户汇总与模型分解均返回 200。
- 发布物：Windows Setup **89,459,876 B**（SHA-256 `a5cc6d9d…`）、便携 ZIP **120,427,913 B**（SHA-256 `8b631fbe…`）；macOS universal dmg **122,479,236 B**（SHA-256 `460c874b…`）、zip **104,725,487 B**（SHA-256 `047e8e9e…`）。Release `462438590` 已 Publish=Latest，四资产齐。

## [1.47.1] - 2026-11-27

- **修复：长时间同步偶发 `ENOENT` 导致云同步中断**。V2 游标库的 30 秒检查点与同步尾部提交可能同时生成新一代目录；先发布的一代清理旧目录时，会把另一代仍在写入的 `codex-files/*.json` 移走。现在同一游标库的所有提交严格串行，检查点、尾部提交和失败补偿互不穿插，单次提交失败也不会阻塞下一轮；长时间同步不再因游标目录竞态丢掉已解析进度。

## [1.47.0] - 2026-11-27

- **修复：云端登录凭据过期后被当成瞬时网络故障反复重试**。本机刷新令牌明确返回 `invalid_refresh_token` 时，现在会清理失效中继凭据、停止重复请求，并让账户视图明确回落；Windows 后台同步撞上已在运行的同步时返回“已受理/延后”而不是 500，本地接口失败也会保留 HTTP 状态与业务码，不再只剩一个无法定位的 `HttpRequestException`。
- **新增：Cursor Grok Bot 使用 Cursor 用量事件里的官方报账金额**。同一半小时桶的 CSV 与逐事件数据只在 token 完全一致时二选一，绝不叠加；后续 CSV 重放为相同用量但金额为 0 时，本地和云端都会保留已有的正金额，用量变化则仍以新数据为准。
- **新增：Antigravity 原生回合状态与会话摘要**。会话页可读取 Antigravity 的 `conversation_summaries.db`，显示原生标题、工作区、父会话以及最近 10 分钟仍明确运行中的状态；已经结束的回合会退出“运行中”，首批 token 尚未到达的新会话也能先出现在列表。
- **新增：Kiro CLI 会话页与 T3 Code 归组**。Kiro 2.13+ 的 `messages.jsonl` 会话会进入会话拓扑；T3 Code 原生线程标题和明确父关系会补齐 Kiro / Antigravity 的标题与委派层级，冲突关系不会硬合并。
- **新增：本机执行、网页发起的 Codex Work 任务采集**。Windows 桌面端会在本机存在 Codex CLI `auth.json` 时读取现有登录态并与 `exec-server` 进程匹配，只订阅 `codex_work_web/user` 且没有原生 rollout 的本机任务，再把增量用量写回普通 Codex 队列；CLI 可用 `TOKENTRACKER_CODEX_LOCAL_WORK=1` 显式开启。事件账本带独立检查点，同步游标重建或重复事件行不会重复入账。
- **修复：自定义数据目录下 CLI 面板可能读错队列**。`TOKENTRACKER_HOME` 或 `~/.tokentracker-plus` 现在由同一套路径解析器同时供采集、CLI `serve` 与 Vite 本地 API 使用；自定义目录不再出现“采集写一处、面板读另一处”。旧默认目录行为不变。
- **修复：Qoder CN 官方花费停更时仍被当成最新数据**。面板现明确显示“官方已结算日数据截至哪一天”，实时记录单独列示；官网取数失败回落旧快照时统一标记快照时间，不再把缓存刷新时间冒充数据新鲜度。本轮只补诚实提示，2026-11-03 之后缺失的官方日结仍需查上游接口。
- **工程：Dashboard ESLint 清零**。清除 4 条既有 error（空 catch、测试 require、两个块内函数声明）；全量 lint 与 vitest 尚未接进自动门禁。

## [1.46.2] - 2026-11-27

- **修复（账户汇总）：云端偶发抖动回落本机数据时不再「悄悄冒充」**。跨设备聚合链上任一瞬态失败会让账户汇总暂时回落到本机数据，此前仅在页顶以一行 10px 灰字提示，极易被当成真实的两台设备合计（2026-11-20、2026-11-27 两次报障同源）。现在回落期间页面顶部显示醒目的琥珀色提示条，明示「当前显示的是本机数据，不是两台设备合计」；云端恢复后（通常一两轮自动刷新内）提示自动消失、数据切回两台合计。
- **修复（macOS）：限额「已重置」庆祝误弹——只有真重置才庆祝**。上游偶发返回一份假响应（所有限额窗口同时报 0 用量、重置时刻=当下+窗口长度），旧判定把「用量掉到近空」当重置证据，一份假响应就弹 toast——2026-11-26 实录同一秒误弹三条（Antigravity Claude 7d / Gemini 7d / Gemini 5h），额度实际分毫未动。现按两条铁律判定：①**到点重置**——上游声明的重置时刻真的跨过去了、且读数确认窗口翻新，当场弹（读数落在时刻后一个轮询周期内即秒弹，错过时刻则多等一拍确认）；②**官方发重置**——时刻没到就提前发放的，等下一拍确认用量确实持续归零才弹。其余一切推断（包括假响应）一律不弹。规则对所有限额来源统一生效。

## [1.46.1] - 2026-11-26

- **修复：大量积压时新来源延迟上传**。自动上传批次由 200 条提升到服务端上限 500 条，在现有 90 秒上传预算内覆盖更多积压；7,000 条积压回归验证一轮 14 批即可排空，避免 WorkBuddy AI 等新来源长时间排在旧来源后面。

## [1.46.0] - 2026-11-25

- **修复：Gemini 限额卡名称与窗口标签误导**。卡片标题不再把个人套餐拼成“Gemini Pro”，统一显示 provider 名称“Gemini”；当前用量/每周限额改为“5 小时/本周”，不再误标为 Pro/Flash。旧 Gemini CLI 的模型档位语义仍保留。
- **新增：Gemini Cookie + GraphQL 实时读取**。限额页可粘贴一次 `gemini.google.com/usage` 的 Cookie 请求头，TT+ 直接读取官方用量页的 `GXU_FIVE_HOURLY` / `GXU_WEEKLY` 池，不再要求桌面端停留在用量页。Cookie 仅保存在本机 0600 文件，不上传、不回显；也可用 `TOKENTRACKER_GEMINI_WEB_COOKIE` 环境变量配置。
- **改进：Gemini 读取来源更透明**。GraphQL 实时读取标记为“接口”；无 Cookie 时才回退到 Windows 桌面只读与缓存，并明确标记“只读”或“过期缓存”。所有回退均不点击、不导航。

## [1.45.0] - 2026-11-25

- **新增（进阶可选）：本机 GitHub token 加速 Star 拉取**。把一枚细粒度只读 token（选 Public repositories 即可，无需任何额外权限）放到 `~/.tokentracker/github-token`（或设 `TOKENTRACKER_GITHUB_TOKEN` 环境变量），Star 计数即改经本机服务端拉取并缓存：限额从「60 次/小时/IP」升至「5,000 次/小时/账号」，且所有面板面共用一次请求。token 只读本机文件、不进安装包、不出本进程，API 响应永不包含它；拉取失败回退上次已知计数，无 token 行为与 1.44.3 完全一致。

## [1.44.3] - 2026-11-25

- **修复（macOS）：每次重装/热更后都弹「想访问文稿文件夹」授权窗**。会话归档的项目发现会把会话所在目录向上逐级探测 `.git/config`，这条路径没有 macOS TCC（隐私授权）跳过——历史会话若跑在 `~/Documents` 里（本机实录：`~/Documents/ChatGPT/gengxutang-dongming` 被记入游标库），重装后的首次扫描就触碰文稿触发弹窗；而 ad-hoc 签名每次重打包指纹都变，系统把已授权的应用当新应用，于是每次重装都弹。现在两处消费端都复用归因扫描器的 TCC 保护目录跳过清单（纯字符串判断、零文件系统访问）：①会话归档的项目发现（向上逐级探测）与已记录路径的新鲜度复查；②游标库 v2 的分片校验（每条已记录 `.git/config` 的 stat 复查——本机游标库里至今存着 4 条文稿路径，这就是关掉归因后仍然弹的原因）。受保护目录里的会话不再被触碰；`TOKENTRACKER_GIT_ATTRIBUTION_PROTECTED_DIRS=1` 仍可显式放行。
- **改进（macOS 打包链）：稳定签名身份让授权跨更新持久**。打包脚本优先使用本机钥匙串里的「TT-Plus Local Signing」自签名代码签名证书（无证书的构建机保持 ad-hoc 不变）：TCC 授权按签名身份记忆，同一证书重打包不再重弹授权窗。
- **修复：侧栏「Star」数量消失**。侧栏与页头的 Star 计数用未认证 GitHub API（每 IP 每小时 60 次）即时拉取，额度烧穿或网络抖动的瞬间数量就整体消失且无缓存兜底。现在计数落本地缓存：成功即缓存、失败/限流时回读缓存兜底、6 小时内不重复请求，额度再紧张数量也不闪没了。
- **修复：本机已有用量，云端账户汇总却长时间不更新**。v1.44.2 只把“读取云端”接入私有实例 CA 直连，上传链路仍使用普通 `fetch`；脚本启动/热更后的 Node 不读系统证书库，导致上传持续 `fetch failed`、队列水位停止前进，Codex 等来源一直积压。现在所有云端函数请求统一使用 CA 感知传输，私有实例直连并复用缓存 CA；上传失败记录会保留底层证书/网络原因，便于下次定位。修复后积压队列已上传，云端模型明细恢复显示 Codex。

## [1.44.2] - 2026-11-25

- **修复：账户汇总打开时偶发显示「云端汇总暂时不可达」**。首屏六个聚合请求尚未完成时，旧版会在 1.2 秒后再并发预热另外七个周期请求，13 路争抢自托管后端；普通接口只给 4 秒，一旦某个接口超时，整轮账号会话会进入 2 分钟冷却，健康接口也跟着回落本机数据。现在账户预热推迟到首屏稳定后、最多同时 2 个请求，普通接口预算放宽到 8 秒（重型模型分解仍为 15 秒），冷却按接口独立；切换周期/账号会停止旧预热，自动刷新也会避开预热窗口。私有云实例改为直连并使用已缓存 CA，脚本启动/热更不再继承代理与证书环境导致整批云端请求失败。
- **修复：Gemini 桌面版已登录仍显示「未连接」**。Gemini CLI 已停用，旧逻辑只读 `~/.gemini/oauth_creds.json`，桌面版 Pro 会话完全不在该文件里。现在 Windows 端优先只读 Gemini 桌面应用当前已打开的「用量」页面，解析当前/每周限额、重置时间与 Pro/Ultra 档位；页面未打开时使用上次缓存，绝不自动跳转或干扰聊天。CLI 凭证仅作为其他平台的兼容回退。
- **修复：Antigravity 正在运行仍显示「缓存 8 小时」**。2.35 hub 已移除旧探活接口 `GetUnleashData`，旧代码探到 404 后直接放弃实时 RPC。现在改用 hub 与旧版都支持的 `GetUserStatus` 探活，再读取实时配额。
- **修复：桌面限额已选 6 行却只让再选 4 行**。失效选择来自当前“未连接”的 provider：它们不显示，却仍占满 6 个名额。现在只清理明确未连接的失效行；临时刷新失败仍保留原选择，避免误删。

## [1.44.1] - 2026-11-24

- **修复（macOS）：限额「额度已重置」庆祝不再天天误弹**。滚动窗口（rolling window：旧用量到点逐笔出窗、`reset_at` 连续前滑，Antigravity 的 Claude 7d / Gemini 7d、OpenCode Go、Claude 7d 等都是）没有「重置时刻」，旧判定只看「reset_at 前移 + 用量回落 ≥5%」，于是活跃窗口每天掉一块旧用量就弹一次庆祝——实测一天最多弹 4 次，且每次都发生在远未到七天的时候。现在要求触发后窗口剩余用量 ≤10%（真正翻新：固定周期窗口重置归零、滚动窗口彻底排空）才庆祝；判定器其余语义与本地记忆形状不变，升级后立即按新规则执行。
- **macOS 安装包说明**：macOS 包自 v1.42.1 后未出包，本版一并带上 v1.42.2 ~ v1.44.0 已发布的全部内容（热力图 2D 调色盘与 0 Token 中性灰、使用趋势月度/小时花费悬停、Antigravity 限额卡实时刷新、福利卡册 85→87 家等），逐条见各版说明。

## [1.44.0] - 2026-11-24

- **阶跃 StepAudio 3 卡下架进玻璃柜 + TokenHub/灵犀官核更新 + 新增 EKHOS AI、小红书 Dots 两张卡（85→87 家）**。**阶跃 StepAudio 3**：官方模型文档一手确认（原文「限时免费已结束」）四款预览模型的限免已结束、转收费模式，卡主体福利死亡，下架进玻璃柜存档；**腾讯云 TokenHub**：官方产品页一手确认新户活动仍在，且口径修正为**7 款文本 + 2 款多模态模型各享 100 万 Tokens**（此前写「共送 100 万」）；**WPS 灵犀**：官页确认域名迁移（lingxi.wps.cn → lingxi.kdocs.cn）并新增「邀请新用户最高领 10,000 智点」活动，每日智点现行规则待端内复核；新增 **EKHOS AI**（本地转写桌面软件，免费档每日 1 次、最长 30 分钟、数据不出机）与**小红书 Dots**（dots3-note Preview 免费调用、双协议兼容、512K 上下文、单 key 60 RPM/1.5M TPM，恢复收费前提前告知）两张卡。六语计数 85→87、About 同步。
- **福利指南与 AIHOT 完成当日核对（2026-11-24）**。17 张 AIHOT 来源卡要点与今日清单一致，核对时间统一更新为 2026-11-24；**阶跃 StepAudio 3、腾讯云 TokenHub、WPS 灵犀 3 张卡**今日 AIHOT 清单未再列，已在卡上标注「待官方核实」、核对时间不盲目更新。另 AIHOT 今日新增 2 项我们未收录：**EKHOS AI**（每日 1 次本地转写，限 Windows）、**小红书 Dots**（dots3-note Preview 免费），待站主圈定是否立卡。
- **福利指南：Vyce AI 卡下架进玻璃柜**。站主端内多次实测该海外聚合网关不可用（2026-11-13 服务器故障、2026-11-24 仍网关/模型报错），且官方状态接口 `/api/status` 已 404 下线、恢复时间未知。按「中转站只认实测好用」口径自卡册下架，卡片转绝版存档（玻璃柜），历史领取记录与审计价保留；如恢复可用可再议复架。

## [1.43.0] - 2026-11-24

- **修复：Antigravity 限额卡长期显示「缓存」不再刷新**。Antigravity 2.33 起把语言服务器改成 hub 独立进程：CSRF 令牌不再写在命令行（改为应用通过 stdin 传入），令牌与监听端口改由 `~/.gemini/antigravity/daemon/hub_<端口>.json`（`pid` / `httpsPort` / `httpPort` / `csrfToken`）公布。旧检测只认命令行里的 `--csrf_token`，取不到令牌时本地额度请求全部被 401「missing CSRF token」拒绝，于是一直回落到旧磁盘快照（实测停在 3 天前）。现在按进程 pid 读取该守护文件取得令牌，并优先探测它公布的端口；文件 pid 不匹配时照旧回退，不会误用过期凭据。实测限额接口 `provenance.stale=false`，窗口数值随实时用量变化。
- **修复：账户汇总的「使用趋势」悬停没有花费（当日与总计两个口径）**。本机数据的趋势行一直带成本，但云端链路缺两块：①总计（月度）端点在 v1.42.2 已写好成本计算却只在仓库里、自托管后端没换包；②当日（小时）端点从未实现成本。本次给 `tokentracker-account-hourly` 移植了与月度端点字节一致的定价块 + TRAE 缓存折叠（`test/edge-pricing-parity.test.js` 一致性门禁同步扩到 7 个文件），补上月度补丁里漏定义的 `COMPACT_STALE_IF_ERROR_MS`（esbuild 不做类型检查，走到证据回退分支会直接 ReferenceError），并把全部 21 个边缘函数新包部署到自托管后端（顺带带上 11-22 未部署的 Antigravity Orchestrator Argon 与 Agnes 3.0 Flash 刊例价）。实测小时端点当日 2 桶全带成本（$5.22）、月度端点 3 行全带成本（$4,625.34）。空档小时与月份缺口行补 `total_cost_usd: 0`，悬停显示 ¥0 而不是整行消失。

- **福利指南新增 Deepgram 卡（第 80 家）**。语音 AI 平台（语音转文字/文字转语音）**注册 Console 即送 $200 按量额度**，官方 pricing 页原文核实（2026-11-23）：**「No minimums, no expiration, and no credit card required」——无最低消费、不过期（永久）、无需信用卡**，约合 Nova-3 转录 43,000 分钟（700+ 小时）；额度覆盖 STT/TTS 全模型，用完才转按量付费（不绑卡不会扣费）。档位 purple（保守月化摊销口径，站主可改），审计价 once ¥1,334（$200 × 审计表美元券汇率 6.6683）；README 六语福利计数 79→80，GitHub About 同步 PATCH。

- **福利指南扩至 84 家 + loomy 口径更新**。新增四张白嫖卡：**Reducto**（新户送 $150 文档解析额度，一次性、仅新用户，官网一手核实；AIHOT 口径每邮箱域名限领一次）、**Telnyx**（预试用账户 $25 AI 额度、无需绑卡，⚠️ 升级后被替换为 $5，官方支持页一手核实）、**移动云 MobileClaw**（双 11 活动：每日领 100 万 Token、月领 1000 万、新人实名 2500 万，需实名/仅电脑端/至 12-31）、**AssemblyAI**（新户 $50 语音 API 额度、无需信用卡，官页未写过期条款）。**讯飞 Loomy 卡更新**：邀请码改**每码限 1 人使用、单账号邀请奖励上限 6 次**（站主端内实测）；**端内第三方模型全部下架，仅剩讯飞星火自有 2 款**（官网营销文案未同步，卡上以端内为准）。智谱 bigmodel 卡补 GLM Coding Plan **7 天体验卡（2000 积分）**。六语 README 计数 80→84，GitHub About 同步。

- **Qoder CN 卡更新：新增新户限时礼品卡活动**。活动期 2026-11-20 12:00 ~ 12-21 23:59，活动期内首次注册 Qoder CN 的个人版新用户完成桌面端功能体验任务后，可领 **10 元天猫超市卡 + 18 元咖啡免单卡**（两项互不冲突可叠加、每项限领 1 张；桌面端「设置→权益中心」领取，每日限量、次日 10:00 资格保留；咖啡卡须兑换当日使用，天猫卡有效期至 2030-05）。审计价 once ¥28 计入领取计数；活动截止只写卡正文、不挂整卡 endsAt。

- **福利指南新增 MonkeyCode 卡（第 85 家）**。长亭科技（Chaitin）一站式 AI 办公开发平台：**新用户注册赠送 5,000 初始积分**（2026-11-11 起官方新政）、**每日签到 100 点**（积分长期有效）、**邀请好友 5,000 点/人、至多 10 人**（奖励上限 5 万积分，站主邀请链接已挂卡）。积分用于产品内兑换顶级模型 API（GLM-5.1、DeepSeek-v4-pro 等）；⚠️ 11-11 起基础用户取消每日赠送额度（专业/旗舰版不受影响）；官方无开放 API 通路，积分不可反代。六语计数 84→85、About 同步。

## [1.42.2] - 2026-11-23

- **修复：热力图调色盘 2D 自由切换与 0 Token 中性灰**。2D 顶栏新增 4 色调色盘切换器（翡翠绿/海洋蓝/霓虹紫/琥珀金），持久化至本地存储（`tt:heatmap-palette`）；重构 `PALETTES` 等级 0 颜色，确保无论选择何种色系，0 Token 休息日与图例均保持纯净中性灰（暗黑模式 `#121212`，浅色模式 `#ebedf0`），不再被主题色污染。
- **修复：使用趋势（TrendMonitor）柱状图月份花费与在途分析**。账户汇总（Cloud）月度端点补齐 canonical 模型定价与缓存折扣折叠，恢复月度柱子悬停的花费金额（`total_cost_usd`）；在途月份增加精致状态徽标（`在途`）与日均花费分析（`日均 ¥X.XX / 天`）。
- **优化：福利指南硅基流动（SiliconFlow）实名活动时效核验**。明确标注实名认证专享礼 ¥16 通用代金券活动期至 2026-12-31 截止，更新官方活动页依据与 180 天有效期规则。
- **优化：官网落地页全面自研化与去伪存真**。拔除上游死链与虚假社区数据，替换为 59 款工具 / 35 个限额 / 79 家福利的代码真值静态展示；纠正多机安装引导命令为 `npx --yes github:01UNCLEDOG01/TokenTracker-Plus`；新增 GitHub About 自动门禁校验。

## [1.42.1] - 2026-11-23

- **新增：Google Antigravity Orchestrator (Argon) 定价映射**。Antigravity 的 orchestrator 模式按 Gemini 4 Argon 刊例标价（输入 $2/M、输出 $10/M、缓存读 $0.10/M）记账，避免在面板与账户汇总中显示为未定价。
- **新增：Agnes 3.0 Flash 刊例定价与福利卡片更新**。登记 Agnes 3.0 Flash 官方牌价（输入 $0.05/M、输出 $0.15/M），福利指南提示 Agnes 2.5 Flash 即将下线（2026-11-30）并引导迁移至 3.0。

## [1.42.0] - 2026-11-22

- **新增：五款 AI 编码工具的会话采集**。T3 Code（通过 antigravity-acp 配置使用 Google Antigravity 的会话自动发现）、DeepAI Code（内嵌 pi 的会话日志）、Junie（JetBrains 官方编码 agent）、OpenCodeReview、Amp（Sourcegraph）——本地工具数 55 → 59。判定与接入方式均来自公开参考实现（上游 TT #1124/#1133 与 MIT 开源的 tokscale/TM 解析器），模型单价照常走价表，未公开价格只记 token 不编金额。
- **变更：面板与 mac 菜单栏打开时默认显示「今日」消耗**（此前默认「本月」，切换器照常可手动改周期）。
- 发布物：`TokenTracker-plus-Setup-v1.42.0.exe` / `TokenTracker-plus-1.42.0-win-x64.zip`（Windows，构建树 105148f）；`TokenTracker-plus-1.42.0.dmg` / `TokenTracker-plus-macos-universal-1.42.0.zip`（macOS，mac 会话按同一 tag 打制；SHA-256 见 Release 校验段）。
## [1.41.0] - 2026-11-22

- **新增：限额卡「用量缺口」提示（三态用量门禁）**。上游官方会话文件停止上报用量时（首发案例：Qoder CN 自 2026-11-02 之后不再写入任何用量），面板此前只会静默显示 0、「用量不完整」；现在「会话仍在进行、但最近 3 天（含今天）没有任何新用量记录」的来源，会在限额页对应限额卡的展开区亮黄字提示「自 <日期> 之后不再上报用量」。判定只读本机会话索引与用量队列（证据同通道，零上游请求），cookie 过期等认证问题仍由各额度卡自身状态呈现、不会被混报成断供；最近 3 天没用过的来源不提示，历史不足 14 天的低频来源不参评。`tracker status` 同步输出 `Usage gap` 行。
- **修复：Qoder CN 福利卡邀请链接与邀请码更新**（站主换新码，卡片邀请按钮与「复制邀请码」同步更新）。
- **修复：账户汇总「云端暂不可达」提示不再小题大做**。偶发的单次网络抖动此前也会把提示钉住 2 分钟；现在首次瞬断只保留 10 秒，60 秒内连续失败才升级到 2 分钟；回落原因无条件写日志，便于下次报障直接定位。
- 发布物：`TokenTracker-plus-Setup-v1.41.0.exe` / `TokenTracker-plus-1.41.0-win-x64.zip`（Windows，构建树 07b9e1b）；`TokenTracker-plus-1.41.0.dmg` / `TokenTracker-plus-macos-universal-1.41.0.zip`（macOS，mac 会话按同一 tag 打制；SHA-256 见 Release 校验段）。

## [1.40.0] - 2026-11-22

- **修复：福利指南「本月已领到」不再整月冻结**。旧口径只统计月领卡（当月标一次后整月不变），每天领取的日签福利完全不计入；现在按「当月真实领取次数 × 审计价」计算，日签/月领/一次性全参与，随领取逐日增长、跨月自动重置。升级前旧记录按「本月至少领过 1 次」计入，取消领取不回退金额（与累计口径一致）。
- **新增：玻璃柜「未收集」切换与装机前补录**。绝版卡展示柜默认仍只陈列领到过的卡，但新增「未收集 N 张」开关——绝版了哪些卡（如被上游榜单下架盖章的腾讯云 TokenHub）有处可查；详情弹窗可把「装 TT-plus 之前就领过」的绝版福利标记为补录，随账号云同步，不计入连击与金额账本（金额以实测领取为准）。
- **修复：卡片「展开全文」按钮只在文本真被截断时出现**。旧版按字符数猜测，描述较短的卡片也挂按钮、点开没有任何变化；现在按实际渲染高度判断，短卡片不再显示该按钮。
- **新增：已知费用小计弹窗按软件分组收束/展开**。默认只显示各软件的费用小计一行（按金额降序），点开单组查看模型明细；模型用得多的账号不再一屏几十行，模型行内的定价与用量明细展开不受影响。
- **修复：账户汇总热力图的历史日显示花费金额**。云端热力图此前读取的存量成本列对绝大多数来源是 0（成本在本机读取时现算、不上传），历史日浮层几乎永远没有金额；现在云端按「日账端点同一套镜像价表」读取时现算逐日成本，修正价表后全部历史自动回溯，线格式不变。
- **变更：Qoder 双版福利卡降为绿色小额档并注明新规**。Qoder 官方 2026-11-19 10:00 起将「每日领 100 Credits」收紧为付费订阅/会员卡/试用期用户专属（国内版与国际版同日执行，官方活动页变更记录为准）；免费档停发后卡片价值降档，卡片文案与来源链接同步更新，已领 Credits 在有效期内照常可用。
- 发布物：`TokenTracker-plus-Setup-v1.40.0.exe` / `TokenTracker-plus-1.40.0-win-x64.zip`（macOS 包由 mac 会话按同版本打制）。

## [1.39.0] - 2026-11-20

- **修复：账户汇总总量与设备分布对不上的架构回退**。自托管聚合函数被一次维护误回退到旧版结构（Trae CN 的 10 月账本迁移与 Cursor 设备归属被一并抹掉）：总览丢约 82 亿 tokens 的真实 Trae CN 用量，每台设备行还重复携带一份退役云账。已恢复现役结构并补上读侧 Trae 去重守卫，实测「全部设备聚合 = PC + Mac 逐 token 相等」。
- **修复：Trae CN 副本行不再在云端「长回来」**。旧版 Trae 本地库与 Trae CN 官方账本覆盖同一批会话，此前客户端重放上传会把已清理的副本行重新写回云端（约 37 亿 tokens 的磁盘搅动）；现在摄取服务端直接拒收已被 Trae CN 账本覆盖的副本行（跨批重放、错位半小时、大小写不同均拦截），独有用量照常收录，客户端上传节奏不受影响。
- **修复：账户汇总不再静默回落本机数据**。账户视图的云端读取超时或抖动时，此前会把「本机单机数据」当跨设备汇总渲染（同屏两路数字互相矛盾）。现在：重端点超时从 4 秒放宽到 15 秒；回落响应带显式标记；面板识别后不再把回落数据缓存成云端数据，并诚实显示「云端汇总暂时不可达，以下暂按本机数据显示」提示（六语），最多 2 分钟自动恢复。
- 发布物：`TokenTracker-plus-Setup-v1.39.0.exe` / `TokenTracker-plus-1.39.0-win-x64.zip`（macOS 包由 mac 会话按同版本打制）。

## [1.38.0] - 2026-11-20

- **新增：定价表补齐 Qwen 4 Max、Gemini 4 Neon、Claude Mythos 5 / 5.1**（对齐上游 TokenTracker #1145/#1149）。qwen4-max $1.5/$4.5/读 $0.075/写 $1.875（新加坡国际区官方价；日期快照同价，`-preview` 不继承）；gemini-4-neon $3/$15/读 $0.15（effort 后缀同价，`-lite` 不继承）；Mythos 5.1 $10/$50/读 $0.25、Mythos 5 $10/$50/读 $1。
- **修复：模型版本边界**。Claude Mythos/Fable 的未知版本续接（如 `5.2.1`、`5-20`、`5-preview`）不再误继承 5.2/5 的价格；带日期快照与 `@default` 网关装饰的合法 id 仍正常计价。
- **变更：主卡总花费不再带 `≥` 下界符号**（对齐上游 #1142）。有未定价用量时主卡直接显示金额，"至少这个数"的披露保留在成本明细弹窗中。
- **变更：hy4-flash-free 计价口径**（站主裁定：免费≠0 成本）。WorkBuddy 限免窗口（11-16→11-30）的 `hy4-flash-free` 用量按 hy4-preview 的 TokenHub 牌价记账（显式条目，防止被改成 0）；Hy4 Flash 无独立刊例，腾讯刊价后重估。
- 发布物：`TokenTracker-plus-Setup-v1.38.0.exe` / `TokenTracker-plus-1.38.0-win-x64.zip`（macOS 包由 mac 会话按同版本打制）。

## [1.37.0] - 2026-11-19

- **修复：OpenClaw 已删除/重置会话的用量不再丢失**（对齐上游 tokscale 4.23 / Token Monitor #1508）。OpenClaw 删除或重置会话时会把转录归档进本地 SQLite（明文或 zstd 压缩的 JSONL，含尚未落盘成文件的归档）；此前这些用量随会话删除从统计里消失，现在会照常计入，并与在库事件、已发布的转录文件按事件身份去重，不重复计数；无时间戳的归档事件按归档写入时间入桶。
- **新增：定价表补齐 Claude Mythos 5.2 / Fast、GPT-6.2 Astra / Sol / Astra Law、GPT-6 Cyber、GPT-6.1 Terra**（对齐上游 TokenTracker v1.5.24 #1139）。Claude Code 与 Codex 用户选用这些模型时按官方价计费，不再记 0；`claude-mythos-latest` 与未知 GPT-6.2 变体保持未定价，避免未来版本别名或快照误套当前价。
- **修复：GPT-6.2 计费口径**。补上 >272K 输入的长上下文溢价（2x 输入/缓存、1.5x 输出）；Ultrafast（极速档）按用量发生时间取 3x 促销价（至 2027-03-01 08:00 UTC），促销结束后自动回 6x；Astra Law 不套用 Fast/Ultrafast 倍率（官方未公布该档）。
- **新增：商汤小浣熊福利卡邀请配置**（站主专属链接/邀请码），补充每邀请 1 位注册 1,500 积分、好友完成任务再 1,500、限 20 人、新人任务最高 12,000 积分的实测口径。
- **新增：TRAE SOLO CN 本地库与授权路径发现**（上游 TokenTracker v1.5.24 #1134 移植）。装了国内版 TRAE SOLO 的用户也能统计用量；Windows 的 Trae CN 继续走专属读取器，不重复计数。
- 发布物：`TokenTracker-plus-Setup-v1.37.0.exe` / `TokenTracker-plus-1.37.0-win-x64.zip`（macOS 包由 mac 会话按同版本打制）。

## [1.36.0] - 2026-11-17

- **新增：定价表覆盖三个新模型**（Gemini 4 Carbon、Gemini 4 Hydrogen、Muse Wonder 1.0，自上游 TokenTracker v1.5.22 移植）。Cursor / Muse 用户选用这些模型时，费用不再按缺价记 0，effort 后缀变体（如 -high、-max）同样正确计价；Muse Wonder 即 muse.ai（与 Today 同门产品）的模型。
- **修复：Qoder 用量模型归属**（自上游 #1092 移植）。Qoder 会话里标成「auto」的用量行现在按会话的实际配置模型记账——此前它们会堆在一个叫「auto」的假模型名下，模型明细与费用口径都不对；历史误记的用量在下次同步时自动纠正归位，无需手工迁移。
- **修复：福利卡绝版盖章误判**。第三方羊毛信源（AIHOT）无声移除的条目不再给平台卡误盖绝版章；AIHOT 出身卡保留「下架即盖章」的既有口径。
- **修复：云同步开关**。恢复进设置页账号区（此前两端界面上都找不到开关，新装用户默认无法开启云端用量同步）。
- **变更：福利指南 AgentRouter 卡**——官方公告 gpt-6-astra 下线；站主 2026-11-17 端内实测模型侧只剩 gpt-6.1-sol、gpt-5.6-sol 两款可用。
- **变更：用量热力图新增「数据快照」时间标注**——同一天的用量数字随新数据落库变化时，可用快照时间对账。
- 发布物：`TokenTracker-plus-Setup-v1.36.0.exe` / `TokenTracker-plus-1.36.0-win-x64.zip`（macOS 包由 mac 会话按同版本打制）。

## [1.35.0] - 2026-11-14

- **新增：成就详情弹窗显示「挣到时数值」**。跨设备并集里由其他设备挣来的等级，现在会标注对方设备挣到该等级时的实测读数（如「该等级在其他设备达成 · 挣到时数值 132 天」），可旋转徽章的背面「达成于」同步刻该数值；此前只显示解锁条件，容易误读成「条件 100 但数值才 6」。拿不到历史读数的存量成就如实显示门槛值，不编造。读数只在各设备首次解锁的瞬间捕获，用量明细永不离开本机。
- **变更：宠物页「小 / 中 / 大」快捷锚点按钮移除**（站主裁定：有滑杆就不需要按钮）。自由尺寸滑杆（0.70–2.20 倍）是唯一尺寸控制；v1.34.0 曾在滑杆旁保留锚点，本版移除。完全不支持滑杆的纯网页环境仍保留三档选择。
- **内部：自托管后端数据写入修复**——本地 PostgREST 模拟层的批量写入按首行取列集，异构批量上传（部分行带读数）会整列静默丢失；改为全行键并集、缺键补 NULL，对齐真 PostgREST 语义（成就挣到值端到端联调暴露）。
- **内部：价表镜像守卫在无安装副本的机器（CI/mac）上不再假红**（嵌套跳过的取消竞态）。
- 发布物：`TokenTracker-plus-Setup-v1.35.0.exe` / `TokenTracker-plus-1.35.0-win-x64.zip`（Windows 侧随后附上）+ `TokenTracker-plus-1.35.0.dmg` / `TokenTracker-plus-macos-universal-1.35.0.zip`（macOS 包由 mac 会话按 tag 打制）。

## [1.34.0] - 2026-11-14

- **新增：Windows 桌宠自由尺寸滑杆**（macOS 1.27.0 同款）。宠物页「宠物大小」从「小 / 中 / 大」三档按钮升级为连续滑杆（0.70–2.20 倍，拖动即时生效、重启保留）；小 / 中 / 大保留为滑杆旁的快捷锚点，托盘菜单的三档仍可用（对应锚点值）。
- **新增：成就页本机 / 云端双口径页签**。页内切换「云端并集」（默认，= 既有跨设备并集裁决）与「纯本机」两种口径；云端视图不再用本机数值冒充并集依据。
- **修复：重启后侧栏头像要等好几秒才出现**。头像改为本地缓存即时回显（按账号存上次取到的头像），后台再向服务端核对最新值——冷启动不再空窗。
- **内部：福利指南页拆分重构**（单文件 1,937 行拆为数据层 + 卡片组件四个模块，行为无变化）+ 价表镜像守卫测试（安装副本价表与源码不一致即门禁红灯）。
- 发布物：`TokenTracker-plus-Setup-v1.34.0.exe` / `TokenTracker-plus-1.34.0-win-x64.zip`（macOS 包随当日收工批次附到当日最新版）。

## [1.33.0] - 2026-11-14（热更批次）

- **新增：会话来源筛选支持 pi（@mariozechner/pi-coding-agent）**。数据解析此前已就绪，这次把会话页的来源筛选、显示名（pi 路由到后端时仍显示 'Pi · Anthropic' 等）补齐。
- **新增：限额卡单卡刷新按钮**。每张限额卡的标题旁可单独刷新该来源的额度（转圈提示进行中），不必整页刷新；未连接/报错的卡同样可用。
- **新增：DeepSeek 卡可选显示本月控制台工具费用**。在 DeepSeek 凭据框里额外粘贴一次控制台 Web 令牌（可选），卡片会追加「本月控制台搜索 / 抓取」费用行；不粘贴就只显示余额，令牌失效也不影响余额读取。
- 发布物：本版未单独发布安装包（热更批次），内容随 v1.34.0 进入安装器；tag `v1.33.0` 留作历史锚点。
## [1.32.1] - 2026-11-14

- **修复：限额页不显示 Today 卡**。1.32.0 的 Today 车道只接到了数据层，限额页的三层展示接线（页面传参/面板组件签名/注册清单）漏了——数据在接口里返回但卡片永远不渲染。已补齐三层，并新增「注册清单全覆盖」守卫测试（每个限额来源都必须有展示规格/名称/图标，缺一即红）。
- mac 原生限额面板同步 Today 条目（守卫测试要求两侧注册表一致；Swift 编译随 mac 会话下次构建验证）。
- 发布物：`TokenTracker-plus-Setup-v1.32.1.exe` / `TokenTracker-plus-1.32.1-win-x64.zip`（macOS 包随 mac 会话补充）。

## [1.32.0] - 2026-11-14

- **新增：Today（中国版）成为第 35 个限额来源**。限额卡里粘贴一次会话 Cookie（Today 桌面端/网页 DevTools 里 todayai.cn 的 `__Secure-better-auth.session_token`，会话约两个月有效，过期重贴），即可读取 Pro 档有效期、月度用量与分类用量、剩余「重叠额度」次数（邀请奖励）。**如实说明**：Today 的接口只提供百分比用量（总用量与各分类都是百分比，按月重置），不提供绝对 token 数——面板按百分比计量如实渲染，不做换算。
- **成就页三项**：排序新增「按解锁时间（最新在前）」（排序按钮三态循环：品阶→难度→解锁时间）；详情弹窗新增「解锁时间」行——早期解锁、未记录时间的成就如实显示「未记录」；成就页与详情弹窗禁用文本选择（3D 徽章旋转时不再被拖选文字）。
- 发布物：`TokenTracker-plus-Setup-v1.32.0.exe` / `TokenTracker-plus-1.32.0-win-x64.zip`（macOS 包随 mac 会话补充）。

## [1.31.2] - 2026-11-14

- **修复：搜索的短英文查询现在只匹配服务商名称**（1.31.1 修复不彻底——徽章/标签仍在短查询里，搜 "ag" 撞上 AutoClaw 徽章「一键安装Agent」）。3 字符以下纯字母数字查询只搜名称（中英）；含中文的 2 字查询（「签到」）保持全字段召回。
- **新增：AIHOT 截止联动**——AIHOT 列表的红字「还剩 N 天」同源数据（快照 deals 自带 ends_at，59 条中 14 条限时）已接入福利卡册：映射卡的小卡截止小字从「MM-DD」升级为「还剩 N 天」，≤3 天红色警示（自家人工核对的 endsAt 优先）。绝版判定暂不联动 AIHOT 口径（挂账观察）。

## [1.31.1] - 2026-11-14

- **修复：搜索的短英文查询只匹配服务商名称**（1.31.0 的搜索分层仍把徽章/标签留在短查询里——搜 "ag" 会撞上 AutoClaw 徽章「一键安装Agent」的词内子串）。现在 3 字符以下的纯字母数字查询只搜名称（中英）；3 字符及以上或含中文的查询保持全字段召回（中文 2 字词如「签到」不受影响）。

## [1.31.0] - 2026-11-14

- **福利指南搜索分层**：名称/徽章/标签（中英）任意子串即命中；描述仅对 ≥3 字符的查询参与——输入 "to" 不再撞上每张卡描述里的 "token"。
- **新增「个人 AI 助手」分组**：Today / Muse / Hark 三卡归入新分组，筛选一行直达。
- **Muse 卡新增一键复制邀请码**：站主码 14TGK4（48 小时窗口内填码双方各得 10 亿 token）。
- **新增 Hark 卡**：个人 AI 助理，官方口径 Free to use · 无广告（pricing 页核对，免费档额度未公开不编数）。
- 发布物：`TokenTracker-plus-Setup-v1.31.0.exe` / `TokenTracker-plus-1.31.0-win-x64.zip`（macOS 包随 mac 会话补充）。

## [1.30.3] - 2026-11-14

- **修复：Qoder BYOK / 新版远程会话的缓存读取不再重复计入输入 token**（重新吸收上游 TT #1109，面向开源用户的 BYOK/remote-chat 形态——CLI 1.1.8x+ 把含缓存的 prompt_tokens 整个塞进输入列导致缓存双计；按记录自带的 context_usage_ratio 信号正确拆分，旧格式记录不受影响）。**credits 订阅用户（token 字段恒为 0）完全不受影响，用量与费用口径与 1.30.2 一致**。判别假设已登记 KNOWN_ISSUES KI-066 长期观察。

## [1.30.2] - 2026-11-14

- **修复：卡册翻牌口径恢复 AIHOT 原版三态**（实扒 aihot.news/free-tokens 生产代码定谳，撤销 1.30.1 的「统一青背」改判）：**从未领取 = 灰暗正面**（AIHOT `.ft-cd-ghost` 原值：正面沉进背景 opacity 0.62、无阴影，与「已领取揭示」的亮正面明确区分）、**历史领过今天没领 = 青色卡背等待态**、**今天领了 = 翻面亮正面揭示，次日翻回青背**。
- **回退：1.30.1 引入的 Qoder 缓存拆分**。实测裁定（262 个本机会话文件全扫）本机 Qoder 数据为纯 credits 计费形态、不存在该双计场景，相关代码恢复原样；待真实带 token 的记录出现再按上游参照移植。

## [1.30.1] - 2026-11-14

- **修复：福利卡册弹窗垂直居中**。点击卡册小卡弹出的详情弹窗此前固定贴在页面顶部，现改为屏幕居中（内容超过一屏时自动贴顶保持可滚动）。
- **变更：卡册未领取的卡统一显示青色卡背**（本条为 1.30.1 发布时的行为记录；其口径在 1.30.2 按站主澄清恢复 AIHOT 三态，未领取的卡回到灰暗正面）。
- **修复：固定主题不再被系统外观切换劫持**（吸收上游 TT #1113）。用户手动固定浅色/深色后，系统昼夜切换不再临时改掉面板主题（Windows 与 macOS 原生壳两侧都已处理）。
- 上游甄别：TT v1.5.16–19 / TM v0.89–0.92 八个版本逐条对照（逐条核对记录见内部台账）。
- 发布物：`TokenTracker-plus-Setup-v1.30.1.exe` / `TokenTracker-plus-1.30.1-win-x64.zip`（macOS 包随 mac 会话补充）。

## [1.30.0] - 2026-11-13

- **新增：福利卡册吸收 AIHOT 全目录（54 → 75 张）**。新增 21 张卡，逐卡挂「AIHOT 核对」角标与来源链接、补齐品牌图标；卡册加装订页与卡堆底牌视觉、翻牌/翻页动效、鼠标跟随倾斜（刻意不照搬晃眼的卡外光环）；小卡领取改弹窗（领完自动关、原地翻牌），「待领取」筛选在点击后暂留片刻防误触。
- **领取金额口径重写**：月领 / 累计金额改按自家审计价表计算（75 张全部参与；AIHOT 的定价只作参考不盲抄）；领取日按实际补记（月领限当月，取消后再次标记保留原日期）；「今天还能领」改为 AIHOT 全目录求和 + 自家价兜底。
- **绝版判定修正**：autoclaw / tokenrhythm 把「限时活动截止」误挂成整卡绝版的情况已移除——主体福利仍在的卡不再进绝版柜；绝版按卡去重，不再按领取周期重复计数。
- **修复**：设备分布卡片不再因一次瞬时失败整块消失；设备卡只列设备（账号级来源改为脚注说明）；卡册翻页不再白闪；微信小程序云开发图标换成真 PNG（原文件实为 87KB 的 HTML 错误页）。
- **定价修复**：spark-x2.6 升为全局价卡——ZCode 来源约 9,938.7 万 token 此前一直记为 ¥0（官网 6 折价只挂在 loomy 来源名下），修复后按实际用量计价。
- **性能与内存**：首屏拆包——语言包按语言懒加载、InsForge SDK 移出首屏、React 独立 chunk，首屏 gzip 约 560KB → 350KB；隐藏 / 最小化的面板、额度小窗与宠物窗立即降低 WebView2 内存档（缓存即时释放；渲染器睡眠仍保留 10 分钟延迟，避免回来切页卡顿）。
- 发布物：`TokenTracker-plus-Setup-v1.30.0.exe` / `TokenTracker-plus-1.30.0-win-x64.zip`（macOS 包随 mac 会话补充；本条同时吸收 v1.29.2 安装包之后所有热更批次的内容）。

## [1.29.2] - 2026-11-13

- **启动与切页更顺畅**：启动时只加载当前命令需要的模块；页面加载期间保留导航和骨架，鼠标悬停、键盘聚焦或触摸导航时提前加载目标页面代码。
- **本机启动诊断**：Windows 日志记录服务启动、WebView 初始化、导航外壳显示和仪表盘主要数据就绪时间，便于区分慢在启动还是数据计算；只写本机诊断日志。
- **减少后台扫描卡顿**：DeepSeek Harness 会话解压改为异步执行，大段会话解析分批让出主线程；会话日期筛选复用格式器，减少速度榜和会话列表的重复计算。并发读取和扫描期间追加记录保持准确计数。
- **测试可靠性**：修复 Windows 测试误扫真实应用数据、继承终端代理和异步页面状态等待问题，并验证连续切页的迟到响应不会覆盖当前页面。

## [1.29.1] - 2026-11-13

- **修复（macOS）：重新打开面板不再被要求重新登录**。面板的登录状态恢复只在窗口刚打开那一下尝试一次；如果本地服务还没起完、或自建实例一时连不上，那一次失败就被当成「没登录」一直挂着，于是每次打开都要重敲邮箱密码——其实登录凭据一直是好的。现在恢复失败会短暂重试，窗口重新聚焦、页面重新可见、以及启动几秒后都会再确认一遍；自动重试用 15s→30s→60s→120s 退避、最多 6 次，实例长时间不可达也不会把请求打爆。手动点过「退出登录」后不会自动登回去。
- **改进：登录框记住上次登录用的邮箱**（按实例分别记，换实例不会串账号；找回密码流程不参与回填）。正常情况下根本看不到登录框——只有真要重新登录时才少敲一个字段。
- **修复：左上角身份区的点击目标分开了**。此前头像、名字和称号是同一块按钮，点称号也落在设置页；现在**点头像或名字进「设置 · 账户」**，**点佩戴的称号进成就页**（键盘 Tab 同样可走）。单机模式的身份区一并处理。
- **修复：头像外的称号光环回来了**。佩戴高稀有度称号时头像外圈那圈按共鸣档位着色的环（青铜 / 白银 / 黄金 / 钻石分别琥珀、银、金、青色）此前只在单机模式生效，接入登录后端后整块失效；现在两种模式一致。**闪动只作用于光环本身**，头像图片不再跟着忽明忽暗（顶级共鸣的外圈呼吸保留），并跟随系统「减少动态效果」设置。
- **说明**：登录会话的刷新令牌本身带轮换语义，所以「请求发出去了但没收到回应」这种情况不重放，交给上面那几次补检重新开始，避免白烧一个令牌。
- 发布物：`TokenTracker-plus-1.29.1.dmg` / `TokenTracker-plus-macos-universal-1.29.1.zip`（macOS）、`TokenTracker-plus-Setup-v1.29.1.exe` / `TokenTracker-plus-1.29.1-win-x64.zip`（Windows；Windows 侧上一次安装包是 1.26.0，1.26.1–1.29.1 的内容一并吸收）。

## [1.29.0] - 2026-11-13

- **新增：Hark 额度来源（第 34 个限额来源）**。接入 hark.com 的账户额度（每日 Token 上限 + 月度池 + 按功能拆分的额度行 + 开启自动充值时的本期充值金额）。macOS 上登录了 Hark.app 会自动读取它的本地会话（无需任何配置）；其他平台在限额卡里粘贴一次会话令牌即可（令牌只存本机 0600 文件，不显示回填）。卡片里同时提供「清除已保存的令牌」，清除后回到自动识别。**如实说明**：免费套餐的返回结构是对着真实账号验证过的，付费套餐的字段（按功能额度 / 无限量 / 充值行）来自上游对客户端安装包的重建，遇到不认识的返回会显示「返回结构已变化」而不是编造数字。
- **修复：Antigravity Insiders 版的会话不再漏记**。Insiders 预览版把会话写在另一个目录（`~/.gemini/antigravity-insiders`），此前完全不扫；现在会话、`status` 检测与分析库都把它当正式版的兄弟目录处理。
- **修复：Claude Fable 5.2 的费用不再记成 $0**。Anthropic 新增的 Fable 5.2（$8/$40 每百万 Token）与 fast 模式（$16/$80）是独立 SKU；此前会漏价，现在按官方价目计费。带日期后缀的 Fable 5 旧快照不会被误按 5.2 计价，`claude-fable-latest` 这类浮动别名在官方明确指向某个版本前保持「未知价格」而不是瞎猜。
- **新增：设置里的货币从 6 种扩到 13 种**。补上澳元、巴西雷亚尔、加元、瑞士法郎、印度卢比、韩元、新加坡元（沿用已有的实时汇率抓取与离线兜底，纯显示层）。
- 发布物：`TokenTracker-plus-1.29.0.dmg` / `TokenTracker-plus-macos-universal-1.29.0.zip`（Windows 安装包随下一个 Windows 批次吸收本条）。

## [1.28.0] - 2026-11-13

- **新增：成就改为账号级并集（跨设备一致）**。此前成就每台设备只看自己的本机数据（会话、项目、京东/小浣熊这类数据源只在本机存在），同一个账号在两台机器上解锁的成就不一样。现在每台设备照常本地计算，解锁后自动上报实例并合并：**任一设备解锁过的成就，所有设备都显示**——等级取各设备的最高档，解锁时间取最早一次。上传与合并只在「免费同步」开启时进行，走的是成就元数据（徽章 id + 解锁时间），实例不可达时成就页照常显示本机数据。另一个设备挣到的成就抬墙时**不弹解锁弹窗**（弹窗只属于真正挣到它的那台机器），否则新设备登录会被另一台的历史刷屏。需要实例升级到含 `tokentracker-badge-sync` 的版本（自托管重跑安装步骤），两端都装上新版后成就墙才完全一致。
- **修复：福利卡价值档位统一口径——年付券一律摊月再对档**。阿里百炼的「高校认证 ¥300 抵扣金/年」此前被「单次 ≥ ¥100」直接拉进粉色档，可紫色档自己的锚点就写着「1 亿 Token 一次性」而它总共才约 1 亿 Tokens——同一张表两个锚点打架。现在补死规则：**年付/全年有效的券摊到月再对档，「单次」锚点只适用于 90 天内能用完的真一次性额度**；据此阿里百炼 rose → purple（1 亿 Tokens/90 天 ≈ ¥60，对标国家超算先例；学生券摊 ≈ ¥25/月）、美团妙手 blue → success（¥10–20/年 摊 ≈ ¥1–2/月）。全 54 张按新口径机械扫查一遍，除 3 张站主明示裁决的档位例外（华为码道、AutoClaw 双版，例外已登记成表）外无同病。
- 发布物：`TokenTracker-plus-1.28.0.dmg` / `TokenTracker-plus-macos-universal-1.28.0.zip`（Windows 安装包随下一个 Windows 批次吸收本条）。

## [1.27.0] - 2026-11-12

- **新增（macOS）：桌面宠物大小自由滑杆**。宠物大小从「小 / 中 / 大」三档改为 0.70×–2.20× 的连续滑杆（小/中/大保留为滑杆上的快捷锚点），宠物设置页拖动即生效，重启保持；旧的三档设置自动迁移，Windows 壳界面不受影响（继续三档按钮）。
- **新增（macOS）：灵动岛「空闲时隐藏」**。菜单新增开关（默认关）：开启后 10 分钟没有新的用量数据（且不在同步中）胶囊会自动淡出，下一个数据 tick 立即回来；刚开岛必显示至少 10 分钟，不会一开就藏。
- **新增（macOS）：灵动岛「跟随鼠标所在显示器」**。菜单新增开关（默认关，单显示器用户无感）：多显示器场景下胶囊自动移到你正在用的那块屏；全屏应用覆盖时停摆，退出恢复。
- **新增（macOS）：灵动岛展开态新增「今日明细」**。展开胶囊现在直接显示今天跑了多少次会话、以及按 token 份额排名的前三个模型（条形占比），数据独立于面板上所选的时间周期——不用打开仪表盘就知道今天烧在哪。今天没有用量时整块自动隐藏。
- **修复：排行榜「预估花费」两台设备显示同一个数**。按设备拆行时每行都套用了账号级金额，于是两台机器都显示账号总额；现在每台设备按自己的用量计价，两者相加正好等于账号总花费。**自建实例（j2900）需重跑一次自托管安装步骤，这一改才在服务端生效。**
- **修复：排行榜「用户」列在窄窗口被挤成 `U…`**。头像、称号与来源徽章把用户名挤到只剩一个字母；现在用户名保留最小宽度、窄窗口收起重复的来源徽章，1200 / 1440 / 1680 三档实测完整显示。
- **修复（自托管）：首次安装的排行榜快照刷新失败**。按设备拆行缺少建表迁移（先报缺少 `device_id` 列，补上后又撞旧的唯一键）；新增安装步骤 17（`device_id` 列 + 按周期/窗口/用户/设备的唯一索引）。
- **修复（macOS）：自建云实例下的排行榜 / 头像 / 账号设置不再「Load failed」**。此前原生壳直连自建实例，实例证书由私有 CA 签发、WebView 不信任，排行榜、头像同步、账号设置全部失败；现在云函数统一由本机服务端代转发（它持有 CA 信任），**不需要再给系统装证书**。未登录时排行榜显示「登录后即可上榜」+ 登录按钮，不再把「HTTP 401」当错误抛给用户；刚启动时也不会先闪一下登录引导再变成榜单。
- **修复：仪表盘「设备用量」卡片不显示、也找不到改名入口**。本机面板把账号聚合请求优先发给本机服务端，但「按设备明细」端点在本机没有对应实现，那一跳必然 404，于是分设备用量卡片整块消失——排行榜已经按设备拆行，面板上却看不到分设备占比、也没法给机器改名。现在只有确实有本机实现的聚合接口走本机，设备明细走云实例（仍由本机服务端代转发，不用给系统装证书）。顺带把每行的改名铅笔从「悬停才出现」改为常显。
- **修复：排行榜上同账号的多台设备只拆了「总计」**。名字仍被替换成同一个账号名（长名字还会被挤成一个字母）、点开资料弹窗数据一模一样、右半边「各种软件」列全是 `-`。现在设备行固定显示「账号 · 设备名」，资料弹窗按该设备统计（活跃天数 / 最爱模型 / 热力图都是这台机器的），账号级成就只在排名最高的那行显示一次。**同时补上了本 fork 自己软件的列**：ZCode、DeepSeek Harness、TRAE CN、WorkBuddy（国内/国际）、Antigravity、Qoder（国内/国际）、CodeArts、Agent2API——此前只有上游的 Codex / Claude / Gemini / Cursor / OpenCode 等列，私有实例上七成用量都落进「其他」，看起来像没数据；新增安装步骤 18 补齐这些列。
- 发布物：`TokenTracker-plus-1.27.0.dmg` / `TokenTracker-plus-macos-universal-1.27.0.zip`（本批均为 macOS 端功能，Windows 安装包继续用现有版本资产）。

## [1.26.1] - 2026-11-12

- **修复：没有变化的同步仍会多写一代游标**。每次同步收尾后，兜底检查点会在「尾提交决策」之后无条件再写一份 v2 游标代次（新 manifest + core、时间戳变化），即使这次同步本来就判定为无变化（no-op）。诊断字段 `cursor_commits` 只统计尾提交，于是出现「提交 0 次、游标文件却变了」的自相矛盾。受影响场景：Codex 无变化同步、Command Code 删除后的保留、fork 副本游标不被重写、EACCES/EPERM 恢复后不重写核心状态。现在兜底检查点只在「尾提交之前就中断」的路径（崩溃/超时/信号/提前失败）执行——即它原本的用途，每次同步因此少一次冗余写盘，省一点 IO。
- **修复：测试隔离**。测试辅助 `with-home` 会清除环境里外部的 `TOKENTRACKER_HOME`（它的优先级高于 `HOME`，会把测试的读写指到本机真实安装目录）；后台同步与 trae-cn 测试会清除 `DSH_HOME` / `TOKENTRACKER_DSH_HOME`（否则会把本机真实的 agent 会话扫进测试）。这就是 CI 上 5 条长期红（以及本机 4 条环境红）的根因。
- 发布物：`TokenTracker-plus-1.26.1.dmg` / `TokenTracker-plus-macos-universal-1.26.1.zip`（Windows 安装包内容未受此次修复影响，继续用 1.25.1 版本资产）。

## [1.26.0] - 2026-11-12

- **变更：macOS 客户端改为 TT-Plus 自有版本（不再只是「vendor 上游 + 换品牌」）**。保留原生 SwiftUI 菜单栏形态（通用二进制，Apple silicon / Intel 皆可），内容换成站主自己的版本：界面补齐第 6 种语言**德语**（简中 / 繁中 / 英 / 日 / 韩 / 德）；**本地优先**——移除云端账号 / 登录 / OAuth 界面；「检查更新」只读本仓库 Releases，资产名固定为 `TokenTracker-plus-<版本>.dmg`；WidgetKit 桌面小组件不随包发布（vendored appex 缺 NSExtension 与 App Group，永远不会注册，等有签名构建再做）。
- **新增（macOS）：页面菜单覆盖 13 个 fork 页面并支持 `tokentracker://open?path=` 深链**。此前原生壳只能打开仪表盘与设置两个入口，其余页面只能自己在浏览器访问；现在菜单栏菜单可直达会话、限额、排行榜、成就、Skills、福利指南、服务状态等页面，深链切换不整页重载（保留单页应用状态与侧边栏滚动位置）。
- **新增（macOS）：宠物设置页在原生应用内可用，内置形象扩到 7 个**。宠物页此前在 WKWebView 里被判定为「仅 Windows」而整体置灰，现在原生宠物桥可用，显示 / 大小 / 形象等设置直接生效；内置形象在 Clawd / Bot / Sprout / Byte / Ember 之外新增 TT-Plus 自有的**庚戌（Gengxu）**与**猫也（YeaCat）**——1536×1872（8×9 格）精灵图从 dashboard 资源转换并打进 App，桌面悬浮窗与菜单栏「我的宠物」图标同时支持，分配色与用量气泡行为与既有 5 个一致。
- **修复（macOS）：限额偏好不再被原生快照截断**。原生设置快照此前只认识 20 个 provider，回写网页端时会把 33 个 provider 的手动排序截断、缺失项跑到队尾；现在未知 provider id 原样透传，排序与可见性在两端口径一致。
- **新增（macOS）：限额页补齐 13 个 provider 与团队/资源池窗口**。原生限额视图此前是 20 个 provider 的白名单：Qoder 团队积分（quaternary_window）与三个资源池（pools[]）、WorkBuddy 奖励窗口（reward_window）都不显示，其余 13 个 provider（Mistral / MiniMax / 商汤 / TRAE / AgentRouter / OpenDesign / APIGOTO / Raccoon / CodeArts / Cline Pass / OpenAI Credits / MiniMax Code 等）完全缺席。现在原生 provider 集与网页端 33 个对齐，团队积分、套餐内/资源包/SOTA 资源池、WorkBuddy 计划+奖励分行渲染，已用/剩余口径与隐藏 provider 规则同步；小浣熊卡的「每日积分」发放-消耗行（桌面会话 bills 车道，本 fork 独有的真实百分比行）同步落位；新增 parity 测试防止以后再漂。
- **新增（macOS）：桌面额度浮窗（桌面限额）**。与 Windows 版同一套 `quota.html?app=1` 契约：320×144 紧凑 / 360×340 展开、顶边锚定缩放、拖拽（60Hz 跟随并记忆位置）、关闭即停用、六类页面消息、60 秒上下文刷新；可从菜单栏「额度窗」、灵动岛右键/齿轮、宠物设置页「桌面限额」开关三处打开，状态双向同步，重启按持久化开关恢复。
- **修复（macOS）：本地数据导出按钮真正可用**。仪表盘的导出走 blob: + `<a download>`，WKWebView 没有下载代理时会被当成普通导航（快照会把 JSON 直接渲染在页面里，完整备份则失败并重载），`~/Downloads` 永远拿不到文件。现在原生窗口接管 WKDownload：快照 / gzip 完整备份直接落到「下载」目录（重名自动去重、失败弹窗），>5MB 分页导出与「导出更早一批」继续可用。
- **新增：福利指南价值档位与集卡册升级**。六色档位重定义（灰色只代表「零免费额度」），9 张卡片按站主复核重新定档，新增同形同色硬约束与冲突消解规则；集卡册每张卡加六色价值条（未领取也显示）、浅色虚线幽灵卡面、领取时一次性翻牌揭示、分类旁的档位筛选行；「邀请」恢复为主 CTA；新增 7 个 copy（zh / zh-TW）并同步英文覆盖。
- **新增：`/cloud` 变成自托管中心**。1.10.5 撤掉上游付费云页面时留下了侧栏「云服务」入口与 `/cloud` 路由，点进去会掉回用量总览；现在按本仓语义恢复：实例连接卡（运行时描述符 + `/api/auth/public-config` 健康探测 + 已登录账号）、自托管教程卡、局域网多设备卡，未配置实例时显示本地模式卡。
- **修复：自托管后端 PostgREST upsert 与榜单快照写入**。`POST /database` 现在支持 SDK 的 `on_conflict`（`INSERT … ON CONFLICT DO UPDATE`，单对象与数组都支持）——此前公开可见性保存 github_url 直接 500；榜单快照写入列数 15 而占位符只有 13，每 10 分钟刷新在 prepare 阶段就失败、快照表长期为空（补 $14）；`on_conflict` 标识符引用前先 trim，避免冲突列漏进 DO UPDATE 变成自赋值。
- **修复：福利指南首访卡顿**。本机 API 的 agent2api 速度榜 session tier 每次签名变化都同步聚合 35MB 侧车（单次 4–5s 阻塞事件循环），懒加载 chunk 只能排队、福利页首访 5s+；改为按「侧车路径|时区|范围」的 60 秒 TTL 复用。福利页另加 Suspense 骨架、侧栏 hover/focus 预取、53 张详情卡 content-visibility（Layout 506ms → ~150ms）。
- **新增（macOS）：菜单栏图标可以直接选站主的两只原创宠物**。状态栏「图标样式」从 Clawd / 小猫 / Bot / 我的宠物 / 静态扩到 7 项，新增**庚戌**与**猫也**；选中后菜单栏直接显示该宠物的固定剪影（与桌面宠物当前选择互不影响），选择会持久化并在重启后保持。
- **新增（macOS）：WidgetKit 桌面小组件随包发布（4 个）**。此前判定「小组件不可用」是错误结论：上游能发不是因为有特殊签名，而是它的工程里保留了「我是一个小组件」的声明；我们拷贝工程时丢了这段声明与沙箱，打包脚本又把 appex 删了。现已补回 `NSExtension`（`com.apple.widgetkit-extension`）+ 沙箱 entitlement、把 appex 嵌进 App 并做 ad-hoc 签名（不申请 App Group——那需要付费开发者账号，上游也没有用），汇总 / 热力图 / 顶级模型 / 限额四个小组件可在「桌面与程序坞 → 编辑小组件」添加；本机 `pluginkit` 已确认注册成功。未签名分发首次打开仍会被 Gatekeeper 拦一次（右键 → 打开），被拦截前小组件不会出现在列表里。
- **变更（macOS）**：宠物页「托盘图标风格」里的「应用图标」在 macOS 上更名为「宠物图标」（Windows 版保持「应用图标」不变）。
- **修复（macOS）：小组件现在跟随你的数字单位与货币设置**。此前小组件的 token 固定按 M/B、金额固定按美元显示（你设的万/亿 + 人民币不生效）——小组件读不到 App 的设置，而快照里也没带格式信息。现在快照升到 schema 3，带上「万/亿 或 K/M/B」、货币符号与汇率（由 App 从设置写入并随快照下发），4 个小组件的数字全部按你的设置渲染：例如 2.3 亿 token、¥19.26；旧快照仍可正常显示（缺格式时回退英文单位 / 美元）。
- **新增：福利卡册活动倒计时、稀有度与绝版章**。写明截止日的额度卡在明细卡显示「还剩 N 天」（3 天内转红色告警，过期显示已结束；没写截止日的不显示、不编造）；卡册按累计领取次数分稀有度（7 次以上青色、15 次金卡、30 次闪卡材质），活动结束的已收卡盖「已绝版」章，统计头显示绝版张数。
- **新增：设置页头像支持直接上传图片**。选择本地图片即自动压缩（缩到 256px、压到 64KB 内）保存为头像，不再需要先找图床贴链接；链接方式保留并存。修复单独保存头像时静默不生效的问题（界面提示成功但没写进去）。随机附赠：自托管实例的用户可直接使用，公开排行榜头像即时生效。
- **新增：重复领取的翻面反馈与自动定位**。已收卡再次领取时卡背重播同款翻面动画（此前只有 ×N 数字 +1，看不到任何反馈）；在明细卡标记领取后，页面自动平滑滚回卡册里那张小卡正中，让翻面被真正看见；卡片比例修正为扑克形（宽屏下曾被 9 列网格拉成横方块），DeepSeek / ZCode 等单色 logo 在浅色卡面上不再白对白（深浅两主题的三种图标适配统一强制回浅色语境）。
- 发布物：`TokenTracker-plus-1.26.0.dmg`（拖进「应用程序」即装）与 `TokenTracker-plus-macos-universal-1.26.0.zip` 绿色包，附 SHA-256。应用为未签名分发（与 Windows 版同策略），首次打开若被 Gatekeeper 拦截：右键 → 打开，或执行 `xattr -cr /Applications/TokenTracker-plus.app` 后再打开。Windows 安装包 `TokenTracker-plus-Setup-v1.26.0.exe`（88,968,772 B）与 `TokenTracker-plus-1.26.0-win-x64.zip`（119,852,287 B）由 Windows 轨道附加到同一 Release。

## [1.25.1] - 2026-11-11

- **修复：配置了自托管实例后面板仍然锁死在「本机历史」**。运行时描述符把「纯本地」两个旗子写死（转 local-first 时的历史决定，当时不存在可配置的实例），导致已配置实例的用户永远看不到账号登录入口、私有排行榜与跨设备聚合。两个旗子现按解析到的实例地址派生：未配置时保持纯本地行为不变，已配置时面板整体切到实例——私有排行榜、账号页登录、跨设备聚合全部就位。已实测：排行榜页显示实例快照榜（rank 行来自自托管后端）。

## [1.25.0] - 2026-11-10

- **新增：限额页 OpenCode Go 卡片支持直接粘贴凭据**。此前接入 Go 用量只能设 `OPENCODE_GO_API_KEY` 环境变量并重启应用（旧提示给的三行 `launchctl` 命令在 Windows 上无法使用）；现在卡片内即可粘贴 API Key 或浏览器 `auth` Cookie（二选一，保存到本机 `~/.tokentracker/opencode-go-credentials.json`，仅本机后端会把它发给 opencode.ai 的用量接口，前端读不回、不回显），保存后自动刷新出 5h / 每周 / 每月三条窗口；卡片另提供「清除已保存的凭据」。命令行方式保留为可选路径，并按平台给出正确命令（Windows `setx` / macOS `launchctl` / Linux `export`）。
- **修复：凭据粘贴框保存必然失败（Unauthorized）**。限额页五个存量粘贴框（Qoder CN / Qoder 国际 / OpenDesign / Mistral / OpenAI credits）与新加的 OpenCode Go 框此前请求本地 API 时都没带本机鉴权头，被 loopback 鉴权直接 401——请求从未到达对应服务商。现统一先取 `/api/local-auth` 再带 `x-tokentracker-local-auth` 头；保存失败时卡片显示后端返回的具体原因，而不是笼统的「保存失败」。
- **修复：「导出快照」在超大队列上必然失败（操作失败）**。长期使用的 `queue.jsonl` 超过 512MB 后，导出的一次性读文件超出 Node 单字符串上限（本机实测 540MB / 172 万行）直接抛错。导出改为流式逐行扫描；超过单文件 5MB 上限自动分批，导完一批界面提示「还有更早一批」可继续导出，直到全部搬完；导入仍只追加缺失的小时桶、绝不覆盖已有数据。
- **修复：面板最小化后还原，第一次切页卡 1~3 秒**。隐藏/最小化的渲染器此前立刻挂起省内存，恢复的代价是每次从任务栏还原后的第一次页面切换明显卡顿。现在最小化后延迟 10 分钟才挂起（省内存效果不变），短时间来回不再有恢复等待。
- **新增：用量队列压实维护工具**（`node scripts/compact-usage-queue.cjs`）。append-only 队列长期使用后 99.5% 行是重复折叠行；工具按读取端完全相同的折叠语义重写为每折叠键一行（540MB → 2.86MB 实测），带 sync.lock、换前逐字节验证、自动备份与换后复核。
- **新增：自托管后端多账号开关**（`TOKENTRACKER_LOCAL_BACKEND_MULTI_USER=1`）。家用私有实例可为每台设备建独立账号，私有排行榜快照覆盖全部账号并按真实用量排名（第一名用户拿 podium 徽章）；单账号实例行为不变。
- **修复：Qoder 福利卡与团队额度口径**。Qoder 国际版恢复真实权益集（每日 10:00 领 100 积分、30 天有效，站主以 App 内弹窗核实）；Qoder CN 邀请计划回归（50/100/1000 + 好友 500，站主链接）；团队套餐积分拆出独立窗口行，不再与个人额度混计。
- **新增：macOS 客户端首发（通用二进制，Apple silicon / Intel 皆可）**。此前本项目的桌面端仅覆盖 Windows；现在提供原生 macOS 菜单栏应用，功能对齐 Windows 壳：
  - 菜单栏 ⚡ 图标：**左键直接打开面板**（与 Windows 托盘一致），右键菜单可打开面板 / 宠物悬浮窗 / 额度窗 / 立即同步 / 开机启动 / 检查更新 / 退出；
  - 桌面宠物悬浮窗（服务就绪后自动出现，可拖拽，右键弹菜单）；
  - 内嵌服务器：应用自带 pinned Node 运行时与全部仪表盘产物，无需安装 Node，退出时自动清理子进程；
  - 服务器健康巡检与崩溃退避自动重启；
  - 启动时检查 GitHub Releases 新版本并引导下载。
  - 发布物：`TokenTracker-plus-1.25.0.dmg`（拖进「应用程序」即装）与 zip 绿色包，附 SHA-256。应用为未签名分发（与 Windows 版同策略），首次打开若被 Gatekeeper 拦截：右键 → 打开，或执行 `xattr -cr /Applications/TokenTracker-plus.app` 后再开。
- 限说明：`dashboard:build` 的 PET 开关（宠物页产物）在 macOS 打包链中同样强制开启。宠物/额度窗按 Windows 壳契约加载 `/pet.html?app=1` 与 `/?app=1`（紧凑模式），面板窗走常规 dashboard 路由。
- **修复：TRAE 国际版（trae）断供期费用估算不再借用 CN 版的缓存命中率**。两版跑的模型组合不同，此前国际版行会被 CN 版的历史实测命中率（≈96%）折算、费用被系统性低估；现在两个版本各自维护证据池，没有自身实测历史的版本按未缓存牌价如实计费（不借用、不编造）。估算证据同时改读现役游标代次——此前直读的是 cursor-store-v2 启用后已冻结的旧副本，命中率证据停留在 11-07。
- **修复：会话速率不再被失败重试拖慢（DSH）**。失败/中断的请求步（v4 `assistant/attempt`；旧版 v1 转写为 `assistant/chunk` 收尾且原因 error/aborted）的重试耗时和退避等待此前会混进速度样本，拉低历史会话的显示速率。现在失败步只记账 token、不再计入速度样本；缓存会话随版本升级自动重建修正。
- **修复：用量页「模型分解」聚合缓存永不失效的问题**。聚合结果曾以旧版游标文件的修改时间作缓存键——cursor-store-v2 启用后该文件被冻结，时间戳不再变化，页面聚合可能一直停留在旧数据。现改用现役游标代次清单的时间戳作键（每次落账都会更新），并让 TRAE 的全周期自测命中率证据改读现役代次（原先直读的冻结副本停留在旧日期）。
- **改进：后台同步不再唤醒停机的 WSL 发行版**。探测 WSL 内工具身份会在发行版内执行命令，把已停机的发行版整个拉起来（白吃内存却找不到新会话）。现在只探测当前**运行中**的发行版：停机的发行版本来就没在写会话，等它运行起来后下一次同步自动补齐；运行状态无法枚举时回退旧行为，不让数据流静默中断。

## [1.24.3] - 2026-11-10

- **修复：限额页勾选「显示到宠物悬浮窗」在存储满时不再整页崩溃（1.24.1 崩溃修复的后续，根因不同）**。1.24.1 修掉的是渲染环（React 错误 185）；本次根因是长期使用后 localStorage 被响应缓存撑满——此时勾选连几百字节的快照写入都会抛「配额超限」并压垮整页渲染。三层治理：①勾选快照写入失败静默降级，权威存储（本地 API 的 pet-prefs.json）照常保存勾选；②「模型分解」「活动热图」两类响应缓存接入与用量/趋势缓存相同的 LRU 上限（此前每切换一次时间范围/时区/设备就永久多攒一条，正是撑满存储的元凶）；③新增历史遗留缓存自动收编，已撑满的存储随正常浏览自动释放空间，无需手动清理。

## [1.24.2] - 2026-11-09

- **定价修复：Antigravity 后端变体 `gemini-4-argon-b` / `gemini-4-argon-trial`（含点分拼写 `gemini-4.argon-*`）现按 Gemini 4 Argon 已刊牌价计费**（$2/M 输入、$0.1/M 缓存读、$10/M 输出），此前仅裸名有价、带后缀的变体会落空显示零费用（移植自上游 #1072/#1075；该价为 Google 限时挂牌价，至 2026-11-30）。

## [1.24.1] - 2026-11-09

- **性能优化：冷启动与用量页“日/周/月/总计”全周期秒级加载**：
  - **后端冷启动除障**：排查并根治进程启动耗时 9 秒的元凶——`src/lib/raccoon-office-usage.js` 遍历 607 MB 历史日志引入磁盘快照持久化，冷启动反序列化从 10,409 ms 降至 1.4 ms（33,579 倍提升），接口冷启动总响应耗时从 9.1 s 降至 1.3 s；结合大文件采样哈希（头+尾 64 KB 替代全量 SHA-256，515 MB 队列哈希从 8000 ms 降至 2 ms）与 `queue.jsonl` 快照机制（冷解析 26 s 降至 67 ms）；
  - **前端跨周期 SWR 智能切片**：`use-usage-data.ts` 新增子区间 SWR 策略，浏览过月度数据后切换至日/周直接从父区间切片秒级首屏渲染，0 延迟无白屏，并于后台静默保鲜；
  - **模型占比闪烁修复**：`use-usage-model-breakdown.ts` 修复读缓存命中时依然强制显示 loading 的状态缺陷，实现无感平滑切换；
  - **全周期后台静默预热**：`DashboardPage.jsx` 在就绪 1.2 秒后静默预热日、周、月、总计所有核心周期的 summary、daily 与模型分布，各 Tab 切换即点即开；
  - **产物全量镜像同步**：通过 `mirror:installed` 将构建产物全量同步至 `app\EmbeddedServer` 和安装目录，通过 5 项端点 200 冒烟。


- **修复：需要手动填 Cookie 的输入框默认收起**。Qoder CN / Qoder 国际 / OpenDesign / Mistral / OpenAI credits 五张卡片的凭据粘贴框此前永远展开，输入行加多行说明把页面上的额度进度条挤得七零八落。现在收起为一行「Cookie 登录 · 点击展开」，点击才展开；卡片未连接时默认展开——那种状态下粘贴凭据本来就是主要设置动作，不该多藏一层。
- **修复：限额页点「把 X 显示到宠物悬浮窗」勾选框不再整页崩溃**。此前勾选或取消勾选会触发「最大更新深度超限」（React 错误 185）——页面标签列宽测量 effect 无依赖数组、每次渲染都提交 setState，与刷新链路互触成环；现在测量改为输入驱动（标签文本×字体未变时一次 setState 都不发），空帧不清零列宽，字体加载完成自动补测一次。已用真实点击连验 3 次零崩溃。
- **修复：刷新失败不再吃掉「宠物悬浮窗」勾选**。勾选清洗此前凭「这一轮数据里没有这行」就剪掉勾选并写回共享配置——一次部分刷新失败（个别 provider 窗口暂时缺失）就会静默吃掉用户勾的行，造成悬浮卡显示 6 行、页面只勾 2 个的分裂。现在清洗凭肯定证据执行：provider 健康且渲染出行清单但不含该勾选才剪；数据暂时缺失的 provider 其勾选原样保留。

## [1.24.0] - 2026-11-09

- **修复：Trae CN / CodeArts / AgentRouter 的钱包进度条现在跟随「已用 / 剩余」显示设置**。这几根条此前永远画「剩余百分比」且固定绿色——你在设置里选「已用」时，额度已经用光的账号反而显示 0% / 19% 的绿条。现在「已用」模式画已用百分比并按用量变色（用完=红、快用完=橙黄），「剩余」模式颜色镜像（剩得少=黄/红）。已逐条审计限额页全部进度条统一跟随该设置；Codex 重置银行的灰色进度条是到账排期信息、不是额度用量，维持中性灰不变。
- **小浣熊新增「每日积分」用量进度条**：只要你在小浣熊桌面应用里登录过（零配置，读本机登录态），现在能看到每日额度的用量——以今日发放积分（每日签到授予）为总额度、今日消耗为已用，「已用」视图下用完变红、快用完变橙黄，「剩余」视图镜像。钱包余额文字行仍读本地网关快照；「每日积分到期清零」（一周前过期的批次）不算消耗；当天消耗超过今日发放（动用了累计余额）时进度条封顶全红，悬浮提示始终显示真实数字。桌面登录态过期会如实提示重登（本车道不做静默刷新）。
- **MiniMax Code 为什么没有进度条**：免费计划上游只返回「剩余积分」，没有总额度，画不出诚实的百分比——所以只有积分余额文字行；升级 token 套餐后 5 小时 / 每周进度条会自动出现（该能力已内置）。

（本版含新功能（小浣熊每日用量车道）：MINOR 1.23.0 → 1.24.0，热更批次；内容随下一个安装包进入安装器。）

## [1.23.0] - 2026-11-09

- **限额追踪新增 3 个来源（30 → 33）**：①Mistral 订阅额度——在限额页粘贴 Mistral Admin 后台的整行 Cookie 后，显示「包含的 API 额度」「包含的 Vibe Code 额度」两条月度进度条和钱包余额，重置日期跟随 Mistral 官方标注；②OpenAI Platform API 余额——粘贴账单页 credit_grants 请求的 Authorization 与 OpenAI-Organization 两个请求头后，显示剩余额度与最早一批赠金的到期日（该端点未公开记载，可能随官方改动失效；进度条只在赠金明细能与总余额对上账时才显示，对不上就只显示余额，不编造总额）；③MiniMax Code 配额——只要你在 MiniMax Code 应用里登录过就自动显示（零配置读它自己的登录态），含积分余额、5 小时/每周套餐进度条与视频生成余量；套餐「无限量」时如实只显积分不画假进度条，登录态过期会提示去应用里重登（本车道不做静默刷新）。
- **用量统计新增 3 个工具源 + 1 个子代理车道**：Mistral Vibe（`~/.vibe` 会话累计统计，按快照差分记账，不怕工具原地改写统计文件）、Jcode（`~/.jcode` 快照+journal 边车，自动区分 Anthropic 与 OpenAI 两种缓存记账形态）、GitHub Copilot CLI 的 session-state 事件流（与既有 OTel 车道同源聚合）；Prime Agent 现在也会扫描 RLM 子代理转录（session-artifacts 树）和独立 usage 记录，`rlm-subagents.jsonl` 索引文件不计入。
- **修复：同步进行中正在写入的记录不再丢失**。WorkBuddy、AutoClaw/Cola/团结 Cowork、CodeBuddy 的扫描器此前遇到「读到一半、最后一行还没写完」的文件时，会把进度推过这半行——之后工具把它写完整，也永远不会被重新读到，这一次调用的用量就永久丢了。现在扫描器只提交完整写完的行，半行留给下一次同步；已完成但还没换行的最后一行会计入且不会重复计。
- **修复：长同步被打断不再卡住整条入库链**。此前一次耗时的全量同步（历史越大越慢）如果没跑完就被打断，已经解析过的进度会整批丢失，下次又从同一处重来——积重难返后，DeepSeek Harness、WorkBuddy 及国际版、团结 Cowork、GitHub Copilot CLI 等排在靠后位置的来源会出现「明明今天用了、用量页却不显示」。现在同步每 30 秒自动保存一次进度，被打断也不丢，下一轮只补增量、很快收敛；此前积压的用量会在修复后的首次完整同步中自动补齐（本机实测一次 5 分 49 秒补齐 8 个来源的当日欠账，与源文件逐条对账一致）。
- **修复：Token 速率页签不再被一次失败的请求卡死**。速率页签此前只在打开仪表盘时取一次数，也不跟着「手动刷新」和自动刷新走——碰上应用重启或服务正忙，那一次请求失败后页签就永远停在「Agent2API 网关数据库不可用（仅本机）」，哪怕网关和会话层数据都正常（同日两次热更重启即可稳定复现）。现在速率与其余聚合卡片走同一条刷新链路，失败时如实显示「速率数据本次加载失败」并附「重试」按钮；「该区间内没有数据」的空态文案也改为同时覆盖两个数据源（网关实测 + 会话估算），不再把整个功能说成只靠 Agent2API。

（本版为功能版本：MINOR 1.22.0 → 1.23.0，热更批次；内容随下一个安装包进入安装器。）

## [1.22.0] - 2026-11-08

- **Token 速率页签覆盖全部工具**：此前速率只统计经 Agent2API 网关的请求，不经网关的工具（DeepSeek Harness、Codex、CodeArts 等）明明有速率（会话页能显示）却不出现在这张表里。现在速率分两档证据：网关请求保持逐请求实测（耗时/首响，不标注）；其余模型按会话墙钟时间估算速率，行内标注「会话」并在表头上方说明——两类数字从此可分辨，估算方向一律保守（宁低报不高报）。完全没有网关的用户也能看到会话层的速率表，不再只有「网关不可用」。
- **速率查询提速**：速率页签的会话扫描按账本文件签名缓存，切周期/重复打开从每次约 2.5 秒的全量扫描降到毫秒级命中；文件有新写入立即失效。

（本版为功能版本：MINOR 1.21.0 → 1.22.0，热更批次；内容随下一个安装包进入安装器。）

## [1.21.0] - 2026-11-08

- **用量页明细卡新增「模型」「工具」两个页签**：「每日细目 / 项目用量 / Token 速率」旁边现在能按模型、按工具查看 token 用量排行，都按 Token 从多到少排序。「模型」页签是你在所有工具里用过的每个模型的合并排行（同名模型跨工具合并），「工具」页签每个 CLI/App 一行（Codex、Trae、ZCode……），带占比、成本与模型数，数字与上方工具卡片一致。
- **货币设置现在贯通全部成本显示**：设置里选了人民币（或其他币种）后，研发性价比与交付成本、会话效率的单次编辑成本、模型/工具页签的成本列此前仍按美元显示——现在全部跟随货币设置按当前汇率折算并显示对应符号。
- **「总计」等时间档切换提速**：本机模式下切换时间范围此前每次都要重新扫描全部本地队列（随着历史增长已达数百 MB）并全量重算每张卡片。现在同一批卡片请求共享一次扫描与聚合，最近看过的档位秒开；自动刷新节奏不变，数据新鲜度与之前相同（手动刷新永远拉新数据）。

（本版为功能版本：MINOR 1.20.0 → 1.21.0。）

## [1.20.0] - 2026-11-07

- **新限额卡：OpenDesign 订阅额度（吸收 Token Monitor PR #1366）**：限额页新增 OpenDesign（open-design.ai）卡片，显示 5 小时会话窗口与每周窗口的用量百分比与重置时间。会话 Cookie 页面脚本读不到，需要你从浏览器开发者工具复制整行 Cookie 粘贴到卡片上的输入框（与 Qoder Cookie 同款交互）；凭据保存在本地 0600 权限文件里，绝不回显。额度是配额单位而非余额，卡片只显示用量百分比，不折算货币。
- **IP 检查页防崩溃**：浏览器存储空间满或被禁用（无痕模式等）时，IP 历史记录写入会抛错导致整个页面卡在「加载中」。现在写入/清除失败静默降级——历史只是不保存，页面照常工作。
- **桌面壳启动保险丝**：桌面应用内部启动本地服务时默认不再打开浏览器（此前靠显式参数约束，现在环境标记也兜底）；命令行直接运行 `serve` 的行为不变，`--no-open` 参数继续有效。

（本版为功能版本：MINOR 1.19.2 → 1.20.0。）

## [1.19.2] - 2026-11-07

- **缓存估算的门禁换成真覆盖率**：此前「模型里只要出现任何一点实测缓存」就整模型按实测处理——Trae 客户端现在只在零星小请求上写缓存字段（本机实测当日实测覆盖约 0.06%），导致整卡被误判为「已实测」：命中率显示 0%、费用按未缓存牌价。现在账本为每个桶记录「带缓存字段的请求的输入量」（`cache_observed_input_tokens`），按请求桶判断：实测覆盖 ≥50% 的桶保留原价，低于 50% 的桶才走估算，只折算未实测的输入量（输出、推理与已测缓存保持原价）；账本版本升级触发一次全量重算补齐历史信号。
- **估算证据链固定为四段**：同一工具、同一模型的历史实测命中率 → 同模型他源中位 → 该卡自身 fielded 模型的中位 → 官方缓存读价率（仅作最后兜底）。前两段避免「自己给自己作证」，后两段让没有自身历史或没有缓存定价的模型（如免费/未定价的 browser_use_subagent、search_agent 系列）也能显示缓存列，不再恒为 0。
- **旧页面缓存自动失效**：模型明细的本地缓存若来自服务端折算之前的载荷（无 `trae_estimate_applied` 标记），现在视为未命中并重新拉取，避免刷新后仍被旧口径钉在 0% 与牌价。
- **说明文案如实化**：当期没有估算发生时（如同日无其他来源的同模型实测），卡片说明改为「保持实测值、未做估算、费用为未缓存牌价」，不再误标「已估算」。

## [1.19.1] - 2026-11-07

- **TRAE CN 缓存拆分回来了（修复 1.18.5 引入的断供）**：按请求记账的新数据源（`server_history_info`）里其实带有一组精确字段（精确输入/输出/推理/**缓存读取**），此前被解析层丢弃，导致缓存命中按 0 记、费用按未缓存牌价虚高。现在接入这组字段：缓存读取进缓存列、推理单独拆出、输入按「含缓存总输入 − 缓存」记。2026-09-15 之后客户端才开始写这些字段，之前的请求行只有总数、维持原口径（本机实测：回填缓存读取约 **20.0 亿 tokens**、推理约 570 万；费用同步按缓存折扣价回落）。
- **老账本平滑升级**：1.18.5 的请求账本版本升级为全量重算迁移，不再中途报「不支持的账本」；没有该数据源的旧安装不受影响。
- **Trae 国际版用量补齐**：此前只读 `chat_turn` 每轮最后一次调用（38/54 轮有整轮计数，其余只记末次），本机实测漏约 20%（1.05 亿 → 请求日志 1.32 亿 tokens）。现在改为读取客户端请求日志逐次计入，并按 `history_id` 去重多个安装副本；同时接入精确缓存读取（本机 2,557 万）与推理拆分；无请求日志的旧安装自动回退原口径。
- **TRAE CN 缓存实测优先、无实测则估算**：Trae 客户端 2026-09 更新后不再向本地请求日志写缓存字段，该时段的缓存命中率按你在其他来源使用同一模型的实测中位数估算，缓存列与费用都按这个估算折算，并在卡片与 README 明确标注为估算；有缓存字段的历史时段仍使用实测值。

## [1.19.0] - 2026-11-06

- **ZCode 会话历史断档修复（吸收上游 PR #1008）**：ZCode 客户端 2026 年 9 月中旬把消息记录里的 `providerID` 字段改名 `providerId`，旧解析器认不出新拼写，导致该时段的 ZCode 原生用量行被整批静默丢弃。修复后按指纹去重的重扫机制自动补回历史（本机实测补回 2026-09-25 → 10-07 窗口 4,269 行）。2026-10-07 之后的数据一直由 ZCode 新账本覆盖，未受影响。
- **Grok / GitHub Copilot / Devin / Kiro 限额卡断网兜底（吸收上游 PR #1003 / #994 / #995 / #993）**：四家限额查询都是公网请求或本地 CLI 调用，偶发超时/限流时此前整卡闪红「获取失败」直到下次轮询；现在每次成功读取都落一份 7 天 Last-Good 磁盘快照，查询失败时自动显示最后成功的数据并如实标注数据时间。登录过期等需要你处理的错误仍然如实显示，不会被旧数据盖住；账号切换后旧账号的快照不会被误用。
- **杀毒软件误报说明**：新增 [杀毒软件误报说明](./docs/antivirus-false-positives.md)——个别 Windows 用户反馈卡巴斯基行为引擎（PDM）对 tracker 的 Node 服务脚本报 `PDM:Trojan.Win32.Generic`；文档解释行为判报的含义、如何核对发行版 SHA-256 与提交误报申诉。

（本版为功能版本：MINOR 1.18.5 → 1.19.0。）

## [1.18.5] - 2026-11-06

- **TRAE CN 用量改为按每次模型请求统计**：此前只读取每轮对话的最后一次请求，而代理式对话一轮常发起几十次调用，导致用量被严重低估（本机实测当天 996 万 → 实际约 1.7 亿 tokens，约 17 倍；全库 4.49 亿 → 94 亿）。现在逐次计入每次请求的 prompt + completion，按半小时与模型归档；一次性迁移会重算全部历史，旧口径数字被替换而不是叠加。
- **Trae CN 本地日志不提供缓存拆分**：迁移后的 TRAE CN 行缓存命中按 0 记录，费用显示为**未缓存牌价**（会比云端口径偏高）；需要精确缓存拆分时只能依赖云端会话数据。
- **采集更省时**：改为按新增请求行增量读取，每次只处理新写入的调用；每日做一次全量对账，吸收迟到的用量修正。

（本版已正式发布并设为 Latest；推荐下载 TokenTracker-Setup.exe。）

## [1.18.4] - 2026-11-06

- **Codex 用量卡不再重复计算 `unknown`**：模型归因功能上线前的历史用量曾同时以 `unknown` 行和对应的模型行计入，使 Codex 卡片总量被翻倍（本机实测 243.9 亿 → 129.4 亿 tokens，`unknown` 行归零）。本次新增一次性修复，只回退与模型行逐字段完全相同的重复 `unknown` 行，保留真实模型归属；重算时不再把空结果写入游标，并收敛已归零的小时桶。

（本版已正式发布；Latest 由 1.18.5 接替。）

## [1.18.3] - 2026-11-05

- **Codex 多模型日统计区分与归属修复**：同一个半小时内出现多个不同模型（如编排模型、子代理、快照评审）或未命名模型时，不再强行坍缩为 dominant model；历史 rescan 重建保留版本号与 observed 策略，避免重构降级为 unknown。
- **Antigravity 免费档（Starter Quota）降级与双域容灾**：遇到 403 SUBSCRIPTION_REQUIRED 状态时，自动平滑降级至 fetchAvailableModels 获取配额，并支持双域名容灾切换。
- **Gemini 与 Kimi 磁盘缓存回退**：限额接口遇到网络异常或限流超额时，自动回退到 7 天 Last-Good 磁盘快照；接入原子写入机制并增加请求中凭证一致性防线，保留 401 穿透。
- **Grok 4.7 费率补全**：补全 grok-4.7 与 grok-4.7-build-fast / grok-4.7-fast 裸模型费率，修复第三方模型采集归零问题。
- **WorkBuddy 品牌资产保真**：国内版 WorkBuddy 优先呈现官方绿色小猫品牌图，国际版 WorkBuddy AI 精准映射单色吉祥物，杜绝虚线圆圈占位符。

（本版已正式发布；Latest 由 1.18.4 接替。）

## [1.18.2] - 2026-11-05

- **OpenCode 会话不再缺项**：适配新版 opencode 会话库（`session_part` 无 `id` 列的 schema），此前「会话」页读不到 opencode 并冻结在旧快照的问题已修复。
- **数据库源自愈**：opencode/loomy/kimi/omp 在读取失败、重试预算耗尽后，只要库恢复可读便在下次构建自愈，不再长期停留在旧数据。
- **会话增量读取提速**：v2/full 布局（`session_message`/`session_part`）纳入增量缓存，只拉取水位之后的新行，避免每次全量重读多 GB 会话库。
- **SQLite 后端可诊断**：`tracker status` 新增 `sqlite_backend` 字段，报告当前用 `sqlite3` CLI 还是 `node:sqlite`；两者都缺失时明确提示，不再静默丢 SQLite 数据源。
- **多语言 README 同步**：六份 README 标注 SQLite 源需 Node 22.5+（`node:sqlite`）或安装 `sqlite3` 命令。

## [1.18.1] - 2026-11-04

- **成就显示不退阶**：页面、分享卡和称号判定使用本浏览器已观察到的最高阶位；旧缓存首次加载也应用同一规则，实际用量与占比保持现值。
- **缓存兼容**：原始成就快照保持原样，在读取时叠加历史最高阶位；忽略异常阶位，真正升级才弹出通知。
- **安装包合并**：包含 1.18.0 的 TRAE 活跃写入保护、TRAE CN 旧行补采与差额修正，六份 README 和成就指南同步。

（本版已正式发布并设为 Latest；推荐下载 `TokenTracker-Setup.exe`。1.18.0 同时作为历史版本发布。）

## [1.18.0] - 2026-11-03

- **TRAE 活跃写入保护**：Windows 读取期间使用短时共享读锁，避免检查点或 WAL 重置破坏快照；正常追加写入继续运行，读取冲突按 1 秒、2 秒间隔重试。
- **TRAE CN 旧行补采与修正**：数据库变化后重新核对已存在的记录，按每行贡献差额更新用量与项目归属；稍后才补上 Token 的旧行不再永久漏采，空记录不阻塞新用量。
- **旧账迁移**：升级本地贡献账本并自动重建旧版本地计数，保留本地队列中的云端用量观察；重复刷新不重复入账，入队失败不推进游标。
- **文档同步**：六份 README、上手与隐私说明同步读取保护与差额对账行为。

## [1.17.2] - 2026-11-03

- **安装包同步**：发布包含 1.17.1 后台采集修复的 Windows 安装包，同步本地安装副本。
- **六语文案校正**：修正 AIHOT 英文来源说明与韩文作者名译法。

## [1.17.1] - 2026-11-03

- **TRAE CN 采集修复**：桌面后台刷新与手动同步都会读取本机 TRAE CN 数据库；本地采集与云用量授权开关分别处理，后台采集不调用云用量接口。
- **后台来源补漏**：OpenClaw 的本地会话在全部来源后台刷新中可被发现，不再依赖插件信号；Prime Agent 补入自动采集清单，55 个来源均可通过 `--source` 选择。
- **增量更新修复**：数据库 WAL 写入也会触发增量读取，仍按已消费行号继续、不回读历史行；升级旧缓存检测规则时保留已采集行号，重复刷新不重复计数。
- **来源致谢**：AIHOT 榜添加来源作者致谢，新文案覆盖六种界面语言，并同步第三方声明与六份 README。

（本版已作为历史修复版本发布，安装包随后同步到 1.17.2；最新版以 Releases 的 Latest 为准。）

## [1.17.0] - 2026-11-03

- **整体加载**：启动先监听再复制运行文件与修复集成；共享 JS/CSS 在构建时预压缩，支持旧构建无压缩文件回退。
- **会话加载**：本地响应按需 gzip 压缩；缓存重建期间复用同一筛选结果与序列化内容，减少重复计算。磁盘缓存改为异步读写并串行原子替换，格式版本与 24 小时最大有效期防止长期展示旧结构或过期数据；旧格式自动重建。
- **快照提示**：会话页显示缓存时间，最多尝试十次后台查询以接收重建结果；保留手动刷新入口，新文案覆盖六种界面语言。
- **深色可见度**：福利页加强来源、标签、筛选、搜索与未领取按钮的文字和边界；邀请按钮使用更深的绿色，键盘焦点在原有控件上清晰可见，保持原有布局。

- **页面切换稳定性**：OpenCode Go 复制提示在卡片卸载时取消定时器，避免回调进入已销毁页面。

## [1.16.0] - 2026-11-03

### 新增

- **福利领取周期提醒**：每日福利按北京时间每天 00:00 恢复「今日未领取」，每月福利于每月 1 日恢复「本月未领取」。同时含每日与每月福利的卡片使用两个独立按钮，一次性福利保留原有标记；页面跨日、休眠后回到窗口会自动更新。
- **旧标记迁移**：沿用原记录日期判断对应日/月的状态，并保留旧记录。领取状态筛选与计数按当前福利分类计算；全部分类中混合卡片需确认所有适用周期。

### 修复

- **福利搜索与领取状态同时生效**：搜索不再绕过「已领取/待领取」筛选，相关组合场景接入 CI。
- **初始化保留安装载荷锁文件**：源包存在 package-lock.json 时同步复制，避免初始化后镜像验收失败；未包含锁文件的来源仍可初始化，目标写入失败会明确报错。

## [1.15.1] - 2026-11-03

### 修复

- **福利指南统一按 A–Z 排序**：全部服务商比较中文名全拼与英文品牌名，取更靠前的名称排序；同字母继续按完整名称排序，中文和英文界面顺序一致。Agent2API、Agent Router 回到 A 区；领取记录仍按服务商 ID 保存。新增卡片必须提供大写品牌排序名，数据门禁会检查。
- **六语文档同步**：README 补齐双模型榜、限额缓存与服务状态、Codex 分档、积分到期、用量范围比较、会话留存和本机备份；修正 Windows 安装/构建说明及隐私联网边界。WorkBuddy 国际版英文福利卡同步既有核对事实，不再错误宣传已停止的 DeepSeek 免费调用。

## [1.15.0] - 2026-11-03

### 新增

- **全球模型榜双榜并存**：在原 Artificial Analysis 智能榜之外新增 **AIHOT 综合榜**标签页（aihot.news，站主钦点）——30 个模型的 AIHOT 评分、缓存/输入/输出价（人民币/百万 Token）、上线日期与第三方评测覆盖率，页面内一键切换、各自本地缓存 6 小时；解析失败如实回退上次快照并标注「缓存」，绝不编造。
- **福利卡品牌图标补齐**：AMD Token Factory、Cloudflare Workers AI、Groq、云知声 MaaS 四家补上官方品牌图标（此前显示首字母占位）；**美团妙手（CatPaw）图标放大修复**——原图 150×150 画布内仅有 64×64 内容（57% 透明留白），已裁剪至内容区并按惯例加版本号防旧缓存。

### 福利指南

- **新增 8 家服务商（45→53 张卡）**：AMD Token Factory（Radeon Cloud，15 款免费模型 API 直连、OpenAI 兼容、国内可直连）、Cloudflare Workers AI（每日 10,000 neurons 免费算力）、Google AI Studio（Gemini 免费 API Key 按模型限速）、Groq（免费档按模型限速、LPU 极速）、NVIDIA Build（NIM 试用额度）、云知声 MaaS（实名领一个月会员 + Free 档每周 2500 积分）、Cerebras Inference、魔搭社区；国际卡同步英文内容，README 与入门文档同步收录数。
- **Agnes AI 网页版**：每日 600 积分为时效积分，过期清零、多日不叠加（2026-11-03 端内实测）。
- **Agent Router**：站主账号实测恢复，3/3 模型可用（近 24h 可用率 97.76%），卡片转成功态。

### 新增与优化

- **Cursor 短暂断网仍可查看限额**：回退到同一账户的有效缓存，并标注缓存状态；账户凭据过期仍明确提示重新登录，旧账户或旧格式缓存不参与回退。
- **OpenCode 服务状态卡**：通过本机中继读取官方状态接口，按最严重的组件状态显示，未知状态与获取失败不冒充正常。
- **WorkBuddy 活动积分过期提示**：显示北京时间最早到期日和当天将到期的积分，排除已过期额度；不改变原余额统计口径。
- **Codex 分档明细**：展开模型可查看标准、Fast、Ultrafast 的实测 token 与完整档位费用，包含缓存和长上下文；来源卡及全部模型视图共享数据，总费用算法保持一致。
- **用量视图范围**：显示本机/账户范围；已登录且云读取可用时可临时比较两种范围，切换不修改上传偏好，账户变化或关闭同步后恢复默认读取。

## [1.14.6] - 2026-11-03

### 修复

- **模型榜缺失指标如实显示**：Artificial Analysis 与 AIHOT 未提供的价格、分数、速度或评测覆盖率显示为「—」，不再被转换为免费价格、零分、零速度或 `null%`；实测为零的指标仍显示零。
- **自建后端鉴权限流生效**：60 次/5 分钟的计数在请求间保留，伪造转发 IP 不能绕过限制；IP 计数桶有容量上限并回收过期记录。
- **自建后端访问令牌校验补齐**：私有排行榜及账户资料接口要求当前有效的已登录访问令牌，公开匿名 key、刷新令牌及缺少有效期的令牌不能冒充访问令牌；删除账户后，即使旧令牌尚未到期也不能读取私有榜或取得改密码成功响应。
- **测试与热更校验加固**：测试门禁拒绝未完成日志、取消和异常退出，并检查嵌套失败；热更逐文件校验 SHA-256，同时同步运行时包清单；服务端口未释放时直接中止，避免覆盖旧进程正在使用的文件。（本版为修复批次，不单独发布安装包。）

## [1.14.5] - 2026-11-03

### 修复

- **用量页渲染崩溃修复**：1.14.4 的顶部总花费估算存在声明顺序缺陷，导致用量页整页崩溃（「Cannot access … before initialization」）。已修复并经浏览器实测恢复正常。
- **TRAE 缓存量同口径估算**：TRAE 来源行的缓存命中率与复用 tokens 不再显示其上报的混合值（含其他模型的少量缓存），改按其他来源对同一模型的实测命中率中位数折算，并标注「估算」——与费用估算同口径。

## [1.14.4] - 2026-11-03

### 变更

- **TRAE 的 DeepSeek 费用改按你的真实缓存命中率折算**（站主拍板，替代 1.14.1–1.14.3 的宽区间口径）：TRAE 对 DeepSeek 不上报缓存字段，此前费用按「全未缓存」牌价计算（明显虚高）。现在直接按**你在其他来源使用同一模型时的实测缓存命中率中位数**（如 98.5%）把费用折算成**单一估算价**——你实际怎么用这个模型，就按什么命中率算钱；「若完全不缓存」的牌价全额保留为参考写在展开说明里。被折算的模型行会标注「（估算）」，顶部总花费同步按同一口径计算。无其他来源证据时不折算、维持原价（绝不编造数字）。（本版为热更批次，不单独发布安装包。）

## [1.14.3] - 2026-11-03

### 修复

- **TRAE 卡片的中位数命中率说明移到展开区**：折叠卡片上的提示恢复为简洁的「牌价推算」；「按其他来源命中率中位数 XX% 折算」只保留在点击卡片展开后的区间说明里。（本版为热更批次，不单独发布安装包。）

## [1.14.2] - 2026-11-02

### 修复

- **TRAE 区间卡片直接显示中位数命中率**：1.14.1 让区间估价生效后，卡片只显示「低 ~ 高」区间与「牌价推算」提示，容易把「低端 ÷ 上限」（约 3-6%）误当成缓存命中率。现在卡片提示与展开详情都直接写明「按其他来源命中率中位数 XX% 折算」，一眼看到真实中位数（如 96%），不再被宽区间误导。（本版为热更批次，不单独发布安装包。）

## [1.14.1] - 2026-11-02

### 修复

- **TRAE 国际版区间估价真正生效**：1.14.0 引入的区间口径因每个模型的缓存命中率未随卡片数据下发，而始终退化为单一上限（虚高）。现在按与来源级相同的口径为每个模型计算缓存命中率（缓存读 ÷ 全部输入侧 token，无缓存活动时留空）；同模型在他源（DeepSeek 直连、WorkBuddy、TRAE CN 等）有实测缓存命中率时，按中位数折算下限显示「估算下限 ~ 牌价上限」，无他源证据仍保持原上限、不编造数字。（本版为热更批次，不单独发布安装包。）

## [1.14.0] - 2026-11-02

### 修复

- **Cursor 存储垃圾「零堆积」**（接续 37.63 GB 泄漏的根治）：此前退役代次改名入 %TEMP% 回收站后要等 24 小时定时清扫，重度使用下 trash 仍会堆积数 GB。现在改名入桶后立即在后台小批量删除（每批 50 个文件、2.5 秒时间预算，不阻塞同步），24 小时清扫降级为崩溃恢复兜底——回收站常态近空。
- **Qoder 官网凭证过期不再静默**：保存的官网 Cookie 失效时（约 7-8 天寿命），用量卡片顶部现在会显示醒目提示条——写明花费数字停在哪一天，并提供一键跳转限额页更新；旧快照行的日期也改为显示**数据真实日期**（此前误用缓存刷新时间冒充数据新鲜度）。
- **TRAE 国际版费用改为区间口径**：TRAE 对部分模型（DeepSeek）不上报缓存字段，此前整轮输入全按未缓存牌价计价（单一上限值，明显偏高）。现在同模型在其他来源（DeepSeek 直连、WorkBuddy、TRAE CN 等）有实测缓存命中率时，卡片按实测中位数折算出下限，显示「估算下限 ~ 牌价上限」区间并注明口径；无他源证据时保持原上限、不编造数字。

### 新增

- **限额页「粘贴 Cookie」输入框（Qoder 双卡）**：不再需要 AI/脚本中转——从浏览器开发者工具复制整行 Cookie（含 httpOnly 会话字段），直接粘贴保存即写入本地凭证文件（旧文件自动备份、仅限所有者权限）。页面明确说明：该 Cookie 必须手动填入才能生效（页面脚本读不到），约 7-8 天过期后需重新复制。
- **福利指南「反馈变动」一键 Issue**：每张卡片的核对行新增反馈入口，点击自动预填卡片 id、当前徽标、核对日期与来源页到 GitHub Issue，鼓励社区用户上报口径变化（配合站主端内实测，形成社区帮盯福利的闭环）。
- **.ttbackup 本地备份/还原（CLI v1）**：`tokentracker backup` 将 `~/.tokentracker/tracker` 全部本地数据（配置、队列、积分/宠物偏好等 42 个文件）打包为单文件 .ttbackup（gzip JSONL 容器、逐行流式不占大内存、逐文件 SHA-256 完整性校验；实测 177MB 压至 22MB）；`tokentracker restore <file> [--force]` 一键还原，防路径穿越、覆盖同名文件需显式确认。设置页一键入口下批接入。
- **会话页加载优化**：会话浏览接口接入磁盘二级缓存与 stale-while-revalidate——缓存未命中时先秒回上一次完整集合（实测 3.3s～59s 的等待降到 7ms～0.4s），后台自动重建后翻新；磁盘缓存位于 tracker 目录的 sessions-browser-cache.json。
- **Cursor Composer 会话层解析器（数据层 v1）**：只读解析 state.vscdb 三源（composerHeaders / composerData / bubbleId），产出会话名、起止时间、用户/AI 轮次数与 token 聚合；本地键与 serverBubbleId 双键回退查找。实测发现当前版本 Cursor 不再向本地库写入真实用量（tokenCount 全零），故本版提供会话清单，token 列在上游恢复写入后自动生效。

### 福利指南

- **2026-11-02 全量核对 42 家服务商**（官方页 7 路核查 + 站主两轮端内实测核正）：apigoto 订阅制改版（取消实名送 PLUS、FREE/PLUS/PROX5/PROX10 四档、厂商折扣模型按 125% 计费）；17 家对齐官方现行口径——AutoClaw 国内版会员体系改版（新户领 2 亿 tokens、邀请活动在线）、阿里百炼第三方及 Qwen 旧版下架新人赠额、千问办公每日积分改每月、OpenCode Zen 更名 Console、LongCat 上新福利（老户 500 万）、TRAE CN 注册 2000+每月登录 500、WorkBuddy AI DeepSeek 免费调用停止（HY3 仍免费）、Qoder 双卡补 Qwen3.8-Flash 限时每日免费等；11 家确认无变化刷新核对日期；14 家登录墙维持原卡。入门文档的服务商数量同步为 42。
- **新增第 43 家：美团妙手 (CatPaw)**——站主端内实测（新户注册奖励 1,000 积分/1 年有效、每月 200 基础积分/当月有效）；全站服务商数量 42→43（六语 README + 入门文档同步）。

## [1.13.2] - 2026-11-02

### 移除

- **移除全部商业化残留**——本仓不再包含任何收费/订阅/礼物/支付面：删除支付/礼物/订单/Waffo 的 6 个迁移与自建后端清单条目，`cloud-subscriptions` 收敛为免费试用/自建会员契约（无订单、无支付、无商品目录）；移除排行榜 Pro 付费会员徽章及文案；删除 `cloud-billing`、`cloud-prompt-policy` 决策层、`contracts` 支付助手等死代码；桌面壳的 `tokentracker://billing/return` 付费回跳与 `/billing/checkout` 深链一并移除。
- **保留**：自建后端的免费能力（账号、设备令牌、用量上传、云同步）与全部本地追踪功能不变；自建后端不再有升级/支付入口。

## [1.13.1] - 2026-11-02

### 修复

- **「只有请求、没有 token」的服务商不再隐身**（移植上游 #968 / issue #948）：Usage Overview 与模型明细现在会列出 `0 tokens / N 次请求` 的来源（典型如仅记 credits 的 Qoder 新版会话），不再被 `totalTokens > 0` 过滤整片丢弃；Qoder 国际版的积分成本卡语义保持不变。
- **设置里「关闭」服务商真正生效**（移植上游 #970 / issue #956）：被关闭的服务商不再拉取限额、不读取本机凭证，其错误与缓存告警不再出现在刷新提示里；隐藏名单经本机回环鉴权参数下传。
- **重复启动的端口清理修复**：本仓 2d4dea2 改了包名后，服务端身份识别仍只认旧 npm 包名，导致第二次 `serve` 无法清理占用端口、直接 EADDRINUSE；现在同时识别本仓与 npm 别名。
- MiniMax 会话 id 解析中的无效替换（CodeQL `js/identity-replacement`）已移除。

### 移除

- **移除订阅管理功能**：本仓不做订阅与商业化——删除订阅设置卡、订阅展示组件、「限额页显示订阅」偏好项、本地订阅管理端点及其文案（该功能自 `de0244f` 摘除入口后已不可达）。
- **清理云商业死代码**：删除 `scripts/cloud-sandbox/` 五个无人引用的脚本、`dashboard/edge-patches/cloud/runtime.ts` 与孤儿 migration `20261008150000_cloud-pro-badges.sql`；自建后端仍需要的云迁移/edge 函数保留不动。

## [1.13.0] - 2026-11-02

### 新增

- **服务状态页新增 DeepSeek 卡**：解析 status.deepseek.com 的服务端渲染页面（其无公开 JSON API 与 CORS），由本地应用中继探测，5 分钟缓存、6 秒超时；解析失败按「不可达」呈现，绝不伪装成「一切正常」。（移植上游 #971）
- **WorkBuddy 限额「最后好数据」磁盘缓存**（移植上游 #954）：活体读成功后按「版本 × 账号」分区落盘；客户端关闭（IPC 不可达稳态）时用最后好数据续供窗口行，并如实标注「缓存」与数据时间。跨版本（CN/AI）、跨账号（uid 分区）永不互借；已滚动的配额窗口不回退、无日期窗口按 12 小时快照新鲜度兜底；登录过期不被缓存掩盖。聚合层为它放宽了超时语义：预算到期先中止活体，再给 2 秒宽限让缓存回退落地。
- **福利卡实测更新**：WorkBuddy AI 国际版 DeepSeek-V4.1-Flash 仍可免费调用（2026-11-02 实测，此前记录的 10-31 截止未生效）；ZCode 卡新增邀请活动（邀新与每周梯度可得蹭蹭卡奖励）。

### 修复

- Qoder 限额磁盘缓存的自锁修复：新鲜期内（10 分钟）的缓存命中继承写入时的真实来源且不再标记「过期」，老化后如实回退「磁盘缓存」口径。（移植上游 PR 955）
- 首次安装启动顺序优化：本地服务先监听端口再执行首次初始化，桌面壳的健康探测不再与首次同步赛跑（首次同步可达数十秒，原顺序存在被超时误杀的窗口）。（移植上游 PR 961）

## [1.12.0] - 2026-11-01

### 新增

- **福利指南卡片英文化**：13 张国际站卡片提供英文内容，纯中国站卡片保持中文。
- **福利卡「领取状态」筛选**：全部 / 已领取 / 未标记三态切换（带计数），领取标记本地持久化。
- **智谱双站直达按钮**：国际站 / 中国站双入口。
- **福利页 logo 懒加载与破图自愈**：首屏并发加载更快，图片加载失败自动重试一次。

### 修复

- 图标表重复键与测试资产对齐（ProviderIcon 测试债清理）。
- 发布校验清单与真实构建产物对齐（dist 页面清单修正）。

## [1.11.0] - 2026-10-31（含 1.11.0–1.11.2 热更批次）

### 新增

- **福利卡公平排序**：中文拼音序与英文字典序各排一次、取较前位置（如智谱按 BigModel 排入 B 区、阿里百炼居首）。
- **用量页 Vyce AI 余额 / 消耗卡**：实时余额、总消耗与按模型拆分，支持差分入账与官方刊例价折算；显示名统一为「Vyce AI」。
- **Agnes 网页版拆卡**：独立卡片与图标，中国站 / 国际站双直达按钮（中国站为主按钮）。
- **MiniMax Code 独立卡**：与 MiniMax 主卡分离，使用真实应用图标。

### 修复

- 火山方舟档位纠偏：个人权益每日单模型 200 万 tokens、企业认证后 500 万（原误写为通行口径）。
- 福利卡多模型并列描述的歧义消除与 tokens 复数语法统一。
- Vyce 价格口径警示：站内牌价 / 官方刊例 / 面板折算三口径说明，促销池按官方价折真值而非归零。

## [1.10.0] - 2026-10-31（含 1.10.0–1.10.9 热更批次）

### 新增

- **开源治理外包装**：SECURITY.md 漏洞报告链与 CONTRIBUTING.md 指向本仓库；六语 README 平台口径收敛为 Windows、统一徽章；新增 SmartScreen 放行说明与商标免责。
- **福利指南扩至 40 卡**：新增「每月福利」分类；AutoClaw、WorkBuddy 拆分国内 / 国际双卡；新增 ZCode、TRAE 国际版、Cola、Cursor、蚂蚁百灵、Vyce AI 等；多张卡片按一手实测纠偏并标注核对日期与来源。
- **福利卡「标记已领取」**：本地持久化的领取标记（首版）。
- **用量来源**：MiniMax Code 后台同步接入；WorkBuddy AI 版接纳 CN 计费域。
- **依赖清账**：dompurify（critical）等 6 个依赖升级，vitest 2 → 3 迁移。

### 修复

- 反重力（Antigravity）会话速率分母退化：≤30 分钟单桶会话分母失真，改为回退实测时长，历史会话自动重建。
- 药丸 / 悬浮窗圆点主题色在浅深两模式下的双面修正；宠物位图缩放改最近邻插值。
- WorkBuddy AI 版卡片在客户端未运行时的中性提示。
- 云商业运营文档从仓库与全历史中移除（本机留存）。

## [1.9.0] - 2026-10-30

### 新增

- **ZCode 会话输入侧对账**：仅记录输出的会话按「completion 相等 + 起点邻近」从网关逐请求配回输入与缓存 tokens。
- **Trae / Trae CN 会话层**：复用本地加密库解密链路，会话计数与用量侧同源。
- **会话速率**：turn span 采集器 + wall-clock 兜底，分母统一为工作时长。

### 变更

- README 三语重组（上游原版说明在前、fork 增强在后），截图更换为本机实截。

## [1.8.1] - 2026-10-29

### 修复

- P0 审计三件：API Host 白名单、本地用量端点鉴权、落盘前不推进队列游标（数据丢失根因）。
- 诊断标记 D1 与上游 limits 修复移植（上游 PR 904/919）。

## [1.8.0] - 2026-10-29

独立仓库起点（版本口径对齐重盘点），1.3.0 以来全部热更入包：

- Antigravity 用量与 Token Monitor 缓存对齐，历史会话全量一致。
- Token 生成速率引擎：数百会话在线 tok/s 输出（多来源覆盖）。
- 热力图 Lv0–Lv6 七级色阶，拉开长尾与头部梯队。
- 31 项离线成就与徽章体系。
- 宠物系统：托盘奔跑、悬浮岛、防误触确认与本地 Profile。
- 统一重命名与配置路径中心化（`TokenTracker Plus`，双键兼容）。
- README 视觉与数据全面翻新（六语、徽章组、工具矩阵、对比表）。

## 更早（1.0.x – 1.7.x）

本 fork 源自上游 [xiufengsun/TokenTracker](https://github.com/xiufengsun/TokenTracker)（MIT），此区间的演进历史随上游，此处不再重复。

