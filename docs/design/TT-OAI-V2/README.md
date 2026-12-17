# TT-OAI-V2｜官方账户账本融合与全局可信总量专项

> 状态：W00–W05 完成（研究 + 纯函数引擎/适配器/数据契约 + 只读预览产品实现 + 定向验收，精确融合 HOLD）；W06 待其他 Agent 收口后执行。
> 基线：`origin/main`（`d421f2d7a`），TT-OAI-V1 已合并实现（v1.60.0）。

## 1. 专项目标

独立账本只是过渡方案。V2 的目标不是把两个数字相加，而是建立**有证据支撑的融合机制**：在能证明归属与覆盖关系时自动纳入总量，在不能证明时保留独立展示、明确原因，并以区间/覆盖率表达不确定性。宁可给区间，不给假精确。

## 2. 交付物索引

| 阶段 | 文档 | 代码 / 测试 |
| --- | --- | --- |
| W00 | [W00-现有证据复核与证据边界纠正.md](./W00-现有证据复核与证据边界纠正.md) | — |
| W01 | [W01-官方账本统计口径研究.md](./W01-官方账本统计口径研究.md) | 本地生成 `codex app-server generate-json-schema` 协议 schema（未入库） |
| W02 | [W02-本地Codex来源溯源模型.md](./W02-本地Codex来源溯源模型.md) | `src/lib/official-account/provenance.js`、`test/official-account-v2-provenance.test.js` |
| W03 | [W03-去重与融合算法研究.md](./W03-去重与融合算法研究.md) | `src/lib/official-account/fusion.js`、`test/official-account-v2-fusion.test.js` |
| W04 | [W04-产品实现与统一数据契约.md](./W04-产品实现与统一数据契约.md) | `provenance-store.js`、`fusion-input.js`、`data-contract.js`、`sync-service.js`、`serve.js`、Dashboard 卡片与 `test/official-account-v2-w04.test.js` |
| W05 | [W05-独立验收与证据矩阵.md](./W05-独立验收与证据矩阵.md) | `test/official-account-v2-w05-acceptance.test.js`、卡片三态测试、`validate:fast` |
| W06 | 待其他 Agent 全部完成后执行 | — |

## 3. 纪律约束（本专项全程）

- 不修改、不重写历史账本与 `queue.jsonl` / `session.queue.jsonl`；不修改生产数据库、不清空账本、不重置游标、不触发全量重传。
- 不读取或导出账户凭据；不绕过认证；不发起额外付费请求。
- 无法确认的结论保留 `UNKNOWN` / `INCONCLUSIVE` / `ENV`。
- 融合结果是可复算的派生视图，不落库为新的“真相”；原始两本账完整保留，可回退。

## 4. 关键结论（截至 W03）

1. **事件级精确去重不可行**：官方 `account/usage/read` 只返回账户/工作空间级 `summary` + `dailyUsageBuckets`（日期、tokens），没有模型、会话、请求、设备或 Provider 维度；本地行是 `source + model + hour_start` 聚合。两侧没有共同自然键。
2. **数值接近不等于重叠**：某些日期两侧近乎相等（如 11-08、11-12），另一些日期近似相等但组成不同（11-20、11-21 官方≈本地含 deepseek 模型的全量），这只能说明存在相关性，不能证明同一集合。
3. **官方与本地差额不等于已确认漏记**：官方可能是跨设备、云端、Work 等活动；本地可能混入第三方 Provider/代理或另一账户。差额只能说明“口径不同”，不能直接归因为漏记。
4. **`official_day ≥ local_firstparty_day` 不是包含关系的充分证明**，只能作为一致性守卫（违反则拒绝融合）。
5. **模型名不等于 Provider / 计费主体 / 工作空间身份**：历史 `config.toml` 备份显示 `custom` 槽位先后指向过本机回环代理与第三方中转域名，而模型名仍可能是 `gpt-*`。
6. **可验证的新证据**：本地 rollout `session_meta.creator_account_id` 经与官方相同的 SHA-256 别名函数（`sha256('account\0'+id).slice(0,12)`）可与官方 `account_alias` 精确比对，已实证存在绑定官方账户的本地会话与另一账户的本地会话。
7. **当前数据不足以给出精确实测总量**：历史上全部 rollout 均处于第三方/回环代理/未知端点区间，没有任何本地会话满足“首方端点 + 账户绑定”的 `first_party_bound`；因此 V2 输出只能是 `bounded`（上下界）而非 `exact`。无 base_url 的官方默认端点配置自 2026-12-18 00:40（本地时间）起才生效。
8. **可交付的部分融合机制**：`provenance.js` 分类会话归属；`fusion.js` 在官方账本可信且一致的条件下执行“覆盖替换 + 区间表达 + 一致性拒绝”。未满足条件时自动降级为独立展示。