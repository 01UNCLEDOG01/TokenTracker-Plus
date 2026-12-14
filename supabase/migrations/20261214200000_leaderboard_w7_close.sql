-- TT-LB-02 W7-CLOSE: Final Concurrency Commit Barrier, Complete Epoch Trigger
-- Coverage, Smart No-Op/Zero-Row Suppression, and Mixed Deviceless Self-Host
-- Accounting Parity (C01-C04).
--
-- Leaves step 38 and earlier migrations (and step 49) untouched with intact checksums.

-- ---------------------------------------------------------------------------
-- 1. C01: Atomic Commit Serialization Barrier across All 64 Epoch Slots
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.leaderboard_touch_accounting_epoch()
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, pg_temp
AS $func$
BEGIN
  UPDATE public.tokentracker_accounting_epoch_slots
  SET rev = nextval('public.tokentracker_accounting_epoch_seq')
  WHERE slot = (abs(pg_backend_pid()) % 64);
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_touch_accounting_epoch() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.leaderboard_bump_accounting_epoch()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, pg_temp
AS $func$
BEGIN
  PERFORM public.leaderboard_touch_accounting_epoch();
  RETURN NULL;
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_bump_accounting_epoch() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.leaderboard_lock_and_read_epoch()
RETURNS text
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path TO public, pg_temp
SET statement_timeout TO '10s'
AS $func$
  -- Acquires FOR SHARE in deterministic slot order (0..63) inside the caller's
  -- commit transaction. Concurrent data writers holding/acquiring FOR NO KEY
  -- UPDATE on slot (abs(pg_backend_pid()) % 64) via AFTER triggers are serialized
  -- cleanly against this barrier: already-started writes force EPQ re-read of
  -- their new rev (detecting version_mismatch), and concurrent writes after
  -- lock acquisition cannot commit before the snapshot commit finishes.
  SELECT COALESCE(md5(string_agg(s.rev::text, ',' ORDER BY s.slot)), '')
  FROM (
    SELECT slot, rev
    FROM public.tokentracker_accounting_epoch_slots
    ORDER BY slot ASC
    FOR SHARE
  ) s;
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_lock_and_read_epoch() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_lock_and_read_epoch() TO service_role, project_admin;

