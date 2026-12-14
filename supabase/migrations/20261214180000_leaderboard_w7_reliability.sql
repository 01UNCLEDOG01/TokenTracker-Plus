-- TT-LB-02 W7: Integrated reliability governance solving P0-A (cross-RPC read
-- consistency), P0-B (atomic snapshot publish), L02 (self-host canonical +
-- cluster pricing parity), and W7-D (per-user revision/loss isolation, per-key
-- archive deletion proof, and erase/reset concurrency protection).
--
-- Leaves step 38 and earlier migrations untouched with intact checksums.

-- ---------------------------------------------------------------------------
-- 1. W7-A: Striped Monotonic Accounting Epoch & Read Sequence
-- ---------------------------------------------------------------------------
CREATE SEQUENCE IF NOT EXISTS public.tokentracker_accounting_epoch_seq;
CREATE SEQUENCE IF NOT EXISTS public.tokentracker_leaderboard_read_seq;

CREATE TABLE IF NOT EXISTS public.tokentracker_accounting_epoch_slots (
  slot integer PRIMARY KEY,
  rev bigint NOT NULL DEFAULT 0
);

INSERT INTO public.tokentracker_accounting_epoch_slots (slot, rev)
SELECT s, 0
FROM generate_series(0, 63) s
ON CONFLICT (slot) DO NOTHING;

ALTER TABLE public.tokentracker_accounting_epoch_slots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tokentracker_accounting_epoch_slots FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.tokentracker_accounting_epoch_slots TO service_role, project_admin;
REVOKE ALL ON SEQUENCE public.tokentracker_accounting_epoch_seq FROM PUBLIC, anon, authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.tokentracker_accounting_epoch_seq TO service_role, project_admin;
REVOKE ALL ON SEQUENCE public.tokentracker_leaderboard_read_seq FROM PUBLIC, anon, authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.tokentracker_leaderboard_read_seq TO service_role, project_admin;

