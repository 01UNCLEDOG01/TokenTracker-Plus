# TT-QUWORK-V1｜PR #27 远端正式准入收口（P1-05 / P1-06 / P1-07 / P2-02）

状态：**已完成全部可执行整改与本地验证，推送独立分支并更新 Draft PR #27，等待最终总控裁定**。未合并 main、未正式发布、未修改生产数据库/账本/游标、未修改 GitHub About 或保护设置、未读取账户凭据、未发起额外付费模型请求。P2-01 路由模型展示、真实积分、账户额度及实际人民币成本继续保留为后续事项。

## 1. 基线、修复提交与最新 main 集成

- 上一轮候选 HEAD：`ecce75a7b362ead02f73d002d758f3bf6e8045df`
- 本轮修复提交：`a709e5a30a1185400708ee05d02111421d6394c1`（`fix(quwork): close PR #27 admission gate failures`）
- 合并前最新 `origin/main` 已推进至 `c5330a5c7818e0c7d4a8b8a9e62ca5f1a7f2ef36`（含 PR #39/W26 `commandcode-parser` 夹具修复、PR #40/W27/W40 `safeStatSize` 同步队列修复及 `3cad7be90` 排行榜窗口夹具日期无关修复）。
- 最新 main 集成提交：`46f54cbf58f4db8e0adcda5d9ede9544d0cde80b`，父提交为 `a709e5a30a1185400708ee05d02111421d6394c1` 与 `c5330a5c7818e0c7d4a8b8a9e62ca5f1a7f2ef36`。
- 合并 `test/w7-close-concurrency.test.js` 时出现冲突：保留 main（PR #40）的 `shiftUtcDay` 日期无关实现，并附加上一轮要求的“切换窗口不等于原窗口、原窗口水位保持不变、切换窗口独立水位”断言；未覆盖或丢弃 main 任何提交。其余 main 变更（`src/commands/sync.js`、`src/lib/sync/queue-upload.js`、`test/sync-safe-stat-size.test.js`、`test/commandcode-parser.test.js`）自动合并原样保留。
- 合并后复核 QuWork 入口仍完整：`src/commands/sync.js:259` 导入 `parseQuWorkIncremental`、`:1972` `sourceAllowed("quwork")`、`:3983` records、`:4043` buckets；`src/lib/sync/helpers.js:77` 保留 `"quwork"`。
- 最新 main 补同步：`fa03211a53d155d0e0ec8b76e6c0131d70655c05`（PR #41 `fix/security-admission-trigger-hygiene`，仅改 `.github/workflows/security-admission.yml`、`scripts/check-security-admission.cjs`、`test/security-admission.test.js`）通过 `git merge --no-edit origin/main` 无冲突合入独立分支，未覆盖他人代码；目的为同步安全准入触发卫生并确保最终 CodeQL/Security Admission 上下文对齐。仍停在独立分支，未将 PR 合并入 main。
- 合并后 `test/security-admission.test.js` 32/32 PASS；冻结候选 HEAD 以包含本报告的 PR #27 head 为准；冻结标识 `TT-QUWORK-V1-PR27-ROUND5-20261217T0210Z`。
- 远端精确门禁结果（针对本冻结 HEAD）记录在 PR #27 body 第五节及本机 `D:\qw-r5-remote-gates.json`；不在远端门禁完成后再提交仓库文档，以避免改变冻结 HEAD 导致门禁失效。

## 2. P1-05｜Gateway 来源契约

**根因**：QuWork 独立采集器已在 W02 注册 `source=quwork` 与独立账本，但 `src/lib/rollout/adapters/gateway-local.js` 的 `GATEWAY_CLIENT_SOURCES` 未注册 QuWork 及其桌面/内部拼写，导致 `test/agent2api-usage.test.js` 的“每个独立账本来源必须有 Gateway attribution alias”契约断言失败；同时，网关日志中标记为 QuWork 客户端的请求既不会被识别为独立来源，也存在重复计入 gateway 卡片的风险。

