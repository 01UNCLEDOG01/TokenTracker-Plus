"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const sessionAnalytics = require("../src/lib/session-analytics");
const { buildReadModel } = require("../src/lib/usage-read-model");
const {
  buildSessionIndexShadow,
  loadSessionIndex,
  compareSessionProjections,
} = require("../src/lib/session-index-shadow");

function tokens(input = 0, output = 0, cached = 0) {
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    cache_creation_input_tokens: 0,
    output_tokens: output,
    reasoning_output_tokens: 0,
    total_tokens: input + output + cached,
  };
}

function fragment(overrides = {}) {
  const totals = overrides.tokens || tokens(10, 5);
  return {
    source: "codex",
    session_hash: "hash-1",
    session_id: "session-1",
    model: "gpt-5.4",
    started_at: "2026-12-01T01:00:00.000Z",
    ended_at: "2026-12-01T02:00:00.000Z",
    turns: 1,
    edit_turns: 1,
    total_tokens: totals.total_tokens,
    cost_usd: 0.01,
    tokens: totals,
    model_usage: [],
    performance: {},
    ...overrides,
  };
}

test("merged session index projection is identical to the browser projection", () => {
  const { buildMergedSessionIndex, projectMergedSessionIndex, listSessionsForBrowser } = sessionAnalytics;
  assert.equal(typeof buildMergedSessionIndex, "function");
  assert.equal(typeof projectMergedSessionIndex, "function");

  const first = fragment();
  const second = fragment({
    started_at: "2026-12-01T03:00:00.000Z",
    ended_at: "2026-12-01T04:00:00.000Z",
    turns: 2,
    edit_turns: 0,
    total_tokens: 27,
    cost_usd: 0.02,
    tokens: tokens(20, 7),
  });
  const rows = [first, second];
  const merged = buildMergedSessionIndex(rows);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].total_tokens, 42);
  assert.equal(merged[0].turns, 3);

  const projected = projectMergedSessionIndex(merged, {});
  const direct = listSessionsForBrowser(rows, {});
  assert.deepEqual(projected.sessions, direct.sessions);
  assert.equal(projected.session_count, direct.session_count);
  assert.equal(projected.returned_count, direct.returned_count);
  assert.equal(direct.skipped_files, 0);
  assert.equal(direct.provenance.scope, "local-only");
  assert.equal(projected.session_count, 1);
  assert.equal(projected.sessions[0].total_tokens, 42);
});

test("date-scoped replay from a merged index preserves usage buckets and lifetime totals", () => {
  const { buildMergedSessionIndex, projectMergedSessionIndex, listSessionsForBrowser } = sessionAnalytics;
  assert.equal(typeof buildMergedSessionIndex, "function");

  const day1 = { timestamp: "2026-12-01T23:30:00.000Z", model: "gpt-5.4", ...tokens(100, 20), cost_usd: 0.01 };
  const day2 = { timestamp: "2026-12-02T00:30:00.000Z", model: "gpt-5.4", ...tokens(50, 10), cost_usd: 0.02 };
  const totals = tokens(150, 30);
  const row = fragment({
    started_at: "2026-12-01T23:00:00.000Z",
    ended_at: "2026-12-02T01:00:00.000Z",
    total_tokens: 180,
    tokens: totals,
    usage_buckets: [day1, day2],
  });
  const options = { from: "2026-12-02", to: "2026-12-02", timeZone: "UTC" };
  const merged = buildMergedSessionIndex([row]);
  const projected = projectMergedSessionIndex(merged, options);
  const direct = listSessionsForBrowser([row], options);
  assert.deepEqual(projected.sessions, direct.sessions);
  assert.equal(projected.session_count, direct.session_count);
  assert.equal(projected.sessions.length, 1);
  assert.equal(projected.sessions[0].total_tokens, 60);
  assert.equal(projected.sessions[0].usage_buckets.length, 1);
  assert.equal(projected.sessions[0].usage_buckets[0].timestamp, day2.timestamp);
});

