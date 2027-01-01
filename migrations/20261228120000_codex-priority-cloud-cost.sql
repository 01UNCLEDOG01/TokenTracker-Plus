-- Preserve Codex Priority token evidence through cloud ingest and account pricing.
-- Legacy rows/archive payloads have NULL subsets and coalesce to zero.
-- New trailing wire slots are backward/forward compatible with old readers.

ALTER TABLE public.tokentracker_hourly
  ADD COLUMN IF NOT EXISTS priority_input_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS priority_cached_input_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS priority_cache_creation_input_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS priority_output_tokens bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS priority_reasoning_output_tokens bigint NOT NULL DEFAULT 0;

-- Guard the subset at the storage layer too, so a writer that bypasses the RPC
-- cannot store more Priority tokens than the base column holds. Both stays
-- idempotent: a retried install must not fail on an existing constraint.
DO $priority_checks$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tokentracker_hourly_priority_nonnegative'
      AND conrelid = 'public.tokentracker_hourly'::regclass
  ) THEN
    ALTER TABLE public.tokentracker_hourly
      ADD CONSTRAINT tokentracker_hourly_priority_nonnegative CHECK (
        priority_input_tokens >= 0 AND priority_cached_input_tokens >= 0
        AND priority_cache_creation_input_tokens >= 0 AND priority_output_tokens >= 0
        AND priority_reasoning_output_tokens >= 0
      ) NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tokentracker_hourly_priority_subset'
      AND conrelid = 'public.tokentracker_hourly'::regclass
  ) THEN
    ALTER TABLE public.tokentracker_hourly
      ADD CONSTRAINT tokentracker_hourly_priority_subset CHECK (
        priority_input_tokens <= input_tokens
        AND priority_cached_input_tokens <= cached_input_tokens
        AND priority_cache_creation_input_tokens <= cache_creation_input_tokens
        AND priority_output_tokens <= output_tokens
        AND priority_reasoning_output_tokens <= output_tokens
      ) NOT VALID;
  END IF;
END;
$priority_checks$;

CREATE OR REPLACE FUNCTION public.leaderboard_source_hourly_priority(
  p_from timestamptz,
  p_to timestamptz,
  p_user_id uuid DEFAULT NULL,
  p_user_from uuid DEFAULT NULL,
  p_user_to uuid DEFAULT NULL,
  p_device_id uuid DEFAULT NULL,
  p_sources text[] DEFAULT NULL
) RETURNS TABLE (
  user_id uuid,
  device_id uuid,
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
  credits numeric,
  cost_cny numeric,
  total_cost_usd numeric,
  priority_input_tokens bigint,
  priority_cached_input_tokens bigint,
  priority_cache_creation_input_tokens bigint,
  priority_output_tokens bigint,
  priority_reasoning_output_tokens bigint,
  updated_at timestamptz
)
LANGUAGE plpgsql STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO '45s'
AS $func$
DECLARE
  v_has_archive boolean;
  v_has_rev boolean;
  v_bad_user uuid;
  v_bad_device uuid;
  v_bad_day date;
  v_rev_expr text;
  v_cold_rev_check text;
  v_sql text;
BEGIN
  IF p_from IS NOT NULL AND p_to IS NOT NULL AND p_to <= p_from THEN
    RETURN;
  END IF;

  IF p_user_from IS NOT NULL AND p_user_to IS NOT NULL AND p_user_to <= p_user_from THEN
    RETURN;
  END IF;

  v_has_archive :=
    to_regclass('public.tokentracker_usage_archive_manifest') IS NOT NULL
    AND to_regclass('public.tokentracker_usage_archive_generations') IS NOT NULL;

  IF NOT v_has_archive THEN
    RETURN QUERY
    SELECT
      h.user_id,
      h.device_id,
      h.hour_start,
      h.source,
      h.model,
      h.total_tokens::bigint,
      h.input_tokens::bigint,
      h.output_tokens::bigint,
      h.cached_input_tokens::bigint,
      h.cache_creation_input_tokens::bigint,
      h.reasoning_output_tokens::bigint,
      h.conversations::bigint,
      COALESCE(h.cache_observed_input_tokens, 0)::bigint,
      COALESCE(h.credits, 0)::numeric,
      COALESCE(h.cost_cny, 0)::numeric,
      COALESCE(h.total_cost_usd, 0)::numeric,
      COALESCE(h.priority_input_tokens, 0)::bigint AS priority_input_tokens,
      COALESCE(h.priority_cached_input_tokens, 0)::bigint AS priority_cached_input_tokens,
      COALESCE(h.priority_cache_creation_input_tokens, 0)::bigint AS priority_cache_creation_input_tokens,
      COALESCE(h.priority_output_tokens, 0)::bigint AS priority_output_tokens,
      COALESCE(h.priority_reasoning_output_tokens, 0)::bigint AS priority_reasoning_output_tokens,
      h.updated_at
    FROM public.tokentracker_hourly h
    WHERE (p_user_id IS NULL OR h.user_id = p_user_id)
      AND (p_user_from IS NULL OR h.user_id >= p_user_from)
      AND (p_user_to IS NULL OR h.user_id < p_user_to)
      AND (p_device_id IS NULL OR h.device_id = p_device_id)
      AND (p_from IS NULL OR h.hour_start >= p_from)
      AND (p_to IS NULL OR h.hour_start < p_to)
      AND (p_sources IS NULL OR h.source = ANY(p_sources));
    RETURN;
  END IF;

  v_has_rev := EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public.tokentracker_hourly'::regclass
      AND attname = 'archive_revision'
      AND NOT attisdropped
  );
  v_rev_expr := CASE WHEN v_has_rev THEN 'h.archive_revision::bigint' ELSE '0::bigint' END;
  v_cold_rev_check := CASE WHEN v_has_rev THEN ' OR c.archive_revision IS NULL' ELSE '' END;

  -- Fail closed if any archive manifest entry in the scoped shard/user/window
  -- points to a missing, uncommitted, payload-less, checksum-mismatched, or
  -- out-of-scope generation.
  EXECUTE format($chk$
    SELECT m.user_id, m.device_id, m.day
    FROM public.tokentracker_usage_archive_manifest m
    LEFT JOIN public.tokentracker_usage_archive_generations g
      ON g.id = m.generation_id
    WHERE ($1 IS NULL OR m.user_id = $1)
      AND ($2 IS NULL OR m.user_id >= $2)
      AND ($3 IS NULL OR m.user_id < $3)
      AND ($4 IS NULL OR m.device_id = $4)
      AND ($5 IS NULL OR m.day >= ($5 AT TIME ZONE 'UTC')::date)
      AND ($6 IS NULL OR m.day <= (($6 - interval '1 microsecond') AT TIME ZONE 'UTC')::date)
      AND (
        g.id IS NULL
        OR g.status <> 'committed'
        OR g.payload IS NULL
        OR jsonb_typeof(g.payload) <> 'array'
        OR md5(g.payload::text) <> g.checksum
        OR jsonb_array_length(g.payload) <> g.row_count
        OR EXISTS (
          SELECT 1
          FROM jsonb_populate_recordset(NULL::public.tokentracker_hourly, g.payload) c
          WHERE c.user_id IS DISTINCT FROM m.user_id
             OR c.device_id IS DISTINCT FROM m.device_id
             OR (c.hour_start AT TIME ZONE 'UTC')::date IS DISTINCT FROM m.day
             %s
        )
      )
    ORDER BY m.day, m.user_id, m.device_id
    LIMIT 1
  $chk$, v_cold_rev_check)
  INTO v_bad_user, v_bad_device, v_bad_day
  USING p_user_id, p_user_from, p_user_to, p_device_id, p_from, p_to;

  IF v_bad_day IS NOT NULL THEN
    RAISE EXCEPTION 'archive integrity check failed for user % device % day %',
      v_bad_user, v_bad_device, v_bad_day;
  END IF;

  v_sql := format($dyn$
    WITH candidates AS (
      SELECT
        h.user_id,
        h.device_id,
        h.hour_start,
        h.source,
        h.model,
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
        COALESCE(h.priority_input_tokens, 0)::bigint AS priority_input_tokens,
        COALESCE(h.priority_cached_input_tokens, 0)::bigint AS priority_cached_input_tokens,
        COALESCE(h.priority_cache_creation_input_tokens, 0)::bigint AS priority_cache_creation_input_tokens,
        COALESCE(h.priority_output_tokens, 0)::bigint AS priority_output_tokens,
        COALESCE(h.priority_reasoning_output_tokens, 0)::bigint AS priority_reasoning_output_tokens,
        h.updated_at,
        %s AS rev
      FROM public.tokentracker_hourly h
      WHERE ($1 IS NULL OR h.user_id = $1)
        AND ($2 IS NULL OR h.user_id >= $2)
        AND ($3 IS NULL OR h.user_id < $3)
        AND ($4 IS NULL OR h.device_id = $4)
        AND ($5 IS NULL OR h.hour_start >= $5)
        AND ($6 IS NULL OR h.hour_start < $6)
        AND ($7 IS NULL OR h.source = ANY($7))

      UNION ALL

      SELECT
        h.user_id,
        h.device_id,
        h.hour_start,
        h.source,
        h.model,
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
        COALESCE(h.priority_input_tokens, 0)::bigint AS priority_input_tokens,
        COALESCE(h.priority_cached_input_tokens, 0)::bigint AS priority_cached_input_tokens,
        COALESCE(h.priority_cache_creation_input_tokens, 0)::bigint AS priority_cache_creation_input_tokens,
        COALESCE(h.priority_output_tokens, 0)::bigint AS priority_output_tokens,
        COALESCE(h.priority_reasoning_output_tokens, 0)::bigint AS priority_reasoning_output_tokens,
        h.updated_at,
        %s AS rev
      FROM public.tokentracker_usage_archive_manifest m
      JOIN public.tokentracker_usage_archive_generations g
        ON g.id = m.generation_id AND g.status = 'committed'
      CROSS JOIN LATERAL jsonb_populate_recordset(NULL::public.tokentracker_hourly, g.payload) h
      WHERE ($1 IS NULL OR m.user_id = $1)
        AND ($2 IS NULL OR m.user_id >= $2)
        AND ($3 IS NULL OR m.user_id < $3)
        AND ($4 IS NULL OR m.device_id = $4)
        AND ($5 IS NULL OR m.day >= ($5 AT TIME ZONE 'UTC')::date)
        AND ($6 IS NULL OR m.day <= (($6 - interval '1 microsecond') AT TIME ZONE 'UTC')::date)
        AND ($5 IS NULL OR h.hour_start >= $5)
        AND ($6 IS NULL OR h.hour_start < $6)
        AND ($7 IS NULL OR h.source = ANY($7))
    )
    SELECT DISTINCT ON (c.user_id, c.device_id, c.hour_start, c.source, c.model)
      c.user_id, c.device_id, c.hour_start, c.source, c.model,
      c.total_tokens, c.input_tokens, c.output_tokens,
      c.cached_input_tokens, c.cache_creation_input_tokens,
      c.reasoning_output_tokens, c.conversations,
      c.cache_observed_input_tokens, c.credits, c.cost_cny,
      c.total_cost_usd,
      c.priority_input_tokens, c.priority_cached_input_tokens,
      c.priority_cache_creation_input_tokens, c.priority_output_tokens,
      c.priority_reasoning_output_tokens, c.updated_at
    FROM candidates c
    ORDER BY c.user_id, c.device_id, c.hour_start, c.source, c.model,
      c.rev DESC, c.updated_at DESC
  $dyn$, v_rev_expr, v_rev_expr);

  RETURN QUERY EXECUTE v_sql
    USING p_user_id, p_user_from, p_user_to, p_device_id, p_from, p_to, p_sources;
