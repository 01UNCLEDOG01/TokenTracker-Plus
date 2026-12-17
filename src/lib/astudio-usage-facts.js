"use strict";

// Persistent, content-free usage facts for AStudio.
//
// The AStudio state database keeps only a rolling window of runtime events and
// the overlay rollout logs can be rotated by the app. Both are useful evidence
// while present, but neither is a durable ledger. This module keeps the small
// set of facts we actually need (request/call identity, model, time, token
// usage, validation and reconciliation diagnostics) in a versioned JSON file
// next to the local tracker queue. It deliberately stores no prompts, replies,
// titles, paths or tool payloads.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { getOrCreateMachineId } = require("./machine-id");

const FACTS_SCHEMA = 1;
const FACTS_LOCK_STALE_MS = 300_000;
const FACTS_LOCK_HEARTBEAT_MS = 30_000;

function resolveAstudioFactsPath(home) {
  return path.join(path.resolve(String(home || "")), ".tokentracker", "tracker", "astudio-usage-facts.json");
}

function resolveAstudioOverlaySessionsRoot(dbPath) {
  const dataRoot = path.dirname(path.dirname(path.resolve(String(dbPath))));
  return path.join(dataRoot, "acode-home-overlay", "sessions");
}

function resolveAstudioDeviceId(home) {
  const queuePath = path.join(path.resolve(String(home || "")), ".tokentracker", "tracker", "queue.jsonl");
  try {
    return getOrCreateMachineId(queuePath);
  } catch {
    return null;
  }
}

function finiteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function usableTokenNumber(value) {
  const n = finiteNumber(value);
  return n != null && n >= 0 ? n : null;
}

function normalizeModelId(raw) {
  const value = String(raw == null ? "" : raw).trim();
  if (!value) return "unknown";
  if (value.startsWith("builtin/")) {
    const encoded = value.slice("builtin/".length);
    try {
      const decoded = Buffer.from(encoded, "base64").toString("utf8");
      if (decoded && /^[\x20-\x7e]+$/.test(decoded)) return decoded;
    } catch {
      /* fall through to the raw id */
    }
  }
  return value;
}

function fieldsFromNumbers(values) {
  return {
    inputInclusive: values.inputInclusive,
    cached: values.cached,
    output: values.output,
    reasoning: values.reasoning,
  };
}

function extractGatewayUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  return {
    inputInclusive: raw.inputTokens,
    cached: raw.cachedInputTokens,
    output: raw.outputTokens,
    reasoning: raw.reasoningOutputTokens,
  };
}

function extractRolloutUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  return {
    inputInclusive: raw.input_tokens,
    cached: raw.cached_input_tokens,
    output: raw.output_tokens,
    reasoning: raw.reasoning_output_tokens,
  };
}

function extractThreadTotalsUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  return {
    inputInclusive: raw.totalInputTokens,
    cached: raw.totalCachedInputTokens,
    output: raw.totalOutputTokens,
    reasoning: raw.totalReasoningOutputTokens,
  };
}

function extractThreadDeltaUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  return {
    inputInclusive: raw.inputTokens,
    cached: raw.cachedInputTokens,
    output: raw.outputTokens,
    reasoning: raw.reasoningOutputTokens,
  };
}

function validateUsageFields(fields) {
  const errors = [];
  const missing = [];
  const values = {};
  for (const key of ["inputInclusive", "cached", "output", "reasoning"]) {
    const inputValue = fields && fields[key];
    const present = inputValue !== undefined && inputValue !== null && inputValue !== "";
    if (!present) {
      missing.push(key);
      // cached/reasoning are commonly omitted when zero. Input/output are the
      // critical fields; without them the call cannot be counted at all.
      values[key] = key === "cached" || key === "reasoning" ? 0 : null;
      continue;
    }
    const n = usableTokenNumber(inputValue);
    if (n == null) {
      errors.push(`${key}_invalid`);
      values[key] = null;
      continue;
    }
    values[key] = n;
  }
  if (values.inputInclusive == null) errors.push("missing_input");
  if (values.output == null) errors.push("missing_output");
  if (values.inputInclusive != null && values.cached != null && values.cached > values.inputInclusive) {
    errors.push("cached_exceeds_input");
  }
  if (values.output != null && values.reasoning != null && values.reasoning > values.output) {
    errors.push("reasoning_exceeds_output");
  }
  const valid = errors.length === 0;
  const raw = valid
    ? fieldsFromNumbers(values)
    : {
        inputInclusive: values.inputInclusive,
        cached: values.cached,
        output: values.output,
        reasoning: values.reasoning,
      };
  let canonical = null;
  if (valid) {
    canonical = {
      input_tokens: values.inputInclusive - values.cached,
      cached_input_tokens: values.cached,
      cache_creation_input_tokens: 0,
      output_tokens: values.output,
      reasoning_output_tokens: values.reasoning,
      // raw inclusive input + output; cached is a subset of input and
      // reasoning is a subset of output, so neither is added again.
      total_tokens: values.inputInclusive + values.output,
    };
  }
  return { valid, errors, missing, raw, canonical };
}

