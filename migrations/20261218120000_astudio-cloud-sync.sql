-- TT-TRUST-V1 P0-B: AStudio cloud sync contract.
--
-- 1. Dated AStudio rows enter through the existing queue/ingest path. Unknown
--    request coverage / partial cost flags live in a sparse quality table so
--    the existing hot/cold hourly schema stays byte-compatible.
-- 2. Undated AStudio history lives in its own snapshot table, keyed by device,
--    and is excluded from every date-bounded query.
-- 3. cloud_ingest_usage_v2 wraps the existing 6-arg ingest without breaking
--    legacy clients and atomically applies quality flags + undated snapshot.
-- 4. account_quality_payload exposes canonical per-model flags/conversations
--    and the opt-in undated all-time rows to the account edge functions.

CREATE TABLE IF NOT EXISTS public.tokentracker_usage_quality (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  device_id uuid NOT NULL REFERENCES public.tokentracker_devices(id) ON DELETE CASCADE,
  hour_start timestamptz NOT NULL,
  source text NOT NULL,
  model text NOT NULL,
  conversation_count_unknown boolean NOT NULL DEFAULT false,
  cost_is_partial boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id, device_id, hour_start, source, model)
);
CREATE INDEX IF NOT EXISTS tokentracker_usage_quality_user_time_idx
  ON public.tokentracker_usage_quality(user_id, hour_start);

CREATE TABLE IF NOT EXISTS public.tokentracker_astudio_undated (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  device_id uuid NOT NULL REFERENCES public.tokentracker_devices(id) ON DELETE CASCADE,
  source text NOT NULL DEFAULT 'astudio',
  model text NOT NULL DEFAULT 'unknown',
  date_quality text NOT NULL DEFAULT 'unknown',
  token_split_unknown boolean NOT NULL DEFAULT false,
  input_tokens bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  cached_input_tokens bigint NOT NULL DEFAULT 0 CHECK (cached_input_tokens >= 0),
  cache_creation_input_tokens bigint NOT NULL DEFAULT 0 CHECK (cache_creation_input_tokens >= 0),
  output_tokens bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  reasoning_output_tokens bigint NOT NULL DEFAULT 0 CHECK (reasoning_output_tokens >= 0),
  total_tokens bigint NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
  conversation_count_unknown boolean NOT NULL DEFAULT true,
  cost_is_partial boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id, device_id, source, model, date_quality, token_split_unknown)
);
CREATE INDEX IF NOT EXISTS tokentracker_astudio_undated_user_idx
  ON public.tokentracker_astudio_undated(user_id, device_id);

ALTER TABLE public.tokentracker_usage_quality ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tokentracker_astudio_undated ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tokentracker_usage_quality, public.tokentracker_astudio_undated FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.tokentracker_usage_quality, public.tokentracker_astudio_undated TO service_role;

-- Ingest v2: wrap the existing 6-arg ingest and apply the two optional
-- sidecar payloads (row quality flags + full per-device undated snapshot).
-- Legacy clients keep calling cloud_ingest_usage directly and are unaffected.
-- ---------------------------------------------------------------------------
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
  r record;
BEGIN
  IF p_rows IS NULL OR p_states IS NULL
    OR jsonb_typeof(v_rows) <> 'array' OR jsonb_typeof(v_states) <> 'array'
    OR jsonb_array_length(v_rows) > 500 OR jsonb_array_length(v_states) > 500
    OR jsonb_array_length(v_rows) + jsonb_array_length(v_states) = 0 AND p_astudio_undated IS NULL
    OR octet_length(v_rows::text) + octet_length(v_states::text) > 1048576 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'cloud_upload_size_exceeded', 'status', 413);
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

