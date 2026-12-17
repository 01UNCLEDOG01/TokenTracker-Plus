# TT-OAI-V1｜v1.60.0 联合发布说明与正式结项报告（已脱敏）

状态：**v1.60.0 联合发布候选验收中**（正式发布回执与制品哈希在发布完成后补记于本报告末节）  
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

（推送后记录 Ubuntu/Windows CI、CodeQL、Security Admission 结果；最终发布前以合并后的 main 与 Tag 工作流复核。）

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

（正式合并 SHA、Tag、GitHub Release、权威安装包/便携包大小与 SHA-256、发布后回读与隔离安装验收、归档与清场回执在发布完成后补记。）