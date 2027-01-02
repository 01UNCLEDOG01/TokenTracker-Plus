"use strict";

// Oversized or corrupt compressed Codex archives are skipped without aborting
// sync. That skip must not be silent: diagnostics and the returned summary
// carry the count, reason and affected archive paths while the cursor stays
// untouched so a readable archive can still be retried.

const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs/promises");
const { test } = require("node:test");

const { parseRolloutIncremental, readCodexRolloutSnapshot } = require("../src/lib/rollout");

const CODEX_ROLLOUT_TEXT_MAX_BYTES = 256 * 1024 * 1024;

// Minimal zstd frame header with a single-segment 4-byte content-size field
// above the 256 MiB decompressed limit. Frame inspection rejects it before
// any decompression or large allocation happens.
function oversizedZstdHeader() {
  const header = Buffer.alloc(9);
  header.writeUInt32LE(0xfd2fb528, 0); // zstd frame magic
  header[4] = 0xa0; // content size flag = 4-byte field, single segment
  header.writeUInt32LE(CODEX_ROLLOUT_TEXT_MAX_BYTES + 1, 5);
  return header;
}

async function parseArchive(archiveBytes) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-codex-archive-diag-"));
  try {
    const archiveDir = path.join(tmp, "archived_sessions");
    await fs.mkdir(archiveDir, { recursive: true });
    const archivePath = path.join(
      archiveDir,
      "rollout-2027-01-02T03-10-00-019e5c03-1e99-7000-8000-000000000001.jsonl.zst",
    );
    await fs.writeFile(archivePath, archiveBytes);
    const cursors = { version: 1, files: {}, updatedAt: null };
    const diagnostics = {};
    const result = await parseRolloutIncremental({
      rolloutFiles: [archivePath],
      cursors,
      queuePath: path.join(tmp, "queue.jsonl"),
      source: "codex",
      diagnostics,
    });
    return {
      result,
      diagnostics,
      cursor: cursors.files[archivePath] || null,
      snapshot: await readCodexRolloutSnapshot(archivePath),
    };
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

test("oversized Codex archive skip reports size_limit and leaves cursor untouched", async () => {
  const { result, diagnostics, cursor, snapshot } = await parseArchive(oversizedZstdHeader());
  assert.equal(snapshot, null);
  assert.equal(cursor, null, "unavailable archive must keep its prior cursor absent");
  assert.equal(result.codexArchiveUnavailable.count, 1);
  assert.deepEqual(result.codexArchiveUnavailable.reasons, { size_limit: 1 });
  assert.equal(result.codexArchiveUnavailable.files.length, 1);
  assert.equal(result.codexArchiveUnavailable.maxBytes, CODEX_ROLLOUT_TEXT_MAX_BYTES);
  assert.equal(diagnostics.codex_archive_unavailable.count, 1);
  assert.deepEqual(diagnostics.codex_archive_unavailable.reasons, { size_limit: 1 });
  assert.equal(diagnostics.codex_archive_unavailable.files.length, 1);
});

test("corrupt Codex archive skip reports decode_error separately", async () => {
  const truncated = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]);
  const { result, diagnostics, cursor } = await parseArchive(truncated);
  assert.equal(cursor, null);
  assert.equal(result.codexArchiveUnavailable.count, 1);
  assert.deepEqual(result.codexArchiveUnavailable.reasons, { decode_error: 1 });
  assert.equal(diagnostics.codex_archive_unavailable.count, 1);
  assert.deepEqual(diagnostics.codex_archive_unavailable.reasons, { decode_error: 1 });
});