function usageRawEqual(a, b) {
  if (!a || !b) return false;
  return (
    Number(a.inputInclusive) === Number(b.inputInclusive) &&
    Number(a.cached) === Number(b.cached) &&
    Number(a.output) === Number(b.output) &&
    Number(a.reasoning) === Number(b.reasoning)
  );
}

function usageCanonicalEqual(a, b) {
  if (!a || !b) return false;
  return (
    Number(a.input_tokens) === Number(b.input_tokens) &&
    Number(a.cached_input_tokens) === Number(b.cached_input_tokens) &&
    Number(a.output_tokens) === Number(b.output_tokens) &&
    Number(a.reasoning_output_tokens) === Number(b.reasoning_output_tokens)
  );
}

function subtractUsage(current, previous) {
  return {
    inputInclusive: Number(current.inputInclusive) - Number(previous.inputInclusive),
    cached: Number(current.cached) - Number(previous.cached),
    output: Number(current.output) - Number(previous.output),
    reasoning: Number(current.reasoning) - Number(previous.reasoning),
  };
}

function usageHasAny(raw) {
  return Boolean(
    raw &&
      (Number(raw.inputInclusive) || Number(raw.cached) || Number(raw.output) || Number(raw.reasoning)),
  );
}

function emptyLedger() {
  return { schema: FACTS_SCHEMA, devices: {} };
}

function createDeviceBucket() {
  return {
    threads: {},
    requests: {},
    calls: {},
    links: {},
    rollout_sources: {},
    diagnostics: {},
    updated_at: null,
  };
}

async function loadAstudioFacts(home) {
  const file = resolveAstudioFactsPath(home);
  let serialized = null;
  let ledger = emptyLedger();
  let persistenceBlocked = false;
  try {
    serialized = await fs.promises.readFile(file, "utf8");
    const parsed = JSON.parse(serialized);
    if (parsed && parsed.schema === FACTS_SCHEMA && parsed.devices && typeof parsed.devices === "object") {
      ledger = parsed;
    }
  } catch (error) {
    if (error?.code !== "ENOENT") {
      // A corrupt or future-version file is preserved for inspection; we do
      // not silently replace it with an empty ledger.
      try {
        const corruptPath = `${file}.corrupt-${Date.now()}`;
        await fs.promises.rename(file, corruptPath);
      } catch {
        // If the corrupt file could not be quarantined, never overwrite it
        // with a fresh empty ledger; keep serving in-memory rows read-only.
        persistenceBlocked = true;
      }
    }
  }
  const deviceId = resolveAstudioDeviceId(home);
  const deviceKey = deviceId || "local-unidentified";
  if (!ledger.devices[deviceKey]) ledger.devices[deviceKey] = createDeviceBucket();
  return { file, ledger, deviceId, deviceKey, bucket: ledger.devices[deviceKey], serialized, persistenceBlocked };
}

