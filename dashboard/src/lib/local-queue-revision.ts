import { getLocalApiAuthHeaders } from "./local-api-auth";

export const QUEUE_REVISION_POLL_MS = 5_000;

type QueueRevisionOptions = {
  onChange: () => void;
  intervalMs?: number;
  shouldPoll?: () => boolean;
  fetchImpl?: typeof fetch;
  authHeaders?: () => Promise<Record<string, string>>;
  setIntervalImpl?: typeof setInterval;
  clearIntervalImpl?: typeof clearInterval;
};

async function readRevision(
  fetchImpl: typeof fetch,
  authHeaders: () => Promise<Record<string, string>>,
): Promise<string> {
  const headers = await authHeaders();
  const res = await fetchImpl("/api/queue-revision", { headers, cache: "no-store" });
  if (!res.ok) return "";
  const payload = (await res.json().catch(() => null)) as { revision?: unknown } | null;
  return typeof payload?.revision === "string" ? payload.revision : "";
}

/**
 * The Windows web dashboard cannot observe queue.jsonl directly. Poll the
 * local server's cheap stat fingerprint instead of re-reading every aggregate,
 * and only refresh when a queue write actually changed something.
 */
export function startLocalQueueRevisionWatch({
  onChange,
  intervalMs = QUEUE_REVISION_POLL_MS,
  shouldPoll = () => true,
  fetchImpl = fetch,
  authHeaders = () => getLocalApiAuthHeaders(fetchImpl),
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
}: QueueRevisionOptions) {
  let stopped = false;
  let inFlight: Promise<void> | null = null;
  let previous = "";

  const poll = () => {
    if (stopped || !shouldPoll()) return Promise.resolve();
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        const revision = await readRevision(fetchImpl, authHeaders);
        if (!revision || stopped) return;
        if (previous && revision !== previous) onChange();
        previous = revision;
      } catch {
        // Local server restart or auth teardown: keep the previous fingerprint
        // and let the next tick retry.
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };

  void poll();
  const timer = setIntervalImpl(poll, intervalMs);
  return {
    poll,
    stop() {
      stopped = true;
      clearIntervalImpl(timer);
    },
  };
}
