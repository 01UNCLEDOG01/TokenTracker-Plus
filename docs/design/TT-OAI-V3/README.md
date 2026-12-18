# TT-OAI-V3｜OpenAI 官方账户与 Codex 本地账本统一融合

> 状态：W00–W09 已完成（含 W09 集成阶段）；W09 在 fusion v5 基础上完成统一可信时间/过期失效、证据内容真实性验证、缓存失效与回补并发安全增强；基线整改已集成并完成完整门禁。精确融合继续按守卫 HOLD；历史失败总数经 W09 补登修订为 73 项（原表 72 项遗漏 `serve first-run forwards the installer DI into cmdInit`），现已全部整改并通过全量 `npm test`（5805 tests / 5780 pass / 0 fail / 25 skipped）。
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
| W07 | [W07-独立审查与修正报告.md](./W07-独立审查与修正报告.md)、[W07-全量测试基线逐项对照表.md](./W07-全量测试基线逐项对照表.md) | fusion v4、反例测试、原 72 项基线对照（W09 修订补登为 73 项） |
| W08 | [W08-可信证明链与覆盖边界审查报告.md](./W08-可信证明链与覆盖边界审查报告.md) | `non-overlap-proof.js`、`provenance-backfill.js`、fusion v5、proof 链与回填测试 |
| W09 | [W09-proof生命周期与证据真实性验证报告.md](./W09-proof生命周期与证据真实性验证报告.md)、[W09-基线整改集成与serve独立审查报告.md](./W09-基线整改集成与serve独立审查报告.md) | `non-overlap-evidence.js`、可信时间/缓存失效、证据内容验证、回补事务测试；基线 73 项整改集成、serve 审查与完整门禁 |
| W10 | [W10-最终发布收口报告.md](./W10-最终发布收口报告.md) | 生产默认无适配器 fail-closed 修复、W10 准入测试、双端真实浏览器实机验收与截图、最终门禁、正式 PR 材料 |

## 3. 全程纪律

- 不修改 `v1.61.0` 正式 Tag / Release。
- 不重新研发 TT-OAI-V1/V2 已完成功能；不修改、重写生产账本（`queue.jsonl` 只读）。
- 不读取或输出账户凭据（auth.json、API Key、Cookie 一律不进入证据）。
- 不擅自执行生产历史账本回补；不购买 Supabase 付费服务；不影响 AStudio 生产同步链路。
- 不因节省 Token 降低研究与验证质量；普通研发批次通过门禁后连续推进。
- 精确融合继续受守卫约束：**不得**用「数值接近」推定重叠；无法证明时给区间或独立账本。
- CLEAN-GOV：只使用系统废纸篓处理临时资产，不永久删除，不清空废纸篓。

## 4. 关键结论速览

- **W08 修正（v5，最新口径）**：`PROVEN_NON_OFFICIAL_COMPONENTS` 清空；`local_codex_third_party`、`local_codex_other_account`、`local_other_tools` 均须持有独立 proof store 中可追溯到真实 provenance/store 记录的结构化 proof，经 resolver 校验官方账户/工作空间/plan/有效期/证据来源后才可进入下界；queue 行自声明 proof、hostname-only、alias-only 证明一律拒收，缺失/冲突/过期/不适用进入风险带。真实 Mac v5：lower 4,751,845,315 / upper 23,240,629,691（A），风险带 18,488,784,376；Windows 按 W05 组件换算 v5：lower 9,577,219,960 / upper 139,112,090,569，风险带 129,534,870,609。详见 `W08-可信证明链与覆盖边界审查报告.md`。
- **W07 修正（v4，前序口径）**：`OTHER_ACCOUNT` / `THIRD_PARTY` 不再默认视为已证明非官方；仅显式 `independent_third_party_billing` 或（官方为 Team 且）`distinct_team_workspace` 证明可进下界。详见 `W07-独立审查与修正报告.md`。

