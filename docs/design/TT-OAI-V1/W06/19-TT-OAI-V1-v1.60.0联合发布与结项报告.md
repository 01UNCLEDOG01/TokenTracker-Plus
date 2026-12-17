# TT-OAI-V1｜v1.60.0 联合发布说明与正式结项报告（已脱敏）

状态：**v1.60.0 已正式发布，TT-OAI-V1 正式结项（2026-12-17 UTC）**  
统一承载：**TT-ENG-V1**（E3-D 工程架构升级及已合入主线加固）＋ **TT-QUWORK-V1**（QuWork 工具接入）＋ **TT-OAI-V1**（OpenAI 官方账户活动接入）  
发布范围：**Windows x64 客户端**（安装器 `TokenTracker-Setup.exe` 与便携包 `TokenTracker-win-x64.zip`）；本版本未在 Mac 实机构建或验收 macOS 制品，不宣称支持 Business 工作空间或 macOS 实机能力。

> 隔离与脱敏声明：本报告只记录公开版本号、源码提交、命令结果、合成 fixture 数值、制品文件名与 SHA-256。真实个人账户统计、真实快照、真实日志、真实截图与本地路径均保存在仓库外，未进入 Git 或公开 Release 说明。

## 1. 版本与改动范围

- 版本来源：根 `package.json` = `1.60.0`，经 `npm run sync-versions` 同步 `TokenTrackerWin/TokenTrackerWin.csproj`；`npm run validate:versions` 通过。
- TT-ENG-V1 E3-D：`src/lib/local-api.js` 按职责拆分至 `src/lib/local-api/{diagnostics,helpers,leaderboard,pets,projects,routes,sessions,skills,trends}.js`，新增 `test/local-api-e3d-behavioral-parity.test.js` 冻结请求行为对照；继承最新 `main` 已合入的 E4-B 迁移/安装/环境绕过加固，不改变既有 HTTP 路由与统计口径。
- TT-QUWORK-V1：新增独立 `quwork` 来源，复用 DSH v4 会话解析内核，独立游标、来源归属、会话与用量展示；不误归并至 DSH/WorkBuddy；未验证官方积分/额度接口，界面明确提示美元为牌价估算。
- TT-OAI-V1：新增独立 OpenAI 官方账户活动卡片与同步服务；默认停用、用户主动启用；仅通过本机已登录 Codex 客户端的官方 App Server 只读访问；官方数据写入独立 `official-account` 账本，不计入现有全部工具 Token 总量，不影响排行榜、成就、费用与设备统计；不读取/复制令牌、不调用付费模型、不修改 Codex 登录/认证/代理配置。已实机验证范围仅 **Windows 个人 ChatGPT Plus**。
- 主线集成：PR #35 合入最新 `main`（含 PR #24 E3-D、PR #27 TT-QUWORK-V1 及后续 E4 系列）；唯一内容冲突 `dashboard/src/content/copy.csv` 以加性方式保留官方账户 97 个键与 QuWork 2 个键，不覆盖任一侧；`src/commands/serve.js` 自动合并后同时保留官方账户服务挂载与主线 E4/QuWork 变更。

## 2. 三专项联合回归与门禁

### 2.1 主线集成与冲突解决

- 集成候选：在 PR #35 分支 `feat/tt-oai-v1-integration` 依次合入最新 `origin/main`（`6863a5729e39725cf3f55a4d59b6e459780f2dd9`、随后 `d38bcef40c745e49550ad8e6227d48884802b2d6`，含 PR #24 E3-D、PR #27 TT-QUWORK-V1、PR #37、PR #44 及 E4 系列），构建与隔离验收所用源码 SHA 为 `adcd7d41f4f2d0dce2ccdfd62331f9cb71bb587b`。完整继承最新主线治理规则、`test/quwork-w05-cloud-cross-device.test.js` 与 `test/vite-pet-api.test.js`。
- `dashboard/src/content/copy.csv` 唯一内容冲突：按加性方式同时保留官方账户全部键与 QuWork 新增 `usage.overview.quwork_notice_title` / `usage.overview.quwork_notice_body`，未覆盖任一侧。
- `src/commands/serve.js` 自动合并：构建、包验证、Dashboard 渲染及隔离安装验收均验证官方账户挂载与主线 QuWork 行为同时生效。
- 工具真值保持 60 款；`validate:about`、`validate:readme`、`validate:docs`、`validate:fast` 全部通过。

