-- TT-PLUS v1.63.3 R3 (2026-12-21): OpenAI official-supplement ledger v3.
-- Step 57 supersedes step 56 (never applied to production) without editing any
-- previously registered migration step.
--
-- Fixes unified here:
--   1. Same-batch dedupe for `source='openai'` NEVER uses MAX total_tokens or
--      `active > tombstone`. It picks the newest `official_observed_at`, breaking
--      ties by original batch order (`ord DESC`) so downward revisions,
--      explicit zero withdrawals and newer tombstones survive.
--   2. Cross-batch `ON CONFLICT DO UPDATE` rejects older snapshots/active rows
--      against a newer stored `official_observed_at` (monotonic per
--      (user_id, device_id, hour_start, source, model, official_space_hash)).
--   3. Space-day recompute scopes participating devices to `p_environment` via
--      `tokentracker_device_tokens.cloud_environment` so shared
--      `tokentracker_hourly` rows cannot leak between `sandbox` and `live`.
--   4. Authoritative rate fallback: if the newest non-NULL official bucket row
--      has NULL `official_rate_usd_per_million` (e.g. operand-only device),
--      fall back to the newest active row in the same space-day/environment
--      that carries a non-NULL rate.
--   5. Upgrades `refresh_tokentracker_device_identity` (and conditionally
--      `cloud_restore_usage_archive` when present) to the 6-column primary key
--      `(user_id, device_id, hour_start, source, model, official_space_hash)`.

