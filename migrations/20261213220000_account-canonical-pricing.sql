-- TT-LB-02 W5-R2-R: canonical account rows shared by account aggregation and
-- pricing components.
--
-- The old step 42 called account_usage_grouped_cached(..., 'hour') and then
-- re-derived eligibility from the already-SUMmed hour row. That loses the
-- per-canonical-row 50% gate and Math.min clamp when two devices contribute to
-- the same hour/model/tier. This candidate extracts the exact step-40 dedup
-- pipeline (machine cluster, Cursor owner, Agent2API owner, TRAE span guard)
-- and exposes the canonical rows BEFORE located/grouped SUM.

CREATE OR REPLACE FUNCTION public.account_pricing_tier(p_model text, p_hour_start timestamptz)
RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path TO public, pg_temp
AS $func$
  SELECT CASE
    WHEN lower(p_model) LIKE '%deepseek-v4-flash%'
      OR lower(p_model) LIKE '%deepseek-v4.1-flash%'
      OR lower(p_model) LIKE '%deepseek-flash%'
      OR lower(p_model) LIKE '%deepseek-v4-pro%'
    THEN CASE
      WHEN p_hour_start >= timestamptz '2026-08-22T16:00:00Z'
        AND extract(dow FROM ((p_hour_start AT TIME ZONE 'UTC') + interval '8 hours')) IN (0, 6)
      THEN 'off_peak'
      WHEN (
        extract(hour FROM p_hour_start AT TIME ZONE 'UTC') >= 1
        AND extract(hour FROM p_hour_start AT TIME ZONE 'UTC') < 4
      ) OR (
        extract(hour FROM p_hour_start AT TIME ZONE 'UTC') >= 6
        AND extract(hour FROM p_hour_start AT TIME ZONE 'UTC') < 10
      ) THEN 'peak' ELSE 'off_peak'
    END
    ELSE 'peak'
  END
$func$;

CREATE OR REPLACE FUNCTION public.account_usage_device_scope(
  p_user_id uuid,
  p_device_id uuid
) RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO public, pg_temp
AS $func$
  WITH active AS (
    SELECT COALESCE(array_agg(d.id ORDER BY d.id), ARRAY[]::uuid[]) AS ids
    FROM public.tokentracker_devices d
    WHERE d.user_id = p_user_id AND d.revoked_at IS NULL
  )
  SELECT CASE
    WHEN cardinality(ids) = 0 THEN ARRAY[]::uuid[]
    WHEN p_device_id IS NOT NULL AND p_device_id = ANY(ids) THEN ARRAY[p_device_id]::uuid[]
    ELSE ids
  END
  FROM active
$func$;

