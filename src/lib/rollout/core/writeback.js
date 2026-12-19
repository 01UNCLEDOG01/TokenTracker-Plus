"use strict";
// TT-ENG-V1 E3-A.2 Batch 14b: shared queue/state write-back core (verbatim from
// rollout.js). These primitives own the hourly-state bucket accounting and the
// project-queue write-back that every adapter depends on; they live in core/ so
// adapters and the facade can share them without depending on each other.

const fs = require("node:fs/promises");
const path = require("node:path");
const { once } = require("node:events");
const { ensureDir } = require("../../fs");
const {
  BUCKET_SEPARATOR,
  DEFAULT_MODEL,
  DEFAULT_SOURCE,
  addTotals,
  bucketKey,
  cloneTotals,
  groupBucketKey,
  initTotals,
  normalizeModelInput,
  normalizeSourceInput,
  parseBucketKey,
  prioritySubsetOf,
  totalsKey,
} = require("./shared");

// TT-PRECISION-V1 P02: per-component precision is optional. When an adapter
// carries it, it must survive the queue write unchanged; when it is absent the
// row-level usage_precision stays the only statement, so old rows keep reading
// exactly as before.
function componentPrecisionSubset(bucket) {
  const components = bucket?.usage_precision_by_component;
  if (!components || typeof components !== "object") return {};
  const kept = {};
  for (const key of ["input", "output", "cache_read", "cache_write", "reasoning", "cost"]) {
    if (typeof components[key] === "string") kept[key] = components[key];
  }
  return Object.keys(kept).length > 0 ? { usage_precision_by_component: kept } : {};
}

