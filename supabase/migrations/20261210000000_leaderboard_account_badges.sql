-- Self-host (InsForge/PGlite) counterpart of the Supabase leaderboard badge RPC.
-- Generated source: scripts/supabase/build-migrations.cjs (kept in sync by hand).
-- Leaderboard badges read the account ledger written by tokentracker-badge-sync,
-- not the older tokentracker_user_badges table. Same compact shape as
-- user_badges_compact so the edge function mapper stays unchanged.
CREATE OR REPLACE FUNCTION public.leaderboard_account_badges_compact(p_user_ids uuid[])
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO '5s'
AS $func$
  SELECT COALESCE(jsonb_object_agg(user_id::text, payload), '{}'::jsonb)
  FROM (
    SELECT b.user_id, jsonb_build_object(
      'badges', jsonb_agg(jsonb_build_object('id', b.badge_id, 'tier', b.tier) ORDER BY b.tier DESC, b.badge_id) FILTER (WHERE b.rn <= 3),
      'badge_count', count(*)::integer
    ) AS payload
    FROM (
      SELECT b.*, row_number() OVER (PARTITION BY b.user_id ORDER BY b.tier DESC, b.badge_id) AS rn
      FROM public.tokentracker_account_badges b
      WHERE b.user_id = ANY(p_user_ids) AND COALESCE(b.tier, 0) > 0
    ) b
    GROUP BY b.user_id
  ) t;
$func$;
REVOKE ALL ON FUNCTION public.leaderboard_account_badges_compact(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_account_badges_compact(uuid[]) TO service_role;


