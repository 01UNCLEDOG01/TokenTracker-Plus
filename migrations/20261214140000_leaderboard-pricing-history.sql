-- W6-B/C: additive historical pricing components.
--
-- The legacy daily rollup stores only six token columns and no pricing tier or
-- eligible component, so it cannot be re-priced after a cache-evidence or
-- price change. This candidate keeps a separate, additive daily component
-- table keyed by the canonical row dimensions. It stores no final USD estimate:
-- reported cost and unreported token parts stay separate for the price module.

CREATE TABLE IF NOT EXISTS public.tokentracker_leaderboard_pricing_daily_v1 (
  user_id uuid NOT NULL,
  device_id uuid NOT NULL,
  day date NOT NULL,
  source text NOT NULL,
  model text NOT NULL,
  pricing_tier text NOT NULL,
  fold_class text NOT NULL,
  total_tokens bigint NOT NULL DEFAULT 0,
  input_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  cached_input_tokens bigint NOT NULL DEFAULT 0,
  cache_creation_input_tokens bigint NOT NULL DEFAULT 0,
  reasoning_output_tokens bigint NOT NULL DEFAULT 0,
  cache_observed_input_tokens bigint NOT NULL DEFAULT 0,
  eligible_fold_input_tokens bigint NOT NULL DEFAULT 0,
  reported_cost_usd numeric NOT NULL DEFAULT 0,
  unreported_total_tokens bigint NOT NULL DEFAULT 0,
  unreported_input_tokens bigint NOT NULL DEFAULT 0,
  unreported_output_tokens bigint NOT NULL DEFAULT 0,
  unreported_cached_input_tokens bigint NOT NULL DEFAULT 0,
  unreported_cache_creation_input_tokens bigint NOT NULL DEFAULT 0,
  unreported_reasoning_output_tokens bigint NOT NULL DEFAULT 0,
  conversations bigint NOT NULL DEFAULT 0,
  credits numeric NOT NULL DEFAULT 0,
  cost_cny numeric NOT NULL DEFAULT 0,
  coverage_status text NOT NULL DEFAULT 'complete',
  data_version text NOT NULL DEFAULT 'canonical-v1',
  rebuilt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id, device_id, day, source, model, pricing_tier, fold_class)
);

CREATE TABLE IF NOT EXISTS public.tokentracker_leaderboard_pricing_meta_v1 (
  day date PRIMARY KEY,
  coverage_status text NOT NULL,
  row_count integer NOT NULL DEFAULT 0,
  rebuilt_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE public.tokentracker_leaderboard_pricing_daily_v1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tokentracker_leaderboard_pricing_meta_v1 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tokentracker_leaderboard_pricing_daily_v1 FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.tokentracker_leaderboard_pricing_meta_v1 FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.tokentracker_leaderboard_pricing_daily_v1 TO project_admin, service_role;
GRANT ALL ON public.tokentracker_leaderboard_pricing_meta_v1 TO project_admin, service_role;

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
BEGIN
  IF p_to_day <= p_from_day THEN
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
    INSERT INTO public.tokentracker_leaderboard_pricing_meta_v1
      (day, coverage_status, row_count, rebuilt_at)
    VALUES (v_day, CASE WHEN v_rows > 0 THEN 'complete' ELSE 'canonical_empty' END, v_rows, clock_timestamp())
    ON CONFLICT (day) DO UPDATE SET
      coverage_status = EXCLUDED.coverage_status,
      row_count = EXCLUDED.row_count,
      rebuilt_at = EXCLUDED.rebuilt_at;
    v_day := v_day + 1;
  END LOOP;
  RETURN jsonb_build_object('from_day', p_from_day, 'to_day', p_to_day);
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_pricing_daily_rebuild_v1(date, date)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_pricing_daily_rebuild_v1(date, date)
  TO service_role, project_admin;

-- Combined read: historical components [from, through) + live canonical
-- [through, to). Raises on a missing rebuilt day instead of publishing a
-- silently incomplete amount.
CREATE OR REPLACE FUNCTION public.leaderboard_pricing_components_combined_v1(
  p_from timestamptz,
  p_to timestamptz,
  p_user_from uuid DEFAULT NULL,
  p_user_to uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO '120s'
AS $func$
DECLARE
  v_through timestamptz;
  v_from_day date := (p_from AT TIME ZONE 'UTC')::date;
  v_cut timestamptz;
  v_cut_day date;
  v_missing date;
  v_result jsonb;
BEGIN
  SELECT m.through INTO v_through
  FROM public.tokentracker_leaderboard_rollup_meta_v2 m WHERE m.id = 1;
  IF v_through IS NULL THEN
    RAISE EXCEPTION 'leaderboard v2 rollup is not initialized';
  END IF;
  v_cut := date_trunc('day', LEAST(v_through, p_to) AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_cut_day := (v_cut AT TIME ZONE 'UTC')::date;

  SELECT d::date INTO v_missing
  FROM generate_series(v_from_day, (v_cut_day - 1), interval '1 day') d
  WHERE NOT EXISTS (
    SELECT 1 FROM public.tokentracker_leaderboard_pricing_meta_v1 m
    WHERE m.day = d::date AND m.coverage_status IN ('complete', 'canonical_empty')
  )
  LIMIT 1;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'leaderboard pricing coverage gap for day %', v_missing;
  END IF;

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
    WHERE day >= v_from_day AND day < v_cut_day
      AND (p_user_from IS NULL OR user_id >= p_user_from)
      AND (p_user_to IS NULL OR user_id < p_user_to)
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
    FROM public.leaderboard_canonical_hourly(v_cut, p_to, p_user_from, p_user_to) k
    WHERE (p_user_from IS NULL OR k.user_id >= p_user_from)
      AND (p_user_to IS NULL OR k.user_id < p_user_to)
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
      SUM(reported_cost_usd) AS reported_cost_usd,
      SUM(unreported_total_tokens)::bigint AS unreported_total_tokens,
      SUM(unreported_input_tokens)::bigint AS unreported_input_tokens,
      SUM(unreported_output_tokens)::bigint AS unreported_output_tokens,
      SUM(unreported_cached_input_tokens)::bigint AS unreported_cached_input_tokens,
      SUM(unreported_cache_creation_input_tokens)::bigint AS unreported_cache_creation_input_tokens,
      SUM(unreported_reasoning_output_tokens)::bigint AS unreported_reasoning_output_tokens,
      SUM(conversations)::bigint AS conversations,
      SUM(credits) AS credits,
      SUM(cost_cny) AS cost_cny
    FROM u
    GROUP BY user_id, device_id, source, model, pricing_tier, fold_class
  ) g;
  RETURN COALESCE(v_result, '[]'::jsonb);
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_pricing_components_combined_v1(timestamptz, timestamptz, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_pricing_components_combined_v1(timestamptz, timestamptz, uuid, uuid)
  TO service_role, project_admin;

NOTIFY pgrst, 'reload schema';
