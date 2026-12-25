"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { describe, it, beforeEach } = require("node:test");
const {
  CURSOR_SAFE_STORAGE_PREFIX,
  decryptOsCryptBlob,
  decryptCursorSafeStorageToken,
  isCursorSafeStorageToken,
  looksLikeJwt,
  resetCursorSafeStorageCacheForTests,
} = require("../src/lib/cursor-safe-storage");

function makeJwt(sub = "auth0|user_TEST") {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub })).toString("base64url");
  return `${header}.${payload}.sig`;
}

function encryptV10(plain, key) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from("v10"), nonce, ciphertext, tag]);
}

describe("cursor safeStorage codec", () => {
  beforeEach(() => {
    resetCursorSafeStorageCacheForTests();
  });

  it("recognizes encrypted and plaintext token shapes", () => {
    assert.equal(isCursorSafeStorageToken(`${CURSOR_SAFE_STORAGE_PREFIX}abc`), true);
    assert.equal(looksLikeJwt(makeJwt()), true);
    assert.equal(looksLikeJwt(`${CURSOR_SAFE_STORAGE_PREFIX}abc`), false);
  });

  it("decrypts a synthetic v10 blob without touching a real credential", () => {
    const key = crypto.randomBytes(32);
    const jwt = makeJwt("google-oauth2|123");
    const blob = encryptV10(jwt, key);
    assert.equal(decryptOsCryptBlob(blob, key), jwt);
    assert.equal(decryptOsCryptBlob(blob, crypto.randomBytes(32)), null);
  });

  it("uses an injected decryptor and never requires a real Local State file", async () => {
    const jwt = makeJwt();
    const raw = `${CURSOR_SAFE_STORAGE_PREFIX}c3ludGhldGlj`;
    const plain = await decryptCursorSafeStorageToken(raw, {
      appDir: "C:\\synthetic\\Cursor",
      deps: {
        decryptSafeStorageToken: (value) => (value === raw ? jwt : null),
      },
    });
    assert.equal(plain, jwt);
  });

  it("does not call spawnSync and routes PowerShell through the shared runner", () => {
    const src = fs.readFileSync(path.join(__dirname, "../src/lib/cursor-safe-storage.js"), "utf8");
    assert.equal(src.includes("spawnSync"), false);
    assert.match(src, /runCommand\(null, "powershell\.exe"/);
    assert.match(src, /dedupeKey: `cursor:os-crypt-key:/);
  });
});
