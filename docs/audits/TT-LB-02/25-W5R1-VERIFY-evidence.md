# W5-R1-VERIFY｜正式验收证据

日期：2026-12-13（Asia/Shanghai）
执行人：新研发执行代理（接替上一 WorkBuddy 会话）
技术总控/验收：Business ChatGPT
正式合同：[24-Business-W5-R1-VERIFY-instruction.md](./24-Business-W5-R1-VERIFY-instruction.md)

## 0. 接手坐标与现场核对

| 项 | 值 |
|---|---|
| 工作树 | `D:/TokenTrackerPlus/worktrees/tt-lb-02`（沿用原树，未新建重复分支） |
| 分支 | `fix/leaderboard-accounting-parity` |
| 接手时本地/远端 HEAD | `7d8593fc4b77703511e4130bd789d09529975f37`（文档交接 SHA） |
| 研发冻结 SHA | `fc96097d614a42e005b5226d6db1baa0d2d2a27c`（核心计价与门禁代码） |
| 接手时工作树 | clean |
| 授权边界 | 未推 main、未部署生产、未改版本/客户端/已上线迁移校验和、未恢复生产数据、未 force-push |

现场核对命令与结果：

```bash
git -C D:/TokenTrackerPlus/worktrees/tt-lb-02 status --short --branch
# ## fix/leaderboard-accounting-parity...origin/fix/leaderboard-accounting-parity
git -C D:/TokenTrackerPlus/worktrees/tt-lb-02 ls-remote origin refs/heads/fix/leaderboard-accounting-parity
# 7d8593fc4b77703511e4130bd789d09529975f37  refs/heads/fix/leaderboard-accounting-parity
```

交接台账已纠正：正式合同原文归档为文件 24；START-HERE 改为区分文档交接 SHA 与研发冻结 SHA；旧 V01–V10 重建清单作废；明确正式字段为 `force_refresh`、历史 rollup 必须保留逐行可加分量、自托管统一计价仍属 W5-R2。

## 1. 测试环境准备（真实 handler、合成数据、隔离 DB）

- 扩展 `test/helpers/self-host-fixture.cjs`：
  - 默认关闭的故障注入：可指定 RPC / 数据表 / 请求方法 / 第几次调用 / HTTP 错误，`call:0` 表示该偏移的每次请求都持续失败；
  - 指定读取阶段的数据修改：在真实 RPC 事务提交后、下一个 RPC 前执行，造成真实的跨读取版本状态；
  - 全量请求记录：方法、路径、参数、分页 offset/limit、状态、返回行数与请求体；
  - 挂载真实 `tokentracker-leaderboard-refresh`、`tokentracker-leaderboard`、`tokentracker-leaderboard-profile` Edge handler；
  - 增加 `installRefreshSchema()`，安装 hosted refresh RPC 与 W4/W5 候选迁移。
- 修复 `test/w5-r1-refresh.test.js`：`force:true` → `force_refresh:true`；断言无 `skipped:true`；断言真实 RPC 与真实快照写入；先改数据证明金额变化，再重复刷新证明不累计；测试日期改为动态 UTC。
- 新增 `test/w5-r1-verify.test.js`：每项独立夹具，先生成有效旧快照，再注入故障或数据修订，逐字段比较 `user_id`、`device_id`、`total_tokens`、`estimated_cost_usd`、`rank`、`generated_at`。
- 所有数据均为合成数据、PGlite 隔离数据库、测试专用 JWT；未调用生产刷新凭据。

## 2. 正式验收命令与总结果

