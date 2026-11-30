-- Self-host leaderboard and badge metrics must share account_usage_grouped's
-- Agent2API semantics (2026-11-30). The snapshot writer previously scanned
-- tokentracker_hourly directly, so identical PC/Mac gateway copies were still
-- summed twice on the leaderboard and in cloud-computed achievement metrics.

CREATE OR REPLACE FUNCTION public.self_host_usage_hourly_dedup(p_user_id uuid)
RETURNS TABLE (
  dev_id text,
  hour_start timestamptz,
  source text,
  model text,
  total_tokens bigint,
  input_tokens bigint,
  output_tokens bigint,
  cached_input_tokens bigint,
  conversations bigint,
  total_cost_usd numeric
)
LANGUAGE sql STABLE
SET search_path TO public, pg_temp
AS $func$
  WITH gateway_owner AS (
    SELECT COALESCE(dm.machine_cluster_id, hc.device_id::text) AS id
    FROM public.tokentracker_hourly hc
    JOIN public.tokentracker_devices d ON d.id = hc.device_id
    LEFT JOIN public.tokentracker_device_machine dm ON dm.device_id = hc.device_id
    WHERE hc.user_id = p_user_id
      AND hc.source = 'agent2api'
      AND d.revoked_at IS NULL
    ORDER BY d.created_at ASC, d.id ASC
    LIMIT 1
  ), based AS (
    SELECT
      CASE
        WHEN h.source = 'agent2api' THEN COALESCE((SELECT id::text FROM gateway_owner), 'agent2api')
        ELSE COALESCE(dm.machine_cluster_id, h.device_id::text)
      END AS dev_id,
      h.hour_start, h.source, h.model,
      h.total_tokens::bigint AS total_tokens,
      h.input_tokens::bigint AS input_tokens,
      h.output_tokens::bigint AS output_tokens,
      h.cached_input_tokens::bigint AS cached_input_tokens,
      h.cache_creation_input_tokens::bigint AS cache_creation_input_tokens,
      h.reasoning_output_tokens::bigint AS reasoning_output_tokens,
      h.conversations::bigint AS conversations,
      COALESCE(h.cache_observed_input_tokens, 0)::bigint AS cache_observed_input_tokens,
      COALESCE(h.total_cost_usd, 0)::numeric AS total_cost_usd,
      h.updated_at
    FROM public.tokentracker_hourly h
    LEFT JOIN public.tokentracker_device_machine dm ON dm.device_id = h.device_id
    WHERE h.user_id = p_user_id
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
  SELECT DISTINCT ON (
    b.dev_id, b.hour_start, b.source, b.model,
    CASE WHEN b.source = 'agent2api' THEN b.total_tokens END,
    CASE WHEN b.source = 'agent2api' THEN b.input_tokens END,
    CASE WHEN b.source = 'agent2api' THEN b.output_tokens END,
    CASE WHEN b.source = 'agent2api' THEN b.cached_input_tokens END,
    CASE WHEN b.source = 'agent2api' THEN b.cache_creation_input_tokens END,
    CASE WHEN b.source = 'agent2api' THEN b.reasoning_output_tokens END,
    CASE WHEN b.source = 'agent2api' THEN b.conversations END,
    CASE WHEN b.source = 'agent2api' THEN b.cache_observed_input_tokens END,
    CASE WHEN b.source = 'agent2api' THEN b.total_cost_usd END
  )
    b.dev_id, b.hour_start, b.source, b.model,
    b.total_tokens, b.input_tokens, b.output_tokens, b.cached_input_tokens,
    b.conversations, b.total_cost_usd
  FROM based b
  ORDER BY b.dev_id, b.hour_start, b.source, b.model,
    CASE WHEN b.source = 'agent2api' THEN b.total_tokens END,
    CASE WHEN b.source = 'agent2api' THEN b.input_tokens END,
    CASE WHEN b.source = 'agent2api' THEN b.output_tokens END,
    CASE WHEN b.source = 'agent2api' THEN b.cached_input_tokens END,
    CASE WHEN b.source = 'agent2api' THEN b.cache_creation_input_tokens END,
    CASE WHEN b.source = 'agent2api' THEN b.reasoning_output_tokens END,
    CASE WHEN b.source = 'agent2api' THEN b.conversations END,
    CASE WHEN b.source = 'agent2api' THEN b.cache_observed_input_tokens END,
    CASE WHEN b.source = 'agent2api' THEN b.total_cost_usd END,
    b.total_tokens DESC, b.updated_at DESC
$func$;

REVOKE ALL ON FUNCTION public.self_host_usage_hourly_dedup(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.self_host_usage_hourly_dedup(uuid) TO project_admin;
