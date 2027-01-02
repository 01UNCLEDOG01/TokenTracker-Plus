"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const fssync = require("node:fs");
const path = require("node:path");
const { ensureDir } = require("../../fs");
const wsl = require("../../wsl-probe");
const {
  addTotals,
  bucketKey,
  cloneTotals,
  findDshJsonProperty,
  getHourlyBucket,
  getProjectBucket,
  initTotals,
  normalizeModelInput,
  parseDshJsonNumber,
  parseDshJsonString,
  parseDshUsageSlice,
  projectBucketKey,
  safeReadDir,
  subtractTotals,
  toNonNegativeInt,
  toUtcHalfHourStart,
} = require("./shared");
const { inspectDshZstdFrames, decodeDshZstd } = require("./zstd");
const { canonicalizePath } = require("./quwork-paths");

// Shared DeepSeek Harness log kernel. DSH and QuWork each own an adapter that
// supplies its own data-root discovery, source id, cursor namespace and usage
// mapping; parsing, zstd framing, seq watermarking, contribution ledgers and
// replacement validation live here so the two products share one parser.
const DSH_SESSION_LOG_MAX_BYTES = 64 * 1024 * 1024;
const DSH_SESSION_TEXT_MAX_BYTES = 128 * 1024 * 1024;
const DSH_SOURCE = "dsh";

const DSH_SESSION_LOG_PATTERN = /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/;

function isDshSessionLogName(name) {
  return typeof name === "string" && DSH_SESSION_LOG_PATTERN.test(name);
}

function parseDshVersion(name) {
  const match = typeof name === "string" ? name.match(/\.v(\d+)\.jsonl/) : null;
  return match ? parseInt(match[1], 10) : 0;
}

// Walk the harness sessions root for per-session log artifacts. The tree is
// `<sessions-root>/<project-key>/<session-id>/session[.v3].jsonl[.zstd]`; only
// the matching leaf names are collected so unrelated harness files are ignored.
async function collectDshSessionFilesUnderRoots(sessionsRoots, deps = {}) {
  const out = [];
  const seen = new Set();
  for (const sessionsRoot of sessionsRoots) {
    const projects = await safeReadDir(sessionsRoot);
    for (const project of projects) {
      if (!project.isDirectory()) continue;
      const projectDir = path.join(sessionsRoot, project.name);
      const sessions = await safeReadDir(projectDir);
      for (const session of sessions) {
        if (!session.isDirectory()) continue;
        const sessionDir = path.join(projectDir, session.name);
        const artifacts = await safeReadDir(sessionDir);
        const transcripts = artifacts.filter(
          (artifact) => artifact.isFile() && isDshSessionLogName(artifact.name),
        );
        let selected = null;
        if (transcripts.length === 1) {
          selected = path.join(sessionDir, transcripts[0].name);
        } else if (transcripts.length > 1) {
          // Harness itself rejects mixed encodings in one root. For a passive
          // reader, choose the actively-written artifact instead of counting the
          // same session twice; a tie prefers the higher format version, then zstd.
          const ranked = await Promise.all(transcripts.map(async (artifact) => {
            const full = path.join(sessionDir, artifact.name);
            const handle = await fs.open(full, "r").catch(() => null);
            if (!handle) return { full, name: artifact.name, mtimeMs: 0 };
            try {
              const stat = await handle.stat().catch(() => null);
              return {
                full,
                name: artifact.name,
                mtimeMs: stat?.isFile() ? Number(stat.mtimeMs || 0) : 0,
              };
            } finally {
              await handle.close().catch(() => {});
            }
          }));
          ranked.sort((left, right) =>
            right.mtimeMs - left.mtimeMs ||
            parseDshVersion(right.name) - parseDshVersion(left.name) ||
            Number(right.name.endsWith(".zstd")) - Number(left.name.endsWith(".zstd")),
          );
          selected = ranked[0]?.full || null;
        }
        if (selected) {
          const canonical = canonicalizePath(selected, deps);
          const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
          if (!seen.has(key)) {
            seen.add(key);
            out.push(selected);
          }
        }
      }
    }
  }
  out.sort((a, b) => a.localeCompare(b));
  return out;
}


function dshSessionMetadata(stat) {
  return {
    inode: stat?.ino || 0,
    size: Number.isFinite(stat?.size) ? stat.size : 0,
    mtimeMs: Number.isFinite(stat?.mtimeMs) ? stat.mtimeMs : 0,
  };
}

// Internal snapshot identity: wider than the persisted cursor shape so a
// same-size in-place rewrite or atomic path replacement cannot masquerade as
// the bytes we read. Never persisted as-is.
function dshSnapshotMetadata(stat) {
  const num = (value) => (Number.isFinite(value) ? value : 0);
  return {
    dev: num(stat?.dev),
    ino: num(stat?.ino),
    size: num(stat?.size),
    mtimeMs: num(stat?.mtimeMs),
    ctimeMs: num(stat?.ctimeMs),
    birthtimeMs: num(stat?.birthtimeMs),
  };
}

function sameDshSnapshotMetadata(left, right) {
  return Boolean(
    left &&
    right &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    left.birthtimeMs === right.birthtimeMs,
  );
}

function sameDshSessionMetadata(previous, current) {
  return Boolean(
    previous &&
    previous.inode === current.inode &&
    previous.size === current.size &&
    previous.mtimeMs === current.mtimeMs
  );
}

function dshSessionDirectoryKey(filePath) {
  return typeof filePath === "string" ? path.dirname(path.resolve(filePath)) : null;
}

function normalizeDshContributions(value) {
  const normalized = {};
  if (!value || typeof value !== "object") return normalized;
  for (const [key, entry] of Object.entries(value)) {
    if (!entry || typeof entry !== "object" || !entry.totals) continue;
    const model = normalizeModelInput(entry.model);
    const bucketStart = typeof entry.bucketStart === "string" ? entry.bucketStart : null;
    if (!model || !bucketStart) continue;
    normalized[key] = {
      model,
      bucketStart,
      totals: cloneTotals(entry.totals),
    };
  }
  return normalized;
}

function storedDshContributions(state) {
  if (
    !state ||
    typeof state !== "object" ||
    !Object.prototype.hasOwnProperty.call(state, "contributions") ||
    !state.contributions ||
    typeof state.contributions !== "object"
  ) {
    return null;
  }
  const normalized = normalizeDshContributions(state.contributions);
  // A partially written or hand-edited ledger is not a safe subtraction
  // baseline. Treat it as absent so migration defers instead of silently
  // retracting only some of a session's contribution.
  if (Object.keys(normalized).length !== Object.keys(state.contributions).length) {
    return null;
  }
  return normalized;
}

function addDshContribution(contributions, model, bucketStart, totals, source = DSH_SOURCE) {
  const key = bucketKey(source, model, bucketStart);
  let contribution = contributions[key];
  if (!contribution) {
    contribution = {
      model,
      bucketStart,
      totals: initTotals(),
    };
    contributions[key] = contribution;
  }
  addTotals(contribution.totals, totals);
}

function dshContributionsFromDeltas(deltas, source = DSH_SOURCE) {
  const contributions = {};
  for (const delta of deltas || []) {
    const bucketStart = toUtcHalfHourStart(delta.timeMs);
    if (!bucketStart || !delta.model || !delta.totals) continue;
    addDshContribution(contributions, delta.model, bucketStart, delta.totals, source);
  }
  return contributions;
}

function legacyDshContributionsFromSnapshot(
  snapshot,
  previousState,
  source = DSH_SOURCE,
  extractUsage = extractDshSessionUsage,
) {
  if (
    !snapshot?.text ||
    !previousState ||
    typeof previousState !== "object" ||
    !Number.isSafeInteger(previousState.lastSeq) ||
    previousState.lastSeq < -1 ||
    previousState.inode !== snapshot.inode ||
    !Number.isFinite(previousState.size) ||
    snapshot.size < previousState.size
  ) {
    return null;
  }
  const parsed = extractUsage(snapshot.text, -1);
  if (!parsed.complete || parsed.sessionId !== previousState.sessionId) return null;
  // The pre-ledger parser replayed unknown-sequence usage on every pass, so
  // there is no safe prefix boundary for such a record. Defer instead.
  if (parsed.deltas.some((delta) => !Number.isSafeInteger(delta.seq))) return null;
  return dshContributionsFromDeltas(
    parsed.deltas.filter((delta) => delta.seq <= previousState.lastSeq),
    source,
  );
}

function dshContentDigest(content) {
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ""), "utf8");
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

