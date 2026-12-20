-- TT-OAI-V5 follow-up (KI-087): one reviewed definition for the account
-- reported-cost components RPC, and the cluster-scope pricing payload follows
-- the same contract.
--
-- Step 48 made account_reported_cost_components emit the reported_* /
-- unreported_* six-column token split for the authoritative sources
-- (grok / cline / qoder). The hosted database was later switched outside the
-- migration chain to the step-42 money-only shape plus `openai`, so that the
-- OpenAI official-supplement rows could carry the money the client estimated.
-- Edge code reading the token split then folded two days of one authoritative
-- model into a split-bearing entry with zeroed columns and failed the account
-- reads closed (2026-12-20).
--
-- This step restores the step-48 split for the authoritative sources and adds
-- the OpenAI official supplement as a money-only component, so both contracts
-- hold in one definition:
--   * grok / cline / qoder: reported_cost_usd and the reported_* /
--     unreported_* token split, unchanged from step 48. total_cost_usd repeats
--     the reported money so every row carries it under the same column.
--   * openai: total_cost_usd alone. The client's estimate is the only price
--     evidence, so there is no token split to reconcile; a bucket is reported
--     only when its positive money sums above zero.
--
-- account_pricing_payload_from_rows (step 50) feeds the account summary's
-- cluster / unowned scopes from the same canonical rows. Its `rep` CTE used
-- the step-48 source list only, so a cluster scope silently priced the OpenAI
-- supplement at 0 while the account scope counted it. Its `rep` CTE here gains
-- the same money-only union branch.
--
-- Signature, return type, owner-scoping checks and privileges are unchanged,
-- so CREATE OR REPLACE applies in place on every installed track, including
-- one still carrying the money-only definition.

