# 17-W06｜Windows 现役 Codex 同步阻塞专项排查与 PR #35 实机验收报告

日期：2026-12-17  
分支：`feat/tt-oai-v1-integration`（Draft PR #35，目标 `main`，未合并、未发布）  
源码冻结 HEAD：`19e02a9c985b9ca385f30778ff4ecac7f1e16aae`（本轮未修改产品源码；仅追加诊断与验收归档文档/脱敏证据）  
范围：在 Windows 现役环境复核 W01/W05/W05-R1 成功读取与 W06 失败的运行条件，确认 `account/read` 的 `workspace routing discovery timed out` 真实成因，并用冻结 W06 候选完成真实账户端到端同步验收；不新建研究阶段，不扩大需求，不合并 `main`，不发布，不写生产云端，不修改现有 Codex 账本，不读取或复制令牌，不调用付费生成任务。

## 1. 结论摘要

- **真实根因已定位**：不是官方账号服务整体故障，也不是 cwd（工作目录）问题或 W06 协议调用错误。根因是本机官方 Codex 运行时文件 `C:\Users\Administrator\.codex\.env` 中的 `HTTP_PROXY`/`HTTPS_PROXY` 曾指向一个不可达的本地代理；独立 App Server 继承/加载该代理后，`account/read` 的工作空间路由发现失败（旧环境约 15.6–17.7 秒后返回 JSON-RPC `-32603 workspace routing discovery timed out`）。
- **现场状态变化已核实**：该 `.env` 的本地修改时间为 `09:54:50`，旧代理配置已转入备份文件 `.env.bak-20261217-deadproxy`，当前 `.env` 仅保留 `NO_PROXY`；Codex Desktop 于 `09:55:10` 重启（当前进程均为重启后实例）。本轮未修改该文件、未修改登录状态。
- **因果复核**：同一 npm CLI `0.165.0`、同一 cwd 下，仅注入失效回环代理环境变量即可稳定复现官方客户端 `initialize` 阶段 `-32603 workspace routing discovery failed`（约 12.96 秒）；不注入代理时约 3–5 秒成功。cwd 对照（repo、worktree、home、temp、原失败目录 `TT-OAI-V1-W06`）在代理修正后全部成功，cwd 假设已被否决。
- **Windows 现役环境真实同步已恢复并验收通过**：npm CLI `0.165.0` 与 Desktop 内置 `0.178.0-alpha.5` 通过冻结 W06 正式同步服务均成功返回 `plus` 账户最新官方数据（日桶窗口内数据完整、存在最新日桶；具体日期与数量仅仓库外记录，`data_state=complete`、`stale=false`）；正式本地 API、连续 3 次同步、自动同步与 Dashboard 实机渲染均通过。
- **剩余 ENV 不再包含 Windows 实时同步**：仍剩 Business 工作空间认证与成员隔离实机、macOS 实机、官方个人资料页精确对照、官方统计时区/刷新延迟/历史修订样本等。PR #35 维持 Draft 并交总控复审。

## 2. 现役环境与前期结论复盘

| 项目 | 核实结果 |
|---|---|
| 现役 Codex Desktop | app `26.1212.5555.0`，内置 `codex.exe` 路径 `...\OpenAI\Codex\bin\b6ef3cf5d06b3608\codex.exe`，版本 `0.178.0-alpha.5` |
| npm CLI 客户端 | 全局 npm 包内置 vendor 二进制，版本 `0.165.0`，Discovery source `npm-global-vendor` |
| 现役启动方式 | Desktop 主进程启动独立 App Server：`codex.exe ... app-server ...`；本轮只读观察，不干扰其运行 |
| 账号状态 | 官方只读探针返回 `accountType=chatgpt`、`planType=plus`；未切换 Business，未修改登录 |
| 前期 `codex doctor --json` | 当时报告 `network.provider_reachability` 超时、WebSocket 超时，与当时失效代理状态一致；移除代理后独立只读探针恢复正常 |
| 前期结论修正 | 16 号报告第 2 节把当时现象归为外部官方服务/工作空间路由 ENV；经本轮专项排查，实际触发点是本机 Codex `.env` 失效代理，已在本报告更正；16 号报告保留为当时现场记录 |