CREATE OR REPLACE FUNCTION public.account_usage_canonical_rows(
  p_user_id uuid,
  p_device_ids uuid[],
  p_from timestamptz,
  p_to timestamptz
) RETURNS TABLE (
  hour_start timestamptz,
  source text,
  model text,
  total_tokens bigint,
  input_tokens bigint,
  output_tokens bigint,
  cached_input_tokens bigint,
  cache_creation_input_tokens bigint,
  reasoning_output_tokens bigint,
  conversations bigint,
  cache_observed_input_tokens bigint,
  total_cost_usd numeric,
  credits numeric,
  cost_cny numeric
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO public, pg_temp
SET statement_timeout TO '15s'
AS $func$
  WITH cursor_owner AS (
    SELECT hc.device_id AS id
    FROM public.tokentracker_hourly hc
    JOIN public.tokentracker_devices d ON d.id = hc.device_id
    WHERE hc.user_id = p_user_id
      AND hc.source = 'cursor'
      AND d.revoked_at IS NULL
    ORDER BY d.created_at ASC, d.id ASC
    LIMIT 1
  ), gateway_owner AS (
    SELECT hc.device_id AS id
    FROM public.tokentracker_hourly hc
    JOIN public.tokentracker_devices d ON d.id = hc.device_id
    WHERE hc.user_id = p_user_id
      AND hc.source = 'agent2api'
      AND d.revoked_at IS NULL
    ORDER BY d.created_at ASC, d.id ASC
    LIMIT 1
  ), base AS MATERIALIZED (
    SELECT
      h.device_id, h.hour_start, h.source, h.model,
      h.total_tokens::bigint AS total_tokens,
      h.input_tokens::bigint AS input_tokens,
      h.output_tokens::bigint AS output_tokens,
      h.cached_input_tokens::bigint AS cached_input_tokens,
      h.cache_creation_input_tokens::bigint AS cache_creation_input_tokens,
      h.reasoning_output_tokens::bigint AS reasoning_output_tokens,
      h.conversations::bigint AS conversations,
      COALESCE(h.cache_observed_input_tokens, 0)::bigint AS cache_observed_input_tokens,
      COALESCE(h.total_cost_usd, 0)::numeric AS total_cost_usd,
      COALESCE(h.credits, 0)::numeric AS credits,
      COALESCE(h.cost_cny, 0)::numeric AS cost_cny,
      h.updated_at
    FROM public.tokentracker_hourly h
    WHERE h.user_id = p_user_id
      AND h.hour_start >= p_from AND h.hour_start < p_to
      AND (
        h.source = 'cursor'
        OR (
          h.source NOT IN ('cursor')
          AND (h.device_id = ANY(p_device_ids) OR h.source = 'agent2api')
          AND (
            h.source <> 'trae'
            OR h.total_tokens <= 0
            OR NOT EXISTS (
              SELECT 1 FROM public.tokentracker_hourly tc
              WHERE tc.user_id = h.user_id
                AND tc.source = 'trae-cn'
                AND tc.total_tokens > 0
                AND lower(tc.model) = lower(h.model)
                AND tc.hour_start >= h.hour_start
                AND tc.hour_start < h.hour_start + interval '1 hour'
            )
          )
          AND (
            h.source <> 'agent2api'
            OR NOT EXISTS (
              SELECT 1 FROM public.tokentracker_hourly ag
              LEFT JOIN public.tokentracker_agent2api_antigravity_model_aliases ma
                ON ma.alias_key = regexp_replace(lower(h.model), '[^a-z0-9]+', '', 'g')
              WHERE ag.user_id = h.user_id
                AND ag.source = 'antigravity'
                AND regexp_replace(lower(ag.model), '[^a-z0-9]+', '', 'g')
                  = COALESCE(ma.canonical_key, regexp_replace(lower(h.model), '[^a-z0-9]+', '', 'g'))
                AND ag.hour_start >= h.hour_start
                AND ag.hour_start < h.hour_start + interval '1 hour'
            )
          )
        )
      )
  ), hourly AS (
    SELECT mac.hour_start, mac.source, mac.model,
      mac.total_tokens, mac.input_tokens, mac.output_tokens,
      mac.cached_input_tokens, mac.cache_creation_input_tokens,
      mac.reasoning_output_tokens, mac.conversations,
      mac.cache_observed_input_tokens, mac.total_cost_usd,
      mac.credits, mac.cost_cny
    FROM (
      SELECT DISTINCT ON (
        COALESCE(dm.machine_cluster_id, h.device_id::text),
        h.hour_start, h.source, h.model
      )
        h.hour_start, h.source, h.model,
        h.total_tokens, h.input_tokens, h.output_tokens,
        h.cached_input_tokens, h.cache_creation_input_tokens,
        h.reasoning_output_tokens, h.conversations,
        h.cache_observed_input_tokens, h.total_cost_usd,
        h.credits, h.cost_cny
      FROM base h
      LEFT JOIN public.tokentracker_device_machine dm ON dm.device_id = h.device_id
      WHERE h.source NOT IN ('cursor', 'agent2api')
        AND h.device_id = ANY(p_device_ids)
      ORDER BY COALESCE(dm.machine_cluster_id, h.device_id::text),
        h.hour_start, h.source, h.model, h.total_tokens DESC,
        h.credits DESC NULLS LAST, h.updated_at DESC
    ) mac

    UNION ALL

    SELECT d.hour_start, d.source, d.model,
      d.total_tokens, d.input_tokens, d.output_tokens,
      d.cached_input_tokens, d.cache_creation_input_tokens,
      d.reasoning_output_tokens, d.conversations,
      d.cache_observed_input_tokens, d.total_cost_usd,
      d.credits, d.cost_cny
    FROM (
      SELECT DISTINCT ON (h.hour_start, h.source, h.model)
        h.hour_start, h.source, h.model,
        h.total_tokens, h.input_tokens, h.output_tokens,
        h.cached_input_tokens, h.cache_creation_input_tokens,
        h.reasoning_output_tokens, h.conversations,
        h.cache_observed_input_tokens, h.total_cost_usd,
        h.credits, h.cost_cny
      FROM base h
      WHERE h.source = 'cursor'
        AND (
          cardinality(p_device_ids) = 0
          OR (
            (SELECT id FROM cursor_owner) IS NOT NULL
            AND (SELECT id FROM cursor_owner) = ANY(p_device_ids)
          )
        )
      ORDER BY h.hour_start, h.source, h.model, h.total_tokens DESC, h.updated_at DESC
    ) d

    UNION ALL

    SELECT g.hour_start, g.source, g.model,
      g.total_tokens, g.input_tokens, g.output_tokens,
      g.cached_input_tokens, g.cache_creation_input_tokens,
      g.reasoning_output_tokens, g.conversations,
      g.cache_observed_input_tokens, g.total_cost_usd,
      g.credits, g.cost_cny
    FROM (
      SELECT DISTINCT ON (
        h.hour_start, h.source, h.model,
        h.total_tokens, h.input_tokens, h.output_tokens,
        h.cached_input_tokens, h.cache_creation_input_tokens,
        h.reasoning_output_tokens, h.conversations,
        h.cache_observed_input_tokens, h.total_cost_usd,
        h.credits, h.cost_cny
      )
        h.hour_start, h.source, h.model,
        h.total_tokens, h.input_tokens, h.output_tokens,
        h.cached_input_tokens, h.cache_creation_input_tokens,
        h.reasoning_output_tokens, h.conversations,
        h.cache_observed_input_tokens, h.total_cost_usd,
        h.credits, h.cost_cny
      FROM base h
      WHERE h.source = 'agent2api'
        AND (
          cardinality(p_device_ids) = 0
          OR (
            (SELECT id FROM gateway_owner) IS NOT NULL
            AND (SELECT id FROM gateway_owner) = ANY(p_device_ids)
          )
        )
      ORDER BY h.hour_start, h.source, h.model,
        h.total_tokens, h.input_tokens, h.output_tokens,
        h.cached_input_tokens, h.cache_creation_input_tokens,
        h.reasoning_output_tokens, h.conversations,
        h.cache_observed_input_tokens, h.total_cost_usd,
        h.credits, h.cost_cny,
        h.updated_at DESC
    ) g
  )
  SELECT * FROM hourly
$func$;

-- The account aggregation now consumes the shared canonical rows. Its Token
-- output must stay byte-identical to step 40; W4/W5 parity tests enforce that.
CREATE OR REPLACE FUNCTION public.account_usage_grouped(
  p_user_id uuid,
  p_device_ids uuid[],
  p_from timestamptz,
  p_to timestamptz,
  p_trunc text,
  p_tz text,
  p_offset_min integer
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
  ), hourly AS (
    SELECT * FROM public.account_usage_canonical_rows(p_user_id, p_device_ids, p_from, p_to)
  ), located AS (
    SELECT
      CASE p_trunc
        WHEN 'hour' THEN to_char(date_trunc('hour', local_ts), 'YYYY-MM-DD"T"HH24:00:00')
        WHEN 'day' THEN to_char(date_trunc('day', local_ts), 'YYYY-MM-DD')
        WHEN 'month' THEN to_char(date_trunc('month', local_ts), 'YYYY-MM')
        ELSE ''
      END AS bucket,
      source, model,
      public.account_pricing_tier(model, hour_start) AS pricing_tier,
      total_tokens, input_tokens, output_tokens, cached_input_tokens,
      cache_creation_input_tokens, reasoning_output_tokens, conversations,
      cache_observed_input_tokens, total_cost_usd,
      credits, cost_cny
    FROM hourly CROSS JOIN tzr
    CROSS JOIN LATERAL (
      SELECT CASE
        WHEN tzr.tz IS NOT NULL THEN hour_start AT TIME ZONE tzr.tz
        WHEN p_offset_min IS NOT NULL
          THEN (hour_start AT TIME ZONE 'UTC') + make_interval(mins => p_offset_min)
        ELSE hour_start AT TIME ZONE 'UTC'
      END AS local_ts
    ) local_time
  ), grouped AS (
    SELECT bucket, source, model, pricing_tier,
      SUM(total_tokens)::bigint AS total_tokens,
      SUM(input_tokens)::bigint AS input_tokens,
      SUM(output_tokens)::bigint AS output_tokens,
      SUM(cached_input_tokens)::bigint AS cached_input_tokens,
      SUM(cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
      SUM(reasoning_output_tokens)::bigint AS reasoning_output_tokens,
      SUM(conversations)::bigint AS conversations,
      SUM(cache_observed_input_tokens)::bigint AS cache_observed_input_tokens,
      SUM(total_cost_usd)::numeric AS total_cost_usd,
      NULLIF(SUM(credits), 0)::numeric AS credits,
      NULLIF(SUM(cost_cny), 0)::numeric AS cost_cny
    FROM located
    GROUP BY bucket, source, model, pricing_tier
  )
  SELECT COALESCE(
    jsonb_agg(jsonb_strip_nulls(to_jsonb(grouped.*)) ORDER BY bucket, source, model, pricing_tier),
    '[]'::jsonb
  ) FROM grouped
$func$;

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
  v_rows jsonb;
  v_result jsonb;
  v_tz text;
BEGIN
  IF p_trunc NOT IN ('hour', 'day', 'month') THEN
    RAISE EXCEPTION 'unsupported account pricing bucket: %', p_trunc;
  END IF;
  IF coalesce(current_setting('request.jwt.claim.role', true), '') IN ('authenticated', 'anon')
     AND auth.uid() IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'account pricing components are owner-scoped';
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
      COALESCE((e->>'cache_observed_input_tokens')::bigint, 0) AS cache_observed_input_tokens,
      COALESCE((e->>'total_cost_usd')::numeric, 0) AS total_cost_usd,
      COALESCE((e->>'conversations')::bigint, 0) AS conversations
    FROM jsonb_array_elements(v_rows) e
  ), c AS (
    SELECT h.*,
      public.account_pricing_tier(h.model, h.hour_start) AS pricing_tier,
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
  INTO v_result FROM g;
  RETURN COALESCE(v_result, '[]'::jsonb);
END
$func$;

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
  ), g AS (
    SELECT bucket, source, model, pricing_tier,
      SUM(total_cost_usd) FILTER (WHERE total_cost_usd > 0) AS reported_cost_usd,
      SUM(total_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_total_tokens,
      SUM(input_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_input_tokens,
      SUM(output_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_output_tokens,
      SUM(cached_input_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_cached_input_tokens,
      SUM(cache_creation_input_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_cache_creation_input_tokens,
      SUM(reasoning_output_tokens) FILTER (WHERE total_cost_usd <= 0) AS unreported_reasoning_output_tokens
    FROM located
    WHERE source IN ('grok', 'cline', 'qoder')
    GROUP BY bucket, source, model, pricing_tier
    HAVING SUM(total_cost_usd) FILTER (WHERE total_cost_usd > 0) > 0
        OR SUM(total_tokens) FILTER (WHERE total_cost_usd <= 0) > 0
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(g) ORDER BY bucket, source, model, pricing_tier), '[]'::jsonb)
  INTO v_result FROM g;
  RETURN COALESCE(v_result, '[]'::jsonb);
END
$func$;

REVOKE ALL ON FUNCTION public.account_usage_canonical_rows(uuid, uuid[], timestamptz, timestamptz)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.account_usage_device_scope(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_usage_canonical_rows(uuid, uuid[], timestamptz, timestamptz)
  TO service_role, project_admin;
GRANT EXECUTE ON FUNCTION public.account_usage_device_scope(uuid, uuid)
  TO service_role, project_admin;
REVOKE ALL ON FUNCTION public.account_trae_pricing_components(uuid, uuid, timestamptz, timestamptz, text, text, integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.account_reported_cost_components(uuid, uuid, timestamptz, timestamptz, text, text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_trae_pricing_components(uuid, uuid, timestamptz, timestamptz, text, text, integer)
  TO service_role, project_admin;
GRANT EXECUTE ON FUNCTION public.account_reported_cost_components(uuid, uuid, timestamptz, timestamptz, text, text, integer)
  TO service_role, project_admin;

NOTIFY pgrst, 'reload schema';