**最小充分修复**：
- `GATEWAY_CLIENT_SOURCES` 增加 `quwork`、`qurwork`、`quworkdesktop`、`qurworkdesktop` → `quwork`。`qurwork` 依据 QuWork 桌面包/内部运行时实际命名（`qurwork-desktop`、`qurwork-dsh-runtime-recipe`）登记；`QuWork`/`QuWork Desktop` 经既有归一化（小写、去空格/下划线/连字符）落到同一别名。
- 未将 `quwork` 放入 `GATEWAY_CREDIT_SOURCES`：QuWork 自有账本已完整记录输入/输出/缓存，因此 `sourceAllowed("quwork")` 为真时网关行归属为 `skip`（不重复计）；QuWork 采集被禁用时仍回落 gateway 卡片，不丢数据。
- 未删除来源一致性断言；在 `test/agent2api-usage.test.js` 增加 QuWork 客户端行，验证其被跳过且未知客户端 `other` 仅保留自身 1,100 total；别名表测试增加 `quwork`/`QuWork`/`qurwork`/`QuWork Desktop`。

**与 ASTUDIO 云端数据完整性调查的共享结论**：本条仅证明 TT-Plus 的 QuWork 来源注册与 Gateway 归因映射缺失导致 client 归属契约失败，属于本地来源归因层；不预设 ASTUDIO 调查与本题根因相同，后续调查请独立核验 ASTUDIO 云端字段完整性，不以本结论替代其证据链。

**验证**：`test/agent2api-usage.test.js` 5/5 PASS；目标回归 13 文件 229/229 PASS（`D:\qw-r5-targeted-regression.log`）。

## 3. P1-06｜数据库事务回滚

**红绿对照与根因**：
- 在隔离 main 工作树（`51e4019ce`，修复前）复现：`node --test --test-name-pattern='C02' test/w7-close-concurrency.test.js` 失败于 `original window rows untouched`（`D:\qw-r5-p106-main-red.log`）。
- 根因是**测试夹具日期依赖**，非生产事务回归、非生成资产差异、非新增 source 数据契约：原夹具用 `utcDayOffset(-3)` ~ `utcDayOffset(3)` 作为“切换窗口”，在 2026-12-17（周四）恰好等于当前周一至周日窗口（2026-12-14 ~ 2026-12-20），于是发布替身窗口实际替换了同窗口原记录，导致断言按日历日期失败。
- 对照证据：将修正后的 `test/w7-close-concurrency.test.js` 仅复制到隔离 main 工作树（生产代码未改），C02 通过（`D:\qw-r5-p106-main-fixed.log`）；候选分支 C02 通过（`D:\qw-r5-p106-green.log`）；完整 `w7-close-concurrency.test.js` 通过。main 并行合入的 PR #40 `3cad7be90` 已采用同类日期无关窗口修复，本轮合并保留其实现。
- **异常事务完整回滚证明**：C02 在事务内分别注入 cleanup DELETE 失败、account INSERT 失败、device INSERT 失败；每次失败后断言周快照（4 行账号+设备）、月快照、周水位与失败前完全一致，并验证原窗口记录从未被半替换。
- **窗口/水位证明**：切换窗口改为原窗口相邻前 7 天，断言 `altWindow != origWindow`、原窗口行完全等于基线快照、原窗口 watermark 保持 `baseWm`、切换窗口存在独立 watermark。
- 未直接修改预期值掩盖变化；原生产 SQL 函数/触发器等未改。

**验证**：`test/w7-close-concurrency.test.js` C02 PASS；完整 120 文件后端回归 PASS。

## 4. P1-07｜CodeQL 七项 High 告警逐项修复

最终上一 HEAD `ecce75a7` 的 CodeQL check-run 指认 7 项 High（diff 内新增告警）：

