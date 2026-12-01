const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  t3QuotaSourceConfig,
  isT3QuotaAuthorized,
  buildT3QuotaResponse,
} = require("../src/lib/t3-quota-source");

const TOKEN = "0123456789abcdef0123456789abcdef"; // 32 chars

function kimiFixture(overrides = {}) {
  const now = Date.now();
  return {
    configured: true,
    provenance: { captured_at: new Date(now - 30_000).toISOString(), stale: false },
    primary_window: { used_percent: 40, reset_at: new Date(now + 86400000).toISOString() },
    secondary_window: { used_percent: 10, reset_at: new Date(now + 3600000).toISOString() },
    tertiary_window: { used_percent: 55, reset_at: null },
    ...overrides,
  };
}

test("quota source config ignores absent, short and whitespace-bearing tokens", () => {
  assert.equal(t3QuotaSourceConfig({}), null);
  assert.equal(t3QuotaSourceConfig({ TOKENTRACKER_T3_QUOTA_TOKEN: "" }), null);
  assert.equal(t3QuotaSourceConfig({ TOKENTRACKER_T3_QUOTA_TOKEN: "too-short" }), null);
  // 32 characters, but the embedded space makes it a placeholder, not a secret.
  assert.equal(t3QuotaSourceConfig({ TOKENTRACKER_T3_QUOTA_TOKEN: TOKEN.replace("a", " ") }), null);
});

test("quota source config trims a valid token and normalizes the instance id", () => {
  const config = t3QuotaSourceConfig({
    TOKENTRACKER_T3_QUOTA_TOKEN: `  ${TOKEN}  `,
    TOKENTRACKER_T3_QUOTA_INSTANCE: "  my-machine ",
  });
  assert.ok(config);
  assert.equal(config.providerInstanceId, "my-machine");
  assert.ok(Buffer.isBuffer(config.tokenHash));
  assert.equal(t3QuotaSourceConfig({ TOKENTRACKER_T3_QUOTA_TOKEN: TOKEN }).providerInstanceId, null);
});

test("authorization accepts only the exact bearer token", () => {
  const config = t3QuotaSourceConfig({ TOKENTRACKER_T3_QUOTA_TOKEN: TOKEN });
  assert.equal(isT3QuotaAuthorized(`Bearer ${TOKEN}`, config), true);
  assert.equal(isT3QuotaAuthorized(`Bearer ${TOKEN}x`, config), false);
  assert.equal(isT3QuotaAuthorized("Bearer wrong-token-wrong-token-wrong-to", config), false);
  assert.equal(isT3QuotaAuthorized(undefined, config), false);
});

test("a fresh, configured snapshot maps onto the T3 Code v1 schema", () => {
  const report = buildT3QuotaResponse(kimiFixture(), "my-machine");
  assert.equal(report.version, 1);
  assert.equal(report.accounts.length, 1);
  const [account] = report.accounts;
  assert.equal(account.id, "kimi");
  assert.equal(account.providerInstanceId, "my-machine");
  assert.deepEqual(account.windows.map((w) => [w.id, w.kind, w.usedPercent]), [
    ["weekly", "weekly", 40],
    ["5h", "session", 10],
    ["total", "other", 55],
  ]);
  // A window without a reset time omits resetsAt rather than inventing one.
  assert.equal(account.windows[2].resetsAt, undefined);
  assert.match(account.windows[0].resetsAt, /^\d{4}-\d{2}-\d{2}T/);
});

test("providerInstanceId is omitted when unset", () => {
  const [account] = buildT3QuotaResponse(kimiFixture(), null).accounts;
  assert.equal("providerInstanceId" in account, false);
});

test("buildT3QuotaResponse refuses missing, unconfigured, errored or stale readings", () => {
  const now = Date.now();
  assert.equal(buildT3QuotaResponse(undefined, null, now), null);
  assert.equal(buildT3QuotaResponse({ configured: false }, null, now), null);
  assert.equal(buildT3QuotaResponse(kimiFixture({ error: "boom" }), null, now), null);
  assert.equal(buildT3QuotaResponse(kimiFixture({ stale: true }), null, now), null);
  const old = kimiFixture({ provenance: { captured_at: new Date(now - 10 * 60_000).toISOString(), stale: false } });
  assert.equal(buildT3QuotaResponse(old, null, now), null);
  const noProvenance = kimiFixture({ provenance: undefined });
  assert.equal(buildT3QuotaResponse(noProvenance, null, now), null);
});

test("buildT3QuotaResponse drops out-of-range and already-reset windows", () => {
  const now = Date.now();
  const kimi = kimiFixture({
    primary_window: { used_percent: 40, reset_at: new Date(now - 1000).toISOString() },
    secondary_window: { used_percent: 250, reset_at: null },
    tertiary_window: { used_percent: 55, reset_at: new Date(now + 3600000).toISOString() },
  });
  const report = buildT3QuotaResponse(kimi, null, now);
  assert.deepEqual(report.accounts[0].windows.map((w) => w.id), ["total"]);
});

test("buildT3QuotaResponse returns null when every window drops out", () => {
  const now = Date.now();
  const kimi = kimiFixture({
    primary_window: { used_percent: 40, reset_at: new Date(now - 1000).toISOString() },
    secondary_window: null,
    tertiary_window: { used_percent: -1, reset_at: null },
  });
  assert.equal(buildT3QuotaResponse(kimi, null, now), null);
});