### 2.2 本地定向回归与文档/安全门禁（系统 Node v24.19.0）

- 三专项联合定向测试（官方账户 11 个测试文件、QuWork 3 个测试文件、E3-D 行为等价、DSH 解析、Vite API 初始化）：**15 个文件，tests 147 / pass 147 / fail 0 / skipped 0**（含主线新增 `test/quwork-w05-cloud-cross-device.test.js` 与 `test/vite-pet-api.test.js`）。
- 文档与版本门禁：
  - `validate:copy`：`Copy registry ok: 2474 entries, 1950 keys used`（exit 0）；
  - `validate:versions`：`All managed versions match v1.60.0`；
  - `validate:fast`：11 项全部通过（含 `validate:about`）；
  - `validate:docs`：`Doc facts ok: 92 guide rows, 74 badges / 20 titles / 95 perks`；
  - `validate:readme`：READMEs in sync with code truth；
  - `validate:about`：`Code truth: 60 tools, 37 limits, 95 perks, 74 badges`，GitHub About 同步 PASSED。
- Windows .NET（`dotnet test TokenTrackerWin.Tests/TokenTrackerWin.Tests.csproj --configuration Release`）：**共 156，通过 155，跳过 1（SymlinkDoesNotOverwriteItsTarget，平台守卫），失败 0**。
- 本机完整回归记录（受本机高负载与 Windows `fs.symlinkSync` EBADF 限制，不作为功能红）：`npm run test:all` tests 5655 / pass 5588 / fail 5（均为 symlink EBADF 或本机 15–240 秒硬超时，无产品断言失败）/ skipped 51 / cancelled 11；受影响超时文件单进程系统 Node 复跑 tests 54 / pass 49 / fail 0 / skipped 5；Dashboard 全量 Tests 1572 / pass 1570，2 例仅因本机 5 秒/30 秒超时，单文件复跑通过（PerksPage 例 6034ms，需临时 `--testTimeout=30000`）。最终以 GitHub Ubuntu/Windows CI 结果为准。

### 2.3 联合候选安装包构建与隔离验收（构建自 `adcd7d41f`）

