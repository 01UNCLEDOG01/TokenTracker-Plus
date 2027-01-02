"use strict";

// Hoisted on purpose: decodeDshZstdFrame / decodeZedThreadBlob run once per
// frame and per blob, and calling require("node:zlib") from inside them cost
// 119k module-resolutions (~0.76 s of pure require overhead) on one warm pass.
const zlib = require("node:zlib");

const DEFAULT_ZSTD_TEXT_MAX_BYTES = 128 * 1024 * 1024;

// Inspect concatenated Zstandard frames without decompressing them. Harness
// writes a content size into every independent append frame; summing those
// declarations lets us reject a decompression bomb before the native decoder
// allocates its plaintext buffer.
function inspectDshZstdFrames(data, maxOutputBytes = DEFAULT_ZSTD_TEXT_MAX_BYTES) {
  const input = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
  const limit = Number.isSafeInteger(maxOutputBytes) && maxOutputBytes >= 0
    ? maxOutputBytes
    : DEFAULT_ZSTD_TEXT_MAX_BYTES;
  let offset = 0;
  let totalContentBytes = 0;
  let minTotalContentBytes = 0;
  let allContentSizesDeclared = true;
  let frames = 0;
  const frameRanges = [];

  const need = (count, label) => {
    if (offset + count > input.length) throw new Error(`Invalid DeepSeek Harness zstd ${label}`);
  };
  const readUnsignedLE = (count) => {
    need(count, "frame header");
    let value = 0n;
    for (let i = 0; i < count; i++) value |= BigInt(input[offset + i]) << BigInt(i * 8);
    offset += count;
    return value;
  };

  while (offset < input.length) {
    const frameStart = offset;
    need(4, "magic");
    const magic = input.readUInt32LE(offset);
    offset += 4;

    if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
      need(4, "skippable frame size");
      const skipBytes = input.readUInt32LE(offset);
      offset += 4;
      need(skipBytes, "skippable frame payload");
      offset += skipBytes;
      continue;
    }
    if (magic !== 0xfd2fb528) throw new Error("Invalid DeepSeek Harness zstd frame magic");

    need(1, "descriptor");
    const descriptor = input[offset++];
    if ((descriptor & 0x08) !== 0) throw new Error("Invalid DeepSeek Harness zstd reserved frame bit");
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const hasChecksum = (descriptor & 0x04) !== 0;
    const dictionaryIdBytes = [0, 1, 2, 4][descriptor & 0x03];
    let windowSize = null;
    if (!singleSegment) {
      need(1, "window descriptor");
      const windowDescriptor = input[offset++];
      const windowBase = 2 ** (10 + (windowDescriptor >>> 3));
      windowSize = windowBase + (windowBase / 8) * (windowDescriptor & 0x07);
    }
    need(dictionaryIdBytes, "dictionary id");
    offset += dictionaryIdBytes;

    const contentSizeBytes = contentSizeFlag === 0
      ? (singleSegment ? 1 : 0)
      : [0, 2, 4, 8][contentSizeFlag];
    let declaredContentBytes = null;
    if (contentSizeBytes > 0) {
      declaredContentBytes = readUnsignedLE(contentSizeBytes);
      if (contentSizeBytes === 2) declaredContentBytes += 256n;
      if (declaredContentBytes > BigInt(limit)) {
        throw new Error(`DeepSeek Harness decompressed session log exceeds ${limit} bytes`);
      }
      if (singleSegment) windowSize = Number(declaredContentBytes);
    } else {
      allContentSizesDeclared = false;
    }

    let lastBlock = false;
    let frameUpperBound = 0;
    let frameMinBytes = 0;
    while (!lastBlock) {
      need(3, "block header");
      const blockHeader = input[offset] | (input[offset + 1] << 8) | (input[offset + 2] << 16);
      offset += 3;
      lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) throw new Error("Invalid DeepSeek Harness zstd reserved block type");
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      need(payloadBytes, "block payload");
      offset += payloadBytes;
      // A raw block emits blockSize bytes; an RLE block expands to blockSize
      // repeated bytes; a compressed block cannot emit more than the frame's
      // window or Zstandard's 128 KiB maximum block size. Raw/RLE sizes are
      // exact lower bounds, while compressed block sizes are upper bounds only.
      if (blockType === 2) {
        frameUpperBound += Math.min(Number(windowSize) || 128 * 1024, 128 * 1024);
      } else {
        frameUpperBound += blockSize;
        frameMinBytes += blockSize;
      }
      if (declaredContentBytes == null && frameMinBytes > limit) {
        throw new Error(`DeepSeek Harness decompressed session log exceeds ${limit} bytes`);
      }
    }
    if (hasChecksum) {
      need(4, "checksum");
      offset += 4;
    }
    const declaredBytes = declaredContentBytes == null ? null : Number(declaredContentBytes);
    const minFrameBytes = declaredBytes == null ? frameMinBytes : declaredBytes;
    const boundedFrameBytes = declaredBytes == null ? frameUpperBound : declaredBytes;
    minTotalContentBytes += minFrameBytes;
    totalContentBytes += boundedFrameBytes;
    if (minTotalContentBytes > limit) {
      throw new Error(`DeepSeek Harness decompressed session log exceeds ${limit} bytes`);
    }
    frameRanges.push({
      start: frameStart,
      end: offset,
      declaredContentBytes: declaredBytes,
      maxContentBytes: boundedFrameBytes,
    });
    frames += 1;
  }

  if (frames === 0) throw new Error("DeepSeek Harness zstd log contains no data frames");
  return {
    frames,
    totalContentBytes: allContentSizesDeclared ? totalContentBytes : null,
    minTotalContentBytes,
    maxTotalContentBytes: totalContentBytes,
    frameRanges,
  };
}

