# W6-R 交接记录

接收时间：2026-12-14 13:57（Asia/Shanghai）

## 1. 收到的指令

Business 通知：本专项后续研发改由反重力接手；停止新增研发任务，不再执行大规模测试；核对本地/远端 HEAD 与工作树；保留所有有效在途成果并记录完成程度；更新 START-HERE；归档最新 W6-R 整改指令及阻塞台账；确认有效成果已提交并推送；不得删除工作树/分支/历史证据；不部署、不推 main、不改版本。

本次交接消息中**未附带 W6-R 的具体技术整改条目**。因此没有开始任何 W6-R 代码改造；不存在被丢弃的 W6-R 在途代码。

## 2. 当前冻结状态

| 项 | 值 |
|---|---|
| 工作树 | `D:/TokenTrackerPlus/worktrees/tt-lb-02` |
| 分支 | `fix/leaderboard-accounting-parity` |
| 本地 HEAD | `88598f8a1865b1074800aeb56ad9c9085fd8ae7c` |
| 远端 HEAD | `88598f8a1865b1074800aeb56ad9c9085fd8ae7c` |
| 工作树状态 | clean，无未提交改动 |
| 主仓 | `D:/TokenTrackerPlus/repo`，未动 |

## 3. 已完成且已提交

- W5-R2-R：规范行 eligible、原始时间精度、共享证据分页、混合报告成本、真实自托管写入器、两用户两版型隔离。
- W6-A0/L01：排行榜 reported + unreported 分项，`$1.25 + $3.00 = $4.25` 真实 refresh 反例通过。
- W6-A：`p_to < through` total shard 真实反例 2000→1000 修复。
- W6-B/C：独立历史分量表、meta、combined 历史+尾部、覆盖缺口拒绝发布。
- W6-D：分批/断点/幂等/回滚重建工具及隔离演练。
- W6-E：ledger A/B/C/F 隔离演练；D 为 install 单事务回滚，未单独故障注入。
- W6-F：旧 cron jobid=3 退役方案与安装器不重建核对；未操作生产 cron。
- 专项 29/29；全量回归 197/197；ledger/重建/生成产物 8/8；validate:fast 11/11。

## 4. 未完成 / 未证实

- W6-R 技术整改：未收到具体条目，未开始。
- 生产历史原始行保留率、历史覆盖完整性：UNKNOWN。
- 生产查询计划、数据规模、重建批次耗时、峰值资源：UNKNOWN。
- 正式服务 `db-max-rows`：UNKNOWN/BLOCKED。
- H08：沿用现有 W4 rollup 回归，未新增独立 daily/total 触发器测试。
- H10：价格版本切换未单独注入；仅验证 observed 修订后 eligible 更新。
- H15：仅隔离方案与安装器核对，未操作生产 cron。
- W6-E D：未做故障注入，仅依赖 install 单事务。
- P0-A 跨 RPC 读取版本一致性：保留。
- P0-B 账号/设备快照发布非原子：保留。
- L02 独立自托管机器簇重复计价/失败保护：保留 W7。
- 自托管“设备独立排名”结构差异：未重构，待产品裁定。

## 5. 交接入口

- [START-HERE.md](./START-HERE.md)
- [29-W6-audit-and-design.md](./29-W6-audit-and-design.md)
- [30-W6-remediation-evidence.md](./30-W6-remediation-evidence.md)
- 本文件

## 6. 边界确认

未删除原工作树、研发分支或历史证据；未部署、未推 main、未改版本、未 force-push、未执行正式历史重建或生产 cron 修改。
