# TT-UPSTREAM-V1｜W07-D 发布影响矩阵（v1.63.0 候选，仅准备，不发布）

- 仓库：`01UNCLEDOG01/TokenTracker-Plus`
- 基线 main：`aad06648e8f568193c945009fe94bd0ebe54eb9f`（v1.62.0 已发布，PR #53/#54 已在 main）
- 本专项分支：`codex/tt-upstream-v1`
- 状态：Draft / HOLD MERGE。本文只准备发布影响，不执行合并、Tag、Release、部署或生产数据操作。

## 1. v1.63.0 拟纳入内容

以「隔离合并后的净差异」为准（`git diff --stat <main>..<merge>`：49 files changed，+3931/−191），共 12 个提交：

| 组 | 内容 | 主要路径 |
| --- | --- | --- |
| W01-A | Codex/Grok 日期归属 `offsetMinutes` 符号统一（东经为正） | `src/lib/codex-rollout-parser.js`、`src/lib/grok-context-breakdown.js` |
| W01-B | Qoder 不可读/部分扫描不扣减、不接纳新键、不写空命名空间 | `src/lib/rollout/adapters/qoder.js`、`src/commands/sync.js` |
| W01-C | DSH 无 FCS Zstd 有界解码（原生 `maxOutputLength` + 保守回退） | `src/lib/rollout/core/zstd.js` |
| W01-D | Codex TOML 注释内括号/引号不参与数组解析 | `src/lib/codex-config.js` |
| W02 | 新增 `gpt-6.1-terra-healthcare`、`gpt-6-luna-healthcare`、`MiniMax-M4-Highspeed` 定价（本地 curated + 8 组 edge 生成物） | `src/lib/pricing/*`、`dashboard/edge-patches/*`、`supabase/functions/tokentracker-*` |
| W03 | SQLite `-shm`/0 字节 `-wal` 指纹抖动治理 | `src/lib/rollout/core/sqlite.js`、`src/lib/session-analytics.js`、`src/lib/rollout/adapters/{trae,antigravity}.js` |
| W04 | Antigravity 2.34+ hub 端口/令牌发现 + 可选官方 `agy` CLI 配额源 | `src/lib/usage-limits.js`、`src/lib/antigravity-cli-quota.js`（新文件） |
| W05 | Sessions 后台单飞 SWR（`stale`/`refreshing`/`asOf`、`refresh=1`、`await_inflight=1`） | `src/lib/local-api.js`、`src/lib/local-api/sessions.js`、`src/lib/session-analytics.js`、`dashboard/src/{lib/sessions-api.ts,pages/SessionsPage.jsx}` |
| W07-A | `agy` CLI 配额账户身份归属：识别报告内邮箱、跨账户不覆盖已验证读数、匿名读数不继承本地邮箱 | `src/lib/antigravity-cli-quota.js`、`src/lib/usage-limits.js`、`test/upstream-w07-account-identity.test.js`（新） |

不纳入：任何 P01–P06/#53 已合并功能的回退；任何 Token/费用/会话数/去重口径变更；`test/serve-port-hint.test.js` 与历史 flaky 的既有失败修复。

## 2. 安装器影响（Windows / macOS）

- `package.json#files` 为 `["bin/", "src/", "dashboard/dist/", …]`，新增模块 `src/lib/antigravity-cli-quota.js` 自动纳入打包，无需改文件清单。
- Dashboard 产物路径与指纹流程不变（`vite build && precompress-dashboard && dashboard-fingerprint --write`），`node scripts/validate-dist-assets.cjs dashboard/dist` 通过（3 referenced）。
- 版本升级需在发布阶段执行 `npm run sync-versions`（含 `TokenTrackerWin/TokenTrackerWin.csproj`），当前候选树仍为 `1.62.0`，本阶段不升版本。
- macOS 侧未安装签名/公证链改动；本机无 macOS 环境，安装器实测标记 **ENV / NOT RUN**。