CREATE OR REPLACE FUNCTION public.account_reported_cost_components(
  p_user_id uuid,
  p_device_id uuid,
  p_from timestamptz,
  p_to timestamptz,
  p_trunc text,
  p_tz text,
  p_offset_min integer
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path TO public, pg_temp
SET statement_timeout TO '25s'
AS $func$
DECLARE
  v_rows jsonb;
  v_result jsonb;
  v_tz text;
BEGIN
  IF p_trunc NOT IN ('hour', 'day', 'month') THEN
    RAISE EXCEPTION 'unsupported account cost bucket: %', p_trunc;
  END IF;
  IF coalesce(current_setting('request.jwt.claim.role', true), '') IN ('authenticated', 'anon')
     AND auth.uid() IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'account cost components are owner-scoped';
  END IF;
  IF p_device_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.tokentracker_devices d
    WHERE d.id = p_device_id AND d.user_id = p_user_id AND d.revoked_at IS NULL
  ) THEN
    RAISE EXCEPTION 'device does not belong to the requested account';
  END IF;
  IF p_tz IS NOT NULL AND p_tz <> ''
     AND EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = p_tz) THEN
    v_tz := p_tz;
  ELSE
    v_tz := NULL;
  END IF;

  SELECT COALESCE(jsonb_agg(to_jsonb(r)), '[]'::jsonb) INTO v_rows
  FROM public.account_usage_canonical_rows(
    p_user_id, public.account_usage_device_scope(p_user_id, p_device_id), p_from, p_to
  ) r;

  WITH h AS (
    SELECT
      (e->>'hour_start')::timestamptz AS hour_start,
      e->>'source' AS source,
      e->>'model' AS model,
      COALESCE((e->>'total_tokens')::bigint, 0) AS total_tokens,
      COALESCE((e->>'input_tokens')::bigint, 0) AS input_tokens,
      COALESCE((e->>'output_tokens')::bigint, 0) AS output_tokens,
      COALESCE((e->>'cached_input_tokens')::bigint, 0) AS cached_input_tokens,
      COALESCE((e->>'cache_creation_input_tokens')::bigint, 0) AS cache_creation_input_tokens,
      COALESCE((e->>'reasoning_output_tokens')::bigint, 0) AS reasoning_output_tokens,
      COALESCE((e->>'total_cost_usd')::numeric, 0) AS total_cost_usd
    FROM jsonb_array_elements(v_rows) e
  ), located AS (
    SELECT h.*,
      public.account_pricing_tier(h.model, h.hour_start) AS pricing_tier,
      CASE p_trunc
        WHEN 'hour' THEN to_char(date_trunc('hour',
          CASE WHEN v_tz IS NOT NULL THEN hour_start AT TIME ZONE v_tz
               WHEN p_offset_min IS NOT NULL
                 THEN (hour_start AT TIME ZONE 'UTC') + make_interval(mins => p_offset_min)
               ELSE hour_start AT TIME ZONE 'UTC' END), 'YYYY-MM-DD"T"HH24:00:00')
        WHEN 'day' THEN to_char(date_trunc('day',
          CASE WHEN v_tz IS NOT NULL THEN hour_start AT TIME ZONE v_tz
               WHEN p_offset_min IS NOT NULL
                 THEN (hour_start AT TIME ZONE 'UTC') + make_interval(mins => p_offset_min)
               ELSE hour_start AT TIME ZONE 'UTC' END), 'YYYY-MM-DD')
        ELSE to_char(date_trunc('month',
          CASE WHEN v_tz IS NOT NULL THEN hour_start AT TIME ZONE v_tz
               WHEN p_offset_min IS NOT NULL
                 THEN (hour_start AT TIME ZONE 'UTC') + make_interval(mins => p_offset_min)
               ELSE hour_start AT TIME ZONE 'UTC' END), 'YYYY-MM')
      END AS bucket
    FROM h
  ), authoritative AS (
    -- Step-48 semantics, unchanged: money and tokens reported by the provider
    -- (total_cost_usd > 0) are split from usage the provider reported no
    -- money for (total_cost_usd <= 0).
    SELECT bucket, source, model, pricing_tier,
      COALESCE(SUM(total_cost_usd) FILTER (WHERE total_cost_usd > 0), 0) AS reported_cost_usd,
      COALESCE(SUM(total_tokens) FILTER (WHERE total_cost_usd > 0), 0)::bigint AS reported_total_tokens,
      COALESCE(SUM(input_tokens) FILTER (WHERE total_cost_usd > 0), 0)::bigint AS reported_input_tokens,
      COALESCE(SUM(output_tokens) FILTER (WHERE total_cost_usd > 0), 0)::bigint AS reported_output_tokens,
      COALESCE(SUM(cached_input_tokens) FILTER (WHERE total_cost_usd > 0), 0)::bigint AS reported_cached_input_tokens,
      COALESCE(SUM(cache_creation_input_tokens) FILTER (WHERE total_cost_usd > 0), 0)::bigint AS reported_cache_creation_input_tokens,
      COALESCE(SUM(reasoning_output_tokens) FILTER (WHERE total_cost_usd > 0), 0)::bigint AS reported_reasoning_output_tokens,
      COALESCE(SUM(total_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_total_tokens,
      COALESCE(SUM(input_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_input_tokens,
      COALESCE(SUM(output_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_output_tokens,
      COALESCE(SUM(cached_input_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_cached_input_tokens,
      COALESCE(SUM(cache_creation_input_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_cache_creation_input_tokens,
      COALESCE(SUM(reasoning_output_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_reasoning_output_tokens
    FROM located
    WHERE source IN ('grok', 'cline', 'qoder')
    GROUP BY bucket, source, model, pricing_tier
    HAVING COALESCE(SUM(total_cost_usd) FILTER (WHERE total_cost_usd > 0), 0) > 0
      OR COALESCE(SUM(total_tokens) FILTER (WHERE total_cost_usd <= 0), 0) > 0
      OR COALESCE(SUM(total_tokens) FILTER (WHERE total_cost_usd > 0), 0) > 0
  ), supplement AS (
    -- OpenAI official-supplement rows: money only, positive money only. Usage
    -- without a client estimate carries no component at all; the edge prices
    -- such a row at zero instead of failing the account read.
    SELECT bucket, source, model, pricing_tier,
      COALESCE(SUM(total_cost_usd) FILTER (WHERE total_cost_usd > 0), 0) AS total_cost_usd
    FROM located
    WHERE source = 'openai'
    GROUP BY bucket, source, model, pricing_tier
    HAVING COALESCE(SUM(total_cost_usd) FILTER (WHERE total_cost_usd > 0), 0) > 0
  ), g AS (
    SELECT bucket, source, model, pricing_tier,
      reported_cost_usd AS total_cost_usd,
      reported_cost_usd,
      reported_total_tokens, reported_input_tokens, reported_output_tokens,
      reported_cached_input_tokens, reported_cache_creation_input_tokens,
      reported_reasoning_output_tokens,
      unreported_total_tokens, unreported_input_tokens, unreported_output_tokens,
      unreported_cached_input_tokens, unreported_cache_creation_input_tokens,
      unreported_reasoning_output_tokens
    FROM authoritative
    UNION ALL
    SELECT bucket, source, model, pricing_tier, total_cost_usd,
      NULL::numeric,
      NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint,
      NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint
    FROM supplement
  )
  -- jsonb_strip_nulls keeps a supplement row money-only: a supplement entry
  -- that reached the edge with reported_* / unreported_* keys present (as JSON
  -- nulls) would still be handled, but the wire stays the shape documented above.
  SELECT COALESCE(
    jsonb_agg(jsonb_strip_nulls(to_jsonb(g)) ORDER BY bucket, source, model, pricing_tier),
    '[]'::jsonb)
  INTO v_result FROM g;
  RETURN COALESCE(v_result, '[]'::jsonb);
END
$func$;

REVOKE ALL ON FUNCTION public.account_reported_cost_components(uuid, uuid, timestamptz, timestamptz, text, text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_reported_cost_components(uuid, uuid, timestamptz, timestamptz, text, text, integer)
  TO service_role, project_admin;

-- Cluster/unowned summary scopes read account_pricing_payload_from_rows (step
-- 50). Its `rep` CTE kept the step-48 source list, so the OpenAI supplement's
-- carried money never reached those scopes and the cluster totals under-counted
-- it. Add the same money-only union branch.
CREATE OR REPLACE FUNCTION public.account_pricing_payload_from_rows(
  p_rows jsonb,
  p_tz text DEFAULT NULL,
  p_offset_min integer DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO '15s'
AS $func$
  WITH tzr AS (
    SELECT CASE
      WHEN p_tz IS NOT NULL AND p_tz <> ''
       AND EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = p_tz)
      THEN p_tz ELSE NULL
    END AS tz
  ), h AS (
    SELECT
      (e->>'hour_start')::timestamptz AS hour_start,
      e->>'source' AS source,
      e->>'model' AS model,
      COALESCE((e->>'total_tokens')::bigint, 0) AS total_tokens,
      COALESCE((e->>'input_tokens')::bigint, 0) AS input_tokens,
      COALESCE((e->>'output_tokens')::bigint, 0) AS output_tokens,
      COALESCE((e->>'cached_input_tokens')::bigint, 0) AS cached_input_tokens,
      COALESCE((e->>'cache_creation_input_tokens')::bigint, 0) AS cache_creation_input_tokens,
      COALESCE((e->>'reasoning_output_tokens')::bigint, 0) AS reasoning_output_tokens,
      COALESCE((e->>'cache_observed_input_tokens')::bigint, 0) AS cache_observed_input_tokens,
      COALESCE((e->>'total_cost_usd')::numeric, 0) AS total_cost_usd,
      COALESCE((e->>'conversations')::bigint, 0) AS conversations
    FROM jsonb_array_elements(COALESCE(p_rows, '[]'::jsonb)) e
  ), c AS (
    SELECT h.*,
      public.account_pricing_tier(h.model, h.hour_start) AS pricing_tier,
      to_char(date_trunc('day',
        CASE WHEN tzr.tz IS NOT NULL THEN h.hour_start AT TIME ZONE tzr.tz
             WHEN p_offset_min IS NOT NULL
               THEN (h.hour_start AT TIME ZONE 'UTC') + make_interval(mins => p_offset_min)
             ELSE h.hour_start AT TIME ZONE 'UTC' END), 'YYYY-MM-DD') AS bucket,
      CASE
        WHEN h.cache_observed_input_tokens >=
          0.5 * (h.input_tokens + h.cached_input_tokens + h.cache_creation_input_tokens)
        THEN 'measured' ELSE 'unmeasured'
      END AS fold_class,
      CASE
        WHEN (h.input_tokens + h.cached_input_tokens + h.cache_creation_input_tokens) <= 0
          OR h.cache_observed_input_tokens >=
             0.5 * (h.input_tokens + h.cached_input_tokens + h.cache_creation_input_tokens)
        THEN 0
        ELSE GREATEST(0, LEAST(
          (h.input_tokens + h.cached_input_tokens + h.cache_creation_input_tokens)
            - h.cache_observed_input_tokens,
          h.input_tokens
        ))
      END AS eligible_fold_input_tokens
    FROM h CROSS JOIN tzr
  ), dims AS (
    SELECT bucket, source, model, pricing_tier,
      SUM(total_tokens)::bigint AS total_tokens,
      SUM(input_tokens)::bigint AS input_tokens,
      SUM(output_tokens)::bigint AS output_tokens,
      SUM(cached_input_tokens)::bigint AS cached_input_tokens,
      SUM(cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
      SUM(reasoning_output_tokens)::bigint AS reasoning_output_tokens,
      SUM(cache_observed_input_tokens)::bigint AS cache_observed_input_tokens,
      SUM(total_cost_usd) AS total_cost_usd,
      SUM(conversations)::bigint AS conversations
    FROM c
    GROUP BY bucket, source, model, pricing_tier
  ), comp AS (
    SELECT bucket, source, model, pricing_tier, fold_class,
      SUM(total_tokens)::bigint AS total_tokens,
      SUM(input_tokens)::bigint AS input_tokens,
      SUM(output_tokens)::bigint AS output_tokens,
      SUM(cached_input_tokens)::bigint AS cached_input_tokens,
      SUM(cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
      SUM(reasoning_output_tokens)::bigint AS reasoning_output_tokens,
      SUM(cache_observed_input_tokens)::bigint AS cache_observed_input_tokens,
      SUM(eligible_fold_input_tokens)::bigint AS eligible_fold_input_tokens,
      SUM(total_cost_usd) AS total_cost_usd,
      SUM(conversations)::bigint AS conversations
    FROM c
    WHERE source IN ('trae', 'trae-cn') AND total_tokens > 0
    GROUP BY bucket, source, model, pricing_tier, fold_class
  ), rep AS (
    SELECT bucket, source, model, pricing_tier,
      COALESCE(SUM(total_cost_usd) FILTER (WHERE total_cost_usd > 0), 0) AS reported_cost_usd,
      COALESCE(SUM(total_tokens) FILTER (WHERE total_cost_usd > 0), 0)::bigint AS reported_total_tokens,
      COALESCE(SUM(input_tokens) FILTER (WHERE total_cost_usd > 0), 0)::bigint AS reported_input_tokens,
      COALESCE(SUM(output_tokens) FILTER (WHERE total_cost_usd > 0), 0)::bigint AS reported_output_tokens,
      COALESCE(SUM(cached_input_tokens) FILTER (WHERE total_cost_usd > 0), 0)::bigint AS reported_cached_input_tokens,
      COALESCE(SUM(cache_creation_input_tokens) FILTER (WHERE total_cost_usd > 0), 0)::bigint AS reported_cache_creation_input_tokens,
      COALESCE(SUM(reasoning_output_tokens) FILTER (WHERE total_cost_usd > 0), 0)::bigint AS reported_reasoning_output_tokens,
      COALESCE(SUM(total_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_total_tokens,
      COALESCE(SUM(input_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_input_tokens,
      COALESCE(SUM(output_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_output_tokens,
      COALESCE(SUM(cached_input_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_cached_input_tokens,
      COALESCE(SUM(cache_creation_input_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_cache_creation_input_tokens,
      COALESCE(SUM(reasoning_output_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_reasoning_output_tokens
    FROM c
    WHERE lower(source) IN ('grok', 'cline', 'qoder') AND total_tokens > 0
    GROUP BY bucket, source, model, pricing_tier
    UNION ALL
    SELECT bucket, source, model, pricing_tier,
      -- Positional UNION binds by order, not by name. The authoritative branch
      -- is 17 columns: 4 dims, reported_cost_usd, then 12 split columns. The
      -- supplement therefore puts the money in slot 5 (the reported_cost_usd
      -- carrier, read by reportedCostOrZero's stated path) and keeps all 12
      -- split slots NULL so no token count is invented. This wire has no
      -- total_cost_usd: the edge derives the carried fallback from that column
      -- only on the account RPC wire, so stated is the sole carrier here.
      COALESCE(SUM(total_cost_usd) FILTER (WHERE total_cost_usd > 0), 0) AS reported_cost_usd,
      NULL::numeric AS reported_total_tokens,
      NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint,
      NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint
    FROM c
    WHERE lower(source) = 'openai'
    GROUP BY bucket, source, model, pricing_tier
    HAVING COALESCE(SUM(total_cost_usd) FILTER (WHERE total_cost_usd > 0), 0) > 0
  )
  SELECT jsonb_build_object(
    'dims', COALESCE((SELECT jsonb_agg(to_jsonb(d) ORDER BY bucket, source, model, pricing_tier) FROM dims d), '[]'::jsonb),
    'components', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY bucket, source, model, pricing_tier, fold_class) FROM comp x), '[]'::jsonb),
    'reported', COALESCE((SELECT jsonb_agg(to_jsonb(r) ORDER BY bucket, source, model, pricing_tier) FROM rep r), '[]'::jsonb)
  )
$func$;

REVOKE ALL ON FUNCTION public.account_pricing_payload_from_rows(jsonb, text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_pricing_payload_from_rows(jsonb, text, integer)
  TO project_admin, service_role;

NOTIFY pgrst, 'reload schema';
