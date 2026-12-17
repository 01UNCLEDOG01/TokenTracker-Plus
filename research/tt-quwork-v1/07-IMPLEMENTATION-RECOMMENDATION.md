# 07｜IMPLEMENTATION RECOMMENDATION（只建议，未实施）

> 本文件是给 ChatGPT 总控的 W02 方案输入；本轮未修改任何源码、测试、配置或账本，未启动 W02。

## 1. 核心判断：DSH 解析内核可直接复用

| 复用对象 | 结论 | 证据 |
| --- | --- | --- |
| zstd 多帧解码（`core/zstd.js`） | **可复用** | 真实 QuWork 样本可解码（610,909 → 1,918,458 字节，843 行，0 parse error） |
| 文件名/目录布局识别 | **可复用** | `session.v4.jsonl.zstd` 满足现有 `isDshSessionLogName`；`sessions/<project>/<session-id>/` 结构一致 |
| `extractDshSessionUsage` / `parseDshIncremental` | **可复用** | 隔离样本：119/119 事件、四列合计全等；3 文件（含 2 seed）recordsProcessed=3、eventsAggregated=119、buckets=2、deferredMigrations=0 |
| `dshUsageToTotals` | **可复用** | 字段语义同为 disjoint counts；`total_tokens` 计算值与原始 `totalTokens` 逐条相等 |
| WorkBuddy 解析器 | **不复用** | 结构不兼容，识别 0；仅其“per-response 去重/credits”思路不可照搬 |
| 项目归属 pass | **可复用** | QuWork 日志头有 `cwd`，现有项目 pass 按 cwd 归属；需确认 project key 与 `cwd` 提取路径 |

## 2. 建议的 W02 变更（待批准，不改代码）

1. **新增独立 source：`quwork`**（推荐）而不是把 QuWork 合并进 `dsh`：
   - 理由：① 归属可区分（避免把 QuWork 计费/模型口径混入独立 DSH 统计）；② 两个数据根可独立启停；③ 现有 `dsh` 游标/历史行不受影响；④ 符合“不得仅凭模型名称认定工具归属”。
   - 内部复用 DSH 解析函数（可抽公共 helper 或让 `createDshAdapter` 接受 source/variant 参数）；不要复制粘贴一份新解析器导致口径漂移。
2. **发现层（唯一硬缺口）**：
   - 新增 `resolveQuWorkDshHome(env)`：默认 `path.join(os.homedir(), ".qurwork-desktop-dsh", ".dsh")`（Windows 与 macOS 同一相对结构；本轮只验证 Windows）。
   - 可选显式覆盖环境变量（例如 `QUWORK_DSH_HOME`），不要把 `DSH_HOME` 误当作 QuWork 根；若检测到 `DSH_HOME`/`TOKENTRACKER_DSH_HOME` 已指向同一 realpath，应走交叉去重而不是双计。
   - 扫描 `<quworkHome>/sessions/<project>/<session>/{session.v4.jsonl.zstd}`；复用现有 `resolveDshSessionFiles` 逻辑（建议参数化 root/sessionsDir）。
   - seed 会话（0 用量、无 `assistant/message`）自然产生 0 delta；无需特判，但游标应记录 `maxSeq` 避免反复读小文件。
3. **数据模型与队列**：
   - 队列 `source="quwork"`；`model` 沿用 `data.message.source.model`（`deepseek-flash`），确保与 DSH 行不混淆。
   - 可选增强：将 `message.source.replayState.response.responseModel`（`deepseek-v4-1-flash-261214`）作为只读 provenance/展示字段保存（如队列外附加字段或快照），但不要用它替换原始 model 除非产品明确要求；不得无依据建立价格映射。
   - `input_tokens`=uncached input；`cached_input_tokens`=cacheReadTokens；`cache_creation_input_tokens`=cacheWriteTokens（缺省 0）；`output_tokens`=outputTokens；`reasoning_output_tokens`=reasoningTokens（缺省 0）；`total_tokens` 由分项相加（不要直接读原始 `totalTokens` 以防未来字段变化导致重复计算）。
   - 积分：不写 `credits`/`total_cost_usd`（无数据），保持 0/缺省，UI 标注不可用。
4. **增量与重写处理**：
   - 沿用 `lastSeq` 水位 + per-session contributions 账本；QuWork 日志 append-only 规律已由单文件 seq 0..841 单调证实，但真实增量刷新/压缩重写尚未自然观察到（见 07 §5 主动测试）。
   - 对 `.zstd` 追加写/多帧情况复用现有 zstd frame 解码；若 QuWork 在会话结束时整体重写压缩，沿用 DSH adapter 的 format replacement 逻辑（通过 `sessionId` 识别，按贡献账本做替换而非叠加）。
5. **模型/会话统计层**：
   - 会话扫描器（per-conversation session scanner）若当前只列 DSH/WorkBuddy 会话，应同步支持 `quwork` source，避免“仪表盘计入但会话浏览缺失”。
   - 展示标签用“QuWork（内置 DeepSeek Harness）”；不要显示“DSH”或“WorkBuddy”。

## 3. 交叉去重方案（重点）

