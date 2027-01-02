import type { SessionsResponse } from "./sessions-api";

const KEY = "tokentracker:sessions_cache:v2";
const MEMORY = "memory-only";
// A preview is optional. Never stringify a session tree on the render path,
// and never retain a second multi-megabyte response just to warm another tab.
const MAX_PREVIEW_CHARS = 256 * 1024;
const wireBodies = new WeakMap<object, string>();
let recent: WeakRef<SessionsResponse> | undefined;

export async function decodeSessionResponse(response: Response) {
  if (!response.ok || Number(response.headers?.get("content-length")) > MAX_PREVIEW_CHARS) {
    return response.json().catch(() => null);
  }
  try {
    const text = await response.text();
    const value = JSON.parse(text);
    if (text.length <= MAX_PREVIEW_CHARS && Array.isArray(value?.sessions)) {
      wireBodies.set(value, text);
    }
    return value;
  } catch {
    return null;
  }
}

export function readSessionPreview(): SessionsResponse | null {
  try {
    const stored = window.sessionStorage.getItem(KEY);
    if (!stored) return null;
    if (stored === MEMORY) return recent?.deref() ?? null;
    const parsed = JSON.parse(stored);
    return Array.isArray(parsed?.sessions) ? parsed : null;
  } catch {
    return null;
  }
}

// Called only after the page confirms that the response is still current.
export function rememberSessionPreview(value: SessionsResponse | null) {
  if (!value || !Array.isArray(value.sessions)) return;
  const text = wireBodies.get(value);
  wireBodies.delete(value);
  recent = !text && typeof WeakRef === "function" ? new WeakRef(value) : undefined;
  try {
    window.sessionStorage.setItem(KEY, text ?? MEMORY);
  } catch {
    // Don't allow a previous, stale range to be shown as the last good read.
    try { window.sessionStorage.removeItem(KEY); } catch { /* storage unavailable */ }
  }
}
