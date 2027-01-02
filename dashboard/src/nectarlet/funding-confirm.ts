// Owner-confirmed funding attribution client. The confirmation is stored by
// the local service (`/functions/tokentracker-funding`) with its timestamp and
// applied to every overview response, so the classification is no longer
// ephemeral. Inert during tests and on hosted deployments.

import { getLocalApiAuthHeaders } from "../lib/local-api-auth";

export type ConfirmableFunding = "free" | "subscription" | "api" | "self";
export type ConfirmedMap = Record<string, ConfirmableFunding>;

export function fundingConfirmEnabled(): boolean {
  if (typeof window === "undefined") return false;
  try {
    if ((import.meta as any).env?.MODE === "test") return false;
    if (typeof fetch !== "function") return false;
    return window.location.protocol === "http:"
      && ["127.0.0.1", "localhost"].includes(window.location.hostname);
  } catch {
    return false;
  }
}

function normalizeMap(raw: unknown): ConfirmedMap {
  const out: ConfirmedMap = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [source, value] of Object.entries(raw as Record<string, unknown>)) {
    const funding = typeof value === "string"
      ? value
      : (value && typeof value === "object" ? (value as any).funding : null);
    if (["free", "subscription", "api", "self"].includes(funding)) {
      out[source.toLowerCase()] = funding as ConfirmableFunding;
    }
  }
  return out;
}

export async function loadFundingConfirmations(): Promise<ConfirmedMap | null> {
  if (!fundingConfirmEnabled()) return null;
  try {
    const response = await fetch(`${window.location.origin}/functions/tokentracker-funding`, {
      headers: { Accept: "application/json" }, cache: "no-store",
    });
    if (!response.ok) return null;
    const body = await response.json();
    return normalizeMap(body?.confirmations);
  } catch {
    return null;
  }
}

/** Persist (or clear, with "unknown") the owner's funding confirmation. */
export async function confirmFunding(source: string, funding: ConfirmableFunding | "unknown"): Promise<ConfirmedMap | null> {
  if (!fundingConfirmEnabled() || !source) return null;
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "x-nectarlet-action": "funding",
      ...(await getLocalApiAuthHeaders()),
    };
    const response = await fetch(`${window.location.origin}/functions/tokentracker-funding`, {
      method: "POST", cache: "no-store", headers,
      body: JSON.stringify(funding === "unknown"
        ? { action: "clear", source }
        : { action: "confirm", source, funding }),
    });
    if (!response.ok) return null;
    const body = await response.json();
    return normalizeMap(body?.confirmations);
  } catch {
    return null;
  }
}
