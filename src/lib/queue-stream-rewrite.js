"use strict";

// Streaming queue helpers for repair/migration functions.
//
// The old pattern — readFile(queuePath, "utf8") → split("\n") → process →
// join("\n") → writeFile(tmp) → rename — crashes with RangeError on queues
// larger than Node's ~512MB string limit, and builds the whole queue in memory
// even when it does not crash.
//
// These helpers keep memory bounded: read one line at a time, write with
// backpressure, and only materialise the rows a caller explicitly asks for.

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const readline = require("node:readline");
const { once } = require("node:events");

function openLineReader(queuePath) {
  const input = fs.createReadStream(queuePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  return {
    input,
    rl,
    close() {
      try { rl.close(); } catch { /* already closed */ }
      try { input.destroy(); } catch { /* already destroyed */ }
    },
  };
}

/**
 * Scan a JSONL queue line by line without building an array of rows.
 *
 * `onRow` receives each parsed row and may return `false` to stop early.
 * `onMalformed` receives raw lines that are not valid JSON; by default they
 * are counted and skipped. Missing files throw ENOENT; callers that treat a
 * missing queue as "no work" should catch it or use streamQueueSome().
 *
 * @returns {Promise<{lines:number, rows:number, malformed:number}>}
 */
async function streamQueueScan(queuePath, onRow, opts = {}) {
  const { onMalformed } = opts;
  const { rl, close } = openLineReader(queuePath);
  let lines = 0;
  let rows = 0;
  let malformed = 0;
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      lines += 1;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        malformed += 1;
        if (typeof onMalformed === "function") await onMalformed(line);
        continue;
      }
      rows += 1;
      const keepGoing = await onRow(row, line);
      if (keepGoing === false) break;
    }
  } finally {
    close();
  }
  return { lines, rows, malformed };
}

/**
 * Return true when at least one parsed row matches `predicate`.
 * Stops reading as soon as a match is found. A missing queue is false.
 */
async function streamQueueSome(queuePath, predicate) {
  let found = false;
  try {
    await streamQueueScan(queuePath, (row) => {
      if (predicate(row)) {
        found = true;
        return false;
      }
      return true;
    });
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
  return found;
}

/**
 * Collect matching parsed rows. Prefer streamQueueScan() for large queues:
 * this helper intentionally returns an array and therefore holds every match
 * in memory. It is kept for small, source-scoped scans and tests.
 */
async function streamQueueRead(queuePath, filter) {
  const rows = [];
  await streamQueueScan(queuePath, (row) => {
    if (filter(row)) rows.push(row);
    return true;
  });
  return rows;
}

/**
 * Collect raw JSONL lines without building one giant string. Used for
 * source-scoped rebuild queues where callers need the exact lines to append
 * later; memory is O(rebuild rows), but the ~512MB single-string limit no
 * longer applies.
 */
async function streamQueueReadLines(queuePath) {
  const lines = [];
  const { rl, close } = openLineReader(queuePath);
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      lines.push(line);
    }
  } finally {
    close();
  }
  return lines;
}

/**
 * Stream-rewrite a queue file line by line, then atomically replace it.
 *
 * Options:
 * - onProgress(processedLines, keptLines, skippedLines)
 * - appendLines: string[] | () => string[] — appended after the main pass,
 *   before fsync/rename. Useful for retraction rows.
 * - commitWhen: () => boolean — if false, the temp file is discarded and the
 *   original queue is left untouched (used for no-op repairs).
 * - beforeCommit: () => Promise<void> — e.g. create a backup before rename.
 * - missingOk: when true, a missing queue returns {missing:true} instead of
 *   throwing ENOENT.
 * - fsync: defaults to true; syncs the temp file before rename so a crash
 *   cannot publish a partially flushed queue.
 *
 * @returns {Promise<{committed:boolean, missing:boolean, kept:number, skipped:number, bytes:number}>}
 */
async function streamQueueRewrite(queuePath, transform, opts = {}) {
  const {
    onProgress,
    appendLines,
    commitWhen,
    beforeCommit,
    missingOk = false,
    fsync = true,
  } = opts;

  let stat;
  try {
    // BigInt timestamps distinguish a same-size rewrite that lands inside the
    // same millisecond; mtimeMs alone can miss it.
    stat = await fsp.stat(queuePath, { bigint: true });
  } catch (error) {
    if (error?.code === "ENOENT" && missingOk) {
      return { committed: false, missing: true, kept: 0, skipped: 0, bytes: 0 };
    }
    throw error;
  }

  const tmp = `${queuePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomUUID()}`;
  const out = fs.createWriteStream(tmp, { encoding: "utf8" });
  let writeError = null;
  out.on("error", (error) => { writeError = error; });

  let kept = 0;
  let skipped = 0;
  let bytes = 0;
  let processed = 0;
  const { rl, close } = openLineReader(queuePath);

  async function writeLine(text) {
    if (writeError) throw writeError;
    if (!out.write(text)) await once(out, "drain");
    if (writeError) throw writeError;
    bytes += Buffer.byteLength(text, "utf8");
  }

  try {
    for await (const line of rl) {
      processed += 1;
      const result = await transform(line, processed);
      if (result === null || result === undefined) {
        skipped += 1;
      } else {
        await writeLine(`${result}\n`);
        kept += 1;
      }
      if (typeof onProgress === "function") onProgress(processed, kept, skipped);
    }
    close();

    const extras = typeof appendLines === "function" ? await appendLines() : (appendLines || []);
    for (const line of extras) {
      await writeLine(`${line}\n`);
      kept += 1;
    }

    const after = await fsp.stat(queuePath, { bigint: true });
    if (
      after.size !== stat.size ||
      after.mtimeNs !== stat.mtimeNs ||
      after.ctimeNs !== stat.ctimeNs
    ) {
      const error = new Error("queue changed while rewriting");
      error.code = "QUEUE_CHANGED";
      throw error;
    }

    if (writeError) throw writeError;
    await new Promise((resolve, reject) => {
      out.end(() => resolve());
      out.once("error", reject);
    });
    if (writeError) throw writeError;

    // Decide before fsync: a no-op repair should not pay to durably flush a
    // temp file that is about to be discarded.
    const shouldCommit = typeof commitWhen === "function" ? await commitWhen() : true;
    if (!shouldCommit) {
      await fsp.rm(tmp, { force: true });
      return { committed: false, missing: false, kept, skipped, bytes };
    }

    if (fsync) {
      const handle = await fsp.open(tmp, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    }

    if (typeof beforeCommit === "function") await beforeCommit();
    await fsp.chmod(tmp, Number(stat.mode)).catch(() => {});
    await fsp.rename(tmp, queuePath);
    return { committed: true, missing: false, kept, skipped, bytes };
  } catch (error) {
    close();
    try { out.destroy(); } catch { /* already destroyed */ }
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

module.exports = {
  streamQueueRewrite,
  streamQueueRead,
  streamQueueReadLines,
  streamQueueScan,
  streamQueueSome,
};
