"use strict";

// Local HTTP surface for owner-confirmed funding attribution.
//
//   GET  /functions/tokentracker-funding            → { confirmations }
//   POST /functions/tokentracker-funding            → confirm/clear + list
//
// Security mirrors the welfare surface: loopback, same-origin, explicit action
// header, JSON body, no query string. The local mutation token is enforced by
// the local-api router before this handler runs.

const { isLoopbackHostname } = require("../loopback-host");
const { hasAllowedLoopbackOrigin } = require("../local-api/helpers");
const { readConfirmations, setConfirmation } = require("./funding-store");

const MAX_BODY_BYTES = 16 * 1024;

function allowed(headers, write) {
  if (!hasAllowedLoopbackOrigin(headers) || !headers.host) return false;
  if (headers["sec-fetch-site"] && headers["sec-fetch-site"] !== "same-origin") return false;
  try {
    const local = new URL("http://" + headers.host);
    if (!isLoopbackHostname(local.hostname) || local.host !== headers.host) return false;
    return !write || (headers.origin === local.origin && headers["x-nectarlet-action"] === "funding");
  } catch {
    return false;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => { if (!settled) { settled = true; reject(error); } };
    const push = (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += buffer.length;
      if (size > MAX_BODY_BYTES) { fail(Object.assign(new Error("payload_too_large"), { code: "payload_too_large", status: 413 })); return; }
      chunks.push(buffer);
    };
    const finish = () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks).toString("utf8")); } };
    if (req && typeof req[Symbol.asyncIterator] === "function") {
      (async () => {
        try { for await (const chunk of req) push(chunk); finish(); } catch (error) { fail(error); }
      })();
      return;
    }
    if (req && typeof req.on === "function") {
      req.on("data", push);
      req.on("end", finish);
      req.on("error", (error) => fail(error));
      return;
    }
    finish();
  });
}

function createFundingHandler({ trackerDir, home, now = () => new Date() } = {}) {
  const opts = trackerDir || home ? { trackerDir, home } : {};
  return async (req, res, url) => {
    const send = (data, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(data));
      return true;
    };
    const method = String(req.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "POST") return send({ error: "method" }, 405);
    if (!allowed(req.headers || {}, method === "POST")) return send({ error: "origin" }, 403);
    if (method === "GET") return send({ confirmations: readConfirmations(opts) });
    if (url.search) return send({ error: "unexpected_input" }, 400);
    const contentType = String(req.headers?.["content-type"] || "").toLowerCase();
    if (!contentType.startsWith("application/json")) return send({ error: "invalid_content_type" }, 400);
    try {
      const raw = await readBody(req);
      let body;
      try { body = raw ? JSON.parse(raw) : null; } catch { return send({ error: "invalid_body" }, 400); }
      if (!body || typeof body !== "object" || Array.isArray(body)) return send({ error: "invalid_body" }, 400);
      const action = typeof body.action === "string" ? body.action : "confirm";
      if (action !== "confirm" && action !== "clear") return send({ error: "unknown_action" }, 400);
      const at = typeof now === "function" ? new Date(Number(now()) || Date.now()).toISOString() : new Date().toISOString();
      const confirmations = setConfirmation(
        body.source,
        action === "clear" ? "unknown" : body.funding,
        { at, ...opts },
      );
      return send({ ok: true, confirmations });
    } catch (error) {
      if (error?.code === "invalid_source" || error?.code === "invalid_funding") return send({ error: error.code }, 400);
      if (error?.status === 413) return send({ error: "payload_too_large" }, 413);
      return send({ error: "internal" }, 500);
    }
  };
}

module.exports = { createFundingHandler, MAX_BODY_BYTES };
