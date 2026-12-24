"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createLocalApiHandler } = require("../src/lib/local-api");

function makeSupplement({ tokens, workspace = "ws-rev-a", day = "2026-12-24" }) {
  return {
    status: "computed",
    supplement_tokens: String(tokens),
    official_total_tokens: String(tokens),
    local_overlap_tokens: "0",
    workspace_scope_key: workspace,
    official_window: { from: day, to: day },
    precision: { level: "conservative", caveats: [] },
    dedupe_rule: "per_day_floor",
    formula: "sum(max(0, official_day - local_codex_overlap_day))",
    days_with_official: 1,
    days_local_exceeds_official: 0,
    days: [{ date: day, supplement_tokens: String(tokens) }],
    other_workspaces: [],
    reasons: [],
  };
}

function makeHarness(t, officialAccountService, queueRows = []) {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tt-supp-snap-"));
  t.after(() => {
    fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const queuePath = path.join(dataRoot, "queue.jsonl");
  const content = queueRows.map((row) => JSON.stringify(row)).join("\n");
  fs.writeFileSync(queuePath, content ? `${content}\n` : "", "utf8");

  const handler = createLocalApiHandler({
    queuePath,
    trackerDataDir: dataRoot,
    officialAccountService,
  });

  async function get(urlPath) {
    let body = "";
    let statusCode = 200;
    const req = { method: "GET", url: urlPath, headers: { host: "127.0.0.1" } };
    const res = {
      statusCode: 200,
      setHeader() {},
      writeHead(code) {
        this.statusCode = code;
      },
      end(value) {
        statusCode = this.statusCode;
        body = value;
      },
    };
    await handler(req, res, new URL(`http://127.0.0.1${urlPath}`));
    return { statusCode, payload: JSON.parse(body) };
  }

  return { get };
}

test("usage-summary reads getSupplementView once per request to avoid torn tokens/cost/rolling", async (t) => {
  const day = new Date().toISOString().slice(0, 10);
  let calls = 0;
  const views = [
    makeSupplement({ tokens: 1_000_000, workspace: "ws-rev-1", day }),
    // If the handler re-reads getSupplementView(), this second revision would
    // tear cost and rolling windows away from totals.official_supplement_tokens.
    makeSupplement({ tokens: 9_000_000, workspace: "ws-rev-2", day }),
  ];
  const service = {
    getSupplementView() {
      const idx = Math.min(calls, views.length - 1);
      calls += 1;
      return views[idx];
    },
  };
  const { get } = makeHarness(t, service, [
    {
      source: "codex",
      model: "gpt-5.2-codex",
      hour_start: `${day}T02:00:00.000Z`,
      input_tokens: 1_000_000,
      output_tokens: 100_000,
      cached_input_tokens: 0,
      total_tokens: 1_100_000,
    },
  ]);

  const { statusCode, payload } = await get(`/functions/tokentracker-usage-summary?from=${day}&to=${day}`);
  assert.equal(statusCode, 200);
  assert.equal(calls, 1, "usage-summary must call getSupplementView() exactly once");
  assert.equal(payload.totals.official_supplement_tokens, 1_000_000);
  assert.equal(payload.official_supplement.tokens, "1000000");
  assert.equal(payload.official_supplement.workspace_scope_key, "ws-rev-1");
  assert.equal(payload.rolling.last_7d.totals.official_supplement_tokens, 1_000_000);
  assert.equal(payload.rolling.last_30d.totals.official_supplement_tokens, 1_000_000);
});

test("official-account GET reads getSupplementView at most once across supplement_range and settlement", async (t) => {
  let calls = 0;
  const views = [
    makeSupplement({ tokens: 2_000_000, workspace: "ws-first", day: "2026-12-24" }),
    makeSupplement({ tokens: 8_000_000, workspace: "ws-torn", day: "2026-12-24" }),
  ];
  const service = {
    getDashboardPayload() {
      return { ok: true };
    },
    getSupplementView() {
      const idx = Math.min(calls, views.length - 1);
      calls += 1;
      return views[idx];
    },
  };
  const { get } = makeHarness(t, service);

  const { statusCode, payload } = await get(
    "/functions/tokentracker-official-account?from=2026-12-24&to=2026-12-24",
  );
  assert.equal(statusCode, 200);
  assert.equal(calls, 1, "official-account GET must call getSupplementView() once");
  assert.equal(payload.supplement_range.tokens, "2000000");
  assert.equal(payload.settlement.workspace_scope_key, "ws-first");
});