-- Canonical quality metadata for the account summary / model breakdown edges.
-- Conversations come through account_usage_grouped_v2 (canonical cross-device
-- dedupe + cache); sparse quality flags join on source/model/day bucket. This
-- avoids changing the return type of any long-lived canonical SQL helper.
CREATE OR REPLACE FUNCTION public.account_quality_payload(
  p_user_id uuid,
  p_device_id uuid,
  p_from timestamptz,
  p_to timestamptz,
  p_tz text,
  p_offset_min integer,
  p_range_from text,
  p_range_to text,
  p_all_time boolean DEFAULT false
) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO public, pg_temp
SET statement_timeout TO '15s'
AS $func$
  WITH tzr AS (
    SELECT CASE
      WHEN p_tz IS NOT NULL AND p_tz <> ''
       AND EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = p_tz)
      THEN p_tz ELSE NULL
    END AS tz
  ), active AS (
    SELECT COALESCE(array_agg(d.id ORDER BY d.id), ARRAY[]::uuid[]) AS ids
    FROM public.tokentracker_devices d
    WHERE d.user_id = p_user_id AND d.revoked_at IS NULL
  ), scoped AS (
    SELECT ids,
      CASE WHEN p_device_id IS NOT NULL AND p_device_id = ANY(ids)
        THEN ARRAY[p_device_id]::uuid[] ELSE ids END AS selected_ids,
      (p_device_id IS NULL OR p_device_id = ANY(ids)) AS device_allowed
    FROM active
  ), grouped AS (
    SELECT public.account_usage_grouped_v2(
      p_user_id, p_device_id, p_from, p_to, 'day', p_tz, p_offset_min
    ) AS j
    FROM scoped
    WHERE device_allowed
  ), dated_conversations AS (
    SELECT e->>'source' AS source, e->>'model' AS model,
      SUM(COALESCE((e->>'conversations')::bigint, 0))::bigint AS conversations
    FROM grouped, jsonb_array_elements(grouped.j) e
    WHERE COALESCE(e->>'bucket', '') >= p_range_from
      AND COALESCE(e->>'bucket', '') <= p_range_to
    GROUP BY e->>'source', e->>'model'
  ), quality_grouped AS (
    SELECT q.source, q.model,
      BOOL_OR(q.conversation_count_unknown) AS conversation_count_unknown,
      BOOL_OR(q.cost_is_partial) AS cost_is_partial
    FROM public.tokentracker_usage_quality q
    JOIN scoped s ON q.user_id = p_user_id
      AND q.device_id = ANY(s.selected_ids) AND s.device_allowed
    CROSS JOIN tzr
    CROSS JOIN LATERAL (
      SELECT to_char(date_trunc('day', CASE
        WHEN tzr.tz IS NOT NULL THEN q.hour_start AT TIME ZONE tzr.tz
        WHEN p_offset_min IS NOT NULL
          THEN (q.hour_start AT TIME ZONE 'UTC') + make_interval(mins => p_offset_min)
        ELSE q.hour_start AT TIME ZONE 'UTC' END), 'YYYY-MM-DD') AS bucket
    ) b
    WHERE q.user_id = p_user_id
      AND q.hour_start >= p_from AND q.hour_start < p_to
      AND b.bucket >= p_range_from AND b.bucket <= p_range_to
    GROUP BY q.source, q.model
  ), dated AS (
    SELECT
      COALESCE(c.source, q.source) AS source,
      COALESCE(c.model, q.model) AS model,
      COALESCE(c.conversations, 0)::bigint AS conversations,
      COALESCE(q.conversation_count_unknown, false) AS conversation_count_unknown,
      COALESCE(q.cost_is_partial, false) AS cost_is_partial
    FROM dated_conversations c
    FULL JOIN quality_grouped q
      ON lower(COALESCE(c.source, '')) = lower(COALESCE(q.source, ''))
     AND COALESCE(c.model, '') = COALESCE(q.model, '')
  ), dated_filtered AS (
    SELECT * FROM dated
    WHERE conversations > 0 OR conversation_count_unknown OR cost_is_partial
  ), undated AS (
    SELECT
      u.model,
      SUM(u.input_tokens)::bigint AS input_tokens,
      SUM(u.cached_input_tokens)::bigint AS cached_input_tokens,
      SUM(u.cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
      SUM(u.output_tokens)::bigint AS output_tokens,
      SUM(u.reasoning_output_tokens)::bigint AS reasoning_output_tokens,
      SUM(u.total_tokens)::bigint AS total_tokens,
      BOOL_OR(u.token_split_unknown) AS token_split_unknown,
      MIN(u.date_quality) AS min_date_quality,
      MAX(u.date_quality) AS max_date_quality
    FROM public.tokentracker_astudio_undated u
    JOIN scoped s ON u.device_id = ANY(s.selected_ids) AND s.device_allowed
    WHERE p_all_time AND u.user_id = p_user_id AND u.source = 'astudio'
    GROUP BY u.model
    HAVING SUM(u.total_tokens) > 0
  )
  SELECT jsonb_build_object(
    'dated', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'source', source, 'model', model, 'conversations', conversations,
        'conversation_count_unknown', conversation_count_unknown,
        'cost_is_partial', cost_is_partial
      ) ORDER BY source, model)
      FROM dated_filtered
    ), '[]'::jsonb),
    'undated', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'model', model,
        'date_quality', CASE WHEN min_date_quality = max_date_quality THEN min_date_quality ELSE 'unknown' END,
        'token_split_unknown', token_split_unknown,
        'input_tokens', input_tokens, 'cached_input_tokens', cached_input_tokens,
        'cache_creation_input_tokens', cache_creation_input_tokens,
        'output_tokens', output_tokens, 'reasoning_output_tokens', reasoning_output_tokens,
        'total_tokens', total_tokens,
        'conversation_count_unknown', true, 'cost_is_partial', true
      ) ORDER BY model)
      FROM undated
    ), '[]'::jsonb)
  )
