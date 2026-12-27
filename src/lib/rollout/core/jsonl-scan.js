"use strict";

const fssync = require("node:fs");
const { physicalJsonlRecords } = require("../../jsonl-lines");

// Tool results can be hundreds of MB, exceeding V8's ~2^29-character string
// limit without carrying usage. Skip them without decoding; assistant usage
// records are orders of magnitude smaller.
const OMP_LIKE_MAX_RECORD_BYTES = 64 * 1024 * 1024;
const OMP_USAGE_KEY_BYTES = Buffer.from('"usage"');

async function scanOmpLikeTranscript(filePath, startOffset, maxRecordBytes, onEntry, { mustContain = null } = {}) {
  let stream;
  try {
    stream = fssync.createReadStream(filePath, { start: startOffset });
  } catch {
    return startOffset;
  }
  let scannedEndOffset = startOffset;
  let committedEndOffset = startOffset;
  for await (const record of physicalJsonlRecords(stream, {
    invalidUtf8: "record",
    maxRecordBytes,
    mustContain,
  })) {
    scannedEndOffset += record.physicalBytes;
    if (record.terminated) {
      committedEndOffset = scannedEndOffset;
      if (record.oversized || !record.utf8Valid || !record.line || !record.line.trim()) continue;
      let entry;
      try { entry = JSON.parse(record.line); } catch { continue; }
      await onEntry(entry, record.line);
      continue;
    }
    // A final incomplete record may still be in the process of being written.
    if (record.oversized || !record.utf8Valid || !record.line || !record.line.trim()) break;
    let entry;
    try { entry = JSON.parse(record.line); } catch { break; }
    await onEntry(entry, record.line);
    committedEndOffset = scannedEndOffset;
    break;
  }
  return committedEndOffset;
}

// readline yields a file's final line even when its trailing newline has not
// been written yet. Committing those bytes would let a torn tail — a record
// half-written while this scan ran — be skipped forever: the cursor advances
// past it, the writer completes the line, and the completion is never read.
// Track the byte offset just past the last newline instead; un-terminated
// bytes stay unconsumed and the next pass re-reads them (per-record id dedup
// absorbs a complete-but-unterminated final line). For parsers that must keep
// readline because their streams mix in non-JSON lines that
// scanOmpLikeTranscript would never deliver to onEntry.
function trackJsonlTerminatedTail(stream, startOffset) {
  let terminatedEnd = -1;
  let bytesSeen = 0;
  const onChunk = (chunk) => {
    const nl = chunk.lastIndexOf("\n");
    if (nl >= 0) {
      terminatedEnd = bytesSeen + Buffer.byteLength(chunk.slice(0, nl + 1), "utf8");
    }
    bytesSeen += Buffer.byteLength(chunk, "utf8");
  };
  stream.on("data", onChunk);
  return {
    consumedOffset: () => startOffset + Math.max(terminatedEnd, 0),
    detach: () => stream.off("data", onChunk),
  };
}

module.exports = {
  OMP_LIKE_MAX_RECORD_BYTES,
  OMP_USAGE_KEY_BYTES,
  scanOmpLikeTranscript,
  trackJsonlTerminatedTail,
};
