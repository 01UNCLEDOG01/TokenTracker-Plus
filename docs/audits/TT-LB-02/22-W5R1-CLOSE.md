# W5-R1-CLOSE｜设备门禁、夹具与异常路径收口

日期：2026-12-13 19:38（Asia/Shanghai）
基线：`b0393aadc`；隔离分支；未部署生产、未推 main、未改版本。

## C01 设备金额覆盖门禁

**PASS（代码）/ 部分 UNVERIFIED（测试）**

- 设备 compact 读取与覆盖校验前移到账号快照 upsert/stale delete **之前**；失败直接返回 `trae_device_components_coverage`，不写设备金额、不先删旧设备行。
- 账号反向检查：分量中存在正 Token 但主聚合无对应 key，计入 `traeMissingComponents` 并拒绝发布。
- 设备同样双向检查：主聚合 TRAE 行必须有完整分量；分量正 Token 必须在设备主聚合中出现。
- 设备循环不再用 `computeRowCost` 作为正常发布路径；预检通过后仍保留兜底，但正常路径不会触发。
- **原子性限制**：账号 upsert 与设备 upsert 仍是分批写入，非单事务；设备预检已前移，但若后续写入阶段失败，仍可能留下部分代次。记录为最终集成发布门禁，不宣称原子发布。
- C01-A/B/C/E 未构造独立的“账号完整、设备缺失/部分”E2E；C01-D 零 Token 账单由既有 Z/F10 覆盖；旧快照保留未测。

## C02 夹具补强

**PASS（夹具/鉴权）/ 部分 UNVERIFIED（规模）**

- 分页上限从 100 改为 1000，匹配 `fetchTraeEvidence` 的 `range`；保留 offset/limit/order 解析。
- 增加真实 DELETE 分支：`DELETE FROM table WHERE ... RETURNING selected`，由 SDK 过滤器生成 WHERE，不删除全表。
- 真实 refresh E2E 已挂载实际 handler（非重实现），使用隔离 DB、service token、真实鉴权。
- 新增无 secret/无 token 请求：**401**。
- **未测**：51 用户分批、>1000 条证据第二页、第二页失败保留旧快照；这些仍是 UNVERIFIED。
- 夹具的 `GRANT ALL` 仅测试便利，不作为生产权限证明；生产权限由迁移/角色控制，anon/authenticated 对内部 RPC 的拒绝由 R05 权限测试覆盖。

## C03 异常路径与并发

**部分 PASS / 多项 UNVERIFIED**

| 场景 | 状态 |
|---|---|
| 正常 refresh（R01 cache_creation 反例、账号/设备金额、重复刷新不累计） | **PASS** |
| 无 secret/token 拒绝 | **PASS** |
| 历史 rollup 1000 + 尾部 500 部分覆盖 | **UNVERIFIED**（门禁代码已就位） |
| 分量 RPC 失败 | **UNVERIFIED**（代码返回 500，无 E2E） |
| 证据首页/后续页失败 | **UNVERIFIED**（代码返回 500，无 E2E） |
| 设备聚合失败 | **UNVERIFIED**（预检返回 500，无 E2E） |
| 读取期间用量/归属变化 | **UNKNOWN**；无跨 RPC 版本机制，未引入全站锁 |
| week/month/total 三周期 | **部分**：week E2E PASS；month/total 未跑 |
| 匿名/金额隐私 | 既有 `leaderboard-privacy` PASS；未做本轮 refresh 后公开接口 E2E |

## C04 计价测试

- F01–F17 及 R01/R02/R03/R04 组件测试：**17/17 PASS**。
- F06 仍是 SQL 分量级，未直接调用 Edge 多用户映射；F12 仍是边界 + parity，未逐路径重算；F13 由真实设备快照验证；F15 历史部分覆盖 **UNVERIFIED**。
- 容差：金额比较用 0.01 USD（快照两位小数）；组件/逐行数学比较用 1e-9（浮点）。未用宽泛容差掩盖。

## 测试汇总

| 测试 | 结果 |
|---|---|
| W5-R1 定向（组件 17 + E2E 2 + W4 60） | **79/79 PASS** |
| 相关回归（含 parity/privacy） | **62/62 PASS** |
| 安装器幂等 | **22/22 PASS** |
| validate:fast | **11/11 PASS** |
| git diff --check | exit 0 |

## 迁移与产物

- step41 未上线，修订后 self-host `c5399286cf5a6a1f0436015550101ed36f66c6df7c45346a12edff28b626878b`；hosted `c5e5f5443ea6fd70329cc56a0d19ee34a93d23a6a9eff54993c07de58bad5730`。
- step38 及以前未改；step39/40 未改；两条轨道/ manifest/init/Edge 生成产物已同步；旧 compact wire 未变。

## 未完成（不得宣称全通过）

1. C01-A/B/C/E 独立失败注入 E2E、旧快照逐字段保留。
2. C02 51 用户、>1000 证据分页、第二页失败。
3. C03 历史部分覆盖、RPC/证据/设备失败、month/total、并发修订。
4. 账号页 dim fold（W5-R2）、自托管写入器、历史 rollup 分量（W6）、CNY 汇率。
5. 原子发布未实现；分批 upsert 失败仍可能留下部分代次。

## 状态

**W5-R1 FINAL CANDIDATE READY FOR BUSINESS REVIEW（含 UNVERIFIED 项）**
