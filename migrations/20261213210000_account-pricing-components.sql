-- TT-LB-02 W5-R2: restricted per-account TRAE pricing components.
--
-- This is a candidate migration (self-host step 42). It derives components
-- from account_usage_grouped_cached's OWN hour-grain canonical rows, not from
-- leaderboard_canonical_hourly: the former validates device ownership and
-- resolves machine clusters/cursor/agent2api exactly as the account pages do.
-- The hour-grain rows keep the per-hour 50% gate and Math.min clamp intact;
-- only after eligible tokens are computed are they rolled up to the caller's
-- day/hour/month bucket and timezone.

DO $roles$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role;
  END IF;
END $roles$;

CREATE OR REPLACE FUNCTION public.account_trae_pricing_components(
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
SET statement_timeout TO '15s'
AS $func$
DECLARE
  v_hours jsonb;
  v_result jsonb;
  v_tz text;
BEGIN
  IF p_trunc NOT IN ('hour', 'day', 'month') THEN
    RAISE EXCEPTION 'unsupported account pricing bucket: %', p_trunc;
  END IF;

  -- Internal RPC. A service-role caller supplies a verified user id; an
  -- authenticated caller may only ask for its own JWT subject.
  IF coalesce(current_setting('request.jwt.claim.role', true), '') IN ('authenticated', 'anon')
     AND auth.uid() IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'account pricing components are owner-scoped';
  END IF;

  -- A device filter is only legal for an active device owned by this user.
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

  -- Reuse the account pages' exact data domain at UTC hour grain. Do not
  -- substitute the leaderboard canonical function here: its device-set and
  -- account-level source semantics differ from account_usage_grouped.
  v_hours := public.account_usage_grouped_cached(
    p_user_id, p_device_id, p_from, p_to, 'hour', NULL, NULL
  );

  WITH h AS (
    SELECT
      e->>'bucket' AS utc_bucket,
      e->>'source' AS source,
      e->>'model' AS model,
      e->>'pricing_tier' AS pricing_tier,
      COALESCE((e->>'total_tokens')::bigint, 0) AS total_tokens,
      COALESCE((e->>'input_tokens')::bigint, 0) AS input_tokens,
      COALESCE((e->>'output_tokens')::bigint, 0) AS output_tokens,
      COALESCE((e->>'cached_input_tokens')::bigint, 0) AS cached_input_tokens,
      COALESCE((e->>'cache_creation_input_tokens')::bigint, 0) AS cache_creation_input_tokens,
      COALESCE((e->>'reasoning_output_tokens')::bigint, 0) AS reasoning_output_tokens,
      COALESCE((e->>'cache_observed_input_tokens')::bigint, 0) AS cache_observed_input_tokens,
      COALESCE((e->>'total_cost_usd')::numeric, 0) AS total_cost_usd,
      COALESCE((e->>'conversations')::bigint, 0) AS conversations
    FROM jsonb_array_elements(v_hours) e
  ), c AS (
    SELECT h.*,
      ((h.utc_bucket || 'Z')::timestamptz) AS hour_start,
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
    FROM h
  ), located AS (
    SELECT c.*,
      CASE p_trunc
        WHEN 'hour' THEN to_char(
          CASE WHEN v_tz IS NOT NULL THEN hour_start AT TIME ZONE v_tz
               WHEN p_offset_min IS NOT NULL
                 THEN (hour_start AT TIME ZONE 'UTC') + make_interval(mins => p_offset_min)
               ELSE hour_start AT TIME ZONE 'UTC' END,
          'YYYY-MM-DD"T"HH24:00:00')
        WHEN 'day' THEN to_char(
          CASE WHEN v_tz IS NOT NULL THEN hour_start AT TIME ZONE v_tz
               WHEN p_offset_min IS NOT NULL
                 THEN (hour_start AT TIME ZONE 'UTC') + make_interval(mins => p_offset_min)
               ELSE hour_start AT TIME ZONE 'UTC' END,
          'YYYY-MM-DD')
        ELSE to_char(
          CASE WHEN v_tz IS NOT NULL THEN hour_start AT TIME ZONE v_tz
               WHEN p_offset_min IS NOT NULL
                 THEN (hour_start AT TIME ZONE 'UTC') + make_interval(mins => p_offset_min)
               ELSE hour_start AT TIME ZONE 'UTC' END,
          'YYYY-MM')
      END AS bucket
    FROM c
  ), g AS (
    SELECT
      bucket, source, model, pricing_tier, fold_class,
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
    FROM located
    WHERE (source = 'trae' OR source = 'trae-cn')
      AND total_tokens > 0
    GROUP BY bucket, source, model, pricing_tier, fold_class
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(g) ORDER BY bucket, source, model, pricing_tier, fold_class), '[]'::jsonb)
  INTO v_result
  FROM g;

  RETURN COALESCE(v_result, '[]'::jsonb);
