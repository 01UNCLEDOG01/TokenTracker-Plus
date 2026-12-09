const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  raccoonOfficeUsageRows,
  parseRaccoonIncremental,
  resolveRaccoonOfficeSessionFiles,
} = require("../src/lib/raccoon-office-usage.js");
const { cmdSync } = require("../src/commands/sync");

function fixture(lines, t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raccoon-office-"));
  if (t) t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, ".office-raccoon", "agent", "log", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "s1.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"), "utf8");
  return home;
}

const response = (timestamp, model, usage) => ({
  schema_version: "box-agent-session-trace/v1",
  timestamp,
  event: "llm.response",
  data: { provider: "openai", model, usage },
});

test("aggregates llm.response usage into hourly raccoon rows", (t) => {
  const home = fixture([
    { event: "session.start", timestamp: "2026-10-27T05:05:48.104Z", data: {} },
    response("2026-10-27T05:06:05.923Z", "sn-deepseek-v4-1-flash-1017", {
      prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200, cached_tokens: 800,
    }),
    response("2026-10-27T05:06:30.000Z", "sn-deepseek-v4-1-flash-1017", {
      prompt_tokens: 500, completion_tokens: 100, total_tokens: 600, cached_tokens: 0,
    }),
    response("2026-10-27T06:10:00.000Z", "sn-deepseek-v4-1-flash-1017", {
      prompt_tokens: 300, completion_tokens: 50, total_tokens: 350, cached_tokens: 100,
    }),
  ]);

  const rows = raccoonOfficeUsageRows({ home });
  assert.equal(rows.length, 2, "two hour buckets");
  const [first, second] = rows;
  assert.equal(first.source, "raccoon");
  assert.equal(first.model, "sn-deepseek-v4-1-flash-1017");
  assert.equal(first.hour_start, "2026-10-27T05:00:00.000Z");
  // 1000-800 + 500-0 fresh input, 800 cached, 200+100 output, 1200+600 total
  assert.equal(first.input_tokens, 700);
  assert.equal(first.cached_input_tokens, 800);
  assert.equal(first.output_tokens, 300);
  assert.equal(first.total_tokens, 1800);
  assert.equal(first.conversation_count, 1, "one contributing session file");
  assert.equal(second.hour_start, "2026-10-27T06:00:00.000Z");
  assert.equal(second.total_tokens, 350);
});

test("ignores rows without usage and survives a missing directory", () => {
  const home = fixture([
    { event: "llm.response", timestamp: "2026-10-27T05:06:05.923Z", data: { model: "m" } },
    { event: "tool.call", timestamp: "2026-10-27T05:06:06.000Z", data: {} },
  ]);
  assert.deepEqual(raccoonOfficeUsageRows({ home }), []);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "raccoon-empty-"));
  assert.deepEqual(raccoonOfficeUsageRows({ home: empty }), []);
});

test("reassembles lines that straddle the reader's 1 MB chunks", () => {
  // The real trace blows past Node's ~512 MB string cap within days, so the
  // reader works in fixed chunks. A single line longer than a chunk, with
  // multi-byte characters landing on chunk boundaries, must still be counted
  // exactly once — the failure mode this replaced was silently zero rows.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "raccoon-big-"));
  const dir = path.join(home, ".office-raccoon", "agent", "log", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  const pad = "浣熊tokenusage".repeat(120000); // mixed 3-byte and 1-byte UTF-8
  const events = [];
  for (let i = 0; i < 6; i += 1) {
    events.push(response(`2026-10-27T05:${String(i).padStart(2, "0")}:00.000Z`, "m", {
      prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, cached_tokens: 40,
    }));
    events.push({ event: "context.snapshot", timestamp: "2026-10-27T05:00:00.000Z", data: { blob: pad } });
  }
  const file = path.join(dir, "big.jsonl");
  fs.writeFileSync(file, events.map((event) => JSON.stringify(event)).join("\n"), "utf8");
  assert.ok(fs.statSync(file).size > 3 * 1024 * 1024, "fixture must span several 1 MB chunks");

  const rows = raccoonOfficeUsageRows({ home });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].total_tokens, 660, "six calls of 110, none lost or double counted");
  assert.equal(rows[0].input_tokens, 360);
  assert.equal(rows[0].cached_input_tokens, 240);
  assert.equal(rows[0].output_tokens, 60);
});