async function enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets }) {
  if (!touchedBuckets || touchedBuckets.size === 0) return 0;

  const touchedGroups = new Set();
  for (const bucketStart of touchedBuckets) {
    const parsed = parseBucketKey(bucketStart);
    const hourStart = parsed.hourStart;
    if (!hourStart) continue;
    touchedGroups.add(groupBucketKey(parsed.source, hourStart));
  }
  if (touchedGroups.size === 0) return 0;

  const groupQueued =
    hourlyState.groupQueued && typeof hourlyState.groupQueued === "object"
      ? hourlyState.groupQueued
      : {};
  let codexTouched = false;
  const legacyGroups = new Set();
  for (const groupKey of touchedGroups) {
    if (Object.prototype.hasOwnProperty.call(groupQueued, groupKey)) {
      legacyGroups.add(groupKey);
    }
    if (!codexTouched && groupKey.startsWith(`${DEFAULT_SOURCE}${BUCKET_SEPARATOR}`)) {
      codexTouched = true;
    }
  }

  const groupedBuckets = new Map();
  for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
    if (!bucket || !bucket.totals) continue;
    const parsed = parseBucketKey(key);
    const hourStart = parsed.hourStart;
    if (!hourStart) continue;
    const groupKey = groupBucketKey(parsed.source, hourStart);
    if (!touchedGroups.has(groupKey) || legacyGroups.has(groupKey)) continue;

    const source = normalizeSourceInput(parsed.source) || DEFAULT_SOURCE;
    const model = normalizeModelInput(parsed.model) || DEFAULT_MODEL;
    let group = groupedBuckets.get(groupKey);
    if (!group) {
      group = { source, hourStart, buckets: new Map() };
      groupedBuckets.set(groupKey, group);
    }

    if (bucket.queuedKey != null && typeof bucket.queuedKey !== "string") {
      bucket.queuedKey = null;
    }
    group.buckets.set(model, bucket);
  }

  if (codexTouched) {
    const recomputeGroups = new Set();
    for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
      if (!bucket || !bucket.totals) continue;
      const parsed = parseBucketKey(key);
      const hourStart = parsed.hourStart;
      if (!hourStart) continue;
      const source = normalizeSourceInput(parsed.source) || DEFAULT_SOURCE;
      if (source !== "every-code") continue;
      const groupKey = groupBucketKey(source, hourStart);
      if (legacyGroups.has(groupKey) || groupedBuckets.has(groupKey)) continue;
      const model = normalizeModelInput(parsed.model) || DEFAULT_MODEL;
      if (model !== DEFAULT_MODEL) continue;
      recomputeGroups.add(groupKey);
    }

    if (recomputeGroups.size > 0) {
      for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
        if (!bucket || !bucket.totals) continue;
        const parsed = parseBucketKey(key);
        const hourStart = parsed.hourStart;
        if (!hourStart) continue;
        const source = normalizeSourceInput(parsed.source) || DEFAULT_SOURCE;
        const groupKey = groupBucketKey(source, hourStart);
        if (!recomputeGroups.has(groupKey)) continue;
        let group = groupedBuckets.get(groupKey);
        if (!group) {
          group = { source, hourStart, buckets: new Map() };
          groupedBuckets.set(groupKey, group);
        }
        if (bucket.queuedKey != null && typeof bucket.queuedKey !== "string") {
          bucket.queuedKey = null;
        }
        const model = normalizeModelInput(parsed.model) || DEFAULT_MODEL;
        group.buckets.set(model, bucket);
      }
    }
  }

  const codexDominants = collectCodexDominantModels(hourlyState);

  const toAppend = [];
  // P0-3（审计 2026-10-25）：queuedKey / alignedModel / retractedUnknownKey 都在
  // appendFile 成功后才允许写回（见函数尾部），失败即保持旧值、整段重发。
  const pendingStamps = [];
  for (const group of groupedBuckets.values()) {
    // Codex defaults to observed-only attribution; reconstructions can opt
    // other sources in. Preserve every model bucket, including unknown,
    // instead of guessing from the busiest model in the same half-hour.
    // Persist the policy so hooks, desktop refreshes and restarts agree.
    if (hourlyState.modelAttributionPolicy?.[group.source] === "observed") {
      // A group last aligned under the default policy must not keep the stale
      // dominant attribution downstream. Mirror the default path's alignment
      // correction — one zero row for the old model — then observed mode
      // re-emits every bucket, unknown included, and the alignment state is
      // dropped so the correction fires at most once per group.
      const alignedModelBucket = group.buckets.get(DEFAULT_MODEL) || null;
      const staleAlignedModel = (() => {
        if (!alignedModelBucket?.alignedModel) return null;
        const normalized = normalizeModelInput(alignedModelBucket.alignedModel);
        return normalized && normalized !== DEFAULT_MODEL && !group.buckets.has(normalized)
          ? normalized
          : null;
      })();
      if (staleAlignedModel) {
        const zeroTotals = initTotals();
        toAppend.push(JSON.stringify({
          source: group.source,
          model: staleAlignedModel,
          hour_start: group.hourStart,
          input_tokens: zeroTotals.input_tokens,
          cached_input_tokens: zeroTotals.cached_input_tokens,
          cache_creation_input_tokens: zeroTotals.cache_creation_input_tokens,
          output_tokens: zeroTotals.output_tokens,
          reasoning_output_tokens: zeroTotals.reasoning_output_tokens,
          total_tokens: zeroTotals.total_tokens,
          billable_total_tokens: zeroTotals.billable_total_tokens,
          total_cost_usd: zeroTotals.total_cost_usd,
          conversation_count: zeroTotals.conversation_count,
          cache_observed_input_tokens: zeroTotals.cache_observed_input_tokens || undefined,
        }));
      }
      for (const bucket of group.buckets.values()) {
        pendingStamps.push([bucket, "alignedModel", null]);
      }
      for (const [model, bucket] of group.buckets.entries()) {
        const totals = bucket.totals;
        const usagePrecision = bucket.usage_precision || null;
        const metadata = antigravityQueueMetadata(group.source, bucket);
        const precisionKey = usagePrecision ? `${totalsKey(totals)}|${usagePrecision}` : totalsKey(totals);
        const key = metadata.usage_retracted ? `${precisionKey}|retracted` : precisionKey;
        if (bucket.queuedKey === key) continue;
        toAppend.push(JSON.stringify({
          source: group.source,
          model,
          hour_start: group.hourStart,
          input_tokens: totals.input_tokens,
          cached_input_tokens: totals.cached_input_tokens,
          cache_creation_input_tokens: totals.cache_creation_input_tokens,
          output_tokens: totals.output_tokens,
          reasoning_output_tokens: totals.reasoning_output_tokens,
          total_tokens: totals.total_tokens,
          billable_total_tokens: totals.billable_total_tokens ?? totals.total_tokens,
          total_cost_usd: totals.total_cost_usd || 0,
          cache_observed_input_tokens: totals.cache_observed_input_tokens || undefined,
          credits: totals.credits || undefined,
          cost_cny: totals.cost_cny || undefined,
          usage_precision: usagePrecision || undefined,
          ...componentPrecisionSubset(bucket),
          ...metadata,
          ...prioritySubsetOf(totals),
          conversation_count: totals.conversation_count,
        }));
        pendingStamps.push([bucket, "queuedKey", key]);
      }
      continue;
    }
    const unknownBucket = group.buckets.get(DEFAULT_MODEL) || null;
    const dominantModel = pickDominantModel(group.buckets);
    let alignedModel = null;
    if (unknownBucket?.alignedModel) {
      const normalized = normalizeModelInput(unknownBucket.alignedModel);
      alignedModel = normalized && normalized !== DEFAULT_MODEL ? normalized : null;
    }
    const zeroTotals = initTotals();
    const zeroKey = totalsKey(zeroTotals);

    if (dominantModel) {
      if (alignedModel && !group.buckets.has(alignedModel)) {
        toAppend.push(
          JSON.stringify({
            source: group.source,
            model: alignedModel,
            hour_start: group.hourStart,
            input_tokens: zeroTotals.input_tokens,
            cached_input_tokens: zeroTotals.cached_input_tokens,
            cache_creation_input_tokens: zeroTotals.cache_creation_input_tokens,
            output_tokens: zeroTotals.output_tokens,
            reasoning_output_tokens: zeroTotals.reasoning_output_tokens,
            total_tokens: zeroTotals.total_tokens,
            billable_total_tokens: zeroTotals.billable_total_tokens,
            total_cost_usd: zeroTotals.total_cost_usd,
            conversation_count: zeroTotals.conversation_count,
          }),
        );
      }
      if (
        unknownBucket &&
        !alignedModel &&
        unknownBucket.queuedKey &&
        unknownBucket.queuedKey !== zeroKey
      ) {
        if (unknownBucket.retractedUnknownKey !== zeroKey) {
          toAppend.push(
            JSON.stringify({
              source: group.source,
              model: DEFAULT_MODEL,
              hour_start: group.hourStart,
              input_tokens: zeroTotals.input_tokens,
              cached_input_tokens: zeroTotals.cached_input_tokens,
              cache_creation_input_tokens: zeroTotals.cache_creation_input_tokens,
              output_tokens: zeroTotals.output_tokens,
              reasoning_output_tokens: zeroTotals.reasoning_output_tokens,
              total_tokens: zeroTotals.total_tokens,
              billable_total_tokens: zeroTotals.billable_total_tokens,
              total_cost_usd: zeroTotals.total_cost_usd,
              conversation_count: zeroTotals.conversation_count,
            }),
          );
          pendingStamps.push([unknownBucket, "retractedUnknownKey", zeroKey]);
        }
      }
      pendingStamps.push([unknownBucket, "alignedModel", null]);
      for (const [model, bucket] of group.buckets.entries()) {
        if (model === DEFAULT_MODEL) continue;
        let totals = bucket.totals;
        if (model === dominantModel && unknownBucket?.totals) {
          totals = cloneTotals(bucket.totals);
          addTotals(totals, unknownBucket.totals);
        }
        const usagePrecision = bucket.usage_precision || null;
        const metadata = antigravityQueueMetadata(group.source, bucket);
        const precisionKey = usagePrecision ? `${totalsKey(totals)}|${usagePrecision}` : totalsKey(totals);
        const key = metadata.usage_retracted ? `${precisionKey}|retracted` : precisionKey;
        if (bucket.queuedKey === key) continue;
        toAppend.push(
          JSON.stringify({
            source: group.source,
            model,
            hour_start: group.hourStart,
            input_tokens: totals.input_tokens,
            cached_input_tokens: totals.cached_input_tokens,
            cache_creation_input_tokens: totals.cache_creation_input_tokens,
            output_tokens: totals.output_tokens,
            reasoning_output_tokens: totals.reasoning_output_tokens,
            total_tokens: totals.total_tokens,
            billable_total_tokens: totals.billable_total_tokens ?? totals.total_tokens,
            total_cost_usd: totals.total_cost_usd || 0,
            cache_observed_input_tokens: totals.cache_observed_input_tokens || undefined,
            credits: totals.credits || undefined,
            cost_cny: totals.cost_cny || undefined,
            usage_precision: usagePrecision || undefined,
            ...componentPrecisionSubset(bucket),
            ...metadata,
            ...prioritySubsetOf(totals),
            conversation_count: totals.conversation_count,
          }),
        );
        pendingStamps.push([bucket, "queuedKey", key]);
      }
      continue;
    }

    if (!unknownBucket?.totals) continue;
    let outputModel = DEFAULT_MODEL;
    if (group.source === "every-code") {
      const aligned = findNearestCodexModel(group.hourStart, codexDominants);
      if (aligned) outputModel = aligned;
    }
    const nextAligned = outputModel !== DEFAULT_MODEL ? outputModel : null;
    if (alignedModel && alignedModel !== nextAligned) {
      toAppend.push(
        JSON.stringify({
          source: group.source,
          model: alignedModel,
          hour_start: group.hourStart,
          input_tokens: zeroTotals.input_tokens,
          cached_input_tokens: zeroTotals.cached_input_tokens,
          cache_creation_input_tokens: zeroTotals.cache_creation_input_tokens,
          output_tokens: zeroTotals.output_tokens,
          reasoning_output_tokens: zeroTotals.reasoning_output_tokens,
          total_tokens: zeroTotals.total_tokens,
          billable_total_tokens: zeroTotals.billable_total_tokens,
          total_cost_usd: zeroTotals.total_cost_usd,
          conversation_count: zeroTotals.conversation_count,
        }),
      );
    }
    if (
      !alignedModel &&
      nextAligned &&
      unknownBucket.queuedKey &&
      unknownBucket.queuedKey !== zeroKey
    ) {
      if (unknownBucket.retractedUnknownKey !== zeroKey) {
        toAppend.push(
          JSON.stringify({
            source: group.source,
            model: DEFAULT_MODEL,
            hour_start: group.hourStart,
            input_tokens: zeroTotals.input_tokens,
            cached_input_tokens: zeroTotals.cached_input_tokens,
            cache_creation_input_tokens: zeroTotals.cache_creation_input_tokens,
            output_tokens: zeroTotals.output_tokens,
            reasoning_output_tokens: zeroTotals.reasoning_output_tokens,
            total_tokens: zeroTotals.total_tokens,
            billable_total_tokens: zeroTotals.billable_total_tokens,
            total_cost_usd: zeroTotals.total_cost_usd,
            conversation_count: zeroTotals.conversation_count,
          }),
        );
        pendingStamps.push([unknownBucket, "retractedUnknownKey", zeroKey]);
      }
    }
    pendingStamps.push([unknownBucket, "alignedModel", nextAligned]);
    const usagePrecision = unknownBucket.usage_precision || null;
    const metadata = antigravityQueueMetadata(group.source, unknownBucket);
    const precisionKey = usagePrecision
      ? `${totalsKey(unknownBucket.totals)}|${usagePrecision}`
      : totalsKey(unknownBucket.totals);
    const key = metadata.usage_retracted ? `${precisionKey}|retracted` : precisionKey;
    const outputKey = outputModel === DEFAULT_MODEL ? key : `${key}|${outputModel}`;
    if (unknownBucket.queuedKey === outputKey) continue;
    toAppend.push(
      JSON.stringify({
        source: group.source,
        model: outputModel,
        hour_start: group.hourStart,
        input_tokens: unknownBucket.totals.input_tokens,
        cached_input_tokens: unknownBucket.totals.cached_input_tokens,
        cache_creation_input_tokens: unknownBucket.totals.cache_creation_input_tokens,
        output_tokens: unknownBucket.totals.output_tokens,
        reasoning_output_tokens: unknownBucket.totals.reasoning_output_tokens,
        total_tokens: unknownBucket.totals.total_tokens,
        billable_total_tokens: unknownBucket.totals.billable_total_tokens ?? unknownBucket.totals.total_tokens,
        total_cost_usd: unknownBucket.totals.total_cost_usd || 0,
        usage_precision: usagePrecision || undefined,
        ...componentPrecisionSubset(unknownBucket),
        ...metadata,
        ...prioritySubsetOf(unknownBucket.totals),
        conversation_count: unknownBucket.totals.conversation_count,
      }),
    );
    pendingStamps.push([unknownBucket, "queuedKey", outputKey]);
  }

  if (legacyGroups.size > 0) {
    const grouped = new Map();
    for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
      if (!bucket || !bucket.totals) continue;
      const parsed = parseBucketKey(key);
      const hourStart = parsed.hourStart;
      if (!hourStart) continue;
      const groupKey = groupBucketKey(parsed.source, hourStart);
      if (!legacyGroups.has(groupKey)) continue;

      let group = grouped.get(groupKey);
      if (!group) {
        group = {
          source: normalizeSourceInput(parsed.source) || DEFAULT_SOURCE,
          hourStart,
          models: new Set(),
          totals: initTotals(),
        };
        grouped.set(groupKey, group);
      }
      group.models.add(parsed.model || DEFAULT_MODEL);
      addTotals(group.totals, bucket.totals);
    }

    for (const group of grouped.values()) {
      const model = group.models.size === 1 ? [...group.models][0] : DEFAULT_MODEL;
      const key = totalsKey(group.totals);
      const groupKey = groupBucketKey(group.source, group.hourStart);
      if (groupQueued[groupKey] === key) continue;
      toAppend.push(
        JSON.stringify({
          source: group.source,
          model,
          hour_start: group.hourStart,
          input_tokens: group.totals.input_tokens,
          cached_input_tokens: group.totals.cached_input_tokens,
          cache_creation_input_tokens: group.totals.cache_creation_input_tokens,
          output_tokens: group.totals.output_tokens,
          reasoning_output_tokens: group.totals.reasoning_output_tokens,
          total_tokens: group.totals.total_tokens,
          billable_total_tokens: group.totals.billable_total_tokens ?? group.totals.total_tokens,
          total_cost_usd: group.totals.total_cost_usd || 0,
          ...prioritySubsetOf(group.totals),
          conversation_count: group.totals.conversation_count,
        }),
      );
      pendingStamps.push([groupQueued, groupKey, key]);
    }
  }

  if (toAppend.length > 0) {
    await fs.appendFile(queuePath, toAppend.join("\n") + "\n", "utf8");
  }

  // P0-3（审计 2026-10-25）：行已 appendFile 成功才把 queuedKey 等状态写回——
  // 失败时保持旧值，下一轮重发同一批行（读取侧按 key 幂等去重，重发无害）；
  // 旧顺序「先打戳后落盘」会让这批行在下次 sync 因 queuedKey 相同被永久跳过。
  for (const [target, prop, value] of pendingStamps) {
    if (target) target[prop] = value;
  }
  hourlyState.groupQueued = groupQueued;

  return toAppend.length;
}

