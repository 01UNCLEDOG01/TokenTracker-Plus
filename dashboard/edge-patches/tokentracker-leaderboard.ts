/**
 * InsForge Edge: public leaderboard list.
 *
 * PRIVACY CONTRACT (2026-12-05)
 * -----------------------------
 * A snapshot row is NOT public consent. The only consent record is
 * tokentracker_user_settings.leaderboard_public, read live by the
 * leaderboard_public_page() RPC. Consequences, all enforced server-side:
 *
 *   - private users never enter the page, the count or the rank numbering;
 *   - snapshot rows written before a user opted out stop being public at once,
 *     without waiting for the next refresh;
 *   - anonymous users are returned as an anonymous aggregate (no user_id, no
 *     display name, no avatar, no GitHub link, no device id) unless the caller
 *     is that user;
 *   - the viewer's own row is only returned when the Authorization JWT is
 *     verified here - a spoofed ?user_id= cannot unlock anyone's private row.
 *
 * Why the RPC: filtering after .range() would page over private rows (short
 * pages, gaps, and a total that counts hidden users). The RPC filters, ranks,
 * paginates and counts in one statement.
 *
 * The endpoint still does not require a valid token: anonymous visitors may
 * read the public board. InsForge's gateway validates any Authorization header
 * it receives before user code runs, so a caller with a broken token can still
 * hit the opaque-500 path; that is a transport concern, not an access-control
 * one. The token is used here only for the optional self row.
 */
import { createClient } from "npm:@insforge/sdk";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey",
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BLOCKED_LEADERBOARD_USER_IDS = (Deno.env.get("LEADERBOARD_BLOCKED_USER_IDS") ?? "")
  .split(",")
  .map((id) => id.trim())
  .filter((id) => UUID_RE.test(id));

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...cors,
      "Content-Type": "application/json",
      // A leaderboard response is a view of a mutable snapshot and of live
      // privacy flags. Never cache it.
      "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
      "CDN-Cache-Control": "no-store",
    },
  });
}

function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const pad = (4 - (b64.length % 4)) % 4;
  const raw = atob(b64 + "=".repeat(pad));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/**
 * Verify the caller's JWT locally (InsForge does not validate at the gateway).
 * Used ONLY to decide whether the optional self row may include private data.
 * Any failure means "anonymous viewer", never "trust the query string".
 */
async function verifiedUserIdFromJwt(token: string | null): Promise<string | null> {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0]))) as Record<string, unknown>;
    const data = new TextEncoder().encode(parts[0] + "." + parts[1]);
    const sig = b64urlToBytes(parts[2]);
    let ok = false;
    if (header.alg === "HS256") {
      const secret = Deno.env.get("JWT_SECRET");
      if (!secret) return null;
      const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["verify"],
      );
      ok = await crypto.subtle.verify("HMAC", key, sig, data);
    } else if (header.alg === "RS256") {
      const publicKeyPem = Deno.env.get("JWT_PUBLIC_KEY");
      if (!publicKeyPem) return null;
      const publicKeyDer = Uint8Array.from(
        atob(publicKeyPem.replace(/-----[^-]+-----|\s/g, "")),
        (char) => char.charCodeAt(0),
      );
      const key = await crypto.subtle.importKey(
        "spki",
        publicKeyDer,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, data);
    } else {
      return null;
    }
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1]))) as Record<string, unknown>;
    if (typeof payload.exp === "number" && Date.now() / 1000 > payload.exp) return null;
    const sub = payload.sub;
    if (typeof sub === "string" && UUID_RE.test(sub)) return sub;
    const uid = payload.user_id;
    if (typeof uid === "string" && UUID_RE.test(uid)) return uid;
  } catch {
    /* ignore */
  }
  return null;
}

type SnapshotRow = Record<string, unknown> & {
  user_id?: string | null;
  device_id?: string | null;
  display_name?: string | null;
  avatar_url?: string | null;
  github_url?: string | null;
  is_anonymous?: boolean;
  public_rank?: number;
  live_anonymous?: boolean;
  live_github_url?: string | null;
  live_avatar_url?: string | null;
};

/**
 * Strip every identifying field from an anonymous row that is not the caller.
 * Kept in one place so the list and the me row cannot drift.
 */