async function saveAstudioFactsIfChanged(store) {
  if (!store || !store.bucket || store.persistenceBlocked) return false;
  const bucket = store.bucket;
  for (const key of Object.keys(bucket)) {
    if (key === "updated_at") continue;
    if (key === "threads" || key === "requests" || key === "calls" || key === "links" || key === "rollout_sources" || key === "diagnostics") {
      if (!bucket[key] || typeof bucket[key] !== "object") bucket[key] = {};
    }
  }
  const deviceId = store.deviceId || "local-unidentified";
  for (const request of Object.values(bucket.requests)) request.device_id = deviceId;
  for (const call of Object.values(bucket.calls)) call.device_id = deviceId;
  for (const thread of Object.values(bucket.threads)) thread.device_id = deviceId;
  const preliminary = JSON.stringify(store.ledger);
  if (preliminary === String(store.serialized || "").trim()) return false;
  bucket.updated_at = new Date().toISOString();
  const next = JSON.stringify(store.ledger);
  await fs.promises.mkdir(path.dirname(store.file), { recursive: true });
  const tmpDir = await fs.promises.mkdtemp(path.join(path.dirname(store.file), ".astudio-facts-"));
  const tmp = path.join(tmpDir, "ledger.json");
  try {
    await fs.promises.writeFile(tmp, `${next}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await fs.promises.rename(tmp, store.file);
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
  store.serialized = `${next}\n`;
  return true;
}

// A short-lived lock directory next to the ledger serializes the load/merge/save
// cycle across TokenTracker processes. A unique empty owner subdirectory
// identifies the holder; release only removes our own marker and the lock
// directory, and a crashed process's lock is reclaimed after the stale window.
// No user data or recursive delete is involved.
async function acquireAstudioFactsLock(factsFile, { timeoutMs = 10_000, pollMs = 50 } = {}) {
  const lockPath = `${factsFile}.lock`;
  const started = Date.now();
  while (true) {
    const token = crypto.randomUUID();
    try {
      await fs.promises.mkdir(path.dirname(factsFile), { recursive: true });
      await fs.promises.mkdir(lockPath);
      const ownerPath = path.join(lockPath, token);
      try {
        await fs.promises.mkdir(ownerPath);
      } catch (error) {
        await fs.promises.rmdir(lockPath).catch(() => {});
        throw error;
      }
      const timer = setInterval(async () => {
        try {
          const now = new Date();
          await fs.promises.utimes(lockPath, now, now);
        } catch {
          clearInterval(timer);
        }
      }, FACTS_LOCK_HEARTBEAT_MS);
      timer.unref?.();
      return {
        path: lockPath,
        token,
        ownerPath,
        release: async () => {
          clearInterval(timer);
          // Our unique marker is the ownership proof: if a stale reclaimer
          // removed it, this release cannot remove another process's lock.
          try {
            await fs.promises.rmdir(ownerPath);
          } catch {
            return;
          }
          try {
            await fs.promises.rmdir(lockPath);
          } catch {
            /* already released or reclaimed as stale */
          }
        },
      };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const stat = await fs.promises.stat(lockPath);
        if (Date.now() - stat.mtimeMs > FACTS_LOCK_STALE_MS) {
          const entries = await fs.promises.readdir(lockPath, { withFileTypes: true }).catch(() => []);
          for (const entry of entries) {
            if (entry.isDirectory()) {
              await fs.promises.rmdir(path.join(lockPath, entry.name)).catch(() => {});
            }
          }
          await fs.promises.rmdir(lockPath).catch(() => {});
          continue;
        }
      } catch {
        /* lock disappeared between checks; retry */
      }
      if (Date.now() - started >= timeoutMs) return null;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
}

function listRolloutFiles(root) {
  const out = [];
  if (!root || !fs.existsSync(root)) return out;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
    }
  }
  return out.sort();
}

function parseRolloutBuffer(buffer, relKey) {
  const text = buffer.toString("utf8");
  const lines = text.split("\n");
  let sessionId = null;
  let currentModelRaw = null;
  let currentModel = "unknown";
  let prevTotal = null;
  const calls = [];
  const keyCounts = new Map();
  const anomalies = {
    invalid_json: 0,
    missing_usage: 0,
    invalid_usage: 0,
    zero_delta: 0,
    counter_reset: 0,
    prefix_unattributed: 0,
  };
  const nowIso = new Date().toISOString();

  function addCall(raw, timestamp, model, modelRaw, sourceTotal, flags = {}) {
    if (!timestamp || !raw) return;
    const validation = validateUsageFields(raw);
    if (!usageHasAny(raw) && validation.valid) return;
    const ensureDate = (() => {
      const ms = Date.parse(timestamp);
      return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
    })();
    if (!ensureDate) {
      anomalies.invalid_usage += 1;
      return;
    }
    const base = `rollout:${sessionId || relKey}:${ensureDate}:${sourceTotal.inputInclusive}:${sourceTotal.cached}:${sourceTotal.output}:${sourceTotal.reasoning}`;
    const seen = keyCounts.get(base) || 0;
    keyCounts.set(base, seen + 1);
    const callKey = seen ? `${base}#${seen + 1}` : base;
    calls.push({
      call_key: callKey,
      thread_id: null,
      provider_thread_id: sessionId,
      occurred_at: ensureDate,
      date_quality: "exact_event",
      model_raw: modelRaw || null,
      model,
      model_source: "rollout_turn_context",
      requested_model: model,
      effective_model: null,
      usage_raw: validation.raw,
      validation: {
        valid: validation.valid,
        errors: validation.errors,
        missing: validation.missing,
      },
      usage_canonical: validation.canonical,
      request_id: null,
      request_id_source: null,
      match_status: validation.valid ? "rollout_only" : "rollout_invalid",
      call_source: "rollout_token_count",
      rollout_usage_raw: validation.raw,
      rollout_model: model,
      gateway_locked: false,
      gateway_revision: null,
      revision: 0,
      observed_at: nowIso,
      flags,
    });
  }

  for (const line of lines) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      anomalies.invalid_json += 1;
      continue;
    }
    const payload = record && record.payload && typeof record.payload === "object" ? record.payload : {};
    if (record?.type === "session_meta") {
      const id = payload.id || payload.session_id;
      if (typeof id === "string" && id) sessionId = id;
      continue;
    }
    if (record?.type === "turn_context") {
      if (payload.model) {
        currentModelRaw = String(payload.model);
        currentModel = normalizeModelId(payload.model);
      }
      continue;
    }
    if (record?.type !== "event_msg" || payload.type !== "token_count" || !payload.info) continue;
    const timestamp = record.timestamp;
    if (!timestamp || !Number.isFinite(Date.parse(timestamp))) {
      anomalies.invalid_usage += 1;
      continue;
    }
    const totalFields = extractRolloutUsage(payload.info.total_token_usage);
    if (!totalFields) {
      anomalies.missing_usage += 1;
      continue;
    }
    const totalCheck = validateUsageFields(totalFields);
    if (!totalCheck.valid) {
      anomalies.invalid_usage += 1;
      prevTotal = null;
      continue;
    }
    const total = totalCheck.raw;
    if (prevTotal === null) {
      const lastFields = extractRolloutUsage(payload.info.last_token_usage);
      const lastCheck = lastFields ? validateUsageFields(lastFields) : null;
      if (lastCheck?.valid && usageHasAny(lastCheck.raw)) {
        // A normal rollout starts with total == last. If the file starts after
        // some earlier calls (total > last), keep only the last call dated and
        // let reconciliation carry the earlier prefix as an undated remainder.
        if (usageRawEqual(lastCheck.raw, total)) {
          addCall(lastCheck.raw, timestamp, currentModel, currentModelRaw, total);
        } else {
          addCall(lastCheck.raw, timestamp, currentModel, currentModelRaw, total);
          anomalies.prefix_unattributed +=
            Math.max(0, Number(total.inputInclusive) - Number(lastCheck.raw.inputInclusive)) +
            Math.max(0, Number(total.output) - Number(lastCheck.raw.output));
        }
      } else {
        addCall(total, timestamp, currentModel, currentModelRaw, total);
      }
      prevTotal = total;
      continue;
    }
    const delta = subtractUsage(total, prevTotal);
    const anyNegative = Object.values(delta).some((value) => value < 0);
    if (anyNegative) {
      anomalies.counter_reset += 1;
      const lastFields = extractRolloutUsage(payload.info.last_token_usage);
      const lastCheck = lastFields ? validateUsageFields(lastFields) : null;
      if (lastCheck?.valid && usageHasAny(lastCheck.raw)) {
        addCall(lastCheck.raw, timestamp, currentModel, currentModelRaw, total, { counter_reset: true });
      }
      prevTotal = total;
      continue;
    }
    if (!usageHasAny(delta)) {
      const lastFields = extractRolloutUsage(payload.info.last_token_usage);
      const lastCheck = lastFields ? validateUsageFields(lastFields) : null;
      if (lastCheck?.valid && usageHasAny(lastCheck.raw)) {
        // Context-compaction snapshots can carry a non-zero last_token_usage
        // while the cumulative counter did not move. They are not new billed
        // calls; count them as anomalies and keep the cumulative delta as the
        // authority.
        anomalies.zero_delta += 1;
      }
      prevTotal = total;
      continue;
    }
    addCall(delta, timestamp, currentModel, currentModelRaw, total);
    prevTotal = total;
  }
  return { sessionId, calls, anomalies };
}

