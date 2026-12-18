# W09｜Proof 生命周期与证据真实性验证报告

> 阶段：TT-OAI-V3 W09｜分支：`feat/tt-oai-v3`｜源码提交：`5b00e0d9d7acbad1c56ff81e668e4be2bdc39481`
> 基线：`v1.61.0`（`673555c50de35cf8c533910b1410292f6e72cec3`）｜本轮不修改 main / Tag / Release，不执行生产回补。

## 1. 审查结论与修复范围

W09 针对 W08 审查指出的两个 P1 完成修复，并继续保持 V5 的保守融合口径：

- **P1-01 已修复**：统一可信当前时间贯穿 `sync-service → fusion-input（providers）→ proof resolver → fusion 二次校验`；proof 过期立即失效；缓存签名纳入可信时间与证据内容签名，跨 `valid_until` 后即使官方快照和 proof 文件完全未变，缓存也强制失效。
- **P1-02 已修复**：建立内容寻址证据对象存储 `EvidenceObjectStore` 与可信来源适配器接口；resolver 必须读取证据内容、重算 SHA-256、校验来源类型/采集时间/适用期限/计费主体/官方适用范围/官方快照时间，全部通过后才生成 `evidence_verification` 标记；缺失、篡改、伪造、归属错误、过期全部 fail-closed 进入风险带。
- **OTHER_TOOLS 保持严格限制**：未恢复 V4 无条件 `OTHER_TOOLS` 下界；Work、Dot、OpenAI API 等任何工具来源仍必须持有可验证的独立计费证据。
- **生产 provenance 补采**：完成隔离环境下的并发锁、文件身份保护、追加事务、冲突中止与回滚演练；本轮仍不执行生产历史回补，不修改生产 queue/provenance 文件。
- **72 项既有失败**：已协调独立基线维护 Agent 处理；W09 不在 V3 分支修改 E3/E4/serve 等无关模块，当前无失败门禁被标记为通过。

## 2. P1-01：统一可信时间与 proof 生命周期

### 2.1 时间基准链路

| 环节 | 行为 |
| --- | --- |
| `OfficialAccountSyncService.getDashboardPayload` | 开头只取一次 `trustedNowDate(this.now())`；无效直接抛出 `trusted_evaluation_time_invalid`，不返回可被误读的 payload |
| `_buildFusionPreview` | 使用同一个 `evaluatedAt`；传给 local provider `now: evaluatedAt`，传给 `computeFusionPreview / computeFusionSet` 同一个 `now`，payload `generated_at` 也使用同一时间 |
| `readLocalLedgerFusionRows` | 将 `options.now` 规范为 `evaluatedNow`；无效抛 `trusted_now_invalid`；返回值记录 `evaluated_at` |
| `resolveNonOverlapProofs` | 以同一 `evaluationNow` 做 proof 结构/采集时间/有效期校验、官方快照时间校验、证据有效期校验；无效时间时全部拒收并标记 `proof_evaluation_time_invalid` |
| `isResolvedProofApplicable`（fusion 二次校验） | 以调用方传入的同一时间校验 `evidence_verification` 适用性、proof 有效期和官方快照关系；任何过期/未来时间返回 false，行进入风险带 |
| `NonOverlapProofStore.appendProof` | 存储层保留历史审计记录（`checkTime:false`），过期判定统一在 resolver 与 fusion 的当前可信时间执行 |

### 2.2 缓存失效设计

- `fusion-input` 在存在 proof store 内容时，缓存签名加入 `|now:<evaluatedAt ISO>`，并加入证据目录内容签名 `|evidence:<sha256>`；证据文件被篡改或 proof 跨过有效期都会使签名变化。
- `sync-service` 的 `_fusionCache` 除内容签名/provider 一致外，额外要求 `_fusionCache.evaluated_at === evaluatedAt.toISOString()`；不满足则重新使用这一次 resolver 产生的结果。
- 没有 proof 材料时保持原签名规则，不引入无意义的缓存抖动。

### 2.3 过期与时间测试

测试文件：`test/official-account-v3-w09-proof-lifecycle.test.js`

