// Atomic state persistence outside the repository: order sequence, UTC daily equity anchors,
// per-position sleeve tracking, peak bids for trailing stops, and symbol cooldowns.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function utcDayKey(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function createInitialState(nowMs = Date.now()) {
  return {
    version: 1,
    seq: Math.floor(nowMs / 1000),
    peakEquity: 0,
    utcDay: utcDayKey(nowMs),
    utcDayOpenEquity: 0,
    dailyHaltUntilDay: null,
    lastPacingTradeMs: 0,
    positions: {},  // symbol -> { sleeve, entryPrice, peakBid, openedAtMs, initialDiscount }
    cooldowns: {},  // symbol -> expireAtMs
    pendingOrders: {}, // orderId -> { symbol, sleeve, side, limitPrice, createdAtMs }
  };
}

export function loadState(filePath, nowMs = Date.now()) {
  if (!filePath) return createInitialState(nowMs);
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      ...createInitialState(nowMs),
      ...parsed,
      positions: parsed?.positions && typeof parsed.positions === 'object' ? parsed.positions : {},
      cooldowns: parsed?.cooldowns && typeof parsed.cooldowns === 'object' ? parsed.cooldowns : {},
      pendingOrders: parsed?.pendingOrders && typeof parsed.pendingOrders === 'object' ? parsed.pendingOrders : {},
    };
  } catch {
    return createInitialState(nowMs);
  }
}

export function saveStateAtomic(filePath, state) {
  if (!filePath) return;
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

/**
 * Synchronizes monotonic order sequence against both persisted state and live /v1/orders
 * so client_order_id never collides after restarts or crash recovery.
 */
export function syncSequenceFromOrders(state, orders, commit8, nowMs = Date.now()) {
  const prefix = `mf1.${commit8}.`;
  let maxSeq = Math.max(Number(state.seq) || 0, Math.floor(nowMs / 1000));
  for (const o of orders ?? []) {
    const cid = String(o?.client_order_id || '');
    if (cid.startsWith(prefix)) {
      const n = Number(cid.slice(prefix.length));
      if (Number.isSafeInteger(n) && n > maxSeq) {
        maxSeq = n;
      }
    }
  }
  state.seq = maxSeq;
  return maxSeq;
}

export function nextClientOrderId(state, commit8) {
  state.seq = (Number(state.seq) || Math.floor(Date.now() / 1000)) + 1;
  return `mf1.${commit8}.${state.seq}`;
}

/**
 * Updates UTC-day equity anchor and peak equity watermark for daily circuit breakers.
 */
export function updateEquityWatermarks(state, equity, nowMs = Date.now()) {
  if (!Number.isFinite(equity) || equity <= 0) return;
  const today = utcDayKey(nowMs);
  if (state.utcDay !== today || !(state.utcDayOpenEquity > 0)) {
    state.utcDay = today;
    state.utcDayOpenEquity = equity;
  }
  if (!(state.peakEquity > 0) || equity > state.peakEquity) {
    state.peakEquity = equity;
  }
}

/**
 * Reconciles tracked position metadata against live predicted.gg positions.
 * Prunes closed/settled symbols and records any newly filled position metadata.
 */
export function reconcileTrackedPositions(state, livePositionsMap, snapshots, nowMs = Date.now()) {
  // Prune positions that are no longer held
  for (const sym of Object.keys(state.positions)) {
    const live = livePositionsMap.get(sym);
    if (!live || live.qty <= 0) {
      delete state.positions[sym];
    }
  }

  // Ensure every live position has tracking metadata (using true unit avg_cost, NEVER cost_basis)
  for (const [sym, live] of livePositionsMap.entries()) {
    if (live.qty <= 0) continue;
    const snap = snapshots.get(sym);
    const bid = snap?.book?.bid ?? live.markPrice ?? live.avgCost;
    if (!state.positions[sym]) {
      const inferredSleeve = live.avgCost >= 0.93 && (snap?.dteDays ?? 99) <= 12 ? 'convergence_carry' : 'mean_reversion';
      state.positions[sym] = {
        sleeve: inferredSleeve,
        entryPrice: live.avgCost,
        peakBid: Math.max(bid, live.avgCost),
        openedAtMs: live.openedAtMs || nowMs,
        initialDiscount: Math.max(0.001, 1 - live.avgCost),
      };
    } else {
      state.positions[sym].entryPrice = live.avgCost;
      if (Number.isFinite(bid) && bid > (state.positions[sym].peakBid || 0)) {
        state.positions[sym].peakBid = bid;
      }
    }
  }
}
