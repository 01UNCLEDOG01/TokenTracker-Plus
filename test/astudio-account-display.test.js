"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { test } = require("node:test");
const { fixture } = require("./helpers/self-host-fixture.cjs");

test("real self-host account summary + model breakdown surface AStudio dated and all-time undated data", async () => {
  const instance = await fixture();
  try {
    const owner = await instance.user();
    const issued = await instance.request("tokentracker-device-token-issue", {
      device_name: "astudio-p0b",
      platform: "test",
      machine_id: randomUUID(),
    }, owner);
    assert.equal(issued.response.status, 200, JSON.stringify(issued.data));
    const deviceId = issued.data.device_id;
    const hour = "2026-12-16T08:00:00Z";

    await instance.db.query(
      `INSERT INTO public.tokentracker_hourly
        (user_id, device_id, hour_start, source, model, input_tokens, cached_input_tokens,
         cache_creation_input_tokens, output_tokens, reasoning_output_tokens, total_tokens,
         billable_total_tokens, conversations, total_cost_usd)
       VALUES ($1, $2, $3, 'astudio', 'claude-sonnet-4', 1000, 200, 50, 300, 100, 1550, 1550, 3, 0)`,
      [owner, deviceId, hour],
    );
    await instance.db.query(
      `INSERT INTO public.tokentracker_usage_quality
        (user_id, device_id, hour_start, source, model, conversation_count_unknown, cost_is_partial)
       VALUES ($1, $2, $3, 'astudio', 'claude-sonnet-4', true, true)`,
      [owner, deviceId, hour],
    );
    await instance.db.query(
      `INSERT INTO public.tokentracker_astudio_undated
        (user_id, device_id, source, model, date_quality, token_split_unknown,
         input_tokens, cached_input_tokens, cache_creation_input_tokens, output_tokens,
         reasoning_output_tokens, total_tokens, conversation_count_unknown, cost_is_partial)
       VALUES ($1, $2, 'astudio', 'total-only-model', 'unknown', true, 0, 0, 0, 0, 0, 777, true, true)`,
      [owner, deviceId],
    );

    const summaryRanged = await instance.request("tokentracker-account-summary", undefined, owner, {
      from: "2026-12-16", to: "2026-12-16", tz: "UTC",
    });
    assert.equal(summaryRanged.response.status, 200, JSON.stringify(summaryRanged.data));
    assert.equal(summaryRanged.data.totals.total_tokens, 1550);
    assert.equal(summaryRanged.data.totals.conversation_count, 3);
    assert.equal(summaryRanged.data.totals.conversation_count_unknown, true);
    assert.equal(summaryRanged.data.totals.cost_is_partial, true);
    assert.equal(summaryRanged.data.undated, undefined, "date-bounded summary must not include undated tokens");

    const summaryAllTime = await instance.request("tokentracker-account-summary", undefined, owner, {
      from: "2026-12-16", to: "2026-12-16", tz: "UTC", all_time: "1",
    });
    assert.equal(summaryAllTime.response.status, 200, JSON.stringify(summaryAllTime.data));
    assert.equal(summaryAllTime.data.totals.total_tokens, 1550 + 777);
    assert.equal(summaryAllTime.data.totals.date_unknown_tokens, 777);
    assert.equal(summaryAllTime.data.undated.total_tokens, 777);
    assert.equal(summaryAllTime.data.undated.token_split_unknown, true);
    assert.equal(summaryAllTime.data.undated.conversation_count_unknown, true);
    assert.equal(summaryAllTime.data.undated.cost_is_partial, true);

    const breakdownRanged = await instance.request("tokentracker-account-model-breakdown", undefined, owner, {
      from: "2026-12-16", to: "2026-12-16", tz: "UTC",
    });
    assert.equal(breakdownRanged.response.status, 200, JSON.stringify(breakdownRanged.data));
    const astudioRanged = breakdownRanged.data.sources.find((s) => s.source === "astudio");
    assert.ok(astudioRanged, "AStudio must appear in source/model breakdown");
    assert.equal(astudioRanged.totals.total_tokens, 1550);
    assert.equal(astudioRanged.totals.conversation_count, 3);
    assert.equal(astudioRanged.totals.conversation_count_unknown, true);
    assert.equal(astudioRanged.totals.cost_is_partial, true);
    assert.ok(!astudioRanged.models.some((m) => m.date_unknown === true), "no undated bucket in date range");

    const breakdownAllTime = await instance.request("tokentracker-account-model-breakdown", undefined, owner, {
      from: "2026-12-16", to: "2026-12-16", tz: "UTC", all_time: "1",
    });
    assert.equal(breakdownAllTime.response.status, 200, JSON.stringify(breakdownAllTime.data));
    const astudioAll = breakdownAllTime.data.sources.find((s) => s.source === "astudio");
    assert.equal(astudioAll.totals.total_tokens, 1550 + 777);
    assert.equal(astudioAll.totals.date_unknown_tokens, 777);
    const unknownBucket = astudioAll.models.find((m) => m.date_unknown === true);
    assert.ok(unknownBucket, "all-time model breakdown must carry a date-unknown bucket");
    assert.equal(unknownBucket.model_id, "date-unknown:total-only-model");
    assert.equal(unknownBucket.totals.total_tokens, 777);
    assert.equal(unknownBucket.totals.token_split_unknown, true);
    assert.equal(unknownBucket.totals.conversation_count_unknown, true);
    assert.equal(unknownBucket.totals.cost_is_partial, true);
  } finally {
    await instance.close();
  }
});