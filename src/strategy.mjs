// Core multi-sleeve prediction market decision engine optimized for MPPM(gamma=10).
// Pure decision function: takes account, live positions, open orders, market snapshots, and state,
// and emits deterministic, compliance-ready actions (cancels, exits, and entries).

import { DEFAULT_STRATEGY_CONFIG, RACE_DEADLINE_UTC } from './config.mjs';
import { computeCrraWeight } from './metrics.mjs';
import { floorQtyToIncrement, roundPriceToIncrement } from './predicted-client.mjs';

/**
 * Computes current gross exposure and per-cluster exposure from live positions + resting buy orders.
 */
function computeExposureMaps(positions, openOrders, snapshots, equity) {
  let grossUsd = 0;
  const clusterUsd = new Map();
  const clusterCount = new Map();
  const heldEvents = new Set();
  const openBuySymbols = new Set();
  const openSellSymbols = new Set();

  for (const [sym, pos] of positions.entries()) {
    if (pos.qty <= 0) continue;
    const snap = snapshots.get(sym);
    const mark = snap?.book?.bid ?? pos.markPrice ?? pos.avgCost;
    const val = pos.qty * mark;
    grossUsd += val;
    const cluster = snap?.cluster ?? `sym:${sym}`;
    clusterUsd.set(cluster, (clusterUsd.get(cluster) || 0) + val);
    clusterCount.set(cluster, (clusterCount.get(cluster) || 0) + 1);
    if (snap?.eventId) heldEvents.add(snap.eventId);
  }

  for (const o of openOrders) {
    if (o.asset_class !== 'prediction') continue;
    if (o.side === 'buy') {
      openBuySymbols.add(o.symbol);
      const estUsd = o.notional ? Number(o.notional) : Number(o.qty || 0) * Number(o.limit_price || 0.5);
      if (Number.isFinite(estUsd) && estUsd > 0) {
        grossUsd += estUsd;
        const snap = snapshots.get(o.symbol);
        const cluster = snap?.cluster ?? `sym:${o.symbol}`;
        clusterUsd.set(cluster, (clusterUsd.get(cluster) || 0) + estUsd);
        clusterCount.set(cluster, (clusterCount.get(cluster) || 0) + 1);
        if (snap?.eventId) heldEvents.add(snap.eventId);
      }
    } else if (o.side === 'sell') {
      openSellSymbols.add(o.symbol);
    }
  }

  return {
    grossFrac: equity > 0 ? grossUsd / equity : 1,
    grossUsd,
    clusterUsd,
    clusterCount,
    heldEvents,
    openBuySymbols,
    openSellSymbols,
  };
}

/**
 * Scores a short-DTE calibration carry candidate (Sleeve 1).
 * Returns null if any liquidity, spread, stability, or yield gate fails.
 */
