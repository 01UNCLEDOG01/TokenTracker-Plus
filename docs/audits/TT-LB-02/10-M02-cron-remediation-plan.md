# M02｜旧设备刷新 cron 退役方案

日期：2026-12-13 17:36（Asia/Shanghai）
状态：**只读调查 + 方案；未执行任何 cron 修改。**

## 1. 现状

- 扩展：`pg_cron 1.6.4`。
- 失败任务：

| 字段 | 值 |
|---|---|
| jobid | `3` |
| jobname | `tokentracker-leaderboard-devices` |
| schedule | `33 * * * *` |
| database / username | `postgres` / `postgres` |
| active | `true` |
| command | `SELECT public.leaderboard_device_snapshot_refresh();` |

- 函数 `public.leaderboard_device_snapshot_refresh()` 已不存在（`to_regprocedure(...) IS NULL`）。
- 失败：5 次，最早 `2026-12-13 05:33:00Z`，最近 `09:33:00Z`；错误 `function ... does not exist`。
- 正常任务：jobid `2` `tokentracker-leaderboard-refresh-hourly`，38 次运行，**0 失败**，最近 `09:23Z` 成功。
- 其他引用旧函数的任务：**0**。
- 同名/类似任务：只有 jobid 3；无重复。

## 2. 方案（最小修复）

只退役已确认废弃的 jobid=3，不动 jobid=2，不恢复旧函数，不补写迁移台账。

### 2.1 修复前检查

```sql
-- 必须同时满足才执行
SELECT jobid, jobname, schedule, command, active
FROM cron.job
WHERE jobid = 3;

SELECT to_regprocedure('public.leaderboard_device_snapshot_refresh()') IS NULL
       AS old_function_missing;

SELECT jobid, jobname, active
FROM cron.job
WHERE jobid = 2;  -- 正常刷新任务必须仍 active
```

预期：jobid=3 的 jobname/command 与上表完全一致；`old_function_missing=true`；jobid=2 active=true。

### 2.2 拟执行 SQL（精确身份，不批量删）

```sql
SELECT cron.unschedule(3);
```

若环境要求名称匹配，可改用：

```sql
SELECT cron.unschedule('tokentracker-leaderboard-devices');
```

但执行前必须确认同名任务唯一；当前只有 jobid=3。

### 2.3 修复后检查

```sql
SELECT count(*) AS job3_remaining FROM cron.job WHERE jobid = 3; -- 期望 0
SELECT jobid, jobname, active FROM cron.job WHERE jobid = 2;    -- 期望 active=true
SELECT jobid, jobname, active FROM cron.job
WHERE jobname ILIKE '%leaderboard%' ORDER BY jobid;             -- 只剩 jobid=2
```

### 2.4 回滚

如误停且需恢复，用原 command 重建（仅在确认旧函数恢复后才有意义）：

```sql
SELECT cron.schedule(
  'tokentracker-leaderboard-devices',
  '33 * * * *',
  'SELECT public.leaderboard_device_snapshot_refresh();'
);
```

注意：当前旧函数不存在，回滚只会恢复一个继续失败的任务；因此回滚仅在同时恢复函数的场景使用。

## 3. 风险

- `cron.unschedule(3)` 是精确 jobid，不影响 jobid=2。
- 不得使用 `DELETE FROM cron.job` 或按名称模糊删除。
- 不得在未核验 jobid/command 的情况下执行。
- 本方案需 Business 批准后执行；本轮不执行。

## 4. 结论

M02 修复面最小、可回滚；当前唯一阻塞是等待批准，不需要改业务代码或迁移。
