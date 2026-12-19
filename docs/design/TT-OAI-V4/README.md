# TT-OAI-V4｜官方消耗补全与产品目标纠偏

> 状态：W00–W03 完成，W04/W05 进行中｜基线 `main` = `d3ec5420`（v1.62.0 已发布）
> 分支：`feat/tt-oai-v4-supplement`｜候选版本：v1.63.0（版本号待总控裁定）
> 授权令边界：只提交 Draft PR 与发布候选，**不合并 main、不打 Tag、不发 Release**

## 1. 为什么有 V4

V1–V3 把「OpenAI 官方账本」当成一条要证明的**融合链**来做：身份绑定、非官方来源 proof、上下界区间、exact 守卫。这条路线在证据上是对的，但它不是站主要的产品。

站主的真实需求只有一句话：**TokenTracker Plus 采不到 Dot 的消耗，要用 OpenAI 官方账本把这块补进首页累计总量，并扣掉本地已经统计过的部分。**

因此 V4 收敛为三件事：

1. 官方补充量（`official supplement`）= 官方账本 − 本地同口径重叠，逐日取正差额；
2. 首页累计 Token 总量 = 原本地累计 + 官方补充量；
3. 默认界面只留三个数：**累计 / 本地采集 / 官方补充**，来源构成、账户证明、覆盖范围、统计精度全部收进展开详情。

V1–V3 的研究与实现不做重复研发：fusion 引擎、proof 链、指纹与 fail-closed 全部保留原样，只是不再是首页的主角。

## 2. 交付物索引

| 阶段 | 文档 | 代码 / 测试 |
| --- | --- | --- |
| W00 | [W00-目标纠偏与覆盖核查.md](./W00-目标纠偏与覆盖核查.md) | 只读核查（无新增代码） |
| W01 | [W01-官方补充量引擎.md](./W01-官方补充量引擎.md) | `src/lib/official-account/supplement.js`、`test/official-account-v4-supplement.test.js` |
| W02 | [W02-首页总量接入.md](./W02-首页总量接入.md) | `sync-service.js`、`local-api.js`、`test/official-account-v4-home-total.test.js` |
| W03 | [W03-界面简化与CODEX卡片.md](./W03-界面简化与CODEX卡片.md) | `CodexOfficialAccountPanel.jsx`、`UsageOverview.jsx`、`DashboardPage.jsx`、`DashboardView.jsx`、`copy.csv`、`i18n/{zh,zh-TW}/*`、组件测试 |
| W04 | [W04-双端与云端验收.md](./W04-双端与云端验收.md) | 双端实机记录 + 截图 |
| W05 | [W05-发布候选与门禁.md](./W05-发布候选与门禁.md) | 门禁、Draft PR、发布候选说明 |
| W07 | [W07-全局统计口径统一.md](./W07-全局统计口径统一.md) | `supplement-scope.js`、`local-api.js`、`trends.js`、`leaderboard.js`、`test/official-account-v4-{scope,unified-stats}.test.js` |
| W08 | [W08-账本空间绑定与统计口径终验.md](./W08-账本空间绑定与统计口径终验.md) | `binding.js`、`day-boundary.js`、`commands/official-account.js`、`sync-service.js`、`ledger.js`、成就口径、`test/official-account-w08-{binding,stats}.test.js` |

截图目录：[`screenshots/`](./screenshots)。

## 3. 纪律

- 不改 fusion 口径、不放宽 `exact`/proof 守卫、不重设计整个 Dashboard。
- 官方补充量是**派生统计**，不伪造会话、模型、设备、请求、费用记录。
- 生产账本只读；不执行历史 provenance 补采；不购买 Supabase 付费服务；不使用 Codex 额度。
- 一个官方账本只算一次：Team 与 Plus 别名不同不等于账本独立，不得相加。
- CLEAN-GOV：临时资产只进废纸篓/回收站，不永久删除。

## 4. 结论速览（以 W08 为准）

- **Mac（Business 账本 `3d33189600d50f61`，2026-12-19）**：官方 7,088,020,871，逐日重叠 1,425,065,964，补充量 **6,036,567,886**；首页总计 24,749,650,445 = 本地 18,713,082,559 + 补充 6,036,567,886。活跃空间切到 Plus 再切回，总量不变（绑定优先）。
- **Windows（私人 Plus 账本）**：官方 14,390,347,188，补充量 **12,311,149,725**；首页总计 134,108,261,351 = 本地 121,797,111,626 + 补充 12,311,149,725。
- **精度**：`conservative`（官方身份未证明、日界未验证、窗口内缺天、部分日期本地反超）。补充量按「下界」语义展示，不宣称全历史精确去重。
- **两本官方账本不合并**：Mac Business 与 Windows Plus 各自绑定、各自统计，互不相加；另一本快照保留在盘上并标 `counted:false`。
