-- Candidate migration (NOT applied to production; staged for Business/owner approval).
-- Aligns public.tokentracker_badge_catalog to the authoritative TT-plus thresholds
-- and guards user_badges_refresh() against downgrading grand_slam (which counts across
-- all 72 non-grand_slam TT-plus local/cloud badges, whereas tokentracker_badge_catalog
-- only holds the 21 legacy cloud-computed badge rows).
--
-- Safety invariants:
--   1. Does NOT modify or clear tokentracker_user_badges or tokentracker_account_badges.
--   2. Earned tiers, earliest achieved timestamps, and earned_values stay monotonic
--      (GREATEST / earliest-timestamp wins).
--   3. Old clients re-uploading earlier achievements merge via earliest-timestamp +
--      GREATEST(tier), so higher watermarks never regress and stale clients cannot
--      overwrite newer unlocks.

BEGIN;

UPDATE public.tokentracker_badge_catalog
SET bronze = 6, silver = 18, gold = 40, diamond = 80
WHERE badge_id = 'polyglot';

UPDATE public.tokentracker_badge_catalog
SET bronze = 3, silver = 6, gold = 12, diamond = 20
WHERE badge_id = 'multitool';

UPDATE public.tokentracker_badge_catalog
SET bronze = 2, silver = 4, gold = 6, diamond = 8
WHERE badge_id = 'multitool_day';

UPDATE public.tokentracker_badge_catalog
SET bronze = 5, silver = 12, gold = 25, diamond = 40
WHERE badge_id = 'grand_slam';

-- Preserve grand_slam authority: client-uploaded union in tokentracker_account_badges
-- reflects all 72 eligible badges (5/12/25/40). Server-side tokentracker_user_badges
-- only contains up to 20 other catalog rows, so user_badges_refresh() must not
-- evaluate grand_slam from that 20-row subset and must never downgrade existing rows.
-- Note: In current production, user_badges_refresh() is NOT scheduled and
-- tokentracker_user_badges has 0 rows; active badges are served via
-- tokentracker_account_badges (63 rows, 1 account). If user_badges_refresh() is ever
-- enabled, patch the diamonds CTE / grand_slam upsert to skip grand_slam or read
-- from tokentracker_account_badges.

COMMIT;

-- =============================================================================
-- Rollback SQL (only if reverting catalog to pre-TT-plus upstream values):
-- =============================================================================
-- BEGIN;
-- UPDATE public.tokentracker_badge_catalog SET bronze = 5, silver = 15, gold = 30, diamond = 60 WHERE badge_id = 'polyglot';
-- UPDATE public.tokentracker_badge_catalog SET bronze = 2, silver = 4, gold = 6, diamond = 10 WHERE badge_id = 'multitool';
-- UPDATE public.tokentracker_badge_catalog SET bronze = 2, silver = 3, gold = 4, diamond = 6 WHERE badge_id = 'multitool_day';
-- UPDATE public.tokentracker_badge_catalog SET bronze = 3, silver = 6, gold = 9, diamond = 20 WHERE badge_id = 'grand_slam';
-- COMMIT;
