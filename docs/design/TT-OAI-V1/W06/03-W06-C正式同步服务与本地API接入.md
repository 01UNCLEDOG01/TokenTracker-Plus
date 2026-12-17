# W06-C 正式同步机制与本地 API 接入说明

## 同步服务

新增：`src/lib/official-account/sync-service.js`（`OfficialAccountSyncService`）

- **默认关闭、先授权后采集**：正式服务实例化时通过账本 `defaultEnabled: false` 保证未启用状态；默认不启动任何 Codex 进程。
- **定时策略**：默认自动同步间隔 30 分钟；启动后首延迟 15 秒；客户端发现缓存 5 分钟；失败退避为 `interval × 2^min(4, failures)`，上限 4 小时。定时器全部 `unref`，不阻止进程退出。
- **不调用生成任务**：只使用官方 `codex app-server --stdio` 的只读协议流程 `initialize → initialized → account/read → account/usage/read → account/read(confirm)`；不执行模型生成、不读取/复制/上传认证令牌、不修改登录状态、不自动安装或升级客户端。
- **单飞与并发合并**：`syncNow` 合并 manual/auto 并发请求；同一时间只有一个活跃读取；并发调用共享同一结果，不重复启动 App Server。
- **取消与账户切换保护**：`disable`/`unbind`/工作空间切换时递增 adapter generation 并中止在途读取；generation 变化统一返回 `discarded: true` 的 `stale_generation` 结果且不误记为同步失败。
- **脱敏**：对外结果不返回账户原始 ID、邮箱、别名、二进制完整路径或令牌；Dashboard 视图使用工作空间短 ID。
- **旧版本降级**：协议 `method_not_found` 映射为 `unsupported_client`；未安装/探测失败分别映射为 `not_found`/发现错误，保持快照展示并给出状态。
- **用户控制**：支持启用/停用、手动同步、工作空间选择、解绑、重新绑定、二进制首选项（`auto|npm|desktop|path|override`）。
- **Dashboard 视图**：`getDashboardPayload()` 返回 `official-account-dashboard/v1`，包含服务状态/能力/自动同步、当前工作空间指标、官方日桶（保留官方日期标签、`is_explicit_zero`/`is_positive`）、工作空间摘要与隔离声明。

## 本地 API 路由

修改：`src/lib/local-api.js`

- 新增 `/functions/tokentracker-official-account`：
  - `GET`/`HEAD`：仅回环地址且拒绝 `sec-fetch-site: cross-site`；返回 `official-account-dashboard/v1`。
  - `POST`：必须通过现有本地变动授权 `isAuthorizedLocalMutation(req)`（本地认证 token + Origin）。
  - 支持 `action`：`enable`（可选 `sync: true`）、`disable`、`sync`、`unbind`、`rebind`、`select`、`setBinaryPreference`；`workspaceScopeKey` 必须匹配安全白名单（`^[A-Za-z0-9_-]{1,128}$`，拒绝危险属性名）；未知 action 返回 400；未注入服务返回 501。
- 仅新增独立端点，不修改任何现有 `/functions/` 路由的响应与统计口径。

## 服务接入

修改：`src/commands/serve.js`

- 在创建本地 API handler 前构造 `OfficialAccountSyncService({ dataDir: path.join(trackerDir, "official-account") })`；构造失败降级为不启用官方账户服务，不阻断现有 Dashboard 启动。
- 启动时调用 `start()`（默认停用状态下仅调度检查，不探测/不启动 Codex），关闭时调用 `shutdown()` 清理定时器并中止在途读取。
- 数据目录与现有队列/Codex 工具账本目录隔离，位于 `trackerDir/official-account` 下。

## 自动化验证

- `test/official-account-w06-service.test.js`：11/11 通过，覆盖默认不启动、启用/同步、并发单飞、失败退避定时、定时器 unref、禁用取消在途读取、过期快照、旧版本优雅降级、脱敏、二进制偏好、local API 回环与本地认证。
- `test/official-account-w06-isolation.test.js`：2/2 通过，覆盖服务与 API 隔离及引用面检查。
- `AppServerClient` 在飞请求与总超时定时器保持 ref（由 `cleanup()` 在 settle/失败时清除），确保未完成读取不会被提前排空的 event loop 遗弃；仅用于进程清理宽限的 kill 定时器继续 `unref`。