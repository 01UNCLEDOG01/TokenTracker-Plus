-- TT-LB-02 W4: one canonical hourly usage contract for account and device rows.
--
-- P1 ruling (2026-12-13): old TRAE CN history follows the latest account
-- aggregation's machine-cluster/device semantics, not step 38's unconditional
-- cross-device MAX. Different physical machines keep their independent local
-- usage; duplicate device_ids on one physical machine collapse by cluster.
-- Cursor stays account-level MAX. Agent2API reuses the account aggregation's
-- full-tuple dedup, Antigravity overlap guard, alias normalization and gateway
-- owner attribution. The old TRAE span guard stays.
--
-- The canonical function is the single source for:
--   * leaderboard_hourly_dedup_v2 (account rows; same return signature)
--   * leaderboard_usage_compact_by_device (device rows; same jsonb signature)
--
-- It deliberately does NOT read tokentracker_account_session_states. Session
-- states remain for the account page and future identity work; this batch only
-- fixes the existing aggregation inconsistency.

CREATE OR REPLACE FUNCTION public.leaderboard_canonical_hourly(
  p_from timestamptz,
  p_to timestamptz,
  p_user_from uuid DEFAULT NULL,
  p_user_to uuid DEFAULT NULL
) RETURNS TABLE (
  user_id uuid,
  device_id uuid,
  source text,
  model text,
  hour_start timestamptz,
  total_tokens bigint,
  input_tokens bigint,
  output_tokens bigint,
  cached_input_tokens bigint,
  cache_creation_input_tokens bigint,
  reasoning_output_tokens bigint,
  conversations bigint,
  cache_observed_input_tokens bigint,
  credits numeric,
  cost_cny numeric,
  total_cost_usd numeric
)
LANGUAGE sql STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO '25s'
SET work_mem TO '32MB'
SET hash_mem_multiplier TO '2'
AS $func$
  WITH cursor_owner AS (
    SELECT DISTINCT ON (h.user_id) h.user_id, h.device_id
    FROM public.tokentracker_hourly h
    JOIN public.tokentracker_devices d ON d.id = h.device_id
    WHERE h.source = 'cursor'
      AND d.revoked_at IS NULL
      AND (p_user_from IS NULL OR h.user_id >= p_user_from)
      AND (p_user_to IS NULL OR h.user_id < p_user_to)
    ORDER BY h.user_id, d.created_at ASC, d.id ASC
  ), gateway_owner AS (
    SELECT DISTINCT ON (h.user_id) h.user_id, h.device_id
    FROM public.tokentracker_hourly h
    JOIN public.tokentracker_devices d ON d.id = h.device_id
    WHERE h.source = 'agent2api'
      AND d.revoked_at IS NULL
      AND (p_user_from IS NULL OR h.user_id >= p_user_from)
      AND (p_user_to IS NULL OR h.user_id < p_user_to)
    ORDER BY h.user_id, d.created_at ASC, d.id ASC
  ), base AS MATERIALIZED (
    SELECT
      h.user_id, h.device_id, h.hour_start, h.source, h.model,
      h.total_tokens::bigint AS total_tokens,
      h.input_tokens::bigint AS input_tokens,
      h.output_tokens::bigint AS output_tokens,
      h.cached_input_tokens::bigint AS cached_input_tokens,
      h.cache_creation_input_tokens::bigint AS cache_creation_input_tokens,
      h.reasoning_output_tokens::bigint AS reasoning_output_tokens,
      h.conversations::bigint AS conversations,
      COALESCE(h.cache_observed_input_tokens, 0)::bigint AS cache_observed_input_tokens,
      COALESCE(h.credits, 0)::numeric AS credits,
      COALESCE(h.cost_cny, 0)::numeric AS cost_cny,
      COALESCE(h.total_cost_usd, 0)::numeric AS total_cost_usd,
      h.updated_at,
      dm.machine_cluster_id,
      d.revoked_at
    FROM public.tokentracker_hourly h
    LEFT JOIN public.tokentracker_device_machine dm ON dm.device_id = h.device_id
    LEFT JOIN public.tokentracker_devices d ON d.id = h.device_id
    WHERE h.hour_start >= p_from AND h.hour_start < p_to
      AND (p_user_from IS NULL OR h.user_id >= p_user_from)
      AND (p_user_to IS NULL OR h.user_id < p_user_to)
  ), machine AS (
    SELECT DISTINCT ON (
      b.user_id,
      COALESCE(b.machine_cluster_id, b.device_id::text),
      b.source, b.model, b.hour_start
    )
      b.user_id, b.device_id, b.source, b.model, b.hour_start,
      b.total_tokens, b.input_tokens, b.output_tokens,
      b.cached_input_tokens, b.cache_creation_input_tokens,
      b.reasoning_output_tokens, b.conversations, b.cache_observed_input_tokens,
      b.credits, b.cost_cny, b.total_cost_usd
    FROM base b
    WHERE b.source NOT IN ('cursor', 'agent2api')
      AND b.revoked_at IS NULL
      -- Old TRAE span guard: a trae row overlapped by a same-model trae-cn row
      -- within its hour is a duplicate of the CN ledger.
      AND (
        b.source <> 'trae'
        OR NOT EXISTS (
          SELECT 1 FROM public.tokentracker_hourly tc
          WHERE tc.user_id = b.user_id
            AND tc.source = 'trae-cn'
            AND lower(tc.model) = lower(b.model)
            AND tc.hour_start >= b.hour_start
            AND tc.hour_start < b.hour_start + interval '1 hour'
        )
      )
    ORDER BY
      b.user_id,
      COALESCE(b.machine_cluster_id, b.device_id::text),
      b.source, b.model, b.hour_start,
      b.total_tokens DESC,
      b.credits DESC NULLS LAST,
      b.updated_at DESC
  ), cursor_rows AS (
    SELECT DISTINCT ON (b.user_id, b.hour_start, b.source, b.model)
      b.user_id,
      (SELECT co.device_id FROM cursor_owner co WHERE co.user_id = b.user_id) AS device_id,
      b.source, b.model, b.hour_start,
      b.total_tokens, b.input_tokens, b.output_tokens,
      b.cached_input_tokens, b.cache_creation_input_tokens,
      b.reasoning_output_tokens, b.conversations, b.cache_observed_input_tokens,
      b.credits, b.cost_cny, b.total_cost_usd
    FROM base b
    WHERE b.source = 'cursor'
      AND (
        NOT EXISTS (SELECT 1 FROM cursor_owner co WHERE co.user_id = b.user_id)
        OR b.device_id = (SELECT co.device_id FROM cursor_owner co WHERE co.user_id = b.user_id)
      )
    ORDER BY
      b.user_id, b.hour_start, b.source, b.model,
      b.total_tokens DESC, b.updated_at DESC
  ), agent_rows AS (
    SELECT DISTINCT ON (
      b.user_id, b.hour_start, b.source, b.model,
      b.total_tokens, b.input_tokens, b.output_tokens,
      b.cached_input_tokens, b.cache_creation_input_tokens,
      b.reasoning_output_tokens, b.conversations, b.cache_observed_input_tokens,
      b.credits, b.cost_cny, b.total_cost_usd
    )
      b.user_id,
      (SELECT go.device_id FROM gateway_owner go WHERE go.user_id = b.user_id) AS device_id,
      b.source, b.model, b.hour_start,
      b.total_tokens, b.input_tokens, b.output_tokens,
      b.cached_input_tokens, b.cache_creation_input_tokens,
      b.reasoning_output_tokens, b.conversations, b.cache_observed_input_tokens,
      b.credits, b.cost_cny, b.total_cost_usd
    FROM base b
    WHERE b.source = 'agent2api'
      AND NOT EXISTS (
        SELECT 1
        FROM public.tokentracker_hourly ag
        LEFT JOIN public.tokentracker_agent2api_antigravity_model_aliases ma
          ON ma.alias_key = regexp_replace(lower(b.model), '[^a-z0-9]+', '', 'g')
        WHERE ag.user_id = b.user_id
          AND ag.source = 'antigravity'
          AND regexp_replace(lower(ag.model), '[^a-z0-9]+', '', 'g')
            = COALESCE(ma.canonical_key, regexp_replace(lower(b.model), '[^a-z0-9]+', '', 'g'))
          AND ag.hour_start >= b.hour_start
          AND ag.hour_start < b.hour_start + interval '1 hour'
      )
    ORDER BY
      b.user_id, b.hour_start, b.source, b.model,
      b.total_tokens, b.input_tokens, b.output_tokens,
      b.cached_input_tokens, b.cache_creation_input_tokens,
      b.reasoning_output_tokens, b.conversations, b.cache_observed_input_tokens,
      b.credits, b.cost_cny, b.total_cost_usd,
      b.updated_at DESC
  )
  SELECT * FROM machine
  UNION ALL
  SELECT * FROM cursor_rows
  UNION ALL
  SELECT * FROM agent_rows
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_canonical_hourly(timestamptz, timestamptz, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_canonical_hourly(timestamptz, timestamptz, uuid, uuid)
  TO project_admin;

-- Account rows: same return signature as step 38, but the body now sums the
-- canonical rows (machine clusters + account-level cursor/agent2api).
CREATE OR REPLACE FUNCTION public.leaderboard_hourly_dedup_v2(
  p_from timestamptz,
  p_to timestamptz
) RETURNS TABLE (
  user_id uuid,
  source text,
  model text,
  hour_start timestamptz,
  total_tokens bigint,
  input_tokens bigint,
  output_tokens bigint,
  cached_input_tokens bigint,
  cache_creation_input_tokens bigint,
  reasoning_output_tokens bigint
)
LANGUAGE sql STABLE
SET search_path TO public, pg_temp
AS $func$
  SELECT
    c.user_id, c.source, c.model, c.hour_start,
    SUM(c.total_tokens)::bigint AS total_tokens,
    SUM(c.input_tokens)::bigint AS input_tokens,
    SUM(c.output_tokens)::bigint AS output_tokens,
    SUM(c.cached_input_tokens)::bigint AS cached_input_tokens,
    SUM(c.cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
    SUM(c.reasoning_output_tokens)::bigint AS reasoning_output_tokens
  FROM public.leaderboard_canonical_hourly(p_from, p_to) c
  GROUP BY c.user_id, c.source, c.model, c.hour_start
$func$;

-- Total shards: pass the UUID shard range into the canonical scan instead of
-- letting every shard re-aggregate all users through leaderboard_hourly_dedup_v2.
CREATE OR REPLACE FUNCTION public.leaderboard_usage_grouped_total_shard(
  p_to timestamptz,
  p_user_from uuid,
  p_user_to uuid
) RETURNS jsonb
LANGUAGE plpgsql STABLE
SET search_path TO public, pg_temp
SET work_mem TO '48MB'
SET hash_mem_multiplier TO '2'
SET statement_timeout TO '8s'
AS $func$
DECLARE
  v_through timestamptz;
  v_cut timestamptz;
  v_result jsonb;
BEGIN
  SELECT m.through INTO v_through
  FROM public.tokentracker_leaderboard_rollup_meta_v2 m
  WHERE m.id = 1;

  IF v_through IS NULL THEN
    RAISE EXCEPTION 'leaderboard v2 rollup is not initialized';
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
      FROM public.tokentracker_leaderboard_rollup_total_v2 r
      WHERE (p_user_from IS NULL OR r.user_id >= p_user_from)
        AND (p_user_to IS NULL OR r.user_id < p_user_to)

      UNION ALL

      SELECT
        c.user_id, c.source, c.model,
        public.leaderboard_pricing_tier(c.model, c.hour_start) AS pricing_tier,
        c.total_tokens, c.input_tokens, c.output_tokens,
        c.cached_input_tokens, c.cache_creation_input_tokens,
        c.reasoning_output_tokens
      FROM public.leaderboard_canonical_hourly(v_cut, p_to, p_user_from, p_user_to) c
      WHERE (p_user_from IS NULL OR c.user_id >= p_user_from)
        AND (p_user_to IS NULL OR c.user_id < p_user_to)
    ) u
    GROUP BY u.user_id, u.source, u.model, u.pricing_tier
  ) per_usm;

  RETURN COALESCE(v_result, '[]'::jsonb);
END
$func$;

-- Device rows: same jsonb signature, but derived from the same canonical rows.
-- TRAE CN and Cursor are no longer blanket-excluded; canonical assigns Cursor
-- and Agent2API to their owner device, machine sources to the winning device.
CREATE OR REPLACE FUNCTION public.leaderboard_usage_compact_by_device(
  p_from timestamptz,
  p_to timestamptz,
  p_user_from uuid DEFAULT NULL,
  p_user_to uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO '120s'
AS $func$
  WITH canon AS (
    SELECT
      c.user_id, c.device_id, d.device_name,
      c.source, c.model, c.hour_start,
      c.total_tokens, c.input_tokens, c.output_tokens,
      c.cached_input_tokens, c.cache_creation_input_tokens,
      c.reasoning_output_tokens, c.total_cost_usd,
      public.leaderboard_pricing_tier(c.model, c.hour_start) AS pricing_tier
    FROM public.leaderboard_canonical_hourly(p_from, p_to, p_user_from, p_user_to) c
    JOIN public.tokentracker_devices d
      ON d.id = c.device_id AND d.revoked_at IS NULL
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
$func$;

NOTIFY pgrst, 'reload schema';