CREATE OR REPLACE FUNCTION public.leaderboard_bump_accounting_epoch()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, pg_temp
AS $func$
BEGIN
  UPDATE public.tokentracker_accounting_epoch_slots
  SET rev = nextval('public.tokentracker_accounting_epoch_seq')
  WHERE slot = (abs(pg_backend_pid()) % 64);
  RETURN NULL;
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_bump_accounting_epoch() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.leaderboard_read_version_token(
  p_include_seq boolean DEFAULT false
) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path TO public, pg_temp
SET statement_timeout TO '5s'
AS $func$
  SELECT jsonb_build_object(
    'epoch', COALESCE((SELECT md5(string_agg(rev::text, ',' ORDER BY slot)) FROM public.tokentracker_accounting_epoch_slots), ''),
    'read_seq', CASE WHEN p_include_seq THEN nextval('public.tokentracker_leaderboard_read_seq') ELSE NULL END
  )
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_read_version_token(boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_read_version_token(boolean) TO service_role, project_admin;

-- Attach lightweight statement triggers across every table that can alter
-- leaderboard aggregates, costs, device ownership, privacy, or archives.
DROP TRIGGER IF EXISTS tokentracker_hourly_w7_epoch_trig ON public.tokentracker_hourly;
CREATE TRIGGER tokentracker_hourly_w7_epoch_trig
  AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.tokentracker_hourly
  FOR EACH STATEMENT EXECUTE FUNCTION public.leaderboard_bump_accounting_epoch();

DROP TRIGGER IF EXISTS tokentracker_devices_w7_epoch_trig ON public.tokentracker_devices;
CREATE TRIGGER tokentracker_devices_w7_epoch_trig
  AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.tokentracker_devices
  FOR EACH STATEMENT EXECUTE FUNCTION public.leaderboard_bump_accounting_epoch();

DROP TRIGGER IF EXISTS tokentracker_device_machine_w7_epoch_trig ON public.tokentracker_device_machine;
CREATE TRIGGER tokentracker_device_machine_w7_epoch_trig
  AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.tokentracker_device_machine
  FOR EACH STATEMENT EXECUTE FUNCTION public.leaderboard_bump_accounting_epoch();

DROP TRIGGER IF EXISTS tokentracker_user_settings_w7_epoch_dml ON public.tokentracker_user_settings;
CREATE TRIGGER tokentracker_user_settings_w7_epoch_dml
  AFTER INSERT OR DELETE OR TRUNCATE ON public.tokentracker_user_settings
  FOR EACH STATEMENT EXECUTE FUNCTION public.leaderboard_bump_accounting_epoch();

DROP TRIGGER IF EXISTS tokentracker_user_settings_w7_epoch_upd ON public.tokentracker_user_settings;
CREATE TRIGGER tokentracker_user_settings_w7_epoch_upd
  AFTER UPDATE OF leaderboard_public, leaderboard_anonymous, github_url, show_github_url ON public.tokentracker_user_settings
  FOR EACH STATEMENT EXECUTE FUNCTION public.leaderboard_bump_accounting_epoch();

DROP TRIGGER IF EXISTS tokentracker_user_profiles_w7_epoch_trig ON public.tokentracker_user_profiles;
CREATE TRIGGER tokentracker_user_profiles_w7_epoch_trig
  AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.tokentracker_user_profiles
  FOR EACH STATEMENT EXECUTE FUNCTION public.leaderboard_bump_accounting_epoch();

DO $epoch_opt$ BEGIN
  IF to_regclass('public.tokentracker_account_trae_evidence') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS tokentracker_trae_evidence_w7_epoch_trig ON public.tokentracker_account_trae_evidence';
    EXECUTE 'CREATE TRIGGER tokentracker_trae_evidence_w7_epoch_trig AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.tokentracker_account_trae_evidence FOR EACH STATEMENT EXECUTE FUNCTION public.leaderboard_bump_accounting_epoch()';
  END IF;
  IF to_regclass('public.tokentracker_leaderboard_rollup_meta_v2') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS tokentracker_rollup_meta_w7_epoch_trig ON public.tokentracker_leaderboard_rollup_meta_v2';
    EXECUTE 'CREATE TRIGGER tokentracker_rollup_meta_w7_epoch_trig AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.tokentracker_leaderboard_rollup_meta_v2 FOR EACH STATEMENT EXECUTE FUNCTION public.leaderboard_bump_accounting_epoch()';
  END IF;
  IF to_regclass('public.tokentracker_leaderboard_pricing_meta_v1') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS tokentracker_pricing_meta_w7_epoch_trig ON public.tokentracker_leaderboard_pricing_meta_v1';
    EXECUTE 'CREATE TRIGGER tokentracker_pricing_meta_w7_epoch_trig AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.tokentracker_leaderboard_pricing_meta_v1 FOR EACH STATEMENT EXECUTE FUNCTION public.leaderboard_bump_accounting_epoch()';
  END IF;
  IF to_regclass('public.tokentracker_usage_archive_manifest') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS tokentracker_archive_manifest_w7_epoch_trig ON public.tokentracker_usage_archive_manifest';
    EXECUTE 'CREATE TRIGGER tokentracker_archive_manifest_w7_epoch_trig AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.tokentracker_usage_archive_manifest FOR EACH STATEMENT EXECUTE FUNCTION public.leaderboard_bump_accounting_epoch()';
  END IF;
  IF to_regclass('public.tokentracker_usage_archive_generations') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS tokentracker_archive_generations_w7_epoch_trig ON public.tokentracker_usage_archive_generations';
    EXECUTE 'CREATE TRIGGER tokentracker_archive_generations_w7_epoch_trig AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.tokentracker_usage_archive_generations FOR EACH STATEMENT EXECUTE FUNCTION public.leaderboard_bump_accounting_epoch()';
  END IF;
  IF to_regclass('public.tokentracker_leaderboard_anomaly_flags') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS tokentracker_anomaly_flags_w7_epoch_trig ON public.tokentracker_leaderboard_anomaly_flags';
    EXECUTE 'CREATE TRIGGER tokentracker_anomaly_flags_w7_epoch_trig AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.tokentracker_leaderboard_anomaly_flags FOR EACH STATEMENT EXECUTE FUNCTION public.leaderboard_bump_accounting_epoch()';
  END IF;
  IF to_regclass('public.tokentracker_account_session_states') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS tokentracker_sessions_w7_epoch_trig ON public.tokentracker_account_session_states';
    EXECUTE 'CREATE TRIGGER tokentracker_sessions_w7_epoch_trig AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.tokentracker_account_session_states FOR EACH STATEMENT EXECUTE FUNCTION public.leaderboard_bump_accounting_epoch()';
  END IF;
END $epoch_opt$;

-- ---------------------------------------------------------------------------
-- 2. W7-B: Atomic Snapshot Staging, Watermarks & Publish Transaction RPC
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.tokentracker_leaderboard_snapshot_staging (
  generation_id uuid NOT NULL,
  staged_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  is_device_row boolean NOT NULL DEFAULT false,
  period text NOT NULL,
  from_day date NOT NULL,
  to_day date NOT NULL,
  user_id uuid NOT NULL,
  device_id text NOT NULL DEFAULT '',
  device_label text NOT NULL DEFAULT '',
  rank integer,
  display_name text,
  avatar_url text,
  github_url text,
  total_tokens bigint,
  estimated_cost_usd numeric,
  input_tokens bigint,
  output_tokens bigint,
  cached_input_tokens bigint,
  conversation_count bigint,
  models jsonb,
  gpt_tokens bigint,
  claude_tokens bigint,
  gemini_tokens bigint,
  cursor_tokens bigint,
  opencode_tokens bigint,
  openclaw_tokens bigint,
  hermes_tokens bigint,
  kiro_tokens bigint,
  copilot_tokens bigint,
  kimi_tokens bigint,
  zcode_tokens bigint,
  dsh_tokens bigint,
  trae_cn_tokens bigint,
  workbuddy_tokens bigint,
  workbuddy_ai_tokens bigint,
  antigravity_tokens bigint,
  qoder_tokens bigint,
  qoder_cn_tokens bigint,
  codearts_tokens bigint,
  agent2api_tokens bigint,
  other_tokens bigint,
  is_public boolean,
  generated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (generation_id, user_id, device_id)
);

CREATE INDEX IF NOT EXISTS tokentracker_leaderboard_snapshot_staging_aged_idx
  ON public.tokentracker_leaderboard_snapshot_staging (staged_at);

ALTER TABLE public.tokentracker_leaderboard_snapshot_staging ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tokentracker_leaderboard_snapshot_staging FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.tokentracker_leaderboard_snapshot_staging TO service_role, project_admin;

CREATE TABLE IF NOT EXISTS public.tokentracker_leaderboard_publish_watermarks (
  period text NOT NULL,
  from_day date NOT NULL,
  to_day date NOT NULL,
  last_generated_at timestamptz NOT NULL,
  last_read_seq bigint NOT NULL DEFAULT 0,
  last_generation_id uuid NOT NULL,
  published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (period, from_day, to_day)
);

ALTER TABLE public.tokentracker_leaderboard_publish_watermarks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tokentracker_leaderboard_publish_watermarks FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.tokentracker_leaderboard_publish_watermarks TO service_role, project_admin;

CREATE OR REPLACE FUNCTION public.leaderboard_discard_staged_generation(
  p_generation_id uuid
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, pg_temp
SET statement_timeout TO '10s'
AS $func$
BEGIN
  IF p_generation_id IS NULL THEN
    RETURN;
  END IF;
  DELETE FROM public.tokentracker_leaderboard_snapshot_staging
  WHERE generation_id = p_generation_id;
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_discard_staged_generation(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_discard_staged_generation(uuid) TO service_role, project_admin;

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

  -- Serialize concurrent publishes for the same snapshot window.
  PERFORM pg_advisory_xact_lock(
    hashtextextended('leaderboard-publish:' || p_period || ':' || p_from_day::text || ':' || p_to_day::text, 0)
  );

  -- W7-A read version verification right inside the atomic commit transaction.
  v_current_epoch := public.leaderboard_read_version_token(false)->>'epoch';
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

  -- Single atomic window swap: concurrent readers only see complete prior or
  -- complete next generation. Live privacy/auth/erase filters re-verified here.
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

  -- Cleanup this generation plus expired abandoned staging only; live snapshots untouched.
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
-- 3. W7-D: Per-User Pricing State, Per-Key Archive Proof & Erase/Reset Locks
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.tokentracker_leaderboard_pricing_user_days_v1 (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  day date NOT NULL,
  needs_rollup_sync boolean NOT NULL DEFAULT false,
  delete_observed boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id, day)
);

CREATE INDEX IF NOT EXISTS tokentracker_leaderboard_pricing_user_days_day_idx
  ON public.tokentracker_leaderboard_pricing_user_days_v1 (day);

ALTER TABLE public.tokentracker_leaderboard_pricing_user_days_v1 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tokentracker_leaderboard_pricing_user_days_v1 FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.tokentracker_leaderboard_pricing_user_days_v1 TO service_role, project_admin;

-- Ensure pricing_daily_v1 cascades cleanly when auth.users rows are deleted directly.
DO $pricing_fk$ BEGIN
  IF to_regclass('public.tokentracker_leaderboard_pricing_daily_v1') IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM pg_constraint
       WHERE conrelid = 'public.tokentracker_leaderboard_pricing_daily_v1'::regclass
         AND conname = 'tokentracker_leaderboard_pricing_daily_v1_user_id_fkey'
     ) THEN
    DELETE FROM public.tokentracker_leaderboard_pricing_daily_v1 p
    WHERE NOT EXISTS (SELECT 1 FROM auth.users au WHERE au.id = p.user_id);
    ALTER TABLE public.tokentracker_leaderboard_pricing_daily_v1
      ADD CONSTRAINT tokentracker_leaderboard_pricing_daily_v1_user_id_fkey
      FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
  END IF;
END $pricing_fk$;

-- Upgraded invalidation trigger:
--  * Per-(user_id, day) tracking in pricing_user_days_v1 so User A's
--    legitimate downward revision NEVER pollutes or overwrites User B's
--    missing-data evidence on the same UTC day.
--  * Per-key archive deletion verification: checks exact natural key
--    (user_id, device_id, hour_start, source, model) AND revision inside
--    verified committed payload rather than trusting generation max_revision.
--  * Recognizes auth.users cascade deletions alongside erasing/resetting context.
CREATE OR REPLACE FUNCTION public.leaderboard_pricing_invalidate_hourly_trigger()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO public, pg_temp
AS $func$
DECLARE
  v_days date[];
  v_del_days date[];
  v_deleted jsonb;
  v_unverified jsonb;
  v_erasing uuid := NULLIF(current_setting('tokentracker.erasing_user_id', true), '')::uuid;
  v_resetting uuid := NULLIF(current_setting('tokentracker.resetting_user_id', true), '')::uuid;
  v_has_archive boolean;
BEGIN
  IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN
    IF TG_OP = 'INSERT' THEN
      INSERT INTO public.tokentracker_leaderboard_pricing_user_days_v1
        (user_id, day, needs_rollup_sync, delete_observed, updated_at)
      SELECT u.user_id, u.d, true, false, clock_timestamp()
      FROM (
        SELECT DISTINCT n.user_id, (n.hour_start AT TIME ZONE 'UTC')::date AS d
        FROM new_rows n
      ) u
      JOIN auth.users au ON au.id = u.user_id
      ON CONFLICT (user_id, day) DO UPDATE SET
        needs_rollup_sync = true,
        updated_at = clock_timestamp();

      SELECT array_agg(DISTINCT (hour_start AT TIME ZONE 'UTC')::date)
      INTO v_days FROM new_rows;
    ELSE
      INSERT INTO public.tokentracker_leaderboard_pricing_user_days_v1
        (user_id, day, needs_rollup_sync, delete_observed, updated_at)
      SELECT u.user_id, u.d, true, false, clock_timestamp()
      FROM (
        SELECT user_id, (hour_start AT TIME ZONE 'UTC')::date AS d FROM new_rows
        UNION
        SELECT user_id, (hour_start AT TIME ZONE 'UTC')::date AS d FROM old_rows
      ) u
      JOIN auth.users au ON au.id = u.user_id
      ON CONFLICT (user_id, day) DO UPDATE SET
        needs_rollup_sync = true,
        updated_at = clock_timestamp();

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
    'hour_start', o.hour_start,
    'source', o.source,
    'model', o.model,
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
      SELECT COALESCE(jsonb_agg(jsonb_build_object('user_id', r.user_id, 'day', r.day)), '[]'::jsonb)
      FROM (
        SELECT DISTINCT r.user_id, r.day
        FROM jsonb_to_recordset($1) r(
          user_id uuid, device_id uuid, hour_start timestamptz,
          source text, model text, day date, rev text
        )
        JOIN auth.users au ON au.id = r.user_id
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
              AND EXISTS (
                SELECT 1
                FROM jsonb_to_recordset(g.payload) p(
                  user_id uuid, device_id uuid, hour_start timestamptz,
                  source text, model text, archive_revision bigint
                )
                WHERE p.user_id = r.user_id
                  AND p.device_id = r.device_id
                  AND p.hour_start = r.hour_start
                  AND p.source = r.source
                  AND p.model = r.model
                  AND (r.rev IS NULL OR p.archive_revision >= r.rev::bigint)
              )
          )
      ) r
    $chk$ INTO v_unverified USING v_deleted, v_erasing, v_resetting;
  ELSE
    SELECT COALESCE(jsonb_agg(jsonb_build_object('user_id', r.user_id, 'day', r.day)), '[]'::jsonb)
    INTO v_unverified
    FROM (
      SELECT DISTINCT r.user_id, r.day
      FROM jsonb_to_recordset(v_deleted) r(
        user_id uuid, device_id uuid, hour_start timestamptz,
        source text, model text, day date, rev text
      )
      JOIN auth.users au ON au.id = r.user_id
      WHERE (v_erasing IS NULL OR r.user_id <> v_erasing)
        AND (v_resetting IS NULL OR r.user_id <> v_resetting)
    ) r;
  END IF;

  IF jsonb_array_length(COALESCE(v_unverified, '[]'::jsonb)) > 0 THEN
    INSERT INTO public.tokentracker_leaderboard_pricing_user_days_v1
      (user_id, day, needs_rollup_sync, delete_observed, updated_at)
    SELECT u.user_id, u.day, false, true, clock_timestamp()
    FROM jsonb_to_recordset(v_unverified) u(user_id uuid, day date)
    ON CONFLICT (user_id, day) DO UPDATE SET
      delete_observed = true,
      updated_at = clock_timestamp();

    SELECT array_agg(DISTINCT u.day)
    INTO v_del_days
    FROM jsonb_to_recordset(v_unverified) u(user_id uuid, day date);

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
  END IF;

  RETURN NULL;
