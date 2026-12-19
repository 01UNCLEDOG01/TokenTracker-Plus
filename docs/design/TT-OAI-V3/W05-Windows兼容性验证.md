# TT-OAI-V3 W05｜Windows 复杂数据兼容性验证

> 环境：Windows 主机 `PC-20231215YOKN`（Windows NT）
> 仓库：`D:\TokenTrackerPlus\repo`（基线 `673555c50`，main，干净）→ 临时 worktree `D:\TokenTrackerPlus\worktrees\tt-oai-v3`（`48c441651`，与 Mac 分支 `feat/tt-oai-v3` 同源）
> 原则：Mac 研发成果成熟后再验证 Windows；Windows 数据复杂不作为放宽 Mac 交付的理由，也**不为通过验证放宽任何 Windows 融合守卫**。全程只读生产数据，仅在系统临时目录做隔离副本重放。

## 1. 环境与测试

- 新 worktree 首次运行 `node --test test/official-account-v3-fusion.test.js test/official-account-v2-*.test.js` 时 74/76 通过，2 项失败均为 `Cannot find module 'undici'`（新 worktree 未安装依赖，`src/lib/instance-ca.js` 需要）。将 `repo\node_modules` 以目录联接（junction）挂入 worktree 后重跑：**76/76 通过，0 失败**（含 V3 融合 4 项、V2 fusion/w04/w05/w07/w08/w10 全量）。该故障属于本地依赖未链接，不是产品缺陷。
- Windows 生产 `~/.tokentracker/tracker/app` 版本 1.61.0；生产 `official-account/` 下已有 `state.json`、`controls.json`、`installation.json`、`heads/2ceae4fdb4cfc57d.json`、`revisions/`、2 个快照与 17 行 `provider-profile-snapshots.jsonl`；与 Mac 相同，**没有** `session-provenance.jsonl` / `codex-provenance-usage.jsonl`。

## 2. Windows 官方账本（只读）

| 字段 | 值 |
| --- | --- |
| 工作空间 | `workspace_scope_key=2ceae4fdb4cfc57d`，`workspace_alias=f4cb0083c9db` |
| 账户 | `account_alias=b44e81ce3333`，`account_type=chatgpt`，`plan=plus` |
| 身份 | `identity_stability=unverified`，`merge_eligible=false`，`merge_blocked_reason=workspace_or_member_identity_not_proven` |
| 客户端 | `client.kind=npm-cli`，`version=0.165.0`，协议 `codex-app-server-stdio-account-usage/v1` |
| 当前快照 | `000002-49f539d4f8e3`，`captured_at=2026-12-18T02:47:00.768Z`，`local_sequence=2` |
| 前序快照 | `000001-4b03e7290c39`，`captured_at=2026-12-17T18:42:33.271Z`，lifetime 9,504,951,159（lifetime 增加 72,268,801；日桶仅 2026-12-17 由 1,404,748 增至 73,673,549，其余 31 个日桶完全一致） |
| 当前 lifetime | 9,577,219,960（= 32 个日桶之和，`consistency.status=consistent`）；峰值 2,145,076,676；最长连续 16 天 |
| 覆盖 | 窗口 `2026-11-05` ～ `2026-12-17`（日历 43 天），活跃 32 天，缺 11 天：11-09、11-10、11-11、11-14、11-15、11-17、11-24、11-25、11-29、11-30、12-01；`historyWindowGuaranteed=false` |
| 时区 | `official_timezone_status=unknown` |

结论：Windows 官方账本只覆盖 `b44e81ce3333`（Plus）**一个**工作空间，且身份不可合并、窗口不保证、缺 11 天、时区未验证 → V3 规则下只能进入 `bounded`（官方计入下界、`exact_total_tokens` 恒为 `null`），不得精确合并。

## 3. 本地 Windows Codex rollout 溯源

