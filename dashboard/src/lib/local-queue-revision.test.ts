// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { QUEUE_REVISION_POLL_MS, startLocalQueueRevisionWatch } from "./local-queue-revision";

function fakeResponse(revision: string) {
  return { ok: true, json: async () => ({ revision }) } as Response;
}

describe("startLocalQueueRevisionWatch", () => {
  it("fires only when the queue fingerprint changes", async () => {
    let revision = "1:1:";
    const onChange = vi.fn();
    const clearInterval = vi.fn();
    const watch = startLocalQueueRevisionWatch({
      onChange,
      authHeaders: async () => ({ "x-tokentracker-local-auth": "token" }),
      fetchImpl: vi.fn(async () => fakeResponse(revision)) as unknown as typeof fetch,
      setIntervalImpl: vi.fn(() => 19 as unknown as ReturnType<typeof setInterval>),
      clearIntervalImpl: clearInterval,
    });

    await watch.poll();
    expect(onChange).not.toHaveBeenCalled();
    revision = "2:2:";
    await watch.poll();
    expect(onChange).toHaveBeenCalledTimes(1);
    await watch.poll();
    expect(onChange).toHaveBeenCalledTimes(1);
    watch.stop();
    expect(clearInterval).toHaveBeenCalledWith(19);
    expect(QUEUE_REVISION_POLL_MS).toBe(5_000);
  });

  it("keeps the last fingerprint when the local server is unavailable", async () => {
    const onChange = vi.fn();
    const watch = startLocalQueueRevisionWatch({
      onChange,
      authHeaders: async () => ({ "x-tokentracker-local-auth": "token" }),
      fetchImpl: vi.fn(async () => { throw new Error("offline"); }) as unknown as typeof fetch,
      setIntervalImpl: vi.fn(() => 1 as unknown as ReturnType<typeof setInterval>),
      clearIntervalImpl: vi.fn(),
    });
    await expect(watch.poll()).resolves.toBeUndefined();
    expect(onChange).not.toHaveBeenCalled();
    watch.stop();
  });
});
