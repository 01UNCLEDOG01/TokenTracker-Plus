-- 排行榜「按账号排名 + 设备展开」与设备行真实估价（2026-12-13，站主指令）。
--
-- 本次统一之前的三处撕裂：
--   1. leaderboard_public_page() 把账号行与设备行一起 ROW_NUMBER() 排名，
--      一个账号 N 台设备占 N+1 个名次。站主要求：榜单按账号排，账号行
--      点击后展开该账号的全部设备行（设备不占名次）。
--   2. leaderboard_device_snapshot_refresh()（2026-12-12 的 SQL cron）把
--      设备行的 estimated_cost_usd 写成 SUM(hourly.total_cost_usd)，而
--      hourly 只有少数 provider-reported 来源带真实成本（grok/cline/qoder），
--      其余恒为 0 —— 设备行显示 ¥377 / ¥0.00，与账号行（内嵌价格表对全部
--      (source, model) 粒度估价）差两个数量级，同账号三个数字互相矛盾。
--   3. 设备行拷贝账号行的 rank 再被读侧重排，排名语义混乱。
--
-- 新模型：
--   - 账号行仍由 tokentracker-leaderboard-refresh 写（唯一权威，窗口不变）。
--   - 设备行改由同一个函数在同一次运行内写：新 RPC
--     leaderboard_usage_compact_by_device 返回 (user, device, source, model,
--     tier) 规范粒度 —— 机器簇去重、撤销设备排除、cursor/trae-cn 账号级
--     来源排除，与账号行聚合的机器支路同口径 —— refresh 用同一份内嵌价格
--     表（computeRowCost 镜像）逐设备估价后 upsert。设备行与账号行自此同价。
--   - 读侧 leaderboard_public_page 只对账号行排名并分页；设备行作为
--     devices 子数组挂到各自账号行（按 tokens 降序），匿名账号不下发设备行
--     （设备名是贴着假名排名的稳定机器标识），但保留 device_count 聚合数。
--
-- 已知边界（同 2026-12-12 迁移）：total 周期的 rollup 归档历史没有设备维度，
-- 设备行只覆盖 hourly 仍留存的历史（约 98%），设备行之和可能略小于账号行；
-- week / month 与账号行完全一致。
--
-- 回滚：DROP FUNCTION leaderboard_usage_compact_by_device(...);
--       恢复 leaderboard_public_page 旧实现（step 34 的版本）；
--       重新执行 20261212120000_leaderboard-device-rows.sql 并重挂其 cron。

-- 设备子行的人类可读标签（设备名，如 "PC-202312…"）；账号行恒为 ''。
ALTER TABLE public.tokentracker_leaderboard_snapshots
  ADD COLUMN IF NOT EXISTS device_label text NOT NULL DEFAULT '';