### 2.1 cwd 假设排除

冻结候选直接只读探针与 `AppServerClient` 在代理修正后，从以下 cwd 均成功：

- `D:\TokenTrackerPlus\repo`（Git 主检出根）
- `D:\TokenTrackerPlus\worktrees\tt-oai-v1-integration`（Git worktree 根）
- `C:\Users\Administrator`（用户 home）
- `%TEMP%\tt-oai-cwd-probe`（临时目录）
- `D:\TokenTrackerPlus\TT-OAI-V1-W06`（前期失败目录；修正后实测 3.02 秒成功）

因此前期“仅 repo/worktree 成功、非 Git 目录失败”的观察与 `.env` 修正时间重合，属于时间混杂，不能归因于 cwd 或 Git 工作空间；本轮未为此修改正式服务的 cwd 处理。

## 3. 根因确认与因果对照

### 3.1 现场配置证据（仅非敏感结构）

- 当前 `C:\Users\Administrator\.codex\.env` 仅存在 `NO_PROXY` 键，长度 23；无 `HTTP_PROXY`/`HTTPS_PROXY`。
- 同目录存在备份文件 `.env.bak-20261217-deadproxy`，其中包含 `HTTP_PROXY`、`HTTPS_PROXY` 两个键（值指向一个不可达的私网代理端点），`NO_PROXY` 键同步存在。
- 系统代理关闭（`ProxyEnable=0`），WinHTTP 直连；当前终端进程无 `HTTP_PROXY/HTTPS_PROXY/ALL_PROXY`。
- 未读取或输出令牌、认证文件或敏感凭据；仅检查键名、长度、修改时间与网络端点类型。

### 3.2 受控复现（红）与正常对照（绿）

| 条件 | 客户端 | cwd | 结果 |
|---|---|---|---|
| 冻结候选 `AppServerClient` 只读序列 | npm CLI `0.165.0` | `D:\TokenTrackerPlus\repo` | 约 4.2 秒成功，官方 `plus` 数据正常返回 |
| 同上 | Desktop `0.178.0-alpha.5` | `D:\TokenTrackerPlus\repo` | 约 4.72 秒成功，返回一致官方数据 |
| 同一客户端，子进程环境注入失效回环代理 `HTTP_PROXY/HTTPS_PROXY/ALL_PROXY=http://127.0.0.1:9` | npm CLI `0.165.0` | `D:\TokenTrackerPlus\repo` | 约 12.96 秒后在 `initialize` 阶段返回 JSON-RPC `-32603`，非敏感消息类别 `workspace routing discovery failed`；`initialize_failed` |
| 不注入失效代理（正常子进程环境） | npm CLI `0.165.0` | `D:\TokenTrackerPlus\repo` | 约 4 秒成功完成 `initialize -> account/read -> account/usage/read -> account/read:confirm` |

- 旧现场失效代理为私网地址，连接表现为超时（约 15.6–17.7 秒，消息 `workspace routing discovery timed out`）；受控失效回环代理连接立即被拒绝（约 13 秒，消息 `workspace routing discovery failed`）。两者均发生在官方客户端工作空间路由发现阶段，证明该类错误由代理路径故障触发，而非 `account/usage/read` 方法或 W06 adapter 逻辑错误。
- 官方只读依赖链已核实：`initialize` 后必须先 `account/read` 完成身份/工作空间路由，再 `account/usage/read`；W06 追加的 `account/read:confirm` 用于身份一致性确认。代理失效时官方客户端在 `initialize`/路由发现阶段即失败，尚未进入 usage 读取，因此表现为前期同步超时或错误，而不是数据解析失败。

### 3.3 10 秒请求超时观察