async function enqueueTouchedProjectBuckets({
  projectQueuePath,
  projectState,
  projectTouchedBuckets,
}) {
  if (
    !projectQueuePath ||
    !projectState ||
    !projectTouchedBuckets ||
    projectTouchedBuckets.size === 0
  )
    return 0;

  await ensureDir(path.dirname(projectQueuePath));

  const toAppend = [];
  const pendingStamps = [];
  for (const key of projectTouchedBuckets) {
    const bucket = projectState.buckets[key];
    if (!bucket || !bucket.totals) continue;
    const totals = bucket.totals;
    const queuedKey = totalsKey(totals);
    if (bucket.queuedKey === queuedKey) continue;
    const projectRef = typeof bucket.project_ref === "string" ? bucket.project_ref : null;
    const projectKey = typeof bucket.project_key === "string" ? bucket.project_key : null;
    if (!projectRef || !projectKey) continue;

    toAppend.push(
      JSON.stringify({
        project_ref: projectRef,
        project_key: projectKey,
        source: bucket.source,
        hour_start: bucket.hour_start,
        input_tokens: totals.input_tokens,
        cached_input_tokens: totals.cached_input_tokens,
        cache_creation_input_tokens: totals.cache_creation_input_tokens,
        output_tokens: totals.output_tokens,
        reasoning_output_tokens: totals.reasoning_output_tokens,
        total_tokens: totals.total_tokens,
        billable_total_tokens: totals.billable_total_tokens ?? totals.total_tokens,
        total_cost_usd: totals.total_cost_usd || 0,
        conversation_count: totals.conversation_count,
      }),
    );
    pendingStamps.push([bucket, "queuedKey", queuedKey]);
  }

  if (toAppend.length > 0) {
    await fs.appendFile(projectQueuePath, toAppend.join("\n") + "\n", "utf8");
  }

  // P0-3：同主队列——append 成功后才打 queuedKey，失败整段重发。
  for (const [target, prop, value] of pendingStamps) {
    if (target) target[prop] = value;
  }

  return toAppend.length;
}