END
$func$;

-- Per-user isolated rollup replace + incomplete/delete_observed protection.
DO $rollup_w7$ BEGIN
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
        v_protected_users uuid[];
      BEGIN
        WHILE v_day_ts < p_to LOOP
          v_day := (v_day_ts AT TIME ZONE 'UTC')::date;
          PERFORM pg_advisory_xact_lock(hashtextextended('pricing-rebuild:' || v_day::text, 0));

          v_skip := false;
          v_loss_detected := false;
          v_p_status := NULL;
          v_p_del_obs := false;
          v_protected_users := ARRAY[]::uuid[];

          IF to_regclass('public.tokentracker_leaderboard_pricing_meta_v1') IS NOT NULL THEN
            SELECT m.coverage_status, COALESCE(m.delete_observed, false)
            INTO v_p_status, v_p_del_obs
            FROM public.tokentracker_leaderboard_pricing_meta_v1 m
            WHERE m.day = v_day;

            IF v_p_status = 'incomplete' AND NOT v_in_rebuild THEN
              v_skip := true;
            ELSIF v_p_del_obs AND NOT v_in_rebuild THEN
              -- Check per-user shrinking rows against rollup so valid users can
              -- still be updated if needed while missing-data users are NEVER flattened.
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
              ), shrunk AS (
                SELECT DISTINCT r.user_id
                FROM r
                LEFT JOIN c ON c.user_id = r.user_id AND c.source = r.source AND c.model = r.model
                WHERE (r.total_tokens > 0 AND c.user_id IS NULL)
                   OR r.total_tokens > COALESCE(c.total_tokens, 0)
                   OR r.input_tokens > COALESCE(c.input_tokens, 0)
                   OR r.output_tokens > COALESCE(c.output_tokens, 0)
                   OR r.cached_input_tokens > COALESCE(c.cached_input_tokens, 0)
                   OR r.cache_creation_input_tokens > COALESCE(c.cache_creation_input_tokens, 0)
                   OR r.reasoning_output_tokens > COALESCE(c.reasoning_output_tokens, 0)
              )
              SELECT EXISTS (SELECT 1 FROM shrunk), COALESCE(array_agg(user_id), ARRAY[]::uuid[])
              INTO v_loss_detected, v_protected_users
              FROM (
                SELECT user_id FROM shrunk
                UNION
                SELECT ud.user_id FROM public.tokentracker_leaderboard_pricing_user_days_v1 ud
                WHERE ud.day = v_day AND ud.delete_observed
              ) prot;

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
            WHERE day = v_day
              AND NOT (user_id = ANY(COALESCE(v_protected_users, ARRAY[]::uuid[])));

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
            WHERE NOT (d.user_id = ANY(COALESCE(v_protected_users, ARRAY[]::uuid[])))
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
END $rollup_w7$;

