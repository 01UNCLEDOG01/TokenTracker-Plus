"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { describe, it } = require("node:test");
const {
  readCursorLimitsCache,
  writeCursorLimitsCache,
} = require("../src/lib/usage-limits");

const WINDOWS = {
  configured: true,
  error: null,
  membership_type: "pro",
  primary_window: { used_percent: 22, reset_at: "2099-01-01T00:00:00.000Z" },
};

describe("cursor cache identity invariants", () => {
  it("never serves one account snapshot to another identity", () => {
    const identities = ["user_A", "user_B", "google-oauth2|111", "github|222"];
    for (const writer of identities) {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-cursor-cache-prop-"));
      try {
        writeCursorLimitsCache(WINDOWS, { home, identity: writer });
        for (const reader of identities) {
          const cached = readCursorLimitsCache({ home, identity: reader });
          if (reader === writer) {
            assert.ok(cached, `${writer} should read its own snapshot`);
            assert.equal(cached.stale, true);
          } else {
            assert.equal(cached, null, `${reader} must not read ${writer} snapshot`);
          }
        }
        assert.equal(readCursorLimitsCache({ home }), null);
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    }
  });
});
