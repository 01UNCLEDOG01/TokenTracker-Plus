-- TT-OAI-V5 P0 (2026-12-21): OpenAI official-supplement space dedupe.
--
-- Incident: in the Windows account-summary heatmap 2026-12-18 showed 59.7亿
-- tokens with two identical OpenAI 26.8亿 entries. Root cause (local) was the
-- supplement being counted twice (queue upload row + ledger overlay) and is
-- fixed in src/lib/local-api.js. This migration closes the CLOUD half:
--
--   * The official supplement is ACCOUNT/SPACE-level official usage (one
--     ChatGPT workspace daily bucket), NOT usage collected on a device. A
--     workspace that is bound on two devices (Windows + Mac of one account)
--     used to have EACH device upload its own residual
--     (official_day − that device's local overlap), so the account aggregate
--     summed both residuals and counted the official number twice while
--     neither residual deducted the other device's overlap.
--   * New columns on tokentracker_hourly carry, for source='openai' rows only,
--     the non-personal space fingerprint (observed_scope_hash, 16 hex chars)
--     and the two ledger operands: official_day_tokens (the workspace's
--     official bucket for the UTC day) and official_overlap_tokens (this
--     device's local Codex overlap deducted on that day).
--   * cloud_ingest_usage now recomputes, per (space, hour, model):
--         supplement = GREATEST(0, official_day_tokens − Σ_devices official_overlap_tokens)
--     and keeps the amount on exactly ONE row (the uploading device); every
--     other device copy of the same space-day is zeroed while its metadata is
--     kept, so a later upload still sums all overlaps. Distinct spaces
--     (personal Plus vs Business Team) have distinct fingerprints and are
--     never merged or deduped. Legacy rows without a fingerprint (uploaded
--     before this rule) are left untouched.
--   * Nothing here keys on date/model/token equality: two rows are the same
--     only when they carry the same workspace fingerprint, hour and model.
--
-- The function body below is the step-35 (20261213190000_leaderboard-trae-
-- coverage-and-cursor.sql) cloud_ingest_usage definition verbatim plus the
-- three new columns and the space recompute block.

ALTER TABLE public.tokentracker_hourly
  ADD COLUMN IF NOT EXISTS official_space_hash text,
  ADD COLUMN IF NOT EXISTS official_day_tokens bigint,
  ADD COLUMN IF NOT EXISTS official_overlap_tokens bigint;

CREATE INDEX IF NOT EXISTS tokentracker_hourly_openai_space_idx
  ON public.tokentracker_hourly (user_id, hour_start, model)
  WHERE source = 'openai';

CREATE OR REPLACE FUNCTION public.cloud_ingest_usage(p_token_hash text, p_environment text, p_rows jsonb, p_states jsonb, p_upload_id text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $func$
DECLARE v_token public.tokentracker_device_tokens%ROWTYPE; v_device public.tokentracker_devices%ROWTYPE;
  v_slot uuid; v_machine public.tokentracker_cloud_machines%ROWTYPE; v_state jsonb; v_limit integer; v_count integer;
  v_now timestamptz:=clock_timestamp(); v_interval integer; v_max_batches integer; v_next timestamptz; v_continuation boolean; v_inserted integer;
  r record; v_space_supp bigint; v_space_tokens bigint; v_space_cost numeric;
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
      credits numeric,cost_cny numeric,
      official_space_hash text,official_day_tokens bigint,official_overlap_tokens bigint)
    ORDER BY hour_start,source,model,total_tokens DESC,credits DESC NULLS LAST,cost_cny DESC NULLS LAST
  )
  INSERT INTO public.tokentracker_hourly AS h(user_id,device_id,hour_start,source,model,input_tokens,
    cached_input_tokens,cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
    billable_total_tokens,total_cost_usd,conversations,cache_observed_input_tokens,credits,cost_cny,updated_at,
    official_space_hash,official_day_tokens,official_overlap_tokens)
  SELECT v_token.user_id,v_token.device_id,x.hour_start,x.source,x.model,x.input_tokens,
    x.cached_input_tokens,x.cache_creation_input_tokens,x.output_tokens,x.reasoning_output_tokens,x.total_tokens,
    x.billable_total_tokens,x.total_cost_usd,x.conversations,x.cache_observed_input_tokens,x.credits,x.cost_cny,v_now,
    CASE WHEN x.source='openai' THEN NULLIF(lower(btrim(coalesce(x.official_space_hash,''))),'') END,
    CASE WHEN x.source='openai' THEN x.official_day_tokens END,
    CASE WHEN x.source='openai' THEN x.official_overlap_tokens END
  FROM batch x
  WHERE x.source <> 'trae'
    OR x.total_tokens <= 0
    OR (
      NOT EXISTS (
        SELECT 1 FROM public.tokentracker_hourly tc
        WHERE tc.user_id = v_token.user_id
          AND tc.source = 'trae-cn'
          AND tc.total_tokens > 0
          AND lower(tc.model) = lower(x.model)
          AND tc.hour_start >= x.hour_start
          AND tc.hour_start < x.hour_start + interval '1 hour'
      )
      AND NOT EXISTS (
        SELECT 1 FROM batch tc
        WHERE tc.source = 'trae-cn'
          AND tc.total_tokens > 0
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
    official_space_hash=excluded.official_space_hash,
    official_day_tokens=excluded.official_day_tokens,
    official_overlap_tokens=excluded.official_overlap_tokens,
    updated_at=excluded.updated_at;
  GET DIAGNOSTICS v_inserted=ROW_COUNT;

  -- P0 OpenAI official-supplement space dedupe (2026-12-21). See header.
  FOR r IN
    SELECT DISTINCT ON (hour_start,source,model)
      hour_start,source,model,official_space_hash,official_day_tokens
    FROM jsonb_to_recordset(p_rows) AS rr(
      hour_start timestamptz,source text,model text,
      official_space_hash text,official_day_tokens bigint)
    WHERE lower(btrim(coalesce(source,'')))='openai'
      AND NULLIF(lower(btrim(coalesce(official_space_hash,''))),'') IS NOT NULL
    ORDER BY hour_start,source,model
  LOOP
    SELECT
      GREATEST(0, COALESCE(r.official_day_tokens,0)
        - COALESCE(SUM(COALESCE(t.official_overlap_tokens,0)),0))::bigint,
      COALESCE(SUM(t.total_tokens),0)::bigint,
      COALESCE(SUM(COALESCE(t.total_cost_usd,0)),0)::numeric
      INTO v_space_supp, v_space_tokens, v_space_cost
      FROM public.tokentracker_hourly t
     WHERE t.user_id=v_token.user_id AND t.source='openai'
       AND t.hour_start=r.hour_start AND t.model=r.model
       AND t.official_space_hash=r.official_space_hash;

    v_space_cost := CASE WHEN v_space_tokens > 0
      THEN round(v_space_cost * LEAST(1::numeric, v_space_supp::numeric / v_space_tokens::numeric), 6)
      ELSE 0 END;

    UPDATE public.tokentracker_hourly t
       SET total_tokens=0, input_tokens=0, billable_total_tokens=0,
           cached_input_tokens=0, cache_creation_input_tokens=0,
           output_tokens=0, reasoning_output_tokens=0,
           conversations=0, total_cost_usd=0, updated_at=v_now
     WHERE t.user_id=v_token.user_id AND t.source='openai'
       AND t.hour_start=r.hour_start AND t.model=r.model
       AND t.official_space_hash=r.official_space_hash
       AND t.device_id<>v_token.device_id;

    UPDATE public.tokentracker_hourly t
       SET total_tokens=v_space_supp, input_tokens=v_space_supp, billable_total_tokens=v_space_supp,
           cached_input_tokens=0, cache_creation_input_tokens=0, output_tokens=0, reasoning_output_tokens=0,
           conversations=0, total_cost_usd=v_space_cost, updated_at=v_now
     WHERE t.user_id=v_token.user_id AND t.device_id=v_token.device_id AND t.source='openai'
       AND t.hour_start=r.hour_start AND t.model=r.model;
  END LOOP;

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
$func$;

REVOKE ALL ON FUNCTION public.cloud_ingest_usage(text,text,jsonb,jsonb,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cloud_ingest_usage(text,text,jsonb,jsonb,text) TO project_admin, service_role;