test("caches by file fingerprint but re-reads when the log grows", () => {
  const home = fixture([
    response("2026-10-27T05:06:05.923Z", "m", { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cached_tokens: 0 }),
  ]);
  const first = raccoonOfficeUsageRows({ home });
  assert.equal(first[0].total_tokens, 15);
  const file = path.join(home, ".office-raccoon", "agent", "log", "sessions", "s1.jsonl");
  fs.appendFileSync(file, "\n" + JSON.stringify(response("2026-10-27T05:20:00.000Z", "m", {
    prompt_tokens: 20, completion_tokens: 5, total_tokens: 25, cached_tokens: 0,
  })), "utf8");
  const grown = raccoonOfficeUsageRows({ home });
  assert.equal(grown[0].total_tokens, 40, "same hour bucket now carries both calls");
});

test("parseRaccoonIncremental tails new bytes, waits on partial EOF JSON, and counts sessions once per bucket", async () => {
  const home = fixture([
    response("2026-10-27T05:06:05.923Z", "sn-deepseek-v4-1-flash-1017", {
      prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200, cached_tokens: 400,
    }),
  ]);
  const trackerDir = path.join(home, ".tokentracker", "tracker");
  const queuePath = path.join(trackerDir, "queue.jsonl");
  const cursors = {};

  const first = await parseRaccoonIncremental({ home, cursors, queuePath });
  assert.equal(first.eventsAggregated, 1);
  assert.equal(first.bucketsQueued, 1);

  // Repeating immediately without file growth is a complete no-op.
  const noop = await parseRaccoonIncremental({ home, cursors, queuePath });
  assert.equal(noop.eventsAggregated, 0);
  assert.equal(noop.bucketsQueued, 0);

  // Append a newline, one complete event in the same 30m bucket, and one
  // half-flushed trailing JSON line without closing brace.
  const sessionFile = path.join(home, ".office-raccoon", "agent", "log", "sessions", "s1.jsonl");
  fs.appendFileSync(
    sessionFile,
    "\n"
      + JSON.stringify(response("2026-10-27T05:15:00.000Z", "sn-deepseek-v4-1-flash-1017", {
        prompt_tokens: 500, completion_tokens: 50, total_tokens: 550, cached_tokens: 100,
      }))
      + '\n{"event":"llm.response","timestamp":"2026-10-27T05:20:00.000Z","data":{"model":"sn-sensenova-6-8-flash"',
    "utf8",
  );

  const partialPass = await parseRaccoonIncremental({ home, cursors, queuePath });
  assert.equal(partialPass.eventsAggregated, 1, "only complete terminated event is consumed");
  assert.equal(partialPass.bucketsQueued, 1);

  // Finish flushing the trailing line cleanly.
  fs.appendFileSync(
    sessionFile,
    ',"usage":{"prompt_tokens":300,"completion_tokens":40,"total_tokens":340,"cached_tokens":50}}}\n',
    "utf8",
  );
  const completedPass = await parseRaccoonIncremental({ home, cursors, queuePath });
  assert.equal(completedPass.eventsAggregated, 1, "previously partial EOF line now parses once completed");

  const queued = fs.readFileSync(queuePath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const byModel = new Map();
  for (const row of queued) {
    byModel.set(`${row.source}|${row.model}|${row.hour_start}`, row);
  }
  const dsRow = byModel.get("raccoon|sn-deepseek-v4-1-flash-1017|2026-10-27T05:00:00.000Z");
  assert.equal(dsRow.input_tokens, 1000);
  assert.equal(dsRow.cached_input_tokens, 500);
  assert.equal(dsRow.output_tokens, 250);
  assert.equal(dsRow.total_tokens, 1750);
  assert.equal(dsRow.conversation_count, 1, "same session file in same bucket only counts once");

  const snRow = byModel.get("raccoon|sn-sensenova-6-8-flash|2026-10-27T05:00:00.000Z");
  assert.equal(snRow.input_tokens, 250);
  assert.equal(snRow.cached_input_tokens, 50);
  assert.equal(snRow.output_tokens, 40);
  assert.equal(snRow.total_tokens, 340);
});

test("cmdSync integrates raccoon incrementally into queue.jsonl without touching real home", async (t) => {
  const home = fixture([
    response("2026-12-09T09:05:00.000Z", "sn-sensenova-6-8-flash", {
      prompt_tokens: 200, completion_tokens: 50, total_tokens: 250, cached_tokens: 0,
    }),
  ], t);
  assert.equal(resolveRaccoonOfficeSessionFiles({ home, env: {} }).length, 1);

  const trackerDir = path.join(home, ".tokentracker", "tracker");
  const context = {
    home,
    trackerDir,
    queuePath: path.join(trackerDir, "queue.jsonl"),
    cursorsPath: path.join(trackerDir, "cursors.json"),
    configPath: path.join(trackerDir, "config.json"),
    scanSources: ["raccoon"],
  };
  await cmdSync(["--auto", "--source=raccoon"], context);
  const queued = fs.readFileSync(context.queuePath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(queued.length, 1);
  assert.equal(queued[0].source, "raccoon");
  assert.equal(queued[0].model, "sn-sensenova-6-8-flash");
  assert.equal(queued[0].total_tokens, 250);
});

test("raccoon rows upload to PGlite cloud sandbox: sn-deepseek priced cleanly, 6.8-flash-lite stays $0", async (t) => {
  const { fixture: startSandbox } = require("./helpers/self-host-fixture.cjs");
  const sandbox = await startSandbox();
  try {
    const owner = await sandbox.user();
    const devRes = await sandbox.request(
      "tokentracker-device-token-issue",
      { device_name: "Raccoon Host", platform: "win32", machine_id: "raccoon-test-machine" },
      owner,
    );
    assert.equal(devRes.response.status, 200, devRes.data.error);

    const home = fixture([
      response("2026-10-27T05:10:00.000Z", "sn-deepseek-v4-1-flash-1017", {
        prompt_tokens: 1_000_000, completion_tokens: 1_000_000, total_tokens: 2_000_000, cached_tokens: 0,
      }),
      response("2026-10-27T05:15:00.000Z", "sn-sensenova-6-8-flash", {
        prompt_tokens: 500_000, completion_tokens: 200_000, total_tokens: 700_000, cached_tokens: 0,
      }),
      response("2026-10-27T05:20:00.000Z", "sensenova-6.8-flash-lite", {
        prompt_tokens: 300_000, completion_tokens: 100_000, total_tokens: 400_000, cached_tokens: 0,
      }),
    ], t);
    const queuePath = path.join(home, ".tokentracker", "tracker", "queue.jsonl");
    const cursors = {};
    await parseRaccoonIncremental({ home, cursors, queuePath });

    const buckets = fs.readFileSync(queuePath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(buckets.length, 3);

    const ingest = await sandbox.request("tokentracker-ingest", { buckets }, devRes.data.token);
    assert.equal(ingest.response.status, 200, ingest.data.error);

    const summary = await sandbox.request(
      "tokentracker-account-summary?from=2026-10-27&to=2026-10-27&tz=UTC",
      undefined,
      owner,
    );
    assert.equal(summary.response.status, 200, summary.data.error);
    assert.equal(Number(summary.data.totals.total_tokens), 3_100_000);
    // Peak Beijing 13:10 -> DeepSeek V4.1 Flash $0.30/M input + $1.20/M output = $1.50;
    // unpriced sn-sensenova-6-8-flash & known-zero sensenova-6.8-flash-lite remain $0.
    assert.equal(Number(Number(summary.data.totals.total_cost_usd).toFixed(4)), 1.5);

    const modelsRes = await sandbox.request(
      "tokentracker-account-model-breakdown?from=2026-10-27&to=2026-10-27&tz=UTC",
      undefined,
      owner,
    );
    assert.equal(modelsRes.response.status, 200, modelsRes.data.error);
    const raccoonSrc = modelsRes.data.sources.find((s) => s.source === "raccoon");
    assert.ok(raccoonSrc, "expected raccoon source in model breakdown");
    const byModel = new Map(raccoonSrc.models.map((m) => [m.model, m]));
    assert.equal(Number(byModel.get("sn-deepseek-v4-1-flash-1017")?.totals.total_cost_usd), 1.5);
    assert.equal(Number(byModel.get("sn-sensenova-6-8-flash")?.totals.total_cost_usd || 0), 0);
    assert.equal(Number(byModel.get("sensenova-6.8-flash-lite")?.totals.total_cost_usd || 0), 0);
  } finally {
    await sandbox.close();
  }
});

test("local-api reads queued raccoon without double-counting and falls back when queue has none", async (t) => {
  const { createLocalApiHandler } = require("../src/lib/local-api");
  const http = require("node:http");
  const home = fixture([
    response("2026-10-27T05:10:00.000Z", "sn-deepseek-v4-1-flash-1017", {
      prompt_tokens: 1_000_000, completion_tokens: 1_000_000, total_tokens: 2_000_000, cached_tokens: 0,
    }),
  ], t);
  const ttHome = path.join(home, ".tokentracker");
  const tracker = path.join(ttHome, "tracker");
  fs.mkdirSync(tracker, { recursive: true });
  const queuePath = path.join(tracker, "queue.jsonl");
  fs.writeFileSync(queuePath, "", "utf8");

  const prevTtHome = process.env.TOKENTRACKER_HOME;
  const prevRaccoonHome = process.env.TOKENTRACKER_RACCOON_HOME;
  process.env.TOKENTRACKER_HOME = ttHome;
  process.env.TOKENTRACKER_RACCOON_HOME = path.join(home, ".office-raccoon", "agent", "log", "sessions");
  t.after(() => {
    if (prevTtHome === undefined) delete process.env.TOKENTRACKER_HOME;
    else process.env.TOKENTRACKER_HOME = prevTtHome;
    if (prevRaccoonHome === undefined) delete process.env.TOKENTRACKER_RACCOON_HOME;
    else process.env.TOKENTRACKER_RACCOON_HOME = prevRaccoonHome;
  });

  const handler = createLocalApiHandler({});
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res, new URL(req.url, "http://127.0.0.1"))).catch((error) => {
      res.statusCode = 500;
      res.end(error.message);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;

  // Fallback before sync: reads from sessions dir once.
  const beforeRes = await fetch(`http://127.0.0.1:${port}/functions/tokentracker-usage-model-breakdown?from=2026-10-27&to=2026-10-27&tz=UTC`);
  assert.equal(beforeRes.status, 200);
  const beforeData = await beforeRes.json();
  const beforeRaccoon = beforeData.sources.find((s) => s.source === "raccoon");
  assert.ok(beforeRaccoon, "expected fallback raccoon source before sync");
  assert.equal(Number(beforeRaccoon.totals.total_tokens), 2_000_000);
  assert.equal(Number(Number(beforeRaccoon.totals.total_cost_usd).toFixed(4)), 1.5);

  // After incremental queue sync: reads from queue.jsonl without double-counting.
  await parseRaccoonIncremental({ home, cursors: {}, queuePath });
  const afterRes = await fetch(`http://127.0.0.1:${port}/functions/tokentracker-usage-model-breakdown?from=2026-10-27&to=2026-10-27&tz=UTC`);
  assert.equal(afterRes.status, 200);
  const afterData = await afterRes.json();
  const afterRaccoon = afterData.sources.find((s) => s.source === "raccoon");
  assert.ok(afterRaccoon, "expected queued raccoon source after sync");
  assert.equal(Number(afterRaccoon.totals.total_tokens), 2_000_000);
  assert.equal(Number(Number(afterRaccoon.totals.total_cost_usd).toFixed(4)), 1.5);
});
