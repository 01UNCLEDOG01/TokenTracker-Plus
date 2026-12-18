#!/usr/bin/env node
"use strict";
/*
 * TT-DOUBAO-V1 research-only read-only probe.
 *
 * Isolated prototype: it is NOT imported by TokenTracker-Plus runtime, is
 * disabled unless --module and at least one --store are supplied, writes no
 * ledger/queue/cloud data, and prints only aggregate usage metadata (no message
 * text, raw IDs, or secrets).
 *
 * Usage:
 *   node doubao-readonly-probe.cjs \
 *     --module=<path-to-upstream-src/lib/doubao-idb.js> \
 *     --store=<path-to-*.indexeddb.leveldb directory> [--store=<another store>]
 */
const crypto = require("node:crypto");
const path = require("node:path");

function arg(name) {
  const prefix = `--${name}=`;
  const hit = process.argv.slice(2).find((v) => v.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : "";
}

function args(name) {
  const prefix = `--${name}=`;
  return process.argv
    .slice(2)
    .filter((v) => v.startsWith(prefix))
    .map((v) => v.slice(prefix.length))
    .filter(Boolean);
}

const modulePath = arg("module");
const storeDirs = args("store");
if (!modulePath || storeDirs.length === 0) {
  console.error(
    "Research-only probe. Supply --module=<doubao-idb.js path> and at least one --store=<IndexedDB leveldb dir>. No action taken.",
  );
  process.exit(2);
}

const idb = require(path.resolve(modulePath));
const diagnostics = [];
const seen = new Set();
const unique = [];
const perStore = [];

for (const rawDir of storeDirs) {
  const dir = path.resolve(rawDir);
  const events = idb.harvestDoubaoIdbStore(dir, {}, Date.now(), { diagnostics });
  let added = 0;
  for (const e of events) {
    const key = `${e.sessionId}|${e.messageId}|${idb.usageSignature(e.usage)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(e);
    added += 1;
  }
  perStore.push({
    storeBasename: path.basename(dir),
    rawEvents: events.length,
    newUniqueEvents: added,
    cumulativeUniqueEvents: unique.length,
  });
}

const hash = (v) =>
  v ? crypto.createHash("sha256").update(String(v)).digest("hex").slice(0, 12) : null;
const sessions = new Set();
const conversations = new Map();
let total = 0;
let minTotal = null;
let maxTotal = null;
let minMs = null;
let maxMs = null;
let missingTime = 0;
const models = new Set();
const agents = new Set();
const rounds = new Set();
for (const e of unique) {
  const t = e.usage.systemPrompt + e.usage.messages + e.usage.skills + e.usage.tools;
  total += t;
  if (minTotal === null || t < minTotal) minTotal = t;
  if (maxTotal === null || t > maxTotal) maxTotal = t;
  if (e.sessionId) sessions.add(hash(e.sessionId));
  const convKey = hash(e.conversationId || `sid:${e.sessionId}`);
  conversations.set(convKey, (conversations.get(convKey) || 0) + 1);
  if (Number.isFinite(e.createTimeMs)) {
    if (minMs === null || e.createTimeMs < minMs) minMs = e.createTimeMs;
    if (maxMs === null || e.createTimeMs > maxMs) maxMs = e.createTimeMs;
  } else {
    missingTime += 1;
  }
  if (e.modelId) models.add(e.modelId);
  if (e.agentName) agents.add(e.agentName);
  if (e.round !== null) rounds.add(e.round);
}

console.log(
  JSON.stringify(
    {
      stores: perStore,
      rawEventsTotal: perStore.reduce((sum, s) => sum + s.rawEvents, 0),
      dedupedEvents: unique.length,
      distinctSessions: sessions.size,
      distinctConversations: conversations.size,
      distinctRounds: [...rounds].sort((a, b) => a - b),
      inputTokens: { total, min: minTotal, max: maxTotal },
      timeRangeUtc: {
        first: minMs === null ? null : new Date(minMs).toISOString(),
        last: maxMs === null ? null : new Date(maxMs).toISOString(),
        missingTimestamps: missingTime,
      },
      distinctModelIds: [...models].sort(),
      distinctAgentNames: [...agents].sort(),
      diagnostics: diagnostics.length,
    },
    null,
    2,
  ),
);