- 冻结 W06 默认 `requestTimeoutMs=10000`、`usageTimeoutMs=15000`、`totalTimeoutMs=30000`。在不注入失效代理的正常路径下：
  - 直接只读探针：约 3.0–5.4 秒完成；
  - 正式服务与正式 API 单次同步：约 2.6–5.5 秒（本轮实测 `enable+sync` 4.05 秒，连续同步 4.14/2.62/3.30 秒，自动同步首轮 4.63 秒）；
  - 历史 W05 成功样本曾出现 9.187 秒，接近 10 秒边界。
- 结论：10 秒预算在 Windows 现役健康环境下可稳定完成真实读取；代理失效时官方客户端自身需约 13–17 秒返回错误，W06 会在 10 秒先触发 `timeout`。这是错误透出边界的次生现象，不是阻塞根因；本轮未修改超时机制、未以延长超时宣称恢复同步。**保留为最终集成观察项**：若后续跨环境出现接近 10 秒的合法慢响应，建议总控评估为 `account/read` 单独设置合理预算，同时保持重试次数、总耗时与进程资源有界。

## 4. 冻结候选正式实机验收

验收对象为冻结 W06 源码（`19e02a9c985b9ca385f30778ff4ecac7f1e16aae`），全部使用仓库外隔离数据目录，原始快照与身份字段不进入 Git。执行时 cwd 为 `D:\TokenTrackerPlus\TT-OAI-V1-W06`，验证服务不依赖 repo/worktree cwd。

### 4.1 正式同步服务真实调用（默认超时）

执行 `D:\TokenTrackerPlus\TT-OAI-V1-W06\run-w06-real.cjs`，分别选择 npm/desktop：

| 偏好 | 客户端版本 | 结果 | 用时 | 账户/数据状态 |
|---|---|---|---:|---|
| `npm` | `0.165.0` | `ok=true`, `status=current`, `discarded=false` | 3000 ms | `account_type=chatgpt`, `plan_type=plus`, 日桶窗口完整（数量/日期仅仓库外）, `data_state=complete`, `stale=false` |
| `desktop` | `0.178.0-alpha.5` | `ok=true`, `status=current`, `discarded=false` | 3212 ms | 同上 |

均通过 `enable -> syncNow` 写入隔离账本，随后 `disable=true`、`shutdown_complete=true`。

### 4.2 正式本地 API 全链路、连续读取与自动同步

执行 `D:\TokenTrackerPlus\TT-OAI-V1-W06\run-w06-final-acceptance.cjs`：

- **初始状态**：`GET /functions/tokentracker-official-account` 返回 `enabled=false`、`current=null`（默认停用，未采集）。
- **启用并同步**：携带本地认证 token 向正式 API POST `{action:"enable", sync:true}`，HTTP 200、`ok=true`；同步结果 `result.ok=true`、`status=current`、`discarded=false`；耗时 4051 ms，返回当前官方快照，最新日桶存在（具体日期与数量仅仓库外）。
- **连续读取**：随后连续 3 次 POST `{action:"sync", forceDiscovery:false}`：

| 轮次 | HTTP/结果 | 用时 | headChanged | 数据状态 | 最新日桶 |
|---:|---|---:|---|---|---|
| 1 | 200 / ok=true (`duplicate`) | 4135 ms | false | complete / stale=false | 最新日桶存在 |
| 2 | 200 / ok=true (`duplicate`) | 2616 ms | false | complete / stale=false | 最新日桶存在 |
| 3 | 200 / ok=true (`duplicate`) | 3296 ms | false | complete / stale=false | 最新日桶存在 |

  连续读取未产生重复修订（官方数据未变化，账本正确去重，revision_count 保持 1），最终 GET 返回 `has_current=true`、`stale=false`、`data_state=complete`；随后 `disable` 成功，服务关闭。
- **自动同步**：使用隔离数据目录与加速测试参数 `autoSyncIntervalMs=2500`、`autoStartDelayMs=300`（仅测试计时加速，未改生产默认 1800000 ms）：
  - 首次自动同步：`enable` 后约 4.63 秒完成，`last_reason=auto`、`last_sync_result.ok=true`，返回完整日桶窗口与最新日桶（具体日期/数量仅仓库外）；
  - 第二次自动同步：距首次尝试约 5.53 秒再次完成，`last_reason=auto`、`last_sync_result.ok=true`，数据状态仍为 complete；
  - 验证自动定时循环可重复成功；`disable + shutdown` 正常。

