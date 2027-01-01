-- Dated list prices (e.g. Gemini 3.8 Flash doubles on 2027-01-01) are priced
-- per usage day. A leaderboard window that straddles a price boundary folds
-- its days together before the edge sees them, so the edge cannot tell how
-- many tokens fell on/after the boundary; the all-time leaderboard rollup has
-- no day dimension at all. These two read-only RPCs return the usage that
-- falls on/after a boundary (a UTC-day-aligned timestamp) for a small set of
-- model-name substrings, so the edge can add the dated surcharge to its base
-- (pre-change) estimate without re-scanning all history:
--   * closed days come from tokentracker_leaderboard_rollup_daily_v2, which
--     keeps `day`, `pricing_tier` and the canonical per-day totals;
--   * the live tail (the day in progress) comes from
--     leaderboard_canonical_hourly, the same source as the total shard and
--     the daily rollup.
-- p_model_patterns are coarse lower-case substrings only (the edge re-filters
-- with its own dated-price key), never a pricing table.

-- The rollup primary key leads with user_id, so the day-range slice below
-- would otherwise seq-scan every closed day. Small, additive, idempotent.
-- Guarded because the self-host base install runs before the leaderboard
-- refresh RPC bundle creates the rollup table; there the index is optional.
DO $dated_idx$
BEGIN
  IF to_regclass('public.tokentracker_leaderboard_rollup_daily_v2') IS NOT NULL THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS tokentracker_leaderboard_rollup_daily_v2_day_idx'
      || ' ON public.tokentracker_leaderboard_rollup_daily_v2 (day)';
  END IF;
END;
$dated_idx$;

CREATE OR REPLACE FUNCTION public.leaderboard_usage_grouped_dated_since(
  p_from timestamptz,
  p_to timestamptz,
  p_model_patterns text[]
) RETURNS jsonb
LANGUAGE plpgsql STABLE
SET search_path TO public, pg_temp
SET work_mem TO '48MB'
SET hash_mem_multiplier TO '2'
SET statement_timeout TO '25s'
AS $func$
DECLARE
  v_through timestamptz;
  v_cut timestamptz;
  v_aligned boolean;
  v_patterns text[];
  v_result jsonb;
