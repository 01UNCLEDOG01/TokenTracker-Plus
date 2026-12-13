# W4-A｜规范统计合同

日期：2026-12-13 17:48（Asia/Shanghai）
基线：`d7aea8546` + W4 未提交改动；只改隔离分支。

## 1. 唯一规范源

新增内部函数 `leaderboard_canonical_hourly(p_from,p_to,p_user_from,p_user_to)`，一次扫描产出规范小时行：

`user_id, device_id, source, model, hour_start, total_tokens, input/output/cached/cache_creation/reasoning, cache_observed_input_tokens, credits, cost_cny, total_cost_usd`

账号行 `leaderboard_hourly_dedup_v2` 与设备行 `leaderboard_usage_compact_by_device` 都只从它派生，不再各自实现一套去重。

## 2. 各来源规范

| 来源 | 规范处理 | 设备归属 | 依据 |
|---|---|---|---|
| 普通机器级 | `(user, machine_cluster 或 device, source, model, hour)` 取一条；不同簇求和 | 获胜 device_id | 既有账号规则 |
| TRAE CN | **按机器簇去重，不同簇求和**；不再全局 MAX | 获胜 device_id | P1 裁定；W3 实测当前仅 1 设备，MAX 损失 0，但第二台独立设备会触发 |
| Cursor | 账号级 `(user, hour, source, model)` 取最大；所有设备副本合并 | 最早活跃且实际有 cursor 行的设备（无则 NULL） | 账号函数 `cursor_owner` |
| Agent2API | 按完整 Token 元组 `DISTINCT ON`；同元组只计一次；Antigravity 同模型别名/一小时跨度守卫；模型别名归一化 | 最早活跃且实际有 gateway 行的设备（无则 NULL） | `self_host_usage_hourly_dedup` + 账号 `gateway_owner` |
| 旧 TRAE | 同模型、大小写不敏感、一小时跨度内被 TRAE CN 覆盖则丢弃；独有小时保留 | 获胜 device_id | 2026-11-20 span guard |
| 会话状态表 | **不参与排行榜聚合**；保留原表，不删不改 | — | P1 裁定；避免无法证明的叠加 |

## 3. 账号行与设备行关系

- 账号行 = 规范行按 `(user, source, model, hour)` 求和。
- 设备行 = 规范行按 `(user, device_id, source, model, pricing_tier)` 求和。
- 同一条规范行只属于一个设备：机器级归获胜 device，Cursor/Agent2API 归 owner device。
- 设备行之和 ≤ 账号行；差额只能来自 `device_id IS NULL`（无活跃 owner 的账号级历史），不得人为分配。
- 设备子行仍不参与排名；匿名账号仍不下发设备名。

## 4. 资源与权限

- 单次扫描 `tokentracker_hourly`，无按用户 N+1。
- 保留 `statement_timeout`、`work_mem`、`search_path`；账号 v2 沿用原 8s 分片调用方，设备函数保留 120s。
- 新函数 `REVOKE ALL FROM PUBLIC, anon, authenticated`；仅 `project_admin`（自托管）/`service_role`（托管）可执行。
- 不改变快照表、公开接口字段、隐私过滤。

## 5. 明确不做

- 不删除/修改会话状态历史。
- 不把旧历史宣称为“官方/本地已拆分”；无法识别的部分按设备/机器语义保留，记录为身份限制。
- 不新增客户端 `collection_path`，不改采集协议。
- 不删除 W5 的元数据：规范函数保留 `cache_observed_input_tokens/credits/cost_cny`。
- W4 不删除 `trae-cn ? 0` 的金额临时代码；W5 再替换。