-- Rebuild pricing components per day with per-user rollup sync isolation so
-- User A's legitimate revision syncs User A ONLY without touching User B's
-- missing-data evidence or getting blocked by User B's delete_observed!
CREATE OR REPLACE FUNCTION public.leaderboard_pricing_daily_rebuild_v1(
  p_from_day date,
  p_to_day date
) RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO public, pg_temp
SET work_mem TO '32MB'
SET statement_timeout TO '120s'
AS $func$
DECLARE
  v_day date := p_from_day;
  v_through timestamptz;
  v_rebuilt_days integer := 0;
  v_incomplete_days integer := 0;
  v_comp jsonb;
  v_rows integer;
  v_prev_status text;
  v_prev_rows integer;
  v_needs_sync boolean;
  v_del_obs boolean;
  v_sync_users uuid[];
  v_incomplete boolean;
  v_dirty_snap jsonb;
  v_has_archive boolean;
  v_bad_archive boolean;
  v_has_rev boolean := false;
  v_cold_rev_check text;
  v_has_rollup_day boolean;
BEGIN
  IF p_from_day IS NULL OR p_to_day IS NULL OR p_to_day <= p_from_day THEN
    RETURN jsonb_build_object(
      'rebuilt_days', 0,
      'incomplete_days', 0,
      'from_day', p_from_day,
      'to_day', p_to_day
    );
  END IF;

  v_has_archive :=
    to_regclass('public.tokentracker_usage_archive_manifest') IS NOT NULL
    AND to_regclass('public.tokentracker_usage_archive_generations') IS NOT NULL;

  IF v_has_archive THEN
    SELECT EXISTS (
      SELECT 1 FROM pg_attribute
      WHERE attrelid = 'public.tokentracker_usage_archive_manifest'::regclass
        AND attname = 'archive_revision'
        AND NOT attisdropped
    ) INTO v_has_rev;
  END IF;
  v_cold_rev_check := CASE WHEN v_has_rev THEN ' OR c.archive_revision IS NULL' ELSE '' END;

  IF to_regclass('public.tokentracker_leaderboard_rollup_meta_v2') IS NOT NULL THEN
    EXECUTE 'SELECT m.through FROM public.tokentracker_leaderboard_rollup_meta_v2 m WHERE m.id = 1'
      INTO v_through;
  END IF;

  WHILE v_day < p_to_day LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('pricing-rebuild:' || v_day::text, 0));

    SELECT coverage_status, row_count, COALESCE(needs_rollup_sync, false), COALESCE(delete_observed, false)
    INTO v_prev_status, v_prev_rows, v_needs_sync, v_del_obs
    FROM public.tokentracker_leaderboard_pricing_meta_v1
    WHERE day = v_day;

    v_bad_archive := false;
    IF v_has_archive THEN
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
                FROM public.tokentracker_usage_archive_generations lg
                WHERE lg.user_id = m.user_id
                  AND lg.device_id = m.device_id
                  AND lg.day = m.day
                  AND lg.status = 'committed'
                  AND lg.max_revision > g.max_revision
              )
              OR EXISTS (
                SELECT 1
                FROM jsonb_to_recordset(g.payload) AS c(
                  user_id uuid, device_id uuid, hour_start timestamptz, archive_revision bigint
                )
                WHERE c.user_id IS DISTINCT FROM m.user_id
                   OR c.device_id IS DISTINCT FROM m.device_id
                   OR (c.hour_start AT TIME ZONE 'UTC')::date IS DISTINCT FROM m.day
                   %s
              )
            )
        )
      $arch$, v_cold_rev_check) INTO v_bad_archive USING v_day;
    END IF;

    IF COALESCE(v_bad_archive, false) THEN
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

    -- W7-D1: Synchronize legacy daily token rollup ONLY for specific users on
    -- v_day whose legitimate write/revision needs sync and who do NOT have an
    -- unverified deletion on v_day. Never flatten another user's missing evidence!
    SELECT COALESCE(array_agg(ud.user_id), ARRAY[]::uuid[])
    INTO v_sync_users
    FROM public.tokentracker_leaderboard_pricing_user_days_v1 ud
    WHERE ud.day = v_day
      AND ud.needs_rollup_sync
      AND NOT ud.delete_observed;

    IF (cardinality(v_sync_users) > 0
        OR (COALESCE(v_needs_sync, false) AND NOT COALESCE(v_del_obs, false) AND COALESCE(v_prev_status, '') <> 'incomplete'))
       AND to_regclass('public.tokentracker_leaderboard_rollup_daily_v2') IS NOT NULL
       AND to_regprocedure('public.leaderboard_hourly_dedup_v2(timestamptz,timestamptz)') IS NOT NULL
       AND to_regprocedure('public.leaderboard_pricing_tier(text,timestamptz)') IS NOT NULL THEN
      EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.tokentracker_leaderboard_rollup_daily_v2 WHERE day = $1)'
        INTO v_has_rollup_day USING v_day;
      IF COALESCE(v_has_rollup_day, false)
         OR (v_through IS NOT NULL AND (v_day::timestamp AT TIME ZONE 'UTC') < v_through) THEN
        IF cardinality(v_sync_users) > 0 THEN
          -- Per-user surgical sync in rollup_daily_v2 (never touches other users on v_day).
          DELETE FROM public.tokentracker_leaderboard_rollup_daily_v2
          WHERE day = v_day
            AND user_id = ANY(v_sync_users);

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
          FROM public.leaderboard_hourly_dedup_v2(
            (v_day::text || 'T00:00:00Z')::timestamptz,
            ((v_day + 1)::text || 'T00:00:00Z')::timestamptz
          ) d
          WHERE d.user_id = ANY(v_sync_users)
          GROUP BY d.user_id, d.source, d.model,
            public.leaderboard_pricing_tier(d.model, d.hour_start),
            (d.hour_start AT TIME ZONE 'UTC')::date;

          UPDATE public.tokentracker_leaderboard_pricing_user_days_v1
          SET needs_rollup_sync = false, updated_at = clock_timestamp()
          WHERE day = v_day AND user_id = ANY(v_sync_users);

          IF to_regclass('public.tokentracker_usage_dirty_days') IS NOT NULL THEN
            EXECUTE 'DELETE FROM public.tokentracker_usage_dirty_days WHERE day = $1 AND user_id = ANY($2)'
              USING v_day, v_sync_users;
          END IF;
        ELSE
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
    END IF;

    -- Compute candidate components cleanly for existing auth.users only.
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
      JOIN auth.users au ON au.id = k.user_id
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

      DELETE FROM public.tokentracker_leaderboard_pricing_user_days_v1 WHERE day = v_day;

      INSERT INTO public.tokentracker_leaderboard_pricing_meta_v1
        (day, coverage_status, row_count, needs_rollup_sync, delete_observed, rebuilt_at)
      VALUES (
        v_day,
        CASE WHEN v_rows > 0 THEN 'complete' ELSE 'canonical_empty' END,
        v_rows, false, false, clock_timestamp()
      )
      ON CONFLICT (day) DO UPDATE SET
        coverage_status = EXCLUDED.coverage_status,
        row_count = EXCLUDED.row_count,
        needs_rollup_sync = false,
        delete_observed = false,
        rebuilt_at = clock_timestamp();
    END IF;

    v_rebuilt_days := v_rebuilt_days + 1;
    v_day := v_day + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'rebuilt_days', v_rebuilt_days,
    'incomplete_days', v_incomplete_days,
    'from_day', p_from_day,
    'to_day', p_to_day
  );
