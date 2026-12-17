# TT-OAI-V1｜W06 正式产品集成研发｜联合回执与证据索引

日期：2026-12-17  
仓库：`01UNCLEDOG01/TokenTracker-Plus`  
分支：`feat/tt-oai-v1-integration`（独立 worktree `D:\TokenTrackerPlus\worktrees\tt-oai-v1-integration`）  
集成基线：W06 开工 `origin/main` = `6bc84ccb705e998d7dbcd9b14b75d84f352e3733`；继承 W05-R1 冻结候选 `b862a9abe376ee178152651b0b7055c07a090f63`（合并提交 `2a4a3c29580b952cacf643b740721bc83373c878`）  
源码冻结提交：`efecfd8dd20ba904649bf36f9b08fa3cb16772c2`（W06 初版，相对集成基线 18 files, +4009/−77）；PR #35 复审补正提交：`f21e758186e9e97d4f4edfeadf3928d125f33a8d`（3 files, +593/−31）；PR #35 最终收口 P2 补正提交：`d7b34b058c1a67a299977de02b88ad5d5354f9d3`（4 files, +330/−4：安全白名单错误码修复与全链路测试）  
文档归档提交 / 分支候选 HEAD：本联合回执所在提交（紧随源码冻结提交；分支 `feat/tt-oai-v1-integration` HEAD，完整 SHA 由仓库外最终回执与交付回复记录）  
Draft PR：#35 https://github.com/01UNCLEDOG01/TokenTracker-Plus/pull/35（Draft，目标 `main`，不合并）

