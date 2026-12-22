"use strict";

/**
 * TT-QUWORK-V1 W05 / post-merge historical compatibility acceptance (isolated):
 * - local queue upload preserves `source=quwork` rows and replay is idempotent;
 * - cloud/account contract classifies QuWork as a machine-local source (not an
 *   account-level snapshot), so cross-device aggregation uses the existing
 *   machine-cluster dedup + cross-cluster sum contract without changing it;
 * - pre-existing legacy queue/project rows and cursors survive a QuWork sync
 *   byte-for-byte, and a repeated scan does not duplicate QuWork rows.
 */

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const { drainQueueToCloud } = require("../src/lib/sync/queue-upload");
const {
  getSourceScope,
  isAccountLevelSource,
  filterRowsByUsageScope,
} = require("../src/lib/source-metadata");
const { cmdSync } = require("../src/commands/sync");
const { withHome } = require("./helpers/with-home");

const ROOT = path.resolve(__dirname, "..");
const T0 = new Date("2026-12-16T16:46:24.333Z").getTime();
const ENV_KEYS = [
  "QUWORK_DSH_HOME",
  "TOKENTRACKER_QUWORK_HOME",
  "DSH_HOME",
  "TOKENTRACKER_DSH_HOME",
  "CODEX_HOME",
  "CODE_HOME",
  "GEMINI_HOME",
  "OPENCODE_HOME",
  "XDG_DATA_HOME",
  "WORKBUDDY_HOME",
];

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        let body = null;
        try { body = JSON.parse(raw || "{}"); } catch { body = null; }
        Promise.resolve(handler({ req, body })).then((payload) => {
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify(payload));
        }).catch((err) => {
          res.statusCode = 500;
          res.end(String(err));
        });
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

test("W05 cloud upload preserves source=quwork rows and replay is idempotent", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-qw-w05-upload-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const restoreHome = withHome(tmp);
  const trackerDir = path.join(tmp, ".tokentracker", "tracker");
  fs.mkdirSync(trackerDir, { recursive: true });
  const queuePath = path.join(trackerDir, "queue.jsonl");
  const queueStatePath = path.join(trackerDir, "queue.state.json");

  const rows = [
    {
      source: "dsh", model: "deepseek-v4-pro", hour_start: "2026-12-16T16:00:00.000Z",
      input_tokens: 11, output_tokens: 5, cached_input_tokens: 2,
      cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
      total_tokens: 18, billable_total_tokens: 18, conversation_count: 1,
    },
    {
      source: "quwork", model: "deepseek-flash", hour_start: "2026-12-16T16:30:00.000Z",
      input_tokens: 100, output_tokens: 20, cached_input_tokens: 50,
      cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
      total_tokens: 170, billable_total_tokens: 170, conversation_count: 2,
    },
  ];
  const queueBytes = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
  fs.writeFileSync(queuePath, queueBytes);

  const requests = [];
  const seen = new Set();
  const server = await startServer(({ req, body }) => {
    requests.push({ url: req.url, auth: req.headers.authorization, body });
    let inserted = 0;
    let skipped = 0;
    for (const row of body.hourly || []) {
      const key = `${row.source}|${row.model}|${row.hour_start}`;
      if (seen.has(key)) skipped += 1;
      else { seen.add(key); inserted += 1; }
    }
    return { inserted, skipped, upload_scope: "owner" };
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const first = await drainQueueToCloud({
      baseUrl, anonKey: "", deviceToken: "device-test-token",
      queuePath, queueStatePath, maxBatches: 5, batchSize: 200,
    });
    assert.equal(first.inserted, 2);
    assert.equal(first.skipped, 0);
    assert.equal(requests.length, 1);
    assert.match(requests[0].url, /tokentracker-ingest$/);
    assert.equal(requests[0].auth, "Bearer device-test-token");
    const uploadedQuWork = requests[0].body.hourly.find((row) => row.source === "quwork");
    assert.ok(uploadedQuWork, "QuWork row reaches cloud ingest payload");
    assert.equal(uploadedQuWork.model, "deepseek-flash");
    assert.equal(uploadedQuWork.hour_start, "2026-12-16T16:30:00.000Z");
    assert.equal(uploadedQuWork.input_tokens, 100);
    assert.equal(uploadedQuWork.output_tokens, 20);
    assert.equal(uploadedQuWork.cached_input_tokens, 50);
    assert.equal(uploadedQuWork.total_tokens, 170);
    assert.equal(uploadedQuWork.conversation_count, 2);
    assert.ok(requests[0].body.hourly.some((row) => row.source === "dsh"), "legacy DSH row stays in same batch");

    const state = JSON.parse(fs.readFileSync(queueStatePath, "utf8"));
    assert.equal(state.offset, Buffer.byteLength(queueBytes));
    assert.equal(state.cloudBaselineOffset, state.offset);
    assert.equal(fs.existsSync(path.join(trackerDir, "upload.inflight.json")), false);

    // A normal repeated drain sees no new bytes and cannot send a second request.
    const second = await drainQueueToCloud({
      baseUrl, anonKey: "", deviceToken: "device-test-token",
      queuePath, queueStatePath, maxBatches: 5, batchSize: 200,
    });
    assert.equal(second.inserted, 0);
    assert.equal(second.skipped, 0);
    assert.equal(requests.length, 1);

    // Simulated retry after an unacknowledged response: replay identical bytes.
    fs.writeFileSync(queueStatePath, JSON.stringify({ offset: 0 }));
    const replay = await drainQueueToCloud({
      baseUrl, anonKey: "", deviceToken: "device-test-token",
      queuePath, queueStatePath, maxBatches: 5, batchSize: 200,
    });
    assert.equal(replay.inserted, 0);
    assert.equal(replay.skipped, 2);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].body.hourly.length, requests[0].body.hourly.length);
    assert.deepEqual(
      requests[1].body.hourly.map((r) => [r.source, r.model, r.hour_start, r.total_tokens]).sort(),
      requests[0].body.hourly.map((r) => [r.source, r.model, r.hour_start, r.total_tokens]).sort(),
    );
    assert.equal(fs.readFileSync(queuePath, "utf8"), queueBytes, "cloud replay never mutates local queue");
  } finally {
    restoreHome();
  }
});