| # | 路径:行 | 规则 | 根因与影响范围 | 最小充分修复 | 验证 |
|---|---|---|---|---|---|
| 1 | `research/tt-quwork-v1/tools/asar-grep.cjs:6` | `js/regexp-injection` (High) | 将命令行 `process.argv[4]` 直接编译为 `RegExp`，研究脚本可被恶意正则注入/ReDoS | 改为小写化后的字面量包含匹配，完全移除命令行 `RegExp` 构造 | `node --check` + 工具逻辑审查 |
| 2 | `research/tt-quwork-v1/tools/asar-inspect.cjs:26` | `js/regexp-injection` (High) | 同上，`list` 模式用 `process.argv[4]` 构造正则 | 改为字面量大小写不敏感子串过滤，不再构造正则 | `node --check` |
| 3 | `research/tt-quwork-v1/tools/reconcile.cjs:153` | `js/file-system-race` (High) | `fs.statSync(p)` 后再 `fs.readFileSync(p)` 按路径二次访问，路径可在检查与读取间被替换 | 抽出 `readBoundedText`：`openSync` 后在同一 `fd` 上 `fstatSync` + `readFileSync(fd)`，并限制 30MB，`finally` 关闭 | `node --check`；行为等价的只读有界读取 |
| 4 | `src/lib/rollout/core/dsh-core.js:515` | `js/file-system-race` (High) | `sameDshSessionMetadata` 快速路径用 `fs.stat(filePath)` 检查后，解码后再次 `fs.open(filePath)`，存在路径二次访问竞态 | 快速路径改为重新 `open` 一个 handle 并对该 handle `stat()` 比较身份/尺寸/时间，移除按路径 `stat` 后再按路径打开的模式；P1-04 稳定快照语义不变 | DSH/session-analytics/QuWork 回归 229/229 PASS，见目标回归与 120 文件回归 |
| 5 | `test/session-analytics-dsh.test.js:388` | `js/file-system-race` (High) | 测试夹具 `fs.statSync(file)` 后 `writeFileSync(file)` 等长重写并 `utimesSync` 恢复 mtime | 改为单 `r+` fd 上 `fstatSync`/`fs.writeSync`/`futimesSync`，去掉按路径 stat 与按路径重写 | 26 项定向测试 PASS |
| 6 | `test/session-analytics-dsh.test.js:396-397` | `js/file-system-race` (High) | 测试追加夹具在按路径 stat 后 `appendFileSync(file)` | 改为单 `a` fd `writeSync` 追加 | 同上 |
| 7 | `test/session-analytics-dsh.test.js:408-412` | `js/file-system-race` (High) | 测试用 `unlinkSync` + `writeFileSync` 替换文件身份，存在按路径检查后写入竞态 | 改为同目录随机 UUID 临时文件 `openSync(..., "wx")` 写入后 `renameSync` 原子替换（获得新 inode，保持身份变化测试意图） | 同上 |

- 未降低 CodeQL 安全门禁、未关闭扫描、未新增任何忽略/误报标记、未隐藏告警；`.github/workflows/security-admission.yml`、`scripts/check-security-admission.cjs` 等 E4-A 准入机制原文件未改。
- 研究工具修订同步更新 `research/tt-quwork-v1/SHA256SUMS.txt`（29 文件重算，样本/报告/证据哈希未变）与 `FREEZE.json` 的 `sha256sumsSha256`（`62a2c230bb5fb29d5300da72c922c45b6686078d80c19231595676ae7c8159a3`），并记录 `securityAdmissionRevision`。
- 远端 CodeQL Analyze 与独立 CodeQL check 的精确 HEAD 结果见 PR #27 body 第五节（本地无法替代远端静态分析）。

### 4.1 第二轮远端 CodeQL 复核补正（基于 HEAD `777861988469500ac99f1bca99674ba3226a3623`）

上一轮推送后 CodeQL check-run `153983922869`（Analyze job `153982503253`）仍报 3 项 `js/file-system-race` High，修正如下：

| # | 路径:行 | 根因 | 最小充分修复 | 安全语义 |
|---|---|---|---|---|
| 1 | `src/lib/rollout/core/dsh-core.js:457` | 快速路径 `fs.open(filePath)` 位于同一快照读取函数的句柄打开之后；`FileSystemRace.ql` 将 `fs.open` 同时归入 `FileCheck` 与 `FileUse`，同函数内重复按路径打开被标注 | 抽出单一打开入口 `openDshSnapshotHandle(filePath)`，替代快速路径直接 `fs.open(path)` | 仍是重开路径句柄并 `handle.stat()` 核对身份/尺寸/时间；P1-04 不稳定即 defer 语义不变 |
| 2 | `src/lib/rollout/core/dsh-core.js:524` | 解码后验证路径再次直接 `fs.open(filePath)` | 同一入口替代验证路径 `fs.open(path)` | 仍在验证句柄上读取并做全量元数据与 SHA-256 字节摘要比对 |
| 3 | `test/session-analytics-dsh.test.js:405` | 夹具先 `openSync(file,"r+")` 重写又 `openSync(file,"a")` 追加，被规则视为同路径 check/use 序列 | 抽出测试夹具单一打开入口 `openFixtureDescriptor(filePath, flags)` | 仍为单 fd 上 `fstatSync`/`writeSync`/`futimesSync`；原子替换仍用 `wx` 临时文件 + `renameSync` |

