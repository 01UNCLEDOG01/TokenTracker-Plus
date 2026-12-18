# TT-DOUBAO-V2｜当前版本数据源验证与采集可行性攻关（第一阶段）

- 专项：TT-DOUBAO-V2｜当前版本数据源验证与采集可行性攻关
- 分支：`research/tt-doubao-v2`（基于 `origin/main` `673555c50de35cf8c533910b1410292f6e72cec3`）
- 继承：TT-DOUBAO-V1（`8ae525ac43efcb764e5cb14496fde8e543ddcaef`，ACCEPTED/冻结）的 D01–D04 结论
- 阶段定位：**只读研究 + 契约设计**；不接正式产品、不写生产账本、不改现役安装树、不发布
- 研究对象版本：Windows 豆包工作 2.41.19 / Windows 经典豆包 2.34.6 / macOS Doubao.app 2.41.12

## 报告索引

| 工作包 | 文档 | 一句话结论 |
|---|---|---|
| W01 | [W01-current-version-sample-validation.md](W01-current-version-sample-validation.md) | 当前版本主聊天与 agent 工作区**不产生**结构化输入用量；结构化数据只在入口面 store，且本机已停更 |
| W02 | [W02-input-output-precision-research.md](W02-input-output-precision-research.md) | 官方**没有** token 级查询/导出，只有任务级额度；输出侧无真值，只能 `estimated` |
| W03 | [W03-cross-platform-compatibility.md](W03-cross-platform-compatibility.md) | 两平台同样缺主聊天用量；store 前缀/多 profile 差异大；macOS 有 11-29 的历史样本 |
| W04 | [W04-global-precision-contract.md](W04-global-precision-contract.md) | 精度是全局断链：36/40 adapter 无标记、前端类型漂移、聚合不消费、云端不携带 |
| W05 | 见 [FINAL-REPORT.md](FINAL-REPORT.md) 第 5 节 | 当前版本样本不足 → **不建正式原型**，只交付阻断证据与准入条件 |

## 证据文件

| 文件 | 内容 |
|---|---|
| `evidence/w01-current-version-windows-2026-12-18.json` | T0/T1 快照与增量、解压值标记计数、整 profile 扫描、轨迹键结构、任务模式矩阵 |
| `evidence/w01-baseline-t0.json` / `w01-after-t1.json` | 两次快照原始输出 |
| `evidence/w01-marker-scan-work-2026-12-18.json` | 整 profile 1.90 GB 原始标记扫描（含自污染明细） |
| `evidence/w03-macos-availability-2026-12-18.json` | macOS 两 profile、各 store 事件数、Default 的 3 个历史调用聚合、轨迹清单 |
| `evidence/w04-precision-inventory.json` | 精度枚举、生产端/消费端清单、断链项 |

## 研究工具（默认关闭、只读、只出元数据）

| 脚本 | 用途 |
|---|---|
| `prototype/w01-snapshot.cjs` | 单次快照：store 文件数/字节/mtime、标记计数、解码事件数、workspace 轨迹统计 |
| `prototype/profile-marker-scan.cjs` | 整 profile 原始字节标记扫描，跳过可重建缓存 |
| `prototype/idb-raw-value-marker.cjs` | **解压后**值内标记计数，规避 Snappy 误判 |
| `prototype/idb-schema-inventory.cjs` | 解码后字段路径清单（只出键名与类型） |
| `prototype/trajectory-schema-scan.cjs` | 轨迹 JSONL 键结构扫描（只出键名与角色计数） |

使用前置：`--module=<上游 doubao-idb.js 路径>` 与显式 `--store/--dir`（或 `--profile`）。不传参数即退出，无副作用。

## 三条硬结论

1. **不能再宣称“豆包可精确统计”**：当前版本主聊天与 agent 会话没有结构化 token 数据；能统计的只有入口面任务，且本机已经停更。
2. **不能用官方额度反推 token**：官方只有任务级额度消耗，无 token、无输入/输出、无导出；credits↔tokens 无可靠换算。
3. **精度契约必须先修**：否则任何豆包接入都会把 `estimated` 混进精确总量，重演“虚假精度”。

## 禁止事项（继续有效）

不合并/解除 PR #52 Draft；不改 main；不接管 TT-OAI-V3；不接入正式产品；不改生产数据库/真实账本/云端配置；不发布正式版本；不永久删除研发资产；不清空回收站。