- **Mac 真实样本（W01–W03）**：官方 alias `9d86de5adc41`（Team）、lifetime 4,751,845,315、窗口 12-04～12-17 缺 4 天、身份 `unverified`、时区 `unknown`；本地 100 个 rollout 中 A（官方 alias）1,232,302,309、B 1,891,969,490。V3 融合：无 provenance `bounded` lower 21,432,073,137 / upper 23,240,629,691；隔离重放 provenance 后 lower 21,854,748,490 / upper 23,237,818,789；`exact_total_tokens` 恒为 `null`。
- **Windows 复杂样本（W05）**：官方 alias `b44e81ce3333`（Plus）、lifetime 9,577,219,960、窗口 11-05～12-17 缺 11 天；353 个 rollout 全部 `custom`，多账户（另一账号 `9d86de5adc41` 的 716,090,129 归 `other_account`）、回环代理 16,247,528,522、第三方主机 3,418,315,474、缺失身份 3,248,639,954 全部分类保留；融合 `bounded` 区间 127,929,525,100～139,112,090,569（无 provenance）/ 131,061,465,972～139,112,090,569（隔离重放后）。
- **统一交互（W04）**：原首页独立「OpenAI 官方账户活动」模块默认隐藏，并入 CODEX 卡片展开区；五段明细（官方/本地/第三方与其他/融合结果/数据质量）与状态徽标完成，定向组件测试 6/6。
- **守卫与口径（W06）**：官方账本只进入独立融合区间，未加入首页总量、模型、设备、日期筛选、排行榜、成就或费用统计；所有统计面 basis 由 `official-account-fusion-contract/v1` 统一声明。双端生产账本只读，未回补历史；CLEAN-GOV 临时资产已入废纸篓/回收站。
- **W09 修正（最新口径）**：统一可信当前时间贯穿 `sync-service → fusion-input → resolver → fusion`，proof 跨 `valid_until` 立即失效；新增内容寻址证据存储与适配器验证，缺失/篡改/伪造/过期/归属错误全部 fail-closed；缓存签名纳入时间与证据内容；回补 helper 增加锁、文件身份、追加事务和回滚。具体见 `W09-proof生命周期与证据真实性验证报告.md`。
- **W09 首轮门禁（历史记录）**：W09 定向 official-account 测试 Mac 190/190、Windows 190/190，CODEX 面板组件 6/6；`validate:fast` 11/11，copy registry / locale / UI hardcode / dashboard build / dist assets 全过；当时全量基线沿用 W07 同环境 72 项既有失败对照（后修订补登为 73 项）。
- **W09 集成阶段门禁（最新）**：基线整改 `8956d969` 经独立审查引入 `feat/tt-oai-v3`（`d1555d38`），serve.js 独立加固 `0009b86f`；完整 `npm test` **5805 tests / 5780 pass / 0 fail / 25 skipped**；`validate:fast` **11/11**；Dashboard 构建通过、全量组件测试 **178 files / 1589 pass**（CODEX 面板 6/6）、dist 校验通过；official-account **190/190**；安全/兼容定向 **113/113**。详见 `W09-基线整改集成与serve独立审查报告.md`。

- **W10 最终收口（PR #53 复审修复后最新口径）**：生产默认链路移除本地 `EvidenceObjectStore` 隐式适配器，无显式可信来源适配器时 `evidence_resolver_missing` fail-closed；`exact` 守卫保持。PR #53 独立复审修复 `fc87bbb2`：CODEX 卡片本地 Codex 总量仅由六项互斥 Codex 来源组件 BigInt 求和，严格排除 `local_other_tools`；`local_breakdown` 缺失时不再回退 `fusion.local_total_tokens`，仅回退可信 `provider.usage` 或显示 `UNKNOWN（来源明细缺失）`；顶部指标统一为“第三方端点与代理”，展开明细新增“其他来源明细”。CodeQL 门禁修复 `230094ae`：`provenance-backfill.js` 保护文件哈希改为单描述符读取，消除 check-then-use（TOCTOU）high 告警，事务与拒绝边界不变；融合引擎未改动。Mac 完整 `npm test` **5808 tests / 5783 pass / 0 fail / 25 skipped**，Dashboard **178 files / 1591 pass**，official-account **193/193**，`validate:fast` **11/11**，`validate:dist` ok，安全兼容 **113/113**；Windows Dashboard **178/1591**、official-account **193/193**、`validate:fast` **11/11**、`validate:dist` ok、安全兼容 **108 pass / 0 fail / 5 platform skipped**；Windows 本机完整 root `npm test` 本轮未重跑，既有环境异常保留原记录（GitHub Actions Windows 双分片完整套件在 `230094ae` 通过）。双端实机截图已更新。正式 PR 提交总控最终独立审查；不合并 main、不发布 Tag/Release、不执行历史补采。详见 `W10-最终发布收口报告.md` 第 8 节。
- **W10 CODEX 卡片视觉重整（2026-12-18 返工，最新口径）**：在 P1/P2 口径修复之上只做呈现层重整，不改融合引擎与统计口径。官方累计为唯一主指标、本地 Codex 账本次之、第三方端点与代理降为辅助说明；新增六项互斥 Codex 来源构成条（BigInt 万分比、零值只留图例、明细缺失不画比例、`OTHER_TOOLS` 单列不并入 Codex）；融合结果按 `exact` / `bounded`（区间条 + 已确认/未确认分段 + 未确认重叠金额，不给伪中点）/ `independent_only` / `hold` 分别呈现；官方日桶改为窗口内逐日覆盖格（活跃/为零/缺失三态，`daily` 为空不画网格）；数据质量改为六枚摘要 chip，审计原因保留在展开区；展开区七项本地明细去重，第三方两项合并为“第三方端点与代理小计”。组件测试 8 → 17，Dashboard **178 files / 1600 tests** 全通过，official-account **193/193**，root `npm test` **5808 / 5783 pass / 0 fail / 25 skipped**（与基线一致，证明数值未变），`validate:fast` **11/11**，`validate:dist` ok。双端真实 Chrome 截图已替换（Mac hold + breakdown 缺失不画比例；Windows bounded 六项构成与区间条）。详见 `W10-最终发布收口报告.md` 第 9 节。