async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-session-index-shadow-"));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function buildForDir(dir, options = {}) {
  return buildSessionIndexShadow({
    home: dir,
    env: { ...process.env, QODER_PROJECTS_DIR: path.join(dir, "absent-qoder-projects") },
    ...options,
  });
}

function writeSidecar(file, rows) {
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
}

function queueModel(rows = []) {
  return {
    payload: { generatedAt: "2026-12-10T00:00:00.000Z", checksum: "queue-checksum" },
    rows: new Map(rows.map((row) => [`${row.source}|${row.model}|${row.hour_start}`, row])),
  };
}

test("shadow build round-trips legacy fragments and rejects malformed identity", async () => {
  await withTempDir(async (dir) => {
    const sidecar = path.join(dir, "session.queue.jsonl");
    const index = path.join(dir, "session-index-v1.json");
    const legacy = fragment({ version: undefined });
    delete legacy.version;
    writeSidecar(sidecar, [legacy]);

    const built = await buildForDir(dir, {
      sidecarPath: sidecar,
      indexPath: index,
      queueModel: queueModel(),
      home: dir,
    });
    assert.equal(built.fragments, 1);
    assert.equal(built.merged, 1);
    assert.equal(built.legacyRows, 1);
    const loaded = await loadSessionIndex(index);
    assert.equal(loaded.sessions.length, 1);
    assert.equal(loaded.sessions[0].session_hash, "hash-1");

    const projected = sessionAnalytics.projectMergedSessionIndex(loaded.sessions, {});
    const expectedFragment = sessionAnalytics.repriceSessionRecord(structuredClone(legacy));
    const direct = sessionAnalytics.listSessionsForBrowser([expectedFragment], {});
    assert.deepEqual(JSON.parse(JSON.stringify(projected.sessions)), JSON.parse(JSON.stringify(direct.sessions)));

    const missingHash = fragment({ session_hash: "" });
    writeSidecar(sidecar, [missingHash]);
    await assert.rejects(
      buildForDir(dir, { sidecarPath: sidecar, indexPath: index, queueModel: queueModel(), home: dir }),
      (error) => error.code === "SESSION_IDENTITY",
    );

    fs.writeFileSync(sidecar, `${JSON.stringify(legacy)}\nnot-json\n`, "utf8");
    await assert.rejects(
      buildForDir(dir, { sidecarPath: sidecar, indexPath: index, queueModel: queueModel(), home: dir }),
      (error) => error.code === "SESSION_MALFORMED",
    );

    fs.rmSync(sidecar);
    await assert.rejects(
      buildForDir(dir, { sidecarPath: sidecar, indexPath: index, queueModel: queueModel(), home: dir }),
      (error) => error.code === "ENOENT",
    );
  });
});

test("sidecar changes during build abort publication and preserve the previous index", async () => {
  await withTempDir(async (dir) => {
    const sidecar = path.join(dir, "session.queue.jsonl");
    const index = path.join(dir, "session-index-v1.json");
    writeSidecar(sidecar, [fragment()]);
    await buildForDir(dir, { sidecarPath: sidecar, indexPath: index, queueModel: queueModel(), home: dir });
    const before = fs.readFileSync(index, "utf8");

    await assert.rejects(
      buildForDir(dir, {
        sidecarPath: sidecar,
        indexPath: index,
        queueModel: queueModel(),
        home: dir,
        async beforePublish() {
          fs.appendFileSync(sidecar, `${JSON.stringify(fragment({ session_hash: "hash-2", session_id: "session-2" }))}\n`, "utf8");
        },
      }),
      (error) => error.code === "SESSION_SIDECAR_CHANGED",
    );
    assert.equal(fs.readFileSync(index, "utf8"), before);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes(".tmp.")), []);
  });
});

