# TT-OAI-V3｜OpenAI 官方账户与 Codex 本地账本统一融合

> 状态：W00–W06 执行中（Mac 为主研发/首次实机验收环境，Windows 为兼容性验收环境）。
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

## 4. 关键结论速览（随各阶段回填）