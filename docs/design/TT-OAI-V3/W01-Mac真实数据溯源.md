# TT-OAI-V3 W01｜Mac 真实 Codex 数据溯源

> 环境：本机 macOS（Asia/Shanghai）。只读扫描 `~/.codex/sessions`、`~/.codex/archived_sessions`、`~/.codex/state_5.sqlite`、`~/.codex/config.toml*` 与 `~/.tokentracker/tracker/official-account`。
> 隐私：仅输出聚合与 `sha256('account\0'+id).slice(0,12)` 脱敏别名；未读取 `auth.json`、API Key、Cookie，未输出对话正文与原始路径/ID。

## 1. 官方账户与客户端

| 项 | 实测值 |
| --- | --- |
| 快照 | `snapshots/3d33189600d50f61/000001-87388e4cde02.json`，`snapshot_id=3d33189600d50f61/000001` |
| 采集时间 | `captured_at=2026-12-18T02:43:30.952Z`（本地 10:43）；当日最近成功刷新 11:14 |
| 方案 | `plan_type=team`，`account_type=chatgpt`，`trust_state=verified_official` |
| 身份别名 | `account_alias=9d86de5adc41`（来源 `workspaceRouting.chatgptAccountId`）；`workspace_alias=b30c684cf2fb`；`workspace_scope_key=3d33189600d50f61` |
| 身份稳定性 | `identity_stability=unverified`，`merge_eligible=false`，`merge_blocked_reason=workspace_or_member_identity_not_proven` |
| 账户级总量 | `lifetimeTokens=4,751,845,315` = 10 个日桶之和；窗口 `2026-12-04`..`2026-12-17`，`calendarSpanDays=14`，`missingDaysWithinWindow=4`，`historyWindowGuaranteed=false` |
| 官方时区 | `official_timezone_status=unknown` |
| 采集客户端 | **ChatGPT.app 内置 Codex CLI**：`/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`，`codex-cli 0.179.0-alpha.5.1`；快照 `client.kind=desktop-builtin`、`version=0.179.0-alpha.5.1`，协议 `codex-app-server-stdio-account-usage/v1` |

结论：v1.61.0 的 macOS 内置 CLI 发现修复已在真机生效，官方快照来源可确认是 ChatGPT.app 内置 Codex CLI。本机未安装独立 `codex` CLI（PATH 无 `codex`）。

## 2. 本地 Codex 资产盘点

### 2.1 rollout

| 维度 | 实测 |
| --- | --- |
| 文件数 | **100**（`sessions` 87 + `archived_sessions` 13；`.jsonl` 18 + `.jsonl.zst` 82，全部解码成功） |
| `model_provider` | `openai_https` 97，`openai` 3 |
| `originator` | `Codex Desktop` 94，`codex_work_desktop` 6 |
| `thread_source` | `subagent` 53，`user` 45，`chatgpt_handoff` 1，`voice_chat` 1 |
| `source` 类型 | `vscode` 47，`subagent` 53 |
| `account_scoped` | true 99，缺失 1 |
| CLI 版本 | `0.178.0-alpha.5` 11、`0.177.1` 3、`0.177.0-alpha.2.1` 2、`0.174.0-alpha.17` 18、`0.173.0-alpha.4.1` 28、`0.171.0-alpha.13.2` 23、`0.171.0-alpha.13` 6、`0.169.1` 3、`0.169.0-alpha.11.1` 5、`0.167.0-alpha.3.2` 1 |

`state_5.sqlite` 的 `threads` 表 97 条、`sum(tokens_used)=3,124,172,017`（与 rollout 差分口径 3,184,151,932 的差异来自 SQLite 线程级累计与 fork/续写文件的统计口径差，账本以 rollout/queue 为准）。

### 2.2 配置与历史 Provider

| 配置文件 | `model_provider` | `[model_providers.*]` |
| --- | --- | --- |
| `config.toml.bak.2026-11-09`、`bak.2026-11-11`、`before-reconnect-fix.2026-11-16` | 未设置（默认 openai） | 无自定义 Provider |
| `config.toml.bak.2026-11-17`、`bak.2026-12-09`、当前 `config.toml` | `openai_https` | `base_url=https://chatgpt.com/backend-api/codex`，`requires_openai_auth=true` |

结论：**Mac 端配置历史中不存在第三方中转或回环代理 Provider**；当前 Provider 快照 `provider-profile-snapshots.jsonl` 中 `openai_https` 被判定为 `official_openai_host + chatgpt_auth`（`has_base_url=true`，host 为官方 `chatgpt.com`）。3 条 `model_provider="openai"` 全部属于另一账户 B（见 §3），且早于 `openai_https` 配置。

