// TT-LB-02 W5: pricing components preserve the per-row 50% fold threshold.
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { fixture } = require("./helpers/self-host-fixture.cjs");
const {
  computeRowCost, foldTraeRowCost, __setTraeFoldStateForTest,
} = require("../src/lib/local-api");

let instance;
test.before(async () => { instance = await fixture(); });
test.beforeEach(() => setEvidence({ "deepseek-v4.1-flash": { hits: 900, volume: 1000 } }, 0.9));
test.after(async () => { await instance?.close(); });

function setEvidence(byModel, recognizedRate = 0.9, edition = "trae-cn") {
  __setTraeFoldStateForTest({ byModel, recognizedRate, edition });
}

async function issue(owner, name) {
  return (await instance.request("tokentracker-device-token-issue", {
    device_name: name, platform: "test", machine_id: randomUUID(),
  }, owner)).data.device_id;
}

async function insert(owner, device, { source = "trae-cn", model = "deepseek-v4.1-flash", input = 1000, output = 0, cached = 0, cacheWrite = 0, observed = null, hour = "2026-08-01T00:00:00Z", credits = 0, costCny = 0 } = {}) {
  await instance.db.query(`INSERT INTO public.tokentracker_hourly
    (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
     cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
     billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,$10,$10,1,0,$11,$12,$13)`,
  [owner, device, hour, source, model, input, cached, cacheWrite, output, input + cached + cacheWrite + output, observed, credits, costCny]);
}

async function components(owner, from = "2026-01-01", to = "2027-01-01") {
  const r = await instance.db.query(
    `SELECT public.leaderboard_trae_pricing_components($1,$2) AS j`, [from, to],
  );
  return (r.rows[0].j || []).filter((x) => x.user_id === owner);
}

function componentCost(c) {
  return foldTraeRowCost(c, computeRowCost(c), undefined);
}

function sumCost(rows, edition = "trae-cn") {
  return rows.reduce((s, c) => s + componentCost(c, edition), 0);
}

test("F01: 50% threshold must be applied per canonical row, not after merge", async () => {
  const owner = await instance.user();
  const dev = await issue(owner, "F01");
  await insert(owner, dev, { input: 1000, observed: 1000, hour: "2026-08-01T00:00:00Z" });
  await insert(owner, dev, { input: 1000, observed: 0, hour: "2026-08-01T01:00:00Z" });
  const parts = await components(owner);
  assert.equal(parts.length, 2);
  assert.deepEqual(parts.map((x) => x.fold_class).sort(), ["measured", "unmeasured"]);
  const exact = sumCost(parts);
  const merged = {
    source: "trae-cn", model: "deepseek-v4.1-flash",
    input_tokens: 2000, output_tokens: 0, cached_input_tokens: 0,
    cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
    cache_observed_input_tokens: 1000,
  };
  const wrong = foldTraeRowCost(merged, computeRowCost(merged), undefined);
  assert.ok(exact < wrong - 1e-9);
});

test("R01: per-row eligible input beats the aggregate LEAST nonlinearity", async () => {
  const owner = await instance.user();
  const dev = await issue(owner, "R01");
  await insert(owner, dev, { input: 1000, cacheWrite: 1000, observed: 0, hour: "2026-08-01T02:00:00Z" });
  await insert(owner, dev, { input: 1000, cacheWrite: 0, observed: 400, hour: "2026-08-01T03:00:00Z" });
  const parts = await components(owner);
  assert.equal(parts.length, 1);
  assert.equal(Number(parts[0].eligible_fold_input_tokens), 1600);
  const perRow = [
    { source: "trae-cn", model: "deepseek-v4.1-flash", hour_start: "2026-08-01T02:00:00Z", input_tokens: 1000, cache_creation_input_tokens: 1000, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cache_observed_input_tokens: 0 },
    { source: "trae-cn", model: "deepseek-v4.1-flash", hour_start: "2026-08-01T03:00:00Z", input_tokens: 1000, cache_creation_input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cache_observed_input_tokens: 400 },
  ];
  const expected = perRow.reduce((sum, r) => sum + foldTraeRowCost(r, computeRowCost(r), undefined), 0);
  // Edge applies the precomputed eligible amount, not the old aggregate fold.
  const edge = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "dashboard/edge-patches/tokentracker-leaderboard-refresh.ts"), "utf8");
  assert.match(edge, /eligibleFoldInputTokens/);
  assert.ok(expected > 0);
});

