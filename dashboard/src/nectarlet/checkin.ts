import { getLocalApiAuthHeaders } from "../lib/local-api-auth";

export type Outcome = "claimed" | "already" | "captcha" | "action_required" | "own-app" |
  "ineligible" | "inactive" | "failed" | "pending" | "unconfirmed";
export type ClaimResult = {
  source: "workbuddy" | "trae_cn" | "minimax_code" | "qoder" | "plugin";
  status: Outcome;
  credit: number | null;
};
export type Batch = { results: ClaimResult[]; wait: number };
export type ClaimDevice = {
  check(): Promise<{ available: boolean; active: boolean; wait: number }>;
  claim(): Promise<Batch>;
};

const endpoint = "/functions/tokentracker-perks-checkin";

export function localWorkbenchHost() {
  return typeof window !== "undefined" && window.location.protocol === "http:" &&
    ["127.0.0.1", "localhost"].includes(window.location.hostname);
}

async function request(write: boolean) {
  if (!localWorkbenchHost()) throw new Error("unavailable");
  const response = await fetch(endpoint, {
    method: write ? "POST" : "GET",
    cache: "no-store",
    redirect: "error",
    credentials: "omit",
    headers: write ? { ...await getLocalApiAuthHeaders(), "X-Nectarlet-Action": "daily-checkin" } : {},
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body?.error === "busy" ? "busy" : "unconfirmed");
  if (write && !Array.isArray(body?.results)) throw new Error("unconfirmed");
  return body;
}

export const localCheckin: ClaimDevice = {
  check: () => request(false),
  claim: () => request(true),
};
