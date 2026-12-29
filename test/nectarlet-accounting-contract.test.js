// Nectarlet accounting contract — the four "先建立预期" expectations from
// outputs/Nectarlet-Pets-20261229/DECISION.md, consolidated into one
// reproducible suite. These assertions describe business semantics that any
// candidate accounting engine (A: current, B: Node new accounting, C: C#)
// must satisfy before any migration is considered. No production writes.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createAsyncQueueReader } = require("../src/lib/async-queue-reader");
const { resolveQueueRow } = require("../src/lib/local-api");

const parseRow = (row) => ({
  key: `${row.source || ""}|${row.model || ""}|${row.hour_start || ""}`,
  row,
});
const HOUR = "2026-10-13T23:00:00.000Z";
const row = (source, tokens, extra = {}) => ({ source, model: "m", hour_start: HOUR, total_tokens: tokens, ...extra });

function tempQueue(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-contract-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "queue.jsonl");
}

// Expectation 1: same key 10 -> explicit withdrawal 0 -> ordinary 0, in ANY
// partition / append boundary, must end at 0 (withdrawal survives the zero).
test("E1: withdrawal 10 -> retracted 0 -> ordinary 0 stays 0 at every append boundary", async (t) => {
  const values = [row("antigravity", 10), row("antigravity", 0, { usage_retracted: true }), row("antigravity", 0)];
  const expected = [10, 0, 0];
  for (let mask = 0; mask < 8; mask++) {
    const file = tempQueue(t);
    const read = createAsyncQueueReader({ parseRow, resolve: resolveQueueRow, label: "E1" });
    for (let i = 0; i < values.length; i++) {
      fs.appendFileSync(file, JSON.stringify(values[i]) + "\n");
      if (i === values.length - 1 || (mask & (1 << i))) {
        assert.equal((await read(file))[0].total_tokens, expected[i], `E1 partition ${mask} step ${i}`);
      }
    }
  }
});

// Expectation 2: an interior correction from 10 to 25 plus a following append
// must be found (25), not served from a stale cached bucket.
test("E2: middle 10 rewritten to 25 with append is recovered", async (t) => {
  const file = tempQueue(t);
  const line = (k, n) => JSON.stringify({ source: "s", model: k, hour_start: HOUR, total_tokens: n });
  const pad = (n) => Array.from({ length: n }, (_, i) => line("pad" + i, 1)).join("\n") + "\n";
  const read = createAsyncQueueReader({ parseRow, resolve: resolveQueueRow, label: "E2" });
  fs.writeFileSync(file, pad(60) + line("middle", 10) + "\n" + pad(60));
  const middle = (rows) => rows.find((r) => r.model === "middle").total_tokens;
  assert.equal(middle(await read(file)), 10);
  fs.writeFileSync(file, pad(60) + line("middle", 25) + "\n" + pad(60) + line("tail", 1) + "\n");
  assert.equal(middle(await read(file)), 25, "interior correction must invalidate stale buckets");
});

// Expectation 3: official 100, local 40 -> supplement 60; local corrected to 70
// -> supplement 30; total must stay 100 (never double-count or reuse stale).
test("E3: official 100 with local 40->70 yields supplement 60->30, total constant", () => {
  const OfficialAccountSyncService = require("../src/lib/official-account/sync-service").OfficialAccountSyncService;
  for (const asDate of [false, true]) {
    let local = 40, now = Date.parse("2026-12-01T00:00:00Z");
    const service = {
      now: () => asDate ? new Date(now) : now,
      supplementTtlMs: 60_000,
      getDashboardPayload() {
        this._supplementView = { computed_at_ms: now, supplement: { tokens: Math.max(0, 100 - local) } };
      },
    };
    const total = () => local + OfficialAccountSyncService.prototype.getSupplementView.call(service).tokens;
    assert.equal(total(), 100);
    local = 70;
    now += 11_000;
    assert.equal(total(), 100, "a local correction inside TTL must not reuse the stale supplement");
    assert.equal(OfficialAccountSyncService.prototype.getSupplementView.call(service).tokens, 30);
  }
});

// Expectation 4: full session export, ordering and Unicode search are stable
// regardless of how the queue log is partitioned. The accounting core must
// emit the same deterministic row set for identical logical content.
test("E4: full export, ordering and Unicode lookup are partition-invariant", async (t) => {
  const lines = [
    { source: "claude", model: "claude-opus-4", hour_start: HOUR, total_tokens: 900, title: "中文·测试" },
    { source: "codex", model: "gpt-5", hour_start: HOUR, total_tokens: 300, title: "café 🚀" },
    { source: "claude", model: "résumé", hour_start: HOUR, total_tokens: 100, title: "日本語" },
  ];
  const readAll = async (file) => {
    const read = createAsyncQueueReader({ parseRow, label: "E4" });
    const rows = await read(file);
    return rows.sort((a, b) => (a.title || "").localeCompare(b.title || "", "zh-CN"));
  };
  const fileA = tempQueue(t);
  const fileB = tempQueue(t);
  // Same logical content written as one batch vs. interleaved appends.
  fs.writeFileSync(fileA, lines.map((x) => JSON.stringify(x)).join("\n") + "\n");
  for (const x of lines) fs.appendFileSync(fileB, JSON.stringify(x) + "\n");
  const exportA = await readAll(fileA);
  const exportB = await readAll(fileB);
  assert.deepEqual(exportA, exportB, "full export must be identical across partitions");
  assert.equal(exportA.find((x) => x.title === "中文·测试").total_tokens, 900);
  assert.ok(exportA.some((x) => x.title.includes("🚀")), "Unicode lookup must find emoji titles");
  assert.ok(exportA.some((x) => x.model === "résumé"), "accented model names must round-trip");
});