$func$;

REVOKE ALL ON FUNCTION public.account_quality_payload(uuid, uuid, timestamptz, timestamptz, text, integer, text, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_quality_payload(uuid, uuid, timestamptz, timestamptz, text, integer, text, text, boolean) TO project_admin, service_role;
-- Cleanup hooks for existing reset/erase operations without rewriting their
-- long dynamic definitions: the insert audit rows are the durable completion
-- boundary for both operations.
CREATE OR REPLACE FUNCTION public.tokentracker_astudio_cleanup_on_reset() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $func$
BEGIN
  IF NEW.device_ids IS NOT NULL THEN
    DELETE FROM public.tokentracker_usage_quality
      WHERE user_id = NEW.user_id AND device_id = ANY(NEW.device_ids);
    DELETE FROM public.tokentracker_astudio_undated
      WHERE user_id = NEW.user_id AND device_id = ANY(NEW.device_ids);
  END IF;
  RETURN NEW;
END
$func$;

CREATE OR REPLACE FUNCTION public.tokentracker_astudio_cleanup_on_erase() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $func$
BEGIN
  DELETE FROM public.tokentracker_usage_quality WHERE user_id = NEW.user_id;
  DELETE FROM public.tokentracker_astudio_undated WHERE user_id = NEW.user_id;
  RETURN NEW;
END
$func$;

REVOKE ALL ON FUNCTION public.tokentracker_astudio_cleanup_on_reset() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tokentracker_astudio_cleanup_on_erase() FROM PUBLIC, anon, authenticated;

DO $astudio_triggers$ BEGIN
  IF to_regclass('public.tokentracker_cloud_usage_resets') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS tokentracker_astudio_cleanup_reset ON public.tokentracker_cloud_usage_resets;
    CREATE TRIGGER tokentracker_astudio_cleanup_reset
      AFTER INSERT ON public.tokentracker_cloud_usage_resets
      FOR EACH ROW EXECUTE FUNCTION public.tokentracker_astudio_cleanup_on_reset();
  END IF;
  IF to_regclass('public.tokentracker_cloud_erase_operations') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS tokentracker_astudio_cleanup_erase ON public.tokentracker_cloud_erase_operations;
    CREATE TRIGGER tokentracker_astudio_cleanup_erase
      AFTER INSERT ON public.tokentracker_cloud_erase_operations
      FOR EACH ROW EXECUTE FUNCTION public.tokentracker_astudio_cleanup_on_erase();
  END IF;
END $astudio_triggers$;