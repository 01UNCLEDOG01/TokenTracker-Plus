# W3-D｜历史 rollup 深入调查

日期：2026-12-13 17:36（Asia/Shanghai）
只读；未执行任何重建、未 TRUNCATE、未改生产。

## 1. 水位与覆盖

| 项 | 值 |
|---|---|
| `rollup_meta_v2.through` | `2026-05-11 00:00:00Z` |
| `rollup_meta_v2.repair_from` | `2025-06-23` |
| `rollup_meta_v2.rebuilt_at` | `2026-12-13 09:23:02Z` |
| `rollup_daily_v2` | 11 行 / 10 天；`2025-06-23` ~ `2025-07-23`；`[REDACTED_TOKENS]`；仅 `cursor` |
| `rollup_total_v2` | 2 行；`[REDACTED_TOKENS]`；仅 `cursor` |
| `tokentracker_hourly` | 12,957 行；`2025-06-23 13:30Z` ~ `2026-12-13 09:30Z`；`O(10^11)` `[REDACTED_TOKENS]` |

## 2. total 的实际组成

`leaderboard_usage_grouped_total_shard` 定义（生产只读）：

```text
v_cut = date_trunc('day', LEAST(through, p_to))
total = rollup_total_v2
      + leaderboard_hourly_dedup_v2(v_cut, p_to)
```

- `through=2026-05-11` 之前由 `rollup_total_v2` 表示（当前只有 `cursor` 的 10 天用量，精确值见本地私有档案）。
- `v_cut` 之后由小时表实时聚合。
- 因此“total 全部历史已按 step 38 重算”**不成立**：rollup 层只有 cursor，TRAE CN 历史全部在 2026-05-11 之后的小时表里，step 38 只影响实时尾部。
- 当前 `rollup_total + 尾部 ≈ 全量小时表`，两者仅存在快照时点微差（精确数值已迁本地私有档案）。

## 3. 两层 rollup 是否一致

- `rollup_total_v2` = `rollup_daily_v2`（cursor），**完全一致**。
- 但 daily 只到 `2025-07-23`，`through` 到 `2026-05-11`；两者覆盖范围不一致，说明 daily 不是 total 的完整来源，total 另有 2 行汇总（也可能是 2025-06/07 两行）。
- 没有证据表明 daily 被 step 38 重建；`rebuilt_at` 更新只证明任务运行，不证明内容变化。

### W4-D 补充对拍（2026-12-13 17:48，只读）

对同一 UTC 截点 `2025-06-23` ~ `2026-05-11`：

| 来源 | 小时表 Token | rollup daily Token | 小时表天数 | rollup 天数 |
|---|---:|---:|---:|---:|
| cursor | `[REDACTED_TOKENS]`（相等） | `[REDACTED_TOKENS]`（相等） | 10 | 10 |

- 截点前小时表实际只有 cursor 的 10 天有数据；daily 与 total 精确相等（精确值已迁本地受控私有档案）。
- 因此 **daily 只有 10 天不是覆盖缺失**，而是“没有用量的日期没有 rollup 行”。
- 仍未确认的是：若未来小时表被裁剪，rollup 缺缓存字段是否足以重算；当前小时表保留全量。

## 4. 字段完整性

`rollup_daily_v2` / `rollup_total_v2` 均**没有**：

- `cache_observed_input_tokens`
- `credits`
- `cost_cny`

因此：

- 历史 rollup 无法直接做缓存折算；若要按 2026-11-15 语义重算，必须回到 `tokentracker_hourly`。
- 当前小时表仍保留 2025-06-23 起全量，**目前可恢复**。
- 若未来清理小时表，rollup 没有足够字段，历史折算将不可恢复。

## 5. step 38 生效后的实际重建范围

- `rebuilt_at` = 09:23Z，但 rollup 内容只有 cursor，TRAE CN 从未进入 rollup。
- 结论：**step 38 没有重建任何 TRAE CN 历史日期**；它只改变 `v_cut` 之后的实时 dedup。
- week/month 不经过 rollup，直接走小时表；total 的旧段仍是 cursor 旧值。
- 旧语义日期：`2025-06-23` ~ `2025-07-23` 的 cursor rollup（cursor 不受 step 38 影响）。
- 无 TRAE CN 旧 rollup 日期。

## 6. 分批重建方案（本轮不执行）

1. **前置**：确认小时表保留完整（当前 2025-06-23 起）；备份 rollup 两表与 meta。
2. **隔离验证**：在 PGlite/测试库安装全部迁移，导入相同日范围，运行 `leaderboard_rollup_daily_replace_v2`，逐日对比 `daily` 与小时表聚合。
3. **有界批次**：按 UTC 日，每次 1 天；只 replace 指定日；不 TRUNCATE 全表。
4. **幂等**：同一天重复执行结果一致；失败可从该日重跑。
5. **逐日校验**：Token、input/output/cached/cache_creation/reasoning 逐列相等；来源/模型/价格档位集合相等。
6. **新旧不叠加**：replace 语义必须删除该日旧行后插入新行；总行数不增长。
7. **回滚**：保留重建前该日快照；失败按日恢复。
8. **缓存失效**：重建后失效账号聚合缓存与榜单快照代次；不手工改快照。
9. **禁止**：TRUNCATE 生产 rollup；删除无法从小时表恢复的历史；把未知历史覆盖为 0。

## 7. UNKNOWN

- daily 只到 2025-07-23、through 到 2026-05-11 的原因（任务中断/设计如此）：**UNKNOWN**。
- 2025-07-24 ~ 2026-05-11 是否存在未入 daily 的历史：**UNKNOWN**（total 只有 2 行，无法证明覆盖）。
- 若小时表被裁剪，哪些日期不可恢复：**UNKNOWN**（当前未裁剪）。
