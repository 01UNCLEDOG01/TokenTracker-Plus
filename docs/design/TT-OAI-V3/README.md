# TT-OAI-V3｜OpenAI 官方账户与 Codex 本地账本统一融合

> 状态：W00–W07 已完成；W07 采纳独立审查修正为 fusion v4（非官方用量需不重叠证明方可进入下界）。精确融合继续按守卫 HOLD；全量测试同环境基线对照确认 72 项既有失败与 V3 无关，发布前仍需基线维护清零。
> 正式基线：`v1.61.0`｜冻结提交：`673555c50de35cf8c533910b1410292f6e72cec3`｜仓库：`01UNCLEDOG01/TokenTracker-Plus`
> 分支：`feat/tt-oai-v3`

## 1. 专项定位

本专项是 TT-OAI-V2 的延续研发，不重复 V1/V2 已完成的研究与实现。V3 的核心变化：

1. **首页整合**：原先独立的「OpenAI 官方账户活动」卡片默认退出首页右栏，官方账本并入「CODEX」Provider 卡片，展开后可同时查看官方账本、本地账本、第三方/其他来源、融合结果与数据质量说明。
2. **证据分层融合**：在 V2 融合引擎上继续完善——当官方身份「可绑定但稳定性/合并资格未证明」时，不再一律退化为完全独立展示，而是在不放宽 `exact` 守卫的前提下给出包含官方账本的**可信区间**。
3. **真实 Mac 实机对账**：以本机 `~/.codex` 真实 rollout 与官方快照完成 W01/W02 实证，并据此固化守卫。

## 2. 交付物索引

| 阶段 | 文档 | 代码 / 测试 |
| --- | --- | --- |
| W00 | [W00-既有成果接管与剩余问题清单.md](./W00-既有成果接管与剩余问题清单.md) | — |
| W01 | [W01-Mac真实数据溯源.md](./W01-Mac真实数据溯源.md) | 只读研究脚本（结项清理） |
| W02 | [W02-官方账本与本地账本对账.md](./W02-官方账本与本地账本对账.md) | 对账表见文档 |
| W03 | [W03-证据分层融合与去重算法.md](./W03-证据分层融合与去重算法.md) | `src/lib/official-account/fusion.js`、`fusion-input.js`、相关测试 |
| W04 | [W04-CODEX卡片统一交互.md](./W04-CODEX卡片统一交互.md) | Dashboard `UsageOverview.jsx`、`CodexOfficialAccountPanel.jsx`、`DashboardPage.jsx`、`DashboardView.jsx`、i18n 与 vitest |
| W05 | [W05-Windows兼容性验证.md](./W05-Windows兼容性验证.md) | Windows 实机/数据验证记录 |
| W06 | [W06-双端统一验收与CLEAN-GOV.md](./W06-双端统一验收与CLEAN-GOV.md) | 定向回归 + 最终全量门禁一次 + 清理回执 |

## 3. 全程纪律

- 不修改 `v1.61.0` 正式 Tag / Release。
- 不重新研发 TT-OAI-V1/V2 已完成功能；不修改、重写生产账本（`queue.jsonl` 只读）。
- 不读取或输出账户凭据（auth.json、API Key、Cookie 一律不进入证据）。
- 不擅自执行生产历史账本回补；不购买 Supabase 付费服务；不影响 AStudio 生产同步链路。
- 不因节省 Token 降低研究与验证质量；普通研发批次通过门禁后连续推进。
- 精确融合继续受守卫约束：**不得**用「数值接近」推定重叠；无法证明时给区间或独立账本。
- CLEAN-GOV：只使用系统废纸篓处理临时资产，不永久删除，不清空废纸篓。

## 4. 关键结论速览

- **W07 修正（v4，最新口径）**：`OTHER_ACCOUNT` / `THIRD_PARTY` 不再默认视为已证明非官方；仅显式 `independent_third_party_billing` 或（官方为 Team 且）`distinct_team_workspace` 证明可进下界，其余进入风险带；身份 soft block 下 exact 仍恒为 `null`。真实双端 v4 下界/上界：Mac 20,113,085,430 / 23,240,629,691（A）或 23,237,818,789（C）；Windows 115,188,120,453 / 139,112,090,569。详见 `W07-独立审查与修正报告.md`。

- **Mac 真实样本（W01–W03）**：官方 alias `9d86de5adc41`（Team）、lifetime 4,751,845,315、窗口 12-04～12-17 缺 4 天、身份 `unverified`、时区 `unknown`；本地 100 个 rollout 中 A（官方 alias）1,232,302,309、B 1,891,969,490。V3 融合：无 provenance `bounded` lower 21,432,073,137 / upper 23,240,629,691；隔离重放 provenance 后 lower 21,854,748,490 / upper 23,237,818,789；`exact_total_tokens` 恒为 `null`。
- **Windows 复杂样本（W05）**：官方 alias `b44e81ce3333`（Plus）、lifetime 9,577,219,960、窗口 11-05～12-17 缺 11 天；353 个 rollout 全部 `custom`，多账户（另一账号 `9d86de5adc41` 的 716,090,129 归 `other_account`）、回环代理 16,247,528,522、第三方主机 3,418,315,474、缺失身份 3,248,639,954 全部分类保留；融合 `bounded` 区间 127,929,525,100～139,112,090,569（无 provenance）/ 131,061,465,972～139,112,090,569（隔离重放后）。
- **统一交互（W04）**：原首页独立「OpenAI 官方账户活动」模块默认隐藏，并入 CODEX 卡片展开区；五段明细（官方/本地/第三方与其他/融合结果/数据质量）与状态徽标完成，定向组件测试 6/6。
- **守卫与口径（W06）**：官方账本只进入独立融合区间，未加入首页总量、模型、设备、日期筛选、排行榜、成就或费用统计；所有统计面 basis 由 `official-account-fusion-contract/v1` 统一声明。双端生产账本只读，未回补历史；CLEAN-GOV 临时资产已入废纸篓/回收站。
- **门禁**：V3 定向测试（Mac 166/166、Windows 76/76）、dashboard 校验/构建全过；全量 `npm test` 5780 项中 73 项既有基线测试失败（与本专项 diff 无交集），发布前需基线维护清零。