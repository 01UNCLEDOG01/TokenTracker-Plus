"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { resolveTeleagentDbPaths } = require("../src/lib/teleagent-paths");

// One temp `<home>/.local/share/TeleAgent/users/<id>/teleagent.db` per account.
function makeLayout(accounts) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "teleagent-paths-"));
  const home = path.join(root, "user");
  fs.mkdirSync(home, { recursive: true });
  const expected = [];
  for (const id of accounts) {
    const dbPath = path.join(home, ".local", "share", "TeleAgent", "users", id, "teleagent.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(dbPath, "sqlite");
    expected.push(dbPath);
  }
  return { root, home, expected };
}

test("discovers every TeleAgent account database under the XDG data root", (t) => {
  const { root, home, expected } = makeLayout(["v1_public_111", "v1_public_222"]);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const found = resolveTeleagentDbPaths({ env: {}, home });
  assert.deepEqual([...found].sort(), [...expected].sort());
});

test("TELEAGENT_HOME accepts the data root, users dir, a user dir, or the db file", (t) => {
  const { root, expected } = makeLayout(["inst1"]);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dbPath = expected[0];
  const dataRoot = path.join(root, "user", ".local", "share", "TeleAgent");
  const usersDir = path.join(dataRoot, "users");
  const userDir = path.join(usersDir, "inst1");
  for (const candidate of [dataRoot, usersDir, userDir, dbPath]) {
    const found = resolveTeleagentDbPaths({ env: { TELEAGENT_HOME: candidate }, home: path.join(root, "nowhere") });
    assert.deepEqual(found, [dbPath], `TELEAGENT_HOME=${candidate}`);
  }
});

test("missing database files are dropped and duplicates collapse", (t) => {
  const { root, home, expected } = makeLayout(["onlyone"]);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // An account directory with no database must not be reported.
  fs.mkdirSync(path.join(home, ".local", "share", "TeleAgent", "users", "empty"), { recursive: true });
  const found = resolveTeleagentDbPaths({ env: { TELEAGENT_HOME: expected[0] }, home });
  assert.deepEqual(found, [expected[0]]);
});

test("a home without a TeleAgent data tree yields nothing", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "teleagent-none-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "user");
  fs.mkdirSync(home, { recursive: true });
  assert.deepEqual(resolveTeleagentDbPaths({ env: {}, home }), []);
});