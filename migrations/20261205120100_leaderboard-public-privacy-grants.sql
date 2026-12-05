-- Privileges for leaderboard_public_page() live in their own migration.
-- Keeping them out of the CREATE file makes the self-host installer portable:
-- an embedded Postgres executor may resolve the function OID while parsing the
-- whole batch, before the CREATE in the same batch has executed. Dynamic SQL
-- inside DO defers that lookup to execution time.

DO $priv$
BEGIN
  EXECUTE 'REVOKE ALL ON FUNCTION public.leaderboard_public_page(text, date, date, integer, integer, uuid[], uuid[]) FROM PUBLIC';
  EXECUTE 'REVOKE ALL ON FUNCTION public.leaderboard_public_page(text, date, date, integer, integer, uuid[], uuid[]) FROM anon';
  EXECUTE 'REVOKE ALL ON FUNCTION public.leaderboard_public_page(text, date, date, integer, integer, uuid[], uuid[]) FROM authenticated';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.leaderboard_public_page(text, date, date, integer, integer, uuid[], uuid[]) TO project_admin';
END
$priv$;
