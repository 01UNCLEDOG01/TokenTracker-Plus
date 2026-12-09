-- Supplemental tables required by tokentracker-account-skills and tokentracker-community-models

-- Per-device Skills inventory for the signed-in account view.
-- Privacy boundary: rows contain a bounded metadata manifest only (stable key,
-- display name, relative directory, tool ids, scope flags). SKILL.md content,
-- descriptions, prompts, and absolute local paths are never stored.

CREATE TABLE IF NOT EXISTS public.tokentracker_device_skill_inventories (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  device_id uuid NOT NULL REFERENCES public.tokentracker_devices(id) ON DELETE CASCADE,
  skills jsonb NOT NULL DEFAULT '[]'::jsonb,
  scanned_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, device_id),
  CONSTRAINT tokentracker_device_skill_inventories_array
    CHECK (jsonb_typeof(skills) = 'array'),
  CONSTRAINT tokentracker_device_skill_inventories_limit
    CHECK (jsonb_array_length(skills) <= 2000)
);

CREATE INDEX IF NOT EXISTS tokentracker_device_skill_inventories_device_idx
  ON public.tokentracker_device_skill_inventories (device_id);

ALTER TABLE public.tokentracker_device_skill_inventories ENABLE ROW LEVEL SECURITY;

-- Browsers must use the authenticated Edge function. Keeping the table off the
-- data API prevents callers from bypassing device ownership checks or reading
-- another user's inventory even if an SDK query is constructed manually.
REVOKE ALL ON public.tokentracker_device_skill_inventories
  FROM PUBLIC, anon, authenticated;

GRANT ALL ON TABLE public.tokentracker_device_skill_inventories TO service_role;

-- Server-maintained singleton snapshot for public community aggregates.
-- The leaderboard refresh edge function already pays for the all-time grouped
-- scan, so it writes the model totals here and the public read path stays O(1).

CREATE TABLE IF NOT EXISTS public.tokentracker_community_stats (
  id text PRIMARY KEY CHECK (id = 'total'),
  total_tokens bigint NOT NULL CHECK (total_tokens >= 0),
  top_models jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(top_models) = 'array'),
  from_day date NOT NULL,
  to_day date NOT NULL,
  generated_at timestamptz NOT NULL
);

ALTER TABLE public.tokentracker_community_stats ENABLE ROW LEVEL SECURITY;

-- This table is never read directly by browser roles. Public access goes
-- through tokentracker-community-models, while writes use the service role.
REVOKE ALL ON TABLE public.tokentracker_community_stats FROM anon, authenticated, PUBLIC;
GRANT SELECT, INSERT, UPDATE ON TABLE public.tokentracker_community_stats TO service_role;

-- Expand the singleton Global Metrics snapshot with useful, privacy-safe
-- dimensions. The public Edge Function keeps an O(1) read path; this hourly
-- refresh is the only operation that aggregates the canonical daily rollup.

ALTER TABLE public.tokentracker_community_stats
  ADD COLUMN IF NOT EXISTS provider_breakdown jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS daily_growth jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS token_mix jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS user_distribution jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS platform_distribution jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS active_developers_total integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS active_developers_30d integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tokens_30d bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS token_growth_pct numeric,
  ADD COLUMN IF NOT EXISTS developer_growth_pct numeric;

ALTER TABLE public.tokentracker_community_stats
  DROP CONSTRAINT IF EXISTS tokentracker_community_stats_provider_breakdown_check,
  ADD CONSTRAINT tokentracker_community_stats_provider_breakdown_check
    CHECK (jsonb_typeof(provider_breakdown) = 'array'),
  DROP CONSTRAINT IF EXISTS tokentracker_community_stats_daily_growth_check,
  ADD CONSTRAINT tokentracker_community_stats_daily_growth_check
    CHECK (jsonb_typeof(daily_growth) = 'array'),
  DROP CONSTRAINT IF EXISTS tokentracker_community_stats_token_mix_check,
  ADD CONSTRAINT tokentracker_community_stats_token_mix_check
    CHECK (jsonb_typeof(token_mix) = 'array'),
  DROP CONSTRAINT IF EXISTS tokentracker_community_stats_user_distribution_check,
  ADD CONSTRAINT tokentracker_community_stats_user_distribution_check
    CHECK (jsonb_typeof(user_distribution) = 'array'),
  DROP CONSTRAINT IF EXISTS tokentracker_community_stats_platform_distribution_check,
  ADD CONSTRAINT tokentracker_community_stats_platform_distribution_check
    CHECK (jsonb_typeof(platform_distribution) = 'array'),
  DROP CONSTRAINT IF EXISTS tokentracker_community_stats_developer_counts_check,
  ADD CONSTRAINT tokentracker_community_stats_developer_counts_check
    CHECK (
      active_developers_total >= 0
      AND active_developers_30d >= 0
      AND active_developers_30d <= active_developers_total
      AND tokens_30d >= 0
    );

GRANT ALL ON TABLE public.tokentracker_community_stats TO service_role;

NOTIFY pgrst, 'reload schema';