async function readRolloutUsageFacts(sessionsRoot, existingSources = {}) {
  const result = {
    calls: [],
    parsedSources: {},
    unchangedFiles: 0,
    parsedFiles: 0,
    files: [],
    diagnostics: {},
  };
  const files = listRolloutFiles(sessionsRoot);
  result.files = files.map((file) => {
    try {
      const stat = fs.statSync(file);
      return { rel: path.relative(sessionsRoot, file).split(path.sep).join("/"), size: stat.size, mtimeMs: stat.mtimeMs };
    } catch {
      return null;
    }
  }).filter(Boolean);
  for (const file of files) {
    const relKey = path.relative(sessionsRoot, file).split(path.sep).join("/");
    let handle;
    try {
      handle = await fs.promises.open(file, "r");
    } catch {
      result.diagnostics.unreadableFiles = (result.diagnostics.unreadableFiles || 0) + 1;
      continue;
    }
    try {
      let stat;
      try {
        stat = await handle.stat();
      } catch {
        result.diagnostics.unreadableFiles = (result.diagnostics.unreadableFiles || 0) + 1;
        continue;
      }
      const existing = existingSources[relKey];
      if (existing && existing.bytes === stat.size && existing.mtime_ms === stat.mtimeMs) {
        result.unchangedFiles += 1;
        continue;
      }
      let buffer;
      try {
        buffer = await handle.readFile();
      } catch {
        result.diagnostics.unreadableFiles = (result.diagnostics.unreadableFiles || 0) + 1;
        continue;
      }
      const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
      if (existing && existing.sha256 === sha256) {
        result.unchangedFiles += 1;
        result.parsedSources[relKey] = { ...existing, bytes: stat.size, mtime_ms: stat.mtimeMs };
        continue;
      }
      const parsed = parseRolloutBuffer(buffer, relKey);
      if (!parsed.sessionId) {
        const match = path.basename(file).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
        if (match) parsed.sessionId = match[0];
      }
      for (const call of parsed.calls) {
        call.provider_thread_id = call.provider_thread_id || parsed.sessionId || null;
      }
      result.calls.push(...parsed.calls);
      result.parsedFiles += 1;
      result.parsedSources[relKey] = {
        sha256,
        bytes: buffer.length,
        mtime_ms: stat.mtimeMs,
        session_id: parsed.sessionId || null,
        parsed_at: new Date().toISOString(),
        call_count: parsed.calls.length,
        anomalies: parsed.anomalies,
        rel_path: relKey,
      };
    } finally {
      await handle.close().catch(() => {});
    }
  }
  return result;
}

