# W0｜隔离研发与基线建立

日期：2026-12-13 17:16（Asia/Shanghai）

## 1. 基线命令与结果

```text
git status --short          -> 空
git fetch origin            -> 成功
git rev-parse origin/main   -> 0276716399ce68dc180a4baeaa0311194923dc00
git worktree list           -> 仅 D:/TokenTrackerPlus/repo [main]
```

`git log -8 --oneline`：

```text
027671639 fix(leaderboard): count TRAE CN from hourly and keep credits out of USD estimate
310018fa0 docs: keep deployment specifics out of tracked files
ef18044da chore(release): bump v1.58.0, document leaderboard rollout and retired backend
687754385 docs(release): record v1.57.5 publish artifacts and release ledger
ebd8b9420 fix(usage): credit-row money moves to the cost column, tokens cell keeps credits+requests (hotfix 1.57.5)
811b75704 fix(usage): credit rows order credits-then-requests-then-money per row template (hotfix 1.57.4)
98c55d6ee fix(usage): request suffix on credit rows + two-part TRAE notice layout (hotfix 1.57.3)
9ea0cc715 feat(usage): restore request counts everywhere except TRAE CN credit rows (hotfix 1.57.2)
```

## 2. 隔离工作树

```text
D:/TokenTrackerPlus/repo               027671639 [main]
D:/TokenTrackerPlus/worktrees/tt-lb-02 027671639 [fix/leaderboard-accounting-parity]
```

- 新分支 `fix/leaderboard-accounting-parity` 跟踪 `origin/main`。
- 未创建、清理或修改其他 Agent 工作树。
- 主工作树保持干净；本专项全部改动只落新工作树。

## 3. 生产部署坐标（只读）

- 托管后端：Supabase 项目 `hgnaqiskhcwpehbjqcer`（`https://hgnaqiskhcwpehbjqcer.supabase.co`）。
- 已部署函数：`tokentracker-leaderboard-refresh`（2026-12-13 15:22 重部署）、`tokentracker-leaderboard`、`tokentracker-leaderboard-profile`。
- 已应用但未登记台账的 SQL：step 36、37、38（见下）。
- 当前版本/载荷：`1.58.1` / `027671639…`。

## 4. 已安装迁移与校验和

生产台账 `public.tokentracker_self_host_installations`：**39 步，最大 step `35-claims-revision`**。

**关键差异**：step 36/37/38 通过 Management API 直接执行 SQL 生效，但没有写入 `tokentracker_self_host_installations`。因此台账不能作为“已安装迁移”的唯一真相；需以函数/列实况 + 仓库文件校验和交叉核对。

以下校验和按 `install.cjs` 的 `sha256(sql)` 口径计算：

| step | 仓库文件 | SHA-256 | 台账 |
|---|---|---|---|
| 36-trae-cn-bill-credits | `migrations/20261213060000_self-host-trae-cn-bill-credits.sql` | `c3a0be92e3586f584415acc329412ec1494b48a834226e269da87735cdf7b860` | 未登记 |
| 37-leaderboard-account-first | `migrations/20261213120000_leaderboard-account-first.sql` | `112be9341fc070c85c47b62e4f002630b683d1db1d97aad7c5dbec19aa4493ea` | 未登记 |
| 38-leaderboard-trae-cn-hourly-source | `migrations/20261213160000_leaderboard-trae-cn-hourly-source.sql` | `5c67646ee605e0682f1e016382b67b3df02b6610b6e33a1de95dde715b9705ed` | 未登记 |

仓库 manifest 共 41 步，最后一步为 `38-leaderboard-trae-cn-hourly-source`；与生产台账 39 步的差额正是 36/37/38。

## 5. 原始问题基线

站主截图（2026-12-13 15:09 前后）：

| 视图 | Token | 金额 |
|---|---:|---:|
| 排行榜账号行（total） | `O(10^11)` `[REDACTED_TOKENS]` | `¥[REDACTED_CNY]` |
| 使用页「本机数据」（total） | `O(10^11)` `[REDACTED_TOKENS]` | `¥[REDACTED_CNY]` |

前次修复 `027671639` 部署后（只读复核，精确数值已迁本地受控私有档案）：

| 指标 | 值 |
|---|---:|
| 公开榜单 total Token | `[REDACTED_TOKENS]` |
| 公开榜单 total 美元预估 | `$[REDACTED_USD]` |
| week Token / 金额 | `[REDACTED_TOKENS] / $[REDACTED_USD]` |
| month Token / 金额 | `[REDACTED_TOKENS] / $[REDACTED_USD]` |

已知残余：金额仍比本机页低约 16.6%，前次修复把 trae-cn 从美元预估中整体跳过，属于临时口径，须在本专项用既有缓存折算方案替换。

## 6. 本阶段涉及文件（初始清单，W1/W2 扩充）

- `src/lib/rollout.js`、`src/lib/trae-db.js`、`src/lib/trae-usage.js`、`src/lib/account-usage-dedup.js`
- `src/lib/trae-fold-evidence.js`、`src/lib/local-api.js`、`src/lib/pricing/index.js`
- `migrations/20260817120000_account-session-states.sql`
- `migrations/20261020120000_self-host-trae-cn-hourly.sql`
- `migrations/20261115120000_self-host-trae-fold-evidence.sql`
- `migrations/20261213060000_self-host-trae-cn-bill-credits.sql`
- `migrations/20261120200000_self-host-trae-span-guard.sql`
- `migrations/20261120210000_self-host-ingest-trae-cross-batch-guard.sql`
- `migrations/20261130150000_self-host-leaderboard-agent2api-dedup.sql`
- `migrations/20261213160000_leaderboard-trae-cn-hourly-source.sql`
- `dashboard/edge-patches/tokentracker-leaderboard-refresh.ts`
- `dashboard/edge-patches/tokentracker-leaderboard-profile.ts`
- `dashboard/edge-patches/tokentracker-account-*.ts`
- 对应 `supabase/functions/**` 托管产物
- `test/account-usage-dedup.test.js`、`test/sync-trae-cn.test.js`、`test/trae-cn-local.test.js`、`test/trae-cn-parser.test.js`
- `test/trae-fold.test.js`、`test/trae-fold-edge-parity.test.js`
- `test/leaderboard-*.test.js`、`test/local-api-trae-dedup.test.js`、`test/edge-pricing-parity.test.js`

## 7. 阶段测试结果

W0 无代码改动；只执行只读命令与生产只读查询。命令退出码均为 0。

## 8. W0 结论与风险

- 基线干净、隔离完成，可进入 W1。
- **台账缺口**：36/37/38 未登记校验和；后续任何“已安装迁移核对”必须同时查函数/列实况，不能只查台账。
- **残余金额口径**：前次 `row.source === "trae-cn" ? 0 : computeRowCost(row)` 是临时规避，W5 必须用缓存证据折算替换，而不是简单删除。
- **历史 rollup 代次**：total 快照当前存在 5 个历史代次，读取端取最新；W6 需查 rollup 水位与重建方案。