CREATE OR REPLACE FUNCTION public.cloud_ingest_usage(
  p_token_hash text,
  p_environment text,
  p_rows jsonb,
  p_states jsonb,
  p_upload_id text DEFAULT NULL::text
)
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
  IF to_regprocedure('public.cloud_usage_maintenance_lock(uuid)') IS NOT NULL THEN
    PERFORM public.cloud_usage_maintenance_lock(v_token.user_id);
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

  -- W03/R3 v3: preserve batch ordinality; for `source='openai'`, newest
  -- `official_observed_at` wins (ties broken by later batch position), never
  -- MAX total_tokens or active-beats-tombstone. Other sources keep cumulative
  -- MAX-token semantics with credits/cost_cny tie-breaks.
  WITH raw_rows AS (
    SELECT elem.val, elem.ord
    FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS elem(val, ord)
  ), normalized AS (
    SELECT
      raw_rows.ord,
      q.hour_start,
      CASE WHEN lower(btrim(coalesce(q.source,'')))='openai' THEN 'openai'
           ELSE btrim(coalesce(q.source,'unknown')) END AS source,
      coalesce(q.model,'unknown') AS model,
      CASE WHEN lower(btrim(coalesce(q.source,'')))='openai'
           THEN coalesce(nullif(lower(btrim(coalesce(q.official_space_hash,''))),''),'')
           ELSE '' END AS space_key,
      CASE WHEN lower(btrim(coalesce(q.source,'')))='openai' AND coalesce(q.official_record_state,'active')='tombstone'
           THEN 0::bigint ELSE q.input_tokens END AS input_tokens,
      CASE WHEN lower(btrim(coalesce(q.source,'')))='openai' AND coalesce(q.official_record_state,'active')='tombstone'
           THEN 0::bigint ELSE q.cached_input_tokens END AS cached_input_tokens,
      CASE WHEN lower(btrim(coalesce(q.source,'')))='openai' AND coalesce(q.official_record_state,'active')='tombstone'
           THEN 0::bigint ELSE q.cache_creation_input_tokens END AS cache_creation_input_tokens,
      CASE WHEN lower(btrim(coalesce(q.source,'')))='openai' AND coalesce(q.official_record_state,'active')='tombstone'
           THEN 0::bigint ELSE q.output_tokens END AS output_tokens,
      CASE WHEN lower(btrim(coalesce(q.source,'')))='openai' AND coalesce(q.official_record_state,'active')='tombstone'
           THEN 0::bigint ELSE q.reasoning_output_tokens END AS reasoning_output_tokens,
      CASE WHEN lower(btrim(coalesce(q.source,'')))='openai' AND coalesce(q.official_record_state,'active')='tombstone'
           THEN 0::bigint ELSE q.total_tokens END AS total_tokens,
      CASE WHEN lower(btrim(coalesce(q.source,'')))='openai' AND coalesce(q.official_record_state,'active')='tombstone'
           THEN 0::bigint ELSE q.billable_total_tokens END AS billable_total_tokens,
      CASE WHEN lower(btrim(coalesce(q.source,'')))='openai' AND coalesce(q.official_record_state,'active')='tombstone'
           THEN 0::numeric ELSE q.total_cost_usd END AS total_cost_usd,
      q.conversations, q.cache_observed_input_tokens, q.credits, q.cost_cny,
      CASE WHEN lower(btrim(coalesce(q.source,'')))='openai' AND coalesce(q.official_record_state,'active')='tombstone'
           THEN NULL::bigint ELSE q.official_day_tokens END AS official_day_tokens,
      CASE WHEN lower(btrim(coalesce(q.source,'')))='openai' AND coalesce(q.official_record_state,'active')='tombstone'
           THEN NULL::bigint ELSE q.official_overlap_tokens END AS official_overlap_tokens,
      CASE WHEN lower(btrim(coalesce(q.source,'')))='openai' AND coalesce(q.official_record_state,'active')='tombstone'
           THEN 'tombstone' ELSE 'active' END AS official_record_state,
      CASE WHEN lower(btrim(coalesce(q.source,'')))='openai' AND coalesce(q.official_record_state,'active')='tombstone'
           THEN NULL::numeric ELSE q.official_rate_usd_per_million END AS official_rate_usd_per_million,
      q.official_observed_at
    FROM raw_rows
    CROSS JOIN LATERAL jsonb_to_record(raw_rows.val) AS q(
      hour_start timestamptz,source text,model text,input_tokens bigint,cached_input_tokens bigint,
      cache_creation_input_tokens bigint,output_tokens bigint,reasoning_output_tokens bigint,total_tokens bigint,
      billable_total_tokens bigint,total_cost_usd numeric,conversations integer,cache_observed_input_tokens bigint,
      credits numeric,cost_cny numeric,
      official_space_hash text,official_day_tokens bigint,official_overlap_tokens bigint,
      official_record_state text,official_rate_usd_per_million numeric,official_observed_at timestamptz)
  ), batch AS (
    SELECT DISTINCT ON (hour_start,source,model,space_key) * FROM normalized
    ORDER BY hour_start,source,model,space_key,
      CASE WHEN source='openai' THEN official_observed_at END DESC NULLS LAST,
      CASE WHEN source='openai' THEN ord END DESC,
      CASE WHEN source<>'openai' THEN total_tokens END DESC NULLS LAST,
      CASE WHEN source<>'openai' THEN credits END DESC NULLS LAST,
      CASE WHEN source<>'openai' THEN cost_cny END DESC NULLS LAST,
      ord DESC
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
    updated_at=excluded.updated_at
  WHERE NOT (
    h.source = 'openai'
    AND h.official_space_hash <> ''
    AND h.official_observed_at IS NOT NULL
    AND (
      excluded.official_observed_at IS NULL
      OR excluded.official_observed_at < h.official_observed_at
    )
  );
  GET DIAGNOSTICS v_inserted=ROW_COUNT;

  -- Recompute every touched (official space, UTC day) ONCE, strictly scoped to
  -- devices registered in `p_environment` so `sandbox` and `live` never mix.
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
    --    space-day within this environment. NULL claims nothing; explicit 0 is
    --    a real zero/withdrawal; tombstones never supply a bucket.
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
       AND EXISTS (
         SELECT 1 FROM public.tokentracker_device_tokens dt
          WHERE dt.user_id = v_token.user_id
            AND dt.device_id = t.device_id
            AND dt.cloud_environment = p_environment
            AND (dt.revoked_at IS NULL OR NOT EXISTS (
              SELECT 1 FROM public.tokentracker_device_tokens dt_other
               WHERE dt_other.user_id = dt.user_id
                 AND dt_other.device_id = dt.device_id
                 AND dt_other.revoked_at IS NULL
                 AND dt_other.cloud_environment <> p_environment
            ))
       )
     ORDER BY t.official_observed_at DESC NULLS LAST, t.updated_at DESC,
              t.device_id ASC, t.hour_start ASC, t.model ASC
     LIMIT 1;

    -- Rate fallback: if the winning bucket row carries NULL rate (e.g. an
    -- operand-only device), keep the newest active non-NULL rate in the same
    -- space-day and environment instead of zeroing the day's cost.
    IF v_official IS NOT NULL AND v_rate IS NULL THEN
      SELECT t.official_rate_usd_per_million
        INTO v_rate
        FROM public.tokentracker_hourly t
       WHERE t.user_id=v_token.user_id
         AND lower(btrim(t.source))='openai'
         AND t.official_space_hash=r.space_hash
         AND (t.hour_start AT TIME ZONE 'UTC')::date=r.day
         AND t.official_record_state='active'
         AND t.official_rate_usd_per_million IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM public.tokentracker_device_tokens dt
            WHERE dt.user_id = v_token.user_id
              AND dt.device_id = t.device_id
              AND dt.cloud_environment = p_environment
            AND (dt.revoked_at IS NULL OR NOT EXISTS (
              SELECT 1 FROM public.tokentracker_device_tokens dt_other
               WHERE dt_other.user_id = dt.user_id
                 AND dt_other.device_id = dt.device_id
                 AND dt_other.revoked_at IS NULL
                 AND dt_other.cloud_environment <> p_environment
            ))
         )
       ORDER BY t.official_observed_at DESC NULLS LAST, t.updated_at DESC,
                t.device_id ASC, t.hour_start ASC, t.model ASC
       LIMIT 1;
    END IF;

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
         AND t.official_record_state='active'
         AND EXISTS (
           SELECT 1 FROM public.tokentracker_device_tokens dt
            WHERE dt.user_id = v_token.user_id
              AND dt.device_id = t.device_id
              AND dt.cloud_environment = p_environment
            AND (dt.revoked_at IS NULL OR NOT EXISTS (
              SELECT 1 FROM public.tokentracker_device_tokens dt_other
               WHERE dt_other.user_id = dt.user_id
                 AND dt_other.device_id = dt.device_id
                 AND dt_other.revoked_at IS NULL
                 AND dt_other.cloud_environment <> p_environment
            ))
         );
      v_space_cost := round(v_space_supp::numeric * COALESCE(v_rate,0) / 1000000, 6);
    END IF;

    -- 2. Deterministic keeper among ACTIVE records in this environment.
    v_keeper := NULL; v_keeper_hour := NULL; v_keeper_model := NULL;
    SELECT t.device_id INTO v_keeper
      FROM public.tokentracker_hourly t
     WHERE t.user_id=v_token.user_id
       AND lower(btrim(t.source))='openai'
       AND t.official_space_hash=r.space_hash
       AND (t.hour_start AT TIME ZONE 'UTC')::date=r.day
       AND t.official_record_state='active'
       AND EXISTS (
         SELECT 1 FROM public.tokentracker_device_tokens dt
          WHERE dt.user_id = v_token.user_id
            AND dt.device_id = t.device_id
            AND dt.cloud_environment = p_environment
            AND (dt.revoked_at IS NULL OR NOT EXISTS (
              SELECT 1 FROM public.tokentracker_device_tokens dt_other
               WHERE dt_other.user_id = dt.user_id
                 AND dt_other.device_id = dt.device_id
                 AND dt_other.revoked_at IS NULL
                 AND dt_other.cloud_environment <> p_environment
            ))
       )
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

    -- 3. Zero every other row of this space-day within this environment.
    UPDATE public.tokentracker_hourly t
       SET total_tokens=0, input_tokens=0, billable_total_tokens=0,
           cached_input_tokens=0, cache_creation_input_tokens=0,
           output_tokens=0, reasoning_output_tokens=0,
           conversations=0, total_cost_usd=0, updated_at=v_now
     WHERE t.user_id=v_token.user_id
       AND lower(btrim(t.source))='openai'
       AND t.official_space_hash=r.space_hash
       AND (t.hour_start AT TIME ZONE 'UTC')::date=r.day
       AND EXISTS (
         SELECT 1 FROM public.tokentracker_device_tokens dt
          WHERE dt.user_id = v_token.user_id
            AND dt.device_id = t.device_id
            AND dt.cloud_environment = p_environment
            AND (dt.revoked_at IS NULL OR NOT EXISTS (
              SELECT 1 FROM public.tokentracker_device_tokens dt_other
               WHERE dt_other.user_id = dt.user_id
                 AND dt_other.device_id = dt.device_id
                 AND dt_other.revoked_at IS NULL
                 AND dt_other.cloud_environment <> p_environment
            ))
       )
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