## 3. 云端 Edge Functions

- 8 组函数（`tokentracker-account-{daily,heatmap,hourly,model-breakdown,monthly,summary}`、`tokentracker-leaderboard-{profile,refresh}`）与 `dashboard/edge-patches/*` 同步新增三个 SKU 的定价表与 cline free/pass 边界。
- 生成物一致性由 `node scripts/check-edge-generated.cjs` 与 `test/upstream-w02-pricing.test.js`（byte-identical 断言）保证。
- 是否需要部署：**仅当云端账户视图/榜单需要按新 SKU 计价时才需要部署**；不部署不影响本地 CLI 计价与统计，也不改变既有云端聚合口径。本阶段不部署。

## 4. 数据库迁移

- `supabase/migrations/*` 零改动。
- 本地 SQLite/sidecar 结构未变：`SIDECAR_VERSION` 仍为 `53`，`src/lib/sessions-disk-cache.js` 未改。
- 因此无需迁移、无需回补历史账本。

## 5. 历史账本与冻结契约兼容性

- E3-D 冻结基线（`test/local-api-e3d-behavioral-parity.test.js`，`BASELINE_SHA=d5c4c83b…`）在隔离合并树上通过：`contract=25/25 dualRunBaseline=25/25`（14 个顶层 test 全通过）。
- #54 三轴精度契约（`complete` 永不为 true、`is_complete` 需双担保、`coverage_claim` 仅 `unavailable/partial`）在合并树保持；`test/precision-contract.test.js`、`test/local-api-usage-precision.test.js` 通过。
- #53 官方账户面板与可信证明链未改：`/functions/tokentracker-official-account` 与 `/functions/tokentracker-usage-precision` 在合并树并存。
- 新增/更新的费用只来自新 SKU 定价，不改变既有模型价格；W02 曾出现 seed 漂移，已由 `506d1bd9c` 恢复基线 seed（与基线 diff 为 0）。

## 6. 升级与回滚路径

- **升级**：替换应用/CLI 后首次同步会因 `session-analytics` 文件签名新增 DB 源触发一次全量扫描（预期行为，不是数据变更）；Sessions 页面首屏可能返回 `stale:true / refreshing:true` 并由后台单飞刷新收敛。
- **回滚**：v1.62.0 可读取 v1.63.0 写出的 sidecar 与 `sessions-browser-cache.json`（版本号与磁盘缓存结构均未变）；重复计数风险来自 W01-A 时区符号修复前后对同一会话的日期归属差异——回滚后旧版本会按旧符号重新归属，属已知差异，不回补历史账本。
- **Antigravity 配额**：`agy` CLI 路径可选，未安装时完全回退到既有 IDE RPC；设置 `TOKENTRACKER_DISABLE_ANTIGRAVITY_QUOTA=1` 可整体关闭配额采集。

## 7. 正式发布前仍需执行的生产验收

1. Windows 真机：Sessions 页面 SWR（stale→refreshing→fresh）、`refresh=1`、`await_inflight=1` 行为与首页/精度卡片一致性。
2. macOS 真机：安装器、Dashboard 首屏、Sessions SWR、Antigravity hub 发现（macOS 路径 `/opt/homebrew/bin`、`/usr/local/bin`）。**当前 ENV / NOT RUN。**
3. 安装 `agy` 真机的 CLI 配额验收（版本探测、`usage --json`、legacy `/usage`、超时回退、跨账户不覆盖）。**当前无 `agy`，仅单测覆盖。**
4. 若决定让云端账户视图按新 SKU 计价：部署 8 组 Edge Functions 并核对聚合口径。
5. 版本号同步（`npm run sync-versions`）、`gate:release`、Tag/Release 与安装包签名。

## 8. 明确不在本阶段执行

生产部署、Edge Functions 部署、历史账本回补、生产数据库迁移、Tag/Release、修改现役安装树、合并 PR #52。