// A full rewrite is only trusted when the file is structurally complete,
// belongs to the same session, carries verifiable unique usage sequence
// numbers, and was read from a stable snapshot. Incomplete, missing-id,
// session-swapped, duplicate-seq and racing reads remain deferred.
function dshReplacementRejectionReason({
  parsed,
  snapshot,
  previousSessionId,
  sessionId,
  oldContributionCount = 0,
}) {
  if (!parsed?.complete) return "replacement-incomplete";
  if (!sessionId) return "replacement-session-id-missing";
  if (previousSessionId && sessionId !== previousSessionId) {
    return "replacement-session-changed";
  }
  if (!Array.isArray(parsed.deltas)) return "replacement-incomplete";
  if (oldContributionCount > 0 && parsed.deltas.length === 0) {
    return "replacement-has-no-usage";
  }
  const seenSeqs = new Set();
  for (const delta of parsed.deltas) {
    if (!Number.isSafeInteger(delta.seq) || delta.seq < 0) {
      return "replacement-unverifiable-seq";
    }
    if (seenSeqs.has(delta.seq)) return "replacement-duplicate-seq";
    seenSeqs.add(delta.seq);
  }
  if (snapshot?.stable !== true || snapshot?.unstable === true) {
    return "replacement-unstable-snapshot";
  }
  return null;
}

function hasDshProjectMetadata(state) {
  return Boolean(
    state &&
    typeof state === "object" &&
    (state.projectRef || state.projectKey || state.projectContributions),
  );
}

function dshContributionsFitProjectState(
  projectState,
  projectKey,
  contributions,
  source = DSH_SOURCE,
) {
  if (!projectState || !projectKey) return false;
  for (const contribution of Object.values(contributions || {})) {
    if (!contribution?.model || !contribution.bucketStart || !contribution.totals) continue;
    const key = projectBucketKey(projectKey, source, contribution.bucketStart);
    const bucket = projectState?.buckets?.[key];
    if (!bucket?.totals) return false;
    for (const field of [
      "input_tokens",
      "cached_input_tokens",
      "cache_creation_input_tokens",
      "output_tokens",
      "reasoning_output_tokens",
      "total_tokens",
      "billable_total_tokens",
      "total_cost_usd",
      "conversation_count",
    ]) {
      const available = Number(bucket.totals[field] || 0);
      const required = Number(contribution.totals[field] || 0);
      if (!Number.isFinite(available) || !Number.isFinite(required) || available < required) {
        return false;
      }
    }
  }
  return true;
}

function dshContributionsFitHourlyState(hourlyState, contributions, source = DSH_SOURCE) {
  for (const contribution of Object.values(contributions || {})) {
    if (!contribution?.model || !contribution.bucketStart || !contribution.totals) continue;
    const key = bucketKey(source, contribution.model, contribution.bucketStart);
    const bucket = hourlyState?.buckets?.[key];
    if (!bucket?.totals) return false;
    for (const field of [
      "input_tokens",
      "cached_input_tokens",
      "cache_creation_input_tokens",
      "output_tokens",
      "reasoning_output_tokens",
      "total_tokens",
      "billable_total_tokens",
      "total_cost_usd",
      "conversation_count",
    ]) {
      const available = Number(bucket.totals[field] || 0);
      const required = Number(contribution.totals[field] || 0);
      if (!Number.isFinite(available) || !Number.isFinite(required) || available < required) {
        return false;
      }
    }
  }
  return true;
}

function applyDshContributions({
  hourlyState,
  touchedBuckets,
  contributions,
  subtract = false,
  source = DSH_SOURCE,
}) {
  for (const contribution of Object.values(contributions || {})) {
    if (!contribution?.model || !contribution.bucketStart || !contribution.totals) continue;
    const bucket = getHourlyBucket(
      hourlyState,
      source,
      contribution.model,
      contribution.bucketStart,
    );
    if (subtract) subtractTotals(bucket.totals, contribution.totals);
    else addTotals(bucket.totals, contribution.totals);
    touchedBuckets.add(bucketKey(source, contribution.model, contribution.bucketStart));
  }
}

// Project-attribution twin of applyDshContributions: the same contribution
// ledger shape applied to project buckets under a fixed project scope.
function applyDshProjectContributions({
  projectState,
  projectTouchedBuckets,
  projectRef,
  projectKey,
  contributions,
  subtract = false,
  source = DSH_SOURCE,
}) {
  if (!projectState || !projectRef || !projectKey) return;
  for (const contribution of Object.values(contributions || {})) {
    if (!contribution?.model || !contribution.bucketStart || !contribution.totals) continue;
    const projectBucket = getProjectBucket(
      projectState,
      projectKey,
      source,
      contribution.bucketStart,
      projectRef,
    );
    if (subtract) subtractTotals(projectBucket.totals, contribution.totals);
    else addTotals(projectBucket.totals, contribution.totals);
    projectTouchedBuckets.add(projectBucketKey(projectKey, source, contribution.bucketStart));
  }
}

// A stored project scope (ref + key + ledger) is only trustworthy when every
// piece survived; a partial one would subtract under the wrong project.
function storedDshProjectState(state) {
  if (!state || typeof state !== "object") return null;
  if (typeof state.projectRef !== "string" || !state.projectRef) return null;
  if (typeof state.projectKey !== "string" || !state.projectKey) return null;
  const contributions = storedDshContributions({ contributions: state.projectContributions });
  if (!contributions) return null;
  return {
    projectRef: state.projectRef,
    projectKey: state.projectKey,
    projectContributions: contributions,
  };
}

function storedDshProjectContributions(state) {
  if (!state || typeof state !== "object") return null;
  return storedDshContributions({ contributions: state.projectContributions });
}

// Single path-open site used by snapshot reads. Each handle is stat-ed and
// digest-checked through its descriptor; keeping the path open in one helper
// also avoids repeated path-check/path-open sequences in the snapshot flow.
async function openDshSnapshotHandle(filePath) {
  return fs.open(filePath, "r").catch(() => null);
}

