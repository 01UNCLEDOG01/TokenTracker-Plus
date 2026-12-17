# W02｜本地 Codex 来源溯源模型

> 目标：把“本地 Codex 用量”拆成可验证的归属类别，而不是凭 `source=codex` 或模型名猜测。实现：`src/lib/official-account/provenance.js`；测试：`test/official-account-v2-provenance.test.js`。

## 1. 可用的本地证据（已核实）

### 1.1 Rollout `session_meta`（逐会话）

对 `~/.codex/sessions/**` 全部 342 个 rollout（含 `.zst/.zstd` 压缩，只读解析首行）调查，`session_meta.payload` 可包含：

| 字段 | 用途 | 备注 |
| --- | --- | --- |
| `model_provider` | provider 槽位名（本机全部为 `custom`） | 槽位名本身不是 Provider |
| `creator_account_id` | 创建该会话的账户 ID | 可做账户绑定；旧版 CLI 缺失 |
| `creator_user_id` | 用户 ID | 不用于融合 |
| `originator` / `source` / `thread_source` | 客户端来源（如 `Codex Desktop` / `vscode` / `exec` / subagent） | 辅助证据 |
| `cli_version` | 客户端版本 | 辅助证据 |
| `account_scoped` | 是否绑定账户作用域 | 辅助证据 |

Rollout 内的 `token_usage_record` 提供逐响应用量（`response_id`、`thread_id`、`turn_id`、`model`、`usage`、`timestamp`），是本地最细事件粒度；但官方账本没有请求/响应标识，二者无法逐事件连接。

### 1.2 `state_5.sqlite` `threads` 表（历史线程索引）

只读查询到 337 个线程，字段包括 `model_provider`、`model`、`created_at`、`updated_at`、`tokens_used`、`cli_version`、`source`、`originator`、`creator_account_id`、`creator_user_id`。用途：覆盖已被清理/归档的 rollout 的会话级溯源，不用于改写历史账本。

> 约束：`tokens_used` 是线程级累计而非按日用量，不能直接当作日桶数据；本专项只把它当作“该线程属于哪个账户/端点”的证据来源。

### 1.3 Provider 配置时间线

`~/.codex/config.toml` 及历史备份（`config.toml.*.bak*`）给出了 `model_provider="custom"` 槽位 `[model_providers.custom]` 的 `name / base_url / requires_openai_auth / wire_api` 演进。备份文件中出现过的 profile 集合（仅列路由字段）：

| `base_url` | 端点判定 | 证据 |
| --- | --- | --- |
| 无 `base_url` + `requires_openai_auth=true` | 官方默认端点 | 当前 `config.toml`（mtime 2026-12-18 01:33 本地） |
| `http://127.0.0.1:15721/v1` | 回环代理，未验证 | 多份历史备份 |
| `http://127.0.0.1:3425/v1`（`name="OpenAI"`） | 回环代理，未验证；名称“OpenAI”不是证据 | 2026-12-08～12-18 00:40 的备份 |
| `https://agentrouter.org/v1` | 第三方主机 | 2026-09 期备份 |
| `https://openrouter.ai/api/v1` | 第三方主机 | 2026-09～10 期备份 |

> 备份文件 mtime 与命名时间戳存在不一致（可能经过复制/还原），因此**不把备份时间当作精确的切换时刻**；它们只用于证明“`custom` 槽位历史上确实指向过回环代理与第三方主机”。可确证的近端事实是：当前 `config.toml`（无 `base_url`）mtime 为 2026-12-18 01:33 本地，而最后一条 rollout 创建于 2026-12-17T15:32Z（本地 23:32），即没有任何 rollout 创建于官方默认端点配置生效之后。

## 2. 账户绑定（可验证）

- 官方快照的 `identity.account_alias` = `sha256("account\0" + workspaceRouting.chatgptAccountId).slice(0, 12)`（`whitelist.aliasFor`）。
- 本地 rollout/threads 的 `creator_account_id` 用同一函数计算后可与 `account_alias` 直接比对。
- 实测（不记录原始 ID）：
  - 29 个 rollout 的 `creator_account_id` 别名与现网官方快照 `account_alias` 完全一致（记为账户 A），创建时间 2026-11-05～2026-12-17，与官方窗口起点吻合。
  - 12 个 rollout 的 `creator_account_id` 别名与官方不匹配（记为账户 B），创建时间 2026-12-11～2026-12-12。
  - 301 个 rollout 没有 `creator_account_id`（旧版 CLI 未记录）。

