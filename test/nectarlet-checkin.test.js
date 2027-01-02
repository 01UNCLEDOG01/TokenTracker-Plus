"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { parseResults, collectMagpie } = require("../src/lib/nectarlet/magpie");
const { createCheckinHandler } = require("../src/lib/nectarlet/checkin");

const url = new URL("http://127.0.0.1:7680/functions/tokentracker-perks-checkin");
const trusted = { host: url.host, origin: url.origin, "x-nectarlet-action": "daily-checkin", "sec-fetch-site": "same-origin" };
async function request(handler, method = "POST", headers = {}, search = "") {
  let status, payload;
  const result = await handler({ method, headers: { ...trusted, ...headers } }, {
    writeHead(code, values) {
      status = code;
      assert.equal(values["Cache-Control"], "no-store");
    },
    end(value) { payload = JSON.parse(value); },
  }, new URL(url.href + search));
  assert.equal(result, true);
  return { status, payload };
}

const fixture = [
  { outcome: "claimed", asked: true, credit: 30, user: "private-user", name: "private-name" },
  { by: "trae", outcome: "claimed", credit: 200 },
  { by: "qoder", outcome: "done", asked: true, credit: 12 },
  { by: "minimax", outcome: "done", again: true },
  { by: "plugin:private-identifier", vendor: "private-vendor", msg: "private-message", outcome: "captcha" },
  { by: "trae", outcome: "failed", msg: "private-value" },
  { by: "plugin:other", outcome: "future" },
];

test("daily rewards preserve per-account results, never credit cached or provisional receipts", () => {
  const result = parseResults(JSON.stringify(fixture));
  assert.deepEqual(result.map((r) => r.status), ["claimed", "already", "already", "pending", "captcha", "failed", "unconfirmed"]);
  assert.deepEqual(result.map((r) => r.source), ["workbuddy", "trae_cn", "qoder", "minimax_code", "plugin", "trae_cn", "plugin"]);
  assert.deepEqual(result.map((r) => r.credit), [30, null, null, null, null, null, null]);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.throws(() => parseResults("{}"));
  assert.throws(() => parseResults("[null]"));
});

test("fixed CLI invocation accepts partial success JSON, rejects timeout and non-JSON output", async () => {
  const invoke = (err, stdout) => collectMagpie("fixture", (file, args, options, finish) => {
    assert.equal(file, "fixture");
    assert.deepEqual(args, ["accounts", "checkin", "--json"]);
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    finish(err, stdout);
  });
  assert.equal((await invoke({ code: 1 }, JSON.stringify(fixture))).length, fixture.length);
  assert.deepEqual(await invoke(null, "[]"), []);
  await assert.rejects(invoke({ killed: true }, "[]"), /interrupted/);
  await assert.rejects(invoke(null, "malformed"), /Unconfirmed/);
});

test("render, missing integration, invalid origin, foreign input and non-actions cannot launch check-in", async () => {
  let runs = 0;
  const collect = async () => { runs++; return []; };
  const handler = createCheckinHandler({ find: () => "fixture", collect });
  assert.deepEqual((await request(handler, "GET")).payload, { available: true, active: false, wait: 0 });
  for (const headers of [{ origin: undefined }, { origin: "http://localhost:7680" }, { host: "elsewhere.invalid" },
    { "sec-fetch-site": "cross-site" }, { "x-nectarlet-action": undefined }]) {
    assert.equal((await request(handler, "POST", headers)).status, 403);
  }
  assert.equal((await request(handler, "POST", { "content-length": "10" })).status, 400);
  assert.equal((await request(handler, "POST", {}, "?account=1")).status, 400);
  assert.equal((await request(handler, "DELETE")).status, 405);
  assert.equal((await request(createCheckinHandler({ find: () => null, collect }))).status, 409);
  assert.equal(runs, 0);
});

test("only one run at a time, cooldown applies even after uncertain failures", async () => {
  let now = 10, finish, calls = 0;
  const handler = createCheckinHandler({
    find: () => "fixture", now: () => now,
    collect: () => {
      if (++calls > 1) throw new Error("private");
      return new Promise((resolve) => { finish = resolve; });
    },
  });
  const initial = request(handler);
  assert.equal((await request(handler)).status, 409);
  assert.equal((await request(handler, "GET")).payload.active, true);
  finish(parseResults(JSON.stringify(fixture)));
  assert.equal((await initial).status, 200);
  assert.equal((await request(handler)).status, 409);
  assert.equal(calls, 1);
  now += 60_000;
  assert.deepEqual(await request(handler), { status: 502, payload: { error: "unconfirmed", wait: 60 } });
  assert.equal((await request(handler)).status, 409);
  assert.equal(calls, 2);
});
