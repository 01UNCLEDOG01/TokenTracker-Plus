"use strict";

// Loomy 2026-12-10 起把新会话写进自己的 SQLite（~/.loomy/data/loomy.sqlite），
// 不再是 OpenCode 形状的 opencode.db。这里只做「读 + 归一」：
// 结构上对齐 readOpencodeDbMessagesIncremental 的 {id, sessionID, timeUpdated, data}
// 输出，让既有 parseOpencodeDbIncremental 继续负责分桶、指纹去重与队列写入。
// 老库（Public/Loomy/*/share/opencode/opencode.db）由原路径继续读，互不覆盖游标。

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { readSqliteJsonRows } = require("./sqlite-reader");

const CURSOR_VERSION = 1;

function resolveLoomySqlitePaths({ env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  const candidates = [];
  const override = env.LOOMY_SQLITE || env.LOOMY_DATA;
  if (override && String(override).trim()) {
    const p = path.resolve(String(override).trim());
    candidates.push(/\.sqlite3?$/i.test(p) ? p : path.join(p, "loomy.sqlite"));
  }
  candidates.push(path.join(home, ".loomy", "data", "loomy.sqlite"));
  if (platform === "win32" && env.LOCALAPPDATA) {
    candidates.push(path.join(env.LOCALAPPDATA, "loomy", "data", "loomy.sqlite"));
  }
  const seen = new Set();
  return candidates.filter((p) => {
    const key = path.resolve(p);
    if (seen.has(key)) return false;
    seen.add(key);
    try { return fs.statSync(p).isFile(); } catch { return false; }
  });
}

// SQLite 文件身份：不能只用前 16 字节（那 16 字节恒为 "SQLite format 3\0"，
// 所有库都一样）。取文件头前 24 字节，额外纳入 page size / 写读版本，库被
// 重建但路径不变时能识别出来。mtime/size 随每次写入变化，不能当身份。
function loomySqliteIdentity(dbPath) {
  try {
    const fd = fs.openSync(dbPath, "r");
    const header = Buffer.alloc(24);
    const read = fs.readSync(fd, header, 0, 24, 0);
    fs.closeSync(fd);
    return crypto.createHash("sha256").update(path.resolve(dbPath)).update(header.subarray(0, read)).digest("hex").slice(0, 24);
  } catch {
    return null;
  }
}

// 一条消息常常先 INSERT（usage_json 为空），完成后才 UPDATE 写入 token。
// 只按 rowid > cursor 取会永远漏掉这些「旧行更新」。回扫尾部窗口覆盖
// 未完成会话；重复行由下游消息键 + 指纹去重吸收。
const TAIL_RESCAN_ROWS = 500;

function rowAnchor(row) {
  if (!row) return null;
  return `${row.row_id}:${row.id}:${row.created_at}`;
}

function nonNegative(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function readModels(dbPath) {
  let rows = [];
  try {
    rows = readSqliteJsonRows(dbPath, "SELECT id, config_json FROM runs", {
      label: "Loomy runs", timeout: 30_000, maxBuffer: 16 * 1024 * 1024, readOnly: true,
    });
  } catch {
    return new Map();
  }
  const models = new Map();
  for (const row of rows) {
    let cfg = {};
    try { cfg = JSON.parse(row.config_json || "{}"); } catch { continue; }
    const selection = cfg?.defaults?.modelSelection || cfg?.defaults?.lastChatModelSelection || {};
    const modelId = typeof selection.modelId === "string" && selection.modelId.trim() ? selection.modelId.trim() : "";
    const providerId = typeof selection.providerId === "string" && selection.providerId.trim() ? selection.providerId.trim() : "";
    if (modelId) models.set(row.id, { modelId, providerId });
  }
  return models;
}

/**
 * 增量读新版 Loomy 库。游标按 rowid + 头部锚点推进；库被重建/替换时自动全量重放，
 * 重复行由下游 parseOpencodeDbIncremental 的消息键 + 指纹去重兜底。
 */
function readLoomySqliteMessagesIncremental(dbPath, previousCursor = null) {
  if (!dbPath || !fs.existsSync(dbPath)) return { messages: [], cursor: null };
  const identity = loomySqliteIdentity(dbPath);
  const canResume =
    previousCursor?.version === CURSOR_VERSION &&
    previousCursor.identity === identity &&
    previousCursor.read?.maxRowId >= 0;
  const previous = canResume ? previousCursor.read : null;

  const maxRow = readSqliteJsonRows(dbPath, "SELECT MAX(rowid) AS row_id FROM messages", {
    label: "Loomy messages head", timeout: 30_000, readOnly: true,
  })[0];
  const maxRowId = Math.max(0, Math.floor(Number(maxRow?.row_id) || 0));
  const head = readSqliteJsonRows(dbPath, `SELECT rowid AS row_id, id, created_at FROM messages WHERE rowid = ${maxRowId}`, {
    label: "Loomy messages head", timeout: 30_000, readOnly: true,
  })[0];
  const anchor = rowAnchor(head);
  const resumeAnchor = previous?.anchor
    ? readSqliteJsonRows(dbPath, `SELECT rowid AS row_id, id, created_at FROM messages WHERE rowid = ${previous.maxRowId}`, {
        label: "Loomy messages anchor", timeout: 30_000, readOnly: true,
      })[0]
    : null;
  const resumable = Boolean(previous && previous.anchor && rowAnchor(resumeAnchor) === previous.anchor && maxRowId >= previous.maxRowId);
  const fromRowId = resumable ? previous.maxRowId : 0;

  const scanFrom = Math.max(0, fromRowId - TAIL_RESCAN_ROWS);
  const rows = readSqliteJsonRows(
    dbPath,
    `SELECT rowid AS row_id, id, run_id, created_at, usage_json FROM messages
      WHERE usage_json IS NOT NULL AND rowid > ${scanFrom} ORDER BY rowid`,
    { label: "Loomy messages", timeout: 30_000, maxBuffer: 50 * 1024 * 1024, throwOnReadFailure: true, readOnly: true },
  );
  const models = readModels(dbPath);
  const messages = [];
  for (const row of rows) {
    let usage = null;
    try { usage = JSON.parse(row.usage_json); } catch { continue; }
    if (!usage || typeof usage !== "object") continue;
    const inputTokens = nonNegative(usage.inputTokens);
    const outputTokens = nonNegative(usage.outputTokens);
    const cacheRead = Math.min(inputTokens, nonNegative(usage.cacheReadTokens));
    const cacheWrite = nonNegative(usage.cacheWriteTokens);
    // Loomy 的 inputTokens 已包含 cacheReadTokens；TT 的 tokens.input 约定是
    // 「不含缓存读」，缓存读单独放 cache.read，否则会双计。
    const input = Math.max(0, inputTokens - cacheRead);
    if (!input && !outputTokens && !cacheRead && !cacheWrite) continue;
    const model = models.get(row.run_id) || {};
    const created = Math.floor(Number(row.created_at) || 0);
    const data = {
      id: row.id,
      sessionID: row.run_id,
      modelID: model.modelId || "loomy-unknown",
      providerID: model.providerId || "loomy",
      time: { created, completed: created },
      tokens: {
        input,
        output: outputTokens,
        reasoning: 0, // Loomy 不单独报 reasoning，已并入 output
        cache: { read: cacheRead, write: cacheWrite },
      },
    };
    messages.push({ id: row.id, sessionID: row.run_id, timeUpdated: created, data });
  }

  return {
    messages,
    cursor: {
      version: CURSOR_VERSION,
      identity,
      read: { maxRowId, anchor },
    },
  };
}

// 老库与新库共用 source="loomy" 但游标命名空间不同。迁移时同一条消息可能
// 同时出现在两个库里；把老索引并入新命名空间，parseOpencodeDbIncremental
// 才能用 messageKey/fingerprint 判出「已计过」。老游标本身保持不变。
function mergeLoomyDedupeIndex(cursors) {
  if (!cursors || typeof cursors !== "object") return cursors;
  const legacy = cursors.loomy;
  if (!legacy || typeof legacy !== "object") return cursors;
  const current = cursors.loomySqlite && typeof cursors.loomySqlite === "object" ? cursors.loomySqlite : {};
  const legacyMessages = legacy.messages && typeof legacy.messages === "object" ? legacy.messages : {};
  const currentMessages = current.messages && typeof current.messages === "object" ? current.messages : {};
  cursors.loomySqlite = { ...current, messages: { ...legacyMessages, ...currentMessages } };
  return cursors;
}

module.exports = {
  CURSOR_VERSION,
  resolveLoomySqlitePaths,
  readLoomySqliteMessagesIncremental,
  loomySqliteIdentity,
  mergeLoomyDedupeIndex,
};
