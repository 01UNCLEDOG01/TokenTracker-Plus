-- Explicit CAS version for the perks claim ledger (review L).
--
-- updated_at is wall-clock text and two writes can share a millisecond; a
-- compare-and-swap on it can then accept both writers. claims_revision is a
-- monotonic per-account counter used by tokentracker-public-visibility.
--
-- Rollback: the column is additive; dropping it requires reverting the edge
-- function first.

ALTER TABLE public.tokentracker_user_settings
  ADD COLUMN IF NOT EXISTS claims_revision bigint NOT NULL DEFAULT 0;

-- The hosted schema already has the ledger column; the self-host
-- reconstruction did not. CAS writes need it on both deployments.
ALTER TABLE public.tokentracker_user_settings
  ADD COLUMN IF NOT EXISTS perks_claims jsonb;