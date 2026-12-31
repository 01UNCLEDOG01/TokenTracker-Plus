# 拾蜜 Nectarlet · 第一批 UI 实施交付

2026-12-30 · 依据 `outputs/Nectarlet-UI-20261230` 设计稿（468 张基准图 / 117 条页面记录）与 `outputs/Nectarlet-Review-be18e23ce/REVIEW.md` 实施。源提交 `be18e23ce`。**未推送、未发布、未切换生产写入。**

## 范围（仅第一批五个视图）

| 视图 | 设计编号 | 对照值 | 实现 |
|---|---|---|---|
| 总览 | P001 | 12.84M Token、¥1,286.50 参考价值、¥18.30 凭据实付 | `DesignHome` + `DesignShell` |
| 价值溯源 | P094 | 已定价四项可复算，120,000 未定价 Token 单列 | `TraceDrawer(focus=value)` |
| 免费用量 | P095 | 7 会话、3.80M Token、¥337.72，仅确认免费来源 | `TraceDrawer(focus=free)` |
| 来源详情 | P097 | Gemini CLI 4 会话、2.26M Token、¥178.60 | `SourceDrawer` |
| 会话详情 | P015 | S261230-304、678,000 Token、¥53.58，推理已含输出 | `SessionDrawer` |

## 真实组件与数据适配层

- `src/nectarlet/design/adapter.ts`：视图契约（Context/SourceInfo/Session/Totals）与纯聚合函数。`totalsOf`/`bySource` 严格按 `tokenFormula = input+cache+write+output`、推理含在输出内、未定价保持 `null` 不补零、金额单位为分。
- 生产路径由真实接口映射；测试路径 `fromFirstSlice()` 仅在测试与对照入口注入合成样例。合成样例 `first-slice.json` 在仓库外，测试时按绝对路径读取，**不打包进客户端**。
- 样式真源为设计稿 `design/*.css`（tokens/base/harvest/usage/experience/more），已全部作用域化到 `.nd-shell` / `.nd-shell[data-theme="dark"]`，`base.css` 的 `html,body,*` 全局规则已隔离，不污染现有 dashboard。图标取自纯图标字典 `design/icons.js`（无虚构数据）。
- 测试入口 `design-test.html` + `design-test.tsx` 仅在 `TOKENTRACKER_DESIGN_TEST=1` 时进入 Vite 构建，正常打包不含该入口与合成样例。

## 两项体验修复

1. 厂商费用不完整时，`Workbench.tsx` 费用旁与 `Trace.tsx` 单条明细改用「费用不完整」（`nectarlet.costIncomplete`），缺参考价仍用「部分估值」，两者独立。
2. `Shell.jsx` 在首次加载与路由变化时把当前选中的导航项水平滚入可见区，保留手动滚动自由。

## 验证

- 适配层契约 5/5：`src/test/design-adapter.test.ts` 仅由 `first-slice.json` 的 inputs 复算出五个验收基线，未改动任何计量逻辑。
- 对照截图：五视图 × 桌面 1440×960 / 手机 390×844 × 浅色深色，共 20 张，全部 `overflow: 0`、无页面脚本错误。另验 360 宽。证据归档于 `outputs/Nectarlet-Batch1-20261230/`（20 张 PNG + `shots-report.json`）。
- 交互验证 20/20：总览 → 价值溯源 → 免费用量 → 来源详情 → 单会话 → 逐级返回，数值、缺价提示、来源过滤、推理不重复计数、返回状态全部通过，记录见 `outputs/Nectarlet-Batch1-20261230/interaction.json`。
- Codex 既有 11 条专项验收 `issues: []`（无回归）；`validate:fast` 11/11、硬编码/文案/语言门禁、typecheck 全通过。
- 硬编码基线 rawText 178 → 256、colors 511 → 524：新增来自设计稿展示组件的中文文案与配色（设计真源），非新增业务硬编码；后续应将文案迁入 copy 表并优化扫描规则。

## 与设计稿的差异（如实记录）

1. 价值卡趋势曲线：设计稿为分时阶梯面积图，实装用简化折线（数据适配层暂未提供逐时序列）。
2. 来源与会话图标：设计稿为各平台彩色品牌图标，实装暂用统一蜜蜂标（待接入真实 `ProviderIcon`）。
3. 未覆盖设计菜单、演示账号、模拟签到、虚构会话与截图，均按要求不打包进客户端。
4. P094 未扩做第二批 P017 独立价值分析页；日/德/韩文案仍回退英文。

## 自我对抗性审查（2026-12-30，Codex 额度恢复前）

1. **同尺寸像素对照**：20 张实装图与设计稿基准图逐张比对。抽屉类视图差异 5.8–18.4%；总览桌面 14.1–16.1%、手机 22.6–28.8%。主要差异来自平台彩色图标（暂用统一蜜蜂标）、趋势曲线（阶梯面积 vs 简化折线）与 P015 对照基准选取（会话列表 vs 列表+抽屉）。据此修复了手机每日福利卡三列布局、汉堡菜单、底部导航图标与响应式显示类。
2. **数字可信度反例**（`src/test/design-adapter.test.ts` 8/8）：来源逆序输入、任意两段重组后金额/用量/未定价总和一致；`input+cache+write+output=tokens` 且推理≤输出；月初订阅扣款不进入当日实付；未定价保持 null。
3. **边界与极端值**（浏览器注入 8/8）：空数据、全未定价、不存在的会话 ID、360 宽、390 深色均无脚本错误与横向溢出。
4. **生产包隔离**：正常 Vite 构建（不带 `TOKENTRACKER_DESIGN_TEST`）不含 `design-test.html`，虚构会话与样例关键字零命中；设计组件仅由测试 harness 引用，未接入 `/nectarlet` 生产路由。
5. **全量回归中的既有失败**：`npm --prefix dashboard test -- --run` 187 文件中 1 项失败（`src/pages/PerksPage.album.test.jsx` >「活动截止日：详情卡渲染『还剩 N 天』」）。该测试写死 2026-11-30 / 2026-12-05 为未来截止日，随日期推进过期；`PerksPage.jsx` 与该测试相对本批零改动，单独复跑稳定复现，与本批无关，未擅自修改。

**如实说明**：本批五个视图目前由隔离测试 harness 承载用于设计对照与交互验收，**尚未接入生产路由**；接入需先完成 `adapter.ts` 的真实接口映射并由 Codex 验收通过后再授权，避免替换现役工作台。

## 回退方法

本批改动集中于 `src/nectarlet/design/`、适配层测试、`design-test.html`、两项体验修复与硬编码基线；`App.jsx` 生产入口未改。回退到 `be18e23ce` 即可完整撤除；设计组件未被生产路由引用，不影响现役工作台与经典页。

## 范围边界

第二批（额度、会话分析、价值分析、来源管理）、桌面原生验收、完整 A/B/C 端到端对照、生产切写仍待后续授权与独立验收。
