"use strict";

const assert = require("node:assert/strict");
const cp = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  runCommand,
  isCommandCircuitOpen,
  getCommandRunnerStats,
  shutdownCommandRunner,
  resetCommandRunnerState,
} = require("../src/lib/command-runner");
const { fetchTeleagentLimits, clearOsCryptKeyCache } = require("../src/lib/teleagent-limits");
const { acquireTraeReadGuard } = require("../src/lib/trae-read-guard");

function makeFakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.killedSignals = [];
  child.unrefCalled = false;
  child.stdout = Object.assign(new EventEmitter(), {
    destroyed: false,
    setEncoding() {},
    destroy() { this.destroyed = true; },
  });
  child.stderr = Object.assign(new EventEmitter(), {
    destroyed: false,
    setEncoding() {},
    destroy() { this.destroyed = true; },
  });
  child.stdin = Object.assign(new EventEmitter(), {
    destroyed: false,
    end() {},
    destroy() { this.destroyed = true; },
  });
  child.kill = (sig) => {
    child.killedSignals.push(sig);
    return true;
  };
  child.unref = () => { child.unrefCalled = true; };
  return child;
}

function createMulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test.beforeEach(() => {
  resetCommandRunnerState();
});

test.afterEach(() => {
  resetCommandRunnerState();
});

test("normal exit and non-zero exit clean active registry without opening circuit", async (t) => {
  let nextPid = 1000;
  t.mock.method(cp, "spawn", (_cmd, args) => {
    const child = makeFakeChild(nextPid++);
    const code = args.includes("fail") ? 1 : 0;
    queueMicrotask(() => {
      child.stdout.emit("data", "ok");
      child.emit("exit", code);
      child.emit("close", code);
    });
    return child;
  });

  const okRes = await runCommand(null, "powershell.exe", ["ok"], { timeout: 500 });
  const failRes = await runCommand(null, "powershell.exe", ["fail"], { timeout: 500 });
  assert.equal(okRes.status, 0);
  assert.equal(failRes.status, 1);
  assert.equal(isCommandCircuitOpen("powershell.exe"), false);

  const stats = getCommandRunnerStats();
  assert.equal(stats.activeChildren, 0);
  assert.equal(stats.commands["powershell.exe"].unreaped, 0);
  assert.equal(stats.commands["powershell.exe"].timeoutStreak, 0);
  assert.equal(stats.commands["powershell.exe"].inFlight, 0);
});

test("spawn throw returns error and leaves no leaked registry state", async (t) => {
  t.mock.method(cp, "spawn", () => {
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  });
  const res = await runCommand(null, "missing-bin.exe", [], { timeout: 200 });
  assert.equal(res.status, null);
  assert.equal(res.error.code, "ENOENT");
  assert.equal(getCommandRunnerStats().activeChildren, 0);
});

test("unreaped hung children trip circuit breaker, destroy stdio, and auto-recover on late exit", async (t) => {
  const children = [];
  t.mock.method(cp, "spawn", () => {
    const child = makeFakeChild(2000 + children.length);
    children.push(child);
    return child; // never emits exit/close until manually triggered
  });

  for (let i = 0; i < 6; i += 1) {
    const res = await runCommand(null, "powershell.exe", ["-Command", "hang"], {
      timeout: 15,
      hardKillGraceMs: 15,
      maxUnreaped: 2,
    });
    if (i < 2) {
      assert.equal(res.error.code, "ETIMEDOUT");
    } else {
      assert.equal(res.error.code, "ECOMMAND_CIRCUIT_OPEN");
      assert.equal(res.error.circuitState, "unreaped");
    }
  }

  assert.equal(children.length, 2, "must stop spawning once maxUnreaped is reached");
  assert.equal(isCommandCircuitOpen("powershell.exe"), true);
  assert.equal(isCommandCircuitOpen("node.exe"), false, "other command families stay open");
  for (const child of children) {
    assert.ok(child.killedSignals.includes("SIGTERM"));
    assert.ok(child.killedSignals.includes("SIGKILL"));
    assert.equal(child.stdout.destroyed, true);
    assert.equal(child.stderr.destroyed, true);
    assert.equal(child.unrefCalled, true);
  }

  // Simulate kernel finally reaping the stuck processes
  for (const child of children) {
    child.emit("exit", 1);
    child.emit("close", 1);
  }
  assert.equal(getCommandRunnerStats().commands["powershell.exe"].unreaped, 0);
  assert.equal(isCommandCircuitOpen("powershell.exe"), false);
});