test("W05 cloud/account contract classifies QuWork as machine-local, not account-level dedup", () => {
  assert.equal(getSourceScope("quwork"), "local");
  assert.equal(isAccountLevelSource("quwork"), false);
  const rows = [
    { source: "quwork", total_tokens: 170 },
    { source: "cursor", total_tokens: 999 },
  ];
  assert.deepEqual(
    filterRowsByUsageScope(rows, "personal").map((r) => r.source),
    ["quwork"],
    "QuWork remains visible in personal/local scope",
  );

  const ingest = fs.readFileSync(path.join(ROOT, "supabase/functions/tokentracker-ingest/index.ts"), "utf8");
  assert.match(ingest, /r\.source\.trim\(\)\.toLowerCase\(\)/, "ingest normalizes any source string generically");
  assert.doesNotMatch(
    ingest,
    /allowedSources|sourceWhitelist|SUPPORTED_SOURCES|Invalid source/,
    "ingest does not reject quwork through a source allowlist",
  );
  assert.match(ingest, /isOpenAi[\s\S]*?\$\{r\.hour_start\}\|openai\|\$\{r\.model\}\|\$\{r\.official_space_hash \?\? ""\}[\s\S]*?:\s*`\$\{r\.hour_start\}\|\$\{r\.source\}\|\$\{r\.model\}`;/, "ingest dedups non-openai rows (incl. quwork) by hour|source|model and openai by space hash");

  const rpc = fs.readFileSync(path.join(ROOT, "scripts/ops/account-usage-grouped-rpc.sql"), "utf8");
  assert.match(rpc, /ARRAY\['cursor', 'trae-cn'\]::text\[\] AS account_sources/);
  assert.match(rpc, /WHERE h\.source NOT IN \('cursor', 'trae-cn'\)/, "QuWork flows through machine-cluster branch");
  assert.match(rpc, /SELECT DISTINCT ON \(COALESCE\(dm\.machine_cluster_id, h\.device_id::text\), h\.hour_start, h\.source, h\.model\)/,
    "machine-cluster branch keeps one canonical row per cluster/hour/source/model");
  assert.match(rpc, /WHERE h\.source NOT IN \('cursor', 'trae-cn'\)[\s\S]*?AND h\.device_id = ANY\(p_device_ids\)/,
    "machine-cluster branch stays active-device filtered");
  assert.match(rpc, /SUM\(total_tokens\)::bigint\s+AS total_tokens/, "stage 2 sums canonical machine-cluster rows");

  const schema = fs.readFileSync(path.join(ROOT, "supabase/migrations/20261209000000_tokentracker_init.sql"), "utf8");
  assert.match(schema, /PRIMARY KEY\s*\(\s*user_id,\s*device_id,\s*hour_start,\s*source,\s*model(?:,\s*official_space_hash)?\s*\)/, "cloud rows keep per-device identity");
  const uploader = fs.readFileSync(path.join(ROOT, "src/lib/sync/queue-upload.js"), "utf8");
  assert.match(uploader, /bucket\.source = source;/, "uploader lowercases/preserves source verbatim");
});

