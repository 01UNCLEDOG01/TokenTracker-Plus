-- Grant the private Agent2API/Antigravity alias map to the same role that
-- executes the self-host RPC functions. Clean PGlite installs create tables as
-- the bootstrap role, so CREATE TABLE alone is not enough.
ALTER TABLE public.tokentracker_agent2api_antigravity_model_aliases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.tokentracker_agent2api_antigravity_model_aliases FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.tokentracker_agent2api_antigravity_model_aliases TO project_admin;
