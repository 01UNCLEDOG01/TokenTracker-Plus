"use strict";

// 商汤小浣熊 (Office Raccoon) desktop app keeps a full agent trace under
// ~/.office-raccoon/agent/log/sessions/<session-id>.jsonl. Every model call is
// an `llm.response` event carrying the provider's own counters:
//
//   {"event":"llm.response","timestamp":"2026-10-27T05:27:05.245Z",
//    "data":{"model":"sn-deepseek-v4-1-flash-1017",
//            "usage":{"prompt_tokens":85576,"completion_tokens":7924,
//                     "total_tokens":93500,"cached_tokens":84864}}}
//
// That is usage produced INSIDE this app (it talks to SenseTime directly, not
// through the agent2api gateway), so it becomes its own `raccoon` source
// rather than hiding inside another card. Built at read time like JoyCode and
// the Qoder credit rows: the queue never sees these files.
//
// prompt_tokens is inclusive of cached_tokens (same convention as OpenAI), so
// the disjoint input is prompt - cached. total = prompt + completion, matching
// the gateway reader's arithmetic.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  bucketKey,
  toUtcHalfHourStart,
  normalizeHourlyState,
  getHourlyBucket,
  addTotals,
  enqueueTouchedBuckets,
  normalizeModelInput,
  toNonNegativeInt,
} = require("./rollout");

function raccoonOfficeSessionsDir({ home = os.homedir(), env = process.env } = {}) {
  if (env?.TOKENTRACKER_RACCOON_HOME) {
    return path.resolve(String(env.TOKENTRACKER_RACCOON_HOME));
  }
  const rootHome = home || env?.HOME || env?.USERPROFILE || os.homedir();
  return path.join(String(rootHome), ".office-raccoon", "agent", "log", "sessions");
}

function resolveRaccoonOfficeSessionFiles({ home = os.homedir(), env = process.env } = {}) {
  const dir = raccoonOfficeSessionsDir({ home, env });
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
      .map((entry) => path.join(dir, entry.name))
      .sort();
  } catch {
    return [];
  }
}

let cache = null;

// Stream JSONL chunks by raw 0x0a byte offsets so multi-hundred-MB logs never
// hit Node's string length limit and EOF half-flushed JSON lines wait for completion.
function forEachJsonEventIncremental(filePath, { startOffset = 0, onEvent } = {}) {
  let fd;
  let parsedOffset = Math.max(0, Number(startOffset) || 0);
  try {
    fd = fs.openSync(filePath, "r");
  } catch {
    return { ok: false, parsedOffset };
  }
  const buffer = Buffer.alloc(1 << 20);
  let pending = Buffer.alloc(0);
  let position = parsedOffset;
  let pendingStartOffset = parsedOffset;
  try {
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, position);
      if (read <= 0) break;
      const chunk = buffer.subarray(0, read);
      let cursor = 0;
      for (;;) {
        const nl = chunk.indexOf(0x0a, cursor);
        if (nl === -1) break;
        const slice = chunk.subarray(cursor, nl);
        const lineBytes = pending.length ? Buffer.concat([pending, slice]) : slice;
        pending = Buffer.alloc(0);
        const lineText = lineBytes.toString("utf8").replace(/\r$/, "");
        parsedOffset = position + nl + 1;
        pendingStartOffset = parsedOffset;
        cursor = nl + 1;
        if (!lineText.trim()) continue;
        try {
          const event = JSON.parse(lineText);
          if (event && typeof event === "object") onEvent?.(event);
        } catch {
          // Malformed terminated log line: skip without stalling future syncs.
        }
      }
      if (cursor < chunk.length) {
        const tail = chunk.subarray(cursor);
        pending = pending.length ? Buffer.concat([pending, Buffer.from(tail)]) : Buffer.from(tail);
      }
      position += read;
    }
    if (pending.length > 0) {
      const tailText = pending.toString("utf8").replace(/\r$/, "");
      if (!tailText.trim()) {
        parsedOffset = pendingStartOffset + pending.length;
      } else {
        try {
          const event = JSON.parse(tailText);
          parsedOffset = pendingStartOffset + pending.length;
          if (event && typeof event === "object") onEvent?.(event);
        } catch {
          // Incomplete trailing JSON object (no trailing newline yet): leave
          // parsedOffset before it so the next incremental sync completes it.
          parsedOffset = pendingStartOffset;
        }
      }
    }
  } catch {
    return { ok: false, parsedOffset: Math.max(0, Number(startOffset) || 0) };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // already closed by the runtime; nothing left to release
    }
  }
  return { ok: true, parsedOffset };
}