> 隔离声明：真实个人 Plus 原始统计、原始快照、身份信息、真实运行回执与真实截图均保存在本机仓库外 `D:\TokenTrackerPlus\TT-OAI-V1-W06\`，未进入 Git、未写入 `docs/`、未写入最终交付正文。本目录归档的 Dashboard 截图均为合成数据。本轮未合并 `main`、未发布版本、未写入生产云端、未修改现有本地生产用量数据库与统计口径、未修改用户 Codex 登录状态、未读取或上传认证令牌、未调用生成任务。

> **PR #35 总控独立复审补正**：审查基线 `2ec749a3f531a62fdc61b270882c06e8bbba8f14` → 补正提交 `f21e758186e9e97d4f4edfeadf3928d125f33a8d`（P1-01 安装身份持久化失败 fail-closed；P1-02 跨进程停用/解绑后迟到同步持锁拒绝）。新增测试 red 0/4 → green 5/5，官方账户专项 87/87 通过，详见 `15-W06-PR35总控复审补正报告.md` 与 `evidence/pr35-remediation-{red,green}.log`。

> **PR #35 最终发布前收口（历史记录）**：P1 复审基线 `fd568fb1119c1082a0ab71727176c8a77ad242b8` → P2 源码提交 `d7b34b058c1a67a299977de02b88ad5d5354f9d3`。P2 安全白名单修复使 `INSTALLATION_ANCHOR_PERSIST_FAILED` 经 adapter → sync-service → 正式 API 完整保留且不泄露任意系统错误内容；P2 红 0/2 → 绿 3/3，官方账户专项 90/90 通过，`validate:fast` 11 项通过。真实同步阻塞只读诊断确认两个官方客户端均在 `account/read` 返回 JSON-RPC `-32603 workspace routing discovery timed out`（ENV `ENV-W06-LIVE-SYNC-WORKSPACE-ROUTING`），详见 `16-W06-PR35最终收口P2修复与真实同步阻塞诊断报告.md` 与 `evidence/p2-*`；补正后停在总控与站主最终发布裁定点。

> **Windows 现役 Codex 同步阻塞专项排查与实机验收（2026-12-17，历史结论）**：根因已定位为本机 `C:\Users\Administrator\.codex\.env` 曾配置失效本地代理（`HTTP_PROXY`/`HTTPS_PROXY`），非官方服务故障、非 cwd、非 W06 适配器缺陷；现场该 `.env` 已修正为仅 `NO_PROXY` 并于 `09:55:10` 重启 Codex Desktop。受控注入失效回环代理可复现官方客户端 `initialize` 阶段 `-32603 workspace routing discovery failed`；移除后冻结 W06 候选从多个 cwd 均成功。已用冻结候选完成正式服务双客户端真实同步、正式本地 API 启用/连续 3 次读取/停用、加速自动同步 2 轮及 Dashboard Edge/Playwright 真实渲染（`consoleErrors=0`），读取到 `plus` 最新日桶窗口（最新日桶存在，具体日期与数量仅仓库外记录；`data_state=complete`、`stale=false`）。官方账户专项 90/90、`validate:fast` 11/11 通过；详见 `17-W06-Windows现役Codex同步阻塞专项排查与实机验收报告.md` 与 `evidence/windows-final-*`。**当前 Windows 现役环境可稳定读取最新官方账户数据；剩余 ENV 不再包含 Windows 实时同步。** PR #35 保持 Draft，待总控复审与站主最终裁定。

> **最终发布候选安装包验收（2026-12-17，最新结论）**：以冻结候选 `080d2bb446af8dd95bc8263a9ca9b35f3eeb8bf5` 按正式规范构建 Windows 安装包 `TokenTracker-plus-Setup-v1.59.0.exe`（`90,018,111` 字节，SHA256 `1795005d648b72494c550204d98d8d01bb8c100bca1c7d2b2abfcd91a19fa798`；包核验 `matchedInputs=804`、`packageFiles=1429`；.NET 155 通过/1 跳过/0 失败），并在外部隔离目录使用合成 fixture + 真实 Windows 个人 Plus 账户完成 v1.58.0 安装 → 非法目标失败注入 → 升级候选 → 既有统计等价 → 官方账户默认停用/启用同步/连续读取/自动同步/停用/解绑/重启/快照恢复 → Dashboard 实机渲染 → 回退 v1.58.0 → 再升级候选；现役安装版与真实账本未被触碰，临时卸载注册表键已还原。详见 `18-W06-Windows正式安装包验收与发布候选报告.md` 与 `evidence/final-installer-acceptance-summary.json`。**Windows 个人 ChatGPT Plus 发布候选验收通过；Business、macOS 等仍为剩余 ENV；PR #35 保持 Draft，不合并、不发布，等待总控与站主最终裁定。**
## 1. 任务执行总览

| 任务 | 状态 | 证据 |
| --- | --- | --- |
| W06-A 基线与依赖恢复 | 完成 | `01-W06-A基线核验与依赖恢复报告.md`；`root-npm-ci.log`、`dashboard-npm-ci.log` |
| W06-B B01 锁所有权 | 完成 | `02-W06-B01-B02可靠性补正与测试证据.md`；`official-account-all-tests-final.log` |
| W06-B B02 控制状态一致性 | 完成 | 同上；13 项 reliability 测试含升级迁移与非法 scope key 拒绝 |
| W06-C 正式同步与本地 API | 完成 | `03-W06-C正式同步服务与本地API接入.md`；service 11 项 + isolation 2 项 |
| W06-D Dashboard 界面与浏览器验收 | 完成 | `04-W06-D正式Dashboard界面与真实浏览器验收.md`；合成截图 3 张 + `dashboard-capture-log.json` |
| W06-E 账户与多设备治理 | 完成（保守边界） | `05-W06-E账户与多设备治理边界.md` |
| W06-F 现有统计保护 | 完成 | `06-W06-F现有统计保护与行为等价验证.md`；isolation 2 项 |
| W06-G 真实平台与完整回归 | 完成；Windows 实时同步已恢复并验收 | `07-W06-真实平台运行回执与ENV说明.md`、`08-W06-测试报告与覆盖矩阵.md`、`09-W06-回归门禁与CI报告.md`；远端 CI/CodeQL 全绿；`17-...md` |
| Windows 现役 Codex 同步阻塞专项排查与实机验收 | 完成 | `17-W06-Windows现役Codex同步阻塞专项排查与实机验收报告.md`；`evidence/windows-final-*`；正式服务/API/自动同步/Dashboard 实机验收通过 |
| 最终发布候选 Windows 安装包构建与隔离验收 | 完成 | `18-W06-Windows正式安装包验收与发布候选报告.md`；`evidence/final-installer-acceptance-summary.json`；正式构建、升级/失败注入、统计等价、官方同步、Dashboard、回退/再升级全链路通过；真实原始证据仅仓库外 `final-installer-build/acceptance/run-02` |
| 安全/隐私 | 完成 | `10-W06-安全隐私与生产数据保护审查.md`；官方账户专项 90/90（含 P2 补正后）+ 静态引用面 + CodeQL pass |
| 性能/后台资源 | 完成 | `11-W06-性能后台资源与进程生命周期报告.md` |
| 安装/升级/停用/回退 | 完成（正式安装包实机验收） | `12-W06-安装升级停用回退验证.md`、`18-...md`；隔离安装/升级/回退/再升级与快照恢复通过；正式包核验与 .NET tests pass |
| 风险/ENV/发布建议 | 完成 | `13-W06-已知风险剩余ENV与发布候选建议.md`、`17-...md`、`18-...md` |
| W01-C 剩余研究 | 持续推进，多项 ENV | `14-W01-C剩余实证进展与站主配合清单.md`；不阻塞 Windows 个人 Plus 首发 |
| 证据索引与 SHA256 | 完成 | 本文件第 8 节 |

## 2. 源码变更清单

相对基线合并提交 `2a4a3c295`，源码与测试变更 **18 个文件**（11 个修改 + 7 个新增；`git diff --shortstat` 合计 +4009/−77），另加 P1 复审补正 3 个源码/测试文件与 P2 最终收口 4 个源码/测试文件；归档文档索引 README 1 个修改与本目录 16 份编号文档/联合回执 + 13 个证据文件。

| 文件 | 状态 | 行数/变更要点 |
| --- | --- | --- |
| `src/lib/official-account/ledger.js` | 修改 (+395/−68) | B01 锁协议与所有权释放；B02 安装身份锚、单调 revision、恢复语义与墓碑；scope key 白名单与安全 map 更新 |
| `src/lib/official-account/adapter.js` | 修改 (+20/−2) | generation 变化统一返回 discarded，不误记失败 |
| `src/lib/official-account/app-server-client.js` | 修改 (+3/−2) | 在飞请求/总超时定时器保持 ref，避免 event loop 提前排空；kill 宽限定时器继续 unref |
| `src/lib/official-account/sync-service.js` | 新增（610 行） | 正式同步服务、定时/退避/单飞、脱敏 dashboard payload、控制动作 |
| `src/lib/local-api.js` | 修改 (+111) | `/functions/tokentracker-official-account` GET/HEAD/POST 及本地认证；scope key 白名单校验 |
| `src/commands/serve.js` | 修改 (+25) | 构造、启动、关闭官方账户同步服务；失败降级 |
| `test/official-account-w06-reliability.test.js` | 新增（483 行，13 测试） | B01/B02 故障注入、并发、升级迁移、非法 scope key 拒绝 |
| `test/official-account-w06-service.test.js` | 新增（535 行，11 测试） | 正式服务与本地 API 测试 |
| `test/official-account-w06-isolation.test.js` | 新增（162 行，2 测试） | 现有统计等价、引用面隔离 |
| `test/official-account-client.test.js` | 修改 (+3/−2) | 跨平台路径改用 `path.join`，适配事件循环定时器修正 |
| `dashboard/src/lib/official-account-api.ts` | 新增（173 行） | 前端 API 客户端与类型 |
| `dashboard/src/ui/dashboard/components/OfficialAccountActivityCard.jsx` | 新增（844 行） | 正式官方账户活动卡片 |
| `dashboard/src/ui/dashboard/components/OfficialAccountActivityCard.test.jsx` | 新增（340 行，6 测试） | 组件测试 |
| `dashboard/src/ui/dashboard/views/DashboardView.jsx` | 修改 (+10) | 注册 `officialAccount` 卡片及显隐 |
| `dashboard/src/pages/DashboardPage.jsx` | 修改 (+2/−1) | 默认右侧卡片顺序含 `officialAccount`；仅本地模式显示 |
| `dashboard/src/content/copy.csv` | 修改 (+97) | 新增 97 个 `official_account.*` 文案 key |
| `dashboard/src/content/i18n/zh/dashboard.json` | 修改 (+98/−1) | 中文翻译同步 |
| `dashboard/src/content/i18n/zh-TW/dashboard.json` | 修改 (+98/−1) | 繁体中文翻译同步 |
| `docs/design/TT-OAI-V1/README.md` | 修改 (+9) | W06 归档索引与隔离边界 |
| `docs/design/TT-OAI-V1/W06/` | 新增（15 份 MD + 4 证据文件） | 14 份编号文档 + 本联合回执；合成截图与日志 |

精确完整差异以源码冻结提交 `efecfd8dd20ba904649bf36f9b08fa3cb16772c2` 相对集成基线 `2a4a3c29580b952cacf643b740721bc83373c878` 的 `git show --stat` 为准；文档归档提交仅新增/修改 `docs/` 下文件与索引。

## 3. B01/B02 可靠性补正结论

- **B01**：锁载荷 `official-account-lock/v1` 原子发布；同主机存活 PID 永不过期；死 PID/超时损坏锁可回收；`ledger.lock.reclaim` 守卫串行化多进程回收；`_unlinkIfOwned` 校验 nonce+pid 防误删新锁。测试含 4 子进程 × 12 次真实并发竞争及陈旧锁回收，无双重持锁；临界区异常释放正常。
- **B02**：安装身份锚 `installation.json` 首写胜出并持久保留；controls 单调 `control_revision` 高者胜出；双损坏 fail-closed（默认停用、保留解绑集合与安装身份）；旧 writer 覆盖抛 `CONTROL_STATE_CONFLICT`；先 controls 后 state，崩溃后高 revision 恢复；孤儿快照可重建 head；旧 W05-R1 文件升级迁移保留身份、解绑、停用与快照并兼容回退。
- **CI 安全加固**：scope key 仅允许 `^[A-Za-z0-9_-]{1,128}$` 且拒绝 `__proto__/constructor/prototype`；unbind/rebind map 更新通过 `Object.entries/Object.fromEntries`，本地 API 同步返回 400；非法 key 不改变 controls/state。
- 未发现需要以反证豁免的缺陷；全部补正均通过新增测试、82 项专项与远端双平台 CI 验证。

## 4. 测试与门禁回执

- 官方账户专项：9 个测试文件 **82/82 通过**（`official-account-all-tests-final.log`，`# fail 0`、`# cancelled 0`；含 W06 reliability 13、service 11、isolation 2 与既有 `official-account-client` 16 等）。
- P1 复审补正后：10 个测试文件 **87/87 通过**（`official-account-all-tests-pr35-fix.log`），`validate:fast` 11 项通过（`validate-fast-pr35-fix.log`）。
- P2 最终收口后：11 个测试文件 **90/90 通过**（`official-account-all-tests-p2-fix.log`），`validate:fast` 11 项通过（`validate-fast-p2-fix.log`）；P2 专项红 `0/2` → 绿 `3/3`（`p2-red-green-red.log` / `p2-red-green-green.log`）。
- Windows 专项复核（2026-12-17，未改产品源码）：`test/official-account*.test.js` 共 10 个测试文件 **90/90 通过**（`evidence/windows-final-official-account-tests.log`）；`npm run validate:fast` **11 项通过**（`evidence/windows-final-validate-fast.log`）。
- 最终安装包验收（2026-12-17，未改产品源码）：正式构建 `bundle-node.ps1`、`dotnet publish`、`verify-windows-package`（`matchedInputs=804`、`packageFiles=1429`）、`TokenTrackerWin.Tests` **155 通过 / 1 跳过 / 0 失败**、Inno Setup `6.7.4` 编译均通过；隔离验收全链路通过，详见 `18-...md` 与 `evidence/final-installer-acceptance-summary.json`。
- 新增 Dashboard 卡片测试：**6/6 通过**（`dashboard-tests-full.log` 第 815 行；定向复跑 4 文件 42 passed / 2 个既有无关失败，卡片 6 项全部通过）。
- 快速门禁：`npm run validate:fast` **11 项通过**（`validate-fast-final.log`）；`validate:dist`、`check:edge-generated`、`check:migrations-generated`、`validate:docs`、`validate:readme` 通过。
- Dashboard：`typecheck` pass、`lint` pass、`build` pass（`dashboard-typecheck.log` / `dashboard-lint.log` / `dashboard-build.log`）。
- 本机全量 Dashboard Vitest：1565 passed / 3 failed / 1568 total，另有 175 个 `tinypool` worker 初始化错误；3 个失败均为既有无关测试，原因为共享 Windows 主机资源压力；远端 `Dashboard build, Vitest & gates` pass。
- 本机全量 Node 回归（官方 `npm run test:all`，`TT_TEST_CONCURRENCY=4`、`TT_TEST_TIMEOUT_MS=300000`）：完整执行 3224.2s，5437 tests / 5348 pass / 6 fail / 31 cancelled / 52 skipped；`check-test-baseline` 因 31 项 cancelled 判定 `Incomplete TAP`。失败均为既有无关测试受共享主机负载（30/300 秒超时）、Windows 沙箱符号链接 `EBADF` 影响；W06 25 项新增 Node 测试当时全部通过（补正后 reliability 增至 13）。失败文件定向复跑记录在 `full-test-all-failed-files-rerun.log`：7 个文件通过、2 个符号链接环境失败、2 个高负载超时仍未过；**远端 CI Windows Node suite (1/2)(2/2) 与 Ubuntu Node suite (1/2)(2/2) 全量通过（CI run `49919300206`）**。
- **远端 CI / CodeQL**：首轮发现 3 个 CodeQL high 告警（2 处远程属性注入、1 处测试文件系统竞态）及 1 个 Ubuntu 路径分隔符测试失败，已由补正提交 `efecfd8dd` 全部修复；最终 CI run `49919300206` 全部通过（Dashboard build/Vitest/gates、Ubuntu Node 1/2 & 2/2、Windows Node 1/2 & 2/2、Windows package & .NET、CI Admission Summary；Docs & fact gates 与 Windows bundled Node suite 按工作流配置 skipped），CodeQL run `49919300317` 通过（Analyze + CodeQL check）。

