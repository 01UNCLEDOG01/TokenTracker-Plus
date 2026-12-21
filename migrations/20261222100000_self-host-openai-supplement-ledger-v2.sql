-- TT-OAI-V5 R3 W03-A/B/C (2026-12-21): OpenAI official-supplement
-- space/day ledger semantics — step 56, supersedes the step-55 draft (never
-- applied to production). Review findings fixed here:
--   1. W03-A: a tombstone carries NO old official bucket/overlap. It revokes
--      THIS DEVICE's record only; the official bucket belongs to the SPACE-DAY
--      and is authenticated by the newest ACTIVE snapshot. A withdrawn positive
--      day stays 0; another device's valid day is never zeroed; a withdrawn day
--      is never resurrected.
--   2. W03-B: recompute is per (space_hash, UTC official day), never per
--      (hour, model). NULL bucket (unknown), explicit 0 (withdrawn/zero) and
--      tombstone (device record revoked) are three distinct states.
--   3. W03-B: the hourly primary key includes official_space_hash so one device
--      can carry two workspaces on the same day without a collision.
--   4. W03-B: keeper UPDATE carries full space identity; keeper choice is
--      deterministic (largest overlap, then device id); source normalized on
--      storage and query.
--   5. W03-C: cost = round(space_supplement * authoritative_rate_per_million /
--      1e6, 6). No old-money scaling/cap heuristic.
--   6. Distinct TokenTracker accounts are never deduped; rows without a
--      fingerprint (official_space_hash='') are untouched.

ALTER TABLE public.tokentracker_hourly
  ADD COLUMN IF NOT EXISTS official_space_hash text,
  ADD COLUMN IF NOT EXISTS official_day_tokens bigint,
  ADD COLUMN IF NOT EXISTS official_overlap_tokens bigint,
  ADD COLUMN IF NOT EXISTS official_record_state text NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS official_rate_usd_per_million numeric,
  ADD COLUMN IF NOT EXISTS official_observed_at timestamptz;

UPDATE public.tokentracker_hourly SET official_space_hash = '' WHERE official_space_hash IS NULL;
UPDATE public.tokentracker_hourly SET official_record_state = 'active' WHERE official_record_state IS NULL;

ALTER TABLE public.tokentracker_hourly
  ALTER COLUMN official_space_hash SET DEFAULT '',
  ALTER COLUMN official_space_hash SET NOT NULL;

ALTER TABLE public.tokentracker_hourly DROP CONSTRAINT IF EXISTS tokentracker_hourly_pkey;
ALTER TABLE public.tokentracker_hourly
  ADD CONSTRAINT tokentracker_hourly_pkey PRIMARY KEY (user_id, device_id, hour_start, source, model, official_space_hash);

DROP INDEX IF EXISTS public.tokentracker_hourly_openai_space_idx;
CREATE INDEX IF NOT EXISTS tokentracker_hourly_openai_space_idx
  ON public.tokentracker_hourly (user_id, official_space_hash, hour_start, model)
  WHERE official_space_hash <> '';

