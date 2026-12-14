# M01｜迁移登记与生产实际状态不一致调查

日期：2026-12-13 17:24（Asia/Shanghai）
范围：只读核对；不 INSERT 台账、不重跑生产安装器、不修复生产。

## 1. 登记现状

生产 `public.tokentracker_self_host_installations`：

- 共 **39 步**，最大 step `35-claims-revision`。
- step 36/37/38 均**未登记**；它们通过 Management API 直接执行 SQL 生效。
- 仓库 manifest 共 41 步，最后一步 `38-leaderboard-trae-cn-hourly-source`。

完整 SHA-256（`install.cjs` 的 `sha256(sql)` 口径）：

| step | 文件 | SHA-256 |
|---|---|---|
| 36-trae-cn-bill-credits | `migrations/20261213060000_self-host-trae-cn-bill-credits.sql` | `c3a0be92e3586f584415acc329412ec1494b48a834226e269da87735cdf7b860` |
| 37-leaderboard-account-first | `migrations/20261213120000_leaderboard-account-first.sql` | `112be9341fc070c85c47b62e4f002630b683d1db1d97aad7c5dbec19aa4493ea` |
| 38-leaderboard-trae-cn-hourly-source | `migrations/20261213160000_leaderboard-trae-cn-hourly-source.sql` | `5c67646ee605e0682f1e016382b67b3df02b6610b6e33a1de95dde715b9705ed` |

## 2. 只读副作用核对

### step 36（账单字段 / 聚合 / 缓存失效）

| 检查 | 结果 | 证据 |
|---|---|---|
| `tokentracker_hourly.credits` | 存在，`numeric` | information_schema |
| `tokentracker_hourly.cost_cny` | 存在，`numeric` | information_schema |
| 5 参 `cloud_ingest_usage` 含 credits / cache_observed | true / true | `pg_get_functiondef` |
| 6 参 `cloud_ingest_usage` | wrapper，委托 5 参；自身不含字段名 | 定义头部 |
| `account_usage_grouped` 含 `cost_cny` | true | `pg_get_functiondef` |
| 账号聚合缓存截断 | **无法回溯确认** | 无历史日志；只能确认当前缓存可重算 |

**分类：实际生效（登记缺失；缓存截断不可回溯确认）。**

### step 37（旧设备行删除 / 读侧 / 索引）

| 检查 | 结果 | 证据 |
|---|---|---|
| `tokentracker_leaderboard_snapshots.device_label` | 存在，`text` | information_schema |
| 唯一索引 `tokentracker_leaderboard_snapshots_device_key` | 存在 | pg_indexes |
| `leaderboard_public_page` 含 `device_label` / devices | true | `pg_get_functiondef` |
| 旧设备行删除 | 已执行（当前设备行由 refresh 重建） | 快照实况 |
| 2026-12-12 设备 SQL cron 退役 | **未完成** | 见下 |

**生产异常（本专项新增证据）**：托管库仍保留 cron job `tokentracker-leaderboard-devices`（jobid=3，`33 * * * *`），但它调用的 `leaderboard_device_snapshot_refresh()` 已被 step 37 删除：

- `to_regprocedure(...) IS NULL` → true。
- `cron.job_run_details`：从 2026-12-13 05:33Z 起每小时 `failed`，错误 `function public.leaderboard_device_snapshot_refresh() does not exist`；04:33Z 最后一次 `succeeded`。
- 托管迁移文件明确注明“SQL cron retirement block is self-host only and stays out”，因此 hosted 侧没有退役该 job。

**分类：部分生效。** schema/读侧生效；cron 退役副作用缺失，且形成每小时失败任务。

### step 38（排行榜聚合替换）

| 检查 | 结果 | 证据 |
|---|---|---|
| `leaderboard_hourly_dedup_v2` 仍读会话状态 | false | `pg_get_functiondef ~* 'account_session_states'` |
| 含 `source='trae-cn'` 小时分支 | true | 同上 |
| 排行榜总量恢复至 step 38 预期水平（`O(10^11)` 量级） | 是 | 只读快照 |
| 跨设备独立用量被 MAX 合并 | 是（缺陷） | W2 疑点 1 |

**分类：实际生效（登记缺失；引入 D1 缺陷）。**

## 3. 五类状态归类

| step | 已登记 | 实际生效 | 部分生效 | 已被后续替换 | 无法确认 |
|---|---|---|---|---|---|
| 36 | 否 | 是（字段/聚合/ingest） | — | — | 缓存截断是否执行 |
| 37 | 否 | schema/读侧 | **cron 退役缺失** | `leaderboard_device_snapshot_refresh` 已删除 | 旧行删除的精确时点 |
| 38 | 否 | 是（小时表 trae-cn） | — | — | — |

## 4. 风险

1. **重跑安装器会重复执行 36/37/38**：`install.cjs` 以缺少台账记录为“未安装”，会再次 EXECUTE。36/38 大多幂等，但 37 含 `DELETE ... WHERE device_id <> ''`，重跑会再次清空设备行。
2. **cron job 3 每小时失败**：不产生错误数据，但制造持续告警噪声；若未来有人重新创建同名函数，该 job 会突然恢复写入旧口径。
3. **台账不能作为“已安装”唯一真相**：必须同时核对函数/列/索引/权限。

## 5. 后续隔离模拟计划（未执行）

1. 在 `test/helpers/self-host-fixture.cjs` 的隔离 PGlite 中安装到 35，再手工执行 36/37/38 的 SQL 但**不写台账**，复刻生产状态。
2. 再运行一次 `install()`，记录：
   - 36/37/38 是否重新执行；
   - 37 的 DELETE 是否再次删除设备行；
   - 是否有函数/索引冲突；
   - 最终台账是否补齐。
3. 基于结果提出补偿方案（Business 批准后执行）：
   - 方案 A：安全的台账补登记（校验和匹配后才写入，不执行 SQL）；
   - 方案 B：新增 no-op 补偿迁移，写入正确的已安装记录；
   - 方案 C：修正安装器，使“已生效但未登记”可被显式认领。
4. **禁止**直接 INSERT 生产台账、禁止直接重跑生产安装器。

## 6. 结论

M01 是真实缺陷，且已产生一个运行中的失败 cron。当前只完成调查与证据固定，未修复生产。等待 Business 对补偿方案的选择。
