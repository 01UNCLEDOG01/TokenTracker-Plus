-- W6-R: historical pricing component integration, boundary fixes, missing-raw
-- detection, device-less account history, invalidation triggers, and bounded
-- advance.
--
-- Keeps step38 and earlier migrations untouched. Safe to apply on top of step46.

DO $roles$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role;
  END IF;
END $roles$;

-- Allow device_id IS NULL for legitimate device-less account-level history
-- (e.g. cursor/agent2api when all user devices are revoked).
ALTER TABLE public.tokentracker_leaderboard_pricing_daily_v1
  DROP CONSTRAINT IF EXISTS tokentracker_leaderboard_pricing_daily_v1_pkey;
ALTER TABLE public.tokentracker_leaderboard_pricing_daily_v1
  ALTER COLUMN device_id DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS tokentracker_leaderboard_pricing_daily_v1_dim_idx
  ON public.tokentracker_leaderboard_pricing_daily_v1 (
    user_id,
    COALESCE(device_id, '00000000-0000-0000-0000-000000000000'::uuid),
    (device_id IS NULL),
    day,
    source,
    model,
    pricing_tier,
    fold_class
  );
CREATE INDEX IF NOT EXISTS tokentracker_leaderboard_pricing_daily_v1_day_idx
  ON public.tokentracker_leaderboard_pricing_daily_v1 (day, user_id);

-- Helper: earliest UTC day (< p_before_day) with any recorded history across
-- hot hourly rows, legacy daily rollups, pricing daily/meta, or cold archives.
CREATE OR REPLACE FUNCTION public.leaderboard_pricing_min_history_day(
  p_before_day date DEFAULT NULL
) RETURNS date
LANGUAGE plpgsql STABLE
SET search_path TO public, pg_temp
AS $func$
DECLARE
  v_min date;
  v_opt date;
BEGIN
  SELECT MIN(d) INTO v_min
  FROM (
    SELECT (MIN(h.hour_start) AT TIME ZONE 'UTC')::date AS d
    FROM public.tokentracker_hourly h
    WHERE p_before_day IS NULL OR h.hour_start < (p_before_day::timestamp AT TIME ZONE 'UTC')
    UNION ALL
    SELECT MIN(p.day) AS d
    FROM public.tokentracker_leaderboard_pricing_daily_v1 p
    WHERE p_before_day IS NULL OR p.day < p_before_day
    UNION ALL
    SELECT MIN(m.day) AS d
    FROM public.tokentracker_leaderboard_pricing_meta_v1 m
    WHERE p_before_day IS NULL OR m.day < p_before_day
  ) core;

  IF to_regclass('public.tokentracker_leaderboard_rollup_daily_v2') IS NOT NULL THEN
    EXECUTE 'SELECT MIN(r.day) FROM public.tokentracker_leaderboard_rollup_daily_v2 r WHERE $1 IS NULL OR r.day < $1'
      INTO v_opt USING p_before_day;
    IF v_opt IS NOT NULL THEN
      v_min := LEAST(COALESCE(v_min, v_opt), v_opt);
    END IF;
  END IF;

  IF to_regclass('public.tokentracker_usage_archive_manifest') IS NOT NULL THEN
    EXECUTE 'SELECT MIN(a.day) FROM public.tokentracker_usage_archive_manifest a WHERE $1 IS NULL OR a.day < $1'
      INTO v_opt USING p_before_day;
    IF v_opt IS NOT NULL THEN
      v_min := LEAST(COALESCE(v_min, v_opt), v_opt);
    END IF;
  END IF;

  RETURN v_min;
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_pricing_min_history_day(date)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_pricing_min_history_day(date)
  TO service_role, project_admin;

-- Rebuild daily pricing components with strict raw-record completeness check.
-- A day where raw hourly records are missing relative to rollup_daily_v2 or
-- committed cold archives is marked 'incomplete' (never 'complete' or
-- 'canonical_empty'), so combined reads refuse to publish partial history.
CREATE OR REPLACE FUNCTION public.leaderboard_pricing_daily_rebuild_v1(
  p_from_day date,
  p_to_day date
) RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO public, pg_temp
SET statement_timeout TO '120s'
AS $func$
DECLARE
  v_day date := p_from_day;
  v_rows integer;
  v_incomplete boolean;
  v_archive_missing boolean;
  v_status text;
  v_rebuilt_days integer := 0;
  v_incomplete_days integer := 0;
