-- Leaderboard refresh lock, anomaly flags, rollups, and compact RPCs for tokentracker-leaderboard-refresh
CREATE TABLE IF NOT EXISTS public.tokentracker_leaderboard_refresh_state (
  period text PRIMARY KEY,
  last_attempt_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.tokentracker_leaderboard_refresh_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tokentracker_leaderboard_refresh_state FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.tokentracker_leaderboard_refresh_state TO service_role;

CREATE OR REPLACE FUNCTION public.leaderboard_refresh_try_claim(
  p_period text,
  p_min_interval_s integer
) RETURNS boolean
LANGUAGE plpgsql
SET search_path TO public, pg_temp
AS $func$
DECLARE v_claimed boolean := false;
BEGIN
  INSERT INTO public.tokentracker_leaderboard_refresh_state (period, last_attempt_at)
  VALUES (p_period, clock_timestamp())
  ON CONFLICT (period) DO UPDATE
    SET last_attempt_at = clock_timestamp()
    WHERE p_min_interval_s <= 0
       OR tokentracker_leaderboard_refresh_state.last_attempt_at <= clock_timestamp() - make_interval(secs => p_min_interval_s)
  RETURNING true INTO v_claimed;
  RETURN COALESCE(v_claimed, false);
END;
$func$;
REVOKE ALL ON FUNCTION public.leaderboard_refresh_try_claim(text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_refresh_try_claim(text, integer) TO service_role;

CREATE TABLE IF NOT EXISTS public.tokentracker_leaderboard_anomaly_flags (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL,
  day date,
  status text NOT NULL DEFAULT 'review',
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.tokentracker_leaderboard_anomaly_flags ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tokentracker_leaderboard_anomaly_flags FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.tokentracker_leaderboard_anomaly_flags TO service_role;

-- Leaderboard badges read the account ledger written by tokentracker-badge-sync,
-- not the older tokentracker_user_badges table. Same compact shape as
-- user_badges_compact so the edge function mapper stays unchanged.
CREATE OR REPLACE FUNCTION public.leaderboard_account_badges_compact(p_user_ids uuid[])
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO '5s'
AS $func$
  SELECT COALESCE(jsonb_object_agg(user_id::text, payload), '{}'::jsonb)
  FROM (
    SELECT b.user_id, jsonb_build_object(
      'badges', jsonb_agg(jsonb_build_object('id', b.badge_id, 'tier', b.tier) ORDER BY b.tier DESC, b.badge_id) FILTER (WHERE b.rn <= 3),
      'badge_count', count(*)::integer
    ) AS payload
    FROM (
      SELECT b.*, row_number() OVER (PARTITION BY b.user_id ORDER BY b.tier DESC, b.badge_id) AS rn
      FROM public.tokentracker_account_badges b
      WHERE b.user_id = ANY(p_user_ids) AND COALESCE(b.tier, 0) > 0
    ) b
    GROUP BY b.user_id
  ) t;
$func$;
REVOKE ALL ON FUNCTION public.leaderboard_account_badges_compact(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_account_badges_compact(uuid[]) TO service_role;

CREATE TABLE IF NOT EXISTS public.tokentracker_leaderboard_rollup_daily_v2 (
  user_id uuid NOT NULL,
  source text NOT NULL,
  model text NOT NULL,
  pricing_tier text NOT NULL DEFAULT 'peak',
  day date NOT NULL,
  total_tokens bigint NOT NULL DEFAULT 0,
  input_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  cached_input_tokens bigint NOT NULL DEFAULT 0,
  cache_creation_input_tokens bigint NOT NULL DEFAULT 0,
  reasoning_output_tokens bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, source, model, pricing_tier, day)
);
CREATE TABLE IF NOT EXISTS public.tokentracker_leaderboard_rollup_meta_v2 (
  id int PRIMARY KEY CHECK (id = 1),
  through timestamptz NOT NULL,
  repair_from date NOT NULL,
  rebuilt_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.tokentracker_leaderboard_rollup_daily_v2 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tokentracker_leaderboard_rollup_meta_v2 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tokentracker_leaderboard_rollup_daily_v2 FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.tokentracker_leaderboard_rollup_meta_v2 FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.tokentracker_leaderboard_rollup_daily_v2 TO service_role;
GRANT ALL ON public.tokentracker_leaderboard_rollup_meta_v2 TO service_role;

CREATE OR REPLACE FUNCTION public.leaderboard_pricing_tier(p_model text, p_hour_start timestamptz)
RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path TO public, pg_temp
AS $func$
  SELECT CASE
    WHEN lower(p_model) LIKE '%deepseek-v4-flash%'
      OR lower(p_model) LIKE '%deepseek-v4.1-flash%'
      OR lower(p_model) LIKE '%deepseek-flash%'
      OR lower(p_model) LIKE '%deepseek-v4-pro%' THEN
      CASE
        WHEN p_hour_start >= timestamptz '2026-08-22T16:00:00Z'
          AND extract(dow FROM ((p_hour_start AT TIME ZONE 'UTC') + interval '8 hours')) IN (0, 6) THEN 'off_peak'
        WHEN (extract(hour FROM p_hour_start AT TIME ZONE 'UTC') >= 1
              AND extract(hour FROM p_hour_start AT TIME ZONE 'UTC') < 4)
          OR (extract(hour FROM p_hour_start AT TIME ZONE 'UTC') >= 6
              AND extract(hour FROM p_hour_start AT TIME ZONE 'UTC') < 10) THEN 'peak'
        ELSE 'off_peak'
      END
    ELSE 'peak'
  END
$func$;
REVOKE ALL ON FUNCTION public.leaderboard_pricing_tier(text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_pricing_tier(text, timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.leaderboard_hourly_dedup_v2(
  p_from timestamptz,
  p_to timestamptz
) RETURNS TABLE (
  user_id uuid,
  source text,
  model text,
  hour_start timestamptz,
  total_tokens bigint,
  input_tokens bigint,
  output_tokens bigint,
  cached_input_tokens bigint,
  cache_creation_input_tokens bigint,
  reasoning_output_tokens bigint
)
LANGUAGE sql STABLE
AS $func$
  WITH cfg AS (
    SELECT ARRAY['cursor', 'trae-cn']::text[] AS account_sources
  )
  -- Deduplicate device-id drift/replays inside one physical machine cluster,
  -- then add genuinely distinct machines for the same user/hour/model.
  SELECT mac.user_id, mac.source, mac.model, mac.hour_start,
    SUM(mac.total_tokens)::bigint                AS total_tokens,
    SUM(mac.input_tokens)::bigint                AS input_tokens,
    SUM(mac.output_tokens)::bigint               AS output_tokens,
    SUM(mac.cached_input_tokens)::bigint         AS cached_input_tokens,
    SUM(mac.cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
    SUM(mac.reasoning_output_tokens)::bigint     AS reasoning_output_tokens
  FROM (
    SELECT DISTINCT ON (
      h.user_id,
      COALESCE(dm.machine_cluster_id, h.device_id::text),
      h.source,
      h.model,
      h.hour_start
    )
      h.user_id,
      COALESCE(dm.machine_cluster_id, h.device_id::text) AS machine_cluster_id,
      h.source, h.model, h.hour_start,
      h.total_tokens::bigint                AS total_tokens,
      h.input_tokens::bigint                AS input_tokens,
      h.output_tokens::bigint               AS output_tokens,
      h.cached_input_tokens::bigint         AS cached_input_tokens,
      h.cache_creation_input_tokens::bigint AS cache_creation_input_tokens,
      h.reasoning_output_tokens::bigint     AS reasoning_output_tokens
    FROM tokentracker_hourly h
    CROSS JOIN cfg
    JOIN tokentracker_devices d
      ON d.id = h.device_id AND d.revoked_at IS NULL
    LEFT JOIN tokentracker_device_machine dm
      ON dm.device_id = h.device_id
    WHERE h.hour_start >= p_from AND h.hour_start < p_to
      AND NOT (h.source = ANY(cfg.account_sources))
    ORDER BY
      h.user_id,
      COALESCE(dm.machine_cluster_id, h.device_id::text),
      h.source,
      h.model,
      h.hour_start,
      h.total_tokens DESC,
      h.updated_at DESC
  ) mac
  GROUP BY mac.user_id, mac.source, mac.model, mac.hour_start

  UNION ALL

  -- 'cursor' (account-level but with NO stable session identity): rows are
  -- identical across devices, so the legacy whole-row MAX pick per
  -- (user, hour, source, model) dedups them.
  SELECT acct.user_id, acct.source, acct.model, acct.hour_start,
    acct.total_tokens, acct.input_tokens, acct.output_tokens,
    acct.cached_input_tokens, acct.cache_creation_input_tokens,
    acct.reasoning_output_tokens
  FROM (
    SELECT DISTINCT ON (h.user_id, h.source, h.model, h.hour_start)
      h.user_id, h.source, h.model, h.hour_start,
      h.total_tokens::bigint                AS total_tokens,
      h.input_tokens::bigint                AS input_tokens,
      h.output_tokens::bigint               AS output_tokens,
      h.cached_input_tokens::bigint         AS cached_input_tokens,
      h.cache_creation_input_tokens::bigint AS cache_creation_input_tokens,
      h.reasoning_output_tokens::bigint     AS reasoning_output_tokens
    FROM tokentracker_hourly h
    WHERE h.hour_start >= p_from AND h.hour_start < p_to
      AND h.source = 'cursor'
    ORDER BY h.user_id, h.source, h.model, h.hour_start, h.total_tokens DESC, h.updated_at DESC
  ) acct

  UNION ALL

  -- trae-cn: canonical account truth aggregated from session states. Every
  -- device's observations of the same session collapsed to ONE row by the
  -- LWW upsert; corrections (downward / model / bucket) are already
  -- reflected because each session exists exactly once.
  SELECT s.user_id, s.source, s.model, s.bucket_start AS hour_start,
    SUM(s.total_tokens)::bigint                AS total_tokens,
    SUM(s.input_tokens)::bigint                AS input_tokens,
    SUM(s.output_tokens)::bigint               AS output_tokens,
    SUM(s.cached_input_tokens)::bigint         AS cached_input_tokens,
    SUM(s.cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
    SUM(s.reasoning_output_tokens)::bigint     AS reasoning_output_tokens
  FROM tokentracker_account_session_states s
  WHERE s.bucket_start >= p_from AND s.bucket_start < p_to
    AND s.source = 'trae-cn'
  GROUP BY s.user_id, s.source, s.model, s.bucket_start
$func$;
REVOKE ALL ON FUNCTION public.leaderboard_hourly_dedup_v2(timestamptz, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_hourly_dedup_v2(timestamptz, timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.leaderboard_rollup_daily_replace_v2(
  p_from timestamptz,
  p_to timestamptz
)
RETURNS void
LANGUAGE plpgsql
SET search_path TO public, pg_temp
SET work_mem TO '16MB'
SET hash_mem_multiplier TO '2'
SET statement_timeout TO '25s'
AS $func$
DECLARE v_day timestamptz;
BEGIN
  v_day := date_trunc('day', p_from AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  WHILE v_day < p_to LOOP
    DELETE FROM public.tokentracker_leaderboard_rollup_daily_v2
    WHERE day = (v_day AT TIME ZONE 'UTC')::date;

    INSERT INTO public.tokentracker_leaderboard_rollup_daily_v2 (
      user_id, source, model, pricing_tier, day,
      total_tokens, input_tokens, output_tokens,
      cached_input_tokens, cache_creation_input_tokens, reasoning_output_tokens
    )
    SELECT
      d.user_id, d.source, d.model,
      public.leaderboard_pricing_tier(d.model, d.hour_start),
      (d.hour_start AT TIME ZONE 'UTC')::date AS day,
      SUM(d.total_tokens), SUM(d.input_tokens), SUM(d.output_tokens),
      SUM(d.cached_input_tokens), SUM(d.cache_creation_input_tokens), SUM(d.reasoning_output_tokens)
    FROM public.leaderboard_hourly_dedup_v2(v_day, v_day + interval '1 day') d
    GROUP BY d.user_id, d.source, d.model,
      public.leaderboard_pricing_tier(d.model, d.hour_start),
      (d.hour_start AT TIME ZONE 'UTC')::date;

    v_day := v_day + interval '1 day';
  END LOOP;
END
$func$;
REVOKE ALL ON FUNCTION public.leaderboard_rollup_daily_replace_v2(timestamptz, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_rollup_daily_replace_v2(timestamptz, timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.leaderboard_rollup_daily_advance_v2()
RETURNS void
LANGUAGE plpgsql
SET work_mem TO '16MB'
SET hash_mem_multiplier TO '2'
SET statement_timeout TO '25s'
AS $func$
DECLARE
  v_from timestamptz;
  v_target timestamptz := date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_until timestamptz;
  v_min_day date;
  v_repair_from date;
  v_seed_gap_day date;
BEGIN
  SELECT
    (date_trunc('day', MIN(h.hour_start) AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')::date
  INTO v_min_day
  FROM public.tokentracker_hourly h;
  v_min_day := COALESCE(v_min_day, (v_target AT TIME ZONE 'UTC')::date);

  SELECT m.through, m.repair_from INTO v_from, v_repair_from
  FROM public.tokentracker_leaderboard_rollup_meta_v2 m
  WHERE m.id = 1
  FOR UPDATE;

  IF v_from IS NULL THEN
    v_from := v_min_day::timestamp AT TIME ZONE 'UTC';
    v_repair_from := v_min_day;
    INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2 (
      id, through, repair_from, rebuilt_at
    ) VALUES (1, v_from, v_repair_from, now());
  END IF;

  IF v_from < v_target THEN
    -- Bootstrap/catch-up: advance at most seven closed days per request.
    v_until := LEAST(v_target, v_from + interval '7 days');
    PERFORM public.leaderboard_rollup_daily_replace_v2(v_from, v_until);
    UPDATE public.tokentracker_leaderboard_rollup_meta_v2
    SET through = v_until,
        rebuilt_at = now()
    WHERE id = 1;
    RETURN;
  END IF;

  -- Once caught up, continuously repair seven historical days per scheduled
  -- total refresh. Late history uploads, device revocations, and cluster-map
  -- changes therefore self-heal without another whole-history memory spike.
  IF v_repair_from >= (v_target AT TIME ZONE 'UTC')::date THEN
    v_repair_from := v_min_day;
  END IF;

  -- First-seed / uncovered-day prioritization (trae-cn): jump the repair
  -- window to the earliest CLOSED day that has trae-cn session states but
  -- no trae-cn rollup row yet (see the function header comment). Coverage
  -- is PER USER (the rollup PK starts at user_id): another user's same-day
  -- row does NOT cover this user's seed. A day whose rollup row exists for
  -- that user (even with stale values) is NOT a gap - corrections keep the
  -- ordinary cyclic schedule.
  SELECT MIN((s.bucket_start AT TIME ZONE 'UTC')::date) INTO v_seed_gap_day
  FROM public.tokentracker_account_session_states s
  WHERE s.source = 'trae-cn'
    AND (s.bucket_start AT TIME ZONE 'UTC')::date < (v_target AT TIME ZONE 'UTC')::date
    AND NOT EXISTS (
      SELECT 1 FROM public.tokentracker_leaderboard_rollup_daily_v2 r
      WHERE r.user_id = s.user_id
        AND r.source = 'trae-cn'
        AND r.day = (s.bucket_start AT TIME ZONE 'UTC')::date
    );
  IF v_seed_gap_day IS NOT NULL THEN
    v_repair_from := v_seed_gap_day;
  END IF;

  v_until := LEAST(
    v_target,
    (v_repair_from::timestamp AT TIME ZONE 'UTC') + interval '7 days'
  );
  PERFORM public.leaderboard_rollup_daily_replace_v2(
    v_repair_from::timestamp AT TIME ZONE 'UTC',
    v_until
  );
  UPDATE public.tokentracker_leaderboard_rollup_meta_v2
  SET repair_from = CASE
        WHEN v_until >= v_target THEN v_min_day
        ELSE (v_until AT TIME ZONE 'UTC')::date
      END,
      rebuilt_at = now()
  WHERE id = 1;
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_rollup_daily_advance_v2()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_rollup_daily_advance_v2()
  TO service_role;

CREATE TABLE IF NOT EXISTS public.tokentracker_leaderboard_rollup_total_v2 (
  user_id uuid NOT NULL,
  source text NOT NULL,
  model text NOT NULL,
  pricing_tier text NOT NULL,
  total_tokens bigint NOT NULL DEFAULT 0,
  input_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  cached_input_tokens bigint NOT NULL DEFAULT 0,
  cache_creation_input_tokens bigint NOT NULL DEFAULT 0,
  reasoning_output_tokens bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, source, model, pricing_tier)
);

ALTER TABLE public.tokentracker_leaderboard_rollup_total_v2 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tokentracker_leaderboard_rollup_total_v2
  FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.tokentracker_leaderboard_rollup_total_v2 TO service_role;

CREATE OR REPLACE FUNCTION public.leaderboard_rollup_total_v2_after_insert()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO public, pg_temp
AS $func$
BEGIN
  INSERT INTO public.tokentracker_leaderboard_rollup_total_v2 AS total (
    user_id, source, model, pricing_tier,
    total_tokens, input_tokens, output_tokens,
    cached_input_tokens, cache_creation_input_tokens, reasoning_output_tokens
  )
  SELECT
    user_id, source, model, pricing_tier,
    SUM(total_tokens)::bigint,
    SUM(input_tokens)::bigint,
    SUM(output_tokens)::bigint,
    SUM(cached_input_tokens)::bigint,
    SUM(cache_creation_input_tokens)::bigint,
    SUM(reasoning_output_tokens)::bigint
  FROM new_rows
  GROUP BY user_id, source, model, pricing_tier
  ON CONFLICT (user_id, source, model, pricing_tier) DO UPDATE SET
    total_tokens = total.total_tokens + EXCLUDED.total_tokens,
    input_tokens = total.input_tokens + EXCLUDED.input_tokens,
    output_tokens = total.output_tokens + EXCLUDED.output_tokens,
    cached_input_tokens = total.cached_input_tokens + EXCLUDED.cached_input_tokens,
    cache_creation_input_tokens = total.cache_creation_input_tokens
      + EXCLUDED.cache_creation_input_tokens,
    reasoning_output_tokens = total.reasoning_output_tokens
      + EXCLUDED.reasoning_output_tokens;
  RETURN NULL;
END
$func$;

CREATE OR REPLACE FUNCTION public.leaderboard_rollup_total_v2_after_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO public, pg_temp
AS $func$
BEGIN
  UPDATE public.tokentracker_leaderboard_rollup_total_v2 AS total
  SET
    total_tokens = total.total_tokens - removed.total_tokens,
    input_tokens = total.input_tokens - removed.input_tokens,
    output_tokens = total.output_tokens - removed.output_tokens,
    cached_input_tokens = total.cached_input_tokens - removed.cached_input_tokens,
    cache_creation_input_tokens = total.cache_creation_input_tokens
      - removed.cache_creation_input_tokens,
    reasoning_output_tokens = total.reasoning_output_tokens
      - removed.reasoning_output_tokens
  FROM (
    SELECT
      user_id, source, model, pricing_tier,
      SUM(total_tokens)::bigint AS total_tokens,
      SUM(input_tokens)::bigint AS input_tokens,
      SUM(output_tokens)::bigint AS output_tokens,
      SUM(cached_input_tokens)::bigint AS cached_input_tokens,
      SUM(cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
      SUM(reasoning_output_tokens)::bigint AS reasoning_output_tokens
    FROM old_rows
    GROUP BY user_id, source, model, pricing_tier
  ) AS removed
  WHERE total.user_id = removed.user_id
    AND total.source = removed.source
    AND total.model = removed.model
    AND total.pricing_tier = removed.pricing_tier;

  DELETE FROM public.tokentracker_leaderboard_rollup_total_v2
  WHERE total_tokens = 0
    AND input_tokens = 0
    AND output_tokens = 0
    AND cached_input_tokens = 0
    AND cache_creation_input_tokens = 0
    AND reasoning_output_tokens = 0;
  RETURN NULL;
END
$func$;

CREATE OR REPLACE FUNCTION public.leaderboard_rollup_total_v2_after_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO public, pg_temp
AS $func$
BEGIN
  UPDATE public.tokentracker_leaderboard_rollup_total_v2 AS total
  SET
    total_tokens = total.total_tokens - removed.total_tokens,
    input_tokens = total.input_tokens - removed.input_tokens,
    output_tokens = total.output_tokens - removed.output_tokens,
    cached_input_tokens = total.cached_input_tokens - removed.cached_input_tokens,
    cache_creation_input_tokens = total.cache_creation_input_tokens
      - removed.cache_creation_input_tokens,
    reasoning_output_tokens = total.reasoning_output_tokens
      - removed.reasoning_output_tokens
  FROM (
    SELECT
      user_id, source, model, pricing_tier,
      SUM(total_tokens)::bigint AS total_tokens,
      SUM(input_tokens)::bigint AS input_tokens,
      SUM(output_tokens)::bigint AS output_tokens,
      SUM(cached_input_tokens)::bigint AS cached_input_tokens,
      SUM(cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
      SUM(reasoning_output_tokens)::bigint AS reasoning_output_tokens
    FROM old_rows
    GROUP BY user_id, source, model, pricing_tier
  ) AS removed
  WHERE total.user_id = removed.user_id
    AND total.source = removed.source
    AND total.model = removed.model
    AND total.pricing_tier = removed.pricing_tier;

  INSERT INTO public.tokentracker_leaderboard_rollup_total_v2 AS total (
    user_id, source, model, pricing_tier,
    total_tokens, input_tokens, output_tokens,
    cached_input_tokens, cache_creation_input_tokens, reasoning_output_tokens
  )
  SELECT
    user_id, source, model, pricing_tier,
    SUM(total_tokens)::bigint,
    SUM(input_tokens)::bigint,
    SUM(output_tokens)::bigint,
    SUM(cached_input_tokens)::bigint,
    SUM(cache_creation_input_tokens)::bigint,
    SUM(reasoning_output_tokens)::bigint
  FROM new_rows
  GROUP BY user_id, source, model, pricing_tier
  ON CONFLICT (user_id, source, model, pricing_tier) DO UPDATE SET
    total_tokens = total.total_tokens + EXCLUDED.total_tokens,
    input_tokens = total.input_tokens + EXCLUDED.input_tokens,
    output_tokens = total.output_tokens + EXCLUDED.output_tokens,
    cached_input_tokens = total.cached_input_tokens + EXCLUDED.cached_input_tokens,
    cache_creation_input_tokens = total.cache_creation_input_tokens
      + EXCLUDED.cache_creation_input_tokens,
    reasoning_output_tokens = total.reasoning_output_tokens
      + EXCLUDED.reasoning_output_tokens;

  DELETE FROM public.tokentracker_leaderboard_rollup_total_v2
  WHERE total_tokens = 0
    AND input_tokens = 0
    AND output_tokens = 0
    AND cached_input_tokens = 0
    AND cache_creation_input_tokens = 0
    AND reasoning_output_tokens = 0;
  RETURN NULL;
END
$func$;

DROP TRIGGER IF EXISTS tokentracker_leaderboard_rollup_daily_v2_total_insert
  ON public.tokentracker_leaderboard_rollup_daily_v2;
CREATE TRIGGER tokentracker_leaderboard_rollup_daily_v2_total_insert
AFTER INSERT ON public.tokentracker_leaderboard_rollup_daily_v2
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION public.leaderboard_rollup_total_v2_after_insert();

DROP TRIGGER IF EXISTS tokentracker_leaderboard_rollup_daily_v2_total_delete
  ON public.tokentracker_leaderboard_rollup_daily_v2;
CREATE TRIGGER tokentracker_leaderboard_rollup_daily_v2_total_delete
AFTER DELETE ON public.tokentracker_leaderboard_rollup_daily_v2
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT
EXECUTE FUNCTION public.leaderboard_rollup_total_v2_after_delete();

DROP TRIGGER IF EXISTS tokentracker_leaderboard_rollup_daily_v2_total_update
  ON public.tokentracker_leaderboard_rollup_daily_v2;
CREATE TRIGGER tokentracker_leaderboard_rollup_daily_v2_total_update
AFTER UPDATE ON public.tokentracker_leaderboard_rollup_daily_v2
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION public.leaderboard_rollup_total_v2_after_update();

REVOKE ALL ON FUNCTION public.leaderboard_rollup_total_v2_after_insert()
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.leaderboard_rollup_total_v2_after_delete()
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.leaderboard_rollup_total_v2_after_update()
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.leaderboard_usage_grouped(
  p_from timestamptz,
  p_to timestamptz
) RETURNS jsonb
LANGUAGE plpgsql STABLE
SET search_path TO public, pg_temp
SET work_mem TO '96MB'
SET hash_mem_multiplier TO '4'
SET statement_timeout TO '25s'
AS $func$
DECLARE
  v_through timestamptz;
  v_cut timestamptz;
  v_base jsonb;
BEGIN
  SELECT m.through INTO v_through
  FROM public.tokentracker_leaderboard_rollup_meta_v2 m
  WHERE m.id = 1;
  v_cut := date_trunc(
    'day',
    LEAST(v_through, p_to) AT TIME ZONE 'UTC'
  ) AT TIME ZONE 'UTC';

  IF v_through IS NOT NULL
     AND p_from = date_trunc('day', p_from AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
     AND v_cut > p_from THEN
    IF p_from = TIMESTAMPTZ '1970-01-01 00:00:00+00'
       AND p_to >= v_through THEN
      -- The all-time period is the only caller allowed to use the aggregate
      -- without a day predicate. It still merges the open live tail so today
      -- remains current before the next closed-day rollup advance.
      SELECT COALESCE(jsonb_agg(to_jsonb(per_usm.*)), '[]'::jsonb)
      INTO v_base
      FROM (
        SELECT
          u.user_id, u.source, u.model, u.pricing_tier,
          SUM(u.total_tokens)::bigint AS total_tokens,
          SUM(u.input_tokens)::bigint AS input_tokens,
          SUM(u.output_tokens)::bigint AS output_tokens,
          SUM(u.cached_input_tokens)::bigint AS cached_input_tokens,
          SUM(u.cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
          SUM(u.reasoning_output_tokens)::bigint AS reasoning_output_tokens
        FROM (
          SELECT
            r.user_id, r.source, r.model, r.pricing_tier,
            r.total_tokens, r.input_tokens, r.output_tokens,
            r.cached_input_tokens, r.cache_creation_input_tokens,
            r.reasoning_output_tokens
          FROM public.tokentracker_leaderboard_rollup_total_v2 r
          UNION ALL
          SELECT
            t.user_id, t.source, t.model,
            public.leaderboard_pricing_tier(t.model, t.hour_start) AS pricing_tier,
            t.total_tokens, t.input_tokens, t.output_tokens,
            t.cached_input_tokens, t.cache_creation_input_tokens,
            t.reasoning_output_tokens
          FROM public.leaderboard_hourly_dedup_v2(v_cut, p_to) t
        ) u
        GROUP BY u.user_id, u.source, u.model, u.pricing_tier
      ) per_usm;
    ELSE
      SELECT COALESCE(jsonb_agg(to_jsonb(per_usm.*)), '[]'::jsonb)
      INTO v_base
      FROM (
        SELECT
          u.user_id, u.source, u.model, u.pricing_tier,
          SUM(u.total_tokens)::bigint AS total_tokens,
          SUM(u.input_tokens)::bigint AS input_tokens,
          SUM(u.output_tokens)::bigint AS output_tokens,
          SUM(u.cached_input_tokens)::bigint AS cached_input_tokens,
          SUM(u.cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
          SUM(u.reasoning_output_tokens)::bigint AS reasoning_output_tokens
        FROM (
          SELECT
            r.user_id, r.source, r.model, r.pricing_tier,
            r.total_tokens, r.input_tokens, r.output_tokens,
            r.cached_input_tokens, r.cache_creation_input_tokens,
            r.reasoning_output_tokens
          FROM public.tokentracker_leaderboard_rollup_daily_v2 r
          WHERE r.day >= (p_from AT TIME ZONE 'UTC')::date
            AND r.day < (v_cut AT TIME ZONE 'UTC')::date
          UNION ALL
          SELECT
            t.user_id, t.source, t.model,
            public.leaderboard_pricing_tier(t.model, t.hour_start) AS pricing_tier,
            t.total_tokens, t.input_tokens, t.output_tokens,
            t.cached_input_tokens, t.cache_creation_input_tokens,
            t.reasoning_output_tokens
          FROM public.leaderboard_hourly_dedup_v2(v_cut, p_to) t
        ) u
        GROUP BY u.user_id, u.source, u.model, u.pricing_tier
      ) per_usm;
    END IF;
  ELSE
    SELECT COALESCE(jsonb_agg(to_jsonb(per_usm.*)), '[]'::jsonb)
    INTO v_base
    FROM (
      SELECT
        d.user_id, d.source, d.model,
        public.leaderboard_pricing_tier(d.model, d.hour_start) AS pricing_tier,
        SUM(d.total_tokens)::bigint AS total_tokens,
        SUM(d.input_tokens)::bigint AS input_tokens,
        SUM(d.output_tokens)::bigint AS output_tokens,
        SUM(d.cached_input_tokens)::bigint AS cached_input_tokens,
        SUM(d.cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
        SUM(d.reasoning_output_tokens)::bigint AS reasoning_output_tokens
      FROM public.leaderboard_hourly_dedup_v2(p_from, p_to) d
      GROUP BY
        d.user_id, d.source, d.model,
        public.leaderboard_pricing_tier(d.model, d.hour_start)
    ) per_usm;
  END IF;

  RETURN COALESCE(v_base, '[]'::jsonb);
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_usage_grouped(timestamptz, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_usage_grouped(timestamptz, timestamptz)
  TO service_role;

-- The trigger-maintained total rollup removes the 421k-row regroup, but one
-- 52k-row JSON response still exceeds the Edge database client's fixed 10s
-- request timeout. Split only the all-time read into UUID ranges. Each
-- range remains independently complete for its users, so Edge can concatenate
-- the responses and keep its single canonical pricing implementation.

CREATE OR REPLACE FUNCTION public.leaderboard_usage_grouped_total_shard(
  p_to timestamptz,
  p_user_from uuid,
  p_user_to uuid
) RETURNS jsonb
LANGUAGE plpgsql STABLE
SET search_path TO public, pg_temp
SET work_mem TO '48MB'
SET hash_mem_multiplier TO '2'
SET statement_timeout TO '8s'
AS $func$
DECLARE
  v_through timestamptz;
  v_cut timestamptz;
  v_result jsonb;
BEGIN
  SELECT m.through INTO v_through
  FROM public.tokentracker_leaderboard_rollup_meta_v2 m
  WHERE m.id = 1;

  IF v_through IS NULL THEN
    RAISE EXCEPTION 'leaderboard v2 rollup is not initialized';
  END IF;

  v_cut := date_trunc(
    'day',
    LEAST(v_through, p_to) AT TIME ZONE 'UTC'
  ) AT TIME ZONE 'UTC';

  SELECT COALESCE(jsonb_agg(to_jsonb(per_usm.*)), '[]'::jsonb)
  INTO v_result
  FROM (
    SELECT
      u.user_id, u.source, u.model, u.pricing_tier,
      SUM(u.total_tokens)::bigint AS total_tokens,
      SUM(u.input_tokens)::bigint AS input_tokens,
      SUM(u.output_tokens)::bigint AS output_tokens,
      SUM(u.cached_input_tokens)::bigint AS cached_input_tokens,
      SUM(u.cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
      SUM(u.reasoning_output_tokens)::bigint AS reasoning_output_tokens
    FROM (
      SELECT
        r.user_id, r.source, r.model, r.pricing_tier,
        r.total_tokens, r.input_tokens, r.output_tokens,
        r.cached_input_tokens, r.cache_creation_input_tokens,
        r.reasoning_output_tokens
      FROM public.tokentracker_leaderboard_rollup_total_v2 r
      WHERE (p_user_from IS NULL OR r.user_id >= p_user_from)
        AND (p_user_to IS NULL OR r.user_id < p_user_to)

      UNION ALL

      SELECT
        t.user_id, t.source, t.model,
        public.leaderboard_pricing_tier(t.model, t.hour_start) AS pricing_tier,
        t.total_tokens, t.input_tokens, t.output_tokens,
        t.cached_input_tokens, t.cache_creation_input_tokens,
        t.reasoning_output_tokens
      FROM public.leaderboard_hourly_dedup_v2(v_cut, p_to) t
      WHERE (p_user_from IS NULL OR t.user_id >= p_user_from)
        AND (p_user_to IS NULL OR t.user_id < p_user_to)
    ) u
    GROUP BY u.user_id, u.source, u.model, u.pricing_tier
  ) per_usm;

  RETURN COALESCE(v_result, '[]'::jsonb);
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_usage_grouped_total_shard(
  timestamptz, uuid, uuid
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_usage_grouped_total_shard(
  timestamptz, uuid, uuid
) TO service_role;

-- Keep the existing aggregation and TypeScript pricing. Only the internal
-- database-to-edge representation changes: repeated keys and dimension names
-- become positional rows and dictionaries. The legacy RPCs remain available.

CREATE OR REPLACE FUNCTION public.leaderboard_usage_pack(p_rows jsonb)
RETURNS jsonb
LANGUAGE sql STABLE
SET search_path TO public, pg_temp
SET work_mem TO '48MB'
SET hash_mem_multiplier TO '2'
AS $func$
  WITH raw AS MATERIALIZED (
    SELECT e, ord,
      COALESCE(e->'user_id', 'null'::jsonb) AS u,
      COALESCE(e->'source', 'null'::jsonb) AS s,
      COALESCE(e->'model', 'null'::jsonb) AS m,
      COALESCE(e->'pricing_tier', 'null'::jsonb) AS p
    FROM jsonb_array_elements(COALESCE(p_rows, '[]'::jsonb)) WITH ORDINALITY AS entries(e, ord)
  ), users AS MATERIALIZED (
    SELECT u, (row_number() OVER (ORDER BY u) - 1)::integer AS i
    FROM (SELECT DISTINCT u FROM raw) d
  ), sources AS MATERIALIZED (
    SELECT s, (row_number() OVER (ORDER BY s) - 1)::integer AS i
    FROM (SELECT DISTINCT s FROM raw) d
  ), models AS MATERIALIZED (
    SELECT m, (row_number() OVER (ORDER BY m) - 1)::integer AS i
    FROM (SELECT DISTINCT m FROM raw) d
  ), tiers AS MATERIALIZED (
    SELECT p, (row_number() OVER (ORDER BY p) - 1)::integer AS i
    FROM (SELECT DISTINCT p FROM raw) d
  )
  SELECT jsonb_build_object(
    'format', 'leaderboard-usage-v1',
    'user_ids', COALESCE((SELECT jsonb_agg(u ORDER BY i) FROM users), '[]'::jsonb),
    'sources', COALESCE((SELECT jsonb_agg(s ORDER BY i) FROM sources), '[]'::jsonb),
    'model_names', COALESCE((SELECT jsonb_agg(m ORDER BY i) FROM models), '[]'::jsonb),
    'pricing_tiers', COALESCE((SELECT jsonb_agg(p ORDER BY i) FROM tiers), '[]'::jsonb),
    'rows', COALESCE((
      SELECT jsonb_agg(jsonb_build_array(
        u.i, s.i, m.i, p.i,
        r.e->'total_tokens', r.e->'input_tokens', r.e->'output_tokens',
        r.e->'cached_input_tokens', r.e->'cache_creation_input_tokens',
        r.e->'reasoning_output_tokens', r.e->'total_cost_usd'
      ) ORDER BY r.ord)
      FROM raw r
      JOIN users u ON u.u = r.u
      JOIN sources s ON s.s = r.s
      JOIN models m ON m.m = r.m
      JOIN tiers p ON p.p = r.p
    ), '[]'::jsonb)
  )
$func$;

CREATE OR REPLACE FUNCTION public.leaderboard_usage_compact(
  p_from timestamptz,
  p_to timestamptz
) RETURNS jsonb
LANGUAGE sql STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO '25s'
AS $func$
  SELECT public.leaderboard_usage_pack(public.leaderboard_usage_grouped(p_from, p_to))
$func$;

CREATE OR REPLACE FUNCTION public.leaderboard_usage_compact_total_shard(
  p_to timestamptz,
  p_user_from uuid,
  p_user_to uuid
) RETURNS jsonb
LANGUAGE sql STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO '8s'
AS $func$
  SELECT public.leaderboard_usage_pack(
    public.leaderboard_usage_grouped_total_shard(p_to, p_user_from, p_user_to)
  )
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_usage_pack(jsonb)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.leaderboard_usage_compact(timestamptz, timestamptz)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.leaderboard_usage_compact_total_shard(timestamptz, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_usage_pack(jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.leaderboard_usage_compact(timestamptz, timestamptz)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.leaderboard_usage_compact_total_shard(timestamptz, uuid, uuid)
  TO service_role;

CREATE OR REPLACE FUNCTION public.leaderboard_user_metadata(
  p_user_ids uuid[]
) RETURNS jsonb
LANGUAGE sql STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO '5s'
AS $func$
  WITH requested AS (
    SELECT DISTINCT user_id
    FROM unnest(COALESCE(p_user_ids, ARRAY[]::uuid[])) AS ids(user_id)
  )
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'user_id', r.user_id,
        'leaderboard_public', COALESCE(s.leaderboard_public, false),
        'leaderboard_anonymous', COALESCE(s.leaderboard_anonymous, false),
        'github_url', s.github_url,
        'show_github_url', COALESCE(s.show_github_url, false),
        'display_name', CASE
          WHEN p.user_id IS NOT NULL THEN p.display_name
          ELSE previous.display_name
        END,
        'avatar_url', CASE
          WHEN p.user_id IS NOT NULL THEN p.avatar_url
          ELSE previous.avatar_url
        END
      )
      ORDER BY r.user_id
    ),
    '[]'::jsonb
  )
  FROM requested r
  LEFT JOIN public.tokentracker_user_settings s ON s.user_id = r.user_id
  LEFT JOIN public.tokentracker_user_profiles p ON p.user_id = r.user_id
  LEFT JOIN LATERAL (
    SELECT snap.display_name, snap.avatar_url
    FROM public.tokentracker_leaderboard_snapshots snap
    WHERE snap.user_id = r.user_id
    ORDER BY snap.generated_at DESC
    LIMIT 1
  ) previous ON p.user_id IS NULL;
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_user_metadata(uuid[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_user_metadata(uuid[])
  TO service_role;

NOTIFY pgrst, 'reload schema';
