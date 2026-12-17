# TT-OAI-V1 W05 / W01-C｜联合研发回执

日期：2026-12-17（Asia/Shanghai）  
提交对象：TT-OAI-V1 总控（独立复核）  
执行范围：W05 隔离原型研发 + W01-C 剩余实证补充 + W03-A 身份/快照机制补正

## 1. 结论摘要

**PASS（隔离原型候选冻结，待总控源码审查）**

- 已在独立分支 `feat/tt-oai-v1-w05-prototype` 完成并冻结候选：`524b3b8ee1f9776e7989b997655e66bc1913b819`（基于 main `240ed315f4d3f88e5fea23b1d07951d33de1b9a7`），已推送独立远端分支 `origin/feat/tt-oai-v1-w05-prototype`；**未创建 PR、未合并 main、未发布、未写生产数据**。
- 仅新增 17 个文件（5232 行），对既有文件 0 修改/0 删除；提交后工作树干净。
- 原型 41 项测试全部通过；`npm run validate:fast` 11 项全部通过。
- 真实个人 Plus 账户只读运行：npm CLI `0.165.0` 与 Desktop 内置 `0.178.0-alpha.5` 两独立进程均成功，内容哈希一致 `<redacted-content-hash>`，数值与 W01 冻结事实一致；未读取/输出令牌，未改登录，生产 queue/snapshot/config 哈希未变。
- 隔离原型预览 HTML 已生成并通过内置浏览器 AX 内容/结构检查；像素截图因 BUA 视口 `0x0` 标 ENV。
- W01-C 剩余项：官方资料页对照、Business、macOS 实机、真实时区/刷新/修订样本、Work/Dot/子代理强归因均保持 ENV/INCONCLUSIVE，未用模拟替代真实验收；站主配合清单已一次性整理于 09。

## 2. 交付资产清单（全部位于 `D:\TokenTrackerPlus\TT-OAI-V1-W05\`，仓库外）

| # | 资产 | 文件 |
| --- | --- | --- |
| 1 | 独立原型分支及冻结 Commit、完整源码变更清单 | `01-W05冻结候选与源码变更清单.md` |
| 2 | 官方协议适配器说明 | `02-W05A官方协议适配器说明.md` |
| 3 | 独立账户账本与 W03-A 身份/修订机制 | `03-W05B-W03A独立账户账本与修订机制.md` |
| 4 | 隔离产品展示原型说明 | `04-W05C隔离产品展示原型说明.md` |
| 5 | 真实 Plus 账户运行回执 | `05-W05真实Plus运行回执.md` |
| 6 | 测试报告及 W05-D 覆盖矩阵 | `06-W05D测试报告与覆盖矩阵.md` |
| 7 | 进程生命周期及资源消耗报告 | `07-W05进程生命周期与资源消耗报告.md` |
| 8 | 安全审查报告 | `08-W05安全审查报告.md` |
| 9 | W01-C 剩余实证回执 | `09-W01C剩余实证回执.md` |
| 10 | 已知缺陷及风险清单 | `10-W05已知缺陷与风险清单.md` |
| 11 | W06 正式集成建议与验收门禁 | `11-W06正式集成建议与验收门禁.md` |
| 12 | 证据索引与 SHA256 清单 | `12-证据索引与SHA256清单.md` |

