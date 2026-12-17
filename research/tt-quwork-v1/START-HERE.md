# TT-QUWORK-V1｜QuWork Windows 真实客户端数据源研究（START-HERE）

- 任务：W00-L / W01-L（只读研究 + 隔离脱敏对账；不进入 W02，不合并 main）
- 机器：Windows 本地客户端（当前执行环境 `client:1044603:2697553939825795`）
- 研究时间：2026-12-17 约 01:05–01:22（Asia/Shanghai，UTC+8）；QuWork 主会话数据时间 00:46:24–01:03:57
- 仓库基线与安装版本：见 `01-CLIENT-IDENTITY.md`；最终冻结哈希见 `SHA256SUMS.txt` / `FREEZE.json`

## 一句话结论

QuWork 1.8.5 内嵌 DeepSeek Harness 运行时（`@deepseek-ai/dsh@0.2.3-alpha.4`），把用量以 DSH v4 会话日志写在独立目录 `<USERPROFILE>\.qurwork-desktop-dsh\.dsh\sessions\`；现有 TT-Plus 采集器只扫描 `~/.dsh` 和 `~/.workbuddy*`，**没有发现或采集这份数据**。用现有 DSH 解析内核在隔离目录重放脱敏真实样本，119 条 `assistant/message` 用量事件、4 个 Token 分项全部**精确复现**（143,267 uncached input / 54,038 output / 17,408,768 cache read / 17,606,073 total）；WorkBuddy 家族解析器识别 0 条。**漏记结论：完全漏记（100%），未误归入 DSH 或 WorkBuddy 家族，也不存在“已采集但未展示”。** 真实增量观察受限于没有自然新事件，主动测试待授权；积分/账户额度没有可用的合法自动采集渠道。

## 核心事实（先看这张表）

| 项目 | 结论 | 证据文件 |
| --- | --- | --- |
| QuWork 版本/签名 | 1.8.5；`Guangzhou Weifu Information Technology Co., Ltd.` 代码签名有效 | `01-CLIENT-IDENTITY.md` |
| QuWork 用量主数据源 | `~/.qurwork-desktop-dsh/.dsh/sessions/<project>/<session>/session.v4.jsonl.zstd` | `02/03` |
| 主会话真实用量 | 119 次模型调用，输入 143,267；输出 54,038；缓存读取 17,408,768；总计 17,606,073 | `05` |
| 与 DSH 格式关系 | 同一 `assistant/message.data.usage` 契约（字段/压缩/文件名均兼容） | `03/04/05` |
| TT-Plus 生产采集结果 | 0 条 QuWork 记录；queue/cursor/tracker 无 QuWork 轨迹（完全漏记） | `04/05` |
| WorkBuddy 解析器 | 0 条（路径不发现，即使放进 WorkBuddy home 也因记录结构不符为 0） | `05` |
| DSH 解析内核复用 | 可行；隔离环境与真实 DSH 原生日志解析结果 119/119 一致 | `05/07` |
| 额度自动采集 | 不具可行性：无官方公开 API/导出，本地日志无积分字段，账户接口需认证且禁止绕过 | `06` |
| 增量观察 | 观察窗内无自然新增事件；需授权主动测试（W02 前置） | `05/08` |

## 交付文件索引

| 文件 | 内容 |
| --- | --- |
| `START-HERE.md` | 总览、结论与阅读顺序 |
| `01-CLIENT-IDENTITY.md` | 研发基线、安装元数据、签名、目录、运行实例 |
| `02-DATA-SOURCE-INVENTORY.md` | 全量候选目录核验、数据文件清单、只读数据库结构 |
| `03-USAGE-SCHEMA-CONTRACT.md` | Session JSONL / 投影缓存契约与 15 字段语义矩阵 |
| `04-COLLECTOR-OVERLAP-AUDIT.md` | 现有采集器源码审计、覆盖范围、重叠/去重分析 |
| `05-REAL-USAGE-RECONCILIATION.md` | 脱敏样本隔离对账与六类结论判定 |
| `06-QUOTA-FEASIBILITY.md` | 官网公开额度信息与自动采集可行性 |
| `07-IMPLEMENTATION-RECOMMENDATION.md` | W02 实施建议、交叉去重方案、测试清单（未执行） |
| `08-ENV-AND-BLOCKERS.md` | 环境、约束遵守、失败项、未解决问题 |
| `09-HANDOFF.md` | 交接清单、冻结标识、待总控裁定事项 |
| `samples/quwork-main-session/` | 脱敏真实会话样本、用量事件表、聚合、manifest |
| `isolated-reconcile/reconciliation.json` | 隔离对账完整机器可读结果（队列仅写在本目录） |
| `tools/` | 只读探针、ASAR 检查、脱敏样本生成、隔离对账脚本 |
| `evidence/` | 快照与辅助证据（JSON） |

## 已遵守的红线

- 未修改仓库工作树（`D:\TokenTrackerPlus\repo\AGENTS.md` 的既有修改为任务开始前状态，未触碰）、未改运行配置、同步游标、生产账本；未运行任何会触发账本迁移/历史修复/云同步的命令。
- 未中断 QuWork、WorkBuddy AI 或其他 Agent；未发起任何付费模型请求；未重启/启动/切换 QuWork。
- 未读取、复制、上传或落盘登录凭据、API Key、Cookie、账户令牌；未查询 `auth_session` 表内容，未读 `.credentials.yaml`。
- 未做无边界全盘扫描；仅检查任务相关应用与数据目录，以及现有 TT-Plus 追踪目录。
- 交付物中不含原始会话正文、项目内容、账户身份、真实 session/response ID（样本使用别名与占位符）。
- 未启动 W02 正式研发、未提交 git、未合并 main。

## 下一步

交 ChatGPT 总控独立复审（建议先看 `05`、`07`、`08`、`09`）。下一阶段若批准 W02，需先拍板：a) `quwork` 作为独立 source 还是并入 `dsh`；b) 是否授权一次主动增量测试；c) 模型展示口径（`deepseek-flash` vs `deepseek-v4-1-flash-261214`）。