-- TRAE CN bill credits reach the cloud (2026-12-13; owner-approved option A).
--
-- Root cause (measured on the owner's account, 2026-12-13): starting with the
-- 2026-12-12 client update, the TRAE CN official usage API stopped reporting
-- session token counts — the fields are still present but explicitly zero —
-- and switched the bill to a credits/money口径 (credits_float / cost_money_float,
-- e.g. GLM-5.3-Flash 82.5276 credits = ¥2.06319). The local parser (rollout.js,
-- same batch) now captures both figures onto the session totals, and the
-- dashboard renders a credits/¥ card for token-less sources. The account view
-- needs the same figures to cross the ingest into tokentracker_hourly and ride
-- the account aggregation, or the zero-token days would render no TRAE CN card
-- there at all (the request-only footnote is removed in the same dashboard
-- batch — owner instruction 2026-12-13).
--
-- This migration:
--   a. stores the bill money on the hourly ledger
--      (tokentracker_hourly.credits / .cost_cny, carried by the ingest),
--   b. carries both through account_usage_grouped (every arm; NULL-stripped so
--      non-credit rows keep their exact previous jsonb shape),
--   c. widens the account_model_breakdown compact/wire dims with two trailing
--      slots (10 = credits, 11 = cost_cny); the wire packer trims trailing
--      zeros, and the TypeScript decoders default missing trailing slots to 0,
--      so old edges/new SQL and new edges/old SQL both degrade to "no credits",
--   d. re-creates the ingest 5-arg body (step-23 span-guard body verbatim)
--      with the two new recordset fields and a credits-aware batch tie-break:
--      zero-token re-emissions previously lost the tie against the credit-less
--      first row (DISTINCT ON kept the first equal-total_tokens row), so the
--      12-13 GLM credits would never have landed,
--   e. truncates the account aggregate cache (the grouped output shape
--      changed — same reason as step 20b).
--
-- The money figures are DISPLAY metrics only: they never enter
-- total_cost_usd, and no pricing rule reads them (owner ruling 2026-11-15:
-- the ceiling/evidence fold stays the accounting truth; credits undercount
-- API value). SQL never prices: the price table lives in the function bundle.

ALTER TABLE public.tokentracker_hourly
  ADD COLUMN IF NOT EXISTS credits numeric;
ALTER TABLE public.tokentracker_hourly
  ADD COLUMN IF NOT EXISTS cost_cny numeric;

-- ─────────────────────────────────────────────────────────────────────────────
-- cloud_ingest_usage: accept the bill money + credits-aware batch tie-break.
-- Body = the step-23 (20261120210000) 5-arg function verbatim plus the two
-- recordset fields, the tie-break, and the column plumbing. As there: the
-- hosted platform patches the ingest separately (its 20261005120000
-- maintenance lock is NOT in the self-host manifest and must not appear here).
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.cloud_ingest_usage(p_token_hash text,p_environment text,p_rows jsonb,p_states jsonb,p_upload_id text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
DECLARE v_token public.tokentracker_device_tokens%ROWTYPE; v_device public.tokentracker_devices%ROWTYPE;
  v_slot uuid; v_machine public.tokentracker_cloud_machines%ROWTYPE; v_state jsonb; v_limit integer; v_count integer;
  v_now timestamptz:=clock_timestamp(); v_interval integer; v_max_batches integer; v_next timestamptz; v_continuation boolean; v_inserted integer;
BEGIN
  IF p_rows IS NULL OR p_states IS NULL OR jsonb_typeof(p_rows)<>'array' OR jsonb_typeof(p_states)<>'array'
    OR jsonb_array_length(p_rows)>500 OR jsonb_array_length(p_states)>500
    OR jsonb_array_length(p_rows)+jsonb_array_length(p_states)=0
    OR octet_length(p_rows::text)+octet_length(p_states::text)>1048576 THEN
    RETURN jsonb_build_object('ok',false,'code','cloud_upload_size_exceeded','status',413);
  END IF;
  SELECT * INTO v_token FROM public.tokentracker_device_tokens WHERE token_hash=p_token_hash AND revoked_at IS NULL;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'code','cloud_device_token_rejected','status',401); END IF;
  IF v_token.cloud_environment IS DISTINCT FROM p_environment THEN
    RETURN jsonb_build_object('ok',false,'code','cloud_environment_mismatch','status',401);
  END IF;
  PERFORM public.cloud_reconcile_machines(v_token.user_id,p_environment);
  v_now:=clock_timestamp();
  -- Removal and issuance use the same lock. Re-read after waiting for it.
  SELECT * INTO v_token FROM public.tokentracker_device_tokens WHERE token_hash=p_token_hash AND revoked_at IS NULL;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'code','cloud_device_token_rejected','status',401); END IF;
  IF v_token.cloud_environment IS DISTINCT FROM p_environment THEN
    RETURN jsonb_build_object('ok',false,'code','cloud_environment_mismatch','status',401);
  END IF;
  SELECT * INTO STRICT v_device FROM public.tokentracker_devices WHERE id=v_token.device_id AND user_id=v_token.user_id;
  IF v_device.revoked_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok',false,'code','cloud_device_revoked','status',403);
  END IF;
  v_slot:=public.cloud_bind_device_slot(v_token.user_id,p_environment,v_token.device_id);
  SELECT * INTO STRICT v_machine FROM public.tokentracker_cloud_machines WHERE id=v_slot;
  v_state:=public.cloud_membership(v_token.user_id,p_environment);
  IF v_machine.status<>'active' THEN
    RETURN jsonb_build_object('ok',false,'code','cloud_machine_paused','status',403,
      'membership',v_state);
  END IF;
  v_limit:=(v_state->>'machine_limit')::integer;
  SELECT count(*) INTO v_count FROM public.tokentracker_cloud_machines
    WHERE user_id=v_token.user_id AND environment=p_environment AND status='active';
  -- The promised transition deadline survives an early purchase. Afterwards
  -- users choose their five; new slots still pass the admission limit above.
  IF v_limit IS NOT NULL AND v_count>v_limit AND NOT coalesce((v_state->>'transition_ends_at')::timestamptz>clock_timestamp(),false) THEN
    RETURN jsonb_build_object('ok',false,'code','cloud_machine_limit','status',409,
      'membership',v_state,'machine_count',v_count);
  END IF;
  v_interval:=(v_state->>'sync_interval_seconds')::integer;
  v_next:=CASE WHEN (v_state->>'can_upload_cloud')::boolean
    THEN v_machine.last_upload_at+make_interval(secs=>v_interval)
    ELSE date_trunc('day',v_machine.last_upload_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'+interval '1 day' END;
  v_max_batches:=CASE WHEN (v_state->>'can_upload_cloud')::boolean THEN 100 ELSE 10 END;
  v_continuation:=v_machine.upload_window_until>v_now AND v_machine.upload_batch_count<v_max_batches
    AND v_machine.upload_token_id=v_token.id
    AND v_machine.upload_id IS NOT DISTINCT FROM p_upload_id;
  IF v_state->>'phase'='active' AND v_next>v_now AND NOT coalesce(v_continuation,false) THEN
    RETURN jsonb_build_object('ok',false,'code','cloud_sync_throttled','status',429,
      'next_allowed_at',v_next,'retry_after_seconds',greatest(1,ceil(extract(epoch FROM v_next-v_now))::integer),
      'membership',v_state);
  END IF;
  -- Each batch retains MAX within the batch, then replaces the complete row
  -- across requests. Never use GREATEST against the stored hourly snapshot.
  -- TRAE cross-batch guard (owner ruling 2026-11-20, option C): a `trae` row
  -- whose hour span [H, H+1h) holds a same-model (case-insensitive) `trae-cn`
  -- row is a re-upload of usage the CN ledger already counts — skipped
  -- against BOTH the stored table (watermark replays, cross-batch uploads)
  -- and this statement's own batch (the TypeScript same-batch guard only
  -- matches the exact hour/model key, so half-hour-shifted or case-differing
  -- same-batch pairs would otherwise slip through). Non-trae rows and
  -- trae-cn rows pass untouched.
  -- Bill-money tie-break (2026-12-13): the zero-token era re-emits buckets
  -- whose total_tokens stays 0 while credits land; the old tie (first row
  -- wins an equal total_tokens) kept the credit-less row forever.
  WITH batch AS (
    SELECT DISTINCT ON (hour_start,source,model) * FROM jsonb_to_recordset(p_rows) AS r(
      hour_start timestamptz,source text,model text,input_tokens bigint,cached_input_tokens bigint,
      cache_creation_input_tokens bigint,output_tokens bigint,reasoning_output_tokens bigint,total_tokens bigint,
      billable_total_tokens bigint,total_cost_usd numeric,conversations integer,cache_observed_input_tokens bigint,
      credits numeric,cost_cny numeric)
    ORDER BY hour_start,source,model,total_tokens DESC,credits DESC NULLS LAST,cost_cny DESC NULLS LAST
  )
  INSERT INTO public.tokentracker_hourly AS h(user_id,device_id,hour_start,source,model,input_tokens,
    cached_input_tokens,cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
    billable_total_tokens,total_cost_usd,conversations,cache_observed_input_tokens,credits,cost_cny,updated_at)
  SELECT v_token.user_id,v_token.device_id,x.hour_start,x.source,x.model,x.input_tokens,
    x.cached_input_tokens,x.cache_creation_input_tokens,x.output_tokens,x.reasoning_output_tokens,x.total_tokens,
    x.billable_total_tokens,x.total_cost_usd,x.conversations,x.cache_observed_input_tokens,x.credits,x.cost_cny,v_now
  FROM batch x
  WHERE x.source <> 'trae'
    OR (
      NOT EXISTS (
        SELECT 1 FROM public.tokentracker_hourly tc
        WHERE tc.user_id = v_token.user_id
          AND tc.source = 'trae-cn'
          AND lower(tc.model) = lower(x.model)
          AND tc.hour_start >= x.hour_start
          AND tc.hour_start < x.hour_start + interval '1 hour'
      )
      AND NOT EXISTS (
        SELECT 1 FROM batch tc
        WHERE tc.source = 'trae-cn'
          AND lower(tc.model) = lower(x.model)
          AND tc.hour_start >= x.hour_start
          AND tc.hour_start < x.hour_start + interval '1 hour'
      )
    )
  ON CONFLICT(user_id,device_id,hour_start,source,model) DO UPDATE SET
    input_tokens=excluded.input_tokens,cached_input_tokens=excluded.cached_input_tokens,
    cache_creation_input_tokens=excluded.cache_creation_input_tokens,output_tokens=excluded.output_tokens,
    reasoning_output_tokens=excluded.reasoning_output_tokens,total_tokens=excluded.total_tokens,
    billable_total_tokens=excluded.billable_total_tokens,total_cost_usd=excluded.total_cost_usd,
    conversations=excluded.conversations,cache_observed_input_tokens=excluded.cache_observed_input_tokens,
    credits=excluded.credits,cost_cny=excluded.cost_cny,
    updated_at=excluded.updated_at;
  GET DIAGNOSTICS v_inserted=ROW_COUNT;
  IF jsonb_array_length(p_states)>0 THEN
    PERFORM public.tokentracker_upsert_account_session_states(v_token.user_id,p_states);
  END IF;
  IF NOT coalesce(v_continuation,false) THEN
    UPDATE public.tokentracker_cloud_machines SET last_upload_at=v_now,
      upload_window_until=v_now+interval '2 minutes',upload_token_id=v_token.id,upload_id=p_upload_id,
      upload_batch_count=0 WHERE id=v_slot;
    v_next:=CASE WHEN (v_state->>'can_upload_cloud')::boolean THEN v_now+make_interval(secs=>v_interval)
      ELSE date_trunc('day',v_now AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'+interval '1 day' END;
  END IF;
  UPDATE public.tokentracker_cloud_machines SET last_seen_at=v_now,
    upload_batch_count=upload_batch_count+1 WHERE id=v_slot;
  RETURN jsonb_build_object('ok',true,'inserted',v_inserted,'skipped',0,'membership',v_state,
    'upload_scope',CASE WHEN (v_state->>'can_upload_cloud')::boolean THEN 'cloud' ELSE 'community' END,
    'next_allowed_at',CASE WHEN v_state->>'phase'='active' THEN v_next ELSE NULL END,
    'sync_interval_seconds',CASE WHEN v_state->>'phase'='active' THEN v_interval ELSE NULL END);
END;
$fn$;

REVOKE ALL ON FUNCTION public.cloud_ingest_usage(text,text,jsonb,jsonb,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cloud_ingest_usage(text,text,jsonb,jsonb,text) TO project_admin;

-- ─────────────────────────────────────────────────────────────────────────────
-- account_usage_grouped: carry credits/cost_cny through every arm. Body = the
-- step-32 (20261130140000, agent2api cross-device dedup — the latest body)
-- definition verbatim plus the two columns; zero sums are NULL-stripped so
-- non-credit rows keep their exact previous jsonb shape and the shared cache
-- payload does not grow. The cursor span guard and the Agent2API Antigravity
-- guard both survive untouched.
-- ─────────────────────────────────────────────────────────────────────────────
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
  ), cursor_owner AS (
    -- Account-level cursor data exists once per account, but every device
    -- that syncs it stores an identical copy. Attach the deduped set to the
    -- oldest active device that actually has cursor rows (owner ruling
    -- 2026-11-15: cursor is used on the PC), so per-device views stay
    -- disjoint and account-wide totals equal their sum. Only the non-empty
    -- p_device_ids branch consults this; the explicit account-arm call
    -- (cardinality = 0, the leaderboard profile's all-devices-revoked
    -- fallback) keeps the pre-2026-11-15 semantics in the arm itself. NULL
    -- (no active device with cursor rows) keeps the arm empty — nothing
    -- fabricates a device attribution.
    SELECT hc.device_id AS id
    FROM public.tokentracker_hourly hc
    JOIN public.tokentracker_devices d ON d.id = hc.device_id
    WHERE hc.user_id = p_user_id
      AND hc.source = 'cursor'
      AND d.revoked_at IS NULL
    ORDER BY d.created_at ASC, d.id ASC
    LIMIT 1
  ), gateway_owner AS (
    -- Agent2API is a local gateway ledger. When two devices upload the same
    -- snapshot, attribute the deduped account-level copy to the oldest active
    -- device that actually has gateway rows so device cards stay disjoint.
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
          -- TRAE span guard (2026-11-20): the old Trae (Work CN) local DB and
          -- the Trae CN official API/DB cover the same sessions, so a `trae`
          -- row overlapped by a same-model `trae-cn` row within its hour span
          -- is a duplicate of usage the CN rows already count. Case-
          -- insensitive because the two readers disagree on casing; span
          -- because the two readers disagree on the hour mark (half-hour
          -- offsets measured on J2900). The CN API is the canonical ledger.
          AND (
            h.source <> 'trae'
            OR NOT EXISTS (
              SELECT 1 FROM public.tokentracker_hourly tc
              WHERE tc.user_id = h.user_id
                AND tc.source = 'trae-cn'
                AND lower(tc.model) = lower(h.model)
                AND tc.hour_start >= h.hour_start
                AND tc.hour_start < h.hour_start + interval '1 hour'
            )
          )
          -- Agent2API rows whose client was Antigravity duplicate the native
          -- Antigravity ledger. Match account-wide with a lowercase
          -- alphanumeric model key and the same one-hour span as TRAE.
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
        -- Bill money outranks age on an equal-token tie: a credit-less replay
        -- of an older queue must not erase bill money a newer parse captured
        -- (the credits are running totals, same semantics as total_tokens).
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
          -- Explicit account-arm call (p_device_ids empty): keep the
          -- pre-2026-11-15 semantics — dedupe across every device's copy,
          -- largest total wins. This is the leaderboard profile's
          -- all-devices-revoked fallback, which exists to surface
          -- account-level history when no active device can own it.
          cardinality(p_device_ids) = 0
          OR (
            (SELECT id FROM cursor_owner) IS NOT NULL
            AND (SELECT id FROM cursor_owner) = ANY(p_device_ids)
            AND h.device_id = (SELECT id FROM cursor_owner)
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

  ), located AS (
    SELECT
      CASE p_trunc
        WHEN 'hour' THEN to_char(date_trunc('hour', local_ts), 'YYYY-MM-DD"T"HH24:00:00')
        WHEN 'day' THEN to_char(date_trunc('day', local_ts), 'YYYY-MM-DD')
        WHEN 'month' THEN to_char(date_trunc('month', local_ts), 'YYYY-MM')
        ELSE ''
      END AS bucket,
      source, model,
      CASE
        WHEN lower(model) LIKE '%deepseek-v4-flash%'
          OR lower(model) LIKE '%deepseek-v4.1-flash%'
          OR lower(model) LIKE '%deepseek-flash%'
          OR lower(model) LIKE '%deepseek-v4-pro%'
        THEN CASE
          WHEN hour_start >= timestamptz '2026-08-22T16:00:00Z'
            AND extract(dow FROM ((hour_start AT TIME ZONE 'UTC') + interval '8 hours')) IN (0, 6)
          THEN 'off_peak'
          WHEN (
            extract(hour FROM hour_start AT TIME ZONE 'UTC') >= 1
            AND extract(hour FROM hour_start AT TIME ZONE 'UTC') < 4
          ) OR (
            extract(hour FROM hour_start AT TIME ZONE 'UTC') >= 6
            AND extract(hour FROM hour_start AT TIME ZONE 'UTC') < 10
          ) THEN 'peak' ELSE 'off_peak'
        END
        ELSE 'peak'
      END AS pricing_tier,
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
      -- Zero sums NULL out and are stripped below: rows without bill money
      -- keep their exact previous jsonb shape.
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

REVOKE ALL ON FUNCTION public.account_usage_grouped(uuid, uuid[], timestamptz, timestamptz, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_usage_grouped(uuid, uuid[], timestamptz, timestamptz, text, text, integer) TO project_admin;

-- ─────────────────────────────────────────────────────────────────────────────
-- account_model_breakdown_compact: dims gain two trailing slots
-- (10 = credits, 11 = cost_cny). Body = the step-20b definition verbatim
-- plus the two columns.
-- ─────────────────────────────────────────────────────────────────────────────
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
      COALESCE((e->>'credits')::numeric, 0) AS credits,
      COALESCE((e->>'cost_cny')::numeric, 0) AS cost_cny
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
      SUM(cost_cny) AS cny
    FROM g
    WHERE bucket >= p_range_from AND bucket <= p_range_to
    GROUP BY source, model, pricing_tier
  )
  SELECT COALESCE(
    (SELECT jsonb_agg(jsonb_build_array(source, model, pricing_tier, tt, i, o, cr, cw, rs, ob, crd, cny)
                      ORDER BY source, model, pricing_tier) FROM dims),
    '[]'::jsonb)
$fn$;
REVOKE ALL ON FUNCTION public.account_model_breakdown_compact(uuid, uuid, timestamptz, timestamptz, text, integer, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_model_breakdown_compact(uuid, uuid, timestamptz, timestamptz, text, integer, text, text) TO project_admin;

-- ─────────────────────────────────────────────────────────────────────────────
-- account_model_breakdown_wire: pack the two new trailing slots. The packer
-- trims trailing zeros, and the TypeScript decoders default missing trailing
-- slots to 0, so old edges/new SQL and new edges/old SQL both degrade to
-- "no credits". Body = the step-20b definition verbatim plus row->10/row->11.
-- ─────────────────────────────────────────────────────────────────────────────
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
    SELECT ord, jsonb_build_array(s.idx, m.idx, t.idx, row->3, row->4, row->5, row->6, row->7, row->8, row->9, row->10, row->11) AS row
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
REVOKE EXECUTE ON FUNCTION public.account_model_breakdown_wire(uuid, uuid, timestamptz, timestamptz, text, integer, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_model_breakdown_wire(uuid, uuid, timestamptz, timestamptz, text, integer, text, text) TO project_admin;

-- The grouped output shape changed: cached payloads (5min TTL) predating this
-- migration lack the bill-money keys, and a credits read against them would
-- silently return 0. Same reason as step 20b.
TRUNCATE public.tokentracker_account_usage_cache;
