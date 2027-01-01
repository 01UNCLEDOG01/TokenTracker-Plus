"use strict";

// Zone-less WorkBuddy billing timestamps are China Standard Time (+08:00),
// independent of the host timezone. Official package status semantics:
// Status 0 = active; Status 3 = exhausted but unexpired (counts as fully used
// with zero remaining until expiry); other statuses and expired Status 3 rows
// are ignored. Older payloads without Status keep legacy behavior.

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
const PAST = "2026-12-31 08:00:00";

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
  const quota = selectWorkbuddyPlanQuota(rows, {}, "workbuddy", { nowMs: NOW });
  assert.equal(quota.primary_window.reset_at, "2026-10-31T15:59:59.000Z");
  // T-separated and fractional-second forms use the same CST rule.
  const ts = collectPackageRows({ Packages: [row({ CycleEndTime: "2026-10-31T23:59:59.250" })] });
  assert.equal(selectWorkbuddyPlanQuota(ts, {}, "workbuddy", { nowMs: NOW }).primary_window.reset_at, "2026-10-31T15:59:59.250Z");
  // Numeric epoch-ms strings and numbers are accepted as-is.
  const numericMs = Date.parse("2027-02-01T00:00:00Z");
  const n1 = collectPackageRows({ Packages: [row({ CycleEndTime: numericMs })] });
  const n2 = collectPackageRows({ Packages: [row({ CycleEndTime: String(numericMs) })] });
  assert.equal(selectWorkbuddyPlanQuota(n1, {}, "workbuddy", { nowMs: NOW }).primary_window.reset_at, new Date(numericMs).toISOString());
  assert.equal(selectWorkbuddyPlanQuota(n2, {}, "workbuddy", { nowMs: NOW }).primary_window.reset_at, new Date(numericMs).toISOString());
});

test("unexpired Status 3 reward packages count as fully used; expired or other statuses are ignored", () => {
  const [, c1, c2, c3] = REWARD_CODES_LIST;
  const payload = {
    Packages: [
      row(),
      // Exhausted but unexpired: reported stale remainder must not inflate remaining.
      row({ PackageCode: c1, CycleTotalCapacity: 100, CycleRemainCapacity: 9, CycleUsedCapacity: 91, Status: 3, DeductionEndTime: FUTURE }),
      // Exhausted and expired: must drop out of total and used.
      row({ PackageCode: c2, CycleTotalCapacity: 50, CycleRemainCapacity: 0, CycleUsedCapacity: 50, Status: 3, PackageEndTime: PAST }),
      // Inactive/unknown status: ignored.
      row({ PackageCode: c3, CycleTotalCapacity: 200, CycleRemainCapacity: 200, CycleUsedCapacity: 0, Status: 1, DeductionEndTime: FUTURE }),
    ],
  };
  const rows = collectPackageRows(payload);
  const reward = selectWorkbuddyRewardWindow(rows, { nowMs: NOW });
  assert.ok(reward);
  assert.equal(reward.limit_credits, 100);
  assert.equal(reward.used_credits, 100);
  assert.equal(reward.remaining_credits, 0);
  assert.equal(reward.used_percent, 100);
  // Futures are parsed as +08:00.
  assert.equal(reward.reset_at, new Date("2027-02-01T08:00:00+08:00").toISOString());
});

test("plan selection keeps an unexpired exhausted package as 100% used, but drops expired Status 3", () => {
  const exhausted = collectPackageRows({ Packages: [row({ Status: 3, CycleRemainCapacity: 12, CycleUsedCapacity: 488 })] });
  const quota = selectWorkbuddyPlanQuota(exhausted, {}, "workbuddy", { nowMs: NOW });
  assert.ok(quota, "exhausted unexpired plan still renders");
  assert.equal(quota.primary_window.remaining_credits, 0);
  assert.equal(quota.primary_window.used_credits, 500);
  assert.equal(quota.primary_window.used_percent, 100);

  const expired = collectPackageRows({ Packages: [row({ Status: 3, CycleEndTime: PAST })] });
  assert.equal(selectWorkbuddyPlanQuota(expired, {}, "workbuddy", { nowMs: NOW }), null);
  const inactive = collectPackageRows({ Packages: [row({ Status: 2 })] });
  assert.equal(selectWorkbuddyPlanQuota(inactive, {}, "workbuddy", { nowMs: NOW }), null);
});

test("legacy payloads without Status are unchanged", () => {
  const rows = collectPackageRows({ Packages: [row()] });
  const quota = selectWorkbuddyPlanQuota(rows, {}, "workbuddy", { nowMs: NOW });
  assert.equal(quota.primary_window.remaining_credits, 300);
  assert.equal(quota.primary_window.used_credits, 200);
});