function qwHeader(id, cwd) {
  return JSON.stringify({
    type: "session", version: 4, id, createdAt: T0, cwd,
    isSeeded: false, delegationDepth: 0, agentPreset: "standard",
  });
}
function qwContext(seq) {
  return JSON.stringify({ type: "request/context", seq, time: T0, data: { provider: "qurwork", model: "deepseek-flash" } });
}
function qwUsageMessage(seq, time, input, output, cacheRead = 0) {
  return JSON.stringify({
    type: "assistant/message", seq, time,
    data: {
      turn: 1, step: seq,
      message: {
        role: "assistant", content: [], id: `msg-${seq}`,
        source: { kind: "model", provider: "qurwork", model: "deepseek-flash", replayState: { response: { responseModel: "deepseek-v4-1-flash-261214" } } },
      },
      usage: { inputTokens: input, outputTokens: output, totalTokens: input + output + cacheRead, cacheReadTokens: cacheRead },
    },
  });
}

test("post-merge history compatibility: legacy queue/project rows and cursors survive QuWork sync and repeated scan", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-qw-history-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const prev = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  const restoreHome = withHome(tmp);
  const projectDir = path.join(tmp, "project");
  fs.mkdirSync(path.join(projectDir, ".git"), { recursive: true });
  fs.writeFileSync(path.join(projectDir, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/example/history-project.git\n');
  const quworkRoot = path.join(tmp, "quwork-root");
  const sessionDir = path.join(quworkRoot, "sessions", "proj", "sess-history");
  fs.mkdirSync(sessionDir, { recursive: true });
  const quworkFile = path.join(sessionDir, "session.v4.jsonl");
  fs.writeFileSync(quworkFile, [
    qwHeader("sess-history", projectDir),
    qwContext(1),
    qwUsageMessage(2, T0 + 1000, 123, 45, 67),
  ].join("\n") + "\n");

  const trackerDir = path.join(tmp, ".tokentracker", "tracker");
  fs.mkdirSync(trackerDir, { recursive: true });
  const legacyQueueRows = [
    {
      source: "dsh", model: "deepseek-v4-pro", hour_start: "2026-12-15T10:00:00.000Z",
      input_tokens: 200, output_tokens: 50, cached_input_tokens: 10,
      cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
      total_tokens: 260, billable_total_tokens: 260, total_cost_usd: 0.01,
      conversation_count: 1, updated_at: "2026-12-15T10:05:00.000Z",
    },
    {
      source: "workbuddy", model: "auto", hour_start: "2026-12-15T11:00:00.000Z",
      input_tokens: 300, output_tokens: 60, cached_input_tokens: 0,
      cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
      total_tokens: 360, billable_total_tokens: 360, total_cost_usd: 0,
      conversation_count: 1, updated_at: "2026-12-15T11:05:00.000Z",
    },
  ];
  const legacyQueuePrefix = legacyQueueRows.map((row) => JSON.stringify(row)).join("\n") + "\n";
  fs.writeFileSync(path.join(trackerDir, "queue.jsonl"), legacyQueuePrefix);
  const legacyProjectRows = [
    {
      source: "workbuddy", model: "auto", project_key: "legacy/project", hour_start: "2026-12-15T11:00:00.000Z",
      input_tokens: 300, output_tokens: 60, total_tokens: 360, conversation_count: 1,
      updated_at: "2026-12-15T11:05:00.000Z",
    },
  ];
  const legacyProjectPrefix = legacyProjectRows.map((row) => JSON.stringify(row)).join("\n") + "\n";
  fs.writeFileSync(path.join(trackerDir, "project.queue.jsonl"), legacyProjectPrefix);
  const legacyCursors = {
    version: 2,
    dsh: { files: { "/legacy/dsh/session.jsonl": { offset: 900, lastSeq: 42, sessionId: "legacy-dsh" } } },
    workbuddy: { files: { "/legacy/workbuddy/session.jsonl": { offset: 700, lastSeq: 17, sessionId: "legacy-wb" } } },
    hourly: {
      buckets: {
        "dsh|deepseek-v4-pro|2026-12-15T10:00:00.000Z": { queuedKey: "legacy-dsh-key", totalTokens: 260 },
        "workbuddy|auto|2026-12-15T11:00:00.000Z": { queuedKey: "legacy-wb-key", totalTokens: 360 },
      },
    },
    updatedAt: "2026-12-15T12:00:00.000Z",
  };
  fs.writeFileSync(path.join(trackerDir, "cursors.json"), JSON.stringify(legacyCursors, null, 2));

  try {
    process.env.QUWORK_DSH_HOME = quworkRoot;
    process.env.DSH_HOME = path.join(tmp, ".dsh");
    process.env.CODEX_HOME = path.join(tmp, ".codex");
    process.env.CODE_HOME = path.join(tmp, ".code");
    process.env.GEMINI_HOME = path.join(tmp, ".gemini");
    process.env.OPENCODE_HOME = path.join(tmp, ".opencode");
    process.env.XDG_DATA_HOME = path.join(tmp, ".local", "share");
    process.env.WORKBUDDY_HOME = path.join(tmp, ".workbuddy");

    await cmdSync(["--auto", "--from-notify", "--source=quwork"]);

    const queueAfterFirst = fs.readFileSync(path.join(trackerDir, "queue.jsonl"));
    assert.equal(queueAfterFirst.subarray(0, Buffer.byteLength(legacyQueuePrefix)).toString("utf8"), legacyQueuePrefix,
      "existing DSH/WorkBuddy queue bytes are preserved verbatim");
    const projectAfterFirst = fs.readFileSync(path.join(trackerDir, "project.queue.jsonl"));
    assert.equal(projectAfterFirst.subarray(0, Buffer.byteLength(legacyProjectPrefix)).toString("utf8"), legacyProjectPrefix,
      "existing project queue bytes are preserved verbatim");

    const cursors = JSON.parse(fs.readFileSync(path.join(trackerDir, "cursors.json"), "utf8"));
    assert.deepEqual(cursors.dsh, legacyCursors.dsh, "legacy DSH cursor untouched");
    assert.deepEqual(cursors.workbuddy, legacyCursors.workbuddy, "legacy WorkBuddy cursor untouched");
    for (const [key, value] of Object.entries(legacyCursors.hourly.buckets)) {
      const after = cursors.hourly.buckets[key];
      assert.ok(after, `legacy hourly bucket ${key} retained`);
      assert.equal(after.queuedKey, value.queuedKey, `legacy hourly bucket ${key} queuedKey preserved`);
      assert.equal(after.totalTokens, value.totalTokens, `legacy hourly bucket ${key} totalTokens preserved`);
      // Cursor store schema normalization may add a default all-zero totals map;
      // legacy usage must remain zero/non-inflating.
      for (const [field, amount] of Object.entries(after.totals || {})) {
        assert.equal(amount, 0, `legacy bucket normalization must not synthesize ${field}`);
      }
    }
    assert.ok(cursors.quwork, "QuWork gets its own cursor namespace");
    const appended = queueAfterFirst.toString("utf8").slice(legacyQueuePrefix.length).split(/\r?\n/).filter(Boolean).map(JSON.parse);
    assert.equal(appended.filter((r) => r.source === "quwork").length, 1);
    assert.equal(appended.find((r) => r.source === "quwork").total_tokens, 123 + 45 + 67);

    // Repeat scan: absolutely no new bytes in either queue and no duplicate QuWork rows.
    await cmdSync(["--auto", "--from-notify", "--source=quwork"]);
    assert.deepEqual(fs.readFileSync(path.join(trackerDir, "queue.jsonl")), queueAfterFirst);
    assert.deepEqual(fs.readFileSync(path.join(trackerDir, "project.queue.jsonl")), projectAfterFirst);

    // Legacy rows remain readable and uncorrupted.
    const allRows = fs.readFileSync(path.join(trackerDir, "queue.jsonl"), "utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse);
    assert.deepEqual(allRows.slice(0, 2), legacyQueueRows);
    assert.equal(allRows.filter((r) => r.source === "dsh").length, 1);
    assert.equal(allRows.filter((r) => r.source === "workbuddy").length, 1);
  } finally {
    restoreHome();
    for (const key of ENV_KEYS) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  }
});