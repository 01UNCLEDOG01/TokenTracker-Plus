# 18-W06｜Windows 正式安装包验收与发布候选报告

日期：2026-12-17  
分支：`feat/tt-oai-v1-integration`（Draft PR #35，目标 `main`；未合并、未发布、未写生产云端）  
源码冻结 HEAD：`080d2bb446af8dd95bc8263a9ca9b35f3eeb8bf5`（本轮未修改产品源码、版本号、超时或账本逻辑；仅追加仓库外验收证据与本目录文档/脱敏证据）  
验收对象：按仓库正式 Windows 打包规范，从当前冻结候选构建的 `TokenTracker-plus-Setup-v1.59.0.exe`，在外部隔离目录与合成 fixture/真实 Windows 个人 Plus 账户上完成安装、升级、启用同步、停用/解绑/重启/快照恢复、Dashboard 渲染、回退与再升级验收。

> 隔离声明：真实账户原始快照、真实统计数值、真实工作空间/账户标识、真实运行日志与真实截图均仅保存在仓库外 `D:\TokenTrackerPlus\TT-OAI-V1-W06\final-installer-build\acceptance\run-02\`，未进入 Git 或本报告；本报告仅记录脱敏布尔值、耗时、合成 fixture 数值与文件哈希。现役安装版 `D:\TokenTrackerPlus\app\TokenTracker.exe` 全程未停止、未覆盖、未修改，现役账本与 Codex 登录状态未触碰。安装验收临时改写的 HKCU 卸载键已按备份还原，现役进程与可执行文件哈希复核未变。

## 1. 结论摘要

- **正式候选安装包构建通过**：内嵌 Node `v22.22.2`、Dashboard 构建资产校验、打包核验、.NET 测试与 Inno Setup 6.7.4 正式编译全部通过；安装包 `90,018,111` 字节，SHA256 `1795005d648b72494c550204d98d8d01bb8c100bca1c7d2b2abfcd91a19fa798`。
- **隔离安装/升级/回退全链路通过**：v1.58.0 干净安装 → 非法目录安装失败注入（exit 1，原安装无损）→ 升级候选 1.59.0（exit 0）→ Dashboard/官方同步实机验收 → 回退 v1.58.0（exit 0，既有统计与官方账本文件哈希完全一致）→ 再升级候选（exit 0，历史快照与配置保留）。
- **既有采集与统计口径等价**：在完全隔离的合成 fixture 上，v1.58.0 与候选的 `tokentracker-usage-summary` 响应完整 JSON 深度相等（`summary_sha256=baeeda935bd43d974a45d3382662d76215fb83334c61b896716107f6cd8c68b4`）；成就缓存仅 `savedAt`/`generated_at` 动态时间字段不同；Codex/WorkBuddy/WorkBuddy AI 合成队列哈希前后与回退前后均不变；官方账户同步前后 summary 深度相等；候选同源 HEAD 双平台 CI 覆盖既有采集与 Dashboard 回归。
- **官方账户功能实机验收通过**：默认停用且无当前快照；用户主动 `enable+sync` 后读取真实 Windows 个人 Plus 官方账户数据成功（`plan_type=plus`、`data_state=complete`、`stale=false`、完整日桶窗口且最新日桶非零；具体日期与数值仅仓库外记录）；连续手动同步去重、默认 30 分钟自动同步、停用/重启、解绑/重启/重新绑定/重启、快照恢复全部通过；官方数据仅写入独立 `tracker/official-account`，不污染既有 `queue.jsonl` 与首页总量。
- **W05-R1 迁移与隔离保护通过**：合成 W05-R1 旧文件升级后保留 legacy scope、安装身份锚补齐、`control_revision=0`、停用状态与 legacy unbound 保持、旧快照文件原样保留。
- **发布限制与裁定点**：Windows 个人 ChatGPT Plus 能力已完成正式安装包验收；Business、macOS 等仍为剩余 ENV，不得扩大宣称。PR #35 保持 Draft，不合并 `main`、不正式发布，交总控与站主最终裁定。

## 2. 正式候选与构建核验

| 项目 | 结果 |
|---|---|
| 候选源码 HEAD | `080d2bb446af8dd95bc8263a9ca9b35f3eeb8bf5`（相对基线无源码改动） |
| PR #35 基线 | `fa03211a53d155d0e0ec8b76e6c0131d70655c05`；OPEN / Draft / 未合并 |
| 内嵌 Node | `v22.22.2`；`bundle-node.ps1` 成功；Dashboard `dist` 6 个引用资产校验通过；`check:edge-generated` 通过 |
| 打包发布 | `dotnet publish TokenTrackerWin\TokenTrackerWin.csproj -c Release -r win-x64 --self-contained true -o TokenTrackerWin\publish` 成功 |
| 包核验 | `verify-windows-package.cjs` 通过：`sourceSha=080d2b…`、`version=1.59.0`、`matchedInputs=804`、`packageFiles=1429`；manifest SHA256 `f6a277711af7b9e4041e64bd5f6827190d1a4f3a51ca2c4933b717cb7384f3a8` |
| .NET 测试 | `TokenTrackerWin.Tests`：**155 通过 / 1 跳过 / 0 失败**（跳过项为既有环境测试 `SymlinkDoesNotOverwriteItsTarget`） |
| 安装器 | Inno Setup `6.7.4`，正式 `TokenTracker.iss` / `MyAppVersion=1.59.0` 编译成功 |
| 候选安装包 | `TokenTracker-plus-Setup-v1.59.0.exe`；`90,018,111` 字节；SHA256 `1795005d648b72494c550204d98d8d01bb8c100bca1c7d2b2abfcd91a19fa798` |
| 候选 `TokenTracker.exe` | ProductVersion `1.59.0+080d2bb446af8dd95bc8263a9ca9b35f3eeb8bf5`；FileVersion `1.59.0.0` |
| 对照旧版安装包 | v1.58.0：`89,996,156` 字节，ProductVersion `1.58.0+310018fa0426d497ae682d5ade3d5ac705d551ad` |
| 现役安装版（保护对象） | `D:\TokenTrackerPlus\app\TokenTracker.exe`，PID `11364`，ProductVersion `1.59.0+a93899ca3b6e9daa127a9c561992e0a9bbcc1604`，SHA256 `e696f10bcc6e96e90ca11d5e0aa9bc91b3146c6cd3cbb7fd2a09a11bff0c02f1`；验收前后未变 |

**版本号观察**：候选构建元数据为 `1.59.0+080d2b…`，现役安装版为 `1.59.0+a93899…`，对外显示版本同为 `1.59.0`。本轮未授权修改版本号，未改动源码或安装脚本；正式对外发布前是否递增对外版本号由总控/站主在发布阶段裁定。

## 3. 隔离方法、fixture 与证据边界

- 全部安装操作均追加 `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /NOICONS /DIR=<外部隔离目录>`，只影响仓库外隔离目录与临时卸载注册表键；安装前已导出备份现役 HKCU 卸载键（`{8F2A6C71-4E9D-4B7A-9C3E-1D5F0A2B6E84}_is1`），验收后卸载隔离安装并导入还原，复核 `InstallLocation=D:\TokenTrackerPlus\app\`、`DisplayVersion=1.59.0`。
- fixture 为 12 个文件的合成数据：`tracker/queue.jsonl` 含 3 行合成 Codex / WorkBuddy / WorkBuddy AI 用量（总 Token 7500、billable 6600、USD 0.036025；哈希 `873409fc480feb7b4e0f90b25a42bd9e7e3d689929588e85696de9dfed973d77`），另播种合成旧版 W05-R1 官方账本（disabled + unbound、无 `installation.json` 与 `control_revision`；legacy scope `c1a077caf57e0ae5`、legacy snapshot `000001-2906f496749e`）。
- 有效证据目录：仓库外 `…\final-installer-build\acceptance\run-02\`（`fixture.json`、`baseline-v158.json`、`baseline-candidate.json`、`serve-smoke.json`、`candidate-full.json`、`dashboard-live.json` 与 2 张真实 Dashboard 截图、`rollback-v158-capture.json`、`after-rollback-reupgrade-ledger.json`、隔离安装目录与各阶段 `home-*` 副本）。脱敏汇总见 `evidence/final-installer-acceptance-summary.json`。
- 记录与排除：首次自检 `run-01` 因脚本漏把 fixture 复制到升级副本，导致读到本机真实工具估算数据且验收对象为空目录；该目录已整体改名为 `run-01-discarded-copy-miss`，**不作为证据**，所有结论均来自重新创建并核对 fixture 完整性的 `run-02`。

## 4. 隔离安装、失败注入、升级与回退

| 阶段 | 操作 | 结果 |
|---|---|---|
| 旧版干净安装 | v1.58.0 安装器静默安装到隔离目录 | exit 0；exe `1.58.0+310018fa…`，内嵌包 `1.58.0` |
| 升级失败注入 | 候选安装器指定非法目标 `/DIR="Q:\TT-OAI-V1-NO-DRIVE\app"` | exit 1；原隔离安装保持 `1.58.0+310018fa…`，文件未被破坏 |
| 正式升级候选 | 候选安装器升级同一隔离目录 | exit 0；exe `1.59.0+080d2b…`，内嵌包 `1.59.0`，官方账户模块存在 |
| 回退 v1.58.0 | 旧版安装器覆盖隔离候选目录 | exit 0；exe/内嵌包回到 `1.58.0`；summary 哈希等于基线；官方路由 404；`official-account` 整个目录逐文件哈希前后完全一致 |
| 回退后再升级 | 候选安装器再次升级 | exit 0；隔离账本 `enabled=true`、`control_revision=16`、安装身份锚存在、workspace 数 2、当前快照 ID 与回退前一致（`snapshot_id_preserved=true`）；legacy 快照文件仍在；`queue.jsonl` 哈希不变 |

**W05-R1 迁移结果**（在隔离升级副本上由安装后的候选 EmbeddedServer 加载）：legacy scope 存在、安装身份锚生成、`control_revision=0`、`enabled=false`、legacy unbound 保持（`legacy_unbind_preserved=true`），旧快照文件原样保留。

## 5. 既有采集与统计行为等价

### 5.1 API 与账本等价证据

使用 `handler-capture.cjs` 在完全隔离的 fake profile/同源 fixture 副本上分别运行 v1.58.0 与候选的正式本地 handler：

| 检查项 | v1.58.0 | 候选 | 结论 |
|---|---|---|---|
| `tokentracker-usage-summary` | HTTP 200，3 days / total 7500 / billable 6600 / conversations 3；SHA256 `baeeda…8c68b4` | 完整 JSON 深度相等；SHA256 相同 | 既有统计口径等价 |
| Dashboard 成就缓存 | 仅 `savedAt` 与 `payload.generated_at` 为运行时间 | 其余字段逐项相等 | 无统计语义差异（成就接口响应 hash 不同仅来自动态时间字段） |
| 既有采集配置文件 | `badge-earned-values.json`、`cloud-sync-pref.json`、`config.json`、`cursors.json`、`pet-prefs.json` | 候选哈希逐文件相同 | 读取/迁移不修改既有配置 |
| `queue.jsonl` | 合成 fixture 哈希 `873409fc…73d77` | 哈希相同 | 采集/统计队列未被官方功能改写 |
| 官方账户路由 | HTTP 404（旧版无此路由） | HTTP 501 `official_account_unavailable`（默认停用） | 默认不采集、不意外启用 |
| 回退后 summary | — | SHA256 等于基线 `baeeda…8c68b4`；官方路由 404 | 回退不破坏既有统计 |

### 5.2 采集行为等价与回归覆盖

- `git diff main...HEAD` 仅涉及官方账户模块、`serve.js` 接线、本地 API 与 Dashboard 官方卡片/文案，不修改现有 Codex、WorkBuddy、WorkBuddy AI 等采集器与现有统计/费用/成就/排行榜计算逻辑。
- 候选同源 HEAD `080d2bb446af8dd95bc8263a9ca9b35f3eeb8bf5` 的远端 CI 全绿：Ubuntu/Windows Node suite（1/2、2/2）、Dashboard build/Vitest/gates、Windows package & .NET、CodeQL、Security Admission 全部通过；其中包含既有 `rollout-e3a2-behavioral-parity`、WorkBuddy/Codex 解析与同步回归测试。
- `handler-capture` 在 fake profile 下安装后候选与旧版行为一致；安装验收期间未读写现役真实 `queue.jsonl` 或生产用量库。

## 6. 官方账户真实功能验收（安装后 EmbeddedServer）

### 6.1 默认停用、启用与连续读取

- 隔离服务启动后 `GET /functions/tokentracker-official-account`：`enabled=false`、`has_current=false`、`started=true`，默认不采集。
- 携带本地认证 token POST `{action:"enable", sync:true}`：HTTP 200、`ok=true`；同步耗时 `5035 ms`，`status=current`、`discarded=false`；返回真实 Windows 个人 ChatGPT Plus 官方数据：`account_type=chatgpt`、`plan_type=plus`、`data_state=complete`、`stale=false`、完整日桶窗口且最新日桶非零、`revision_count=1`（日期/桶数/统计值仅仓库外）。
- 连续 2 次手动 POST `{action:"sync"}`：`3671 ms`、`5931 ms`，均 HTTP 200、`status=duplicate`、`head_changed=false`，去重正确，revision 保持 1。
- 同步前后 `tokentracker-usage-summary` 深度相等（SHA256 `9a2eada8…d919569`，与 fixture 阶段不同的原因是此次服务加载后的合成数据日期窗口不同，但同步前后完全一致）；`queue.jsonl` 哈希保持 `873409fc…73d77`。

### 6.2 默认自动同步、停用、解绑与重启

| 场景 | 结果 |
|---|---|
| 默认自动同步配置 | `interval_ms=1800000`（30 分钟）、`backoff_ms=3600000`、`max_backoff_ms=14400000`、`next_at` 存在且晚于当前时间 |
| 启用后重启自动同步 | 隔离服务重启后按默认 15s 启动延迟自动同步成功：`elapsed_ms=18555`、`last_reason=auto`、`ok=true`、`stale=false`、`data_state=complete` |
| `disable` 后重启 | disable 成功；重启后仍 `enabled=false`，历史 `current` 快照保留可读 |
| 再次启用（不同步）并重启 | 触发自动同步成功，状态正常 |
| `unbind`、重启、`rebind`、重启 | unbind 返回 `snapshotsRetained=true`，当前视图清空；重启后仍 unbound；rebind 恢复当前快照；重启后仍存在，历史修订数保持 1 |
| 快照恢复 | 复制整个 `official-account` 目录并删除 2 个 head 文件后重开账本：head 从快照重建、`snapshot_id_matches=true`、`revision_count=1` |

### 6.3 账本隔离与快照完整性

- 官方数据仅位于 `tracker/official-account`（含 `installation.json`、`controls.json`、`state.json`、当前与 legacy 两个 scope 的 snapshots/revisions/heads），目录内无 `queue.jsonl`；整个 `tracker` 目录按 schema 为 `official-account-ledger/v2`、`control_revision=16`、`enabled=true`。
- 官方账户绝对不写入既有工具队列/统计/费用/成就/排行榜：服务状态中 `independent_from_codex_tool_ledger=true`、`included_in_home_total=false`、`raw_payload_stored=false`、`auth_tokens_read=false`、`generation_methods_called=false`、`hourly_data_fabricated=false`、`missing_bucket_treated_as_zero=false`、`cross_device_auto_merge=false`。
- 服务 smoke（完全 fake profile/fake root 启动 `EmbeddedServer\node.exe … tracker.js serve`）：根页/本地认证/官方账户/summary 均 HTTP 200；官方 `disabled` 且无 current；Dashboard HTML 含官方卡片标记；无真实 profile 路径出现在输出；fake-root 下生成 `tracker/app` 运行时副本且 fake profile 下无通知写入；子进程已终止。

## 7. Dashboard 实机渲染

使用安装后的候选 `dashboard/dist` 与正式 handler 在外部隔离副本上加载真实官方快照（仅展示，不启动同步定时器、不派生 Codex），以系统 Edge/Playwright 实际渲染：

- 标题「OpenAI 官方账户活动」、官方累计 Token、最新日桶、单日峰值、展开后的官方每日趋势、数据来源与边界、「不计入现有总量」隔离说明、「停用采集」按钮全部可见；
- `console_errors=[]`；渲染过程不创建或修改 `queue.jsonl`，fixture queue 哈希保持 `873409fc…73d77`；
- 真实账户截图仅保存于仓库外 `…\acceptance\run-02\dashboard-live-compact.png` 与 `dashboard-live-expanded.png`，未进入 Git。

## 8. 发布说明与用户故障排查

### 8.1 本次首发能力范围

- 支持并已实机验收：**Windows 个人 ChatGPT Plus 账户**，通过官方 **Codex App Server** 只读读取官方账户活动与用量日桶；官方账户活动独立统计，在 Dashboard 单独卡片展示，并明确标注「不计入现有总量」。
- 默认行为：官方账户功能**默认停用**，需用户在 Dashboard 主动启用；启用后可手动同步，并按默认 30 分钟间隔自动同步（失败退避与上限受现有服务逻辑约束）。
- 统计边界：官方账户数据独立存储于 `official-account`，不写入 `queue.jsonl`，不计入现有全部工具 Token 总量，不影响排行榜、成就、费用及设备统计。
- 隐私与只读边界：不读取/复制认证令牌、不调用生成/模型接口、不修改用户 Codex 登录状态、不自动修改 `~/.codex/.env` 或代理配置；官方数据仅本地保存，不跨设备自动合并。
- 不得对外宣称已支持：Business 工作空间、macOS、官方个人资料页精确对照、官方统计时区/刷新延迟、Work/Dot/子代理/纯云任务覆盖、跨设备账户身份统一或官方账本合并。

### 8.2 故障排查说明（保留）

若启用后同步失败、Dashboard 显示超时或无新数据，请依次检查：

1. **Codex 客户端与登录**：确认受支持的官方 Codex 客户端可正常登录并使用；不要向 TT-Plus 提供或粘贴令牌。TT-Plus 不修改登录状态。
2. **代理与 Codex 环境文件**：重点检查 `C:\Users\<用户>\.codex\.env` 是否残留失效的 `HTTP_PROXY`/`HTTPS_PROXY`，以及系统代理/网络连通性。此前 Windows 现役环境曾因该文件中的不可达代理导致官方客户端返回 `workspace routing discovery timed out`；将其修正为直连或有效代理后同步恢复。TT-Plus 不会自动修改该文件。
3. **超时预算观察项**：默认 `requestTimeoutMs=10000`、`usageTimeoutMs=15000`、`totalTimeoutMs=30000` 暂保持不变。健康环境下实测单次同步约 2.6–5.5 秒；若网络或官方客户端路由显著变慢，10 秒预算可能先触发 `timeout`（fail-closed，不伪造数据）。该问题已列为后续集成观察项，本轮未以延长超时宣称解决阻塞。
4. **客户端版本/协议**：当前 Windows 验证环境包含 npm CLI `0.165.0` 与 Desktop 内置 `0.178.0-alpha.5`；旧客户端不支持所需方法时服务会优雅降级为 `unsupported_client`，不会崩溃或调用非官方内部接口。
5. **重新启用/解绑与快照**：停用不会删除历史快照；解绑后当前视图清空但保留快照；重新绑定可恢复历史当前快照。若需要重新读取，请确认客户端登录/代理正常后再次手动同步。

## 9. 最终门禁与 CI 状态

| 门禁 | 冻结源码 HEAD `080d2bb44…` 状态 |
|---|---|
| GitHub CI | run `49960894141`：success（Dashboard build/Vitest/gates、Ubuntu Node 1/2 & 2/2、Windows Node 1/2 & 2/2、Windows package & .NET 等） |
| GitHub CodeQL | run `49960894333`：success |
| Security Admission | run `49960894199`：success |
| Labeler | run `49960894113`：success |
| 官方账户专项 | 本轮冻结候选最终复核：10 个测试文件 **90/90 通过**（`tests=90`、`fail=0`、`cancelled=0`、`skipped=0`，约 10.8 秒；仓库外 `official-account-tests-final.log`） |
| 安装包与 .NET | 本轮正式构建与 `verify-windows-package` 通过；`dotnet test` 155 通过 / 1 跳过 / 0 失败 |
| 本地快速门禁 | `npm run validate:fast` **11 项全部通过**；`npm run validate:docs`、`npm run validate:readme` 通过（文档提交后远端 CI/CodeQL/Security Admission 以 PR #35 最新 run 为准） |

本轮无源码变更；仅新增 `18-…报告.md`、脱敏证据与索引更新。PR #35 继续保持 Draft，不合并 `main`、不发布、不写生产云端。

## 10. 剩余研究事项归档与发布建议

### 10.1 剩余研究事项（不阻塞 Windows 个人账户首发）

- Business 工作空间实机认证、成员隔离与真实数据展示；
- macOS 实机客户端发现、进程启动/清理与界面验收；
- 官方个人资料页精确对照；
- 官方统计时区、日桶出现时间与刷新延迟；
- 真实历史修订样本（窗口扩展/缩短）；
- Work、Dot、子代理及纯云任务覆盖范围；
- 跨设备账户身份统一与官方账本合并；
- 10 秒 `requestTimeoutMs` 是否需要为 `account/read` 拆分独立预算（仅观察，不重新设计超时机制）。

以上事项均保留既有证据与说明，不将未实机验证能力宣传为已支持；后续如需推进，另立总控确认的阶段。

### 10.2 最终风险与建议

- **剩余风险**：
  1. 外部网络/代理/客户端更新变化可能导致官方客户端路由失败或协议变化，TT-Plus 以 fail-closed 处理，不伪造数据；
  2. 10 秒请求超时为已知观察边界；
  3. 候选对外版本仍为 `1.59.0`，与现役同版本不同构建元数据，正式发布标识需由总控/站主裁定；
  4. Business、macOS 等能力未实机验证，发布说明必须明确范围。
- **结项建议**：W06 工程候选、P1/P2、Windows 个人 Plus 真实同步与本次正式安装包隔离验收均已满足本轮最终门禁；建议总控与站主审阅本报告与证据后，决定是否合并 `main`、是否正式发布、对外版本号及现役安装版更新方案。本轮完成后停止研发，停在总控复审与站主最终授权点。