```bash
cd D:/TokenTrackerPlus/worktrees/tt-lb-02
NODE_PATH="D:/TokenTrackerPlus/repo/node_modules;D:/TokenTrackerPlus/repo/dashboard/node_modules" \
  node --test test/w5-r1-verify.test.js
# # tests 13 / # pass 13 / # fail 0 / duration_ms 136110.277

NODE_PATH="..." node --test \
  test/w5-pricing-components.test.js test/w5-r1-refresh.test.js test/w5-r1-verify.test.js \
  test/leaderboard-canonical-usage.test.js test/leaderboard-compact-wire.test.js \
  test/leaderboard-error-response.test.js test/leaderboard-machine-cluster-parity.test.js \
  test/leaderboard-read-error-response.test.js test/leaderboard-rollup-correction.test.js \
  test/leaderboard-trae-cn-hourly-source.test.js test/leaderboard-w4r-parity.test.js \
  test/leaderboard-w4r2-cursor-trae.test.js test/leaderboard-privacy.test.js \
  test/self-host-leaderboard-device-rows.test.js test/edge-pricing-parity.test.js \
  test/trae-fold-edge-parity.test.js test/account-source-parity.test.js \
  test/deepseek-time-priced-patterns-parity.test.js
# # tests 170 / # pass 170 / # fail 0

NODE_PATH="..." node scripts/validate-fast.cjs
# validate-fast: 11 项全部通过（exit 0）

git diff --check
# exit 0
```

原始日志（本地受控目录，不提交）：`D:/TokenTrackerPlus/.ci-logs/w5-r1-verify-final.log`、`w5-r1-verify-regression.log`、`w5-r1-validate-fast.log`。

## 3. V01–V10 逐项结果

所有项均执行真实 refresh handler；失败项均先建立有效旧快照，再注入故障，并逐字段比对前后完整快照。

| 编号 | 场景 / 实际命令目标 | 预期 | 实际结果 | 真实 RPC 与快照 | 状态 |
|---|---|---|---|---|---|
| V01 | 账号分量完整、设备主聚合迁到另一真实设备；`node --test test/w5-r1-verify.test.js --test-name-pattern=V01` | 返回 `trae_device_components_coverage`，旧账号/设备快照六字段不变 | HTTP 500，stage 匹配；DELETE/POST 快照请求均为 0 | 真实 `leaderboard_trae_pricing_components`、`leaderboard_usage_compact_by_device`；无写入 | PASS |
| V02 | 主聚合读取后插入正 Token 的 `glm-5.2` 分量，制造账号反向缺失 | 拒绝发布，旧快照不变 | HTTP 500，`missing>=1`，旧快照六字段一致 | 真实 `leaderboard_usage_compact` + 分量 RPC；无写入 | PASS |
| V03 | 真实 total rollup 1000 Token + 实时尾部 500 Token，侧车仅覆盖 500 | total 拒绝发布，rollup advance 不消除反例，旧快照保留 | HTTP 500；rollup 行仍为 1000；真实 `leaderboard_rollup_daily_advance_v2` 与 8 分片主聚合被调用 | 真实 total 快照未被覆盖 | PASS |
| V04 | 分量 RPC 请求失败 | 刷新失败，旧快照不删除不更新 | HTTP 500，stage `trae_pricing_components`；请求记录有 500 | 真实 RPC 失败；无 DELETE/POST | PASS |
| V05 | 证据第一页 offset=0 与后续页 offset=1000 分别持续失败 | 刷新失败，不用空证据池/未折算牌价覆盖旧快照 | 两个子场景均 HTTP 500，stage `trae_evidence`；对应 offset 的 GET 记录为 500 | 1001 条合成证据，真实第二页请求发生；无写入 | PASS |
| V06 | 设备预检阶段注入设备聚合 RPC 失败 | 账号与设备旧快照均不变 | HTTP 500，stage `device_coverage`；真实 RPC 500 | 无 DELETE/POST | PASS |
| V07 | 51 用户、每用户 21 条证据（首批次 1050 条）、TRAE/TRAE CN 不同版型证据 | 多用户分批、第二页参与金额、无重复遗漏、用户/版型隔离 | 首 page 1000 行、第二 page 正数行、至少 3 次证据 GET；读取总数等于 DB 数；高/低命中率金额可区分；版型金额 = 两版型分别折叠之和 | 真实 SDK 1000 行 range；真实快照金额逐用户核对 | PASS（隔离环境）/ 正式服务上限见下 |
| V08 | 动态 UTC 日期下 week/month/total 各一次真实刷新 | 均无 `skipped:true`，账号与设备金额真实写入 | 3/3 HTTP 200；账号/设备快照金额一致；无 throttle | 三个周期各自真实 RPC + 快照写入 | PASS |
| V09 | 真实刷新后调用真实 public list 与 detail Edge handler；无凭据/普通账号鉴权 | 匿名设备名、未授权金额、人民币账单、积分不泄露；权限合同保留 | 列表匿名行 `user_id/github_url/avatar_url=null`、`device_id` 仅空值；私密用户不出现；detail 对私密用户 404；无凭据 401、普通账号 force/month 403、week 路径 200 | 真实公开接口与真实快照 | PASS |
| V10 | 退出榜单、撤销设备、旧代次清理；month 快照作对照组 | 真实 DELETE + 真实写入，只影响 week | 退出账号及其设备行消失、撤销设备消失、保留账号 `generated_at` 前进；month 六字段不变 | 快照 DELETE 带 `generated_at` 过滤，POST 真实发生 | PASS |