1. **跨 `valid_until` 端到端**：同一份官方快照、同一份 proof/evidence/provenance 文件，`evalBefore` 时 `valid=1`、融合 exact `lower=upper=1700`；`evalAfter` 时 resolver 拒绝 `proof_expired`、proof 文件与证据文件字节未变、缓存签名变化、融合回退 `lower=1000 / upper=1700`，`700` 进入风险带；把旧行的 proof 直接喂回 fusion 并传 `now=evalAfter`，二次校验同样拒绝，下界回退 `1000`。
2. **生产 preview 链路**：`OfficialAccountSyncService` 使用可变注入时钟与真实 `createLocalLedgerFusionRowsProvider`，同步一次后不再改官方快照；`evalBefore` 时 `official=3500 / lower=4200 / upper=4200`，时钟推进到 `evalAfter` 后 `official=3500 / lower=3500 / upper=4200`、`700` 进入风险带，`generated_at` 同步推进；无效时钟 `getDashboardPayload` 抛出 `trusted_evaluation_time_invalid`。
3. **无效时间 fail-closed**：`readLocalLedgerFusionRows` 抛 `trusted_now_invalid`；resolver 返回空 proof 并给出 `proof_evaluation_time_invalid`。

## 3. P1-02：真实证据内容验证

### 3.1 新增数据模型与存储

新增源码：`src/lib/official-account/non-overlap-evidence.js`

- Schema：`official-account-non-overlap-evidence/v1`
- 验证器：`official-account-non-overlap-evidence-verifier/v1`
- 证据源类型与来源系统映射：
  - `provider_billing_record` → `provider_billing_system`
  - `team_workspace_admin_record` → `team_workspace_admin_system`
  - `tool_billing_record` → `tool_billing_system`
- 存储目录：`<dataDir>/non-overlap-evidence/<sha256>.json`
- 写入：`putEvidence(raw)` 规范化后用 `canonicalJson` 序列化，计算 SHA-256，以 `wx` 独占创建、`fsync`、`0600` 落盘；返回 `source_ref: "sha256:<hex>"`。相同内容幂等；不可变冲突返回 `evidence_immutable_conflict`。存储层不在写入时按当前时间淘汰历史证据，时间适用性统一由 resolver 在可信 `now` 下判定。
- 读取：`readRaw(sourceRef)` 通过 `readTextFileNoFollow` 读取普通文件（拒绝符号链接/非普通文件），重新计算 SHA-256 并与 `source_ref` 比对；不匹配返回 `evidence_content_hash_mismatch`，文件缺失/不安全返回 `evidence_object_missing_or_unsafe`。

证据记录字段：

```json
{
  "schema_version": "official-account-non-overlap-evidence/v1",
  "evidence_kind": "provider_billing_record",
  "source_system": "provider_billing_system",
  "source_record_id": "invoice-or-record-id",
  "observed_at": "ISO-8601",
  "valid_until": "ISO-8601",
  "collector": "collector-id",
  "billing_subject": { "kind": "third_party_provider", "alias": "billing-entity" },
  "applies_to": {
    "official_account_alias": "...",
    "official_workspace_scope_key": "...",
    "local_account_alias": "...",
    "local_workspace_identity": "...",
    "provider_kind": "third_party_host",
    "provider_alias": "..."
  },
  "provenance_record_ids": ["..."]
}
```

### 3.2 验证链路与 fail-closed 原因

`verifyEvidenceForProof` 的执行顺序：

1. 校验 `proof.evidence.source_ref` 必须是 `sha256:<64hex>`；
2. 根据 `evidence.source_kind` 选择可信适配器（默认 `EvidenceObjectStore`，也支持注入来源适配器函数或 `.read()`）；解析器与 store 适配器合并时，显式适配器覆盖对应来源类型；
3. 读取原始内容并重新计算 SHA-256，必须等于 `source_ref`；
4. JSON 解析；
5. `validateEvidenceRecord` 校验 schema、证据类型与来源系统匹配、源记录号、采集者、观察时间、有效期、计费主体、`applies_to` 全部字段、provenance id 集合；
6. 与 proof 逐字段一致性校验：`evidence_kind == proof.evidence.source_kind`、`observed_at`、`collector`、`billing_subject`、`applies_to` 六项、`provenance_record_ids` 集合；`evidence.valid_until >= proof.valid_until`、`observed_at <= proof.collected_at`、`observed_at <= now < valid_until` 等；
7. 传入 `official` 时再校验 proof/证据适用于当前官方账户、官方工作空间、Team plan 限制与官方快照捕获时间；
8. 全部通过后 resolver 才写入 `evidence_verification`：

```json
{
  "verified_by": "official-account-non-overlap-evidence-verifier/v1",
  "source_ref": "sha256:...",
  "content_sha256": "...",
  "evidence_kind": "...",
  "evidence_valid_until": "...",
  "source_record_id": "...",
  "verified_at": "ISO-8601"
}
```

`isEvidenceVerificationApplicable` 在 fusion 二次校验中要求：标记版本正确、`source_ref` 与 `content_sha256` 一致、`evidence_valid_until >= proof.valid_until`、`verified_at <= now`、`now < proof.valid_until` 且 `now < evidence_valid_until`。proof 归一化会剥离外部额外字段，手工写入的 `evidence_verification` 无法经 proof store 持久化后再进入可信链路。

