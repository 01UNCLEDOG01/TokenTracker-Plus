"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");

const {
  ANTIGRAVITY_CURSOR_VERSION,
  ANTIGRAVITY_EXTRACTOR_REVISION,
  extractAntigravityStepLineage,
  readAntigravityDbTables,
  readAntigravityConversationDb,
  parseAntigravityFile,
} = require("../src/lib/rollout/adapters/antigravity");
const { parseAntigravityIncremental } = require("../src/lib/rollout");
const {
  analyticsEntryStatKey,
  scanClaudeSession,
  buildSessionAnalytics,
} = require("../src/lib/session-analytics");

const tmpDirs = [];
test.afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

function mkTmp(prefix = "tt-ag-fork-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function encodeVarint(value) {
  let v = BigInt(value);
  const bytes = [];
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function fieldVarint(num, value) {
  return Buffer.concat([encodeVarint((num << 3) | 0), encodeVarint(value)]);
}

function fieldBytes(num, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
  return Buffer.concat([encodeVarint((num << 3) | 2), encodeVarint(buf.length), buf]);
}

function encodeGenMetadata({
  model = "gemini-3.8-flash-n",
  lastStepIndex = null,
  responseId = null,
  input = 100,
  cached = 0,
  cacheWrite = 0,
  output = 20,
  reasoning = 5,
  contextTokens = 0,
  paddingBytes = 0,
} = {}) {
  const usageFields = [
    fieldVarint(1, 1), // model enum (not tokens)
    fieldVarint(2, input),
    fieldVarint(3, output + reasoning),
    ...(cacheWrite > 0 ? [fieldVarint(4, cacheWrite)] : []),
    ...(cached > 0 ? [fieldVarint(5, cached)] : []),
    ...(reasoning > 0 ? [fieldVarint(9, reasoning)] : []),
    fieldVarint(10, output),
    ...(responseId ? [fieldBytes(11, responseId)] : []),
  ];
  const kvEntries = [];
  if (lastStepIndex != null) {
    kvEntries.push(
      fieldBytes(20, Buffer.concat([fieldBytes(1, "last_step_index"), fieldBytes(2, String(lastStepIndex))])),
    );
  }
  if (responseId) {
    kvEntries.push(
      fieldBytes(20, Buffer.concat([fieldBytes(1, "responseId"), fieldBytes(2, responseId)])),
    );
  }
  const innerParts = [
    fieldBytes(4, Buffer.concat(usageFields)),
    ...(contextTokens > 0
      ? [fieldBytes(9, fieldBytes(10, fieldVarint(1, contextTokens)))]
      : []),
    fieldBytes(19, model),
    ...kvEntries,
    ...(paddingBytes > 0 ? [fieldBytes(25, Buffer.alloc(paddingBytes, 0x41))] : []),
  ];
  return fieldBytes(1, Buffer.concat(innerParts));
}

function encodeStepMetadata({ timestampMs, origin = null, generationIndex = undefined } = {}) {
  const parts = [];
  if (Number.isFinite(timestampMs) && timestampMs > 0) {
    const sec = Math.floor(timestampMs / 1000);
    const nanos = (timestampMs % 1000) * 1_000_000;
    parts.push(fieldBytes(1, Buffer.concat([fieldVarint(1, sec), fieldVarint(2, nanos)])));
  }
  if (origin !== null || generationIndex !== undefined) {
    const refParts = [];
    if (generationIndex !== undefined) refParts.push(fieldVarint(3, generationIndex));
    if (origin !== null) refParts.push(fieldBytes(4, origin));
    parts.push(fieldBytes(20, Buffer.concat(refParts)));
  }
  return Buffer.concat(parts);
}

function createConversationSession(rootDir, uuid, { gens = [], steps = [], transcriptLines = [] }) {
  const convDir = path.join(rootDir, "conversations");
  const logsDir = path.join(rootDir, "brain", uuid, ".system_generated", "logs");
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  const dbPath = path.join(convDir, `${uuid}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
  `);
  const insGen = db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)");
  for (const g of gens) {
    insGen.run(g.idx, g.blob ?? encodeGenMetadata(g));
  }
  const insStep = db.prepare("INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)");
  for (const s of steps) {
    insStep.run(s.idx, s.stepType ?? 15, s.status ?? 3, s.blob ?? encodeStepMetadata(s));
  }
  db.close();
  const transcriptPath = path.join(logsDir, "transcript.jsonl");
  fs.writeFileSync(
    transcriptPath,
    transcriptLines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") +
      (transcriptLines.length ? "\n" : ""),
  );
  return { dbPath, transcriptPath };
}