// Read a file snapshot that can prove it matches one stable on-disk artifact:
// metadata is captured through the read handle before and after the read, the
// decoded candidate is re-opened and byte-compared against the path after
// decoding, and the identity/size/time tuple must agree at every boundary.
// A same-size in-place rewrite, append or atomic replacement during the read
// yields unstable:true; callers defer it instead of replacing a contribution.
async function readDshSessionSnapshot(
  filePath,
  { maxOutputBytes = DSH_SESSION_TEXT_MAX_BYTES, previous = null, testHooks = null } = {},
) {
  const unstable = (initialMetadata) => ({
    ...initialMetadata,
    unchanged: false,
    text: null,
    stable: false,
    unstable: true,
  });
  let handle = await openDshSnapshotHandle(filePath);
  if (!handle) return null;
  try {
    const initialStat = await handle.stat().catch(() => null);
    if (!initialStat || !initialStat.isFile()) return null;
    const initialMetadata = dshSessionMetadata(initialStat);
    const initialFullMetadata = dshSnapshotMetadata(initialStat);
    if (initialMetadata.size > DSH_SESSION_LOG_MAX_BYTES) {
      throw new Error(`DeepSeek Harness session log exceeds ${DSH_SESSION_LOG_MAX_BYTES} bytes`);
    }
    if (sameDshSessionMetadata(previous, initialMetadata)) {
      // Verify the pathname still denotes the inode/version we opened by
      // reopening it and stat-ing that new handle (never stat-by-path then use).
      const currentHandle = await openDshSnapshotHandle(filePath);
      if (currentHandle) {
        try {
          const pathStat = await currentHandle.stat().catch(() => null);
          if (
            pathStat &&
            pathStat.isFile() &&
            sameDshSnapshotMetadata(initialFullMetadata, dshSnapshotMetadata(pathStat))
          ) {
            return { ...initialMetadata, unchanged: true, text: null, stable: true };
          }
        } finally {
          await currentHandle.close().catch(() => {});
        }
      }
      // The path no longer denotes the inode/version we opened; read the
      // replacement as a changed snapshot instead of returning stale data.
    }
    const outputLimit = Number.isSafeInteger(maxOutputBytes) && maxOutputBytes >= 0
      ? maxOutputBytes
      : DSH_SESSION_TEXT_MAX_BYTES;
    const data = await handle.readFile();
    if (data.length > DSH_SESSION_LOG_MAX_BYTES) {
      throw new Error(`DeepSeek Harness session log exceeds ${DSH_SESSION_LOG_MAX_BYTES} bytes`);
    }
    const afterReadStat = await handle.stat().catch(() => null);
    if (
      !afterReadStat ||
      !afterReadStat.isFile() ||
      data.length !== initialFullMetadata.size ||
      !sameDshSnapshotMetadata(initialFullMetadata, dshSnapshotMetadata(afterReadStat))
    ) {
      return unstable(initialMetadata);
    }
    // Close the read handle before async decode so a concurrent writer (which
    // on Windows may need the handle closed to atomically replace the path)
    // can race the verification step, and so the hook point is deterministic.
    await handle.close().catch(() => {});
    handle = null;
    await testHooks?.afterFirstRead?.({ filePath, phase: "after-first-read" });

    let text;
    if (filePath.endsWith(".zstd")) {
      if (data.length === 0) text = "";
      else {
        const inspected = inspectDshZstdFrames(data, outputLimit);
        const decoded = await decodeDshZstd(data, { maxOutputBytes: outputLimit, inspected });
        if (
          decoded.length > outputLimit ||
          (inspected.totalContentBytes != null && decoded.length !== inspected.totalContentBytes)
        ) {
          throw new Error(`DeepSeek Harness decompressed session log exceeds ${outputLimit} bytes`);
        }
        text = decoded.toString("utf8");
      }
    } else {
      if (data.length > outputLimit) {
        throw new Error(`DeepSeek Harness decompressed session log exceeds ${outputLimit} bytes`);
      }
      text = data.toString("utf8");
    }
    await testHooks?.afterDecode?.({ filePath, phase: "after-decode" });

    // Content consistency proof after async decode: re-open by path, require
    // identical full metadata around the verification read, identical length
    // and an identical SHA-256 digest of the exact bytes we will parse.
    let verified = false;
    const verifyHandle = await openDshSnapshotHandle(filePath);
    if (verifyHandle) {
      try {
        const verifyBefore = await verifyHandle.stat().catch(() => null);
        if (
          verifyBefore &&
          verifyBefore.isFile() &&
          sameDshSnapshotMetadata(initialFullMetadata, dshSnapshotMetadata(verifyBefore))
        ) {
          const verifyData = await verifyHandle.readFile();
          const verifyAfter = await verifyHandle.stat().catch(() => null);
          verified = Boolean(
            verifyAfter &&
            verifyAfter.isFile() &&
            verifyData.length === initialFullMetadata.size &&
            sameDshSnapshotMetadata(initialFullMetadata, dshSnapshotMetadata(verifyAfter)) &&
            dshContentDigest(verifyData) === dshContentDigest(data),
          );
        }
      } finally {
        await verifyHandle.close().catch(() => {});
      }
    }
    if (!verified) return unstable(dshSessionMetadata(afterReadStat));
    return {
      ...dshSessionMetadata(afterReadStat),
      unchanged: false,
      text,
      stable: true,
      incremental: false,
      // Seed the frame-aligned cursor from the already-read compressed bytes:
      // the next sync can decode only newly appended frames.
      frameOffset: data.length,
      frameDigest: dshContentDigest(data),
    };
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

// Frame-aligned incremental reader for append-only Harness .zstd logs.
//
// Harness writes each record batch as an independent zstd frame that ends at a
// JSONL newline boundary (verified on the live corpus: 4415/4415, 5364/5364,
// 4873/4873 frames newline-aligned). When the cursor holds the compressed
// frame boundary (`dshFrameOffset`) and the digest of compressed bytes through
// that boundary (`dshFrameDigest`), we only read the prefix to prove no earlier
// frame was rewritten, decode the tail frames, and hand the caller the tail
// plaintext with the cursor's session context. Any mismatch returns null so
// the caller falls back to the full, conservative snapshot reader.
async function readDshSessionIncremental(
  filePath,
  previous,
  { maxOutputBytes = DSH_SESSION_TEXT_MAX_BYTES, testHooks = null } = {},
) {
  const offset = previous?.dshFrameOffset;
  const prefixDigest = previous?.dshFrameDigest;
  if (
    !filePath.endsWith(".zstd") ||
    !Number.isSafeInteger(offset) || offset < 0 ||
    typeof prefixDigest !== "string" || !/^[a-f0-9]{64}$/.test(prefixDigest)
  ) return null;

  const outputLimit = Number.isSafeInteger(maxOutputBytes) && maxOutputBytes >= 0
    ? maxOutputBytes
    : DSH_SESSION_TEXT_MAX_BYTES;
  const unstable = (initialMetadata) => ({
    ...initialMetadata,
    unchanged: false,
    text: null,
    stable: false,
    unstable: true,
  });
  const readRange = async (handle, start, length) => {
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const { bytesRead } = await handle.read(buffer, read, length - read, start + read);
      if (!bytesRead) return null;
      read += bytesRead;
    }
    return buffer;
  };

  let handle = await openDshSnapshotHandle(filePath);
  if (!handle) return null;
  try {
    const initialStat = await handle.stat().catch(() => null);
    if (!initialStat || !initialStat.isFile()) return null;
    const initialMetadata = dshSessionMetadata(initialStat);
    const initialFullMetadata = dshSnapshotMetadata(initialStat);
    if (initialFullMetadata.size > DSH_SESSION_LOG_MAX_BYTES) {
      throw new Error(`DeepSeek Harness session log exceeds ${DSH_SESSION_LOG_MAX_BYTES} bytes`);
    }
    if (initialFullMetadata.size < offset) return null; // truncation -> full rebuild
    if (Number.isFinite(previous?.inode) && initialMetadata.inode !== previous.inode) return null;

    const prefix = offset > 0 ? await readRange(handle, 0, offset) : Buffer.alloc(0);
    if (!prefix) return null;
    const tailLength = initialFullMetadata.size - offset;
    const tail = tailLength > 0 ? await readRange(handle, offset, tailLength) : Buffer.alloc(0);
    if (!tail) return null;
    const afterReadStat = await handle.stat().catch(() => null);
    if (
      !afterReadStat ||
      !afterReadStat.isFile() ||
      !sameDshSnapshotMetadata(initialFullMetadata, dshSnapshotMetadata(afterReadStat))
    ) {
      return unstable(initialMetadata);
    }
    await handle.close().catch(() => {});
    handle = null;
    await testHooks?.afterFirstRead?.({ filePath, phase: "after-first-read" });

    // History rewrite guard: the compressed prefix through the cursor offset
    // must be byte-identical to what produced the credited contributions.
    if (dshContentDigest(prefix) !== prefixDigest) return null;
    if (tail.length === 0) {
      return { ...initialMetadata, unchanged: true, text: null, stable: true,
        incremental: true, frameOffset: offset, frameDigest: prefixDigest };
    }

    let inspected;
    try {
      inspected = inspectDshZstdFrames(tail, outputLimit);
    } catch {
      // A torn/corrupt tail is handled by the full snapshot reader so the
      // existing deferral rules decide whether to retry or reject a rewrite.
      return null;
    }
    // Every frame must end on a newline boundary; otherwise a mid-line split
    // would change JSON parsing semantics compared with a full decode.
    const parts = [];
    let prefixPlain = 0;
    try {
      for (const frame of inspected.frameRanges) {
        const frameText = await decodeDshZstd(tail.subarray(frame.start, frame.end), {
          maxOutputBytes: Math.max(0, outputLimit - prefixPlain),
        });
        if (frameText.length === 0 || frameText[frameText.length - 1] !== 0x0a) return null;
        prefixPlain += frameText.length;
        parts.push(frameText);
      }
    } catch {
      return null;
    }
    const text = Buffer.concat(parts, prefixPlain).toString("utf8");
    await testHooks?.afterDecode?.({ filePath, phase: "after-decode" });

    // Content consistency proof after decode: re-open by path, require the
    // same full metadata, the same compressed prefix and identical tail bytes.
    let verified = false;
    const verifyHandle = await openDshSnapshotHandle(filePath);
    if (verifyHandle) {
      try {
        const verifyBefore = await verifyHandle.stat().catch(() => null);
        if (
          verifyBefore &&
          verifyBefore.isFile() &&
          sameDshSnapshotMetadata(initialFullMetadata, dshSnapshotMetadata(verifyBefore))
        ) {
          const verifyPrefix = offset > 0 ? await readRange(verifyHandle, 0, offset) : Buffer.alloc(0);
          const verifyTail = tailLength > 0 ? await readRange(verifyHandle, offset, tailLength) : Buffer.alloc(0);
          const verifyAfter = await verifyHandle.stat().catch(() => null);
          verified = Boolean(
            verifyPrefix && verifyTail &&
            verifyAfter &&
            verifyAfter.isFile() &&
            sameDshSnapshotMetadata(initialFullMetadata, dshSnapshotMetadata(verifyAfter)) &&
            dshContentDigest(verifyPrefix) === prefixDigest &&
            dshContentDigest(verifyTail) === dshContentDigest(tail),
          );
        }
      } finally {
        await verifyHandle.close().catch(() => {});
      }
    }
    if (!verified) return unstable(dshSessionMetadata(afterReadStat));
    const fullCompressed = Buffer.concat([prefix, tail], initialFullMetadata.size);
    return {
      ...dshSessionMetadata(afterReadStat),
      unchanged: false,
      text,
      stable: true,
      incremental: true,
      frameOffset: initialFullMetadata.size,
      frameDigest: dshContentDigest(fullCompressed),
    };
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

// Read one session log to plaintext, decompressing zstd artifacts. Returns
// null for a missing/non-file path so callers treat it as a no-op.
async function readDshSessionText(filePath, options = {}) {
  const snapshot = await readDshSessionSnapshot(filePath, options);
  return snapshot?.text ?? null;
}

// Drop a provider-qualified model id prefix ("deepseek/deepseek-v4-pro" →
// "deepseek-v4-pro"). The harness emits a bare id today, but the source
// vocabulary is provider-qualified elsewhere; keep the mapping cheap.
function normalizeDshModelName(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const slash = trimmed.lastIndexOf("/");
  const name = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  return name ? name : null;
}

// Convert a harness `TokenUsage` object into our queue `totals` delta. Counts
// are disjoint, so every column maps 1:1; returns null for an all-zero usage.
function dshUsageToTotals(usage) {
  if (!usage || typeof usage !== "object") return null;
  const input = toNonNegativeInt(usage.inputTokens);
  const output = toNonNegativeInt(usage.outputTokens);
  const cacheRead = toNonNegativeInt(usage.cacheReadTokens);
  const cacheWrite = toNonNegativeInt(usage.cacheWriteTokens);
  const reasoning = toNonNegativeInt(usage.reasoningTokens);
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0 && reasoning === 0) {
    return null;
  }
  return {
    input_tokens: input,
    cached_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: input + output + cacheRead + cacheWrite + reasoning,
    conversation_count: 1,
  };
}

// Return one top-level JSON object property's raw value slice without parsing
// sibling values. In particular this lets the Harness reader skip message
// Compact JSON field slicing extracted to src/lib/rollout/core/shared.js
function isCompleteDshJsonLine(raw) {
  const text = String(raw || "").trim();
  if (!text || text[0] !== "{") return false;
  let index = 0;
  const maxDepth = 256;
  const hex = (char) => /[0-9a-f]/i.test(char || "");
  const skipWhitespace = () => {
    while (index < text.length && /\s/.test(text[index])) index += 1;
  };
  const parseString = () => {
    if (text[index] !== '"') return false;
    index += 1;
    while (index < text.length) {
      const char = text[index++];
      if (char === '"') return true;
      if (char.charCodeAt(0) < 0x20) return false;
      if (char !== "\\") continue;
      if (index >= text.length) return false;
      const escaped = text[index++];
      if (escaped === "u") {
        if (index + 4 > text.length || ![...text.slice(index, index + 4)].every(hex)) return false;
        index += 4;
      } else if (!'"\\/bfnrt'.includes(escaped)) {
        return false;
      }
    }
    return false;
  };
  const parseNumber = () => {
    const start = index;
    if (text[index] === "-") index += 1;
    if (text[index] === "0") {
      index += 1;
    } else if (/[1-9]/.test(text[index] || "")) {
      while (/[0-9]/.test(text[index] || "")) index += 1;
    } else {
      return false;
    }
    if (text[index] === ".") {
      index += 1;
      const fractionStart = index;
      while (/[0-9]/.test(text[index] || "")) index += 1;
      if (index === fractionStart) return false;
    }
    if (text[index] === "e" || text[index] === "E") {
      index += 1;
      if (text[index] === "+" || text[index] === "-") index += 1;
      const exponentStart = index;
      while (/[0-9]/.test(text[index] || "")) index += 1;
      if (index === exponentStart) return false;
    }
    return index > start;
  };
  const parseValue = (depth) => {
    if (depth > maxDepth) return false;
    skipWhitespace();
    const char = text[index];
    if (char === '"') return parseString();
    if (char === "{") {
      index += 1;
      skipWhitespace();
      if (text[index] === "}") {
        index += 1;
        return true;
      }
      while (index < text.length) {
        skipWhitespace();
        if (!parseString()) return false;
        skipWhitespace();
        if (text[index++] !== ":") return false;
        if (!parseValue(depth + 1)) return false;
        skipWhitespace();
        if (text[index] === "}") {
          index += 1;
          return true;
        }
        if (text[index++] !== ",") return false;
      }
      return false;
    }
    if (char === "[") {
      index += 1;
      skipWhitespace();
      if (text[index] === "]") {
        index += 1;
        return true;
      }
      while (index < text.length) {
        if (!parseValue(depth + 1)) return false;
        skipWhitespace();
        if (text[index] === "]") {
          index += 1;
          return true;
        }
        if (text[index++] !== ",") return false;
        skipWhitespace();
      }
      return false;
    }
    for (const literal of ["true", "false", "null"]) {
      if (text.startsWith(literal, index)) {
        index += literal.length;
        return true;
      }
    }
    return parseNumber();
  };

  if (!parseValue(0)) return false;
  skipWhitespace();
  return index === text.length;
}

// Parse one session log's plaintext into usage deltas, skipping events whose
// seq is at or below the watermark. Returns the deltas (each carrying the
// sequence, model and epoch-ms timestamp), the highest complete seq seen, the
// session id, and whether every non-empty JSONL line was complete.
// One traversal per line, still never materializing message content.
//
// The previous reader validated each line with a hand-written char scanner and
// then ran findDshJsonProperty four to six more times per record, so a single
// record was walked end to end that many times. This scanner walks the line
// once, records the raw slice of only the paths the extractor needs, and skips
// every other value structurally without decoding it — assistant content is
// therefore never handed to JSON.parse (a tested privacy invariant) and never
// copied into memory.
const DSH_SCAN_PATHS = new Map([
  ["type", { field: "type" }],
  ["id", { field: "id" }],
  ["cwd", { field: "cwd" }],
  ["seq", { field: "seq" }],
  ["time", { field: "time" }],
  ["timestamp", { field: "timestamp" }],
  ["usage", { field: "usage" }],
  ["data", { field: "data", present: true }],
  ["data.id", { field: "dataId" }],
  ["data.sessionId", { field: "dataSessionId" }],
  ["data.cwd", { field: "dataCwd" }],
  ["data.model", { field: "dataModel" }],
  ["data.time", { field: "dataTime" }],
  ["data.timestamp", { field: "dataTimestamp" }],
  ["data.usage", { field: "dataUsage" }],
  ["data.header.config.model", { field: "headerModel" }],
  ["data.message.source.model", { field: "messageSourceModel" }],
  ["data.message.source.replayState.response.responseModel", { field: "responseModel" }],
]);

const DSH_SCAN_MAX_DEPTH = 256;

// A record whose type/seq sit deeper than this in the top-level object is not a
// harness record we can decide cheaply; fall back to the full structural scan.
const DSH_HEAD_SCAN_LIMIT = 4096;

// Event types that carry session context (session id, launch cwd, header model)
// which later usage deltas depend on. They must never be watermark-skipped.
const DSH_CONTEXT_EVENT_TYPES = new Set(["session", "session/start", "request/header"]);

function dshScanJsonLine(raw, options = {}) {
  const headOnly = options.headOnly === true;
  const text = String(raw || "");
  const len = text.length;
  let i = 0;
  const fields = Object.create(null);

  const fail = () => {
    throw new DshScanFailure();
  };
  const isSpace = (code) => code === 32 || code === 9 || code === 10 || code === 13;
  const skipWhitespace = () => {
    while (i < len && isSpace(text.charCodeAt(i))) i += 1;
  };
  const isDigit = (code) => code >= 48 && code <= 57;
  const scanString = () => {
    if (text.charCodeAt(i) !== 34) fail();
    i += 1;
    while (i < len) {
      const code = text.charCodeAt(i);
      if (code === 34) {
        i += 1;
        return;
      }
      if (code < 0x20) fail();
      if (code === 92) {
        i += 1;
        if (i >= len) fail();
        const escaped = text.charCodeAt(i);
        if (escaped === 117) {
          if (i + 4 >= len) fail();
          for (let k = 1; k <= 4; k += 1) {
            const hex = text.charCodeAt(i + k);
            const ok = isDigit(hex)
              || (hex >= 97 && hex <= 102)
              || (hex >= 65 && hex <= 70);
            if (!ok) fail();
          }
          i += 5;
        } else if (
          escaped === 34 || escaped === 92 || escaped === 47 || escaped === 98
          || escaped === 102 || escaped === 110 || escaped === 114 || escaped === 116
        ) {
          i += 1;
        } else {
          fail();
        }
        continue;
      }
      i += 1;
    }
    fail();
  };
  const scanNumber = () => {
    const start = i;
    if (text.charCodeAt(i) === 45) i += 1;
    if (text.charCodeAt(i) === 48) i += 1;
    else if (text.charCodeAt(i) >= 49 && text.charCodeAt(i) <= 57) {
      i += 1;
      while (i < len && isDigit(text.charCodeAt(i))) i += 1;
    } else {
      fail();
    }
    if (text.charCodeAt(i) === 46) {
      i += 1;
      const fractionStart = i;
      while (i < len && isDigit(text.charCodeAt(i))) i += 1;
      if (i === fractionStart) fail();
    }
    const exponent = text.charCodeAt(i);
    if (exponent === 101 || exponent === 69) {
      i += 1;
      const sign = text.charCodeAt(i);
      if (sign === 43 || sign === 45) i += 1;
      const exponentStart = i;
      while (i < len && isDigit(text.charCodeAt(i))) i += 1;
      if (i === exponentStart) fail();
    }
    if (i === start) fail();
  };
  const scanKey = () => {
    const start = i;
    scanString();
    const slice = text.slice(start + 1, i - 1);
    if (slice.indexOf("\\") < 0) return slice;
    try {
      const decoded = JSON.parse(text.slice(start, i));
      return typeof decoded === "string" ? decoded : null;
    } catch {
      fail();
    }
    return null;
  };
  const record = (path, valueStart) => {
    const rule = DSH_SCAN_PATHS.get(path);
    if (!rule) return;
    if (rule.present) {
      fields[rule.field] = true;
      return;
    }
    fields[rule.field] = text.slice(valueStart, i);
  };
  const scanValue = (path, depth) => {
    if (depth > DSH_SCAN_MAX_DEPTH) fail();
    skipWhitespace();
    const start = i;
    const code = text.charCodeAt(i);
    if (code === 34) {
      scanString();
      record(path, start);
      return;
    }
    if (code === 123) {
      scanObject(path, depth + 1);
      record(path, start);
      return;
    }
    if (code === 91) {
      i += 1;
      skipWhitespace();
      if (text.charCodeAt(i) === 93) {
        i += 1;
        return;
      }
      while (i < len) {
        scanValue(`${path}[]`, depth + 1);
        skipWhitespace();
        if (text.charCodeAt(i) === 93) {
          i += 1;
          return;
        }
        if (text.charCodeAt(i) !== 44) fail();
        i += 1;
        skipWhitespace();
      }
      fail();
    }
    if (text.startsWith("true", i)) {
      i += 4;
      record(path, start);
      return;
    }
    if (text.startsWith("false", i)) {
      i += 5;
      record(path, start);
      return;
    }
    if (text.startsWith("null", i)) {
      i += 4;
      record(path, start);
      return;
    }
    scanNumber();
    record(path, start);
  };
  const scanObject = (path, depth) => {
    i += 1;
    skipWhitespace();
    if (text.charCodeAt(i) === 125) {
      i += 1;
      return;
    }
    while (i < len) {
      skipWhitespace();
      const key = scanKey();
      if (typeof key !== "string") fail();
      skipWhitespace();
      if (text.charCodeAt(i) !== 58) fail();
      i += 1;
      skipWhitespace();
      scanValue(path ? `${path}.${key}` : key, depth + 1);
      skipWhitespace();
      if (headOnly && depth === 0) {
        // Watermark probe: the top-level head already carries everything needed
        // to decide whether this record can be skipped (type + seq). Stop
        // before walking the message body instead of scanning it to the end.
        if (fields.type !== undefined && fields.seq !== undefined) {
          fields.partial = true;
          throw new DshHeadComplete();
        }
        if (i > DSH_HEAD_SCAN_LIMIT) fail();
      }
      if (text.charCodeAt(i) === 125) {
        i += 1;
        return;
      }
      if (text.charCodeAt(i) !== 44) fail();
      i += 1;
    }
    fail();
  };

  skipWhitespace();
  if (text.charCodeAt(i) !== 123) return null;
  // Cheap trailing-brace proof: walk backwards over whitespace instead of
  // copying the line with trimEnd() (content lines reach ~1 MB).
  let tail = len - 1;
  while (tail >= 0 && (text.charCodeAt(tail) === 32 || text.charCodeAt(tail) === 9
    || text.charCodeAt(tail) === 10 || text.charCodeAt(tail) === 13)) {
    tail -= 1;
  }
  if (tail < 0 || text.charCodeAt(tail) !== 125) return null;
  try {
    scanObject("", 0);
  } catch (error) {
    // Head-only probe: the record head is complete, the rest of the line was
    // deliberately not walked. Callers must treat it as a partial read.
    if (error instanceof DshHeadComplete) return fields;
    if (error instanceof DshScanFailure) return null;
    throw error;
  }
  skipWhitespace();
  if (i !== len) return null;
  return fields;
}

class DshScanFailure extends Error {
  constructor() {
    super("dsh scan failure");
    this.name = "DshScanFailure";
  }
}

// Signals "the head is complete, stop walking this line" out of the structural
// scanner. Not an error: it is the normal exit for a watermark probe.
class DshHeadComplete extends Error {
  constructor() {
    super("dsh head complete");
    this.name = "DshHeadComplete";
  }
}

function extractDshSessionUsage(text, lastSeq = -1, options = {}) {
  const mapUsage = typeof options.mapUsage === "function" ? options.mapUsage : dshUsageToTotals;
  const normalizeModel = typeof options.normalizeModel === "function"
    ? options.normalizeModel
    : normalizeDshModelName;
  const deltas = [];
  const watermark = Number.isFinite(lastSeq) ? lastSeq : -1;
  const context = options.context && typeof options.context === "object" ? options.context : {};
  let maxSeq = Number.isFinite(context.maxSeq) ? Math.max(watermark, context.maxSeq) : watermark;
  let sessionId = typeof context.sessionId === "string" ? context.sessionId : null;
  let headerModel = typeof context.headerModel === "string" ? context.headerModel : null;
  let headerRawModel = typeof context.headerRawModel === "string" ? context.headerRawModel : null;
  let cwd = typeof context.cwd === "string" ? context.cwd : null;
  let complete = true;

  const lines = String(text || "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    if (line.charCodeAt(0) <= 32 && !/\S/.test(line)) continue;
    if (watermark >= 0) {
      // Watermark probe: every re-sync re-reads historical session logs, but
      // almost every record is already accounted for. Read only the record head
      // (type + seq) and skip the body, instead of structurally walking the
      // whole line just to discard its usage afterwards.
      const head = dshScanJsonLine(line, { headOnly: true });
      if (head && head.partial) {
        const headType = parseDshJsonString(head.type);
        const headSeq = parseDshJsonNumber(head.seq);
        if (
          headType &&
          !DSH_CONTEXT_EVENT_TYPES.has(headType) &&
          Number.isFinite(headSeq) &&
          headSeq >= 0 &&
          headSeq <= watermark
        ) {
          if (headSeq > maxSeq) maxSeq = headSeq;
          continue;
        }
      }
    }
    const scanned = dshScanJsonLine(line);
    if (scanned === null) {
      complete = false;
      // A later event cannot make this gap safe to acknowledge. Stop at the
      // complete prefix so a repaired record is retried before seq advances.
      break;
    }
    const eventType = parseDshJsonString(scanned.type);
    if (!eventType) continue;

    if (eventType === "session" || eventType === "session/start") {
      const id =
        parseDshJsonString(scanned.id) ||
        parseDshJsonString(scanned.dataId) ||
        parseDshJsonString(scanned.dataSessionId);
      if (id) sessionId = id;
      // The session record stamps the launch cwd; project attribution needs
      // it even when the seq watermark suppresses every usage delta.
      if (!cwd) {
        cwd = parseDshJsonString(scanned.cwd) || parseDshJsonString(scanned.dataCwd) || null;
      }
      continue;
    }

    const seq = parseDshJsonNumber(scanned.seq);
    const seqKnown = Number.isFinite(seq) && seq >= 0;
    if (seqKnown && seq > maxSeq) maxSeq = seq;

    if (!scanned.data) continue;

    if (eventType === "request/header") {
      const model = parseDshJsonString(scanned.headerModel);
      const normalized = normalizeModel(model);
      if (normalized) {
        headerModel = normalized;
        headerRawModel = model;
      }
      continue;
    }

    if (eventType !== "assistant/message" && eventType !== "message/assistant") continue;
    if (seqKnown && seq <= watermark) continue;

    const rawModel =
      parseDshJsonString(scanned.messageSourceModel) ||
      parseDshJsonString(scanned.dataModel) ||
      null;
    const model = normalizeModel(rawModel) || headerModel;
    const responseModel = parseDshJsonString(scanned.responseModel);
    const totals = mapUsage(
      parseDshUsageSlice(scanned.dataUsage || scanned.usage),
    );
    if (!model || !totals) continue;

    const timeMs =
      parseDshJsonNumber(scanned.time) ||
      parseDshJsonNumber(scanned.timestamp) ||
      parseDshJsonNumber(scanned.dataTime) ||
      parseDshJsonNumber(scanned.dataTimestamp);
    if (!Number.isFinite(timeMs) || timeMs <= 0) continue;

    deltas.push({
      seq: seqKnown ? seq : null,
      model,
      timeMs,
      totals,
      rawModel: rawModel || headerRawModel || model,
      responseModel: responseModel || null,
    });
  }

  return { deltas, maxSeq, sessionId, cwd, complete, headerModel, headerRawModel };
}

// Incremental parser entrypoint. Mirrors the other passive JSONL readers:
// identity-check each file (inode/size/mtime), re-read + re-parse only when it
// changed, dedup via the per-file seq watermark, accumulate into hourly
// buckets, then flush touched buckets to the queue. Session contribution ledgers
// make artifact-path migrations replace one session instead of resetting DSH.

function createDshAdapter({
  normalizeHourlyState,
  normalizeProjectState,
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  resolveProjectContextForPath,
  source = DSH_SOURCE,
  cursorKey = "dsh",
  displayName = "DeepSeek Harness",
  logPrefix = "dsh",
  extractUsage = extractDshSessionUsage,
  captureModelRoutes = false,
  sessionNamespaceForFile = null,
}) {
  const stateNamespace = (filePath) =>
    typeof sessionNamespaceForFile === "function" ? sessionNamespaceForFile(filePath) : null;
  const sessionKeyFor = (sessionId, filePath) => {
    if (!sessionId) return null;
    const namespace = stateNamespace(filePath);
    return namespace ? `${namespace}\u0000${sessionId}` : sessionId;
  };
  const mergeModelRoutes = (existing, deltas) => {
    if (!captureModelRoutes) return null;
    const routes = {};
    const add = (model, sourceModel, responseModel) => {
      if (!model) return;
      const entry = routes[model] || { sourceModels: [], responseModels: [] };
      if (sourceModel && !entry.sourceModels.includes(sourceModel)) {
        entry.sourceModels.push(sourceModel);
      }
      if (responseModel && !entry.responseModels.includes(responseModel)) {
        entry.responseModels.push(responseModel);
      }
      if (entry.sourceModels.length > 0 || entry.responseModels.length > 0) {
        routes[model] = entry;
      }
    };
    if (existing && typeof existing === "object") {
      for (const [model, entry] of Object.entries(existing)) {
        for (const raw of Array.isArray(entry?.sourceModels) ? entry.sourceModels : []) {
          add(model, raw, null);
        }
        for (const routed of Array.isArray(entry?.responseModels) ? entry.responseModels : []) {
          add(model, null, routed);
        }
      }
    }
    for (const delta of Array.isArray(deltas) ? deltas : []) {
      add(delta.model, delta.rawModel || delta.model, delta.responseModel || null);
    }
    for (const entry of Object.values(routes)) {
      entry.sourceModels.sort();
      entry.responseModels.sort();
    }
    return routes;
  };

  async function parseDshIncremental({
    sessionFiles,
    cursors,
    queuePath,
    projectQueuePath,
    publicRepoResolver,
    onProgress,
    snapshotTestHooks = null,
  }) {
    await ensureDir(path.dirname(queuePath));
    if (!cursors || typeof cursors !== "object") cursors = {};
    if (!cursors[cursorKey] || typeof cursors[cursorKey] !== "object") cursors[cursorKey] = {};
    const dshState = cursors[cursorKey];
    const storedFileState =
      dshState.files && typeof dshState.files === "object" ? dshState.files : {};
    let fileState = { ...storedFileState };
    const storedSessionState =
      dshState.sessions && typeof dshState.sessions === "object" ? dshState.sessions : {};
    const sessionState = { ...storedSessionState };

    const hourlyState = normalizeHourlyState(cursors?.hourly);
    // normalizeHourlyState preserves bucket objects for the other incremental
    // parsers. DSH needs transactional ownership because replacement validation
    // can defer after inspecting several files and queue append may fail.
    hourlyState.groupQueued = { ...(hourlyState.groupQueued || {}) };
    for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
      hourlyState.buckets[key] = {
        ...(bucket && typeof bucket === "object" ? bucket : {}),
        totals: {
          ...initTotals(),
          ...(bucket?.totals && typeof bucket?.totals === "object" ? bucket.totals : {}),
        },
      };
    }
    const touchedBuckets = new Set();
    const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
    const projectState = projectEnabled ? normalizeProjectState(cursors?.projectHourly) : null;
    const projectTouchedBuckets = projectEnabled ? new Set() : null;
    const projectMetaCache = projectEnabled ? new Map() : null;
    const publicRepoCache = projectEnabled ? new Map() : null;
    const deferredMigrationPaths = new Map();
    const cb = typeof onProgress === "function" ? onProgress : null;

    const files = Array.isArray(sessionFiles)
      ? sessionFiles.filter((filePath) => typeof filePath === "string")
      : [];
    const presentFiles = new Set(files);
    const total = files.length;
    const deferredFilePaths = new Set();
    let recordsProcessed = 0;
    let eventsAggregated = 0;

    const staleFileForSession = (sessionId, currentPath) => {
      if (!sessionId) return null;
      const key = sessionKeyFor(sessionId, currentPath);
      for (const [filePath, state] of Object.entries(fileState)) {
        if (
          filePath !== currentPath &&
          !presentFiles.has(filePath) &&
          (state?.sessionKey === key ||
            (state?.sessionId === sessionId && (!state?.sessionKey || state.sessionKey === key)) ||
            (!state?.sessionId &&
              dshSessionDirectoryKey(filePath) === dshSessionDirectoryKey(currentPath)))
        ) {
          return filePath;
        }
      }
      return null;
    };

    const deferStaleMigrationPaths = (currentPath, reason) => {
      let deferred = 0;
      for (const oldPath of Object.keys(fileState)) {
        if (
          !presentFiles.has(oldPath) &&
          dshSessionDirectoryKey(oldPath) === dshSessionDirectoryKey(currentPath)
        ) {
          if (!deferredMigrationPaths.has(oldPath)) deferred += 1;
          deferredFilePaths.add(oldPath);
          deferredMigrationPaths.set(oldPath, reason);
        }
      }
      return deferred;
    };

    const reportProgress = (idx, recordsProcessed, eventsAggregated, total) => {
      if (cb) {
        cb({
          index: idx + 1,
          total,
          recordsProcessed,
          eventsAggregated,
          bucketsQueued: touchedBuckets.size,
          deferredMigrations: deferredMigrationPaths.size,
        });
      }
    };

    for (let idx = 0; idx < files.length; idx++) {
      const filePath = files[idx];
      const prev = fileState[filePath] || null;
      const previousSessionId = typeof prev?.sessionId === "string" ? prev.sessionId : null;
      const previousSession = previousSessionId
        ? sessionState[sessionKeyFor(previousSessionId, filePath)]
        : null;
      const previousFileContributions = storedDshContributions(prev);
      const previousSessionContributions = storedDshContributions(previousSession);
      const needsLedgerBackfill = Boolean(
        previousSessionId && !previousSessionContributions && !previousFileContributions,
      );
      let snapshot;
      let parsed;
      let fullParsed = null;
      let fileReset = false;
      let sessionChanged = false;
      let incrementalFrameOffset = null;
      let incrementalFrameDigest = null;
      // One-time project attribution backfill: files counted before the project
      // pass existed carry no scan marker, so a full re-read is forced once to
      // recover the launch cwd and attribute their whole stored contribution.
      const needsProjectBackfill =
        projectEnabled && (!prev || prev.projectScanned !== true);

      try {
        const canIncremental = Boolean(
          prev &&
          !needsLedgerBackfill &&
          !needsProjectBackfill &&
          Number.isSafeInteger(prev.dshFrameOffset) &&
          typeof prev.dshFrameDigest === "string",
        );
        if (canIncremental) {
          snapshot = await readDshSessionIncremental(filePath, prev, {
            testHooks: snapshotTestHooks,
          });
          if (snapshot) {
            incrementalFrameOffset = snapshot.frameOffset;
            incrementalFrameDigest = snapshot.frameDigest;
          }
        }
        if (!snapshot) {
          snapshot = await readDshSessionSnapshot(filePath, {
            previous: needsLedgerBackfill || needsProjectBackfill ? null : prev,
            testHooks: snapshotTestHooks,
          });
        }
        if (!snapshot) {
          // A resolver-selected replacement can disappear between discovery and
          // open. Preserve the old path so a later retry cannot re-add its full
          // contribution. This is deliberately separate from a thrown read
          // error because a missing path returns null from the snapshot helper.
          deferStaleMigrationPaths(filePath, "replacement-missing");
          reportProgress(idx, recordsProcessed, eventsAggregated, total);
          continue;
        }
        if (snapshot.unstable) {
          // A file changed while being read (same-size rewrite, append, atomic
          // replacement) cannot prove which bytes belong to the ledger. Defer
          // without touching old contributions; a later clean read retries.
          deferredFilePaths.add(filePath);
          deferredMigrationPaths.set(filePath, "snapshot-unstable");
          deferStaleMigrationPaths(filePath, "snapshot-unstable");
          reportProgress(idx, recordsProcessed, eventsAggregated, total);
          continue;
        }
        if (snapshot.unchanged && !needsLedgerBackfill) {
          reportProgress(idx, recordsProcessed, eventsAggregated, total);
          continue;
        }

        const previousHasInode = Number.isFinite(prev?.inode);
        const previousHasSize = Number.isFinite(prev?.size);
        const previousHasMtime = Number.isFinite(prev?.mtimeMs);
        const storedTextDigest = typeof prev?.textDigest === "string" ? prev.textDigest : null;
        const storedTextLength = Number.isSafeInteger(prev?.textLength) ? prev.textLength : null;
        let textPrefixChanged = false;
        if (!snapshot.incremental && prev && storedTextDigest && storedTextLength !== null && typeof snapshot.text === "string") {
          const textBuffer = Buffer.from(snapshot.text, "utf8");
          textPrefixChanged = Boolean(
            textBuffer.length < storedTextLength ||
            dshContentDigest(textBuffer.subarray(0, storedTextLength)) !== storedTextDigest,
          );
        }
        fileReset = Boolean(
          prev &&
          (
            (previousHasInode && snapshot.inode !== prev.inode) ||
            (previousHasSize && snapshot.size < prev.size) ||
            textPrefixChanged ||
            (
              previousHasSize &&
              previousHasMtime &&
              snapshot.size <= prev.size &&
              snapshot.mtimeMs !== prev.mtimeMs
            )
          ),
        );
        const lastSeq = fileReset || !Number.isFinite(prev?.lastSeq) ? -1 : prev.lastSeq;
        parsed = extractUsage(snapshot.text, lastSeq, snapshot.incremental
          ? {
              context: {
                headerModel: prev?.headerModel,
                headerRawModel: prev?.headerRawModel,
                sessionId: prev?.sessionId,
                cwd: prev?.cwd,
              },
            }
          : {});
        sessionChanged = Boolean(
          prev &&
          parsed.sessionId &&
          parsed.sessionId !== previousSessionId,
        );
        if (snapshot.incremental && sessionChanged) {
          // The tail belongs to another session: discard incremental mode and
          // fall back to a full read so replacement/reconciliation rules stay
          // byte-identical to the conservative path.
          snapshot = await readDshSessionSnapshot(filePath, { previous: null });
          if (!snapshot) {
            deferStaleMigrationPaths(filePath, "replacement-missing");
            reportProgress(idx, recordsProcessed, eventsAggregated, total);
            continue;
          }
          incrementalFrameOffset = null;
          incrementalFrameDigest = null;
          fileReset = false;
          parsed = extractUsage(snapshot.text, -1);
          fullParsed = parsed;
        } else {
          if (sessionChanged) parsed = extractUsage(snapshot.text, -1);
          if (!prev || needsLedgerBackfill || needsProjectBackfill || sessionChanged || fileReset) {
            fullParsed = extractUsage(snapshot.text, -1);
            if (!prev || sessionChanged || fileReset) parsed = fullParsed;
          }
        }
        if (!parsed.complete) {
          snapshot.mtimeMs = -1;
          incrementalFrameOffset = null;
          incrementalFrameDigest = null;
        }
      } catch (error) {
        if (process.env.TOKENTRACKER_DEBUG) {
          process.stderr.write(`[${logPrefix}] skipped ${filePath}: ${error?.message || error}\n`);
        }
        // A replacement artifact may have an old path that is no longer in the
        // selected file list. Keep that cursor until the replacement is readable
        // so a failed migration cannot turn into an untracked double-count.
        deferStaleMigrationPaths(filePath, "replacement-read-failed");
        reportProgress(idx, recordsProcessed, eventsAggregated, total);
        continue;
      }

      const sessionId = typeof parsed.sessionId === "string" ? parsed.sessionId : null;
      const sessionKey = sessionKeyFor(sessionId, filePath);
      const stalePathWithoutId = sessionId
        ? null
        : Object.keys(fileState).find(
            (oldPath) =>
              !presentFiles.has(oldPath) &&
              dshSessionDirectoryKey(oldPath) === dshSessionDirectoryKey(filePath),
          );
      if (stalePathWithoutId) {
        deferredFilePaths.add(stalePathWithoutId);
        deferredMigrationPaths.set(stalePathWithoutId, "replacement-session-id-missing");
        reportProgress(idx, recordsProcessed, eventsAggregated, total);
        continue;
      }
      const session = sessionKey ? sessionState[sessionKey] : null;
      const stalePath = staleFileForSession(sessionId, filePath);
      const previousPath =
        session?.lastPath && session.lastPath !== filePath ? session.lastPath : stalePath;
      const resetCurrentFile = Boolean(fileReset && !sessionChanged);
      const replacementPath = previousPath || (resetCurrentFile ? filePath : null);
      const sessionContributions = storedDshContributions(session);
      const staleContributions = storedDshContributions(stalePath && fileState[stalePath]);
      const fileContributions = storedDshContributions(prev);
      let oldContributions = sessionContributions || staleContributions || fileContributions;

      // A pure rename preserves the same physical bytes and metadata, so an old
      // cursor can safely adopt the new path without relying on rewritten seqs.
      const previousState = previousPath ? fileState[previousPath] : null;
      if (
        sessionId &&
        previousPath &&
        !oldContributions &&
        !prev &&
        parsed.complete &&
        previousState &&
        previousState.inode === snapshot.inode &&
        previousState.size === snapshot.size &&
        previousState.mtimeMs === snapshot.mtimeMs
      ) {
        // A pure rename preserves the same bytes. Reusing the parsed full
        // contribution is safe here because replacement below subtracts and
        // re-adds it; no sequence watermark is transferred.
        oldContributions = dshContributionsFromDeltas(parsed.deltas);
      }

      // Cursors written before the contribution ledger existed can still be
      // reconciled when the old artifact remains available and its same-inode
      // growth follows the Harness append-only contract. Reconstruct only the
      // prefix through the old watermark; using the whole current artifact would
      // subtract events that were appended after the old cursor was written.
      if (sessionId && previousPath && !oldContributions) {
        const oldState = fileState[previousPath];
        const oldSnapshot = await readDshSessionSnapshot(previousPath).catch(() => null);
        oldContributions = legacyDshContributionsFromSnapshot(
          oldSnapshot,
          oldState,
          source,
          extractUsage,
        );
      }
      const replaceSession = Boolean(
        sessionId &&
        oldContributions &&
        (!prev || resetCurrentFile || (previousPath && previousPath !== filePath)),
      );
      const oldContributionCount = Object.keys(oldContributions || {}).length;
      if (sessionId && replacementPath && !oldContributions) {
        deferredFilePaths.add(replacementPath);
        deferredMigrationPaths.set(replacementPath, "legacy-baseline-unavailable");
        if (resetCurrentFile) fileState[filePath] = { ...prev, mtimeMs: -1 };
        reportProgress(idx, recordsProcessed, eventsAggregated, total);
        continue;
      }
      const deferReplacement = (reason) => {
        const deferredPath = replacementPath || filePath;
        deferredFilePaths.add(deferredPath);
        deferredMigrationPaths.set(deferredPath, reason);
        if (resetCurrentFile || sessionChanged) fileState[filePath] = { ...prev, mtimeMs: -1 };
        reportProgress(idx, recordsProcessed, eventsAggregated, total);
      };
      if (replaceSession) {
        // A complete rewrite from the same session with verifiable unique
        // sequence numbers may correct totals or move usage across buckets.
        // Torn, header-only, session-swapped, duplicate-seq or unstable reads
        // are not authoritative and keep the previous contribution.
        const rejection = dshReplacementRejectionReason({
          parsed,
          snapshot,
          previousSessionId,
          sessionId,
          oldContributionCount,
        });
        if (rejection) {
          deferReplacement(rejection);
          continue;
        }
      }
      if (replaceSession && !dshContributionsFitHourlyState(hourlyState, oldContributions, source)) {
        // Never let subtractTotals clamp away another session's history when the
        // persisted ledger and hourly bucket disagree. Defer for a repairable,
        // visible retry instead.
        deferReplacement("stored-contribution-not-in-bucket");
        continue;
      }
      const storedProjectSession = projectEnabled && sessionKey ? sessionState[sessionKey] : null;
      let previousProjectState = null;
      if (replaceSession && projectEnabled) {
        const projectSources = [
          storedProjectSession,
          previousSession,
          stalePath ? fileState[stalePath] : null,
          prev,
        ];
        const hasProjectMetadata = projectSources.some(hasDshProjectMetadata);
        previousProjectState = projectSources.map(storedDshProjectState).find(Boolean) || null;
        if (hasProjectMetadata && !previousProjectState) {
          deferReplacement("stored-project-contribution-invalid");
          continue;
        }
        if (
          previousProjectState &&
          !dshContributionsFitProjectState(
            projectState,
            previousProjectState.projectKey,
            previousProjectState.projectContributions,
            source,
          )
        ) {
          deferReplacement("stored-project-contribution-not-in-bucket");
          continue;
        }
      }

      if (replaceSession) {
        applyDshContributions({
          hourlyState,
          touchedBuckets,
          contributions: oldContributions,
          subtract: true,
          source,
        });
        if (previousProjectState) {
          applyDshProjectContributions({
            projectState,
            projectTouchedBuckets,
            projectRef: previousProjectState.projectRef,
            projectKey: previousProjectState.projectKey,
            contributions: previousProjectState.projectContributions,
            subtract: true,
            source,
          });
        }
        if (previousPath && !presentFiles.has(previousPath)) delete fileState[previousPath];
      }

      let nextContributions = replaceSession
        ? {}
        : sessionContributions || fileContributions || {};
      if (fullParsed) {
        nextContributions = dshContributionsFromDeltas(fullParsed.deltas, source);
      }
      const nextModelRoutes = mergeModelRoutes(
        replaceSession ? null : (prev?.modelRoutes || previousSession?.modelRoutes || null),
        fullParsed ? fullParsed.deltas : parsed.deltas,
      );

      for (const delta of parsed.deltas) {
        const bucketStart = toUtcHalfHourStart(delta.timeMs);
        if (!bucketStart) continue;
        const bucket = getHourlyBucket(hourlyState, source, delta.model, bucketStart);
        addTotals(bucket.totals, delta.totals);
        touchedBuckets.add(bucketKey(source, delta.model, bucketStart));
        if (!fullParsed) {
          addDshContribution(nextContributions, delta.model, bucketStart, delta.totals, source);
        }
        eventsAggregated += 1;
      }

      // Project attribution: the session record stamps the launch cwd; resolve
      // it to a project scope and mirror the same deltas into the project
      // buckets. A cwd without a resolvable project stays unscanned so a later
      // sync can retry once the checkout (or its public verification) appears.
      let projectRef = null;
      let projectKey = null;
      let projectScanned = false;
      let nextProjectContributions = null;
      if (projectEnabled) {
        const projectCwd =
          parsed.cwd ||
          (prev && typeof prev.cwd === "string" && prev.cwd) ||
          (storedProjectSession && typeof storedProjectSession.cwd === "string" && storedProjectSession.cwd) ||
          (previousSession && typeof previousSession.cwd === "string" && previousSession.cwd) ||
          null;
        if (projectCwd) {
          const projectContext = await resolveProjectContextForPath({
            startDir: wsl.mapWslCwdToUnc(projectCwd, filePath),
            projectMetaCache,
            publicRepoCache,
            publicRepoResolver,
            projectState,
          });
          projectRef = projectContext?.projectRef || null;
          projectKey = projectContext?.projectKey || null;
        }
        projectScanned = !projectCwd || Boolean(projectRef && projectKey);
        if (projectRef && projectKey) {
          nextProjectContributions = replaceSession
            ? {}
            : storedDshProjectContributions(storedProjectSession) ||
              storedDshProjectContributions(prev) ||
              {};
          // The backfill path attributes a file's whole stored contribution
          // once (the buckets never saw it); later runs add only new deltas.
          const projectDeltas =
            needsProjectBackfill && fullParsed ? fullParsed.deltas : parsed.deltas;
          for (const delta of projectDeltas) {
            const bucketStart = toUtcHalfHourStart(delta.timeMs);
            if (!bucketStart) continue;
            addDshContribution(
              nextProjectContributions,
              delta.model,
              bucketStart,
              delta.totals,
              source,
            );
            const projectBucket = getProjectBucket(
              projectState,
              projectKey,
              source,
              bucketStart,
              projectRef,
            );
            addTotals(projectBucket.totals, delta.totals);
            projectTouchedBuckets.add(projectBucketKey(projectKey, source, bucketStart));
          }
        }
      }

      const updatedAt = new Date().toISOString();
      fileState[filePath] = {
        inode: snapshot.inode,
        size: snapshot.size,
        mtimeMs: snapshot.mtimeMs,
        sessionId,
        ...(sessionKey && sessionKey !== sessionId ? { sessionKey } : {}),
        lastSeq: parsed.maxSeq,
        // Frame-aligned cursor: compressed byte offset at a frame/newline
        // boundary plus the SHA-256 of compressed bytes through that offset.
        // Seeded by full reads, advanced by incremental reads, invalidated on
        // incomplete tails or history rewrites.
        ...(snapshot.frameDigest && parsed.complete
          ? {
              dshFrameOffset: snapshot.frameOffset,
              dshFrameDigest: snapshot.frameDigest,
            }
          : {}),
        ...(parsed.headerModel ? { headerModel: parsed.headerModel } : {}),
        ...(parsed.headerRawModel ? { headerRawModel: parsed.headerRawModel } : {}),
        ...(!snapshot.incremental && captureModelRoutes && parsed.complete && typeof snapshot.text === "string"
          ? {
              textDigest: dshContentDigest(snapshot.text),
              textLength: Buffer.byteLength(snapshot.text, "utf8"),
            }
          : {}),
        contributions: nextContributions,
        ...(nextModelRoutes ? { modelRoutes: nextModelRoutes } : {}),
        updatedAt,
      };
      if (sessionId) {
        sessionState[sessionKey || sessionId] = {
          ...(sessionKey && sessionKey !== sessionId ? { sessionKey, sessionId } : {}),
          lastPath: filePath,
          contributions: nextContributions,
          ...(nextModelRoutes ? { modelRoutes: nextModelRoutes } : {}),
          updatedAt,
        };
      }
      const storedDshCwd =
        parsed.cwd ||
        (previousSession && typeof previousSession.cwd === "string" && previousSession.cwd) ||
        (prev && typeof prev.cwd === "string" && prev.cwd) ||
        null;
      if (storedDshCwd) {
        fileState[filePath].cwd = storedDshCwd;
        if (sessionId) sessionState[sessionKey || sessionId].cwd = storedDshCwd;
      }
      if (projectEnabled) {
        if (projectScanned) {
          fileState[filePath].projectScanned = true;
          if (sessionId) sessionState[sessionKey || sessionId].projectScanned = true;
        }
        if (projectRef) {
          fileState[filePath].projectRef = projectRef;
          if (sessionId) sessionState[sessionKey || sessionId].projectRef = projectRef;
        }
        if (projectKey) {
          fileState[filePath].projectKey = projectKey;
          if (sessionId) sessionState[sessionKey || sessionId].projectKey = projectKey;
        }
        if (nextProjectContributions) {
          fileState[filePath].projectContributions = nextProjectContributions;
          if (sessionId) {
            sessionState[sessionKey || sessionId].projectContributions = nextProjectContributions;
          }
        }
      }
      recordsProcessed += 1;

      reportProgress(idx, recordsProcessed, eventsAggregated, total);
    }

    const nowMs = Date.now();
    for (const filePath of Object.keys(fileState)) {
      if (presentFiles.has(filePath) || deferredFilePaths.has(filePath)) continue;
      const state = fileState[filePath];
      const legacySessionId = typeof state?.sessionId === "string" ? state.sessionId : null;
      // Retain pre-ledger identity until a replacement is verified. Its counted
      // usage survives file deletion, so elapsed time cannot authorize replay.
      // Current ledgers retain the same identity in sessionState instead.
      const sessionStateKey = sessionKeyFor(legacySessionId, filePath);
      const hasSessionState = Boolean(
        (sessionStateKey && sessionState[sessionStateKey]) ||
        Object.values(sessionState).some((entry) => entry?.lastPath === filePath),
      );
      if (legacySessionId && !storedDshContributions(state) && !hasSessionState) {
        if (!Number.isFinite(Number(state?.missingSince))) {
          fileState[filePath] = { ...state, missingSince: nowMs };
        }
        continue;
      }
      delete fileState[filePath];
    }

    const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
    const projectBucketsQueued = projectEnabled
      ? await enqueueTouchedProjectBuckets({ projectQueuePath, projectState, projectTouchedBuckets })
      : 0;
    const updatedAt = new Date().toISOString();
    hourlyState.updatedAt = updatedAt;
    cursors.hourly = hourlyState;
    if (projectState) {
      projectState.updatedAt = new Date().toISOString();
      cursors.projectHourly = projectState;
    }
    dshState.files = fileState;
    dshState.sessions = sessionState;
    if (deferredMigrationPaths.size > 0) {
      const reasons = [...new Set(deferredMigrationPaths.values())].sort();
      dshState.deferredMigrations = {
        count: deferredMigrationPaths.size,
        reasons,
        updatedAt,
      };
    } else {
      delete dshState.deferredMigrations;
    }
    dshState.updatedAt = updatedAt;

    return {
      recordsProcessed,
      eventsAggregated,
      bucketsQueued,
      projectBucketsQueued,
      deferredMigrations: deferredMigrationPaths.size,
    };
  }

  return { parseDshIncremental };
}
module.exports = {
  DSH_SOURCE,
  isDshSessionLogName,
  parseDshVersion,
  collectDshSessionFilesUnderRoots,
  readDshSessionText,
  readDshSessionIncremental,
  normalizeDshModelName,
  dshUsageToTotals,
  extractDshSessionUsage,
  createDshAdapter,
};