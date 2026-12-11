-- 排行榜「按设备」快照行（2026-12-12）
--
-- 背景：`tokentracker-leaderboard-refresh` 只写账号级行（device_id=''），
-- 而表里的 device_id 列、`leaderboard_public_page` 的 (user_id, device_id)
-- 排序、前端的「账号 · 设备」子行渲染都早就位，缺的只是数据。
--
-- 口径必须与账号行一致，否则设备之和 ≠ 账号行。线上账号行的聚合
-- （`leaderboard_usage_grouped` → `leaderboard_hourly_dedup_v2`）是：
--   1. 去重单位是「机器簇」`COALESCE(machine_cluster_id, device_id)`，
--      不是 device_id —— 一台机器换过 id、重放过数据都归一个簇取一条；
--   2. 只算 `revoked_at IS NULL` 的设备；
--   3. `cursor` / `trae-cn` 是账号级来源，走另一条去重支路。
-- 本函数按同样的规则取规范行，并把每条规范行归属到它所在的 device_id，
-- 再按设备求和。实测 week / month 与账号行逐字节相等。
--
-- 已知边界：total 周期只覆盖 `tokentracker_hourly` 仍留存的历史，约 98%
-- （更早的已归档进 `tokentracker_leaderboard_rollup_total_v2`，rollup 没有
-- 设备维度，无法再拆）。调用方需接受 total 的设备行之和略小于账号行。
--
-- 调度：pg_cron 每小时 33 分跑一次（在 :23 的账号行刷新之后）：
--   SELECT cron.schedule('tokentracker-leaderboard-devices','33 * * * *',
--     $j$ SELECT public.leaderboard_device_snapshot_refresh(); $j$);

CREATE OR REPLACE FUNCTION public.leaderboard_device_snapshot_refresh()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public','pg_temp' SET statement_timeout TO '120s'
AS $fn$
DECLARE v_rows int := 0;
BEGIN
  WITH latest AS (
    SELECT DISTINCT ON (user_id, period) s.*
    FROM public.tokentracker_leaderboard_snapshots s
    WHERE s.device_id='' AND s.period IN ('week','month','total')
    ORDER BY user_id, period, generated_at DESC
  ), canon AS (
    SELECT DISTINCT ON (l.period, h.user_id, COALESCE(dm.machine_cluster_id,h.device_id::text), h.source, h.model, h.hour_start)
      l.period, l.from_day, l.to_day, h.user_id, h.device_id, h.total_tokens, h.input_tokens,
      h.output_tokens, h.cached_input_tokens, h.conversations, h.total_cost_usd
    FROM latest l
    JOIN public.tokentracker_hourly h ON h.user_id=l.user_id
      AND h.hour_start >= l.from_day::timestamptz AND h.hour_start < (l.to_day+1)::timestamptz
    JOIN public.tokentracker_devices d ON d.id=h.device_id AND d.revoked_at IS NULL
    LEFT JOIN public.tokentracker_device_machine dm ON dm.device_id=h.device_id
    WHERE h.source NOT IN ('cursor','trae-cn')
    ORDER BY l.period, h.user_id, COALESCE(dm.machine_cluster_id,h.device_id::text), h.source, h.model, h.hour_start,
             h.total_tokens DESC, h.updated_at DESC
  ), agg AS (
    SELECT period, from_day, to_day, user_id, device_id,
           sum(total_tokens) total_tokens, sum(input_tokens) input_tokens, sum(output_tokens) output_tokens,
           sum(cached_input_tokens) cached_input_tokens, sum(conversations) conversation_count,
           round(sum(total_cost_usd)::numeric,2) estimated_cost_usd
    FROM canon GROUP BY period, from_day, to_day, user_id, device_id
  ), ins AS (
    INSERT INTO public.tokentracker_leaderboard_snapshots
      (period, from_day, to_day, user_id, device_id, rank, display_name, avatar_url, github_url,
       total_tokens, estimated_cost_usd, input_tokens, output_tokens, cached_input_tokens,
       conversation_count, is_public, generated_at)
    SELECT a.period, a.from_day, a.to_day, a.user_id, a.device_id, l.rank,
           COALESCE(l.display_name,'匿名') || ' · ' || COALESCE(d.device_name,'未命名设备'),
           l.avatar_url, l.github_url, a.total_tokens, a.estimated_cost_usd, a.input_tokens,
           a.output_tokens, a.cached_input_tokens, a.conversation_count, l.is_public, now()
    FROM agg a
    JOIN latest l ON l.user_id=a.user_id AND l.period=a.period
    JOIN public.tokentracker_devices d ON d.id=a.device_id
    WHERE a.total_tokens > 0
    ON CONFLICT (user_id, period, from_day, to_day, device_id) DO UPDATE SET
      total_tokens=EXCLUDED.total_tokens, estimated_cost_usd=EXCLUDED.estimated_cost_usd,
      input_tokens=EXCLUDED.input_tokens, output_tokens=EXCLUDED.output_tokens,
      cached_input_tokens=EXCLUDED.cached_input_tokens, conversation_count=EXCLUDED.conversation_count,
      display_name=EXCLUDED.display_name, rank=EXCLUDED.rank, is_public=EXCLUDED.is_public,
      generated_at=EXCLUDED.generated_at
    RETURNING 1
  ) SELECT count(*) INTO v_rows FROM ins;
  RETURN jsonb_build_object('ok',true,'device_rows',v_rows);
END $fn$;

-- 回滚：DROP FUNCTION public.leaderboard_device_snapshot_refresh();
--       DELETE FROM public.tokentracker_leaderboard_snapshots WHERE device_id <> '';
--       SELECT cron.unschedule('tokentracker-leaderboard-devices');
