# V2-W03｜跨平台兼容性研究（Windows / macOS 实机）

## 1. 平台与产品矩阵

| 平台 | 产品 | 版本 | 进程/安装 | 数据根 | IndexedDB store 前缀 | 工作区 |
|---|---|---|---|---|---|---|
| Windows | 豆包工作桌面版 | 2.41.19 | `DoubaoWork` / `D:\DoubaoWork` | `%LOCALAPPDATA%\DoubaoWork\User Data\Default` | `chrome_doubaowork-*` | `.doubaowork\agent_mode\workspace` |
| Windows | 豆包桌面版（经典） | 2.34.6 | `Doubao` / `D:\Doubao` | `%LOCALAPPDATA%\Doubao\User Data\Default` | `chrome_doubao-*` | `.doubao\agent_mode\workspace` |
| macOS | 豆包（Doubao.app） | 2.41.12 | `/Applications/Doubao.app` | `~/Library/Application Support/Doubao/<Profile>` | `chrome_doubao-*` | `<Profile>/.doubao/agent_mode/workspace` |

关键差异：

- **同一版本线（2.41.x）在两平台使用不同 store 前缀**：Windows 独立工作端 `chrome_doubaowork-*`，macOS 单包 `chrome_doubao-*`。任何硬编码单一前缀的实现都会漏掉另一个平台。
- macOS 采用**多 profile**（`Default`、`Profile 2`），当前活跃是 `Profile 2`；Windows 本机为单一 `Default`。实现必须遍历所有 profile，否则历史数据被漏掉。
- macOS 没有独立“豆包工作桌面端”，工作能力集成在 Doubao.app 内；Windows 是两个独立产品并存。

## 2. 用量数据可用性（实机结果）

| 平台/profile/store | 结构化 usage | 说明 |
|---|---|---|
| macOS Default / launcher | **有，3 个调用** | 输入 144,307（28,470–59,236），UTC 2026-11-29T18:50:55Z–19:13:53Z，modelId 38，Agent-GeneralTask，1 会话，rounds 3/10 |
| macOS Default / chat、background、ai-views、extension | 无 | 0 事件 |
| macOS Profile 2 / 全部 store | 无 | chat 26 值/2,236 键（会话列表），launcher 9 值/730 键（skills 列表），均无 mainTaskDataMap、无 usage 键 |
| Windows DoubaoWork / launcher | 有，16 个调用 | 10 月历史，1,991,132 输入 |
| Windows DoubaoWork / text-picker | 有，5 个调用 | 10 月历史，650,901 输入 |
| Windows DoubaoWork / chat、background | 无 | chat 12,808 个解压值 0 命中 |
| Windows 经典豆包 2.34.6 / 全部 store | 无 | 旧 `chatTaskDataMap` 结构，0 事件 |

## 3. 可统计 / 不可统计的维度

| 维度 | Windows | macOS |
|---|---|---|
| 入口面单次调用输入占用 | 可（仅历史） | 可（仅历史） |
| 主聊天 / agent 输入 | 不可 | 不可 |
| 输出 token | 不可 | 不可 |
| 缓存 / 推理 token | 不可 | 不可 |
| 官方额度（credits） | 应用内可见、不可导出 | 应用内可见、不可导出 |
| 跨端合并 | 两平台 store 命名不同、会话 ID 不通，不能直接相加 | 同 |

## 4. 实机验证限制（如实记录）

1. Windows 未做退出重启实验（会终止当前宿主会话），重启后快照一致性未验证。
2. macOS 只做历史 store 解码，**未做“使用前后”增量对照**（该机本次没有通过 app 产生新对话）。
3. macOS 无独立豆包工作端，**不能**用 Windows 结果替代 macOS 的豆包工作验收；macOS 侧的结论只覆盖 Doubao.app 2.41.12。
4. macOS 未验证应用运行中的文件锁/共享读行为（本次读取时应用在运行，只读成功、无报错，但未做并发压力验证）。
5. 经典豆包 2.34.6（Windows）确认结构不兼容，不能作为采集目标。

## 5. W03 结论

- 两平台都**没有**主聊天/agent 的结构化用量；都**有**入口面历史数据，且 macOS 的样本更晚（11-29），说明该字段未彻底下线。
- 采集实现若要成立，必须：多产品（Doubao / DoubaoWork）、多根路径、多 profile、多 store 前缀的发现逻辑；并且默认对“无数据的产品/入口”输出 `unavailable` 而不是 0。
- 平台结论不得互相替代：macOS 仅完成 Doubao.app 验收，豆包工作端在 macOS 无实机，记为阻断项。