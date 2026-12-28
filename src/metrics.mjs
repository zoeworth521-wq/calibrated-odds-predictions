// Exact MPPM(gamma) scoring metrics and robust price-series statistics for prediction markets.
// Implements Goetzmann, Ingersoll, Spiegel, and Welch (2007) Manipulation-Proof Performance Measure.

export const PERIODS_PER_YEAR = 365;
export const RUIN_FLOOR = -100;

/**
 * Computes annualized MPPM(gamma) over daily splits matching make.fun's sealed scorer:
 *   MPPM(gamma) = (365 / (1 - gamma)) * ln((1 / T) * sum_{t=1..T} ((1 + r_t) / (1 + rf_t))^(1 - gamma))
 * Returns RUIN_FLOOR (-100) on any ruin split (1 + r_t <= 0 or close_equity <= 0) or liquidation.
 */
export function computeMppm(splits, gamma = 10, liquidations = 0) {
  if (liquidations > 0) return RUIN_FLOOR;
  if (!Array.isArray(splits) || splits.length === 0) return 0;

  const exp = 1 - gamma;
  let sumG = 0;
  for (const s of splits) {
    const r = Number(s.return ?? 0);
    const rf = Number(s.rf ?? 0);
    const closeEq = s.close_equity !== undefined ? Number(s.close_equity) : 1;
    if (!Number.isFinite(r) || !Number.isFinite(rf) || 1 + r <= 0 || closeEq <= 0) {
      return RUIN_FLOOR;
    }
    const ratio = (1 + r) / (1 + rf);
    const g = ratio ** exp;
    if (!Number.isFinite(g) || g <= 0) return RUIN_FLOOR;
    sumG += g;
  }

  const meanG = sumG / splits.length;
  if (!Number.isFinite(meanG) || meanG <= 0) return RUIN_FLOOR;
  const raw = (PERIODS_PER_YEAR / exp) * Math.log(meanG);
  if (!Number.isFinite(raw)) return RUIN_FLOOR;
  return Math.max(RUIN_FLOOR, raw);
}

/**
 * Computes maximum peak-to-trough drawdown across an equity curve array.
 */
export function computeMaxDrawdown(equities) {
  if (!Array.isArray(equities) || equities.length === 0) return 0;
  let peak = Number(equities[0]);
  let maxDd = 0;
  for (const raw of equities) {
    const eq = Number(raw);
    if (!Number.isFinite(eq)) continue;
    if (eq > peak) peak = eq;
    if (peak > 0) {
      const dd = (peak - eq) / peak;
      if (dd > maxDd) maxDd = dd;
    }
  }
  return Math.min(1, Math.max(0, maxDd));
}

/**
 * Exponentially weighted moving average (EWMA) over numeric prices.
 */
export function computeEwma(values, span) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const alpha = 2 / (Math.max(1, span) + 1);
  let ewma = values[0];
  for (let i = 1; i < values.length; i++) {
    ewma = alpha * values[i] + (1 - alpha) * ewma;
  }
  return ewma;
}

/**
 * Standard deviation of first differences (price changes per bar).
 */
export function computeDiffStd(values) {
  if (!Array.isArray(values) || values.length < 3) return 0;
  const diffs = [];
  for (let i = 1; i < values.length; i++) {
    diffs.push(values[i] - values[i - 1]);
  }
  const mean = diffs.reduce((a, b) => a + b, 0) / diffs.length;
  const variance = diffs.reduce((acc, d) => acc + (d - mean) ** 2, 0) / diffs.length;
  return Math.sqrt(Math.max(0, variance));
}

/**
 * Standard deviation of levels around a given center (e.g. EWMA fair value).
 */
export function computeLevelStd(values, center) {
  if (!Array.isArray(values) || values.length < 3) return 0;
  const c = center ?? values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((acc, v) => acc + (v - c) ** 2, 0) / values.length;
  return Math.sqrt(Math.max(0, variance));
}

/**
 * Computes multi-horizon price statistics for a binary contract side (YES or NO).
 * Input arrays contain numeric prices in chronological order.
 */
export function computePriceStats(hourlyPrices, min5Prices, currentMid) {
  const h = Array.isArray(hourlyPrices) ? hourlyPrices.filter(Number.isFinite) : [];
  const m5 = Array.isArray(min5Prices) ? min5Prices.filter(Number.isFinite) : [];

  const last = Number.isFinite(currentMid)
    ? currentMid
    : m5.length > 0
      ? m5[m5.length - 1]
      : h.length > 0
        ? h[h.length - 1]
        : null;

  if (last === null) return null;

  const h24 = h.slice(-24);
  const h168 = h.slice(-168);
  const m5Recent = m5.slice(-72); // last 6 hours of 5m bars

  const fairFast = m5Recent.length >= 12 ? computeEwma(m5Recent, 24) : computeEwma(h24.length ? h24 : [last], 8);
  const fairSlow = h24.length >= 6 ? computeEwma(h24, 18) : fairFast;
  const fair = fairFast !== null && fairSlow !== null ? 0.55 * fairFast + 0.45 * fairSlow : last;

  const mean7d = h168.length > 0 ? h168.reduce((a, b) => a + b, 0) / h168.length : last;
  const hourlyStd = computeDiffStd(h24.length >= 8 ? h24 : h);
  const levelStd = Math.max(
    computeLevelStd(m5Recent.length >= 12 ? m5Recent : h24, fair),
    hourlyStd * 1.4,
    0.0025,
  );

  const p1hAgo = m5.length >= 13 ? m5[m5.length - 13] : h.length >= 2 ? h[h.length - 2] : last;
  const p24hAgo = h.length >= 25 ? h[h.length - 25] : h.length > 0 ? h[0] : last;

  const chg1h = last - p1hAgo;
  const chg24h = last - p24hAgo;
  const zScore = (last - fair) / levelStd;

  return {
    last,
    fair,
    mean7d,
    hourlyStd,
    levelStd,
    chg1h,
    chg24h,
    drift7d: last - mean7d,
    zScore,
    samplesHourly: h.length,
    samples5m: m5.length,
  };
}

/**
 * CRRA(gamma=10) risk-budgeted position sizing for a binary contract.
 * Combines continuous price volatility with residual binary tail risk sqrt(q * (1 - q))
 * so ultra-high-prob contracts (0.995) receive larger allocation than 0.95 contracts.
 */
export function computeCrraWeight({
  price,
  hourlyStd,
  targetRisk,
  minWeight,
  maxWeight,
  jumpFactor = 0.38,
}) {
  const p = Math.min(0.9995, Math.max(0.0005, price));
  const q = Math.min(p, 1 - p);
  // Daily continuous vol approximated from hourly std * sqrt(24), scaled relative to price
  const dailyContVol = Math.max(0.004, (hourlyStd * Math.sqrt(24)) / Math.max(0.05, p));
  // Residual binary tail risk weighted by jumpFactor (reflecting stop-loss + gap risk under gamma=10)
  const binaryJumpVol = Math.sqrt(q * (1 - q)) * jumpFactor;
  const combinedRisk = Math.sqrt(dailyContVol ** 2 + binaryJumpVol ** 2);
  const rawWeight = targetRisk / Math.max(0.005, combinedRisk);
  return Math.min(maxWeight, Math.max(minWeight, rawWeight));
}