-- Keep legacy device identity merge compatible with the 6-column primary key
-- `(user_id, device_id, hour_start, source, model, official_space_hash)`.
CREATE OR REPLACE FUNCTION public.refresh_tokentracker_device_identity(
  p_user_id uuid,
  p_device_id uuid,
  p_device_name text,
  p_platform text
) RETURNS boolean
LANGUAGE plpgsql VOLATILE
SET search_path TO public, pg_temp
SET statement_timeout TO '15s'
AS $func$
DECLARE
  v_current_name text;
  v_name_customized boolean;
  v_current_default_name text;
  v_legacy_id uuid;
  v_legacy_name text;
  v_legacy_name_customized boolean;
  v_legacy_default_name text;
  v_target_name text;
  v_target_name_customized boolean;
  v_target_default_name text;
BEGIN
  IF to_regprocedure('public.cloud_usage_maintenance_lock(uuid)') IS NOT NULL THEN
    PERFORM public.cloud_usage_maintenance_lock(p_user_id);
  END IF;
  SELECT d.device_name, d.name_customized, d.default_device_name
    INTO v_current_name, v_name_customized, v_current_default_name
  FROM public.tokentracker_devices AS d
  WHERE d.id = p_device_id
    AND d.user_id = p_user_id
    AND d.revoked_at IS NULL
    AND d.machine_id IS NOT NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT
    legacy.id,
    legacy.device_name,
    legacy.name_customized,
    legacy.default_device_name
  INTO
    v_legacy_id,
    v_legacy_name,
    v_legacy_name_customized,
    v_legacy_default_name
  FROM public.tokentracker_devices AS legacy
  WHERE legacy.user_id = p_user_id
    AND legacy.id <> p_device_id
    AND legacy.revoked_at IS NULL
    AND legacy.machine_id IS NULL
    AND legacy.platform IS NOT DISTINCT FROM p_platform
    AND (
      legacy.device_name = p_device_name
      OR legacy.default_device_name = p_device_name
    )
  ORDER BY
    CASE WHEN legacy.device_name = p_device_name THEN 0 ELSE 1 END,
    legacy.created_at,
    legacy.id
  LIMIT 1
  FOR UPDATE;

  IF v_legacy_id IS NOT NULL THEN
    INSERT INTO public.tokentracker_hourly AS canonical (
      user_id,
      device_id,
      source,
      model,
      hour_start,
      official_space_hash,
      input_tokens,
      cached_input_tokens,
      cache_creation_input_tokens,
      output_tokens,
      reasoning_output_tokens,
      total_tokens,
      billable_total_tokens,
      conversations,
      created_at,
      updated_at,
      total_cost_usd,
      official_day_tokens,
      official_overlap_tokens,
      official_record_state,
      official_rate_usd_per_million,
      official_observed_at
    )
    SELECT
      ranked.user_id,
      p_device_id,
      ranked.source,
      ranked.model,
      ranked.hour_start,
      COALESCE(ranked.official_space_hash, ''),
      ranked.input_tokens,
      ranked.cached_input_tokens,
      ranked.cache_creation_input_tokens,
      ranked.output_tokens,
      ranked.reasoning_output_tokens,
      ranked.total_tokens,
      ranked.billable_total_tokens,
      ranked.conversations,
      ranked.created_at,
      ranked.updated_at,
      ranked.total_cost_usd,
      ranked.official_day_tokens,
      ranked.official_overlap_tokens,
      COALESCE(ranked.official_record_state, 'active'),
      ranked.official_rate_usd_per_million,
      ranked.official_observed_at
    FROM (
      SELECT
        h.*,
        ROW_NUMBER() OVER (
          PARTITION BY h.user_id, h.source, h.model, h.hour_start, h.official_space_hash
          ORDER BY
            CASE WHEN h.source = 'openai' THEN h.official_observed_at END DESC NULLS LAST,
            CASE WHEN h.source = 'openai' THEN h.updated_at END DESC,
            CASE WHEN h.source = 'openai' THEN (h.official_record_state = 'tombstone') END DESC,
            CASE WHEN h.source <> 'openai' THEN h.total_tokens END DESC,
            h.updated_at DESC,
            (h.device_id = p_device_id) DESC
        ) AS canonical_rank
      FROM public.tokentracker_hourly AS h
      WHERE h.user_id = p_user_id
        AND h.device_id IN (p_device_id, v_legacy_id)
    ) AS ranked
    WHERE ranked.canonical_rank = 1
    ON CONFLICT (user_id, device_id, hour_start, source, model, official_space_hash) DO UPDATE SET
      input_tokens = EXCLUDED.input_tokens,
      cached_input_tokens = EXCLUDED.cached_input_tokens,
      cache_creation_input_tokens = EXCLUDED.cache_creation_input_tokens,
      output_tokens = EXCLUDED.output_tokens,
      reasoning_output_tokens = EXCLUDED.reasoning_output_tokens,
      total_tokens = EXCLUDED.total_tokens,
      billable_total_tokens = EXCLUDED.billable_total_tokens,
      conversations = EXCLUDED.conversations,
      created_at = EXCLUDED.created_at,
      updated_at = EXCLUDED.updated_at,
      total_cost_usd = EXCLUDED.total_cost_usd,
      official_day_tokens = EXCLUDED.official_day_tokens,
      official_overlap_tokens = EXCLUDED.official_overlap_tokens,
      official_record_state = EXCLUDED.official_record_state,
      official_rate_usd_per_million = EXCLUDED.official_rate_usd_per_million,
      official_observed_at = EXCLUDED.official_observed_at;

    IF to_regprocedure('public.cloud_merge_usage_archive(uuid,uuid,uuid)') IS NOT NULL THEN
      PERFORM public.cloud_merge_usage_archive(p_user_id, v_legacy_id, p_device_id);
    END IF;

    DELETE FROM public.tokentracker_hourly
    WHERE user_id = p_user_id
      AND device_id = v_legacy_id;

    UPDATE public.tokentracker_device_tokens
    SET device_id = p_device_id
    WHERE user_id = p_user_id
      AND device_id = v_legacy_id;

    IF to_regclass('public.tokentracker_device_machine') IS NOT NULL THEN
      EXECUTE
        'DELETE FROM public.tokentracker_device_machine WHERE device_id = $1'
      USING v_legacy_id;
    END IF;

    UPDATE public.tokentracker_devices
    SET revoked_at = clock_timestamp()
    WHERE id = v_legacy_id
      AND user_id = p_user_id
      AND revoked_at IS NULL
      AND machine_id IS NULL;
  END IF;

  v_target_name := CASE
    WHEN v_name_customized THEN v_current_name
    WHEN COALESCE(v_legacy_name_customized, false) THEN v_legacy_name
    ELSE p_device_name
  END;
  v_target_name_customized :=
    v_name_customized OR COALESCE(v_legacy_name_customized, false);
  v_target_default_name := CASE
    WHEN v_name_customized THEN v_current_default_name
    WHEN COALESCE(v_legacy_name_customized, false)
      THEN COALESCE(v_legacy_default_name, p_device_name)
    ELSE v_current_default_name
  END;

  BEGIN
    UPDATE public.tokentracker_devices
    SET
      device_name = v_target_name,
      platform = p_platform,
      name_customized = v_target_name_customized,
      default_device_name = v_target_default_name
    WHERE id = p_device_id
      AND user_id = p_user_id
      AND revoked_at IS NULL;
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  RETURN true;
END;
$func$;