END
$func$;
REVOKE ALL ON FUNCTION public.leaderboard_source_hourly_priority(timestamptz, timestamptz, uuid, uuid, uuid, uuid, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_source_hourly_priority(timestamptz, timestamptz, uuid, uuid, uuid, uuid, text[]) TO project_admin, service_role;

CREATE OR REPLACE FUNCTION public.account_usage_canonical_rows_scoped_priority(
  p_user_id uuid,
  p_device_ids uuid[],
  p_from timestamptz,
  p_to timestamptz,
  p_unowned_mode text DEFAULT 'none'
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
  priority_input_tokens bigint,
  priority_cached_input_tokens bigint,
  priority_cache_creation_input_tokens bigint,
  priority_output_tokens bigint,
  priority_reasoning_output_tokens bigint,
  credits numeric,
  cost_cny numeric
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO public, pg_temp
SET statement_timeout TO '25s'
AS $func$
BEGIN
  RETURN QUERY
  WITH raw_window AS MATERIALIZED (
    SELECT s.*
    FROM public.leaderboard_source_hourly_priority(
      p_from,
      p_to + interval '1 hour',
      p_user_id,
      NULL,
      NULL,
      NULL,
      NULL
    ) s
  ), owners AS MATERIALIZED (
    SELECT
      CASE WHEN EXISTS (
        SELECT 1 FROM raw_window rw
        WHERE rw.source = 'cursor' AND rw.hour_start >= p_from AND rw.hour_start < p_to
      ) THEN public.leaderboard_source_owner(p_user_id, 'cursor') ELSE NULL END AS cursor_id,
      CASE WHEN EXISTS (
        SELECT 1 FROM raw_window rw
        WHERE rw.source = 'agent2api' AND rw.hour_start >= p_from AND rw.hour_start < p_to
      ) THEN public.leaderboard_source_owner(p_user_id, 'agent2api') ELSE NULL END AS gateway_id
  ), base AS MATERIALIZED (
    SELECT
      h.device_id, h.hour_start, h.source, h.model,
      h.total_tokens, h.input_tokens, h.output_tokens,
      h.cached_input_tokens, h.cache_creation_input_tokens,
      h.reasoning_output_tokens, h.conversations,
      h.cache_observed_input_tokens, h.total_cost_usd,
      h.priority_input_tokens, h.priority_cached_input_tokens,
      h.priority_cache_creation_input_tokens, h.priority_output_tokens,
      h.priority_reasoning_output_tokens,
      h.credits, h.cost_cny, h.updated_at
    FROM raw_window h
    WHERE h.hour_start >= p_from AND h.hour_start < p_to
      AND (
        h.source = 'cursor'
        OR (
          h.source NOT IN ('cursor')
          AND (
            h.source = 'agent2api'
            OR (p_unowned_mode <> 'only' AND h.device_id = ANY(p_device_ids))
          )
          AND (
            h.source <> 'trae'
            OR h.total_tokens <= 0
            OR NOT EXISTS (
              SELECT 1 FROM raw_window tc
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
              SELECT 1 FROM raw_window ag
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
      mac.priority_input_tokens, mac.priority_cached_input_tokens,
      mac.priority_cache_creation_input_tokens, mac.priority_output_tokens,
      mac.priority_reasoning_output_tokens,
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
      h.priority_input_tokens, h.priority_cached_input_tokens,
      h.priority_cache_creation_input_tokens, h.priority_output_tokens,
      h.priority_reasoning_output_tokens,
        h.credits, h.cost_cny
      FROM base h
      LEFT JOIN public.tokentracker_device_machine dm ON dm.device_id = h.device_id
      WHERE p_unowned_mode <> 'only'
        AND h.source NOT IN ('cursor', 'agent2api')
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
      d.priority_input_tokens, d.priority_cached_input_tokens,
      d.priority_cache_creation_input_tokens, d.priority_output_tokens,
      d.priority_reasoning_output_tokens,
      d.credits, d.cost_cny
    FROM (
      SELECT DISTINCT ON (h.hour_start, h.source, h.model)
        h.hour_start, h.source, h.model,
        h.total_tokens, h.input_tokens, h.output_tokens,
        h.cached_input_tokens, h.cache_creation_input_tokens,
        h.reasoning_output_tokens, h.conversations,
        h.cache_observed_input_tokens, h.total_cost_usd,
      h.priority_input_tokens, h.priority_cached_input_tokens,
      h.priority_cache_creation_input_tokens, h.priority_output_tokens,
      h.priority_reasoning_output_tokens,
        h.credits, h.cost_cny
      FROM base h
      CROSS JOIN owners o
      WHERE h.source = 'cursor'
        AND (
          CASE p_unowned_mode
            WHEN 'only' THEN o.cursor_id IS NULL
            WHEN 'include' THEN o.cursor_id IS NULL OR o.cursor_id = ANY(p_device_ids)
            ELSE cardinality(p_device_ids) = 0 OR (o.cursor_id IS NOT NULL AND o.cursor_id = ANY(p_device_ids))
          END
        )
      ORDER BY h.hour_start, h.source, h.model, h.total_tokens DESC, h.updated_at DESC
    ) d

    UNION ALL

    SELECT g.hour_start, g.source, g.model,
      g.total_tokens, g.input_tokens, g.output_tokens,
      g.cached_input_tokens, g.cache_creation_input_tokens,
      g.reasoning_output_tokens, g.conversations,
      g.cache_observed_input_tokens, g.total_cost_usd,
      g.priority_input_tokens, g.priority_cached_input_tokens,
      g.priority_cache_creation_input_tokens, g.priority_output_tokens,
      g.priority_reasoning_output_tokens,
      g.credits, g.cost_cny
    FROM (
      SELECT DISTINCT ON (
        h.hour_start, h.source, h.model,
        h.total_tokens, h.input_tokens, h.output_tokens,
        h.cached_input_tokens, h.cache_creation_input_tokens,
        h.reasoning_output_tokens, h.conversations,
        h.cache_observed_input_tokens, h.total_cost_usd,
      h.priority_input_tokens, h.priority_cached_input_tokens,
      h.priority_cache_creation_input_tokens, h.priority_output_tokens,
      h.priority_reasoning_output_tokens,
        h.credits, h.cost_cny
      )
        h.hour_start, h.source, h.model,
        h.total_tokens, h.input_tokens, h.output_tokens,
        h.cached_input_tokens, h.cache_creation_input_tokens,
        h.reasoning_output_tokens, h.conversations,
        h.cache_observed_input_tokens, h.total_cost_usd,
      h.priority_input_tokens, h.priority_cached_input_tokens,
      h.priority_cache_creation_input_tokens, h.priority_output_tokens,
      h.priority_reasoning_output_tokens,
        h.credits, h.cost_cny
      FROM base h
      CROSS JOIN owners o
      WHERE h.source = 'agent2api'
        AND (
          CASE p_unowned_mode
            WHEN 'only' THEN o.gateway_id IS NULL
            WHEN 'include' THEN o.gateway_id IS NULL OR o.gateway_id = ANY(p_device_ids)
            ELSE cardinality(p_device_ids) = 0 OR (o.gateway_id IS NOT NULL AND o.gateway_id = ANY(p_device_ids))
          END
        )
      ORDER BY h.hour_start, h.source, h.model,
        h.total_tokens, h.input_tokens, h.output_tokens,
        h.cached_input_tokens, h.cache_creation_input_tokens,
        h.reasoning_output_tokens, h.conversations,
        h.cache_observed_input_tokens, h.total_cost_usd,
      h.priority_input_tokens, h.priority_cached_input_tokens,
      h.priority_cache_creation_input_tokens, h.priority_output_tokens,
      h.priority_reasoning_output_tokens,
        h.credits, h.cost_cny,
        h.updated_at DESC
    ) g
  )
  SELECT h.hour_start, h.source, h.model,
         h.total_tokens, h.input_tokens, h.output_tokens,
         h.cached_input_tokens, h.cache_creation_input_tokens,
         h.reasoning_output_tokens, h.conversations,
         h.cache_observed_input_tokens, h.total_cost_usd,
      h.priority_input_tokens, h.priority_cached_input_tokens,
      h.priority_cache_creation_input_tokens, h.priority_output_tokens,
      h.priority_reasoning_output_tokens,
         h.credits, h.cost_cny
  FROM hourly h;
END
$func$;
REVOKE ALL ON FUNCTION public.account_usage_canonical_rows_scoped_priority(uuid, uuid[], timestamptz, timestamptz, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_usage_canonical_rows_scoped_priority(uuid, uuid[], timestamptz, timestamptz, text) TO project_admin, service_role;

CREATE OR REPLACE FUNCTION public.account_usage_grouped_scoped_priority(
  p_user_id uuid,
  p_device_ids uuid[],
  p_from timestamptz,
  p_to timestamptz,
  p_trunc text,
  p_tz text,
  p_offset_min integer,
  p_unowned_mode text DEFAULT 'none'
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
    SELECT * FROM public.account_usage_canonical_rows_scoped_priority(
      p_user_id, p_device_ids, p_from, p_to, COALESCE(p_unowned_mode, 'none')
    )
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
      priority_input_tokens, priority_cached_input_tokens,
      priority_cache_creation_input_tokens, priority_output_tokens,
      priority_reasoning_output_tokens,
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
      SUM(priority_input_tokens)::bigint AS priority_input_tokens,
      SUM(priority_cached_input_tokens)::bigint AS priority_cached_input_tokens,
      SUM(priority_cache_creation_input_tokens)::bigint AS priority_cache_creation_input_tokens,
      SUM(priority_output_tokens)::bigint AS priority_output_tokens,
      SUM(priority_reasoning_output_tokens)::bigint AS priority_reasoning_output_tokens,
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
REVOKE ALL ON FUNCTION public.account_usage_grouped_scoped_priority(uuid, uuid[], timestamptz, timestamptz, text, text, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_usage_grouped_scoped_priority(uuid, uuid[], timestamptz, timestamptz, text, text, integer, text) TO project_admin;

CREATE OR REPLACE FUNCTION public.account_usage_grouped_v2(
  p_user_id uuid,
  p_device_id uuid,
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
  WITH active AS (
    SELECT COALESCE(array_agg(d.id ORDER BY d.id), ARRAY[]::uuid[]) AS ids
    FROM public.tokentracker_devices d
    WHERE d.user_id = p_user_id AND d.revoked_at IS NULL
  ), scoped AS (
    SELECT ids,
      CASE WHEN p_device_id IS NOT NULL AND p_device_id = ANY(ids)
        THEN ARRAY[p_device_id]::uuid[] ELSE ids END AS selected_ids
    FROM active
  )
  SELECT CASE
    WHEN p_device_id IS NOT NULL AND NOT (p_device_id = ANY(ids)) THEN '[]'::jsonb
    ELSE public.account_usage_grouped_scoped_priority(
      p_user_id, selected_ids, p_from, p_to, p_trunc, p_tz, p_offset_min,
      CASE WHEN p_device_id IS NULL THEN 'include' ELSE 'none' END
    )
  END
  FROM scoped
$func$;
REVOKE ALL ON FUNCTION public.account_usage_grouped_v2(uuid, uuid, timestamptz, timestamptz, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_usage_grouped_v2(uuid, uuid, timestamptz, timestamptz, text, text, integer) TO project_admin;

CREATE OR REPLACE FUNCTION public.account_summary_compact(
  p_user_id uuid,
  p_device_id uuid,
  p_from timestamptz,
  p_to timestamptz,
  p_tz text,
  p_offset_min integer,
  p_range_from text,
  p_range_to text
) RETURNS jsonb
LANGUAGE sql
VOLATILE
SET search_path TO 'public', 'pg_temp'
SET statement_timeout TO '8s'
AS $fn$
  WITH raw AS (
    SELECT public.account_usage_grouped_cached(
      p_user_id, p_device_id, p_from, p_to, 'day', p_tz, p_offset_min
    ) AS j
  ), g AS (
    SELECT
      e->>'bucket' AS bucket,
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
      COALESCE((e->>'priority_input_tokens')::bigint, 0) AS priority_input_tokens,
      COALESCE((e->>'priority_cached_input_tokens')::bigint, 0) AS priority_cached_input_tokens,
      COALESCE((e->>'priority_cache_creation_input_tokens')::bigint, 0) AS priority_cache_creation_input_tokens,
      COALESCE((e->>'priority_output_tokens')::bigint, 0) AS priority_output_tokens,
      COALESCE((e->>'priority_reasoning_output_tokens')::bigint, 0) AS priority_reasoning_output_tokens,
      COALESCE((e->>'conversations')::bigint, 0) AS conversations
    FROM raw, jsonb_array_elements(raw.j) e
  ), in_range AS (
    SELECT * FROM g WHERE bucket >= p_range_from AND bucket <= p_range_to
  ), dims AS (
    SELECT source, model, pricing_tier,
      SUM(input_tokens) AS i,
      SUM(output_tokens) AS o,
      SUM(cached_input_tokens) AS cr,
      SUM(cache_creation_input_tokens) AS cw,
      SUM(reasoning_output_tokens) AS rs,
      SUM(cache_observed_input_tokens) AS ob,
      SUM(priority_input_tokens) AS pi,
      SUM(priority_cached_input_tokens) AS pcr,
      SUM(priority_cache_creation_input_tokens) AS pcw,
      SUM(priority_output_tokens) AS po,
      SUM(priority_reasoning_output_tokens) AS pr
    FROM in_range
    GROUP BY source, model, pricing_tier
  ), days AS (
    SELECT bucket, SUM(total_tokens) AS t, SUM(conversations) AS c
    FROM g GROUP BY bucket
  )
  SELECT jsonb_build_object(
    'cost_dims', COALESCE(
      (SELECT jsonb_agg(jsonb_build_array(source, model, pricing_tier, i, o, cr, cw, rs, ob, pi, pcr, pcw, po, pr)
                        ORDER BY source, model, pricing_tier) FROM dims),
      '[]'::jsonb),
    'day_rollup', COALESCE(
      (SELECT jsonb_agg(jsonb_build_array(bucket, t, c) ORDER BY bucket) FROM days),
      '[]'::jsonb),
    'range_totals', (SELECT jsonb_build_object(
        'total_tokens', COALESCE(SUM(total_tokens), 0),
        'input_tokens', COALESCE(SUM(input_tokens), 0),
        'output_tokens', COALESCE(SUM(output_tokens), 0),
        'cached_input_tokens', COALESCE(SUM(cached_input_tokens), 0),
        'cache_creation_input_tokens', COALESCE(SUM(cache_creation_input_tokens), 0),
        'reasoning_output_tokens', COALESCE(SUM(reasoning_output_tokens), 0),
        'conversation_count', COALESCE(SUM(conversations), 0),
        'active_days', COUNT(DISTINCT bucket)
      ) FROM in_range)
  )
$fn$;
REVOKE ALL ON FUNCTION public.account_summary_compact(uuid, uuid, timestamptz, timestamptz, text, integer, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_summary_compact(uuid, uuid, timestamptz, timestamptz, text, integer, text, text) TO project_admin;

CREATE OR REPLACE FUNCTION public.account_summary_wire(
  p_user_id uuid,
  p_device_id uuid,
  p_from timestamptz,
  p_to timestamptz,
  p_tz text,
  p_offset_min integer,
  p_range_from text,
  p_range_to text
) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER
SET search_path TO 'public', 'pg_temp'
SET statement_timeout TO '8s'
AS $fn$

  WITH raw AS MATERIALIZED (SELECT public.account_summary_compact(p_user_id, p_device_id, p_from, p_to, p_tz, p_offset_min, p_range_from, p_range_to) AS j),
  dims AS (
    SELECT value AS row, ordinality AS ord
    FROM raw, jsonb_array_elements(raw.j->'cost_dims') WITH ORDINALITY
  ), sources AS (
    SELECT name, row_number() OVER (ORDER BY name) - 1 AS idx
    FROM (SELECT DISTINCT row->0 AS name FROM dims) names
  ), models AS (
    SELECT name, row_number() OVER (ORDER BY name) - 1 AS idx
    FROM (SELECT DISTINCT row->1 AS name FROM dims) names
  ), tiers AS (
    SELECT name, row_number() OVER (ORDER BY name) - 1 AS idx
    FROM (SELECT DISTINCT row->2 AS name FROM dims) names
  ), indexed AS (
    SELECT ord, jsonb_build_array(s.idx, m.idx, t.idx, row->3, row->4, row->5, row->6, row->7, row->8, row->9, row->10, row->11, row->12, row->13) AS row
    FROM dims
    JOIN sources s ON s.name = row->0
    JOIN models m ON m.name = row->1
    JOIN tiers t ON t.name = row->2
  ), packed_dims AS (
    SELECT ord, (
      SELECT jsonb_agg(value ORDER BY token_ord)
      FROM jsonb_array_elements(row) WITH ORDINALITY AS tokens(value, token_ord)
      WHERE token_ord <= GREATEST(3, COALESCE((
        SELECT MAX(last_ord)
        FROM jsonb_array_elements(row) WITH ORDINALITY AS last_value(value, last_ord)
        WHERE last_value.value <> '0'::jsonb
      ), 3))
    ) AS row FROM indexed
  ), days AS (
    SELECT value AS row, ordinality AS ord
    FROM raw, jsonb_array_elements(raw.j->'day_rollup') WITH ORDINALITY
  ), day_start AS (
    SELECT MIN(row->>0) AS day FROM days
  ), packed_days AS (
    SELECT ord, jsonb_build_array((row->>0)::date - day::date, row->1, row->2) AS row
    FROM days CROSS JOIN day_start
  ), candidate AS (
    SELECT jsonb_build_object(
      'source_names', COALESCE((SELECT jsonb_agg(name ORDER BY idx) FROM sources), '[]'::jsonb),
      'model_names', COALESCE((SELECT jsonb_agg(name ORDER BY idx) FROM models), '[]'::jsonb),
      'pricing_tiers', COALESCE((SELECT jsonb_agg(name ORDER BY idx) FROM tiers), '[]'::jsonb),
      'cost_dims', COALESCE((SELECT jsonb_agg(row ORDER BY ord) FROM packed_dims), '[]'::jsonb),
      'day_start', (SELECT day FROM day_start),
      'day_rollup', COALESCE((SELECT jsonb_agg(row ORDER BY ord) FROM packed_days), '[]'::jsonb),
      'range_totals', jsonb_build_array(raw.j->'range_totals'->'total_tokens', raw.j->'range_totals'->'input_tokens', raw.j->'range_totals'->'output_tokens', raw.j->'range_totals'->'cached_input_tokens', raw.j->'range_totals'->'cache_creation_input_tokens', raw.j->'range_totals'->'reasoning_output_tokens', raw.j->'range_totals'->'conversation_count', raw.j->'range_totals'->'active_days')
    ) AS wire FROM raw
  )
  SELECT CASE WHEN octet_length(wire::text) < octet_length(raw.j::text)
    THEN wire ELSE raw.j END
  FROM candidate CROSS JOIN raw
$fn$;
REVOKE ALL ON FUNCTION public.account_summary_wire(uuid, uuid, timestamptz, timestamptz, text, integer, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_summary_wire(uuid, uuid, timestamptz, timestamptz, text, integer, text, text) TO project_admin;

CREATE OR REPLACE FUNCTION public.account_daily_compact(
  p_user_id uuid,
  p_device_id uuid,
  p_from timestamptz,
  p_to timestamptz,
  p_tz text,
  p_offset_min integer,
  p_range_from text,
  p_range_to text
) RETURNS jsonb
LANGUAGE sql
VOLATILE
SET search_path TO 'public', 'pg_temp'
SET statement_timeout TO '8s'
AS $fn$
  WITH raw AS (
    SELECT public.account_usage_grouped_cached(
      p_user_id, p_device_id, p_from, p_to, 'day', p_tz, p_offset_min
    ) AS j
  ), g AS (
    SELECT
      e->>'bucket' AS bucket,
      e->>'source' AS source,
      e->>'model' AS model,
      e->>'pricing_tier' AS pricing_tier,
      COALESCE(NULLIF(e->>'model', ''), 'unknown') AS model_key,
      COALESCE((e->>'total_tokens')::bigint, 0) AS total_tokens,
      COALESCE((e->>'input_tokens')::bigint, 0) AS input_tokens,
      COALESCE((e->>'output_tokens')::bigint, 0) AS output_tokens,
      COALESCE((e->>'cached_input_tokens')::bigint, 0) AS cached_input_tokens,
      COALESCE((e->>'cache_creation_input_tokens')::bigint, 0) AS cache_creation_input_tokens,
      COALESCE((e->>'reasoning_output_tokens')::bigint, 0) AS reasoning_output_tokens,
      COALESCE((e->>'cache_observed_input_tokens')::bigint, 0) AS cache_observed_input_tokens,
      COALESCE((e->>'priority_input_tokens')::bigint, 0) AS priority_input_tokens,
      COALESCE((e->>'priority_cached_input_tokens')::bigint, 0) AS priority_cached_input_tokens,
      COALESCE((e->>'priority_cache_creation_input_tokens')::bigint, 0) AS priority_cache_creation_input_tokens,
      COALESCE((e->>'priority_output_tokens')::bigint, 0) AS priority_output_tokens,
      COALESCE((e->>'priority_reasoning_output_tokens')::bigint, 0) AS priority_reasoning_output_tokens,
      COALESCE((e->>'conversations')::bigint, 0) AS conversations
    FROM raw, jsonb_array_elements(raw.j) e
    WHERE e->>'bucket' >= p_range_from AND e->>'bucket' <= p_range_to
  ), per_day_model AS (
    SELECT bucket, model_key, SUM(total_tokens) AS mt
    FROM g GROUP BY bucket, model_key
  ), models AS (
    SELECT bucket, jsonb_object_agg(model_key, mt) AS mm
    FROM per_day_model GROUP BY bucket
  ), days AS (
    SELECT bucket,
      SUM(total_tokens) AS tt, SUM(input_tokens) AS i, SUM(output_tokens) AS o,
      SUM(cached_input_tokens) AS cr, SUM(cache_creation_input_tokens) AS cw,
      SUM(reasoning_output_tokens) AS rs, SUM(conversations) AS cv
    FROM g GROUP BY bucket
  ), cost AS (
    SELECT bucket, source, model, pricing_tier,
      SUM(input_tokens) AS i, SUM(output_tokens) AS o,
      SUM(cached_input_tokens) AS cr, SUM(cache_creation_input_tokens) AS cw,
      SUM(reasoning_output_tokens) AS rs,
      SUM(cache_observed_input_tokens) AS ob,
      SUM(priority_input_tokens) AS pi,
      SUM(priority_cached_input_tokens) AS pcr,
      SUM(priority_cache_creation_input_tokens) AS pcw,
      SUM(priority_output_tokens) AS po,
      SUM(priority_reasoning_output_tokens) AS pr
    FROM g GROUP BY bucket, source, model, pricing_tier
  )
  SELECT jsonb_build_object(
    'days', COALESCE(
      (SELECT jsonb_agg(jsonb_build_array(d.bucket, d.tt, d.i, d.o, d.cr, d.cw, d.rs, d.cv, m.mm)
                        ORDER BY d.bucket)
       FROM days d JOIN models m ON m.bucket = d.bucket),
      '[]'::jsonb),
    'cost_dims', COALESCE(
      (SELECT jsonb_agg(jsonb_build_array(bucket, source, model, pricing_tier, i, o, cr, cw, rs, ob, pi, pcr, pcw, po, pr)
                        ORDER BY bucket, source, model, pricing_tier) FROM cost),
      '[]'::jsonb)
  )
$fn$;
REVOKE ALL ON FUNCTION public.account_daily_compact(uuid, uuid, timestamptz, timestamptz, text, integer, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_daily_compact(uuid, uuid, timestamptz, timestamptz, text, integer, text, text) TO project_admin;

CREATE OR REPLACE FUNCTION public.account_daily_wire(
  p_user_id uuid,
  p_device_id uuid,
  p_from timestamptz,
  p_to timestamptz,
  p_tz text,
  p_offset_min integer,
  p_range_from text,
  p_range_to text
) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER
SET search_path TO 'public', 'pg_temp'
SET statement_timeout TO '15s'
AS $fn$

  WITH raw AS MATERIALIZED (SELECT public.account_daily_compact(p_user_id, p_device_id, p_from, p_to, p_tz, p_offset_min, p_range_from, p_range_to) AS j),
  days AS (
    SELECT value AS row, ordinality AS day_ord
    FROM raw, jsonb_array_elements(raw.j->'days') WITH ORDINALITY
  ), cost AS (
    SELECT value AS row, ordinality AS cost_ord
    FROM raw, jsonb_array_elements(raw.j->'cost_dims') WITH ORDINALITY
  ), model_names AS (
    SELECT to_jsonb(key) AS name
    FROM days, jsonb_each(COALESCE(NULLIF(row->8, 'null'::jsonb), '{}'::jsonb))
    UNION SELECT row->2 FROM cost
  ), models AS (
    SELECT name, row_number() OVER (ORDER BY name) - 1 AS idx FROM model_names
  ), sources AS (
    SELECT name, row_number() OVER (ORDER BY name) - 1 AS idx
    FROM (SELECT DISTINCT row->1 AS name FROM cost) names
  ), tiers AS (
    SELECT name, row_number() OVER (ORDER BY name) - 1 AS idx
    FROM (SELECT DISTINCT row->3 AS name FROM cost) names
  ), packed_days AS (
    SELECT day_ord, jsonb_build_array(
      row->0, row->1, row->2, row->3, row->4, row->5, row->6, row->7,
      CASE WHEN row->8 = 'null'::jsonb THEN 'null'::jsonb ELSE COALESCE((
        SELECT jsonb_agg(v ORDER BY model_ord, part)
        FROM jsonb_each(row->8) WITH ORDINALITY AS m(name, tokens, model_ord)
        JOIN models d ON d.name = to_jsonb(m.name)
        CROSS JOIN LATERAL (VALUES (0, to_jsonb(d.idx)), (1, m.tokens)) AS pairs(part, v)
      ), '[]'::jsonb) END
    ) AS row FROM days
  ), packed_cost AS (
    SELECT cost_ord, jsonb_build_array(
      row->0, s.idx, m.idx, t.idx, row->4, row->5, row->6, row->7, row->8, row->9, row->10, row->11, row->12, row->13, row->14
    ) AS row FROM cost
    JOIN sources s ON s.name = row->1
    JOIN models m ON m.name = row->2
    JOIN tiers t ON t.name = row->3
  )
  SELECT jsonb_build_object(
    'model_names', COALESCE((SELECT jsonb_agg(name ORDER BY idx) FROM models), '[]'::jsonb),
    'source_names', COALESCE((SELECT jsonb_agg(name ORDER BY idx) FROM sources), '[]'::jsonb),
    'pricing_tiers', COALESCE((SELECT jsonb_agg(name ORDER BY idx) FROM tiers), '[]'::jsonb),
    'days', COALESCE((SELECT jsonb_agg(row ORDER BY day_ord) FROM packed_days), '[]'::jsonb),
    'cost_dims', COALESCE((SELECT jsonb_agg(row ORDER BY cost_ord) FROM packed_cost), '[]'::jsonb)
  )
$fn$;
REVOKE ALL ON FUNCTION public.account_daily_wire(uuid, uuid, timestamptz, timestamptz, text, integer, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_daily_wire(uuid, uuid, timestamptz, timestamptz, text, integer, text, text) TO project_admin;

CREATE OR REPLACE FUNCTION public.account_model_breakdown_compact(
  p_user_id uuid,
  p_device_id uuid,
  p_from timestamptz,
  p_to timestamptz,
  p_tz text,
  p_offset_min integer,
  p_range_from text,
  p_range_to text
) RETURNS jsonb
LANGUAGE sql
VOLATILE
SET search_path TO 'public', 'pg_temp'
SET statement_timeout TO '15s'
AS $fn$
  WITH raw AS (
    SELECT public.account_usage_grouped_cached(
      p_user_id, p_device_id, p_from, p_to, 'day', p_tz, p_offset_min
    ) AS j
  ), g AS (
    SELECT
      e->>'bucket' AS bucket,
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
      COALESCE((e->>'priority_input_tokens')::bigint, 0) AS priority_input_tokens,
      COALESCE((e->>'priority_cached_input_tokens')::bigint, 0) AS priority_cached_input_tokens,
      COALESCE((e->>'priority_cache_creation_input_tokens')::bigint, 0) AS priority_cache_creation_input_tokens,
      COALESCE((e->>'priority_output_tokens')::bigint, 0) AS priority_output_tokens,
      COALESCE((e->>'priority_reasoning_output_tokens')::bigint, 0) AS priority_reasoning_output_tokens,
      COALESCE((e->>'credits')::numeric, 0) AS credits,
      COALESCE((e->>'cost_cny')::numeric, 0) AS cost_cny,
      COALESCE((e->>'conversations')::bigint, 0) AS conversations
    FROM raw, jsonb_array_elements(raw.j) e
  ), dims AS (
    SELECT source, model, pricing_tier,
      SUM(total_tokens) AS tt,
      SUM(input_tokens) AS i,
      SUM(output_tokens) AS o,
      SUM(cached_input_tokens) AS cr,
      SUM(cache_creation_input_tokens) AS cw,
      SUM(reasoning_output_tokens) AS rs,
      SUM(cache_observed_input_tokens) AS ob,
      SUM(credits) AS crd,
      SUM(cost_cny) AS cny,
      SUM(conversations) AS conv,
      SUM(priority_input_tokens) AS pi,
      SUM(priority_cached_input_tokens) AS pcr,
      SUM(priority_cache_creation_input_tokens) AS pcw,
      SUM(priority_output_tokens) AS po,
      SUM(priority_reasoning_output_tokens) AS pr
    FROM g
    WHERE bucket >= p_range_from AND bucket <= p_range_to
    GROUP BY source, model, pricing_tier
  )
  SELECT COALESCE(
    (SELECT jsonb_agg(jsonb_build_array(source, model, pricing_tier, tt, i, o, cr, cw, rs, ob, crd, cny, conv, pi, pcr, pcw, po, pr)
                      ORDER BY source, model, pricing_tier) FROM dims),
    '[]'::jsonb)
$fn$;
REVOKE ALL ON FUNCTION public.account_model_breakdown_compact(uuid, uuid, timestamptz, timestamptz, text, integer, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_model_breakdown_compact(uuid, uuid, timestamptz, timestamptz, text, integer, text, text) TO project_admin;

CREATE OR REPLACE FUNCTION public.account_model_breakdown_wire(
  p_user_id uuid,
  p_device_id uuid,
  p_from timestamptz,
  p_to timestamptz,
  p_tz text,
  p_offset_min integer,
  p_range_from text,
  p_range_to text
) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER
SET search_path TO 'public', 'pg_temp'
SET statement_timeout TO '15s'
AS $fn$

  WITH raw AS MATERIALIZED (SELECT public.account_model_breakdown_compact(p_user_id, p_device_id, p_from, p_to, p_tz, p_offset_min, p_range_from, p_range_to) AS j),
  dims AS (
    SELECT value AS row, ordinality AS ord
    FROM raw, jsonb_array_elements(raw.j) WITH ORDINALITY
  ), sources AS (
    SELECT name, row_number() OVER (ORDER BY name) - 1 AS idx
    FROM (SELECT DISTINCT row->0 AS name FROM dims) names
  ), models AS (
    SELECT name, row_number() OVER (ORDER BY name) - 1 AS idx
    FROM (SELECT DISTINCT row->1 AS name FROM dims) names
  ), tiers AS (
    SELECT name, row_number() OVER (ORDER BY name) - 1 AS idx
    FROM (SELECT DISTINCT row->2 AS name FROM dims) names
  ), indexed AS (
    SELECT ord, jsonb_build_array(s.idx, m.idx, t.idx, row->3, row->4, row->5, row->6, row->7, row->8, row->9, row->10, row->11, row->12, row->13, row->14, row->15, row->16, row->17) AS row
    FROM dims
    JOIN sources s ON s.name = row->0
    JOIN models m ON m.name = row->1
    JOIN tiers t ON t.name = row->2
  ), packed_dims AS (
    SELECT ord, (
      SELECT jsonb_agg(value ORDER BY token_ord)
      FROM jsonb_array_elements(row) WITH ORDINALITY AS tokens(value, token_ord)
      WHERE token_ord <= GREATEST(3, COALESCE((
        SELECT MAX(last_ord)
        FROM jsonb_array_elements(row) WITH ORDINALITY AS last_value(value, last_ord)
        WHERE last_value.value <> '0'::jsonb
      ), 3))
    ) AS row FROM indexed
  ), candidate AS (
    SELECT jsonb_build_object(
      'source_names', COALESCE((SELECT jsonb_agg(name ORDER BY idx) FROM sources), '[]'::jsonb),
      'model_names', COALESCE((SELECT jsonb_agg(name ORDER BY idx) FROM models), '[]'::jsonb),
      'pricing_tiers', COALESCE((SELECT jsonb_agg(name ORDER BY idx) FROM tiers), '[]'::jsonb),
      'dims', COALESCE((SELECT jsonb_agg(row ORDER BY ord) FROM packed_dims), '[]'::jsonb)
    ) AS wire FROM raw
  )
  SELECT CASE WHEN octet_length(wire::text) < octet_length(raw.j::text)
    THEN wire ELSE raw.j END
  FROM candidate CROSS JOIN raw
$fn$;
REVOKE ALL ON FUNCTION public.account_model_breakdown_wire(uuid, uuid, timestamptz, timestamptz, text, integer, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_model_breakdown_wire(uuid, uuid, timestamptz, timestamptz, text, integer, text, text) TO project_admin;

CREATE OR REPLACE FUNCTION public.cloud_ingest_usage_v2(
  p_token_hash text,
  p_environment text,
  p_rows jsonb,
  p_states jsonb,
  p_upload_id text DEFAULT NULL,
  p_evidence jsonb DEFAULT '[]'::jsonb,
  p_row_quality jsonb DEFAULT NULL,
  p_astudio_undated jsonb DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, pg_temp
AS $func$
DECLARE
  v_token public.tokentracker_device_tokens%ROWTYPE;
  v_device public.tokentracker_devices%ROWTYPE;
  v_rows jsonb := COALESCE(p_rows, '[]'::jsonb);
  v_states jsonb := COALESCE(p_states, '[]'::jsonb);
  v_main jsonb;
  v_slot uuid;
  v_machine public.tokentracker_cloud_machines%ROWTYPE;
  v_state jsonb;
  v_limit integer;
  v_count integer;
  v_interval integer;
  v_max_batches integer;
  v_next timestamptz;
  v_continuation boolean;
  v_now timestamptz;
  v_undated_count integer := 0;
  v_priority_count integer := 0;
  r record;
BEGIN
  IF p_rows IS NULL OR p_states IS NULL
    OR jsonb_typeof(v_rows) <> 'array' OR jsonb_typeof(v_states) <> 'array'
    OR jsonb_array_length(v_rows) > 500 OR jsonb_array_length(v_states) > 500
    OR jsonb_array_length(v_rows) + jsonb_array_length(v_states) = 0 AND p_astudio_undated IS NULL
    OR octet_length(v_rows::text) + octet_length(v_states::text) > 1048576 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'cloud_upload_size_exceeded', 'status', 413);
  END IF;

  -- Reject an impossible Priority subset before the legacy whole-row upsert, so
  -- a rejected batch leaves no half-written hourly row behind. Non-Codex rows
  -- and pre-migration payloads coalesce to zero and keep ingesting as Standard.
  PERFORM 1 FROM jsonb_to_recordset(v_rows) AS pr(
    source text,
    input_tokens bigint, cached_input_tokens bigint, cache_creation_input_tokens bigint, output_tokens bigint,
    priority_input_tokens bigint, priority_cached_input_tokens bigint,
    priority_cache_creation_input_tokens bigint, priority_output_tokens bigint,
    priority_reasoning_output_tokens bigint
  ) WHERE lower(btrim(COALESCE(pr.source, ''))) = 'codex' AND (
    COALESCE(pr.priority_input_tokens, 0) < 0 OR COALESCE(pr.priority_cached_input_tokens, 0) < 0
    OR COALESCE(pr.priority_cache_creation_input_tokens, 0) < 0 OR COALESCE(pr.priority_output_tokens, 0) < 0
    OR COALESCE(pr.priority_input_tokens, 0) > COALESCE(pr.input_tokens, 0)
    OR COALESCE(pr.priority_cached_input_tokens, 0) > COALESCE(pr.cached_input_tokens, 0)
    OR COALESCE(pr.priority_cache_creation_input_tokens, 0) > COALESCE(pr.cache_creation_input_tokens, 0)
    OR COALESCE(pr.priority_output_tokens, 0) > COALESCE(pr.output_tokens, 0)
    OR COALESCE(pr.priority_reasoning_output_tokens, 0) > COALESCE(pr.output_tokens, 0)
  );
  IF FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'cloud_invalid_priority_usage', 'status', 400);
  END IF;

  -- Validate identity before any mutation (including undated-only batches).
  SELECT * INTO v_token FROM public.tokentracker_device_tokens
    WHERE token_hash = p_token_hash AND revoked_at IS NULL;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'cloud_device_token_rejected', 'status', 401);
  END IF;
  IF v_token.cloud_environment IS DISTINCT FROM p_environment THEN
    RETURN jsonb_build_object('ok', false, 'code', 'cloud_environment_mismatch', 'status', 401);
  END IF;

  IF p_row_quality IS NOT NULL AND (
    jsonb_typeof(p_row_quality) <> 'array'
    OR jsonb_array_length(p_row_quality) > 500
    OR octet_length(p_row_quality::text) > 262144
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'cloud_upload_size_exceeded', 'status', 413);
  END IF;
  IF p_astudio_undated IS NOT NULL AND (
    jsonb_typeof(p_astudio_undated) <> 'array'
    OR jsonb_array_length(p_astudio_undated) > 200
    OR octet_length(p_astudio_undated::text) > 262144
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'cloud_upload_size_exceeded', 'status', 413);
  END IF;

  -- Fail closed on malformed quality / undated rows before the main upsert.
  IF p_row_quality IS NOT NULL THEN
    BEGIN
      PERFORM 1 FROM jsonb_to_recordset(p_row_quality) AS x(
        hour_start timestamptz, source text, model text,
        conversation_count_unknown boolean, cost_is_partial boolean
      ) WHERE x.hour_start IS NULL OR COALESCE(x.source, '') = '' OR COALESCE(x.model, '') = '';
      IF FOUND THEN
        RETURN jsonb_build_object('ok', false, 'code', 'cloud_invalid_row_quality', 'status', 400);
      END IF;
    EXCEPTION WHEN others THEN
      RETURN jsonb_build_object('ok', false, 'code', 'cloud_invalid_row_quality', 'status', 400);
    END;
  END IF;
  IF p_astudio_undated IS NOT NULL THEN
    BEGIN
      PERFORM 1 FROM jsonb_to_recordset(p_astudio_undated) AS x(
        model text, date_quality text, token_split_unknown boolean,
        input_tokens bigint, cached_input_tokens bigint, cache_creation_input_tokens bigint,
        output_tokens bigint, reasoning_output_tokens bigint, total_tokens bigint,
        conversation_count_unknown boolean, cost_is_partial boolean
      ) WHERE COALESCE(x.model, '') = '' OR length(x.model) > 200
        OR COALESCE(x.date_quality, '') = '' OR length(x.date_quality) > 64
        OR COALESCE(x.input_tokens, 0) < 0 OR COALESCE(x.cached_input_tokens, 0) < 0
        OR COALESCE(x.cache_creation_input_tokens, 0) < 0 OR COALESCE(x.output_tokens, 0) < 0
        OR COALESCE(x.reasoning_output_tokens, 0) < 0 OR COALESCE(x.total_tokens, 0) < 0
        OR (NOT COALESCE(x.token_split_unknown, false)
          AND COALESCE(x.total_tokens, 0) <>
            COALESCE(x.input_tokens, 0) + COALESCE(x.cached_input_tokens, 0)
            + COALESCE(x.cache_creation_input_tokens, 0) + COALESCE(x.output_tokens, 0));
      IF FOUND THEN
        RETURN jsonb_build_object('ok', false, 'code', 'cloud_invalid_astudio_undated', 'status', 400);
      END IF;
    EXCEPTION WHEN others THEN
      RETURN jsonb_build_object('ok', false, 'code', 'cloud_invalid_astudio_undated', 'status', 400);
    END;
  END IF;

  IF jsonb_array_length(v_rows) > 0 OR jsonb_array_length(v_states) > 0 THEN
    v_main := public.cloud_ingest_usage(
      p_token_hash, p_environment, v_rows, v_states, p_upload_id, COALESCE(p_evidence, '[]'::jsonb)
    );
    IF NOT COALESCE((v_main ->> 'ok')::boolean, false) THEN
      RETURN v_main;
    END IF;
    -- Re-read the token row; the main RPC holds the token lock and may have
    -- revoked it while waiting.
    SELECT * INTO v_token FROM public.tokentracker_device_tokens
      WHERE token_hash = p_token_hash AND revoked_at IS NULL;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'code', 'cloud_device_token_rejected', 'status', 401);
    END IF;
  ELSE
    -- Undated-only batch: enforce the same device admission and throttle
    -- contract as cloud_ingest_usage.
    PERFORM public.cloud_reconcile_machines(v_token.user_id, p_environment);
    v_now := clock_timestamp();
    SELECT * INTO v_token FROM public.tokentracker_device_tokens
      WHERE token_hash = p_token_hash AND revoked_at IS NULL;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'code', 'cloud_device_token_rejected', 'status', 401);
    END IF;
    IF v_token.cloud_environment IS DISTINCT FROM p_environment THEN
      RETURN jsonb_build_object('ok', false, 'code', 'cloud_environment_mismatch', 'status', 401);
    END IF;
    SELECT * INTO STRICT v_device FROM public.tokentracker_devices
      WHERE id = v_token.device_id AND user_id = v_token.user_id;
    IF v_device.revoked_at IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'cloud_device_revoked', 'status', 403);
    END IF;
    v_slot := public.cloud_bind_device_slot(v_token.user_id, p_environment, v_token.device_id);
    SELECT * INTO STRICT v_machine FROM public.tokentracker_cloud_machines WHERE id = v_slot;
    v_state := public.cloud_membership(v_token.user_id, p_environment);
    IF v_machine.status <> 'active' THEN
      RETURN jsonb_build_object('ok', false, 'code', 'cloud_machine_paused', 'status', 403,
        'membership', v_state);
    END IF;
    v_limit := (v_state ->> 'machine_limit')::integer;
    SELECT count(*) INTO v_count FROM public.tokentracker_cloud_machines
      WHERE user_id = v_token.user_id AND environment = p_environment AND status = 'active';
    IF v_limit IS NOT NULL AND v_count > v_limit
      AND NOT coalesce((v_state ->> 'transition_ends_at')::timestamptz > clock_timestamp(), false) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'cloud_machine_limit', 'status', 409,
        'membership', v_state, 'machine_count', v_count);
    END IF;
    v_interval := (v_state ->> 'sync_interval_seconds')::integer;
    v_next := CASE WHEN (v_state ->> 'can_upload_cloud')::boolean
      THEN v_machine.last_upload_at + make_interval(secs => v_interval)
      ELSE date_trunc('day', v_machine.last_upload_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' + interval '1 day' END;
    v_max_batches := CASE WHEN (v_state ->> 'can_upload_cloud')::boolean THEN 100 ELSE 10 END;
    v_continuation := v_machine.upload_window_until > v_now AND v_machine.upload_batch_count < v_max_batches
      AND v_machine.upload_token_id = v_token.id
      AND v_machine.upload_id IS NOT DISTINCT FROM p_upload_id;
    IF v_state ->> 'phase' = 'active' AND v_next > v_now AND NOT coalesce(v_continuation, false) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'cloud_sync_throttled', 'status', 429,
        'next_allowed_at', v_next,
        'retry_after_seconds', greatest(1, ceil(extract(epoch FROM v_next - v_now))::integer),
        'membership', v_state);
    END IF;
    IF NOT coalesce(v_continuation, false) THEN
      UPDATE public.tokentracker_cloud_machines SET last_upload_at = v_now,
        upload_window_until = v_now + interval '2 minutes', upload_token_id = v_token.id, upload_id = p_upload_id,
        upload_batch_count = 0 WHERE id = v_slot;
      v_next := CASE WHEN (v_state ->> 'can_upload_cloud')::boolean THEN v_now + make_interval(secs => v_interval)
        ELSE date_trunc('day', v_now AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' + interval '1 day' END;
    END IF;
    UPDATE public.tokentracker_cloud_machines SET last_seen_at = v_now,
      upload_batch_count = upload_batch_count + 1 WHERE id = v_slot;
    v_main := jsonb_build_object('ok', true, 'inserted', 0, 'skipped', 0, 'membership', v_state,
      'upload_scope', CASE WHEN (v_state ->> 'can_upload_cloud')::boolean THEN 'cloud' ELSE 'community' END,
      'next_allowed_at', CASE WHEN v_state ->> 'phase' = 'active' THEN v_next ELSE NULL END,
      'sync_interval_seconds', CASE WHEN v_state ->> 'phase' = 'active' THEN v_interval ELSE NULL END);
  END IF;


  -- Preserve the Codex Priority subset after the legacy whole-row upsert.
  -- The subset is validated above, before anything is written; non-Codex rows
  -- and legacy payloads coalesce to zero, and a replay is idempotent.
  -- Only rows that actually reported a Priority key may touch the columns: a
  -- payload from an older client (or a queue row parsed before the subset was
  -- tracked) must never zero a subset another sync already filled in. A key that
  -- is present but absent from an earlier report still overwrites, so a real
  -- downward correction still lands.
  WITH priority_rows AS (
    SELECT DISTINCT ON ((e.elem->>'hour_start'), lower(btrim(e.elem->>'source')), COALESCE(e.elem->>'model', 'unknown'))
      (e.elem->>'hour_start')::timestamptz AS hour_start,
      lower(btrim(e.elem->>'source')) AS source,
      COALESCE(e.elem->>'model', 'unknown') AS model,
      CASE WHEN e.elem ? 'priority_input_tokens'
        THEN COALESCE((e.elem->>'priority_input_tokens')::bigint, 0) END AS priority_input_tokens,
      CASE WHEN e.elem ? 'priority_cached_input_tokens'
        THEN COALESCE((e.elem->>'priority_cached_input_tokens')::bigint, 0) END AS priority_cached_input_tokens,
      CASE WHEN e.elem ? 'priority_cache_creation_input_tokens'
        THEN COALESCE((e.elem->>'priority_cache_creation_input_tokens')::bigint, 0) END AS priority_cache_creation_input_tokens,
      CASE WHEN e.elem ? 'priority_output_tokens'
        THEN COALESCE((e.elem->>'priority_output_tokens')::bigint, 0) END AS priority_output_tokens,
      CASE WHEN e.elem ? 'priority_reasoning_output_tokens'
        THEN COALESCE((e.elem->>'priority_reasoning_output_tokens')::bigint, 0) END AS priority_reasoning_output_tokens
    FROM jsonb_array_elements(v_rows) AS e(elem)
    WHERE lower(btrim(COALESCE(e.elem->>'source', ''))) = 'codex'
      AND (e.elem ? 'priority_input_tokens' OR e.elem ? 'priority_cached_input_tokens'
        OR e.elem ? 'priority_cache_creation_input_tokens' OR e.elem ? 'priority_output_tokens'
        OR e.elem ? 'priority_reasoning_output_tokens')
    ORDER BY (e.elem->>'hour_start'), lower(btrim(e.elem->>'source')), COALESCE(e.elem->>'model', 'unknown'),
      COALESCE((e.elem->>'priority_input_tokens')::bigint, 0)
        + COALESCE((e.elem->>'priority_cached_input_tokens')::bigint, 0)
        + COALESCE((e.elem->>'priority_cache_creation_input_tokens')::bigint, 0)
        + COALESCE((e.elem->>'priority_output_tokens')::bigint, 0) DESC
  ), applied AS (
    UPDATE public.tokentracker_hourly h SET
      priority_input_tokens = COALESCE(pr.priority_input_tokens, h.priority_input_tokens),
      priority_cached_input_tokens = COALESCE(pr.priority_cached_input_tokens, h.priority_cached_input_tokens),
      priority_cache_creation_input_tokens = COALESCE(pr.priority_cache_creation_input_tokens, h.priority_cache_creation_input_tokens),
      priority_output_tokens = COALESCE(pr.priority_output_tokens, h.priority_output_tokens),
      priority_reasoning_output_tokens = LEAST(
        COALESCE(pr.priority_reasoning_output_tokens, h.priority_reasoning_output_tokens),
        COALESCE(pr.priority_output_tokens, h.priority_output_tokens)
      )
    FROM priority_rows pr
    WHERE h.user_id = v_token.user_id AND h.device_id = v_token.device_id
      AND h.hour_start = pr.hour_start AND h.source = pr.source AND h.model = pr.model
      AND h.official_space_hash = ''
    RETURNING 1
  ) SELECT count(*) INTO v_priority_count FROM applied;
  IF v_priority_count > 0 THEN
    PERFORM public.leaderboard_touch_accounting_epoch();
    DELETE FROM public.tokentracker_account_usage_cache
      WHERE split_part(cache_key, chr(31), 2) = v_token.user_id::text;
  END IF;

  IF p_row_quality IS NOT NULL THEN
    FOR r IN SELECT * FROM jsonb_to_recordset(p_row_quality) AS x(
      hour_start timestamptz, source text, model text,
      conversation_count_unknown boolean, cost_is_partial boolean
    ) LOOP
      IF COALESCE(r.conversation_count_unknown, false) OR COALESCE(r.cost_is_partial, false) THEN
        INSERT INTO public.tokentracker_usage_quality(
          user_id, device_id, hour_start, source, model,
          conversation_count_unknown, cost_is_partial, updated_at
        ) VALUES (
          v_token.user_id, v_token.device_id, r.hour_start, lower(r.source), r.model,
          COALESCE(r.conversation_count_unknown, false), COALESCE(r.cost_is_partial, false), clock_timestamp()
        )
        ON CONFLICT (user_id, device_id, hour_start, source, model) DO UPDATE SET
          conversation_count_unknown = EXCLUDED.conversation_count_unknown,
          cost_is_partial = EXCLUDED.cost_is_partial,
          updated_at = clock_timestamp();
      ELSE
        DELETE FROM public.tokentracker_usage_quality
          WHERE user_id = v_token.user_id AND device_id = v_token.device_id
            AND hour_start = r.hour_start AND source = lower(r.source) AND model = r.model;
      END IF;
    END LOOP;
  END IF;

  IF p_astudio_undated IS NOT NULL THEN
    DELETE FROM public.tokentracker_astudio_undated
      WHERE user_id = v_token.user_id AND device_id = v_token.device_id AND source = 'astudio';
    FOR r IN SELECT * FROM jsonb_to_recordset(p_astudio_undated) AS x(
      model text, date_quality text, token_split_unknown boolean,
      input_tokens bigint, cached_input_tokens bigint, cache_creation_input_tokens bigint,
      output_tokens bigint, reasoning_output_tokens bigint, total_tokens bigint,
      conversation_count_unknown boolean, cost_is_partial boolean
    ) LOOP
      IF COALESCE(r.total_tokens, 0) <= 0 THEN CONTINUE; END IF;
      INSERT INTO public.tokentracker_astudio_undated(
        user_id, device_id, source, model, date_quality, token_split_unknown,
        input_tokens, cached_input_tokens, cache_creation_input_tokens, output_tokens,
        reasoning_output_tokens, total_tokens, conversation_count_unknown, cost_is_partial, updated_at
      ) VALUES (
        v_token.user_id, v_token.device_id, 'astudio', r.model, COALESCE(r.date_quality, 'unknown'),
        COALESCE(r.token_split_unknown, false), COALESCE(r.input_tokens, 0), COALESCE(r.cached_input_tokens, 0),
        COALESCE(r.cache_creation_input_tokens, 0), COALESCE(r.output_tokens, 0),
        COALESCE(r.reasoning_output_tokens, 0), COALESCE(r.total_tokens, 0),
        true, true, clock_timestamp()
      )
      ON CONFLICT (user_id, device_id, source, model, date_quality, token_split_unknown) DO UPDATE SET
        input_tokens = EXCLUDED.input_tokens, cached_input_tokens = EXCLUDED.cached_input_tokens,
        cache_creation_input_tokens = EXCLUDED.cache_creation_input_tokens,
        output_tokens = EXCLUDED.output_tokens, reasoning_output_tokens = EXCLUDED.reasoning_output_tokens,
        total_tokens = EXCLUDED.total_tokens,
        conversation_count_unknown = true, cost_is_partial = true, updated_at = clock_timestamp();
      v_undated_count := v_undated_count + 1;
    END LOOP;
  END IF;

  IF p_row_quality IS NOT NULL OR p_astudio_undated IS NOT NULL THEN
    PERFORM public.leaderboard_touch_accounting_epoch();
    DELETE FROM public.tokentracker_account_usage_cache
      WHERE split_part(cache_key, chr(31), 2) = v_token.user_id::text;
  END IF;

  RETURN v_main || jsonb_build_object(
    'astudio_undated_rows', v_undated_count,
    'row_quality_rows', COALESCE(jsonb_array_length(p_row_quality), 0)
  );
END
$func$;
REVOKE ALL ON FUNCTION public.cloud_ingest_usage_v2(text, text, jsonb, jsonb, text, jsonb, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cloud_ingest_usage_v2(text, text, jsonb, jsonb, text, jsonb, jsonb, jsonb) TO project_admin, service_role;

-- ---------------------------------------------------------------------------
-- Concurrency budget parity. This step re-creates the aggregate functions from
-- source bodies, so re-apply the same statement-timeout budget that step 31
-- (account-cache-ttl) installed. ALTER FUNCTION only rewrites the stored
-- setting and never the body, so no aggregation semantics can be reverted here.
-- ---------------------------------------------------------------------------
DO $priority_timeouts$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS signature
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        'account_usage_grouped_cached',
        'account_usage_grouped_v2',
        'account_usage_grouped',
        'account_summary_compact',
        'account_daily_compact',
        'account_model_breakdown_compact',
        'account_heatmap_compact',
        'account_summary_wire',
        'account_daily_wire',
        'account_model_breakdown_wire',
        'account_heatmap_wire'
      )
      AND EXISTS (
        SELECT 1 FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) AS cfg
        WHERE cfg LIKE 'statement_timeout=%'
      )
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET statement_timeout TO %L', r.signature, '15s');
  END LOOP;
END;
$priority_timeouts$;

-- ---------------------------------------------------------------------------
-- Cached account payloads predate the trailing Priority slots. Drop them once
-- so no reader serves a Standard-only payload for the rest of its 5min TTL.
-- ---------------------------------------------------------------------------
DELETE FROM public.tokentracker_account_usage_cache;
