"use strict";

// Optional trusted quota source for Antigravity: the official `agy` CLI's
// non-interactive usage report (TM upstream reference). The CLI is only used
// when it is installed and returns a validated, non-interactive report; it
// never changes login state, credentials, or proxy configuration.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");

const AGY_CLI_MIN_VERSION = [1, 1, 11];
const AGY_USAGE_JSON_MIN_VERSION = [1, 5, 22];
const AGY_VERSION_TIMEOUT_MS = 3_000;
const AGY_USAGE_TIMEOUT_MS = 20_000;
const AGY_MAX_BUFFER_BYTES = 256 * 1024;
const KNOWN_ANTIGRAVITY_BUCKETS = new Set([
  "3p-weekly",
  "3p-5h",
  "gemini-weekly",
  "gemini-5h",
]);

function parseAgyVersion(stdout) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(stdout || "").trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersion(left, right) {
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

function findAgy({ env = process.env, platform = process.platform, home } = {}) {
  const pathValue = env.PATH || env.Path || "";
  const dirs = pathValue.split(path.delimiter).filter(Boolean);
  const homeDir = home || env.HOME || env.USERPROFILE || os.homedir();
  if (homeDir) dirs.push(path.join(homeDir, ".local", "bin"));
  if (platform === "darwin") dirs.push("/opt/homebrew/bin", "/usr/local/bin");
  const binaryName = platform === "win32" ? "agy.exe" : "agy";
  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, binaryName);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch (_error) { /* not installed in this directory */ }
  }
  return null;
}

function normalizeAgyAccountEmail(value) {
  if (typeof value !== "string") return null;
  const email = value.trim();
  if (!email || email.length > 320 || /\s/.test(email)) return null;
  const parts = email.split("@");
  if (parts.length !== 2) return null;
  if (!parts[0] || !parts[1] || !parts[1].includes(".")) return null;
  return email;
}

function pickAgyAccountEmail(report) {
  const commandData = report?.command?.data;
  const candidates = [
    commandData?.account?.email,
    commandData?.user?.email,
    commandData?.account_email,
    report?.account?.email,
    report?.user?.email,
    report?.account_email,
  ];
  for (const candidate of candidates) {
    const email = normalizeAgyAccountEmail(candidate);
    if (email) return email;
  }
  return null;
}

function parseAntigravityCliUsage(stdout) {
  let report;
  try {
    report = JSON.parse(String(stdout || "").trim());
  } catch (_error) {
    return null;
  }
  if (!report || typeof report !== "object" || Array.isArray(report)) return null;
  if (report.status !== "SUCCESS" || report.num_turns !== 0) return null;
  if (report.conversation_id) return null;
  const groups = report?.command?.data?.groups;
  if (!Array.isArray(groups) || groups.length === 0) return null;

  // The CLI envelope is not required to name its account, and the shapes that
  // carry it differ between releases. Only a single, well-formed e-mail is
  // exposed; anything else stays `null` (= account unknown) instead of being
  // guessed, so a reading can never be attributed to the wrong account.
  const accountEmail = pickAgyAccountEmail(report);
  const normalizedGroups = [];
  const seenBucketIds = new Set();
  let knownBuckets = 0;
  for (const group of groups) {
    if (!group || typeof group !== "object" || !Array.isArray(group.buckets)) continue;
    const buckets = [];
    for (const bucket of group.buckets) {
      if (!bucket || typeof bucket !== "object" || bucket.disabled === true) continue;
      const bucketId = bucket.bucketId ?? bucket.id ?? bucket.bucket_id;
      const remainingFraction = typeof bucket.remainingFraction === "number"
        ? bucket.remainingFraction
        : typeof bucket.remaining_fraction === "number"
          ? bucket.remaining_fraction
          : null;
      if (typeof bucketId !== "string" || !bucketId.trim()) continue;
      const id = bucketId.trim();
      const known = KNOWN_ANTIGRAVITY_BUCKETS.has(id);
      if (
        remainingFraction === null
        || !Number.isFinite(remainingFraction)
        || remainingFraction < 0
        || remainingFraction > 1
      ) {
        if (known) return null;
        continue;
      }
      // A duplicate bucket id is ambiguous data (possibly from a changed CLI
      // envelope); reject the report so the caller falls back to IDE RPC.
      if (seenBucketIds.has(id)) return null;
      seenBucketIds.add(id);
      const resetTime = bucket.resetTime ?? bucket.reset_time ?? null;
      buckets.push({
        bucketId: id,
        remainingFraction,
        resetTime: resetTime === null || resetTime === undefined || resetTime === ""
          ? null
          : String(resetTime),
      });
      if (known) knownBuckets += 1;
    }
    if (buckets.length > 0) {
      normalizedGroups.push({
        displayName: typeof group.displayName === "string" && group.displayName
          ? group.displayName
          : typeof group.name === "string" && group.name
            ? group.name
            : "Quota",
        buckets,
      });
    }
  }
  if (knownBuckets === 0) return null;
  return { groups: normalizedGroups, accountEmail };
}