REVOKE ALL ON FUNCTION public.refresh_tokentracker_device_identity(
  uuid, uuid, text, text
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_tokentracker_device_identity(
  uuid, uuid, text, text
) TO project_admin, service_role;

-- Hosted-only archive restore compatibility (no-op on self-host where
-- cloud_restore_usage_archive is not installed).
DO $patch_archive$
DECLARE v_def text;
BEGIN
  IF to_regprocedure('public.cloud_restore_usage_archive(uuid,uuid,uuid,date)') IS NOT NULL THEN
    SELECT pg_get_functiondef('public.cloud_restore_usage_archive(uuid,uuid,uuid,date)'::regprocedure) INTO v_def;
    v_def := replace(
      v_def,
      'INSERT INTO public.tokentracker_hourly(user_id,device_id,source,model,hour_start,input_tokens,
      cached_input_tokens,cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
      billable_total_tokens,conversations,created_at,updated_at,total_cost_usd)
    SELECT c.user_id,c.device_id,c.source,c.model,c.hour_start,c.input_tokens,c.cached_input_tokens,
      c.cache_creation_input_tokens,c.output_tokens,c.reasoning_output_tokens,c.total_tokens,
      c.billable_total_tokens,c.conversations,c.created_at,c.updated_at,c.total_cost_usd',
      'INSERT INTO public.tokentracker_hourly(user_id,device_id,source,model,hour_start,official_space_hash,input_tokens,
      cached_input_tokens,cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
      billable_total_tokens,conversations,created_at,updated_at,total_cost_usd,
      official_day_tokens,official_overlap_tokens,official_record_state,official_rate_usd_per_million,official_observed_at)
    SELECT c.user_id,c.device_id,c.source,c.model,c.hour_start,COALESCE(c.official_space_hash,''''),c.input_tokens,c.cached_input_tokens,
      c.cache_creation_input_tokens,c.output_tokens,c.reasoning_output_tokens,c.total_tokens,
      c.billable_total_tokens,c.conversations,c.created_at,c.updated_at,c.total_cost_usd,
      c.official_day_tokens,c.official_overlap_tokens,COALESCE(c.official_record_state,''active''),c.official_rate_usd_per_million,c.official_observed_at'
    );
    v_def := replace(
      v_def,
      'AND h.hour_start=c.hour_start AND h.source=c.source AND h.model=c.model AND h.archive_revision>=c.archive_revision',
      'AND h.hour_start=c.hour_start AND h.source=c.source AND h.model=c.model AND h.official_space_hash=COALESCE(c.official_space_hash,'''') AND h.archive_revision>=c.archive_revision'
    );
    v_def := replace(
      v_def,
      'ON CONFLICT(user_id,device_id,source,model,hour_start) DO NOTHING',
      'ON CONFLICT(user_id,device_id,hour_start,source,model,official_space_hash) DO NOTHING'
    );
    v_def := replace(
      v_def,
      'AND h.source=c.source AND h.model=c.model AND h.archive_revision<c.archive_revision',
      'AND h.source=c.source AND h.model=c.model AND h.official_space_hash=COALESCE(c.official_space_hash,'''') AND h.archive_revision<c.archive_revision'
    );
    v_def := replace(
      v_def,
      'AND h.hour_start=c.hour_start AND h.source=c.source AND h.model=c.model)',
      'AND h.hour_start=c.hour_start AND h.source=c.source AND h.model=c.model AND h.official_space_hash=COALESCE(c.official_space_hash,''''))'
    );
    EXECUTE v_def;
  END IF;
END $patch_archive$;

NOTIFY pgrst, 'reload schema';
