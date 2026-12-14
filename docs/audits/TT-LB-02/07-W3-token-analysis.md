# W3-B｜Token 差额逐层拆解

日期：2026-12-13 17:36（Asia/Shanghai）
数据截点：生产快照 `2026-12-13 09:23:02Z`；只读查询。

## 1. TRAE CN 两表覆盖

| 表 | 行数 | Token | 最早 | 最晚 |
|---|---:|---:|---|---|
| `tokentracker_hourly`（source=trae-cn） | 2,373 | `[REDACTED_TOKENS]` | 2026-06-16 19:00Z | 2026-12-13 00:00Z |
| `tokentracker_account_session_states`（trae-cn） | 335 | `[REDACTED_TOKENS]` | 2026-07-31 15:30Z | 2026-12-12 22:00Z |

- 会话状态覆盖期（7-31 之后）与覆盖期外小时表均含大量未覆盖历史（精确数值已迁本地受控私有档案）。
- 按日 + 模型匹配：只有 **10 个 day/model 对**，匹配重叠占比极小（`~6.8%` of session）。两者不是简单的“完整/残缺”关系，不能 UNION ALL。

## 2. 跨设备与机器簇

| 指标 | 值 | 状态 |
|---|---:|---|
| 同 (user, hour, model) 多设备桶数 | **0** | CONFIRMED |
| 多设备桶中 Token 完全相同 | 0 | CONFIRMED |
| 多设备桶中 Token 不同 | 0 | CONFIRMED |
| 当前 MAX 相对 SUM 的损失 | **0** | CONFIRMED（当前生产） |
| trae-cn 涉及设备数 | 1 | CONFIRMED |
| 已撤销设备 | 0 | CONFIRMED |
| 机器簇去重差额 | 0（仅一台设备） | CONFIRMED |

**结论 D1**：step 38 的跨设备 MAX 在**当前生产数据上未造成实际损失**，因为 trae-cn 只来自一台设备；但它是**潜在缺陷**：一旦第二台设备产生同小时/同模型的独立本地用量，MAX 会吞掉较小的一份。T03 必须覆盖该场景。

## 3. 零 Token、有积分/账单

| 指标 | 值 |
|---|---:|
| 零 Token 且有 credits/cost_cny 的行 | 34 |
| 积分/账单具体值 | 仅存本地受控目录，公开档案不列 |

这些行不能被当作“零用量”丢弃；Token 零但账单/积分非零，需独立展示。

## 4. Agent2API 差额

- 云端账号 B vs 排行榜 D：`agent2api` 存在约 2x 差异（精确数值已迁本地受控私有档案）
- 逐来源 FULL OUTER JOIN：**只有 agent2api 一项不等**，其余来源逐项相等。
- 归属：排行榜 `leaderboard_hourly_dedup_v2` 缺 Agent2API/Antigravity 守卫；账号 `self_host_usage_hourly_dedup` 有该守卫。**CONFIRMED**。

## 5. 历史身份识别

| 数据 | 是否保留 | 证据 |
|---|---|---|
| 本机 queue 的 `account_session_state` | 是，含 `session_id` / `snapshot_verified_at` | queue.jsonl 样本键 |
| 本机 queue 的小时行 | **否**，无 `session_id` | 小时行样本键 |
| 本机 SQLite 原始库 | 是，本地 `session_id` 可读（`trae-db.js`） | 代码与本地库 |
| 云端小时表 | **否**，无 `session_id` / 采集路径 | 表结构 |
| 云端会话状态 | 是，`(user, source, session_id)` | 表结构 |
| 旧客户端历史 | 仅小时桶 | **UNKNOWN** 是否能映射到会话 |

**结论**：当前可用的历史信息不足以把 2,373 个小时桶无损拆成“官方会话”与“本地独有用量”。任何按比例分摊、按日期猜测、用会话状态总量相减的做法都会构造数据，禁止。

## 6. 分层结果

| 层 | 量级 | 说明 |
|---|---:|---|
| A 本机 PC | `[REDACTED_TOKENS]` | 不含 Mac |
| B 云端账号 | `A + Mac 增量` | 2 设备；agent2api 去重 |
| C 榜单快照 | `≈ D` | 09:23Z |
| D dedup v2 | `B + agent2api 差` | 算法基准 |
| E 会话状态 | `[REDACTED_TOKENS]` | 子集，不可加 |
| F rollup+尾部 | `= C` | 同 C |

## 7. 未决

- 335 行与 2,373 行逐会话映射：**UNKNOWN**。
- 本地库 `session_id` 是否曾在旧客户端上报：**UNKNOWN**。
- 已撤销设备口径：当前 0 台，无法实测；**UNKNOWN**。
