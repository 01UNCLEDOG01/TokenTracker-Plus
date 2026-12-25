"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { cmdSync } = require("../src/commands/sync");
const { parseCursorCsv } = require("../src/lib/cursor-config");

const header = "Billing Item ID,Event Time,Product,Charge Category,Usage Type,Principal Type,Principal ID,Usage,Pricing Currency,Pricing Contracted,Model,User Email";
function event(id, day, product = "cursor", owner = "test-owner") {
  return [id, "2026-12-" + day + "T18:00:01Z", product, "usage", "included", "individual", owner,
    '"{""prompt-text-tokens"":""3"",""cached-prompt-text-tokens"":""4"",""completion-text-tokens"":""5""}"',
    "USD", "0", "grok-test", "private@example.invalid"].join(",");
}

test("unified event identity, redaction and product filtering", () => {
  const row = event("a",25);
  const records = parseCursorCsv([header,row,row,event("b",25,"grok-bot")].join("\n"));
  assert.equal(records.length, 1);
  assert.equal(records[0].totalTokens, 12);
  assert.doesNotMatch(JSON.stringify(records), /test-owner|private@example/);
  assert.throws(() => parseCursorCsv([header,row,event("c",25,"cursor","other")].join("\n")), /mixed-account/);
  assert.throws(() => parseCursorCsv([header,row,event("a",24)].join("\n")), /Conflicting/);
  assert.throws(() => parseCursorCsv([header,row.replace("prompt-text-tokens","future-tokens")].join("\n")), /Unsupported/);
  // Windows CRLF exports without a trailing CRLF must not falsely conflict on duplicate rows.
  const crlfDup = parseCursorCsv([header, row, row].join("\r\n"));
  assert.equal(crlfDup.length, 1);
  assert.equal(crlfDup[0].totalTokens, 12);
  // Falsy non-numeric unknown Usage fields must not bypass the allowlist.
  assert.throws(() => parseCursorCsv([header, row.replace('""prompt-text-tokens""', '""future-null"":null,""prompt-text-tokens""')].join("\n")), /Unsupported/);
  assert.throws(() => parseCursorCsv([header, row.replace('""prompt-text-tokens""', '""future-empty"":"""",""prompt-text-tokens""')].join("\n")), /Unsupported/);
});

test("explicit CSV import is local, idempotent and preserves newer and partial buckets", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-cursor-import-"));
  t.after(() => fs.rmSync(home,{recursive:true,force:true}));
  const file = path.join(home,"usage.csv");
  const load = (...rows) => {
    fs.writeFileSync(file,[header,...rows].join("\n"));
    return cmdSync(["--cursor-csv",file],{ home });
  };
  assert.equal((await load(event("a",25),event("b",25))).bucketsQueued,1);
  assert.equal((await load(event("a",25),event("b",25))).bucketsQueued,0);
  await load(event("earlier",12));
  await assert.rejects(load(event("a",25)), /Partial/);
  await assert.rejects(load(event("d",26,"cursor","other")), /account does not match/);
  const { parseCursorApiIncremental } = require("../src/lib/rollout");
  await assert.rejects(parseCursorApiIncremental({
    queuePath: path.join(home,".tokentracker","tracker","queue.jsonl"),
    records: parseCursorCsv([header,event("a",25)].join("\n")), cursors: {},
  }), /Partial/);
  const rows = fs.readFileSync(path.join(home,".tokentracker","tracker","queue.jsonl"),"utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(rows.map(r=>r.total_tokens),[24,12]);
  await assert.rejects(cmdSync(["--cursor-csv",file,"--auto"],{home}), /alone/);
});
