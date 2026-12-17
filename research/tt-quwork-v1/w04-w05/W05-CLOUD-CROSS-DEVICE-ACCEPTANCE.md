# TT-QUWORK-V1｜W05 云端与跨设备数据完整性验收

- 验收日期：2026-12-17（Asia/Shanghai）
- 代码基线：`f0a4ba5f5d885ecfad4979aa1945f96798f71aea`（PR #27 合并后的 main）
- 范围：QuWork 行经统一队列上传到云端后的归属、去重、跨设备聚合语义与历史数据兼容性
- 授权边界：仅本地隔离 mock / 临时目录测试；未读取凭据、未访问生产数据库/账本/游标、未修改生产数据、未发起额外模型请求

## 1. 结论摘要

| 检查项 | 结果 | 证据 |
| --- | --- | --- |
| QuWork 队列行上传载荷完整保留 `source=quwork`、模型、小时、Token 分项、会话数 | **PASS** | `test/quwork-w05-cloud-cross-device.test.js` test 1（mock HTTP ingest） |
| 正常重复 drain 不重发；响应丢失后原字节重放由服务端幂等跳过，本地 queue 不变 | **PASS** | 同上：第二次 drain 0 请求；state 归零重放相同 payload，`inserted=0/skipped=2` |
| QuWork 来源归属为机器本地来源（非账户级快照） | **PASS** | `getSourceScope("quwork")==="local"`；`isAccountLevelSource("quwork")===false`；`personal` 过滤可见 |
| 云 ingest 通用 source 契约不设白名单拒绝 QuWork；按设备批次 `hour_start|source|model` 去重 | **PASS（源码契约）** | `supabase/functions/tokentracker-ingest/index.ts` 静态契约断言 |
| 云表按 `(user_id, device_id, hour_start, source, model)` 保留每设备身份 | **PASS（源码契约）** | `supabase/migrations/20261209000000_tokentracker_init.sql` |
| 云端账户聚合中 QuWork 走机器级分支：同 machine cluster 取最大规范行，再跨 cluster 求和 | **PASS（源码契约）** | `scripts/ops/account-usage-grouped-rpc.sql`：`NOT IN ('cursor','trae-cn')`、`DISTINCT ON (...machine_cluster_id, hour_start, source, model)`、`SUM(total_tokens)` |
| 历史 queue / project.queue 旧 DSH、WorkBuddy 行前缀逐字节保留 | **PASS** | 新增 test 3：seed 旧行 + 旧 cursor 后执行 `cmdSync --source=quwork` |
| 旧 DSH / WorkBuddy cursor 结构与旧 hourly bucket 语义保留；QuWork 使用独立 cursor 命名空间 | **PASS** | 同上；旧 bucket 的 `queuedKey`/`totalTokens` 保留，仅发生既有 schema 规范化（新增全零 totals，不合成用量） |
| 重复扫描幂等 | **PASS** | 再次执行同步后 queue/project.queue 字节完全不变，无重复 QuWork 行 |
| 合并后历史兼容回归 | **PASS** | 22 个相关测试文件：257 tests / 257 PASS（见 §3） |
| 新增 W05 隔离测试 | **PASS** | 3 tests / 3 PASS，exit 0（日志 `D:\qw-w05-cloud-cross-device-test.log`） |
| 真实生产云端上传 / 真实跨设备迁移 / 生产 RPC 实测 | **ENV / UNKNOWN** | 授权禁止操作生产数据库、账本、游标与读取凭据；无 staging 环境。未宣称生产云端实测通过 |

## 2. 隔离验证内容

### 2.1 上传载荷与幂等（test 1）
- 使用两个 source 行（旧 `dsh` + 新 `quwork`）构造临时 `queue.jsonl`，以本地 loopback HTTP mock 模拟 `tokentracker-ingest`。
- 断言 QuWork 行 `source/model/hour_start/input_tokens/output_tokens/cached_input_tokens/total_tokens/conversation_count` 完整到达服务端；旧 DSH 行同批保留。
- 第一次 drain 后 `inserted=2`，`queue.state.json` 的 `offset` 与 `cloudBaselineOffset` 等于 queue 字节长度，inflight 标记已清理。
- 第二次正常 drain 不发请求（`inserted=0`）。
- 将 state `offset` 归零模拟响应丢失重试：重放 payload 与原请求一致；mock 端按业务键幂等返回 `inserted=0, skipped=2`；本地 queue 文件逐字节未变。

