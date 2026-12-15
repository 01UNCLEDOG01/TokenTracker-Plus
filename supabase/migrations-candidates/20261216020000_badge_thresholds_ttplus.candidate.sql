-- Candidate migration (NOT applied to production; staged for Business/owner approval).
-- Aligns public.tokentracker_badge_catalog to the authoritative TT-plus thresholds.
--
-- Scope & retirement boundaries:
--   1. The legacy server-side grand_slam computation path (`user_badges_refresh()` /
--      `tokentracker_user_badges`) remains RETIRED and disabled, and must NOT be
--      re-enabled. Active multi-device achievements use the client-computed union
--      stored in `tokentracker_account_badges` (where all 72 eligible TT-plus
--      badges are evaluated locally and `grand_slam` 5/12/25/40 is reachable).
--   2. Does NOT modify, clear, or recalculate `tokentracker_account_badges` or
--      `tokentracker_user_badges` history.
--   3. Earned tiers, earliest achieved timestamps, and earned_values remain
--      monotonic (`GREATEST` / earliest-timestamp wins), so old clients
--      re-uploading earlier unlocks cannot downgrade existing high-water tiers.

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

COMMIT;

-- =============================================================================
-- Rollback SQL (only if reverting catalog to pre-TT-plus values):
-- =============================================================================
-- BEGIN;
-- UPDATE public.tokentracker_badge_catalog SET bronze = 5, silver = 15, gold = 30, diamond = 60 WHERE badge_id = 'polyglot';
-- UPDATE public.tokentracker_badge_catalog SET bronze = 2, silver = 4, gold = 6, diamond = 10 WHERE badge_id = 'multitool';
-- UPDATE public.tokentracker_badge_catalog SET bronze = 2, silver = 3, gold = 4, diamond = 6 WHERE badge_id = 'multitool_day';
-- UPDATE public.tokentracker_badge_catalog SET bronze = 3, silver = 6, gold = 9, diamond = 20 WHERE badge_id = 'grand_slam';
-- COMMIT;
