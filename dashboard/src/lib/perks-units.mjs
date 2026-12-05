// Token 单位与估值换算（2026-12-05）。
//
// 福利数据里同时出现「万 / 百万 / 千万 / 亿」和「¥/百万 Token」两种口径。
// MobileClaw 的 100 倍事故就是把 100 万 Token 当成了 100 万份单价——
// 所有换算走这里，别再手写数量级。

const UNIT_FACTORS = Object.freeze({
  "个": 1,
  "万": 1e4,
  "百万": 1e6,
  "千万": 1e7,
  "亿": 1e8,
});

export function tokenUnitFactor(unit) {
  const factor = UNIT_FACTORS[unit];
  if (!Number.isFinite(factor)) throw new TypeError("Unknown token unit: " + String(unit));
  return factor;
}

/** 「100 万」→ 1000000；未知单位抛错，避免静默算成 0。 */
export function tokensFromUnit(amount, unit) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n < 0) throw new TypeError("Invalid token amount");
  return n * tokenUnitFactor(unit);
}

/**
 * tokens × (¥ / 百万 Token) → ¥，四舍五入到分。
 * 无法可靠换算时返回 null（调用方必须显示「未知」，不能填 0 冒充）。
 */
export function yuanForTokens(tokens, yuanPerMillion) {
  const t = Number(tokens);
  const p = Number(yuanPerMillion);
  if (!Number.isFinite(t) || !Number.isFinite(p) || t < 0 || p < 0) return null;
  return Math.round((t / 1_000_000) * p * 100) / 100;
}
