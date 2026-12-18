# D04｜隔离原型、验收设计与后续工作包

## 1. 隔离原型现状

原型位置（随本研究分支提交）：

- `docs/research/TT-DOUBAO-V1/prototype/doubao-readonly-probe.cjs`
- `docs/research/TT-DOUBAO-V1/evidence/local-audit-2026-12-18.json`

原型性质：

- 默认关闭；必须显式传入 `--module=<上游 doubao-idb.js 本地路径>` 与至少一个 `--store=<数据目录>`（可重复传入多个 store）才会运行，并且只接受已存在的只读 LevelDB 目录；不写入应用目录、不接入生产账本、不上传网络、不影响现役安装树。
- 复用上游 `ad35042905c69456518349bc7cc827589a5d3de3` 的 `src/lib/doubao-idb.js`（临时 clone 于 `D:\TokenTrackerPlus\.temp\tt-doubao-v1-upstream`），仅作只读调研验证，并未复制到产品源码或 PR #52。
- 输出在进程内跨 store 按 `(sessionId, messageId, usageSignature)` 去重；会话/会话键用 SHA-256 截断哈希脱敏；只输出聚合数值/时间/轮次/会话计数/错误诊断/字段结构元数据；**不输出消息正文、提示词、凭据、会话令牌或原始聊天 ID**。
- 调用示例（仅本地研究）：

```powershell
node docs/research/TT-DOUBAO-V1/prototype/doubao-readonly-probe.cjs `
  --module "D:\TokenTrackerPlus\.temp\tt-doubao-v1-upstream\src\lib\doubao-idb.js" `
  --store "C:\Users\Administrator\AppData\Local\DoubaoWork\User Data\Default\IndexedDB\chrome_doubaowork-launcher_0.indexeddb.leveldb" `
  --store "C:\Users\Administrator\AppData\Local\DoubaoWork\User Data\Default\IndexedDB\chrome_doubaowork-text-picker_0.indexeddb.leveldb"
