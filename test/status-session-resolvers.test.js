"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const TRACKER = path.resolve(__dirname, "..", "bin", "tracker.js");
const UNRELATED_ENV_KEYS = [
  "TOKENTRACKER_JUNIE_HOME",
  "TOKENTRACKER_OPENCODE_REVIEW_HOME",
  "TOKENTRACKER_AMP_HOME",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "TOKENTRACKER_ACODE_HOME",
  "TOKENTRACKER_TRAE_CN_HOME",
];

const PROVIDERS = [
  {
    name: "Junie",
    envKey: "TOKENTRACKER_JUNIE_HOME",
    dir: (home) => path.join(home, ".junie", "sessions"),
    createValid: async (root) => {
      const session = path.join(root, "session-1");
      await fs.mkdir(session, { recursive: true });
      await fs.writeFile(path.join(session, "events.jsonl"), "{}\n", "utf8");
    },
    one: /- Junie: passive reader \(1 session jsonl file found\)/,
    zero: /- Junie: passive reader \(0 session jsonl files found\)/,
  },
  {
    name: "OpenCodeReview",
    envKey: "TOKENTRACKER_OPENCODE_REVIEW_HOME",
    dir: (home) => path.join(home, ".opencodereview", "sessions"),
    createValid: async (root) => {
      const repo = path.join(root, "repo-1");
      await fs.mkdir(repo, { recursive: true });
      await fs.writeFile(path.join(repo, "s1.jsonl"), "{}\n", "utf8");
    },
    one: /- OpenCodeReview: passive reader \(1 session jsonl file found\)/,
    zero: /- OpenCodeReview: passive reader \(0 session jsonl files found\)/,
  },
  {
    name: "Amp",
    envKey: "TOKENTRACKER_AMP_HOME",
    dir: (home) => path.join(home, ".local", "share", "amp", "threads"),
    createValid: async (root) => {
      await fs.mkdir(root, { recursive: true });
      await fs.writeFile(path.join(root, "thread-1.json"), JSON.stringify({ id: "thread-1" }), "utf8");
    },
    one: /- Amp: passive reader \(1 thread file found\)/,
    zero: /- Amp: passive reader \(0 thread files found\)/,
  },
];

async function makeFixture(t, prefix = "tt-status-resolver-") {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fsSync.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const home = path.join(tmp, "Home With Spaces");
  const trackerHome = path.join(tmp, "Tracker Home");
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(path.join(trackerHome, "tracker"), { recursive: true });
  return { tmp, home, trackerHome };
}

function runStatus(fixture, args = [], extraEnv = {}) {
  const env = {
    ...process.env,
    HOME: fixture.home,
    USERPROFILE: fixture.home,
    APPDATA: path.join(fixture.home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(fixture.home, "AppData", "Local"),
    XDG_DATA_HOME: path.join(fixture.home, ".local", "share"),
    TOKENTRACKER_HOME: fixture.trackerHome,
    TOKENTRACKER_WSL_MODE: "native-only",
    ...extraEnv,
  };
  for (const key of UNRELATED_ENV_KEYS) {
    if (!(key in extraEnv)) delete env[key];
  }
  return spawnSync(process.execPath, [TRACKER, "status", ...args], {
    encoding: "utf8",
    timeout: 30_000,
    env,
    windowsHide: true,
  });
}

function assertJsonExitZero(res, label) {
  assert.equal(res.status, 0, `${label}: exit=${res.status} stderr=${res.stderr}`);
  const parsed = JSON.parse(res.stdout);
  for (const key of ["version", "generated_at", "queue", "hooks", "providers", "copilot", "subscriptions"]) {
    assert.ok(key in parsed, `${label}: missing status JSON key ${key}`);
  }
  return parsed;
}

test("not-installed providers keep real status --json exit 0 and existing summary shape", async (t) => {
  const fixture = await makeFixture(t);
  assertJsonExitZero(runStatus(fixture, ["--json"]), "no providers");
});

test("empty Junie/OpenCodeReview/Amp directories no longer crash human or JSON status", async (t) => {
  const fixture = await makeFixture(t);
  for (const provider of PROVIDERS) await fs.mkdir(provider.dir(fixture.home), { recursive: true });

  const human = runStatus(fixture);
  assert.equal(human.status, 0, `empty human: ${human.stderr}`);
  for (const provider of PROVIDERS) {
    assert.match(human.stdout, provider.zero, `${provider.name} zero line`);
  }
  assert.doesNotMatch(human.stderr, /TypeError/);

  assertJsonExitZero(runStatus(fixture, ["--json"]), "empty --json");
});

test("valid data for all three providers is counted with existing human contract", async (t) => {
  const fixture = await makeFixture(t);
  for (const provider of PROVIDERS) await provider.createValid(provider.dir(fixture.home));

  const human = runStatus(fixture);
  assert.equal(human.status, 0, `valid human: ${human.stderr}`);
  for (const provider of PROVIDERS) {
    assert.match(human.stdout, provider.one, `${provider.name} one-file line`);
  }
});

test("unreadable provider roots degrade to zero files instead of TypeError", async (t) => {
  const fixture = await makeFixture(t);
  for (const provider of PROVIDERS) {
    const target = provider.dir(fixture.home);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, "not a directory\n", "utf8");
  }

  const human = runStatus(fixture);
  assert.equal(human.status, 0, `read failure human: ${human.stderr}`);
  for (const provider of PROVIDERS) {
    assert.match(human.stdout, provider.zero, `${provider.name} zero line on read failure`);
  }
  assert.doesNotMatch(human.stderr, /TypeError/);
});

test("env overrides with spaces count real files across Windows/macOS path boundaries", async (t) => {
  const fixture = await makeFixture(t);
  const extraEnv = {};
  for (const provider of PROVIDERS) {
    const override = path.join(fixture.tmp, `${provider.name} Custom Root With Spaces`);
    await provider.createValid(override);
    extraEnv[provider.envKey] = override;
  }

  const human = runStatus(fixture, [], extraEnv);
  assert.equal(human.status, 0, `env override human: ${human.stderr}`);
  for (const provider of PROVIDERS) {
    assert.match(human.stdout, provider.one, `${provider.name} env override line`);
  }
});

