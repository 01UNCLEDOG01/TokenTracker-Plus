"use strict";

/**
 * TT-OAI-V5 P0 (2026-12-21): OpenAI double-count regression — local layer.
 *
 * Incident: on Windows, the 2026-12-18 account-summary heatmap showed 59.7亿
 * tokens with TWO identical OpenAI 26.8亿 entries. The official supplement is
 * uploaded as a queue row (`source='openai'`, model `OpenAI`, 00:00Z of the
 * UTC day) AND added to every local endpoint by the official-account overlay.
 * The queue row was read as local usage, so the same supplement was counted
 * twice: local total 3,287,529,960 + overlay 2,683,708,650 = 5,971,238,610,
 * with `OpenAI` (queue row) and `official_supplement` (overlay) both rendered
 * as "OpenAI" by the heatmap tooltip.
 *
 * The fix (src/lib/source-metadata.js + local-api.js + account-pending-overlay)
 * keeps the queue row for upload but never aggregates it locally: the ledger
 * overlay is the ONE local path. These tests pin:
 *   - heatmap / summary / daily / model-breakdown count the supplement once;
 *   - the heatmap has a single OpenAI entry (official_supplement), no `OpenAI`
 *     model key coming from the upload row;
 *   - without a ledger binding the orphan upload row is not shown as usage;
 *   - the cloud account-view pending overlay never folds an `openai` row in
 *     (the cloud owns account-level rows; adding a new revision on top of the
 *     uploaded old one would double it).
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { createLocalApiHandler } = require("../src/lib/local-api");
const { buildPendingDeltaRows } = require("../src/lib/account-pending-overlay");
const { isOfficialSupplementSource, isOfficialSupplementRow } = require("../src/lib/source-metadata");

const SUPP = 2_683_708_650;
const LOCAL_CODEX = 600;

function dayKey(offsetDays) {
  return new Date(Date.now() - offsetDays * 86_400_000).toISOString().slice(0, 10);
}

function codexRow(day) {
  return {
    source: "codex",
    model: "gpt-5-codex",
    hour_start: `${day}T03:00:00.000Z`,
    input_tokens: 400,
    cached_input_tokens: 100,
    cache_creation_input_tokens: 0,
    output_tokens: 100,
    reasoning_output_tokens: 0,
    total_tokens: LOCAL_CODEX,
    billable_total_tokens: LOCAL_CODEX,
    total_cost_usd: 0.012345,
    conversation_count: 1,
  };
}

function openAiUploadRow(day) {
  return {
    source: "openai",
    model: "OpenAI",
    hour_start: `${day}T00:00:00.000Z`,
    input_tokens: SUPP,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: SUPP,
    billable_total_tokens: SUPP,
    total_cost_usd: 1658.706195,
    conversation_count: 0,
  };
}

function supplementView(day) {
  return {
    status: "computed",
    workspace_scope_key: "ws-test",
    observed_scope_hash: "cfbe4dbca6a2e64c",
    official_total_tokens: String(SUPP),
    official_window: { from: day, to: day },
    local_overlap_tokens: "0",
    supplement_tokens: String(SUPP),
    days: [{ date: day, official_tokens: String(SUPP), local_overlap_tokens: "0", supplement_tokens: String(SUPP) }],
    days_with_official: 1,
    days_local_exceeds_official: 0,
    excluded_local: { other_account: "0", third_party: "0", other_tools: "0" },
    precision: { level: "verified", caveats: [] },
    dedupe_rule: "per_day_floor",
    formula: "sum(max(0, official_day - local_codex_overlap_day))",
    reasons: [],
  };
}

async function callEndpoint(handler, endpoint) {
  const url = new URL(`http://localhost${endpoint}`);
  const chunks = [];
  const req = { method: "GET", url: url.pathname + url.search, headers: { host: "localhost" } };
  const res = {
    statusCode: 200,
    setHeader() {},
    writeHead(statusCode) { this.statusCode = statusCode; },
    write(chunk) { chunks.push(chunk); },
    end(body) { if (body) chunks.push(body); },
  };
  assert.equal(await handler(req, res, url), true);
  assert.equal(res.statusCode, 200);
  return JSON.parse(chunks.join(""));
}

async function makeHandler({ withLedger = true, day } = {}) {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tt-p0-openai-"));
  const queuePath = path.join(tmp, "queue.jsonl");
  const rows = [codexRow(day), openAiUploadRow(day)];
  await fs.promises.writeFile(queuePath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
  const officialAccountService = withLedger
    ? { getSupplementView: () => supplementView(day) }
    : null;
  const handler = createLocalApiHandler({ queuePath, trackerDataDir: tmp, officialAccountService });
  return { handler, tmp, queuePath };
}

test("heatmap: official supplement counted once, single OpenAI entry, no duplicate model key", async () => {
  const day = dayKey(2);
  const { handler, tmp } = await makeHandler({ day });
  try {
    const hm = await callEndpoint(handler, "/functions/tokentracker-usage-heatmap?weeks=2&tz=Asia%2FShanghai");
    const cells = (hm.weeks || []).flat().filter(Boolean);
    const cell = cells.find((c) => c.day === day);
    assert.ok(cell, `heatmap must contain ${day}`);
    assert.equal(cell.total_tokens, LOCAL_CODEX + SUPP, "supplement counted exactly once");
    assert.equal(cell.official_supplement_tokens, SUPP);
    assert.equal(cell.models.official_supplement, SUPP, "the single OpenAI entry comes from the ledger overlay");
    assert.equal(cell.models.OpenAI, undefined, "the queue upload row must not add a second OpenAI entry");
    assert.equal(cell.models.openai, undefined);
    assert.equal(cell.models["gpt-5-codex"], LOCAL_CODEX, "device-local usage stays attributed to its own model");
    // Before the fix this cell showed 2 × 2,683,708,650 OpenAI entries and 5,971,238,610 tokens.
    assert.notEqual(cell.total_tokens, LOCAL_CODEX + 2 * SUPP);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("summary / daily / model-breakdown agree with the heatmap (one supplement, one source shape)", async () => {
  const day = dayKey(2);
  const { handler, tmp } = await makeHandler({ day });
  try {
    const sum = await callEndpoint(handler, `/functions/tokentracker-usage-summary?from=${day}&to=${day}&tz=Asia%2FShanghai`);
    assert.equal(sum.totals.total_tokens, LOCAL_CODEX + SUPP);
    assert.equal(sum.totals.local_total_tokens, LOCAL_CODEX);
    assert.equal(sum.totals.official_supplement_tokens, SUPP);

    const daily = await callEndpoint(handler, `/functions/tokentracker-usage-daily?from=${day}&to=${day}&tz=Asia%2FShanghai`);
    const row = (daily.data || []).find((d) => d.day === day);
    assert.ok(row, "daily row present");
    assert.equal(row.total_tokens, LOCAL_CODEX + SUPP);
    assert.equal(row.official_supplement_tokens, SUPP);
    assert.equal(row.models.OpenAI, undefined, "daily model list must not carry the queue upload row");

    const mb = await callEndpoint(handler, `/functions/tokentracker-usage-model-breakdown?from=${day}&to=${day}&tz=Asia%2FShanghai`);
    const sources = Array.isArray(mb.sources) ? mb.sources : Object.values(mb.sources || {});
    assert.equal(sources.some((s) => String(s.source || "").toLowerCase() === "openai"), false,
      "no synthetic openai source may be counted as local usage");
    const codex = sources.find((s) => s.source === "codex");
    assert.ok(codex, "codex source present");
    assert.equal(Number(codex.totals.total_tokens), LOCAL_CODEX + SUPP, "supplement joins the CODEX bucket once");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("without a ledger binding the upload projection is never shown as local usage", async () => {
  const day = dayKey(2);
  const { handler, tmp } = await makeHandler({ day, withLedger: false });
  try {
    const sum = await callEndpoint(handler, `/functions/tokentracker-usage-summary?from=${day}&to=${day}&tz=Asia%2FShanghai`);
    assert.equal(sum.totals.total_tokens, LOCAL_CODEX, "orphan openai upload row must not inflate the local total");
    const hm = await callEndpoint(handler, "/functions/tokentracker-usage-heatmap?weeks=2&tz=Asia%2FShanghai");
    const cell = (hm.weeks || []).flat().filter(Boolean).find((c) => c.day === day);
    assert.equal(cell.total_tokens, LOCAL_CODEX);
    assert.equal(cell.models.OpenAI, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("account-view pending overlay never folds an openai row into the cloud payload", () => {
  const day = dayKey(2);
  const now = new Map();
  const uploaded = new Map();
  const codex = codexRow(day);
  const openai = openAiUploadRow(day);
  now.set(`codex|gpt-5-codex|${codex.hour_start}`, codex);
  now.set(`openai|OpenAI|${openai.hour_start}`, openai);
  // A revised supplement revision would otherwise be ADDED to the cloud's old copy.
  uploaded.set(`openai|OpenAI|${openai.hour_start}`, { ...openai, total_tokens: SUPP - 1000 });
  uploaded.set(`codex|gpt-5-codex|${codex.hour_start}`, codex);
  const delta = buildPendingDeltaRows(now, uploaded);
  assert.equal(delta.length, 0, "nothing changed (codex identical, openai excluded) → empty delta");
  now.set(`codex|gpt-5-codex|${codex.hour_start}`, { ...codex, total_tokens: LOCAL_CODEX + 100 });
  const delta2 = buildPendingDeltaRows(now, uploaded);
  assert.deepEqual(delta2.map((r) => r.source), ["codex"], "only the local codex delta is folded");
});

test("the official-supplement predicate is narrow: only source=openai", () => {
  assert.equal(isOfficialSupplementSource("openai"), true);
  assert.equal(isOfficialSupplementSource(" OpenAI "), true);
  assert.equal(isOfficialSupplementSource("codex"), false);
  assert.equal(isOfficialSupplementSource("cursor"), false);
  assert.equal(isOfficialSupplementRow({ source: "openai" }), true);
  assert.equal(isOfficialSupplementRow({ source: "codex" }), false);
  assert.equal(isOfficialSupplementRow(null), false);
});
test("W03-D: wrapped endpoint includes the official supplement once under codex, never as a separate openai source", async () => {
  const day = dayKey(2);
  const { handler, tmp } = await makeHandler({ day });
  try {
    const wrapped = await callEndpoint(handler, `/functions/tokentracker-wrapped?year=${day.slice(0, 4)}`);
    // (ambient sources may exist in the shared queue; the codex bucket is the contract)
    const codex = (wrapped.top.sources || []).find((s) => s.source === "codex");
    assert.ok(codex, "codex source present in wrapped");
    assert.equal(codex.tokens, LOCAL_CODEX + SUPP);
    assert.equal((wrapped.top.sources || []).some((s) => String(s.source).toLowerCase() === "openai"), false,
      "upload projection must not surface as a separate source");
    assert.equal(wrapped.official_supplement.tokens, SUPP);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
