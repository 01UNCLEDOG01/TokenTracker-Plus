"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  FUNDINGS,
  fundingOfValue,
  summarizeValueByFunding,
} = require("../src/lib/nectarlet/value-buckets");

test("Nectarlet funding split: the four value categories stay independent", () => {
  const items = [
    { funding: "free", referenceUsd: 1.5, outlayUsd: 0, tokens: 100 },
    { funding: "subscription", referenceUsd: 4.0, outlayUsd: 0, tokens: 200 },
    { funding: "api", referenceUsd: 2.25, outlayUsd: 2.25, tokens: 300 },
    { funding: "self", referenceUsd: 0.5, outlayUsd: 0, tokens: 400 },
  ];
  const out = summarizeValueByFunding(items);
  assert.deepEqual(
    FUNDINGS.slice(0, 4).map((f) => out.by_funding[f].reference_usd),
    [1.5, 4.0, 2.25, 0.5],
    "no bucket borrows from another",
  );
  assert.equal(out.by_funding.subscription.outlay_usd, 0, "a covered subscription is not additionally charged");
  assert.equal(out.by_funding.unknown.items, 0);
  assert.equal(out.has_unknown, false);
});

test("Nectarlet funding split: an unknown or missing funding stays unknown, never free", () => {
  const items = [
    { funding: "unknown", referenceUsd: 9 },
    { referenceUsd: 9 },
    { funding: "subscription_maybe", referenceUsd: 9 },
  ];
  const out = summarizeValueByFunding(items);
  assert.equal(out.by_funding.unknown.items, 3);
  assert.equal(out.by_funding.unknown.reference_usd, 27);
  assert.equal(out.by_funding.free.reference_usd, 0, "nothing falls back into free");
  assert.equal(out.has_unknown, true);
  assert.equal(fundingOfValue(undefined), "unknown");
  assert.equal(fundingOfValue("API"), "unknown", "funding ids are exact, not fuzzy");
});

test("Nectarlet funding split: unpriced rows contribute no value and are not free", () => {
  const items = [
    { funding: "free", referenceUsd: null, tokens: 10 },
    { funding: "api", referenceUsd: undefined, tokens: 20 },
    { funding: "api", referenceUsd: "not-a-number", tokens: 30 },
    { funding: "api", referenceUsd: 3, tokens: 40 },
  ];
  const out = summarizeValueByFunding(items);
  assert.equal(out.by_funding.free.reference_usd, 0);
  assert.equal(out.by_funding.free.unpriced_items, 1);
  assert.equal(out.by_funding.free.tokens, 10, "unpriced tokens are still counted as usage");
  assert.equal(out.by_funding.api.reference_usd, 3);
  assert.equal(out.by_funding.api.unpriced_items, 2);
  assert.equal(out.has_unpriced, true);
});

test("Nectarlet funding split: outlay is reported but never presented as a receipt", () => {
  const out = summarizeValueByFunding([{ funding: "api", referenceUsd: 2, outlayUsd: 1.9 }]);
  assert.equal(out.by_funding.api.outlay_usd, 1.9);
  assert.equal(out.axes.is_receipt, false);
  assert.match(out.axes.outlay, /not a payment receipt/);
});

test("Nectarlet funding split: fundingOf can supply attribution kept elsewhere", () => {
  const items = [{ referenceUsd: 1 }, { referenceUsd: 2 }];
  const out = summarizeValueByFunding(items, { fundingOf: (item) => (item.referenceUsd === 2 ? "self" : undefined) });
  assert.equal(out.by_funding.self.reference_usd, 2);
  assert.equal(out.by_funding.unknown.reference_usd, 1, "an unresolved item is unknown, not free");
});
