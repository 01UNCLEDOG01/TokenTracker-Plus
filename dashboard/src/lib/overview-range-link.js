const PERIODS = new Set(["day", "week", "month", "total"]);

function isDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function readOverviewRange(search) {
  const query = new URLSearchParams(search);
  const period = query.get("period");
  if (PERIODS.has(period)) return { period };
  if (period !== "custom") return null;
  const from = query.get("start");
  const to = query.get("end");
  if (!isDate(from) || !isDate(to) || from > to) return null;
  return { period, from, to };
}

export function writeOverviewRange(search, { period, from, to }) {
  const query = new URLSearchParams(search);
  if (period === "custom") {
    if (!isDate(from) || !isDate(to) || from > to) return null;
    query.set("start", from);
    query.set("end", to);
  } else {
    if (!PERIODS.has(period)) return null;
    query.delete("start");
    query.delete("end");
  }
  query.set("period", period);
  return `?${query}`;
}