- 构建链：Dashboard PET 生产构建 → `bundle-node.ps1`（内嵌 Node v22.22.2 + 生产依赖）→ `dotnet publish -c Release -r win-x64 --self-contained true` → 暂存 `EmbeddedServer` → `verify-windows-package.cjs`（`sourceSha=adcd7d41f4f2d0dce2ccdfd62331f9cb71bb587b`、`version=1.60.0`、`matchedInputs=817`、`packageFiles=1442`）→ 便携 zip → Inno Setup 6。
- `TokenTracker-plus-Setup-v1.60.0.exe`：90,025,060 字节，SHA-256 `3f2ce0672aafeb9b224f169034b692ab7093482b36ffd1681cb55bf41fd1646e`。
- `TokenTracker-win-x64-v1.60.0.zip`：124,850,956 字节，SHA-256 `3a434f5d6b5a264a5005de904f8819bc5c58d24b740ca39cc3d076ae7b0ee0a3`。
- 隔离安装验收 `run-03`（`ACCEPTANCE_OK`，基线为已验收 v1.59.0 安装包 SHA-256 `1795005d…fa798`；合成 fixture；现役生产 exe 哈希前后未变）：
  1. 隔离目录安装 v1.59.0（ProductVersion `1.59.0+080d2bb44…`），再原位升级 v1.60.0（`1.60.0+adcd7d41f…`）。
  2. 升级前后 3 行合成 fixture 的 summary SHA-256 均为 `baeeda935bd43d974a45d3382662d76215fb83334c61b896716107f6cd8c68b4`（总 Token 7500、billable 6600、USD 0.036025）；`queue.jsonl` 与旧官方快照哈希不变。
  3. 非法目标目录升级注入失败：安装器 exit 4，既有 v1.60.0 exe 哈希与版本不变。
  4. 真实 Windows 个人 ChatGPT Plus 官方账户全链：W05-R1 旧账本迁移成功（安装身份锚生成、默认停用、旧解绑保留）；启用后迁移完成、读取 plan=`plus` / account=`chatgpt` / data_state=`complete`、32 个日桶；两次手动同步均 `duplicate`（4.9s / 6.4s）；30 分钟自动配置及重启后自动同步触发（19.4s，last_reason=`auto`）；停用重启不丢快照；解绑后 `has_current=false`，重新绑定恢复 `has_current=true`；删除 head 后从快照恢复成功；官方同步前后主账本 summary 完全一致、`queue.jsonl` 未变、官方目录无 `queue` 文件。
  5. 真实官方快照 Dashboard 像素渲染：标题、指标、最新桶、峰值、来源区、隔离说明、停用按钮均可见，无控制台错误，页面未混入合成主账本总量。
  6. 候选包内嵌运行时 QuWork 采集：冻结样本 2 个桶、总 Token 17,606,073、119 会话；二次同步幂等；无 DSH/WorkBuddy 污染；包内 local API summary 总计一致；Dashboard 展开 QuWork 卡片后可见「QuWork 实际扣费未公开」与 17.6M，无控制台错误。
  7. 原位回退 v1.59.0：官方账户接口返回 501（旧版无该能力），历史快照全部保留、合成 summary 与 queue 哈希不变；再次升级 v1.60.0 后账本仍通过校验。
  8. 新空 profile 启动冒烟：官方账户默认 `enabled=false` / `has_current=false`，`GET /`、`/api/local-auth`、summary、official API 均 200，未读取真实 profile 路径。
- 全程未停止、覆盖或写入现役生产安装版（`D:\TokenTrackerPlus\app\TokenTracker.exe` SHA-256 `e696f10bcc6e96e90ca11d5e0aa9bc91b3146c6cd3cbb7fd2a09a11bff0c02f1` 前后一致）；未读取或复制 Codex 令牌，未调用付费模型。

### 2.4 远端 CI 与安全门禁

- PR #35 候选 HEAD `4307afb38819c56442ec375a4a2839c59dc0bd7e`：
  - CI run `50097378495`：completed/success（Ubuntu Node 1/2、2/2；Windows Node 1/2、2/2；Windows package & .NET；Dashboard build/Vitest/gates；CI Admission Summary 全部成功；Labeler 成功）；
  - CodeQL run `50097378513`：completed/success；
  - Security Admission run `50097378550`：completed/success。
- PR #35 已于 2026-12-17T16:17:49Z 合并入 `main`，merge commit `1d0602a114172c4afcb06c97ab0c521b1a335a3a`。
- 合并后 `main` 提交 `1d0602a114172c4afcb06c97ab0c521b1a335a3a`：
  - CI run `50098967584`：completed/success（含 Windows bundled Node suite 1/2、2/2 及 CI Admission Summary）；
  - CodeQL run `50098967602`：completed/success。
- GitHub Release 工作流 run `50101534843`（`workflow_dispatch`，ref `v1.60.0`，`expected_sha=1d0602a114172c4afcb06c97ab0c521b1a335a3a`）：completed/success；标签与 CI 校验、Dashboard 构建、Windows 打包、.NET 测试、安装器构建、草稿资产上传均成功。

## 3. 发布说明（用户面）

### 3.1 本次新增与升级

