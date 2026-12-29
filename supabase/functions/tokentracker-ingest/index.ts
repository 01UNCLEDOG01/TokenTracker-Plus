/**
 * InsForge Edge：接收本地 CLI 上传的用量数据，写入 tokentracker_hourly。
 * 用 device token（SHA-256 hash）验证身份，用 service role key 写 DB。
 */
import { createClient, verifySupabaseUserId, supabaseEnvGet } from "../_shared/insforge-compat.ts";
import { cloudRpc, cloudFailure } from "../_shared/cloud/access.ts";

// Codex Priority (Fast) is a subset of the ordinary token columns. The columns
// are optional per row so a payload that never reported them can never erase a
// subset another sync already stored.
const PRIORITY_TOKEN_KEYS = [
  "priority_input_tokens",
  "priority_cached_input_tokens",
  "priority_cache_creation_input_tokens",
  "priority_output_tokens",
  "priority_reasoning_output_tokens",
] as const;

const corsHeaders = {  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, apikey, x-tokentracker-device-token-hash",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function isLeaderboardBlockedUser(userId: string): boolean {
  return (supabaseEnvGet("LEADERBOARD_BLOCKED_USER_IDS") ?? "")
    .split(",")
    .some((candidate) => candidate.trim() === userId);
}

async function sha256Hex(input: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(input);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function __supabaseHandler(req: Request): Promise<Response> {
  if (req.method === "OPTIONS")
    return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const authHeader = req.headers.get("Authorization");
  const deviceToken = authHeader?.replace(/^Bearer\s+/i, "");
  if (!deviceToken) return json({ error: "Missing bearer token" }, 401);

  // Bound bytes before parsing; clients retain their queue offset on rejection.
  if (Number(req.headers.get("Content-Length") || 0) > 1_048_576) return json({ error: "Upload too large" }, 413);
  const rawBody = await req.text();
  if (new TextEncoder().encode(rawBody).byteLength > 1_048_576) return json({ error: "Upload too large" }, 413);
  let body: Record<string, unknown> | null = null;
  try { body = JSON.parse(rawBody); } catch { /* malformed request */ }
  if (!body) return json({ error: "Invalid JSON body" }, 400);

  const baseUrl = supabaseEnvGet("INSFORGE_BASE_URL")!;
  const serviceRoleKey = supabaseEnvGet("INSFORGE_SERVICE_ROLE_KEY");
  const incomingApiKey =
    req.headers.get("apikey") ?? req.headers.get("Apikey") ?? req.headers.get("x-api-key") ?? undefined;
  const anonKey =
    supabaseEnvGet("INSFORGE_ANON_KEY") ?? supabaseEnvGet("ANON_KEY") ?? incomingApiKey ?? undefined;
  if (!serviceRoleKey) return json({ error: "server misconfigured" }, 500);

  const client = createClient({
    baseUrl,
    edgeFunctionToken: serviceRoleKey,
    anonKey,
    ...(anonKey ? { headers: { apikey: anonKey } } : {}),
  });

  const tokenHash = await sha256Hex(deviceToken);

  const { data: tokenRow, error: tokenErr } = await client.database
    .from("tokentracker_device_tokens")
    .select("user_id, device_id")
    .eq("token_hash", tokenHash)
    .is("revoked_at", null)
    .maybeSingle();

  if (tokenErr) return json({ error: tokenErr.message }, 500);
  if (!tokenRow) return json({ error: "Unauthorized" }, 401);

  const userId = (tokenRow as { user_id: string }).user_id;
  const deviceId = (tokenRow as { device_id: string }).device_id;

  // Revoking known tokens is not sufficient when another issuance request is
  // already in flight. The blocklist is the final write-path authorization.
  // Only an explicit ban stops the write path. An `auto_excluded` anomaly flag
  // deliberately does not: the detector is heuristic, and
  // tokentracker-leaderboard-refresh already excludes flagged accounts from the
  // public snapshot on its own. Blocking ingest as well meant a false positive
  // could not upload the corrected numbers that would clear it -- the account
  // was stuck until someone opened an issue (#639).
  if (isLeaderboardBlockedUser(userId)) {
    return json({ error: "Account blocked" }, 403);
  }

  const buckets = Array.isArray(body.buckets)
    ? body.buckets
    : Array.isArray(body.hourly)
      ? body.hourly
      : [];

  // Account session states (kind: "account_session_state" queue records)
  // are canonical observations of one provider-side session (trae-cn):
  // identity is (user, source, session_id) - device_id is NOT identity, so
  // every device of the account converges onto the same row via the LWW
  // upsert rpc. Downward / model / bucket corrections are one whole-row
  // replace; absence never deletes (contract NOT PROVEN). A states-only
  // batch is a meaningful upload and must not fall into the no-buckets
  // reject.
  const rawStates = Array.isArray(body.account_session_states) ? body.account_session_states : [];
  if (rawStates.length > 500) {
    return json({ error: "Too many account session states (max 500)" }, 400);
  }
  const TOKEN_KEYS = [
    "input_tokens",
    "output_tokens",
    "cached_input_tokens",
    "cache_creation_input_tokens",
    "reasoning_output_tokens",
    "total_tokens",
  ] as const;
  const states: Record<string, unknown>[] = [];
  for (const r of rawStates) {
    const source = typeof r?.source === "string" ? r.source.trim().toLowerCase() : "";
    const sessionId = typeof r?.session_id === "string" ? r.session_id.trim() : "";
    const model = typeof r?.model === "string" ? r.model.trim() : "";
    const bucketStart = Date.parse(String(r?.bucket_start ?? ""));
    const verifiedAt = Date.parse(String(r?.snapshot_verified_at ?? ""));
    const tokens: Record<string, number> = {};
    let tokensOk = true;
    for (const k of TOKEN_KEYS) {
      const v = Number(r?.[k]);
      if (!Number.isSafeInteger(v) || v < 0) tokensOk = false;
      else tokens[k] = v;
    }
    // Fail closed on a malformed state record: a bogus canonical session row
    // would corrupt the account's cross-device truth. The parser guarantees
    // total = input + cached + cacheCreation + output; enforce it here too.
    if (
      source !== "trae-cn" ||
      !sessionId ||
      sessionId.length > 256 ||
      !model ||
      model.length > 200 ||
      !Number.isFinite(bucketStart) ||
      !Number.isFinite(verifiedAt) ||
      !tokensOk ||
      tokens.total_tokens !==
        tokens.input_tokens + tokens.cached_input_tokens + tokens.cache_creation_input_tokens + tokens.output_tokens
    ) {
      return json({ error: "Invalid account session state" }, 400);
    }
    states.push({
      source,
      session_id: sessionId,
      model,
      bucket_start: new Date(bucketStart).toISOString(),
      snapshot_verified_at: new Date(verifiedAt).toISOString(),
      ...tokens,
    });
  }
  // Same-session collisions inside one batch would make the LWW upsert's
  // ON CONFLICT affect a row twice (Postgres error). Keep the LAST record:
  // the append-only CLI queue writes later records with newer stamps.
  const stateMap = new Map<string, Record<string, unknown>>();
  for (const r of states) stateMap.set(r.source + "|" + r.session_id, r);
  const stateRows = Array.from(stateMap.values());

  // TRAE cache-fold evidence (src/lib/trae-fold-evidence.js): the client's
  // per-edition, per-model measured pools. The SQL upsert keeps the largest
  // measured volume per pool, so retries are idempotent and a device with no
  // TRAE history (empty pools → no rows here) never clobbers a real one.
  const rawEvidence = Array.isArray(body.trae_evidence) ? body.trae_evidence : [];
  if (rawEvidence.length > 200) {
    return json({ error: "Too many TRAE evidence rows (max 200)" }, 400);
  }
  const EVIDENCE_EDITIONS = new Set(["trae-cn", "trae"]);
  const evidenceRows: Record<string, unknown>[] = [];
  for (const r of rawEvidence) {
    const edition = typeof r?.edition === "string" ? r.edition.trim().toLowerCase() : "";
    const model = typeof r?.model === "string" ? r.model.trim() : "";
    const hits = Number(r?.hits);
    const volume = Number(r?.volume);
    // Fail closed on a malformed pool: a bogus rate would silently reprice
    // every TRAE row of the account.
    if (
      !EVIDENCE_EDITIONS.has(edition) ||
      !model ||
      model.length > 200 ||
      !Number.isSafeInteger(hits) || hits < 0 ||
      !Number.isSafeInteger(volume) || volume <= 0 ||
      hits > volume
    ) {
      return json({ error: "Invalid TRAE evidence row" }, 400);
    }
    evidenceRows.push({ edition, model, hits, volume });
  }

  // AStudio undated history is a full per-device snapshot, not hourly rows:
  // it carries no confirmed date and must never be mapped onto a fake hour.
  // Presence of the key (including an empty array) is meaningful: it replaces
  // the device's previous undated snapshot, clearing it after local correction.
  const astudioUndatedProvided = Object.prototype.hasOwnProperty.call(body, "astudio_undated");
  const rawAstudioUndated = astudioUndatedProvided ? body.astudio_undated : null;
  if (astudioUndatedProvided && !Array.isArray(rawAstudioUndated)) {
    return json({ error: "Invalid AStudio undated snapshot" }, 400);
  }
  const astudioUndatedInput = (rawAstudioUndated as Record<string, unknown>[] | null) ?? [];
  if (astudioUndatedInput.length > 200) {
    return json({ error: "Too many AStudio undated rows (max 200)" }, 400);
  }
  const astudioUndatedRows: Record<string, unknown>[] = [];
  for (const r of astudioUndatedInput) {
    const model = typeof r?.model === "string" ? r.model.trim() : "";
    const dateQuality = typeof r?.date_quality === "string" ? r.date_quality.trim() : "unknown";
    if (!model || model.length > 200 || !dateQuality || dateQuality.length > 64) {
      return json({ error: "Invalid AStudio undated row" }, 400);
    }
    const tokenSplitUnknown = r?.token_split_unknown === true;
    const nums: Record<string, number> = {};
    let tokensOk = true;
    for (const k of TOKEN_KEYS) {
      const v = Number(r?.[k] ?? 0);
      if (!Number.isSafeInteger(v) || v < 0) tokensOk = false;
      else nums[k] = v;
    }
    if (!tokensOk || nums.total_tokens <= 0) {
      return json({ error: "Invalid AStudio undated row" }, 400);
    }
    if (
      !tokenSplitUnknown &&
      nums.total_tokens !==
        nums.input_tokens + nums.cached_input_tokens + nums.cache_creation_input_tokens + nums.output_tokens
    ) {
      return json({ error: "Invalid AStudio undated row" }, 400);
    }
    astudioUndatedRows.push({
      model,
      date_quality: dateQuality,
      token_split_unknown: tokenSplitUnknown,
      ...nums,
      conversation_count_unknown: true,
      cost_is_partial: true,
    });
  }

  if ((!Array.isArray(buckets) || buckets.length === 0) && stateRows.length === 0 && !astudioUndatedProvided) {
    return json({ error: "No usage buckets provided" }, 400);
  }
  if (buckets.length > 500) {
    return json({ error: "Too many buckets (max 500)" }, 400);
  }

  // Fail closed on a malformed coverage signal before any mapping: garbage
  // would silently reprice every TRAE row of the account.
  for (const b of buckets) {
    if (b?.cache_observed_input_tokens == null) continue;
    const v = Number(b.cache_observed_input_tokens);
    if (!Number.isSafeInteger(v) || v < 0) {
      return json({ error: "Invalid cache_observed_input_tokens" }, 400);
    }
  }
  // Codex Priority is a subset of the ordinary token columns, not extra usage.
  // Preserve it for cloud pricing and reject impossible subsets fail-closed.
  for (const b of buckets) {
    if (String(b?.source || "").trim().toLowerCase() !== "codex") continue;
    for (const [priorityKey, baseKey] of [
      ["priority_input_tokens", "input_tokens"],
      ["priority_cached_input_tokens", "cached_input_tokens"],
      ["priority_cache_creation_input_tokens", "cache_creation_input_tokens"],
      ["priority_output_tokens", "output_tokens"],
      ["priority_reasoning_output_tokens", "output_tokens"],
    ] as const) {      const priority = Number(b?.[priorityKey] ?? 0);
      const base = Number(b?.[baseKey] ?? 0);
      if (!Number.isSafeInteger(priority) || priority < 0 || !Number.isSafeInteger(base) || base < 0 || priority > base) {
        return json({ error: `Invalid ${priorityKey}` }, 400);
      }
    }
  }
  // TRAE CN bill money (credits_float / cost_money_float, parser-captured since
  // the 2026-12-12 official API stopped reporting session tokens): display
  // metrics for the account view's credits card. They never enter
  // total_cost_usd and no pricing rule reads them (owner ruling 2026-11-15:
  // the ceiling/evidence fold stays the accounting truth). Fractional
  // numerics — fail closed on negative/non-finite like the coverage signal.
  for (const b of buckets) {
    for (const key of ["credits", "cost_cny"] as const) {
      if (b?.[key] == null) continue;
      const v = Number(b[key]);
      if (!Number.isFinite(v) || v < 0) {
        return json({ error: `Invalid ${key}` }, 400);
      }
    }
  }
  // P0 OpenAI double-count (2026-12-21): official-supplement rows may carry a
  // non-personal space fingerprint plus the official-ledger operands (official
  // day bucket, this device's local overlap). Only `source='openai'` rows may
  // carry them; the fingerprint is an opaque lowercase hex id (no workspace
  // name / account / token), so fail closed on anything else.
  for (const b of buckets) {
    if (String(b?.source || "").trim().toLowerCase() !== "openai") continue;
    if (b?.official_space_hash != null) {
      const h = typeof b.official_space_hash === "string" ? b.official_space_hash.trim().toLowerCase() : "";
      if (!/^[0-9a-f]{8,64}$/.test(h)) {
        return json({ error: "Invalid official_space_hash" }, 400);
      }
    }
    for (const key of ["official_day_tokens", "official_overlap_tokens"] as const) {
      if (b?.[key] == null) continue;
      const v = Number(b[key]);
      if (!Number.isSafeInteger(v) || v < 0) {
        return json({ error: `Invalid ${key}` }, 400);
      }
    }
    if (b?.official_record_state != null && !["active", "tombstone"].includes(String(b.official_record_state))) {
      return json({ error: "Invalid official_record_state" }, 400);
    }
    if (b?.official_rate_usd_per_million != null) {
      const v = Number(b.official_rate_usd_per_million);
      if (!Number.isFinite(v) || v < 0) return json({ error: "Invalid official_rate_usd_per_million" }, 400);
    }
    if (b?.official_observed_at != null && !Number.isFinite(Date.parse(String(b.official_observed_at)))) {
      return json({ error: "Invalid official_observed_at" }, 400);
    }
    if (b?.official_retire_legacy_tokens != null) {
      const rawRetire = b.official_retire_legacy_tokens;
      const typeOk = typeof rawRetire === "number"
        || (typeof rawRetire === "string" && /^\d+$/.test(rawRetire.trim()));
      const v = typeOk ? Number(rawRetire) : NaN;
      const h = typeof b.official_space_hash === "string" ? b.official_space_hash.trim().toLowerCase() : "";
      const obsOk = b.official_observed_at != null && Number.isFinite(Date.parse(String(b.official_observed_at)));
      const stateOk = b.official_record_state !== "tombstone";
      if (!typeOk || !Number.isSafeInteger(v) || v < 0 || !/^[0-9a-f]{8,64}$/.test(h) || !obsOk || !stateOk) {
        return json({ error: "Invalid official_retire_legacy_tokens" }, 400);
      }
    }
  }
  const mappedRows = buckets.map((b: Record<string, unknown>) => ({
    user_id: userId,
    device_id: deviceId,
    hour_start: b.hour_start,
    source: String(b.source || "").trim().toLowerCase() === "openai"
      ? "openai"
      : (typeof b.source === "string" && b.source.trim() ? b.source.trim() : "unknown"),
    model: b.model || "unknown",
    input_tokens: b.input_tokens || 0,
    cached_input_tokens: b.cached_input_tokens || 0,
    cache_creation_input_tokens: b.cache_creation_input_tokens || 0,
    output_tokens: b.output_tokens || 0,
    reasoning_output_tokens: b.reasoning_output_tokens || 0,
    // Only carry the Priority subset when this payload actually reported it.
    // An older client (or an hour it re-sends after a repair) omits the keys, and
    // writing zeros for them would erase a subset another sync already filled.
    ...(String(b.source || "").trim().toLowerCase() === "codex" && PRIORITY_TOKEN_KEYS.some((key) => b?.[key] != null)
      ? {
        priority_input_tokens: b.priority_input_tokens || 0,
        priority_cached_input_tokens: b.priority_cached_input_tokens || 0,
        priority_cache_creation_input_tokens: b.priority_cache_creation_input_tokens || 0,
        priority_output_tokens: b.priority_output_tokens || 0,
        priority_reasoning_output_tokens: b.priority_reasoning_output_tokens || 0,
      }
      : {}),
    total_tokens: b.total_tokens || 0,
    billable_total_tokens: b.billable_total_tokens || 0,
    total_cost_usd: Number(b.total_cost_usd) || 0,
    // Absent for every non-supplement row → NULL columns.
    official_space_hash: String(b.source || "").trim().toLowerCase() === "openai" && typeof b.official_space_hash === "string"
      ? b.official_space_hash.trim().toLowerCase()
      : null,
    official_day_tokens: String(b.source || "").trim().toLowerCase() === "openai" && b.official_day_tokens != null
      ? Number(b.official_day_tokens)
      : null,
    official_overlap_tokens: String(b.source || "").trim().toLowerCase() === "openai" && b.official_overlap_tokens != null
      ? Number(b.official_overlap_tokens)
      : null,
    official_record_state: String(b.source || "").trim().toLowerCase() === "openai" && b.official_record_state === "tombstone"
      ? "tombstone"
      : "active",
    official_rate_usd_per_million: String(b.source || "").trim().toLowerCase() === "openai" && b.official_rate_usd_per_million != null
      ? Number(b.official_rate_usd_per_million)
      : null,
    official_observed_at: String(b.source || "").trim().toLowerCase() === "openai" && b.official_observed_at != null
      ? String(b.official_observed_at)
      : null,
    official_retire_legacy_tokens: String(b.source || "").trim().toLowerCase() === "openai"
      && b.official_record_state !== "tombstone"
      && b.official_retire_legacy_tokens != null
      ? Number(b.official_retire_legacy_tokens)
      : null,
    // The CLI queue rows name this field `conversation_count`; older upload
    // paths sent `conversations`. Reading only `conversations` zeroed the
    // column for every CLI upload since 2026-04-18 — accept both.
    conversations: b.conversation_count ?? b.conversations ?? 0,
    // Coverage signal for the TRAE cache fold (owner report 2026-11-15): the
    // CLI queue emits it on every TRAE-family row, but this wire used to drop
    // it — so the account view priced unreported TRAE cache at the list-price
    // ceiling (trae-cn $6,003 of the $10,292 account total). Absent → NULL →
    // the SQL COALESCEs to 0 → the fold treats the row as unmeasured, the same
    // semantics the local fold applies to pre-signal rows. Pre-validated below
    // (fail closed, like the token columns): garbage would silently reprice
    // every TRAE row of the account.
    cache_observed_input_tokens: b.cache_observed_input_tokens == null
      ? null
      : Number(b.cache_observed_input_tokens),
    // Bill money rides the row to the hourly ledger (2026-12-13). Absent → 0.
    credits: b.credits == null ? 0 : Number(b.credits),
    cost_cny: b.cost_cny == null ? 0 : Number(b.cost_cny),
    // These flags are persisted in tokentracker_usage_quality, not in the
    // hourly table's numeric columns. They only trust explicit booleans.
    conversation_count_unknown: b.conversation_count_unknown === true,
    cost_is_partial: b.cost_is_partial === true,
  }));

  // Dedupe within the batch by logical row identity.
  // For `source='openai'` rows, the identity includes normalized
  // `official_space_hash` and newer `official_observed_at` wins (equal or
  // unstamped later revisions win) so downward revisions, explicit zeroes and
  // newer tombstones are NEVER dropped by a MAX-token rule.
  // For all other cumulative sources, MAX total_tokens (tie-break by credits)
  // keeps the running snapshot intact.
  const dedupedMap = new Map<string, typeof mappedRows[number]>();
  for (const r of mappedRows) {
    const normSource = String(r.source || "").trim().toLowerCase();
    const isOpenAi = normSource === "openai";
    const key = isOpenAi
      ? `${r.hour_start}|openai|${r.model}|${r.official_space_hash ?? ""}`
      : `${r.hour_start}|${r.source}|${r.model}`;
    const prev = dedupedMap.get(key);
    if (!prev) {
      dedupedMap.set(key, r);
      continue;
    }
    if (isOpenAi) {
      const nextMs = r.official_observed_at ? Date.parse(r.official_observed_at) : NaN;
      const prevMs = prev.official_observed_at ? Date.parse(prev.official_observed_at) : NaN;
      if (!Number.isFinite(prevMs) || (Number.isFinite(nextMs) && nextMs >= prevMs)) {
        dedupedMap.set(key, {
          ...r,
          official_retire_legacy_tokens: r.official_record_state === "tombstone"
            ? null
            : (r.official_retire_legacy_tokens ?? (prev.official_record_state === "tombstone" ? null : prev.official_retire_legacy_tokens) ?? null),
        });
      }
      continue;
    }
    const rTokens = Number(r.total_tokens) || 0;
    const prevTokens = Number(prev.total_tokens) || 0;
    if (
      rTokens > prevTokens ||
      (rTokens === prevTokens && (Number(r.credits) || 0) > (Number(prev.credits) || 0))
    ) {
      dedupedMap.set(key, r);
    }
  }
  // TRAE 双计守卫（站主裁定 2026-11-20，方案 B）：同一台机器上旧版 Trae
  // （Work CN）本地库与 Trae CN 官方 API/本地库覆盖同一段会话，`trae` 与
  // `trae-cn` 行会把同一份用量各计一次（J2900 实测 973 行/≈44.9 亿 tokens
  // 重复；旧库不报缓存拆分，kimi-k2.7-code 3.7B tokens 仅 0.07% cached=按
  // 0 缓存计价）。同 (hour_start, model) 已有 trae-cn 行时，trae 行视为
  // 同一份用量的副本跳过（CN API=官方账本）；trae 独有的小时保留。跨批次
  // 的重复由聚合侧同名守卫兜底
  // （migrations/20261120200000_self-host-trae-span-guard.sql）。
  const traeCnCoverage = new Set<string>();
  for (const r of dedupedMap.values()) {
    if (r.source !== "trae-cn" || (Number(r.total_tokens) || 0) <= 0) continue;
    traeCnCoverage.add(`${r.hour_start}|${r.model}`);
  }
  const rows = traeCnCoverage.size
    ? Array.from(dedupedMap.values()).filter((r) => (
        r.source !== "trae" ||
        (Number(r.total_tokens) || 0) <= 0 ||
        !traeCnCoverage.has(`${r.hour_start}|${r.model}`)
      ))
    : Array.from(dedupedMap.values());

  const rowQuality = rows.map((r) => ({
    hour_start: r.hour_start,
    source: r.source,
    model: r.model,
    conversation_count_unknown: r.conversation_count_unknown === true,
    cost_is_partial: r.cost_is_partial === true,
  }));

  try {
    const result = await cloudRpc(client, "cloud_ingest_usage_v2", {
      p_token_hash: tokenHash, p_rows: rows, p_states: stateRows,
      p_upload_id: typeof body.upload_id === "string" && /^[0-9a-f-]{36}$/i.test(body.upload_id)
        ? body.upload_id : null,
      p_evidence: evidenceRows,
      p_row_quality: rowQuality,
      p_astudio_undated: astudioUndatedProvided ? astudioUndatedRows : null,
    });
    if (!result.ok) return cloudFailure(result, corsHeaders);
    return json(result);
  } catch (error) {
    console.error("cloud ingest transaction failed", (error as Error).message);
    return json({ error: "Cloud access unavailable", code: "cloud_access_unavailable" }, 503);
  }
}

export default __supabaseHandler;
if (typeof (globalThis as any).Deno?.serve === "function") {
  (globalThis as any).Deno.serve(__supabaseHandler);
}