function redactAnonymousRow(row: SnapshotRow, isSelf: boolean): SnapshotRow {
  const anonymous = row.is_anonymous === true || row.live_anonymous === true;
  const next: SnapshotRow = { ...row };
  delete next.public_rank;
  delete next.live_anonymous;
  delete next.live_github_url;
  delete next.live_avatar_url;
  // Live identity columns win over a stale snapshot copy — but only when the
  // RPC supplied them. The self row comes straight from the snapshot, where
  // these keys are absent, and must keep its own avatar/GitHub link.
  if ("live_avatar_url" in row) {
    next.avatar_url = (row.live_avatar_url as string | null | undefined) ?? null;
  }
  if ("live_github_url" in row) {
    next.github_url = (row.live_github_url as string | null | undefined) ?? null;
  }
  if (anonymous && !isSelf) {
    next.user_id = null;
    next.device_id = "";
    next.display_name = "Anonymous";
    next.avatar_url = null;
    next.github_url = null;
  }
  return next;
}

export default async function (req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);

  const url = new URL(req.url);
  const periodInput = url.searchParams.get("period") || "week";
  const period = ["week", "month", "total"].includes(periodInput) ? periodInput : "week";
  const limit = Math.max(1, Math.min(parseInt(url.searchParams.get("limit") || "20") || 20, 100));
  const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0") || 0);

  // The client still passes ?user_id= for backwards-compatible highlighting.
  // It is NOT an identity claim; only a verified JWT can unlock a self row.
  const authH = req.headers.get("Authorization");
  const rawToken = authH?.startsWith("Bearer ") ? authH.slice(7) : null;
  const verifiedViewerId = await verifiedUserIdFromJwt(rawToken);

  const baseUrl = Deno.env.get("INSFORGE_BASE_URL")!;
  const incomingApiKey =
    req.headers.get("apikey") ?? req.headers.get("Apikey") ?? req.headers.get("x-api-key") ?? undefined;
  const anonKey =
    Deno.env.get("INSFORGE_ANON_KEY") ?? Deno.env.get("ANON_KEY") ?? incomingApiKey ?? undefined;
  const serviceRoleKey = Deno.env.get("INSFORGE_SERVICE_ROLE_KEY");
  const client = createClient({
    baseUrl,
    edgeFunctionToken: serviceRoleKey,
    anonKey,
    ...(anonKey ? { headers: { apikey: anonKey } } : {}),
  });

  const now = new Date();
  let from_day: string;
  let to_day: string;
  if (period === "week") {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const weekdayOffset = (d.getUTCDay() + 6) % 7;
    d.setUTCDate(d.getUTCDate() - weekdayOffset); // Monday
    from_day = d.toISOString().slice(0, 10);
    d.setUTCDate(d.getUTCDate() + 6); // Sunday
    to_day = d.toISOString().slice(0, 10);
  } else if (period === "month") {
    from_day = String(now.getUTCFullYear()) + "-" + String(now.getUTCMonth() + 1).padStart(2, "0") + "-01";
    to_day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
  } else {
    // Prefer the authoritative publish watermark so `total` always resolves
    // deterministically to the last atomically published window; fall back to
    // the snapshots table with a strict deterministic tie-breaker.
    const { data: wm } = await client.database
      .from("tokentracker_leaderboard_publish_watermarks")
      .select("from_day, to_day")
      .eq("period", "total")
      .order("published_at", { ascending: false })
      .order("to_day", { ascending: false })
      .order("from_day", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (wm && (wm as { from_day?: string; to_day?: string }).from_day && (wm as { from_day?: string; to_day?: string }).to_day) {
      const wmRow = wm as { from_day: string; to_day: string };
      from_day = wmRow.from_day.slice(0, 10);
      to_day = wmRow.to_day.slice(0, 10);
    } else {
      const { data: latest } = await client.database
        .from("tokentracker_leaderboard_snapshots")
        .select("from_day, to_day")
        .eq("period", "total")
        .order("to_day", { ascending: false })
        .order("generated_at", { ascending: false })
        .order("device_id", { ascending: true })
        .order("from_day", { ascending: true })
        .limit(1)
        .maybeSingle();
      const row = latest as { from_day?: string; to_day?: string } | null;
      from_day = (row?.from_day ?? "2024-01-01").slice(0, 10);
      to_day = (row?.to_day ?? now.toISOString()).slice(0, 10);
    }
  }

  const { data: pageData, error: pageError } = await client.database.rpc("leaderboard_public_page", {
    p_period: period,
    p_from_day: from_day,
    p_to_day: to_day,
    p_limit: limit,
    p_offset: offset,
    p_blocked_user_ids: BLOCKED_LEADERBOARD_USER_IDS,
    p_focus_user_id: null,
  });
  if (pageError) {
    // Fail closed. Falling back to the old unfiltered SELECT would expose
    // exactly the rows this migration exists to hide.
    const message = String(pageError.message || "");
    const missing = /could not find the function|does not exist|PGRST202|42883/i.test(message);
    return json(
      {
        error: missing ? "privacy gate migration not applied" : "Failed to fetch leaderboard",
        code: missing ? "LEADERBOARD_PRIVACY_GATE_MISSING" : "LEADERBOARD_READ_FAILED",
      },
      missing ? 503 : 500,
    );
  }
  const page = (Array.isArray(pageData) ? pageData[0] : pageData) as
    | { entries?: SnapshotRow[]; total_entries?: number; unique_user_count?: number; active_device_count?: number; snapshot_id?: string | null; generated_at?: string | null }
    | null;
  const pageSnapshotId = typeof page?.snapshot_id === "string" && UUID_RE.test(page.snapshot_id)
    ? page.snapshot_id
    : null;
  const rawEntries = Array.isArray(page?.entries) ? page!.entries : [];
  const totalEntries = Number(page?.total_entries) || 0;

  const entries = rawEntries.map((row) => {
    const isSelf = Boolean(verifiedViewerId && row.user_id && row.user_id === verifiedViewerId);
    return redactAnonymousRow(row, isSelf);
  });

  // The signed-in viewer's own row is fetched separately so it survives being
  // private (their own stats must remain visible) and so it can exist on a page
  // beyond the public ranking. Pin to `pageSnapshotId` so `me`, `entries` and
  // `devices` always come from the same logical snapshot.
  let me: SnapshotRow | null = null;
  if (verifiedViewerId) {
    try {
      let meQuery = client.database
        .from("tokentracker_leaderboard_snapshots")
        .select("*")
        .eq("period", period)
        .eq("from_day", from_day)
        .eq("to_day", to_day)
        .eq("user_id", verifiedViewerId)
        .eq("device_id", "");
      if (pageSnapshotId) {
        meQuery = meQuery.eq("snapshot_id", pageSnapshotId);
      }
      const { data: meRow } = await meQuery
        .order("generated_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (meRow) me = redactAnonymousRow(meRow as SnapshotRow, true);
    } catch {
      /* a missing self row must not break the public list */
    }
  }

  // Achievement badges: only for rows that still carry an identity. An
  // anonymous row's badges are aggregate facts, but correlating them with a
  // pseudonymous rank still narrows the population, so they are withheld from
  // everyone except the owner.
  type CompactBadge = { id: string; tier: number };
  type CompactBadges = { badges?: CompactBadge[]; badge_count?: number };
  let badgeMap: Record<string, CompactBadges> = {};
  const badgeUserIds = [
    ...new Set(
      [...entries, me]
        .map((entry) => (entry as SnapshotRow | null)?.user_id)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  if (badgeUserIds.length > 0) {
    try {
      // 2026-12-10: badges come from the account ledger (tokentracker_account_badges)
      // that badge-sync actually writes, not the legacy tokentracker_user_badges.
      let { data: badgeData, error: badgeErr } = await client.database.rpc("leaderboard_account_badges_compact", {
        p_user_ids: badgeUserIds,
      });
      if (badgeErr || !badgeData || typeof badgeData !== "object") {
        // 迁移未部署的实例上旧 RPC 仍可用：回退而不是把徽章整列清空。
        ({ data: badgeData, error: badgeErr } = await client.database.rpc("user_badges_compact", {
          p_user_ids: badgeUserIds,
        }));
      }
      if (!badgeErr && badgeData && typeof badgeData === "object") {
        badgeMap = badgeData as Record<string, CompactBadges>;
      }
    } catch {
      /* fail-soft: render the list without badges */
    }
  }
  const badgesFor = (entry: SnapshotRow | null) => ({
    badges: (entry?.user_id && badgeMap[entry.user_id]?.badges) || [],
    badge_count: (entry?.user_id && badgeMap[entry.user_id]?.badge_count) || 0,
  });

  const snapshotGeneratedAt = (typeof page?.generated_at === "string" && page.generated_at ? page.generated_at : null)
    ?? [...entries, ...(me ? [me] : [])]
      .map((entry) => (typeof entry?.generated_at === "string" ? entry.generated_at : null))
      .find((value): value is string => Boolean(value))
    ?? null;

  return json({
    entries: entries.map((entry) => ({
      ...entry,
      ...badgesFor(entry),
      is_me: Boolean(verifiedViewerId && entry.user_id === verifiedViewerId),
    })),
    me: me ? { ...me, ...badgesFor(me), is_me: true } : null,
    total_entries: totalEntries,
    total_pages: Math.ceil(totalEntries / limit),
    unique_user_count: Number(page?.unique_user_count) || 0,
    active_device_count: Number(page?.active_device_count) || 0,
    from: from_day,
    to: to_day,
    snapshot_id: pageSnapshotId,
    generated_at: snapshotGeneratedAt,
    generated_at_is_stale: snapshotGeneratedAt
      ? Date.now() - Date.parse(snapshotGeneratedAt) > 24 * 60 * 60 * 1000
      : null,
  });
}