function parseRaccoonUsageEvent(event) {
  if (event?.event !== "llm.response") return null;
  const usage = event.data?.usage;
  if (!usage || typeof usage !== "object") return null;
  const ms = Date.parse(event.timestamp);
  if (!Number.isFinite(ms)) return null;
  const prompt = toNonNegativeInt(usage.prompt_tokens);
  const output = toNonNegativeInt(usage.completion_tokens);
  const cached = Math.min(prompt, toNonNegativeInt(usage.cached_tokens));
  const input = prompt - cached;
  const total = prompt + output;
  if (total <= 0) return null;
  return {
    ms,
    iso: new Date(ms).toISOString(),
    model: normalizeModelInput(event.data?.model) || "unknown",
    input,
    cached,
    output,
    total,
  };
}

function hourStartFor(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  d.setUTCMinutes(0, 0, 0);
  return d.toISOString();
}

function raccoonOfficeUsageRows({ home = os.homedir(), env = process.env } = {}) {
  const dir = raccoonOfficeSessionsDir({ home, env });
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  } catch {
    return [];
  }
  const stat = [];
  for (const name of names) {
    try {
      const info = fs.statSync(path.join(dir, name));
      stat.push(`${name}:${info.size}:${info.mtimeMs}`);
    } catch {
      // file rotated away mid-scan; the next pass picks it up
    }
  }
  const cacheKey = `${dir}|${stat.join("|")}`;
  if (cache && cache.key === cacheKey) return cache.rows;

  const snapPath = path.join(dir, "sessions.snapshot.json");
  try {
    const raw = fs.readFileSync(snapPath, "utf8");
    const snap = JSON.parse(raw);
    if (snap && snap.key === cacheKey && Array.isArray(snap.rows)) {
      cache = { key: cacheKey, rows: snap.rows };
      return snap.rows;
    }
  } catch {}

  const buckets = new Map();
  let readFailed = false;
  for (const name of names) {
    const scan = forEachJsonEventIncremental(path.join(dir, name), {
      startOffset: 0,
      onEvent: (event) => {
        const parsed = parseRaccoonUsageEvent(event);
        if (!parsed) return;
        const hourStart = hourStartFor(parsed.iso);
        if (!hourStart) return;
        const key = `${parsed.model}|${hourStart}`;
        const bucket = buckets.get(key) || {
          model: parsed.model,
          hour_start: hourStart,
          input_tokens: 0,
          cached_input_tokens: 0,
          output_tokens: 0,
          total_tokens: 0,
          sessions: new Set(),
        };
        bucket.input_tokens += parsed.input;
        bucket.cached_input_tokens += parsed.cached;
        bucket.output_tokens += parsed.output;
        bucket.total_tokens += parsed.total;
        bucket.sessions.add(name);
        buckets.set(key, bucket);
      },
    });
    if (!scan.ok) readFailed = true;
  }

  const rows = [...buckets.values()]
    .map((bucket) => ({
      source: "raccoon",
      model: bucket.model,
      hour_start: bucket.hour_start,
      input_tokens: bucket.input_tokens,
      cached_input_tokens: bucket.cached_input_tokens,
      cache_creation_input_tokens: 0,
      output_tokens: bucket.output_tokens,
      reasoning_output_tokens: 0,
      total_tokens: bucket.total_tokens,
      total_cost_usd: 0,
      cost_usd: 0,
      // Calls are not conversations: count the session files that contributed.
      conversation_count: bucket.sessions.size,
      usage_precision: "reported",
    }))
    .sort((a, b) => String(a.hour_start).localeCompare(String(b.hour_start)));

  // Never cache a pass that failed to read: an empty result frozen here would
  // keep the card hidden until the fingerprint changed again.
  if (!readFailed) {
    cache = { key: cacheKey, rows };
    try {
      const tmpPath = `${snapPath}.tmp.${Date.now()}`;
      fs.writeFileSync(tmpPath, JSON.stringify({ key: cacheKey, rows }), "utf8");
      fs.renameSync(tmpPath, snapPath);
    } catch {}
  }
  return rows;
}

