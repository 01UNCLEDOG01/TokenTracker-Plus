-- ═══════════════════════════════════════════════════════════════════════════
-- 2026-12-13 (second pass) — restore the per-model conversation count in the
-- account model-breakdown wire.
--
-- Owner ruling: "现在全部请求数都恢复" — the account view's model rows had
-- been silently zero on request counts since the compact wire dropped the
-- `conversations` column (the grouped layer always carried it; the compact
-- re-aggregation read only token/cost slots). Slot 12 restores it. The UI
-- still hides the count on credit-only rows (credit-billed TRAE CN sessions
-- don't report tokens — a wrong number is worse than none); that gate lives in
-- the dashboard, not here: the data ships regardless.
--
-- Compatibility: the wire packer trims trailing zeros and both decoders
-- (edge + dashboard) read trailing slots length-conditionally, so old
-- edges/new SQL and new edges/old SQL both degrade to 0 conversations —
-- exact byte-compatible output for every legacy client. The grouped-layer
-- cache (tokentracker_account_usage_cache) already carries `conversations`,
-- so no cache invalidation is needed: this only re-packs what was already
-- there.
--
-- Body = the 20261213060000 definitions verbatim plus the conversations
-- column (compact) and row->12 (wire).
-- ═══════════════════════════════════════════════════════════════════════════

-- ─────────────────────────────────────────────────────────────────────────────
-- account_model_breakdown_compact: dims gain a 13th slot (12 = conversations,
-- summed over the whole [from, to] window per source/model/tier).
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.account_model_breakdown_compact(
  p_user_id uuid,
  p_device_id uuid,
  p_from timestamptz,
  p_to timestamptz,
  p_tz text,
  p_offset_min integer,
  p_range_from text,
  p_range_to text
) RETURNS jsonb
LANGUAGE sql
VOLATILE
SET search_path TO 'public', 'pg_temp'
SET statement_timeout TO '15s'
AS $fn$
  WITH raw AS (
    SELECT public.account_usage_grouped_cached(
      p_user_id, p_device_id, p_from, p_to, 'day', p_tz, p_offset_min
    ) AS j
  ), g AS (
    SELECT
      e->>'bucket' AS bucket,
      e->>'source' AS source,
      e->>'model' AS model,
      e->>'pricing_tier' AS pricing_tier,
      COALESCE((e->>'total_tokens')::bigint, 0) AS total_tokens,
      COALESCE((e->>'input_tokens')::bigint, 0) AS input_tokens,
      COALESCE((e->>'output_tokens')::bigint, 0) AS output_tokens,
      COALESCE((e->>'cached_input_tokens')::bigint, 0) AS cached_input_tokens,
      COALESCE((e->>'cache_creation_input_tokens')::bigint, 0) AS cache_creation_input_tokens,
      COALESCE((e->>'reasoning_output_tokens')::bigint, 0) AS reasoning_output_tokens,
      COALESCE((e->>'cache_observed_input_tokens')::bigint, 0) AS cache_observed_input_tokens,
      COALESCE((e->>'credits')::numeric, 0) AS credits,
      COALESCE((e->>'cost_cny')::numeric, 0) AS cost_cny,
      COALESCE((e->>'conversations')::bigint, 0) AS conversations
    FROM raw, jsonb_array_elements(raw.j) e
  ), dims AS (
    SELECT source, model, pricing_tier,
      SUM(total_tokens) AS tt,
      SUM(input_tokens) AS i,
      SUM(output_tokens) AS o,
      SUM(cached_input_tokens) AS cr,
      SUM(cache_creation_input_tokens) AS cw,
      SUM(reasoning_output_tokens) AS rs,
      SUM(cache_observed_input_tokens) AS ob,
      SUM(credits) AS crd,
      SUM(cost_cny) AS cny,
      SUM(conversations) AS conv
    FROM g
    WHERE bucket >= p_range_from AND bucket <= p_range_to
    GROUP BY source, model, pricing_tier
  )
  SELECT COALESCE(
    (SELECT jsonb_agg(jsonb_build_array(source, model, pricing_tier, tt, i, o, cr, cw, rs, ob, crd, cny, conv)
                      ORDER BY source, model, pricing_tier) FROM dims),
    '[]'::jsonb)
$fn$;

REVOKE ALL ON FUNCTION public.account_model_breakdown_compact(uuid, uuid, timestamptz, timestamptz, text, integer, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_model_breakdown_compact(uuid, uuid, timestamptz, timestamptz, text, integer, text, text) TO project_admin;

-- ─────────────────────────────────────────────────────────────────────────────
-- account_model_breakdown_wire: pack the new trailing slot. The packer trims
-- trailing zeros, and the TypeScript decoders default missing trailing slots
-- to 0, so old edges/new SQL and new edges/old SQL both degrade to "no
-- conversations". Body = the 20261213060000 definition verbatim plus row->12.
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.account_model_breakdown_wire(
  p_user_id uuid,
  p_device_id uuid,
  p_from timestamptz,
  p_to timestamptz,
  p_tz text,
  p_offset_min integer,
  p_range_from text,
  p_range_to text
) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER
SET search_path TO 'public', 'pg_temp'
SET statement_timeout TO '15s'
AS $fn$

  WITH raw AS MATERIALIZED (SELECT public.account_model_breakdown_compact(p_user_id, p_device_id, p_from, p_to, p_tz, p_offset_min, p_range_from, p_range_to) AS j),
  dims AS (
    SELECT value AS row, ordinality AS ord
    FROM raw, jsonb_array_elements(raw.j) WITH ORDINALITY
  ), sources AS (
    SELECT name, row_number() OVER (ORDER BY name) - 1 AS idx
    FROM (SELECT DISTINCT row->0 AS name FROM dims) names
  ), models AS (
    SELECT name, row_number() OVER (ORDER BY name) - 1 AS idx
    FROM (SELECT DISTINCT row->1 AS name FROM dims) names
  ), tiers AS (
    SELECT name, row_number() OVER (ORDER BY name) - 1 AS idx
    FROM (SELECT DISTINCT row->2 AS name FROM dims) names
  ), indexed AS (
    SELECT ord, jsonb_build_array(s.idx, m.idx, t.idx, row->3, row->4, row->5, row->6, row->7, row->8, row->9, row->10, row->11, row->12) AS row
    FROM dims
    JOIN sources s ON s.name = row->0
    JOIN models m ON m.name = row->1
    JOIN tiers t ON t.name = row->2
  ), packed_dims AS (
    SELECT ord, (
      SELECT jsonb_agg(value ORDER BY token_ord)
      FROM jsonb_array_elements(row) WITH ORDINALITY AS tokens(value, token_ord)
      WHERE token_ord <= GREATEST(3, COALESCE((
        SELECT MAX(last_ord)
        FROM jsonb_array_elements(row) WITH ORDINALITY AS last_value(value, last_ord)
        WHERE last_value.value <> '0'::jsonb
      ), 3))
    ) AS row FROM indexed
  ), candidate AS (
    SELECT jsonb_build_object(
      'source_names', COALESCE((SELECT jsonb_agg(name ORDER BY idx) FROM sources), '[]'::jsonb),
      'model_names', COALESCE((SELECT jsonb_agg(name ORDER BY idx) FROM models), '[]'::jsonb),
      'pricing_tiers', COALESCE((SELECT jsonb_agg(name ORDER BY idx) FROM tiers), '[]'::jsonb),
      'dims', COALESCE((SELECT jsonb_agg(row ORDER BY ord) FROM packed_dims), '[]'::jsonb)
    ) AS wire FROM raw
  )
  SELECT CASE WHEN octet_length(wire::text) < octet_length(raw.j::text)
    THEN wire ELSE raw.j END
  FROM candidate CROSS JOIN raw
$fn$;

REVOKE EXECUTE ON FUNCTION public.account_model_breakdown_wire(uuid, uuid, timestamptz, timestamptz, text, integer, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_model_breakdown_wire(uuid, uuid, timestamptz, timestamptz, text, integer, text, text) TO project_admin;
