// Live 24/7 prediction market trading daemon for predicted-predictions-week-01 (Node 22+, stdlib only).
// Tags every order mf1.<commit8>.<n>, enforces asset_class === "prediction", persists state atomically,
// and shuts down cleanly after STOP_AFTER_UTC. Never logs or prints API keys.

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ASSET_CLASS, DEFAULT_STRATEGY_CONFIG, loadRuntimeEnv, RACE_START_UTC } from './config.mjs';
import { PolymarketFeed } from './market-data.mjs';
import { PredictedClient, sleep } from './predicted-client.mjs';
import {
  loadState,
  nextClientOrderId,
  reconcileTrackedPositions,
  saveStateAtomic,
  syncSequenceFromOrders,
  updateEquityWatermarks,
} from './state-store.mjs';
import { evaluateStrategy } from './strategy.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/;

function log(level, msg, extra = null) {
  const ts = new Date().toISOString();
  const suffix = extra ? ` ${JSON.stringify(extra)}` : '';
  const line = `[${ts}] [${level}] ${msg}${suffix}`;
  if (level === 'ERROR') console.error(line);
  else if (level === 'WARN') console.warn(line);
  else console.log(line);
}

/**
 * Parses predicted.gg /v1/positions filtered strictly to asset_class === "prediction".
 */
function parsePredictionPositions(posDoc) {
  const map = new Map();
  for (const p of posDoc?.items ?? []) {
    if (p.asset_class !== ASSET_CLASS) continue;
    const qty = Number(p.qty ?? 0);
    if (!(qty > 0)) continue;
    map.set(String(p.symbol), {
      symbol: String(p.symbol),
      qty,
      qtyText: String(p.qty),
      // Strictly use avg_cost (unit entry price), never cost_basis (total dollar basis)
      avgCost: Number(p.avg_cost ?? 0),
      markPrice: p.mark_price !== undefined ? Number(p.mark_price) : null,
      openedAtMs: p.opened_at ? Date.parse(p.opened_at) : Date.now(),
      resolutionStatus: p.resolution_status || 'open',
    });
  }
  return map;
}

/**
 * Counts live fills inside the competition window for asset_class === "prediction".
 */
function countWindowFills(fills) {
  const startMs = Date.parse(RACE_START_UTC);
  let count = 0;
  for (const f of fills ?? []) {
    if (f.asset_class !== ASSET_CLASS) continue;
    const t = Date.parse(f.filled_at || '');
    if (Number.isFinite(t) && t >= startMs) count += 1;
  }
  return count;
}