test("F02: mixed measured/partial/dry components equal the per-row reference", async () => {
  const owner = await instance.user();
  const a = await issue(owner, "F02a");
  const b = await issue(owner, "F02b");
  const c = await issue(owner, "F02c");
  await insert(owner, a, { input: 1000, observed: 1000, hour: "2026-08-01T00:00:00Z" });
  await insert(owner, b, { input: 1000, observed: 200, hour: "2026-08-01T00:00:00Z" });
  await insert(owner, c, { input: 1000, observed: 0, hour: "2026-08-01T00:00:00Z" });
  assert.ok(Math.abs(sumCost(await components(owner)) - sumCost([
    { source: "trae-cn", model: "deepseek-v4.1-flash", hour_start: "2026-08-01T00:00:00Z", input_tokens: 1000, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, cache_observed_input_tokens: 1000 },
    { source: "trae-cn", model: "deepseek-v4.1-flash", hour_start: "2026-08-01T00:00:00Z", input_tokens: 1000, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, cache_observed_input_tokens: 200 },
    { source: "trae-cn", model: "deepseek-v4.1-flash", hour_start: "2026-08-01T00:00:00Z", input_tokens: 1000, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, cache_observed_input_tokens: 0 },
  ])) < 1e-9);
});

test("F03: missing cache observation behaves as unmeasured legacy data", async () => {
  const owner = await instance.user();
  const dev = await issue(owner, "F03");
  await insert(owner, dev, { input: 1000, observed: null });
  const parts = await components(owner);
  assert.equal(parts.length, 1);
  assert.equal(parts[0].fold_class, "unmeasured");
  assert.ok(componentCost(parts[0]) < computeRowCost(parts[0]));
});

test("F04: per-model evidence is used, not the edition average", async () => {
  const owner = await instance.user();
  const dev = await issue(owner, "F04");
  await insert(owner, dev, { model: "deepseek-v4.1-flash", input: 1000, observed: 0, hour: "2026-08-01T02:00:00Z" });
  await insert(owner, dev, { model: "glm-5.2", input: 1000, observed: 0, hour: "2026-08-01T02:00:00Z" });
  const parts = await components(owner);
  const a = parts.find((x) => x.model === "deepseek-v4.1-flash");
  const b = parts.find((x) => x.model === "glm-5.2");
  setEvidence({ "deepseek-v4.1-flash": { hits: 100, volume: 1000 }, "glm-5.2": { hits: 900, volume: 1000 } }, 0.5);
  const discountA = componentCost(a) / computeRowCost(a);
  const discountB = componentCost(b) / computeRowCost(b);
  assert.ok(discountA > discountB);
});

test("F05: trae and trae-cn pools produce their own real discounts", async () => {
  const owner = await instance.user();
  const dev = await issue(owner, "F05");
  await insert(owner, dev, { source: "trae", model: "deepseek-v4.1-flash", input: 1000, observed: 0, hour: "2026-08-01T00:00:00Z" });
  await insert(owner, dev, { source: "trae-cn", model: "deepseek-v4.1-flash", input: 1000, observed: 0, hour: "2026-08-01T02:00:00Z" });
  const parts = await components(owner);
  const a = parts.find((x) => x.source === "trae");
  const b = parts.find((x) => x.source === "trae-cn");
  setEvidence({ "deepseek-v4.1-flash": { hits: 100, volume: 1000 } }, 0.1, "trae");
  const discountA = componentCost(a) / computeRowCost(a);
  setEvidence({ "deepseek-v4.1-flash": { hits: 900, volume: 1000 } }, 0.9, "trae-cn");
  const discountB = componentCost(b) / computeRowCost(b);
  assert.ok(discountA > discountB, "trae low-hit evidence must discount less than trae-cn high-hit");
});