## 5. 真实平台运行与浏览器验收回执

- **Windows 专项最终复核（最新，取代下方历史 ENV 阻塞记录）**：根因为本机 `.codex/.env` 失效代理，现场修正后冻结候选通过正式 `OfficialAccountSyncService` 双客户端真实同步（npm CLI `0.165.0` 3000ms、Desktop `0.178.0-alpha.5` 3212ms，均为 `plus`、日桶窗口完整、`data_state=complete`、`stale=false`、`disable/shutdown` 完成）；正式本地 API 全链路（初始停用 → `enable+sync` 4051ms → 连续 3 次同步 4135/2616/3296ms、`result.ok=true`、账本去重 revision=1 → 最终 `stale=false` → 停用成功）；加速自动同步 2 轮均成功（`last_reason=auto`、`last_sync_result.ok=true`）；Dashboard 实机渲染标题/指标/最新日期/展开/来源与隔离边界/停用按钮均可见且 `consoleErrors=0`。真实截图与原始统计仅仓库外。证据：`17-...md`、`evidence/windows-final-acceptance-summary.json`、`windows-final-{official-account-tests,validate-fast}.log`。
- **正式服务真实调用（历史 ENV 阻塞记录）**：隔离目录分别以 npm CLI `0.165.0` 与 Desktop `0.178.0-alpha.5` 调用正式同步服务，均在有界超时约 35.9 秒返回 `timeout`；`disable=true` 与 `shutdown=true` 清理成功，无残留 Codex 进程。证据：仓库外 `evidence/w06-real-service-run.log`、`real-run/w06-real-formal-service-receipt.json`。
- **直接只读诊断**：官方 `account/read` 约 17 秒返回 JSON-RPC `-32603`，官方非敏感消息类别为 `workspace routing discovery timed out`；stderr 0 字节；进程均退出。系统代理关闭，`https://chatgpt.com` HEAD 200；本地 Codex app-server control socket 连接返回 OS error 10050。诊断为官方客户端环境阻塞，不是适配器代码异常；未读令牌、未改登录状态、未调用生成任务。证据：仓库外 `w06-real-platform-diagnostic.json`。
- **真实个人 Plus 隔离展示验收**：将 W05-R1 本机捕获的真实个人 Plus 快照复制到 W06 仓库外隔离目录，经 W06 正式服务、正式本地 API 与生产 Dashboard 构建产物，在系统 Edge/Playwright 真实渲染；验证指标加载、展开明细、完整整数切换、刷新后展开与完整整数偏好恢复、`console errors = 0`。真实截图仅在仓库外 `evidence/w06-real-ui-{compact,expanded,full-integer}.png`，不提交、不外传。
- **可归档合成验收**：使用合成 ledger fixture（含明确 0 与缺失日期），Edge/Playwright 渲染并交互验收通过；归档截图 `evidence/dashboard-official-account-{compact,expanded,full-integer}.png` 与 `evidence/dashboard-capture-log.json`。

