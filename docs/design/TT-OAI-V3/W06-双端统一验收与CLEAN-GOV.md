> **W07 更新（重要）**：W07 已将融合算法升级为 `official-account-fusion/v4`，收紧非官方用量证明；`other_account` / `third_party` 默认不再进入下界。区间数值以 `W07-独立审查与修正报告.md` 为准。

# TT-OAI-V3 W06｜双端统一验收与 CLEAN-GOV

> 分支：`feat/tt-oai-v3`｜基线：`673555c50de35cf8c533910b1410292f6e72cec3`（v1.61.0，未修改 Tag/Release）
> 验收方式：真实 Mac / Windows 数据只读 + 隔离副本重放 + 数据契约断言 + 组件测试 + 生产构建；**未写生产账本、未回补历史**。

## 1. 双端真实数据结论

| 环境 | 官方账本 | 本地 Codex 账本 | V3 融合结果 | 结论 |
| --- | --- | --- | --- | --- |
| Mac（M6，主研发/首次实机） | alias `9d86de5adc41`（Team），lifetime 4,751,845,315，窗口 12-04～12-17，缺 4 天，身份 `unverified`，时区 `unknown` | 100 rollout，A（官方 alias）34 会话 1,232,302,309；B 66 会话 1,891,969,490；3 组同线程续写 | 无 provenance：`bounded`，lower 21,432,073,137 / upper 23,240,629,691 / 风险带 1,808,556,554；隔离重放 provenance：lower 21,854,748,490 / upper 23,237,818,789 / 风险带 1,383,070,299；exact 始终 `null` | 官方进入可信区间下界；身份绑定首方与 unknown 留在风险带 |
| Windows（PC-20231215YOKN，复杂兼容性） | alias `b44e81ce3333`（Plus），lifetime 9,577,219,960，窗口 11-05～12-17，缺 11 天，身份 `unverified` | 353 rollout 全部 `custom`；回放 64,604 事件：`first_party_bound` 293,396,037、`other_account` 716,090,129、`proxy_unverified` 16,247,528,522、`third_party` 3,418,315,474、`unknown` 3,248,639,954、`other_tools` 105,610,900,493 | 无 provenance：`bounded`，lower 127,929,525,100 / upper 139,112,090,569；重放后 lower 131,061,465,972 / upper 139,112,090,569；exact 始终 `null` | 多账户、第三方代理、custom Provider、缺失身份、跨设备同账户全部保持守卫关闭 |

跨设备发现：同一账户别名同时出现在 Mac 与 Windows（`9d86de5adc41`、`b44e81ce3333` 均双端可见），官方账本按工作空间汇总，因此**不能**用单机本地数值推定重叠或拆分。Windows 上 `9d86de5adc41` 的 716,090,129 被正确归为 `other_account`，未进入当前官方账户首方。

## 2. 统计面口径一致性（逐项）

`official-account/data-contract.js`（schema `official-account-fusion-contract/v1`）对每个页面给出唯一权威 basis；官方账本只提供日期桶与 lifetime，不具备 hour / model / device / session / request / project / cost / workspace 明细，全部 `official_attribution_dimensions=false`。

| 检查面 | basis（V3 bounded 实际） | 官方是否进入视图 | 双端验证结论 |
| --- | --- | --- | --- |
| 首页总量（today / last_7_days / last_30_days / lifetime） | `local_ledger_with_separate_fusion_range` | `false`（仅独立融合区间展示） | Mac / Windows 均未把官方 lifetime 加到本地总量；区间与本地账本分开展示，无重复累计 |
| CODEX 卡片 | 组件展示 `fusion` 预览 | 卡片内独立分区 | 官方账本、本地账本、第三方与其他来源、融合结果、数据质量五段可展开；默认收起，不再占据首页独立模块 |
| 模型明细 `model_breakdown` | `local_ledger`（`official_has_no_model_dimension`） | `false` | Mac 仅按本地会话模型聚合；Windows 的 `deepseek-*` / `glm-*` 等第三方模型保留在本地明细，不虚构官方模型 |
| 设备分布 | `local_ledger`（官方无 device 维度） | `false` | 官方工作空间不可拆设备；跨设备同账户用量不做推断性分配 |
| 日期筛选（日视图/趋势/热力） | `local_ledger`（`official_daily_buckets_not_merged_into_trend` / `official_has_no_hourly_dimension`） | `false` | 官方日桶不混入趋势与日期筛选；日期筛选结果仍为本地账本口径 |
| 排行榜 `leaderboard` | `local_ledger`（`official_has_no_session_or_device_dimension`） | `false` | 官方无会话/设备归属，不参与排行 |
| 成就 `achievements` | `local_ledger`（`official_has_no_session_or_model_dimension`） | `false` | 官方总量不计入本地成就进度 |
| 费用统计 | `local_ledger`（官方无 cost 维度） | `false` | 不为官方账本虚构费用，沿用本地定价统计 |
| 云端摘要 `cloud_summary` | `local_ledger`（`remote_official_payload_not_fused`） | `false` | 远端官方数据未融合进云端汇总 |