function readQueueTotals(queuePath) {
  if (!fs.existsSync(queuePath)) return 0;
  const rows = fs.readFileSync(queuePath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const latest = new Map();
  for (const r of rows) {
    latest.set(`${r.source}|${r.model}|${r.hour_start}`, r);
  }
  let total = 0;
  for (const r of latest.values()) total += Number(r.total_tokens || 0);
  return total;
}

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";
const UUID_C = "33333333-3333-4333-8333-333333333333";
const T0 = Date.parse("2026-12-20T01:05:00.000Z");

test("extractAntigravityStepLineage classifies own, borrowed, omitted-index, and legacy steps safely", () => {
  assert.deepEqual(
    extractAntigravityStepLineage(encodeStepMetadata({ origin: UUID_A, generationIndex: 2 }), UUID_A.toUpperCase()),
    { borrowed: false, generationIndex: 2 },
  );
  assert.deepEqual(
    extractAntigravityStepLineage(encodeStepMetadata({ origin: UUID_A, generationIndex: 3 }), UUID_B),
    { borrowed: true, generationIndex: 3 },
  );
  // Omitted field 3 in proto3 defaults to generationIndex 0.
  assert.deepEqual(
    extractAntigravityStepLineage(encodeStepMetadata({ origin: UUID_A }), UUID_B),
    { borrowed: true, generationIndex: 0 },
  );
  assert.equal(extractAntigravityStepLineage(encodeStepMetadata({ timestampMs: T0 }), UUID_A), null);
  assert.equal(extractAntigravityStepLineage(encodeStepMetadata({ origin: "not-a-uuid" }), UUID_A), null);
  assert.equal(extractAntigravityStepLineage(Buffer.from([0xff, 0xff, 0xff]), UUID_A), null);
  assert.equal(extractAntigravityStepLineage(null, UUID_A), null);
});

test("fork and /btw side question bill only their own generations (including cleared status=5 copies)", async () => {
  const root = mkTmp();
  const queuePath = path.join(root, "queue.jsonl");
  const parent = createConversationSession(root, UUID_A, {
    gens: [
      { idx: 0, lastStepIndex: 0, responseId: "r-a1", input: 1000, cached: 500, output: 100, reasoning: 20 },
      { idx: 1, lastStepIndex: 2, responseId: "r-a2", input: 2000, cached: 1000, output: 200, reasoning: 30 },
    ],
    steps: [
      { idx: 1, status: 3, timestampMs: T0, origin: UUID_A, generationIndex: 0 },
      { idx: 3, status: 3, timestampMs: T0 + 60_000, origin: UUID_A, generationIndex: 1 },
    ],
    transcriptLines: [
      { type: "PLANNER_RESPONSE", step_index: 1, created_at: new Date(T0).toISOString(), content: "a1" },
      { type: "PLANNER_RESPONSE", step_index: 3, created_at: new Date(T0 + 60_000).toISOString(), content: "a2" },
    ],
  });
  const child = createConversationSession(root, UUID_B, {
    gens: [
      // Copied parent generations (one cleared status=5, one completed status=3)
      { idx: 0, lastStepIndex: 0, responseId: "r-a1", input: 1000, cached: 500, output: 100, reasoning: 20 },
      { idx: 1, lastStepIndex: 2, responseId: "r-a2", input: 2000, cached: 1000, output: 200, reasoning: 30 },
      // Child's own generation
      { idx: 2, lastStepIndex: 4, responseId: "r-b1", input: 300, cached: 100, output: 40, reasoning: 10 },
    ],
    steps: [
      { idx: 1, status: 5, timestampMs: T0, origin: UUID_A, generationIndex: 0 },
      { idx: 3, status: 3, timestampMs: T0 + 60_000, origin: UUID_A, generationIndex: 1 },
      { idx: 5, status: 3, timestampMs: T0 + 120_000, origin: UUID_B, generationIndex: 2 },
    ],
    transcriptLines: [
      { type: "PLANNER_RESPONSE", step_index: 1, created_at: new Date(T0).toISOString(), content: "a1" },
      { type: "PLANNER_RESPONSE", step_index: 3, created_at: new Date(T0 + 60_000).toISOString(), content: "a2" },
      { type: "PLANNER_RESPONSE", step_index: 5, created_at: new Date(T0 + 120_000).toISOString(), content: "b1" },
    ],
  });

  const childParsed = await parseAntigravityFile({ filePath: child.transcriptPath, source: "antigravity" });
  assert.equal(childParsed.usagePrecision, "exact");
  assert.equal(childParsed.usageIsIncomplete, false);
  assert.equal(childParsed.eventsAggregated, 1);
  assert.equal(childParsed.usageBuckets[0].total_tokens, 450);

  const cursors = { version: 1, files: {} };
  await parseAntigravityIncremental({
    sessionFiles: [parent.transcriptPath, child.transcriptPath],
    cursors,
    queuePath,
    source: "antigravity",
  });
  // Unique sum: A1 (1620) + A2 (3230) + B1 (450) = 5300
  assert.equal(readQueueTotals(queuePath), 5300);
});

test("own step reference outranks copied step whose omitted generationIndex defaults to 0", async () => {
  const root = mkTmp();
  const child = createConversationSession(root, UUID_B, {
    gens: [
      // Unlinked generation idx=0 (no lastStepIndex) referenced by child's OWN step
      { idx: 0, lastStepIndex: 4, responseId: "r-b0", input: 700, cached: 0, output: 100, reasoning: 0 },
      // Generation idx=1 linked to copied step 1
      { idx: 1, lastStepIndex: 0, responseId: "r-a1", input: 5000, cached: 0, output: 500, reasoning: 0 },
    ],
    steps: [
      // Copied step with OMITTED field 3 (defaults to 0!)
      { idx: 1, status: 5, timestampMs: T0, origin: UUID_A },
      // Child's own step explicitly referencing generationIndex 0
      { idx: 5, status: 3, timestampMs: T0 + 60_000, origin: UUID_B, generationIndex: 0 },
    ],
    transcriptLines: [
      { type: "PLANNER_RESPONSE", step_index: 1, created_at: new Date(T0).toISOString(), content: "a1" },
      { type: "PLANNER_RESPONSE", step_index: 5, created_at: new Date(T0 + 60_000).toISOString(), content: "b0" },
    ],
  });
  const parsed = await parseAntigravityFile({ filePath: child.transcriptPath, source: "antigravity" });
  assert.equal(parsed.eventsAggregated, 1);
  assert.equal(parsed.usageBuckets[0].total_tokens, 800);
  assert.equal(parsed.usagePrecision, "exact");
});

test("multi-level fork chain A -> B -> C and missing parent preserve exact unique generation totals", async () => {
  const root = mkTmp();
  const queuePath = path.join(root, "queue.jsonl");
  createConversationSession(root, UUID_A, {
    gens: [{ idx: 0, lastStepIndex: 0, responseId: "ra", input: 100, output: 10, reasoning: 0 }],
    steps: [{ idx: 1, status: 3, timestampMs: T0, origin: UUID_A, generationIndex: 0 }],
    transcriptLines: [{ type: "PLANNER_RESPONSE", step_index: 1, created_at: new Date(T0).toISOString(), content: "a" }],
  });
  const b = createConversationSession(root, UUID_B, {
    gens: [
      { idx: 0, lastStepIndex: 0, responseId: "ra", input: 100, output: 10, reasoning: 0 },
      { idx: 1, lastStepIndex: 2, responseId: "rb", input: 200, output: 20, reasoning: 0 },
    ],
    steps: [
      { idx: 1, status: 5, timestampMs: T0, origin: UUID_A, generationIndex: 0 },
      { idx: 3, status: 3, timestampMs: T0 + 60_000, origin: UUID_B, generationIndex: 1 },
    ],
    transcriptLines: [
      { type: "PLANNER_RESPONSE", step_index: 1, created_at: new Date(T0).toISOString(), content: "a" },
      { type: "PLANNER_RESPONSE", step_index: 3, created_at: new Date(T0 + 60_000).toISOString(), content: "b" },
    ],
  });
  const c = createConversationSession(root, UUID_C, {
    gens: [
      { idx: 0, lastStepIndex: 0, responseId: "ra", input: 100, output: 10, reasoning: 0 },
      { idx: 1, lastStepIndex: 2, responseId: "rb", input: 200, output: 20, reasoning: 0 },
      { idx: 2, lastStepIndex: 4, responseId: "rc", input: 300, output: 30, reasoning: 0 },
    ],
    steps: [
      { idx: 1, status: 5, timestampMs: T0, origin: UUID_A, generationIndex: 0 },
      { idx: 3, status: 5, timestampMs: T0 + 60_000, origin: UUID_B, generationIndex: 1 },
      { idx: 5, status: 3, timestampMs: T0 + 120_000, origin: UUID_C, generationIndex: 2 },
    ],
    transcriptLines: [
      { type: "PLANNER_RESPONSE", step_index: 1, created_at: new Date(T0).toISOString(), content: "a" },
      { type: "PLANNER_RESPONSE", step_index: 3, created_at: new Date(T0 + 60_000).toISOString(), content: "b" },
      { type: "PLANNER_RESPONSE", step_index: 5, created_at: new Date(T0 + 120_000).toISOString(), content: "c" },
    ],
  });

  // Delete parent A before syncing: B and C must STILL exclude inherited steps.
  fs.rmSync(path.join(root, "conversations", `${UUID_A}.db`));
  fs.rmSync(path.join(root, "brain", UUID_A), { recursive: true, force: true });

  const cursors = { version: 1, files: {} };
  await parseAntigravityIncremental({
    sessionFiles: [b.transcriptPath, c.transcriptPath],
    cursors,
    queuePath,
    source: "antigravity",
  });
  // Only B (220) + C (330) = 550; A (110) is NOT re-billed to either child.
  assert.equal(readQueueTotals(queuePath), 550);
});

test("extractor revision upgrade retracts inflated pure-/btw contributions and stays idempotent", async () => {
  const root = mkTmp();
  const queuePath = path.join(root, "queue.jsonl");
  const side = createConversationSession(root, UUID_B, {
    gens: [{ idx: 0, model: "gemini-3.8-flash", lastStepIndex: 0, responseId: "r-a1", input: 1000, output: 200, reasoning: 0 }],
    steps: [{ idx: 1, status: 5, timestampMs: T0, origin: UUID_A, generationIndex: 0 }],
    transcriptLines: [{ type: "PLANNER_RESPONSE", step_index: 1, created_at: new Date(T0).toISOString(), content: "copied" }],
  });

  const bucketStart = "2026-12-20T01:00:00.000Z";
  const st = await fsp.stat(side.transcriptPath);
  const inflatedKey = `antigravity|gemini-3.8-flash|${bucketStart}`;
  const inflatedTotals = {
    input_tokens: 1000, cached_input_tokens: 0, cache_creation_input_tokens: 0,
    output_tokens: 200, reasoning_output_tokens: 0, total_tokens: 1200,
    billable_total_tokens: 1200, conversation_count: 1,
  };
  const cursors = {
    version: 1,
    hourly: {
      version: 1,
      buckets: { [inflatedKey]: { source: "antigravity", model: "gemini-3.8-flash", hour_start: bucketStart, totals: { ...inflatedTotals } } },
    },
    files: {
      [side.transcriptPath]: {
        inode: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
        source: "antigravity",
        cursorVersion: ANTIGRAVITY_CURSOR_VERSION,
        extractorRevision: 6,
        lastLine: 1,
        usageSource: "sqlite",
        dbReadOk: true,
        contributionsComplete: true,
        contributions: {
          [`antigravity|gemini-3.8-flash|${bucketStart}|`]: {
            source: "antigravity",
            model: "gemini-3.8-flash",
            bucketStart,
            projectKey: null,
            projectRef: null,
            totals: { ...inflatedTotals },
          },
        },
      },
    },
  };

  await parseAntigravityIncremental({
    sessionFiles: [side.transcriptPath],
    cursors,
    queuePath,
    source: "antigravity",
  });
  assert.equal(cursors.files[side.transcriptPath].extractorRevision, ANTIGRAVITY_EXTRACTOR_REVISION);
  assert.equal(readQueueTotals(queuePath), 0);
  const lastRow = fs.readFileSync(queuePath, "utf8").trim().split("\n").map((l) => JSON.parse(l)).at(-1);
  assert.equal(lastRow.usage_retracted, true);

  // Second sync is a complete no-op.
  const linesAfterFirst = fs.readFileSync(queuePath, "utf8").trim().split("\n").length;
  await parseAntigravityIncremental({
    sessionFiles: [side.transcriptPath],
    cursors,
    queuePath,
    source: "antigravity",
  });
  assert.equal(fs.readFileSync(queuePath, "utf8").trim().split("\n").length, linesAfterFirst);
  assert.equal(readQueueTotals(queuePath), 0);
});

test("large Antigravity DB (>64 MiB hex) reads directly via node:sqlite BLOB and falls back cleanly when unavailable", async () => {
  const root = mkTmp("tt-ag-bigdb-");
  const blob = encodeGenMetadata({
    lastStepIndex: 0,
    responseId: "r-big",
    input: 42,
    output: 8,
    reasoning: 2,
    paddingBytes: 1024 * 1024, // 1 MiB per row
  });
  const gens = Array.from({ length: 34 }, (_, idx) => ({ idx, blob })); // ~34 MiB raw -> ~68 MiB hex
  const big = createConversationSession(root, UUID_A, {
    gens,
    steps: [{ idx: 1, status: 3, timestampMs: T0, origin: UUID_A, generationIndex: 0 }],
    transcriptLines: [{ type: "PLANNER_RESPONSE", step_index: 1, created_at: new Date(T0).toISOString(), content: "big" }],
  });

  const stepMap = readAntigravityConversationDb(big.dbPath);
  assert.ok(stepMap, "direct node:sqlite BLOB read should succeed on >64 MiB hex DB");
  assert.equal(stepMap.get(1)?.uncachedInput, 42);
  assert.equal(stepMap.get(1)?.outputTokens, 10);

  // Simulate Node 20 runtime without built-in node:sqlite using a small DB.
  const small = createConversationSession(root, UUID_B, {
    gens: [{ idx: 0, lastStepIndex: 0, responseId: "r-fb", input: 55, output: 11, reasoning: 0 }],
    steps: [{ idx: 1, status: 3, timestampMs: T0, origin: UUID_B, generationIndex: 0 }],
    transcriptLines: [{ type: "PLANNER_RESPONSE", step_index: 1, created_at: new Date(T0).toISOString(), content: "fb" }],
  });
  const noNodeSqliteRequire = (id) => {
    if (id === "node:sqlite") {
      const err = new Error("No such built-in module: node:sqlite");
      err.code = "ERR_UNKNOWN_BUILTIN_MODULE";
      throw err;
    }
    return require(id);
  };
  const fallbackLoaded = readAntigravityDbTables(small.dbPath, { requireFn: noNodeSqliteRequire });
  assert.ok(fallbackLoaded && fallbackLoaded.genRows.length === 1);
  const fallbackMap = readAntigravityConversationDb(small.dbPath, { requireFn: noNodeSqliteRequire });
  assert.equal(fallbackMap?.get(1)?.uncachedInput, 55);
});

test("session-analytics statKey links Antigravity to ANTIGRAVITY_EXTRACTOR_REVISION and Claude custom-title priority", async () => {
  const root = mkTmp("tt-sa-title-");
  const ag = createConversationSession(root, UUID_A, { gens: [], steps: [], transcriptLines: [] });
  const agKey = analyticsEntryStatKey("antigravity", ag.dbPath);
  assert.ok(agKey.includes(`|ext:${ANTIGRAVITY_EXTRACTOR_REVISION}`));

  const claudeFile = path.join(root, "claude-sess.jsonl");
  fs.writeFileSync(
    claudeFile,
    [
      { type: "ai-title", aiTitle: "Auto Title 1", sessionId: "s1", timestamp: "2026-12-20T01:00:00Z" },
      { type: "custom-title", customTitle: "Manual First", sessionId: "s1", timestamp: "2026-12-20T01:01:00Z" },
      { type: "ai-title", aiTitle: "Auto Title 2", sessionId: "s1", timestamp: "2026-12-20T01:02:00Z" },
      { type: "custom-title", customTitle: "   ", sessionId: "s1", timestamp: "2026-12-20T01:03:00Z" },
      { type: "custom-title", customTitle: "Manual Final", sessionId: "s1", timestamp: "2026-12-20T01:04:00Z" },
      {
        type: "assistant",
        sessionId: "s1",
        timestamp: "2026-12-20T01:05:00Z",
        message: { id: "m1", model: "claude-sonnet-4-5", usage: { input_tokens: 100, output_tokens: 20 } },
      },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n",
  );
  const claudeKey = analyticsEntryStatKey("claude", claudeFile);
  assert.ok(claudeKey.includes("|ct:1"));
  const row = await scanClaudeSession(claudeFile);
  assert.equal(row.title, "Manual Final");

  const aiOnlyFile = path.join(root, "claude-ai-only.jsonl");
  fs.writeFileSync(
    aiOnlyFile,
    [
      { type: "ai-title", aiTitle: "Fallback AI Title", sessionId: "s2", timestamp: "2026-12-20T01:00:00Z" },
      {
        type: "assistant",
        sessionId: "s2",
        timestamp: "2026-12-20T01:05:00Z",
        message: { id: "m2", model: "claude-sonnet-4-5", usage: { input_tokens: 50, output_tokens: 10 } },
      },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n",
  );
  const aiOnlyRow = await scanClaudeSession(aiOnlyFile);
  assert.equal(aiOnlyRow.title, "Fallback AI Title");
});

test("readAntigravityConversationDb fails closed when steps read throws, while tolerating missing steps/metadata", () => {
  const root = mkTmp("tt-ag-steps-fail-");
  const fork = createConversationSession(root, UUID_B, {
    gens: [
      { idx: 0, lastStepIndex: 0, responseId: "r-parent", input: 900, output: 100, reasoning: 0 },
      { idx: 1, lastStepIndex: 2, responseId: "r-child", input: 50, output: 10, reasoning: 0 },
    ],
    steps: [
      { idx: 1, status: 5, timestampMs: T0, origin: UUID_A, generationIndex: 0 },
      { idx: 3, status: 3, timestampMs: T0 + 60_000, origin: UUID_B, generationIndex: 1 },
    ],
    transcriptLines: [],
  });

  const busyStepsRequire = (id) => {
    if (id === "node:sqlite") {
      return {
        DatabaseSync: class BusyStepsDb extends DatabaseSync {
          prepare(sql) {
            const stmt = super.prepare(sql);
            if (/FROM\s+steps\b/i.test(String(sql))) {
              return {
                all() {
                  const err = new Error("database is locked");
                  err.code = "ERR_SQLITE_ERROR";
                  throw err;
                },
              };
            }
            return stmt;
          }
        },
      };
    }
    return require(id);
  };
  assert.equal(
    readAntigravityConversationDb(fork.dbPath, { requireFn: busyStepsRequire }),
    null,
    "steps read failure must fail closed rather than silently disabling fork dedup",
  );

  // Missing steps table succeeds cleanly (legacy DB schema).
  const noStepsDb = path.join(root, "conversations", `${UUID_C}.db`);
  const d1 = new DatabaseSync(noStepsDb);
  d1.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
  d1.prepare("INSERT INTO gen_metadata (idx, data) VALUES (0, ?)").run(
    encodeGenMetadata({ lastStepIndex: 0, responseId: "r0", input: 10, output: 5, reasoning: 0 }),
  );
  d1.close();
  const noStepsMap = readAntigravityConversationDb(noStepsDb);
  assert.ok(noStepsMap && noStepsMap.get(1)?.uncachedInput === 10);

  // steps table present without metadata column succeeds cleanly (legacy DB schema).
  const noMetaUuid = "44444444-4444-4444-8444-444444444444";
  const noMetaDb = path.join(root, "conversations", `${noMetaUuid}.db`);
  const d2 = new DatabaseSync(noMetaDb);
  d2.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, status INTEGER);");
  d2.prepare("INSERT INTO gen_metadata (idx, data) VALUES (0, ?)").run(
    encodeGenMetadata({ lastStepIndex: 0, responseId: "r1", input: 20, output: 5, reasoning: 0 }),
  );
  d2.close();
  const noMetaMap = readAntigravityConversationDb(noMetaDb);
  assert.ok(noMetaMap && noMetaMap.get(1)?.uncachedInput === 20);
});

test("mixed own + borrowed generation at same step bills only owned generation without ambiguity", async () => {
  const root = mkTmp("tt-ag-mixed-step-");
  const child = createConversationSession(root, UUID_B, {
    gens: [
      { idx: 0, lastStepIndex: 0, responseId: "r-borrowed", input: 4000, output: 400, reasoning: 0 },
      { idx: 1, lastStepIndex: 0, responseId: "r-owned", input: 150, output: 30, reasoning: 0 },
    ],
    steps: [
      // Borrowed step metadata has idx=0 referencing parent; child's own step 1 references idx=1.
      { idx: 99, status: 5, timestampMs: T0 - 1000, origin: UUID_A, generationIndex: 0 },
      { idx: 1, status: 3, timestampMs: T0, origin: UUID_B, generationIndex: 1 },
    ],
    transcriptLines: [
      { type: "PLANNER_RESPONSE", step_index: 1, created_at: new Date(T0).toISOString(), content: "owned" },
    ],
  });
  const parsed = await parseAntigravityFile({ filePath: child.transcriptPath, source: "antigravity" });
  assert.equal(parsed.usagePrecision, "exact");
  assert.equal(parsed.eventsAggregated, 1);
  assert.equal(parsed.usageBuckets[0].total_tokens, 180);
});

test("pure-inherited fork returns nonTokenModelEnum null", async () => {
  const root = mkTmp("tt-ag-pure-enum-");
  const side = createConversationSession(root, UUID_B, {
    gens: [
      { idx: 0, lastStepIndex: 0, responseId: "r-parent", input: 500, output: 50, reasoning: 0 },
    ],
    steps: [
      { idx: 1, status: 5, timestampMs: T0, origin: UUID_A, generationIndex: 0 },
    ],
    transcriptLines: [
      { type: "PLANNER_RESPONSE", step_index: 1, created_at: new Date(T0).toISOString(), content: "copied" },
    ],
  });
  const parsed = await parseAntigravityFile({ filePath: side.transcriptPath, source: "antigravity" });
  assert.equal(parsed.eventsAggregated, 0);
  assert.equal(parsed.nonTokenModelEnum, null);
});

test("legacy v1 Antigravity cursor without SQLite DB migrates as estimated and bills appended turns", async () => {
  const root = mkTmp("tt-ag-legacy-nodb-");
  const transcriptPath = path.join(root, "brain", UUID_A, ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  const queuePath = path.join(root, "queue.jsonl");
  const line1 = JSON.stringify({ type: "USER_INPUT", created_at: new Date(T0).toISOString(), content: "hello world" });
  const line2 = JSON.stringify({ type: "PLANNER_RESPONSE", created_at: new Date(T0 + 1000).toISOString(), content: "first reply" });
  fs.writeFileSync(transcriptPath, `${line1}\n${line2}\n`);
  let cursors;
  const fh = await fsp.open(transcriptPath, "a+");
  try {
    const st1 = await fh.stat();
    cursors = {
      version: 1,
      files: {
        [transcriptPath]: {
          inode: st1.ino,
          size: st1.size,
          mtimeMs: st1.mtimeMs,
          lastLine: 2,
          contextTokens: 3,
          previousContextTokens: 0,
          currentModel: "gemini-3.5-flash",
          lastPlannerModel: "gemini-3.5-flash",
        },
      },
    };
    await parseAntigravityIncremental({ sessionFiles: [transcriptPath], cursors, queuePath, source: "antigravity" });
    assert.equal(cursors.files[transcriptPath].usageSource, "estimated");

    // Append a new planner turn via the same descriptor (no TOCTOU race); it must be billed, never deferred forever.
    const line3 = JSON.stringify({ type: "USER_INPUT", created_at: new Date(T0 + 2000).toISOString(), content: "follow up question for billing" });
    const line4 = JSON.stringify({ type: "PLANNER_RESPONSE", created_at: new Date(T0 + 3000).toISOString(), content: "second reply text" });
    await fh.write(`${line3}\n${line4}\n`, null, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  const res = await parseAntigravityIncremental({ sessionFiles: [transcriptPath], cursors, queuePath, source: "antigravity" });
  assert.equal(res.eventsAggregated, 1);
  assert.ok(readQueueTotals(queuePath) > 0);
});

test("buildSessionAnalytics invalidates pre-upgrade signature without force and refreshes Claude custom-title", async (t) => {
  const home = mkTmp("tt-sa-sig-upgrade-");
  // Deliberately provide valid external *synthetic* roots before isolation.
  // HOME alone is insufficient when provider roots or Token Monitor are
  // explicitly configured. A narrow allowlist also protects newly supported
  // providers without maintaining a growing blacklist of path overrides.
  const external = mkTmp("tt-sa-title-external-fixture-");
  const externalCodex = path.join(external, "codex"), externalClaude = path.join(external, "claude");
  const codexSessions = path.join(externalCodex, "sessions", "2026", "12", "20");
  const externalProjects = path.join(externalClaude, "projects", "demo");
  fs.mkdirSync(codexSessions, { recursive: true });
  fs.mkdirSync(externalProjects, { recursive: true });
  fs.writeFileSync(path.join(codexSessions, "rollout-2026-12-20T01-00-00-external-id.jsonl"), [
    { timestamp: "2026-12-20T01:00:00Z", type: "session_meta", payload: { id: "external-codex", cwd: external } },
    { timestamp: "2026-12-20T01:01:00Z", type: "turn_context", payload: { model: "gpt-6" } },
    { timestamp: "2026-12-20T01:02:00Z", type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 9000, output_tokens: 1000 } } } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  fs.writeFileSync(path.join(externalProjects, "external.jsonl"), JSON.stringify({ type: "assistant",
    sessionId: "external-claude", timestamp: "2026-12-20T01:02:00Z", message: { id: "external-message",
      model: "claude-sonnet-4-5", usage: { input_tokens: 9000, output_tokens: 1000 } } }) + "\n");
  const externalTm = path.join(external, "tm.sqlite");
  const db = new DatabaseSync(externalTm);
  try {
    db.exec("CREATE TABLE sessions(session_key TEXT PRIMARY KEY, entry_json TEXT)");
    db.prepare("INSERT INTO sessions VALUES (?,?)").run("claude:sess-1", JSON.stringify({ sessionId: "sess-1",
      periods: { allTime: { inputTokens: 9000, outputTokens: 1000 } } }));
  } finally { db.close(); }

  const originalEnv = { ...process.env };
  t.after(() => {
    for (const name of Object.keys(process.env)) delete process.env[name];
    Object.assign(process.env, originalEnv);
    // A failed comparison must not print real environment values.
    assert.ok(Object.keys(process.env).length === Object.keys(originalEnv).length &&
      Object.keys(originalEnv).every(name => process.env[name] === originalEnv[name]), "restore environment exactly");
  });
  Object.assign(process.env, { CODEX_HOME: externalCodex, CLAUDE_CONFIG_DIR: externalClaude,
    TOKENTRACKER_TOKEN_MONITOR_DB: externalTm, TOKENTRACKER_DISABLE_TOKEN_MONITOR: "0",
    OPENCODE_HOME: external, XDG_DATA_HOME: external });
  const inheritedRuntimeKeys = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "NODE_PATH", "NODE_TEST_CONTEXT", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "TZ"]);
  for (const name of Object.keys(process.env)) {
    if (!inheritedRuntimeKeys.has(name.toUpperCase())) delete process.env[name];
  }
  Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"), TMPDIR: home, TMP: home, TEMP: home,
    CODEX_HOME: path.join(home, ".codex"), XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CONFIG_HOME: path.join(home, ".config"), XDG_STATE_HOME: path.join(home, ".local", "state"),
    XDG_CACHE_HOME: path.join(home, ".cache"), TOKENTRACKER_WSL_MODE: "native-only",
    TOKENTRACKER_DISABLE_TOKEN_MONITOR: "1" });
  assert.equal(os.homedir(), home, "the runtime home is the synthetic fixture");
  assert.equal(process.env.CODEX_HOME, path.join(home, ".codex"));
  assert.equal(process.env.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(process.env.TOKENTRACKER_TOKEN_MONITOR_DB, undefined);
  assert.equal(process.env.OPENCODE_HOME, undefined);
  const claudeDir = path.join(home, ".claude", "projects", "demo");
  fs.mkdirSync(claudeDir, { recursive: true });
  const claudeFile = path.join(claudeDir, "sess-1.jsonl");
  fs.writeFileSync(
    claudeFile,
    [
      { type: "ai-title", aiTitle: "Old Auto Title", sessionId: "sess-1", timestamp: "2026-12-20T01:00:00Z" },
      { type: "custom-title", customTitle: "New Manual Title", sessionId: "sess-1", timestamp: "2026-12-20T01:01:00Z" },
      {
        type: "assistant",
        sessionId: "sess-1",
        timestamp: "2026-12-20T01:02:00Z",
        message: { id: "m1", model: "claude-sonnet-4-5", usage: { input_tokens: 100, output_tokens: 20 } },
      },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n",
  );

  // First build writes the current AG and Claude-title revisions plus the independent gateway revision.
  const initialRows = await buildSessionAnalytics({ home, force: true, cacheTtlMs: 0 });
  assert.equal(initialRows.length, 1, "neither valid external synthetic provider root may be scanned");
  const claudeRow1 = initialRows.find((r) => r.source === "claude");
  assert.equal(claudeRow1?.title, "New Manual Title");
  assert.equal(claudeRow1?.total_tokens, 120, "the external Token Monitor totals must not replace fixture usage");

  // Simulate the pre-title-upgrade sidecar with the independent gateway revision intact.
  const trackerDir = path.join(home, ".tokentracker", "tracker");
  const sidecarPath = path.join(trackerDir, "session.queue.jsonl");
  const metaPath = `${sidecarPath}.meta.json`;
  const crypto = require("node:crypto");
  const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
  const staleRows = fs.readFileSync(sidecarPath, "utf8").trim().split("\n").map((l) => {
    const r = JSON.parse(l);
    if (r.source === "claude") r.title = "Old Auto Title";
    return JSON.stringify(r);
  }).join("\n") + "\n";
  fs.writeFileSync(sidecarPath, staleRows);
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  const currentSignature = meta.signature;
  meta.signature = String(currentSignature).replace(/\|ag:\d+\|ct:\d+(?=\|zg:|$)/, "");
  assert.notEqual(meta.signature, currentSignature, "fixture must really remove the old extractor/title signature");
  assert.match(meta.signature, /\|zg:/, "the unrelated gateway policy is still current");
  let downgradedFiles = 0;
  for (const value of Object.values(meta.files || {})) {
    if (!/\|ct:\d+$/.test(value?.stat_key || "")) continue;
    value.stat_key = value.stat_key.replace(/\|ct:\d+$/, "");
    downgradedFiles += 1;
  }
  assert.equal(downgradedFiles, 1, "fixture must also invalidate its Claude per-file stat key");
  meta.hashes.sidecar = sha(fs.readFileSync(sidecarPath));
  fs.writeFileSync(metaPath, JSON.stringify(meta));

  // Refresh without force=true (after TTL): must detect signature mismatch and refresh title!
  const refreshedRows = await buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 });
  assert.equal(refreshedRows.length, 1);
  const claudeRow2 = refreshedRows.find((r) => r.source === "claude");
  assert.equal(claudeRow2?.title, "New Manual Title");
  assert.equal(claudeRow2?.total_tokens, 120);
});