CREATE OR REPLACE FUNCTION public.leaderboard_usage_pack_device(p_rows jsonb)
RETURNS jsonb
LANGUAGE sql STABLE
SET search_path TO public, pg_temp
SET work_mem TO '48MB'
AS $func$
  -- 与 leaderboard_usage_pack 相同的压缩思路（feedback: 响应尺寸即传输
  -- 预算），但维度多一个设备对 (device_id, device_name)，数值列 7 个。
  WITH raw AS MATERIALIZED (
    SELECT e, ord,
      COALESCE(e->'user_id', 'null'::jsonb) AS u,
      COALESCE(e->'device_id', 'null'::jsonb) AS d,
      COALESCE(e->'device_name', 'null'::jsonb) AS n,
      COALESCE(e->'source', 'null'::jsonb) AS s,
      COALESCE(e->'model', 'null'::jsonb) AS m,
      COALESCE(e->'pricing_tier', 'null'::jsonb) AS t
    FROM jsonb_array_elements(COALESCE(p_rows, '[]'::jsonb)) WITH ORDINALITY AS entries(e, ord)
  ), users AS MATERIALIZED (
    SELECT u, (row_number() OVER (ORDER BY u) - 1)::integer AS i
    FROM (SELECT DISTINCT u FROM raw) d
  ), devices AS MATERIALIZED (
    SELECT d, (row_number() OVER (ORDER BY d) - 1)::integer AS i
    FROM (SELECT DISTINCT d FROM raw) d
  ), names AS MATERIALIZED (
    SELECT n, (row_number() OVER (ORDER BY n) - 1)::integer AS i
    FROM (SELECT DISTINCT n FROM raw) d
  ), sources AS MATERIALIZED (
    SELECT s, (row_number() OVER (ORDER BY s) - 1)::integer AS i
    FROM (SELECT DISTINCT s FROM raw) d
  ), models AS MATERIALIZED (
    SELECT m, (row_number() OVER (ORDER BY m) - 1)::integer AS i
    FROM (SELECT DISTINCT m FROM raw) d
  ), tiers AS MATERIALIZED (
    SELECT t, (row_number() OVER (ORDER BY t) - 1)::integer AS i
    FROM (SELECT DISTINCT t FROM raw) d
  )
  SELECT jsonb_build_object(
    'format', 'leaderboard-usage-device-v1',
    'user_ids', COALESCE((SELECT jsonb_agg(u ORDER BY i) FROM users), '[]'::jsonb),
    'device_ids', COALESCE((SELECT jsonb_agg(d ORDER BY i) FROM devices), '[]'::jsonb),
    'device_names', COALESCE((SELECT jsonb_agg(n ORDER BY i) FROM names), '[]'::jsonb),
    'sources', COALESCE((SELECT jsonb_agg(s ORDER BY i) FROM sources), '[]'::jsonb),
    'model_names', COALESCE((SELECT jsonb_agg(m ORDER BY i) FROM models), '[]'::jsonb),
    'pricing_tiers', COALESCE((SELECT jsonb_agg(t ORDER BY i) FROM tiers), '[]'::jsonb),
    'rows', COALESCE((
      SELECT jsonb_agg(jsonb_build_array(
        u.i, d.i, n.i, s.i, m.i, t.i,
        r.e->'total_tokens', r.e->'input_tokens', r.e->'output_tokens',
        r.e->'cached_input_tokens', r.e->'cache_creation_input_tokens',
        r.e->'reasoning_output_tokens', r.e->'total_cost_usd'
      ) ORDER BY r.ord)
      FROM raw r
      JOIN users u ON u.u = r.u
      JOIN devices d ON d.d = r.d
      JOIN names n ON n.n = r.n
      JOIN sources s ON s.s = r.s
      JOIN models m ON m.m = r.m
      JOIN tiers t ON t.t = r.t
    ), '[]'::jsonb)
  )
$func$;

-- 价格分层函数：hosted 侧由 20261209000700 创建，自托管轨道从未装过它，
-- 而下方 compact_by_device 在创建时就要校验引用（SQL 函数创建即解析），
-- 所以这里内联同一份定义（幂等；J2900 已有同体函数，替换无副作用）。
CREATE OR REPLACE FUNCTION public.leaderboard_pricing_tier(p_model text, p_hour_start timestamptz)
RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path TO public, pg_temp
AS $func$
  SELECT CASE
    WHEN lower(p_model) LIKE '%deepseek-v4-flash%'
      OR lower(p_model) LIKE '%deepseek-v4.1-flash%'
      OR lower(p_model) LIKE '%deepseek-flash%'
      OR lower(p_model) LIKE '%deepseek-v4-pro%' THEN
      CASE
        WHEN p_hour_start >= timestamptz '2026-08-22T16:00:00Z'
          AND extract(dow FROM ((p_hour_start AT TIME ZONE 'UTC') + interval '8 hours')) IN (0, 6) THEN 'off_peak'
        WHEN (extract(hour FROM p_hour_start AT TIME ZONE 'UTC') >= 1
              AND extract(hour FROM p_hour_start AT TIME ZONE 'UTC') < 4)
          OR (extract(hour FROM p_hour_start AT TIME ZONE 'UTC') >= 6
              AND extract(hour FROM p_hour_start AT TIME ZONE 'UTC') < 10) THEN 'peak'
        ELSE 'off_peak'
      END
    ELSE 'peak'
  END
$func$;

