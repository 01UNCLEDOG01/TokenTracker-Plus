import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeSessionResponse, readSessionPreview, rememberSessionPreview } from "./session-preview";

const key = "tokentracker:sessions_cache:v2";

describe("bounded session previews", () => {
  afterEach(() => { vi.restoreAllMocks(); sessionStorage.clear(); });

  it("reuses the original wire text and publishes only the accepted response", async () => {
    const wire = '{  "sessions": [], "returned_count": 0 }';
    const old = await decodeSessionResponse(new Response('{"sessions":[{}]}'));
    const latest = await decodeSessionResponse(new Response(wire));
    expect(readSessionPreview()).toBeNull();
    rememberSessionPreview(latest);
    expect(sessionStorage.getItem(key)).toBe(wire);
    expect(readSessionPreview()).toEqual(latest);
    expect(old).not.toEqual(latest);
  });

  it("does not stringify or duplicate a large document, with or without a length header", async () => {
    const wire = '{"sessions":[{"id":"' + "a".repeat(512 * 1024) + '"}]}';
    for (const size of [0, wire.length]) {
      const response = new Response(wire);
      if (size) response.headers.set("content-length", String(size));
      const value = await decodeSessionResponse(response);
      const stringify = vi.spyOn(JSON, "stringify");
      rememberSessionPreview(value);
      const calls = stringify.mock.calls.length;
      stringify.mockRestore();
      expect(calls).toEqual(0);
      expect(sessionStorage.getItem(key)?.length).toBeLessThan(32);
      expect(readSessionPreview()).toBe(value);
      sessionStorage.clear();
      expect(readSessionPreview()).toBeNull();
    }
  });

  it("does not break the page if preview storage is corrupt or full", async () => {
    sessionStorage.setItem(key, "broken");
    expect(readSessionPreview()).toBeNull();
    const value = await decodeSessionResponse(new Response('{"sessions":[]}'));
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
    expect(() => rememberSessionPreview(value)).not.toThrow();
    expect(readSessionPreview()).toBeNull();
  });
});