export function evaluateCarryCandidate(snap, cfg = DEFAULT_STRATEGY_CONFIG, raceDeadlineMs = Date.parse(RACE_DEADLINE_UTC)) {
  const c = cfg.carry;
  if (!c.enabled) return null;
  if (!snap || !snap.tradable || snap.closeOnly || snap.resolutionStatus !== 'open' || !snap.acceptingOrders) {
    return null;
  }
  const { book, stats, dteDays } = snap;
  if (!book || !stats) return null;
  if (!(dteDays >= c.minDteDays && dteDays <= c.maxDteDays)) return null;
  if (!(book.ask >= c.minAsk && book.ask <= c.maxAsk)) return null;
  if (book.spread > c.maxSpread) return null;
  if (book.bidDepth5 < c.minBidDepth5Usd || book.askDepth5 < c.minAskDepth5Usd) return null;
  if (snap.volume24hr < c.minVolume24hUsd) return null;

  // Stability & anti-falling-knife filters
  if (stats.hourlyStd > c.maxHourlyStd) return null;
  if (stats.chg24h < c.minChg24h || stats.chg1h < c.minChg1h) return null;

  // Choose passive vs tight marketable entry price
  const inc = Number(snap.priceIncrement) || 0.001;
  const crossAsk = book.spread <= Math.max(c.passiveSpreadThreshold, inc * 1.1);
  const rawEntryPrice = crossAsk
    ? book.ask
    : Math.min(book.ask - inc, book.bid + inc);
  const limitPrice = Number(roundPriceToIncrement(rawEntryPrice, snap.priceIncrement, 'floor'));
  if (!(limitPrice > 0 && limitPrice < 1)) return null;

  const ytm = (1 - limitPrice) / limitPrice;
  const annualizedYield = ytm * (365 / Math.max(0.5, dteDays));
  if (annualizedYield < c.minAnnualizedYield) return null;
  if (ytm < book.spread * c.minYieldToSpreadRatio) return null;

  // Risk-adjusted CRRA-10 score: strongly prioritize contracts settling inside the race window
  const settlesInWindow =
    snap.endDateMs !== null &&
    snap.endDateMs !== undefined &&
    snap.endDateMs <= raceDeadlineMs - c.preferInWindowHoursBeforeDeadline * 3600_000;
  // Post-deadline contracts only earn partial convergence before deadline -> require 1-tick spread
  if (!settlesInWindow && (book.spread > 0.0015 || limitPrice > 0.995)) {
    return null;
  }
  const windowMult = settlesInWindow ? 2.6 : 0.45;
  const riskPenalty = 1 + stats.hourlyStd * 35 + (1 - limitPrice) * 14 + book.spread * 60;
  const depthBoost = Math.min(1.5, Math.log10(Math.max(1000, Math.min(book.bidDepth5, book.askDepth5))) / 3.5);
  const score = (annualizedYield * depthBoost * windowMult) / riskPenalty;

  return {
    sleeve: 'convergence_carry',
    symbol: snap.symbol,
    cluster: snap.cluster,
    eventId: snap.eventId,
    limitPrice,
    crossAsk,
    settlesInWindow,
    ytm,
    annualizedYield,
    score,
    snap,
  };
}

/**
 * Scores a microstructure mean-reversion candidate (Sleeve 2).
 */
export function evaluateMeanReversionCandidate(snap, cfg = DEFAULT_STRATEGY_CONFIG) {
  const m = cfg.meanReversion;
  if (!m.enabled) return null;
  if (!snap || !snap.tradable || snap.closeOnly || snap.resolutionStatus !== 'open' || !snap.acceptingOrders) {
    return null;
  }
  const { book, stats, dteDays } = snap;
  if (!book || !stats || stats.samplesHourly < 12) return null;
  if (dteDays < m.minDteDays) return null;
  if (!(book.mid >= m.minPrice && book.mid <= m.maxPrice)) return null;
  if (book.spread > m.maxSpread) return null;
  const relSpread = book.spread / Math.max(0.01, book.ask);
  if (relSpread > m.maxRelativeSpread) return null;
  if (book.bidDepth5 < m.minBidDepth5Usd || book.askDepth5 < m.minAskDepth5Usd) return null;
  if (snap.volume24hr < m.minVolume24hUsd) return null;

  if (stats.zScore > m.entryZScore) return null;
  if (book.obi < m.minObi) return null;
  if (Math.abs(stats.drift7d) > m.maxDrift7dAbs) return null;

  const inc = Number(snap.priceIncrement) || 0.001;
  const crossAsk = book.spread <= Math.max(0.002, inc * 1.1);
  const rawEntryPrice = crossAsk
    ? book.ask
    : Math.min(book.ask - inc, book.bid + inc);
  const limitPrice = Number(roundPriceToIncrement(rawEntryPrice, snap.priceIncrement, 'floor'));
  const expectedEdge = stats.fair - limitPrice;
  if (expectedEdge < Math.max(m.minEdgeAbs, book.spread * m.minEdgeOverSpreadMult)) {
    return null;
  }

  const score = (expectedEdge / Math.max(0.004, stats.levelStd)) * (1 + Math.max(0, book.obi) * 0.5);
  return {
    sleeve: 'mean_reversion',
    symbol: snap.symbol,
    cluster: snap.cluster,
    eventId: snap.eventId,
    limitPrice,
    crossAsk,
    expectedEdge,
    score,
    snap,
  };
}

/**
 * Decides whether a held position should be exited (profit lock, trailing stop, hard stop,
 * time stop, resolution dispute protection, or daily drawdown de-risk).
 */
