// A Grok billing product row is a share of a single primary usage window.
// Keep the stable month key for old saved selections when a period is unknown,
// but do not tell the user it is a month or infer a duration.
export function grokPoolWindowSpec(data) {
  const period = data?.period_type;
  const key = period === "weekly" ? "week" : period === "daily" ? "day" : "month";
  const labelKey = period === "weekly" ? "limits.label.grok_week" :
    period === "daily" ? "limits.label.grok_day" :
    period === "monthly" ? "limits.label.grok_month" : "limits.label.grok_pool";
  const windowSeconds = period === "weekly" ? 7 * 86400 : period === "daily" ? 86400 : undefined;
  const pool = data?.primary_window;
  const window = typeof pool?.used_percent === "number" && Number.isFinite(pool.used_percent) ? pool : null;
  return { key, labelKey, window, windowSeconds, productPool: true };
}

const PRODUCT_LABEL_KEYS = {
  GrokBuild: "limits.label.grok_build",
  GrokBot: "limits.label.grok_bot",
  GrokChat: "limits.label.grok_chat",
  GrokImagine: "limits.label.grok_imagine",
  GrokVoice: "limits.label.grok_voice",
  Cursor: "limits.label.grok_cursor",
};

function sameWindow(a, b) {
  if (!a || !b) return false;
  if (a.reset_at == null && b.reset_at == null) return true;
  const left = Date.parse(a.reset_at || ""), right = Date.parse(b.reset_at || "");
  return Number.isFinite(left) && left === right;
}

/** Defensive view of same-pool points, never a second limit. */
export function grokProductSegments(data) {
  const pool = data?.primary_window;
  if (typeof pool?.used_percent !== "number" || !Number.isFinite(pool.used_percent) || !Array.isArray(data.products)) return null;
  const seen = new Map(), conflicting = new Set();
  for (const entry of data.products) {
    const product = typeof entry?.product === "string" ? entry.product : "";
    const pct = entry?.window?.used_percent;
    if (!/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(product) || typeof pct !== "number" ||
        !Number.isFinite(pct) || pct <= 0 || !sameWindow(pool, entry.window)) continue;
    const labelKey = Object.hasOwn(PRODUCT_LABEL_KEYS, product) ? PRODUCT_LABEL_KEYS[product] : undefined;
    const label = typeof entry.label === "string" ? entry.label.trim() : "";
    if (!labelKey && !label) continue;
    if (seen.has(product)) {
      if (seen.get(product).pct !== pct) conflicting.add(product);
      continue;
    }
    seen.set(product, { key: product, ...(labelKey ? { labelKey } : { label }), pct });
  }
  const segments = Array.from(seen.values()).filter(segment => !conflicting.has(segment.key));
  const total = segments.reduce((sum, segment) => sum + segment.pct, 0);
  return segments.length && total <= pool.used_percent + 1e-6 ? segments : null;
}