## 6. 安全、隐私与生产保护

- 官方账户服务默认 `defaultEnabled: false`，未授权不采集；仅 `serve.js` 创建，引用面测试证明不被安装、打包、同步 CLI 或后台进程意外启用。
- GET/HEAD 仅回环地址且拒绝 cross-site；POST 变更需要本地认证 token + Origin；工作空间 key 安全白名单校验；无服务返回 501。
- 新模块不引用现有队列/统计/费用/成就/排行榜；隔离测试证明同步官方合成数据前后现有 usage-summary 深度相等、`queue.jsonl` 未创建或修改。
- 真实个人数据、原始身份字段、真实统计与真实截图全部位于仓库外；Git 与归档文档仅有合成 fixture 与脱敏描述；未触碰生产 EmbeddedServer PID 17308、主检出用户未提交 `AGENTS.md` 或其他 Agent worktree。
- GitHub CodeQL 最终通过；首轮 3 个 high 告警已修复并复验清零。

## 7. W01-C、剩余风险与 ENV

- 最新 ENV 状态（2026-12-17 最终安装包验收后）：`ENV-W06-LIVE-SYNC-WORKSPACE-ROUTING` 已关闭（根因本机 `.codex/.env` 失效代理，修正后冻结候选实机验收通过）；Windows 安装包/升级/回退实机项已完成。剩余 ENV：官方个人资料页对照、统计时区/日桶出现时间/刷新延迟、真实历史修订样本、Work/Dot/子代理/纯云任务覆盖、Business 认证与成员隔离、macOS 实机、10 秒 `requestTimeoutMs` 观察项（非阻塞）。本机全量测试环境限制已由远端双平台 CI 覆盖；Draft PR 的 `Docs & fact gates`/`Windows bundled Node suite` 为工作流配置 skipped。
- 已清除的站主一次性配合事项：恢复官方 `account/read` / workspace routing（对应 14 号文档原第 1 项已完成）；其余可选事项仍保留在 `14-W01-C剩余实证进展与站主配合清单.md`、`17-...md` 与 `18-...md` 第 10 节。
- 发布候选建议：本分支作为 Draft PR #35 集成候选提交总控独立审查；Windows 现役环境真实同步、正式安装包构建/升级/回退与 Dashboard 实机验收均已通过，可在总控复审后由总控与站主决定最终合并/发布、对外版本号及现役安装版更新方案；当前仍不合并 `main`、不发布、不写生产数据。官方账户功能默认停用，保留 10 秒请求超时作为集成观察项；Business/macOS 等未实机验收项不得扩大宣称。

