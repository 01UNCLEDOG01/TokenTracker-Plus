# 08｜ENV AND BLOCKERS

## 1. 执行环境

| 项 | 值 |
| --- | --- |
| 环境 ID | `client:1044603:2697553939825795`（Windows 本地 PC，Windows 10/11 + PowerShell 7.6.4） |
| 用户 | <USER>（`<USERPROFILE>`） |
| 项目主目录 | `D:\TokenTrackerPlus` |
| 仓库目录 | `D:\TokenTrackerPlus\repo`（基线 `d5c4c83…`，工作树有既有 `M AGENTS.md`，本次未改） |
| 安装版 TT-Plus | `D:\TokenTrackerPlus\app\TokenTracker.exe` 1.59.0+a93899c |
| QuWork | `D:\QuWork\QuWork.exe` 1.8.5；运行中 8 个 QuWork.exe；DSH 进程 PID 33304（`--profile web`） |
| 取证时间窗 | 2026-12-17 约 01:05–01:22 Asia/Shanghai（UTC+8） |
| 研究输出目录 | `D:\TokenTrackerPlus\research\tt-quwork-v1\`（不在 repo 内，不产生 git 变更） |

## 2. 约束遵守情况

| 红线 | 执行情况 |
| --- | --- |
| 不中断 QuWork/WorkBuddy AI/其他 Agent | 全程未停止、未重启、未结束任何进程；QuWork 保持 8 进程运行；WorkBuddy AI 进程未被触碰 |
| 不修改现有工作树、运行配置、同步游标、生产账本 | 未写 `D:\TokenTrackerPlus\repo`；未写 `<USERPROFILE>\.tokentracker`（只读读取 queue/cursor/config）；未写 QuWork 目录；未运行 sync/migrate/cloud |
| 不读取/复制/上传凭据、API Key、Cookie、令牌 | 未读 `.credentials.yaml`、`.user-device`、`auth_session` 内容、`.dshw-api.json`；未导出任何账户身份 |
| 不进行无边界全盘扫描 | 仅检查 `D:\QuWork`、`~/.qurwork-desktop-dsh`、`%APPDATA%\qurwork-desktop`、`~/.dsh`、`~/.workbuddy*`、`D:\TokenTrackerPlus`、`.tokentracker/tracker`、`.dsh/sessions`；未扫描全盘 |
| 不发起付费模型请求 | 未在 QuWork 发送任何消息；未调用任何模型 API |
| 不触发账本迁移/历史修复/生产云同步 | 未调用 tt CLI；脱敏与解析测试全部写 `research/tt-quwork-v1/` 下隔离目录 |
| 不启动 W02/不合并 main | 未改源码/测试/配置，未 git commit/push |

## 3. 阻塞项与失败项

| 编号 | 类型 | 描述 | 影响 | 处置/解除条件 |
| --- | --- | --- | --- | --- |
| ENV-01 | 环境阻塞 | QuWork 8 个进程运行中，但 GCU `listApps()` 报 `isRunning:false`，`listWindows("D:\\QuWork\\QuWork.exe")` 返回空（无可见窗口，可能托盘/隐藏/其他桌面） | 无法通过正常客户端界面核实当前套餐、积分余额、重置周期、历史消费 | 未启动/重启客户端（遵守约束）；如总控需要，可由站主手动打开客户端“积分余额/查看详情”页面后再取证，或提供官方导出 |
| ENV-02 | 证据缺口（需授权） | 主会话最后写入为 01:03:57；取证观察窗约 01:05–01:21 内 QuWork 无自然新增用量：主会话文件大小 610,909、mtime 2026-12-16T17:03:57.042Z 在 01:07、01:17:57、01:21:34 多次快照均不变，无新会话文件 | W01-L03 真实增量观察无法完成；append/rewrite/多帧写入行为未经自然事件验证 | 待总控/站主授权 1 次最小主动 QuWork 请求（见 07 §5）；未授权前不执行 |
| ENV-03 | 权限边界 | QuWork 账户侧用量汇总/积分接口需登录态；无官方公开 API/导出 | 对照项 E（账户汇总）与积分数据无法核实 | 保持 `UNKNOWN/NOT_AVAILABLE`；不得绕过认证或抓取凭据 |
| ENV-04 | 版本差异 | 安装版 1.59.0 构建 `a93899c` 早于源码基线 `d5c4c83`；生产游标由安装版写入 | 源码审计结论与安装版行为可能有细微差异 | 已额外检查安装版 EmbeddedServer 无 `qurwork` 字符串；W02 前建议总控确认发布版本 |
| ENV-05 | 既有本地改动 | `D:\TokenTrackerPlus\repo` 中 `AGENTS.md` 在任务开始时已是 `M` 状态 | 影响工作树干净判定 | 非本任务修改，未回滚、未触碰；留待总控/站主处置 |
| ENV-06 | 并发写入 | 生产服务 PID 50712（`serve --no-sync`）运行中；初次检查另有一个一次性同步进程 PID 16052（随后退出）；核查期间生产游标 generation 由 `gen-1797440928959` 轮转为 `gen-1797441655769`（manifest updatedAt 17:20:57Z），`queue.jsonl` 由 16,182 行增至 16,184 行（新增 2 行 workbuddy-ai），均为安装版既有后台同步行为 | 生产游标/队列为动态数据，快照时间需固定 | 本报告记录核查时点的只读数值（最终快照以 `isolated-reconcile/reconciliation.json` 为准）；本任务未写入生产 |
| ENV-07 | 工具/运行时 | Node 22.23.2 的 `node:sqlite` 输出 ExperimentalWarning | 不影响只读查询结果 | 仅用于 `sqlite_master`/行数查询；无数据写入 |
| ENV-08 | 信息边界 | 未读取会话正文进入交付物；`turnOutline` 等字段未复制 | 报告不含原始对话内容 | 完全脱敏样本已自检（无 CJK、无原始 ID/路径） |
| ENV-09 | 未验证项 | 子代理会话落盘形式、cacheWrite/reasoningTokens 非零场景、标题 LLM 调用是否计费、QuWork 升级后的 schema 兼容 | 影响未来边界场景 | 列入 W02 风险与后续观察，不做无依据推断 |

## 4. 回滚与清理状态

- 本任务未改动任何生产/仓库状态，无需回滚。
- `research/tt-quwork-v1/isolated-reconcile/` 仅含隔离队列/游标/结果 JSON；`tools/` 仅含只读探针脚本。
- 如需清理，仅删除 `D:\TokenTrackerPlus\research\tt-quwork-v1\` 即可；不影响仓库与生产数据。