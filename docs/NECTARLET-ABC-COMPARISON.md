# 拾蜜 Nectarlet · A/B/C 对照证据

2026-12-30 · 依据 `outputs/Nectarlet-Pets-20261229/DECISION.md`「怎样决定是否切换」与 `outputs/tidelyph-r2-20261229/lab/` 实验脚本执行。全部为隔离合成数据，未触碰真实账本、未切生产写入、未裁定架构上线。

## 一、先建立预期（DECISION.md 第一条）

用 Codex 的 `lab/invariants.cjs` 对现役 A（`9ff26f3bf` 之后的当前实现）跑反例：

| 预期 | 结果 |
|---|---|
| 同键 `10 → 撤销 0 → 普通 0/空值` 任意分批 | 340 词 / 2340 分批，`failures: 0`，`example: [0,0,0,0]` |
| 中部 `10 → 25` 等长改写 + 追加 | 两档规模增量与完整重读均为 `25` |
| 官方 `100`、本地 `40→70`，补量 `60→30` | 三种时钟表示 `next` 均为 `100` |

`lab/semantics.cjs` 域代数：5460 序列 / 149796 分批 / 120 修订排列全部通过。

说明：`invariants.cjs` 末尾断言 `example=[0,10,0,0]`、`models=[100,130,100]` 是**为复现旧缺陷**而写（脚本注释「exit zero confirms reproduction for this revision, not correctness」）；现役代码不再复现该缺陷，故脚本按设计返回非零，正好证明四条预期已被 Codex 修复并固化于 `test/nectarlet-accounting-contract.test.js`。

## 二、A/B/C 同口径对照（DECISION.md 第二条）

按 Codex 设计的稳定 fixture（`lab/ingest.cjs make`，16049 行、4.20 MB），分别跑 B = Node 新记账（`lab/ingest.cjs`）、C = C# 同记账（`lab/Ingest.cs`，.NET 9.0.23），Node 对照 v24.19.0。三档规模中位耗时：

| 规模 | B Node 中位 | C C# 中位 | 数值一致 | B 峰值 MiB | C 峰值 MiB |
|---|---:|---:|---|---:|---:|
| 1× | 28.94 ms | 59.76 ms | 271,358,948 ✅ | 76 | 45 |
| 10× | 262.72 ms | 168.16 ms | 2,713,589,480 ✅ | 94 | 67 |
| 100× | 2759.12 ms | 1645.61 ms | 27,135,894,800 ✅ | 103 | 126 |

观察：
- 三档数值逐字节一致，说明两种记账语义等价。
- 小规模 B(Node) 更快；C# 在 100× 规模采集约快 1.68 倍，但峰值内存反超（126 vs 103 MiB）。
- 这是单条采集实现的隔离读数，未含发现、启动、网络、耐久提交、崩溃恢复、同步与二次导入/同步（这些按 DECISION.md 仍需完整 A/B/C 对照）。

## 三、按停止条件的判断

DECISION.md：「B 对 A 检验设计，C 对 B 检验实施成本。**C 无可复现净收益便停止大规模语言迁移**」。

- C# 仅在超大规模采集显现约 1.7 倍优势，且内存不占优，不足以支撑全量 60 来源的跨语言迁移与双份计费实现维护成本。
- 与 Codex 报告结论一致：优先重构记账机制与查询交付（一笔只算一次、事务提交、五维度独立、可溯源），保留成熟的 Node 适配器长期运行；C#/.NET 内核保留为强对照，只有在后续端到端对照（含耐久、同步、崩溃恢复）证明净收益后才考虑迁移。
- 本次未启动大规模语言迁移，未切生产写入；如需推进完整 A/B/C 端到端对照或 C# 内核，须由站主指定合资格者独立审查并授权。

## 四、复现命令

```bash
node outputs/tidelyph-r2-20261229/lab/ingest.cjs make D:/_tmp/nectarlet-abc/fixture.jsonl
node outputs/tidelyph-r2-20261229/lab/ingest.cjs run D:/_tmp/nectarlet-abc/fixture.jsonl 100
dotnet out/Ingest.dll D:/_tmp/nectarlet-abc/fixture.jsonl 100
node outputs/tidelyph-r2-20261229/lab/invariants.cjs D:/TokenTrackerPlus/repo
node outputs/tidelyph-r2-20261229/lab/semantics.cjs
```
