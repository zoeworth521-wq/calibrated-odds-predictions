// Strategy configuration, risk budgets, and thematic correlation clustering for Calibrated Odds.

export const COMPETITION_SLUG = 'predicted-predictions-week-01';
export const RACE_START_UTC = '2026-12-26T23:47:00Z';
export const RACE_DEADLINE_UTC = '2027-01-02T23:47:00Z';
export const ASSET_CLASS = 'prediction';
export const DEFAULT_RISK_FREE_ANNUAL = 0.0428;

export const DEFAULT_STRATEGY_CONFIG = Object.freeze({
  // Portfolio-level risk guardrails (calibrated for MPPM gamma=10)
  maxGrossExposureFrac: 0.44,       // Max 44% equity deployed across 15-20 uncorrelated slots -> >= 56% cash buffer
  maxSingleContractFrac: 0.025,     // Strict <= 2.5% equity per contract (no binary blowups)
  maxClusterExposureFrac: 0.038,    // Strict <= 3.8% equity per correlated theme cluster
  maxContractsPerCluster: 2,        // At most 2 contracts per correlated theme (e.g., max 2 Cuba or 2 BTC)
  maxOpenPositions: 20,
  maxOpenOrders: 16,
  minOrderNotionalUsd: 120,
  maxSingleOrderFrac: 0.025,        // Well below venue's 25% single-order cap
  maxDepthUsageFrac: 0.22,          // Never take > 22% of top-5 bid/ask depth (avoids L2 mark-down)
  dailyLossHaltFrac: -0.0045,       // -0.45% UTC-day drawdown halts all new entries
  dailyLossDeriskFrac: -0.0085,     // -0.85% UTC-day drawdown closes Sleeve 2 positions
  dailyProfitRatchetFrac: 0.0055,   // +0.55% UTC-day gain halves new entry sizing to lock green day
  peakDrawdownThrottleFrac: -0.012, // -1.2% peak-to-trough halves sizing

  // Sleeve 1: Short-DTE Calibration Carry
  carry: {
    enabled: true,
    minAsk: 0.942,                  // Require >= 94.2% implied prob
    maxAsk: 0.9985,                 // Need at least 15 bps yield-to-par
    minDteDays: 0.25,               // At least 6 hours before scheduled close
    maxDteDays: 11.5,               // Strongly prefer in-window settlement; allow ultra-tight near-term
    preferInWindowHoursBeforeDeadline: 12,
    minAnnualizedYield: 0.14,       // >= 14%/yr (~3.3x risk-free rate)
    minYieldToSpreadRatio: 1.5,     // Yield-to-par must clearly exceed spread
    maxSpread: 0.008,               // Skip wide illiquid spreads
    maxHourlyStd: 0.018,            // Reject unstable / news-shocked contracts
    minChg24h: -0.025,              // Reject falling knives
    minChg1h: -0.012,               // Reject fresh breaking-news drops
    minBidDepth5Usd: 2800,          // Deep exit liquidity (prevents mark-to-bid markdown)
    minAskDepth5Usd: 2200,
    minVolume24hUsd: 35000,
    targetRiskPerPos: 0.00140,      // Calibrated CRRA-10 risk budget for sweet-spot carry
    maxPosFrac: 0.025,              // Hard ceiling <= 2.5% per sweet-spot carry contract
    ultraSafePriceFloor: 0.9965,    // Above 0.9965 (<=35 bps upside), cap notional to bound tail skew
    ultraSafeCapFrac: 0.014,        // Max 1.4% on low-yield 0.997-0.998 contracts (preserves fills, cuts shock DD)
    minPosFrac: 0.007,
    earlyLockBid: 0.999,            // Always lock profit at bid >= 0.999
    earlyLockCaptureFrac: 0.80,     // Or lock early once >= 80% of initial discount captured with <= 20 bps left
    earlyLockMaxRemain: 0.0020,
    stopDropFloor: 0.042,           // Minimum 4.2c drop before stopping out (avoids 2c bid-ask noise whipsaw)
    stopDropCap: 0.075,             // Hard cap 7.5c drop even on 0.942 contracts (bounds tail loss)
    stopDropDiscountMult: 0.95,     // Dynamic band = clamp(initialDiscount * 0.95, 0.042, 0.075)
    passiveSpreadThreshold: 0.0015, // Cross ask only when spread <= 0.0015 (1 tick); else passive
    orderTtlMs: 18 * 60_000,        // Cancel stale resting limit buys after 18 min
    cooldownMs: 4 * 3600_000,       // 4h re-entry cooldown after closing/stopping a symbol
  },

  // Sleeve 2: Microstructure Mean-Reversion (longer-dated deep mid-range books)
  meanReversion: {
    enabled: true,
    minPrice: 0.16,                 // Avoid sub-0.16 contracts where 1c tick = >6% relative spread
    maxPrice: 0.91,
    minDteDays: 7.0,                // Avoid binary expiry cliff risk
    maxSpread: 0.010,
    maxRelativeSpread: 0.020,       // Strict relative spread <= 2.0% so spread never triggers stop-loss
    minBidDepth5Usd: 4000,
    minAskDepth5Usd: 4000,
    minVolume24hUsd: 55000,
    entryZScore: -1.55,             // Dislocation below EWMA fair value
    minEdgeOverSpreadMult: 1.6,     // Expected reversion must cover >= 1.6x spread
    minEdgeAbs: 0.006,              // At least 0.6c edge
    minObi: -0.28,                  // Require balanced or supportive bid depth
    maxDrift7dAbs: 0.10,            // Avoid structural regime breaks
    maxPosFrac: 0.015,              // Conservative <= 1.5% equity per MR trade
    minPosFrac: 0.006,
    targetRiskPerPos: 0.00105,
    takeProfitZ: -0.15,             // Take profit as price reverts near fair value
    minProfitNetAbs: 0.004,         // Require at least 0.4c realized gain over cost
    trailActivatePct: 0.025,        // Activate trailing ratchet after +2.5%
    trailGivebackPct: 0.010,        // Trail 1.0% behind peak bid
    stopLossPct: -0.055,            // Hard stop at -5.5% relative loss (always > 2.7x maxRelativeSpread)
    stopLossAbs: 0.032,             // Or -3.2c absolute drop
    maxHoldMs: 30 * 3600_000,       // Time stop at 30 hours
    orderTtlMs: 20 * 60_000,
    cooldownMs: 6 * 3600_000,
    maxConcurrentPositions: 3,
  },

  // Sleeve 3: Cross-Outcome Parity Scanner (YES.ask + NO.ask < par)
  parityArb: {
    enabled: true,
    maxCombinedAsk: 0.992,          // At least 80 bps locked-in parity edge
    maxDteDays: 5.0,                // Settles inside race window
    minDepth5Usd: 3000,
    maxLegFrac: 0.022,
  },

  // Calm pacing backstop to guarantee window_fills >= 10 without overtrading
  pacing: {
    targetMinFills: 12,
    microRebalanceNotionalUsd: 600, // Only on 0.001-spread books (costs <= $0.60)
    maxSpreadForMicro: 0.0012,
    hoursBeforeDeadlineUrgent: 36,
    minSpacingMs: 3 * 3600_000,     // At most 1 pacing adjustment per 3 hours
  },
});

