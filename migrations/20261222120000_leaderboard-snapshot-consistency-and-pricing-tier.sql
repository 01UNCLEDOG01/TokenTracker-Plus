-- TT-PLUS v1.63.3 W04-B & W04-A (2026-12-21): leaderboard snapshot consistency
-- (immutable snapshot_id, atomic total-window swap, single-snapshot reads) and
-- DeepSeek underscore-normalized pricing tier functions.
-- Step 58, additive after step 57.

ALTER TABLE public.tokentracker_leaderboard_snapshots
  ADD COLUMN IF NOT EXISTS snapshot_id uuid;

CREATE INDEX IF NOT EXISTS tokentracker_leaderboard_snapshots_snapshot_idx
  ON public.tokentracker_leaderboard_snapshots (period, from_day, to_day, snapshot_id);

-- W04-A: normalize underscores to hyphens so TRAE CN `deepseek_v4_pro` and
-- siblings reach the off-peak tier instead of staying pinned at peak (2x).
CREATE OR REPLACE FUNCTION public.leaderboard_pricing_tier(p_model text, p_hour_start timestamptz)
RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path TO public, pg_temp
AS $func$
  SELECT CASE
    WHEN replace(lower(coalesce(p_model, '')), '_', '-') LIKE '%deepseek-v4-flash%'
      OR replace(lower(coalesce(p_model, '')), '_', '-') LIKE '%deepseek-v4.1-flash%'
      OR replace(lower(coalesce(p_model, '')), '_', '-') LIKE '%deepseek-flash%'
      OR replace(lower(coalesce(p_model, '')), '_', '-') LIKE '%deepseek-v4-pro%' THEN
      CASE
        WHEN p_hour_start >= timestamptz '2026-08-22T16:00:00Z'
          AND extract(dow FROM ((p_hour_start AT TIME ZONE 'UTC') + interval '8 hours')) IN (0, 6) THEN 'off_peak'
        WHEN (extract(hour FROM p_hour_start AT TIME ZONE 'UTC') >= 1
              AND extract(hour FROM p_hour_start AT TIME ZONE 'UTC') < 4)
          OR (extract(hour FROM p_hour_start AT TIME ZONE 'UTC') >= 6
              AND extract(hour FROM p_hour_start AT TIME ZONE 'UTC') < 10) THEN 'peak'
        ELSE 'off_peak'
      END
    ELSE 'peak'
  END
$func$;

CREATE OR REPLACE FUNCTION public.account_pricing_tier(p_model text, p_hour_start timestamptz)
RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path TO public, pg_temp
AS $func$
  SELECT CASE
    WHEN replace(lower(coalesce(p_model, '')), '_', '-') LIKE '%deepseek-v4-flash%'
      OR replace(lower(coalesce(p_model, '')), '_', '-') LIKE '%deepseek-v4.1-flash%'
      OR replace(lower(coalesce(p_model, '')), '_', '-') LIKE '%deepseek-flash%'
      OR replace(lower(coalesce(p_model, '')), '_', '-') LIKE '%deepseek-v4-pro%' THEN
      CASE
        WHEN p_hour_start >= timestamptz '2026-08-22T16:00:00Z'
          AND extract(dow FROM ((p_hour_start AT TIME ZONE 'UTC') + interval '8 hours')) IN (0, 6) THEN 'off_peak'
        WHEN (extract(hour FROM p_hour_start AT TIME ZONE 'UTC') >= 1
              AND extract(hour FROM p_hour_start AT TIME ZONE 'UTC') < 4)
          OR (extract(hour FROM p_hour_start AT TIME ZONE 'UTC') >= 6
              AND extract(hour FROM p_hour_start AT TIME ZONE 'UTC') < 10) THEN 'peak'
        ELSE 'off_peak'
      END
    ELSE 'peak'
  END
$func$;

-- W04-B: atomic publish stamps immutable `snapshot_id = p_generation_id`, and
-- for `period = 'total'` clears stale prior-window rows inside the same
-- transaction so two `(from_day, to_day)` windows can never coexist.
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
    hashtextextended(
      CASE WHEN p_period = 'total'
        THEN 'leaderboard-publish:total'
        ELSE 'leaderboard-publish:' || p_period || ':' || p_from_day::text || ':' || p_to_day::text
      END,
      0
    )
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

  -- Lock order level 2: single atomic swap with live privacy/auth/erase checks.
  IF p_period = 'total' THEN
    DELETE FROM public.tokentracker_leaderboard_snapshots WHERE period = 'total';
  ELSE
    DELETE FROM public.tokentracker_leaderboard_snapshots
    WHERE period = p_period
      AND from_day = p_from_day
      AND to_day = p_to_day;
  END IF;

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
      agent2api_tokens, other_tokens, is_public, generated_at, snapshot_id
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
      p_generated_at,
      p_generation_id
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
    'snapshot_id', p_generation_id,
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

