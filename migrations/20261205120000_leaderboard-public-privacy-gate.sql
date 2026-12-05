-- Leaderboard privacy gate (2026-12-05).
--
-- Problem: the public leaderboard reader selected snapshot rows with no privacy
-- filter, paginated and counted BEFORE excluding private users, and the profile
-- endpoint treated "appears in a snapshot" as public consent. The snapshot is a
-- service-role-only materialisation, not a consent record: consent lives in
-- tokentracker_user_settings.leaderboard_public and can change between refreshes.
--
-- This migration:
--   1. restores the is_public column on self-host reconstructions (hosted has it);
--   2. adds leaderboard_public_page(), which applies the LIVE privacy flag, ban
--      list, pagination and count in one query, so ranks are contiguous and the
--      total never counts a hidden row;
--   3. exposes the three different population counts (entries / users / devices)
--      instead of pretending every snapshot row is a user.
--
-- Rollback: DROP FUNCTION public.leaderboard_public_page(...); the is_public
-- column is additive and safe to leave in place.

ALTER TABLE public.tokentracker_leaderboard_snapshots
  ADD COLUMN IF NOT EXISTS is_public boolean;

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
  WITH visible AS (
    SELECT
      s.*,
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
        ORDER BY s.rank NULLS LAST, s.total_tokens DESC NULLS LAST, s.user_id, s.device_id
      ) AS public_rank
    FROM public.tokentracker_leaderboard_snapshots s
    -- INNER JOIN is deliberate: no settings row means the user never opted in
    -- (the writer treats a missing row as private too).
    JOIN public.tokentracker_user_settings st ON st.user_id = s.user_id
    LEFT JOIN public.tokentracker_user_profiles p ON p.user_id = s.user_id
    WHERE s.period = p_period
      AND s.from_day = p_from_day
      AND s.to_day = p_to_day
      -- LIVE consent, not the stale snapshot flag. A user who flips
      -- leaderboard_public=false disappears on the next request even if the
      -- 10-minute snapshot refresh has not run yet.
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
    'total_entries', (SELECT COUNT(*) FROM visible),
    'unique_user_count', (SELECT COUNT(DISTINCT user_id) FROM visible),
    'active_device_count', (
      SELECT COUNT(DISTINCT COALESCE(NULLIF(device_id, ''), user_id::text)) FROM visible
    ),
    'focus_rank', (
      SELECT v.public_rank FROM visible v
      WHERE v.user_id = p_focus_user_id
      ORDER BY v.public_rank
      LIMIT 1
    ),
    'entries', COALESCE((
      SELECT jsonb_agg(
        -- Explicit allow-list: never leak the snapshot PK, raw window
        -- columns, live_* helper columns, models or any future internal column.
        jsonb_build_object(
          'user_id', CASE WHEN p.live_anonymous THEN NULL ELSE p.user_id END,
          'device_id', CASE WHEN p.live_anonymous THEN '' ELSE p.device_id END,
          'display_name', CASE WHEN p.live_anonymous THEN 'Anonymous' ELSE p.display_name END,
          'avatar_url', p.live_avatar_url,
          'github_url', p.live_github_url,
          'rank', p.public_rank,
          'total_tokens', p.total_tokens,
          'estimated_cost_usd', p.estimated_cost_usd,
          'input_tokens', p.input_tokens,
          'output_tokens', p.output_tokens,
          'cached_input_tokens', p.cached_input_tokens,
          'conversation_count', p.conversation_count,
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
          'is_anonymous', p.live_anonymous
        )
        ORDER BY p.public_rank
      )
      FROM page_rows p
    ), '[]'::jsonb)
  );
$func$;