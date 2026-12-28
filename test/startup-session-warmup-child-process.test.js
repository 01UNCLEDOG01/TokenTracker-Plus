const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const repoRoot = path.join(__dirname, "..");

function read(relPath) {
  return fs.readFileSync(path.join(repoRoot, relPath), "utf8");
}

test("serve.js warms session analytics in a child process, not on the server event loop", () => {
  const serve = read("src/commands/serve.js");
  const sessions = read("src/commands/sessions.js");

  // 2026-12-01: after a silent install the in-process warmup ran 109s
  // (windows-host.log 05:55:00-05:56:38). It blocked the server event loop and
  // the dashboard's first account-view fan-out blew its 12s budget at the same
  // millisecond (05:55:36.403-.407). The warmup must stay out of this process.
  assert.match(serve, /cp\.spawn\(/, "serve.js should spawn the warmup");
  assert.match(
    serve,
    /"sessions",\s*"--warm"/,
    "the warmup child should run the sidecar-only sessions command",
  );
  assert.match(serve, /stdio:\s*"ignore"/, "the warmup child must not pipe output");
  assert.doesNotMatch(
    serve,
    /require\("\.\.\/lib\/session-analytics"\)/,
    "serve.js must not build session analytics in-process",
  );

  // --warm stops after rebuilding the on-disk sidecar; the summary/CSV and the
  // git-outcome scan are wasted work in the child.
  assert.match(sessions, /if \(args\.includes\("--warm"\)\) return;/);
  assert.match(
    sessions,
    /buildSessionAnalytics\(\{ force: args\.includes\("--refresh"\) \}\)[\s\S]*--warm/,
    "the sidecar rebuild must happen before the --warm early return",
  );
});

test("local-api yields session rebuilds to the warmup child instead of blocking the event loop", () => {
  const serve = read("src/commands/serve.js");
  const localApi = read("src/lib/local-api.js");

  assert.match(
    serve,
    /process\.env\.TOKENTRACKER_SESSIONS_WARMING = "1"/,
    "serve.js must mark the warmup window for local-api",
  );
  assert.match(
    serve,
    /delete process\.env\.TOKENTRACKER_SESSIONS_WARMING/,
    "the warmup marker must be cleared when the child exits or times out",
  );
  assert.match(localApi, /function sessionsWarmupInFlight\(\)/);
  assert.match(
    localApi,
    /process\.env\.TOKENTRACKER_SESSIONS_WARMING === "1"/,
  );
  // The achievements first paint used to kick an in-process build while the
  // child was already scanning; that duplicated the ~100s work and blocked the
  // account-view proxy again.
  assert.match(
    localApi,
    /const refreshSessionsInBackground = \(\) => \{\s*if \(sessionsWarmupInFlight\(\)\) return;/,
  );
  // Explicit session reads fall back to the stored sidecar during the window.
  // 2026-12-04: that fallback is streamed. readSessionSidecar() is one
  // fs.readFileSync of the whole ~55MB sidecar plus a JSON.parse per line — it
  // measured 4.3s of blocked event loop, longer than one host health probe's
  // 3s deadline. Guard both halves: the
  // streamed reader is the one used, and no warm-window branch may go back to
  // the synchronous read.
  assert.match(
    localApi,
    /sessionsWarmupInFlight\(\)\s*\?\s*await readSessionSidecarRows/,
    "the warm-window fallback must stream the sidecar",
  );
  assert.doesNotMatch(
    localApi,
    /\?\s*readSessionSidecar\(/,
    "no warm-window branch may read the sidecar synchronously",
  );
});

test("request-time session analytics uses asynchronous sidecar reads outside warmup", () => {
  const analytics = read("src/lib/session-analytics.js");
  const localApi = read("src/lib/local-api.js");
  const build = analytics.slice(
    analytics.indexOf("async function buildSessionAnalyticsInternal("),
    analytics.indexOf("module.exports ="),
  );
  assert.match(build, /return\s+projectZcodeGatewayRows\(\s*await\s+readSidecarAsync\(sidecarPath\),\s*gatewayPolicy\)/,
    "guard the asynchronous cache-hit path and its required gateway proof projection");
  assert.doesNotMatch(build, /\breadSidecar\s*\(/, "cache hits and rebuilds must avoid synchronous reads");
  assert.doesNotMatch(localApi, /\breadSessionSidecar\s*\(\s*[^)\s]/, "HTTP handlers must avoid the CLI reader");
});
