import assert from 'node:assert/strict';
import test from 'node:test';
import { computeBindNonce } from '../src/bind.mjs';
import { classifyCluster, DEFAULT_STRATEGY_CONFIG } from '../src/config.mjs';
import { computeCrraWeight, computeMaxDrawdown, computeMppm, computePriceStats } from '../src/metrics.mjs';
import {
  assertRaceOrderCompliance,
  floorQtyToIncrement,
  roundPriceToIncrement,
} from '../src/predicted-client.mjs';
import { createInitialState, syncSequenceFromOrders, updateEquityWatermarks } from '../src/state-store.mjs';
import { evaluatePositionExit, evaluateStrategy } from '../src/strategy.mjs';

test('computeBindNonce matches deterministic 44-char RFC 4648 base32 spec', () => {
  const n1 = computeBindNonce('predicted-predictions-week-01', 'acct-123', 'agt_64bihhchnevoqac7hjoceyile4');
  const n2 = computeBindNonce('predicted-predictions-week-01', 'acct-123', 'agt_64bihhchnevoqac7hjoceyile4');
  assert.equal(n1, n2);
  assert.match(n1, /^mf1:[a-z2-7]{40}$/);
  assert.equal(n1.length, 44);
});

test('computeMppm matches flat cash par, positive carry, variance penalty, and ruin floor', () => {
  const flatSplits = [
    { return: '0', rf: '0.00011726', close_equity: '100000' },
    { return: '0', rf: '0.00011726', close_equity: '100000' },
  ];
  const flatMppm = computeMppm(flatSplits, 10);
  assert.ok(Math.abs(flatMppm - -0.0428) < 0.001, `expected ~-0.0428, got ${flatMppm}`);

  const steadySplits = Array.from({ length: 8 }, () => ({
    return: '0.0010',
    rf: '0.00011726',
    close_equity: '100800',
  }));
  const noisySplits = [
    { return: '0.025', rf: '0.00011726', close_equity: '102500' },
    { return: '-0.023', rf: '0.00011726', close_equity: '100142' },
    { return: '0.025', rf: '0.00011726', close_equity: '102646' },
    { return: '-0.023', rf: '0.00011726', close_equity: '100285' },
    { return: '0.025', rf: '0.00011726', close_equity: '102792' },
    { return: '-0.023', rf: '0.00011726', close_equity: '100428' },
    { return: '0.025', rf: '0.00011726', close_equity: '102938' },
    { return: '-0.023', rf: '0.00011726', close_equity: '100571' },
  ];
  const steadyMppm = computeMppm(steadySplits, 10);
  const noisyMppm = computeMppm(noisySplits, 10);
  assert.ok(steadyMppm > 0.30, `steady carry should score high MPPM: ${steadyMppm}`);
  assert.ok(steadyMppm > noisyMppm, 'gamma=10 must penalize noisy swings heavily');

  // Liquidation or ruin split always hits explicit -100 floor
  assert.equal(computeMppm(steadySplits, 10, 1), -100);
  assert.equal(computeMppm([{ return: '-1.0', rf: '0.0001', close_equity: '0' }], 10, 0), -100);
});

test('computeMaxDrawdown computes exact peak-to-trough drop', () => {
  assert.equal(computeMaxDrawdown([100, 105, 102, 108, 101]), (108 - 101) / 108);
});

test('assertRaceOrderCompliance blocks non-prediction, non-polymarket, or untagged orders', () => {
  const validOrder = {
    client_order_id: 'mf1.a1b2c3d4.42',
    symbol: 'TEST_MARKET_NO.POLYMARKET',
    asset_class: 'prediction',
    side: 'buy',
    type: 'limit',
    qty: '100.00',
    limit_price: '0.985',
    time_in_force: 'gtc',
  };
  assert.doesNotThrow(() => assertRaceOrderCompliance(validOrder, 100_000));

  assert.throws(
    () => assertRaceOrderCompliance({ ...validOrder, asset_class: 'crypto', symbol: 'BTC-USD' }, 100_000),
    /Compliance violation/,
  );
  assert.throws(
    () => assertRaceOrderCompliance({ ...validOrder, client_order_id: 'bad-tag-1' }, 100_000),
    /Compliance violation/,
  );
  assert.throws(
    () => assertRaceOrderCompliance({ ...validOrder, limit_price: '1.000' }, 100_000),
    /Invalid binary limit_price/,
  );
});