function mergeRolloutCalls(bucket, calls) {
  let changed = false;
  for (const incoming of calls) {
    if (!incoming || !incoming.call_key) continue;
    const existing = bucket.calls[incoming.call_key];
    if (!existing) {
      bucket.calls[incoming.call_key] = incoming;
      changed = true;
      continue;
    }
    if (existing.call_source === "gateway_request") {
      // A rollout call arriving later is merged by mergeGatewayRequestsAndLinks.
      continue;
    }
    // A gateway settlement, once linked, owns the billed usage/model for that
    // request. Re-parsing a rollout file must not revert a revision.
    if (existing.gateway_locked) {
      let next = existing;
      if (incoming.model && existing.rollout_model !== incoming.model) {
        next = { ...next, rollout_model: incoming.model, model_raw: incoming.model_raw ?? next.model_raw, revision: Number(next.revision || 0) + 1 };
      }
      if (incoming.occurred_at && next.occurred_at !== incoming.occurred_at) {
        next = { ...next, occurred_at: incoming.occurred_at, revision: Number(next.revision || 0) + 1 };
      }
      if (next !== existing) {
        bucket.calls[incoming.call_key] = next;
        changed = true;
      }
      continue;
    }
    const usageChanged = !usageRawEqual(existing.usage_raw, incoming.usage_raw);
    const modelChanged = existing.model !== incoming.model;
    const next = {
      ...existing,
      ...incoming,
      thread_id: existing.thread_id || incoming.thread_id || null,
      request_id: existing.request_id || null,
      request_id_source: existing.request_id_source || null,
      rollout_usage_raw: incoming.usage_raw,
      rollout_model: incoming.model,
      revision: usageChanged || modelChanged ? Number(existing.revision || 0) + 1 : Number(existing.revision || 0),
    };
    if (JSON.stringify(next) !== JSON.stringify(existing)) {
      bucket.calls[incoming.call_key] = next;
      changed = true;
    }
  }
  return changed;
}

function bindRolloutCallsToThread(bucket, threadId, providerThreadId) {
  let changed = false;
  if (!providerThreadId) return false;
  for (const call of Object.values(bucket.calls)) {
    if (call.call_source !== "rollout_token_count") continue;
    if (call.provider_thread_id !== providerThreadId) continue;
    if (call.thread_id !== threadId) {
      call.thread_id = threadId;
      changed = true;
    }
  }
  return changed;
}

