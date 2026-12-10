"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { buildUsageShadowRollups, dayKey, totalOf } = require("../src/lib/usage-shadow-rollups");

function row(hour, model, tokens, session = "s1") {
  return {
    hour_start: hour,
    model,
    session_id: session,
    total_tokens: tokens,
    input_tokens: tokens - 10,
    output_tokens: 10,
    billable_total_tokens: tokens,
    conversation_count: 1,
  };
}

test("dayKey 按时区归日，缺时区回退 UTC 日期", () => {
  const hour = "2026-12-10T02:00:00.000Z"; // HKT 12-10 10:00, UTC 12-10
  assert.equal(dayKey({ hour_start: hour }, { timeZone: "Asia/Hong_Kong" }), "2026-12-10");
  assert.equal(dayKey({ hour_start: "2026-12-09T20:00:00.000Z" }, { timeZone: "Asia/Hong_Kong" }), "2026-12-10");
  assert.equal(dayKey({ hour_start: hour }), "2026-12-10");
  assert.equal(dayKey({}), "");
});

test("影子小计按天/按模型/按会话三人都不丢行", () => {
  const rows = [
    row("2026-12-09T20:00:00.000Z", "A", 100, "s1"),
    row("2026-12-10T02:00:00.000Z", "A", 200, "s1"),
    row("2026-12-10T03:00:00.000Z", "B", 50, "s2"),
    row("", "B", 7, "s3"),
  ];
  const r = buildUsageShadowRollups(rows, { timeZone: "Asia/Hong_Kong" });
  assert.equal(totalOf(r.daily), 350); // 无 hour_start 的行不进按日小计，但仍进模型/会话
  assert.equal(totalOf(r.models), 350);
  assert.equal(totalOf(r.sessions), 350);
  assert.equal(r.counts.noHour, 1);
  assert.equal(r.sessions.find((s) => s.key === "session_id:s1").rows, 2);
  assert.equal(r.daily.find((d) => d.day === "2026-12-10").total_tokens, 350);
});

test("billable_total_tokens 缺失时回退 total_tokens，与线上口径一致", () => {
  const r = buildUsageShadowRollups([{ hour_start: "2026-12-10T01:00:00.000Z", model: "A", total_tokens: 33 }]);
  assert.equal(r.daily[0].billable_total_tokens, 33);
});