// Decode one already-isolated frame. Prefer Node's built-in zstd (22.15+):
// the desktop bundles install dependencies with --ignore-scripts, so
// @mongodb-js/zstd ships without its native binding there and the require()
// would throw — silently skipping every compressed session (issue #465). The
// MongoDB binding stays as the fallback for Node 20 CLI installs, where npm
// runs install scripts normally.
async function decodeDshZstdFrame(
  frameBytes,
  { maxOutputBytes = null, maxContentBytes = null, declaredContentBytes = null, totalLimit = maxOutputBytes } = {},
) {
  const hasLimit = Number.isSafeInteger(maxOutputBytes) && maxOutputBytes >= 0;
  const reportedLimit = Number.isSafeInteger(totalLimit) && totalLimit >= 0 ? totalLimit : maxOutputBytes;
  if (hasLimit && declaredContentBytes != null && declaredContentBytes > maxOutputBytes) {
    throw new Error(`DeepSeek Harness decompressed session log exceeds ${reportedLimit} bytes`);
  }
  if (typeof zlib.zstdDecompress === "function") {
    // Decompress on libuv's worker pool: a large local transcript must not
    // prevent the dashboard's HTTP requests and health probes from running.
    const options = hasLimit ? { maxOutputLength: Math.max(1, maxOutputBytes) } : undefined;
    const decoded = await new Promise((resolve, reject) => {
      const done = (error, output) => error ? reject(error) : resolve(output);
      if (options) zlib.zstdDecompress(frameBytes, options, done);
      else zlib.zstdDecompress(frameBytes, done);
    }).catch((error) => {
      if (hasLimit && error && error.code === "ERR_BUFFER_TOO_LARGE") {
        throw new Error(`DeepSeek Harness decompressed session log exceeds ${reportedLimit} bytes`);
      }
      throw error;
    });
    if (hasLimit && decoded.length > maxOutputBytes) {
      throw new Error(`DeepSeek Harness decompressed session log exceeds ${reportedLimit} bytes`);
    }
    return decoded;
  }
  // @mongodb-js/zstd cannot cap output allocation natively, so keep the
  // conservative block upper-bound rejection when frame content size is absent.
  if (
    hasLimit
    && declaredContentBytes == null
    && Number.isFinite(maxContentBytes)
    && maxContentBytes > maxOutputBytes
  ) {
    throw new Error(`DeepSeek Harness decompressed session log exceeds ${reportedLimit} bytes`);
  }
  const decoded = Buffer.from(await require("@mongodb-js/zstd").decompress(frameBytes));
  if (hasLimit && decoded.length > maxOutputBytes) {
    throw new Error(`DeepSeek Harness decompressed session log exceeds ${reportedLimit} bytes`);
  }
  return decoded;
}

// Decode one independent Harness append frame at a time; per-frame decoding
// lets us enforce the aggregate plaintext limit when the frame omits its
// content size.
async function decodeDshZstd(
  data,
  { maxOutputBytes = DEFAULT_ZSTD_TEXT_MAX_BYTES, inspected = null } = {},
) {
  const input = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
  const limit = Number.isSafeInteger(maxOutputBytes) && maxOutputBytes >= 0
    ? maxOutputBytes
    : DEFAULT_ZSTD_TEXT_MAX_BYTES;
  const frameInfo = inspected || inspectDshZstdFrames(input, limit);
  const parts = [];
  let total = 0;
  for (const frame of frameInfo.frameRanges) {
    const remaining = Math.max(0, limit - total);
    const decoded = await decodeDshZstdFrame(input.subarray(frame.start, frame.end), {
      maxOutputBytes: remaining,
      maxContentBytes: frame.maxContentBytes,
      declaredContentBytes: frame.declaredContentBytes,
      totalLimit: limit,
    });
    total += decoded.length;
    if (total > limit) {
      throw new Error(`DeepSeek Harness decompressed session log exceeds ${limit} bytes`);
    }
    parts.push(decoded);
  }
  return Buffer.concat(parts, total);
}

const MAX_ZED_THREAD_JSON_BYTES = 32 * 1024 * 1024;

async function decodeZedThreadBlob({ dataType, data }) {
  const type = (dataType || "").trim().toLowerCase();
  if (type === "json") {
    if (data.length > MAX_ZED_THREAD_JSON_BYTES) {
      throw new Error(`json blob exceeds ${MAX_ZED_THREAD_JSON_BYTES} bytes`);
    }
    return data.toString("utf8");
  }
  if (type === "zstd") {
    const out =
      typeof zlib.zstdDecompressSync === "function"
        ? zlib.zstdDecompressSync(data)
        : Buffer.from(await require("@mongodb-js/zstd").decompress(data));
    if (out.length > MAX_ZED_THREAD_JSON_BYTES) {
      throw new Error(`decoded zstd blob exceeds ${MAX_ZED_THREAD_JSON_BYTES} bytes`);
    }
    return out.toString("utf8");
  }
  throw new Error(`unsupported data_type: ${dataType}`);
}

module.exports = {
  DEFAULT_ZSTD_TEXT_MAX_BYTES,
  inspectDshZstdFrames,
  decodeDshZstdFrame,
  decodeDshZstd,
  MAX_ZED_THREAD_JSON_BYTES,
  decodeZedThreadBlob,
};