BEGIN
  IF p_from_day IS NULL OR p_to_day IS NULL OR p_to_day <= p_from_day THEN
    RAISE EXCEPTION 'rebuild range must be non-empty';
  END IF;

  WHILE v_day < p_to_day LOOP
    DELETE FROM public.tokentracker_leaderboard_pricing_daily_v1 WHERE day = v_day;

    WITH c AS (
      SELECT
        k.user_id, k.device_id, v_day AS day, k.source, k.model,
        public.leaderboard_pricing_tier(k.model, k.hour_start) AS pricing_tier,
        CASE
          WHEN k.cache_observed_input_tokens >=
            0.5 * (k.input_tokens + k.cached_input_tokens + k.cache_creation_input_tokens)
          THEN 'measured' ELSE 'unmeasured'
        END AS fold_class,
        CASE
          WHEN (k.input_tokens + k.cached_input_tokens + k.cache_creation_input_tokens) <= 0
            OR k.cache_observed_input_tokens >=
              0.5 * (k.input_tokens + k.cached_input_tokens + k.cache_creation_input_tokens)
          THEN 0
          ELSE GREATEST(0, LEAST(
            (k.input_tokens + k.cached_input_tokens + k.cache_creation_input_tokens)
              - k.cache_observed_input_tokens,
            k.input_tokens
          ))
        END AS eligible_fold_input_tokens,
        k.total_tokens, k.input_tokens, k.output_tokens,
        k.cached_input_tokens, k.cache_creation_input_tokens,
        k.reasoning_output_tokens, k.cache_observed_input_tokens,
        k.total_cost_usd, k.conversations, k.credits, k.cost_cny
      FROM public.leaderboard_canonical_hourly(
        (v_day::text || 'T00:00:00Z')::timestamptz,
        ((v_day + 1)::text || 'T00:00:00Z')::timestamptz,
        NULL, NULL
      ) k
    ), g AS (
      SELECT
        user_id, device_id, day, source, model, pricing_tier, fold_class,
        SUM(total_tokens)::bigint AS total_tokens,
        SUM(input_tokens)::bigint AS input_tokens,
        SUM(output_tokens)::bigint AS output_tokens,
        SUM(cached_input_tokens)::bigint AS cached_input_tokens,
        SUM(cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
        SUM(reasoning_output_tokens)::bigint AS reasoning_output_tokens,
        SUM(cache_observed_input_tokens)::bigint AS cache_observed_input_tokens,
        SUM(eligible_fold_input_tokens)::bigint AS eligible_fold_input_tokens,
        SUM(total_cost_usd) FILTER (WHERE total_cost_usd > 0) AS reported_cost_usd,
        SUM(total_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_total_tokens,
        SUM(input_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_input_tokens,
        SUM(output_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_output_tokens,
        SUM(cached_input_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_cached_input_tokens,
        SUM(cache_creation_input_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_cache_creation_input_tokens,
        SUM(reasoning_output_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_reasoning_output_tokens,
        SUM(conversations)::bigint AS conversations,
        SUM(credits) AS credits,
        SUM(cost_cny) AS cost_cny
      FROM c
      GROUP BY user_id, device_id, day, source, model, pricing_tier, fold_class
    )
    INSERT INTO public.tokentracker_leaderboard_pricing_daily_v1 (
      user_id, device_id, day, source, model, pricing_tier, fold_class,
      total_tokens, input_tokens, output_tokens, cached_input_tokens,
      cache_creation_input_tokens, reasoning_output_tokens,
      cache_observed_input_tokens, eligible_fold_input_tokens,
      reported_cost_usd, unreported_total_tokens, unreported_input_tokens,
      unreported_output_tokens, unreported_cached_input_tokens,
      unreported_cache_creation_input_tokens, unreported_reasoning_output_tokens,
      conversations, credits, cost_cny, coverage_status
    )
    SELECT
      user_id, device_id, day, source, model, pricing_tier, fold_class,
      total_tokens, input_tokens, output_tokens, cached_input_tokens,
      cache_creation_input_tokens, reasoning_output_tokens,
      cache_observed_input_tokens, eligible_fold_input_tokens,
      COALESCE(reported_cost_usd, 0), COALESCE(unreported_total_tokens, 0),
      COALESCE(unreported_input_tokens, 0), COALESCE(unreported_output_tokens, 0),
      COALESCE(unreported_cached_input_tokens, 0),
      COALESCE(unreported_cache_creation_input_tokens, 0),
      COALESCE(unreported_reasoning_output_tokens, 0),
      conversations, credits, cost_cny,
      'complete'
    FROM g;
    GET DIAGNOSTICS v_rows = ROW_COUNT;

    v_incomplete := false;
    IF to_regclass('public.tokentracker_leaderboard_rollup_daily_v2') IS NOT NULL THEN
      EXECUTE $chk$
        WITH p AS (
          SELECT user_id, source, model,
            SUM(total_tokens)::bigint AS total_tokens,
            SUM(input_tokens)::bigint AS input_tokens,
            SUM(output_tokens)::bigint AS output_tokens,
            SUM(cached_input_tokens)::bigint AS cached_input_tokens,
            SUM(cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
            SUM(reasoning_output_tokens)::bigint AS reasoning_output_tokens
          FROM public.tokentracker_leaderboard_pricing_daily_v1
          WHERE day = $1
          GROUP BY user_id, source, model
        ), r AS (
          SELECT user_id, source, model,
            SUM(total_tokens)::bigint AS total_tokens,
            SUM(input_tokens)::bigint AS input_tokens,
            SUM(output_tokens)::bigint AS output_tokens,
            SUM(cached_input_tokens)::bigint AS cached_input_tokens,
            SUM(cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
            SUM(reasoning_output_tokens)::bigint AS reasoning_output_tokens
          FROM public.tokentracker_leaderboard_rollup_daily_v2
          WHERE day = $1
          GROUP BY user_id, source, model
        )
        SELECT EXISTS (
          SELECT 1
          FROM r
          LEFT JOIN p ON p.user_id = r.user_id AND p.source = r.source AND p.model = r.model
          WHERE (r.total_tokens > 0 AND p.user_id IS NULL)
             OR r.total_tokens > COALESCE(p.total_tokens, 0)
             OR r.input_tokens > COALESCE(p.input_tokens, 0)
             OR r.output_tokens > COALESCE(p.output_tokens, 0)
             OR r.cached_input_tokens > COALESCE(p.cached_input_tokens, 0)
             OR r.cache_creation_input_tokens > COALESCE(p.cache_creation_input_tokens, 0)
             OR r.reasoning_output_tokens > COALESCE(p.reasoning_output_tokens, 0)
        )
      $chk$ INTO v_incomplete USING v_day;
    END IF;

    IF NOT COALESCE(v_incomplete, false)
       AND to_regclass('public.tokentracker_usage_archive_manifest') IS NOT NULL
       AND to_regclass('public.tokentracker_usage_archive_generations') IS NOT NULL THEN
      EXECUTE $arch$
        SELECT EXISTS (
          SELECT 1
          FROM public.tokentracker_usage_archive_manifest m
          JOIN public.tokentracker_usage_archive_generations g
            ON g.id = m.generation_id AND g.status = 'committed'
          WHERE m.day = $1
        )
      $arch$ INTO v_archive_missing USING v_day;
      IF COALESCE(v_archive_missing, false) THEN
        v_incomplete := true;
      END IF;
    END IF;

    IF COALESCE(v_incomplete, false) THEN
      UPDATE public.tokentracker_leaderboard_pricing_daily_v1
      SET coverage_status = 'incomplete'
      WHERE day = v_day;
      v_status := 'incomplete';
      v_incomplete_days := v_incomplete_days + 1;
    ELSE
      v_status := CASE WHEN v_rows > 0 THEN 'complete' ELSE 'canonical_empty' END;
    END IF;

    INSERT INTO public.tokentracker_leaderboard_pricing_meta_v1
      (day, coverage_status, row_count, rebuilt_at)
    VALUES (v_day, v_status, v_rows, clock_timestamp())
    ON CONFLICT (day) DO UPDATE SET
      coverage_status = EXCLUDED.coverage_status,
      row_count = EXCLUDED.row_count,
      rebuilt_at = EXCLUDED.rebuilt_at;

    v_rebuilt_days := v_rebuilt_days + 1;
    v_day := v_day + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'from_day', p_from_day,
    'to_day', p_to_day,
    'rebuilt_days', v_rebuilt_days,
    'incomplete_days', v_incomplete_days
  );
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_pricing_daily_rebuild_v1(date, date)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_pricing_daily_rebuild_v1(date, date)
  TO service_role, project_admin;

-- Explicit invalidation helper for maintenance/revision workflows.
CREATE OR REPLACE FUNCTION public.leaderboard_pricing_daily_invalidate_v1(
  p_from_day date,
  p_to_day date
) RETURNS integer
LANGUAGE plpgsql
SET search_path TO public, pg_temp
AS $func$
DECLARE v_count integer;
BEGIN
  IF p_from_day IS NULL OR p_to_day IS NULL OR p_to_day <= p_from_day THEN
    RAISE EXCEPTION 'invalidation range must be non-empty';
  END IF;
  UPDATE public.tokentracker_leaderboard_pricing_meta_v1
  SET coverage_status = 'stale'
  WHERE day >= p_from_day AND day < p_to_day;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_pricing_daily_invalidate_v1(date, date)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_pricing_daily_invalidate_v1(date, date)
  TO service_role, project_admin;

-- Automatic invalidation when underlying hourly rows, device revocations, or
-- machine cluster mappings change.
CREATE OR REPLACE FUNCTION public.leaderboard_pricing_invalidate_hourly_trigger()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO public, pg_temp
AS $func$
DECLARE v_days date[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(DISTINCT (hour_start AT TIME ZONE 'UTC')::date)
    INTO v_days FROM new_rows;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(DISTINCT (hour_start AT TIME ZONE 'UTC')::date)
    INTO v_days FROM old_rows;
  ELSE
    SELECT array_agg(DISTINCT d) INTO v_days FROM (
      SELECT (hour_start AT TIME ZONE 'UTC')::date AS d FROM new_rows
      UNION
      SELECT (hour_start AT TIME ZONE 'UTC')::date AS d FROM old_rows
    ) u;
  END IF;
  IF v_days IS NOT NULL AND cardinality(v_days) > 0 THEN
    UPDATE public.tokentracker_leaderboard_pricing_meta_v1
    SET coverage_status = 'stale'
    WHERE day = ANY(v_days);
  END IF;
  RETURN NULL;
END
$func$;

DROP TRIGGER IF EXISTS leaderboard_pricing_hourly_insert_invalidate ON public.tokentracker_hourly;
CREATE TRIGGER leaderboard_pricing_hourly_insert_invalidate
  AFTER INSERT ON public.tokentracker_hourly
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.leaderboard_pricing_invalidate_hourly_trigger();

DROP TRIGGER IF EXISTS leaderboard_pricing_hourly_update_invalidate ON public.tokentracker_hourly;
CREATE TRIGGER leaderboard_pricing_hourly_update_invalidate
  AFTER UPDATE ON public.tokentracker_hourly
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.leaderboard_pricing_invalidate_hourly_trigger();

DROP TRIGGER IF EXISTS leaderboard_pricing_hourly_delete_invalidate ON public.tokentracker_hourly;
CREATE TRIGGER leaderboard_pricing_hourly_delete_invalidate
  AFTER DELETE ON public.tokentracker_hourly
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.leaderboard_pricing_invalidate_hourly_trigger();

CREATE OR REPLACE FUNCTION public.leaderboard_pricing_invalidate_device_trigger()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO public, pg_temp
AS $func$
DECLARE
  v_device_ids uuid[];
  v_user_ids uuid[];
  v_days date[];
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT array_agg(DISTINCT id), array_agg(DISTINCT user_id)
    INTO v_device_ids, v_user_ids FROM old_rows;
  ELSE
    SELECT array_agg(DISTINCT n.id), array_agg(DISTINCT n.user_id)
    INTO v_device_ids, v_user_ids
    FROM new_rows n
    JOIN old_rows o ON o.id = n.id
    WHERE o.revoked_at IS DISTINCT FROM n.revoked_at;
  END IF;
  IF v_device_ids IS NULL OR cardinality(v_device_ids) = 0 THEN
    RETURN NULL;
  END IF;
  SELECT array_agg(DISTINCT d) INTO v_days FROM (
    SELECT day AS d FROM public.tokentracker_leaderboard_pricing_daily_v1
    WHERE device_id = ANY(v_device_ids) OR user_id = ANY(v_user_ids)
    UNION
    SELECT (hour_start AT TIME ZONE 'UTC')::date AS d FROM public.tokentracker_hourly
    WHERE device_id = ANY(v_device_ids) OR user_id = ANY(v_user_ids)
  ) affected;
  IF v_days IS NOT NULL AND cardinality(v_days) > 0 THEN
    UPDATE public.tokentracker_leaderboard_pricing_meta_v1
    SET coverage_status = 'stale'
    WHERE day = ANY(v_days);
  END IF;
  RETURN NULL;
END
$func$;

DROP TRIGGER IF EXISTS leaderboard_pricing_device_update_invalidate ON public.tokentracker_devices;
CREATE TRIGGER leaderboard_pricing_device_update_invalidate
  AFTER UPDATE ON public.tokentracker_devices
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.leaderboard_pricing_invalidate_device_trigger();

DROP TRIGGER IF EXISTS leaderboard_pricing_device_delete_invalidate ON public.tokentracker_devices;
CREATE TRIGGER leaderboard_pricing_device_delete_invalidate
  AFTER DELETE ON public.tokentracker_devices
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.leaderboard_pricing_invalidate_device_trigger();

CREATE OR REPLACE FUNCTION public.leaderboard_pricing_invalidate_cluster_trigger()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO public, pg_temp
AS $func$
DECLARE
  v_device_ids uuid[];
  v_days date[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(DISTINCT device_id) INTO v_device_ids FROM new_rows;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(DISTINCT device_id) INTO v_device_ids FROM old_rows;
  ELSE
    SELECT array_agg(DISTINCT device_id) INTO v_device_ids FROM (
      SELECT device_id FROM new_rows
      UNION
      SELECT device_id FROM old_rows
    ) u;
  END IF;
  IF v_device_ids IS NULL OR cardinality(v_device_ids) = 0 THEN
    RETURN NULL;
  END IF;
  SELECT array_agg(DISTINCT d) INTO v_days FROM (
    SELECT day AS d FROM public.tokentracker_leaderboard_pricing_daily_v1
    WHERE device_id = ANY(v_device_ids)
    UNION
    SELECT (hour_start AT TIME ZONE 'UTC')::date AS d FROM public.tokentracker_hourly
    WHERE device_id = ANY(v_device_ids)
  ) affected;
  IF v_days IS NOT NULL AND cardinality(v_days) > 0 THEN
    UPDATE public.tokentracker_leaderboard_pricing_meta_v1
    SET coverage_status = 'stale'
    WHERE day = ANY(v_days);
  END IF;
  RETURN NULL;
END
$func$;

DROP TRIGGER IF EXISTS leaderboard_pricing_cluster_insert_invalidate ON public.tokentracker_device_machine;
CREATE TRIGGER leaderboard_pricing_cluster_insert_invalidate
  AFTER INSERT ON public.tokentracker_device_machine
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.leaderboard_pricing_invalidate_cluster_trigger();

DROP TRIGGER IF EXISTS leaderboard_pricing_cluster_update_invalidate ON public.tokentracker_device_machine;
CREATE TRIGGER leaderboard_pricing_cluster_update_invalidate
  AFTER UPDATE ON public.tokentracker_device_machine
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.leaderboard_pricing_invalidate_cluster_trigger();

DROP TRIGGER IF EXISTS leaderboard_pricing_cluster_delete_invalidate ON public.tokentracker_device_machine;
CREATE TRIGGER leaderboard_pricing_cluster_delete_invalidate
  AFTER DELETE ON public.tokentracker_device_machine
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.leaderboard_pricing_invalidate_cluster_trigger();

REVOKE ALL ON FUNCTION
  public.leaderboard_pricing_invalidate_hourly_trigger(),
  public.leaderboard_pricing_invalidate_device_trigger(),
  public.leaderboard_pricing_invalidate_cluster_trigger()
  FROM PUBLIC, anon, authenticated;

-- Bounded incremental advance/repair for closed historical days (< through).
CREATE OR REPLACE FUNCTION public.leaderboard_pricing_daily_advance_v1(
  p_from timestamptz DEFAULT NULL,
  p_to timestamptz DEFAULT NULL,
  p_max_days integer DEFAULT 7
) RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO public, pg_temp
SET statement_timeout TO '120s'
AS $func$
DECLARE
  v_through timestamptz;
  v_cut_day date;
  v_min_day date;
  v_from_day date;
  v_limit integer := GREATEST(1, LEAST(COALESCE(p_max_days, 7), 31));
  v_day date;
  v_advanced integer := 0;
  v_incomplete integer := 0;
  v_res jsonb;
  v_days date[] := ARRAY[]::date[];
BEGIN
  IF to_regclass('public.tokentracker_leaderboard_rollup_meta_v2') IS NOT NULL THEN
    EXECUTE 'SELECT m.through FROM public.tokentracker_leaderboard_rollup_meta_v2 m WHERE m.id = 1'
      INTO v_through;
  END IF;
  IF v_through IS NULL THEN
    RETURN jsonb_build_object('advanced', 0, 'incomplete_days', 0, 'reason', 'rollup_uninitialized');
  END IF;

  v_cut_day := (date_trunc('day', LEAST(v_through, COALESCE(p_to, v_through)) AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')::date;
  v_min_day := public.leaderboard_pricing_min_history_day(v_cut_day);
  IF v_min_day IS NULL OR v_cut_day <= v_min_day THEN
    RETURN jsonb_build_object('advanced', 0, 'incomplete_days', 0, 'days', '[]'::jsonb);
  END IF;

  v_from_day := GREATEST(
    COALESCE((p_from AT TIME ZONE 'UTC')::date, v_min_day),
    v_min_day
  );
  IF v_cut_day <= v_from_day THEN
    RETURN jsonb_build_object('advanced', 0, 'incomplete_days', 0, 'days', '[]'::jsonb);
  END IF;

  FOR v_day IN
    WITH candidates AS (
      SELECT d::date AS day,
        CASE
          WHEN m.coverage_status = 'stale' THEN 0
          WHEN m.day IS NULL THEN 1
          ELSE 2
        END AS prio
      FROM generate_series(v_from_day, (v_cut_day - 1), interval '1 day') d
      LEFT JOIN public.tokentracker_leaderboard_pricing_meta_v1 m ON m.day = d::date
      WHERE m.day IS NULL OR m.coverage_status = 'stale'
    )
    SELECT day FROM candidates
    ORDER BY prio ASC, day ASC
    LIMIT v_limit
  LOOP
    v_res := public.leaderboard_pricing_daily_rebuild_v1(v_day, (v_day + 1));
    v_advanced := v_advanced + COALESCE((v_res->>'rebuilt_days')::integer, 0);
    v_incomplete := v_incomplete + COALESCE((v_res->>'incomplete_days')::integer, 0);
    v_days := array_append(v_days, v_day);
  END LOOP;

  RETURN jsonb_build_object(
    'advanced', v_advanced,
    'incomplete_days', v_incomplete,
    'days', to_jsonb(v_days)
  );
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_pricing_daily_advance_v1(timestamptz, timestamptz, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_pricing_daily_advance_v1(timestamptz, timestamptz, integer)
  TO service_role, project_admin;

-- Combined historical + live pricing components with:
--   * effective history start (no 1970-01-01 false gap on total)
--   * non-midnight p_from / p_to handling
--   * v_through IS NULL live fallback
--   * p_from > v_through live bound clamping (GREATEST(v_cut, p_from))
--   * optional p_sources filter while keeping full-day coverage gate
DROP FUNCTION IF EXISTS public.leaderboard_pricing_components_combined_v1(timestamptz, timestamptz, uuid, uuid);

CREATE OR REPLACE FUNCTION public.leaderboard_pricing_components_combined_v1(
  p_from timestamptz,
  p_to timestamptz,
  p_user_from uuid DEFAULT NULL,
  p_user_to uuid DEFAULT NULL,
  p_sources text[] DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO '120s'
AS $func$
DECLARE
  v_through timestamptz;
  v_cut timestamptz;
  v_cut_day date;
  v_p_from_aligned boolean;
  v_hist_from_day date;
  v_min_day date;
  v_check_from_day date;
  v_missing date;
  v_missing_status text;
  v_head_to timestamptz;
  v_result jsonb;
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_to <= p_from THEN
    RETURN '[]'::jsonb;
  END IF;

  IF to_regclass('public.tokentracker_leaderboard_rollup_meta_v2') IS NOT NULL THEN
    EXECUTE 'SELECT m.through FROM public.tokentracker_leaderboard_rollup_meta_v2 m WHERE m.id = 1'
      INTO v_through;
  END IF;

  IF v_through IS NOT NULL THEN
    v_cut := date_trunc('day', LEAST(v_through, p_to) AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
    v_cut_day := (v_cut AT TIME ZONE 'UTC')::date;
    v_p_from_aligned := (p_from = date_trunc('day', p_from AT TIME ZONE 'UTC') AT TIME ZONE 'UTC');
    v_hist_from_day := CASE
      WHEN v_p_from_aligned THEN (p_from AT TIME ZONE 'UTC')::date
      ELSE ((p_from AT TIME ZONE 'UTC')::date + 1)
    END;
  END IF;

  IF v_through IS NOT NULL AND v_cut_day > v_hist_from_day THEN
    v_min_day := public.leaderboard_pricing_min_history_day(v_cut_day);
    v_check_from_day := GREATEST(v_hist_from_day, COALESCE(v_min_day, v_cut_day));

    IF v_check_from_day < v_cut_day THEN
      SELECT d::date, m.coverage_status
      INTO v_missing, v_missing_status
      FROM generate_series(v_check_from_day, (v_cut_day - 1), interval '1 day') d
      LEFT JOIN public.tokentracker_leaderboard_pricing_meta_v1 m ON m.day = d::date
      WHERE m.day IS NULL OR m.coverage_status NOT IN ('complete', 'canonical_empty')
      ORDER BY d::date ASC
      LIMIT 1;
      IF v_missing IS NOT NULL THEN
        RAISE EXCEPTION 'leaderboard pricing coverage gap for day % (status %)',
          v_missing, COALESCE(v_missing_status, 'missing');
      END IF;
    END IF;

    v_head_to := LEAST(p_to, (v_hist_from_day::timestamp AT TIME ZONE 'UTC'));

    WITH hist AS (
      SELECT user_id, device_id, source, model, pricing_tier, fold_class,
        total_tokens, input_tokens, output_tokens, cached_input_tokens,
        cache_creation_input_tokens, reasoning_output_tokens,
        cache_observed_input_tokens, eligible_fold_input_tokens,
        reported_cost_usd, unreported_total_tokens, unreported_input_tokens,
        unreported_output_tokens, unreported_cached_input_tokens,
        unreported_cache_creation_input_tokens, unreported_reasoning_output_tokens,
        conversations, credits, cost_cny
      FROM public.tokentracker_leaderboard_pricing_daily_v1
      WHERE day >= v_hist_from_day AND day < v_cut_day
        AND (p_user_from IS NULL OR user_id >= p_user_from)
        AND (p_user_to IS NULL OR user_id < p_user_to)
        AND (p_sources IS NULL OR source = ANY(p_sources))
    ), live_raw AS (
      SELECT k.*
      FROM public.leaderboard_canonical_hourly(p_from, v_head_to, p_user_from, p_user_to) k
      WHERE NOT v_p_from_aligned
        AND v_head_to > p_from
        AND (p_user_from IS NULL OR k.user_id >= p_user_from)
        AND (p_user_to IS NULL OR k.user_id < p_user_to)
        AND (p_sources IS NULL OR k.source = ANY(p_sources))
      UNION ALL
      SELECT k.*
      FROM public.leaderboard_canonical_hourly(v_cut, p_to, p_user_from, p_user_to) k
      WHERE p_to > v_cut
        AND (p_user_from IS NULL OR k.user_id >= p_user_from)
        AND (p_user_to IS NULL OR k.user_id < p_user_to)
        AND (p_sources IS NULL OR k.source = ANY(p_sources))
    ), live AS (
      SELECT
        k.user_id, k.device_id, k.source, k.model,
        public.leaderboard_pricing_tier(k.model, k.hour_start) AS pricing_tier,
        CASE
          WHEN k.cache_observed_input_tokens >=
            0.5 * (k.input_tokens + k.cached_input_tokens + k.cache_creation_input_tokens)
          THEN 'measured' ELSE 'unmeasured'
        END AS fold_class,
        CASE
          WHEN (k.input_tokens + k.cached_input_tokens + k.cache_creation_input_tokens) <= 0
            OR k.cache_observed_input_tokens >=
              0.5 * (k.input_tokens + k.cached_input_tokens + k.cache_creation_input_tokens)
          THEN 0
          ELSE GREATEST(0, LEAST(
            (k.input_tokens + k.cached_input_tokens + k.cache_creation_input_tokens)
              - k.cache_observed_input_tokens,
            k.input_tokens
          ))
        END AS eligible_fold_input_tokens,
        k.total_tokens, k.input_tokens, k.output_tokens, k.cached_input_tokens,
        k.cache_creation_input_tokens, k.reasoning_output_tokens,
        k.cache_observed_input_tokens, k.total_cost_usd,
        k.conversations, k.credits, k.cost_cny
      FROM live_raw k
    ), live_g AS (
      SELECT
        user_id, device_id, source, model, pricing_tier, fold_class,
        SUM(total_tokens)::bigint AS total_tokens,
        SUM(input_tokens)::bigint AS input_tokens,
        SUM(output_tokens)::bigint AS output_tokens,
        SUM(cached_input_tokens)::bigint AS cached_input_tokens,
        SUM(cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
        SUM(reasoning_output_tokens)::bigint AS reasoning_output_tokens,
        SUM(cache_observed_input_tokens)::bigint AS cache_observed_input_tokens,
        SUM(eligible_fold_input_tokens)::bigint AS eligible_fold_input_tokens,
        SUM(total_cost_usd) FILTER (WHERE total_cost_usd > 0) AS reported_cost_usd,
        SUM(total_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_total_tokens,
        SUM(input_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_input_tokens,
        SUM(output_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_output_tokens,
        SUM(cached_input_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_cached_input_tokens,
        SUM(cache_creation_input_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_cache_creation_input_tokens,
        SUM(reasoning_output_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_reasoning_output_tokens,
        SUM(conversations)::bigint AS conversations,
        SUM(credits) AS credits,
        SUM(cost_cny) AS cost_cny
      FROM live
      GROUP BY user_id, device_id, source, model, pricing_tier, fold_class
    ), u AS (
      SELECT * FROM hist
      UNION ALL
      SELECT * FROM live_g
    )
    SELECT COALESCE(jsonb_agg(to_jsonb(g) ORDER BY user_id, device_id, source, model, pricing_tier, fold_class), '[]'::jsonb)
    INTO v_result
    FROM (
      SELECT user_id, device_id, source, model, pricing_tier, fold_class,
        SUM(total_tokens)::bigint AS total_tokens,
        SUM(input_tokens)::bigint AS input_tokens,
        SUM(output_tokens)::bigint AS output_tokens,
        SUM(cached_input_tokens)::bigint AS cached_input_tokens,
        SUM(cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
        SUM(reasoning_output_tokens)::bigint AS reasoning_output_tokens,
        SUM(cache_observed_input_tokens)::bigint AS cache_observed_input_tokens,
        SUM(eligible_fold_input_tokens)::bigint AS eligible_fold_input_tokens,
        COALESCE(SUM(reported_cost_usd), 0) AS reported_cost_usd,
        COALESCE(SUM(unreported_total_tokens), 0)::bigint AS unreported_total_tokens,
        COALESCE(SUM(unreported_input_tokens), 0)::bigint AS unreported_input_tokens,
        COALESCE(SUM(unreported_output_tokens), 0)::bigint AS unreported_output_tokens,
        COALESCE(SUM(unreported_cached_input_tokens), 0)::bigint AS unreported_cached_input_tokens,
        COALESCE(SUM(unreported_cache_creation_input_tokens), 0)::bigint AS unreported_cache_creation_input_tokens,
        COALESCE(SUM(unreported_reasoning_output_tokens), 0)::bigint AS unreported_reasoning_output_tokens,
        SUM(conversations)::bigint AS conversations,
        SUM(credits) AS credits,
        SUM(cost_cny) AS cost_cny
      FROM u
      GROUP BY user_id, device_id, source, model, pricing_tier, fold_class
    ) g;
    RETURN COALESCE(v_result, '[]'::jsonb);
  END IF;

  -- Fallback when rollup meta is uninitialized OR requested range contains no
  -- closed historical days (e.g. p_from >= through or partial single day).
  WITH live AS (
    SELECT
      k.user_id, k.device_id, k.source, k.model,
      public.leaderboard_pricing_tier(k.model, k.hour_start) AS pricing_tier,
      CASE
        WHEN k.cache_observed_input_tokens >=
          0.5 * (k.input_tokens + k.cached_input_tokens + k.cache_creation_input_tokens)
        THEN 'measured' ELSE 'unmeasured'
      END AS fold_class,
      CASE
        WHEN (k.input_tokens + k.cached_input_tokens + k.cache_creation_input_tokens) <= 0
          OR k.cache_observed_input_tokens >=
            0.5 * (k.input_tokens + k.cached_input_tokens + k.cache_creation_input_tokens)
        THEN 0
        ELSE GREATEST(0, LEAST(
          (k.input_tokens + k.cached_input_tokens + k.cache_creation_input_tokens)
            - k.cache_observed_input_tokens,
          k.input_tokens
        ))
      END AS eligible_fold_input_tokens,
      k.total_tokens, k.input_tokens, k.output_tokens, k.cached_input_tokens,
      k.cache_creation_input_tokens, k.reasoning_output_tokens,
      k.cache_observed_input_tokens, k.total_cost_usd,
      k.conversations, k.credits, k.cost_cny
    FROM public.leaderboard_canonical_hourly(p_from, p_to, p_user_from, p_user_to) k
    WHERE (p_user_from IS NULL OR k.user_id >= p_user_from)
      AND (p_user_to IS NULL OR k.user_id < p_user_to)
      AND (p_sources IS NULL OR k.source = ANY(p_sources))
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(g) ORDER BY user_id, device_id, source, model, pricing_tier, fold_class), '[]'::jsonb)
  INTO v_result
  FROM (
    SELECT
      user_id, device_id, source, model, pricing_tier, fold_class,
      SUM(total_tokens)::bigint AS total_tokens,
      SUM(input_tokens)::bigint AS input_tokens,
      SUM(output_tokens)::bigint AS output_tokens,
      SUM(cached_input_tokens)::bigint AS cached_input_tokens,
      SUM(cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
      SUM(reasoning_output_tokens)::bigint AS reasoning_output_tokens,
      SUM(cache_observed_input_tokens)::bigint AS cache_observed_input_tokens,
      SUM(eligible_fold_input_tokens)::bigint AS eligible_fold_input_tokens,
      COALESCE(SUM(total_cost_usd) FILTER (WHERE total_cost_usd > 0), 0) AS reported_cost_usd,
      COALESCE(SUM(total_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_total_tokens,
      COALESCE(SUM(input_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_input_tokens,
      COALESCE(SUM(output_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_output_tokens,
      COALESCE(SUM(cached_input_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_cached_input_tokens,
      COALESCE(SUM(cache_creation_input_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_cache_creation_input_tokens,
      COALESCE(SUM(reasoning_output_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_reasoning_output_tokens,
      SUM(conversations)::bigint AS conversations,
      SUM(credits) AS credits,
      SUM(cost_cny) AS cost_cny
    FROM live
    GROUP BY user_id, device_id, source, model, pricing_tier, fold_class
  ) g;
  RETURN COALESCE(v_result, '[]'::jsonb);
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_pricing_components_combined_v1(timestamptz, timestamptz, uuid, uuid, text[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_pricing_components_combined_v1(timestamptz, timestamptz, uuid, uuid, text[])
  TO service_role, project_admin;

-- Wire refresh's TRAE and reported-cost component RPCs through the combined
-- historical + live reader so refresh actually consumes historical pricing
-- components and enforces coverage gaps.
CREATE OR REPLACE FUNCTION public.leaderboard_trae_pricing_components(
  p_from timestamptz,
  p_to timestamptz,
  p_user_from uuid DEFAULT NULL,
  p_user_to uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO '120s'
AS $func$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'user_id', e->'user_id',
    'device_id', e->'device_id',
    'source', e->'source',
    'model', e->'model',
    'pricing_tier', e->'pricing_tier',
    'fold_class', e->'fold_class',
    'total_tokens', e->'total_tokens',
    'input_tokens', e->'input_tokens',
    'output_tokens', e->'output_tokens',
    'cached_input_tokens', e->'cached_input_tokens',
    'cache_creation_input_tokens', e->'cache_creation_input_tokens',
    'reasoning_output_tokens', e->'reasoning_output_tokens',
    'cache_observed_input_tokens', e->'cache_observed_input_tokens',
    'eligible_fold_input_tokens', e->'eligible_fold_input_tokens',
    'total_cost_usd', COALESCE(e->'reported_cost_usd', '0'::jsonb),
    'conversations', e->'conversations',
    'credits', e->'credits',
    'cost_cny', e->'cost_cny'
  )), '[]'::jsonb)
  FROM jsonb_array_elements(
    public.leaderboard_pricing_components_combined_v1(
      p_from, p_to, p_user_from, p_user_to, ARRAY['trae', 'trae-cn']::text[]
    )
  ) e
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_trae_pricing_components(timestamptz, timestamptz, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_trae_pricing_components(timestamptz, timestamptz, uuid, uuid)
  TO service_role, project_admin;

CREATE OR REPLACE FUNCTION public.leaderboard_reported_cost_components(
  p_from timestamptz,
  p_to timestamptz,
  p_user_from uuid DEFAULT NULL,
  p_user_to uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO '120s'
AS $func$
  WITH rows AS (
    SELECT
      NULLIF(e->>'user_id', '')::uuid AS user_id,
      NULLIF(e->>'device_id', '')::uuid AS device_id,
      e->>'source' AS source,
      e->>'model' AS model,
      e->>'pricing_tier' AS pricing_tier,
      COALESCE((e->>'reported_cost_usd')::numeric, 0) AS reported_cost_usd,
      COALESCE((e->>'unreported_total_tokens')::bigint, 0) AS unreported_total_tokens,
      COALESCE((e->>'unreported_input_tokens')::bigint, 0) AS unreported_input_tokens,
      COALESCE((e->>'unreported_output_tokens')::bigint, 0) AS unreported_output_tokens,
      COALESCE((e->>'unreported_cached_input_tokens')::bigint, 0) AS unreported_cached_input_tokens,
      COALESCE((e->>'unreported_cache_creation_input_tokens')::bigint, 0) AS unreported_cache_creation_input_tokens,
      COALESCE((e->>'unreported_reasoning_output_tokens')::bigint, 0) AS unreported_reasoning_output_tokens
    FROM jsonb_array_elements(
      public.leaderboard_pricing_components_combined_v1(
        p_from, p_to, p_user_from, p_user_to, ARRAY['grok', 'cline', 'qoder']::text[]
      )
    ) e
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(g) ORDER BY user_id, device_id, source, model, pricing_tier), '[]'::jsonb)
  FROM (
    SELECT
      user_id, device_id, source, model, pricing_tier,
      SUM(reported_cost_usd) AS reported_cost_usd,
      SUM(unreported_total_tokens)::bigint AS unreported_total_tokens,
      SUM(unreported_input_tokens)::bigint AS unreported_input_tokens,
      SUM(unreported_output_tokens)::bigint AS unreported_output_tokens,
      SUM(unreported_cached_input_tokens)::bigint AS unreported_cached_input_tokens,
      SUM(unreported_cache_creation_input_tokens)::bigint AS unreported_cache_creation_input_tokens,
      SUM(unreported_reasoning_output_tokens)::bigint AS unreported_reasoning_output_tokens
    FROM rows
    GROUP BY user_id, device_id, source, model, pricing_tier
    HAVING SUM(reported_cost_usd) > 0 OR SUM(unreported_total_tokens) > 0
  ) g
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_reported_cost_components(timestamptz, timestamptz, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_reported_cost_components(timestamptz, timestamptz, uuid, uuid)
  TO service_role, project_admin;

NOTIFY pgrst, 'reload schema';