function normalizeHourlyState(raw) {
  const state = raw && typeof raw === "object" ? raw : {};
  const version = Number(state.version || 1);
  const rawBuckets = state.buckets && typeof state.buckets === "object" ? state.buckets : {};
  const buckets = {};
  const existingGroupQueued =
    state.groupQueued && typeof state.groupQueued === "object" ? state.groupQueued : {};
  const modelAttributionPolicy = Object.fromEntries(
    Object.entries(state.modelAttributionPolicy || {})
      .filter(([, policy]) => policy === "observed"),
  );

  if (!Number.isFinite(version) || version < 2) {
    const groupQueued = { ...existingGroupQueued };
    for (const [key, value] of Object.entries(rawBuckets)) {
      const parsed = parseBucketKey(key);
      const hourStart = parsed.hourStart;
      if (!hourStart) continue;
      const source = normalizeSourceInput(parsed.source) || DEFAULT_SOURCE;
      // Older repairs persisted model-aware keys without a schema version.
      // Preserve them before v1 normalization can collapse sibling models into
      // unknown; preserveCodexModelBuckets needs the original attribution (#927).
      const firstSeparator = key.indexOf(BUCKET_SEPARATOR);
      const hasModel = firstSeparator > 0 && key.indexOf(BUCKET_SEPARATOR, firstSeparator + 1) > 0;
      if (hasModel) {
        buckets[bucketKey(source, parsed.model, hourStart)] = value;
        continue;
      }
      const normalizedKey = bucketKey(source, DEFAULT_MODEL, hourStart);
      buckets[normalizedKey] = value;
      if (value?.queuedKey) {
        groupQueued[groupBucketKey(source, hourStart)] = value.queuedKey;
      }
    }
    return {
      version: 3,
      buckets,
      groupQueued,
      modelAttributionPolicy,
      updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : null,
    };
  }

  for (const [key, value] of Object.entries(rawBuckets)) {
    const parsed = parseBucketKey(key);
    const hourStart = parsed.hourStart;
    if (!hourStart) continue;
    const normalizedKey = bucketKey(parsed.source, parsed.model, hourStart);
    buckets[normalizedKey] = value;
  }

  return {
    version: 3,
    buckets,
    groupQueued: version >= 3 ? existingGroupQueued : {},
    modelAttributionPolicy,
    updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : null,
  };
}

