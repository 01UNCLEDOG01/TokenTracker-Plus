const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const {
  readSqliteFirstValue,
  readSqliteJsonRows,
  readSqliteJsonRowsAsync,
  resetSqliteReaderWarningsForTests,
  resetSqliteBackendMemoForTests,
  detectSqliteBackend,
} = require("../src/lib/sqlite-reader");

function tempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-sqlite-reader-"));
  const dbPath = path.join(dir, "state.db");
  fs.writeFileSync(dbPath, "", "utf8");
  return dbPath;
}

test("readSqliteJsonRows uses sqlite3 CLI first", () => {
  const dbPath = tempDbPath();
  const rows = readSqliteJsonRows(dbPath, "SELECT 1 AS n", {
    execFileSync(cmd, args, options) {
      assert.equal(cmd, "sqlite3");
      assert.deepEqual(args, ["-json", dbPath, "SELECT 1 AS n"]);
      assert.equal(options.windowsHide, true);
      return JSON.stringify([{ n: 1 }]);
    },
    requireFn() {
      throw new Error("node:sqlite should not be used");
    },
  });

  assert.deepEqual(rows, [{ n: 1 }]);
});

test("readSqliteJsonRowsAsync hides the sqlite3 console window on Windows", async () => {
  const dbPath = tempDbPath();
  const rows = await readSqliteJsonRowsAsync(dbPath, "SELECT 3 AS n", {
    async execFile(cmd, args, options) {
      assert.equal(cmd, "sqlite3");
      assert.deepEqual(args, ["-json", dbPath, "SELECT 3 AS n"]);
      assert.equal(options.windowsHide, true);
      return { stdout: JSON.stringify([{ n: 3 }]) };
    },
    requireFn() {
      throw new Error("node:sqlite should not be used");
    },
  });

  assert.deepEqual(rows, [{ n: 3 }]);
});

test("readSqliteJsonRows spawns a missing sqlite3 CLI at most once per runner", () => {
  // 冷启动重建会话 sidecar 会做上千次 SQLite 读取；本机没有 sqlite3 CLI 时，
  // 每次读取都同步 spawn 一个不存在的程序，实测单次重建里 24.8s 全耗在这上面。
  // 后端记忆化后同一个执行器只应尝试一次，其余直接走 node:sqlite，行语义不变。
  resetSqliteBackendMemoForTests();
  const dbPath = tempDbPath();
  let spawns = 0;
  const options = {
    execFileSync() {
      spawns += 1;
      const err = new Error("spawn sqlite3 ENOENT");
      err.code = "ENOENT";
      throw err;
    },
    requireFn() {
      return {
        DatabaseSync: class {
          prepare() { return { all: () => [{ n: 7 }] }; }
          close() {}
        },
      };
    },
  };
  try {
    assert.deepEqual(readSqliteJsonRows(dbPath, "SELECT 7 AS n", options), [{ n: 7 }]);
    assert.deepEqual(readSqliteJsonRows(dbPath, "SELECT 7 AS n", options), [{ n: 7 }]);
    assert.deepEqual(readSqliteJsonRows(dbPath, "SELECT 7 AS n", options), [{ n: 7 }]);
    assert.equal(spawns, 1);
  } finally {
    resetSqliteBackendMemoForTests();
  }
});

test("readSqliteJsonRows falls back to node:sqlite when sqlite3 CLI fails", () => {
  const dbPath = tempDbPath();
  let closed = false;
  const rows = readSqliteJsonRows(dbPath, "SELECT 2 AS n", {
    execFileSync() {
      throw new Error("spawn sqlite3 ENOENT");
    },
    requireFn(name) {
      assert.equal(name, "node:sqlite");
      return {
        DatabaseSync: class FakeDatabaseSync {
          constructor(actualDbPath, options) {
            assert.equal(actualDbPath, dbPath);
            assert.deepEqual(options, { readOnly: true });
          }

          prepare(sql) {
            assert.equal(sql, "SELECT 2 AS n");
            return {
              all() {
                return [{ n: 2 }];
              },
            };
          }

          close() {
            closed = true;
          }
        },
      };
    },
  });

  assert.deepEqual(rows, [{ n: 2 }]);
  assert.equal(closed, true);
});

