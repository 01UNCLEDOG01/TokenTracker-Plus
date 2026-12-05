// Perks claim sync controller (2026-12-05).
//
// The old pushClaimsToServer() returned early whenever a request was in
// flight, so a burst of claims (or a claim during a slow request) was saved
// locally and never reached the server. This controller:
//
//   - keeps the latest unsent payload (coalescing, not a growing log);
//   - runs exactly one write at a time;
//   - flushes again after the write when a newer payload arrived meanwhile;
//   - persists the pending payload so a reload/offline period can resume;
//   - retries with capped exponential backoff, and on "online" / sign-in;
//   - reports explicit states for the UI.
//
// Conflict handling lives in mergePerkClaims()/mergePerkBackfill(): the caller
// reads the server blob before writing and merges by claim count, so two
// devices editing different perks both survive and the same perk never loses
// its higher lifetime count.

export const PERKS_SYNC_PENDING_KEY = "tokentracker.perks.sync.v1";

const CYCLES = new Set(["daily", "monthly", "once"]);

function isRecord(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function entryCount(entry) {
  return Number.isSafeInteger(entry?.count) && entry.count > 0 ? entry.count : (entry?.last ? 1 : 0);
}

function mergeCycleEntry(local, remote) {
  if (!isRecord(local)) return isRecord(remote) ? { ...remote } : null;
  if (!isRecord(remote)) return { ...local };
  const a = entryCount(local);
  const b = entryCount(remote);
  // Higher lifetime count wins; ties go to the later claim date, then local.
  let winner = a > b ? local : b > a ? remote : ((remote.last || "") > (local.last || "") ? remote : local);
  const count = Math.max(a, b);
  const monthKey = [local.monthKey, remote.monthKey].filter(Boolean).sort().pop();
  const monthCount = monthKey
    ? Math.max(
        local.monthKey === monthKey ? (local.monthCount || 1) : 0,
        remote.monthKey === monthKey ? (remote.monthCount || 1) : 0,
        1,
      )
    : undefined;
  const merged = { ...winner, count };
  if (monthKey) {
    merged.monthKey = monthKey;
    merged.monthCount = monthCount;
  } else {
    delete merged.monthKey;
    delete merged.monthCount;
  }
  // "cleared" is a same-day unclaim marker on ONE device. A claim recorded on
  // another device wins; only an identical cleared date on both survives.
  if (!(local.cleared && remote.cleared && local.cleared === remote.cleared)) {
    delete merged.cleared;
  }
  return merged;
}

/**
 * Merge two normalized claim maps (providerId -> cycle -> {last,count,...}).
 * Stable and idempotent: merge(merge(a,b),b) === merge(a,b).
 */
export function mergePerkClaims(local, remote, providers) {
  const out = {};
  const localMap = isRecord(local) ? local : {};
  const remoteMap = isRecord(remote) ? remote : {};
  for (const item of providers || []) {
    // A provider with independent offers stores claims under each offerId, so
    // merging only item.id would erase every offer claim on the next sync.
    const targetIds = [item.id];
    if (Array.isArray(item.offers)) {
      for (const offer of item.offers) {
        if (offer && typeof offer.offerId === "string") targetIds.push(offer.offerId);
      }
    }
    for (const targetId of new Set(targetIds)) {
      const lrow = isRecord(localMap[targetId]) ? localMap[targetId] : null;
      const rrow = isRecord(remoteMap[targetId]) ? remoteMap[targetId] : null;
      if (!lrow && !rrow) continue;
      const row = {};
      const cycles = new Set([
        ...Object.keys(lrow || {}),
        ...Object.keys(rrow || {}),
        ...CYCLES,
      ]);
      for (const cycle of cycles) {
        const entry = mergeCycleEntry(lrow?.[cycle], rrow?.[cycle]);
        if (entry) row[cycle] = entry;
      }
      if (Object.keys(row).length) out[targetId] = row;
    }
  }
  return out;
}

/** Backfill is a collection marker: union, keeping the earliest recorded date. */
export function mergePerkBackfill(local, remote) {
  const a = isRecord(local) ? local : {};
  const b = isRecord(remote) ? remote : {};
  const cards = { ...(isRecord(b.cards) ? b.cards : {}) };
  for (const [id, date] of Object.entries(isRecord(a.cards) ? a.cards : {})) {
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    if (!cards[id] || date < cards[id]) cards[id] = date;
  }
  return { schema: 1, cards };
}

/** Stable signature of the ledger, used for optimistic conflict detection. */
export function perksClaimsSignature(claims, backfill) {
  const providers = {};
  for (const id of Object.keys(claims || {}).sort()) {
    const row = {};
    for (const cycle of Object.keys(claims[id] || {}).sort()) row[cycle] = claims[id][cycle];
    providers[id] = row;
  }
  const cards = Object.fromEntries(
    Object.entries(backfill?.cards || {}).sort(([a], [b]) => a.localeCompare(b)),
  );
  return JSON.stringify({ providers, cards });
}

export function readPendingPerksSync(storage, owner = null) {
  try {
    const raw = storage?.getItem?.(PERKS_SYNC_PENDING_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.schema !== 1 || !isRecord(parsed.payload)) return null;
    // A pending write belongs to one account. Never replay another user's
    // claims into the signed-in account after an account switch.
    if (owner && parsed.owner && parsed.owner !== owner) return null;
    return parsed.payload;
  } catch {
    return null;
  }
}

export function writePendingPerksSync(storage, payload, owner = null) {
  try {
    if (!payload) storage?.removeItem?.(PERKS_SYNC_PENDING_KEY);
    else storage?.setItem?.(PERKS_SYNC_PENDING_KEY, JSON.stringify({ schema: 1, owner, payload }));
  } catch {
    /* storage unavailable: the in-memory queue still works for this session */
  }
}

/**
 * @param send  async (payload) => void. Must perform the server write; any
 *              throw is treated as a retryable failure unless error.noRetry.
 */
export function createPerksSyncController({
  send,
  storage = null,
  onStatus = () => {},
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (handle) => clearTimeout(handle),
  now = () => Date.now(),
  baseDelayMs = 1000,
  maxDelayMs = 30000,
  owner = null,
} = {}) {
  let pending = readPendingPerksSync(storage, owner);
  let lastAttempted = null;
  let inFlight = false;
  let attempt = 0;
  let retryHandle = null;
  let stopped = false;

  const status = (state, extra = {}) => {
    onStatus({
      state,
      pending: pending != null,
      attempt,
      at: now(),
      ...extra,
    });
  };

  const persist = () => writePendingPerksSync(storage, pending, owner);

  async function flush() {
    if (stopped || inFlight || !pending) return;
    inFlight = true;
    if (retryHandle != null) {
      cancel(retryHandle);
      retryHandle = null;
    }
    status("syncing");
    try {
      while (pending && !stopped) {
        const payload = pending;
        lastAttempted = payload;
        pending = null;
        persist();
        await send(payload);
        attempt = 0;
        status(pending ? "syncing" : "synced");
      }
    } catch (error) {
      // A newer payload may have arrived while the failed one was in flight;
      // keep the newer one, otherwise restore the failed payload.
      if (!pending) pending = error?.payload ?? lastAttempted;
      persist();
      if (pending && !error?.noRetry && !stopped) {
        const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
        attempt += 1;
        status("error", { retryInMs: delay, message: error?.message || String(error) });
        retryHandle = schedule(() => {
          retryHandle = null;
          void flush();
        }, delay);
      } else {
        status(error?.noRetry ? "error" : "local", { message: error?.message || String(error) });
      }
    } finally {
      inFlight = false;
    }
  }

  return {
    enqueue(payload) {
      if (stopped) return;
      pending = payload;
      attempt = 0;
      persist();
      status(inFlight ? "syncing" : "local");
      void flush();
    },
    resume() {
      if (stopped) return;
      if (pending) {
        attempt = 0;
        void flush();
      }
    },
    flushNow() {
      return flush();
    },
    retryNow() {
      if (stopped) return;
      attempt = 0;
      if (retryHandle != null) {
        cancel(retryHandle);
        retryHandle = null;
      }
      void flush();
    },
    hasPending() {
      return pending != null;
    },
    stop() {
      stopped = true;
      if (retryHandle != null) {
        cancel(retryHandle);
        retryHandle = null;
      }
    },
    getState() {
      return { pending: pending != null, inFlight, attempt };
    },
  };
}