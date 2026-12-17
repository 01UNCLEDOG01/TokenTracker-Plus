# 01｜CLIENT IDENTITY & W00-L01 研发基线

## 1. 研发基线（W00-L01）

| 项 | 值 |
| --- | --- |
| 仓库 | `https://github.com/01UNCLEDOG01/TokenTracker-Plus` |
| 本地仓库 | `D:\TokenTrackerPlus\repo` |
| 远端最新 main（`git ls-remote origin refs/heads/main`） | `d5c4c83b57bcb03dee2bb3d6adb6239ebebe9b2e` |
| 本地 HEAD | `d5c4c83b57bcb03dee2bb3d6adb6239ebebe9b2e`（2026-12-17 00:17:31 +0800，`Merge pull request #22 from 01UNCLEDOG01/tt-eng-v1/e3e-phase1`） |
| 工作树状态 | `M AGENTS.md`（**任务开始前已存在**的本地修改；本任务未编辑仓库内任何文件，未暂存/提交） |
| 引用文档回读 | `git show HEAD:AGENTS.md`、`README.md`、`CLAUDE.md`、`SECURITY.md` 均已读 |
| 治理资产 | `D:\TokenTrackerPlus\archive\internal-ledgers-20261216-ttengv1\`：`TT-ENG-V1-调查报告.md`、`TT-TRUST-V1-待研究事项.md`、`E1/`、`E2/`、`E3/` 均在位；沿用其口径纪律（门禁/统计必须写清范围、先交叉复现再归因、不把局部绿当全量绿） |
| 研究资产位置 | `D:\TokenTrackerPlus\research\tt-quwork-v1\`（仓库外、主项目目录下；不污染 repo 工作树） |

### TT-Plus 安装实例

| 项 | 值 |
| --- | --- |
| 安装目录 | `D:\TokenTrackerPlus\app\`（3342 个文件，约 418 MB） |
| 可执行文件 | `D:\TokenTrackerPlus\app\TokenTracker.exe` |
| ProductVersion | `1.59.0+a93899ca3b6e9daa127a9c561992e0a9bbcc1604` |
| FileVersion | `1.59.0.0` |
| 运行状态（核查时） | `TokenTracker.exe` PID 35292 运行中；嵌入式服务 `node.exe` PID 50712（`tracker.js serve --port 17680 --no-sync --no-open`）运行中；初次检查另见一次性同步进程 PID 16052，随后已退出。未停止、未重启、未写配置 |
| 安装包内 QuWork 支持 | 对 `D:\TokenTrackerPlus\app\EmbeddedServer\` 内 js/json 做只读字符串检索，`qurwork` 命中 0；与当前源码基线一致（尚无 QuWork 采集） |

> 说明：安装版构建号 `a93899c` 早于本轮源码审查基线 `d5c4c83`。生产账本现状来自正在运行的安装版；采集器代码审计基于 `d5c4c83`。

## 2. QuWork 产品身份（W00-L02）

### 2.1 安装与签名元数据（操作系统/文件属性）

| 项 | 值 |
| --- | --- |
| 产品正式名称 | QuWork（安装包内部名 `quwork-desktop`，描述 `QuWork - 基于 DeepSeek Harness 全场景 AI 客户端`） |
| 安装版本 | **1.8.5**（`D:\QuWork\version` = `1.8.5`；`QuWork.exe` FileVersion `1.8.5` / ProductVersion `1.8.5.0`；卸载注册表 `DisplayVersion 1.8.5`） |
| 发布者（注册表） | `QuWork Team` |
| 公司/版权（EXE） | CompanyName `QuWork Team`；LegalCopyright `Copyright © 2026 QuWork` |
| 安装目录 | `D:\QuWork`（`QuWork.exe` 246,708,480 字节；`resources\app.asar` 252,111,998 字节） |
| 卸载入口 | `"D:\QuWork\Uninstall QuWork.exe" /currentuser` |
| 数字签名 | **Valid**（`Signature verified.`） |
| 签名主体 | `CN="Guangzhou Weifu Information Technology Co., Ltd.", O=..., L=Guangzhou, S=Guangdong, C=CN` |
| 签发者 | `CN=Certum Code Signing 2021 CA, O=Asseco Data Systems S.A., C=PL` |
| 证书有效期 | 2026-09-01 11:07:06 +08:00 至 2027-09-01 11:07:05 +08:00 |
| 时间戳 | `CN=DigiCert SHA256 RSA4096 Timestamp Responder 2026 1, O="DigiCert, Inc.", C=US` |

### 2.2 内嵌 DeepSeek Harness 运行组件（已证实存在）

| 组件 | 路径 / 值 |
| --- | --- |
| App 包 | `D:\QuWork\resources\app.asar`（23,599 个条目） |
| 内嵌 DSH 运行时 | `app.asar/dsh-runtime/package.json`：`name=qurwork-dsh-runtime-recipe`，`version=0.2.3-alpha.4`，描述“QurWork 内置 DeepSeek Harness 运行时可复现构建 recipe 0.2.3-alpha.4” |
| DSH 核心包 | `app.asar/dsh-runtime/node_modules/@deepseek-ai/dsh/package.json`：`@deepseek-ai/dsh@0.2.3-alpha.4` |
| DSH profile | `~/.qurwork-desktop-dsh/.dsh/profiles/web/`（含 `qurwork-dsh-bridge-3.4.5.tgz`、`qurwork-session-search-0.1.0.tgz` 等插件包） |
| 运行时进程 | 进程账本 `%APPDATA%\qurwork-desktop\dsh-process-ledger.json`：PID 33304，`role: dsh`，`profileName: web`，`startedAt: 2026-12-16T16:47:18.166Z`，`generation: 3` |
| 应用主进程参数（只读观察） | `app.asar` 内 dsh-runtime 入口；`app-paths.js` 明确 `dshHome = join(userData, "..", ".qurwork-desktop-dsh", ".dsh")` 与 `userData = %APPDATA%\qurwork-desktop` |
| Python 运行时 | `~/.qurwork-desktop-dsh/dsh-runtimes/qurwork-primary-runtime/runtime.json`（Python 3.13.12 数据工具链，`desktopVersion 1.6.8-beta.1`，与 DSH JS 运行时无关） |

### 2.3 QuWork 与独立 DSH 是不同运行实例（已证实）

| 维度 | QuWork 内嵌 DSH | 独立 DSH（历史/独立安装痕迹） |
| --- | --- | --- |
| 数据根目录 | `<USERPROFILE>\.qurwork-desktop-dsh\.dsh`（真实目录，**非符号链接/联接**） | `<USERPROFILE>\.dsh`（真实目录，**非符号链接/联接**） |
| 会话目录 | `...\.dsh\sessions\`：**3** 个 `session.v4.jsonl.zstd`（1 个主会话 + 2 个空 seed 会话） | `...\.dsh\sessions\`：**151** 个日志（`session.jsonl.zstd`/`session.v4.jsonl.zstd` 等） |
| 运行实例 | QuWork 进程树运行中：8 个 `QuWork.exe`（PID 32188 主进程 `--updated`，子进程 33840/30832/22676/14508/18836/33304/14148）；其中 PID 33304 命令行直接运行 `app.asar\dsh-runtime\node_modules\@deepseek-ai\dsh\lib\bin.js --profile web --patch ...` | PATH 中无 `dsh` 命令；未发现独立 DSH 桌面进程；独立数据根仅作为历史数据存在 |
| 自有扩展文件 | `profiles/web`、`dsh-runtimes/qurwork-primary-runtime`、`QuWork` 工作区目录、`qurwork-session-search` 索引 | 自有 `.dshw-usage.json`（47,379 B）、`.dshw-api.json`、`electron-user-data` 等；**未读取 `.credentials.yaml`** |
| 环境变量 | 当前进程/用户环境中 `DSH_HOME`、`TOKENTRACKER_DSH_HOME`、`WORKBUDDY_HOME` 均未设置 | 同左 |

结论：QuWork 的 DSH 数据根与独立 DSH 默认根是**两个不同的真实目录**，当前没有软链接、联接或环境变量打通；不能把 `~/.dsh` 里的 151 个日志当作 QuWork 数据，反之亦然。

### 2.4 目录清单（只读核实）

| 用途 | 路径 | 状态 |
| --- | --- | --- |
| QuWork 安装目录 | `D:\QuWork` | 存在 |
| QuWork 嵌入式 DSH 数据根 | `<USERPROFILE>\.qurwork-desktop-dsh\.dsh` | 存在；用量主数据源 |
| QuWork 用户数据/配置/日志根 | `<USERPROFILE>\AppData\Roaming\qurwork-desktop` | 存在 |
| QuWork 日志 | `<USERPROFILE>\AppData\Roaming\qurwork-desktop\logs\main-2026-12-17.log`（108,409 B，2026-12-17 01:16:33） | 存在；仅列名，未发现用量字段 |
| QuWork 应用 SQLite | `<USERPROFILE>\AppData\Roaming\qurwork-desktop\qurwork-desktop.sqlite` | 存在；只读列表，无 usage 表（见 02） |
| 会话搜索 SQLite | `...\.dsh\storages\qurwork-session-search\index.db` | 存在；只读列表，仅文档索引，无 usage 表 |
| 投影缓存 | `...\.dsh\storages\session_projcache\sessions\<session-id>.json` | 存在；含累计 `tokenUsage` 快照（派生） |
| 独立 DSH 数据根 | `<USERPROFILE>\.dsh` | 存在；与 QuWork 无关 |
| WorkBuddy 家族数据根 | `<USERPROFILE>\.workbuddy`（186,401 文件）、`<USERPROFILE>\.workbuddy-ai`（211,679 文件） | 存在；与 QuWork 无关 |

### 2.5 候选路径逐条核验（社区线索，不是预设事实）

| 候选路径 | 是否存在 | 真实角色 |
| --- | --- | --- |
| `~/.qurwork-desktop-dsh/.dsh/` | **存在** | QuWork 内嵌 DSH 的真实 home；`sessions/` 下即真实用量日志 |
| `%APPDATA%\qurwork-desktop\` | **存在** | Electron userData：配置缓存、日志、`qurwork-desktop.sqlite`、`dsh-process-ledger.json`；不是会话用量主源 |
| `~/.dsh/` | **存在** | 独立 DeepSeek Harness 数据根（151 个历史会话日志）；**不是 QuWork** |
| `~/.workbuddy/` | **存在** | WorkBuddy CN 数据根 |
| `~/.workbuddy-ai/` | **存在** | WorkBuddy AI 数据根 |
| 其他（未预设，实际发现） | 存在 | `~/.qurwork-desktop-dsh/QuWork`（默认工作区，空/未用于本任务）、`~/.qurwork-desktop-dsh/dsh-runtimes`（Python 运行时） |

### 2.6 认证与敏感信息处理声明

- 未读取 QuWork `.dsh` 内任何凭据、token、cookie 或账户配置文件；未查询 `qurwork-desktop.sqlite` 的 `auth_session` 表内容（仅 `sqlite_master` 表清单里看到表名与行数）。
- 未读取 `~/.dsh/.credentials.yaml`、`.dshw-api.json`、`~/.qurwork-desktop-dsh/.user-device` 内容。
- ASAR 检查只读取了代码/包描述/UI 组件源码，未执行 QuWork 程序、未调用任何 QuWork 网络接口。