END
$func$;

-- Ensure cloud_erase_user_usage locks affected days in sorted order alongside
-- rebuild_v1 and cleans snapshots, staging, user_days, pricing_daily, and evidence.
DO $erase_w7$ BEGIN
  IF to_regprocedure('public.cloud_erase_user_usage(uuid,uuid,uuid)') IS NOT NULL
     AND to_regclass('public.tokentracker_cloud_erase_operations') IS NOT NULL THEN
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
        v_op_lock bigint;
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

        -- Lock every affected day in ascending order to prevent concurrent rebuilds
        -- from interleaving and resurrecting erased pricing history.
        IF v_affected_days IS NOT NULL AND cardinality(v_affected_days) > 0 THEN
          FOREACH v_d IN ARRAY v_affected_days LOOP
            PERFORM pg_advisory_xact_lock(hashtextextended('pricing-rebuild:' || v_d::text, 0));
          END LOOP;
        END IF;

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

        PERFORM public.leaderboard_bump_accounting_epoch();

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
END $erase_w7$;

-- Also ensure cloud_reset_device_usage sets resetting_user_id BEFORE deleting
-- tokentracker_hourly and locks affected days so online-only resets never
-- leave delete_observed or stale pricing rows behind.
DO $reset_w7$ BEGIN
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

        PERFORM public.cloud_reconcile_machines(p_user_id,p_environment);
        SELECT a.machine_id INTO v_slot FROM public.tokentracker_cloud_machine_aliases a
          JOIN public.tokentracker_cloud_machines m ON m.id=a.machine_id AND m.user_id=a.user_id AND m.environment=a.environment
          WHERE a.user_id=p_user_id AND a.environment=p_environment AND a.kind='device' AND a.alias=p_device_id::text
            AND m.status='active';
        IF v_slot IS NULL THEN
          RETURN jsonb_build_object('ok',false,'code','cloud_machine_paused','status',403);
        END IF;
        IF EXISTS(SELECT 1 FROM public.tokentracker_cloud_usage_resets
          WHERE user_id=p_user_id AND environment=p_environment AND machine_id=v_slot AND status='reset') THEN
          RETURN jsonb_build_object('ok',false,'code','cloud_usage_reset_in_progress','status',409);
        END IF;
        SELECT array_agg(d.id ORDER BY d.id) INTO v_devices FROM public.tokentracker_cloud_machine_aliases a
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

        IF to_regclass('public.tokentracker_leaderboard_snapshots') IS NOT NULL THEN
          DELETE FROM public.tokentracker_leaderboard_snapshots
          WHERE user_id = p_user_id AND device_id = ANY(SELECT id::text FROM unnest(v_devices) id);
        END IF;
        IF to_regclass('public.tokentracker_leaderboard_snapshot_staging') IS NOT NULL THEN
          DELETE FROM public.tokentracker_leaderboard_snapshot_staging
          WHERE user_id = p_user_id;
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
        PERFORM public.leaderboard_bump_accounting_epoch();

        RETURN jsonb_build_object('ok',true,'operation_id',p_operation_id,'device_id',p_device_id,
          'machine_id',v_slot,'removed_rows',v_removed,'status','reset');
      END
      $inner$;
    $sql$;
  END IF;
