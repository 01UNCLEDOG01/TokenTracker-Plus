"use strict";

// Sanctioned Supabase CLI remote database adapter (--remote <project-ref>).
// Uses the user's already-authenticated Supabase CLI session via `supabase db query`
// without reading OS credential vaults or passing plaintext tokens.
//
// TRANSACTION SEMANTICS LIMITATION:
// `supabase db query` executes each CLI call as a separate stateless database session.
// `transaction()` here buffers DML statements (INSERT/UPDATE/DELETE/DDL/DO) and
// `pg_advisory_xact_lock` calls and flushes them together inside one final `BEGIN; ...; COMMIT;`
// batch at commit time, whereas `SELECT`/`WITH` reads executed during `transaction()` run
// immediately as separate prior `BEGIN READ ONLY` CLI calls.
// Consequently, reads, locks, version checks, and writes are NOT isolated inside a single
// persistent ACID PostgreSQL transaction. Do NOT use this adapter for operations requiring
// same-transaction read-lock-verify-commit guarantees; use a persistent `pg` Client instead.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash, randomBytes } = require("node:crypto");
const { spawnSync } = require("node:child_process");

function resolveSupabaseBin() {
  const candidates = [];
  if (process.env.SUPABASE_BIN) candidates.push(process.env.SUPABASE_BIN);
  const cmdName = process.platform === "win32" ? "supabase.exe" : "supabase";
  candidates.push(cmdName);
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const npxRoot = path.join(process.env.LOCALAPPDATA, "npm-cache", "_npx");
    if (fs.existsSync(npxRoot)) {
      for (const dir of fs.readdirSync(npxRoot)) {
        candidates.push(
          path.join(npxRoot, dir, "node_modules", "@supabase", "cli-windows-x64", "bin", "supabase.exe"),
        );
      }
    }
  }
  for (const bin of candidates) {
    if (bin !== cmdName && !fs.existsSync(bin)) continue;
    const res = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 10000 });
    if (res.status === 0 && /^3\./.test((res.stdout || "").trim())) {
      return bin;
    }
  }
  throw new Error("Supabase CLI 3.x binary not found; install or set SUPABASE_BIN");
}

function dollarQuote(str) {
  let tag = `tt_${randomBytes(4).toString("hex")}`;
  while (str.includes(`$${tag}$`)) {
    tag = `tt_${randomBytes(4).toString("hex")}`;
  }
  return `$${tag}$${str}$${tag}$`;
}

function formatLiteral(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`Non-finite numeric parameter: ${value}`);
    return String(value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return "'{}'";
    return `ARRAY[${value.map(formatLiteral).join(",")}]`;
  }
  if (typeof value === "object") {
    return `${dollarQuote(JSON.stringify(value))}::jsonb`;
  }
  return dollarQuote(String(value));
}

function bindSql(sql, params = []) {
  if (!params || params.length === 0) return sql;
  return sql.replace(/\$(\d+)\b/g, (full, idxRaw) => {
    const idx = Number(idxRaw) - 1;
    if (idx < 0 || idx >= params.length) {
      throw new Error(`Missing SQL bind parameter ${full}`);
    }
    return formatLiteral(params[idx]);
  });
}

function openRemoteCliDb(remoteRef) {
  if (!/^[a-z0-9]{15,32}$/i.test(String(remoteRef || "").trim())) {
    throw new Error(`Invalid Supabase project ref: ${remoteRef}`);
  }
  const ref = String(remoteRef).trim();
  const bin = resolveSupabaseBin();
  const fingerprint = createHash("sha256").update(`supabase:${ref}`).digest("hex").slice(0, 16);

  function execRaw(sqlText, { readOnly = false } = {}) {
    const tmpFile = path.join(os.tmpdir(), `tt-supa-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.sql`);
    fs.writeFileSync(tmpFile, sqlText, "utf8");
    try {
      const args = ["db", "query", `--remote=${ref}`, readOnly ? "--read-only" : "--yes", "-o", "json", "-f", tmpFile];
      const res = spawnSync(bin, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 120000 });
      if (res.status !== 0) {
        throw new Error(`Supabase remote query failed (${res.status}): ${res.stderr || res.stdout}`);
      }
      const parsed = JSON.parse(res.stdout || "{}");
      return { rows: Array.isArray(parsed.rows) ? parsed.rows : [] };
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
  }

  let bufferedWrites = null;

  const adapter = {
    mode: "remote",
    remoteRef: ref,
    fingerprint,
    async query(sql, params = [], options = {}) {
      const trimmed = sql.trim().replace(/;+\s*$/, "");
      const upper = trimmed.toUpperCase();
      if (upper === "BEGIN") {
        bufferedWrites = [];
        return { rows: [] };
      }
      if (upper === "ROLLBACK") {
        bufferedWrites = null;
        return { rows: [] };
      }
      if (upper === "COMMIT") {
        const stmts = bufferedWrites || [];
        bufferedWrites = null;
        if (stmts.length === 0) return { rows: [] };
        return execRaw(`BEGIN;\n${stmts.join(";\n")};\nCOMMIT;`, { readOnly: false });
      }
      const bound = bindSql(trimmed, params);
      if (bufferedWrites !== null && /^(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|DO)\b/i.test(trimmed)) {
        bufferedWrites.push(bound);
        return { rows: [] };
      }
      const hasMutatingRpc = /\b(net\.|cron\.|cloud_|set_config|leaderboard_pricing_daily_rebuild_v1|leaderboard_rollup_daily_replace_v2|leaderboard_publish_snapshot_generation)\b/i.test(trimmed);
      const isSelectOnly = options.readOnly !== false && /^(SELECT|WITH)\b/i.test(trimmed) && !hasMutatingRpc;
      if (isSelectOnly) {
        return execRaw(`BEGIN READ ONLY;\n${bound};\nCOMMIT;`, { readOnly: false });
      }
      return execRaw(bound, { readOnly: false });
    },
    async exec(sql) {
      const trimmed = sql.trim().replace(/;+\s*$/, "");
      if (bufferedWrites !== null && /^\s*SELECT\s+pg_advisory_xact_lock\b/i.test(trimmed)) {
        bufferedWrites.push(trimmed);
        return;
      }
      await adapter.query(sql);
    },
    /**
     * Buffers DML + advisory lock statements into one final `BEGIN; ...; COMMIT;` CLI batch.
     * Note: `SELECT`/`WITH` reads inside `fn` run as separate preceding CLI queries, so this does
     * NOT provide single-transaction read-lock-verify-commit isolation.
     */
    async transaction(fn) {
      bufferedWrites = [];
      try {
        const result = await fn(adapter);
        const stmts = bufferedWrites || [];
        bufferedWrites = null;
        if (stmts.length > 0) {
          execRaw(`BEGIN;\n${stmts.join(";\n")};\nCOMMIT;`, { readOnly: false });
        }
        return result;
      } catch (err) {
        bufferedWrites = null;
        throw err;
      }
    },
    async close() {},
  };
  return adapter;
}

module.exports = {
  resolveSupabaseBin,
  formatLiteral,
  bindSql,
  openRemoteCliDb,
};
