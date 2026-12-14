-- TT-LB-02 W8-B: Tighten accounting epoch UPDATE triggers so tie-breaker and
-- owner-selection columns (`tokentracker_hourly.updated_at`,
-- `tokentracker_hourly.archive_revision`, `tokentracker_devices.created_at`)
-- are NEVER ignored, while zero-row DML and byte-identical no-op updates
-- continue to suppress spurious epoch bumps.
--
-- Leaves step 38 and earlier migrations untouched with intact checksums.

DO $w8_triggers$ BEGIN
  -- 1. tokentracker_hourly: only ignore `created_at` (never read by dedup,
  -- canonical tie-breaking, archive priority, or pricing). Both `updated_at`
  -- (ORDER BY ... updated_at DESC) and `archive_revision` (ORDER BY
  -- archive_revision DESC + per-key deletion proof) remain tracked.
  DROP TRIGGER IF EXISTS tokentracker_hourly_w7c_epoch_upd ON public.tokentracker_hourly;
  CREATE TRIGGER tokentracker_hourly_w7c_epoch_upd
    AFTER UPDATE ON public.tokentracker_hourly
    REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION public.leaderboard_epoch_upd_trig('created_at');

  -- 2. tokentracker_devices: stop ignoring `created_at` (used by
  -- leaderboard_source_owner ORDER BY d.created_at ASC, d.id ASC). Keep
  -- ignoring platform/machine_id/name_customized/default_device_name/
  -- last_seen_at/updated_at heartbeats that never alter ownership or labels.
  DROP TRIGGER IF EXISTS tokentracker_devices_w7c_epoch_upd ON public.tokentracker_devices;
  CREATE TRIGGER tokentracker_devices_w7c_epoch_upd
    AFTER UPDATE ON public.tokentracker_devices
    REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION public.leaderboard_epoch_upd_trig(
      'platform,machine_id,name_customized,default_device_name,last_seen_at,updated_at'
    );
END $w8_triggers$;