export function evaluatePositionExit({ pos, tracked, snap, dailyRet, cfg, nowMs }) {
  const bid = snap?.book?.bid ?? pos.markPrice ?? pos.avgCost;
  const entry = tracked?.entryPrice ?? pos.avgCost;
  const peakBid = Math.max(tracked?.peakBid ?? entry, bid);
  const sleeve = tracked?.sleeve ?? 'convergence_carry';
  const heldMs = Math.max(0, nowMs - (tracked?.openedAtMs ?? nowMs));

  // 1. Disputed / proposed resolution protection: exit immediately if mark is below 0.92
  if (snap && (snap.resolutionStatus === 'proposed' || snap.resolutionStatus === 'disputed')) {
    if (bid < 0.92) {
      return { action: 'exit', type: 'market', reason: `resolution_${snap.resolutionStatus}_guard`, bid };
    }
    return null;
  }

  if (sleeve === 'parity_arb') {
    // Hold paired arbitrage through resolution unless both legs can exit above par
    return null;
  }

  if (sleeve === 'convergence_carry') {
    const c = cfg.carry;
    const initialDiscount = Math.max(0.001, 1 - entry);
    const gainAbs = bid - entry;
    const remainToPar = Math.max(0, 1 - bid);

    // Early profit lock once bid hits 0.999 or captures >= 85% of discount with <= 15 bps left
    if (bid >= c.earlyLockBid || (gainAbs >= initialDiscount * c.earlyLockCaptureFrac && remainToPar <= c.earlyLockMaxRemain && gainAbs > 0)) {
      return { action: 'exit', type: 'limit', limitPrice: bid, reason: 'carry_early_profit_lock', bid };
    }

    // Strict noise-filtered hard stop-loss to protect MPPM(gamma=10) left tail without bid-ask whipsaw
    const maxAllowedDrop = Math.min(
      c.stopDropCap,
      Math.max(c.stopDropFloor, initialDiscount * c.stopDropDiscountMult),
    );
    if (entry - bid >= maxAllowedDrop) {
      return { action: 'exit', type: 'market', reason: 'carry_hard_stop', bid };
    }
    return null;
  }

  // Sleeve 2: mean_reversion
  const m = cfg.meanReversion;
  const retPct = entry > 0 ? (bid - entry) / entry : 0;
  const peakRetPct = entry > 0 ? (peakBid - entry) / entry : 0;

  // Portfolio daily loss de-risk closes volatile MR positions first
  if (dailyRet <= cfg.dailyLossDeriskFrac) {
    return { action: 'exit', type: 'market', reason: 'daily_derisk_flatten', bid };
  }

  // Hard stop-loss
  if (retPct <= m.stopLossPct || entry - bid >= m.stopLossAbs) {
    return { action: 'exit', type: 'market', reason: 'mr_hard_stop', bid };
  }

  // Trailing profit ratchet (tighter if UTC day is already green)
  const giveback = dailyRet >= cfg.dailyProfitRatchetFrac ? m.trailGivebackPct * 0.6 : m.trailGivebackPct;
  if (peakRetPct >= m.trailActivatePct && peakRetPct - retPct >= giveback) {
    return { action: 'exit', type: 'market', reason: 'mr_trailing_profit_ratchet', bid };
  }

  // Target mean reversion reached
  const stats = snap?.stats;
  if (stats && bid >= stats.fair - Math.abs(m.takeProfitZ) * stats.levelStd && bid - entry >= m.minProfitNetAbs) {
    return { action: 'exit', type: 'limit', limitPrice: bid, reason: 'mr_mean_reverted_tp', bid };
  }

  // Time stop
  if (heldMs >= m.maxHoldMs) {
    return { action: 'exit', type: 'market', reason: 'mr_time_stop', bid };
  }

  return null;
}

/**
 * Main pure evaluation step: generates cancels, exits, parity trades, carry entries,
 * mean-reversion entries, and optional calm fill-pacing actions.
 */
