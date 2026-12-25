"use strict";

// Cursor / Grok Build stores cursorAuth/accessToken with Electron safeStorage:
//   cursor-safe-storage:v1: + base64(os_crypt blob)
// On Windows the blob is Chromium v10 AES-256-GCM, and the AES key lives in
// Local State → os_crypt.encrypted_key, wrapped by CurrentUser DPAPI.
// Decryption stays in-process for the signed-in Windows user. Tokens are never
// written back to disk or logged.
//
// The DPAPI step shells out to PowerShell through the shared command runner so
// a hung child is bounded by the same circuit breaker, concurrency cap and
// single-flight coalescing as the other Windows credential readers.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { runCommand } = require("./command-runner");

const CURSOR_SAFE_STORAGE_PREFIX = "cursor-safe-storage:v1:";
const OS_CRYPT_KEY_PREFIX = "cursor-os-crypt-key-b64:";
const KEY_RUNNER_TIMEOUT_MS = 5_000;
const MAX_KEY_CACHE_ENTRIES = 16;

const keyCache = new Map();
const tokenCache = new Map();

function isCursorSafeStorageToken(value) {
  return typeof value === "string" && value.startsWith(CURSOR_SAFE_STORAGE_PREFIX);
}

function looksLikeJwt(value) {
  if (typeof value !== "string") return false;
  const parts = value.split(".");
  return parts.length === 3 && parts.every((part) => part.length > 0);
}

function resolveCursorLocalStatePath(appDir) {
  return path.join(appDir, "Local State");
}

function decryptOsCryptBlob(blob, key) {
  if (!Buffer.isBuffer(blob) || !Buffer.isBuffer(key) || key.length !== 32) return null;
  if (blob.length < 3 + 12 + 16 + 1) return null;
  const version = blob.subarray(0, 3).toString("ascii");
  if (version !== "v10" && version !== "v11") return null;
  const nonce = blob.subarray(3, 15);
  const tag = blob.subarray(blob.length - 16);
  const ciphertext = blob.subarray(15, blob.length - 16);
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8").trim();
    return plain.length > 0 ? plain : null;
  } catch {
    return null;
  }
}

function getCachedKey(cacheKey) {
  if (!keyCache.has(cacheKey)) return undefined;
  const value = keyCache.get(cacheKey);
  keyCache.delete(cacheKey);
  keyCache.set(cacheKey, value);
  return value;
}

function setCachedKey(cacheKey, key) {
  if (keyCache.has(cacheKey)) keyCache.delete(cacheKey);
  keyCache.set(cacheKey, key);
  while (keyCache.size > MAX_KEY_CACHE_ENTRIES) {
    keyCache.delete(keyCache.keys().next().value);
  }
}

function defaultOsCryptKeyRunner(localStatePath, { timeoutMs = KEY_RUNNER_TIMEOUT_MS, signal } = {}) {
  if (process.platform !== "win32") return Promise.resolve({ status: 1, stdout: "" });
  const escaped = String(localStatePath).replace(/'/g, "''");
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    `$ls = Get-Content -LiteralPath '${escaped}' -Raw | ConvertFrom-Json`,
    "$kb = [Convert]::FromBase64String($ls.os_crypt.encrypted_key)",
    "$prefix = [Text.Encoding]::ASCII.GetString($kb[0..4])",
    "if ($prefix -ne 'DPAPI') { exit 2 }",
    "$key = [Security.Cryptography.ProtectedData]::Unprotect($kb[5..($kb.Length-1)], $null, 'CurrentUser')",
    `[Console]::Out.Write('${OS_CRYPT_KEY_PREFIX}' + [Convert]::ToBase64String($key))`,
  ].join("\n");
  return runCommand(null, "powershell.exe", [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script,
  ], {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    signal,
    dedupeKey: `cursor:os-crypt-key:${localStatePath}`,
  });
}

async function readOsCryptKey(localStatePath, deps = {}) {
  let stat;
  try {
    stat = fs.statSync(localStatePath);
  } catch {
    return null;
  }
  const useCache = typeof deps.osCryptKeyRunner !== "function";
  const cacheKey = useCache ? `${localStatePath}|${stat.mtimeMs}:${stat.size}` : "";
  if (useCache) {
    const cached = getCachedKey(cacheKey);
    if (cached !== undefined) return cached;
  }
  const runner = useCache ? defaultOsCryptKeyRunner : deps.osCryptKeyRunner;
  try {
    const result = await runner(localStatePath, {
      timeoutMs: deps.keyTimeoutMs || KEY_RUNNER_TIMEOUT_MS,
      signal: deps.signal,
    });
    if (!result || result.error || result.status !== 0) return null;
    const stdout = typeof result.stdout === "string"
      ? result.stdout
      : Buffer.isBuffer(result.stdout) ? result.stdout.toString("utf8") : "";
    const trimmed = stdout.trim();
    if (!trimmed.startsWith(OS_CRYPT_KEY_PREFIX)) return null;
    const key = Buffer.from(trimmed.slice(OS_CRYPT_KEY_PREFIX.length), "base64");
    if (key.length !== 32) return null;
    if (useCache) setCachedKey(cacheKey, key);
    return key;
  } catch {
    return null;
  }
}

async function decryptCursorSafeStorageToken(raw, { appDir, deps = {} } = {}) {
  if (!isCursorSafeStorageToken(raw)) return null;
  if (typeof deps.decryptSafeStorageToken === "function") {
    const injected = await deps.decryptSafeStorageToken(raw, { appDir });
    return typeof injected === "string" && injected ? injected : null;
  }
  const cached = tokenCache.get(raw);
  if (cached) return cached;

  let blob;
  try {
    blob = Buffer.from(raw.slice(CURSOR_SAFE_STORAGE_PREFIX.length), "base64");
  } catch {
    return null;
  }
  const key = await readOsCryptKey(resolveCursorLocalStatePath(appDir), deps);
  if (!key) return null;
  const plain = decryptOsCryptBlob(blob, key);
  if (!plain) return null;
  tokenCache.set(raw, plain);
  return plain;
}

function resetCursorSafeStorageCacheForTests() {
  keyCache.clear();
  tokenCache.clear();
}

module.exports = {
  CURSOR_SAFE_STORAGE_PREFIX,
  OS_CRYPT_KEY_PREFIX,
  isCursorSafeStorageToken,
  looksLikeJwt,
  resolveCursorLocalStatePath,
  decryptOsCryptBlob,
  decryptCursorSafeStorageToken,
  readOsCryptKey,
  resetCursorSafeStorageCacheForTests,
};