## 3. 本地会话 ↔ 官方账户绑定

以与官方相同的别名函数计算每条 rollout 的 `account_alias`：

| 账户桶 | 会话数 | 时间跨度（session_meta.timestamp） | 累计 tokens（token_count 累计差分） | 说明 |
| --- | --- | --- | --- | --- |
| **A = `9d86de5adc41`（与官方快照 account_alias 精确相等）** | **34** | 2026-12-04T08:27Z → 2026-12-17T15:22Z | **1,232,302,309** | 全部 `openai_https`；originator：`Codex Desktop` 29 + `codex_work_desktop` 5；CLI：0.173.0-alpha.4.1 22、0.178.0-alpha.5 11、0.174.0-alpha.17 1 |
| B = `b44e81ce3333`（不同账户） | 66 | 2026-11-08T08:22Z → 2026-12-12T18:32Z | 1,891,969,490 | `openai_https` 63 + `openai` 3；originator：`Codex Desktop` 65 + `codex_work_desktop` 1 |

精确哈希相等（48 bit 前缀）构成 Account A 与官方账户的绑定的强证据；B 为另一 ChatGPT 账户，不得并入官方 A 账本。

## 4. 渠道分类（Mac）

| 渠道 | 会话/用量 | 判定依据 |
| --- | --- | --- |
| 官方首方（A，`openai_https`） | 34 会话 / 1,232,302,309 tokens | 官方 host provider 快照 + alias 精确匹配 |
| 官方首方（B，`openai_https`） | 63 会话 | 官方 host，但账户 alias 不同 → `other_account` |
| 历史默认 `openai`（B） | 3 会话（11-09 前） | 无当时 `[model_providers.*]` 快照可证明槽位归属 → 按 provenance 规则为 `unknown` |
| 第三方 Provider | **0** | 配置备份与当前配置均无第三方/回环 base_url；rollout `model_provider` 仅 `openai_https`/`openai` |
| 未知渠道 | 3 会话（B） | 同上 |

## 5. 会话副本 / 跨设备重复

- 100 个文件中共 97 个不同 `session_id`；**3 组重复 session_id**，均为同一线程的**续写/压缩后的第二段 rollout**（第二段文件名形如 `rollout-…-<threadId>_<newThreadId>.jsonl(.zst)`，并在文件头再次写入相同 `session_meta.id`），非跨设备同步副本：
  - B 账户：`2026-11-27T02:21Z` 段末累计 8,178,306 → `03:25Z` 续段末累计 171,695,328（以第一段末累计为基线，续段新增 163,517,022）；
  - B 账户：`2026-12-02T15:08Z` 段末累计 42,274,608 → `18:22Z` 续段末累计 194,607,877（续段新增 152,333,269）；
  - A 账户：`2026-12-05T08:10Z` 段末累计 9,427,219 → `12:36Z` 续段末累计 29,935,158（续段新增 20,507,939）。
  - 对续段若从 0 起算会把前段累计重复计入；W02 已按「同 session_id 前段最大累计」为基线修正（修正后 A+B=3,124,271,799，与 `threads.tokens_used` 合计 3,124,172,017 仅差 99,782）。
- 未发现来自其他设备/主机的 rollout：所有会话 `originator` 均为本机 Codex Desktop / codex_work_desktop，`source` 为 `vscode` 或 `subagent`。
- `forked_from_id` 的 subagent 会话独立成文件，`token_count` 累计值从父会话基线起算（例：fork 起点 `cum=180,703`）；同一 `cum` 重复事件需按累计差分去重（见 W02）。

## 6. 生产 provenance 存储现状（关键缺口）

`~/.tokentracker/tracker/official-account/` 实测内容：

- `provider-profile-snapshots.jsonl`（12 条，含 `openai_https`）
- `state.json`、`controls.json`、`snapshots/…`、`heads/3d33189600d50f61.json`、`revisions/…`
- **不存在** `session-provenance.jsonl` 与 `codex-provenance-usage.jsonl`；`queue.jsonl` 中 codex 行也无 provenance 关联。

原因判定：1.61.0 于 2026-12-18 10:43 安装，而本机 Codex 增量游标已在更早时间消费完全部历史 rollout；安装后未发生需要全量重扫的会话文件变更，`onSessionMeta`/`onUsageEvent` 未被触发。因此当前 Dashboard 若直接读取生产 provenance，全部本地 Codex 行都会落到 `local_codex_unknown`。本专项不擅自回补生产账本，W02/W03 的实证在**隔离数据副本**中重建 provenance 后完成，生产数据保持只读。