-- TT-OAI-HOTFIX-V2 (2027-01-02): OpenAI official supplement carries total
-- tokens only — its type split is UNKNOWN, never "all ordinary input".
-- Step 63 supersedes step 60's cloud_ingest_usage without editing any
-- previously registered step.
--
-- What changed:
--   The space-day keeper row used to be written as
--     total_tokens = v_space_supp, input_tokens = v_space_supp, cache/output = 0
--   which made every account view report the whole official supplement as
--   measured ordinary input with measured-zero cache/output/reasoning. The
--   official ledger (account/usage/read) states one daily total and nothing
--   about the mix. The keeper row now carries total_tokens/billable_total_tokens
--   only and leaves input_tokens (and every other split column) at 0, so the
--   account edges derive unknown_tokens = total - known split and the UI shows
--   "split unknown" instead of an input-only mix. All other semantics of step
--   60 (proof-carrying legacy retirement, anti-resurrection, monotonic
--   observed_at, environment-scoped space-day recompute) are unchanged.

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
  v_keeper uuid; v_keeper_hour timestamptz; v_keeper_model text; v_retire record;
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
      q.official_observed_at,
      CASE WHEN lower(btrim(coalesce(q.source,'')))='openai'
            AND nullif(lower(btrim(coalesce(q.official_space_hash,''))),'') IS NOT NULL
            AND coalesce(q.official_record_state,'active')='active'
            AND q.official_observed_at IS NOT NULL
            AND q.official_retire_legacy_tokens IS NOT NULL
            AND q.official_retire_legacy_tokens >= 0
           THEN q.official_retire_legacy_tokens
           ELSE NULL::bigint END AS official_retire_legacy_tokens
    FROM raw_rows
    CROSS JOIN LATERAL jsonb_to_record(raw_rows.val) AS q(
      hour_start timestamptz,source text,model text,input_tokens bigint,cached_input_tokens bigint,
      cache_creation_input_tokens bigint,output_tokens bigint,reasoning_output_tokens bigint,total_tokens bigint,
      billable_total_tokens bigint,total_cost_usd numeric,conversations integer,cache_observed_input_tokens bigint,
      credits numeric,cost_cny numeric,
      official_space_hash text,official_day_tokens bigint,official_overlap_tokens bigint,
      official_record_state text,official_rate_usd_per_million numeric,official_observed_at timestamptz,official_retire_legacy_tokens bigint)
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
    AND h.official_observed_at IS NOT NULL
    AND (
      (
        h.official_space_hash <> ''
        AND (
          excluded.official_observed_at IS NULL
          OR excluded.official_observed_at < h.official_observed_at
        )
      )
      OR (
        h.official_space_hash = ''
        AND h.official_record_state = 'tombstone'
        AND (
          excluded.official_observed_at IS NULL
          OR excluded.official_observed_at <= h.official_observed_at
        )
      )
    )
  );
  GET DIAGNOSTICS v_inserted=ROW_COUNT;

  -- P0-B: retire proven legacy blank-hash OpenAI rows ONLY when an ACTIVE
  -- space-scoped row carrying official_retire_legacy_tokens is present at or
  -- after v_retire.official_observed_at (accepted or superseded by a newer
  -- active snapshot), and NEVER touch tombstones, unproven, or ambiguous rows.
  FOR v_retire IN
    WITH raw_rows AS (
      SELECT elem.val, elem.ord
      FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS elem(val, ord)
    ), normalized AS (
      SELECT
        raw_rows.ord,
        q.hour_start,
        (q.hour_start AT TIME ZONE 'UTC')::date AS day,
        CASE WHEN lower(btrim(coalesce(q.source,'')))='openai' THEN 'openai'
             ELSE btrim(coalesce(q.source,'unknown')) END AS source,
        coalesce(q.model,'unknown') AS model,
        lower(btrim(coalesce(q.official_space_hash,''))) AS space_key,
        q.official_observed_at,
        q.official_retire_legacy_tokens
      FROM raw_rows
      CROSS JOIN LATERAL jsonb_to_record(raw_rows.val) AS q(
        hour_start timestamptz,source text,model text,
        official_space_hash text,official_record_state text,
        official_observed_at timestamptz,
        official_retire_legacy_tokens bigint)
      WHERE lower(btrim(coalesce(q.source,'')))='openai'
        AND NULLIF(lower(btrim(coalesce(q.official_space_hash,''))),'') IS NOT NULL
        AND coalesce(q.official_record_state,'active') = 'active'
        AND q.official_observed_at IS NOT NULL
        AND q.official_retire_legacy_tokens IS NOT NULL
        AND q.official_retire_legacy_tokens >= 0
    )
    SELECT DISTINCT ON (day, space_key, hour_start, model)
      day, space_key, hour_start, model, official_observed_at, official_retire_legacy_tokens
    FROM normalized
    ORDER BY day, space_key, hour_start, model, official_observed_at DESC, ord DESC
  LOOP
    -- Guard: only retire if an ACTIVE space-scoped row exists at or after this observed_at.
    IF NOT EXISTS (
      SELECT 1 FROM public.tokentracker_hourly acc
       WHERE acc.user_id = v_token.user_id
         AND acc.device_id = v_token.device_id
         AND acc.hour_start = v_retire.hour_start
         AND lower(btrim(acc.source)) = 'openai'
         AND acc.model = v_retire.model
         AND acc.official_space_hash = v_retire.space_key
         AND acc.official_record_state = 'active'
         AND acc.official_observed_at IS NOT NULL
         AND acc.official_observed_at >= v_retire.official_observed_at
    ) THEN
      CONTINUE;
    END IF;

    -- Prefer exact (hour_start, model) match; never retire multiple ambiguous legacy rows on one day.
    UPDATE public.tokentracker_hourly t
       SET total_tokens=0, input_tokens=0, billable_total_tokens=0,
           cached_input_tokens=0, cache_creation_input_tokens=0,
           output_tokens=0, reasoning_output_tokens=0,
           conversations=0, total_cost_usd=0,
           official_day_tokens=NULL, official_overlap_tokens=NULL,
           official_rate_usd_per_million=NULL,
           official_record_state='tombstone',
           official_observed_at=GREATEST(COALESCE(t.official_observed_at, '-infinity'::timestamptz), v_retire.official_observed_at),
           updated_at=v_now
     WHERE t.user_id = v_token.user_id
       AND t.device_id = v_token.device_id
       AND t.hour_start = v_retire.hour_start
       AND lower(btrim(t.source)) = 'openai'
       AND t.model = v_retire.model
       AND t.official_space_hash = ''
       AND t.official_record_state = 'active'
       AND t.total_tokens = v_retire.official_retire_legacy_tokens;

    IF NOT FOUND AND (
      SELECT count(*) FROM public.tokentracker_hourly t
       WHERE t.user_id = v_token.user_id
         AND t.device_id = v_token.device_id
         AND lower(btrim(t.source)) = 'openai'
         AND t.official_space_hash = ''
         AND (t.hour_start AT TIME ZONE 'UTC')::date = v_retire.day
         AND t.official_record_state = 'active'
         AND t.total_tokens = v_retire.official_retire_legacy_tokens
    ) = 1 THEN
      UPDATE public.tokentracker_hourly t
         SET total_tokens=0, input_tokens=0, billable_total_tokens=0,
             cached_input_tokens=0, cache_creation_input_tokens=0,
             output_tokens=0, reasoning_output_tokens=0,
             conversations=0, total_cost_usd=0,
             official_day_tokens=NULL, official_overlap_tokens=NULL,
             official_rate_usd_per_million=NULL,
             official_record_state='tombstone',
             official_observed_at=GREATEST(COALESCE(t.official_observed_at, '-infinity'::timestamptz), v_retire.official_observed_at),
             updated_at=v_now
       WHERE t.user_id = v_token.user_id
         AND t.device_id = v_token.device_id
         AND lower(btrim(t.source)) = 'openai'
         AND t.official_space_hash = ''
         AND (t.hour_start AT TIME ZONE 'UTC')::date = v_retire.day
         AND t.official_record_state = 'active'
         AND t.total_tokens = v_retire.official_retire_legacy_tokens;
    END IF;

    IF NOT FOUND AND NOT EXISTS (
      SELECT 1 FROM public.tokentracker_hourly t
       WHERE t.user_id = v_token.user_id
         AND t.device_id = v_token.device_id
         AND lower(btrim(t.source)) = 'openai'
         AND t.official_space_hash = ''
         AND (t.hour_start AT TIME ZONE 'UTC')::date = v_retire.day
    ) THEN
      INSERT INTO public.tokentracker_hourly(
        user_id, device_id, hour_start, source, model,
        input_tokens, cached_input_tokens, cache_creation_input_tokens,
        output_tokens, reasoning_output_tokens, total_tokens,
        billable_total_tokens, total_cost_usd, conversations, updated_at,
        official_space_hash, official_day_tokens, official_overlap_tokens,
        official_record_state, official_rate_usd_per_million, official_observed_at
      ) VALUES (
        v_token.user_id, v_token.device_id, v_retire.hour_start, 'openai', v_retire.model,
        0, 0, 0, 0, 0, 0, 0, 0, 0, v_now,
        '', NULL, NULL, 'tombstone', NULL, v_retire.official_observed_at
      )
      ON CONFLICT (user_id, device_id, hour_start, source, model, official_space_hash) DO NOTHING;
    END IF;
  END LOOP;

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
         -- Split unknown: total_tokens/billable only; input_tokens stays 0 (not v_space_supp).
         SET total_tokens=v_space_supp, input_tokens=0, billable_total_tokens=v_space_supp,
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
