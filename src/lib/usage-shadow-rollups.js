"use strict";

// P1b 影子预聚合（2026-12-10）。只读：把读模型里的队列行折成
// 「按天 / 按模型 / 按会话」三份小计，用于与线上用量接口对账。
// local-api 与 dashboard 均不引用本模块——影子期间不会改变任何用户可见数据。

const NUMBER_FIELDS = [
  "total_tokens",
  "billable_total_tokens",
  "total_cost_usd",
  "input_tokens",
  "output_tokens",
  "cached_input_tokens",
  "cache_creation_input_tokens",
  "reasoning_output_tokens",
  "conversation_count",
];

function emptyTotals() {
  const out = { day: "", model: "unknown", total_tokens: 0 };
  for (const field of NUMBER_FIELDS) out[field] = 0;
  return out;
}

function addRow(acc, row, priceRow) {
  for (const field of NUMBER_FIELDS) {
    // 线上按日聚合对金额只取 foldTraeRowCost(row, computeRowCost(row)) 一次；
    // 行内 total_cost_usd 再加一次会双计，制造金额假红。
    if (field === "total_cost_usd" && typeof priceRow === "function") continue;
    const raw = field === "billable_total_tokens" && row[field] == null ? row.total_tokens : row[field];
    acc[field] = (acc[field] || 0) + (Number(raw) || 0);
  }
  // 影子可以用线上同款计价函数，否则 total_cost_usd 恒为 0，对账全是假红。
  if (typeof priceRow === "function") acc.total_cost_usd = (acc.total_cost_usd || 0) + (Number(priceRow(row)) || 0);
  acc.total_tokens = acc.total_tokens || 0;
}

function dayKey(row, { timeZone = "", offsetMinutes = null } = {}) {
  const hs = row?.hour_start;
  if (!hs) return "";
  const ms = Date.parse(hs);
  if (!Number.isFinite(ms)) return "";
  if (timeZone) {
    try {
      return new Intl.DateTimeFormat("en-CA", {
        timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      }).format(new Date(ms));
    } catch {
      // 无效时区退回 UTC 日期，与 local-api 的 rowDayKey 回退一致。
    }
  }
  if (Number.isFinite(offsetMinutes)) {
    return new Date(ms + offsetMinutes * 60_000).toISOString().slice(0, 10);
  }
  return hs.slice(0, 10);
}

function sessionKey(row) {
  for (const field of ["session_id", "sessionID", "sessionId", "conversation_id", "session_hash", "id"]) {
    const value = row?.[field];
    if (typeof value === "string" && value.trim()) return `${field}:${value.trim()}`;
  }
  return "";
}

/**
 * rows: 读模型里的行（Map 的 value 或数组均可）。返回可直接序列化的三份小计。
 */
function buildUsageShadowRollups(rows, context = {}, options = {}) {
  const iterable = rows instanceof Map ? rows.values() : (Array.isArray(rows) ? rows : []);
  const priceRow = options.priceRow;
  // 线上 summary/daily/breakdown 都会按 from/to 过滤；影子必须同口径，
  // 否则把全部历史都算进来，差异全是假红。
  const from = context.from || "";
  const to = context.to || "";
  const byDay = new Map();
  const byModel = new Map();
  const bySource = new Map();
  const byDaySource = new Map();
  const bySession = new Map();
  let noHour = 0;
  let noSession = 0;
  let seen = 0;

  for (const row of iterable) {
    if (!row || typeof row !== "object") continue;
    seen += 1;
    const day = dayKey(row, context);
    if (!day) {
      noHour += 1;
      continue;
    }
    if ((from && day < from) || (to && day > to)) continue;

    const model = row.model || "unknown";
    if (!byModel.has(model)) {
      const acc = emptyTotals();
      acc.model = model;
      byModel.set(model, acc);
    }
    addRow(byModel.get(model), row, priceRow);

    const source = row.source || "unknown";
    if (!bySource.has(source)) {
      const acc = emptyTotals();
      acc.source = source;
      bySource.set(source, acc);
    }
    addRow(bySource.get(source), row, priceRow);

    const daySourceKey = `${day}|${source}`;
    if (!byDaySource.has(daySourceKey)) {
      const acc = emptyTotals();
      acc.day = day;
      acc.source = source;
      byDaySource.set(daySourceKey, acc);
    }
    addRow(byDaySource.get(daySourceKey), row, priceRow);

    const key = sessionKey(row);
    if (!key) {
      noSession += 1;
    } else {
      if (!bySession.has(key)) bySession.set(key, { key, rows: 0, first_hour: row.hour_start || "", last_hour: row.hour_start || "", total_tokens: 0 });
      const session = bySession.get(key);
      session.rows += 1;
      if (row.hour_start && row.hour_start < session.first_hour) session.first_hour = row.hour_start;
      if (row.hour_start && row.hour_start > session.last_hour) session.last_hour = row.hour_start;
      session.total_tokens += Number(row.total_tokens) || 0;
    }

    if (!byDay.has(day)) {
      const acc = emptyTotals();
      acc.day = day;
      byDay.set(day, acc);
    }
    addRow(byDay.get(day), row, priceRow);
  }

  return {
    daily: Array.from(byDay.values()).sort((a, b) => a.day.localeCompare(b.day)),
    models: Array.from(byModel.values()).sort((a, b) => a.model.localeCompare(b.model)),
    sources: Array.from(bySource.values()).sort((a, b) => a.source.localeCompare(b.source)),
    byDaySource,
    sessions: Array.from(bySession.values()).sort((a, b) => a.key.localeCompare(b.key)),
    counts: { rows: seen, noHour, noSession, days: byDay.size, models: byModel.size, sources: bySource.size, sessions: bySession.size },
  };
}

function totalOf(rows, field = "total_tokens") {
  return rows.reduce((sum, row) => sum + (Number(row[field]) || 0), 0);
}

module.exports = { buildUsageShadowRollups, dayKey, sessionKey, totalOf, NUMBER_FIELDS };
