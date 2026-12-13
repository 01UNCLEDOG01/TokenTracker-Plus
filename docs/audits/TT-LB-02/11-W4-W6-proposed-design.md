# W3-F｜下一阶段最小研发方案（P1/P2/P3）

日期：2026-12-13 17:36（Asia/Shanghai）
性质：设计建议，未实施；等待 Business 裁定。

## P1｜Token 聚合统一

### 目标

同一份用量在本机、云端账号、排行榜、详情使用一致语义；保留本地独立设备用量；保留有稳定身份的官方会话纠错；不构造无法识别的历史。

### 现状约束

- 小时表只有 `(user, device, hour, source, model)`，无采集路径、无 `session_id`。
- 会话状态表有 `(user, source, session_id)`，但只覆盖部分官方历史。
- 当前生产 trae-cn 只有一台设备，MAX 损失为 0；但第二台独立设备出现即会触发 D1。

### 建议（分两步，不宣称无损）

**P1-a 未来采集标识（必要改造）**

在小时行增加一个可空字段（例如 `collection_path`：`official_api` / `local_db` / `legacy`），或新增 `tokentracker_hourly_identity` 辅助表，记录 `(user, device, hour, source, model)` 的来源与可用的 `session_id`。旧行保持 NULL（= UNKNOWN），不回填猜测。

**P1-b 聚合规则**

1. 有稳定 `session_id` 的官方观测：继续用会话状态 LWW 作为该会话的规范值。
2. 本地库独有行：按 `(user, device, hour, source, model)` 保留，跨设备**求和**，不 MAX。
3. 无法区分来源的旧行：按设备求和保留（当前唯一可辩护的保守口径），并在产品/台账标记“来源未知，可能含官方快照副本”。
4. 禁止按比例分摊、按日期猜测、用会话状态总量相减。

### 需要 Business 裁定

- 旧历史无法区分时，是“按设备求和”还是“保留现状（MAX）并标注 UNKNOWN”？
- 是否接受在采集端升级前，排行榜与账号页对旧历史使用同一“按设备求和”口径？

## P2｜金额计价统一

### 目标

排行榜列表恢复 2026-11-15 的缓存证据折算；实际账单/积分独立；列表与详情一致；不按用户逐条发请求。

### 必要字段扩展

| 层 | 需要增加 | 兼容策略 |
|---|---|---|
| `leaderboard_usage_grouped` / `dedup_v2` | `cache_observed_input_tokens`（按行/按桶求和） | 追加字段，不改旧列 |
| `leaderboard_usage_pack`（compact wire） | 追加第 12 槽 `cache_observed_input_tokens`；保持 0–10 槽顺序 | `format` 升 v2 或解码端按长度兼容；旧边缘缺槽按 0 处理 |
| `leaderboard_usage_compact_by_device` | 同上 | 设备行同样需要折算 |
| `rollup_daily_v2` / `rollup_total_v2` | `cache_observed_input_tokens`；如需展示账单再加 `credits`/`cost_cny` | 新增列；旧行 NULL 视为未测量 |
| 快照表 | 如需榜单展示积分/账单，新增 `credits`/`cost_cny` | 不作为公开字段；仅授权视图 |

### Edge 改动

1. `tokentracker-leaderboard-refresh.ts`：刷新开始时**一次批量**读取本次涉及用户的 `tokentracker_account_trae_evidence`（按 `user_id IN (...)`），建立 `Map<user, edition -> model -> {hits,volume}>`；聚合循环调用现有 `foldTraeRowCost`；删除 `trae-cn ? 0`。
2. 账号 Edge 的 fold 实现作为唯一参考；保持 `foldTraeRowCost` 语义完全一致。
3. `tokentracker-leaderboard-profile.ts` 已有 fold，改为读取同一批量接口/同一证据映射，避免两套。
4. 公开接口不新增账单/积分字段；隐私过滤保持。

### 验收

- 同一批 Token 的 A–E 金额在舍入前一致；F 独立。
- 有/无/部分缓存证据三种行分别验证；不重复折算。
- 旧边缘 + 新 SQL、新边缘 + 旧 SQL 均不崩（缺槽按 0/未测量）。

## P3｜迁移与历史治理

1. **step 36/37/38 登记治理**：先在隔离库复刻“已执行未登记”状态，再选补偿方案（安全补登记 / no-op 补偿迁移 / 安装器认领）。禁止直接 INSERT 生产台账。
2. **M02**：按 `10-M02-cron-remediation-plan.md` 精确退役 jobid=3；保留 jobid=2。
3. **rollup**：按 `09-W3-rollup-analysis.md` 的有界分批方案；先隔离验证，再逐日 replace；不 TRUNCATE。
4. **生成产物**：`npm run supabase:build` 必须与 manifest/hosted 迁移一致；生成文件入库前核对 checksum。
5. **新旧客户端兼容**：wire 追加槽位保持旧前缀；旧客户端缺字段按未测量处理；不改变现有公开字段含义。
6. **发布顺序**：SQL 迁移（新增列/函数）→ 部署 Edge（读新字段）→ 回填/重建 rollup → 刷新快照 → 验收；每步可回滚。
7. **回滚**：保留旧函数定义与快照代次；Edge 可回滚到上一版本；rollup 按日快照恢复。

## 不做什么

- 不重写账号聚合架构。
- 不改动已安装迁移的校验和。
- 不把无法识别的历史按比例构造。
- 不用固定折扣/全局命中率倒推金额。
