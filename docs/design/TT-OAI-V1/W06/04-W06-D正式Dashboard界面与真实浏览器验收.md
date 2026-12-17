# W06-D 正式 Dashboard 界面与真实浏览器验收

## 新增/修改界面文件

- 新增 `dashboard/src/lib/official-account-api.ts`：类型定义、`fetchOfficialAccountStatus`、`postOfficialAccountAction`；仅访问 localhost，POST 复用 `getLocalApiAuthHeaders`。
- 新增 `dashboard/src/ui/dashboard/components/OfficialAccountActivityCard.jsx`：正式“OpenAI 官方账户活动”卡片。
- 修改 `dashboard/src/ui/dashboard/views/DashboardView.jsx`：注册 `officialAccount` 卡片，右侧显隐增加 `officialAccount: Boolean(showOfficialAccount) && !screenshotMode`。
- 修改 `dashboard/src/pages/DashboardPage.jsx`：右侧默认卡片顺序加入 `officialAccount`，并向 `DashboardView` 传入 `showOfficialAccount={isLocalMode}`；不改变现有卡片与统计逻辑。
- 文案：`dashboard/src/content/copy.csv` 新增 97 个 `official_account.*` key，同步 zh / zh-TW 翻译；`validate:copy`、`validate:locale` 通过（de/ja/ko 未补新 key，运行时回退英文，既有覆盖率基线保持通过）。

## 展示能力

默认紧凑、按需展开、状态持久化记忆：

- 账户类型与套餐类型（仅作为展示标签，不作为账户身份）。
- 本地工作空间短 ID 与“仅本机隔离 · 未跨设备合并”提示。
- 官方累计 Token、最新官方日桶、单日峰值、活跃天数（官方日桶）、最近成功同步时间、当前/过期/错误状态徽章。
- 展开后：最长单轮运行时间、当前/最长连续活跃天数、窗口内缺失日期数、官方每日趋势（连续日期网格，缺失日期以虚线 gap 标识且 title 标明“官方未提供”，明确零值显示“明确 0”/低栏，不冒充缺失日）、官方每日明细表、数据来源与边界（协议版本、客户端版本、采集时间、官方时区状态、身份稳定性、隔离声明、自动同步信息）、停用与二次确认解绑控件。
- 大数默认使用现有 `useTokenFormat`/`formatTokens` 规范，支持“完整整数”切换；`localStorage` 持久化键：`tt.officialAccount.expanded`、`tt.officialAccount.fullInteger`。
- 45 秒可见轮询并在页面可见性变化时刷新；不引入 `screenshotMode` 之外的新隐藏逻辑，不改变首页总量或现有 Codex 卡片。

## 真实浏览器像素级验收

使用系统 Microsoft Edge（Playwright 驱动，无头 Chromium，视口 1440×1600，zh-CN）对隔离验收服务器进行真实渲染与交互：

1. 紧凑卡片：标题、指标、最新日桶、单日峰值、活跃天数均可见，加载占位消失。
2. 真实点击“展开明细”：趋势图、每日明细、数据来源与边界、停用/解绑按钮全部渲染；缺失日期以虚线 gap 展示，明确 0 单独标注。
3. 点击“完整整数”：完整千分位整数显示，`localStorage` 写入 `"1"`。
4. 刷新页面：展开状态与完整整数偏好均恢复；`consoleErrors` 为 0。

验收对象分两类：

- **真实个人 Plus 数据**：使用 W05-R1 捕获的真实个人 Plus 隔离快照复制到 W06 仓库外隔离数据目录，通过 W06 正式 `OfficialAccountSyncService` 与正式本地 API 渲染；真实截图保存在仓库外 `TT-OAI-V1-W06/evidence/w06-real-ui-{compact,expanded,full-integer}.png`，不含原始身份信息或令牌，不提交仓库、不写入本目录。
- **可归档合成验收截图**：使用完全合成 fixture 数据（`acct_synthetic_demo_0001`、4 个日桶含明确 0 与缺失日），归档至本目录 `evidence/dashboard-official-account-{compact,expanded,full-integer}.png`；对应交互日志 `evidence/dashboard-capture-log.json` 全部为 true（`rememberedExpanded`、`rememberedFullInteger`，`consoleErrors: 0`）。

## 视觉核查结论

- 卡片与现有右侧卡片视觉风格一致，默认紧凑不挤压现有首页布局。
- 长数字与中文标签无重叠、无截断；趋势图与明细表顺序清晰。
- 缺失日不显示为确认零；明确零与缺失日在图、表均有区分。
- 既有 Dashboard 卡片及历史统计仍保留，官方账户卡片独立呈现且不并入首页总量。