export function evaluateStrategy({
  equity,
  cash,
  positions,
  openOrders,
  snapshots,
  pairsBySlug,
  windowFills,
  state,
  cfg = DEFAULT_STRATEGY_CONFIG,
  nowMs = Date.now(),
  raceDeadlineMs = Date.parse(RACE_DEADLINE_UTC),
}) {
  const actions = {
    cancels: [],
    exits: [],
    entries: [],
    diagnostics: {},
  };

  if (!(equity > 0)) return actions;

  const dayOpen = state.utcDayOpenEquity > 0 ? state.utcDayOpenEquity : equity;
  const dailyRet = (equity - dayOpen) / dayOpen;
  const peakEq = state.peakEquity > 0 ? state.peakEquity : equity;
  const peakDd = (equity - peakEq) / peakEq;

  const dailyHalted = dailyRet <= cfg.dailyLossHaltFrac;
  let sizeScale = 1.0;
  if (dailyRet >= cfg.dailyProfitRatchetFrac) sizeScale *= 0.5;
  if (peakDd <= cfg.peakDrawdownThrottleFrac) sizeScale *= 0.5;

  // 1. Cancel stale resting limit orders beyond TTL or whose market drifted away
  const activeOpenOrders = [];
  for (const o of openOrders) {
    if (o.asset_class !== 'prediction') continue;
    const createdMs = Date.parse(o.accepted_at || '') || state.pendingOrders[o.id]?.createdAtMs || nowMs;
    const ageMs = nowMs - createdMs;
    const ttl = cfg.carry.orderTtlMs;
    const snap = snapshots.get(o.symbol);
    const stale = ageMs >= ttl;
    const driftedAway =
      o.side === 'buy' &&
      o.type === 'limit' &&
      snap?.book &&
      snap.book.bid - Number(o.limit_price) >= Math.max(0.008, snap.book.spread * 2);
    const resolutionBlocked =
      o.side === 'buy' && snap && snap.resolutionStatus !== 'open';
    if (stale || driftedAway || resolutionBlocked || (dailyHalted && o.side === 'buy')) {
      actions.cancels.push({
        orderId: o.id,
        symbol: o.symbol,
        reason: resolutionBlocked
          ? 'resolution_not_open'
          : dailyHalted
            ? 'daily_loss_halt'
            : driftedAway
              ? 'price_drifted'
              : 'order_ttl_expired',
      });
    } else {
      activeOpenOrders.push(o);
    }
  }

  const exp = computeExposureMaps(positions, activeOpenOrders, snapshots, equity);

  // 2. Evaluate exits on all held prediction positions
  for (const [sym, pos] of positions.entries()) {
    if (pos.qty <= 0 || exp.openSellSymbols.has(sym)) continue;
    const snap = snapshots.get(sym);
    const tracked = state.positions[sym];
    const decision = evaluatePositionExit({ pos, tracked, snap, dailyRet, cfg, nowMs });
    if (decision) {
      const inc = snap?.priceIncrement ?? '0.001';
      actions.exits.push({
        symbol: sym,
        qtyText: pos.qtyText,
        qty: pos.qty,
        type: decision.type,
        limitPrice:
          decision.type === 'limit'
            ? roundPriceToIncrement(decision.limitPrice, inc, 'floor')
            : undefined,
        reason: decision.reason,
        sleeve: tracked?.sleeve ?? 'unknown',
      });
    }
  }

  actions.diagnostics = {
    equity,
    cash,
    dailyRet,
    peakDd,
    dailyHalted,
    sizeScale,
    grossFrac: exp.grossFrac,
    openPositions: positions.size,
    openOrders: activeOpenOrders.length,
    windowFills,
  };

  if (dailyHalted) return actions;

  // Helper to check if a symbol/cluster can accept a new entry
  let remainingGrossUsd = Math.max(0, cfg.maxGrossExposureFrac * equity - exp.grossUsd);
  let remainingCashUsd = Math.max(0, cash - equity * 0.15); // Keep >= 15% liquid cash buffer
  let projectedPositions = positions.size;
  let projectedOpenOrders = activeOpenOrders.length;

  const canAllocate = (snap, desiredNotional, allowSameEvent = false) => {
    if (projectedPositions >= cfg.maxOpenPositions) return 0;
    if (projectedOpenOrders >= cfg.maxOpenOrders) return 0;
    if (positions.has(snap.symbol) || exp.openBuySymbols.has(snap.symbol)) return 0;
    if (!allowSameEvent && exp.heldEvents.has(snap.eventId)) return 0;
    const cd = state.cooldowns[snap.symbol] || 0;
    if (cd > nowMs) return 0;

    const clusterUsed = exp.clusterUsd.get(snap.cluster) || 0;
    const clusterCnt = exp.clusterCount.get(snap.cluster) || 0;
    if (clusterCnt >= (cfg.maxContractsPerCluster ?? 2)) return 0;
    const clusterRoom = Math.max(0, cfg.maxClusterExposureFrac * equity - clusterUsed);
    const depthCap = Math.min(snap.book.bidDepth5, snap.book.askDepth5) * cfg.maxDepthUsageFrac;
    const hardSingleCap = cfg.maxSingleContractFrac * equity;

    const capped = Math.min(
      desiredNotional * sizeScale,
      hardSingleCap,
      clusterRoom,
      remainingGrossUsd,
      remainingCashUsd,
      depthCap,
    );
    return capped >= cfg.minOrderNotionalUsd ? capped : 0;
  };

  const commitAllocation = (snap, notional, sleeve, limitPrice, reason, orderType = 'limit') => {
    const qtyStr = floorQtyToIncrement(notional / limitPrice, snap.qtyIncrement);
    const qtyNum = Number(qtyStr);
    if (qtyNum < snap.minQty) return false;
    const actualNotional = qtyNum * limitPrice;
    if (actualNotional < cfg.minOrderNotionalUsd) return false;

    actions.entries.push({
      symbol: snap.symbol,
      sleeve,
      type: orderType,
      qty: qtyStr,
      limitPrice: roundPriceToIncrement(limitPrice, snap.priceIncrement, 'floor'),
      estNotionalUsd: actualNotional,
      reason,
      cluster: snap.cluster,
    });

    remainingGrossUsd = Math.max(0, remainingGrossUsd - actualNotional);
    remainingCashUsd = Math.max(0, remainingCashUsd - actualNotional);
    exp.clusterUsd.set(snap.cluster, (exp.clusterUsd.get(snap.cluster) || 0) + actualNotional);
    exp.clusterCount.set(snap.cluster, (exp.clusterCount.get(snap.cluster) || 0) + 1);
    exp.heldEvents.add(snap.eventId);
    exp.openBuySymbols.add(snap.symbol);
    projectedPositions += 1;
    projectedOpenOrders += 1;
    return true;
  };

  // 3. Sleeve 3: Cross-Outcome Parity Arbitrage (YES.ask + NO.ask < 0.992)
  if (cfg.parityArb.enabled && pairsBySlug) {
    for (const pair of pairsBySlug.values()) {
      const y = pair.yes ? snapshots.get(pair.yes.symbol) : null;
      const n = pair.no ? snapshots.get(pair.no.symbol) : null;
      if (!y || !n) continue;
      if (!y.tradable || !n.tradable || y.resolutionStatus !== 'open' || n.resolutionStatus !== 'open') continue;
      if (y.dteDays > cfg.parityArb.maxDteDays || y.dteDays < 0.25) continue;
      const combinedAsk = y.book.ask + n.book.ask;
      if (combinedAsk > cfg.parityArb.maxCombinedAsk) continue;
      if (y.book.askDepth5 < cfg.parityArb.minDepth5Usd || n.book.askDepth5 < cfg.parityArb.minDepth5Usd) continue;
      if (positions.has(y.symbol) || positions.has(n.symbol)) continue;

      const legBudget = Math.min(
        cfg.parityArb.maxLegFrac * equity * sizeScale,
        remainingGrossUsd / 2,
        remainingCashUsd / 2,
        Math.min(y.book.askDepth5, n.book.askDepth5) * cfg.maxDepthUsageFrac,
      );
      if (legBudget < cfg.minOrderNotionalUsd) continue;
      const matchedQty = floorQtyToIncrement((legBudget * 2) / combinedAsk, y.qtyIncrement);
      if (Number(matchedQty) < Math.max(y.minQty, n.minQty)) continue;

      // Submit equal contract counts on both YES and NO
      commitAllocation(y, Number(matchedQty) * y.book.ask, 'parity_arb', y.book.ask, `parity_sum=${combinedAsk.toFixed(4)}`);
      commitAllocation(n, Number(matchedQty) * n.book.ask, 'parity_arb', n.book.ask, `parity_sum=${combinedAsk.toFixed(4)}`);
    }
  }

  // 4. Sleeve 1: Short-DTE Calibration Carry
  const carryCandidates = [];
  for (const snap of snapshots.values()) {
    const cand = evaluateCarryCandidate(snap, cfg, raceDeadlineMs);
    if (cand) carryCandidates.push(cand);
  }
  carryCandidates.sort((a, b) => b.score - a.score);

  for (const cand of carryCandidates) {
    // Tiered cap: low-yield ultra-high-price contracts (> 0.9965) and post-deadline contracts
    // use tighter caps to preserve fill count and diversification without bloating tail skew.
    let tierMaxWeight =
      cand.limitPrice > (cfg.carry.ultraSafePriceFloor ?? 0.9965)
        ? Math.min(cfg.carry.maxPosFrac, cfg.carry.ultraSafeCapFrac ?? 0.014)
        : cfg.carry.maxPosFrac;
    if (!cand.settlesInWindow) {
      tierMaxWeight = Math.min(tierMaxWeight, 0.012);
    }
    const w = computeCrraWeight({
      price: cand.limitPrice,
      hourlyStd: cand.snap.stats.hourlyStd,
      targetRisk: cfg.carry.targetRiskPerPos,
      minWeight: cfg.carry.minPosFrac,
      maxWeight: tierMaxWeight,
      jumpFactor: 0.38,
    });
    const alloc = canAllocate(cand.snap, w * equity);
    if (alloc > 0) {
      commitAllocation(
        cand.snap,
        alloc,
        'convergence_carry',
        cand.limitPrice,
        `carry ytm=${(cand.ytm * 100).toFixed(2)}% ann=${(cand.annualizedYield * 100).toFixed(0)}%`,
      );
    }
  }

  // 5. Sleeve 2: Microstructure Mean-Reversion (longer-dated deep books)
  let currentMrCount = 0;
  for (const [sym] of positions.entries()) {
    if (state.positions[sym]?.sleeve === 'mean_reversion') currentMrCount += 1;
  }
  const mrCandidates = [];
  for (const snap of snapshots.values()) {
    const cand = evaluateMeanReversionCandidate(snap, cfg);
    if (cand) mrCandidates.push(cand);
  }
  mrCandidates.sort((a, b) => b.score - a.score);

  for (const cand of mrCandidates) {
    if (currentMrCount >= cfg.meanReversion.maxConcurrentPositions) break;
    const w = computeCrraWeight({
      price: cand.limitPrice,
      hourlyStd: cand.snap.stats.hourlyStd,
      targetRisk: cfg.meanReversion.targetRiskPerPos,
      minWeight: cfg.meanReversion.minPosFrac,
      maxWeight: cfg.meanReversion.maxPosFrac,
      jumpFactor: 0.14,
    });
    const alloc = canAllocate(cand.snap, w * equity);
    if (alloc > 0) {
      const ok = commitAllocation(
        cand.snap,
        alloc,
        'mean_reversion',
        cand.limitPrice,
        `mr z=${cand.snap.stats.zScore.toFixed(2)} edge=${(cand.expectedEdge * 100).toFixed(2)}c`,
      );
      if (ok) currentMrCount += 1;
    }
  }

  // 6. Calm Fill-Pacing Backstop (only if approaching deadline with < targetMinFills)
  const hoursToDeadline = (raceDeadlineMs - nowMs) / 3600_000;
  if (
    windowFills < cfg.pacing.targetMinFills &&
    hoursToDeadline <= cfg.pacing.hoursBeforeDeadlineUrgent &&
    hoursToDeadline > 0.5 &&
    actions.entries.length === 0 &&
    actions.exits.length === 0 &&
    nowMs - (state.lastPacingTradeMs || 0) >= cfg.pacing.minSpacingMs
  ) {
    // Pick the tightest 0.001-spread, deepest liquid contract not already held (or gently add to a top carry holding)
    const ultraTight = [...snapshots.values()]
      .filter(
        (s) =>
          s.tradable &&
          !s.closeOnly &&
          s.resolutionStatus === 'open' &&
          s.book.spread <= cfg.pacing.maxSpreadForMicro &&
          s.book.bidDepth5 >= 10_000 &&
          s.book.askDepth5 >= 10_000 &&
          s.book.ask >= 0.96 &&
          s.book.ask <= 0.9985,
      )
      .sort((a, b) => b.book.bidDepth5 - a.book.bidDepth5);

    for (const snap of ultraTight) {
      const alloc = canAllocate(snap, cfg.pacing.microRebalanceNotionalUsd);
      if (alloc > 0) {
        commitAllocation(snap, alloc, 'convergence_carry', snap.book.ask, 'pacing_backstop_ultra_tight');
        break;
      }
    }
  }

  return actions;
}