END $reset_w7$;

-- ---------------------------------------------------------------------------
-- 4. W7-C (L02): Self-Host Canonical Reader & Cluster Pricing Payload
-- ---------------------------------------------------------------------------
-- Upgrade self_host_usage_hourly_dedup(uuid) to use full canonical semantics
-- (cold+hot leaderboard_source_hourly, active devices for machine sources,
-- Cursor/Agent2API owners + cross-device dedup, TRAE overlap guard,
-- Agent2API/Antigravity alias guard, and device-less account history).
CREATE OR REPLACE FUNCTION public.self_host_usage_hourly_dedup(p_user_id uuid)
RETURNS TABLE (
  dev_id text,
  hour_start timestamptz,
  source text,
  model text,
  total_tokens bigint,
  input_tokens bigint,
  output_tokens bigint,
  cached_input_tokens bigint,
  conversations bigint,
  total_cost_usd numeric
)
LANGUAGE sql STABLE
SET search_path TO public, pg_temp
AS $func$
  WITH src AS MATERIALIZED (
    SELECT s.*
    FROM public.leaderboard_source_hourly(NULL, NULL, p_user_id, NULL, NULL, NULL, NULL) s
  ), owners AS MATERIALIZED (
    SELECT
      COALESCE(
        (SELECT COALESCE(dm.machine_cluster_id, d.id::text)
         FROM public.tokentracker_devices d
         LEFT JOIN public.tokentracker_device_machine dm ON dm.device_id = d.id
         WHERE d.id = public.leaderboard_source_owner(p_user_id, 'cursor')),
        'cursor'
      ) AS cursor_dev_id,
      COALESCE(
        (SELECT COALESCE(dm.machine_cluster_id, d.id::text)
         FROM public.tokentracker_devices d
         LEFT JOIN public.tokentracker_device_machine dm ON dm.device_id = d.id
         WHERE d.id = public.leaderboard_source_owner(p_user_id, 'agent2api')),
        'agent2api'
      ) AS gateway_dev_id
  ), guarded AS (
    SELECT
      h.*,
      d.revoked_at,
      COALESCE(dm.machine_cluster_id, h.device_id::text) AS cluster_id
    FROM src h
    LEFT JOIN public.tokentracker_devices d ON d.id = h.device_id AND d.user_id = h.user_id
    LEFT JOIN public.tokentracker_device_machine dm ON dm.device_id = h.device_id
    WHERE (
      h.source <> 'trae'
      OR h.total_tokens <= 0
      OR NOT EXISTS (
        SELECT 1 FROM src tc
        WHERE tc.source = 'trae-cn'
          AND tc.total_tokens > 0
          AND lower(tc.model) = lower(h.model)
          AND tc.hour_start >= h.hour_start
          AND tc.hour_start < h.hour_start + interval '1 hour'
      )
    )
    AND (
      h.source <> 'agent2api'
      OR NOT EXISTS (
        SELECT 1 FROM src ag
        LEFT JOIN public.tokentracker_agent2api_antigravity_model_aliases ma
          ON ma.alias_key = regexp_replace(lower(h.model), '[^a-z0-9]+', '', 'g')
        WHERE ag.source = 'antigravity'
          AND regexp_replace(lower(ag.model), '[^a-z0-9]+', '', 'g')
            = COALESCE(ma.canonical_key, regexp_replace(lower(h.model), '[^a-z0-9]+', '', 'g'))
          AND ag.hour_start >= h.hour_start
          AND ag.hour_start < h.hour_start + interval '1 hour'
      )
    )
  ), machine_dedup AS (
    SELECT DISTINCT ON (g.cluster_id, g.hour_start, g.source, g.model)
      g.cluster_id AS dev_id,
      g.hour_start, g.source, g.model,
      g.total_tokens, g.input_tokens, g.output_tokens, g.cached_input_tokens,
      g.conversations, g.total_cost_usd
    FROM guarded g
    WHERE g.source NOT IN ('cursor', 'agent2api')
      AND g.revoked_at IS NULL
    ORDER BY g.cluster_id, g.hour_start, g.source, g.model,
      g.total_tokens DESC, g.credits DESC NULLS LAST, g.updated_at DESC
  ), cursor_dedup AS (
    SELECT DISTINCT ON (g.hour_start, g.source, g.model)
      o.cursor_dev_id AS dev_id,
      g.hour_start, g.source, g.model,
      g.total_tokens, g.input_tokens, g.output_tokens, g.cached_input_tokens,
      g.conversations, g.total_cost_usd
    FROM guarded g
    CROSS JOIN owners o
    WHERE g.source = 'cursor'
    ORDER BY g.hour_start, g.source, g.model, g.total_tokens DESC, g.updated_at DESC
  ), gateway_dedup AS (
    SELECT DISTINCT ON (
      g.hour_start, g.source, g.model,
      g.total_tokens, g.input_tokens, g.output_tokens, g.cached_input_tokens,
      g.cache_creation_input_tokens, g.reasoning_output_tokens, g.conversations,
      g.cache_observed_input_tokens, g.total_cost_usd, g.credits, g.cost_cny
    )
      o.gateway_dev_id AS dev_id,
      g.hour_start, g.source, g.model,
      g.total_tokens, g.input_tokens, g.output_tokens, g.cached_input_tokens,
      g.conversations, g.total_cost_usd
    FROM guarded g
    CROSS JOIN owners o
    WHERE g.source = 'agent2api'
    ORDER BY g.hour_start, g.source, g.model,
      g.total_tokens, g.input_tokens, g.output_tokens, g.cached_input_tokens,
      g.cache_creation_input_tokens, g.reasoning_output_tokens, g.conversations,
      g.cache_observed_input_tokens, g.total_cost_usd, g.credits, g.cost_cny,
      g.updated_at DESC
  )
  SELECT * FROM machine_dedup
  UNION ALL
  SELECT * FROM cursor_dedup
  UNION ALL
  SELECT * FROM gateway_dedup