```

原型实证结果（2 个 DoubaoWork store）：解码错误 0；合并去重 21 个调用 / 2 个会话 / 2 个 conversation / 3 个 session 键；输入 2,642,033 tokens（system 177,698 / messages 760,916 / skills 18,596 / tools 1,684,823）；时间 UTC 2026-10-07T16:32:54.623Z–2026-10-19T22:20:18.248Z；2 个会话均匹配工作区 `.sessions` 目录。单 store 单次只读探针（含 Node 启动）实测：launcher 377.1ms、text-picker 524.1ms、chat 323.3ms；三 store 串行 1,228.7ms，属非正式 benchmark。

## 2. 已证实与尚未证实的能力

### 已证实（有本机真实数据与可复核证据）

- 豆包工作 2.41.19 历史 `chrome_doubaowork-launcher_0` / `chrome_doubaowork-text-picker_0` 存在结构化 `context_window_usage`，可被只读解析为 21 个精确输入调用；
- `context_window_usage` 四项字段真实语义为客户端上报的上下文占用拆分；四项之和可作为该次模型调用的输入 token；存在跨 store 重复快照，可按 `(session, message, usageSignature)` 去重；
- 对应工作区 `.sessions` 有 2 个会话匹配，可用上游 transcript 估算逻辑产出估算输入/输出（128 条 assistant 行，估算输入 7,738,207、输出 108,148），并实证旧会话中估算与精确保留窗口不一致（2.9289×，非受控误差率）；
- 上游默认硬编码路径/store 名在本机无法发现 DoubaoWork 数据；经典豆包 2.34.6 无该结构；
- 隔离原型做到了只读、聚合、脱敏输出、0 错误。

### 尚未证实（正式接入前的证据缺口）

- 当前版本（2026-12-18）活跃会话是否持续写入精确 `context_window_usage`：现有精确样本全部来自 2026-10-07/10-19，当前活跃 `chat_0` 无任务 usage 结构；新旧 store 的选择机制未知；
- 精确输出 token：本机无任何精确输出数据；输出只能估算且无法用真值验证准确率；
- 多子代理 / 多工具调用 / 跨日长会话 / 压缩重建 / 多产品并行运行的覆盖率与去重正确性；本机样本仅 `Agent-GeneralTask`、2 会话；
- Windows 运行中应用的文件锁/并发读写稳定性；macOS 路径、命名与权限完全未测；
- 上游 PR 自身的评审问题（`CHANGES_REQUESTED`；WAL partial-checkpoint 重放边界等问题）未在完整版本上验证；
- 长时间运行的性能、内存峰值与大 LevelDB 上限；当前只有 13.4 MB 小样本非正式数据。

## 3. 数据源兼容性结论

| 产品/版本 | 路径/store | 结构化 usage | 上游默认可见性 | 结论 |
|---|---|---|---|---|
| 豆包工作 2.41.19（本机） | `DoubaoWork` / `chrome_doubaowork-*` / `.doubaowork` | 有（历史 launcher/text-picker 21 calls） | 否（路径+白名单都不匹配） | 需重写发现逻辑并支持多产品/可配置 store；当前活跃 store 待验证 |
| 经典豆包 2.34.6（本机） | `Doubao` / `chrome_doubao-*` / `.doubao` | 无（`chatTaskDataMap`/`subAgentTaskDataMap`，无 `mainTaskDataMap`） | 路径匹配但 0 事件 | 不可由上游方案采集；只能 transcript 估算且有 3 个 trajectory |
| 其他版本 / macOS | 未测 | 未证实 | 未证实 | 列为验收阻断/后续实机验证 |

## 4. 实机验收条件（正式产品工作包必须满足）

1. **数据证据**：在至少一台真实安装上，用当前版本活跃对话复现精确 `context_window_usage` 持续落盘；若不能复现，只能声明 UNAVAILABLE/ESTIMATED 或延后精确链路，不得假装当前精确可用。
2. **隐私评审**：解码器不得持久化/记录/上传消息正文、系统提示、凭据；新实现需给出最小字段读取说明与内存/日志/崩溃转储风险处理；默认关闭，显式开启才采集。
3. **精度契约**：按 D03 实现组件级精度、缺失值 `—`、混合总量徽标、估算分项、未定价不造费用；首页与 session/detail/provenance 契约测试通过。
4. **去重/幂等**：同一快照重复读取、WAL 重放、跨 store/跨 agent 重复、同步重启、回填/淘汰等场景有失败回归测试与真实样本校验；同一会话 exact/estimate 输入互斥、不重不漏。
5. **输出估算披露**：在无精确输出真值前，所有输出及由输出推导的合计必须保持 ESTIMATED 标识，禁止宣称精确计费；给出估算误差边界说明。
6. **只读/安全**：不修改豆包应用、数据库、登录状态或安全配置；不绕过应用保护；共享读取失败只降级并记录诊断，不影响 TokenTracker-Plus 主流程。
7. **跨平台**：至少 Windows 当前版本实测；macOS 若无环境，明确记录未验证限制并不要默认开启不保证可用的精确采集。
8. **隔离原型**：默认关闭、不写生产账本、不上传云端、不影响现役安装树；与正式产品路径解耦。

## 5. 后续正式研发工作包建议（未授权，仅提案）

建议另立 **TT-DOUBAO-V2**（与 TT-UPSTREAM-V1 / TT-OAI-V3 解耦），分阶段：

- **V2-1 数据探测与版本兼容**：实现只在研究/诊断模式运行的只读 discovery，支持 `Doubao` 与 `DoubaoWork` 两个根及可配置 store 前缀；确认真实当前版本落盘路径/结构；不落生产账本。
- **V2-2 新模块化 adapter**：在当前 `src/lib/rollout/adapters/` 架构新增 Doubao adapter（只复用/重写经审计的 LevelDB/SSV 解码与去重思路，不整段移植上游 7,700 行旧单文件补丁）；注册 source metadata、sync 调度与测试。
- **V2-3 精度与产品契约**：按 D03 落 `usage_precision_by_component` 可选字段、缺失值语义、首页精确/估算分项、未定价展示；补全前后端类型一致性。
- **V2-4 验收与发布门禁**：以 D04 第 4 节验收条件为准，完成真实样本回归、隐私评审、Windows/macOS 限制记录后，由总控另行裁定是否准入正式发布。

## 6. 推荐处置：重写（选择性重构），不整体吸收

**推荐：不整体吸收上游 PR #1295；采用“重写/选择性重构”路线。**

理由：

1. 上游 PR OPEN、`CHANGES_REQUESTED`，不是已验收稳定实现；
2. 上游基于旧版单文件 `rollout.js`（1.5.57 架构），与本仓库 1.61.0 模块化 adapter 架构无共同历史，无法直接 merge/cherry-pick，整体搬入等于维护不可审计的 7,700 行旧补丁；
3. 上游路径/store 硬编码漏掉本机真实数据来源（豆包工作 `DoubaoWork`），当前版本活跃 store 无精确数据这一事实也未被上游覆盖；
4. 上游缺少组件级精度表达，首页/账本/未定价展示也未闭环。

值得复用的上游资产（重写时审慎参考并自写测试）：

- `doubao-idb.js` 的 LevelDB `.log`/`.ldb` 只读解码、Snappy 解压、V8 序列化值解码与 WAL 游标/去重思路（需重点修正 WAL partial-checkpoint 等评审问题并缩小内存暴露）；
- `context_window_usage` 字段解析与 `(session,message,usageSignature)` 去重思想；
- transcript 估算的结构化思路仅作为 ESTIMATED 来源，且需重审时间归属、固定开销与 authority 阈值（本机 128 vs 21 的冲突已证明阈值会忽略有效精确输入）。

## 7. 推荐状态与残余风险

- **推荐结论：D01–D04 研究完成；正式产品集成 HOLD（保留证据缺口，不进入代码集成）。**
- 若总控要求按三种最终状态归档：属于 **`BLOCKED — EVIDENCE GAP`**（针对“正式产品集成”而言；研究阶段本身无阻断，且已有最小精确输入真实样本）。
- 残余风险：
  - 当前版本活跃会话精确数据可能已停止产生或换了落盘位置；若后续实现假设它会持续出现，可能长期为空或时有时无；
  - 输出估算无真值、误差不可量化，且 transcript 时间归属/保留窗口会与精确输入冲突；
  - 上游评审未关闭的问题若原样复用会带进隐患；
  - 未定价模型若展示不当会产生“$0 或虚假费用”的产品风险；
  - 本地 LevelDB 属于应用内部数据结构，未来版本升级可能随时破坏兼容性，需版本探测与失败降级。
- 本研究阶段未修改 TokenTracker-Plus 运行时代码、首页、账本、生产配置或现役安装树；未合并/解除 PR #52；未改动 main 或 TT-OAI-V3 分支。