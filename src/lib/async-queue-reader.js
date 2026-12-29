const fs = require("node:fs/promises");
const { createHash } = require("node:crypto");
const { StringDecoder } = require("node:string_decoder");
const { setImmediate: yieldToRequests } = require("node:timers/promises");

const CHUNK_BYTES = 64 * 1024;

function signature(stat) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

// One in-flight read per path shares the dashboard's request fan-out. Parsing
// yields between bounded chunks so a cold/replaced queue cannot monopolize the
// HTTP event loop. Keep committed newline-terminated rows separate from a tail
// that a concurrent writer may still be completing.
//
// The queue is an append log, so a later row for the same key normally supersedes
// an earlier one. `resolve(existing, incoming)` lets a reader narrow that rule
// when a later append can legitimately carry no data for the key.
function createAsyncQueueReader({ parseRow, resolve, label, maxEntries = 4 }) {
  const keep = typeof resolve === "function" ? resolve : (existing, incoming) => incoming;
  const cache = new Map();
  const pending = new Map();

  const HASH_CHUNK_BYTES = 512 * 1024;
  const HASH_YIELD_BYTES = 2 * 1024 * 1024;
  async function hashPrefix(file, length) {
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let position = 0;
    let bytesSinceYield = 0;
    while (position < length) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(HASH_CHUNK_BYTES, length - position), position);
      if (!bytesRead) throw new Error("Queue truncated during validation");
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
      bytesSinceYield += bytesRead;
      if (bytesSinceYield >= HASH_YIELD_BYTES) {
        bytesSinceYield = 0;
        await yieldToRequests();
      }
    }
    return hash;
  }

  // Snapshots produced by the sampled reader may contain an incorrect fold
  // even when their final bytes have not changed. Rebuild them once.
  const SNAPSHOT_VERSION = 3;

  function materialize(seen, tail) {
    if (!tail.length) return Array.from(seen.values());
    const combined = new Map(seen);
    for (const [key, row] of tail) combined.set(key, row);
    return Array.from(combined.values());
  }

  async function load(queuePath) {
    let cached = cache.get(queuePath);
    if (!cached) {
      try {
        const snapPath = `${queuePath}.snapshot.json`;
        const snapRaw = await fs.readFile(snapPath, "utf8");
        const snap = JSON.parse(snapRaw);
        if (snap?.readerVersion === SNAPSHOT_VERSION && snap.identity && snap.size &&
            snap.consumedBytes > 0 && snap.consumedBytes <= snap.size &&
            Array.isArray(snap.seenEntries) && Array.isArray(snap.tail) && snap.tail.length <= 1) {
          const seen = new Map(snap.seenEntries);
          cached = {
            signature: snap.signature, identity: snap.identity, size: snap.size,
            consumedBytes: snap.consumedBytes, digest: snap.digest,
            committedDigest: snap.committedDigest,
            lastSnapshotSavedAt: snap.savedAt, lastSnapshotSize: snap.size,
            seen, rows: materialize(seen, snap.tail),
          };
          cache.set(queuePath, cached);
        }
      } catch {}
    }
    let file;
    try {
      file = await fs.open(queuePath, "r");
      // Stat the opened file, rather than a path which can be atomically replaced
      // between stat and open. Its signature always describes the bytes we read.
      const stat = await file.stat({ bigint: true });
      const nextSignature = signature(stat);
      const identity = `${stat.dev}:${stat.ino}`;
      const size = Number(stat.size);
      async function verifyRead() {
        if (signature(await file.stat({ bigint: true })) !== nextSignature) {
          throw new Error("Queue changed during read");
        }
      }
      if (cached?.signature === nextSignature) {
        // Coarse timestamps cannot prove that an interior row is unchanged.
        const hash = await hashPrefix(file, size);
        if (hash.digest("hex") === cached.digest) {
          await verifyRead();
          return cached.rows;
        }
      }
      let offset = 0;
      let seen = new Map();
      let hash = createHash("sha256");
      if (cached && cached.identity === identity && size > cached.size && cached.consumedBytes > 0) {
        // A correction and an append can arrive together. Continue the exact
        // prefix hash so the next append can be validated the same way.
        const prefix = await hashPrefix(file, cached.consumedBytes);
        if (prefix.copy().digest("hex") === cached.committedDigest) {
          offset = cached.consumedBytes;
          seen = cached.seen;
          hash = prefix;
        }
      }
      let committedHash = hash.copy();

      const changes = new Map();
      let malformed = 0;
      function parse(line, target) {
        if (!line.trim()) return;
        try {
          const entry = parseRow(JSON.parse(line));
          if (entry) {
            // Fold each event exactly once, in file order. A withdrawal
            // followed by an ordinary zero cannot be reduced in isolation.
            const previous = target.has(entry.key) ? target.get(entry.key) : seen.get(entry.key);
            target.set(entry.key, keep(previous, entry.row));
          }
        } catch { malformed++; }
      }

      const decoder = new StringDecoder("utf8");
      const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
      let remainder = "";
      let position = offset;
      let consumedBytes = offset;
      while (position < size) {
        const length = Math.min(CHUNK_BYTES, size - position);
        const { bytesRead } = await file.read(buffer, 0, length, position);
        if (!bytesRead) throw new Error("Queue truncated during read");
        const newline = buffer.lastIndexOf(0x0a, bytesRead - 1);
        const chunk = buffer.subarray(0, bytesRead);
        if (newline >= 0) {
          consumedBytes = position + newline + 1;
          committedHash = hash.copy().update(chunk.subarray(0, newline + 1));
        }
        hash.update(chunk);
        position += bytesRead;
        remainder += decoder.write(chunk);
        let start = 0;
        let end;
        while ((end = remainder.indexOf("\n", start)) !== -1) {
          parse(remainder.slice(start, end), changes);
          start = end + 1;
        }
        remainder = remainder.slice(start);
        await yieldToRequests();
      }
      remainder += decoder.end();
      await verifyRead();
      for (const [key, row] of changes) seen.set(key, row);
      const tail = new Map();
      parse(remainder, tail);
      // Legacy files without a final newline are readable, but their provisional
      // key never enters the committed map (completion may change that key).
      const tailEntries = Array.from(tail);
      const rows = materialize(seen, tailEntries);
      cache.delete(queuePath);
      const snapshotEntry = {
        signature: nextSignature, identity, size, consumedBytes,
        digest: hash.digest("hex"), committedDigest: committedHash.digest("hex"),
        seen, rows,
        lastSnapshotSavedAt: offset ? cached.lastSnapshotSavedAt : 0,
        lastSnapshotSize: offset ? cached.lastSnapshotSize : 0,
      };
      cache.set(queuePath, snapshotEntry);

      const nowMs = Date.now();
      const shouldSaveSnapshot = size > 1024 * 1024 && rows.length > 0 &&
        (!snapshotEntry.lastSnapshotSavedAt || (nowMs - snapshotEntry.lastSnapshotSavedAt > 60000) || (size - (snapshotEntry.lastSnapshotSize || 0) > 128 * 1024));

      if (shouldSaveSnapshot) {
        const snapPath = `${queuePath}.snapshot.json`;
        const tmpPath = `${snapPath}.tmp.${Date.now()}`;
        const snapPayload = JSON.stringify({
          signature: nextSignature, identity, size, consumedBytes,
          digest: snapshotEntry.digest, committedDigest: snapshotEntry.committedDigest,
          readerVersion: SNAPSHOT_VERSION, savedAt: nowMs,
          // Persist each committed row only once. The ordered values plus
          // at most one provisional tail reconstruct the public row array.
          seenEntries: Array.from(seen), tail: tailEntries,
        });
        try {
          await fs.writeFile(tmpPath, snapPayload, "utf8");
          await fs.rename(tmpPath, snapPath);
          snapshotEntry.lastSnapshotSavedAt = nowMs;
          snapshotEntry.lastSnapshotSize = size;
        } catch {
          await fs.unlink(tmpPath).catch(() => {});
        }
      }
      while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
      if (malformed) console.error(`[LocalAPI] ${label}: skipped ${malformed} malformed line(s)`);
      return rows;
    } catch (error) {
      if (error.code === "ENOENT") {
        cache.delete(queuePath);
        fs.unlink(`${queuePath}.snapshot.json`).catch(() => {});
        return [];
      }
      console.error(`[LocalAPI] ${label}: failed to read queue:`, error.message);
      throw error;
    } finally {
      if (file) await file.close();
    }
  }

  return function read(queuePath, { strict = false } = {}) {
    let task = pending.get(queuePath);
    if (!task) {
      task = load(queuePath).finally(() => pending.delete(queuePath));
      pending.set(queuePath, task);
    }
    // Existing dashboards retain the last good view on a transient error.
    // Audit views must not present that fallback as a freshly verified read.
    return strict ? task : task.catch(() => cache.get(queuePath)?.rows || []);
  };
}

module.exports = { createAsyncQueueReader };