test("consecutive timeouts that do exit trigger exponential cooldown backoff and half-open recovery", async (t) => {
  let fakeNow = 1_000_000;
  let shouldHang = true;
  let spawns = 0;
  t.mock.method(cp, "spawn", () => {
    spawns += 1;
    const child = makeFakeChild(3000 + spawns);
    child.kill = () => {
      if (shouldHang) {
        queueMicrotask(() => {
          child.emit("exit", null);
          child.emit("close", null);
        });
      }
      return true;
    };
    if (!shouldHang) {
      queueMicrotask(() => {
        child.stdout.emit("data", "recovered");
        child.emit("exit", 0);
        child.emit("close", 0);
      });
    }
    return child;
  });

  const opts = {
    timeout: 10,
    hardKillGraceMs: 10,
    timeoutThreshold: 3,
    baseCooldownMs: 1000,
    maxCooldownMs: 8000,
    now: () => fakeNow,
  };

  for (let i = 0; i < 3; i += 1) {
    const r = await runCommand(null, "powershell.exe", ["slow"], opts);
    assert.equal(r.error.code, "ETIMEDOUT");
  }
  assert.equal(spawns, 3);
  const blocked = await runCommand(null, "powershell.exe", ["slow"], opts);
  assert.equal(blocked.error.code, "ECOMMAND_CIRCUIT_OPEN");
  assert.equal(blocked.error.circuitState, "open");
  assert.equal(spawns, 3);

  // Advance past cooldown; single half-open probe succeeds and clears streak
  fakeNow += 1500;
  shouldHang = false;
  const probe = await runCommand(null, "powershell.exe", ["slow"], opts);
  assert.equal(probe.status, 0);
  assert.equal(probe.stdout, "recovered");
  assert.equal(spawns, 4);
  assert.equal(getCommandRunnerStats().commands["powershell.exe"].timeoutStreak, 0);
  assert.equal(isCommandCircuitOpen("powershell.exe", { now: fakeNow }), false);
});

test("dedupeKey coalesces concurrent callers and handles partial vs full AbortSignal cancellation", async (t) => {
  const children = [];
  t.mock.method(cp, "spawn", () => {
    const child = makeFakeChild(4000 + children.length);
    children.push(child);
    return child;
  });

  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = runCommand(null, "powershell.exe", ["q"], { dedupeKey: "same-op", signal: c1.signal, timeout: 500 });
  const p2 = runCommand(null, "powershell.exe", ["q"], { dedupeKey: "same-op", signal: c2.signal, timeout: 500 });
  assert.equal(children.length, 1, "concurrent calls with same dedupeKey must share one spawn");

  // Aborting one waiter must NOT abort the shared child for the other waiter
  c1.abort();
  const r1 = await p1;
  assert.equal(r1.error.name, "AbortError");
  assert.equal(children[0].killedSignals.length, 0);

  // Resolve the child cleanly for waiter 2
  children[0].stdout.emit("data", "shared-result");
  children[0].emit("exit", 0);
  children[0].emit("close", 0);
  const r2 = await p2;
  assert.equal(r2.status, 0);
  assert.equal(r2.stdout, "shared-result");

  // Aborting ALL waiters MUST abort the underlying child
  const c3 = new AbortController();
  const c4 = new AbortController();
  const p3 = runCommand(null, "powershell.exe", ["q2"], { dedupeKey: "same-op-2", signal: c3.signal, timeout: 500, hardKillGraceMs: 15 });
  const p4 = runCommand(null, "powershell.exe", ["q2"], { dedupeKey: "same-op-2", signal: c4.signal, timeout: 500, hardKillGraceMs: 15 });
  assert.equal(children.length, 2);
  c3.abort();
  c4.abort();
  const [r3, r4] = await Promise.all([p3, p4]);
  assert.equal(r3.error.name, "AbortError");
  assert.equal(r4.error.name, "AbortError");
  assert.ok(children[1].killedSignals.includes("SIGTERM"));
});

