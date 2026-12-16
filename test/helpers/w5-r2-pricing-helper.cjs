"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { computeRowCost, foldTraeRowCost, __setTraeFoldStateForTest } = require("../../src/lib/local-api");

const MODEL = "deepseek-v4.1-flash";

function windowDates() {
  const from = new Date();
  from.setUTCDate(1);
  const to = new Date();
  return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) };
}

async function seed(instance) {
  const owner = await instance.user();
  const device = (await instance.request("tokentracker-device-token-issue", {
    device_name: "R2 account", platform: "test", machine_id: randomUUID(),
  }, owner)).data.device_id;
  await instance.db.query(`INSERT INTO public.tokentracker_account_trae_evidence
    (user_id,edition,model,hits,volume) VALUES ($1,'trae-cn',$2,900,1000)
    ON CONFLICT (user_id,edition,model) DO UPDATE SET hits=EXCLUDED.hits, volume=EXCLUDED.volume`, [owner, MODEL]);
  __setTraeFoldStateForTest({ byModel: { [MODEL]: { hits: 900, volume: 1000 } }, recognizedRate: 0.9, edition: "trae-cn" });
  return { owner, device, dates: windowDates() };
}

async function insertHourly(instance, owner, device, hour, { input = 1000, cacheWrite = 0, observed = 0 }) {
  await instance.db.query(`INSERT INTO public.tokentracker_hourly
    (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
     cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
     billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
    VALUES ($1,$2,$3,'trae-cn',$4,$5,0,$6,0,0,$7,$7,1,0,$8,0,0)`,
  [owner, device, hour, MODEL, input, cacheWrite, input + cacheWrite, observed]);
}

async function issueDevice(instance, owner, name) {
  const result = await instance.request("tokentracker-device-token-issue", {
    device_name: name, platform: "test", machine_id: randomUUID(),
  }, owner);
  assert.equal(result.response.status, 200, JSON.stringify(result.data));
  return result.data.device_id;
}

function reference(rows) {
  return rows.reduce((sum, row) => sum + foldTraeRowCost(row, computeRowCost(row)), 0);
}

function pricedRowAt(hourStart, { input = 1000, cacheWrite = 0, observed = 0 } = {}) {
  return {
    model: MODEL, source: "trae-cn", hour_start: hourStart,
    input_tokens: input, cached_input_tokens: 0, cache_creation_input_tokens: cacheWrite,
    output_tokens: 0, reasoning_output_tokens: 0, cache_observed_input_tokens: observed,
  };
}

function pricedRow(day, hour, { input = 1000, cacheWrite = 0, observed = 0 }) {
  return pricedRowAt(`${day}T${hour}:00Z`, { input, cacheWrite, observed });
}

function amountFrom(slug, data) {
  switch (slug) {
    case "tokentracker-account-summary": return Number(data.totals.total_cost_usd);
    case "tokentracker-account-model-breakdown":
      return data.sources.reduce((sum, s) => sum + Number(s.totals.total_cost_usd), 0);
    case "tokentracker-account-daily":
    case "tokentracker-account-monthly":
      return data.data.reduce((sum, row) => sum + Number(row.total_cost_usd), 0);
    case "tokentracker-account-heatmap":
      return data.weeks.flat().reduce((sum, cell) => sum + Number(cell.total_cost_usd || 0), 0);
    default: return NaN;
  }
}

module.exports = {
  MODEL,
  windowDates,
  seed,
  insertHourly,
  issueDevice,
  reference,
  pricedRow,
  pricedRowAt,
  amountFrom,
};
