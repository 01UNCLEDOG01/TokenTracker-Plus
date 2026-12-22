-- step 59: TRAE 缓存折价的两个断点修复（排行榜路径）
--
-- 缺陷 1（口径违反合同）：docs/audits/TT-LB-02/17-W5-pricing-contract.md §3 规定
--   `cache_observed_input_tokens` 为 NULL 时必须“视为未测量”，整段输入侧可折价。
--   但所有分量 RPC 的 CASE 写成
--     ELSE GREATEST(0, LEAST(inputSide - cache_observed_input_tokens, input_tokens))
--   NULL 参与运算后整条表达式退化为 NULL，GREATEST(0, NULL) = 0，
--   于是 eligible_fold_input_tokens = 0 —— 恰好等于“已测满、不可折”，方向反了。
--   证据：2026-12-22 生产快照中 trae-cn 2,551 行 cache_observed 全为 NULL，
--   折价一次都没生效，13.89B token 全按 0 缓存顶格计价。
--
-- 本迁移只在最终出口重算“未测量且未观测”的分量，不动任何 token 口径、
-- 不动账本金额、不动 measured 分支，改动面收在排行榜 TRAE 分量 RPC 一层。
--
-- 缺陷 2（折价率兜底）在 Edge 侧修：见
--   supabase/functions/tokentracker-leaderboard-refresh/index.ts
--   COMMUNITY_CACHE_HIT_RATE_FALLBACK —— 无本用户/同版型证据时，
--   按 coding agent 社区实测常态中位数 90% 兜底（trace-weighted
--   prefix cache hit rate 95.7%，68 组 agent×model 中 61 组 ≥90%）。

CREATE OR REPLACE FUNCTION public.leaderboard_trae_pricing_components(
  p_from timestamptz,
  p_to timestamptz,
  p_user_from uuid DEFAULT NULL,
  p_user_to uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO '120s'
AS $func$
  WITH src AS (
    SELECT e
    FROM jsonb_array_elements(
      public.leaderboard_pricing_components_combined_v1(
        p_from, p_to, p_user_from, p_user_to, ARRAY['trae', 'trae-cn']::text[]
      )
    ) e
  ), fixed AS (
    SELECT
      e,
      CASE
        -- measured 分量：computeRowCost 已按实测缓存计过价，绝不二次折价。
        WHEN COALESCE(e->>'fold_class', '') <> 'unmeasured'
          THEN COALESCE((e->>'eligible_fold_input_tokens')::bigint, 0)
        -- 未测量且未观测（旧客户端 / TRAE 不上报缓存）：整段输入侧参与折价，
        -- 与 src/lib/local-api.js foldTraeRowCost 的 `observed == null ? 0 : ...` 对齐。
        WHEN (e->'cache_observed_input_tokens') IS NULL
          OR (e->'cache_observed_input_tokens') = 'null'::jsonb
          THEN LEAST(
            GREATEST(0,
              COALESCE((e->>'input_tokens')::bigint, 0)
              + COALESCE((e->>'cached_input_tokens')::bigint, 0)
              + COALESCE((e->>'cache_creation_input_tokens')::bigint, 0)),
            GREATEST(0, COALESCE((e->>'input_tokens')::bigint, 0))
          )
        ELSE COALESCE((e->>'eligible_fold_input_tokens')::bigint, 0)
      END AS eligible_fold_input_tokens_fixed
    FROM src
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'user_id', e->'user_id',
    'device_id', e->'device_id',
    'source', e->'source',
    'model', e->'model',
    'pricing_tier', e->'pricing_tier',
    'fold_class', e->'fold_class',
    'total_tokens', e->'total_tokens',
    'input_tokens', e->'input_tokens',
    'output_tokens', e->'output_tokens',
    'cached_input_tokens', e->'cached_input_tokens',
    'cache_creation_input_tokens', e->'cache_creation_input_tokens',
    'reasoning_output_tokens', e->'reasoning_output_tokens',
    'cache_observed_input_tokens', e->'cache_observed_input_tokens',
    'eligible_fold_input_tokens', eligible_fold_input_tokens_fixed,
    'total_cost_usd', COALESCE(e->'reported_cost_usd', '0'::jsonb),
    'conversations', e->'conversations',
    'credits', e->'credits',
    'cost_cny', e->'cost_cny'
  )), '[]'::jsonb)
  FROM fixed
$func$;

REVOKE ALL ON FUNCTION public.leaderboard_trae_pricing_components(timestamptz, timestamptz, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_trae_pricing_components(timestamptz, timestamptz, uuid, uuid)
  TO service_role;
-- project_admin exists only in the self-host bundle, not in the cloud project.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'project_admin') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.leaderboard_trae_pricing_components(timestamptz, timestamptz, uuid, uuid) TO project_admin';
  END IF;
END $$;

COMMENT ON FUNCTION public.leaderboard_trae_pricing_components(timestamptz, timestamptz, uuid, uuid)
  IS 'step 59: NULL cache_observed_input_tokens counts as unmeasured (contract W5 §3), so the whole input side stays fold-eligible.';
