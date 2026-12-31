# Windows 托盘看门脚本（watchdog）

Windows 侧只有托盘进程（`TokenTracker.exe --startup`）在扫描本地工具用量、写队列并上传。它没有自恢复能力：崩了、被退出、休眠唤醒没起来，采集就是静默中断——不报错、不提示，只能事后翻日志才发现。

这组脚本补的就是这一个缺口：**每 5 分钟看一眼，托盘不在就拉起来。**

## 事实依据（2026-12-31）

- 本地队列里 12-31 只有 `00:00–02:00` 和 `22:00–23:00` 的小时桶，`03:00–21:00` 一个桶都没有。
- 当晚 20:57 手动拉起托盘后，重启并没有回补缺失时段——采集是"运行时向前扫"，没有事后重建动作。
- 主机日志 2026-12-15 至 12-31 记录了 909 次启动、167 个 ≥30 分钟中断，最长一次 22 小时 14 分。

结论：停机不会被自愈，也不会被事后补齐。看门脚本只能防"以后"，救不回已经丢的时段。

## 文件

| 文件 | 作用 |
|---|---|
| `watchdog-tokentracker.ps1` | 单次决策：健康 / 跳过 / 拉起。所有分支都写日志 |
| `install-watchdog.ps1` | 把脚本复制到用户目录，注册"登录时 + 每 5 分钟"计划任务 |
| `uninstall-watchdog.ps1` | 注销任务、删除脚本副本（日志默认保留） |
| `test-watchdog.ps1` | 测试矩阵：沙箱 11 例 + 可选真实杀进程 1 例 |

## 安装

```powershell
powershell -ExecutionPolicy Bypass -File scripts\windows-watchdog\install-watchdog.ps1
```

- 脚本会被复制到 `%LOCALAPPDATA%\TokenTracker\watchdog\`，任务指向这份副本，仓库或 worktree 删掉都不影响。
- 任务名 `TokenTracker Watchdog`，以当前用户身份、`Interactive` + `Limited` 运行，不需要管理员。
- 安装后立即跑一次，输出里有 `lastResult`。

## 卸载 / 临时停用

```powershell
# 彻底卸载
powershell -ExecutionPolicy Bypass -File scripts\windows-watchdog\uninstall-watchdog.ps1

# 只想临时停手（例如升级、手动维护、故意让托盘别起来）
New-Item -ItemType File -Path "$env:LOCALAPPDATA\TokenTracker\watchdog-pause" -Force
# 恢复
Remove-Item "$env:LOCALAPPDATA\TokenTracker\watchdog-pause"
```

## 决策顺序与守卫

1. **单实例锁**：上一轮没跑完时本轮直接退出，不会叠加拉起。
2. **暂停标记**（`%LOCALAPPDATA%\TokenTracker\watchdog-pause`）：存在就完全不动手。
3. **安装器守卫**：`TokenTracker-Setup`、`msiexec`、`iscc` 任一在跑就跳过，避免升级窗口把旧版本拉回来跟安装器打架。
4. **可执行文件必须存在**：不存在直接报错退出——绝不在"拉不起来"的情况下先停掉托盘。
5. **健康**：进程在 + `127.0.0.1:17680` 在听 → 记一行，退出。
6. **僵尸**：进程在但端口不通，且进程已存活超过 3 分钟 → 记 strike；连续 3 次（约 15 分钟）才做一次受控重启。
7. **崩溃循环退避**：10 分钟内已拉起 3 次 → 跳过本轮，避免重启风暴。
8. **拉起**：`Start-Process` 绝对路径 + `--startup`，最多等 25 秒端口，结果写日志（`action=started` / `action=started-port-closed`）。

日志：`%LOCALAPPDATA%\TokenTracker\watchdog\watchdog.log`，超过 1 MB 自动轮转为 `.old`（只留一代）。

## 升级流程（重要）

升级安装包前先落暂停标记，装完删掉：

```powershell
New-Item -ItemType File -Path "$env:LOCALAPPDATA\TokenTracker\watchdog-pause" -Force
# ... 运行 TokenTracker-Setup.exe ...
Remove-Item "$env:LOCALAPPDATA\TokenTracker\watchdog-pause"
```

安装器守卫已经覆盖"安装器正在跑"的时间窗，暂停标记覆盖"安装前停托盘 → 安装器还没起来"的空档。两者叠加才是完整保护。

## 已知边界（不做的事）

- **故意退出托盘也会被拉起**：脚本分辨不出"用户主动退出"和"崩了"，这是设计取舍。要长时间停采集，用暂停标记或卸载。
- **睡眠期间不采集**：合盖/休眠时工具本身没用量，看门脚本也不制造数据；唤醒后下一轮 5 分钟内接管。
- **端口被别的进程占用**：脚本只看"进程在不在"，拉起后若端口被占，托盘可能启动失败退出，此时靠崩溃循环退避限流，日志里会出现 `started-port-closed`。
- **不能回补历史**：停机时段的数据不会因为看门脚本而回来。
- **不做权限提升**：全部在用户态运行，不需要管理员，也不会修改系统设置。

## 测试

```powershell
# 沙箱 12 例（不碰真实托盘；含"带空格路径注册任务"）
powershell -ExecutionPolicy Bypass -File scripts\windows-watchdog\test-watchdog.ps1

# 追加真实杀进程 → 自动拉起 → dashboard 200 验证
powershell -ExecutionPolicy Bypass -File scripts\windows-watchdog\test-watchdog.ps1 -IncludeRealRestart
```

用例：`syntax-parse`、`healthy`、`pause-flag`、`installer-guard`、`lock-busy`、`missing-exe`、`dry-run`、`backoff`、`start-path`、`zombie-restart`、`log-rotate`、`install-quoting`、`real-restart`。

仓库里的 `test/windows-watchdog-scripts.test.js` 是静态契约检查（跨平台可跑），锁住守卫顺序、任务参数、暂停标记路径这些不能被改掉的结构。

