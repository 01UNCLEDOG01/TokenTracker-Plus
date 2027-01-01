"use strict";

// Zone-less WorkBuddy billing timestamps are China Standard Time (+08:00),
// independent of the host timezone. Status-based package filtering is isolated
// from this release candidate until a verified WorkBuddy response or official
// vendor contract confirms the numeric Status semantics.

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  collectPackageRows,
  selectWorkbuddyPlanQuota,
  selectWorkbuddyRewardWindow,
  REWARD_CODES,
} = require("../src/lib/workbuddy-limits");

const TRIAL = "TCACA_code_008_cfWoLwvjU4";
const REWARD_CODES_LIST = [...REWARD_CODES];
const NOW = Date.parse("2027-01-01T00:00:00Z");
const FUTURE = "2027-02-01 08:00:00";

function row(overrides = {}) {
  return {
    PackageCode: TRIAL,
    PackageName: "体验版",
    CycleTotalCapacity: 500,
    CycleRemainCapacity: 300,
    CycleUsedCapacity: 200,
    CycleEndTime: FUTURE,
    ...overrides,
  };
}

test("zone-less billing strings parse as +08:00, not host local time", () => {
  const rows = collectPackageRows({ Packages: [row({ CycleEndTime: "2026-10-31 23:59:59" })] });
  const quota = selectWorkbuddyPlanQuota(rows);
  assert.equal(quota.primary_window.reset_at, "2026-10-31T15:59:59.000Z");
  // T-separated and fractional-second forms use the same CST rule.
  const ts = collectPackageRows({ Packages: [row({ CycleEndTime: "2026-10-31T23:59:59.250" })] });
  assert.equal(selectWorkbuddyPlanQuota(ts).primary_window.reset_at, "2026-10-31T15:59:59.250Z");
  // Numeric epoch-ms strings and numbers are accepted as-is.
  const numericMs = Date.parse("2027-02-01T00:00:00Z");
  const n1 = collectPackageRows({ Packages: [row({ CycleEndTime: numericMs })] });
  const n2 = collectPackageRows({ Packages: [row({ CycleEndTime: String(numericMs) })] });
  assert.equal(selectWorkbuddyPlanQuota(n1).primary_window.reset_at, new Date(numericMs).toISOString());
  assert.equal(selectWorkbuddyPlanQuota(n2).primary_window.reset_at, new Date(numericMs).toISOString());
});

test("Status filtering stays isolated: a Status 3 row keeps legacy remainder handling", () => {
  const [, c1] = REWARD_CODES_LIST;
  const rows = collectPackageRows({
    Packages: [
      row(),
      row({
        PackageCode: c1,
        CycleTotalCapacity: 100,
        CycleRemainCapacity: 9,
        CycleUsedCapacity: 91,
        Status: 3,
        DeductionEndTime: FUTURE,
      }),
    ],
  });
  const reward = selectWorkbuddyRewardWindow(rows, { nowMs: NOW });
  assert.ok(reward);
  assert.equal(reward.limit_credits, 100);
  assert.equal(reward.remaining_credits, 9);
  assert.equal(reward.used_credits, 91);
  assert.equal(reward.used_percent, 91);
});

test("legacy payloads without Status stay unchanged", () => {
  const rows = collectPackageRows({ Packages: [row()] });
  const quota = selectWorkbuddyPlanQuota(rows);
  assert.equal(quota.primary_window.remaining_credits, 300);
  assert.equal(quota.primary_window.used_credits, 200);
});
