"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { parseOpencodeDbIncremental } = require("../src/lib/rollout");
const { readQueueData } = require("../src/lib/local-api");

function message(id, sessionID, completed, input = 20, output = 10) {
  const created = 1796840000000;
  return {
    id,
    sessionID,
    timeUpdated: completed,
    data: {
      id,
      sessionID,
      modelID: "spark-x2.6-low",
      providerID: "official",
      time: { created, completed },
      tokens: { input, output, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  };
}

function totals(input = 20, output = 10) {
  return {
    input_tokens: input,
    output_tokens: output,
    reasoning_output_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    total_tokens: input + output,
  };
}

function queuedInputTokens(queuePath) {
  if (!fs.existsSync(queuePath)) return 0;
  return fs.readFileSync(queuePath, "utf8")
    .split("\n")
    .filter(Boolean)
    .reduce((sum, line) => {
      try {
        const row = JSON.parse(line);
        return sum + Number(row.input_tokens || 0);
      } catch {
        return sum;
      }
    }, 0);
}

async function run({ seedLegacyIndex }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-loomy-dedupe-"));
  const queuePath = path.join(dir, "queue.jsonl");
  const cursors = {};
  if (seedLegacyIndex) {
    // 老 loomy 库已计过 s1|m1；新库迁移后 id/sessionID 相同但 completed 不同。
    cursors.loomySqlite = { messages: { "s1|m1": { lastTotals: totals() } } };
  }
  const result = await parseOpencodeDbIncremental({
    dbMessages: [message("m1", "s1", 1796840005000)],
    dbCursor: null,
    dbPath: path.join(dir, "loomy.sqlite"),
    cursors,
    queuePath,
    projectQueuePath: "",
    source: "loomy",
    cursorKey: "loomySqlite",
  });
  const input = queuedInputTokens(queuePath);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  return { result, input };
}

test("新库迁移的历史消息若已在老 loomy 索引中，不再重复计入 token", async () => {
  const seeded = await run({ seedLegacyIndex: true });
  assert.equal(seeded.input, 0, "已存在的消息 delta 为零，不应再入队 token");
});

test("没有旧索引时同样消息正常计入（对照组）", async () => {
  const fresh = await run({ seedLegacyIndex: false });
  assert.equal(fresh.input, 20);
});
