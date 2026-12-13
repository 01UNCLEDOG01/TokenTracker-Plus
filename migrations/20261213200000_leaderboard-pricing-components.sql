-- TT-LB-02 W5: TRAE pricing components at the canonical-row granularity.
--
-- The 50% fold threshold is per-row, so aggregating all tokens and folding once
-- is wrong. This function classifies each canonical row BEFORE aggregation:
--   measured   : cache_observed >= 50% of the input side -> no fold
--   unmeasured : below 50% -> fold applies
-- For a fixed (user, device, source, model, pricing tier), foldTraeRowCost is
-- linear in the unmeasured input volume; keeping the two classes separate lets
-- the Edge sum exact folded costs without shipping raw hourly rows.
--
-- credits/cost_cny stay independent and are never added to total_cost_usd.

CREATE OR REPLACE FUNCTION public.leaderboard_trae_pricing_components(
  p_from timestamptz,
  p_to timestamptz,
  p_user_from uuid DEFAULT NULL,
  p_user_to uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO '25s'
SET work_mem TO '32MB'
AS $func$
  WITH c AS (
    SELECT
      k.user_id, k.device_id, k.source, k.model, k.hour_start,
      public.leaderboard_pricing_tier(k.model, k.hour_start) AS pricing_tier,
      CASE
        WHEN k.cache_observed_input_tokens >=
          0.5 * (k.input_tokens + k.cached_input_tokens + k.cache_creation_input_tokens)
        THEN 'measured' ELSE 'unmeasured'
      END AS fold_class,
      -- R01: precompute the per-row eligible unmeasured input. The aggregate
      -- must SUM this value; re-running LEAST(inputSide-observed, input) after
      -- grouping is a second nonlinearity and over-folds cache-creation rows.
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
    FROM public.leaderboard_canonical_hourly(p_from, p_to, p_user_from, p_user_to) k
    WHERE k.source IN ('trae', 'trae-cn')
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(g)), '[]'::jsonb)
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
      SUM(total_cost_usd) AS total_cost_usd,
      SUM(conversations)::bigint AS conversations,
      SUM(credits) AS credits,
      SUM(cost_cny) AS cost_cny
    FROM c
    GROUP BY user_id, device_id, source, model, pricing_tier, fold_class
  ) g
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_trae_pricing_components(timestamptz, timestamptz, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_trae_pricing_components(timestamptz, timestamptz, uuid, uuid)
  TO project_admin;

NOTIFY pgrst, 'reload schema';
