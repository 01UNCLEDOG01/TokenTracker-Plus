# TT-QUWORK-V1 W02–W03 交付索引

- 主报告：`W02-W03-REPORT.md`
- 对账与增量证据：`evidence/reconciliation.json`
- 回归结果：`evidence/regression-summary.json`
- Dashboard 真实渲染截图：
  - `screenshots/dashboard-overview.png`
  - `screenshots/dashboard-quwork-tool.png`
  - `screenshots/sessions-quwork-filter.png`
- 冻结资产清单：`FREEZE.json`、`SHA256SUMS.txt`
- PR #27 复审补正交付：`PR27-CORRIGENDUM.md`、`PR27-FREEZE.json`、`evidence/P2-01-model-route-trace.json`、`evidence/PR27-CORRIGENDUM-TESTS.json`
- PR #27 第三轮补正交付：`PR27-ROUND3.md`、`PR27-ROUND3-FREEZE.json`、`P2-01-ROUTED-MODEL-DESIGN.md`、`evidence/PR27-ROUND3-TESTS.json`
- PR #27 集成收口交付：`PR27-ROUND4.md`、`PR27-ROUND4-FREEZE.json`、`evidence/PR27-ROUND4-TESTS.json`
- PR #27 远端正式准入收口交付：`PR27-ROUND5.md`、`PR27-ROUND5-FREEZE.json`、`evidence/PR27-ROUND5-GATES.json`（含第二轮 CodeQL 3 项 High 补正记录；精确最终 HEAD 远端门禁见 PR #27 body 第五节）

前序 W00-L/W01-L 冻结资产位于上级目录 `research/tt-quwork-v1/01`–`09`、`FREEZE.json`、`SHA256SUMS.txt`，本阶段未改动其原件。例外：PR #27 P1-07 安全准入修订仅修改上级 `tools/{asar-grep,asar-inspect,reconcile}.cjs` 三个研究工具（CodeQL High），并同步更新上级 `SHA256SUMS.txt` 与 `FREEZE.json` 的清单哈希；样本、报告与证据未改动。