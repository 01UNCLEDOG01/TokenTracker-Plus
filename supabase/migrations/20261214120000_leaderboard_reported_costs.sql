-- W6-A0 / L01: leaderboard authoritative reported-cost components.
--
-- The account endpoints already split positive reported cost from unreported
-- token rows. The leaderboard refresh was still calling computeRowCost on a
-- mixed aggregate dim, so a dim containing one reported row could erase the
-- legitimate estimate for its unreported rows. This keeps the two parts
-- separate until the price module runs.

CREATE OR REPLACE FUNCTION public.leaderboard_reported_cost_components(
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
      k.total_tokens, k.input_tokens, k.output_tokens,
      k.cached_input_tokens, k.cache_creation_input_tokens,
      k.reasoning_output_tokens, k.total_cost_usd
    FROM public.leaderboard_canonical_hourly(p_from, p_to, p_user_from, p_user_to) k
    WHERE k.source IN ('grok', 'cline', 'qoder')
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(g) ORDER BY user_id, device_id, source, model, pricing_tier), '[]'::jsonb)
  FROM (
    SELECT
      user_id, device_id, source, model, pricing_tier,
      SUM(total_cost_usd) FILTER (WHERE total_cost_usd > 0) AS reported_cost_usd,
      SUM(total_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_total_tokens,
      SUM(input_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_input_tokens,
      SUM(output_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_output_tokens,
      SUM(cached_input_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_cached_input_tokens,
      SUM(cache_creation_input_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_cache_creation_input_tokens,
      SUM(reasoning_output_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_reasoning_output_tokens
    FROM c
    GROUP BY user_id, device_id, source, model, pricing_tier
    HAVING SUM(total_cost_usd) FILTER (WHERE total_cost_usd > 0) > 0
        OR SUM(total_tokens) FILTER (WHERE total_cost_usd <= 0) > 0
  ) g
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_reported_cost_components(timestamptz, timestamptz, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_reported_cost_components(timestamptz, timestamptz, uuid, uuid)
  TO service_role, project_admin;

NOTIFY pgrst, 'reload schema';