风险场景：同一个真实会话文件可能因 `DSH_HOME` 覆盖、用户复制/镜像、junction/symlink、或两个 source 同时扫描而被重复计入。

建议规则（按优先级）：

1. **realpath 根去重**：解析所有启用根（`~/.dsh`、QuWork home、显式覆盖）并 `fs.realpathSync`；相同 realpath 只由最高优先级 source 扫描一次，另一个 source 记录“被覆盖跳过”。
2. **嵌套根拒绝**：若一个根位于另一个根的 `sessions/` 内（或 realpath 前缀相同），跳过嵌套根。
3. **文件身份去重**：现有 DSH 游标用 path + inode/size/mtime；跨根镜像 inode 可能不同，需增加会话级键：`sessionId`（header.id）+ `responseId`（每次调用唯一）。建议贡献账本以 `(sessionId, seq)` 为主键、`responseId` 为校验；不同路径但同 `sessionId` 时按“先到/显式 source 优先”选一，禁止两处累加。
4. **事件级校验**：若同一 `(sessionId, responseId)` 在两个文件中 seq 不同（重写/迁移），按 responseId 去重并取较新文件的完整 seq 集；若 responseId 缺失则退回 `(sessionId, seq, timestamp, usage 四元组)` 哈希。
5. **模型名绝不作为归属键**：生产 queue 中 `deepseek-flash` 曾来自 `zcode`/`dsh`/`claude`；`deepseek-v4.1-flash` 来自 WorkBuddy；QuWork 两者都不是唯一标识。归属只能来自 root/source 前缀 + sessionId/responseId。
6. **已存在数据的防重**：如果用户此前设置 `DSH_HOME` 指向 QuWork 根、生产 `cursors.dsh` 已含 QuWork 路径，W02 上线时需一次性迁移这些游标到 `quwork` source 或继续按实时 path 排重；不得同时让两个 source 计入同一会话。本次生产游标中 QuWork 路径为 0，当前无历史纠偏需求。

## 4. 测试建议（W02 执行；本轮未跑全量）

1. **fixture 回归**：用 `samples/quwork-main-session/session.v4.jsonl.zstd`（脱敏、可入库）验证 `extractDshSessionUsage` 与 `parseDshIncremental`：119 事件、2 桶、四列精确等值、`maxSeq=841`。
2. **发现层测试**：伪造 `~/.qurwork-desktop-dsh/.dsh/sessions/...` 与 `~/.dsh/sessions/...` 的临时 home，断言两个 source 各自发现且无交叠；再放同一文件镜像到两处，断言只计一次。
3. **环境覆盖测试**：`DSH_HOME` 指向 QuWork 根时仅 `dsh` 或仅 `quwork` 一方计数（按拍板决策），不得双计。
4. **seed/无用量文件**：0 用量不写队列、不抛错。
5. **模型字段**：断言队列 model=`deepseek-flash`；若增加 responseModel 字段，断言不改变合计。
6. **主动增量测试（需单独授权）**：见 §5。
7. **回归范围**：仅定向跑 DSH/QuWork/WorkBuddy 相关单测与 fixture 测试；全量测试/发布门禁按站主偏好留到全部整改完成后统一跑一次，不反复全量。

## 5. 待授权的主动增量测试（W01-L03 缺口）

- 当前自然观察：0 新事件（文件 size/mtime/seq 不变）。
- 若总控/站主授权：在 QuWork 用**最小一次**请求产生真实新用量（不重启客户端），测试记录：
  - 调用前快照：文件 size、mtime、行数/seq、已有 119 事件合计、生产 queue/cursor 状态；
  - 调用后：新增 `assistant/message.data.usage` 条数与 seq、四列增量、模型/responseId 是否新增；
  - 隔离 DSH 解析增量是否等值、是否仅新增一次（重复解析不双计）；
  - 生产采集器若尚未上线 W02，预期仍漏记（对照组）；上线后应精确增加同量。
- 安全边界：只发 1 次最小请求；不删除/移动原始会话；不读取响应正文写入报告；只记录数字、seq、时间。

## 6. 未解决风险清单

| 风险 | 影响 | 处置 |
| --- | --- | --- |
| 标题生成请求无 usage | 可能少量调用未计入会话日志 | 记录为已知缺口；W02 不估算；可后续用官方额度明细核对 |
| 推理 Token 无拆分 | 只能得到包含推理的 output 总量 | 保持 `reasoning_output_tokens=0` 或标记不可用；绝不猜 |
| cacheWrite 字段未出现 | 本机为 0；跨 provider 可能非零 | 保留解析支持，不强制 |
| 积分/成本不可得 | 无法展示 QuWork 积分消耗 | 标记 NOT_AVAILABLE；不做账户抓取 |
| 子代理/后台任务用量归属 | 本机未见子代理；job 无 token 归因 | 若未来出现子代理会话文件，按同一 session 解析与去重；不重试未验证的 job 归因 |
| QuWork 升级（schema v5、路径变更） | 解析失效或漏采 | 监控 `session.v5`、`.zstd` 文件名与 home 路径；解析失败按现有 warnProviderParseFailure 告警，不静默 |
| 双源重复 | 若 DSH_HOME 覆盖或镜像 | 执行 §3 去重规则并加测试 |