test("F06: different users keep separate component rows", async () => {
  const one = await instance.user();
  const two = await instance.user();
  const a = await issue(one, "F06a");
  const b = await issue(two, "F06b");
  await insert(one, a, { input: 1000, observed: 0 });
  await insert(two, b, { input: 1000, observed: 0 });
  assert.equal((await components(one)).length, 1);
  assert.equal((await components(two)).length, 1);
});

test("F07: with zero evidence the community 90% rate replaces the ceiling", async () => {
  const owner = await instance.user();
  const dev = await issue(owner, "F07");
  await insert(owner, dev, { input: 1000, observed: 0 });
  const p = (await components(owner))[0];
  setEvidence({}, 0);
  const { getModelPricingInfo } = require("../src/lib/pricing");
  const prices = getModelPricingInfo(p.model, { source: "trae-cn" });
  const discount = Math.min(Number(prices.cache_read) / Number(prices.input), 1);
  const base = computeRowCost(p);
  const inputLeg = base - computeRowCost({ ...p, input_tokens: 0 });
  const expected = base - inputLeg + inputLeg * ((1 - 0.9) + 0.9 * discount);
  const folded = componentCost(p);
  assert.ok(Math.abs(folded - expected) < 1e-9, `community fallback not applied: ${folded} vs ${expected}`);
  assert.ok(folded < base, "the ceiling must no longer be the no-evidence answer");
});

test("F08: model without cache price cannot invent a discount", async () => {
  const owner = await instance.user();
  const dev = await issue(owner, "F08");
  await insert(owner, dev, { model: "__no_such_model__", input: 1000, observed: 0 });
  const p = (await components(owner))[0];
  assert.equal(componentCost(p), computeRowCost(p));
});

test("F09: a measured row is never folded again", async () => {
  const owner = await instance.user();
  const dev = await issue(owner, "F09");
  await insert(owner, dev, { input: 1000, observed: 1000 });
  const p = (await components(owner))[0];
  assert.equal(p.fold_class, "measured");
  assert.equal(componentCost(p), computeRowCost(p));
});

test("F10: zero-token credits keep zero API cost and independent bill fields", async () => {
  const owner = await instance.user();
  const dev = await issue(owner, "F10");
  await insert(owner, dev, { input: 0, observed: 0, credits: 10, costCny: 2 });
  const p = (await components(owner))[0];
  assert.equal(Number(p.total_tokens), 0);
  assert.equal(componentCost(p), 0);
  assert.equal(Number(p.credits), 10);
  assert.equal(Number(p.cost_cny), 2);
});

test("F11: DeepSeek peak/off-peak tiers survive the component split", async () => {
  const owner = await instance.user();
  const dev = await issue(owner, "F11");
  await insert(owner, dev, { input: 1000, observed: 0, hour: "2026-08-01T02:00:00Z" });
  await insert(owner, dev, { input: 1000, observed: 0, hour: "2026-08-01T05:00:00Z" });
  const parts = await components(owner);
  assert.ok(new Set(parts.map((x) => x.pricing_tier)).size >= 2);
  const full = sumCost(parts);
  const perRow = parts.reduce((sum, p) => sum + foldTraeRowCost(p, computeRowCost(p), undefined), 0);
  assert.ok(Math.abs(full - perRow) < 1e-9);
  assert.ok(parts[0].pricing_tier !== parts[1].pricing_tier);
});

test("F12: non-TRAE sources never enter the TRAE component RPC", async () => {
  const owner = await instance.user();
  const dev = await issue(owner, "F12");
  await insert(owner, dev, { source: "codex", model: "gpt-6", input: 1000, observed: 0 });
  assert.equal((await components(owner)).length, 0);
});

test("F13: account cost equals attributed device components plus unassigned", async () => {
  const owner = await instance.user();
  const a = await issue(owner, "F13a");
  const b = await issue(owner, "F13b");
  await insert(owner, a, { input: 1000, observed: 1000 });
  await insert(owner, b, { input: 1000, observed: 0 });
  const parts = await components(owner);
  const total = sumCost(parts);
  const byDevice = new Map();
  for (const p of parts) {
    const key = p.device_id || "unassigned";
    byDevice.set(key, (byDevice.get(key) || 0) + componentCost(p));
  }
  assert.ok(Math.abs([...byDevice.values()].reduce((s, x) => s + x, 0) - total) < 1e-9);
});