### 2.2 云端归属与跨设备语义（test 2）
- 客户端：`src/lib/source-metadata.js` 将 QuWork 归为 `local`；`account-usage-dedup.js` 不将 QuWork 当账户级重复数据。
- ingest：源码对 `source` 统一 `trim().toLowerCase()`，无 QuWork 白名单/拒绝分支；同一设备批次内按 `hour_start|source|model` 取一条。
- 数据表：主键包含 `device_id`，同一小时/模型的不同设备行可分别存储，不互相覆盖。
- 账户 RPC：QuWork 不属于 `cursor`/`trae-cn` 账户级来源，进入机器级分支；同一 machine cluster 下多设备同 `hour/source/model` 取最大 canonical 行（避免同机多实例重复），跨 cluster 求和（跨设备累计）。
- **注意**：以上账户 RPC 为仓库 SQL 契约级验证，未在本地 PostgreSQL 或生产 Supabase 实际执行；真实服务器部署版本一致性保持 **UNKNOWN / ENV**。

### 2.3 历史数据兼容（test 3 + 合并后回归）
- 在临时 `HOME` 下预置旧格式：
  - `queue.jsonl` 两条旧 DSH / WorkBuddy 行；
  - `project.queue.jsonl` 一条旧 WorkBuddy 项目行；
  - `cursors.json` 旧 `dsh`/`workbuddy`/`hourly` 状态；
  - 一个隔离 QuWork v4 会话（短输入 123、输出 45、缓存读 67，总计 235）。
- 执行 `cmdSync(["--auto","--from-notify","--source=quwork"])` 后：
  - 旧 queue / project.queue 字节前缀完全不变，只在尾部追加 QuWork 行；
  - 旧 DSH / WorkBuddy cursor 深度相等；旧 hourly bucket 的 `queuedKey`/`totalTokens` 保留（仅新增全零 normalized totals）；
  - QuWork 获得独立 cursor 命名空间，统计行总 token 为 235；
  - 再次同步后两个 queue 文件字节完全不变，无重复行；旧行仍可解析且计数不变。

## 3. 合并后历史兼容回归（main `f0a4ba5` 代码）

在 `D:\TokenTrackerPlus\worktrees\tt-quwork-v1-w04w05`（基于合并后 main，且仅加入本轮测试/文档）执行：

```powershell
node --test --test-concurrency=4 test\quwork.test.js test\sync-quwork-integration.test.js `
  test\deepseek-harness.test.js test\deepseek-harness-migration.test.js test\dsh-project-usage.test.js `
  test\session-analytics-dsh.test.js test\workbuddy-homes.test.js test\workbuddy-project-usage.test.js `
  test\workbuddy-trace-file-race.test.js test\sync-workbuddy.test.js test\sync-workbuddy-repair.test.js `
  test\queue-stream-rewrite.test.js test\usage-queue-compaction.test.js test\rollout-cursor-durability.test.js `
  test\sync-cursor-checkpoint.test.js test\account-usage-dedup.test.js test\account-source-parity.test.js `
  test\account-pending-overlay.test.js test\local-api-e3d-behavioral-parity.test.js `
  test\local-api-account-view.test.js test\cloud-account.test.js test\product-facts.test.js
```

结果：**tests 257 / pass 257 / fail 0 / skipped 0**，exit 0（日志 `D:\qw-postmerge-histcompat.log`）。

新增 W05 测试：

```powershell
node --test test\quwork-w05-cloud-cross-device.test.js
```

结果：**tests 3 / pass 3 / fail 0 / skipped 0**，exit 0（日志 `D:\qw-w05-cloud-cross-device-test.log`）。

## 4. 观察到的非阻断差异（未擅自扩大改造）

- `dashboard/edge-patches/tokentracker-leaderboard-profile.ts` 的 `canonicalSource()` 将未列出的 QuWork 归入 `other` provider 分组；仅影响排行榜厂商分组标签，不影响总 Token 汇总、持久化或账本归属。建议作为后续展示优化单独评估，不在 W05 扩大改造。
- 真实生产云端是否已部署支持 QuWork 的同一版 ingest/RPC、以及真实跨设备上传后数据库汇总结果：**ENV / UNKNOWN**；需要 staging 或专项授权后才能实测。
- QuWork 真实积分/额度仍按 W04 结论保持 **UNKNOWN**；不因 W05 Token 上传通过而宣称积分已接入。

## 5. 冻结与停止点

- W04/W05 产物置于独立分支 `feat/tt-quwork-v1-w04-w05`（从 `f0a4ba5` 创建），不修改已合并的 PR #27，不合并 main、不发布、不改生产数据。
- 等待总控进行 W06 正式发布裁定。