扫描 `~/.codex/sessions` 与 `~/.codex/archived_sessions` 全部 rollout 首行 `session_meta`（`.jsonl` 直接读首行，`.zst` 仅解首帧）：

| 维度 | 结果 |
| --- | --- |
| 文件数 | 353（`sessions`: 312 个 `.zst` + 31 个 `.jsonl`；`archived_sessions`: 10 个 `.zst`），首帧解码 0 失败 |
| 时间跨度 | 2026-07-22T19:42:48Z ～ 2026-12-17T19:26:55Z |
| model_provider | **353/353 全部为 `custom`**（Windows 无任何直接 `openai`/`openai_https` 记录） |
| originator | Codex Desktop 340、codex_work_desktop 8、codex_exec 3 |
| thread_source | user 149、subagent 185、guardian_review 16、chatgpt_handoff 2、缺失 1 |
| source | object（结构化对象）201、vscode 148、exec 4 |
| CLI 版本 | 26 个版本，从 `0.145.0-alpha.27` 到 `0.178.0-alpha.5`（主力 `0.147.0-alpha.6.6` 188 个、`0.163.0-alpha.10.2` 56 个） |
| 账户绑定（`creator_account_id` → `sha256("account\0"+id).slice(0,12)`） | **未绑定 309**、`b44e81ce3333` 32、`9d86de5adc41` 12 |
| 未绑定文件月份分布 | 2026-07: 1、2026-08: 249、2026-09: 16、2026-10: 2、2026-11: 40、2026-12: 1 |

要点：

- **多账户**：`b44e81ce3333`（Windows 当前官方账户）与 `9d86de5adc41`（Mac 当前官方账户，Team）同时出现在 Windows 本地 rollout（12 月 12 个文件）；Windows 官方账本只记录前者 → 后者在 Windows 统一被归入 `other_account`，绝不并入官方首方。
- **缺失账户身份的旧会话**：309 个文件（占 87.5%）没有 `creator_account_id`，集中在 2026-08（249 个）。按 V3 溯源规则只能落入 `unknown`，不得算作官方已绑定。
- **重复会话**：按 thread `id` 分组有 9 组多文件（同一线程续写/重建段，第二段沿用同一 id，如 `01a0c90f-…` 5 段、`01a19d77-…` 5 段）；按 `session_id` 分组有 24 组被多个不同 thread id 共享（subagent/fork 沿用父 session_id，单组最多 13 个不同 id）。未发现跨设备拷贝特征（同 id 不同目录/主机来源）。解析器的 `sessionUUID:eventTimestamp` 去重与 provenance 幂等写入在隔离重放中验证为 0 conflicts / 0 duplicates。

## 4. 配置与 Provider 历史（第三方代理 / 回环代理 / 自定义 Provider）

从 `~/.codex/config.toml` 及其 16 份备份解析（仅提取 `model_provider` 与 `[model_providers.*]` 的 host / wire_api / requires_openai_auth，不读取任何 token/env 值），并与生产 `provider-profile-snapshots.jsonl` 17 行互相印证：

| 时间段（快照 captured_at） | `custom` 端点分类 | 证据 |
| --- | --- | --- |
| 2026-08-10 ～ 2026-08-16（3 条） | `loopback_unverified` | `base_url` host `127.0.0.1:15721`，`requires_openai_auth=true`，`loopback_proxy_upstream_unverified` |
| 2026-09-26（1 条） | `third_party_host` | `agentrouter.org`（`non_openai_host`） |
| 2026-09-29 01:23（1 条） | `loopback_unverified` | `127.0.0.1:15721` |
| 2026-09-29 14:24 ～ 2026-10-25（4 条） | `third_party_host` | `openrouter.ai` |
| 2026-11-15（1 条） | `loopback_unverified` | `custom`（`127.0.0.1:15721`，`requires_openai_auth=false`）+ `magpie`（`127.0.0.1:3425`） |
| 2026-12-08 ～ 2026-12-17（7 条，含当前 `config.toml`） | `official_default` | `custom` 无 `base_url`、`requires_openai_auth=true`（另有 `magpie` 回环，12-17 19:26 当前配置已移除 `magpie`） |

