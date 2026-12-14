// W6-E: isolated installer ledger drills (fresh, repeat, unregistered legacy,
// checksum mismatch). No production writes.
const test = require("node:test");
const assert = require("node:assert/strict");
const { fixture } = require("./helpers/self-host-fixture.cjs");
const { install } = require("../scripts/self-host/install.cjs");
const { steps } = require("../scripts/self-host/manifest.cjs");

let instance;
test.before(async () => { instance = await fixture(); });
test.after(async () => { await instance?.close(); });

const count = async () => Number((await instance.db.query(
  "SELECT count(*)::int AS n FROM public.tokentracker_self_host_installations")).rows[0].n);

test("W6-E A/B/E: fresh install, repeat install and idempotent ledger", async () => {
  const first = await count();
  assert.equal(first, steps().length);
  await install(instance.db);
  assert.equal(await count(), first, "repeat install must not append or replay");
  const rows = (await instance.db.query(
    "SELECT step FROM public.tokentracker_self_host_installations ORDER BY step")).rows;
  assert.equal(new Set(rows.map((row) => row.step)).size, rows.length);
});

test("W6-E C: unregistered step36/37/38 history can be safely replayed", async () => {
  const ids = steps().map((step) => step.id).filter((id) => /^(36|37|38)-/.test(id));
  assert.equal(ids.length, 3, JSON.stringify(ids));
  await instance.db.query(
    "DELETE FROM public.tokentracker_self_host_installations WHERE step = ANY($1)", [ids]);
  assert.equal(await count(), steps().length - 3);
  await install(instance.db);
  assert.equal(await count(), steps().length);
  const fns = (await instance.db.query(`SELECT
    to_regprocedure('public.leaderboard_hourly_dedup_v2(timestamptz,timestamptz)') IS NOT NULL AS dedup,
    to_regprocedure('public.leaderboard_canonical_hourly(timestamptz,timestamptz,uuid,uuid)') IS NOT NULL AS canonical,
    to_regprocedure('public.account_trae_pricing_components(uuid,uuid,timestamptz,timestamptz,text,text,integer)') IS NOT NULL AS components`)).rows[0];
  assert.deepEqual(fns, { dedup: true, canonical: true, components: true });
});

test("W6-E F: a changed installed checksum is rejected without replay", async () => {
  const step = steps().find((entry) => entry.id.startsWith("36-"));
  await instance.db.query(
    "UPDATE public.tokentracker_self_host_installations SET checksum='tampered' WHERE step=$1",
    [step.id]);
  await assert.rejects(install(instance.db), /Installed step has changed/);
  await instance.db.query(
    "UPDATE public.tokentracker_self_host_installations SET checksum=$1 WHERE step=$2",
    [require("node:crypto").createHash("sha256").update(step.sql).digest("hex"), step.id]);
  await install(instance.db);
});