async function parseRaccoonIncremental({
  sessionFiles,
  cursors,
  queuePath,
  home = os.homedir(),
  env = process.env,
  onProgress,
} = {}) {
  const files = Array.isArray(sessionFiles)
    ? sessionFiles
    : resolveRaccoonOfficeSessionFiles({ home, env });
  const providerState = cursors?.raccoon && typeof cursors.raccoon === "object"
    ? cursors.raccoon
    : {};
  const fileOffsets = { ...(providerState.fileOffsets || {}) };

  if (files.length === 0) {
    cursors.raccoon = {
      ...providerState,
      fileOffsets,
      updatedAt: new Date().toISOString(),
    };
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  hourlyState.groupQueued = { ...(hourlyState.groupQueued || {}) };
  for (const [key, bucket] of Object.entries(hourlyState.buckets)) {
    if (key.startsWith("raccoon|") || key.startsWith("raccoon\x1f")) {
      hourlyState.buckets[key] = { ...bucket, totals: { ...bucket.totals } };
    }
  }

  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;

  for (let fileIdx = 0; fileIdx < files.length; fileIdx += 1) {
    const filePath = files[fileIdx];
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      continue;
    }
    const prevEntry = fileOffsets[filePath] || {};
    const prevSize = Number(prevEntry.size) || 0;
    const prevIno = prevEntry.ino;
    const resetFile = stat.size < prevSize || (typeof prevIno === "number" && prevIno !== stat.ino);
    const startOffset = resetFile ? 0 : prevSize;
    if (stat.size <= startOffset) continue;

    const seenBuckets = new Set(resetFile ? [] : (Array.isArray(prevEntry.buckets) ? prevEntry.buckets : []));
    const scan = forEachJsonEventIncremental(filePath, {
      startOffset,
      onEvent: (event) => {
        const parsed = parseRaccoonUsageEvent(event);
        if (!parsed) return;
        recordsProcessed += 1;
        const bucketStart = toUtcHalfHourStart(parsed.iso);
        if (!bucketStart) return;
        const fileBucketId = `${parsed.model}|${bucketStart}`;
        const convDelta = seenBuckets.has(fileBucketId) ? 0 : 1;
        seenBuckets.add(fileBucketId);
        const bucket = getHourlyBucket(hourlyState, "raccoon", parsed.model, bucketStart);
        addTotals(bucket.totals, {
          input_tokens: parsed.input,
          cached_input_tokens: parsed.cached,
          cache_creation_input_tokens: 0,
          output_tokens: parsed.output,
          reasoning_output_tokens: 0,
          total_tokens: parsed.total,
          billable_total_tokens: parsed.total,
          total_cost_usd: 0,
          conversation_count: convDelta,
        });
        bucket.usage_precision = "reported";
        touchedBuckets.add(bucketKey("raccoon", parsed.model, bucketStart));
        eventsAggregated += 1;
      },
    });
    if (!scan.ok) continue;

    let postStat = stat;
    try {
      postStat = fs.statSync(filePath);
    } catch {}
    fileOffsets[filePath] = {
      size: Math.min(scan.parsedOffset, postStat.size),
      mtimeMs: postStat.mtimeMs,
      ino: postStat.ino,
      buckets: Array.from(seenBuckets),
    };
    if (cb) {
      cb({
        index: fileIdx + 1,
        total: files.length,
        recordsProcessed,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  if (touchedBuckets.size > 0 && queuePath) {
    fs.mkdirSync(path.dirname(queuePath), { recursive: true });
  }
  const bucketsQueued = await enqueueTouchedBuckets({
    queuePath,
    hourlyState,
    touchedBuckets,
  });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.raccoon = {
    ...providerState,
    fileOffsets,
    updatedAt,
  };

  return { recordsProcessed, eventsAggregated, bucketsQueued };
}

module.exports = {
  raccoonOfficeUsageRows,
  raccoonOfficeSessionsDir,
  resolveRaccoonOfficeSessionFiles,
  parseRaccoonIncremental,
};
