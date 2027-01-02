// STATUS: contract / single source of truth for growth rules, NOT imported by
// the running UI today. The live pet garden is the productized standalone page
// public/pets-garden.html (from outputs/Nectarlet-Pets-20261229), whose inline
// rules (steps/sizes/stage names/shared-vs-solo/high-water) must stay in sync
// with this module. These pure functions + pet-growth.test.js guard that
// contract and are the reference to adopt if the garden is later migrated back
// into React. Do not edit one side without checking the other.
//
// Nectarlet pet growth — derived from the Codex standalone prototype
// (outputs/Nectarlet-Pets-20261229/index.html) and the growth rules in
// DECISION.md. Shared and solo progress are kept separately and never summed.
// Free, subscription, API and self-hosted usage all count equally; stopping
// usage never rolls back unlocked stages.

export const GROWTH_STEPS = [0, 1e6, 1e8, 1e9, 1e10, 1e11];
export const GROWTH_SIZES = [44, 60, 80, 100, 120, 140];

export const BEE_STAGES = ["初生", "萌芽", "采蜜", "繁花", "远行", "蜂王"];
export const PET_STAGES = ["初生", "萌芽", "相伴", "繁花", "远行", "传奇"];

export function stageNames(isBee = false) {
  return isBee ? BEE_STAGES : PET_STAGES;
}

export function stageOf(isBee, index) {
  return stageNames(isBee)[Math.max(0, Math.min(5, index))];
}

// Unlocked ornament/decor conditions, mirroring the prototype's bonus list.
// Each entry is evaluated against the shared tally and interaction flags.
export const ORNAMENTS = [
  { id: "auto", label: "跟随成长", hint: "随阶段改变", test: () => true },
  { id: "none", label: "原画", hint: "仅显示角色", test: () => true },
  { id: "sun", label: "初见", hint: "和任意桌宠打一次招呼", test: (s) => s.greeted > 0 },
  { id: "rain", label: "萤火", hint: "和三只不同的桌宠打招呼", test: (s) => s.greetedDistinct >= 3 },
  { id: "rose", label: "花信", hint: "导入一只自制桌宠", test: (s) => s.imported > 0 },
  { id: "orbit", label: "星环", hint: "体验四种用量来源", test: (s) => s.sourcesSeen >= 4 },
];

export function unlockedOrnaments(state = {}) {
  const s = {
    greeted: state.greeted || 0,
    greetedDistinct: state.greetedDistinct || 0,
    imported: state.imported || 0,
    sourcesSeen: state.sourcesSeen || 0,
  };
  return ORNAMENTS.filter((o) => o.test(s)).map((o) => o.id);
}

/**
 * Compute growth from a non-negative cumulative token tally.
 * Returns the 0-based stage index, progress toward the next stage (0..1), and
 * interpolated display size in px (44..140). Stage 5 is the cap; p is 1 there.
 */
export function growthOf(tokens) {
  const t = Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
  let k = 0;
  for (let i = GROWTH_STEPS.length - 1; i >= 0; i--) {
    if (t >= GROWTH_STEPS[i]) { k = i; break; }
  }
  let p = 1;
  if (k < 5) {
    p = k === 0 ? t / GROWTH_STEPS[1] : Math.log(t / GROWTH_STEPS[k]) / Math.log(GROWTH_STEPS[k + 1] / GROWTH_STEPS[k]);
    p = Math.max(0, Math.min(1, p));
  }
  const size = Math.round(GROWTH_SIZES[k] + (k === 5 ? 0 : (GROWTH_SIZES[k + 1] - GROWTH_SIZES[k]) * p));
  return { k, p, size, tokens: t };
}

export function tokensToNextStage(tokens) {
  const { k } = growthOf(tokens);
  return k >= 5 ? 0 : GROWTH_STEPS[k + 1] - tokens;
}

/**
 * Resolve the effective tally for one pet under the chosen growth mode.
 * - shared: every pet inherits the same cumulative usage (sharedTally).
 * - solo: only the usage accrued while this pet was the active companion
 *   (soloTally), defaulting to 0 for an unknown pet.
 * The two tallies are always stored separately; switching modes never clears
 * either one. When highWater is supplied, the max of the current tally and the
 * high-water mark is returned so late corrections cannot roll back an
 * already-unlocked stage (high-water is recorded separately from statistics).
 */
export function effectiveTally({ mode = "shared", sharedTally = 0, soloTally = 0, highWater = 0 } = {}) {
  const raw = mode === "solo" ? soloTally : sharedTally;
  return applyHighWater(Number.isFinite(raw) ? raw : 0, highWater);
}

export function applyHighWater(current, highWater) {
  return Math.max(0, current || 0, highWater || 0);
}

/**
 * Reconcile a freshly read ledger total against the stored high-water mark.
 * A lower reading (a correction, dedupe, or a removed device) keeps the
 * unlocked stage and reports `lowered`, so the UI can explain the difference
 * instead of silently shrinking the pet. The mark is kept separately from the
 * statistics and never inferred from a saved browser tally.
 */
export function reconcileTally({ reported = 0, highWater = 0 } = {}) {
  const value = Number.isFinite(reported) && reported > 0 ? reported : 0;
  const mark = Number.isFinite(highWater) && highWater > 0 ? highWater : 0;
  const tally = Math.max(value, mark);
  return { tally, highWater: tally, lowered: value < mark };
}

export function formatGrowthTokens(n) {
  const t = Number.isFinite(n) ? n : 0;
  if (t === 0) return "0";
  if (t >= 1e8) return +(t / 1e8).toFixed(4) + " 亿";
  if (t >= 1e4) return +(t / 1e4).toFixed(2) + " 万";
  return t.toLocaleString("zh-CN");
}
