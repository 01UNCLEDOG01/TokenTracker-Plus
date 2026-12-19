"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const zlib = require("node:zlib");

const {
  inspectDshZstdFrames,
  decodeDshZstd,
  readDshSessionText,
} = require("../src/lib/rollout");

const NO_FCS = { params: { [zlib.constants.ZSTD_c_contentSizeFlag]: 0 } };

function requireNativeZstd(t) {
  if (typeof zlib.zstdCompressSync !== "function" || typeof zlib.zstdDecompress !== "function") {
    t.skip("built-in zlib zstd unavailable on this Node");
    return false;
  }
  return true;
}

test("W01-C: no-FCS multi-block zstd frame decodes under exact budget and enforces cumulative caps (TT #1304)", async (t) => {
  if (!requireNativeZstd(t)) return;
  const raw = Buffer.alloc(4097, 97);
  const frame = zlib.zstdCompressSync(raw, NO_FCS);
  const info = inspectDshZstdFrames(frame, raw.length);
  assert.equal(info.totalContentBytes, null);
  assert.ok(
    info.maxTotalContentBytes > raw.length,
    "conservative block upper bound exceeds actual decoded length",
  );

  const exact = await decodeDshZstd(frame, { maxOutputBytes: raw.length, inspected: info });
  assert.deepEqual(exact, raw);
  await assert.rejects(
    decodeDshZstd(frame, { maxOutputBytes: raw.length - 1 }),
    /decompressed session log exceeds 4096 bytes/,
  );

  // Concatenated no-FCS frames: cumulative exact cap, trailing empty frame at
  // zero remaining budget, and +1 overflow.
  const partA = Buffer.alloc(2050, 98);
  const partB = Buffer.alloc(2047, 99);
  const combined = Buffer.concat([
    zlib.zstdCompressSync(partA, NO_FCS),
    zlib.zstdCompressSync(partB, NO_FCS),
  ]);
  const emptyFrame = zlib.zstdCompressSync(Buffer.alloc(0), NO_FCS);
  const oneFrame = zlib.zstdCompressSync(Buffer.from("x"), NO_FCS);
  const totalLen = partA.length + partB.length;

  assert.deepEqual(
    await decodeDshZstd(combined, { maxOutputBytes: totalLen }),
    Buffer.concat([partA, partB]),
  );
  assert.deepEqual(
    await decodeDshZstd(Buffer.concat([combined, emptyFrame]), { maxOutputBytes: totalLen }),
    Buffer.concat([partA, partB]),
  );
  await assert.rejects(
    decodeDshZstd(combined, { maxOutputBytes: totalLen - 1 }),
    new RegExp(`decompressed session log exceeds ${totalLen - 1} bytes`),
  );
  await assert.rejects(
    decodeDshZstd(Buffer.concat([combined, oneFrame]), { maxOutputBytes: totalLen }),
    new RegExp(`decompressed session log exceeds ${totalLen} bytes`),
  );

  // Truncated tail still fails frame inspection.
  assert.throws(
    () => inspectDshZstdFrames(combined.subarray(0, combined.length - 1), totalLen),
    /Invalid DeepSeek Harness zstd/,
  );

  // Guaranteed RLE block overflow without FCS still rejects during inspection.
  // magic + descriptor (0x00) + window descriptor (0x00 = 1KiB) + last RLE
  // block (5000 bytes => (5000 << 3) | 3 = 0x009c43) + 1 byte value.
  const rleOverflow = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00, 0x43, 0x9c, 0x00, 0x61]);
  assert.throws(
    () => inspectDshZstdFrames(rleOverflow, raw.length),
    /decompressed session log exceeds 4097 bytes/,
  );

  // End-to-end read succeeds when actual output fits budget.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w01c-dsh-"));
  try {
    const header = JSON.stringify({
      type: "session",
      version: 0,
      id: "sess-w01c",
      createdAt: 1777636800000,
      cwd: "/proj",
    });
    const assistant = JSON.stringify({
      type: "assistant/message",
      seq: 1,
      time: 1777636800000,
      data: {
        turn: 1,
        step: 1,
        message: { role: "assistant", content: [], id: "m-1" },
        usage: {
          inputTokens: 10,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          outputTokens: 5,
        },
      },
    });
    const padded = `${header}\n${assistant}\n`.repeat(20);
    const buf = Buffer.from(padded, "utf8");
    const filePath = path.join(dir, "session.v4.jsonl.zstd");
    fs.writeFileSync(filePath, zlib.zstdCompressSync(buf, NO_FCS));
    const text = await readDshSessionText(filePath, { maxOutputBytes: buf.length });
    assert.equal(text, padded);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("W01-C: fallback zstd backend keeps conservative upper-bound rejection without native maxOutputLength (TT #1304)", async (t) => {
  if (!requireNativeZstd(t)) return;
  const raw = Buffer.alloc(4097, 97);
  const frame = zlib.zstdCompressSync(raw, NO_FCS);

  const Module = require("node:module");
  const originalLoad = Module._load;
  const originalAsync = zlib.zstdDecompress;
  let fallbackCalled = false;
  zlib.zstdDecompress = undefined;
  Module._load = function (request, ...rest) {
    if (request === "@mongodb-js/zstd") {
      return {
        async decompress() {
          fallbackCalled = true;
          return raw;
        },
      };
    }
    return originalLoad.call(this, request, ...rest);
  };
  try {
    await assert.rejects(
      decodeDshZstd(frame, { maxOutputBytes: raw.length }),
      /decompressed session log exceeds 4097 bytes/,
    );
    assert.equal(fallbackCalled, false, "unbounded fallback backend must not be invoked on ambiguous overflow");

    const info = inspectDshZstdFrames(frame);
    const ok = await decodeDshZstd(frame, { maxOutputBytes: info.maxTotalContentBytes });
    assert.equal(fallbackCalled, true, "fallback backend runs when upper bound fits budget");
    assert.deepEqual(ok, raw);
  } finally {
    zlib.zstdDecompress = originalAsync;
    Module._load = originalLoad;
  }
});