## 8. 证据索引与 SHA256

### 8.1 仓库归档编号文档（18 份；本联合回执自身哈希由仓库外最终清单记录）

| 文档 | SHA256 |
| --- | --- |
| `01-W06-A基线核验与依赖恢复报告.md` | `02a8cdbe7945ceece076ba1d1ae2e112de1f4211c523334fc85988d8a1491e2d` |
| `02-W06-B01-B02可靠性补正与测试证据.md` | `46d75edb1726782e8847b75a7e42541b3f261736829230f9a18fce025b6b038c` |
| `03-W06-C正式同步服务与本地API接入.md` | `4f6812c79016847b5a877066e82898d93536a1a5b31f40b3ad8d84e5bf19e779` |
| `04-W06-D正式Dashboard界面与真实浏览器验收.md` | `e6f9611ecd836d4847477a27e10f5f20496bcada7cba3fa2f79bf14ba1f72800` |
| `05-W06-E账户与多设备治理边界.md` | `dfc37e988f43a8a61aeb380edbca589ffa238cda7505a563e8f270c34d46eff9` |
| `06-W06-F现有统计保护与行为等价验证.md` | `103a75a71755460954ba5f3df6c5f23f7b528b9ee826513e56308341e708922b` |
| `07-W06-真实平台运行回执与ENV说明.md` | `4ed4e7f3639530e501cc444f6886666357a8da232ab32ecf3606008eed7d4433` |
| `08-W06-测试报告与覆盖矩阵.md` | `c6ba78254059de76e072fac132a707bd49081b009cb3a58f62a519fa9fd39033` |
| `09-W06-回归门禁与CI报告.md` | `6cff8d1ede24989d0df0fdabef7260055d48a291e650844ced678578ec32bd3f` |
| `10-W06-安全隐私与生产数据保护审查.md` | `979204e2f944df4adb0eb2853f8859c55eea93ab82840e4e2211f3199876252c` |
| `11-W06-性能后台资源与进程生命周期报告.md` | `6e800425605baa6d46825e60d49c5c5288df8673fabb4d3a93c593a4d6580eb0` |
| `12-W06-安装升级停用回退验证.md` | `496a86c3d034a70c8d97b9faa7d8d60ead6dff0e9aaab43d64641f8545f0512f` |
| `13-W06-已知风险剩余ENV与发布候选建议.md` | `4f1921b0ae79adaa0084589e92fbf38c80d8656f403ba699a01dd2a158ab8cc0` |
| `14-W01-C剩余实证进展与站主配合清单.md` | `6f1eefc95ceb495b862f4cbf8c4ec76e67dee7d931e98a59e6b59a414f21f4a6` |
| `15-W06-PR35总控复审补正报告.md` | `24723ff9c489ec3f20cb47b79218d6669bbcdcc1d171a3ed065021b1236fc757` |
| `16-W06-PR35最终收口P2修复与真实同步阻塞诊断报告.md` | `5a1566897ab549049eefa05554bd5feb6b37b060916414550ae1401febdc2a8a` |
| `17-W06-Windows现役Codex同步阻塞专项排查与实机验收报告.md` | `85437a308cc34c250b6fd0ebafa26e2f52ed16567a943ee1739e911064c11236` |
| `18-W06-Windows正式安装包验收与发布候选报告.md` | `fd6ee8108607dcadc02b094c22ce6bf459a55811f6b25e12be04a2c8754b00b1` |