$func$;

REVOKE ALL ON FUNCTION public.self_host_usage_hourly_dedup(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.self_host_usage_hourly_dedup(uuid) TO project_admin, service_role;

-- Cluster pricing payload for self-host local-backend: resolves all active
-- devices in a single machine cluster once inside a single SQL statement
-- (zero cross-device double-counting, exact TRAE + reported component parity).
CREATE OR REPLACE FUNCTION public.account_usage_cluster_scope(
  p_user_id uuid,
  p_cluster_id text
) RETURNS uuid[]
LANGUAGE sql STABLE
SET search_path TO public, pg_temp
AS $func$
  SELECT COALESCE(array_agg(d.id ORDER BY d.created_at ASC, d.id ASC), ARRAY[]::uuid[])
  FROM public.tokentracker_devices d
  LEFT JOIN public.tokentracker_device_machine dm ON dm.device_id = d.id
  WHERE d.user_id = p_user_id
    AND d.revoked_at IS NULL
    AND COALESCE(dm.machine_cluster_id, d.id::text) = p_cluster_id
$func$;

REVOKE ALL ON FUNCTION public.account_usage_cluster_scope(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_usage_cluster_scope(uuid, text) TO project_admin, service_role;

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
  v_tz text;
  v_rows jsonb;
  v_dims jsonb;
  v_components jsonb;
  v_reported jsonb;
BEGIN
  IF coalesce(current_setting('request.jwt.claim.role', true), '') IN ('authenticated', 'anon')
     AND auth.uid() IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'account cluster pricing is owner-scoped';
  END IF;

  v_device_ids := public.account_usage_cluster_scope(p_user_id, p_cluster_id);
  IF v_device_ids IS NULL OR cardinality(v_device_ids) = 0 THEN
    RAISE EXCEPTION 'cluster does not belong to the requested active account';
  END IF;

  IF p_tz IS NOT NULL AND p_tz <> ''
     AND EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = p_tz) THEN
    v_tz := p_tz;
  ELSE
    v_tz := NULL;
  END IF;

  SELECT COALESCE(jsonb_agg(to_jsonb(r)), '[]'::jsonb)
  INTO v_rows
  FROM public.account_usage_canonical_rows(p_user_id, v_device_ids, p_from, p_to) r;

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
      COALESCE((e->>'cache_observed_input_tokens')::bigint, 0) AS cache_observed_input_tokens,
      COALESCE((e->>'total_cost_usd')::numeric, 0) AS total_cost_usd,
      COALESCE((e->>'conversations')::bigint, 0) AS conversations
    FROM jsonb_array_elements(v_rows) e
  ), c AS (
    SELECT h.*,
      public.account_pricing_tier(h.model, h.hour_start) AS pricing_tier,
      to_char(date_trunc('day',
        CASE WHEN v_tz IS NOT NULL THEN h.hour_start AT TIME ZONE v_tz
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
    FROM h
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
  SELECT
    COALESCE((SELECT jsonb_agg(to_jsonb(d) ORDER BY bucket, source, model, pricing_tier) FROM dims d), '[]'::jsonb),
    COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY bucket, source, model, pricing_tier, fold_class) FROM comp x), '[]'::jsonb),
    COALESCE((SELECT jsonb_agg(to_jsonb(r) ORDER BY bucket, source, model, pricing_tier) FROM rep r), '[]'::jsonb)
  INTO v_dims, v_components, v_reported;

  RETURN jsonb_build_object(
    'dims', COALESCE(v_dims, '[]'::jsonb),
    'components', COALESCE(v_components, '[]'::jsonb),
    'reported', COALESCE(v_reported, '[]'::jsonb)
  );
