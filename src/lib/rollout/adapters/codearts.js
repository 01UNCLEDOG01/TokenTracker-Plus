"use strict";
// TT-ENG-V1 E3-A.2 Batch 7: CodeArts SQLite reader (verbatim).
const path = require("node:path");
const wsl = require("../../wsl-probe");
const { ensureDir } = require("../../fs");
const { expandHomePath, toNonNegativeInt, toUtcHalfHourStart, getHourlyBucket, addTotals, bucketKey, getProjectBucket, projectBucketKey } = require("../core/shared");

function resolveCodeartsDbPath(env = process.env) {
  const explicit = typeof env?.TOKENTRACKER_CODEARTS_DB === "string" ? env.TOKENTRACKER_CODEARTS_DB.trim() : "";
  if (explicit) return path.resolve(explicit);
  const home = env?.HOME || env?.USERPROFILE || require("node:os").homedir();
  return path.join(home, ".codeartsdoer", "codearts-data", "opencode.db");
}

function createCodeartsAdapter({ normalizeHourlyState, enqueueTouchedBuckets, enqueueTouchedProjectBuckets, normalizeProjectState, resolveProjectContextForPath }) {
  async function parseCodeartsIncremental({ dbPath, cursors, queuePath, projectQueuePath, publicRepoResolver, onProgress, env } = {}) {
    await ensureDir(path.dirname(queuePath));
    const state = cursors.codearts && typeof cursors.codearts === "object"
      ? { lastRowId: Number(cursors.codearts.lastRowId) || 0, seenIds: new Set(Array.isArray(cursors.codearts.seenIds) ? cursors.codearts.seenIds : []), updatedAt: cursors.codearts.updatedAt }
      : { lastRowId: 0, seenIds: new Set(), updatedAt: null };
    const seenIds = new Set(state.seenIds);

    const target = dbPath || resolveCodeartsDbPath(env || process.env);
    let db = null;
    try {
      const { DatabaseSync } = require("node:sqlite");
      db = new DatabaseSync(target, { readOnly: true });
    } catch {
      // Not installed, db not created yet, or locked — nothing to scan.
      cursors.codearts = { lastRowId: state.lastRowId, seenIds: Array.from(seenIds), updatedAt: state.updatedAt };
      return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
    }

    const hourlyState = normalizeHourlyState(cursors?.hourly);
    const touchedBuckets = new Set();
    const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
    const projectState = projectEnabled ? normalizeProjectState(cursors?.projectHourly) : null;
    const projectTouchedBuckets = projectEnabled ? new Set() : null;
    const projectMetaCache = projectEnabled ? new Map() : null;
    const publicRepoCache = projectEnabled ? new Map() : null;
    const projectContextByDirectory = projectEnabled ? new Map() : null;
    const cb = typeof onProgress === "function" ? onProgress : null;
    let recordsProcessed = 0;
    let eventsAggregated = 0;
    let maxRowId = state.lastRowId;

    try {
      // Older AgentCore schemas have no session table — degrade to hourly-only
      // attribution instead of failing the whole parse.
      const hasSessionTable = db.prepare(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'session'",
      ).get().n > 0;
      const rows = hasSessionTable
        ? db.prepare(
            "SELECT m.rowid AS rid, m.data, s.directory AS directory FROM message m "
              + "LEFT JOIN session s ON s.id = m.session_id "
              + "WHERE m.rowid > ? ORDER BY m.rowid",
          ).all(state.lastRowId)
        : db.prepare(
            "SELECT rowid AS rid, data FROM message WHERE rowid > ? ORDER BY rowid",
          ).all(state.lastRowId);
      for (const row of rows) {
        if (row.rid > maxRowId) maxRowId = row.rid;
        let parsed;
        try { parsed = JSON.parse(row.data); } catch { continue; }
        if (!parsed || parsed.role !== "assistant" || parsed.finish == null) continue;
        const tokens = parsed.tokens || {};
        const input = toNonNegativeInt(tokens.input);
        const output = toNonNegativeInt(tokens.output);
        const reasoning = toNonNegativeInt(tokens.reasoning);
        const cacheRead = toNonNegativeInt(tokens.cache?.read);
        const cacheWrite = toNonNegativeInt(tokens.cache?.write);
        if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) {
          seenIds.add(row.rid + ":" + String(parsed.id || ""));
          continue;
        }
        const created = parsed.time?.created;
        const bucketStart = Number.isFinite(Number(created))
          ? toUtcHalfHourStart(new Date(Number(created)).toISOString())
          : null;
        if (!bucketStart) continue;
        recordsProcessed++;

        const codeartsModel = String(parsed.modelID || "unknown").trim() || "unknown";
        const delta = {
          input_tokens: input,
          cached_input_tokens: cacheRead,
          cache_creation_input_tokens: cacheWrite,
          output_tokens: output,
          reasoning_output_tokens: reasoning,
          total_tokens: input + output + cacheRead + cacheWrite + reasoning,
          conversation_count: 1,
        };
        const bucket = getHourlyBucket(hourlyState, "codearts", codeartsModel, bucketStart);
        addTotals(bucket.totals, delta);
        touchedBuckets.add(bucketKey("codearts", codeartsModel, bucketStart));
        // Project attribution: the session row stamps the workspace directory;
        // resolve it once per directory (cached) and mirror the same delta.
        if (projectEnabled && typeof row.directory === "string" && row.directory) {
          let scope = projectContextByDirectory.get(row.directory);
          if (scope === undefined) {
            const projectContext = await resolveProjectContextForPath({
              startDir: wsl.mapWslCwdToUnc(row.directory, dbPath),
              projectMetaCache,
              publicRepoCache,
              publicRepoResolver,
              projectState,
            });
            scope = {
              projectRef: projectContext?.projectRef || null,
              projectKey: projectContext?.projectKey || null,
            };
            projectContextByDirectory.set(row.directory, scope);
          }
          if (scope?.projectRef && scope?.projectKey) {
            const projectBucket = getProjectBucket(
              projectState,
              scope.projectKey,
              "codearts",
              bucketStart,
              scope.projectRef,
            );
            addTotals(projectBucket.totals, delta);
            projectTouchedBuckets.add(projectBucketKey(scope.projectKey, "codearts", bucketStart));
          }
        }
        seenIds.add(row.rid + ":" + String(parsed.id || ""));
        eventsAggregated++;
      }
    } finally {
      try { db.close(); } catch { /* already closed */ }
    }
    if (cb) {
      cb({ recordsProcessed, eventsAggregated, bucketsQueued: touchedBuckets.size });
    }

    const seenArr = Array.from(seenIds);
    const cappedSeen = seenArr.length > 20_000 ? seenArr.slice(seenArr.length - 20_000) : seenArr;
    const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
    const projectBucketsQueued = projectEnabled
      ? await enqueueTouchedProjectBuckets({ projectQueuePath, projectState, projectTouchedBuckets })
      : 0;
    const updatedAt = new Date().toISOString();
    hourlyState.updatedAt = updatedAt;
    cursors.hourly = hourlyState;
    if (projectState) {
      projectState.updatedAt = updatedAt;
      cursors.projectHourly = projectState;
    }
    cursors.codearts = { lastRowId: maxRowId, seenIds: cappedSeen, updatedAt };

    return { recordsProcessed, eventsAggregated, bucketsQueued, projectBucketsQueued };
  }

  return { parseCodeartsIncremental };
}

module.exports = { resolveCodeartsDbPath, createCodeartsAdapter };