export async function runCycle({ client, feed, state, env, cfg = DEFAULT_STRATEGY_CONFIG }) {
  const nowMs = Date.now();

  // 1. Check venue clock for prediction class
  const clock = await client.getClock();
  const predClass = (clock?.classes ?? []).find((c) => c.asset_class === ASSET_CLASS);
  if (!predClass || !predClass.open) {
    log('WARN', 'Prediction class not open on /v1/clock; skipping cycle');
    return;
  }

  // 2. Refresh account, positions, orders, and fills in parallel
  const [account, posDoc, allOrders, fills] = await Promise.all([
    client.getAccount(),
    client.getPositions(),
    client.listOrders(200),
    client.listFills(200),
  ]);

  const equity = Number(account?.equity ?? 0);
  const cashDomain = (account?.domains ?? []).find((d) => d.domain === 'cash_reserved');
  const cash = Number(cashDomain?.buying_power ?? account?.cash ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error(`Invalid account equity: ${account?.equity}`);
  }

  const positions = parsePredictionPositions(posDoc);
  const openOrders = allOrders.filter(
    (o) =>
      o.asset_class === ASSET_CLASS &&
      (o.status === 'accepted' || o.status === 'partially_filled' || o.status === 'new' || o.status === 'pending'),
  );
  const windowFills = countWindowFills(fills);

  syncSequenceFromOrders(state, allOrders, env.commit8, nowMs);
  updateEquityWatermarks(state, equity, nowMs);

  // 3. Sync Polymarket catalog, live CLOB L2 books, and historical warmup bars
  await feed.syncCatalog(client, false);
  const allCatalogSymbols = [...feed.catalog.keys()];
  const booksBySymbol = await feed.fetchBooksForSymbols(allCatalogSymbols);

  // Warm up history for held positions + liquid/near-term candidate contracts
  const warmupMetas = [];
  for (const meta of feed.catalog.values()) {
    const book = booksBySymbol.get(meta.symbol);
    if (!book) continue;
    const isHeld = positions.has(meta.symbol);
    const liquidEnough =
      meta.volume24hr >= 35_000 &&
      book.spread <= 0.015 &&
      Math.min(book.bidDepth5, book.askDepth5) >= 1_800;
    if (isHeld || liquidEnough) {
      warmupMetas.push(meta);
    }
  }
  await feed.ensureHistory(warmupMetas, 2);

  const snapshots = feed.buildSnapshots(allCatalogSymbols, booksBySymbol, nowMs);
  reconcileTrackedPositions(state, positions, snapshots, nowMs);

  // Prune completed pending order records
  const openIds = new Set(openOrders.map((o) => o.id));
  for (const oid of Object.keys(state.pendingOrders)) {
    if (!openIds.has(oid)) delete state.pendingOrders[oid];
  }

  // 4. Run pure strategy evaluation
  const plan = evaluateStrategy({
    equity,
    cash,
    positions,
    openOrders,
    snapshots,
    pairsBySlug: feed.bySlug,
    windowFills,
    state,
    cfg,
    nowMs,
  });

  log('INFO', 'Cycle evaluated', {
    equity: Number(equity.toFixed(2)),
    cash: Number(cash.toFixed(2)),
    dailyRetPct: Number(((plan.diagnostics.dailyRet ?? 0) * 100).toFixed(3)),
    grossPct: Number(((plan.diagnostics.grossFrac ?? 0) * 100).toFixed(2)),
    positions: positions.size,
    openOrders: openOrders.length,
    windowFills,
    cancels: plan.cancels.length,
    exits: plan.exits.length,
    entries: plan.entries.length,
    dryRun: env.dryRun,
  });

  // 5. Execute cancels first
  for (const cancel of plan.cancels) {
    if (env.dryRun) {
      log('INFO', `[DRY_RUN] CANCEL ${cancel.orderId} ${cancel.symbol} (${cancel.reason})`);
      continue;
    }
    try {
      await client.cancelOrder(cancel.orderId);
      delete state.pendingOrders[cancel.orderId];
      log('INFO', `Cancelled order ${cancel.orderId} ${cancel.symbol}`, { reason: cancel.reason });
    } catch (err) {
      log('WARN', `Cancel failed for ${cancel.orderId}: ${err.message}`);
    }
  }

  // 6. Execute exits (full close with position_effect: "close" and exact qtyText)
  for (const exit of plan.exits) {
    const cid = nextClientOrderId(state, env.commit8);
    const order = {
      client_order_id: cid,
      symbol: exit.symbol,
      asset_class: ASSET_CLASS,
      side: 'sell',
      type: exit.type,
      qty: exit.qtyText,
      time_in_force: 'gtc',
      position_effect: 'close',
      ...(exit.type === 'limit' ? { limit_price: exit.limitPrice } : {}),
    };
    if (env.dryRun) {
      log('INFO', `[DRY_RUN] EXIT ${exit.symbol} qty=${exit.qtyText} type=${exit.type} lp=${exit.limitPrice ?? 'MKT'} (${exit.reason})`);
      continue;
    }
    try {
      saveStateAtomic(env.stateFile, state);
      const accepted = await client.placeRaceOrder(order, equity);
      const cdMs = exit.sleeve === 'mean_reversion' ? cfg.meanReversion.cooldownMs : cfg.carry.cooldownMs;
      state.cooldowns[exit.symbol] = Date.now() + cdMs;
      if (accepted?.order?.id) {
        state.pendingOrders[accepted.order.id] = {
          symbol: exit.symbol,
          sleeve: exit.sleeve,
          side: 'sell',
          limitPrice: exit.limitPrice ?? null,
          createdAtMs: Date.now(),
        };
      }
      log('INFO', `EXIT accepted ${exit.symbol}`, {
        cid,
        orderId: accepted?.receipt?.order_id ?? accepted?.order?.id,
        status: accepted?.order?.status,
        reason: exit.reason,
      });
    } catch (err) {
      log('ERROR', `EXIT refused ${exit.symbol}: ${err.message}`, { reason: exit.reason });
    }
  }

  // 7. Execute entries
  for (const entry of plan.entries) {
    const cid = nextClientOrderId(state, env.commit8);
    const order = {
      client_order_id: cid,
      symbol: entry.symbol,
      asset_class: ASSET_CLASS,
      side: 'buy',
      type: entry.type,
      qty: entry.qty,
      limit_price: entry.limitPrice,
      time_in_force: 'gtc',
    };
    if (env.dryRun) {
      log('INFO', `[DRY_RUN] BUY ${entry.symbol} qty=${entry.qty} @ ${entry.limitPrice} (~$${entry.estNotionalUsd.toFixed(0)}) [${entry.sleeve}] (${entry.reason})`);
      continue;
    }
    try {
      saveStateAtomic(env.stateFile, state);
      const accepted = await client.placeRaceOrder(order, equity);
      if (entry.reason.startsWith('pacing_backstop')) {
        state.lastPacingTradeMs = Date.now();
      }
      if (accepted?.order?.id) {
        state.pendingOrders[accepted.order.id] = {
          symbol: entry.symbol,
          sleeve: entry.sleeve,
          side: 'buy',
          limitPrice: entry.limitPrice,
          createdAtMs: Date.now(),
        };
      }
      // Record anticipated sleeve metadata immediately so reconciliation preserves it
      state.positions[entry.symbol] = {
        sleeve: entry.sleeve,
        entryPrice: Number(entry.limitPrice),
        peakBid: Number(entry.limitPrice),
        openedAtMs: Date.now(),
        initialDiscount: Math.max(0.001, 1 - Number(entry.limitPrice)),
      };
      log('INFO', `BUY accepted ${entry.symbol}`, {
        cid,
        orderId: accepted?.receipt?.order_id ?? accepted?.order?.id,
        status: accepted?.order?.status,
        qty: entry.qty,
        limitPrice: entry.limitPrice,
        sleeve: entry.sleeve,
        reason: entry.reason,
      });
    } catch (err) {
      log('ERROR', `BUY refused ${entry.symbol}: ${err.message}`, { sleeve: entry.sleeve });
      // Brief cooldown on venue refusal (e.g., volume_cap or market_disputed) to avoid spam
      state.cooldowns[entry.symbol] = Date.now() + 15 * 60_000;
    }
  }

  saveStateAtomic(env.stateFile, state);
}