END
$func$;

REVOKE ALL ON FUNCTION public.account_trae_pricing_components(uuid, uuid, timestamptz, timestamptz, text, text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_trae_pricing_components(uuid, uuid, timestamptz, timestamptz, text, text, integer)
  TO service_role, project_admin;

-- Authoritative provider-reported costs (grok/cline/qoder) are not present in
-- the compact account wires. Expose them through the same owner-scoped path so
-- an account endpoint never silently replaces a real reported cost with a
-- token-based estimate.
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
SET statement_timeout TO '15s'
AS $func$
DECLARE
  v_hours jsonb;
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

  v_hours := public.account_usage_grouped_cached(
    p_user_id, p_device_id, p_from, p_to, 'hour', NULL, NULL
  );

  WITH h AS (
    SELECT
      e->>'bucket' AS utc_bucket,
      e->>'source' AS source,
      e->>'model' AS model,
      e->>'pricing_tier' AS pricing_tier,
      COALESCE((e->>'total_cost_usd')::numeric, 0) AS total_cost_usd
    FROM jsonb_array_elements(v_hours) e
  ), located AS (
    SELECT h.*,
      CASE p_trunc
        WHEN 'hour' THEN to_char(
          CASE WHEN v_tz IS NOT NULL THEN ((h.utc_bucket || 'Z')::timestamptz) AT TIME ZONE v_tz
               WHEN p_offset_min IS NOT NULL
                 THEN (((h.utc_bucket || 'Z')::timestamptz) AT TIME ZONE 'UTC') + make_interval(mins => p_offset_min)
               ELSE ((h.utc_bucket || 'Z')::timestamptz) AT TIME ZONE 'UTC' END,
          'YYYY-MM-DD"T"HH24:00:00')
        WHEN 'day' THEN to_char(
          CASE WHEN v_tz IS NOT NULL THEN ((h.utc_bucket || 'Z')::timestamptz) AT TIME ZONE v_tz
               WHEN p_offset_min IS NOT NULL
                 THEN (((h.utc_bucket || 'Z')::timestamptz) AT TIME ZONE 'UTC') + make_interval(mins => p_offset_min)
               ELSE ((h.utc_bucket || 'Z')::timestamptz) AT TIME ZONE 'UTC' END,
          'YYYY-MM-DD')
        ELSE to_char(
          CASE WHEN v_tz IS NOT NULL THEN ((h.utc_bucket || 'Z')::timestamptz) AT TIME ZONE v_tz
               WHEN p_offset_min IS NOT NULL
                 THEN (((h.utc_bucket || 'Z')::timestamptz) AT TIME ZONE 'UTC') + make_interval(mins => p_offset_min)
               ELSE ((h.utc_bucket || 'Z')::timestamptz) AT TIME ZONE 'UTC' END,
          'YYYY-MM')
      END AS bucket
    FROM h
  ), g AS (
    SELECT bucket, source, model, pricing_tier, SUM(total_cost_usd) AS total_cost_usd
    FROM located
    WHERE source IN ('grok', 'cline', 'qoder') AND total_cost_usd > 0
    GROUP BY bucket, source, model, pricing_tier
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(g) ORDER BY bucket, source, model, pricing_tier), '[]'::jsonb)
  INTO v_result FROM g;
  RETURN COALESCE(v_result, '[]'::jsonb);
END
$func$;

REVOKE ALL ON FUNCTION public.account_reported_cost_components(uuid, uuid, timestamptz, timestamptz, text, text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_reported_cost_components(uuid, uuid, timestamptz, timestamptz, text, text, integer)
  TO service_role, project_admin;

NOTIFY pgrst, 'reload schema';
