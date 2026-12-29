"use strict";

const { isLoopbackHostname } = require("../loopback-host");
const { hasAllowedLoopbackOrigin, json } = require("../local-api/helpers");
const { findMagpie, collectMagpie } = require("./magpie");

function allowed(headers, write) {
  if (!hasAllowedLoopbackOrigin(headers) || !headers.host) return false;
  if (headers["sec-fetch-site"] && headers["sec-fetch-site"] !== "same-origin") return false;
  try {
    const local = new URL("http://" + headers.host);
    if (!isLoopbackHostname(local.hostname) || local.host !== headers.host) return false;
    return !write || (headers.origin === local.origin && headers["x-nectarlet-action"] === "daily-checkin");
  } catch {
    return false;
  }
}

// One explicit user action per batch. No timers, persisted credentials,
// background catch-up or automatic replays after an ambiguous response.
function createCheckinHandler({ find = findMagpie, collect = collectMagpie, now = Date.now } = {}) {
  let active = false;
  let availableAt = 0;
  return async (req, res, url) => {
    const send = (data, status) => { json(res, data, status); return true; };
    if (req.method !== "GET" && req.method !== "POST") return send({ error: "method" }, 405);
    if (!allowed(req.headers || {}, req.method === "POST")) return send({ error: "origin" }, 403);
    if (url.search || req.headers["transfer-encoding"] || Number(req.headers["content-length"] || 0) !== 0) {
      return send({ error: "unexpected_input" }, 400);
    }
    const file = find();
    const wait = Math.max(0, Math.ceil((availableAt - now()) / 1000));
    if (req.method === "GET") return send({ available: Boolean(file), active, wait });
    if (!file) return send({ error: "unavailable" }, 409);
    if (active || wait) return send({ error: "busy", wait }, 409);
    active = true;
    try {
      const results = await collect(file);
      return send({ results, wait: 60 });
    } catch {
      return send({ error: "unconfirmed", wait: 60 }, 502);
    } finally {
      availableAt = now() + 60_000;
      active = false;
    }
  };
}

module.exports = { createCheckinHandler };