function abortError() {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

function runCli(execFileFn, command, args, { env, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    let settled = false;
    const finish = (error, stdout, stderr) => {
      if (settled) return;
      settled = true;
      if (error) {
        reject(error);
        return;
      }
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    };
    let child;
    try {
      child = execFileFn(command, args, {
        cwd: os.tmpdir(),
        env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
        encoding: "utf8",
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: AGY_MAX_BUFFER_BYTES,
        windowsHide: true,
        signal,
      }, finish);
    } catch (error) {
      reject(error);
      return;
    }
    if (child && child.stdin && typeof child.stdin.end === "function") {
      try { child.stdin.end(); } catch (_error) {}
    }
  });
}

async function readAntigravityCliQuota({
  env = process.env,
  platform = process.platform,
  home,
  execFile: execFileFn = execFile,
  signal,
  timeoutMs,
  versionTimeoutMs = AGY_VERSION_TIMEOUT_MS,
  usageTimeoutMs = AGY_USAGE_TIMEOUT_MS,
} = {}) {
  const command = findAgy({ env, platform, home });
  if (!command) return null;
  if (signal?.aborted) throw abortError();

  const hasTotalBudget = Number.isFinite(timeoutMs) && timeoutMs > 0;
  let remainingMs = hasTotalBudget ? timeoutMs : Infinity;
  const startedAtMs = Date.now();
  const versionBudgetMs = Math.min(versionTimeoutMs, remainingMs);
  if (versionBudgetMs <= 0) throw new Error("Antigravity CLI quota timed out.");

  const versionResult = await runCli(execFileFn, command, ["--version"], {
    env,
    timeoutMs: versionBudgetMs,
    signal,
  });
  if (hasTotalBudget) {
    remainingMs -= Date.now() - startedAtMs;
  }
  const version = parseAgyVersion(versionResult.stdout);
  if (!version) return null;
  if (compareVersion(version, AGY_CLI_MIN_VERSION) < 0) return null;

  const useUsageJson = compareVersion(version, AGY_USAGE_JSON_MIN_VERSION) >= 0;
  const args = useUsageJson
    ? ["usage", "--json"]
    : ["-p", "/usage", "--output-format", "json", "--log-file", os.devNull];
  const usageBudgetMs = Math.min(usageTimeoutMs, remainingMs);
  if (usageBudgetMs <= 0) throw new Error("Antigravity CLI quota timed out.");

  const usageResult = await runCli(execFileFn, command, args, {
    env,
    timeoutMs: usageBudgetMs,
    signal,
  });
  const parsed = parseAntigravityCliUsage(usageResult.stdout);
  if (!parsed) {
    throw new Error("Antigravity CLI returned no usable quota.");
  }
  return parsed;
}

module.exports = {
  AGY_CLI_MIN_VERSION,
  AGY_USAGE_JSON_MIN_VERSION,
  parseAgyVersion,
  findAgy,
  parseAntigravityCliUsage,
  readAntigravityCliQuota,
};