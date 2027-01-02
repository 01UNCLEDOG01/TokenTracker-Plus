"use strict";

// HTTP surface for the welfare claim run. The route keeps its existing contract
// (GET reports availability, POST runs one explicit batch); what changed is who
// does the work: Nectarlet's own claim runner, never an external executable.

const { isLoopbackHostname } = require("../loopback-host");
const { hasAllowedLoopbackOrigin, json } = require("../local-api/helpers");
const { activeAccounts } = require("./welfare/accounts");
const { createAdapterRegistry, createClaimRunner } = require("./welfare/claims");

// No adapters are registered by default: a platform becomes claimable only once
// its supported interface is implemented. Until then every configured account
// reports `unsupported` rather than a fabricated success.
const defaultRegistry = createAdapterRegistry();

function defaultRunner() {
  return createClaimRunner({ registry: defaultRegistry, listAccounts: () => activeAccounts() });
}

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

// `runner` may be injected by tests or by a caller that already holds one; a
// null runner means the surface is disabled (isolated data dir).
function createCheckinHandler({ runner, disabled = false } = {}) {
  const resolveRunner = () => (runner === undefined ? defaultRunner() : runner);
  return async (req, res, url) => {
    const send = (data, status) => { json(res, data, status); return true; };
    if (req.method !== "GET" && req.method !== "POST") return send({ error: "method" }, 405);
    if (!allowed(req.headers || {}, req.method === "POST")) return send({ error: "origin" }, 403);
    if (url.search || req.headers["transfer-encoding"] || Number(req.headers["content-length"] || 0) !== 0) {
      return send({ error: "unexpected_input" }, 400);
    }
    const active = disabled ? null : resolveRunner();
    if (req.method === "GET") {
      if (!active) return send({ available: false, active: false, wait: 0 });
      const { available, active: running, wait } = active.state();
      return send({ available, active: running, wait });
    }
    if (!active) return send({ error: "unavailable" }, 409);
    const outcome = await active.runExclusive();
    if (outcome.unavailable) return send({ error: "unavailable" }, 409);
    if (outcome.busy) return send({ error: "busy", wait: outcome.wait }, 409);
    return send({ results: outcome.results, wait: 60 });
  };
}

module.exports = { createCheckinHandler, defaultRegistry };