分类统计：`loopback_unverified` 5 条、`third_party_host` 5 条、`official_default` 7 条。当前 `config.toml` 的 `model_provider=custom` 实际指向 OpenAI 官方默认端点（`default_endpoint_with_chatgpt_auth`），不能按名字“custom”误判为第三方。

## 5. 官方账本 vs 本地账本范围差异

Windows 本地 `queue.jsonl`（只读聚合）：`source=codex` 共 1,835 行，合计 **26,366,974,612**，覆盖 58 个 UTC 日，`2026-08-01` ～ `2026-12-17`。模型构成明显混合第三方模型：`deepseek-v4-flash` 10,968,439,175、`deepseek-v4.1-flash` 8,525,923,806、`gpt-6.2-sol` 1,689,862,127、`claude-opus-5` 3,698,248、`glm-4.7` 4,661,892、`ox-alpha-free` 178,802,274、`space-bunny-free` 270,365,737 等。

与官方账本（9,577,219,960，窗口 11-05 ～ 12-17，单一 Plus 账户）对比：

- 本地覆盖 8 月～12 月，官方仅 11-05 ～ 12-17；本地大部分历史在官方窗口之外。
- 本地包含 `deepseek-v4-*`、`glm-*`、`ox-alpha-free` 等非 OpenAI 官方模型（来自回环代理/第三方主机时期），不可能属于官方账本。
- 同一账户 `b44e81ce3333` 在 Mac（W01：2026-11-08 ～ 12-12 本地 1,891,969,490）与 Windows 均出现，官方账本按工作空间汇总 → 跨设备用量不能靠数值接近拆分。
- 结论：Windows 属于典型“官方与本地统计范围不一致 + 多账户 + 多 Provider + 历史身份缺失”，**必须**保持精确融合关闭。

## 6. 隔离重放与 V3 融合实证

生产数据未写入。脚本在 `%TEMP%\tt-oai-v3-win-TkNbI8` 建立隔离副本（复制 `official-account/` 与 `queue.jsonl`，只读源），结果写入 `D:\TokenTrackerPlus\w05-v3-research\w05-windows-preview.json`（结项回收）。

### 场景 A：不重放 provenance（等价当前生产：只有 queue + 17 行 provider 快照）

| 字段 | 值 |
| --- | --- |
| fusion.status / official_included | `bounded` / `true` |
| exact_total_tokens | `null` |
| lower / upper | 127,929,525,100 / 139,112,090,569 |
| official_total / local_total / unreconciled | 9,577,219,960 / 129,534,870,609 / 11,182,565,469 |
| breakdown | official 9,577,219,960；local_counted_in_lower_bound 118,352,305,140；dropped_as_covered 0；unverified_overlap_at_risk 11,182,565,469；local_outside_window 75,761,496,288 |
| local_breakdown | `local_codex_unknown` 23,923,970,116、`local_other_tools` 105,610,900,493，其余 0（无 provenance 时本地 Codex 不计入首方） |
| reasons | `official_history_window_coverage_not_guaranteed`、`official_missing_days_within_window`、`official_timezone_unverified_exact_withheld`、`official_date_alignment_unverified_exact_withheld`、`official_identity_stability_not_verified`、`official_identity_merge_blocked`、`local_rows_with_unverified_overlap_reported_as_range` |
| contract.views | today / last_7_days / last_30_days / lifetime = `local_ledger_with_separate_fusion_range`；trend / heatmap / model_breakdown / leaderboard / achievements / cloud_summary = `local_ledger` |

### 场景 B：隔离目录重放全部 353 个 rollout（`parseRolloutIncremental` + `createCodexProvenanceCapture`）