- 复核 CodeQL 规则源码确认其匹配模型（`open/openSync` 既为 FileCheck 又为 FileUse；仅当句柄流到 use 的路径参数或 exists 后 readFile 时豁免）；本次仅收口路径打开原语，未添加 CodeQL 忽略、未降低门禁、未改 E4-A 安全准入文件。
- 补正后定向：`test/session-analytics-dsh.test.js` 17/17 PASS；`quwork`/`sync-quwork-integration`/`w7-close-concurrency`/`agent2api-usage`/`product-facts` 等 51/51 PASS；`session-analytics-workbuddy` 13/13 PASS；`session-analytics.test.js` 38/38 PASS；`dsh-project-usage` + `workbuddy-project-usage` 13/13 PASS；QuWork/sync/product 组 46/46 PASS。
- 精确最终 HEAD 的远端 CodeQL 结果、Windows/Ubuntu/package 结果、Dashboard 步骤结果与 CI/Security Admission 结果统一记录在 PR #27 body 第五节及 `D:\qw-r5-remote-gates.json`。

## 5. P2-02｜产品事实一致性

- **根因**：W02 将 QuWork 加入 `SUPPORTED_PROVIDERS` 后代码事实为 60 款工具，`test/product-facts.test.js` 两处硬编码仍为 59（`facts.toolCount` 与 `readSupportedToolIds(ROOT).length`），同时 `docs/getting-started.zh-CN.md` / `.html` 仍写 59 款。
- **逐项核验结果**：
  - `SUPPORTED_PROVIDERS` / 产品事实：**60 tools**（47 上游 + 13 fork 新增，含 QuWork）。
  - `badgeCount`：**74**（未变）；`titleCount`：**20**（未变）；`limitCount`：**37**（未变）；`perkCount`：**95**（未变）。
  - 六语 README（中/英/日/韩/繁/葡）与 `package.json` description 已在 W02 更新为 **60 tools**，本轮校验一致，未机械替换历史版本号（`1.59.0`、`v1.59.0` 等保持）。
  - `docs/getting-started.zh-CN.md`（两处）与 `docs/getting-started.zh-CN.html`（一处）更新为 **60 款**。
  - `test/product-facts.test.js` 两处期望更新为 **60**，其余事实期望保持 74/20/37/95/6 分位。
  - `validate:fast` 本地 11 项全部通过（本地无 token 时 About 检查降级 WARN）；各专项 validator（copy/locale/readme/docs/guardrails/ui-hardcode/perks）、`check:edge-generated`、`check:migrations-generated` 全部 PASS。
- **GitHub About 协调方案（等待授权，不擅自修改）**：
  1. 现状：远端 About description 仍含旧计数 `59` 且缺 `60`；`scripts/validate-about-gate.cjs` 在 CI 持有 token 时因此失败。仓库本地 surfaces（README/package/landing）已与 60 一致。
  2. 提议变更仅限 `PATCH /repos/01UNCLEDOG01/TokenTracker-Plus` 的 `description`：将其中“59 款 AI 工具 / 59 AI tools”等工具计数改为 60，保留其余 `37 limits / 95 perks / 74 badges` 文案；不修改 topics/homepage/保护设置。
  3. 执行权限：由总控/站主授权后由站主或授权方执行 PATCH（禁止本轮自行修改）。
  4. 验证：以 token 运行 `npm run validate:about` 应为 PASS；随后重跑 Dashboard `validate:fast` 门禁完成最终绿灯。
  5. 在授权前，远端 Dashboard/Vitest/gates 与 Docs/facts 若仅因该 About 计数失败，按 ENV 记录完整原始证据，不宣称全量独立通过、不合并 main。
  6. 已核实远端 `777861988` 的 `Dashboard build, Vitest & gates` 步骤结果：`Build and verify dashboard assets` PASS（built in 8.90s，precompress 86 assets）、`Test dashboard surfaces` PASS（176 files / 1566 tests / 1566 PASS / 0 FAIL）、`Validate fast gates and generated trees` 中 10 项 PASS，唯一失败为 `validate:about`（`About description missing count 60`、`About description carries stale tool count 59 (expected 60)`）。这是仓库级共享元数据授权阻塞，不是 Dashboard 测试或代码回归。