- **OpenAI 官方账户活动（默认停用）**：在 Dashboard 主动启用后，TokenTracker Plus 通过官方 Codex App Server 只读读取当前已登录个人 ChatGPT 账户的官方活动与用量日桶，并在独立卡片展示；默认每 30 分钟自动同步，也可手动同步。数据独立保存，不并入原有工具总量与统计。当前仅 Windows 个人 ChatGPT Plus 已实机验证；Business、macOS 实机及官方个人资料页逐项对照等未验证能力不在此版本保障范围内。
- **QuWork 工具接入**：自动发现 QuWork 本地 DSH v4 会话用量日志，作为独立 `quwork` 来源采集与会话/用量展示，不重复计入 DSH 或 WorkBuddy；美元数字为模型牌价估算，不代表 QuWork 积分扣费。
- **工程架构升级**：本地 API 模块化拆分并固化行为对照测试；继承最新主线迁移生成与安装门禁加固。既有工具数保持 60 款，既有配置、历史账本、采集与 Dashboard 统计口径保持等价。

### 3.2 用户故障排查说明

若启用官方账户活动后同步失败、Dashboard 显示超时或无新数据，请依次检查：

1. **Codex 客户端与登录**：确认受支持的官方 Codex 客户端可正常登录并使用；不要向 TT-Plus 提供或粘贴令牌，TT-Plus 不会修改 Codex 登录状态。
2. **代理与 Codex 环境文件**：重点检查 `C:\Users\<用户>\.codex\.env` 是否残留失效的 `HTTP_PROXY`/`HTTPS_PROXY`，以及系统代理/网络连通性。此前 Windows 现役环境曾因该文件中的不可达代理导致官方客户端返回 `workspace routing discovery timed out`；修正为直连或有效代理后同步恢复。TT-Plus 不会自动修改该文件。
3. **超时预算观察项**：默认请求超时为 `requestTimeoutMs=10000`、用量读取 `usageTimeoutMs=15000`、总预算 `totalTimeoutMs=30000`，本版本保持不变。健康环境实测单次同步约 2.6–5.5 秒；网络或官方客户端路由显著变慢时可能先触发超时（fail-closed，不伪造数据）。
4. **客户端版本与协议**：旧客户端不支持所需方法时服务会优雅降级为 `unsupported_client`，不会崩溃或调用非官方内部接口。
5. **停用、解绑与历史快照**：停用不会删除历史快照；解绑后当前视图清空但保留快照；重新绑定可恢复历史当前快照。
6. **QuWork 展示口径**：QuWork Token 来自其本地会话日志；本地不提供官方积分余额/扣费接口，卡片中的美元金额为按模型牌价估算，不代表 QuWork 积分账单。

## 4. 剩余研究事项与发布限制

以下事项不阻塞 Windows 个人账户功能发布，继续保留为未验证/后续研究范围，不得宣传为已经支持：

- Business 工作空间实机认证及成员隔离；
- macOS 实机验收与 macOS 制品构建；
- 官方个人资料页精确对照；
- 官方统计时区与刷新延迟；
- 真实历史修订样本；
- Work、Dot、子代理及纯云任务覆盖；
- 跨设备账户身份统一与官方账本合并；
- 默认 10 秒 `requestTimeoutMs` 是否针对 `account/read` 拆分独立超时预算（仅观察项）。

## 5. 正式发布回执

- 实际合并 SHA：`1d0602a114172c4afcb06c97ab0c521b1a335a3a`（PR #35 已于 2026-12-17T16:17:49Z 合并入 `main`：https://github.com/01UNCLEDOG01/TokenTracker-Plus/pull/35 ）。
- 正式 Tag：`v1.60.0`（annotated tag，目标提交 `1d0602a114172c4afcb06c97ab0c521b1a335a3a`）。
- 正式 GitHub Release：https://github.com/01UNCLEDOG01/TokenTracker-Plus/releases/tag/v1.60.0 （publishedAt `2026-12-17T16:40:39Z`，draft=false，latest=true）。
- 权威发布制品（由 `release Windows` 工作流从 `v1.60.0` 标签构建并上传，源提交 `1d0602a1`）：
  - `TokenTracker-Setup.exe` — 90,020,000 字节 — SHA-256 `ecdcad85094222609ecabd5c253b7a97560b301d4b4fbc24f18f05602f7a6bf1`；
  - `TokenTracker-win-x64.zip` — 124,850,578 字节 — SHA-256 `c6e6f0e73c3a35d10c3db4d10d97146674d470d271b36a70ce102f926ab166e4`；
  - `SHA256SUMS` — 182 字节 — SHA-256 `f691ba0dcf0d39828dae9abd8963fa99b27bd79e466912d89945674af1729704`。