async function main() {
  const env = loadRuntimeEnv(process.env);
  if (!env.apiKey) throw new Error('Missing required CT_API_KEY environment variable');
  if (!COMMIT8_RE.test(env.commit8)) {
    throw new Error('Missing or invalid RACE_COMMIT8 (expected exactly 8 lowercase hex chars)');
  }

  const stopAfterMs = Date.parse(env.stopAfterUtc);
  const client = new PredictedClient({ baseUrl: env.baseUrl, apiKey: env.apiKey });
  const feed = new PolymarketFeed();
  const state = loadState(env.stateFile);

  let stopping = false;
  const handleSignal = (sig) => {
    log('INFO', `Received ${sig}; stopping gracefully after current cycle`);
    stopping = true;
  };
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);

  log('INFO', 'Starting Calibrated Odds live prediction market daemon', {
    assetClass: ASSET_CLASS,
    commit8: env.commit8,
    pollIntervalSec: env.pollIntervalSec,
    dryRun: env.dryRun,
    once: env.once,
    stopAfterUtc: env.stopAfterUtc,
  });

  while (!stopping) {
    if (Number.isFinite(stopAfterMs) && Date.now() >= stopAfterMs) {
      log('INFO', `Reached post-deadline cutoff ${env.stopAfterUtc}; exiting cleanly`);
      break;
    }
    try {
      await runCycle({ client, feed, state, env, cfg: DEFAULT_STRATEGY_CONFIG });
    } catch (err) {
      log('ERROR', `Cycle error: ${err.message}`);
    }
    if (env.once || stopping) break;
    await sleep(env.pollIntervalSec * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    log('ERROR', `Fatal startup error: ${err.message}`);
    process.exit(1);
  });
}