END
$func$;

REVOKE ALL ON FUNCTION public.account_cluster_pricing_payload(uuid, text, timestamptz, timestamptz, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_cluster_pricing_payload(uuid, text, timestamptz, timestamptz, text, integer) TO project_admin, service_role;

-- Allow device-less / all-devices-revoked Cursor & Agent2API account-level history
-- when p_device_id IS NULL (matching account_usage_canonical_rows cardinality=0
-- semantics), while preserving empty returns when querying an explicit revoked
-- or foreign p_device_id.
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
    ELSE public.account_usage_grouped(
      p_user_id, selected_ids, p_from, p_to, p_trunc, p_tz, p_offset_min
    )
  END
  FROM scoped
$func$;

REVOKE ALL ON FUNCTION public.account_usage_grouped_v2(
  uuid, uuid, timestamptz, timestamptz, text, text, integer
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_usage_grouped_v2(
  uuid, uuid, timestamptz, timestamptz, text, text, integer
) TO project_admin;

-- Tag cached account aggregates with the current accounting epoch while keeping
-- the stable v2-ttl5m cache key format so consistent-read retries, archive commits,
-- device revocations, and down-revisions never read stale cached JSON.
DO $cache_w7$ BEGIN
  IF to_regclass('public.tokentracker_account_usage_cache') IS NOT NULL THEN
    ALTER TABLE public.tokentracker_account_usage_cache
      ADD COLUMN IF NOT EXISTS cache_epoch text;

    EXECUTE $sql$
      CREATE OR REPLACE FUNCTION public.account_usage_grouped_cached(
        p_user_id uuid,
        p_device_id uuid,
        p_from timestamptz,
        p_to timestamptz,
        p_trunc text,
        p_tz text,
        p_offset_min integer
      ) RETURNS jsonb
      LANGUAGE plpgsql VOLATILE
      SET search_path = public, pg_temp
      SET statement_timeout TO '15s'
      AS $inner$
      DECLARE
        v_epoch text;
        v_cache_key text;
        v_result jsonb;
      BEGIN
        v_epoch := COALESCE((public.leaderboard_read_version_token(false)->>'epoch'), '');
        v_cache_key := concat_ws(
          chr(31),
          'v2-ttl5m',
          p_user_id::text,
          COALESCE(p_device_id::text, ''),
          to_char(p_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
          to_char(p_to AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
          p_trunc,
          COALESCE(p_tz, ''),
          COALESCE(p_offset_min::text, '')
        );

        SELECT c.result
          INTO v_result
        FROM public.tokentracker_account_usage_cache c
        WHERE c.cache_key = v_cache_key
          AND c.fetched_at >= clock_timestamp() - interval '5 minutes'
          AND (c.cache_epoch IS NULL OR c.cache_epoch = v_epoch);
        IF FOUND THEN
          RETURN v_result;
        END IF;

        PERFORM pg_advisory_xact_lock(hashtextextended(v_cache_key, 0));

        SELECT c.result
          INTO v_result
        FROM public.tokentracker_account_usage_cache c
        WHERE c.cache_key = v_cache_key
          AND c.fetched_at >= clock_timestamp() - interval '5 minutes'
          AND (c.cache_epoch IS NULL OR c.cache_epoch = v_epoch);
        IF FOUND THEN
          RETURN v_result;
        END IF;

        v_result := public.account_usage_grouped_v2(
          p_user_id,
          p_device_id,
          p_from,
          p_to,
          p_trunc,
          p_tz,
          p_offset_min
        );

        INSERT INTO public.tokentracker_account_usage_cache AS c (
          cache_key,
          fetched_at,
          result,
          cache_epoch
        ) VALUES (
          v_cache_key,
          clock_timestamp(),
          v_result,
          v_epoch
        )
        ON CONFLICT (cache_key) DO UPDATE SET
          fetched_at = EXCLUDED.fetched_at,
          result = EXCLUDED.result,
          cache_epoch = EXCLUDED.cache_epoch;

        IF random() < 0.1 THEN
          WITH stale AS (
            SELECT stale.cache_key
            FROM public.tokentracker_account_usage_cache AS stale
            WHERE stale.fetched_at < clock_timestamp() - interval '1 hour'
            ORDER BY stale.fetched_at, stale.cache_key
            FOR UPDATE SKIP LOCKED
            LIMIT 256
          )
          DELETE FROM public.tokentracker_account_usage_cache AS c
          USING stale
          WHERE c.cache_key = stale.cache_key;
        END IF;

        RETURN v_result;
      END;
      $inner$;
    $sql$;

    REVOKE ALL ON FUNCTION public.account_usage_grouped_cached(
      uuid, uuid, timestamptz, timestamptz, text, text, integer
    ) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.account_usage_grouped_cached(
      uuid, uuid, timestamptz, timestamptz, text, text, integer
    ) TO project_admin;
  END IF;
END $cache_w7$;