- 发布后制品回读与完整性：
  - 草稿阶段下载三件资产，本地 SHA-256 与 `SHA256SUMS` 两行一一匹配，也与 GitHub API `digest` 一致；发布后 API 再次回读 `draft=false`、`latest=true`，三件资产名称、大小与 digest 未变。
  - 便携 zip 解包校验通过：共 1442 个文件，`TokenTracker.exe` ProductVersion `1.60.0+1d0602a114172c4afcb06c97ab0c521b1a335a3a`，内嵌 `package.json` 版本 `1.60.0`，`node.exe`、`tracker.js`、Dashboard `index.html` 均存在。
- 权威安装包发布后隔离验收（`run-04-authoritative`，`ACCEPTANCE_OK`，测试对象为下载得到的 `TokenTracker-Setup.exe`，SHA-256 `ecdcad85…a6bf1`）：
  - 隔离目录安装 v1.59.0 后原位升级 v1.60.0，升级后 ProductVersion `1.60.0+1d0602a114172c4afcb06c97ab0c521b1a335a3a`；
  - 升级前后合成 fixture summary SHA-256 一致（`baeeda93…c68b4`），3 行总 Token 7500；非法目标安装失败注入 exit 4，既有安装未变；
  - 真实 Windows 个人 ChatGPT Plus：迁移成功，启用后 `plan=plus / account=chatgpt / data_state=complete / 32` 日桶；两次手动同步均 `duplicate`；自动重启触发（18.6s）；停用重启保留快照；解绑 `has_current=false`，重新绑定恢复 `has_current=true`；快照恢复重建 head；主账本 summary 与 `queue.jsonl` 未受污染；
  - Dashboard 真实官方快照渲染：标题、指标、最新桶、峰值、来源区、隔离说明、停用按钮可见，无控制台错误；
  - QuWork 包内采集：2 桶 / 总 Token 17,606,073 / 119 会话，二次同步幂等，无 DSH/WorkBuddy 污染；Dashboard 展开 QuWork 卡片可见「QuWork 实际扣费未公开」及 17.6M，无控制台错误；
  - 原位回退 v1.59.0：历史快照完整保留、合成 summary 与 queue 哈希不变；再次升级 v1.60.0 通过账本校验；
  - 新 profile 启动冒烟：官方账户默认停用、无当前快照，未暴露真实 profile 路径；现役生产 `TokenTracker.exe` SHA-256 `e696f10b…0c02f1` 前后一致，未停止或覆盖。
- 归档与清场：
  - 研发与验收资产归档于仓库外私有目录 `D:\TokenTrackerPlus\TT-OAI-V1-W06\v1.60.0-release\archive`（含本报告副本、发布回执、候选与权威安装包验收摘要、QuWork 采集回执、剩余研究事项及文件 SHA-256 清单）；真实个人账户截图、完整原始日志与合成 fixture 仅保留在仓库外隔离验收目录，未进入 Git 或公开 Release。
  - 清场完成：临时调试脚本与 zip 解包检查目录已移除；PR 工作树无敏感/未跟踪文件；HKCU 卸载注册表键恢复为发布前备份；未读取或复制任何 Codex 令牌，未调用付费模型，未修改 `.codex/.env`、登录状态或生产账本；生产安装目录未被写入。
- 结论：**PR #35 合并、CI/CodeQL/Security Admission、v1.60.0 正式发布、发布后制品回读及隔离安装验收全部完成；TT-OAI-V1 正式结项。** 第 4 节所列未实机验证事项保持研究/限制状态，不构成本次 Windows 个人 ChatGPT Plus 功能的已支持承诺。