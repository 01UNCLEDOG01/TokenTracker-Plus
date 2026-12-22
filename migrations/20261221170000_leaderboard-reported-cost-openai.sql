-- TT-OAI-V5 R3 W01-B (P0): the account-level leaderboard row lost the OpenAI
-- official-supplement money.
--
-- Observed 2026-12-21 (snapshot generated_at 13:23:05Z, user 779f97f0…):
--   account row            $9,439.58
--   device rows            $15,308.31 (Windows) + $10,183.36 (Mac) = $25,491.67
--   device sum − account   $16,052.09  == the 35-row OpenAI supplement total
--
-- Root cause: the account rollup RPCs (leaderboard_usage_grouped and
-- leaderboard_usage_grouped_total_shard) do not project
-- tokentracker_hourly.total_cost_usd, so the compact wire's money slot is
-- null for account rows. Edge computeRowCost() prices `source = 'openai'`
-- only from that carried money; without it the sentinel model "OpenAI" has
-- no rate-table entry and the row bills at $0. The device path
-- (leaderboard_usage_compact_by_device) carries the money from hourly and was
-- correct — hence account < sum(devices) by exactly the supplement total.
--
-- Fix: fold `openai` into leaderboard_reported_cost_components beside the
-- authoritative sources (grok / cline / qoder). The account path then reads
-- the same reported money the device path already carries. Only the
-- p_sources list changes; the split columns already describe openai rows
-- correctly (their token columns are reported, unreported_* is 0).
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
      COALESCE((e->>'total_tokens')::bigint, 0) AS total_tokens,
      COALESCE((e->>'input_tokens')::bigint, 0) AS input_tokens,
      COALESCE((e->>'output_tokens')::bigint, 0) AS output_tokens,
      COALESCE((e->>'cached_input_tokens')::bigint, 0) AS cached_input_tokens,
      COALESCE((e->>'cache_creation_input_tokens')::bigint, 0) AS cache_creation_input_tokens,
      COALESCE((e->>'reasoning_output_tokens')::bigint, 0) AS reasoning_output_tokens,
      COALESCE((e->>'reported_cost_usd')::numeric, 0) AS reported_cost_usd,
      COALESCE((e->>'unreported_total_tokens')::bigint, 0) AS unreported_total_tokens,
      COALESCE((e->>'unreported_input_tokens')::bigint, 0) AS unreported_input_tokens,
      COALESCE((e->>'unreported_output_tokens')::bigint, 0) AS unreported_output_tokens,
      COALESCE((e->>'unreported_cached_input_tokens')::bigint, 0) AS unreported_cached_input_tokens,
      COALESCE((e->>'unreported_cache_creation_input_tokens')::bigint, 0) AS unreported_cache_creation_input_tokens,
      COALESCE((e->>'unreported_reasoning_output_tokens')::bigint, 0) AS unreported_reasoning_output_tokens
    FROM jsonb_array_elements(
      public.leaderboard_pricing_components_combined_v1(
        p_from, p_to, p_user_from, p_user_to,
        ARRAY['grok', 'cline', 'qoder', 'openai']::text[]
      )
    ) e
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(g) ORDER BY user_id, device_id, source, model, pricing_tier), '[]'::jsonb)
  FROM (
    SELECT
      user_id, device_id, source, model, pricing_tier,
      SUM(reported_cost_usd) AS reported_cost_usd,
      GREATEST(0, SUM(total_tokens) - SUM(unreported_total_tokens))::bigint AS reported_total_tokens,
      GREATEST(0, SUM(input_tokens) - SUM(unreported_input_tokens))::bigint AS reported_input_tokens,
      GREATEST(0, SUM(output_tokens) - SUM(unreported_output_tokens))::bigint AS reported_output_tokens,
      GREATEST(0, SUM(cached_input_tokens) - SUM(unreported_cached_input_tokens))::bigint AS reported_cached_input_tokens,
      GREATEST(0, SUM(cache_creation_input_tokens) - SUM(unreported_cache_creation_input_tokens))::bigint AS reported_cache_creation_input_tokens,
      GREATEST(0, SUM(reasoning_output_tokens) - SUM(unreported_reasoning_output_tokens))::bigint AS reported_reasoning_output_tokens,
      SUM(unreported_total_tokens)::bigint AS unreported_total_tokens,
      SUM(unreported_input_tokens)::bigint AS unreported_input_tokens,
      SUM(unreported_output_tokens)::bigint AS unreported_output_tokens,
      SUM(unreported_cached_input_tokens)::bigint AS unreported_cached_input_tokens,
      SUM(unreported_cache_creation_input_tokens)::bigint AS unreported_cache_creation_input_tokens,
      SUM(unreported_reasoning_output_tokens)::bigint AS unreported_reasoning_output_tokens
    FROM rows
    GROUP BY user_id, device_id, source, model, pricing_tier
    HAVING SUM(reported_cost_usd) > 0 OR SUM(total_tokens) > 0 OR SUM(unreported_total_tokens) > 0
  ) g
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_reported_cost_components(timestamptz, timestamptz, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_reported_cost_components(timestamptz, timestamptz, uuid, uuid)
  TO service_role, project_admin;

NOTIFY pgrst, 'reload schema';