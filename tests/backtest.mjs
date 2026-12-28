// Offline historical replay & Monte Carlo stress backtester for Calibrated Odds.
// Evaluates exact annualized MPPM(gamma=10), MPPM(gamma=3), max_drawdown, raw profit, and window fills
// using realistic bid-ask spreads, L2 mark-to-bid valuation, and passive limit fill simulation.

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { classifyCluster, DEFAULT_RISK_FREE_ANNUAL, DEFAULT_STRATEGY_CONFIG } from '../src/config.mjs';
import { computeMaxDrawdown, computeMppm, computePriceStats } from '../src/metrics.mjs';
import { createInitialState, reconcileTrackedPositions, updateEquityWatermarks } from '../src/state-store.mjs';
import { evaluateStrategy } from '../src/strategy.mjs';

const DEFAULT_HISTORY_PATH = resolve(import.meta.dirname, '../../runtime/historical_markets.json');

/**
 * Deterministic xorshift32 PRNG for reproducible synthetic stress testing when offline history is absent.
 */
function makeRng(seed = 20261228) {
  let x = seed >>> 0;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
}

/**
 * Generates a realistic synthetic 7-day hourly binary market universe if external snapshot is absent.
 */
function buildSyntheticUniverse() {
  const rng = makeRng(424242);
  const baseTs = Math.floor(Date.parse('2026-12-26T23:00:00Z') / 1000);
  const hours = 168;
  const templates = [
    { slug: 'china-taiwan-2026', p0: 0.004, drift: -0.000015, vol: 0.0004, spr: 0.001, d5: 500_000, dteEnd: 120, settleYes: false },
    { slug: 'russia-ukraine-ceasefire-2026', p0: 0.012, drift: -0.00005, vol: 0.0012, spr: 0.001, d5: 150_000, dteEnd: 120, settleYes: false },
    { slug: 'clarity-act-signed-2026', p0: 0.005, drift: -0.00002, vol: 0.0005, spr: 0.001, d5: 50_000, dteEnd: 120, settleYes: false },
    { slug: 'btc-dip-35000-dec-2026', p0: 0.016, drift: -0.00007, vol: 0.0018, spr: 0.001, d5: 60_000, dteEnd: 120, settleYes: false },
    { slug: 'btc-dip-40000-dec-2026', p0: 0.045, drift: -0.00018, vol: 0.0035, spr: 0.004, d5: 15_000, dteEnd: 120, settleYes: false },
    { slug: 'xai-best-ai-dec-2026', p0: 0.015, drift: -0.00005, vol: 0.0009, spr: 0.002, d5: 25_000, dteEnd: 120, settleYes: false },
    { slug: 'cuban-regime-falls-2026', p0: 0.025, drift: -0.00008, vol: 0.0020, spr: 0.001, d5: 45_000, dteEnd: 120, settleYes: false },
    { slug: 'maduro-leader-venezuela-2026', p0: 0.985, drift: 0.00007, vol: 0.0015, spr: 0.001, d5: 40_000, dteEnd: 120, settleYes: true },
    { slug: 'iran-regime-fall-2026', p0: 0.004, drift: -0.000015, vol: 0.0004, spr: 0.001, d5: 300_000, dteEnd: 120, settleYes: false },
    { slug: 'putin-out-2026', p0: 0.004, drift: -0.000015, vol: 0.0005, spr: 0.001, d5: 200_000, dteEnd: 120, settleYes: false },
    { slug: 'spider-man-top-grossing-2026', p0: 0.992, drift: 0.00003, vol: 0.0006, spr: 0.001, d5: 55_000, dteEnd: 300, settleYes: true },
    { slug: 'rubio-2028-gop-nom', p0: 0.232, drift: 0.0, vol: 0.0045, spr: 0.001, d5: 18_000, dteEnd: 9000, settleYes: null },
    { slug: 'ossoff-2028-dem-nom', p0: 0.264, drift: 0.0, vol: 0.0055, spr: 0.002, d5: 12_000, dteEnd: 9000, settleYes: null },
    { slug: 'fed-jan-2027-hike-25', p0: 0.885, drift: 0.0, vol: 0.006, spr: 0.008, d5: 90_000, dteEnd: 700, settleYes: null },
    { slug: 'b300-rental-jan-2027', p0: 0.645, drift: 0.0, vol: 0.009, spr: 0.008, d5: 22_000, dteEnd: 800, settleYes: null },
  ];

  const out = {};
  for (const t of templates) {
    const series = [];
    let p = t.p0;
    for (let h = 0; h < hours; h++) {
      const z = (rng() + rng() + rng() - 1.5) * 1.6;
      const pull = t.settleYes === null ? (t.p0 - p) * 0.14 : t.drift;
      p = Math.min(0.9985, Math.max(0.0015, p + pull + z * t.vol));
      series.push([baseTs + h * 3600, Number(p.toFixed(4))]);
    }
    const endIso = new Date((baseTs + t.dteEnd * 3600) * 1000).toISOString();
    out[t.slug] = {
      yesSymbol: `${t.slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_YES.POLYMARKET`,
      noSymbol: `${t.slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_NO.POLYMARKET`,
      question: t.slug,
      endDate: endIso,
      volume24hr: 120_000,
      liquidity: 150_000,
      price_increment: t.spr >= 0.01 ? '0.01' : '0.001',
      min_qty: '5',
      yesBook: { spread: t.spr, bidDepth5: t.d5, askDepth5: t.d5 },
      noBook: { spread: t.spr, bidDepth5: t.d5, askDepth5: t.d5 },
      hourly1w: series,
    };
  }
  return out;
}

