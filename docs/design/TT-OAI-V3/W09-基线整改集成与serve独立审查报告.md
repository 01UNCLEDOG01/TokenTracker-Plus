# TT-OAI-V3 W09 集成阶段｜基线整改集成、serve.js 独立审查与完整门禁报告

> 分支：`feat/tt-oai-v3`｜基线：`673555c50de35cf8c533910b1410292f6e72cec3`（`v1.61.0`）
> 原整改提交：`8956d9698e844b2f640358a5f0133f45d07aa721`（独立分支 `fix/tt-baseline-w09`，父提交 `673555c5`）
> 集成提交：`d1555d38fd369e5211aded431322ea8123b1c11c`（cherry-pick）；独立加固提交：`0009b86fdb894e19f680797ccf5a8e66d10ec3c8`
> 本轮不修改 `main`、不发布新版本、不执行生产 provenance 历史补采。

## 1. 结论摘要

1. **基线整改已进入 V3 集成候选**：先核对原提交差异及其父提交，再以常规 cherry-pick 引入 `feat/tt-oai-v3`；无冲突、未覆盖或重置任何既有工作，`main` 与 `fix/tt-baseline-w09` 均保留。
2. **serve.js 独立审查发现并修复了原整改的解析回归**：原方案仅按空白扫描首个 node-like token，导致非 node 包装命令中的 node 参数被误接受，且可执行路径含独立 `node` 目录段时脚本路径被拼入前导片段。已加固 `isPlausibleNodeExecutable` / 边界枚举逻辑并补充含空格 POSIX 路径、Windows `Program Files` 路径、包装命令拒绝和真实包身份测试。
3. **历史基线遗漏已补登**：W07 原统计遗漏 `test/serve-port-hint.test.js` 的 `serve first-run forwards the installer DI into cmdInit`，冻结基线实测为 **73 项失败**，不是 72 项；W09 整改后定向套件 **114/114**（原 113 项 + 新增 1 项空格路径单测），全量 `npm test` **5805 tests / 5780 pass / 0 fail / 25 skipped**。
4. **完整门禁通过**：Dashboard 已先构建，根仓库全量测试 0 失败，`validate:fast` 11/11，Dashboard 组件全额 **1589/1589**，`official-account` **190/190**，dist 资源校验通过，相关安全/兼容定向 **113/113**。

## 2. 原提交核查与 V3 集成

| 项目 | 记录 |
| --- | --- |
| 原提交 | `8956d9698e844b2f640358a5f0133f45d07aa721`（`test(baseline-w09): repair E3/E3-D/E4-B/serve parity baseline failures`） |
| 父提交 | `673555c50de35cf8c533910b1410292f6e72cec3`（冻结基线 v1.61.0） |
| 独立分支/工作副本 | `fix/tt-baseline-w09` / `/Users/uncledog/Projects/tt-baseline-w09`（保留） |
| 原提交差异 | 7 files changed, 112 insertions(+), 38 deletions(-)：`src/commands/serve.js`、`test/helpers/temp-dir.js`（新增）及 5 个测试文件 |
| 与 V3 重叠文件 | 基线 `673555c..92e8cc41` 与上述路径无交集，cherry-pick 无冲突 |
| 集成提交 | `d1555d38fd369e5211aded431322ea8123b1c11c`（保留原作者信息） |
| V3 集成前 HEAD | `92e8cc41121829087b74365321992fcd25029ee2` |

## 3. serve.js 独立审查报告

### 3.1 审查对象与边界

- 审查 `src/commands/serve.js` 中 `parseServeScriptPath`、`resolveTokenTrackerPackageRoot`、`isTokenTrackerServeCommand`、`tokenTrackerTargetsOnPort`、`ensurePortFree` 的身份识别与信号发送链路。
- 未改动 `resolveTokenTrackerPackageRoot` 的 `realpathSync(script)` + 遍历向上查找 `TRACKER_PACKAGE_NAMES` 校验；未改动 `ensurePortFree` 在 SIGKILL 前再次调用 `isTokenTrackerServeCommand(readProcessCommand(pid))` 的逻辑。
- 身份判定仍 fail-closed：无法解析、无法 realpath、非普通包根、拒绝用例均返回 `null/false`，不会触发端口清理或信号。

### 3.2 对原整改提交的独立发现

原提交把解析改为 `tokens = value.split(/\s+/)` 后从前向后取首个 `NODE_EXECUTABLE_RE.test(token)` 的 token，再以 `tokens.slice(execEnd + 1).join(" ")` 作为 trail。独立探针发现三类问题：

