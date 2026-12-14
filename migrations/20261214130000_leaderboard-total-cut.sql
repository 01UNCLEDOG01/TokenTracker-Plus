-- W6-A: total shard must not read the full total rollup when p_to is before
-- the rollup's through mark. The rollup table has no day dimension, so the
-- only safe reconstruction for an earlier p_to is canonical history up to p_to.

CREATE OR REPLACE FUNCTION public.leaderboard_usage_grouped_total_shard(
  p_to timestamptz,
  p_user_from uuid,
  p_user_to uuid
) RETURNS jsonb
LANGUAGE plpgsql STABLE
SET search_path TO public, pg_temp
SET work_mem TO '48MB'
SET hash_mem_multiplier TO '2'
SET statement_timeout TO '8s'
AS $func$
DECLARE
  v_through timestamptz;
  v_cut timestamptz;
  v_result jsonb;
BEGIN
  SELECT m.through INTO v_through
  FROM public.tokentracker_leaderboard_rollup_meta_v2 m
  WHERE m.id = 1;

  IF v_through IS NULL THEN
    RAISE EXCEPTION 'leaderboard v2 rollup is not initialized';
  END IF;

  -- A historical total read must never see rows after p_to. When p_to is
  -- before through, the total rollup is a full-history aggregate and cannot
  -- be clipped; rebuild that window from canonical hourly rows instead.
  IF p_to < v_through THEN
    SELECT COALESCE(jsonb_agg(to_jsonb(per_usm.*)), '[]'::jsonb)
    INTO v_result
    FROM (
      SELECT
        c.user_id, c.source, c.model,
        public.leaderboard_pricing_tier(c.model, c.hour_start) AS pricing_tier,
        SUM(c.total_tokens)::bigint AS total_tokens,
        SUM(c.input_tokens)::bigint AS input_tokens,
        SUM(c.output_tokens)::bigint AS output_tokens,
        SUM(c.cached_input_tokens)::bigint AS cached_input_tokens,
        SUM(c.cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
        SUM(c.reasoning_output_tokens)::bigint AS reasoning_output_tokens
      FROM public.leaderboard_canonical_hourly(
        '1970-01-01T00:00:00Z'::timestamptz, p_to, p_user_from, p_user_to
      ) c
      WHERE (p_user_from IS NULL OR c.user_id >= p_user_from)
        AND (p_user_to IS NULL OR c.user_id < p_user_to)
      GROUP BY c.user_id, c.source, c.model,
        public.leaderboard_pricing_tier(c.model, c.hour_start)
    ) per_usm;
    RETURN COALESCE(v_result, '[]'::jsonb);
  END IF;

  v_cut := date_trunc('day', LEAST(v_through, p_to) AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';

  SELECT COALESCE(jsonb_agg(to_jsonb(per_usm.*)), '[]'::jsonb)
  INTO v_result
  FROM (
    SELECT
      u.user_id, u.source, u.model, u.pricing_tier,
      SUM(u.total_tokens)::bigint AS total_tokens,
      SUM(u.input_tokens)::bigint AS input_tokens,
      SUM(u.output_tokens)::bigint AS output_tokens,
      SUM(u.cached_input_tokens)::bigint AS cached_input_tokens,
      SUM(u.cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
      SUM(u.reasoning_output_tokens)::bigint AS reasoning_output_tokens
    FROM (
      SELECT
        r.user_id, r.source, r.model, r.pricing_tier,
        r.total_tokens, r.input_tokens, r.output_tokens,
        r.cached_input_tokens, r.cache_creation_input_tokens,
        r.reasoning_output_tokens
      FROM public.tokentracker_leaderboard_rollup_total_v2 r
      WHERE (p_user_from IS NULL OR r.user_id >= p_user_from)
        AND (p_user_to IS NULL OR r.user_id < p_user_to)

      UNION ALL

      SELECT
        c.user_id, c.source, c.model,
        public.leaderboard_pricing_tier(c.model, c.hour_start) AS pricing_tier,
        c.total_tokens, c.input_tokens, c.output_tokens,
        c.cached_input_tokens, c.cache_creation_input_tokens,
        c.reasoning_output_tokens
      FROM public.leaderboard_canonical_hourly(v_cut, p_to, p_user_from, p_user_to) c
      WHERE (p_user_from IS NULL OR c.user_id >= p_user_from)
        AND (p_user_to IS NULL OR c.user_id < p_user_to)
    ) u
    GROUP BY u.user_id, u.source, u.model, u.pricing_tier
  ) per_usm;

  RETURN COALESCE(v_result, '[]'::jsonb);
END
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_usage_grouped_total_shard(timestamptz, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_usage_grouped_total_shard(timestamptz, uuid, uuid)
  TO service_role, project_admin;

NOTIFY pgrst, 'reload schema';