CREATE OR REPLACE FUNCTION public.leaderboard_publish_snapshot_generation(
  p_generation_id uuid,
  p_period text,
  p_from_day date,
  p_to_day date,
  p_generated_at timestamptz,
  p_expected_account_count integer,
  p_expected_device_count integer,
  p_expected_epoch text,
  p_read_seq bigint DEFAULT 0,
  p_blocked_user_ids uuid[] DEFAULT ARRAY[]::uuid[]
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, pg_temp
SET statement_timeout TO '45s'
AS $func$
DECLARE
  v_current_epoch text;
  v_wm public.tokentracker_leaderboard_publish_watermarks%ROWTYPE;
  v_acct_cnt integer;
  v_dev_cnt integer;
  v_mismatch_cnt integer;
  v_published_acct integer := 0;
  v_published_dev integer := 0;
BEGIN
  IF p_generation_id IS NULL OR p_period IS NULL OR p_from_day IS NULL OR p_to_day IS NULL OR p_generated_at IS NULL THEN
    RAISE EXCEPTION 'leaderboard_publish_snapshot_generation requires generation_id, period, window, and generated_at';
  END IF;

  -- Lock order level 0: window advisory lock serializing competing publishes.
  PERFORM pg_advisory_xact_lock(
    hashtextextended('leaderboard-publish:' || p_period || ':' || p_from_day::text || ':' || p_to_day::text, 0)
  );

  -- Lock order level 1 (C01 barrier): lock slots 0..63 FOR SHARE and read EPQ
  -- committed epoch so no accounting mutation can slip between check and COMMIT.
  v_current_epoch := public.leaderboard_lock_and_read_epoch();
  IF p_expected_epoch IS NULL OR v_current_epoch IS DISTINCT FROM p_expected_epoch THEN
    DELETE FROM public.tokentracker_leaderboard_snapshot_staging WHERE generation_id = p_generation_id;
    RETURN jsonb_build_object(
      'published', false,
      'reason', 'version_mismatch',
      'expected_epoch', p_expected_epoch,
      'current_epoch', v_current_epoch
    );
  END IF;

  -- Reject delayed / out-of-order generations without touching live snapshots.
  SELECT * INTO v_wm
  FROM public.tokentracker_leaderboard_publish_watermarks w
  WHERE w.period = p_period AND w.from_day = p_from_day AND w.to_day = p_to_day;
  IF FOUND THEN
    IF p_generated_at < v_wm.last_generated_at
       OR (COALESCE(p_read_seq, 0) > 0 AND v_wm.last_read_seq > 0 AND p_read_seq <= v_wm.last_read_seq)
       OR (p_generated_at = v_wm.last_generated_at AND COALESCE(p_read_seq, 0) <= v_wm.last_read_seq) THEN
      DELETE FROM public.tokentracker_leaderboard_snapshot_staging WHERE generation_id = p_generation_id;
      RETURN jsonb_build_object(
        'published', false,
        'reason', 'stale_generation',
        'last_generated_at', v_wm.last_generated_at,
        'last_read_seq', v_wm.last_read_seq
      );
    END IF;
  END IF;

  -- Verify staged generation completeness BEFORE altering live snapshots.
  SELECT
    COUNT(*) FILTER (WHERE NOT is_device_row AND device_id = '')::integer,
    COUNT(*) FILTER (WHERE is_device_row AND device_id <> '')::integer,
    COUNT(*) FILTER (WHERE period IS DISTINCT FROM p_period OR from_day IS DISTINCT FROM p_from_day OR to_day IS DISTINCT FROM p_to_day)::integer
  INTO v_acct_cnt, v_dev_cnt, v_mismatch_cnt
  FROM public.tokentracker_leaderboard_snapshot_staging
  WHERE generation_id = p_generation_id;

  IF COALESCE(v_mismatch_cnt, 0) > 0 THEN
    RAISE EXCEPTION 'staged generation % contains rows outside window (%, %, %)', p_generation_id, p_period, p_from_day, p_to_day;
  END IF;

  IF v_acct_cnt IS DISTINCT FROM GREATEST(COALESCE(p_expected_account_count, 0), 0)
     OR v_dev_cnt IS DISTINCT FROM GREATEST(COALESCE(p_expected_device_count, 0), 0) THEN
    RAISE EXCEPTION 'incomplete staged generation % (account %/%, device %/%)',
      p_generation_id, v_acct_cnt, p_expected_account_count, v_dev_cnt, p_expected_device_count;
  END IF;

  -- Lock order level 2: single atomic window swap with live privacy/auth/erase checks.
  DELETE FROM public.tokentracker_leaderboard_snapshots
  WHERE period = p_period
    AND from_day = p_from_day
    AND to_day = p_to_day;

  IF COALESCE(v_acct_cnt, 0) + COALESCE(v_dev_cnt, 0) > 0 THEN
    INSERT INTO public.tokentracker_leaderboard_snapshots (
      period, from_day, to_day, user_id, device_id, device_label,
      rank, display_name, avatar_url, github_url,
      total_tokens, estimated_cost_usd,
      input_tokens, output_tokens, cached_input_tokens, conversation_count, models,
      gpt_tokens, claude_tokens, gemini_tokens, cursor_tokens, opencode_tokens,
      openclaw_tokens, hermes_tokens, kiro_tokens, copilot_tokens, kimi_tokens,
      zcode_tokens, dsh_tokens, trae_cn_tokens, workbuddy_tokens, workbuddy_ai_tokens,
      antigravity_tokens, qoder_tokens, qoder_cn_tokens, codearts_tokens,
      agent2api_tokens, other_tokens, is_public, generated_at
    )
    SELECT
      s.period, s.from_day, s.to_day, s.user_id, s.device_id, COALESCE(s.device_label, ''),
      s.rank,
      CASE WHEN COALESCE(st.leaderboard_anonymous, false) THEN 'Anonymous' ELSE s.display_name END,
      CASE WHEN COALESCE(st.leaderboard_anonymous, false) THEN NULL ELSE s.avatar_url END,
      CASE WHEN COALESCE(st.leaderboard_anonymous, false) OR NOT COALESCE(st.show_github_url, false) THEN NULL ELSE COALESCE(st.github_url, s.github_url) END,
      s.total_tokens, s.estimated_cost_usd,
      s.input_tokens, s.output_tokens, s.cached_input_tokens, s.conversation_count, s.models,
      s.gpt_tokens, s.claude_tokens, s.gemini_tokens, s.cursor_tokens, s.opencode_tokens,
      s.openclaw_tokens, s.hermes_tokens, s.kiro_tokens, s.copilot_tokens, s.kimi_tokens,
      s.zcode_tokens, s.dsh_tokens, s.trae_cn_tokens, s.workbuddy_tokens, s.workbuddy_ai_tokens,
      s.antigravity_tokens, s.qoder_tokens, s.qoder_cn_tokens, s.codearts_tokens,
      s.agent2api_tokens, s.other_tokens,
      COALESCE(st.leaderboard_public, false),
      p_generated_at
    FROM public.tokentracker_leaderboard_snapshot_staging s
    JOIN auth.users au ON au.id = s.user_id
    LEFT JOIN public.tokentracker_user_settings st ON st.user_id = s.user_id
    LEFT JOIN public.tokentracker_devices dev ON s.is_device_row AND dev.id::text = s.device_id AND dev.user_id = s.user_id
    WHERE s.generation_id = p_generation_id
      AND COALESCE(s.total_tokens, 0) > 0
      AND NOT (s.user_id = ANY(COALESCE(p_blocked_user_ids, ARRAY[]::uuid[])))
      AND (
        NOT s.is_device_row
        OR (
          NOT COALESCE(st.leaderboard_anonymous, false)
          AND dev.id IS NOT NULL
          AND dev.revoked_at IS NULL
        )
      );

    IF to_regclass('public.tokentracker_leaderboard_anomaly_flags') IS NOT NULL THEN
      EXECUTE $excl$
        DELETE FROM public.tokentracker_leaderboard_snapshots s
        WHERE s.period = $1 AND s.from_day = $2 AND s.to_day = $3
          AND EXISTS (
            SELECT 1 FROM public.tokentracker_leaderboard_anomaly_flags f
            WHERE f.user_id = s.user_id AND f.status = 'auto_excluded'
          )
      $excl$ USING p_period, p_from_day, p_to_day;
    END IF;

    SELECT
      COUNT(*) FILTER (WHERE device_id = '')::integer,
      COUNT(*) FILTER (WHERE device_id <> '')::integer
    INTO v_published_acct, v_published_dev
    FROM public.tokentracker_leaderboard_snapshots
    WHERE period = p_period AND from_day = p_from_day AND to_day = p_to_day;
  END IF;

  INSERT INTO public.tokentracker_leaderboard_publish_watermarks (
    period, from_day, to_day, last_generated_at, last_read_seq, last_generation_id, published_at
  ) VALUES (
    p_period, p_from_day, p_to_day, p_generated_at, COALESCE(p_read_seq, 0), p_generation_id, clock_timestamp()
  )
  ON CONFLICT (period, from_day, to_day) DO UPDATE SET
    last_generated_at = EXCLUDED.last_generated_at,
    last_read_seq = EXCLUDED.last_read_seq,
    last_generation_id = EXCLUDED.last_generation_id,
    published_at = clock_timestamp();

  DELETE FROM public.tokentracker_leaderboard_snapshot_staging
  WHERE generation_id = p_generation_id
     OR staged_at < clock_timestamp() - interval '1 hour';

  RETURN jsonb_build_object(
    'published', true,
    'generation_id', p_generation_id,
    'account_rows', v_published_acct,
    'device_rows', v_published_dev,
    'epoch', v_current_epoch
  );
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_publish_snapshot_generation(
  uuid, text, date, date, timestamptz, integer, integer, text, bigint, uuid[]
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_publish_snapshot_generation(
  uuid, text, date, date, timestamptz, integer, integer, text, bigint, uuid[]
) TO service_role, project_admin;

-- ---------------------------------------------------------------------------
-- 2. C01 + C04: Transition-Guarded Epoch Triggers & Complete Path Coverage
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.leaderboard_epoch_ins_trig()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, pg_temp
AS $func$
BEGIN
  IF EXISTS (SELECT 1 FROM new_rows) THEN
    PERFORM public.leaderboard_touch_accounting_epoch();
  END IF;
  RETURN NULL;
END
$func$;

CREATE OR REPLACE FUNCTION public.leaderboard_epoch_del_trig()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, pg_temp
AS $func$
BEGIN
  IF EXISTS (SELECT 1 FROM old_rows) THEN
    PERFORM public.leaderboard_touch_accounting_epoch();
  END IF;
  RETURN NULL;
END
$func$;

CREATE OR REPLACE FUNCTION public.leaderboard_epoch_upd_trig()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, pg_temp
AS $func$
DECLARE
  v_ignore text[] := CASE
    WHEN TG_NARGS > 0 AND COALESCE(TG_ARGV[0], '') <> ''
      THEN string_to_array(TG_ARGV[0], ',')
    ELSE ARRAY[]::text[]
  END;
BEGIN
  IF EXISTS (
    (SELECT to_jsonb(n) - v_ignore FROM new_rows n
     EXCEPT ALL
     SELECT to_jsonb(o) - v_ignore FROM old_rows o)
    UNION ALL
    (SELECT to_jsonb(o) - v_ignore FROM old_rows o
     EXCEPT ALL
     SELECT to_jsonb(n) - v_ignore FROM new_rows n)
  ) THEN
    PERFORM public.leaderboard_touch_accounting_epoch();
  END IF;
  RETURN NULL;
END
$func$;

CREATE OR REPLACE FUNCTION public.leaderboard_epoch_archive_gen_trig()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, pg_temp
AS $func$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF EXISTS (SELECT 1 FROM new_rows n WHERE n.status = 'committed') THEN
      PERFORM public.leaderboard_touch_accounting_epoch();
    END IF;
  ELSIF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM old_rows o WHERE o.status = 'committed') THEN
      PERFORM public.leaderboard_touch_accounting_epoch();
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF EXISTS (
      (SELECT to_jsonb(n) - ARRAY['prepared_at'] FROM new_rows n WHERE n.status = 'committed'
       EXCEPT ALL
       SELECT to_jsonb(o) - ARRAY['prepared_at'] FROM old_rows o WHERE o.status = 'committed')
      UNION ALL
      (SELECT to_jsonb(o) - ARRAY['prepared_at'] FROM old_rows o WHERE o.status = 'committed'
       EXCEPT ALL
       SELECT to_jsonb(n) - ARRAY['prepared_at'] FROM new_rows n WHERE n.status = 'committed')
    ) THEN
      PERFORM public.leaderboard_touch_accounting_epoch();
    END IF;
  END IF;
  RETURN NULL;
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_epoch_ins_trig() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.leaderboard_epoch_del_trig() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.leaderboard_epoch_upd_trig() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.leaderboard_epoch_archive_gen_trig() FROM PUBLIC, anon, authenticated;

DO $w7_close_triggers$
DECLARE
  v_rec record;
  v_ign text;
BEGIN
  -- Remove step 49 unguarded statement triggers + irrelevant session telemetry trigger.
  DROP TRIGGER IF EXISTS tokentracker_hourly_w7_epoch_trig ON public.tokentracker_hourly;
  DROP TRIGGER IF EXISTS tokentracker_devices_w7_epoch_trig ON public.tokentracker_devices;
  DROP TRIGGER IF EXISTS tokentracker_device_machine_w7_epoch_trig ON public.tokentracker_device_machine;
  DROP TRIGGER IF EXISTS tokentracker_user_settings_w7_epoch_dml ON public.tokentracker_user_settings;
  DROP TRIGGER IF EXISTS tokentracker_user_settings_w7_epoch_upd ON public.tokentracker_user_settings;
  DROP TRIGGER IF EXISTS tokentracker_user_profiles_w7_epoch_trig ON public.tokentracker_user_profiles;

  IF to_regclass('public.tokentracker_account_trae_evidence') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS tokentracker_trae_evidence_w7_epoch_trig ON public.tokentracker_account_trae_evidence';
  END IF;
  IF to_regclass('public.tokentracker_leaderboard_rollup_meta_v2') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS tokentracker_rollup_meta_w7_epoch_trig ON public.tokentracker_leaderboard_rollup_meta_v2';
  END IF;
  IF to_regclass('public.tokentracker_leaderboard_pricing_meta_v1') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS tokentracker_pricing_meta_w7_epoch_trig ON public.tokentracker_leaderboard_pricing_meta_v1';
  END IF;
  IF to_regclass('public.tokentracker_usage_archive_manifest') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS tokentracker_archive_manifest_w7_epoch_trig ON public.tokentracker_usage_archive_manifest';
  END IF;
  IF to_regclass('public.tokentracker_usage_archive_generations') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS tokentracker_archive_generations_w7_epoch_trig ON public.tokentracker_usage_archive_generations';
  END IF;
  IF to_regclass('public.tokentracker_leaderboard_anomaly_flags') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS tokentracker_anomaly_flags_w7_epoch_trig ON public.tokentracker_leaderboard_anomaly_flags';
  END IF;
  IF to_regclass('public.tokentracker_account_session_states') IS NOT NULL THEN
    -- Telemetry heartbeats on session_states are not read by canonical leaderboard or account pricing.
    EXECUTE 'DROP TRIGGER IF EXISTS tokentracker_sessions_w7_epoch_trig ON public.tokentracker_account_session_states';
  END IF;

  FOR v_rec IN
    SELECT * FROM (VALUES
      ('public.tokentracker_hourly', 'tokentracker_hourly_w7c_epoch', 'updated_at,created_at,archive_revision'),
      ('public.tokentracker_devices', 'tokentracker_devices_w7c_epoch', 'platform,machine_id,name_customized,default_device_name,created_at,last_seen_at,updated_at'),
      ('public.tokentracker_device_machine', 'tokentracker_device_machine_w7c_epoch', ''),
      ('public.tokentracker_user_settings', 'tokentracker_user_settings_w7c_epoch', 'updated_at'),
      ('public.tokentracker_user_profiles', 'tokentracker_user_profiles_w7c_epoch', 'updated_at'),
      ('public.tokentracker_account_trae_evidence', 'tokentracker_trae_evidence_w7c_epoch', 'updated_at,created_at'),
      ('public.tokentracker_leaderboard_rollup_meta_v2', 'tokentracker_rollup_meta_w7c_epoch', 'rebuilt_at,updated_at'),
      ('public.tokentracker_leaderboard_rollup_daily_v2', 'tokentracker_rollup_daily_w7c_epoch', ''),
      ('public.tokentracker_leaderboard_rollup_total_v2', 'tokentracker_rollup_total_w7c_epoch', ''),
      ('public.tokentracker_leaderboard_pricing_meta_v1', 'tokentracker_pricing_meta_w7c_epoch', 'rebuilt_at,updated_at'),
      ('public.tokentracker_leaderboard_pricing_daily_v1', 'tokentracker_pricing_daily_w7c_epoch', 'updated_at,created_at'),
      ('public.tokentracker_leaderboard_pricing_user_days_v1', 'tokentracker_pricing_user_days_w7c_epoch', 'updated_at'),
      ('public.tokentracker_usage_archive_manifest', 'tokentracker_archive_manifest_w7c_epoch', ''),
      ('public.tokentracker_leaderboard_anomaly_flags', 'tokentracker_anomaly_flags_w7c_epoch', 'updated_at,created_at'),
      ('public.tokentracker_agent2api_antigravity_model_aliases', 'tokentracker_a2a_aliases_w7c_epoch', '')
    ) AS t(tbl, prefix, ignore_cols)
  LOOP
    IF to_regclass(v_rec.tbl) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS %I ON %s', v_rec.prefix || '_ins', v_rec.tbl);
      EXECUTE format('DROP TRIGGER IF EXISTS %I ON %s', v_rec.prefix || '_upd', v_rec.tbl);
      EXECUTE format('DROP TRIGGER IF EXISTS %I ON %s', v_rec.prefix || '_del', v_rec.tbl);
      EXECUTE format('DROP TRIGGER IF EXISTS %I ON %s', v_rec.prefix || '_trunc', v_rec.tbl);

      EXECUTE format(
        'CREATE TRIGGER %I AFTER INSERT ON %s REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.leaderboard_epoch_ins_trig()',
        v_rec.prefix || '_ins', v_rec.tbl
      );
      v_ign := quote_literal(v_rec.ignore_cols);
      EXECUTE format(
        'CREATE TRIGGER %I AFTER UPDATE ON %s REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.leaderboard_epoch_upd_trig(%s)',
        v_rec.prefix || '_upd', v_rec.tbl, v_ign
      );
      EXECUTE format(
        'CREATE TRIGGER %I AFTER DELETE ON %s REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION public.leaderboard_epoch_del_trig()',
        v_rec.prefix || '_del', v_rec.tbl
      );
      EXECUTE format(
        'CREATE TRIGGER %I AFTER TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION public.leaderboard_bump_accounting_epoch()',
        v_rec.prefix || '_trunc', v_rec.tbl
      );
    END IF;
  END LOOP;

  IF to_regclass('public.tokentracker_usage_archive_generations') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS tokentracker_archive_gen_w7c_epoch_ins ON public.tokentracker_usage_archive_generations;
    DROP TRIGGER IF EXISTS tokentracker_archive_gen_w7c_epoch_upd ON public.tokentracker_usage_archive_generations;
    DROP TRIGGER IF EXISTS tokentracker_archive_gen_w7c_epoch_del ON public.tokentracker_usage_archive_generations;
    DROP TRIGGER IF EXISTS tokentracker_archive_gen_w7c_epoch_trunc ON public.tokentracker_usage_archive_generations;

    CREATE TRIGGER tokentracker_archive_gen_w7c_epoch_ins
      AFTER INSERT ON public.tokentracker_usage_archive_generations
      REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT
      EXECUTE FUNCTION public.leaderboard_epoch_archive_gen_trig();
    CREATE TRIGGER tokentracker_archive_gen_w7c_epoch_upd
      AFTER UPDATE ON public.tokentracker_usage_archive_generations
      REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT
      EXECUTE FUNCTION public.leaderboard_epoch_archive_gen_trig();
    CREATE TRIGGER tokentracker_archive_gen_w7c_epoch_del
      AFTER DELETE ON public.tokentracker_usage_archive_generations
      REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT
      EXECUTE FUNCTION public.leaderboard_epoch_archive_gen_trig();
    CREATE TRIGGER tokentracker_archive_gen_w7c_epoch_trunc
      AFTER TRUNCATE ON public.tokentracker_usage_archive_generations
      FOR EACH STATEMENT
      EXECUTE FUNCTION public.leaderboard_bump_accounting_epoch();
  END IF;

  -- Direct auth.users deletion lock barrier BEFORE FK cascades can touch snapshots.
  BEGIN
    DROP TRIGGER IF EXISTS tokentracker_auth_users_w7c_epoch_bef_del ON auth.users;
    CREATE TRIGGER tokentracker_auth_users_w7c_epoch_bef_del
      BEFORE DELETE OR TRUNCATE ON auth.users
      FOR EACH STATEMENT EXECUTE FUNCTION public.leaderboard_bump_accounting_epoch();
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END $w7_close_triggers$;

-- ---------------------------------------------------------------------------
-- 3. C01 Lock Order Hardening for User Erasure & Device Reset
-- ---------------------------------------------------------------------------
DO $erase_w7c$ BEGIN
  IF to_regprocedure('public.cloud_erase_user_usage(uuid,uuid,uuid)') IS NOT NULL
     AND to_regclass('public.tokentracker_cloud_erase_operations') IS NOT NULL
     AND to_regclass('public.tokentracker_cloud_archive_tasks') IS NOT NULL THEN
    EXECUTE $sql$
      CREATE OR REPLACE FUNCTION public.cloud_erase_user_usage(
        p_operation uuid,
        p_user_id uuid,
        p_confirmation uuid
      ) RETURNS jsonb
      LANGUAGE plpgsql SECURITY DEFINER
      SET search_path TO public, pg_temp
      SET statement_timeout TO '60s'
      AS $inner$
      DECLARE
        v_hot integer := 0;
        v_sessions integer := 0;
        v_cold integer := 0;
        v_days integer := 0;
        v_pricing_days integer := 0;
        v_snap_rows integer := 0;
        v_table text;
        v_deleted integer;
        v_derived jsonb := '{}'::jsonb;
        v_affected_days date[];
        v_d date;
        v_result jsonb;
        v_user_lock bigint;
      BEGIN
        IF p_operation IS NULL OR p_user_id IS NULL OR p_confirmation IS DISTINCT FROM p_user_id THEN
          RAISE EXCEPTION 'explicit per-user confirmation required to erase usage';
        END IF;

        PERFORM pg_advisory_xact_lock(hashtextextended(p_operation::text || ':erase-usage', 0));
        PERFORM pg_advisory_xact_lock(hashtextextended('pricing-erase:' || p_user_id::text, 0));

        SELECT result INTO v_result
        FROM public.tokentracker_cloud_erase_operations
        WHERE operation_id = p_operation;
        IF FOUND THEN
          RETURN v_result || jsonb_build_object('replayed', true);
        END IF;

        IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_user_id) THEN
          RAISE EXCEPTION 'user does not exist';
        END IF;

        IF to_regprocedure('public.cloud_usage_lock_ids(uuid,date)') IS NOT NULL THEN
          SELECT (SELECT lock_id FROM public.cloud_usage_lock_ids(p_user_id, NULL) LIMIT 1)
          INTO v_user_lock;
          PERFORM pg_advisory_xact_lock(v_user_lock);
        END IF;

        SELECT ARRAY(
          SELECT DISTINCT d FROM (
            SELECT (hour_start AT TIME ZONE 'UTC')::date AS d
            FROM public.tokentracker_hourly WHERE user_id = p_user_id
            UNION
            SELECT day AS d FROM public.tokentracker_usage_archive_manifest WHERE user_id = p_user_id
            UNION
            SELECT day AS d FROM public.tokentracker_leaderboard_pricing_daily_v1 WHERE user_id = p_user_id
            UNION
            SELECT day AS d FROM public.tokentracker_leaderboard_pricing_user_days_v1 WHERE user_id = p_user_id
          ) all_days
          ORDER BY d ASC
        ) INTO v_affected_days;

        IF v_affected_days IS NOT NULL AND cardinality(v_affected_days) > 0 THEN
          FOREACH v_d IN ARRAY v_affected_days LOOP
            PERFORM pg_advisory_xact_lock(hashtextextended('pricing-rebuild:' || v_d::text, 0));
          END LOOP;
        END IF;

        -- C01 lock hierarchy: acquire epoch slot BEFORE touching staging/snapshots
        -- so erase and atomic publish never invert lock order.
        PERFORM public.leaderboard_touch_accounting_epoch();
        PERFORM set_config('tokentracker.erasing_user_id', p_user_id::text, true);

        UPDATE public.tokentracker_cloud_archive_tasks
        SET status = 'cancelled', updated_at = clock_timestamp()
        WHERE user_id = p_user_id AND status IN ('queued', 'leased');

        DELETE FROM public.tokentracker_usage_archive_manifest WHERE user_id = p_user_id;
        GET DIAGNOSTICS v_cold = ROW_COUNT;

        DELETE FROM public.tokentracker_usage_archive_generations WHERE user_id = p_user_id;
        DELETE FROM public.tokentracker_usage_archive_batches WHERE user_id = p_user_id;

        DELETE FROM public.tokentracker_hourly WHERE user_id = p_user_id;
        GET DIAGNOSTICS v_hot = ROW_COUNT;

        DELETE FROM public.tokentracker_account_session_states WHERE user_id = p_user_id;
        GET DIAGNOSTICS v_sessions = ROW_COUNT;

        DELETE FROM public.tokentracker_usage_dirty_days WHERE user_id = p_user_id;

        DELETE FROM public.tokentracker_leaderboard_pricing_daily_v1 WHERE user_id = p_user_id;
        GET DIAGNOSTICS v_pricing_days = ROW_COUNT;

        DELETE FROM public.tokentracker_leaderboard_pricing_user_days_v1 WHERE user_id = p_user_id;

        IF to_regclass('public.tokentracker_leaderboard_snapshot_staging') IS NOT NULL THEN
          DELETE FROM public.tokentracker_leaderboard_snapshot_staging WHERE user_id = p_user_id;
        END IF;

        IF to_regclass('public.tokentracker_leaderboard_snapshots') IS NOT NULL THEN
          DELETE FROM public.tokentracker_leaderboard_snapshots WHERE user_id = p_user_id;
          GET DIAGNOSTICS v_snap_rows = ROW_COUNT;
        END IF;

        DELETE FROM public.tokentracker_account_usage_cache
        WHERE split_part(cache_key, chr(31), 2) = p_user_id::text;

        IF to_regclass('public.tokentracker_account_trae_evidence') IS NOT NULL THEN
          EXECUTE 'DELETE FROM public.tokentracker_account_trae_evidence WHERE user_id = $1'
            USING p_user_id;
        END IF;

        DELETE FROM public.tokentracker_leaderboard_rollup_daily_v2 WHERE user_id = p_user_id;
        GET DIAGNOSTICS v_days = ROW_COUNT;

        FOREACH v_table IN ARRAY ARRAY[
          'tokentracker_leaderboard_rollup_total_v2',
          'tokentracker_leaderboard_snapshots'
        ] LOOP
          IF to_regclass('public.' || v_table) IS NOT NULL THEN
            EXECUTE format('DELETE FROM public.%I WHERE user_id = $1', v_table) USING p_user_id;
            GET DIAGNOSTICS v_deleted = ROW_COUNT;
            v_derived := v_derived || jsonb_build_object(
              v_table,
              CASE WHEN v_table = 'tokentracker_leaderboard_snapshots' THEN v_snap_rows ELSE v_deleted END
            );
          END IF;
        END LOOP;

        IF v_affected_days IS NOT NULL AND cardinality(v_affected_days) > 0 THEN
          FOREACH v_d IN ARRAY v_affected_days LOOP
            UPDATE public.tokentracker_leaderboard_pricing_meta_v1 m
            SET row_count = (
                  SELECT COUNT(*)::integer FROM public.tokentracker_leaderboard_pricing_daily_v1 p WHERE p.day = v_d
                ),
                coverage_status = CASE
                  WHEN EXISTS (SELECT 1 FROM public.tokentracker_leaderboard_pricing_daily_v1 p WHERE p.day = v_d)
                    THEN CASE WHEN m.coverage_status = 'incomplete' THEN 'incomplete' ELSE 'complete' END
                  WHEN EXISTS (SELECT 1 FROM public.tokentracker_leaderboard_rollup_daily_v2 r WHERE r.day = v_d)
                    THEN 'incomplete'
                  ELSE 'canonical_empty'
                END,
                delete_observed = EXISTS (
                  SELECT 1 FROM public.tokentracker_leaderboard_pricing_user_days_v1 ud
                  WHERE ud.day = v_d AND ud.delete_observed
                ),
                needs_rollup_sync = false,
                rebuilt_at = clock_timestamp()
            WHERE m.day = v_d;
          END LOOP;
        END IF;

        v_result := jsonb_build_object(
          'erased_user', p_user_id,
          'deleted_hot_rows', v_hot,
          'deleted_sessions', v_sessions,
          'deleted_cold_days', v_cold,
          'deleted_public_daily_rows', v_days,
          'deleted_pricing_daily_rows', v_pricing_days,
          'deleted_derived_rows', v_derived,
          'auth_preserved', true
        );
        INSERT INTO public.tokentracker_cloud_erase_operations(operation_id, user_id, result)
        VALUES (p_operation, p_user_id, v_result);

        PERFORM set_config('tokentracker.erasing_user_id', '', true);
        RETURN v_result;
      END
      $inner$;
    $sql$;
  END IF;
