"use strict";

const fs = require("node:fs");
const path = require("node:path");

async function handleGithubStars({ req, res, json }) {
  // Star count for the dashboard pill, proxied through the local server:
  // optional local token (github-stars.js) + one shared cache, so the
  // webviews never burn the anonymous api.github.com budget themselves.
  const method = String(req.method || "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    json(res, { error: "Method Not Allowed" }, 405);
    return true;
  }
  try {
    const { fetchGithubStarsServer } = require("../github-stars");
    const info = await fetchGithubStarsServer();
    json(res, info || { stars: null, fetchedAt: null, source: "unavailable" });
  } catch (error) {
    json(res, { error: `GitHub star fetch error: ${error?.message || error}` }, 502);
  }
  return true;
}

function sendQueueRevision({ res, json, qp, readAccountUploadState }) {
  let stat;
  try { stat = fs.statSync(qp); }
  catch {
    json(res, { revision: "" });
    return true;
  }
  json(res, {
    revision: `${stat.mtimeMs}:${stat.size}:${readAccountUploadState()}`,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
  });
  return true;
}

function sendTelemetryPreference({ res, json, qp }) {
  const { isTelemetryDisabled } = require("../telemetry");
  let config = {};
  try {
    config = JSON.parse(fs.readFileSync(path.join(path.dirname(qp), "config.json"), "utf8")) || {};
  } catch {
    config = {};
  }
  json(res, { disabled: isTelemetryDisabled({ env: process.env, config }) });
  return true;
}

module.exports = { handleGithubStars, sendQueueRevision, sendTelemetryPreference };
