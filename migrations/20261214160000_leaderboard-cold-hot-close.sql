-- W6-CLOSE (C01-C04):
--   C01: Restore authoritative cold+hot reads across leaderboard_canonical_hourly,
--        account_usage_canonical_rows, cursor/gateway owners (all history),
--        TRAE/Agent2API overlap guards, dedup/rollup repair, preserving UUID
--        shards, user bounds, date bounds, and zero archive dependency on
--        online-only installations.
--   C02: Distinguish valid committed cold archives from true raw loss / archive
--        corruption; verify archive payload/checksum/row_count/scope before
--        trusting cold truth.
--   C03: Keep rollup_daily_v2 and pricing_daily_v1 synchronized on legitimate
--        revisions, never overwrite prior complete historical components with
--        incomplete rebuilds, never flatten missing-data evidence via rollup
--        replace, and wire pricing_daily_v1 + evidence into cloud_erase_user_usage
--        and device reset derived rebuild.
--   C04: Emit reported_* 6-column token breakdown alongside unreported_* from
--        leaderboard_reported_cost_components and account_reported_cost_components.
--
-- Keeps step38 and earlier migrations untouched. Safe on both online-only and
-- archive-enabled installations.

DO $roles$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role;
  END IF;
END $roles$;

ALTER TABLE public.tokentracker_leaderboard_pricing_meta_v1
  ADD COLUMN IF NOT EXISTS needs_rollup_sync boolean NOT NULL DEFAULT false;
ALTER TABLE public.tokentracker_leaderboard_pricing_meta_v1
  ADD COLUMN IF NOT EXISTS delete_observed boolean NOT NULL DEFAULT false;