test("Qoder cache changes during build abort publication", async () => {
  await withTempDir(async (dir) => {
    const tracker = path.join(dir, ".tokentracker", "tracker");
    fs.mkdirSync(tracker, { recursive: true });
    const sidecar = path.join(tracker, "session.queue.jsonl");
    const index = path.join(tracker, "session-index-v1.json");
    const limits = path.join(tracker, "qoder-cn-usage-limits-cache.json");
    fs.writeFileSync(limits, '{"qoder":{"spend":{"daily":[]}}}', "utf8");
    writeSidecar(sidecar, [fragment()]);
    await assert.rejects(
      buildForDir(dir, {
        sidecarPath: sidecar,
        indexPath: index,
        queueModel: queueModel(),
        home: dir,
        async beforePublish() {
          fs.writeFileSync(limits, '{"qoder":{"spend":{"daily":[{"date":"2026-12-02","messages":1}]}}}', "utf8");
        },
      }),
      (error) => error.code === "SESSION_QODER_INPUT_CHANGED",
    );
    assert.equal(fs.existsSync(index), false);
  });
});

test("load rejects checksum corruption and comparison catches a changed public field", async () => {
  await withTempDir(async (dir) => {
    const sidecar = path.join(dir, "session.queue.jsonl");
    const index = path.join(dir, "session-index-v1.json");
    writeSidecar(sidecar, [fragment()]);
    await buildForDir(dir, { sidecarPath: sidecar, indexPath: index, queueModel: queueModel(), home: dir });
    const loaded = await loadSessionIndex(index);
    const options = {};
    const baseline = sessionAnalytics.projectMergedSessionIndex(loaded.sessions, options);
    const clean = compareSessionProjections(baseline, baseline);
    assert.equal(clean.ok, true);
    assert.equal(clean.changedCount, 0);

    const mutated = structuredClone(baseline);
    mutated.sessions[0].total_tokens += 1;
    const changed = compareSessionProjections(mutated, baseline);
    assert.equal(changed.ok, false);
    assert.equal(changed.changedCount, 1);
    assert.match(changed.changed[0].field, /total_tokens/);

    const payload = JSON.parse(fs.readFileSync(index, "utf8"));
    payload.sessions[0].total_tokens += 1;
    fs.writeFileSync(index, JSON.stringify(payload), "utf8");
    await assert.rejects(loadSessionIndex(index), (error) => error.code === "SESSION_INDEX_CHECKSUM");
  });
});

test("failed atomic publication preserves the old index and removes the temporary file", async (t) => {
  await withTempDir(async (dir) => {
    const sidecar = path.join(dir, "session.queue.jsonl");
    const index = path.join(dir, "session-index-v1.json");
    writeSidecar(sidecar, [fragment()]);
    await buildForDir(dir, { sidecarPath: sidecar, indexPath: index, queueModel: queueModel() });
    const before = fs.readFileSync(index, "utf8");
    const originalRename = fsp.rename;
    t.after(() => { fsp.rename = originalRename; });
    fsp.rename = async () => {
      const error = new Error("injected rename failure");
      error.code = "EIO";
      throw error;
    };
    await assert.rejects(
      buildForDir(dir, { sidecarPath: sidecar, indexPath: index, queueModel: queueModel() }),
      (error) => error.code === "EIO",
    );
    assert.equal(fs.readFileSync(index, "utf8"), before);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes(".tmp.")), []);
  });
});

