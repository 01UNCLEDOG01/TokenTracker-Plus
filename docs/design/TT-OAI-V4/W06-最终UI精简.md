# W06｜最终 UI 精简（站主 2026-12-19 指令）

本轮只改界面与文案，**不改任何统计算法、补充量、首页累计数值、原始账本与去重守卫**。

## 1. 首页（UsageOverview）

- 移除 Token 总数下方两处文案：「含官方 OpenAI 账本补充 11.9B（估算）」与「总量混合实测、估算与未知数据」。
- 不保留空白占位，不新增替代说明、标签或图标；首页只呈现含补充量的 Token 总数（Mac 实测 `30.6B`，组件渲染期按当日账本刷新）。
- 实现方式为可逆 prop：`UsageOverview` 新增 `heroNotes = true`（组件默认行为不变，保留 TT-PRECISION-V1 的展示逻辑与其测试），`DashboardView` 透传，`DashboardPage` 传入 `heroNotes={false}`。两处渲染均为 `{heroNotes && …}` 守卫。

## 2. CODEX 卡片（CodexOfficialAccountPanel）

- 标题：`OpenAI 官方账户与本地 Codex 融合` → **`OpenAI 官方用量补充`**（en `OpenAI official usage supplement`，zh-TW `OpenAI 官方用量補充`）。
- 徽标语义纠正：原 `StatusBadge` 报告原始融合状态，其中「融合受阻（暂不合并）」与"补充量已计入首页"直接冲突。现改为按**补充量可信度**显示，输入为 `supplementTotal` 与 `supplementPrecision`：
  - 面板未启用 → `badge.disabled`；无数据 → `badge.no_data`
  - `supplementTotal == null`（fail-closed）→ `badge.unavailable`（暂不可用）
  - `precision = verified` → `badge.verified`（已核实，success）
  - `precision = degraded` → `badge.degraded`（粗略估算，warning）
  - 其余（含 `conservative`）→ `badge.conservative`（保守估算，info）
- 三项核心指标保持不变：累计 Token（本地 + 官方补充）/ 本地 Codex 账本 / 官方补充。
- 原始账本融合状态与技术限制（`hold_title`、`independent_title`、理论区间）仍保留在「展开明细」。

## 3. 文案（中 / 英 / 繁）

| key | en | zh | zh-TW |
| --- | --- | --- | --- |
| `official_account.codex.section_title` | OpenAI official usage supplement | OpenAI 官方用量补充 | OpenAI 官方用量補充 |
| `official_account.codex.badge.verified` | Verified | 已核实 | 已核實 |
| `official_account.codex.badge.conservative` | Conservative estimate | 保守估算 | 保守估算 |
| `official_account.codex.badge.degraded` | Rough estimate | 粗略估算 | 粗略估算 |
| `official_account.codex.badge.unavailable` | Not available | 暂不可用 | 暫不可用 |

zh / zh-TW 同步修正了原「融合」表述。

## 4. 测试与门禁

- `CodexOfficialAccountPanel.test.jsx`：15 处等待信号由 `fusion.status.bounded` 改为通用加载信号 `codex.section_title`；新增标题新文案、「徽标不含 fusion.status.bounded」、「hold 场景徽标为 badge.conservative」断言（融合受阻文案仍断言在明细 `hold_title`）。
- `UsageOverview.test.jsx`：新增 `keeps the hero to the bare total when hero notes are turned off`（`heroNotes={false}` 时无 `summary-official-supplement`、无 `[data-precision-details]`，主数字仍在）。
- Dashboard vitest：179 文件 / 1634 项全绿；`validate:fast` 11/11；`validate:copy` 2642 entries / 2066 keys used；`validate:locale` zh、zh-TW 均 100%；`vite build` 通过。

## 5. 数值不变证明

提交 `b674f45a` 落地后，双端实机读数（`/functions/tokentracker-usage-summary`，`all_time=1`）：

| 项 | Mac（7799） | Windows（7803） |
| --- | --- | --- |
| `total_tokens` = `billable_total_tokens` | 30,584,107,825（30.6B） | 134,098,636,295（134.1B） |
| `local_total_tokens` | 18,709,532,853 | 121,787,486,570 |
| `official_supplement_tokens` | 11,874,574,972 | 12,311,149,725 |
| `total_cost_usd` | 1,732.744050 | 7,709.055273 |
| 恒等式 | 18,709,532,853 + 11,874,574,972 = 30,584,107,825 ✅ | 121,787,486,570 + 12,311,149,725 = 134,098,636,295 ✅ |

- 补充量与 W01–W04 结论完全一致（Mac 11,874,574,972 / Windows 12,311,149,725），说明本轮未触碰算法与去重。
- `local_total_tokens` 较前次验收略有增长，属采集端持续入库的正常增量，与补充量无关。
- 精度端点仍以 `local_total_tokens` 为实测口径，未把补充量计入实测。

## 6. 截图

Mac：

- `screenshots/W06-mac-hero-clean.png` — 首页（30.6B / $1,732.74 / 10月13—12月19），下方两处文案已消失，无占位。
- `screenshots/W06-mac-codex-card.png` — CODEX 卡片：`OpenAI 官方用量补充` + `保守估算` + 15B / 3.2B / 11.9B。

Windows（Playwright + 本机 Chromium 实拍）：

- `screenshots/W06-win-hero-clean.png` — 首页（134.1B / $7,709.05 / 6月17—12月19），两处文案同样不存在（DOM 断言 `supplement:false, precision:false`）。
- `screenshots/W06-win-codex-card.png` — CODEX 卡片：`OpenAI 官方用量补充` + `保守估算` + 36.2B / 23.9B / 12.3B。

## 7. 双端验收

- Mac：`vitest` 定向 61/61（面板 20 + 概览 41）；`validate:fast` 11/11；`validate:copy` 2642 entries / 2066 keys；`validate:locale` zh、zh-TW 100%；`vite build` 通过；7799 实机 DOM 断言两处文案消失。
- Windows：同步至 `b674f45a` 后同样 61/61；`validate:fast` 11/11；copy 与 locale 一致；`vite build` 通过（1m 2s）。
- 两端截图均由真实数据渲染，未使用 mock。