END $erase_w7c$;

DO $reset_w7c$ BEGIN
  IF to_regprocedure('public.cloud_reset_device_usage(uuid,text,uuid,uuid)') IS NOT NULL THEN
    EXECUTE $sql$
      CREATE OR REPLACE FUNCTION public.cloud_reset_device_usage(
        p_user_id uuid, p_environment text, p_device_id uuid, p_operation_id uuid
      ) RETURNS jsonb
      LANGUAGE plpgsql
      SET search_path TO public, pg_temp
      AS $inner$
      DECLARE
        v_operation public.tokentracker_cloud_usage_resets%ROWTYPE;
        v_slot uuid; v_devices uuid[]; v_days date[]; v_removed bigint; v_now timestamptz;
        v_d date;
      BEGIN
        IF p_user_id IS NULL OR p_device_id IS NULL OR p_operation_id IS NULL
          OR p_environment IS NULL OR p_environment NOT IN ('live','sandbox') THEN
          RETURN jsonb_build_object('ok',false,'code','cloud_usage_reset_invalid_request','status',400);
        END IF;
        PERFORM pg_advisory_xact_lock(hashtextextended(p_operation_id::text||':cloud-usage-reset',0));
        PERFORM pg_advisory_xact_lock(hashtextextended(p_user_id::text||':'||p_environment,0));
        PERFORM pg_advisory_xact_lock(hashtextextended(p_user_id::text||':cloud-device',0));

        SELECT * INTO v_operation FROM public.tokentracker_cloud_usage_resets WHERE operation_id=p_operation_id;
        IF FOUND THEN
          IF v_operation.user_id<>p_user_id OR v_operation.environment<>p_environment OR v_operation.device_id<>p_device_id THEN
            RETURN jsonb_build_object('ok',false,'code','cloud_usage_reset_operation_conflict','status',409);
          END IF;
          RETURN jsonb_build_object('ok',true,'operation_id',p_operation_id,'device_id',p_device_id,
            'machine_id',v_operation.machine_id,'removed_rows',v_operation.removed_rows,'status',v_operation.status);
        END IF;
        IF NOT EXISTS(SELECT 1 FROM public.tokentracker_devices WHERE id=p_device_id AND user_id=p_user_id AND revoked_at IS NULL) THEN
          RETURN jsonb_build_object('ok',false,'code','cloud_device_not_found','status',404);
        END IF;
        IF to_regclass('public.tokentracker_usage_archive_manifest') IS NOT NULL
          OR to_regclass('public.tokentracker_usage_archive_generations') IS NOT NULL THEN
          RETURN jsonb_build_object('ok',false,'code','cloud_usage_reset_archive_unsupported','status',409);
        END IF;
        IF (SELECT count(DISTINCT tgfoid) FROM pg_trigger
            WHERE tgrelid='public.tokentracker_leaderboard_rollup_daily_v2'::regclass AND tgenabled IN ('O','A')
              AND tgfoid IN ('public.leaderboard_rollup_total_v2_after_insert()'::regprocedure,
                'public.leaderboard_rollup_total_v2_after_delete()'::regprocedure,
                'public.leaderboard_rollup_total_v2_after_update()'::regprocedure))<>3 THEN
          RETURN jsonb_build_object('ok',false,'code','cloud_usage_reset_rollup_unavailable','status',503);
        END IF;
        IF NOT EXISTS(SELECT 1 FROM public.tokentracker_leaderboard_rollup_meta_v2 WHERE id=1 AND through IS NOT NULL) THEN
          RETURN jsonb_build_object('ok',false,'code','cloud_usage_reset_rollup_unavailable','status',503);
        END IF;

        SELECT a.machine_id INTO v_slot FROM public.tokentracker_cloud_machine_aliases a
          WHERE a.user_id=p_user_id AND a.environment=p_environment AND a.kind='device' AND a.alias=p_device_id::text;
        IF v_slot IS NULL THEN
          RETURN jsonb_build_object('ok',false,'code','cloud_device_not_found','status',404);
        END IF;
        SELECT array_agg(DISTINCT d.id) INTO v_devices FROM public.tokentracker_cloud_machine_aliases a
          JOIN public.tokentracker_devices d ON d.id::text=a.alias AND d.user_id=a.user_id
          WHERE a.user_id=p_user_id AND a.environment=p_environment AND a.kind='device' AND a.machine_id=v_slot;
        IF v_devices IS NULL OR NOT (p_device_id=ANY(v_devices)) THEN
          RETURN jsonb_build_object('ok',false,'code','cloud_device_not_found','status',404);
        END IF;
        IF EXISTS(SELECT 1 FROM public.tokentracker_device_tokens WHERE user_id=p_user_id
          AND device_id=ANY(v_devices) AND cloud_environment IS DISTINCT FROM p_environment) THEN
          RETURN jsonb_build_object('ok',false,'code','cloud_usage_reset_environment_conflict','status',409);
        END IF;

        SELECT COALESCE(array_agg(DISTINCT (hour_start AT TIME ZONE 'UTC')::date ORDER BY (hour_start AT TIME ZONE 'UTC')::date), '{}'::date[])
        INTO v_days FROM public.tokentracker_hourly WHERE user_id=p_user_id AND device_id=ANY(v_devices);

        IF v_days IS NOT NULL AND cardinality(v_days) > 0 THEN
          FOREACH v_d IN ARRAY v_days LOOP
            PERFORM pg_advisory_xact_lock(hashtextextended('pricing-rebuild:' || v_d::text, 0));
          END LOOP;
        END IF;

        -- C01 lock hierarchy: acquire epoch slot BEFORE touching staging/snapshots.
        PERFORM public.leaderboard_touch_accounting_epoch();
        PERFORM set_config('tokentracker.resetting_user_id', p_user_id::text, true);

        v_now:=clock_timestamp();
        UPDATE public.tokentracker_device_tokens SET revoked_at=v_now
          WHERE user_id=p_user_id AND cloud_environment=p_environment AND device_id=ANY(v_devices) AND revoked_at IS NULL;
        DELETE FROM public.tokentracker_hourly WHERE user_id=p_user_id AND device_id=ANY(v_devices);
        GET DIAGNOSTICS v_removed=ROW_COUNT;

        UPDATE public.tokentracker_cloud_machines SET last_upload_at=NULL,upload_window_until=NULL,
          upload_token_id=NULL,upload_id=NULL,upload_batch_count=0
          WHERE id=v_slot AND user_id=p_user_id AND environment=p_environment;

        INSERT INTO public.tokentracker_cloud_usage_resets(operation_id,user_id,environment,device_id,machine_id,
          device_ids,affected_days,removed_rows,reset_at)
          VALUES(p_operation_id,p_user_id,p_environment,p_device_id,v_slot,v_devices,v_days,v_removed,v_now);

        IF to_regclass('public.tokentracker_leaderboard_snapshot_staging') IS NOT NULL THEN
          DELETE FROM public.tokentracker_leaderboard_snapshot_staging
          WHERE user_id = p_user_id;
        END IF;
        IF to_regclass('public.tokentracker_leaderboard_snapshots') IS NOT NULL THEN
          DELETE FROM public.tokentracker_leaderboard_snapshots
          WHERE user_id = p_user_id AND device_id = ANY(SELECT id::text FROM unnest(v_devices) id);
        END IF;

        PERFORM public.cloud_rebuild_device_usage_derived(p_user_id,v_days);

        IF v_days IS NOT NULL AND cardinality(v_days) > 0 THEN
          DELETE FROM public.tokentracker_leaderboard_pricing_user_days_v1
          WHERE user_id = p_user_id AND day = ANY(v_days);
          IF to_regprocedure('public.leaderboard_pricing_daily_rebuild_v1(date,date)') IS NOT NULL THEN
            FOREACH v_d IN ARRAY v_days LOOP
              PERFORM set_config('tokentracker.in_pricing_rebuild', '1', true);
              PERFORM public.leaderboard_pricing_daily_rebuild_v1(v_d, v_d + 1);
              PERFORM set_config('tokentracker.in_pricing_rebuild', '0', true);
            END LOOP;
          END IF;
        END IF;

        PERFORM set_config('tokentracker.resetting_user_id', '', true);

        RETURN jsonb_build_object('ok',true,'operation_id',p_operation_id,'device_id',p_device_id,
          'machine_id',v_slot,'removed_rows',v_removed,'status','reset');
      END
      $inner$;
    $sql$;
  END IF;