CREATE OR REPLACE FUNCTION public.cloud_ingest_usage(p_token_hash text, p_environment text, p_rows jsonb, p_states jsonb, p_upload_id text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $func$
DECLARE v_token public.tokentracker_device_tokens%ROWTYPE; v_device public.tokentracker_devices%ROWTYPE;
  v_slot uuid; v_machine public.tokentracker_cloud_machines%ROWTYPE; v_state jsonb; v_limit integer; v_count integer;
  v_now timestamptz:=clock_timestamp(); v_interval integer; v_max_batches integer; v_next timestamptz; v_continuation boolean; v_inserted integer;
  r record; v_official bigint; v_rate numeric; v_space_supp bigint; v_space_cost numeric;
  v_keeper uuid; v_keeper_hour timestamptz; v_keeper_model text;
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
  -- W03-B: source normalized on storage/query; batch key includes normalized
  -- official space hash. Same-batch duplicate tie-break: active beats
  -- tombstone, then larger cumulative row, then credits/cost.
  WITH normalized AS (
    SELECT q.hour_start,
      CASE WHEN lower(btrim(coalesce(q.source,'')))='openai' THEN 'openai'
           ELSE btrim(coalesce(q.source,'unknown')) END AS source,
      coalesce(q.model,'unknown') AS model,
      CASE WHEN lower(btrim(coalesce(q.source,'')))='openai'
           THEN coalesce(nullif(lower(btrim(coalesce(q.official_space_hash,''))),''),'')
           ELSE '' END AS space_key,
      q.input_tokens, q.cached_input_tokens, q.cache_creation_input_tokens,
      q.output_tokens, q.reasoning_output_tokens, q.total_tokens, q.billable_total_tokens,
      q.total_cost_usd, q.conversations, q.cache_observed_input_tokens, q.credits, q.cost_cny,
      q.official_day_tokens, q.official_overlap_tokens,
      CASE WHEN lower(btrim(coalesce(q.source,'')))='openai' AND coalesce(q.official_record_state,'active')='tombstone'
           THEN 'tombstone' ELSE 'active' END AS official_record_state,
      q.official_rate_usd_per_million, q.official_observed_at
    FROM jsonb_to_recordset(p_rows) AS q(
      hour_start timestamptz,source text,model text,input_tokens bigint,cached_input_tokens bigint,
      cache_creation_input_tokens bigint,output_tokens bigint,reasoning_output_tokens bigint,total_tokens bigint,
      billable_total_tokens bigint,total_cost_usd numeric,conversations integer,cache_observed_input_tokens bigint,
      credits numeric,cost_cny numeric,
      official_space_hash text,official_day_tokens bigint,official_overlap_tokens bigint,
      official_record_state text,official_rate_usd_per_million numeric,official_observed_at timestamptz)
  ), batch AS (
    SELECT DISTINCT ON (hour_start,source,model,space_key) * FROM normalized
    ORDER BY hour_start,source,model,space_key,
      (CASE WHEN official_record_state='active' THEN 1 ELSE 0 END) DESC,
      total_tokens DESC,credits DESC NULLS LAST,cost_cny DESC NULLS LAST
  )
  INSERT INTO public.tokentracker_hourly AS h(user_id,device_id,hour_start,source,model,input_tokens,
    cached_input_tokens,cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
    billable_total_tokens,total_cost_usd,conversations,cache_observed_input_tokens,credits,cost_cny,updated_at,
    official_space_hash,official_day_tokens,official_overlap_tokens,official_record_state,
    official_rate_usd_per_million,official_observed_at)
  SELECT v_token.user_id,v_token.device_id,x.hour_start,x.source,x.model,x.input_tokens,
    x.cached_input_tokens,x.cache_creation_input_tokens,x.output_tokens,x.reasoning_output_tokens,x.total_tokens,
    x.billable_total_tokens,x.total_cost_usd,x.conversations,x.cache_observed_input_tokens,x.credits,x.cost_cny,v_now,
    x.space_key,
    CASE WHEN x.source='openai' THEN x.official_day_tokens END,
    CASE WHEN x.source='openai' THEN x.official_overlap_tokens END,
    CASE WHEN x.source='openai' THEN x.official_record_state ELSE 'active' END,
    CASE WHEN x.source='openai' THEN x.official_rate_usd_per_million END,
    CASE WHEN x.source='openai' THEN x.official_observed_at END
  FROM batch x
  WHERE x.source <> 'trae'
    OR x.total_tokens <= 0
    OR (
      NOT EXISTS (
        SELECT 1 FROM public.tokentracker_hourly tc
        WHERE tc.user_id = v_token.user_id
          AND lower(btrim(tc.source)) = 'trae-cn'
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
  ON CONFLICT(user_id,device_id,hour_start,source,model,official_space_hash) DO UPDATE SET
    input_tokens=excluded.input_tokens,cached_input_tokens=excluded.cached_input_tokens,
    cache_creation_input_tokens=excluded.cache_creation_input_tokens,output_tokens=excluded.output_tokens,
    reasoning_output_tokens=excluded.reasoning_output_tokens,total_tokens=excluded.total_tokens,
    billable_total_tokens=excluded.billable_total_tokens,total_cost_usd=excluded.total_cost_usd,
    conversations=excluded.conversations,cache_observed_input_tokens=excluded.cache_observed_input_tokens,
    credits=excluded.credits,cost_cny=excluded.cost_cny,
    official_day_tokens=excluded.official_day_tokens,
    official_overlap_tokens=excluded.official_overlap_tokens,
    official_record_state=excluded.official_record_state,
    official_rate_usd_per_million=excluded.official_rate_usd_per_million,
    official_observed_at=excluded.official_observed_at,
    updated_at=excluded.updated_at;
  GET DIAGNOSTICS v_inserted=ROW_COUNT;

  -- Recompute every touched (official space, UTC day) ONCE.
  FOR r IN
    SELECT DISTINCT s.day, s.space_hash FROM (
      SELECT (rr.hour_start AT TIME ZONE 'UTC')::date AS day,
             lower(btrim(coalesce(rr.official_space_hash,''))) AS space_hash
      FROM jsonb_to_recordset(p_rows) AS rr(hour_start timestamptz,source text,official_space_hash text)
      WHERE lower(btrim(coalesce(rr.source,'')))='openai'
        AND NULLIF(lower(btrim(coalesce(rr.official_space_hash,''))),'') IS NOT NULL
    ) s ORDER BY s.day, s.space_hash
  LOOP
    -- 1. Authoritative official bucket = newest ACTIVE snapshot of this
    --    space-day. NULL claims nothing; explicit 0 is a real zero/withdrawal;
    --    tombstones never supply a bucket.
    v_official := NULL; v_rate := NULL;
    SELECT t.official_day_tokens, t.official_rate_usd_per_million
      INTO v_official, v_rate
      FROM public.tokentracker_hourly t
     WHERE t.user_id=v_token.user_id
       AND lower(btrim(t.source))='openai'
       AND t.official_space_hash=r.space_hash
       AND (t.hour_start AT TIME ZONE 'UTC')::date=r.day
       AND t.official_record_state='active'
       AND t.official_day_tokens IS NOT NULL
     ORDER BY t.official_observed_at DESC NULLS LAST, t.updated_at DESC,
              t.device_id ASC, t.hour_start ASC, t.model ASC
     LIMIT 1;

    IF v_official IS NULL THEN
      v_space_supp := 0;
      v_space_cost := 0;
    ELSE
      SELECT GREATEST(0::bigint, v_official - COALESCE(SUM(COALESCE(t.official_overlap_tokens,0)),0))::bigint
        INTO v_space_supp
        FROM public.tokentracker_hourly t
       WHERE t.user_id=v_token.user_id
         AND lower(btrim(t.source))='openai'
         AND t.official_space_hash=r.space_hash
         AND (t.hour_start AT TIME ZONE 'UTC')::date=r.day
         AND t.official_record_state='active';
      v_space_cost := round(v_space_supp::numeric * COALESCE(v_rate,0) / 1000000, 6);
    END IF;

    -- 2. Deterministic keeper among ACTIVE records (largest summed overlap,
    --    then smallest device id) and its canonical row.
    v_keeper := NULL; v_keeper_hour := NULL; v_keeper_model := NULL;
    SELECT t.device_id INTO v_keeper
      FROM public.tokentracker_hourly t
     WHERE t.user_id=v_token.user_id
       AND lower(btrim(t.source))='openai'
       AND t.official_space_hash=r.space_hash
       AND (t.hour_start AT TIME ZONE 'UTC')::date=r.day
       AND t.official_record_state='active'
     GROUP BY t.device_id
     ORDER BY SUM(COALESCE(t.official_overlap_tokens,0)) DESC, t.device_id ASC
     LIMIT 1;
    IF v_keeper IS NOT NULL THEN
      SELECT t.hour_start, t.model INTO v_keeper_hour, v_keeper_model
        FROM public.tokentracker_hourly t
       WHERE t.user_id=v_token.user_id AND t.device_id=v_keeper
         AND lower(btrim(t.source))='openai'
         AND t.official_space_hash=r.space_hash
         AND (t.hour_start AT TIME ZONE 'UTC')::date=r.day
         AND t.official_record_state='active'
       ORDER BY t.hour_start ASC, t.model ASC
       LIMIT 1;
    END IF;

    -- 3. Zero every other row of this space-day (metadata/state kept).
    UPDATE public.tokentracker_hourly t
       SET total_tokens=0, input_tokens=0, billable_total_tokens=0,
           cached_input_tokens=0, cache_creation_input_tokens=0,
           output_tokens=0, reasoning_output_tokens=0,
           conversations=0, total_cost_usd=0, updated_at=v_now
     WHERE t.user_id=v_token.user_id
       AND lower(btrim(t.source))='openai'
       AND t.official_space_hash=r.space_hash
       AND (t.hour_start AT TIME ZONE 'UTC')::date=r.day
       AND (v_keeper IS NULL OR NOT (t.device_id=v_keeper AND t.hour_start=v_keeper_hour AND t.model=v_keeper_model));

    -- 4. Put the space-day result on the keeper row (full identity check).
    IF v_keeper IS NOT NULL THEN
      UPDATE public.tokentracker_hourly t
         SET total_tokens=v_space_supp, input_tokens=v_space_supp, billable_total_tokens=v_space_supp,
             cached_input_tokens=0, cache_creation_input_tokens=0, output_tokens=0, reasoning_output_tokens=0,
             conversations=0, total_cost_usd=v_space_cost, updated_at=v_now
       WHERE t.user_id=v_token.user_id AND t.device_id=v_keeper
         AND lower(btrim(t.source))='openai' AND t.official_space_hash=r.space_hash
         AND t.hour_start=v_keeper_hour AND t.model=v_keeper_model;
    END IF;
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