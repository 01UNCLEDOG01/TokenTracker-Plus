# TT-QUWORK-V1｜W04–W05 统一成果汇总

- 日期：2026-12-17（Asia/Shanghai）
- W02–W03：PR #27 已获授权正式合并，merge commit `f0a4ba5f5d885ecfad4979aa1945f96798f71aea`；合并前候选 `d28414b3360cbbfd7be27927965fce3abf694ce4` 的远端全部门禁通过（Dashboard Vitest 1566/1566、`validate:fast` 11/11、`validate:about` PASS、CodeQL 0 alerts、Security Admission `codeql-verified`、CI Admission SUCCESS）。
- 主线后续：PR #31、#32、#38 随后依次合并，main 最终为 `405eb488a18c40d54b6d2953a4ba7395a764d2a9`（含 QuWork、E4-B/E3-D 演进，不改变工具数量，实际产品事实仍为 **60 tools**）。
- W04–W05 分支：`feat/tt-quwork-v1-w04-w05`，从 `f0a4ba5` 创建并 rebase 到最终主线 `405eb488a`；独立研究/测试提交，不合并 main、不发布、不修改生产账本/游标、不读取凭据。

## 1. W04 真实积分与额度研究

- 结论：公开规则（注册赠送 1000 积分、邀请双方各得 1000 积分、存在多档积分套餐、全模型统一积分扣、客户端可查可追溯）可核实；但具体套餐价格/档位/币种、当前账户积分余额、套餐续费与重置周期、积分有效期、历史积分明细、官方用量/额度 API 或导出均为 **UNKNOWN / NOT_AVAILABLE**。
- 本地脱敏样本 0 个 credits/balance/quota/cost/price 字段；QuWork 进程未运行、当前桌面无可见窗口，按边界未启动/重启客户端、未读取登录态或凭据。
- 产品口径：真实积分、账户额度与人民币实际成本继续保持 **UNKNOWN**；不得用 Token 或 API 美元估算反推冒充真实扣费。
- 完整报告：`research/tt-quwork-v1/w04-w05/W04-QUOTA-RESEARCH.md`。

## 2. W05 云端与跨设备数据完整性验收

- 隔离上传测试 PASS：QuWork 行完整到达 mock ingest（source/model/hour/tokens/conversation_count）；正常重复 drain 无请求；响应丢失重放幂等 skipped；本地 queue 字节不变。
- 云端契约 PASS（源码级）：QuWork 属于 machine/local 来源，非账户级快照；ingest 不设来源白名单按设备批次 `hour|source|model` 去重；云表主键包含 `device_id`；账户 RPC 对 QuWork 走机器级分支（同 cluster 取最大规范行、跨 cluster 求和，不改变现有语义）。
- 历史兼容 PASS：在独立临时 HOME 预置旧 DSH / WorkBuddy queue、project.queue、cursor（含旧 hourly bucket）后执行 `--source=quwork` 同步，旧 queue/project.queue 前缀逐字节不变、旧 cursor 结构保留、旧 bucket 语义不膨胀、QuWork 使用独立 cursor 命名空间、再次扫描字节不变无重复。
- 合并后回归：22 个相关测试文件 **257/257 PASS**（exit 0）；新增 W05 测试 **3/3 PASS**（exit 0）；合并后本地 `npm run validate:fast` **11/11 PASS**。
- 未验证/保留 **ENV / UNKNOWN**：真实生产云端上传、真实跨设备迁移、生产 Supabase RPC 实测（授权禁止操作生产数据库/账本/游标与读取凭据，且无 staging）。不宣称生产云端实测通过。
- 观察项（未擅自改）：Dashboard 排行榜 `canonicalSource()` 将 QuWork 归入 `other` 厂商分组，仅标签归类，不影响总量/账本；建议后续独立评估。
- 完整报告：`research/tt-quwork-v1/w04-w05/W05-CLOUD-CROSS-DEVICE-ACCEPTANCE.md`。

## 3. 合并后主线 CI 与 About 事件

- 合并后首轮 main CI（`f0a4ba5`，run `49969270465`）：Ubuntu/Windows Node、Windows package/.NET、Windows bundled Node 全部 PASS，CodeQL `49969270368` SUCCESS；唯一失败为 Dashboard `validate:about`。
- 根因：GitHub About 在 2026-12-17T03:36:22Z 被外部并行操作从“60 款 AI 工具”改回“59 款 AI 工具”（与合并前 PR #27 已通过的 About 证据矛盾）；不是代码/产品事实回归。
- 处置：核对实际工具数仍为 60；按授权于 03:51:22Z 通过单字段 PATCH 恢复“60 款 AI 工具”，topics/homepage 保持不变；已在 PR #32/#38/#35 留言协调并行候选同步最新 main、按实际代码核实产品事实、不得以旧 59 回退 About。
- 证据：`D:\qw-about-before.json`、`D:\qw-about-after-2.json`、`D:\qw-about-patch-response-2.txt`、`D:\qw-main-postmerge-dashboard.log`；回退方案继续为使用原 description 原值单字段 PATCH 恢复 59。
- 由于主线随后推进至 `7968bcac4`（PR #31），其上最新 CI 以最终主线 HEAD 为准（见下一条）；不通过空提交或反复重跑掩盖真实失败。
- 最终主线 `405eb488a`（含 PR #27）CI run `49972710828` **SUCCESS**：Ubuntu Node 1/2、Windows Node 1/2、Windows package/.NET、Windows bundled Node 1/2 全部 PASS，Dashboard build/Vitest/validate:fast PASS，CI Admission Summary job `154039498142` SUCCESS；CodeQL run `49972710838` **SUCCESS**。W04–W05 分支 rebase 到该主线后复跑 W05 隔离测试 + product-facts：**7/7 PASS**，exit 0（日志 `D:\qw-w04w05-rebased-focused.log`）。

## 4. 冻结与待裁定

- 冻结候选分支 HEAD 与 SHA256 见同目录 `SHA256SUMS.txt` 及提交记录。
- 等待总控/堂主 W06 正式发布裁定；未经专项授权不合并 W04–W05 分支、不发版、不创建 tag、不操作生产数据。