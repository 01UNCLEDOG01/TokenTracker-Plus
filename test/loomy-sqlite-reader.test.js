"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require("node:sqlite"));
} catch {
  // Node 20 及更早版本没有 node:sqlite；这些用例在无该模块时跳过。
}
const suite = DatabaseSync ? test : test.skip;
// 套件内必须 await 父回调的 t.test()；Node 22 会把未等待的子测试判为 cancelledByParent。

const {
  CURSOR_VERSION,
  resolveLoomySqlitePaths,
  readLoomySqliteMessagesIncremental,
  mergeLoomyDedupeIndex,
} = require("../src/lib/loomy-sqlite");

// 全部用 db.exec（语句会立即结束），不留下 prepared statement 句柄，
// 否则 Windows 上临时目录删不掉。
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-loomy-sqlite-"));
  const dbPath = path.join(dir, "loomy.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE runs (id TEXT PRIMARY KEY, config_json TEXT)");
  db.exec("CREATE TABLE messages (id TEXT PRIMARY KEY, run_id TEXT, created_at INTEGER, usage_json TEXT)");
  db.exec(
    `INSERT INTO runs VALUES ('run-1', '${JSON.stringify({ defaults: { modelSelection: { providerId: "official", modelId: "spark-x2.6-low" } } })}')`,
  );
  return { dir, dbPath, db };
}

function addMessage(db, id, usage, createdAt = 1796840000000, raw = null) {
  const json = raw !== null ? `'${raw.replace(/'/g, "''")}'` : (usage === null ? "NULL" : `'${JSON.stringify(usage).replace(/'/g, "''")}'`);
  db.exec(`INSERT INTO messages VALUES ('${id}', 'run-1', ${createdAt}, ${json})`);
}

function cleanup(dir, db) {
  try { db.close(); } catch {}
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
}

test("合并老 loomy 去重索引，同名新键以新库为准，老游标不被改写", () => {
  const cursors = {
    loomy: { messages: { "s1|m1": { lastTotals: { input_tokens: 10 } }, "s1|m2": { lastTotals: { input_tokens: 20 } } }, dbCursor: { old: true } },
    loomySqlite: { messages: { "s1|m1": { lastTotals: { input_tokens: 99 } } }, dbCursor: { sqlite: true } },
  };
  const legacySnapshot = JSON.stringify(cursors.loomy);
  mergeLoomyDedupeIndex(cursors);
  assert.deepEqual(Object.keys(cursors.loomySqlite.messages).sort(), ["s1|m1", "s1|m2"]);
  assert.equal(cursors.loomySqlite.messages["s1|m1"].lastTotals.input_tokens, 99);
  assert.equal(cursors.loomySqlite.dbCursor.sqlite, true);
  assert.equal(JSON.stringify(cursors.loomy), legacySnapshot);
});

suite("Loomy 新版 SQLite 路径解析与老库分开", async (t) => {
  await t.test("LOOMY_SQLITE 显式文件优先，目录则补 loomy.sqlite", () => {
    const { dir, dbPath, db } = fixture();
    try {
      assert.deepEqual(resolveLoomySqlitePaths({ env: { LOOMY_SQLITE: dbPath }, home: path.join(dir, "none") }), [dbPath]);
      assert.deepEqual(resolveLoomySqlitePaths({ env: { LOOMY_DATA: dir }, home: path.join(dir, "none") }), [dbPath]);
    } finally {
      cleanup(dir, db);
    }
  });
});

suite("Loomy usage_json 归一与增量游标", async (t) => {
  await t.test("inputTokens 含 cacheRead 时不双计，reasoning 不臆造", () => {
    const { dir, dbPath, db } = fixture();
    try {
      addMessage(db, "m1", { inputTokens: 100, outputTokens: 20, cacheReadTokens: 80, cacheWriteTokens: 0, totalTokens: 120 });
      const read = readLoomySqliteMessagesIncremental(dbPath);
      assert.equal(read.messages.length, 1);
      const t = read.messages[0].data.tokens;
      assert.equal(t.input, 20);
      assert.equal(t.output, 20);
      assert.equal(t.cache.read, 80);
      assert.equal(t.cache.write, 0);
      assert.equal(t.reasoning, 0);
      assert.equal(read.messages[0].data.modelID, "spark-x2.6-low");
    } finally {
      cleanup(dir, db);
    }
  });

  await t.test("usage_json 为 null / 损坏的行跳过；旧行 UPDATE 后仍能在增量里读到", () => {
    const { dir, dbPath, db } = fixture();
    try {
      addMessage(db, "m1", null);
      addMessage(db, "m2", { inputTokens: 10, outputTokens: 5 });
      addMessage(db, "m3", null, 1796840000001, "{bad json");
      const first = readLoomySqliteMessagesIncremental(dbPath);
      assert.deepEqual(first.messages.map((m) => m.id), ["m2"]);
      assert.equal(first.cursor.version, CURSOR_VERSION);

      db.exec("UPDATE messages SET usage_json = '{\"inputTokens\":12,\"outputTokens\":4,\"cacheReadTokens\":0}' WHERE id = 'm1'");
      addMessage(db, "m4", { inputTokens: 7, outputTokens: 3 }, 1796840000002);
      const second = readLoomySqliteMessagesIncremental(dbPath, first.cursor);
      // 尾部回扫会重读 m2（已计过）；靠下游消息键/指纹去重吸收，不丢新行即可。
      assert.deepEqual(second.messages.map((m) => m.id), ["m1", "m2", "m4"]);
    } finally {
      cleanup(dir, db);
    }
  });

  await t.test("identity 不匹配（库被重建）时全量重放，靠下游指纹去重", () => {
    const { dir, dbPath, db } = fixture();
    try {
      addMessage(db, "m1", { inputTokens: 10, outputTokens: 1 });
      const first = readLoomySqliteMessagesIncremental(dbPath);
      assert.equal(first.messages.length, 1);
      const replay = readLoomySqliteMessagesIncremental(dbPath, {
        version: CURSOR_VERSION,
        identity: "old-database-identity",
        read: { maxRowId: 999, anchor: "old:anchor" },
      });
      assert.deepEqual(replay.messages.map((m) => m.id), ["m1"]);
    } finally {
      cleanup(dir, db);
    }
  });
});