### 8.2 仓库归档合成截图与日志

| 文件 | SHA256 |
| --- | --- |
| `evidence/dashboard-capture-log.json` | `05adb12e73f7f6103cac279f7bb3c30e70cc71cfb7c1f5ce369f2296dda0b28d` |
| `evidence/dashboard-official-account-compact.png` | `fa42c252445975cd9b67b793522126c5c4fbc9e9960110888a33d67b2f2fa0cc` |
| `evidence/dashboard-official-account-expanded.png` | `1ea2fca8c133b387e625b1b32e3968e7105945bf3ea9852868f0fad4d29c409f` |
| `evidence/dashboard-official-account-full-integer.png` | `8e55c8a31eb61c68301f0b2b1d3b9aa2d329a688fd341e6175cb046ddce0f8fd` |
| `evidence/official-account-all-tests-pr35-fix.log` | `f038297fbd94c30f1bacd5f5b603c322d67f5058e0d7f01fabf15ac7d429293e` |
| `evidence/pr35-remediation-green.log` | `c1576cf1d43e6af39af8a3fbcfb8615b190b4e1c780e7dc08dd95f1c771b71e2` |
| `evidence/pr35-remediation-red.log` | `401ebe29d1880c9c2644519c190f754958b70dd9e4b2b4d0794a2cac3f8e5797` |
| `evidence/validate-fast-pr35-fix.log` | `e6b6ca2818fd483590cb3edeb10606d9a9c347dde1bed6dd2b653a91535da2b9` |
| `evidence/official-account-all-tests-p2-fix.log` | `faf7adb9150f4482452bf6bc813cb8acce9ffac370416cf4fa72752437567285` |
| `evidence/p2-real-sync-diagnostic-summary.json` | `320386534e797e68483a7cadf6e0fbd6385dae0f53f7dc749c326e7a0b009ce8` |
| `evidence/p2-red-green-green.log` | `1f34d0522a8e58ee94ed5411ea36913503f2699788b16b2c0cfbfa7e3ca84077` |
| `evidence/p2-red-green-red.log` | `828af098d5ae542a5efa6d6d2b32bcbedf20567082a24d48fda2de94e3e3ccd7` |
| `evidence/validate-fast-p2-fix.log` | `65fbff095baeed4d68aa0f384898da2a922f78cb1f10397cdeba059c71845642` |
| `evidence/windows-final-official-account-tests.log` | `8ca3509fdfa20d989f3c0e8c6714d31f7aa5b14b1d7083d1a0f322da046949fa` |
| `evidence/windows-final-validate-fast.log` | `2b562660c09d0a7a1a7196e33c8b6ca56f172c12adcd53a8076cdd9fa9fadcc4` |
| `evidence/windows-final-acceptance-summary.json` | `538e048e90248f2c4b40cc03d0aab2bfe2df47265818cabb6d6f0cf0532b7540` |
| `evidence/final-installer-acceptance-summary.json` | `7bf767ecfa85689c7a13fd0a0918c8832e932d26deb252fd8a2abd66dbae84bd` |