-- 规范粒度（user, device, source, model, tier）。口径与账号行的机器支路
-- （leaderboard_hourly_dedup_v2 第一支）完全一致：机器簇 DISTINCT ON 去重、
-- 只算 revoked_at IS NULL 的设备、cursor/trae-cn 账号级来源排除。每条规范行
-- 归属到它获胜行的 device_id（与 2026-12-12 SQL cron 相同的归属规则），设备
-- 人类名取该组 MAX(device_name)。分片参数供 total 周期复用账号路径的分片
-- 节奏（响应有界）。
CREATE OR REPLACE FUNCTION public.leaderboard_usage_compact_by_device(
  p_from timestamptz,
  p_to timestamptz,
  p_user_from uuid DEFAULT NULL,
  p_user_to uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO '120s'
AS $func$
  WITH cfg AS (
    SELECT ARRAY['cursor', 'trae-cn']::text[] AS account_sources
  ), canon AS (
    SELECT DISTINCT ON (
      h.user_id,
      COALESCE(dm.machine_cluster_id, h.device_id::text),
      h.source,
      h.model,
      h.hour_start
    )
      h.user_id,
      h.device_id,
      d.device_name,
      h.source,
      h.model,
      h.hour_start,
      h.total_tokens::bigint AS total_tokens,
      h.input_tokens::bigint AS input_tokens,
      h.output_tokens::bigint AS output_tokens,
      h.cached_input_tokens::bigint AS cached_input_tokens,
      h.cache_creation_input_tokens::bigint AS cache_creation_input_tokens,
      h.reasoning_output_tokens::bigint AS reasoning_output_tokens,
      h.total_cost_usd,
      public.leaderboard_pricing_tier(h.model, h.hour_start) AS pricing_tier
    FROM public.tokentracker_hourly h
    CROSS JOIN cfg
    JOIN public.tokentracker_devices d
      ON d.id = h.device_id AND d.revoked_at IS NULL
    LEFT JOIN public.tokentracker_device_machine dm
      ON dm.device_id = h.device_id
    WHERE h.hour_start >= p_from AND h.hour_start < p_to
      AND NOT (h.source = ANY(cfg.account_sources))
      AND (p_user_from IS NULL OR h.user_id >= p_user_from)
      AND (p_user_to IS NULL OR h.user_id < p_user_to)
    ORDER BY
      h.user_id,
      COALESCE(dm.machine_cluster_id, h.device_id::text),
      h.source,
      h.model,
      h.hour_start,
      h.total_tokens DESC,
      h.updated_at DESC
  ), agg AS (
    SELECT user_id, device_id, MAX(device_name) AS device_name,
           source, model, pricing_tier,
           SUM(total_tokens)::bigint AS total_tokens,
           SUM(input_tokens)::bigint AS input_tokens,
           SUM(output_tokens)::bigint AS output_tokens,
           SUM(cached_input_tokens)::bigint AS cached_input_tokens,
           SUM(cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
           SUM(reasoning_output_tokens)::bigint AS reasoning_output_tokens,
           SUM(COALESCE(total_cost_usd, 0)) AS total_cost_usd
    FROM canon
    GROUP BY user_id, device_id, source, model, pricing_tier
  )
  SELECT public.leaderboard_usage_pack_device(COALESCE(jsonb_agg(to_jsonb(a)), '[]'::jsonb))
  FROM agg a
$func$;

-- 读侧：只对账号行排名，设备行挂 devices 子数组。签名与 step 34 相同，
-- 调用方（tokentracker-leaderboard.ts）无需改 RPC 参数。
CREATE OR REPLACE FUNCTION public.leaderboard_public_page(
  p_period text,
  p_from_day date,
  p_to_day date,
  p_limit integer DEFAULT 20,
  p_offset integer DEFAULT 0,
  p_blocked_user_ids uuid[] DEFAULT ARRAY[]::uuid[],
  p_focus_user_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path TO public, pg_temp
SET statement_timeout TO 5000
AS $func$
  WITH visible AS (
    SELECT
      s.user_id, s.display_name, s.avatar_url, s.github_url,
      s.total_tokens, s.estimated_cost_usd,
      s.gpt_tokens, s.claude_tokens, s.gemini_tokens, s.cursor_tokens,
      s.opencode_tokens, s.openclaw_tokens, s.hermes_tokens, s.kiro_tokens,
      s.copilot_tokens, s.kimi_tokens, s.zcode_tokens, s.dsh_tokens,
      s.trae_cn_tokens, s.workbuddy_tokens, s.workbuddy_ai_tokens,
      s.antigravity_tokens, s.qoder_tokens, s.qoder_cn_tokens,
      s.codearts_tokens, s.agent2api_tokens, s.other_tokens, s.generated_at,
      COALESCE(st.leaderboard_anonymous, false) AS live_anonymous,
      CASE
        WHEN COALESCE(st.leaderboard_anonymous, false) THEN NULL
        WHEN COALESCE(st.show_github_url, false) THEN st.github_url
        ELSE NULL
      END AS live_github_url,
      CASE
        WHEN COALESCE(st.leaderboard_anonymous, false) THEN NULL
        WHEN p.user_id IS NOT NULL THEN p.avatar_url
        ELSE s.avatar_url
      END AS live_avatar_url,
      -- 名次只在账号行内连续编号（设备行不占名次）。
      ROW_NUMBER() OVER (
        ORDER BY s.total_tokens DESC NULLS LAST, s.user_id
      ) AS public_rank,
      (SELECT COUNT(*)
         FROM public.tokentracker_leaderboard_snapshots d
        WHERE d.user_id = s.user_id AND d.period = s.period
          AND d.from_day = s.from_day AND d.to_day = s.to_day
          AND d.device_id <> '') AS device_count,
      CASE WHEN COALESCE(st.leaderboard_anonymous, false) THEN '[]'::jsonb
        ELSE COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
              'device_id', d.device_id,
              'device_label', d.device_label,
              'display_name', d.display_name,
              'total_tokens', d.total_tokens,
              'estimated_cost_usd', d.estimated_cost_usd,
              'gpt_tokens', d.gpt_tokens,
              'claude_tokens', d.claude_tokens,
              'gemini_tokens', d.gemini_tokens,
              'cursor_tokens', d.cursor_tokens,
              'opencode_tokens', d.opencode_tokens,
              'openclaw_tokens', d.openclaw_tokens,
              'hermes_tokens', d.hermes_tokens,
              'kiro_tokens', d.kiro_tokens,
              'copilot_tokens', d.copilot_tokens,
              'kimi_tokens', d.kimi_tokens,
              'zcode_tokens', d.zcode_tokens,
              'dsh_tokens', d.dsh_tokens,
              'trae_cn_tokens', d.trae_cn_tokens,
              'workbuddy_tokens', d.workbuddy_tokens,
              'workbuddy_ai_tokens', d.workbuddy_ai_tokens,
              'antigravity_tokens', d.antigravity_tokens,
              'qoder_tokens', d.qoder_tokens,
              'qoder_cn_tokens', d.qoder_cn_tokens,
              'codearts_tokens', d.codearts_tokens,
              'agent2api_tokens', d.agent2api_tokens,
              'other_tokens', d.other_tokens,
              'generated_at', d.generated_at
            ) ORDER BY d.total_tokens DESC NULLS LAST, d.device_id)
          FROM public.tokentracker_leaderboard_snapshots d
          WHERE d.user_id = s.user_id AND d.period = s.period
            AND d.from_day = s.from_day AND d.to_day = s.to_day
            AND d.device_id <> '' AND COALESCE(d.total_tokens, 0) > 0
        ), '[]'::jsonb)
      END AS devices
    FROM public.tokentracker_leaderboard_snapshots s
    -- INNER JOIN is deliberate: no settings row means the user never opted in
    -- (the writer treats a missing row as private too).
    JOIN public.tokentracker_user_settings st ON st.user_id = s.user_id
    LEFT JOIN public.tokentracker_user_profiles p ON p.user_id = s.user_id
    WHERE s.period = p_period
      AND s.from_day = p_from_day
      AND s.to_day = p_to_day
      -- 只排账号行；设备行经由 devices 子数组下发。
      AND s.device_id = ''
      -- LIVE consent, not the stale snapshot flag. A user who flips
      -- leaderboard_public=false disappears on the next request even if the
      -- 10-minute snapshot refresh has not run yet.
      AND st.leaderboard_public IS TRUE
      AND COALESCE(s.total_tokens, 0) > 0
      AND NOT (s.user_id = ANY (COALESCE(p_blocked_user_ids, ARRAY[]::uuid[])))
  ), page_rows AS (
    SELECT v.*
    FROM visible v
    ORDER BY v.public_rank
    LIMIT GREATEST(COALESCE(p_limit, 20), 0)
    OFFSET GREATEST(COALESCE(p_offset, 0), 0)
  )
  SELECT jsonb_build_object(
    'total_entries', (SELECT COUNT(*) FROM visible),
    'unique_user_count', (SELECT COUNT(DISTINCT user_id) FROM visible),
    'active_device_count', (SELECT COALESCE(SUM(device_count), 0) FROM visible),
    'focus_rank', (
      SELECT v.public_rank FROM visible v
      WHERE v.user_id = p_focus_user_id
      ORDER BY v.public_rank
      LIMIT 1
    ),
    'entries', COALESCE((
      SELECT jsonb_agg(
        -- Explicit allow-list: never leak the snapshot PK, raw window
        -- columns, live_* helper columns, models or any future internal column.
        jsonb_build_object(
          'user_id', CASE WHEN p.live_anonymous THEN NULL ELSE p.user_id END,
          'device_id', '',
          'display_name', CASE WHEN p.live_anonymous THEN 'Anonymous' ELSE p.display_name END,
          'avatar_url', p.live_avatar_url,
          'github_url', p.live_github_url,
          'rank', p.public_rank,
          'total_tokens', p.total_tokens,
          'estimated_cost_usd', p.estimated_cost_usd,
          'gpt_tokens', p.gpt_tokens,
          'claude_tokens', p.claude_tokens,
          'gemini_tokens', p.gemini_tokens,
          'cursor_tokens', p.cursor_tokens,
          'opencode_tokens', p.opencode_tokens,
          'openclaw_tokens', p.openclaw_tokens,
          'hermes_tokens', p.hermes_tokens,
          'kiro_tokens', p.kiro_tokens,
          'copilot_tokens', p.copilot_tokens,
          'kimi_tokens', p.kimi_tokens,
          'zcode_tokens', p.zcode_tokens,
          'dsh_tokens', p.dsh_tokens,
          'trae_cn_tokens', p.trae_cn_tokens,
          'workbuddy_tokens', p.workbuddy_tokens,
          'workbuddy_ai_tokens', p.workbuddy_ai_tokens,
          'antigravity_tokens', p.antigravity_tokens,
          'qoder_tokens', p.qoder_tokens,
          'qoder_cn_tokens', p.qoder_cn_tokens,
          'codearts_tokens', p.codearts_tokens,
          'agent2api_tokens', p.agent2api_tokens,
          'other_tokens', p.other_tokens,
          'generated_at', p.generated_at,
          'is_anonymous', p.live_anonymous,
          'device_count', p.device_count,
          'devices', p.devices
        )
        ORDER BY p.public_rank
      )
      FROM page_rows p
    ), '[]'::jsonb)
  );
$func$;

-- 退役 2026-12-12 的 SQL 设备 cron：调度、函数与旧行一并移除。设备行由
-- refresh 的设备支路在下一个整点用同一价格路径重建。
DO $retire$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    BEGIN
      EXECUTE 'SELECT cron.unschedule(''tokentracker-leaderboard-devices'')';
    EXCEPTION WHEN OTHERS THEN
      -- 没挂过该任务（或名字不同）都不算失败。
      NULL;
    END;
  END IF;
END $retire$;

DROP FUNCTION IF EXISTS public.leaderboard_device_snapshot_refresh();

-- 旧行的成本口径已废弃（hourly 求和 ≈ 0），全部删除等新写器重建。
DELETE FROM public.tokentracker_leaderboard_snapshots WHERE device_id <> '';