结论：账户绑定是一个**可验证的等式**（SHA-256 12 位十六进制前缀匹配），不是概率猜测；它证明“该会话由与官方账本同一个 ChatGPT 账户创建”。它**不**证明该会话的流量走了官方端点，也不证明官方账本的 `chatgptAccountId` 语义就是“个人账户”而非工作空间/成员（见 W01）。

## 3. 归属分类（`provenance.js`）

输入：会话的 `model_provider`、`creator_account_id`、当时的 provider profile（`base_url`/`requires_openai_auth`）以及官方 `account_alias`。

| 类别 | 条件 | 融合含义 |
| --- | --- | --- |
| `first_party_openai_bound` | 端点=官方默认/官方域名 **且** 账户别名匹配 | 唯一可作为“已被官方覆盖候选”的类别 |
| `first_party_openai_unbound` | 端点=官方默认/官方域名，但账户缺失/不可比对 | 可能已在官方内 → 计入上界风险 |
| `third_party_provider` | `base_url` 主机为非 OpenAI 域（如 openrouter.ai / agentrouter.org） | 明确不属于官方账本，正常计入本地总量 |
| `localhost_proxy_unverified` | `base_url` 主机为回环地址 | 路由未知 → 计入上界风险 |
| `other_chatgpt_account` | 账户别名与官方不匹配（无论端点） | 明确不属于该官方账本 |
| `unknown` | 端点 profile 缺失/无法解析 | 计入上界风险 |

设计要点：

- `classifySessionProvenance` 只看端点证据与账户绑定；**不看模型名**。测试覆盖了“`gpt-*` 模型名 + 第三方端点仍判 third_party”。
- `sanitizeProviderProfile` 只保留 `name/base_url/requires_openai_auth/wire_api`，丢弃任何 `api_key`/`experimental_bearer_token` 等字段（单测断言）。
- 无法确认时返回 `unknown`，不做批量推断。

## 4. 当前本机调查结果

对 342 个 rollout（含 zst）解析 `session_meta`：

| 维度 | 结果 |
| --- | --- |
| `model_provider` | 342/342 全部为 `custom` |
| 账户 A（`creator_account_id` 别名 == 官方 `account_alias`） | 29 |
| 账户 B（别名不匹配） | 12 |
| 无 `creator_account_id`（旧版 CLI） | 301 |
| 创建于官方默认端点配置生效之后 | **0**（最后 rollout 2026-12-17T15:32Z，当前无 `base_url` 配置 mtime 2026-12-18 01:33 本地） |

按备份 mtime 做启发式端点区间映射（仅作数量级参考，不作为融合证据）：回环 15721 / 回环 3425 / agentrouter / openrouter 合计 342，官方默认区间 0。

因此：

- **当前没有任何本地 rollout 满足 `first_party_openai_bound`**（端点证据全部为回环代理/第三方/未知）。
- 即使账户 A 的 29 个绑定会话，也发生在回环 3425/15721 期间，只能判 `localhost_proxy_unverified`。
- 账户 B 的 12 个会话全部发生在 12-11～12-12，与本地 `gpt-6.2-sol` 用量峰值（12-11 14.52 亿、12-12 9.67 亿）时间吻合；按类别为 `other_chatgpt_account`，不能并入官方账本，也不能当作“官方漏记”的证据。

## 5. 新增数据的不可变落盘建议（W04 待实施）

- 在采集/解析 rollout 时，为每条会话生成一条不可变 provenance 记录（schema 版本、类别、`account_binding`、`endpoint_kind`、端点主机、`model_provider`、证据字符串、当时 profile 的哈希引用），追加写入而非覆盖。
- 历史行不批量重标；只能以 `session_id` 为键按证据逐条回填，且回填结果必须保留原行不变。
- 当前队列行没有 session_id/account 字段，按日归因需要 rollout 解析器输出逐会话 token 时间线（已有 `token_usage_record` 能力，W04 评估接入成本）。

## 6. 限制（保持 UNKNOWN）

- 配置备份只能近似重建端点区间，无法证明会话中途未切换配置。
- 回环代理 `15721/3425` 的上游路由未知，可能转发官方也可能转发第三方，不能当作官方首方。
- `creator_account_id` 缺失的 301 个历史会话无法绑定账户。
- 账户绑定只到“账户 ID”层级，不证明工作空间/成员边界。