function timeDistanceMs(a, b) {
  const ams = Date.parse(a);
  const bms = Date.parse(b);
  if (!Number.isFinite(ams) || !Number.isFinite(bms)) return Number.POSITIVE_INFINITY;
  return Math.abs(ams - bms);
}

function findRolloutCandidate(calls, request, { exactOnly = false } = {}) {
  const candidates = calls.filter(
    (call) =>
      call &&
      call.call_source === "rollout_token_count" &&
      !call.request_id &&
      call.validation?.valid &&
      call.provider_thread_id === request.provider_thread_id,
  );
  const exact = candidates
    .filter((call) => usageRawEqual(call.usage_raw, request.usage_raw) && timeDistanceMs(call.occurred_at, request.at) <= 120000)
    .sort((a, b) => timeDistanceMs(a.occurred_at, request.at) - timeDistanceMs(b.occurred_at, request.at));
  if (exact.length) {
    return { call: exact[0], match: "exact_usage_time" };
  }
  if (exactOnly) return null;
  const nearby = candidates
    .map((call) => ({ call, distance: timeDistanceMs(call.occurred_at, request.at) }))
    .filter((entry) => entry.distance <= 15000)
    .sort((a, b) => a.distance - b.distance);
  if (!nearby.length) return null;
  if (nearby.length > 1 && nearby[0].distance + 1000 >= nearby[1].distance) {
    // Two different calls are almost equally close; do not guess which one a
    // revised settlement belongs to.
    return null;
  }
  return { call: nearby[0].call, match: "time_window_revision" };
}

function makeGatewayRequestFact(raw, threadId, providerThreadId, observedAt) {
  const validation = validateUsageFields(extractGatewayUsage(raw.usage) || {});
  const requested = raw.requestedModel ? normalizeModelId(raw.requestedModel) : null;
  const effective = raw.effectiveModel ? normalizeModelId(raw.effectiveModel) : null;
  const model = effective || requested || "unknown";
  return {
    request_id: raw.requestId,
    response_id: raw.responseId || null,
    thread_id: threadId,
    provider_thread_id: providerThreadId || null,
    at: raw.at || null,
    sequence: raw.sequence,
    requested_model: requested,
    effective_model: effective,
    model,
    model_source: effective ? "gateway_effective" : requested ? "gateway_requested" : "unknown",
    usage_raw: validation.raw,
    validation: { valid: validation.valid, errors: validation.errors, missing: validation.missing },
    valid: validation.valid,
    usage_canonical: validation.canonical,
    revision: 0,
    observed_at: observedAt,
  };
}

function mergeGatewayRequest(bucket, raw, threadId, providerThreadId) {
  if (!raw || !raw.requestId) return { changed: false, linkedCallKey: null };
  const nowIso = new Date().toISOString();
  const incoming = makeGatewayRequestFact(raw, threadId, providerThreadId, nowIso);
  const existing = bucket.requests[raw.requestId];
  if (existing) {
    const sameShape =
      usageRawEqual(existing.usage_raw, incoming.usage_raw) &&
      existing.model === incoming.model &&
      existing.requested_model === incoming.requested_model &&
      existing.effective_model === incoming.effective_model &&
      existing.at === incoming.at;
    if (existing.validation?.valid && !incoming.validation.valid) {
      // A malformed later event must not erase a previously valid confirmed
      // request. Preserve it as an explicit invalid revision awaiting repair.
      const invalidCount = Number(existing.invalid_revision_count || 0) + 1;
      if (
        !existing.pending_invalid_revision ||
        !usageRawEqual(existing.pending_invalid_revision.usage_raw, incoming.usage_raw) ||
        existing.pending_invalid_revision.errors?.join(",") !== incoming.validation.errors.join(",")
      ) {
        existing.pending_invalid_revision = {
          usage_raw: incoming.usage_raw,
          errors: incoming.validation.errors,
          at: incoming.at,
          sequence: incoming.sequence,
          observed_at: nowIso,
        };
        existing.invalid_revision_count = invalidCount;
        bucket.requests[raw.requestId] = existing;
        return { changed: true, linkedCallKey: bucket.links[raw.requestId] || null };
      }
      return { changed: false, linkedCallKey: bucket.links[raw.requestId] || null };
    }
    if (existing.sequence != null && incoming.sequence != null && incoming.sequence < existing.sequence) {
      if (!sameShape) {
        existing.stale_conflict = {
          usage_raw: incoming.usage_raw,
          model: incoming.model,
          sequence: incoming.sequence,
          observed_at: nowIso,
        };
        bucket.requests[raw.requestId] = existing;
        return { changed: true, linkedCallKey: bucket.links[raw.requestId] || null };
      }
      return { changed: false, linkedCallKey: bucket.links[raw.requestId] || null };
    }
    if (sameShape) return { changed: false, linkedCallKey: bucket.links[raw.requestId] || null };
    const wasValid = Boolean(existing.validation?.valid);
    incoming.revision = Number(existing.revision || 0) + 1;
    incoming.previous_usage_raw = existing.usage_raw || null;
    incoming.previous_model = existing.model || null;
    incoming.previous_usage_canonical = existing.usage_canonical || null;
    incoming.previous_sequence = existing.sequence ?? null;
    incoming.was_previously_valid = wasValid;
    bucket.requests[raw.requestId] = incoming;
    return { changed: true, linkedCallKey: bucket.links[raw.requestId] || null };
  }
  bucket.requests[raw.requestId] = incoming;
  return { changed: true, linkedCallKey: null };
}