### 8.3 源码与测试关键文件（P2 最终收口提交 `d7b34b058` 后的最终源码）

| 文件 | SHA256 |
| --- | --- |
| `src/lib/official-account/ledger.js` | `6d2adbca192b9b1bd0bc3f55e3b632156c1ba15671ce9b16a47f180dd33fea48` |
| `src/lib/official-account/adapter.js` | `33280915525a13c6a87e110271c96a87581c76f0770bf825dab04b6b261777cb` |
| `src/lib/official-account/errors.js` | `fadbce356e5f03ae55c8333dd9d9e9736b2a740d6243de93124b20a0362fe682` |
| `src/lib/official-account/app-server-client.js` | `d147b25d4e56bf02374126b6cf9514d5c905410fb3d03fe510594f8ea8de673a` |
| `src/lib/official-account/sync-service.js` | `36a4adb7d603f2a93a1af8c758a8a85e3dbf455676d3423fe1023f1e6b47d23b` |
| `src/lib/local-api.js` | `d9c4d5b069e6357a256ee00f9730dd17a143e5c8f5667c0814bb3a7da3fe749a` |
| `src/commands/serve.js` | `7fb7e43ee5956dad32e2f1e8bae452dfd1798e9388c2df59de5e1740ead77f8c` |
| `test/official-account-w06-reliability.test.js` | `9d4972cd8502758a84c1f50354a984d5b84fca09c6a4534869e35351a4da1db4` |
| `test/official-account-w06-service.test.js` | `c2569f6d0edc119cc67adfa5215f20ac3d9cdbf4cb79629f0a8fe7bd2a405a5f` |
| `test/official-account-w06-isolation.test.js` | `430cce6eb3e74681e9e3be83016448c96cb3250aef67faba70ad059e712ea2a7` |
| `test/official-account-w06-pr35-remediation.test.js` | `65a13da0854eccb35b1820f4215b1920f115e74025b597b61d6d1db8c7f88073` |
| `test/official-account-w06-p2-error-code.test.js` | `a90412ad8ab5c0b8b39b412114c14f93d3bacb89e88f2f5e11579a4c8e2bcb47` |
| `test/official-account-client.test.js` | `782e965e43c10f06998668e954eea78069cc368e008e43d17becabb60b7a32c6` |
| `dashboard/src/lib/official-account-api.ts` | `949650852d82ae845e5641c0a30df9f49a1f8625f4979a24a0379fae32c5ed7d` |
| `dashboard/src/ui/dashboard/components/OfficialAccountActivityCard.jsx` | `e24d3ca64b8b19e32083458e04dc063bd202dd57896cf62e085191e8a09cd431` |
| `dashboard/src/ui/dashboard/components/OfficialAccountActivityCard.test.jsx` | `b38ea6393a6c2b2fcf7c8d608bc1717a0a18cc7c58814f589058f4a90bc63191` |
| `dashboard/src/ui/dashboard/views/DashboardView.jsx` | `5964f5345a58b1b8dca6440a0678fa303004965e242874cab944ae8e0fe05eb9` |
| `dashboard/src/pages/DashboardPage.jsx` | `4ef620cb6972e604ae7bf1da951293cdbe04edbf3d5d21923a3b597c497c7ec2` |
| `dashboard/src/content/copy.csv` | `4ee4451978dd6126d6743c5993920e26eb097af3b8223ddabfc230570bc1584b` |
| `dashboard/src/content/i18n/zh/dashboard.json` | `97e90c314214da59b83a3b6410afeb11dd233db817a6e39f93bc8036811573e8` |
| `dashboard/src/content/i18n/zh-TW/dashboard.json` | `7131cd901c2d739dd4472644903af84967040a0471809a9a7a8c2b8019a3aa31` |