### 4.3 Dashboard 实机展示

使用冻结 Dashboard 构建产物与正式本地 API，读取隔离真实快照（仅显示副本启用，不启动同步定时器、不派生 Codex 子进程），系统 Edge/Playwright 真实渲染：

- 标题 `OpenAI 官方账户活动` 可见，`官方累计 Token`、`最新日桶`、`单日峰值` 可见，页面渲染出最新日桶日期（DOM 校验与隔离快照一致，具体日期仅仓库外记录），加载占位消失；
- 展开明细后 `官方每日 Token 趋势`、`数据来源与边界`、`不计入现有总量` 隔离说明、`停用采集` 按钮可见；
- `consoleErrors=0`；真实截图仅保存在仓库外 `evidence/w06-live-real-ui-{compact,expanded,full-integer}.png`，未提交 Git。

**当前是否可以稳定读取最新官方账户数据：可以（Windows 现役本机环境，代理配置正常时）。** 已有冻结候选正式服务、正式本地 API、连续读取、自动同步与 Dashboard 展示证据；不代表 Business、macOS 或所有外部网络环境均已验收。

## 5. 回归与门禁证据

本轮未修改产品源码、测试、Dashboard、超时或账本逻辑，仅追加文档与证据：

- 官方账户专项：`test/official-account*.test.js` 共 10 个测试文件 **90/90 通过**（`evidence/windows-final-official-account-tests.log`）；既有 P2 红绿对照日志保持有效（`evidence/p2-red-green-red.log` / `p2-red-green-green.log`）。
- `npm run validate:fast`：**11 项全部通过**（`evidence/windows-final-validate-fast.log`）。
- 冻结候选原有远端 CI、CodeQL、Security Admission 结果仍为通过（PR #35 当前 Draft；本次文档提交推送后以 GitHub 最新 run 为准）。
- 未合并 `main`、未发布、未写生产云端、未修改现有 Codex 账本或生产用量数据库、未读取/复制令牌、未修改登录状态、未切换 Business、未调用付费生成任务。

## 6. 剩余 ENV 与发布风险建议

### 6.1 剩余 ENV

- Business 工作空间认证、成员隔离与真实 Business 数据展示（未获授权切换，未测试）；
- macOS 真实客户端环境对照与验收（无可用已授权 Mac，降为可选/后续独立阶段）；
- 官方个人资料页与官方账户数据的精确对照、统计时区/日桶出现时间/刷新延迟、真实历史修订（窗口扩展/缩短）样本；
- Work、Dot、子代理及纯云任务覆盖，安装包交互式升级/回退实机（远端 Windows package & .NET CI 已通过）。

### 6.2 发布风险与建议

- **发布风险**：
  1. 本机官方 Codex 若再次配置失效代理或异常网络，官方客户端仍会在 `account/read` 路由发现阶段失败；W06 当前以 `timeout` 等类别 fail-closed，不会伪造数据，但需要在排障时检查 `~/.codex/.env` 与网络代理，不要误判为 TT-Plus 代码缺陷；
  2. 10 秒 `requestTimeoutMs` 在健康环境有约 2–7 秒裕量，但历史曾接近 10 秒，属于需持续观察的集成边界；
  3. Business 与 macOS 尚未实机验收，官方协议/统计口径仍可能在未来客户端更新后变化；产品继续默认停用，需用户显式启用。
- **建议**：PR #35 继续保持 Draft，不合并 `main`、不正式发布；将本报告与冻结候选 HEAD `19e02a9c985b9ca385f30778ff4ecac7f1e16aae` 提交总控复审，由总控与站主决定最终发布；若进入发布阶段，建议同时确认 `~/.codex/.env`/代理前置检查与失败提示文案，不把本轮 Windows 验收扩大解释为 Business/macOS 已通过。