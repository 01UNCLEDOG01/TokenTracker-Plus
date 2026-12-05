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

export const PERKS_SYNC_PENDING_KEY = "tokentracker.perks.sync.v1"; // legacy, unassigned
export const PERKS_SYNC_QUEUE_PREFIX = "tokentracker.perks.sync.v2";

/** One durable queue per account; anonymous gets its own namespace. */
export function perksSyncQueueKey(owner = null) {
  const scope = owner ? "user:" + encodeURIComponent(String(owner)) : "anonymous";
  return PERKS_SYNC_QUEUE_PREFIX + ":" + scope;
}

const CYCLES = new Set(["daily", "monthly", "once"]);

function isRecord(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function entryCount(entry) {
  return Number.isSafeInteger(entry?.count) && entry.count > 0 ? entry.count : (entry?.last ? 1 : 0);
}

function entryTime(entry) {
  if (!isRecord(entry)) return 0;
  if (typeof entry.updatedAt === "string" && Number.isFinite(Date.parse(entry.updatedAt))) {
    return Date.parse(entry.updatedAt);
  }
  const day = entry.cleared && entry.cleared >= (entry.last || "") ? entry.cleared : entry.last;
  return day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(day + "T00:00:00Z") : 0;
}

/**
 * stored = what the server/other device has; incoming = this device's action.
 * Incoming wins ties, so a fresh cancel is not undone by the server's older
 * "claimed" row. A newer incoming re-claim removes the old cleared marker.
 */
function mergeCycleEntry(stored, incoming) {
  if (!isRecord(stored)) return isRecord(incoming) ? { ...incoming } : null;
  if (!isRecord(incoming)) return { ...stored };
  const count = Math.max(entryCount(stored), entryCount(incoming));
  const last = [stored.last, incoming.last].filter(Boolean).sort().pop();
  const storedTime = entryTime(stored);
  const incomingTime = entryTime(incoming);
  const newest = incomingTime >= storedTime ? incoming : stored;
  const merged = { ...newest, count };
  if (last) merged.last = last;
  const monthKey = [stored.monthKey, incoming.monthKey].filter(Boolean).sort().pop();
  if (monthKey) {
    merged.monthKey = monthKey;
    merged.monthCount = Math.max(
      stored.monthKey === monthKey ? (stored.monthCount || 1) : 0,
      incoming.monthKey === monthKey ? (incoming.monthCount || 1) : 0,
      1,
    );
  } else {
    delete merged.monthKey;
    delete merged.monthCount;
  }
  let cleared = newest.cleared;
  if (!cleared && storedTime === incomingTime) {
    const candidate = stored.cleared || incoming.cleared;
    if (candidate && (!last || candidate >= last)) cleared = candidate;
  }
  if (cleared && (!last || cleared >= last)) merged.cleared = cleared;
  else delete merged.cleared;
  if (storedTime === incomingTime && newest.updatedAt == null) delete merged.updatedAt;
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
        const entry = mergeCycleEntry(rrow?.[cycle], lrow?.[cycle]);
        if (entry) row[cycle] = entry;
      }
      if (Object.keys(row).length) out[targetId] = row;
    }
  }
  return out;
}

function backfillEvent(blob, id) {
  if (!isRecord(blob)) return null;
  const cards = isRecord(blob.cards) ? blob.cards : {};
  const removed = isRecord(blob.removed) ? blob.removed : {};
  const revisions = isRecord(blob.revisions) ? blob.revisions : {};
  const card = typeof cards[id] === "string" && /^\d{4}-\d{2}-\d{2}$/.test(cards[id]) ? cards[id] : null;
  const tombstone = typeof removed[id] === "string" && Number.isFinite(Date.parse(removed[id])) ? removed[id] : null;
  const revision = typeof revisions[id] === "string" && Number.isFinite(Date.parse(revisions[id])) ? revisions[id] : null;
  if (!card && !tombstone) return null;
  const time = revision
    ? Date.parse(revision)
    : tombstone
      ? Date.parse(tombstone)
      : Date.parse(card + "T00:00:00Z");
  return {
    card,
    tombstone,
    time: Number.isFinite(time) ? time : 0,
    revision: revision || tombstone || (card ? card + "T00:00:00Z" : null),
  };
}

