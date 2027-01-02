"use strict";

// Local HTTP surface for the unified welfare service.
//
//   GET  /functions/tokentracker-welfare?day=YYYY-MM-DD   → snapshot
//   POST /functions/tokentracker-welfare                   → mutation + snapshot
//
// Mutations mirror the check-in route's security contract: loopback only,
// same-origin, an explicit `x-nectarlet-action: welfare` header and a JSON body
// with no query string. The body is bounded and every input is validated by the
// service; no credential ever crosses this boundary.

const { isLoopbackHostname } = require("../../loopback-host");
const { hasAllowedLoopbackOrigin } = require("../../local-api/helpers");
const { createWelfareService, WelfareError } = require("./service");
const { validDay } = require("./ledger");

const MAX_BODY_BYTES = 128 * 1024;
const ACTIONS = new Set(["sync", "register", "account_add", "account_rename", "account_remove"]);

function allowed(headers, write) {
  if (!hasAllowedLoopbackOrigin(headers) || !headers.host) return false;
  if (headers["sec-fetch-site"] && headers["sec-fetch-site"] !== "same-origin") return false;
  try {
    const local = new URL("http://" + headers.host);
    if (!isLoopbackHostname(local.hostname) || local.host !== headers.host) return false;
    return !write || (headers.origin === local.origin && headers["x-nectarlet-action"] === "welfare");
  } catch {
    return false;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const push = (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += buffer.length;
      if (size > MAX_BODY_BYTES) {
        fail(new WelfareError("payload_too_large", 413));
        return;
      }
      chunks.push(buffer);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    if (req && typeof req[Symbol.asyncIterator] === "function") {
      (async () => {
        try {
          for await (const chunk of req) push(chunk);
          finish();
        } catch (error) {
          fail(error);
        }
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

function parseJson(text) {
  if (!text) throw new WelfareError("invalid_body");
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new WelfareError("invalid_body");
    return parsed;
  } catch (error) {
    if (error instanceof WelfareError) throw error;
    throw new WelfareError("invalid_body");
  }
}

function createWelfareHandler({ trackerDir, home, registry = null, now = () => Date.now(), disabled = false, service = null } = {}) {
  const welfare = service || createWelfareService({ trackerDir, home, registry, now });
  return async (req, res, url) => {
    const send = (data, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(data));
      return true;
    };
    const method = String(req.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "POST") return send({ error: "method" }, 405);
    if (!allowed(req.headers || {}, method === "POST")) return send({ error: "origin" }, 403);
    if (disabled) return send({ error: "unavailable" }, 409);

    if (method === "GET") {
      const params = new URL(url);
      const day = params.searchParams.get("day");
      if (day != null && !validDay(day)) return send({ error: "invalid_day" }, 400);
      return send(welfare.snapshot(day ? { day } : {}));
    }

    if (url.search) return send({ error: "unexpected_input" }, 400);
    const contentType = String(req.headers?.["content-type"] || "").toLowerCase();
    if (!contentType.startsWith("application/json")) return send({ error: "invalid_content_type" }, 400);
    try {
      const body = parseJson(await readBody(req));
      const action = typeof body.action === "string" ? body.action : "";
      if (!ACTIONS.has(action)) return send({ error: "unknown_action" }, 400);
      if (action === "sync") {
        const snapshot = welfare.sync({
          legacy: body.legacy && typeof body.legacy === "object" ? body.legacy : {},
          day: validDay(body.day) ? body.day : undefined,
        });
        return send({ ok: true, snapshot });
      }
      if (action === "register") {
        const result = welfare.registerBatch({ rows: body.rows, day: body.day, opId: body.opId });
        return send({ ok: true, receipts: result.receipts, snapshot: result.snapshot });
      }
      if (action === "account_add") {
        const result = welfare.addAccount({
          id: body.id, platform: body.platform, label: body.label, addedAt: body.addedAt,
        });
        return send({ ok: true, account: result.account, snapshot: result.snapshot });
      }
      if (action === "account_rename") {
        const result = welfare.renameAccount({ id: body.id, label: body.label });
        return send({ ok: true, account: result.account, snapshot: result.snapshot });
      }
      const result = welfare.removeAccount({ id: body.id });
      return send({ ok: true, removed: result.removed, snapshot: result.snapshot });
    } catch (error) {
      if (error instanceof WelfareError) return send({ error: error.code }, error.status);
      return send({ error: "internal" }, 500);
    }
  };
}

module.exports = { createWelfareHandler, MAX_BODY_BYTES };
