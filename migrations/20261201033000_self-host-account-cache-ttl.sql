-- Self-host: keep the cross-device account aggregate cache warm (step 31).
--
-- Owner report 2026-12-01: the Windows client showed "云端汇总暂时不可达"
-- (cloud summary temporarily unreachable) on every single account read, while
-- the Mac client never did.
--
-- Root cause (measured against the live instance):
--
--   1. Two independent mechanisms made every account read a COLD aggregation:
--      a) The cache TTL was 30 seconds while the dashboard polls every 2
--         minutes, so the entry was always expired by the next poll.
--      b) Every ingest row deleted EVERY aggregate-cache row of the uploading
--         user (baseline.sql: self_host_hourly_insert_cache /
--         _update_cache, plus the session-state triggers added in step 02).
--         The Windows client uploads every 5 minutes, so the cache was
--         destroyed minutes after every fill.
--   2. A cold aggregation over this account costs 1.6-3.4s alone and
--      5.3-6.1s under the dashboard's 5-way fan-out (measured). The local
--      proxy allowed 8s, so the fan-out lost the race, the read aborted, and
--      the panel fell back to this machine's own data.
--
-- Fix: make the TTL the freshness contract (5 minutes) and let writes stop
-- destroying the cache. Corrective DELETEs still invalidate immediately, and
-- the usage-reset / archive / cleanup paths already purge the cache
-- explicitly by user, so no stale aggregate can survive a reset.
--
-- The statement_timeout of the aggregate path goes 8s -> 15s: the local proxy
-- gives up first (12s) and serves the last good payload, while the database
-- still gets the chance to finish and cache a result that the next read
-- reuses.

-- ---------------------------------------------------------------------------
-- 1. Stop the write paths from destroying the aggregate cache.
--    Insert/update are the high-frequency upload path; delete is corrective
--    and rare, so it keeps invalidating.
-- ---------------------------------------------------------------------------
DROP TRIGGER IF EXISTS self_host_hourly_insert_cache ON public.tokentracker_hourly;
DROP TRIGGER IF EXISTS self_host_hourly_update_cache ON public.tokentracker_hourly;
DROP TRIGGER IF EXISTS self_host_sessions_insert_cache ON public.tokentracker_account_session_states;
DROP TRIGGER IF EXISTS self_host_sessions_update_cache ON public.tokentracker_account_session_states;

-- ---------------------------------------------------------------------------
-- 2. The shared aggregate cache: 30s TTL -> 5min, 8s -> 15s statement timeout.
--    The cache key prefix moves to 'v2-ttl5m' so entries written under the old
--    TTL semantics are never reused.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.account_usage_grouped_cached(
  p_user_id uuid,
  p_device_id uuid,
  p_from timestamptz,
  p_to timestamptz,
  p_trunc text,
  p_tz text,
  p_offset_min integer
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE
SET search_path = public, pg_temp
SET statement_timeout TO '15s'
AS $func$
DECLARE
  v_cache_key text;
  v_result jsonb;
BEGIN
  v_cache_key := concat_ws(
    chr(31),
    'v2-ttl5m',
    p_user_id::text,
    COALESCE(p_device_id::text, ''),
    to_char(p_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
    to_char(p_to AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
    p_trunc,
    COALESCE(p_tz, ''),
    COALESCE(p_offset_min::text, '')
  );

  SELECT c.result
    INTO v_result
  FROM public.tokentracker_account_usage_cache c
  WHERE c.cache_key = v_cache_key
    AND c.fetched_at >= clock_timestamp() - interval '5 minutes';
  IF FOUND THEN
    RETURN v_result;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_cache_key, 0));

  SELECT c.result
    INTO v_result
  FROM public.tokentracker_account_usage_cache c
  WHERE c.cache_key = v_cache_key
    AND c.fetched_at >= clock_timestamp() - interval '5 minutes';
  IF FOUND THEN
    RETURN v_result;
  END IF;

  v_result := public.account_usage_grouped_v2(
    p_user_id,
    p_device_id,
    p_from,
    p_to,
    p_trunc,
    p_tz,
    p_offset_min
  );

  INSERT INTO public.tokentracker_account_usage_cache AS c (
    cache_key,
    fetched_at,
    result
  ) VALUES (
    v_cache_key,
    clock_timestamp(),
    v_result
  )
  ON CONFLICT (cache_key) DO UPDATE SET
    fetched_at = EXCLUDED.fetched_at,
    result = EXCLUDED.result;

  -- Entries are valid for 5 minutes now, so the probabilistic sweeper may only
  -- reclaim what expired long ago; keep one hour of slack and sweep more often
  -- so the table cannot grow without bound.
  IF random() < 0.1 THEN
    WITH stale AS (
      SELECT stale.cache_key
      FROM public.tokentracker_account_usage_cache AS stale
      WHERE stale.fetched_at < clock_timestamp() - interval '1 hour'
      ORDER BY stale.fetched_at, stale.cache_key
      FOR UPDATE SKIP LOCKED
      LIMIT 256
    )
    DELETE FROM public.tokentracker_account_usage_cache AS c
    USING stale
    WHERE c.cache_key = stale.cache_key;
  END IF;

  RETURN v_result;
END;
$func$;

REVOKE ALL ON FUNCTION public.account_usage_grouped_cached(
  uuid, uuid, timestamptz, timestamptz, text, text, integer
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_usage_grouped_cached(
  uuid, uuid, timestamptz, timestamptz, text, text, integer
) TO project_admin;

-- ---------------------------------------------------------------------------
-- 3. Give the rest of the aggregate path the same 15s budget. ALTER FUNCTION
--    only rewrites the stored setting, never the body, so no aggregation
--    semantics can be reverted by this step.
-- ---------------------------------------------------------------------------
DO $alter_timeouts$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS signature
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        'account_usage_grouped_cached',
        'account_usage_grouped_v2',
        'account_usage_grouped',
        'account_summary_compact',
        'account_daily_compact',
        'account_model_breakdown_compact',
        'account_heatmap_compact',
        'account_summary_wire',
        'account_daily_wire',
        'account_model_breakdown_wire',
        'account_heatmap_wire'
      )
      AND EXISTS (
        SELECT 1 FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) AS cfg
        WHERE cfg LIKE 'statement_timeout=%'
      )
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET statement_timeout TO %L', r.signature, '15s');
  END LOOP;
END;
$alter_timeouts$;
