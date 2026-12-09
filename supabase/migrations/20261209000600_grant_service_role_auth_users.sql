-- Supabase's service_role has no SELECT on auth.users by default, while the
-- self-host RPCs (e.g. cloud_issue_device_token / cloud_membership) verify user
-- existence through auth.users. Without this grant, every service-role
-- PostgREST RPC call fails with SQLSTATE 42501 and the Edge Functions surface it
-- as 503 cloud_access_unavailable (cloud sync never uploads).
--
-- Fresh installations already receive this grant from the generated init
-- migration; this standalone migration repairs projects initialized before the
-- grant was added to the generator.
GRANT SELECT ON auth.users TO service_role;

NOTIFY pgrst, 'reload schema';
