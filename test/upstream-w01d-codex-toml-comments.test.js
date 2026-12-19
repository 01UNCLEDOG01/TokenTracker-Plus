"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { readNotify, upsertNotify } = require("../src/lib/codex-config");

function tmpDir(prefix = "tt-w01d-codex-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeConfig(lines) {
  const dir = tmpDir();
  const configPath = path.join(dir, "config.toml");
  fs.writeFileSync(configPath, lines.join("\n"), "utf8");
  return { dir, configPath };
}

test("W01-D: multi-line notify array ignores quotes and brackets inside TOML comments (TT #1302)", async () => {
  const { configPath } = writeConfig([
    'model = "gpt-5.3-codex"',
    "notify = [ # opening comment with ] and \"",
    '  "python3", # the user\'s hook runner',
    '  "/home/me/hook.py", # first array item is argv[0] ]',
    "  # standalone comment: ' \" ] [",
    '  "echo #hash",',
    '  "say \\"hi\\"",',
    "] # closing comment with ' and ]",
    "",
    "[tui]",
    "notifications = true",
    "",
  ]);

  assert.deepEqual(await readNotify(configPath), [
    "python3",
    "/home/me/hook.py",
    "echo #hash",
    'say "hi"',
  ]);
});

test("W01-D: upsertNotify replaces a commented notify block without corrupting surrounding config", async () => {
  const { dir, configPath } = writeConfig([
    'model = "gpt-5.3-codex"',
    "# keep this top-level comment",
    "notify = [",
    '  "python3", # the user\'s hook runner',
    '  "/home/me/hook.py", # argv[0] ] and "[",',
    "]",
    'personality = "pragmatic"',
    "",
    "[tui]",
    "notifications = true",
    "",
  ]);
  const notifyOriginalPath = path.join(dir, "codex_notify_original.json");
  const notifyCmd = ["node", "/tmp/tokentracker/notify.cjs"];

  await upsertNotify({
    configPath,
    notifyCmd,
    notifyOriginalPath,
    configLabel: "Codex config",
  });

  assert.equal(
    fs.readFileSync(configPath, "utf8"),
    [
      'model = "gpt-5.3-codex"',
      "# keep this top-level comment",
      'notify = ["node", "/tmp/tokentracker/notify.cjs"]',
      'personality = "pragmatic"',
      "",
      "[tui]",
      "notifications = true",
      "",
    ].join("\n"),
  );
  const saved = JSON.parse(fs.readFileSync(notifyOriginalPath, "utf8"));
  assert.deepEqual(saved.notify, ["python3", "/home/me/hook.py"]);
});

test("W01-D: # inside quoted strings is data, not a comment", async () => {
  const { configPath } = writeConfig([
    "notify = [",
    '  "echo #not-a-comment", # real comment',
    "  'literal # still data', # apostrophe in this comment",
    '  "hash in quote \\"#\\" stays",',
    '  "escaped quote before comment \\" # \\"", # comment with \' and ]',
    "]",
    "",
  ]);

  assert.deepEqual(await readNotify(configPath), [
    "echo #not-a-comment",
    "literal # still data",
    'hash in quote "#" stays',
    'escaped quote before comment " # "',
  ]);
});

test("W01-D: malformed or unterminated commented arrays are still rejected", async () => {
  const dir = tmpDir();
  const cases = [
    'notify = [\n  "a", # ]\n  "b"\n',
    'notify = [\n  "a", # \'\n',
    'notify = [\n  "a" # missing comma ]\n  "b"\n]\n',
    'notify = ["a"] trailing # ]\n',
    'notify = ["a", # comment\n  1]\n',
  ];

  for (let i = 0; i < cases.length; i++) {
    const configPath = path.join(dir, `bad-${i}.toml`);
    fs.writeFileSync(configPath, cases[i], "utf8");
    assert.equal(await readNotify(configPath), null, cases[i]);
  }
});