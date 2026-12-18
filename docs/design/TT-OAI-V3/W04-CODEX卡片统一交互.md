# TT-OAI-V3 W04｜CODEX 卡片统一交互

> 分支：`feat/tt-oai-v3`（基线 `v1.61.0` / `673555c50de35cf8c533910b1410292f6e72cec3`）
> 目标：把首页独立的「OpenAI 官方账户活动」模块整合进 CODEX 卡片，官方账本、本地账本、第三方与其他来源、融合结果、数据质量说明五类信息在同一处可展开审计；视觉整合先于精确融合完成，不因 `identity_stability=unverified` 阻塞 UI。

## 1. 改动清单

| 文件 | 变更 |
| --- | --- |
| `dashboard/src/ui/dashboard/components/CodexOfficialAccountPanel.jsx`（新增） | CODEX 展开区内的官方账户 × 本地 Codex 面板：状态徽标、四项摘要、可展开的五段明细 |
| `dashboard/src/ui/dashboard/components/UsageOverview.jsx` | `import CodexOfficialAccountPanel`；`ProviderExpandedSection` 新增 `isCodex = providerSource === "codex"`，在 `ModelUsageRows` 之后仅对 CODEX 渲染面板 |
| `dashboard/src/pages/DashboardPage.jsx` | `RIGHT_CARD_ORDER_DEFAULTS` 由 `["usageOverview","officialAccount","dataDetails"]` 改为 `["usageOverview","dataDetails"]`；移除 `showOfficialAccount={isLocalMode}` 传参 |
| `dashboard/src/ui/dashboard/views/DashboardView.jsx` | `rightVisible.officialAccount` 恒为 `false`（旧 localStorage 布局中残留的 `officialAccount` 自动隐藏）；移除未使用的 `showOfficialAccount` 解构；保留 `case "officialAccount"` 兜底渲染分支，防止旧布局 id 导致渲染异常 |
| `dashboard/src/lib/official-account-api.ts` | `OfficialAccountFusionPreview` 补充 `breakdown` / `local_breakdown` / `coverage` 可选字段（对应 V3 `fusion.js` 输出） |
| `dashboard/src/content/copy.csv` | 追加 32 条 `official_account.codex.*` 文案（module=dashboard / page=DashboardPage / component=CodexOfficialAccountPanel） |
| `dashboard/src/content/i18n/zh/dashboard.json`、`zh-TW/dashboard.json` | 新增 32 条简体 / 繁體翻译 |
| `dashboard/src/ui/dashboard/components/CodexOfficialAccountPanel.test.jsx`（新增） | 6 项 vitest 用例 |

未改动 `OfficialAccountActivityCard.jsx` 及其 12 项测试；该组件仍作为兜底分支与测试资产保留，只是不再出现在默认首页布局。

## 2. 面板结构（CODEX 展开区）

**收起态（默认）**：一行摘要 + 「展开明细」按钮。

| 摘要块 | 取值来源 | 说明 |
| --- | --- | --- |
| 官方累计 | `fusion.official_total_tokens`，回落 `current.summary.lifetime_tokens` | `official_account.codex.official_total` |
| 本地 Codex 账本 | `fusion.local_total_tokens`，回落 `provider.usage` | 与 CODEX 卡片本行用量一致 |
| 融合结果 | `exact` → 精确总量；`bounded`（`official_included=true` 且有上下界）→ `可信区间 lower ～ upper`；其余 → 「独立账本」 | 徽标同步区分 精确融合 / 可信区间 / 融合受阻 / 独立账本 / 未启用 / 暂无快照 |
| 第三方与其他来源 | `local_breakdown` 中 `local_codex_third_party + local_codex_proxy_unverified`，缺失时显示缺失 | 第三方端点与未验证代理单独可审 |

**展开态（五段）**：

1. **官方账户账本**：累计、窗口起止（`coverage.windowStart/windowEnd`）、活跃天数（`active_observed_days`）、缺桶天数（`coverage.missingDaysWithinWindow`）、方案与客户端（`account.plan_label`、`client.kind/version`）。
2. **本地 Codex 账本**：`local_breakdown` 七组件逐项十进制数值（首方已绑定 / 首方未绑定 / 第三方端点 / 代理未验证 / 其他工具 / 未知归属 / 其他账户）；若 `local_source === "local_queue"` 且无 `local_breakdown`，显示「本地溯源记录缺失，本地 Codex 用量暂按未知归属计入区间上界」。
3. **第三方与其他来源**：第三方端点、代理未验证、其他账户三项并列。
4. **融合结果**：`exact` 显示去重后可信总量；`bounded` 显示区间、区间说明、官方已并入总量说明、未确认重叠 `unreconciled_tokens`；其余显示独立账本说明。
5. **数据质量说明**：官方最近同步时间 + 由 `fusion.reasons` 映射的中文原因列表（复用 `official_account.fusion.reason.*`：未确认重叠 / 不一致 / 身份未验证 / 官方窗口 / 时区 / 覆盖 / 缺桶 / 过期 / 官方数据无效等）。

**交互**：

- 默认收起；展开按钮切换 `official_account.codex.expand` / `collapse`。
- 「刷新」调用 `postOfficialAccountAction("sync")`（`official_account.action.refresh`）。
- 未启用时展示说明 + 「启用官方账户活动」按钮，调用 `postOfficialAccountAction("enable", { sync: true })`。
- 接口失败显示 `official_account.codex.unavailable`，不抛出、不影响 CODEX 卡片其余内容。
- 金额格式复用 `useTokenFormat()`：摘要用 COMPACT、明细用 FULL，与官方账户卡片口径一致。

## 3. i18n 与守卫

- `node scripts/validate-copy-registry.cjs`：复制注册表 2532 条、2000 个使用 key，无缺失、无重复；`CodexOfficialAccountPanel` 内文案全部走 `copy()`，动态标签改为字面量 `copy("...")` 调用，不产生未使用 key。
- `node scripts/validate-locale-coverage.cjs`：zh 2532/2532（100%）、zh-TW 2532/2532（100%），覆盖率不低于基线。
- `node scripts/ops/validate-ui-hardcode.cjs`：`UI hardcode guardrails ok`（新组件无色值硬编码、无 JSX 裸文本）。

## 4. 验证记录

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 新增面板测试 | `npx vitest run src/ui/dashboard/components/CodexOfficialAccountPanel.test.jsx` | 6/6 通过 |
| 关联回归 | `npx vitest run UsageOverview.device.test.jsx __tests__/UsageOverview.test.jsx DashboardView.test.jsx OfficialAccountActivityCard.test.jsx` | 50/50 通过 |
| 生产构建 | `npm run dashboard:build` | 构建成功（dist 指纹 `154a85572dd73e91…`） |
| 文案 / 本地化 / UI 硬编码 | 见上第 3 节 | 全部通过 |

测试覆盖：未启用时的启用引导与 `enable` 调用；`bounded` 状态下的四项摘要、第三方求和（1200+300=1.5K）、展开后的五段明细与原因映射、缺溯源提示；`exact` 状态的精确总量与 `success` 徽标；`independent_only` 状态徽标；接口失败降级提示。

## 5. 遗留与交接

- 面板内仅展示账本级信息，不虚构模型、设备、请求、会话及费用明细；逐模型明细仍来自本地账本（`ModelUsageRows`）。
- 真实首页实机截图/目视验收与双端口径核对归入 W06。
- `OfficialAccountActivityCard.jsx` 与 `OfficialAccountActivityCard.test.jsx` 未删除（非临时资产，为现有测试资产，保留）。