### V07 服务上限证据缺口（如实登记）

- 已验证：真实 refresh handler 使用 `.range(page*1000, page*1000+999)`；隔离服务对 1050 行证据批次确实返回首页 1000 行并触发第二页；第二页证据参与最终金额。
- 未取得：目标托管服务的 `db-max-rows` 实际配置值。当前授权边界禁止调用生产刷新凭据，且未获准对生产配置做只读查询，因此不能把夹具上限冒充正式服务证据。
- 状态：V07 的隔离端到端行为 PASS；正式服务上限核对 **BLOCKED（需 Business/站主授权只读配置查询或提供正式配置证据）**。可行替代：由获授权方读取目标项目 PostgREST `db-max-rows` 配置或提供部署清单；若实际小于 1000，必须修改生产分页代码，不能只改夹具。

## 4. 并发一致性及原子性反例（均真实复现，不宣称已解决）

### P0 RELEASE BLOCKER A — 跨 RPC 读取版本不一致

- 反例 A：主聚合真实读取提交后，修订 `cache_observed_input_tokens`（600000，Token 分项不变），再让分量 RPC 与设备预检继续读取。
- 实际行为：六项 Token 覆盖校验通过，refresh 返回 200；快照 `total_tokens` 不变但 `estimated_cost_usd` 变为修订后的未折叠金额。日志：`# P0 RELEASE BLOCKER A: mixed-version snapshot published; no cross-RPC read version guard`。
- 结论：当前没有同一数据库快照/读版本，也没有有界版本复核与重试。**P0 RELEASE BLOCKER**，移交 W6/W7 集成治理。
- 最小修复方向：绑定单一读版本；若不可行，在写入前对主聚合/分量/设备做 bounded version recheck + retry，版本变化即整周期重试；不得发布混合版本金额。

### P0 RELEASE BLOCKER B — 快照发布非原子

- 反例 B：账号快照 POST 成功后，对第 2 次快照 POST（设备批次）注入真实 HTTP 500。
- 实际行为：handler 仍返回 200（设备 pass fail-soft）；账号金额与 `generated_at` 前进，但旧设备行已被 stale DELETE 清除且新设备行未写入，形成部分代次。日志：`# P0 RELEASE BLOCKER B: account generation committed, device generation lost; no atomic publish`。
- 结论：**P0 RELEASE BLOCKER**。本轮未引入全站大锁，未重写发布架构，问题未解决。
- 最小修复方向：先 staging 后原子切换，或将账号/设备行纳入同一事务边界；失败时不得先清理旧设备代次。

## 5. 门禁与授权核对

- W5/W4 定向、隐私、计价 parity：170/170 PASS。
- validate:fast：11/11 PASS；`git diff --check`：exit 0。
- 未修改 step38 及以前迁移或任何已上线迁移校验和；step39/40/41 候选代码未改。
- 未推 main、未部署、未改正式版本、未打包、未恢复生产数据、未 force-push、未删除历史研发成果。
- 未进入 W5-R2/W6；等待 Business 独立审查。

## 6. 状态

- V01–V10 隔离端到端：全部 PASS；V07 正式服务上限证据：BLOCKED。
- 两个真实 P0 发布阻塞已建立并登记，未宣称解决。
- 交付结论：**W5-R1 VERIFIED（隔离端到端）— READY FOR W5-R2 REVIEW，附 V07 正式服务上限证据缺口与两个 P0 发布阻塞，须由 Business 独立裁定。**
