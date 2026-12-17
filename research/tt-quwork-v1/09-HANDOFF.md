# 09｜HANDOFF（交 ChatGPT 总控复审）

## 1. 交接对象与状态

- 交：ChatGPT（TT-Plus 研发总控）独立复审。
- 本轮范围：W00-L / W01-L 研究与只读取证，**已完成**（带两个明确未闭环项：ENV-01 客户端窗口不可见、ENV-02 增量主动测试待授权）。
- **未启动 W02**；未改源码、测试、运行配置、游标、生产账本；未提交 git、未合并 main。
- 冻结标识：`TT-QUWORK-V1-RESEARCH-FREEZE-20261217T0122Z`（时间戳为 UTC `2026-12-16T17:22Z` 左右完成快照；以 `FREEZE.json` / `SHA256SUMS.txt` 为准）。

## 2. 复审请优先核对

1. **漏记结论**：生产 `queue.jsonl`（最终快照 16,184 行）无 `qurwork`、无会话 ID、无 QuWork `responseModel`；`cursors.dsh.files` 151 个全部来自 `~/.dsh`；原始 119 事件 / 17,606,073 total 完全未入账。
2. **未误归类**：WorkBuddy 解析器对脱敏样本 0 条；同窗口 WorkBuddy 行（17 行）是其他数据；没有 `deepseek-v4-1-flash-261214` 行；仅有历史通用 `deepseek-flash` 行（zcode/dsh/claude，最近 12-10）。
3. **DSH 内核复用**：`extractDshSessionUsage` + `parseDshIncremental` 在隔离环境输出 119 delta / 2 桶 / 四列精确等值；真实 QuWork 根被 `DSH_HOME` 显式指定时同样 119 事件精确匹配（files=3）。
4. **字段语义**：`inputTokens` 是不含缓存的输入；`cacheReadTokens` 独立；`outputTokens` 包含推理但无独立 `reasoningTokens`；`totalTokens` 是单次调用合计（=三项之和），非累计；累计快照只在派生的 `sessionProjcache`。
5. **发现层差异**：现有 `dsh` 解析器仅未发现 `~/.qurwork-desktop-dsh/.dsh`；`scan-roots.js` 不支持 DSH/QuWork 配置；`install-resolver.js` 不处理它们。
6. **积分**：本地日志无积分字段；官网仅公开“注册 1000 积分、邀请各 1000、积分套餐/额度可查可追溯”；无公开 API/导出；当前账号额度未读取（客户端窗口不可见）。
7. **未闭环**：真实增量追加/压缩重写行为未在自然事件中观察到；标题生成 `session/title-llm-request` 无 usage 事件；账户侧汇总对账未做。

## 3. 需要总控拍板的三个决策

| 决策 | 选项 | 推荐 |
| --- | --- | --- |
| D1：QuWork 在 TT-Plus 中的 source 归属 | A. 新增独立 `source="quwork"` 并复用 DSH 解析内核；B. 直接把 QuWork 根并入现有 `dsh` source | **A**：独立归属、独立游标、独立展示；避免与独立 DSH 混算并便于防重 |
| D2：是否授权一次主动增量测试 | A. 授权 1 次最小 QuWork 请求验证增量（记录前后文件/seq/usage，不写正文）；B. 不授权，W02 前只保留静态证据 | 视站主是否愿意消耗 1 次 QuWork 积分；建议授权一次最小请求以关闭 W01-L03 |
| D3：模型展示口径 | A. 队列保留 `message.source.model`=`deepseek-flash`，另存/展示 `responseModel`=`deepseek-v4-1-flash-261214`；B. 以 responseModel 替换 model；C. 仅保留 deepseek-flash | **A**：不改写原始语义，同时把实际路由模型可追溯 |

## 4. 交付物清单与冻结

目录：`D:\TokenTrackerPlus\research\tt-quwork-v1\`

| 文件/目录 | 说明 |
| --- | --- |
| `START-HERE.md` | 总览与结论 |
| `01-CLIENT-IDENTITY.md` | 基线/身份/签名/目录/实例 |
| `02-DATA-SOURCE-INVENTORY.md` | 数据源清单与只读 DB 结构 |
| `03-USAGE-SCHEMA-CONTRACT.md` | 用量契约与 15 字段语义矩阵 |
| `04-COLLECTOR-OVERLAP-AUDIT.md` | 采集器审计与去重分析 |
| `05-REAL-USAGE-RECONCILIATION.md` | 离线对账、六类判定、增量观察 |
| `06-QUOTA-FEASIBILITY.md` | 额度公开信息与可行性 |
| `07-IMPLEMENTATION-RECOMMENDATION.md` | W02 建议（未执行） |
| `08-ENV-AND-BLOCKERS.md` | 环境与阻塞项 |
| `09-HANDOFF.md` | 本文件 |
| `samples/quwork-main-session/` | 脱敏真实样本（`session.v4.jsonl.zstd` / `.jsonl`、`usage-events.json`、`usage-aggregate.json`、`manifest.json`） |
| `isolated-reconcile/reconciliation.json` | 隔离对账最终机器结果（生产只读快照：queue 16,184 行、window 17 行、generation `gen-1797441655769-9d6f0278`） |
| `evidence/snapshots.json` | 环境与会话增量快照证据 |
| `tools/` | 复现用脚本（只读探针、ASAR 检查、脱敏构造、隔离对账） |
| `SHA256SUMS.txt` / `FREEZE.json` | 文件哈希冻结清单（生成于所有文档固化之后） |

## 5. 复现方式（不触碰生产）

```powershell
# 仅在独立目录构建脱敏样本（读取真实日志只读；输出写到 samples/）
node D:\TokenTrackerPlus\research\tt-quwork-v1\tools\build-sample.cjs <real-session-zstd> D:\TokenTrackerPlus\research\tt-quwork-v1\samples\quwork-main-session
# 隔离对账（队列/游标只写 isolated-reconcile/；生产仅只读）
node D:\TokenTrackerPlus\research\tt-quwork-v1\tools\reconcile.cjs
```

## 6. 禁止事项提醒（给下一阶段）

- 未获总控批准不得启动 W02、不得修改生产账本/执行迁移或云同步。
- 任何后续真实增量测试必须先获授权，且只能用最小一次请求，不得读取/落盘响应正文与凭据。
- 不得基于模型名做归属、不得把 `contextPressure`/上下文窗口当作累计用量、不得估算 Token 或积分。