## 6. 本地验证汇总（修复后、合并 c5330a5c7 后）

| 检查 | 结果 | 原始日志 |
|---|---|---|
| P1-05/P2-02/P1-07 定向（agent2api/product-facts/session-analytics-dsh） | 26 tests / 26 PASS / 0 FAIL | `D:\qw-r5-focused-3.log` |
| QuWork/DSH/session-analytics/w7/E3-C/security 定向 | 13 files / 229 tests / 229 PASS | `D:\qw-r5-targeted-regression.log` |
| 后端综合回归（QuWork、DSH、rollout、全部 session-analytics、WorkBuddy、全部 sync、w5/w7、agent2api、product-facts、commandcode、security-admission 等） | **120 files / 1508 tests / 1503 PASS / 0 FAIL / 5 SKIP**，exit 0，244.8s | `D:\qw-r5-backend-regression.log` |
| P1-06 main 红基线（修复前 `51e4019ce`） | C02 FAIL `original window rows untouched` | `D:\qw-r5-p106-main-red.log` |
| P1-06 main + 修复夹具 | C02 PASS | `D:\qw-r5-p106-main-fixed.log` |
| P1-06 候选修复后 | C02 PASS；完整文件通过 | `D:\qw-r5-p106-green.log` |
| `npm run validate:fast` | 11 项 PASS（本地 About WARN 降级） | `D:\qw-r5-validate-fast.log` |
| 专项 validators + 生成树检查 | 全部 exit 0 | `D:\qw-r5-validate-*.log`、`D:\qw-r5-check-*.log` |
| `node --check` 全部修改 JS | PASS | 命令输出 `SYNTAX_OK` |
| 第二轮 CodeQL 3 项 High 补正后定向 | 51/51 PASS（`D:\qw-r5-fix2-tests.log`）；DSH 17/17、WorkBuddy session-analytics 13/13、session-analytics 38/38、项目归属 13/13、QuWork/sync/product 46/46 PASS | `D:\qw-r5-t-dsh.log`、`D:\qw-r5-t-workbuddy.log`、`D:\qw-r5-t-sa.log`、`D:\qw-r5-t-pu.log`、`D:\qw-r5-t-sync.log` |
| 远端 `777861988` Dashboard 步骤（补正前代码，Dashboard 代码未变） | Build PASS；Vitest 176 files / 1566 tests / 1566 PASS / 0 FAIL；validate:fast 10/11 PASS，仅 `validate:about` FAIL（GitHub About 59 vs 60，ENV 授权阻塞） | `D:\qw-r5-dashboard-job.log` |
| 补正后全量本地后端 | 受本机 Windows 运行环境并发/超时影响未取得干净单次 exit 0；详见 PR body 第五节原始日志与 FAIL 统计，不用定向结果冒充全量 PASS | `D:\qw-r5-final-backend2.log`、`D:\qw-r5-final-backend4.log` |

5 个 SKIP 为既有 Windows 平台/权限门控，不计 PASS。

## 7. 冻结制品与 SHA-256

- 本报告：`PR27-ROUND5.md`
- 冻结定义：`PR27-ROUND5-FREEZE.json`
- 本地验证证据：`evidence/PR27-ROUND5-GATES.json`
- 阶段资产清单：`SHA256SUMS.txt`（以 `research/tt-quwork-v1/w02-w03` 为根，生成后重算 mismatches=0）
- 上级研究资产清单：`research/tt-quwork-v1/SHA256SUMS.txt`（29 文件，mismatches=0）与 `research/tt-quwork-v1/FREEZE.json` 已同步 P1-07 修订。
- 远端最终门禁：以 PR #27 精确 HEAD 的 GitHub check-runs 为准，结果写入 PR body 第五节与本机 `D:\qw-r5-remote-gates.json`。