test("readSqliteJsonRows warns once when no sqlite reader works", () => {
  resetSqliteReaderWarningsForTests();
  const dbPath = tempDbPath();
  let stderr = "";
  const options = {
    label: "OpenCode",
    env: {},
    stderr: { write(chunk) { stderr += chunk; } },
    execFileSync() {
      throw new Error("spawn sqlite3 ENOENT");
    },
    requireFn() {
      throw new Error("No such built-in module: node:sqlite");
    },
  };

  assert.deepEqual(readSqliteJsonRows(dbPath, "SELECT 1", options), []);
  assert.deepEqual(readSqliteJsonRows(dbPath, "SELECT 1", options), []);

  const matches = stderr.match(/Cannot read OpenCode SQLite database/g) || [];
  assert.equal(matches.length, 1);
  assert.match(stderr, /Install sqlite3 CLI/);
  assert.match(stderr, /Node\.js 22\+/);
});

test("readSqliteJsonRows includes low-level errors in debug mode", () => {
  resetSqliteReaderWarningsForTests();
  const dbPath = tempDbPath();
  let stderr = "";

  readSqliteJsonRows(dbPath, "SELECT 1", {
    label: "Kiro CLI",
    env: { TOKENTRACKER_DEBUG: "1" },
    stderr: { write(chunk) { stderr += chunk; } },
    execFileSync() {
      throw new Error("spawn sqlite3 ENOENT");
    },
    requireFn() {
      throw new Error("No such built-in module: node:sqlite");
    },
  });

  assert.match(stderr, /sqlite3 CLI failed: spawn sqlite3 ENOENT/);
  assert.match(stderr, /node:sqlite failed: No such built-in module: node:sqlite/);
});

test("readSqliteJsonRows stays quiet for query/schema failures", () => {
  resetSqliteReaderWarningsForTests();
  const dbPath = tempDbPath();
  let stderr = "";

  const rows = readSqliteJsonRows(dbPath, "SELECT value FROM MissingTable", {
    label: "Cursor",
    env: { TOKENTRACKER_DEBUG: "1" },
    stderr: { write(chunk) { stderr += chunk; } },
    execFileSync() {
      throw new Error("Parse error: no such table: MissingTable");
    },
    requireFn() {
      throw new Error("no such table: MissingTable");
    },
  });

  assert.deepEqual(rows, []);
  assert.equal(stderr, "");
});

test("readSqliteFirstValue trims string values and closes node:sqlite DB", () => {
  const dbPath = tempDbPath();
  let closed = false;
  const value = readSqliteFirstValue(dbPath, "SELECT value FROM ItemTable", "value", {
    execFileSync() {
      throw new Error("spawn sqlite3 ENOENT");
    },
    requireFn() {
      return {
        DatabaseSync: class FakeDatabaseSync {
          prepare() {
            return {
              all() {
                return [{ value: " token\n" }];
              },
            };
          }

          close() {
            closed = true;
          }
        },
      };
    },
  });

  assert.equal(value, "token");
  assert.equal(closed, true);
});

test("detectSqliteBackend reports cli-only, node-only, both and none", () => {
  const cliOk = () => ({ status: 0 });
  const cliMissing = () => {
    throw new Error("spawn sqlite3 ENOENT");
  };
  const nodeOk = () => ({ DatabaseSync: function DatabaseSync() {} });
  const nodeMissing = () => {
    throw new Error("no such built-in module 'node:sqlite'");
  };

  let result = detectSqliteBackend({ spawnSync: cliOk, requireFn: nodeMissing });
  assert.deepEqual(
    { available: result.available, sqlite3_cli: result.sqlite3_cli, node_sqlite: result.node_sqlite, backend: result.backend },
    { available: true, sqlite3_cli: true, node_sqlite: false, backend: "sqlite3-cli" },
  );

  result = detectSqliteBackend({ spawnSync: cliMissing, requireFn: nodeOk });
  assert.deepEqual(
    { available: result.available, sqlite3_cli: result.sqlite3_cli, node_sqlite: result.node_sqlite },
    { available: true, sqlite3_cli: false, node_sqlite: true },
  );
  assert.match(result.backend, /^node:sqlite/);

  result = detectSqliteBackend({ spawnSync: cliOk, requireFn: nodeOk });
  assert.deepEqual(
    { available: result.available, backend: result.backend },
    { available: true, backend: "sqlite3-cli + node:sqlite" },
  );

  result = detectSqliteBackend({ spawnSync: cliMissing, requireFn: nodeMissing });
  assert.deepEqual(
    { available: result.available, backend: result.backend },
    { available: false, backend: "none" },
  );
  assert.equal(result.node_version, process.versions.node);
});
