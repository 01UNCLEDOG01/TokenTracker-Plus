-- Self-host: restore the write-path cache invalidation (step 32).
--
-- Step 31 (2026-12-01) removed the four write-path invalidation triggers
-- because they made the account aggregate permanently cold: every upload
-- deleted every aggregate-cache row of that user, so every read re-scanned
-- the account's hourly rows (measured 1.6-3.4s alone, 5.3-6.1s under the
-- dashboard's five-way fan-out) and the local proxy's 8s budget lost the
-- race. The owner-visible symptom was "云端汇总暂时不可达" on every read.
--
-- That removal broke a product invariant the project's own tests encode:
-- an upload must be visible in the very next account read (whole-row
-- corrections, the trae-cn evidence fold, the Qoder fold). Step 31 is
-- already installed on the live instance and its checksum is frozen, so the
-- invalidation is restored here as a new step instead of an edit.
--
-- The real fix for the cost was already in step 31: the cache TTL was 30
-- seconds while the dashboard polls every 2 minutes, so the cache could
-- never be reused. At 5 minutes it survives between uploads, and an upload
-- still forces a fresh read. Freshness is unchanged; the repeated cold
-- scans are gone.
--
-- The DELETE triggers were never dropped (a corrected row must not stay in
-- a cached aggregate) and stay as they are.

DROP TRIGGER IF EXISTS self_host_hourly_insert_cache ON public.tokentracker_hourly;
CREATE TRIGGER self_host_hourly_insert_cache AFTER INSERT ON public.tokentracker_hourly
  REFERENCING NEW TABLE AS changed_new FOR EACH STATEMENT EXECUTE FUNCTION public.self_host_invalidate_usage_cache();

DROP TRIGGER IF EXISTS self_host_hourly_update_cache ON public.tokentracker_hourly;
CREATE TRIGGER self_host_hourly_update_cache AFTER UPDATE ON public.tokentracker_hourly
  REFERENCING OLD TABLE AS changed_old NEW TABLE AS changed_new FOR EACH STATEMENT EXECUTE FUNCTION public.self_host_invalidate_usage_cache();

DROP TRIGGER IF EXISTS self_host_sessions_insert_cache ON public.tokentracker_account_session_states;
CREATE TRIGGER self_host_sessions_insert_cache AFTER INSERT ON public.tokentracker_account_session_states
  REFERENCING NEW TABLE AS changed_new FOR EACH STATEMENT EXECUTE FUNCTION public.self_host_invalidate_usage_cache();

DROP TRIGGER IF EXISTS self_host_sessions_update_cache ON public.tokentracker_account_session_states;
CREATE TRIGGER self_host_sessions_update_cache AFTER UPDATE ON public.tokentracker_account_session_states
  REFERENCING OLD TABLE AS changed_old NEW TABLE AS changed_new FOR EACH STATEMENT EXECUTE FUNCTION public.self_host_invalidate_usage_cache();
