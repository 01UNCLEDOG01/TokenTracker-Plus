# TT-OAI-V1 W05｜真实 Plus 账户只读运行回执

日期：2026-12-17（本地采集于 <redacted-capture-time>，即北京时间 <redacted-time>）  
状态：**PASS（真实个人 Plus 账户，两客户端独立进程返回一致）**  
数据位置：仓库外 `D:\TokenTrackerPlus\TT-OAI-V1-W05\`，未提交 GitHub

## 1. 运行环境

| 项目 | 值 |
| --- | --- |
| 操作系统 | Windows（本机） |
| Node | `C:\Program Files\nodejs\node.exe` |
| 基线 main | `240ed315f4d3f88e5fea23b1d07951d33de1b9a7` |
| 原型冻结 Commit | `524b3b8ee1f9776e7989b997655e66bc1913b819` |
| CLI Codex | `0.165.0`（`npm-cli` 安装包内的 Windows x64 二进制；本次 CLI 运行用显式 `--binary`，因此 `clientKind=override`；另做 `--version` 自动发现检查确认 auto 选中 `npm-cli 0.165.0`） |
| Desktop Codex | `0.178.0-alpha.5`（`desktop-builtin`；本次通过 `--preference desktop` 自动发现，未传 `--binary`） |
| 协议标识 | `codex-app-server-stdio-account-usage/v1` |
| 账户/工作空间 | 个人 Plus；匿名账户别名 `<redacted-account-alias>`；匿名工作空间别名 `<redacted-workspace-alias>`；scope `<redacted-local-scope>` |
| 认证令牌/邮箱/原始账户 ID | 未读取、未输出、未保存 |

## 2. 回执 A：npm Codex CLI 0.165.0

证据文件：`evidence/prototype-real-run-cli-0.165.0.json`

| 字段 | 值 |
| --- | --- |
| `ok / status` | `true / current` |
| `snapshotId` | `000001-<redacted-snapshot-id>` |
| `contentHash` | `<redacted-content-hash>` |
| `capturedAt`（UTC） | `<redacted-capture-time>` |
| `durationMs` | `9187` |
| `childPid` / 退出 | `9972` / `exitSignal: SIGTERM`（`exitCode: null`） |
| `stderrBytes` | `0` |
| `serverRequestsIgnored` | `0` |
| `attempts` | `1` |
| `planType` | `plus`（仅展示元数据） |

## 3. 回执 B：Desktop 内置 Codex 0.178.0-alpha.5

证据文件：`evidence/prototype-real-run-desktop-0.178.0-alpha.5.json`

| 字段 | 值 |
| --- | --- |
| `ok / status` | `true / current` |
| `snapshotId` | `000001-<redacted-snapshot-id>`（独立数据目录内同内容首次写入） |
| `contentHash` | `<redacted-content-hash>`（与 CLI 完全一致） |
| `capturedAt`（UTC） | `<redacted-capture-time>` |
| `durationMs` | `6477` |
| `childPid` / 退出 | `45628` / `exitSignal: SIGTERM`（`exitCode: null`） |
| `stderrBytes` | `0` |
| `serverRequestsIgnored` | `0` |
| `attempts` | `1` |
| `clientKind` | `desktop-builtin`（真实自动发现） |

## 4. 冻结数据核对（两进程完全一致，与 W01 冻结事实一致）

| 字段 | 原始整数（十进制字符串） |
| --- | --- |
| `summary.lifetimeTokens` | `<redacted-metric>` |
| `summary.peakDailyTokens` | `<redacted-metric>` |
| `summary.longestRunningTurnSec` | `<redacted-metric>` |
| `summary.currentStreakDays` | `14` |
| `summary.longestStreakDays` | `14` |
| `<redacted-date>` 日桶 | `<redacted-metric>` |
| `<redacted-date>` 日桶 | `<redacted-metric>` |

- 日桶状态：`observed`，共 <redacted-bucket-count> 个活跃日桶，窗口 `<redacted-window-start>` ～ `<redacted-date>`，窗口跨度 <redacted-span> 天，窗口内缺失 <redacted-missing-count> 天（不补零）。
- 一致性：`lifetimeEqualsBucketSum=true`（<redacted-bucket-count> 桶之和 = <redacted-metric>）；`peakEqualsMaxBucket=true`；末尾连续活跃 <redacted-streak> 天；`status=consistent`；`dataState=complete`。
- `historyWindowGuaranteed=false`；`orderingCertainty=server_order_unknown`；`officialTimezoneStatus=unknown`。
- 截至本次采集时刻（UTC `<redacted-capture-time>`）未出现 `<redacted-date>` 桶；单次快照不能据此推断每日桶发布延迟或历史保留上限。
- 与 W01 冻结值相比无变化；本次未重新验证官方个人资料页展示值（见 09）。

## 5. 隔离与生产保护核对

| 检查 | 运行前 SHA256 | 运行后 SHA256 | 结果 |
| --- | --- | --- | --- |
| `~/.tokentracker/tracker/queue.jsonl` | `<redacted-production-hash>` | 同左 | 未变 |
| `~/.tokentracker/tracker/queue.jsonl.snapshot.json` | `<redacted-production-hash>` | 同左 | 未变 |
| `~/.codex/config.toml` | `<redacted-production-hash>` | 同左 | 未变 |

- 运行前后既有其他 Codex 进程 PID `36368 / 47608` 均保持不变；本次两个私有子进程 PID `9972 / 45628` 在调用结束后均不存在。
- 独立账本仅写仓库外 `data\cli-0.165.0` 与 `data\desktop-0.178.0-alpha.5`；未上云、未改生产账本、未改排行榜/成就/费用/设备分布。
- 快照人工检查仅含匿名别名与白名单统计字段；无邮箱、无原始账户 ID、无令牌。
- 预览页生成于仓库外 `preview\openai-official-account-preview.html`；内置浏览器 AX 检查结果见 `evidence/preview-browser-ax-check.json`（截图 ENV，见 04）。