### 3.3 证据测试覆盖

`test/official-account-v3-w09-proof-lifecycle.test.js` 覆盖：

- 仅手工写 proof JSON、无证据对象 → `evidence_object_missing_or_unsafe` / 无 resolver 时 `evidence_resolver_missing`，proof 不成立；
- 证据文件字节被篡改 → `evidence_content_hash_mismatch`，缓存签名同时变化；
- 来源系统与证据类型不匹配 → `evidence_source_type_mismatch`；
- 计费主体不一致 → `evidence_billing_subject_mismatch`；
- 官方工作空间不匹配 → `evidence_applies_to_official_workspace_scope_key_mismatch`（直接校验也返回 `evidence_not_applicable_official_workspace`）；
- 证据有效期短于 proof 有效期 → `proof_valid_until_exceeds_evidence`；
- 证据观察时间晚于 proof 采集时间 / 证据过期 → `evidence_observed_after_proof_collection`、`evidence_expired`；
- 可信适配器提供正确原始内容可通过验证并生成标记；适配器返回篡改内容或空结果分别 fail-closed；
- 真实 `SessionProvenanceStore + ProvenanceUsageStore + NonOverlapProofStore + EvidenceObjectStore → resolver → fusion-input → fusion` 端到端链路保持有效；测试专用合成 fixture 仍只用于纯 fusion 单元测试，和真实证据验证路径分开。

## 4. OTHER_TOOLS 与融合边界

- `fusion.js` 仍为 V5：`PROVEN_NON_OFFICIAL_COMPONENTS` 保持清空，所有非官方组件（含 `OTHER_TOOLS`）必须持有 resolver 生成且 `evidence_verification` 仍适用的证明，才可进入可信下界；否则进入风险带。
- W09 未放宽 `exact` 守卫、未恢复 V4 无条件 OTHER_TOOLS 规则；`OTHER_TOOLS` 的 Work / Dot / OpenAI API 等来源仍按同一证明条件处理。
- 测试中的边界变化（跨越 proof 有效期）：`lower=upper=1700` → `lower=1000 / upper=1700`，风险带 `700`；生产 V5 样本口径未改变，W08 真实 Mac/Windows 样本仍为保守上限区间，没有因本轮修复增加任何可信下界。

## 5. 生产 provenance 补采隔离演练

源码：`src/lib/official-account/provenance-backfill.js`
测试：`test/official-account-v3-w09-provenance-backfill.test.js`（6 项新增）及 `test/official-account-v3-w08-provenance-backfill.test.js`（既有 1 项）

W09 增强：

1. **并发锁**：apply 提交阶段持有 `provenance-backfill.lock`，并按固定顺序持有三个目标的 `.lock`；锁超时（`provenance_store_lock_timeout`）直接中止，不触碰目标文件，也不删除他人的活动锁。
2. **文件身份保护**：读取和写入均使用拒绝符号链接的普通文件校验流程，并以 `dev / ino / size / mtime_ns / sha256` 做基线身份快照；提交前对所有目标做全量预检（含行级前缀一致性），目标 inode 被替换或其他进程修改立即中止。
3. **追加事务与回滚**：所有目标先预检再追加；任一目标追加失败时按逆序回滚——已有文件精确截断回基线字节并重新校验 SHA-256，新创建文件按 inode 校验后移除；回滚错误单独记录在 `transaction.rollback_errors`。
4. **冲突中止**：不可变 provenance 冲突在提交前中止（`aborted:true, reason:'provenance_conflict'`），live 目标与 protected queue/cursor/state 文件哈希保持不变。
5. **演练结果**：apply 成功提交并清理锁文件；主动锁超时；第二目标注入失败时第一目标截断回基线、未创建文件被移除；替换 inode 同字节文件触发 `target_identity_changed`；冲突在提交前中止且文件哈希一致。
6. **生产纪律**：以上全部在临时隔离目录执行；本轮未执行生产历史回补，未修改生产 queue / provenance / cursor 文件。

## 6. 72 项既有失败基线整改进度

沿用 W07 同环境冻结基线分类，不在 V3 分支改写无关模块：

| 分类 | 数量 | 归属与处理 |
| --- | --- | --- |
| E3-A/E3-A.2/E3-B：macOS `/var` 与 `require.cache` `/private/var` 前缀路径差异 | 64 | 独立基线维护 Agent 在测试适配层修复，不触碰 V3 official-account 代码 |
| E3-D：OpenCode 请求对拍预期漂移（旧 200/现 502）及账目连带 | 2 + 1 | 独立基线维护 Agent 按现行实现核对预期与账目口径 |
| E4-B：`renameSync` mock 未生效 | 2 | 独立基线维护 Agent 修复测试 mock |
| serve fixture server 超时 | 4 | 独立基线维护 Agent 修复 fixture/超时设置 |