| 输入（`ps -o command=` 形态） | 原整改结果 | 问题 |
| --- | --- | --- |
| `python3 /usr/bin/node /opt/tt/bin/tracker.js serve` | `/opt/tt/bin/tracker.js` | 非 node 进程的后续参数含 node 路径时被误识别，原有首 token 拒绝边界被放宽 |
| `/usr/bin/env node /opt/tt/bin/tracker.js serve` | `/opt/tt/bin/tracker.js` | 包装命令 `env node` 被当成 node 可执行文件 |
| `/opt/node runtime/bin/node /opt/tt/bin/tracker.js serve` | `runtime/bin/node /opt/tt/bin/tracker.js` | 可执行路径含独立 `node` 目录段时，脚本路径拼入运行时可执行片段，真实路径无法解析而漏清理 |

结论：原整改方向正确（确实需要支持 argv[0] 空格路径），但不能直接接受为最终实现；已在同一 V3 集成分支追加独立加固提交 `0009b86f`，未改动独立基线分支历史。

### 3.3 加固后的解析规则（`0009b86f`）

1. **单 token 原始形态保留**：首 token 直接匹配 `NODE_EXECUTABLE_RE` 时沿用原逻辑，保持既有测试与拒绝用例行为。
2. **带空格 argv[0] 的合法前缀**：候选可执行前缀必须是绝对路径（POSIX `/`、Windows 盘符 `X:\` / `X:/`、UNC 前导 `\`），且**完整前缀**以 `/node` 或 `/node.exe` 结尾（要求 node 前紧邻路径分隔符，因此 `... node` 不会被误当成 node 可执行文件）。
3. **包装命令拒绝**：若完整候选不是现有普通文件，则拒绝以 `.exe/.cmd/.bat/.com` 开头的首 token，并拒绝首 token 是现有非目录文件（如 `/usr/bin/env`、`/bin/bash`）的包装形态。
4. **脚本路径与可执行路径分离**：带空格 argv[0] 场景要求脚本候选为绝对路径，并以 `TRACKER_ENTRY_RE` 校验 tracker entry；按最长合法 node 可执行前缀择优，避免执行路径内的 `node` 段污染脚本路径。
5. **`serve` 路径歧义处理保留**：继续用 `SERVE_BOUNDARY_RE` 遍历所有 `serve` 边界并选取 tracker entry 前缀，安装目录内包含 `serve` 仍可识别。
6. **跨平台**：统一支持 POSIX `/`、Windows 反斜杠与正斜杠；在 macOS 与 Windows 上对同形态输入结果一致（Windows 盘符大小写与分隔符由既有 realpath/package root 逻辑处理，不引入硬编码绝对路径）。

### 3.4 新增单元测试与验证

文件：`test/serve-port-hint.test.js`

新增测试 `serve-command parsing supports spaced node executables and rejects wrappers` 覆盖：

- POSIX 空格 Node 路径：`/opt/My Node Runtime/bin/node /opt/my app/bin/tracker.js serve` → `/opt/my app/bin/tracker.js`
- 可执行路径含 `node` 目录段：`/opt/node runtime/bin/node /opt/app/bin/tracker.js serve` → `/opt/app/bin/tracker.js`
- Node 路径与安装路径均含空格且安装路径含 `serve`：`/opt/My Node Runtime/bin/node /opt/my serve dir/bin/tracker.js serve` → `/opt/my serve dir/bin/tracker.js`
- Windows 风格 `C:\Program Files\nodejs\node.exe C:\Users\Test User\Token Tracker\bin\tracker.js serve --no-open` → 正确脚本路径
- Windows 正斜杠路径：`C:/Program Files/nodejs/node.exe C:/Users/Test User/Token Tracker/bin/tracker.js serve` → 正确脚本路径
- 拒绝：`python3 /usr/bin/node ...`、`/usr/bin/env node ...`、`C:\Windows\System32\cmd.exe /c C:\Program Files\nodejs\node.exe ...` 均返回 `null`
- 真实包身份：对真实 `tokentracker-cli` 包，`isTokenTrackerServeCommand` 对普通 `node`、空格 POSIX Node 路径、Windows `Program Files` 形态 Node 路径均为 `true`

结果：`test/serve-port-hint.test.js` **19/19 pass**（原 18 + 新增 1）。

## 4. 73 项基线整改最终报告

### 4.1 历史记录更正

W07 原表登记 **72 项**，原始逐项记录不再改写，已在 `W07-全量测试基线逐项对照表.md` 顶部与文末加入修订补登说明：

- **遗漏项**：`test/serve-port-hint.test.js` → `serve first-run forwards the installer DI into cmdInit`（原表仅登记 #69–#72 四项 serve 失败）。
- **冻结基线失败证据**：基于 `673555c50de35cf8c533910b1410292f6e72cec3` 的 6 个受影响测试文件实测 **113 tests / 40 pass / 73 fail**；其中 serve 文件 18 tests / 13 pass / **5 fail**。
- **W07 原统计遗漏原因**：W07 对照表只人工摘录了 4 条显式超时条目，未覆盖同文件第 5 条 `first-run forwards the installer DI into cmdInit` 的真实失败；W09 独立基线复测发现并补登。
- **整改后通过证据**：整改提交 `8956d969` 在隔离基线工作树定向 **113/113 pass**；引入 V3 并追加空格路径单测后定向 **114/114 pass**；完整 `npm test` **5805 tests / 5780 pass / 0 fail / 25 skipped**。

### 4.2 失败分类与整改归属

| 类别 | 数量 | 根因 | 整改 |
| --- | ---: | --- | --- |
| E3-A / E3-A.2 / E3-B 隔离对拍 | 64 | macOS `/var` 与 `require.cache` realpath `/private/var` 前缀失配 | 新增 `test/helpers/temp-dir.js`，fixture 与比对双侧 canonicalPath，纯测试探针 |
| E3-D 请求对拍 / 账目 | 2 | 同源缓存驱逐前缀未 canonicalPath 化，保留 last-good 导致 200 vs 502 漂移；现行契约 502 正确 | 修正测试探针，仅测试改动 |
| E4-B 冻结迁移 | 2 | fixture 非 realpath 绕过原子 stage/commit，`renameSync` mock 未触发 | fixture realpath 规范化，断言强度不变 |
| serve 端口提示 / 首启 DI | 5 | argv[0] 含空格导致 `parseServeScriptPath` 返回 null（4 项超时 + 1 项首启 DI 未传播） | `src/commands/serve.js` 身份解析修复 + 本轮独立加固；其余为构建产物前置条件 |

### 4.3 最终定向与全量结果

- 6 个受影响测试文件（`ark-plan-limits-e3b-parity`、`rollout-e3a`、`rollout-e3a2`、`local-api-e3d`、`generation-frozen-migration`、`serve-port-hint`）：**114/114 pass**。
- 完整 `npm test`：**5805 tests / 5780 pass / 0 fail / 25 skipped / 0 cancelled / 0 todo**，耗时约 69.4s。
- 无 skip/todo 新增、无测试删除、无断言放宽；原有 25 skipped 为既有基线跳过项。

## 5. 完整门禁结果

执行顺序与命令均在本机 Mac Mini M6、Node v22.23.2、仓库 `/Users/uncledog/Projects/TokenTracker-Plus` 完成：

| 顺序 | 命令 | 结果 |
| --- | --- | --- |
| 1 | `npm --prefix dashboard run build` | **通过**；Vite built in 3.74s，输出 `ip-check.html` / `leaderboard.html`，预压缩 77 assets，fingerprint `d76c294515bd7bf3…`；`dashboard/dist` 为 gitignore 构建产物，未提交 |
| 2 | `npm test`（完整） | **exit 0**；5805 tests / 5780 pass / 0 fail / 25 skipped / 163 suites |
| 3 | `npm run validate:fast` | **11/11 通过**（validate:readme / copy / locale / ui-hardcode / guardrails / versions / retros / art / docs / perks / about） |
| 4 | `npm --prefix dashboard test` | **178 test files / 1589 tests all pass**；其中 `CodexOfficialAccountPanel.test.jsx` 6/6 |
| 5 | `npm run validate:dist` | **exit 0**；`dist assets ok (3 referenced, dist dashboard)` |
| 6 | `node --test test/official-account*.test.js` | **190/190 pass** |
| 7 | 安全/兼容定向：`node --test test/serve-*.test.js test/security-admission.test.js test/local-api-security.test.js test/local-api-authz-hardening.test.js test/official-account-security.test.js test/local-api-queue-cache.test.js` | **113/113 pass** |
| 8 | 6 个整改基线测试文件定向复跑 | **114/114 pass** |
| 9 | `git status --short` | 仅 `?? dsh-go-guide-settings.md`（用户既有未跟踪文件，未触碰） |

## 6. 集成后的实际提交与差异

- 整改原提交：`8956d9698e844b2f640358a5f0133f45d07aa721`
- V3 cherry-pick：`d1555d38fd369e5211aded431322ea8123b1c11c`（7 files，+112/-38）
- serve 独立加固：`0009b86fdb894e19f680797ccf5a8e66d10ec3c8`（`src/commands/serve.js`、`test/serve-port-hint.test.js`；+104/-24）
- 本报告与基线修订说明随文档提交进入 `feat/tt-oai-v3`；实际文档提交 SHA 以交付回执中的 `git rev-parse HEAD` 为准。

## 7. CLEAN-GOV 回执

- 未修改 `main`、`v1.61.0` Tag/Release；未 push 独立基线分支。
- 保留 `fix/tt-baseline-w09` 分支及 `/Users/uncledog/Projects/tt-baseline-w09` 工作副本，未删除、未重置。
- 未执行生产 provenance 历史补采，未写入生产 queue/provenance/cursor。
- `dashboard/dist` 为构建产物（gitignore），留在工作区供 dist 校验，未纳入提交。
- 未触碰用户既有未跟踪文件 `dsh-go-guide-settings.md`；未永久删除任何仓库或用户文件；测试日志保留在 Agent 工作区，构建临时日志已移入 `~/.Trash/w09-integration-logs/`，未清空废纸篓。