test("maxConcurrent rejects excess concurrent spawns without queuing unboundedly", async (t) => {
  const children = [];
  t.mock.method(cp, "spawn", () => {
    const child = makeFakeChild(5000 + children.length);
    children.push(child);
    return child;
  });

  const p1 = runCommand(null, "powershell.exe", ["1"], { maxConcurrent: 2, timeout: 500 });
  const p2 = runCommand(null, "powershell.exe", ["2"], { maxConcurrent: 2, timeout: 500 });
  const p3 = await runCommand(null, "powershell.exe", ["3"], { maxConcurrent: 2, timeout: 500 });
  assert.equal(children.length, 2);
  assert.equal(p3.error.code, "ECOMMAND_CONCURRENCY_LIMIT");

  for (const child of children) {
    child.emit("exit", 0);
    child.emit("close", 0);
  }
  await Promise.all([p1, p2]);
  assert.equal(getCommandRunnerStats().commands["powershell.exe"].inFlight, 0);
});

test("runCommand defaults windowsHide: true on win32 and shutdownCommandRunner cleans active children", async (t) => {
  const seenOpts = [];
  const children = [];
  t.mock.method(cp, "spawn", (_cmd, _args, opts) => {
    seenOpts.push(opts);
    const child = makeFakeChild(6000 + children.length);
    children.push(child);
    return child;
  });

  const p = runCommand(null, "powershell.exe", ["stay"], { platform: "win32", timeout: 10_000 });
  assert.equal(seenOpts[0].windowsHide, true);
  assert.equal(getCommandRunnerStats().activeChildren, 1);

  const killed = shutdownCommandRunner();
  assert.equal(killed, 1);
  assert.equal(getCommandRunnerStats().activeChildren, 0);
  assert.ok(children[0].killedSignals.includes("SIGKILL"));
  assert.equal(children[0].stdout.destroyed, true);

  children[0].emit("exit", null);
  children[0].emit("close", null);
  await p;
});