当前状态：**已委派独立基线维护 Agent 专项处理**，其在独立基线分支/工作区复现到 73 项失败（64 项 E3 realpath 路径差异 + 2 项 E3-D 请求预期漂移 + 2 项 E4-B mock + 5 项 serve 超时；较 W07/W08 表的 4 项 serve 多 1 项，正在核查），当前正在处理 E3 realpath 根因；**本轮尚无修复完成数（0/73 已关闭）**。W09 未修改 E3/E4/serve 文件，未将失败门禁标为通过。待独立基线分支提交后需统一复跑全量基线并再次对照。

> **修订补记（W09 集成阶段，2026-12-18）**：上述“0/73 已关闭”为 W09 首轮交付时点状态，保留不改。独立基线提交 `8956d9698e844b2f640358a5f0133f45d07aa721` 已审查并 cherry-pick 为 `d1555d38fd369e5211aded431322ea8123b1c11c`，追加 serve 独立加固 `0009b86fdb894e19f680797ccf5a8e66d10ec3c8`；73 项（含补登的 `serve first-run forwards the installer DI into cmdInit`）已全部转绿，完整 `npm test` 5805 tests / 5780 pass / 0 fail / 25 skipped。历史遗漏修订见 `W07-全量测试基线逐项对照表.md`，完整门禁与 serve 审查见 `W09-基线整改集成与serve独立审查报告.md`。

## 7. 双端验收与门禁

| 项目 | 结果 |
| --- | --- |
| Mac `node --test test/official-account*.test.js` | **190/190 pass**（既有 180 + W09 lifecycle 4 + W09 backfill 6） |
| Windows 同分支 SHA `5b00e0d9` 解包运行 official-account 测试 | **190/190 pass** |
| Dashboard `CodexOfficialAccountPanel.test.jsx` | **6/6 pass**（Mac） |
| `npm run validate:fast` | **11/11 通过** |
| `validate:copy` | ok（2532 entries，2007 keys used；仅既有 unused warnings） |
| `validate:locale` | zh/zh-TW 2532/2532；de/ja/ko 覆盖率高于基线 |
| `validate:ui-hardcode` | ok（colors=511，rawText=174） |
| `npm run dashboard:build` | 通过 |
| `npm run validate:dist` | ok（3 referenced, dist dashboard） |
| 全量 `npm test` | 按既有整改纪律本轮不重复跑全量；72 项既有失败仍按第 6 节独立维护，未宣称全绿 |

> 说明：W09 定向回归已包含全部 official-account 既有 180 项与新增 10 项；Windows 验证使用 `git archive` 解包到临时目录并复用仓库 `node_modules`，临时目录/压缩包已移入回收站。

## 8. 实际源码差异与提交

源码提交：`5b00e0d9d7acbad1c56ff81e668e4be2bdc39481`

主要差异：

- 新增 `src/lib/official-account/non-overlap-evidence.js`：证据对象存储、内容校验、适配器、验证标记。
- 修改 `src/lib/official-account/non-overlap-proof.js`：统一可信时间、证据验证接入、resolver 与适用性校验。
- 修改 `src/lib/official-account/fusion-input.js`：可信时间透传、证据 store 自动接线、时间/证据感知缓存签名。
- 修改 `src/lib/official-account/sync-service.js`：统一时钟贯穿 dashboard payload/preview/provider/fusion 与缓存。
- 修改 `src/lib/official-account/provenance-backfill.js`：锁、文件身份、追加事务、冲突中止与回滚。
- 修改 `src/lib/official-account/index.js`：导出 `nonOverlapEvidence`。
- 修改 `test/helpers/non-overlap-proof-fixtures.js`、`test/official-account-v3-w08-proof-chain.test.js`：合成 fixture 与 W08 证据 store 适配。
- 新增 `test/official-account-v3-w09-proof-lifecycle.test.js`、`test/official-account-v3-w09-provenance-backfill.test.js`：W09 生命周期、证据真实性、缓存与回补安全测试。

## 9. CLEAN-GOV 与边界声明

- `main`、`v1.61.0` Tag/Release 未修改。
- 未执行未经授权的生产写入或历史回补；未影响 AStudio。
- 用户未跟踪文件 `dsh-go-guide-settings.md` 未触碰。
- Windows 验证临时目录与压缩包已移入回收站；未永久删除、未清空回收站。