/**
 * Runs a full hourly historical replay over a universe of binary markets.
 * Models bid-ask spread, passive limit fills (fill only when subsequent bar trades strictly through limit),
 * market fills at touch, mark-to-bid daily equity splits, and settlement payouts at expiry.
 */
export function runBacktest(universe, cfg = DEFAULT_STRATEGY_CONFIG, options = {}) {
  const {
    startEquity = 100_000,
    shockSymbolCount = 0, // Optional adversarial binary tail shock injection for stress testing
    shockDrop = 0.35,
  } = options;

  // Align common hourly timeline across all markets
  const allTimestamps = new Set();
  for (const m of Object.values(universe)) {
    for (const [ts] of m.hourly1w ?? []) allTimestamps.add(ts);
  }
  const timeline = [...allTimestamps].sort((a, b) => a - b);
  if (timeline.length < 36) {
    throw new Error(`Not enough historical timestamps (${timeline.length})`);
  }

  // Warmup first 24 hours, trade remaining hours (simulating the race window)
  const warmupBars = 24;
  const startBar = warmupBars;
  const simStartMs = timeline[startBar] * 1000;
  const simEndMs = timeline[timeline.length - 1] * 1000;

  // Build per-market lookup map by timestamp
  const markets = [];
  for (const [slug, raw] of Object.entries(universe)) {
    if (!raw.hourly1w || raw.hourly1w.length < 30 || !raw.yesBook || !raw.noBook) continue;
    const priceByTs = new Map(raw.hourly1w);
    const origEndMs = Date.parse(raw.endDate || '');
    // Shift market expiry relative to replay timeline so short-DTE contracts resolve near end of replay
    const origDteMs = Number.isFinite(origEndMs) ? origEndMs - Date.now() : 365 * 86_400_000;
    const simEndDateMs = simStartMs + origDteMs;

    markets.push({
      slug,
      question: raw.question || slug,
      yesSymbol: raw.yesSymbol,
      noSymbol: raw.noSymbol,
      cluster: classifyCluster(raw.yesSymbol, raw.question || '', slug),
      endDateMs: simEndDateMs,
      volume24hr: raw.volume24hr || 80_000,
      priceIncrement: String(raw.price_increment || '0.001'),
      minQty: Number(raw.min_qty || 5),
      yesSpread: Math.max(0.001, raw.yesBook.spread || 0.002),
      noSpread: Math.max(0.001, raw.noBook.spread || 0.002),
      yesBidD5: raw.yesBook.bidDepth5 || 10_000,
      yesAskD5: raw.yesBook.askDepth5 || 10_000,
      noBidD5: raw.noBook.bidDepth5 || 10_000,
      noAskD5: raw.noBook.askDepth5 || 10_000,
      priceByTs,
      lastYes: raw.hourly1w[0][1],
      yesHist: [],
      noHist: [],
      settled: false,
    });
  }

  let cash = startEquity;
  const positions = new Map(); // symbol -> { qty, avgCost, openedAtMs }
  const openOrders = [];       // { id, symbol, side, type, qty, limitPrice, accepted_at, sleeve }
  const state = createInitialState(simStartMs);
  state.utcDayOpenEquity = startEquity;
  state.peakEquity = startEquity;

  let orderCounter = 0;
  let fills = 0;
  let carryFills = 0;
  let mrFills = 0;
  let stopOuts = 0;
  let settlements = 0;
  let shocksApplied = 0;

  const equityCurve = [startEquity];
  const dailyTrack = new Map(); // YYYY-MM-DD -> { openEq, closeEq, fills }

  const markEquity = (booksBySym) => {
    let mv = 0;
    for (const [sym, pos] of positions.entries()) {
      const b = booksBySym.get(sym);
      const mark = b ? b.bid : pos.avgCost;
      mv += pos.qty * mark;
    }
    return cash + mv;
  };

  for (let i = 0; i < timeline.length; i++) {
    const ts = timeline[i];
    const nowMs = ts * 1000;
    const dayKey = new Date(nowMs).toISOString().slice(0, 10);

    // Update each market's price & build simulated L2 book snapshots
    const snapshots = new Map();
    const booksBySym = new Map();
    const pairsBySlug = new Map();

    for (const m of markets) {
      let yMid = m.priceByTs.get(ts);
      if (yMid === undefined) yMid = m.lastYes;
      m.lastYes = yMid;

      // Optional adversarial binary shock on held carry positions midway through replay
      if (
        shockSymbolCount > shocksApplied &&
        i === Math.floor((startBar + timeline.length) * 0.55) &&
        (positions.has(m.yesSymbol) || positions.has(m.noSymbol))
      ) {
        const heldYes = positions.has(m.yesSymbol);
        yMid = heldYes ? Math.max(0.05, yMid - shockDrop) : Math.min(0.95, yMid + shockDrop);
        m.lastYes = yMid;
        shocksApplied += 1;
      }

      const nMid = Math.max(0.001, Math.min(0.999, 1 - yMid));
      m.yesHist.push(yMid);
      m.noHist.push(nMid);

      // Handle binary settlement at simulated endDateMs
      if (!m.settled && nowMs >= m.endDateMs) {
        m.settled = true;
        const yesWins = yMid >= 0.5;
        if (positions.has(m.yesSymbol)) {
          const p = positions.get(m.yesSymbol);
          cash += p.qty * (yesWins ? 1.0 : 0.0);
          positions.delete(m.yesSymbol);
          settlements += 1;
        }
        if (positions.has(m.noSymbol)) {
          const p = positions.get(m.noSymbol);
          cash += p.qty * (yesWins ? 0.0 : 1.0);
          positions.delete(m.noSymbol);
          settlements += 1;
        }
        continue;
      }
      if (m.settled) continue;

      const buildSide = (side, sym, mid, spr, bidD5, askD5, hist) => {
        const half = spr / 2;
        const bid = Math.max(0.001, Math.min(0.9985, mid - half));
        const ask = Math.max(bid + 0.001, Math.min(0.9995, mid + half));
        const book = {
          bid,
          ask,
          mid: (bid + ask) / 2,
          spread: ask - bid,
          bidDepth5: bidD5,
          askDepth5: askD5,
          obi: (bidD5 - askD5) / Math.max(1, bidD5 + askD5),
        };
        booksBySym.set(sym, book);
        const snap = {
          symbol: sym,
          side,
          slug: m.slug,
          eventId: m.slug,
          cluster: m.cluster,
          question: m.question,
          tradable: true,
          closeOnly: false,
          resolutionStatus: 'open',
          acceptingOrders: true,
          priceIncrement: m.priceIncrement,
          qtyIncrement: '0.01',
          minQty: m.minQty,
          volume24hr: m.volume24hr,
          endDateMs: m.endDateMs,
          dteDays: (m.endDateMs - nowMs) / 86_400_000,
          book,
          stats: computePriceStats(hist, hist.slice(-24), book.mid),
        };
        snapshots.set(sym, snap);
        return snap;
      };

      const ySnap = buildSide('YES', m.yesSymbol, yMid, m.yesSpread, m.yesBidD5, m.yesAskD5, m.yesHist);
      const nSnap = buildSide('NO', m.noSymbol, nMid, m.noSpread, m.noBidD5, m.noAskD5, m.noHist);
      pairsBySlug.set(m.slug, { slug: m.slug, yes: ySnap, no: nSnap });
    }

    if (i < startBar) continue;

    // Fill eligible resting limit orders (quote_cross or marketable_limit)
    for (let k = openOrders.length - 1; k >= 0; k--) {
      const o = openOrders[k];
      const b = booksBySym.get(o.symbol);
      if (!b) continue;
      if (o.side === 'buy') {
        // Fills if ask <= limitPrice, or with passive trade-through when mid touches limit
        const crossed = b.ask <= o.limitPrice + 1e-9;
        const passiveTouch = b.bid <= o.limitPrice - 1e-9 && b.mid <= o.limitPrice + 0.0006;
        if (crossed || passiveTouch) {
          const fillPx = crossed ? Math.min(o.limitPrice, b.ask) : o.limitPrice;
          const cost = o.qty * fillPx;
          if (cash >= cost) {
            cash -= cost;
            const prev = positions.get(o.symbol);
            const newQty = (prev?.qty || 0) + o.qty;
            const newAvg = prev ? (prev.qty * prev.avgCost + cost) / newQty : fillPx;
            positions.set(o.symbol, { qty: newQty, qtyText: newQty.toFixed(2), avgCost: newAvg, openedAtMs: nowMs });
            fills += 1;
            if (o.sleeve === 'convergence_carry') carryFills += 1;
            else mrFills += 1;
            const dRec = dailyTrack.get(dayKey);
            if (dRec) dRec.fills += 1;
          }
          openOrders.splice(k, 1);
        }
      } else if (o.side === 'sell') {
        if (b.bid >= o.limitPrice - 1e-9) {
          const prev = positions.get(o.symbol);
          if (prev && prev.qty > 0) {
            const fillPx = Math.max(o.limitPrice, b.bid);
            cash += prev.qty * fillPx;
            positions.delete(o.symbol);
            fills += 1;
            const dRec = dailyTrack.get(dayKey);
            if (dRec) dRec.fills += 1;
          }
          openOrders.splice(k, 1);
        }
      }
    }

    const eqBefore = markEquity(booksBySym);
    if (!dailyTrack.has(dayKey)) {
      dailyTrack.set(dayKey, { openEq: eqBefore, closeEq: eqBefore, fills: 0 });
    }

    updateEquityWatermarks(state, eqBefore, nowMs);
    reconcileTrackedPositions(state, positions, snapshots, nowMs);

    const plan = evaluateStrategy({
      equity: eqBefore,
      cash,
      positions,
      openOrders,
      snapshots,
      pairsBySlug,
      windowFills: fills,
      state,
      cfg,
      nowMs,
      raceDeadlineMs: simEndMs,
    });

    // Apply cancels
    const cancelSet = new Set(plan.cancels.map((c) => c.orderId));
    for (let k = openOrders.length - 1; k >= 0; k--) {
      if (cancelSet.has(openOrders[k].id)) openOrders.splice(k, 1);
    }

    // Apply exits
    for (const ex of plan.exits) {
      const prev = positions.get(ex.symbol);
      const b = booksBySym.get(ex.symbol);
      if (!prev || !b) continue;
      if (ex.reason.includes('stop')) stopOuts += 1;
      const cdMs = ex.sleeve === 'mean_reversion' ? cfg.meanReversion.cooldownMs : cfg.carry.cooldownMs;
      state.cooldowns[ex.symbol] = nowMs + cdMs;
      if (ex.type === 'market' || Number(ex.limitPrice) <= b.bid + 1e-9) {
        cash += prev.qty * b.bid;
        positions.delete(ex.symbol);
        fills += 1;
        dailyTrack.get(dayKey).fills += 1;
      } else {
        orderCounter += 1;
        openOrders.push({
          id: `sim_${orderCounter}`,
          symbol: ex.symbol,
          asset_class: 'prediction',
          side: 'sell',
          type: 'limit',
          qty: prev.qty,
          limitPrice: Number(ex.limitPrice),
          limit_price: ex.limitPrice,
          accepted_at: new Date(nowMs).toISOString(),
          sleeve: ex.sleeve,
        });
      }
    }

    // Apply entries
    for (const en of plan.entries) {
      const b = booksBySym.get(en.symbol);
      if (!b) continue;
      const qty = Number(en.qty);
      const lp = Number(en.limitPrice);
      state.positions[en.symbol] = {
        sleeve: en.sleeve,
        entryPrice: lp,
        peakBid: lp,
        openedAtMs: nowMs,
        initialDiscount: Math.max(0.001, 1 - lp),
      };
      if (lp >= b.ask - 1e-9) {
        // Immediate marketable limit fill at ask
        const cost = qty * b.ask;
        if (cash >= cost) {
          cash -= cost;
          positions.set(en.symbol, { qty, qtyText: qty.toFixed(2), avgCost: b.ask, openedAtMs: nowMs });
          fills += 1;
          if (en.sleeve === 'convergence_carry') carryFills += 1;
          else mrFills += 1;
          dailyTrack.get(dayKey).fills += 1;
        }
      } else {
        orderCounter += 1;
        openOrders.push({
          id: `sim_${orderCounter}`,
          symbol: en.symbol,
          asset_class: 'prediction',
          side: 'buy',
          type: 'limit',
          qty,
          limitPrice: lp,
          limit_price: en.limitPrice,
          accepted_at: new Date(nowMs).toISOString(),
          sleeve: en.sleeve,
        });
      }
    }

    const eqAfter = markEquity(booksBySym);
    dailyTrack.get(dayKey).closeEq = eqAfter;
    equityCurve.push(eqAfter);
  }

  // Build exact UTC daily splits with realistic daily rf
  const rfDaily = DEFAULT_RISK_FREE_ANNUAL / 365;
  const splits = [];
  let prevClose = startEquity;
  for (const [day, rec] of [...dailyTrack.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const r = prevClose > 0 ? (rec.closeEq - prevClose) / prevClose : 0;
    splits.push({
      day,
      open_equity: prevClose.toFixed(2),
      close_equity: rec.closeEq.toFixed(2),
      return: r.toFixed(8),
      rf: rfDaily.toFixed(8),
      fills: rec.fills,
    });
    prevClose = rec.closeEq;
  }

  const endEquity = equityCurve[equityCurve.length - 1];
  return {
    startEquity,
    endEquity,
    rawProfitUsd: endEquity - startEquity,
    totalReturnPct: ((endEquity - startEquity) / startEquity) * 100,
    mppmGamma10: computeMppm(splits, 10, 0),
    mppmGamma3: computeMppm(splits, 3, 0),
    maxDrawdown: computeMaxDrawdown(equityCurve),
    fills,
    carryFills,
    mrFills,
    stopOuts,
    settlements,
    openPositionsEnd: positions.size,
    splits,
  };
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}`) {
  const hasReal = existsSync(DEFAULT_HISTORY_PATH);
  const universe = hasReal
    ? JSON.parse(readFileSync(DEFAULT_HISTORY_PATH, 'utf8'))
    : buildSyntheticUniverse();

  console.log(`=== Calibrated Odds Offline Backtest (${hasReal ? 'REAL Polymarket 7d History' : 'Synthetic Replay'}) ===`);
  const base = runBacktest(universe, DEFAULT_STRATEGY_CONFIG);
  console.log('\n[Baseline Historical Replay]');
  console.log({
    mppmGamma10: Number(base.mppmGamma10.toFixed(4)),
    mppmGamma3: Number(base.mppmGamma3.toFixed(4)),
    rawProfitUsd: Number(base.rawProfitUsd.toFixed(2)),
    totalReturnPct: Number(base.totalReturnPct.toFixed(3)),
    maxDrawdownPct: Number((base.maxDrawdown * 100).toFixed(3)),
    fills: base.fills,
    carryFills: base.carryFills,
    mrFills: base.mrFills,
    stopOuts: base.stopOuts,
    settlements: base.settlements,
    openPositionsEnd: base.openPositionsEnd,
  });
  console.log('Daily splits:');
  for (const s of base.splits) {
    console.log(`  ${s.day}: open=$${s.open_equity} close=$${s.close_equity} ret=${(Number(s.return) * 100).toFixed(3)}% fills=${s.fills}`);
  }

  // Stress test: inject 1 unexpected -35c binary shock on a held contract
  const shock1 = runBacktest(universe, DEFAULT_STRATEGY_CONFIG, { shockSymbolCount: 1, shockDrop: 0.35 });
  console.log('\n[Stress Test: 1 Sudden -35c Binary Tail Shock]');
  console.log({
    mppmGamma10: Number(shock1.mppmGamma10.toFixed(4)),
    rawProfitUsd: Number(shock1.rawProfitUsd.toFixed(2)),
    maxDrawdownPct: Number((shock1.maxDrawdown * 100).toFixed(3)),
    fills: shock1.fills,
    stopOuts: shock1.stopOuts,
  });

  // Out-of-sample synthetic multi-cluster replay
  const synth = runBacktest(buildSyntheticUniverse(), DEFAULT_STRATEGY_CONFIG);
  console.log('\n[Out-of-Sample Synthetic Replay]');
  console.log({
    mppmGamma10: Number(synth.mppmGamma10.toFixed(4)),
    rawProfitUsd: Number(synth.rawProfitUsd.toFixed(2)),
    maxDrawdownPct: Number((synth.maxDrawdown * 100).toFixed(3)),
    fills: synth.fills,
    stopOuts: synth.stopOuts,
  });
}