test("circuit-open powershell immediately degrades TRAE read guard and preserves TeleAgent lastGood", async (t) => {
  let spawnCalls = 0;
  t.mock.method(cp, "spawn", () => {
    spawnCalls += 1;
    return makeFakeChild(8000 + spawnCalls); // hangs forever
  });

  // Trip powershell circuit breaker
  await runCommand(null, "powershell.exe", ["hang1"], { timeout: 10, hardKillGraceMs: 10, maxUnreaped: 2 });
  await runCommand(null, "powershell.exe", ["hang2"], { timeout: 10, hardKillGraceMs: 10, maxUnreaped: 2 });
  assert.equal(spawnCalls, 2);
  assert.equal(isCommandCircuitOpen("powershell.exe"), true);

  // TRAE read guard fast-fails in 0ms without spawning
  if (process.platform === "win32") {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-trae-cb-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const dbPath = path.join(tmp, "test.db");
    fs.writeFileSync(`${dbPath}-shm`, "stub");
    await assert.rejects(() => acquireTraeReadGuard(dbPath), /circuit open/i);
    assert.equal(spawnCalls, 2);
  }

  // TeleAgent preserves lastGood snapshot without losing data
  clearOsCryptKeyCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tele-cb-"));
  const home = path.join(root, "home");
  const prevAppData = process.env.APPDATA;
  const prevTrackerHome = process.env.TOKENTRACKER_HOME;
  const dataRoot = path.join(home, ".local", "share", "TeleAgent");
  const userAuth = path.join(dataRoot, "users", "u1", "app-auth");
  const trackerDir = path.join(home, ".tokentracker");
  fs.mkdirSync(userAuth, { recursive: true });
  fs.mkdirSync(trackerDir, { recursive: true });
  fs.writeFileSync(path.join(dataRoot, "Local State"), JSON.stringify({ os_crypt: { encrypted_key: "DPAPIx" } }));
  fs.writeFileSync(path.join(userAuth, "token.json"), JSON.stringify({ encryptedToken: "v10stub" }));
  fs.writeFileSync(path.join(trackerDir, "teleagent-last-good.json"), JSON.stringify({
    teleagent_points_windows: [{ label: "pool", used_percent: 25, limit_credits: 100, used_credits: 25, remaining_credits: 75, unit: "points" }],
    teleagent_points_balance: 75,
    captured_at: new Date().toISOString(),
  }));
  process.env.TOKENTRACKER_HOME = trackerDir;
  t.after(() => {
    if (prevAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = prevAppData;
    if (prevTrackerHome === undefined) delete process.env.TOKENTRACKER_HOME; else process.env.TOKENTRACKER_HOME = prevTrackerHome;
    clearOsCryptKeyCache();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const out = await fetchTeleagentLimits({ home, env: {}, platform: "win32" });
  assert.equal(out.configured, true);
  assert.equal(out.stale, true);
  assert.equal(out.teleagent_points_balance, 75);
  assert.equal(spawnCalls, 2, "must NOT spawn additional powershell processes when circuit is open");
});

test("deterministic property test preserves all 5 lifecycle invariants across 50 randomized steps", async (t) => {
  const rng = createMulberry32(0x5454504c);
  const stuckPs = [];
  let psSpawns = 0;
  let healthySpawns = 0;
  let activeDedupeOps = 0;
  let maxActiveDedupeOps = 0;

  t.mock.method(cp, "spawn", (cmd, args) => {
    const key = String(cmd).toLowerCase();
    const isHealthy = key.includes("healthy");
    const child = makeFakeChild(10000 + psSpawns + healthySpawns);
    if (isHealthy) {
      healthySpawns += 1;
      queueMicrotask(() => {
        child.stdout.emit("data", "ok");
        child.emit("exit", 0);
        child.emit("close", 0);
      });
      return child;
    }

    psSpawns += 1;
    const mode = args[0];
    if (mode === "dedupe") {
      activeDedupeOps += 1;
      maxActiveDedupeOps = Math.max(maxActiveDedupeOps, activeDedupeOps);
      setTimeout(() => {
        activeDedupeOps -= 1;
        child.emit("exit", 0);
        child.emit("close", 0);
      }, 12);
    } else if (mode === "hang") {
      stuckPs.push(child); // stays stuck until late reap
    } else if (mode === "nonzero") {
      queueMicrotask(() => {
        child.emit("exit", 2);
        child.emit("close", 2);
      });
    } else {
      queueMicrotask(() => {
        child.emit("exit", 0);
        child.emit("close", 0);
      });
    }
    return child;
  });

  const maxUnreaped = 2;
  for (let step = 0; step < 50; step += 1) {
    const r = rng();
    if (r < 0.35) {
      // Sustained hang pressure
      await runCommand(null, "powershell.exe", ["hang"], {
        timeout: 8,
        hardKillGraceMs: 8,
        maxUnreaped,
      });
    } else if (r < 0.55) {
      // Concurrent dedupe burst
      const burst = await Promise.all([
        runCommand(null, "powershell.exe", ["dedupe"], { dedupeKey: "prop-dedupe", timeout: 200, maxUnreaped }),
        runCommand(null, "powershell.exe", ["dedupe"], { dedupeKey: "prop-dedupe", timeout: 200, maxUnreaped }),
        runCommand(null, "powershell.exe", ["dedupe"], { dedupeKey: "prop-dedupe", timeout: 200, maxUnreaped }),
      ]);
      assert.ok(burst.every((x) => x.status === 0 || x.error?.code === "ECOMMAND_CIRCUIT_OPEN" || x.error?.code === "ECOMMAND_CONCURRENCY_LIMIT"));
    } else if (r < 0.75) {
      // Healthy unrelated command must NEVER be blocked by powershell circuit
      const h = await runCommand(null, "healthy.exe", ["ping"], { timeout: 200 });
      assert.equal(h.status, 0);
    } else if (r < 0.90) {
      await runCommand(null, "powershell.exe", ["nonzero"], { timeout: 100, maxUnreaped });
    } else {
      // Occasional OS reap of previously stuck children
      while (stuckPs.length) {
        const c = stuckPs.shift();
        c.emit("exit", 1);
        c.emit("close", 1);
      }
    }
    // Invariant 1: active unreaped count never exceeds maxUnreaped
    const psStats = getCommandRunnerStats().commands["powershell.exe"];
    if (psStats) {
      assert.ok(psStats.unreaped <= maxUnreaped, `unreaped ${psStats.unreaped} exceeded ${maxUnreaped} at step ${step}`);
      assert.ok(psStats.inFlight <= 4, `inFlight ${psStats.inFlight} exceeded shell cap 4`);
    }
  }

  // Final cleanup / shutdown invariant
  shutdownCommandRunner();
  while (stuckPs.length) {
    const c = stuckPs.shift();
    c.emit("exit", 1);
    c.emit("close", 1);
  }
  const finalStats = getCommandRunnerStats();
  assert.equal(finalStats.activeChildren, 0, "no active child may remain after shutdown");
  assert.equal(maxActiveDedupeOps <= 1, true, "same dedupeKey must never run concurrently");
  assert.ok(healthySpawns > 0, "healthy command must continue executing throughout hang storm");
});