BEGIN
  SELECT ARRAY(
    SELECT DISTINCT lower(btrim(p))
    FROM unnest(COALESCE(p_model_patterns, ARRAY[]::text[])) AS p
    WHERE btrim(p) <> ''
  ) INTO v_patterns;

  IF COALESCE(array_length(v_patterns, 1), 0) = 0 OR p_from >= p_to THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT m.through INTO v_through
  FROM public.tokentracker_leaderboard_rollup_meta_v2 m
  WHERE m.id = 1;

  v_aligned := p_from = (date_trunc('day', p_from AT TIME ZONE 'UTC') AT TIME ZONE 'UTC');

  -- Rollup unavailable, or a p_from that is not UTC midnight (the day-bucketed
  -- rollup cannot be clipped inside a day): read canonical hourly from p_from.
  IF v_through IS NULL OR NOT v_aligned THEN
    SELECT COALESCE(jsonb_agg(to_jsonb(per_usm.*)), '[]'::jsonb)
    INTO v_result
    FROM (
      SELECT
        c.user_id, c.source, c.model,
        public.leaderboard_pricing_tier(c.model, c.hour_start) AS pricing_tier,
        SUM(c.total_tokens)::bigint AS total_tokens,
        SUM(c.input_tokens)::bigint AS input_tokens,
        SUM(c.output_tokens)::bigint AS output_tokens,
        SUM(c.cached_input_tokens)::bigint AS cached_input_tokens,
        SUM(c.cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
        SUM(c.reasoning_output_tokens)::bigint AS reasoning_output_tokens
      FROM public.leaderboard_canonical_hourly(p_from, p_to) c
      WHERE c.hour_start >= p_from
        AND EXISTS (
          SELECT 1 FROM unnest(v_patterns) AS pat
          WHERE strpos(lower(c.model), pat) > 0
        )
      GROUP BY c.user_id, c.source, c.model,
        public.leaderboard_pricing_tier(c.model, c.hour_start)
    ) per_usm;
    RETURN COALESCE(v_result, '[]'::jsonb);
  END IF;

  v_cut := date_trunc('day', LEAST(v_through, p_to) AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';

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
      FROM public.tokentracker_leaderboard_rollup_daily_v2 r
      WHERE r.day >= (p_from AT TIME ZONE 'UTC')::date
        AND r.day < (v_cut AT TIME ZONE 'UTC')::date
        AND EXISTS (
          SELECT 1 FROM unnest(v_patterns) AS pat
          WHERE strpos(lower(r.model), pat) > 0
        )

      UNION ALL

      SELECT
        c.user_id, c.source, c.model,
        public.leaderboard_pricing_tier(c.model, c.hour_start) AS pricing_tier,
        c.total_tokens, c.input_tokens, c.output_tokens,
        c.cached_input_tokens, c.cache_creation_input_tokens,
        c.reasoning_output_tokens
      FROM public.leaderboard_canonical_hourly(v_cut, p_to) c
      WHERE c.hour_start >= p_from
        AND EXISTS (
          SELECT 1 FROM unnest(v_patterns) AS pat
          WHERE strpos(lower(c.model), pat) > 0
        )
    ) u
    GROUP BY u.user_id, u.source, u.model, u.pricing_tier
  ) per_usm;

  RETURN COALESCE(v_result, '[]'::jsonb);
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_usage_grouped_dated_since(timestamptz, timestamptz, text[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_usage_grouped_dated_since(timestamptz, timestamptz, text[])
  TO service_role, project_admin;

CREATE OR REPLACE FUNCTION public.leaderboard_usage_compact_dated_since(
  p_from timestamptz,
  p_to timestamptz,
  p_model_patterns text[]
) RETURNS jsonb
LANGUAGE plpgsql STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO '25s'
AS $func$
BEGIN
  RETURN public.leaderboard_usage_pack(
    public.leaderboard_usage_grouped_dated_since(p_from, p_to, p_model_patterns)
  );
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_usage_compact_dated_since(timestamptz, timestamptz, text[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_usage_compact_dated_since(timestamptz, timestamptz, text[])
  TO service_role, project_admin;

-- Device rows never live in the daily rollup (it has no device dimension);
-- this is the canonical device read clipped to [p_from, p_to) and the model
-- patterns, still shardable by UUID range like leaderboard_usage_compact_by_device.
CREATE OR REPLACE FUNCTION public.leaderboard_usage_compact_by_device_dated_since(
  p_from timestamptz,
  p_to timestamptz,
  p_model_patterns text[],
  p_user_from uuid DEFAULT NULL,
  p_user_to uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO '60s'
AS $func$
BEGIN
  RETURN (
  WITH patterns AS (
    SELECT DISTINCT lower(btrim(p)) AS pat
    FROM unnest(COALESCE(p_model_patterns, ARRAY[]::text[])) AS p
    WHERE btrim(p) <> ''
  ), canon AS (
    SELECT
      c.user_id, c.device_id, d.device_name,
      c.source, c.model,
      c.total_tokens, c.input_tokens, c.output_tokens,
      c.cached_input_tokens, c.cache_creation_input_tokens,
      c.reasoning_output_tokens, c.total_cost_usd,
      public.leaderboard_pricing_tier(c.model, c.hour_start) AS pricing_tier
    FROM public.leaderboard_canonical_hourly(p_from, p_to, p_user_from, p_user_to) c
    JOIN public.tokentracker_devices d
      ON d.id = c.device_id AND d.revoked_at IS NULL
    WHERE c.hour_start >= p_from
      AND EXISTS (
        SELECT 1 FROM patterns pat
        WHERE strpos(lower(c.model), pat.pat) > 0
      )
  ), agg AS (
    SELECT user_id, device_id, MAX(device_name) AS device_name,
      source, model, pricing_tier,
      SUM(total_tokens)::bigint AS total_tokens,
      SUM(input_tokens)::bigint AS input_tokens,
      SUM(output_tokens)::bigint AS output_tokens,
      SUM(cached_input_tokens)::bigint AS cached_input_tokens,
      SUM(cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
      SUM(reasoning_output_tokens)::bigint AS reasoning_output_tokens,
      SUM(COALESCE(total_cost_usd, 0)) AS total_cost_usd
    FROM canon
    GROUP BY user_id, device_id, source, model, pricing_tier
  )
  SELECT public.leaderboard_usage_pack_device(COALESCE(jsonb_agg(to_jsonb(a)), '[]'::jsonb))
  FROM agg a
  );
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_usage_compact_by_device_dated_since(timestamptz, timestamptz, text[], uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_usage_compact_by_device_dated_since(timestamptz, timestamptz, text[], uuid, uuid)
  TO service_role, project_admin;

NOTIFY pgrst, 'reload schema';