- 解析：`filesProcessed=353`、`eventsAggregated=64,604`、`bucketsQueued=1,075`，耗时 29.5s；`provenanceFlush`：`session-provenance` 353 条（0 重复、0 冲突）、`codex-provenance-usage` 64,604 条（0 重复、0 冲突）、provider 快照 17 行。
- 归属校验：usage_events 64,604、joined 64,604、missing_provenance 0、invalid_tokens 0。
- 组件合计（按会话时间 + 当时配置快照解析）：

| 组件 | 代币 | 时间范围 | 含义 |
| --- | --- | --- | --- |
| `local_codex_first_party_bound` | 293,396,037 | 2026-12-10 ～ 12-17 | 官方默认端点 + 绑定当前官方账户 `b44e8` |
| `local_codex_other_account` | 716,090,129 | 2026-12-11 ～ 12-14 | 官方默认端点但绑定 `9d86de`（另一账户） |
| `local_codex_proxy_unverified` | 16,247,528,522 | 2026-08-10 ～ 11-27 | 回环代理（127.0.0.1:15721 / magpie）不可验证上游 |
| `local_codex_third_party` | 3,418,315,474 | 2026-09-29 ～ 11-15 | agentrouter.org / openrouter.ai 第三方主机 |
| `local_codex_unknown` | 3,248,639,954 | 2026-08-01 ～ 08-18 | 旧会话无账户身份且配置证据不足 |
| `local_codex_first_party_unbound` | 0 | — | — |
| `local_other_tools` | 105,610,900,493 | 全期 | 非 Codex 工具（zcode/dsh/antigravity 等） |

- 重放后融合：`status=bounded`、`official_included=true`、`exact_total_tokens=null`；lower / upper = **131,061,465,972 / 139,112,090,569**；official_total 9,577,219,960；local_total 129,534,870,609；unreconciled 8,050,624,597；breakdown：local_counted_in_lower_bound 121,484,246,012、local_unverified_overlap_at_risk 8,050,624,597、local_outside_window 75,761,496,288；reasons 与场景 A 相同（soft 身份阻断恒不消失）。contract.views 与场景 A 相同。

### 守卫核对（逐条）

- Token 不重复累计：`official_included=true` 时下界 = 官方 9,577,219,960 + 本地已计入部分，官方与本地首方仅以区间方式并列，未做任何数值相加后宣称总量。
- 不错误扣减历史用量：`local_codex_first_party_bound` 仅 293,396,037 且 `local_first_party_bound_dropped_as_covered=0`（身份 soft 阻断强制 coveredCandidateAtRisk，不做覆盖替换）。
- 不跨账户错误融合：`9d86de5adc41` 的 716,090,129 全部留在 `other_account`，从未进入首方绑定或官方区间扣减。
- 第三方 Provider 不归入官方：third_party 3,418,315,474 + proxy_unverified 16,247,528,522 独立归类，不参与官方重叠抵扣。
- 缺失身份不虚构：309 个未绑定旧会话 3,248,639,954 归 `unknown`，计入上界风险带而非下界。
- 不可证明时保持守卫关闭：`exact_total_tokens` 恒为 `null`，所有统计视图 basis 仍为本地账本或带独立融合区间的本地账本。

## 7. Windows 侧结论与遗留

- V3 融合引擎、溯源采集与守卫在 Windows 复杂真实数据上运行正常：353 文件解析零失败、64,604 事件零缺失、分类与直觉时间线一致，输出 `bounded` 可信区间而非强行精确。
- 与 Mac 相同的生产缺口：1.61.0 安装前的 rollout 已被游标消费，未触发 provenance 写入；本工作包**未**做生产回补，只在隔离副本验证重放路径。
- Windows 生产 `provider-profile-snapshots.jsonl` 已有 17 行历史配置快照（首次模块启用时发现备份），未改动。
- 清理：临时 worktree、`w05-v3-research`、隔离目录 `tt-oai-v3-win-TkNbI8` 于 W06 CLEAN-GOV 回收（不永久删除）。