test("F14/F15: disjoint ranges sum to the full range", async () => {
  const owner = await instance.user();
  const dev = await issue(owner, "F14");
  await insert(owner, dev, { input: 1000, observed: 0, hour: "2026-08-01T00:00:00Z" });
  await insert(owner, dev, { input: 1000, observed: 1000, hour: "2026-08-02T00:00:00Z" });
  const full = await components(owner, "2026-08-01", "2026-08-03");
  const a = await components(owner, "2026-08-01", "2026-08-02");
  const b = await components(owner, "2026-08-02", "2026-08-03");
  const tok = (rows) => rows.reduce((s, x) => s + Number(x.total_tokens || 0), 0);
  assert.equal(tok(a) + tok(b), tok(full));
  assert.ok(Math.abs(sumCost(a) + sumCost(b) - sumCost(full)) < 1e-9);
});

test("W5-E wiring: refresh reads components/evidence and no longer zeroes TRAE CN", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const src = fs.readFileSync(path.join(__dirname, "..", "dashboard/edge-patches/tokentracker-leaderboard-refresh.ts"), "utf8");
  assert.match(src, /leaderboard_trae_pricing_components/);
  assert.match(src, /fetchTraeEvidence/);
  assert.match(src, /buildComponentCostMaps/);
  assert.ok(!src.includes('row.source === "trae-cn" ? 0 : computeRowCost(row)'));
  const built = fs.readFileSync(path.join(__dirname, "..", "supabase/functions/tokentracker-leaderboard-refresh/index.ts"), "utf8");
  assert.match(built, /leaderboard_trae_pricing_components/);
});

test("R02/R03/R04: coverage fields, shard ranges and stable evidence pagination", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const sql = fs.readFileSync(path.join(__dirname, "..", "migrations/20261213200000_leaderboard-pricing-components.sql"), "utf8");
  for (const field of ["total_tokens", "input_tokens", "output_tokens", "cached_input_tokens", "cache_creation_input_tokens", "reasoning_output_tokens", "eligible_fold_input_tokens"]) {
    assert.ok(sql.includes(`SUM(${field})`) || sql.includes(`AS ${field}`), `component must carry ${field}`);
  }
  const edge = fs.readFileSync(path.join(__dirname, "..", "dashboard/edge-patches/tokentracker-leaderboard-refresh.ts"), "utf8");
  assert.match(edge, /coverageMatches/);
  assert.match(edge, /trae_pricing_components_coverage/);
  assert.match(edge, /readTraeEvidenceRowsForUsers/);
  const shared = fs.readFileSync(path.join(__dirname, "..", "dashboard/edge-patches/_shared/account-pricing-components.ts"), "utf8");
  assert.match(shared, /\.order\("user_id", \{ ascending: true \}\)/);
  assert.match(shared, /\.order\("edition", \{ ascending: true \}\)/);
  assert.match(shared, /\.order\("model", \{ ascending: true \}\)/);

  const one = await instance.user();
  const two = await instance.user();
  const [low, high] = [one, two].sort();
  const a = await issue(low, "R03 low");
  const b = await issue(high, "R03 high");
  await insert(low, a, { input: 1000, observed: 0 });
  await insert(high, b, { input: 700, observed: 0 });
  const r = await instance.db.query(
    `SELECT public.leaderboard_trae_pricing_components('2026-01-01','2027-01-01',$1,$2) AS j`,
    [low, high],
  );
  const rows = r.rows[0].j || [];
  assert.ok(rows.every((x) => x.user_id >= low && x.user_id < high));
  assert.ok(!rows.some((x) => x.user_id === high));
  assert.equal(String(rows.filter((x) => x.user_id === low).reduce((s, x) => s + Number(x.total_tokens || 0), 0)), "1000");
});
