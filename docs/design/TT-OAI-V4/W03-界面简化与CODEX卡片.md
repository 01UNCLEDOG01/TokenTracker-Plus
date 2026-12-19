# W03｜界面简化与 CODEX 卡片

> 代码：`dashboard/src/ui/dashboard/components/CodexOfficialAccountPanel.jsx`、`UsageOverview.jsx`、`DashboardView.jsx`、`dashboard/src/pages/DashboardPage.jsx`
> 文案：`dashboard/src/content/copy.csv`（+44 键）、`i18n/zh/dashboard.json`、`i18n/zh-TW/dashboard.json`（各 +43）、`i18n/{zh,zh-TW}/core.json`（各 +1）
> 测试：`CodexOfficialAccountPanel.test.jsx`（20 项）、`UsageOverview.test.jsx`（35 项）

## 1. 首页 hero

```
TOKEN 总数
30.5B
含官方 OpenAI 账本补充 11.9B
$1,720.00
```

- 新 prop `summarySupplementValue`：`DashboardPage` 从 `summary.official_supplement_tokens` 取值（>0 才显示）；经 `DashboardView` 转发给 `UsageOverview`；
- 文案键：`usage.summary.includes_official_supplement`（zh / zh-TW 各 1 条）；
- 只增一行脚注，不动费用、日期范围与其它摘要。

## 2. CODEX 卡片默认态（三个数）

| 区块 | 内容 | data-testid |
| --- | --- | --- |
| 累计 Token（本地 + 官方补充） | 本地 + 补充 BigInt 相加；任一缺失显示 `metric.missing` | `codex-metric-combined` |
| 本地 Codex 账本 | 仅本地 Codex，不含其他工具 | `codex-metric-local` |
| 官方补充 | 本地采不到的用量：其他设备、云端任务、Dot；fail-closed 时显示 `supplement_unavailable` | `codex-metric-supplement` |

底部一行证据脚注（`codex-evidence-caption`）：`官方账本 14.4B · 保守估计 · 33 / 44 天 · 展开查看官方原始累计、来源构成与覆盖`。

标题右侧保留融合状态徽标（`融合受阻（暂不合并）`）与「立即同步 / 展开明细」——状态异常必须可见，不能藏进展开区。

## 3. 展开区（默认全部折叠）

折叠内容（`expanded` 为真才渲染）：

1. 融合结果 — 两本账暂不合并、原因说明；
2. 本地 Codex 来源构成条 — 六项互斥来源，缺失时明确「来源明细缺失，暂不绘制构成比例」；
3. 官方日桶覆盖 — 窗口内逐日三态格（已观测 / 为零 / 缺失）；
4. 数据质量摘要 — 账户 / 工作空间 / 时区 / 覆盖天数 / 未知归属 / 最近同步。

新增补充明细块（`codex-supplement-detail`）：

- 公式行：`官方 14,390,347,188 − 本地已计 3,149,988,860 = 补充 11,874,574,972`；
- 规则行：逐日 `max(0, 官方日 − 本地同日 Codex)`，不把官方差额直接当成 Dot；
- 补充窗口 `2026-11-05 ~ 2026-12-18`；
- 精度 `保守估计（7 条限制）` + caveat 列表（`official_merge_blocked:<reason>` 通过模块级 `caveatText()` 参数化翻译，未知键回落原文）；
- 被阻断原因（`supplement_blocked`）；
- 其他官方工作空间：`team · 官方累计 4,751,845,315 · 未计入（无法排除重叠）`；
- 本地 Codex 账本、融合判定依据、数据质量说明。

## 4. 视觉一致性

- 三个指标沿用既有 `MetricBlock` 排版（数值 + 单位 + 说明），与 ZCODE / DeepSeek / ANTIGRAVITY 卡片同一套间距与字号；
- 不再把「跨度巨大的全工具融合区间」放在默认区；
- 深色模式沿用 `oai-gray-*` 变量，无新增硬编码颜色（`validate-ui-hardcode` 通过：colors=511 / rawText=174）。

## 5. 测试

`CodexOfficialAccountPanel.test.jsx` 17 → 20 项：

- 默认只渲染三数，不渲染融合区间 / 构成 / 覆盖 / 质量 chip；
- `expandDetails()` 后原 8 项明细断言全部保留；
- 新增 SUPPLEMENT fixture、默认三数断言、fail-closed（`supplement_unavailable`）、补充推导说明（公式 + 逐日规则 + 窗口 + 精度）。

`UsageOverview.test.jsx` +1 项：有补充量时渲染脚注、无补充量时不渲染。

Dashboard 全量：**178 文件 / 1604 测试全绿**；`vite build` 通过。

## 6. 截图

- [`screenshots/W03-mac-home-supplement.png`](./screenshots/W03-mac-home-supplement.png) — 首页 hero：30.5B + 含官方补充 11.9B
- [`screenshots/W03-mac-codex-card.png`](./screenshots/W03-mac-codex-card.png) — CODEX 卡片默认三数 + 证据脚注
- [`screenshots/W03-mac-codex-expanded.png`](./screenshots/W03-mac-codex-expanded.png) — 展开后的补充量推导、caveat、其他工作空间未计入
