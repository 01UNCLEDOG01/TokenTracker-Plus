"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { astudioSidecarUsageRows } = require("../src/lib/local-api");

function sidecarWith(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-astudio-usage-"));
  const file = path.join(dir, "session.queue.jsonl");
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  return { dir, file };
}

const session = (overrides) => ({
  source: "astudio",
  session_hash: "h1",
  started_at: "2026-12-01T09:00:00.000Z",
  ended_at: "2026-12-08T09:00:00.000Z",
  model: "spark-v4",
  total_tokens: 100,
  tokens: { input_tokens: 60, output_tokens: 40 },
  cost_usd: 0.01,
  usage_buckets: [{
    timestamp: "2026-12-01T09:00:00.000Z",
    model: "spark-v4",
    input_tokens: 60,
    cached_input_tokens: 0,
    output_tokens: 40,
    total_tokens: 100,
    request_count: 1,
    request_count_known: true,
    date_quality: "exact_event",
  }],
  ...overrides,
});

test("AStudio emits dated rows from call buckets, not session start/end metadata", async () => {
  const { dir, file } = sidecarWith([session({})]);
  try {
    const rows = await astudioSidecarUsageRows(file);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].hour_start, "2026-12-01T09:00:00.000Z");
    assert.equal(rows[0].total_tokens, 100);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy AStudio rows without usage_buckets are not falsely dated", async () => {
  const { dir, file } = sidecarWith([session({ usage_buckets: undefined, ended_at: null })]);
  try {
    const rows = await astudioSidecarUsageRows(file);
    assert.equal(rows.length, 0, "started_at/ended_at are not usage-date evidence");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("同一会话在侧车里重复出现时只算一次", async () => {
  const { dir, file } = sidecarWith([session({}), session({})]);
  try {
    const rows = await astudioSidecarUsageRows(file);
    assert.equal(rows.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("两个不同会话不会被按 token 数误合并", async () => {
  const { dir, file } = sidecarWith([
    session({ session_hash: "a" }),
    session({ session_hash: "b" }),
  ]);
  try {
    const rows = await astudioSidecarUsageRows(file);
    assert.equal(rows.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