/**
 * Backfill is tombstone-aware. The newer event wins; on an exact tie a
 * tombstone wins, so an old cached card cannot resurrect a cancelled backfill.
 * A newer explicit re-add (revision time) wins over an older tombstone.
 */
export function mergePerkBackfill(local, remote) {
  const a = isRecord(local) ? local : {};
  const b = isRecord(remote) ? remote : {};
  const ids = new Set([
    ...Object.keys(isRecord(a.cards) ? a.cards : {}),
    ...Object.keys(isRecord(b.cards) ? b.cards : {}),
    ...Object.keys(isRecord(a.removed) ? a.removed : {}),
    ...Object.keys(isRecord(b.removed) ? b.removed : {}),
  ]);
  const cards = {};
  const removed = {};
  const revisions = {};
  for (const id of ids) {
    const left = backfillEvent(a, id);
    const right = backfillEvent(b, id);
    if (!left && !right) continue;
    let winner;
    if (!left) winner = right;
    else if (!right) winner = left;
    else if (left.time === right.time) winner = left.tombstone ? left : right.tombstone ? right : right;
    else winner = right.time > left.time ? right : left;
    if (winner.tombstone) removed[id] = winner.tombstone;
    else if (winner.card) cards[id] = winner.card;
    if (winner.revision) revisions[id] = winner.revision;
  }
  return { schema: 2, cards, removed, revisions };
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
  const removed = Object.fromEntries(
    Object.entries(backfill?.removed || {}).sort(([a], [b]) => a.localeCompare(b)),
  );
  const revisions = Object.fromEntries(
    Object.entries(backfill?.revisions || {}).sort(([a], [b]) => a.localeCompare(b)),
  );
  return JSON.stringify({ providers, cards, removed, revisions });
}

export function readPendingPerksSync(storage, owner = null) {
  try {
    const raw = storage?.getItem?.(perksSyncQueueKey(owner));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.schema !== 1 || !isRecord(parsed.payload)) return null;
    if (owner && parsed.owner && parsed.owner !== owner) return null;
    if (!owner && parsed.owner) return null;
    return parsed.payload;
  } catch {
    return null;
  }
}

export function writePendingPerksSync(storage, payload, owner = null, state = "pending") {
  try {
    const key = perksSyncQueueKey(owner);
    if (!payload) storage?.removeItem?.(key);
    else storage?.setItem?.(key, JSON.stringify({ schema: 1, owner, state, payload }));
  } catch {
    /* storage unavailable: the in-memory queue still works for this session */
  }
}

/** Read the persisted queue state (pending / inflight) for tests and recovery UI. */
export function readPendingPerksSyncState(storage, owner = null) {
  try {
    const raw = storage?.getItem?.(perksSyncQueueKey(owner));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.schema !== 1 || !isRecord(parsed.payload)) return null;
    if (owner && parsed.owner && parsed.owner !== owner) return null;
    if (!owner && parsed.owner) return null;
    return { state: parsed.state === "inflight" ? "inflight" : "pending", payload: parsed.payload };
  } catch {
    return null;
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

  const persist = (state = "pending") => writePendingPerksSync(storage, pending, owner, state);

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
        // Keep the payload in durable storage as "inflight" until the server
        // confirms. Closing the tab mid-request therefore resends it on reload;
        // the server merge makes the replay idempotent.
        writePendingPerksSync(storage, payload, owner, "inflight");
        pending = null;
        await send(payload);
        attempt = 0;
        if (!stopped) {
          if (pending) persist("pending");
          else persist(null);
        }
        status(pending ? "syncing" : "synced");
      }
    } catch (error) {
      // A newer payload may have arrived while the failed one was in flight;
      // keep the newer one, otherwise restore the failed payload.
      if (!pending) pending = error?.payload ?? lastAttempted;
      if (!stopped) persist("pending");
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