### 8.4 仓库外证据（仅本机，禁止提交）

| 证据 | 说明 |
| --- | --- |
| `TT-OAI-V1-W06/real-run/w06-real-formal-service-receipt.json` | 正式服务双客户端真实调用脱敏回执 |
| `TT-OAI-V1-W06/w06-real-platform-diagnostic.json` | 官方协议只读诊断脱敏记录 |
| `TT-OAI-V1-W06/real-display-home/` | 真实个人 Plus 隔离展示数据（含真实统计，禁止提交） |
| `TT-OAI-V1-W06/evidence/w06-real-ui-*.png` | 真实数据 Dashboard 截图（禁止提交） |
| `TT-OAI-V1-W06/evidence/*.log`、`full-test-all-failures.txt`、`full-test-all-failed-files-rerun.log` | 完整测试与门禁原始日志 |
| `TT-OAI-V1-W06/W06-final-receipt.json` | 仓库外最终冻结回执与 SHA256 清单（含最终 HEAD、PR、源码/文档/证据哈希） |
| `TT-OAI-V1-W06/evidence/w06-windows-final-acceptance.json` | Windows 专项真实 API/连续读取/自动同步完整脱敏回执（含真实隔离数据目录引用，禁止提交） |
| `TT-OAI-V1-W06/final-acceptance/` | Windows 专项隔离数据目录与运行副本（含真实快照，禁止提交） |
| `TT-OAI-V1-W06/evidence/w06-live-real-ui-*.png` | Windows 专项真实数据 Dashboard 截图（禁止提交） |
| `TT-OAI-V1-W06/run-w06-final-acceptance.cjs`、`capture-w06-live-real.cjs` | Windows 专项仓库外验收与真实渲染脚本（保留溯源） |
| `TT-OAI-V1-W06/final-installer-build/TokenTracker-plus-Setup-v1.59.0.exe`、`windows-package-manifest.json` | 正式候选安装包（90,018,111 字节，SHA256 `1795005d…fa798`）与包核验清单（外部、不提交） |
| `TT-OAI-V1-W06/final-installer-build/acceptance-scripts/*.cjs` | 本轮隔离验收脚本（fixture、handler 基线、正式 API 真实同步、serve smoke、Dashboard 渲染、账本校验） |
| `TT-OAI-V1-W06/final-installer-build/acceptance/run-02/` | 全部有效隔离验收证据（JSON、日志、2 张真实 Dashboard 截图、隔离安装与 fixture 副本；含真实数据，禁止提交） |
| `TT-OAI-V1-W06/final-installer-build/acceptance/reg-backup/prod-uninstall.reg` | 现役卸载注册表键备份（已用于还原现役 InstallLocation；保留溯源） |

## 9. 纪律声明

- 独立 worktree 与分支，不合并 `main`、不发布正式版本、不写生产云端、不修改现有本地生产用量数据库或任何生产统计口径。
- 真实账户数据仅仓库外保存；测试 fixture 为合成或脱敏数据。
- 已如实区分实机验证与 ENV；未以模拟结果冒充实机验收。
- 等待总控独立源码审查及正式发布裁定。