/**
 * Classifies a prediction market contract into a thematic correlation cluster
 * so correlated outcomes (e.g., multiple Cuba or BTC threshold markets) share one risk cap.
 */
export function classifyCluster(symbol, question = '', eventId = '') {
  const text = `${symbol} ${question} ${eventId}`.toLowerCase();
  if (/\bcuba\b|diaz.?canel|castro|havana/.test(text)) return 'cuba';
  if (/\biran\b|\bisrael\b|tehran|middle.?east|ceasefire.*iran|iran.*ceasefire/.test(text)) return 'iran_israel';
  if (/\bbitcoin\b|\bbtc\b|crypto|hyperliquid|\beth\b|ethereum|solana/.test(text)) return 'crypto';
  if (/\brussia\b|\bukraine\b|\bputin\b|zelensky/.test(text)) return 'russia_ukraine';
  if (/\bchina\b|\btaiwan\b|xi.?jinping/.test(text)) return 'china_taiwan';
  if (/\bvenezuela\b|maduro/.test(text)) return 'venezuela';
  if (/\bfed\b|interest.?rate|fomc|rate.?cut|bps/.test(text)) return 'fed_rates';
  if (/\bfrench\b|\bfrance\b|macron|attal|lisnard|hollande|melenchon|bouamrane/.test(text)) return 'france_politics';
  if (/\b2028\b|presidential|democratic.*nomination|republican.*nomination|rubio|ossoff|buttigieg|hegseth|gallego|murphy|scott|fain|trump/.test(text)) return 'us_politics';
  if (/\bai.?model\b|\bxai\b|openai|anthropic|google.*ai|gemini|claude/.test(text)) return 'ai_models';
  if (/\bmovie\b|grossing|spider.?man|avengers|wuthering|box.?office/.test(text)) return 'movies';
  if (/\bnba\b|finals|barcelona|\blal\b|football|soccer|champions|nfl|mlb/.test(text)) return 'sports';
  if (/\bornn\b|h200|b300|rental.?price|gpu/.test(text)) return 'gpu_rental';
  if (/clarity.?act|congress|bill|veto|law|senate/.test(text)) return 'us_legislation';
  if (/houthi|yemen|taiz/.test(text)) return 'yemen';
  if (/bangladesh|hasina/.test(text)) return 'bangladesh';
  return `event:${eventId || symbol.slice(0, 20)}`;
}

export function loadRuntimeEnv(env = process.env) {
  const baseUrl = (env.PREDICTED_API_URL || env.CT_API_URL || 'https://api.predicted.gg').trim().replace(/\/+$/, '');
  const apiKey = (env.CT_API_KEY || '').trim();
  const commit8 = (env.RACE_COMMIT8 || '').trim().toLowerCase();
  const pollIntervalSec = Math.max(15, Math.min(300, Number(env.POLL_INTERVAL_SEC) || 60));
  const dryRun = env.DRY_RUN === '1' || env.DRY_RUN === 'true';
  const once = env.ONCE === '1' || env.ONCE === 'true';
  const stateFile = (env.STATE_FILE || '').trim() || '';
  const stopAfterUtc = (env.STOP_AFTER_UTC || '2027-01-03T00:05:00Z').trim();
  return {
    baseUrl,
    apiKey,
    commit8,
    pollIntervalSec,
    dryRun,
    once,
    stateFile,
    stopAfterUtc,
  };
}