test("Qoder estimates use the same allocation without mutating cache files", async () => {
  await withTempDir(async (dir) => {
    const tracker = path.join(dir, ".tokentracker", "tracker");
    fs.mkdirSync(tracker, { recursive: true });
    const limits = path.join(tracker, "qoder-cn-usage-limits-cache.json");
    fs.writeFileSync(limits, JSON.stringify({
      qoder: {
        spend: {
          daily: [{ date: "2026-12-02", messages: 10 }],
          est_anchor: { tokens: 1000, messages: 10, from: "2026-12-01", to: "2026-12-01" },
        },
      },
    }), "utf8");
    const anchor = path.join(tracker, "qoder-cn-anchor.json");
    const mirror = path.join(tracker, "qoder-cn-estimate-rows.json");
    fs.writeFileSync(anchor, '{"sentinel":true}', "utf8");
    fs.writeFileSync(mirror, '{"sentinel":true}', "utf8");
    const before = [anchor, mirror].map((file) => fs.readFileSync(file, "utf8"));

    const qoder = fragment({
      source: "qoder-cn",
      session_hash: "qoder-hash",
      session_id: "qoder-session",
      model: "qoder-cn-estimated",
      total_tokens: 0,
      cost_usd: 0,
      turns: 2,
      tokens: tokens(0, 0),
    });
    const other = fragment({ session_hash: "codex-hash", session_id: "codex-session" });
    const sidecar = path.join(tracker, "session.queue.jsonl");
    const index = path.join(tracker, "session-index-v1.json");
    writeSidecar(sidecar, [qoder, other]);
    const model = queueModel([{
      source: "qoder-cn",
      model: "real-model",
      hour_start: "2026-12-01T04:00:00.000Z",
      total_tokens: 1000,
      input_tokens: 1000,
      output_tokens: 0,
      conversation_count: 10,
    }]);
    const result = await buildForDir(dir, { sidecarPath: sidecar, indexPath: index, queueModel: model, home: dir });
    assert.equal(result.qoderEstimateRows > 0, true);
    const loaded = await loadSessionIndex(index);
    const projected = sessionAnalytics.projectMergedSessionIndex(loaded.sessions, {});
    const qoderRow = projected.sessions.find((row) => row.source === "qoder-cn");
    assert.equal(qoderRow.usage_source, "qoder-credit-estimate");
    assert.equal(qoderRow.total_tokens > 0, true);
    assert.equal(fs.readFileSync(anchor, "utf8"), before[0]);
    assert.equal(fs.readFileSync(mirror, "utf8"), before[1]);
  });
});

test("CLI builds a verified index and reports zero projection differences", async () => {
  await withTempDir(async (dir) => {
    const tracker = path.join(dir, ".tokentracker", "tracker");
    fs.mkdirSync(tracker, { recursive: true });
    const queuePath = path.join(tracker, "queue.jsonl");
    const queueModelPath = path.join(tracker, "read-model", "shadow-v1.json");
    const sidecar = path.join(tracker, "session.queue.jsonl");
    const index = path.join(tracker, "read-model", "session-index-v1.json");
    fs.writeFileSync(queuePath, "", "utf8");
    await buildReadModel({ queuePath, modelPath: queueModelPath });
    writeSidecar(sidecar, [fragment()]);
    const report = path.join(dir, "report.json");
    const cli = path.join(__dirname, "..", "scripts", "session-index-shadow.cjs");
    const run = spawnSync(process.execPath, [
      cli,
      "--home", dir,
      "--sidecar", sidecar,
      "--queue-model", queueModelPath,
      "--index", index,
      "--from", "2026-12-01",
      "--to", "2026-12-01",
      "--tz", "UTC",
      "--report", report,
      "--json",
    ], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, QODER_PROJECTS_DIR: path.join(dir, "absent-qoder-projects") },
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const output = JSON.parse(run.stdout);
    assert.equal(output.comparison.ok, true);
    assert.equal(output.comparison.changedCount, 0);
    assert.equal(output.build.fragments, 1);
    assert.ok(fs.existsSync(index));
    const reportText = fs.readFileSync(report, "utf8");
    const saved = JSON.parse(reportText);
    assert.equal(saved.comparison.ok, true);
    assert.equal(saved.privacy.rawSessionIds, false);
    assert.equal(reportText.includes(dir), false, "report omits absolute sandbox paths");
    assert.equal(reportText.includes("session-1"), false, "report omits raw session ids");
    assert.equal(reportText.includes("gpt-5.4"), false, "report omits model/title-level session content");
  });
});
