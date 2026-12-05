// Perk deadline parsing (2026-12-05).
//
// Supported shapes:
//   YYYY-MM-DD                    -> end of that Beijing calendar day (legacy)
//   YYYY-MM-DDTHH:mm[:ss]         -> Beijing time (no zone in the source)
//   ...Z or ...+08:00 / -05:00    -> absolute instant
//
// The browser's own time zone is never consulted: a date-only campaign must
// expire at 23:59:59+08:00 for every viewer, and a zone-less ISO timestamp is
// documented in Beijing time.

const BEIJING_SUFFIX = "+08:00";
const DAY_MS = 86_400_000;

export function parsePerkDeadline(value) {
  if (value == null || value === "") return null;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const end = Date.parse(text + "T23:59:59.999" + BEIJING_SUFFIX);
    return Number.isFinite(end) ? end : null;
  }
  if (!text.includes("T")) return null;
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text);
  const parsed = Date.parse(hasZone ? text : text + BEIJING_SUFFIX);
  return Number.isFinite(parsed) ? parsed : null;
}

export function isPerkDeadlineEnded(value, nowMs = Date.now()) {
  const end = parsePerkDeadline(value);
  return end != null && end <= nowMs;
}

export function perkDaysLeft(value, nowMs = Date.now()) {
  const end = parsePerkDeadline(value);
  if (end == null) return null;
  const ms = end - nowMs;
  return {
    ended: ms <= 0,
    days: Math.max(0, Math.ceil(ms / DAY_MS)),
    hours: Math.max(0, Math.ceil(ms / 3_600_000)),
    ms,
    endsAt: end,
  };
}