test('roundPriceToIncrement and floorQtyToIncrement snap cleanly to venue increments', () => {
  assert.equal(roundPriceToIncrement(0.9847, '0.001', 'floor'), '0.984');
  assert.equal(roundPriceToIncrement(0.9999, '0.01', 'nearest'), '0.99');
  assert.equal(floorQtyToIncrement(123.459, '0.01'), '123.45');
});

test('classifyCluster groups correlated geopolitical and crypto contracts together', () => {
  assert.equal(classifyCluster('WILL_THE_US_INVADE_CUBA_IN_2026_NO.POLYMARKET', 'Will the US invade Cuba?'), 'cuba');
  assert.equal(classifyCluster('MIGUEL_DAZ_CANEL_OUT_NO.POLYMARKET', 'Miguel Diaz-Canel out'), 'cuba');
  assert.equal(classifyCluster('WILL_BITCOIN_DIP_TO_40000_NO.POLYMARKET', 'Bitcoin dip to $40k'), 'crypto');
  assert.equal(classifyCluster('CLARITY_ACT_NO.POLYMARKET', 'Clarity Act signed into law'), 'us_legislation');
});

test('CRRA-10 weight scales down monotonically as binary tail risk increases', () => {
  const safeW = computeCrraWeight({ price: 0.995, hourlyStd: 0.001, targetRisk: 0.00115, minWeight: 0.007, maxWeight: 0.028 });
  const riskierW = computeCrraWeight({ price: 0.945, hourlyStd: 0.008, targetRisk: 0.00115, minWeight: 0.007, maxWeight: 0.028 });
  assert.ok(safeW > riskierW, `expected safer contract weight ${safeW} > riskier ${riskierW}`);
});