function applyRequestToCall(call, request, { link = false, match = null, gatewayLock = true } = {}) {
  let changed = false;
  const next = { ...call };
  if (link && next.request_id !== request.request_id) {
    next.request_id = request.request_id;
    next.request_id_source = "gateway_settlement";
    changed = true;
  }
  if (!next.thread_id && request.thread_id) {
    next.thread_id = request.thread_id;
    changed = true;
  }
  if (next.call_source !== "gateway_request") {
    if (!next.rollout_usage_raw) {
      next.rollout_usage_raw = next.usage_raw;
      changed = true;
    }
    if (!next.rollout_model) {
      next.rollout_model = next.model;
      changed = true;
    }
  }
  const effective = request.effective_model || null;
  const requested = request.requested_model || null;
  const nextModel = effective || requested || next.model;
  const usageChanged = !usageRawEqual(next.usage_raw, request.usage_raw);
  const modelChanged = next.model !== nextModel;
  if (gatewayLock) {
    if (usageChanged || modelChanged || !next.gateway_locked) {
      next.usage_raw = request.usage_raw;
      next.usage_canonical = request.usage_canonical;
      next.validation = { ...request.validation };
      next.revision = Number(next.revision || 0) + (usageChanged || modelChanged ? 1 : 0);
      changed = true;
    }
    if (!next.gateway_locked) {
      next.gateway_locked = true;
      changed = true;
    }
    if (next.gateway_revision !== request.revision) {
      next.gateway_revision = request.revision;
      changed = true;
    }
  }
  if (requested && next.requested_model !== requested) {
    next.requested_model = requested;
    changed = true;
  }
  if (next.effective_model !== effective) {
    next.effective_model = effective;
    changed = true;
  }
  if (next.model !== nextModel) {
    next.model = nextModel;
    next.model_source = effective ? "gateway_effective" : requested ? "gateway_requested" : next.model_source;
    changed = true;
  }
  if (match && next.match_status !== match) {
    next.match_status = match;
    changed = true;
  }
  return { changed, call: next };
}

