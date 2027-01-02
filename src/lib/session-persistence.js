"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const locks = new Map();

// On Windows a rename onto the live file fails with EPERM/EBUSY while the
// long-running host process (or a scanner) still holds the target open. Those
// windows are short, so a bounded retry keeps a single busy read from turning
// into a failed commit — and a failed commit after a sibling file already
// published is what leaves the snapshot set inconsistent and forces the next
// start into a full rebuild. Only transient lock codes retry; a real I/O error
// still fails immediately.
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_RETRY_DELAYS_MS = [40, 120, 320];

// Serialize mutations per target path so an observed-hash check and its rename
// execute without interleaving in-process writers. Callers inside a lock use
// the unlocked helpers to avoid re-entrant lock acquisition.
function withFileLock(file, fn) {
  const key = path.resolve(file);
  const prior = locks.get(key) || Promise.resolve();
  const run = prior.catch(() => {}).then(fn);
  const tail = run.catch(() => {}).then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  locks.set(key, tail);
  return run;
}

// A rename alone does not flush the payload. Verify the closed temporary
// file before publishing it, leaving the original intact on any error.
async function writeAtomicUnlocked(file, content, observed) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    const handle = await fs.open(temp, "wx", 0o600);
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const hash = digest(content);
    if (digest(await fs.readFile(temp)) !== hash) throw new Error("Session write verification failed");
    for (let attempt = 0; ; attempt += 1) {
      // Re-check the observed hash on every attempt: a retry only waits for a
      // transient handle, it never overwrites a snapshot someone else committed
      // in the meantime.
      if (observed !== undefined && await fileDigest(file) !== observed) {
        throw new Error("Concurrent snapshot change");
      }
      try {
        await fs.rename(temp, file);
        break;
      } catch (error) {
        const code = String(error?.code || "");
        if (!RENAME_RETRY_CODES.has(code) || attempt >= RENAME_RETRY_DELAYS_MS.length) throw error;
        await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_DELAYS_MS[attempt]));
      }
    }
    return hash;
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

async function writeAtomic(file, content, observed) {
  return withFileLock(file, () => writeAtomicUnlocked(file, content, observed));
}

// Only rotate bytes verified against the previous commit. Never promote a
// damaged primary over the last known good backup.
async function publishUnlocked(file, content, priorHash, observed) {
  if (priorHash) {
    const previous = await fs.readFile(file).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (previous && digest(previous) === priorHash) {
      await writeAtomicUnlocked(file + ".previous", previous);
    }
  }
  const hash = await writeAtomicUnlocked(file, content, observed);
  if (!priorHash) {
    try {
      await fs.access(file + ".previous");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await writeAtomicUnlocked(file + ".previous", content);
    }
  }
  return hash;
}

async function publish(file, content, priorHash, observed) {
  return withFileLock(file, () => publishUnlocked(file, content, priorHash, observed));
}

async function fileDigest(file) {
  try {
    return digest(await fs.readFile(file));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

module.exports = { writeAtomic, publish, digest, fileDigest };