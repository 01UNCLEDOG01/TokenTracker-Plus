# TT-TRUST-V1 / P0-B — AStudio 云端同步、历史纠错与账户汇总

状态：研发完成，待总控合并与统一正式发布。基线 `origin/main=35981dc8d6d2577ea1846f73f35215d6cf61f4d3`（PR #42 / P0-A 已合并）。本专项不单独发版。

## W00 根因（实锤）

- 本机 `tracker/queue.jsonl` 中 `source="astudio"` 行数为 0；AStudio 数据只存在于 `session.queue.jsonl`（带 `usage_buckets` / `undated_usage`）与 `astudio-usage-facts.json`。
- 旧 `local-api.js` 读取时从 sidecar 即时派生 AStudio 行，所以本地统计正确；但云端上传 `drainQueueToCloud` 只消费 `queue.jsonl`，且 `src/commands/sync.js` 没有 AStudio producer。因此云端从未收到 AStudio 行，账户汇总当然缺失。
- 非 SQL source 白名单或 Dashboard 展示过滤问题；旧 `local-api.js` 的 undated 拆分求和还会丢掉仅含 `total_tokens` 的 `token_split_unknown` 记录，已一并修复。
- 生产云端是否已存在旧版 AStudio 错误数据：本专项无生产凭据权限，**ENV / UNKNOWN**，不读取凭据、不改生产数据。

## W01 本地到云端完整链路

- `src/lib/astudio-derived-rows.js`（新）：共享 canonical 派生（`astudioRowsFromSession` / `astudioUsageRowsFromSessions`）。`input_tokens` 不含 cache read；`reasoning` 不重复累加；dated 来自 model/时间 bucket；undated 标 `date_quality="unknown"`，不伪造日期；`token_split_unknown` 保留 raw total；unknown/partial 标记显式保留。
- `src/lib/local-api.js`：改用共享派生；sidecar 有 AStudio 行时从本地展示队列镜像中过滤掉 `source="astudio"` 的 queued 行，避免双计；无 sidecar 行时保留 queue fallback。本地 summary 仅 `all_time=1` 合并 undated，且不进 daily/rolling；本地 model-breakdown 仅 all-time 生成 `date-unknown:<model>` 桶。
- `src/lib/local-api/helpers.js`：`QUEUE_SKIP_KINDS` 增加 `astudio_undated`。
- `src/lib/astudio-cloud-sync.js`（新）：从 session 构建云快照；dated 按 `model|hour_start` 聚合为 hourly 队列行（直接使用 derived `row.total_tokens`，不重新求和重复计 reasoning）；undated 按 `model|date_quality|token_split_unknown` 聚合为全量快照；状态文件 `astudio-cloud-sync-state.json` 保存逐 key digest 与 `undatedDigest`；仅新增/变更 dated 行追加，消失 key 追加零值 tombstone；undated 变化时追加 `{kind:"astudio_undated",source:"astudio",content_digest,snapshot}` 控制记录；不写会话标题、正文、路径或凭据。
- `src/commands/sync.js`：在 vyceai 持久化之后、`compactPendingQueue` 之前调用 `persistAstudioCloudRows`；失败按非致命处理。
- `src/lib/sync/queue-upload.js`：`normalizeAstudioUndatedRecord`；`readQueueBatch` 返回 `astudioUndated`（`null` 无记录、`[]` 明确清空、最后一条控制记录生效）；仅 undated 变化也上传；每批 rows 的 `rowQuality` 显式含 false，支持清除已纠正 flags。
- Edge patches（`dashboard/edge-patches/`，已由 `npm run supabase:build` 生成到 `supabase/functions/`）：
  - `tokentracker-ingest.ts`：校验 `astudio_undated` 与 rows；调用 `cloud_ingest_usage_v2`；纯 undated 请求也支持。
  - `tokentracker-account-summary.ts`：`fetchAccountQuality` 调 `account_quality_payload`；支持 `all_time=1`；dated flags 合并到 totals；all-time 合并 undated 总量/split，响应增加 `undated`、`date_unknown_tokens`。
  - `tokentracker-account-model-breakdown.ts`：quality 覆盖/补齐各模型 `conversation_count` 与 flags并汇总到 source totals；all-time 追加 `date-unknown:<model>` 桶；pricing 非 priced 且有 tokens 标 `cost_is_partial`。
  - 其余 7 个 pricing edge patch 与既有 `acode`/AStudio 定价规则对齐，并保护 reasoning 不重复计费。
- 迁移 `migrations/20261218120000_astudio-cloud-sync.sql`：新表 `tokentracker_usage_quality`、`tokentracker_astudio_undated`（RLS、撤销 `PUBLIC/anon/authenticated`、仅 `service_role`）；`cloud_ingest_usage_v2`（SECURITY DEFINER + `search_path`，校验令牌/环境/格式后复用旧 6 参 `cloud_ingest_usage`，纯 undated 请求复刻设备 admission/throttle；quality upsert/delete；undated full snapshot 幂等替换；成功后 `leaderboard_touch_accounting_epoch()` 并清账户缓存）；`account_quality_payload`（dated quality 与 grouped canonical 按同 tz/offset day bucket 合并；undated 仅 `p_all_time=true`）；reset/erase 清理触发器（存在 hosted-only 表时创建）。不改变任何旧 canonical 返回类型。
- `scripts/self-host/manifest.cjs` 注册 step `52-astudio-cloud-sync`，frozen init 重新生成。

## W02 历史纠错与安全回补