END $reset_w7c$;

-- ---------------------------------------------------------------------------
-- 4. C03: Partitioned Account vs Cluster vs Unowned Canonical Reads
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.account_usage_canonical_rows_scoped(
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
$func$;

REVOKE ALL ON FUNCTION public.account_usage_canonical_rows_scoped(uuid, uuid[], timestamptz, timestamptz, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_usage_canonical_rows_scoped(uuid, uuid[], timestamptz, timestamptz, text) TO project_admin, service_role;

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
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO public, pg_temp
SET statement_timeout TO '25s'
AS $func$
  SELECT * FROM public.account_usage_canonical_rows_scoped(p_user_id, p_device_ids, p_from, p_to, 'none');
$func$;

REVOKE ALL ON FUNCTION public.account_usage_canonical_rows(uuid, uuid[], timestamptz, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_usage_canonical_rows(uuid, uuid[], timestamptz, timestamptz) TO project_admin, service_role;

CREATE OR REPLACE FUNCTION public.account_usage_grouped_scoped(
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
    SELECT * FROM public.account_usage_canonical_rows_scoped(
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

REVOKE ALL ON FUNCTION public.account_usage_grouped_scoped(uuid, uuid[], timestamptz, timestamptz, text, text, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_usage_grouped_scoped(uuid, uuid[], timestamptz, timestamptz, text, text, integer, text) TO project_admin;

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
    ELSE public.account_usage_grouped_scoped(
      p_user_id, selected_ids, p_from, p_to, p_trunc, p_tz, p_offset_min,
      CASE WHEN p_device_id IS NULL THEN 'include' ELSE 'none' END
    )
  END
  FROM scoped
$func$;

REVOKE ALL ON FUNCTION public.account_usage_grouped_v2(uuid, uuid, timestamptz, timestamptz, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_usage_grouped_v2(uuid, uuid, timestamptz, timestamptz, text, text, integer) TO project_admin;

CREATE OR REPLACE FUNCTION public.account_pricing_payload_from_rows(
  p_rows jsonb,
  p_tz text DEFAULT NULL,
  p_offset_min integer DEFAULT NULL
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
  ), h AS (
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
      COALESCE((e->>'cache_observed_input_tokens')::bigint, 0) AS cache_observed_input_tokens,
      COALESCE((e->>'total_cost_usd')::numeric, 0) AS total_cost_usd,
      COALESCE((e->>'conversations')::bigint, 0) AS conversations
    FROM jsonb_array_elements(COALESCE(p_rows, '[]'::jsonb)) e
  ), c AS (
    SELECT h.*,
      public.account_pricing_tier(h.model, h.hour_start) AS pricing_tier,
      to_char(date_trunc('day',
        CASE WHEN tzr.tz IS NOT NULL THEN h.hour_start AT TIME ZONE tzr.tz
             WHEN p_offset_min IS NOT NULL
               THEN (h.hour_start AT TIME ZONE 'UTC') + make_interval(mins => p_offset_min)
             ELSE h.hour_start AT TIME ZONE 'UTC' END), 'YYYY-MM-DD') AS bucket,
      CASE
        WHEN h.cache_observed_input_tokens >=
          0.5 * (h.input_tokens + h.cached_input_tokens + h.cache_creation_input_tokens)
        THEN 'measured' ELSE 'unmeasured'
      END AS fold_class,
      CASE
        WHEN (h.input_tokens + h.cached_input_tokens + h.cache_creation_input_tokens) <= 0
          OR h.cache_observed_input_tokens >=
             0.5 * (h.input_tokens + h.cached_input_tokens + h.cache_creation_input_tokens)
        THEN 0
        ELSE GREATEST(0, LEAST(
          (h.input_tokens + h.cached_input_tokens + h.cache_creation_input_tokens)
            - h.cache_observed_input_tokens,
          h.input_tokens
        ))
      END AS eligible_fold_input_tokens
    FROM h CROSS JOIN tzr
  ), dims AS (
    SELECT bucket, source, model, pricing_tier,
      SUM(total_tokens)::bigint AS total_tokens,
      SUM(input_tokens)::bigint AS input_tokens,
      SUM(output_tokens)::bigint AS output_tokens,
      SUM(cached_input_tokens)::bigint AS cached_input_tokens,
      SUM(cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
      SUM(reasoning_output_tokens)::bigint AS reasoning_output_tokens,
      SUM(cache_observed_input_tokens)::bigint AS cache_observed_input_tokens,
      SUM(total_cost_usd) AS total_cost_usd,
      SUM(conversations)::bigint AS conversations
    FROM c
    GROUP BY bucket, source, model, pricing_tier
  ), comp AS (
    SELECT bucket, source, model, pricing_tier, fold_class,
      SUM(total_tokens)::bigint AS total_tokens,
      SUM(input_tokens)::bigint AS input_tokens,
      SUM(output_tokens)::bigint AS output_tokens,
      SUM(cached_input_tokens)::bigint AS cached_input_tokens,
      SUM(cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
      SUM(reasoning_output_tokens)::bigint AS reasoning_output_tokens,
      SUM(cache_observed_input_tokens)::bigint AS cache_observed_input_tokens,
      SUM(eligible_fold_input_tokens)::bigint AS eligible_fold_input_tokens,
      SUM(total_cost_usd) AS total_cost_usd,
      SUM(conversations)::bigint AS conversations
    FROM c
    WHERE source IN ('trae', 'trae-cn') AND total_tokens > 0
    GROUP BY bucket, source, model, pricing_tier, fold_class
  ), rep AS (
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
    FROM c
    WHERE lower(source) IN ('grok', 'cline', 'qoder') AND total_tokens > 0
    GROUP BY bucket, source, model, pricing_tier
  )
  SELECT jsonb_build_object(
    'dims', COALESCE((SELECT jsonb_agg(to_jsonb(d) ORDER BY bucket, source, model, pricing_tier) FROM dims d), '[]'::jsonb),
    'components', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY bucket, source, model, pricing_tier, fold_class) FROM comp x), '[]'::jsonb),
    'reported', COALESCE((SELECT jsonb_agg(to_jsonb(r) ORDER BY bucket, source, model, pricing_tier) FROM rep r), '[]'::jsonb)
  )
$func$;

REVOKE ALL ON FUNCTION public.account_pricing_payload_from_rows(jsonb, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_pricing_payload_from_rows(jsonb, text, integer) TO project_admin, service_role;

CREATE OR REPLACE FUNCTION public.account_cluster_pricing_payload(
  p_user_id uuid,
  p_cluster_id text,
  p_from timestamptz,
  p_to timestamptz,
  p_tz text DEFAULT NULL,
  p_offset_min integer DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path TO public, pg_temp
SET statement_timeout TO '15s'
AS $func$
DECLARE
  v_device_ids uuid[];
  v_rows jsonb;
BEGIN
  IF coalesce(current_setting('request.jwt.claim.role', true), '') IN ('authenticated', 'anon')
     AND auth.uid() IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'account cluster pricing is owner-scoped';
  END IF;

  v_device_ids := public.account_usage_cluster_scope(p_user_id, p_cluster_id);
  IF v_device_ids IS NULL OR cardinality(v_device_ids) = 0 THEN
    RAISE EXCEPTION 'cluster does not belong to the requested active account';
  END IF;

  SELECT COALESCE(jsonb_agg(to_jsonb(r)), '[]'::jsonb)
  INTO v_rows
  FROM public.account_usage_canonical_rows_scoped(p_user_id, v_device_ids, p_from, p_to, 'none') r;

  RETURN public.account_pricing_payload_from_rows(v_rows, p_tz, p_offset_min);
END
$func$;

REVOKE ALL ON FUNCTION public.account_cluster_pricing_payload(uuid, text, timestamptz, timestamptz, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_cluster_pricing_payload(uuid, text, timestamptz, timestamptz, text, integer) TO project_admin, service_role;

CREATE OR REPLACE FUNCTION public.account_unowned_pricing_payload(
  p_user_id uuid,
  p_from timestamptz,
  p_to timestamptz,
  p_tz text DEFAULT NULL,
  p_offset_min integer DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path TO public, pg_temp
SET statement_timeout TO '15s'
AS $func$
DECLARE
  v_rows jsonb;
BEGIN
  IF coalesce(current_setting('request.jwt.claim.role', true), '') IN ('authenticated', 'anon')
     AND auth.uid() IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'account unowned pricing is owner-scoped';
  END IF;

  SELECT COALESCE(jsonb_agg(to_jsonb(r)), '[]'::jsonb)
  INTO v_rows
  FROM public.account_usage_canonical_rows_scoped(p_user_id, ARRAY[]::uuid[], p_from, p_to, 'only') r;

  RETURN public.account_pricing_payload_from_rows(v_rows, p_tz, p_offset_min);
END
$func$;

REVOKE ALL ON FUNCTION public.account_unowned_pricing_payload(uuid, timestamptz, timestamptz, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_unowned_pricing_payload(uuid, timestamptz, timestamptz, text, integer) TO project_admin, service_role;