-- Authoritative cold+hot hourly reader scoped strictly by user, UUID shard,
-- device, UTC window, and optional sources. Online-only instances stay on
-- tokentracker_hourly with zero archive overhead; archive-enabled instances
-- verify archive integrity in scope and deduplicate hot overlays against cold
-- payloads by archive_revision DESC before any downstream dedup/pricing runs.
CREATE OR REPLACE FUNCTION public.leaderboard_source_hourly(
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
      c.total_cost_usd, c.updated_at
    FROM candidates c
    ORDER BY c.user_id, c.device_id, c.hour_start, c.source, c.model,
      c.rev DESC, c.updated_at DESC
  $dyn$, v_rev_expr, v_rev_expr);

  RETURN QUERY EXECUTE v_sql
    USING p_user_id, p_user_from, p_user_to, p_device_id, p_from, p_to, p_sources;
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_source_hourly(
  timestamptz, timestamptz, uuid, uuid, uuid, uuid, text[]
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_source_hourly(
  timestamptz, timestamptz, uuid, uuid, uuid, uuid, text[]
) TO project_admin, service_role;

-- All-history owner lookup for Cursor / Agent2API across hot hourly rows and
-- committed cold archives, scoped strictly to one user_id and checking earliest
-- active devices first to avoid unnecessary archive scans.
CREATE OR REPLACE FUNCTION public.leaderboard_source_owner(
  p_user_id uuid,
  p_source text
) RETURNS uuid
LANGUAGE plpgsql STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO '15s'
AS $func$
DECLARE
  v_has_archive boolean;
  v_device_id uuid;
  v_found boolean;
  v_bad_day date;
BEGIN
  IF p_user_id IS NULL OR p_source IS NULL OR p_source = '' THEN
    RETURN NULL;
  END IF;

  v_has_archive :=
    to_regclass('public.tokentracker_usage_archive_manifest') IS NOT NULL
    AND to_regclass('public.tokentracker_usage_archive_generations') IS NOT NULL;

  FOR v_device_id IN
    SELECT d.id
    FROM public.tokentracker_devices d
    WHERE d.user_id = p_user_id
      AND d.revoked_at IS NULL
    ORDER BY d.created_at ASC, d.id ASC
  LOOP
    IF EXISTS (
      SELECT 1 FROM public.tokentracker_hourly h
      WHERE h.user_id = p_user_id
        AND h.device_id = v_device_id
        AND h.source = p_source
    ) THEN
      RETURN v_device_id;
    END IF;

    IF v_has_archive THEN
      EXECUTE $chk$
        SELECT m.day
        FROM public.tokentracker_usage_archive_manifest m
        LEFT JOIN public.tokentracker_usage_archive_generations g
          ON g.id = m.generation_id
        WHERE m.user_id = $1
          AND m.device_id = $2
          AND (
            g.id IS NULL
            OR g.status <> 'committed'
            OR g.payload IS NULL
            OR jsonb_typeof(g.payload) <> 'array'
            OR md5(g.payload::text) <> g.checksum
            OR jsonb_array_length(g.payload) <> g.row_count
          )
        ORDER BY m.day
        LIMIT 1
      $chk$ INTO v_bad_day USING p_user_id, v_device_id;

      IF v_bad_day IS NOT NULL THEN
        RAISE EXCEPTION 'archive integrity check failed for owner lookup user % device % day %',
          p_user_id, v_device_id, v_bad_day;
      END IF;

      EXECUTE $arch$
        SELECT EXISTS (
          SELECT 1
          FROM public.tokentracker_usage_archive_manifest m
          JOIN public.tokentracker_usage_archive_generations g
            ON g.id = m.generation_id AND g.status = 'committed'
          WHERE m.user_id = $1
            AND m.device_id = $2
            AND g.payload @> jsonb_build_array(jsonb_build_object('source', $3))
        )
      $arch$ INTO v_found USING p_user_id, v_device_id, p_source;

      IF COALESCE(v_found, false) THEN
        RETURN v_device_id;
      END IF;
    END IF;
  END LOOP;

  RETURN NULL;
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_source_owner(uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_source_owner(uuid, text)
  TO project_admin, service_role;

-- Update leaderboard_canonical_hourly to consume cold+hot authoritative data
-- via leaderboard_source_hourly + all-history leaderboard_source_owner while
-- keeping exact step-39/40 return schema, UUID shard scope, overlap guards,
-- machine cluster dedup, and R01-D device-less account semantics.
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
LANGUAGE plpgsql STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO '45s'
SET work_mem TO '32MB'
SET hash_mem_multiplier TO '2'
AS $func$
BEGIN
  RETURN QUERY
  WITH raw_window AS MATERIALIZED (
    SELECT s.*
    FROM public.leaderboard_source_hourly(
      p_from,
      p_to + interval '1 hour',
      NULL,
      p_user_from,
      p_user_to,
      NULL,
      NULL
    ) s
  ), cursor_users AS (
    SELECT DISTINCT rw.user_id
    FROM raw_window rw
    WHERE rw.source = 'cursor'
      AND rw.hour_start >= p_from AND rw.hour_start < p_to
  ), cursor_owner AS (
    SELECT cu.user_id, public.leaderboard_source_owner(cu.user_id, 'cursor') AS device_id
    FROM cursor_users cu
  ), gateway_users AS (
    SELECT DISTINCT rw.user_id
    FROM raw_window rw
    WHERE rw.source = 'agent2api'
      AND rw.hour_start >= p_from AND rw.hour_start < p_to
  ), gateway_owner AS (
    SELECT gu.user_id, public.leaderboard_source_owner(gu.user_id, 'agent2api') AS device_id
    FROM gateway_users gu
  ), base AS MATERIALIZED (
    SELECT
      h.user_id, h.device_id, h.hour_start, h.source, h.model,
      h.total_tokens, h.input_tokens, h.output_tokens,
      h.cached_input_tokens, h.cache_creation_input_tokens,
      h.reasoning_output_tokens, h.conversations,
      h.cache_observed_input_tokens, h.credits, h.cost_cny,
      h.total_cost_usd, h.updated_at,
      dm.machine_cluster_id,
      d.revoked_at
    FROM raw_window h
    LEFT JOIN public.tokentracker_device_machine dm ON dm.device_id = h.device_id
    LEFT JOIN public.tokentracker_devices d ON d.id = h.device_id
    WHERE h.hour_start >= p_from AND h.hour_start < p_to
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
      AND (
        b.source <> 'trae'
        OR b.total_tokens <= 0
        OR NOT EXISTS (
          SELECT 1 FROM raw_window tc
          WHERE tc.user_id = b.user_id
            AND tc.source = 'trae-cn'
            AND tc.total_tokens > 0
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
        FROM raw_window ag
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
  SELECT m.user_id, m.device_id, m.source, m.model, m.hour_start,
         m.total_tokens, m.input_tokens, m.output_tokens,
         m.cached_input_tokens, m.cache_creation_input_tokens,
         m.reasoning_output_tokens, m.conversations,
         m.cache_observed_input_tokens, m.credits, m.cost_cny, m.total_cost_usd
  FROM machine m
  UNION ALL
  SELECT cr.user_id, cr.device_id, cr.source, cr.model, cr.hour_start,
         cr.total_tokens, cr.input_tokens, cr.output_tokens,
         cr.cached_input_tokens, cr.cache_creation_input_tokens,
         cr.reasoning_output_tokens, cr.conversations,
         cr.cache_observed_input_tokens, cr.credits, cr.cost_cny, cr.total_cost_usd
  FROM cursor_rows cr
  UNION ALL
  SELECT ar.user_id, ar.device_id, ar.source, ar.model, ar.hour_start,
         ar.total_tokens, ar.input_tokens, ar.output_tokens,
         ar.cached_input_tokens, ar.cache_creation_input_tokens,
         ar.reasoning_output_tokens, ar.conversations,
         ar.cache_observed_input_tokens, ar.credits, ar.cost_cny, ar.total_cost_usd
  FROM agent_rows ar;
END
$func$;

-- Update account_usage_canonical_rows (guarded in case an early self-host
-- migration test hasn't created account_usage_canonical_rows yet, though step 48
-- runs after step 43). Restores cold+hot truth for account summary/daily/hourly/
-- monthly/heatmap/model-breakdown and tokentracker-leaderboard-profile.
DO $acct$ BEGIN
  IF to_regprocedure('public.account_usage_canonical_rows(uuid,uuid[],timestamptz,timestamptz)') IS NOT NULL THEN
    EXECUTE $sql$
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
      LANGUAGE plpgsql STABLE SECURITY DEFINER
      SET search_path TO public, pg_temp
      SET statement_timeout TO '25s'
      AS $inner$
      BEGIN
        RETURN QUERY
        WITH raw_window AS MATERIALIZED (
          SELECT s.*
          FROM public.leaderboard_source_hourly(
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
            h.credits, h.cost_cny, h.updated_at
          FROM raw_window h
          WHERE h.hour_start >= p_from AND h.hour_start < p_to
            AND (
              h.source = 'cursor'
              OR (
                h.source NOT IN ('cursor')
                AND (h.device_id = ANY(p_device_ids) OR h.source = 'agent2api')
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
              h.credits, d_pad.cost_cny
            FROM (
              SELECT b.*, b.cost_cny AS raw_cny FROM base b
            ) h
            CROSS JOIN LATERAL (SELECT h.raw_cny AS cost_cny) d_pad
            CROSS JOIN owners o
            WHERE h.source = 'cursor'
              AND (
                cardinality(p_device_ids) = 0
                OR (o.cursor_id IS NOT NULL AND o.cursor_id = ANY(p_device_ids))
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
            CROSS JOIN owners o
            WHERE h.source = 'agent2api'
              AND (
                cardinality(p_device_ids) = 0
                OR (o.gateway_id IS NOT NULL AND o.gateway_id = ANY(p_device_ids))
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
        SELECT h.hour_start, h.source, h.model,
               h.total_tokens, h.input_tokens, h.output_tokens,
               h.cached_input_tokens, h.cache_creation_input_tokens,
               h.reasoning_output_tokens, h.conversations,
               h.cache_observed_input_tokens, h.total_cost_usd,
               h.credits, h.cost_cny
        FROM hourly h;
      END
      $inner$;
    $sql$;
  END IF;
END $acct$;

-- Also emit reported_* 6-column token breakdown from account_reported_cost_components (C04).
DO $acct_rep$ BEGIN
  IF to_regprocedure('public.account_reported_cost_components(uuid,uuid,timestamptz,timestamptz,text,text,integer)') IS NOT NULL THEN
    EXECUTE $sql$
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
      AS $inner$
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
        )
        SELECT COALESCE(jsonb_agg(to_jsonb(g) ORDER BY bucket, source, model, pricing_tier), '[]'::jsonb)
        INTO v_result FROM g;
        RETURN COALESCE(v_result, '[]'::jsonb);
      END
      $inner$;
    $sql$;
  END IF;
END $acct_rep$;

-- Safe statement-level invalidation triggers:
-- * INSERT / UPDATE mark affected days 'stale' (unless already 'incomplete') and
--   record needs_rollup_sync = true so legitimate downward revisions sync rollup_daily_v2.
-- * DELETE distinguishes authorized archive offloads, cloud_erase_user_usage, and
--   cloud_reset_device_usage from unarchived raw data deletions (delete_observed = true).
CREATE OR REPLACE FUNCTION public.leaderboard_pricing_invalidate_hourly_trigger()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO public, pg_temp
AS $func$
DECLARE
  v_days date[];
  v_del_days date[];
  v_deleted jsonb;
  v_erasing uuid := NULLIF(current_setting('tokentracker.erasing_user_id', true), '')::uuid;
  v_resetting uuid := NULLIF(current_setting('tokentracker.resetting_user_id', true), '')::uuid;
  v_has_archive boolean;
BEGIN
  IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN
    IF TG_OP = 'INSERT' THEN
      SELECT array_agg(DISTINCT (hour_start AT TIME ZONE 'UTC')::date)
      INTO v_days FROM new_rows;
    ELSE
      SELECT array_agg(DISTINCT d) INTO v_days FROM (
        SELECT (hour_start AT TIME ZONE 'UTC')::date AS d FROM new_rows
        UNION
        SELECT (hour_start AT TIME ZONE 'UTC')::date AS d FROM old_rows
      ) u;
    END IF;
    IF v_days IS NOT NULL AND cardinality(v_days) > 0 THEN
      UPDATE public.tokentracker_leaderboard_pricing_meta_v1 m
      SET coverage_status = CASE
            WHEN m.coverage_status = 'incomplete' THEN 'incomplete'
            ELSE 'stale'
          END,
          needs_rollup_sync = true
      WHERE m.day = ANY(v_days);

      IF to_regclass('public.tokentracker_leaderboard_rollup_daily_v2') IS NOT NULL THEN
        EXECUTE $ins$
          INSERT INTO public.tokentracker_leaderboard_pricing_meta_v1
            (day, coverage_status, row_count, needs_rollup_sync, delete_observed, rebuilt_at)
          SELECT d, 'stale', 0, true, false, clock_timestamp()
          FROM unnest($1) d
          WHERE EXISTS (
            SELECT 1 FROM public.tokentracker_leaderboard_rollup_daily_v2 r
            WHERE r.day = d
          )
          ON CONFLICT (day) DO UPDATE SET
            coverage_status = CASE
              WHEN tokentracker_leaderboard_pricing_meta_v1.coverage_status = 'incomplete' THEN 'incomplete'
              ELSE 'stale'
            END,
            needs_rollup_sync = true
        $ins$ USING v_days;
      END IF;
    END IF;
    RETURN NULL;
  END IF;

  -- TG_OP = 'DELETE'
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'user_id', o.user_id,
    'device_id', o.device_id,
    'day', (o.hour_start AT TIME ZONE 'UTC')::date,
    'rev', (to_jsonb(o)->>'archive_revision')
  )), '[]'::jsonb)
  INTO v_deleted
  FROM old_rows o;

  IF jsonb_array_length(v_deleted) = 0 THEN
    RETURN NULL;
  END IF;

  v_has_archive :=
    to_regclass('public.tokentracker_usage_archive_manifest') IS NOT NULL
    AND to_regclass('public.tokentracker_usage_archive_generations') IS NOT NULL;

  IF v_has_archive THEN
    EXECUTE $chk$
      SELECT array_agg(DISTINCT r.day)
      FROM jsonb_to_recordset($1) r(user_id uuid, device_id uuid, day date, rev text)
      WHERE ($2 IS NULL OR r.user_id <> $2)
        AND ($3 IS NULL OR r.user_id <> $3)
        AND NOT EXISTS (
          SELECT 1
          FROM public.tokentracker_usage_archive_manifest m
          JOIN public.tokentracker_usage_archive_generations g
            ON g.id = m.generation_id AND g.status = 'committed'
          WHERE m.user_id = r.user_id
            AND m.device_id = r.device_id
            AND m.day = r.day
            AND g.payload IS NOT NULL
            AND jsonb_typeof(g.payload) = 'array'
            AND md5(g.payload::text) = g.checksum
            AND jsonb_array_length(g.payload) = g.row_count
            AND (r.rev IS NULL OR g.max_revision >= r.rev::bigint)
        )
    $chk$ INTO v_del_days USING v_deleted, v_erasing, v_resetting;
  ELSE
    SELECT array_agg(DISTINCT r.day)
    INTO v_del_days
    FROM jsonb_to_recordset(v_deleted) r(user_id uuid, device_id uuid, day date, rev text)
    WHERE (v_erasing IS NULL OR r.user_id <> v_erasing)
      AND (v_resetting IS NULL OR r.user_id <> v_resetting);
  END IF;

  IF v_del_days IS NOT NULL AND cardinality(v_del_days) > 0 THEN
    INSERT INTO public.tokentracker_leaderboard_pricing_meta_v1
      (day, coverage_status, row_count, needs_rollup_sync, delete_observed, rebuilt_at)
    SELECT d, 'stale', 0, false, true, clock_timestamp()
    FROM unnest(v_del_days) d
    ON CONFLICT (day) DO UPDATE SET
      coverage_status = CASE
        WHEN tokentracker_leaderboard_pricing_meta_v1.coverage_status = 'incomplete' THEN 'incomplete'
        ELSE 'stale'
      END,
      delete_observed = true;
  END IF;

  RETURN NULL;
END
$func$;

CREATE OR REPLACE FUNCTION public.leaderboard_pricing_invalidate_device_trigger()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO public, pg_temp
AS $func$
DECLARE
  v_device_ids uuid[];
  v_user_ids uuid[];
  v_days date[];
  v_arch_days date[];
  v_erasing uuid := NULLIF(current_setting('tokentracker.erasing_user_id', true), '')::uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT array_agg(DISTINCT id), array_agg(DISTINCT user_id)
    INTO v_device_ids, v_user_ids FROM old_rows
    WHERE v_erasing IS NULL OR user_id <> v_erasing;
  ELSE
    SELECT array_agg(DISTINCT n.id), array_agg(DISTINCT n.user_id)
    INTO v_device_ids, v_user_ids
    FROM new_rows n
    JOIN old_rows o ON o.id = n.id
    WHERE o.revoked_at IS DISTINCT FROM n.revoked_at
      AND (v_erasing IS NULL OR n.user_id <> v_erasing);
  END IF;
  IF v_device_ids IS NULL OR cardinality(v_device_ids) = 0 THEN
    RETURN NULL;
  END IF;
  SELECT array_agg(DISTINCT d) INTO v_days FROM (
    SELECT day AS d FROM public.tokentracker_leaderboard_pricing_daily_v1
    WHERE device_id = ANY(v_device_ids) OR user_id = ANY(v_user_ids)
    UNION
    SELECT (hour_start AT TIME ZONE 'UTC')::date AS d FROM public.tokentracker_hourly
    WHERE device_id = ANY(v_device_ids) OR user_id = ANY(v_user_ids)
  ) affected;
  IF to_regclass('public.tokentracker_usage_archive_manifest') IS NOT NULL THEN
    EXECUTE 'SELECT array_agg(DISTINCT m.day) FROM public.tokentracker_usage_archive_manifest m WHERE m.device_id = ANY($1) OR m.user_id = ANY($2)'
      INTO v_arch_days USING v_device_ids, v_user_ids;
    IF v_arch_days IS NOT NULL THEN
      v_days := ARRAY(SELECT DISTINCT x FROM unnest(COALESCE(v_days, ARRAY[]::date[]) || v_arch_days) x);
    END IF;
  END IF;
  IF v_days IS NOT NULL AND cardinality(v_days) > 0 THEN
    INSERT INTO public.tokentracker_leaderboard_pricing_meta_v1
      (day, coverage_status, row_count, needs_rollup_sync, delete_observed, rebuilt_at)
    SELECT d, 'stale', 0, true, false, clock_timestamp()
    FROM unnest(v_days) d
    ON CONFLICT (day) DO UPDATE SET
      coverage_status = CASE
        WHEN tokentracker_leaderboard_pricing_meta_v1.coverage_status = 'incomplete' THEN 'incomplete'
        ELSE 'stale'
      END,
      needs_rollup_sync = true;
  END IF;
  RETURN NULL;
END
$func$;

CREATE OR REPLACE FUNCTION public.leaderboard_pricing_invalidate_cluster_trigger()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO public, pg_temp
AS $func$
DECLARE
  v_device_ids uuid[];
  v_days date[];
  v_arch_days date[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(DISTINCT device_id) INTO v_device_ids FROM new_rows;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(DISTINCT device_id) INTO v_device_ids FROM old_rows;
  ELSE
    SELECT array_agg(DISTINCT device_id) INTO v_device_ids FROM (
      SELECT device_id FROM new_rows
      UNION
      SELECT device_id FROM old_rows
    ) u;
  END IF;
  IF v_device_ids IS NULL OR cardinality(v_device_ids) = 0 THEN
    RETURN NULL;
  END IF;
  SELECT array_agg(DISTINCT d) INTO v_days FROM (
    SELECT day AS d FROM public.tokentracker_leaderboard_pricing_daily_v1
    WHERE device_id = ANY(v_device_ids)
    UNION
    SELECT (hour_start AT TIME ZONE 'UTC')::date AS d FROM public.tokentracker_hourly
    WHERE device_id = ANY(v_device_ids)
  ) affected;
  IF to_regclass('public.tokentracker_usage_archive_manifest') IS NOT NULL THEN
    EXECUTE 'SELECT array_agg(DISTINCT m.day) FROM public.tokentracker_usage_archive_manifest m WHERE m.device_id = ANY($1)'
      INTO v_arch_days USING v_device_ids;
    IF v_arch_days IS NOT NULL THEN
      v_days := ARRAY(SELECT DISTINCT x FROM unnest(COALESCE(v_days, ARRAY[]::date[]) || v_arch_days) x);
    END IF;
  END IF;
  IF v_days IS NOT NULL AND cardinality(v_days) > 0 THEN
    INSERT INTO public.tokentracker_leaderboard_pricing_meta_v1
      (day, coverage_status, row_count, needs_rollup_sync, delete_observed, rebuilt_at)
    SELECT d, 'stale', 0, true, false, clock_timestamp()
    FROM unnest(v_days) d
    ON CONFLICT (day) DO UPDATE SET
      coverage_status = CASE
        WHEN tokentracker_leaderboard_pricing_meta_v1.coverage_status = 'incomplete' THEN 'incomplete'
        ELSE 'stale'
      END,
      needs_rollup_sync = true;
  END IF;
  RETURN NULL;
END
$func$;

-- Keep legacy token rollup and pricing components synchronized cleanly:
-- * Skip overwriting days marked 'incomplete' (or delete_observed with smaller
--   canonical totals), so missing-data evidence is NEVER flattened.
-- * Sync pricing_daily_v1 alongside rollup_daily_v2 when called externally.
DO $rollup_wire$ BEGIN
  IF to_regclass('public.tokentracker_leaderboard_rollup_daily_v2') IS NOT NULL
     AND to_regprocedure('public.leaderboard_hourly_dedup_v2(timestamptz,timestamptz)') IS NOT NULL
     AND to_regprocedure('public.leaderboard_pricing_tier(text,timestamptz)') IS NOT NULL THEN
    EXECUTE $sql$
      CREATE OR REPLACE FUNCTION public.leaderboard_rollup_daily_replace_v2(
        p_from timestamptz,
        p_to timestamptz
      ) RETURNS void
      LANGUAGE plpgsql
      SET search_path TO public, pg_temp
      SET work_mem TO '32MB'
      SET hash_mem_multiplier TO '2'
      SET statement_timeout TO '45s'
      AS $inner$
      DECLARE
        v_day_ts timestamptz := date_trunc('day', p_from AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
        v_day date;
        v_in_rebuild boolean := (COALESCE(current_setting('tokentracker.in_pricing_rebuild', true), '') = '1');
        v_p_status text;
        v_p_del_obs boolean;
        v_skip boolean;
        v_loss_detected boolean;
      BEGIN
        WHILE v_day_ts < p_to LOOP
          v_day := (v_day_ts AT TIME ZONE 'UTC')::date;
          PERFORM pg_advisory_xact_lock(hashtextextended('pricing-rebuild:' || v_day::text, 0));

          v_skip := false;
          v_loss_detected := false;

          IF to_regclass('public.tokentracker_leaderboard_pricing_meta_v1') IS NOT NULL THEN
            SELECT m.coverage_status, COALESCE(m.delete_observed, false)
            INTO v_p_status, v_p_del_obs
            FROM public.tokentracker_leaderboard_pricing_meta_v1 m
            WHERE m.day = v_day;

            IF v_p_status = 'incomplete' AND NOT v_in_rebuild THEN
              v_skip := true;
            ELSIF v_p_del_obs AND NOT v_in_rebuild THEN
              WITH c AS (
                SELECT d.user_id, d.source, d.model,
                  SUM(d.total_tokens)::bigint AS total_tokens,
                  SUM(d.input_tokens)::bigint AS input_tokens,
                  SUM(d.output_tokens)::bigint AS output_tokens,
                  SUM(d.cached_input_tokens)::bigint AS cached_input_tokens,
                  SUM(d.cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
                  SUM(d.reasoning_output_tokens)::bigint AS reasoning_output_tokens
                FROM public.leaderboard_hourly_dedup_v2(v_day_ts, v_day_ts + interval '1 day') d
                GROUP BY d.user_id, d.source, d.model
              ), r AS (
                SELECT user_id, source, model,
                  SUM(total_tokens)::bigint AS total_tokens,
                  SUM(input_tokens)::bigint AS input_tokens,
                  SUM(output_tokens)::bigint AS output_tokens,
                  SUM(cached_input_tokens)::bigint AS cached_input_tokens,
                  SUM(cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
                  SUM(reasoning_output_tokens)::bigint AS reasoning_output_tokens
                FROM public.tokentracker_leaderboard_rollup_daily_v2
                WHERE day = v_day
                GROUP BY user_id, source, model
              )
              SELECT EXISTS (
                SELECT 1 FROM r
                LEFT JOIN c ON c.user_id = r.user_id AND c.source = r.source AND c.model = r.model
                WHERE (r.total_tokens > 0 AND c.user_id IS NULL)
                   OR r.total_tokens > COALESCE(c.total_tokens, 0)
                   OR r.input_tokens > COALESCE(c.input_tokens, 0)
                   OR r.output_tokens > COALESCE(c.output_tokens, 0)
                   OR r.cached_input_tokens > COALESCE(c.cached_input_tokens, 0)
                   OR r.cache_creation_input_tokens > COALESCE(c.cache_creation_input_tokens, 0)
                   OR r.reasoning_output_tokens > COALESCE(c.reasoning_output_tokens, 0)
              ) INTO v_loss_detected;

              IF COALESCE(v_loss_detected, false) THEN
                UPDATE public.tokentracker_leaderboard_pricing_meta_v1
                SET coverage_status = 'incomplete', rebuilt_at = clock_timestamp()
                WHERE day = v_day;
                v_skip := true;
              END IF;
            END IF;
          END IF;

          IF NOT v_skip THEN
            DELETE FROM public.tokentracker_leaderboard_rollup_daily_v2
            WHERE day = v_day;

            INSERT INTO public.tokentracker_leaderboard_rollup_daily_v2 (
              user_id, source, model, pricing_tier, day,
              total_tokens, input_tokens, output_tokens,
              cached_input_tokens, cache_creation_input_tokens, reasoning_output_tokens
            )
            SELECT
              d.user_id, d.source, d.model,
              public.leaderboard_pricing_tier(d.model, d.hour_start) AS pricing_tier,
              (d.hour_start AT TIME ZONE 'UTC')::date AS day,
              SUM(d.total_tokens), SUM(d.input_tokens), SUM(d.output_tokens),
              SUM(d.cached_input_tokens), SUM(d.cache_creation_input_tokens), SUM(d.reasoning_output_tokens)
            FROM public.leaderboard_hourly_dedup_v2(v_day_ts, v_day_ts + interval '1 day') d
            GROUP BY d.user_id, d.source, d.model,
              public.leaderboard_pricing_tier(d.model, d.hour_start),
              (d.hour_start AT TIME ZONE 'UTC')::date;

            IF NOT v_in_rebuild
               AND to_regprocedure('public.leaderboard_pricing_daily_rebuild_v1(date,date)') IS NOT NULL
               AND to_regclass('public.tokentracker_leaderboard_pricing_meta_v1') IS NOT NULL
               AND EXISTS (SELECT 1 FROM public.tokentracker_leaderboard_pricing_meta_v1 WHERE day = v_day) THEN
              PERFORM set_config('tokentracker.in_pricing_rebuild', '1', true);
              PERFORM public.leaderboard_pricing_daily_rebuild_v1(v_day, v_day + 1);
              PERFORM set_config('tokentracker.in_pricing_rebuild', '0', true);
            END IF;
          END IF;

          v_day_ts := v_day_ts + interval '1 day';
        END LOOP;
      END
      $inner$;
    $sql$;
  END IF;
END $rollup_wire$;

-- Also ensure leaderboard_rollup_daily_advance_v2 finds cold-archived earliest
-- history and runs bounded cloud_repair_usage_days when archive migration exists.
DO $adv2$ BEGIN
  IF to_regclass('public.tokentracker_leaderboard_rollup_meta_v2') IS NOT NULL
     AND to_regclass('public.tokentracker_leaderboard_rollup_daily_v2') IS NOT NULL
     AND to_regprocedure('public.leaderboard_rollup_daily_replace_v2(timestamptz,timestamptz)') IS NOT NULL THEN
    EXECUTE $sql$
      CREATE OR REPLACE FUNCTION public.leaderboard_rollup_daily_advance_v2()
      RETURNS void
      LANGUAGE plpgsql
      SET search_path TO public, pg_temp
      SET work_mem TO '32MB'
      SET hash_mem_multiplier TO '2'
      SET statement_timeout TO '45s'
      AS $inner$
      DECLARE
        v_from timestamptz;
        v_target timestamptz := date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
        v_until timestamptz;
        v_min_day date;
        v_repair_from date;
        v_seed_gap_day date;
        v_arch_min date;
      BEGIN
        IF to_regprocedure('public.cloud_repair_usage_days(integer)') IS NOT NULL THEN
          PERFORM public.cloud_repair_usage_days(7);
        END IF;

        SELECT MIN(d) INTO v_min_day FROM (
          SELECT (MIN(h.hour_start) AT TIME ZONE 'UTC')::date AS d FROM public.tokentracker_hourly h
          UNION ALL
          SELECT (MIN(s.bucket_start) AT TIME ZONE 'UTC')::date AS d FROM public.tokentracker_account_session_states s
          UNION ALL
          SELECT MIN(r.day) AS d FROM public.tokentracker_leaderboard_rollup_daily_v2 r
        ) core;

        IF to_regclass('public.tokentracker_usage_archive_manifest') IS NOT NULL THEN
          EXECUTE 'SELECT MIN(day) FROM public.tokentracker_usage_archive_manifest' INTO v_arch_min;
          IF v_arch_min IS NOT NULL THEN
            v_min_day := LEAST(COALESCE(v_min_day, v_arch_min), v_arch_min);
          END IF;
        END IF;

        v_min_day := COALESCE(v_min_day, (v_target AT TIME ZONE 'UTC')::date);

        SELECT m.through, m.repair_from INTO v_from, v_repair_from
        FROM public.tokentracker_leaderboard_rollup_meta_v2 m
        WHERE m.id = 1
        FOR UPDATE;

        IF v_from IS NULL THEN
          v_from := v_min_day::timestamp AT TIME ZONE 'UTC';
          v_repair_from := v_min_day;
          INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2 (
            id, through, repair_from, rebuilt_at
          ) VALUES (1, v_from, v_repair_from, now());
        END IF;

        IF v_from < v_target THEN
          v_until := LEAST(v_target, v_from + interval '7 days');
          PERFORM public.leaderboard_rollup_daily_replace_v2(v_from, v_until);
          UPDATE public.tokentracker_leaderboard_rollup_meta_v2
          SET through = v_until, rebuilt_at = now()
          WHERE id = 1;
          RETURN;
        END IF;

        IF v_repair_from >= (v_target AT TIME ZONE 'UTC')::date THEN
          v_repair_from := v_min_day;
        END IF;

        SELECT MIN((s.bucket_start AT TIME ZONE 'UTC')::date) INTO v_seed_gap_day
        FROM public.tokentracker_account_session_states s
        WHERE s.source = 'trae-cn'
          AND (s.bucket_start AT TIME ZONE 'UTC')::date < (v_target AT TIME ZONE 'UTC')::date
          AND NOT EXISTS (
            SELECT 1 FROM public.tokentracker_leaderboard_rollup_daily_v2 r
            WHERE r.user_id = s.user_id
              AND r.source = 'trae-cn'
              AND r.day = (s.bucket_start AT TIME ZONE 'UTC')::date
          );
        IF v_seed_gap_day IS NOT NULL THEN
          v_repair_from := v_seed_gap_day;
        END IF;

        v_until := LEAST(
          v_target,
          (v_repair_from::timestamp AT TIME ZONE 'UTC') + interval '7 days'
        );
        IF v_until > (v_repair_from::timestamp AT TIME ZONE 'UTC') THEN
          PERFORM public.leaderboard_rollup_daily_replace_v2(
            (v_repair_from::timestamp AT TIME ZONE 'UTC'), v_until
          );
        END IF;

        UPDATE public.tokentracker_leaderboard_rollup_meta_v2
        SET repair_from = CASE
          WHEN (v_until AT TIME ZONE 'UTC')::date >= (v_target AT TIME ZONE 'UTC')::date THEN v_min_day
          ELSE (v_until AT TIME ZONE 'UTC')::date
        END,
        rebuilt_at = now()
        WHERE id = 1;
      END
      $inner$;
    $sql$;
  END IF;
END $adv2$;

-- Rebuild daily pricing components:
-- * Verifies archive integrity (missing/uncommitted/null payload/checksum/count/scope).
-- * Syncs rollup_daily_v2 on legitimate non-delete revisions so downward
--   revisions do not falsely trigger 'incomplete' forever.
-- * Never overwrites prior complete historical component rows in
--   tokentracker_leaderboard_pricing_daily_v1 when a day is detected incomplete.
-- * Valid committed cold archives pass cleanly (no blanket incomplete block).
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
  v_incomplete boolean;
  v_archive_corrupt boolean;
  v_status text;
  v_prev_status text;
  v_prev_rows integer;
  v_needs_sync boolean;
  v_del_obs boolean;
  v_through timestamptz;
  v_has_rollup_day boolean;
  v_has_rev boolean;
  v_cold_rev_check text;
  v_dirty_snap jsonb;
  v_comp jsonb;
  v_rebuilt_days integer := 0;
  v_incomplete_days integer := 0;
BEGIN
  IF p_from_day IS NULL OR p_to_day IS NULL OR p_to_day <= p_from_day THEN
    RAISE EXCEPTION 'rebuild range must be non-empty';
  END IF;

  IF to_regclass('public.tokentracker_leaderboard_rollup_meta_v2') IS NOT NULL THEN
    EXECUTE 'SELECT m.through FROM public.tokentracker_leaderboard_rollup_meta_v2 m WHERE m.id = 1'
      INTO v_through;
  END IF;

  v_has_rev := EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public.tokentracker_hourly'::regclass
      AND attname = 'archive_revision'
      AND NOT attisdropped
  );
  v_cold_rev_check := CASE WHEN v_has_rev THEN ' OR c.archive_revision IS NULL' ELSE '' END;

  WHILE v_day < p_to_day LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('pricing-rebuild:' || v_day::text, 0));

    SELECT coverage_status, row_count, COALESCE(needs_rollup_sync, false), COALESCE(delete_observed, false)
    INTO v_prev_status, v_prev_rows, v_needs_sync, v_del_obs
    FROM public.tokentracker_leaderboard_pricing_meta_v1
    WHERE day = v_day
    FOR UPDATE;

    v_archive_corrupt := false;
    IF to_regclass('public.tokentracker_usage_archive_manifest') IS NOT NULL
       AND to_regclass('public.tokentracker_usage_archive_generations') IS NOT NULL THEN
      EXECUTE format($arch$
        SELECT EXISTS (
          SELECT 1
          FROM public.tokentracker_usage_archive_manifest m
          LEFT JOIN public.tokentracker_usage_archive_generations g
            ON g.id = m.generation_id
          WHERE m.day = $1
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
        )
      $arch$, v_cold_rev_check) INTO v_archive_corrupt USING v_day;
    END IF;

    IF COALESCE(v_archive_corrupt, false) THEN
      INSERT INTO public.tokentracker_leaderboard_pricing_meta_v1
        (day, coverage_status, row_count, needs_rollup_sync, delete_observed, rebuilt_at)
      VALUES (v_day, 'incomplete', COALESCE(v_prev_rows, 0), false, COALESCE(v_del_obs, false), clock_timestamp())
      ON CONFLICT (day) DO UPDATE SET
        coverage_status = 'incomplete',
        needs_rollup_sync = false,
        rebuilt_at = clock_timestamp();
      v_incomplete_days := v_incomplete_days + 1;
      v_rebuilt_days := v_rebuilt_days + 1;
      v_day := v_day + 1;
      CONTINUE;
    END IF;

    -- Synchronize legacy daily/total token rollup when a legitimate write/revision
    -- occurred (never after unexplained delete or while already 'incomplete').
    IF COALESCE(v_needs_sync, false)
       AND NOT COALESCE(v_del_obs, false)
       AND COALESCE(v_prev_status, '') <> 'incomplete'
       AND to_regclass('public.tokentracker_leaderboard_rollup_daily_v2') IS NOT NULL
       AND to_regprocedure('public.leaderboard_rollup_daily_replace_v2(timestamptz,timestamptz)') IS NOT NULL THEN
      EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.tokentracker_leaderboard_rollup_daily_v2 WHERE day = $1)'
        INTO v_has_rollup_day USING v_day;
      IF COALESCE(v_has_rollup_day, false)
         OR (v_through IS NOT NULL AND (v_day::timestamp AT TIME ZONE 'UTC') < v_through) THEN
        v_dirty_snap := NULL;
        IF to_regclass('public.tokentracker_usage_dirty_days') IS NOT NULL THEN
          EXECUTE 'SELECT jsonb_agg(to_jsonb(d)) FROM public.tokentracker_usage_dirty_days d WHERE d.day = $1'
            INTO v_dirty_snap USING v_day;
        END IF;
        PERFORM set_config('tokentracker.in_pricing_rebuild', '1', true);
        PERFORM public.leaderboard_rollup_daily_replace_v2(
          (v_day::text || 'T00:00:00Z')::timestamptz,
          ((v_day + 1)::text || 'T00:00:00Z')::timestamptz
        );
        PERFORM set_config('tokentracker.in_pricing_rebuild', '0', true);
        IF v_dirty_snap IS NOT NULL AND to_regclass('public.tokentracker_usage_dirty_days') IS NOT NULL THEN
          EXECUTE $dirty$
            DELETE FROM public.tokentracker_usage_dirty_days d
            USING jsonb_to_recordset($1) s(user_id uuid, day date, revision bigint)
            WHERE d.user_id = s.user_id AND d.day = s.day AND d.revision = s.revision
          $dirty$ USING v_dirty_snap;
        END IF;
      END IF;
    END IF;

    -- Compute candidate components in memory before modifying daily_v1 so an
    -- incomplete day never destroys previously valid complete component rows.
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
        COALESCE(SUM(total_cost_usd) FILTER (WHERE total_cost_usd > 0), 0) AS reported_cost_usd,
        COALESCE(SUM(total_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_total_tokens,
        COALESCE(SUM(input_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_input_tokens,
        COALESCE(SUM(output_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_output_tokens,
        COALESCE(SUM(cached_input_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_cached_input_tokens,
        COALESCE(SUM(cache_creation_input_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_cache_creation_input_tokens,
        COALESCE(SUM(reasoning_output_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_reasoning_output_tokens,
        SUM(conversations)::bigint AS conversations,
        SUM(credits) AS credits,
        SUM(cost_cny) AS cost_cny
      FROM c
      GROUP BY user_id, device_id, day, source, model, pricing_tier, fold_class
    )
    SELECT COALESCE(jsonb_agg(to_jsonb(g)), '[]'::jsonb) INTO v_comp FROM g;

    v_rows := jsonb_array_length(v_comp);
    v_incomplete := false;

    IF to_regclass('public.tokentracker_leaderboard_rollup_daily_v2') IS NOT NULL THEN
      EXECUTE $chk$
        WITH p AS (
          SELECT user_id, source, model,
            SUM(total_tokens)::bigint AS total_tokens,
            SUM(input_tokens)::bigint AS input_tokens,
            SUM(output_tokens)::bigint AS output_tokens,
            SUM(cached_input_tokens)::bigint AS cached_input_tokens,
            SUM(cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
            SUM(reasoning_output_tokens)::bigint AS reasoning_output_tokens
          FROM jsonb_to_recordset($2) AS x(
            user_id uuid, source text, model text,
            total_tokens bigint, input_tokens bigint, output_tokens bigint,
            cached_input_tokens bigint, cache_creation_input_tokens bigint,
            reasoning_output_tokens bigint
          )
          GROUP BY user_id, source, model
        ), r AS (
          SELECT user_id, source, model,
            SUM(total_tokens)::bigint AS total_tokens,
            SUM(input_tokens)::bigint AS input_tokens,
            SUM(output_tokens)::bigint AS output_tokens,
            SUM(cached_input_tokens)::bigint AS cached_input_tokens,
            SUM(cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
            SUM(reasoning_output_tokens)::bigint AS reasoning_output_tokens
          FROM public.tokentracker_leaderboard_rollup_daily_v2
          WHERE day = $1
          GROUP BY user_id, source, model
        )
        SELECT EXISTS (
          SELECT 1
          FROM r
          LEFT JOIN p ON p.user_id = r.user_id AND p.source = r.source AND p.model = r.model
          WHERE (r.total_tokens > 0 AND p.user_id IS NULL)
             OR r.total_tokens > COALESCE(p.total_tokens, 0)
             OR r.input_tokens > COALESCE(p.input_tokens, 0)
             OR r.output_tokens > COALESCE(p.output_tokens, 0)
             OR r.cached_input_tokens > COALESCE(p.cached_input_tokens, 0)
             OR r.cache_creation_input_tokens > COALESCE(p.cache_creation_input_tokens, 0)
             OR r.reasoning_output_tokens > COALESCE(p.reasoning_output_tokens, 0)
        )
      $chk$ INTO v_incomplete USING v_day, v_comp;
    END IF;

    IF COALESCE(v_incomplete, false) THEN
      INSERT INTO public.tokentracker_leaderboard_pricing_meta_v1
        (day, coverage_status, row_count, needs_rollup_sync, delete_observed, rebuilt_at)
      VALUES (v_day, 'incomplete', COALESCE(v_prev_rows, 0), false, COALESCE(v_del_obs, false), clock_timestamp())
      ON CONFLICT (day) DO UPDATE SET
        coverage_status = 'incomplete',
        needs_rollup_sync = false,
        rebuilt_at = clock_timestamp();
      v_incomplete_days := v_incomplete_days + 1;
    ELSE
      DELETE FROM public.tokentracker_leaderboard_pricing_daily_v1 WHERE day = v_day;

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
        x.user_id, x.device_id, x.day, x.source, x.model, x.pricing_tier, x.fold_class,
        x.total_tokens, x.input_tokens, x.output_tokens, x.cached_input_tokens,
        x.cache_creation_input_tokens, x.reasoning_output_tokens,
        x.cache_observed_input_tokens, x.eligible_fold_input_tokens,
        x.reported_cost_usd, x.unreported_total_tokens, x.unreported_input_tokens,
        x.unreported_output_tokens, x.unreported_cached_input_tokens,
        x.unreported_cache_creation_input_tokens, x.unreported_reasoning_output_tokens,
        x.conversations, x.credits, x.cost_cny,
        'complete'
      FROM jsonb_to_recordset(v_comp) AS x(
        user_id uuid, device_id uuid, day date, source text, model text,
        pricing_tier text, fold_class text,
        total_tokens bigint, input_tokens bigint, output_tokens bigint,
        cached_input_tokens bigint, cache_creation_input_tokens bigint,
        reasoning_output_tokens bigint, cache_observed_input_tokens bigint,
        eligible_fold_input_tokens bigint, reported_cost_usd numeric,
        unreported_total_tokens bigint, unreported_input_tokens bigint,
        unreported_output_tokens bigint, unreported_cached_input_tokens bigint,
        unreported_cache_creation_input_tokens bigint,
        unreported_reasoning_output_tokens bigint,
        conversations bigint, credits numeric, cost_cny numeric
      );

      v_status := CASE WHEN v_rows > 0 THEN 'complete' ELSE 'canonical_empty' END;
      INSERT INTO public.tokentracker_leaderboard_pricing_meta_v1
        (day, coverage_status, row_count, needs_rollup_sync, delete_observed, rebuilt_at)
      VALUES (v_day, v_status, v_rows, false, false, clock_timestamp())
      ON CONFLICT (day) DO UPDATE SET
        coverage_status = EXCLUDED.coverage_status,
        row_count = EXCLUDED.row_count,
        needs_rollup_sync = false,
        delete_observed = false,
        rebuilt_at = EXCLUDED.rebuilt_at;
    END IF;

    v_rebuilt_days := v_rebuilt_days + 1;
    v_day := v_day + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'from_day', p_from_day,
    'to_day', p_to_day,
    'rebuilt_days', v_rebuilt_days,
    'incomplete_days', v_incomplete_days
  );
END
$func$;

-- Bounded incremental advance/repair for closed historical days (< through).
-- Fast-settles truly empty calendar gaps (no hourly, archive, pricing, or
-- rollup rows anywhere) as 'canonical_empty' so the bounded p_max_days budget
-- is reserved for active historical days and stale revisions.
CREATE OR REPLACE FUNCTION public.leaderboard_pricing_daily_advance_v1(
  p_from timestamptz DEFAULT NULL,
  p_to timestamptz DEFAULT NULL,
  p_max_days integer DEFAULT 7
) RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO public, pg_temp
SET statement_timeout TO '120s'
AS $func$
DECLARE
  v_through timestamptz;
  v_cut_day date;
  v_min_day date;
  v_from_day date;
  v_limit integer := GREATEST(1, LEAST(COALESCE(p_max_days, 7), 31));
  v_day date;
  v_advanced integer := 0;
  v_incomplete integer := 0;
  v_res jsonb;
  v_days date[] := ARRAY[]::date[];
  v_has_rollup boolean := (to_regclass('public.tokentracker_leaderboard_rollup_daily_v2') IS NOT NULL);
  v_has_archive boolean := (to_regclass('public.tokentracker_usage_archive_manifest') IS NOT NULL);
  v_rollup_exists_sql text;
  v_archive_exists_sql text;
BEGIN
  IF to_regclass('public.tokentracker_leaderboard_rollup_meta_v2') IS NOT NULL THEN
    EXECUTE 'SELECT m.through FROM public.tokentracker_leaderboard_rollup_meta_v2 m WHERE m.id = 1'
      INTO v_through;
  END IF;
  IF v_through IS NULL THEN
    RETURN jsonb_build_object('advanced', 0, 'incomplete_days', 0, 'reason', 'rollup_uninitialized');
  END IF;

  v_cut_day := (date_trunc('day', LEAST(v_through, COALESCE(p_to, v_through)) AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')::date;
  v_min_day := public.leaderboard_pricing_min_history_day(v_cut_day);
  IF v_min_day IS NULL OR v_cut_day <= v_min_day THEN
    RETURN jsonb_build_object('advanced', 0, 'incomplete_days', 0, 'days', '[]'::jsonb);
  END IF;

  v_from_day := GREATEST(
    COALESCE((p_from AT TIME ZONE 'UTC')::date, v_min_day),
    v_min_day
  );
  IF v_cut_day <= v_from_day THEN
    RETURN jsonb_build_object('advanced', 0, 'incomplete_days', 0, 'days', '[]'::jsonb);
  END IF;

  v_rollup_exists_sql := CASE
    WHEN v_has_rollup THEN 'OR EXISTS (SELECT 1 FROM public.tokentracker_leaderboard_rollup_daily_v2 r WHERE r.day = g.d)'
    ELSE ''
  END;
  v_archive_exists_sql := CASE
    WHEN v_has_archive THEN 'OR EXISTS (SELECT 1 FROM public.tokentracker_usage_archive_manifest a WHERE a.day = g.d)'
    ELSE ''
  END;

  EXECUTE format($empty$
    INSERT INTO public.tokentracker_leaderboard_pricing_meta_v1
      (day, coverage_status, row_count, needs_rollup_sync, delete_observed, rebuilt_at)
    SELECT g.d, 'canonical_empty', 0, false, false, clock_timestamp()
    FROM (
      SELECT gs::date AS d
      FROM generate_series($1, ($2 - 1), interval '1 day') gs
    ) g
    LEFT JOIN public.tokentracker_leaderboard_pricing_meta_v1 m ON m.day = g.d
    WHERE m.day IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.tokentracker_hourly h
        WHERE h.hour_start >= (g.d::text || 'T00:00:00Z')::timestamptz
          AND h.hour_start < ((g.d + 1)::text || 'T00:00:00Z')::timestamptz
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.tokentracker_leaderboard_pricing_daily_v1 p
        WHERE p.day = g.d
      )
      %s
      %s
    ON CONFLICT (day) DO NOTHING
  $empty$,
    CASE WHEN v_has_rollup THEN 'AND NOT EXISTS (SELECT 1 FROM public.tokentracker_leaderboard_rollup_daily_v2 r WHERE r.day = g.d)' ELSE '' END,
    CASE WHEN v_has_archive THEN 'AND NOT EXISTS (SELECT 1 FROM public.tokentracker_usage_archive_manifest a WHERE a.day = g.d)' ELSE '' END
  ) USING v_from_day, v_cut_day;

  FOR v_day IN
    WITH candidates AS (
      SELECT d::date AS day,
        CASE
          WHEN m.coverage_status = 'stale' THEN 0
          WHEN m.day IS NULL THEN 1
          ELSE 2
        END AS prio
      FROM generate_series(v_from_day, (v_cut_day - 1), interval '1 day') d
      LEFT JOIN public.tokentracker_leaderboard_pricing_meta_v1 m ON m.day = d::date
      WHERE m.day IS NULL OR m.coverage_status = 'stale'
    )
    SELECT day FROM candidates
    ORDER BY prio ASC, day ASC
    LIMIT v_limit
  LOOP
    v_res := public.leaderboard_pricing_daily_rebuild_v1(v_day, (v_day + 1));
    v_advanced := v_advanced + COALESCE((v_res->>'rebuilt_days')::integer, 0);
    v_incomplete := v_incomplete + COALESCE((v_res->>'incomplete_days')::integer, 0);
    v_days := array_append(v_days, v_day);
  END LOOP;

  RETURN jsonb_build_object(
    'advanced', v_advanced,
    'incomplete_days', v_incomplete,
    'days', to_jsonb(v_days)
  );
END
$func$;

-- Combined historical + live pricing components with archive integrity guard on
-- historical days (C02-G): even if an archive generation is corrupted after
-- pricing_daily_v1 was built, combined reads refuse to publish stale/corrupt
-- historical amounts.
CREATE OR REPLACE FUNCTION public.leaderboard_pricing_components_combined_v1(
  p_from timestamptz,
  p_to timestamptz,
  p_user_from uuid DEFAULT NULL,
  p_user_to uuid DEFAULT NULL,
  p_sources text[] DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO '120s'
AS $func$
DECLARE
  v_through timestamptz;
  v_cut timestamptz;
  v_cut_day date;
  v_p_from_aligned boolean;
  v_hist_from_day date;
  v_min_day date;
  v_check_from_day date;
  v_missing date;
  v_missing_status text;
  v_bad_arch_day date;
  v_head_to timestamptz;
  v_result jsonb;
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_to <= p_from THEN
    RETURN '[]'::jsonb;
  END IF;

  IF to_regclass('public.tokentracker_leaderboard_rollup_meta_v2') IS NOT NULL THEN
    EXECUTE 'SELECT m.through FROM public.tokentracker_leaderboard_rollup_meta_v2 m WHERE m.id = 1'
      INTO v_through;
  END IF;

  IF v_through IS NOT NULL THEN
    v_cut := date_trunc('day', LEAST(v_through, p_to) AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
    v_cut_day := (v_cut AT TIME ZONE 'UTC')::date;
    v_p_from_aligned := (p_from = date_trunc('day', p_from AT TIME ZONE 'UTC') AT TIME ZONE 'UTC');
    v_hist_from_day := CASE
      WHEN v_p_from_aligned THEN (p_from AT TIME ZONE 'UTC')::date
      ELSE ((p_from AT TIME ZONE 'UTC')::date + 1)
    END;
  END IF;

  IF v_through IS NOT NULL AND v_cut_day > v_hist_from_day THEN
    v_min_day := public.leaderboard_pricing_min_history_day(v_cut_day);
    v_check_from_day := GREATEST(v_hist_from_day, COALESCE(v_min_day, v_cut_day));

    IF v_check_from_day < v_cut_day THEN
      SELECT d::date, m.coverage_status
      INTO v_missing, v_missing_status
      FROM generate_series(v_check_from_day, (v_cut_day - 1), interval '1 day') d
      LEFT JOIN public.tokentracker_leaderboard_pricing_meta_v1 m ON m.day = d::date
      WHERE m.day IS NULL OR m.coverage_status NOT IN ('complete', 'canonical_empty')
      ORDER BY d::date ASC
      LIMIT 1;
      IF v_missing IS NOT NULL THEN
        RAISE EXCEPTION 'leaderboard pricing coverage gap for day % (status %)',
          v_missing, COALESCE(v_missing_status, 'missing');
      END IF;

      IF to_regclass('public.tokentracker_usage_archive_manifest') IS NOT NULL
         AND to_regclass('public.tokentracker_usage_archive_generations') IS NOT NULL THEN
        EXECUTE $arch$
          SELECT m.day
          FROM public.tokentracker_usage_archive_manifest m
          LEFT JOIN public.tokentracker_usage_archive_generations g ON g.id = m.generation_id
          WHERE m.day >= $1 AND m.day < $2
            AND ($3 IS NULL OR m.user_id >= $3)
            AND ($4 IS NULL OR m.user_id < $4)
            AND (
              g.id IS NULL
              OR g.status <> 'committed'
              OR g.payload IS NULL
              OR jsonb_typeof(g.payload) <> 'array'
              OR md5(g.payload::text) <> g.checksum
              OR jsonb_array_length(g.payload) <> g.row_count
            )
          ORDER BY m.day
          LIMIT 1
        $arch$ INTO v_bad_arch_day USING v_check_from_day, v_cut_day, p_user_from, p_user_to;
        IF v_bad_arch_day IS NOT NULL THEN
          RAISE EXCEPTION 'archive integrity check failed for historical day %', v_bad_arch_day;
        END IF;
      END IF;
    END IF;

    v_head_to := LEAST(p_to, (v_hist_from_day::timestamp AT TIME ZONE 'UTC'));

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
      WHERE day >= v_hist_from_day AND day < v_cut_day
        AND (p_user_from IS NULL OR user_id >= p_user_from)
        AND (p_user_to IS NULL OR user_id < p_user_to)
        AND (p_sources IS NULL OR source = ANY(p_sources))
    ), live_raw AS (
      SELECT k.*
      FROM public.leaderboard_canonical_hourly(p_from, v_head_to, p_user_from, p_user_to) k
      WHERE NOT v_p_from_aligned
        AND v_head_to > p_from
        AND (p_user_from IS NULL OR k.user_id >= p_user_from)
        AND (p_user_to IS NULL OR k.user_id < p_user_to)
        AND (p_sources IS NULL OR k.source = ANY(p_sources))
      UNION ALL
      SELECT k.*
      FROM public.leaderboard_canonical_hourly(v_cut, p_to, p_user_from, p_user_to) k
      WHERE p_to > v_cut
        AND (p_user_from IS NULL OR k.user_id >= p_user_from)
        AND (p_user_to IS NULL OR k.user_id < p_user_to)
        AND (p_sources IS NULL OR k.source = ANY(p_sources))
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
      FROM live_raw k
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
        COALESCE(SUM(reported_cost_usd), 0) AS reported_cost_usd,
        COALESCE(SUM(unreported_total_tokens), 0)::bigint AS unreported_total_tokens,
        COALESCE(SUM(unreported_input_tokens), 0)::bigint AS unreported_input_tokens,
        COALESCE(SUM(unreported_output_tokens), 0)::bigint AS unreported_output_tokens,
        COALESCE(SUM(unreported_cached_input_tokens), 0)::bigint AS unreported_cached_input_tokens,
        COALESCE(SUM(unreported_cache_creation_input_tokens), 0)::bigint AS unreported_cache_creation_input_tokens,
        COALESCE(SUM(unreported_reasoning_output_tokens), 0)::bigint AS unreported_reasoning_output_tokens,
        SUM(conversations)::bigint AS conversations,
        SUM(credits) AS credits,
        SUM(cost_cny) AS cost_cny
      FROM u
      GROUP BY user_id, device_id, source, model, pricing_tier, fold_class
    ) g;
    RETURN COALESCE(v_result, '[]'::jsonb);
  END IF;

  -- Fallback when rollup meta is uninitialized OR requested range contains no
  -- closed historical days.
  WITH live AS (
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
    FROM public.leaderboard_canonical_hourly(p_from, p_to, p_user_from, p_user_to) k
    WHERE (p_user_from IS NULL OR k.user_id >= p_user_from)
      AND (p_user_to IS NULL OR k.user_id < p_user_to)
      AND (p_sources IS NULL OR k.source = ANY(p_sources))
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(g) ORDER BY user_id, device_id, source, model, pricing_tier, fold_class), '[]'::jsonb)
  INTO v_result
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
      COALESCE(SUM(total_cost_usd) FILTER (WHERE total_cost_usd > 0), 0) AS reported_cost_usd,
      COALESCE(SUM(total_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_total_tokens,
      COALESCE(SUM(input_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_input_tokens,
      COALESCE(SUM(output_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_output_tokens,
      COALESCE(SUM(cached_input_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_cached_input_tokens,
      COALESCE(SUM(cache_creation_input_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_cache_creation_input_tokens,
      COALESCE(SUM(reasoning_output_tokens) FILTER (WHERE total_cost_usd <= 0), 0)::bigint AS unreported_reasoning_output_tokens,
      SUM(conversations)::bigint AS conversations,
      SUM(credits) AS credits,
      SUM(cost_cny) AS cost_cny
    FROM live
    GROUP BY user_id, device_id, source, model, pricing_tier, fold_class
  ) g;
  RETURN COALESCE(v_result, '[]'::jsonb);
END
$func$;

-- Ensure combined_v1 ALSO checks live archive integrity (handled by
-- leaderboard_canonical_hourly -> leaderboard_source_hourly) AND emits
-- reported_* 6-column token breakdown alongside unreported_* (C04).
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
        p_from, p_to, p_user_from, p_user_to, ARRAY['grok', 'cline', 'qoder']::text[]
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

-- Wire user erasure (cloud_erase_user_usage + cloud_usage_maintenance_plan) and
-- device reset derived rebuild (cloud_rebuild_device_usage_derived) when present,
-- leaving online-only installations without those RPCs untouched.
DO $erase_wire$ BEGIN
  IF to_regprocedure('public.cloud_erase_user_usage(uuid,uuid,uuid)') IS NOT NULL
     AND to_regclass('public.tokentracker_usage_archive_manifest') IS NOT NULL THEN
    EXECUTE $sql$
      CREATE OR REPLACE FUNCTION public.cloud_erase_user_usage(
        p_operation uuid,
        p_user_id uuid,
        p_confirmation uuid
      ) RETURNS jsonb
      LANGUAGE plpgsql
      SET search_path TO public, pg_temp
      AS $inner$
      DECLARE
        op jsonb;
        v_hot integer;
        v_sessions integer;
        v_cold integer;
        v_days integer;
        v_pricing_daily integer := 0;
        v_result jsonb;
        v_table text;
        v_deleted integer;
        v_derived jsonb := '{}';
        v_affected_days date[];
      BEGIN
        IF p_confirmation IS DISTINCT FROM p_user_id THEN
          RAISE EXCEPTION 'Usage erasure confirmation must match the exact user';
        END IF;
        op := public.cloud_usage_begin_operation(
          p_operation, p_user_id, 'erase-user', jsonb_build_object('confirmed_user', p_confirmation)
        );
        IF op->>'status' = 'done' THEN
          RETURN op->'result' || jsonb_build_object('replayed', true);
        END IF;

        PERFORM pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || environment, 0))
          FROM (VALUES ('live'), ('sandbox')) env(environment) ORDER BY environment;

        PERFORM set_config('tokentracker.erasing_user_id', p_user_id::text, true);

        SELECT array_agg(DISTINCT d) INTO v_affected_days FROM (
          SELECT day AS d FROM public.tokentracker_leaderboard_pricing_daily_v1 WHERE user_id = p_user_id
          UNION
          SELECT (hour_start AT TIME ZONE 'UTC')::date AS d FROM public.tokentracker_hourly WHERE user_id = p_user_id
          UNION
          SELECT day AS d FROM public.tokentracker_usage_archive_manifest WHERE user_id = p_user_id
        ) touched;

        UPDATE public.tokentracker_device_tokens
          SET revoked_at = clock_timestamp()
          WHERE user_id = p_user_id AND revoked_at IS NULL;
        UPDATE public.tokentracker_devices
          SET revoked_at = clock_timestamp()
          WHERE user_id = p_user_id AND revoked_at IS NULL;
        IF to_regclass('public.tokentracker_cloud_machines') IS NOT NULL THEN
          EXECUTE 'UPDATE public.tokentracker_cloud_machines SET status=''paused'',upload_window_until=NULL,upload_token_id=NULL,upload_id=NULL WHERE user_id=$1 AND status=''active'''
            USING p_user_id;
        END IF;
        DELETE FROM public.tokentracker_device_codes WHERE user_id = p_user_id;
        DELETE FROM public.tokentracker_hourly WHERE user_id = p_user_id;
        GET DIAGNOSTICS v_hot = ROW_COUNT;
        DELETE FROM public.tokentracker_account_session_states WHERE user_id = p_user_id;
        GET DIAGNOSTICS v_sessions = ROW_COUNT;
        DELETE FROM public.tokentracker_usage_archive_manifest WHERE user_id = p_user_id;
        GET DIAGNOSTICS v_cold = ROW_COUNT;
        DELETE FROM public.tokentracker_usage_archive_generations WHERE user_id = p_user_id;
        DELETE FROM public.tokentracker_usage_dirty_days WHERE user_id = p_user_id;
        DELETE FROM public.tokentracker_account_usage_cache
          WHERE split_part(cache_key, chr(31), 2) = p_user_id::text;
        DELETE FROM public.tokentracker_leaderboard_rollup_daily_v2 WHERE user_id = p_user_id;
        GET DIAGNOSTICS v_days = ROW_COUNT;
        DELETE FROM public.tokentracker_leaderboard_rollup_total_v2 WHERE user_id = p_user_id;
        DELETE FROM public.tokentracker_leaderboard_pricing_daily_v1 WHERE user_id = p_user_id;
        GET DIAGNOSTICS v_pricing_daily = ROW_COUNT;
        IF to_regclass('public.tokentracker_account_trae_evidence') IS NOT NULL THEN
          EXECUTE 'DELETE FROM public.tokentracker_account_trae_evidence WHERE user_id = $1'
            USING p_user_id;
        END IF;

        -- Update pricing meta row counts & statuses for the erased user's days so
        -- remaining users on those days continue without false incomplete blocks.
        IF v_affected_days IS NOT NULL AND cardinality(v_affected_days) > 0 THEN
          UPDATE public.tokentracker_leaderboard_pricing_meta_v1 m
          SET
            row_count = sub.remaining_count,
            coverage_status = CASE
              WHEN m.coverage_status = 'incomplete' THEN 'incomplete'
              WHEN m.coverage_status = 'stale' THEN 'stale'
              WHEN sub.remaining_count > 0 THEN 'complete'
              ELSE 'canonical_empty'
            END,
            rebuilt_at = clock_timestamp()
          FROM (
            SELECT d AS day,
              (SELECT count(*)::integer FROM public.tokentracker_leaderboard_pricing_daily_v1 p WHERE p.day = d) AS remaining_count
            FROM unnest(v_affected_days) d
          ) sub
          WHERE m.day = sub.day;
        END IF;

        FOREACH v_table IN ARRAY ARRAY[
          'tokentracker_leaderboard_snapshots',
          'agentmeter_leaderboard_snapshots',
          'tokentracker_leaderboard_rollup_daily',
          'agentmeter_hourly'
        ] LOOP
          IF to_regclass('public.' || v_table) IS NOT NULL THEN
            EXECUTE format('DELETE FROM public.%I WHERE user_id = $1', v_table) USING p_user_id;
            GET DIAGNOSTICS v_deleted = ROW_COUNT;
            v_derived := v_derived || jsonb_build_object(v_table, v_deleted);
          END IF;
        END LOOP;

        UPDATE public.tokentracker_usage_maintenance_operations
          SET status = 'cancelled', scope = '{}', result = NULL
          WHERE user_id = p_user_id AND id <> p_operation;

        v_result := jsonb_build_object(
          'erased_user', p_user_id,
          'deleted_hot_rows', v_hot,
          'deleted_sessions', v_sessions,
          'deleted_cold_days', v_cold,
          'deleted_public_daily_rows', v_days,
          'deleted_pricing_daily_rows', v_pricing_daily,
          'deleted_derived_rows', v_derived,
          'auth_preserved', true
        );
        UPDATE public.tokentracker_usage_maintenance_operations
          SET status = 'done', result = v_result, completed_at = clock_timestamp()
          WHERE id = p_operation;
        RETURN v_result;
      END
      $inner$;
    $sql$;
  END IF;

  IF to_regprocedure('public.cloud_usage_maintenance_plan(text,uuid,uuid,date,date,integer)') IS NOT NULL
     AND to_regclass('public.tokentracker_usage_archive_manifest') IS NOT NULL THEN
    EXECUTE $sql$
      CREATE OR REPLACE FUNCTION public.cloud_usage_maintenance_plan(
        p_action text,
        p_user_id uuid,
        p_device_id uuid DEFAULT NULL,
        p_from date DEFAULT NULL,
        p_to date DEFAULT NULL,
        p_limit integer DEFAULT 10
      ) RETURNS jsonb
      LANGUAGE plpgsql STABLE
      SET search_path TO public, pg_temp
      AS $inner$
      DECLARE
        v_targets jsonb;
        v_available bigint;
        v_cut date := ((now() - interval '90 days') AT TIME ZONE 'UTC')::date;
        v_table text;
        v_rows bigint;
        v_derived jsonb := '{}';
      BEGIN
        IF p_user_id IS NULL THEN RAISE EXCEPTION 'An exact user scope is required'; END IF;
        IF p_limit < 1 OR p_limit > (CASE WHEN p_action = 'cleanup' THEN 1000 ELSE 100 END)
          OR (p_from IS NOT NULL AND p_to IS NOT NULL AND p_from >= p_to) THEN
          RAISE EXCEPTION 'Invalid bounded maintenance range';
        END IF;
        IF p_action = 'archive' THEN
          WITH eligible AS MATERIALIZED (
            SELECT h.user_id, h.device_id, (h.hour_start AT TIME ZONE 'UTC')::date AS day, count(*) AS hot_rows
            FROM public.tokentracker_hourly h
            WHERE h.user_id = p_user_id AND (p_device_id IS NULL OR h.device_id = p_device_id)
              AND h.hour_start < v_cut::timestamp AT TIME ZONE 'UTC'
              AND (p_from IS NULL OR h.hour_start >= p_from::timestamp AT TIME ZONE 'UTC')
              AND (p_to IS NULL OR h.hour_start < p_to::timestamp AT TIME ZONE 'UTC')
            GROUP BY h.user_id, h.device_id, (h.hour_start AT TIME ZONE 'UTC')::date
          ), selected AS (
            SELECT * FROM eligible ORDER BY day, device_id LIMIT p_limit
          )
          SELECT (SELECT count(*) FROM eligible), COALESCE(jsonb_agg(to_jsonb(selected) ORDER BY day, device_id), '[]')
          INTO v_available, v_targets FROM selected;
        ELSIF p_action = 'restore' THEN
          WITH eligible AS MATERIALIZED (
            SELECT m.user_id, m.device_id, m.day, m.generation_id, g.row_count AS cold_rows
            FROM public.tokentracker_usage_archive_manifest m
            JOIN public.tokentracker_usage_archive_generations g ON g.id = m.generation_id
            WHERE m.user_id = p_user_id AND (p_device_id IS NULL OR m.device_id = p_device_id)
              AND (p_from IS NULL OR m.day >= p_from) AND (p_to IS NULL OR m.day < p_to)
          ), selected AS (
            SELECT * FROM eligible ORDER BY day, device_id LIMIT p_limit
          )
          SELECT (SELECT count(*) FROM eligible), COALESCE(jsonb_agg(to_jsonb(selected) ORDER BY day, device_id), '[]')
          INTO v_available, v_targets FROM selected;
        ELSIF p_action = 'cleanup' THEN
          WITH eligible AS MATERIALIZED (
            SELECT g.id AS generation_id
            FROM public.tokentracker_usage_archive_generations g
            WHERE g.user_id = p_user_id AND g.status = 'superseded' AND g.payload IS NULL
              AND g.committed_at < now() - interval '30 days'
              AND NOT EXISTS (SELECT 1 FROM public.tokentracker_usage_archive_manifest m WHERE m.generation_id = g.id)
          ), selected AS (
            SELECT * FROM eligible ORDER BY generation_id LIMIT p_limit
          )
          SELECT (SELECT count(*) FROM eligible), COALESCE(jsonb_agg(to_jsonb(selected)), '[]')
          INTO v_available, v_targets FROM selected;
        ELSIF p_action = 'erase-user' THEN
          FOREACH v_table IN ARRAY ARRAY[
            'tokentracker_leaderboard_snapshots',
            'agentmeter_leaderboard_snapshots',
            'tokentracker_leaderboard_rollup_daily',
            'agentmeter_hourly'
          ] LOOP
            IF to_regclass('public.' || v_table) IS NOT NULL THEN
              EXECUTE format('SELECT count(*) FROM public.%I WHERE user_id = $1', v_table) INTO v_rows USING p_user_id;
              v_derived := v_derived || jsonb_build_object(v_table, v_rows);
            END IF;
          END LOOP;
          v_available := 1;
          v_targets := jsonb_build_array(jsonb_build_object(
            'user_id', p_user_id,
            'hot_rows', (SELECT count(*) FROM public.tokentracker_hourly WHERE user_id = p_user_id),
            'session_rows', (SELECT count(*) FROM public.tokentracker_account_session_states WHERE user_id = p_user_id),
            'cold_days', (SELECT count(*) FROM public.tokentracker_usage_archive_manifest WHERE user_id = p_user_id),
            'generation_rows', (SELECT count(*) FROM public.tokentracker_usage_archive_generations WHERE user_id = p_user_id),
            'public_daily_rows', (SELECT count(*) FROM public.tokentracker_leaderboard_rollup_daily_v2 WHERE user_id = p_user_id),
            'pricing_daily_rows', (SELECT count(*) FROM public.tokentracker_leaderboard_pricing_daily_v1 WHERE user_id = p_user_id),
            'derived_rows', v_derived
          ));
        ELSE
          RAISE EXCEPTION 'Unknown maintenance action';
        END IF;
        RETURN jsonb_build_object(
          'action', p_action, 'user_id', p_user_id, 'device_id', p_device_id,
          'from', p_from, 'to_exclusive', p_to, 'hot_cutoff_exclusive', v_cut,
          'limit', p_limit, 'available_targets', v_available,
          'selected_targets', jsonb_array_length(v_targets), 'targets', v_targets
        );
      END
      $inner$;
    $sql$;
  END IF;

  IF to_regprocedure('public.cloud_rebuild_device_usage_derived(uuid,date[])') IS NOT NULL THEN
    EXECUTE $sql$
      CREATE OR REPLACE FUNCTION public.cloud_rebuild_device_usage_derived(
        p_user_id uuid,
        p_days date[]
      ) RETURNS void
      LANGUAGE plpgsql
      SET search_path TO public, pg_temp
      AS $inner$
      DECLARE
        v_through timestamptz;
        v_from timestamptz;
        v_to timestamptz;
        v_day date;
      BEGIN
        PERFORM set_config('tokentracker.resetting_user_id', p_user_id::text, true);
        SELECT through INTO v_through FROM public.tokentracker_leaderboard_rollup_meta_v2 WHERE id = 1;
        IF v_through IS NULL THEN RAISE EXCEPTION 'cloud_usage_reset_rollup_unavailable'; END IF;
        SELECT min(day)::timestamp AT TIME ZONE 'UTC',
          least((max(day) + 1)::timestamp AT TIME ZONE 'UTC', v_through)
          INTO v_from, v_to FROM unnest(p_days) day
          WHERE day::timestamp AT TIME ZONE 'UTC' < v_through;
        IF v_from IS NOT NULL THEN
          DELETE FROM public.tokentracker_leaderboard_rollup_daily_v2
            WHERE user_id = p_user_id AND day = ANY(p_days) AND day::timestamp AT TIME ZONE 'UTC' < v_through;
          INSERT INTO public.tokentracker_leaderboard_rollup_daily_v2(
            user_id, source, model, pricing_tier, day,
            total_tokens, input_tokens, output_tokens, cached_input_tokens,
            cache_creation_input_tokens, reasoning_output_tokens
          )
          SELECT d.user_id, d.source, d.model, public.leaderboard_pricing_tier(d.model, d.hour_start),
            (d.hour_start AT TIME ZONE 'UTC')::date,
            sum(d.total_tokens), sum(d.input_tokens), sum(d.output_tokens), sum(d.cached_input_tokens),
            sum(d.cache_creation_input_tokens), sum(d.reasoning_output_tokens)
          FROM public.leaderboard_hourly_dedup_v2(v_from, v_to) d
          WHERE d.user_id = p_user_id AND (d.hour_start AT TIME ZONE 'UTC')::date = ANY(p_days)
          GROUP BY d.user_id, d.source, d.model, public.leaderboard_pricing_tier(d.model, d.hour_start),
            (d.hour_start AT TIME ZONE 'UTC')::date
          ON CONFLICT (user_id, source, model, pricing_tier, day) DO UPDATE SET
            total_tokens = excluded.total_tokens, input_tokens = excluded.input_tokens,
            output_tokens = excluded.output_tokens, cached_input_tokens = excluded.cached_input_tokens,
            cache_creation_input_tokens = excluded.cache_creation_input_tokens,
            reasoning_output_tokens = excluded.reasoning_output_tokens;

          IF to_regclass('public.tokentracker_leaderboard_pricing_meta_v1') IS NOT NULL THEN
            UPDATE public.tokentracker_leaderboard_pricing_meta_v1
              SET delete_observed = false, needs_rollup_sync = false
              WHERE day = ANY(p_days)
                AND coverage_status <> 'incomplete';
            FOREACH v_day IN ARRAY p_days LOOP
              IF v_day::timestamp AT TIME ZONE 'UTC' < v_through THEN
                PERFORM public.leaderboard_pricing_daily_rebuild_v1(v_day, v_day + 1);
              END IF;
            END LOOP;
          END IF;
        END IF;
        DELETE FROM public.tokentracker_leaderboard_snapshots WHERE user_id = p_user_id;
        DELETE FROM public.agentmeter_leaderboard_snapshots WHERE user_id = p_user_id;
        DELETE FROM public.tokentracker_account_usage_cache
          WHERE split_part(cache_key, chr(31), 2) = p_user_id::text;
      END
      $inner$;
    $sql$;
  END IF;
END $erase_wire$;

NOTIFY pgrst, 'reload schema';