function normalizeProjectState(raw) {
  const state = raw && typeof raw === "object" ? raw : {};
  const rawBuckets = state.buckets && typeof state.buckets === "object" ? state.buckets : {};
  const buckets = {};
  const rawProjects = state.projects && typeof state.projects === "object" ? state.projects : {};
  const projects = {};

  for (const [key, value] of Object.entries(rawBuckets)) {
    if (!key) continue;
    buckets[key] = value;
  }

  for (const [key, value] of Object.entries(rawProjects)) {
    if (!key || !value || typeof value !== "object") continue;
    projects[key] = { ...value };
  }

  return {
    version: 2,
    buckets,
    projects,
    updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : null,
  };
}

function pickDominantModel(buckets) {
  let dominantModel = null;
  let dominantTotal = -1;
  for (const [model, bucket] of buckets.entries()) {
    if (model === DEFAULT_MODEL) continue;
    const total = Number(bucket?.totals?.total_tokens || 0);
    if (
      dominantModel == null ||
      total > dominantTotal ||
      (total === dominantTotal && model < dominantModel)
    ) {
      dominantModel = model;
      dominantTotal = total;
    }
  }
  return dominantModel;
}

function collectCodexDominantModels(hourlyState) {
  const grouped = new Map();
  for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
    if (!bucket || !bucket.totals) continue;
    const parsed = parseBucketKey(key);
    const hourStart = parsed.hourStart;
    if (!hourStart) continue;
    const source = normalizeSourceInput(parsed.source) || DEFAULT_SOURCE;
    if (source !== DEFAULT_SOURCE) continue;
    const model = normalizeModelInput(parsed.model) || DEFAULT_MODEL;
    if (model === DEFAULT_MODEL) continue;

    let models = grouped.get(hourStart);
    if (!models) {
      models = new Map();
      grouped.set(hourStart, models);
    }
    const total = Number(bucket.totals.total_tokens || 0);
    models.set(model, (models.get(model) || 0) + total);
  }

  const dominants = [];
  for (const [hourStart, models] of grouped.entries()) {
    let dominantModel = null;
    let dominantTotal = -1;
    for (const [model, total] of models.entries()) {
      if (
        dominantModel == null ||
        total > dominantTotal ||
        (total === dominantTotal && model < dominantModel)
      ) {
        dominantModel = model;
        dominantTotal = total;
      }
    }
    if (dominantModel) {
      dominants.push({ hourStart, model: dominantModel });
    }
  }

  return dominants;
}

function findNearestCodexModel(hourStart, dominants) {
  if (!hourStart || !dominants || dominants.length === 0) return null;
  const target = Date.parse(hourStart);
  if (!Number.isFinite(target)) return null;

  let best = null;
  for (const entry of dominants) {
    const candidate = Date.parse(entry.hourStart);
    if (!Number.isFinite(candidate)) continue;
    const diff = Math.abs(candidate - target);
    if (!best || diff < best.diff || (diff === best.diff && candidate < best.time)) {
      best = { diff, time: candidate, model: entry.model };
    }
  }

  return best ? best.model : null;
}

function antigravityQueueMetadata(source, bucket) {
  if (source !== "antigravity") return {};
  return {
    usage_is_incomplete: bucket.usage_is_incomplete === true,
    ...(bucket.usage_retracted && bucket.totals.total_tokens === 0
      ? { usage_retracted: true } : {}),
  };
}

module.exports = {
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  normalizeHourlyState,
  normalizeProjectState,
  pickDominantModel,
  collectCodexDominantModels,
  findNearestCodexModel,
  antigravityQueueMetadata,
};
