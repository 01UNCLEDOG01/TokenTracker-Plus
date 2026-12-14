# W5-F/G/H/I｜粒度、自托管、rollup 与对账

日期：2026-12-13 18:54（Asia/Shanghai）

## 1. 账号页粒度差异（W5-F）

F01 已在真实组件上证明：同组两条 1000 input（一条 observed=1000、一条 0）逐行折算与合并后折算不同。

- `account-summary` 的 `cost_dims` 是整范围聚合；`account-model-breakdown` 的 compact dims 同样聚合；`leaderboard-profile` 是日级 dim。它们在聚合行上调用 `foldTraeRowCost`，因此会触发 F01 误差。
- 本机页与 W5 排行榜分量路径按规范行/分类粒度折算，是正确的参考。
- **未在本轮改造账号概要/模型明细/详情**，列为 W5 未解决缺陷。两个最小方案：
  - A：账号页也读取 `leaderboard_trae_pricing_components`，按 dim 汇总分量 fold 成本，替换 dim 级 fold；
  - B：新增版本化“计价分量”wire，账号页只读分量，不改 Token wire 前缀。
- 不把排行榜改成账号页的聚合 fold，以避免用错误口径统一正确口径。

## 2. 自托管写入器（W5-G）

- `scripts/self-host/local-backend.cjs` 的 `refreshSelfHostLeaderboard` 默认每 10 分钟运行；`TOKENTRACKER_LOCAL_BACKEND_LEADERBOARD_SNAPSHOTS=0` 时关闭快照，只做徽章。
- 托管生产使用 Edge cron；J2900 已退役。当前生产是否设置 `=0` **UNKNOWN**（不在本机可读的部署配置内）。
- 自托管默认写入器：
  - Token 走 `self_host_usage_hourly_dedup`（W4 账号语义）；
  - 设备按机器簇独立成行并**独立排名**（与托管 account-first 结构不同）；
  - 金额按设备逐个调用 `account-summary`，账号行也调用 `account-summary`；因此继承了账号页的 dim 级 fold 误差。
- 未改造，记录为独立兼容工作包；不得宣称两种部署模式已完全统一。

## 3. 历史 rollup（W5-H）

当前 `rollup_daily_v2/total_v2` 无 `cache_observed_input_tokens`，也没有 measured/unmeasured 分量。

设计：

1. 在两层 rollup 增加列：`cache_observed_input_tokens`（bigint），并增加 `fold_class`（`measured`/`unmeasured`）作为粒度键；或单独建 `rollup_components_v2`，避免改动现有唯一键。
2. 插入/更新/删除同步触发器必须同步分量行；迟到/修订按现有 replace 语义整组重算，不冻结最终金额。
3. 价格与证据是可变输入；rollup 保存“可重新估价的 Token/观测分量”，不保存最终金额真值。
4. 历史 total 读取：分量行 → Edge 用当前价格/证据重算；实时尾部同一合同。
5. 重建分批、逐日校验、可回滚；生产重建与迁移登记留 W6。

本轮只做设计，未改生产 rollup、未动 through。

## 4. 金额对账（W5-I）

- W5 未部署；生产快照仍是旧口径。离线参考（同一账号、UTC、价格版本 `bfdaee98f`、生产证据快照）：
  - W4 移除 Agent2API 重复后，榜单其他来源金额小幅下降；
  - TRAE CN 从 0 恢复为分量 fold 后估算值正向补回；
  - 合计仅作离线近似参考（精确美分估值已迁本地受控私有档案）。
- 不把历史 `¥[REDACTED_CNY]` 当目标；人民币展示汇率默认 7.2，实时汇率来源未在本地固定，**CNY 精确对账 UNKNOWN**。
- 逐来源/逐模型原始对账表仅存本地受控目录；公开档案只保留量级与相对关系。

## 5. 未解决

- 账号页/详情/模型明细的 dim 级 fold 误差（CONFIRMED）。
- refresh 端到端未在夹具执行（UNVERIFIED）。
- 自托管独立写入器仍用 account-summary 计价、设备独立排名（CONFIRMED 差异）。
- 历史 rollup 无分量列（CONFIRMED，W6）。
- CNY 汇率来源未锁定（UNKNOWN）。