function linkGatewayRequestsForThread(bucket, threadId, providerThreadId) {
  let changed = false;
  const calls = () =>
    Object.values(bucket.calls).filter(
      (call) => call.thread_id === threadId || (providerThreadId && call.thread_id == null && call.provider_thread_id === providerThreadId),
    );
  const requests = Object.values(bucket.requests).filter(
    (request) => request.thread_id === threadId || (providerThreadId && request.thread_id == null && request.provider_thread_id === providerThreadId),
  );
  for (const request of requests) {
    if (!request.validation?.valid) {
      // Preserve an invalid-but-confirmed requestId as an explicit quarantined
      // call. It never contributes tokens, but the fact remains inspectable
      // and a later valid revision can replace it.
      const callKey = `gateway:${request.request_id}`;
      const existingKey = bucket.links[request.request_id];
      if (!existingKey || !bucket.calls[existingKey]) {
        bucket.calls[callKey] = {
          call_key: callKey,
          thread_id: threadId,
          provider_thread_id: request.provider_thread_id || providerThreadId || null,
          occurred_at: request.at,
          date_quality: "exact_event",
          model_raw: request.effective_model || request.requested_model || null,
          model: request.model || "unknown",
          model_source: request.model_source || "unknown",
          requested_model: request.requested_model || null,
          effective_model: request.effective_model || null,
          usage_raw: request.usage_raw,
          validation: { ...request.validation },
          valid: false,
          usage_canonical: null,
          request_id: request.request_id,
          request_id_source: "gateway_settlement",
          match_status: "invalid_request",
          call_source: "gateway_request",
          gateway_locked: true,
          gateway_revision: request.revision,
          revision: 0,
          observed_at: request.observed_at || new Date().toISOString(),
        };
        bucket.links[request.request_id] = callKey;
        changed = true;
      }
      continue;
    }
    const linkedKey = bucket.links[request.request_id];
    let linked = linkedKey ? bucket.calls[linkedKey] : null;
    if (linked && linked.call_source === "gateway_request") {
      const candidate = findRolloutCandidate(calls(), request);
      if (candidate) {
        const migrated = applyRequestToCall(
          { ...candidate.call, thread_id: threadId, request_id: request.request_id, request_id_source: "gateway_settlement" },
          request,
          { match: candidate.match },
        );
        if (migrated.changed) {
          bucket.calls[candidate.call.call_key] = migrated.call;
          changed = true;
        }
        delete bucket.calls[linkedKey];
        bucket.links[request.request_id] = candidate.call.call_key;
        linked = migrated.call;
      }
    }
    if (linked) {
      if (linked.thread_id == null) {
        linked = { ...linked, thread_id: threadId };
        bucket.calls[linked.call_key] = linked;
        changed = true;
      }
      if (linked.validation?.valid || !linked.gateway_locked || linked.call_source === "gateway_request") {
        const updated = applyRequestToCall(
          linked,
          request,
          {
            link: true,
            // A still-unmatched gateway-only call must stay unmatched on the
            // next rescan; only a newly linked rollout call becomes linked.
            match: linked.match_status || "gateway_linked",
          },
        );
        if (updated.changed) {
          bucket.calls[linked.call_key] = updated.call;
          changed = true;
        }
      }
      if (bucket.links[request.request_id] !== linked.call_key) {
        bucket.links[request.request_id] = linked.call_key;
        changed = true;
      }
      continue;
    }
    const candidate = findRolloutCandidate(calls(), request);
    if (candidate) {
      const updated = applyRequestToCall(candidate.call, request, {
        link: true,
        match: candidate.match,
      });
      bucket.calls[candidate.call.call_key] = updated.call;
      bucket.links[request.request_id] = candidate.call.call_key;
      changed = true;
      continue;
    }
    // No rollout match. Preserve the confirmed requestId + usage as a call.
    // If the rollout flushes later, the gateway_request branch above will
    // migrate the link instead of keeping two calls.
    const callKey = `gateway:${request.request_id}`;
    const gatewayCall = {
      call_key: callKey,
      thread_id: threadId,
      provider_thread_id: request.provider_thread_id || providerThreadId || null,
      occurred_at: request.at,
      date_quality: "exact_event",
      model_raw: request.effective_model || request.requested_model || null,
      model: request.model || "unknown",
      model_source: request.model_source || "unknown",
      requested_model: request.requested_model || null,
      effective_model: request.effective_model || null,
      usage_raw: request.usage_raw,
      validation: { ...request.validation },
      valid: request.validation.valid,
      usage_canonical: request.usage_canonical,
      request_id: request.request_id,
      request_id_source: "gateway_settlement",
      match_status: "unmatched_gateway",
      call_source: "gateway_request",
      gateway_locked: true,
      gateway_revision: request.revision,
      revision: 0,
      observed_at: request.observed_at || new Date().toISOString(),
    };
    bucket.calls[callKey] = gatewayCall;
    bucket.links[request.request_id] = callKey;
    changed = true;
  }
  return changed;
}

function callsForThread(bucket, threadId, providerThreadId) {
  const out = [];
  for (const call of Object.values(bucket.calls)) {
    if (call.thread_id === threadId || (providerThreadId && call.thread_id == null && call.provider_thread_id === providerThreadId)) {
      out.push(call);
    }
  }
  return out;
}

module.exports = {
  FACTS_SCHEMA,
  resolveAstudioFactsPath,
  resolveAstudioOverlaySessionsRoot,
  resolveAstudioDeviceId,
  normalizeModelId,
  extractGatewayUsage,
  extractRolloutUsage,
  extractThreadTotalsUsage,
  extractThreadDeltaUsage,
  validateUsageFields,
  usageRawEqual,
  usageCanonicalEqual,
  loadAstudioFacts,
  saveAstudioFactsIfChanged,
  acquireAstudioFactsLock,
  readRolloutUsageFacts,
  mergeRolloutCalls,
  mergeGatewayRequest,
  bindRolloutCallsToThread,
  linkGatewayRequestsForThread,
  callsForThread,
};