-- W04-B: single-snapshot read bound to the authoritative `snapshot_id`.
CREATE OR REPLACE FUNCTION public.leaderboard_public_page(
  p_period text,
  p_from_day date,
  p_to_day date,
  p_limit integer DEFAULT 20,
  p_offset integer DEFAULT 0,
  p_blocked_user_ids uuid[] DEFAULT ARRAY[]::uuid[],
  p_focus_user_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO 5000
AS $func$
  WITH target_snapshot AS (
    SELECT
      COALESCE(
        (
          SELECT w.last_generation_id
          FROM public.tokentracker_leaderboard_publish_watermarks w
          WHERE w.period = p_period
            AND w.from_day = p_from_day
            AND w.to_day = p_to_day
            AND w.last_generation_id IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM public.tokentracker_leaderboard_snapshots s2
              WHERE s2.period = p_period
                AND s2.from_day = p_from_day
                AND s2.to_day = p_to_day
                AND s2.snapshot_id = w.last_generation_id
            )
          LIMIT 1
        ),
        (
          SELECT s3.snapshot_id
          FROM public.tokentracker_leaderboard_snapshots s3
          WHERE s3.period = p_period
            AND s3.from_day = p_from_day
            AND s3.to_day = p_to_day
            AND s3.device_id = ''
            AND s3.snapshot_id IS NOT NULL
          ORDER BY s3.generated_at DESC, s3.snapshot_id DESC
          LIMIT 1
        )
      ) AS snapshot_id
  ), visible AS (
    SELECT
      s.user_id, s.display_name, s.avatar_url, s.github_url,
      s.total_tokens, s.estimated_cost_usd,
      s.gpt_tokens, s.claude_tokens, s.gemini_tokens, s.cursor_tokens,
      s.opencode_tokens, s.openclaw_tokens, s.hermes_tokens, s.kiro_tokens,
      s.copilot_tokens, s.kimi_tokens, s.zcode_tokens, s.dsh_tokens,
      s.trae_cn_tokens, s.workbuddy_tokens, s.workbuddy_ai_tokens,
      s.antigravity_tokens, s.qoder_tokens, s.qoder_cn_tokens,
      s.codearts_tokens, s.agent2api_tokens, s.other_tokens,
      s.generated_at, s.snapshot_id,
      COALESCE(st.leaderboard_anonymous, false) AS live_anonymous,
      CASE
        WHEN COALESCE(st.leaderboard_anonymous, false) THEN NULL
        WHEN COALESCE(st.show_github_url, false) THEN st.github_url
        ELSE NULL
      END AS live_github_url,
      CASE
        WHEN COALESCE(st.leaderboard_anonymous, false) THEN NULL
        WHEN p.user_id IS NOT NULL THEN p.avatar_url
        ELSE s.avatar_url
      END AS live_avatar_url,
      ROW_NUMBER() OVER (
        ORDER BY s.total_tokens DESC NULLS LAST, s.user_id
      ) AS public_rank,
      (SELECT COUNT(*)
         FROM public.tokentracker_leaderboard_snapshots d
        WHERE d.user_id = s.user_id AND d.period = s.period
          AND d.from_day = s.from_day AND d.to_day = s.to_day
          AND d.device_id <> ''
          AND (ts.snapshot_id IS NULL OR d.snapshot_id = ts.snapshot_id)) AS device_count,
      CASE WHEN COALESCE(st.leaderboard_anonymous, false) THEN '[]'::jsonb
        ELSE COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
              'device_id', d.device_id,
              'device_label', d.device_label,
              'display_name', d.display_name,
              'total_tokens', d.total_tokens,
              'estimated_cost_usd', d.estimated_cost_usd,
              'gpt_tokens', d.gpt_tokens,
              'claude_tokens', d.claude_tokens,
              'gemini_tokens', d.gemini_tokens,
              'cursor_tokens', d.cursor_tokens,
              'opencode_tokens', d.opencode_tokens,
              'openclaw_tokens', d.openclaw_tokens,
              'hermes_tokens', d.hermes_tokens,
              'kiro_tokens', d.kiro_tokens,
              'copilot_tokens', d.copilot_tokens,
              'kimi_tokens', d.kimi_tokens,
              'zcode_tokens', d.zcode_tokens,
              'dsh_tokens', d.dsh_tokens,
              'trae_cn_tokens', d.trae_cn_tokens,
              'workbuddy_tokens', d.workbuddy_tokens,
              'workbuddy_ai_tokens', d.workbuddy_ai_tokens,
              'antigravity_tokens', d.antigravity_tokens,
              'qoder_tokens', d.qoder_tokens,
              'qoder_cn_tokens', d.qoder_cn_tokens,
              'codearts_tokens', d.codearts_tokens,
              'agent2api_tokens', d.agent2api_tokens,
              'other_tokens', d.other_tokens,
              'generated_at', d.generated_at,
              'snapshot_id', d.snapshot_id
            ) ORDER BY d.total_tokens DESC NULLS LAST, d.device_id)
          FROM public.tokentracker_leaderboard_snapshots d
          WHERE d.user_id = s.user_id AND d.period = s.period
            AND d.from_day = s.from_day AND d.to_day = s.to_day
            AND d.device_id <> '' AND COALESCE(d.total_tokens, 0) > 0
            AND (ts.snapshot_id IS NULL OR d.snapshot_id = ts.snapshot_id)
        ), '[]'::jsonb)
      END AS devices
    FROM public.tokentracker_leaderboard_snapshots s
    CROSS JOIN target_snapshot ts
    JOIN public.tokentracker_user_settings st ON st.user_id = s.user_id
    LEFT JOIN public.tokentracker_user_profiles p ON p.user_id = s.user_id
    WHERE s.period = p_period
      AND s.from_day = p_from_day
      AND s.to_day = p_to_day
      AND s.device_id = ''
      AND (ts.snapshot_id IS NULL OR s.snapshot_id = ts.snapshot_id)
      AND st.leaderboard_public IS TRUE
      AND COALESCE(s.total_tokens, 0) > 0
      AND NOT (s.user_id = ANY (COALESCE(p_blocked_user_ids, ARRAY[]::uuid[])))
  ), page_rows AS (
    SELECT v.*
    FROM visible v
    ORDER BY v.public_rank
    LIMIT GREATEST(COALESCE(p_limit, 20), 0)
    OFFSET GREATEST(COALESCE(p_offset, 0), 0)
  )
  SELECT jsonb_build_object(
    'snapshot_id', (SELECT snapshot_id FROM target_snapshot),
    'generated_at', (SELECT MAX(generated_at) FROM visible),
    'total_entries', (SELECT COUNT(*) FROM visible),
    'unique_user_count', (SELECT COUNT(DISTINCT user_id) FROM visible),
    'active_device_count', (SELECT COALESCE(SUM(device_count), 0) FROM visible),
    'focus_rank', (
      SELECT v.public_rank FROM visible v
      WHERE v.user_id = p_focus_user_id
      ORDER BY v.public_rank
      LIMIT 1
    ),
    'entries', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'user_id', CASE WHEN p.live_anonymous THEN NULL ELSE p.user_id END,
          'device_id', '',
          'display_name', CASE WHEN p.live_anonymous THEN 'Anonymous' ELSE p.display_name END,
          'avatar_url', p.live_avatar_url,
          'github_url', p.live_github_url,
          'rank', p.public_rank,
          'total_tokens', p.total_tokens,
          'estimated_cost_usd', p.estimated_cost_usd,
          'gpt_tokens', p.gpt_tokens,
          'claude_tokens', p.claude_tokens,
          'gemini_tokens', p.gemini_tokens,
          'cursor_tokens', p.cursor_tokens,
          'opencode_tokens', p.opencode_tokens,
          'openclaw_tokens', p.openclaw_tokens,
          'hermes_tokens', p.hermes_tokens,
          'kiro_tokens', p.kiro_tokens,
          'copilot_tokens', p.copilot_tokens,
          'kimi_tokens', p.kimi_tokens,
          'zcode_tokens', p.zcode_tokens,
          'dsh_tokens', p.dsh_tokens,
          'trae_cn_tokens', p.trae_cn_tokens,
          'workbuddy_tokens', p.workbuddy_tokens,
          'workbuddy_ai_tokens', p.workbuddy_ai_tokens,
          'antigravity_tokens', p.antigravity_tokens,
          'qoder_tokens', p.qoder_tokens,
          'qoder_cn_tokens', p.qoder_cn_tokens,
          'codearts_tokens', p.codearts_tokens,
          'agent2api_tokens', p.agent2api_tokens,
          'other_tokens', p.other_tokens,
          'generated_at', p.generated_at,
          'snapshot_id', p.snapshot_id,
          'is_anonymous', p.live_anonymous,
          'device_count', p.device_count,
          'devices', p.devices
        )
        ORDER BY p.public_rank
      )
      FROM page_rows p
    ), '[]'::jsonb)
  );
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_public_page(text, date, date, integer, integer, uuid[], uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_public_page(text, date, date, integer, integer, uuid[], uuid)
  TO service_role, project_admin;

NOTIFY pgrst, 'reload schema';