## 3. 工程验收记录

- 定向测试（Mac）：`node --test test/official-account*.test.js` → **166/166 通过**（含 V3 融合 4、V2 fusion 11、w04 6、w05 14、w10 6、provenance/w07/w08/w06 等）。
- Dashboard 定向测试：`CodexOfficialAccountPanel.test.jsx` → **6/6 通过**。
- 校验器：`validate:fast` **11/11 通过**；`validate-copy-registry`（2532 条，100% 覆盖）、`validate-locale-coverage`（zh 2532/2532、zh-TW 2532/2532）、`validate-ui-hardcode`、`validate-dist-assets` 全部通过。
- 构建：`npm run dashboard:build` 成功，指纹 `64bc5e0c44ebc401…`。
- 全量测试（Mac，仅执行一次）：`npm test` 共 5780 项，5682 通过、73 失败、25 跳过。失败分布于本次**未改动**的既有测试：`rollout-e3a2-behavioral-parity` 32、`rollout-e3a-behavioral-parity` 21、`ark-plan-limits-e3b-parity` 11、`serve-port-hint` 4、`local-api-e3d-behavioral-parity` 3、`generation-frozen-migration` 2；与本专项 diff（`official-account/fusion.js`、dashboard 面板/文案/测试）无交集，单文件重跑可复现。**全量门禁当前非全绿，发布前需由基线维护处理；本专项不宣称全量通过。**
- Windows 定向测试：`node --test test/official-account-v3-fusion.test.js test/official-account-v2-*.test.js` → 76/76 通过（worktree 补齐 node_modules junction 后）。

## 4. W04 交互落点复核

- `DashboardPage.jsx`：`RIGHT_CARD_ORDER_DEFAULTS = ["usageOverview","dataDetails"]`，不再传 `showOfficialAccount`。
- `DashboardView.jsx`：`rightVisible.officialAccount = false`，旧 localStorage 布局残留自动隐藏；保留 `case "officialAccount"` 兜底。
- `UsageOverview.jsx`：仅 `providerSource === "codex"` 时在展开区 `ModelUsageRows` 之后渲染 `CodexOfficialAccountPanel`。
- 面板状态徽标：未启用 / 暂无快照 / 精确融合 / 可信区间 / 融合受阻 / 独立账本；支持刷新与首次启用（带 confirm 保护），失败降级提示。

## 5. CLEAN-GOV 清理回执

- **Mac**：研究临时目录 `/Users/uncledog/Doubao/chats/2026-12-18/new-chat-6/tt-oai-v3-research` 与两个隔离目录 `/var/folders/lv/ymcj80195530lr7spkx_fy200000gn/T/tt-oai-v3-iso-0l4AJC`、`.../tt-oai-v3-iso-gOBArf` 已移入 `~/.Trash/`（后缀 `-20261218-124742`）；未清空废纸篓；未创建额外 worktree；用户未跟踪文件 `dsh-go-guide-settings.md` 未触碰。
- **Windows**：研究目录 `D:\TokenTrackerPlus\w05-v3-research`、临时 worktree `D:\TokenTrackerPlus\worktrees\tt-oai-v3`、隔离目录 `C:\Users\Administrator\AppData\Local\Temp\tt-oai-v3-win-TkNbI8` 均已移入系统回收站；worktree 内 `node_modules` junction 先行解除，`repo\node_modules\undici` 完好；`git worktree prune` 完成，`repo` 保持干净且位于 `main=673555c50`，分支 `feat/tt-oai-v3` 保留（`885f9a2e4`）。未清空回收站。
- 双端生产数据（`~/.tokentracker/tracker`）全程只读，未做历史回补、未改配置、未输出凭据/对话正文。
- 复用现有分支与资产，未新增大型工作树/备份；`v1.61.0` Tag/Release 未改动。

## 6. 遗留与发布前事项

- 精确融合继续 HOLD（双端真实样本均存在身份不可验证/覆盖不保证/缺日/时区未知），需后续证明身份稳定性与完整覆盖后才可能收敛为 exact；不要求强行消除 UNKNOWN。
- 全量测试中 73 项既有基线失败需在正式发布门禁前清零（不属本专项改动）。
- 生产环境 `session-provenance.jsonl` / `codex-provenance-usage.jsonl` 缺失为 1.61.0 安装晚于游标消费所致；本专项未回补，生产展示等价场景 A（`bounded` 区间），UI 在无本地 breakdown 时显示缺溯源提示。