真实证据/隔离账本/预览位于 `evidence\`、`data\`、`preview\`，含真实用量仅存本机，禁止提交 GitHub；Git 内仅源码与纯合成测试夹具。

## 3. 分项状态

| 验收项 | 状态 | 说明 |
| --- | --- | --- |
| W05-A 官方只读适配器（双版本真实调用） | **PASS** | CLI 0.165.0 + Desktop 0.178.0-alpha.5，内容哈希一致 |
| W05-B 独立账本（隔离/不可变/精确整数） | **PASS（合成+真实隔离写入）** | 真实快照仅含匿名别名与白名单字段 |
| W03-A 身份与修订补正 | **PASS（合成测试）；真实修订/多设备 ENV** | 不使用套餐/模型/设备作身份；不无条件 LWW；不 MAX 掩盖；缺桶不转零 |
| W05-C 隔离展示原型 | **PASS（真实数据渲染+AX 检查）；像素截图 ENV** | 未改生产 Dashboard/首页总量；不伪造 Business |
| W05-D 测试与安全验证 | **PASS（41/41+11 项门禁）；真实异常态/macOS/Business ENV** | 覆盖矩阵见 06 |
| W01-C 剩余实证 | **部分 PASS / ENV / INCONCLUSIVE** | 见 09；需站主配合项已列明 |
| 生产保护红线 | **PASS** | 未合并、未发布、未写生产/云端、未改排行榜/成就/费用/设备/历史 Codex 数据 |
| 现有 Codex 账本行为等价完整回归 | **ENV（等 W06 门禁）** | 本轮由 git 仅新增文件与生产哈希未变佐证隔离，不冒充完整应用回归 |

## 4. W05 关键实测回执

- 真实快照：`snapshotId=000001-<redacted-snapshot-id>`，`contentHash=<redacted-content-hash>`
- 匿名身份：账户 `<redacted-account-alias>`，工作空间 `<redacted-workspace-alias>`，scope `<redacted-local-scope>`，套餐 `plus`
- 冻结数值：累计 `<redacted-metric>`；峰值 `<redacted-metric>`；最长任务 `<redacted-metric>` 秒；当前/最长连续 `<redacted-streak>` 天；`<redacted-date>=<redacted-metric>`；`<redacted-date>=<redacted-metric>`；<redacted-bucket-count> 个活跃日桶窗口 `<redacted-window-start>～<redacted-date>`，窗口内缺失 <redacted-missing-count> 天不补零；桶和=累计，峰值=最大桶。
- 运行耗时：CLI `9187 ms`（PID 9972）、Desktop `6477 ms`（PID 45628）；均 `stderrBytes=0`，结束后 PID 不存在；既有其他 Codex 进程 `36368/47608` 未受影响。
- 生产哈希前后一致：`queue.jsonl` `<redacted-production-hash>`；`queue.jsonl.snapshot.json` `<redacted-production-hash>`；`config.toml` `<redacted-production-hash>`。

## 5. 待总控裁定 / 阻塞事项

1. **请求总控独立源码审查**冻结候选 `524b3b8ee`（远端 `feat/tt-oai-v1-w05-prototype`，未合并 main）。
2. **W06 正式研发尚未授权**，本轮未执行；建议与门禁见 11。需先裁定 D03/D04/D06/D08/D09/D13/D14 等生产化项。
3. **需站主一次性配合的实证项**（详见 09，不阻塞个人 Plus 原型验收）：
   - 官方个人资料页对照（恢复浏览器授权会话后读取展示值，只读，无状态变更）；
   - Business 工作空间只读验证（需明确批准临时切换 Codex 工作空间，并记录/恢复原工作空间）；
   - macOS 真机只读运行（需在 Mac 环境执行冻结候选并保存仓库外脱敏回执）；
   - 时区/刷新延迟/历史修订样本（可在 W06 低频同步中自然积累，无需额外模型消耗）。
4. **W01-C 未决**：官方个人资料页、Business、macOS、真实历史修订/窗口变化、Work/Dot/子代理强归因继续标 ENV/INCONCLUSIVE，不以模拟结果替代。

## 6. 验收声明

已证明：TT-Plus 可通过官方支持的 Codex App Server `--stdio` 协议，安全、准确、可重复地读取个人 OpenAI Plus 账户每日/累计活动，并在不污染现有 Codex 工具账本的前提下独立存储与展示。未虚构未获取数据，未将 API Platform 用量混入订阅账户，未将官方差额归因于 Dot，未将官方汇总与本地汇总相加，未提前合并/部署/发布。

等待 TT-OAI-V1 总控独立复核及 W06 正式研发裁定。