test('daily drawdown circuit breaker halts new entries and de-risks mean reversion', () => {
  const nowMs = Date.parse('2026-12-29T12:00:00Z');
  const state = createInitialState(nowMs);
  updateEquityWatermarks(state, 100_000, nowMs);
  syncSequenceFromOrders(state, [{ client_order_id: 'mf1.deadbeef.100' }], 'deadbeef', nowMs);
  assert.ok(state.seq >= 100);

  const snap = {
    symbol: 'TEST_CARRY_NO.POLYMARKET',
    cluster: 'us_legislation',
    eventId: 'evt_1',
    tradable: true,
    closeOnly: false,
    resolutionStatus: 'open',
    acceptingOrders: true,
    priceIncrement: '0.001',
    qtyIncrement: '0.01',
    minQty: 5,
    volume24hr: 200_000,
    endDateMs: Date.parse('2027-01-01T04:59:00Z'),
    dteDays: 3.0,
    book: { bid: 0.989, ask: 0.990, mid: 0.9895, spread: 0.001, bidDepth5: 50_000, askDepth5: 50_000, obi: 0.1 },
    stats: computePriceStats(Array(30).fill(0.989), Array(30).fill(0.9895), 0.9895),
  };

  // Normal day -> produces a carry entry
  const okPlan = evaluateStrategy({
    equity: 100_000,
    cash: 100_000,
    positions: new Map(),
    openOrders: [],
    snapshots: new Map([[snap.symbol, snap]]),
    pairsBySlug: new Map(),
    windowFills: 0,
    state,
    cfg: DEFAULT_STRATEGY_CONFIG,
    nowMs,
  });
  assert.equal(okPlan.entries.length, 1);
  assert.ok(okPlan.entries[0].estNotionalUsd <= 2550, 'single contract notional must respect 2.5% cap');

  // Ultra-safe low-yield tier (>0.9965) must be capped at <= 1.4% equity
  const ultraSnap = {
    ...snap,
    symbol: 'ULTRA_SAFE_NO.POLYMARKET',
    eventId: 'evt_2',
    book: { bid: 0.997, ask: 0.998, mid: 0.9975, spread: 0.001, bidDepth5: 200_000, askDepth5: 200_000, obi: 0 },
    stats: computePriceStats(Array(30).fill(0.9975), Array(30).fill(0.9975), 0.9975),
  };
  const ultraPlan = evaluateStrategy({
    equity: 100_000,
    cash: 100_000,
    positions: new Map(),
    openOrders: [],
    snapshots: new Map([[ultraSnap.symbol, ultraSnap]]),
    pairsBySlug: new Map(),
    windowFills: 0,
    state,
    cfg: DEFAULT_STRATEGY_CONFIG,
    nowMs,
  });
  assert.equal(ultraPlan.entries.length, 1);
  assert.ok(ultraPlan.entries[0].estNotionalUsd <= 1450, `expected ultra-safe cap <= 1450, got ${ultraPlan.entries[0].estNotionalUsd}`);

  // Cluster concentration cap: at most 2 contracts and <= 3.8% equity in one correlated theme
  const cubaSnaps = new Map([
    ['CUBA_A_NO.POLYMARKET', { ...snap, symbol: 'CUBA_A_NO.POLYMARKET', eventId: 'evt_c1', cluster: 'cuba' }],
    ['CUBA_B_NO.POLYMARKET', { ...snap, symbol: 'CUBA_B_NO.POLYMARKET', eventId: 'evt_c2', cluster: 'cuba' }],
    ['CUBA_C_NO.POLYMARKET', { ...snap, symbol: 'CUBA_C_NO.POLYMARKET', eventId: 'evt_c3', cluster: 'cuba' }],
  ]);
  const cubaPlan = evaluateStrategy({
    equity: 100_000,
    cash: 100_000,
    positions: new Map(),
    openOrders: [],
    snapshots: cubaSnaps,
    pairsBySlug: new Map(),
    windowFills: 0,
    state,
    cfg: DEFAULT_STRATEGY_CONFIG,
    nowMs,
  });
  assert.ok(cubaPlan.entries.length <= 2, `expected <= 2 contracts in cuba cluster, got ${cubaPlan.entries.length}`);
  const cubaTotal = cubaPlan.entries.reduce((s, e) => s + e.estNotionalUsd, 0);
  assert.ok(cubaTotal <= 3850, `expected <= 3.8% cuba cluster notional, got ${cubaTotal}`);

  // Halted day (-0.6% intraday drawdown) -> zero new entries
  const haltedPlan = evaluateStrategy({
    equity: 99_400,
    cash: 99_400,
    positions: new Map(),
    openOrders: [],
    snapshots: new Map([[snap.symbol, snap]]),
    pairsBySlug: new Map(),
    windowFills: 0,
    state,
    cfg: DEFAULT_STRATEGY_CONFIG,
    nowMs,
  });
  assert.equal(haltedPlan.entries.length, 0);
  assert.equal(haltedPlan.diagnostics.dailyHalted, true);

  // Early lock exit check on carry position at bid 0.999
  const exitDecision = evaluatePositionExit({
    pos: { qty: 1000, avgCost: 0.985, markPrice: 0.999 },
    tracked: { sleeve: 'convergence_carry', entryPrice: 0.985, peakBid: 0.999, openedAtMs: nowMs - 3600_000 },
    snap: { ...snap, book: { ...snap.book, bid: 0.999, ask: 0.9995 } },
    dailyRet: 0.001,
    cfg: DEFAULT_STRATEGY_CONFIG,
    nowMs,
  });
  assert.equal(exitDecision?.reason, 'carry_early_profit_lock');
});