- `src/lib/astudio-history-reconcile.js`：`buildAstudioReconcilePlan` 仅处理 `source="astudio"`，比较 missing/changed/extra，legacy extra 生成 tombstone，undated 全量快照，计算前/后/Δ Token 与费用守恒，强制 `otherSourcesTouched=0`；输出回滚队列记录/回滚 undated 快照与 `nextProducerState`。
- `scripts/astudio-history-reconcile.cjs`：默认只读 dry-run；`--apply` 必须显式 `--queue`、`--state`、`--audit-out`，先原子写审计/回滚 JSON，再 append 仅 AStudio 记录并 fsync，再原子写 state；拒绝 audit 与 queue/state 同路径；支持 `--cloud-snapshot`、`--sidecar/--home`、`--user-id/--device-id/--from/--to` 范围约束。
- 真实现状只读证据（脱敏汇总，见 `evidence/w02-real-sidecar-dryrun-summary.json`）：本机真实 sidecar + 空隔离云快照 dry-run 结果 `desiredDatedRows=23 / missing=23 / otherSourcesTouched=0`，计划 Token 641,706,855、会话 1,584；未写队列/状态/审计文件。真实生产云快照 dry-run 为 ENV，需总控使用生产只读导出执行。

## W03 账户汇总与全局展示

- 云端 `account-summary` / `account-model-breakdown` 与本地共用同一统计契约：AStudio dated 进入窗口统计、模型/工具/来源明细；all-time 追加 undated 桶并保留 unknown/partial、`token_split_unknown`；日期范围视图不混入 undated。
- 真实 self-host 全栈测试（PGlite 迁移 + 真实 edge handler）：验证 summary/model-breakdown 均出现 `source="astudio"`，dated totals 1,550 tokens / 3 conversations / `conversation_count_unknown` / `cost_is_partial` 保留；dated 视图不含 undated；all-time totals 为 2,327、`date_unknown_tokens=777`、`undated` 对象与 `date-unknown:total-only-model` 桶保留 `token_split_unknown`/partial/unknown。

## 发布顺序与回滚（W05 交接）

1. **先数据库迁移**（step 52 / `20261218120000_astudio-cloud-sync.sql`），确认新表、v2 RPC、`account_quality_payload` 存在且权限正确。
2. **再部署 Edge Functions**（先 `tokentracker-ingest` 支持 v2；`account-summary`/`account-model-breakdown` 强依赖 `account_quality_payload`，若顺序颠倒会 500）。
3. 发布桌面端本地代码（producer + queue upload 契约）后，正常同步会自动幂等增量上送；历史回补在隔离环境 dry-run 由总控审批后再执行 `--apply`（保留审计与 rollback JSON）。
4. **回滚**：Edge/DB 回滚到上一迁移版本前，先停止 v2 上传；旧 `cloud_ingest_usage` 与旧 canonical 函数未被改签名，旧客户端保持兼容；回滚后新表可保留或按审计快照清理（不得无差别删除历史资产）。本地 producer 可回退旧版 `dist`，不影响既有账本/队列/游标。
5. 未验证边界保持 **ENV**：真实生产 Supabase RPC、真实跨设备聚合、真实生产数据上传与历史云导出；本专项未使用真实账户令牌、未改生产数据库、未触发全量重传。

## W04 验证记录

- `npm run validate:fast`：通过（11 项，含 guardrails/versions/docs/perks/about；60 tools、GitHub About in sync）。
- `node --test test/astudio-cloud-sync.test.js test/astudio-cloud-sync-database.test.js`：11/11 通过。
- `node --test test/astudio-account-display.test.js`：1/1 通过（真实 self-host 全栈 summary/model-breakdown）。
- `node --test test/w7-reliability.test.js`：4/4 通过（migration 重构后重跑）。
- 相关回归：`cloud-access-edges`、`account-usage-dedup`、`backend-hot-path-guardrails`、AStudio P0-A/round2/local-api-model-id 均已通过（当前 worktree 在修复契约测试后执行）。
- `npm --prefix dashboard run build`：通过（dist 构建；fingerprint 已由 build 更新，dist 为 ignored）。
- `node scripts/check-edge-generated.cjs` / `npm run check:migrations-generated`：OK（仅历史 CRLF 已知例外 39/41）。
- 完整 Vitest（本机首次全量）：175/177 文件通过（1578 个用例通过）；`PerksPage.claims.test.jsx`（5s 超时）与 `LeaderboardPage.test.jsx`（30s 超时）在高负载下超时，无断言失败。同步最新 main（含 PerksPage 测试调整）后定向重跑两文件：**32/32 通过**。GitHub CI 作为最终门禁权威结果在 PR 回执中登记。
- 全量 `npm test` / GitHub CI、CodeQL、Security Admission：由 PR 门禁执行并登记（未在本地重复全量跑）。
- 本分支 PR #50（`https://github.com/01UNCLEDOG01/TokenTracker-Plus/pull/50`，head SHA 以 PR 记录为准）；集成基线 `origin/main=f6c1230e955243a9138feb8e3cdde51259a7668d`（含 E3-F 最新提交）。

## 安全与操作边界

- 未读取生产凭据，未修改生产数据库/账本/队列/游标，未创建 tag/Release，未改正式版本号（保持 1.60.0）。
- 未触碰其他 Agent 的分支、worktree 或现役 tracker 服务。
- 独立安全复审请求：新 `SECURITY DEFINER` RPC 的权限边界、v2 ingest 输入校验、undated 全量替换的租户/设备隔离及 reset/erase 清理触发器，建议由总控或安全负责人复核（已通过本地 PGlite 角色权限与设备隔离测试）。