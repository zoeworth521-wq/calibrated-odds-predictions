// Polymarket public market-data client: Gamma metadata, CLOB L2 books, and Data API v2 historical warmup.
// Zero API keys required; combines authoritative predicted.gg /v1/markets slugs with Polymarket CLOB depth.

import { createHash } from 'node:crypto';
import { classifyCluster } from './config.mjs';
import { computePriceStats } from './metrics.mjs';
import { sleep } from './predicted-client.mjs';

const GAMMA_BASE = 'https://gamma-api.polymarket.com';
const CLOB_BASE = 'https://clob.polymarket.com';
const DATA_V2_BASE = 'https://data-api.polymarket.com/v2';

async function fetchJsonRetry(url, init = {}, attempts = 3, timeoutMs = 15_000) {
  let lastErr = null;
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          ...(init.headers ?? {}),
        },
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const err = new Error(`HTTP ${res.status} ${new URL(url).host}: ${text.slice(0, 200)}`);
        err.status = res.status;
        if ((res.status === 429 || res.status >= 500) && i < attempts) {
          await sleep(400 * i);
          continue;
        }
        throw err;
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (err.status && err.status < 500 && err.status !== 429) throw err;
      if (i < attempts) await sleep(400 * i);
    }
  }
  throw lastErr ?? new Error(`Failed to fetch ${url}`);
}

/**
 * Mirrors predicted.gg's deterministic Polymarket symbol format:
 * <SLUG_UPPER_TRUNCATED[_HASH8]>_<YES|NO>.POLYMARKET
 */
export function buildPredictedSymbol(slug, side, tokenId) {
  const suffix = `_${side}.POLYMARKET`;
  let name = String(slug).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${tokenId}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

function parseJsonList(val) {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string' && val.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function extractSlugFromUrl(url) {
  if (typeof url !== 'string') return null;
  const m = url.match(/\/market\/([^/?#]+)/i);
  return m ? decodeURIComponent(m[1]) : null;
}

/**
 * Summarizes an L2 Polymarket order book into touch, spread, top-5 depth, and order-book imbalance (OBI).
 */
export function summarizeBook(doc) {
  const bids = (doc?.bids ?? [])
    .map((l) => ({ price: Number(l.price), size: Number(l.size) }))
    .filter((l) => Number.isFinite(l.price) && l.price > 0 && Number.isFinite(l.size) && l.size > 0)
    .sort((a, b) => b.price - a.price);
  const asks = (doc?.asks ?? [])
    .map((l) => ({ price: Number(l.price), size: Number(l.size) }))
    .filter((l) => Number.isFinite(l.price) && l.price > 0 && Number.isFinite(l.size) && l.size > 0)
    .sort((a, b) => a.price - b.price);

  if (bids.length === 0 || asks.length === 0) return null;
  const bid = bids[0].price;
  const ask = asks[0].price;
  if (ask < bid) return null;

  const bidDepth5 = bids.slice(0, 5).reduce((acc, l) => acc + l.price * l.size, 0);
  const askDepth5 = asks.slice(0, 5).reduce((acc, l) => acc + l.price * l.size, 0);
  const totalDepth = bidDepth5 + askDepth5;
  const obi = totalDepth > 0 ? (bidDepth5 - askDepth5) / totalDepth : 0;

  return {
    bid,
    ask,
    mid: (bid + ask) / 2,
    spread: ask - bid,
    topBidUsd: bid * bids[0].size,
    topAskUsd: ask * asks[0].size,
    bidDepth5,
    askDepth5,
    obi,
    tickSize: doc.tick_size ? String(doc.tick_size) : '0.001',
  };
}

export class PolymarketFeed {
  constructor() {
    this.catalog = new Map(); // symbol -> ContractMeta
    this.bySlug = new Map();  // slug -> { yesSymbol, noSymbol, ... }
    this.history = new Map(); // tokenId -> { hourly: number[], min5: number[], fetchedAt: number }
    this.lastCatalogSyncMs = 0;
  }

  /**
   * Refreshes the full catalog of predicted.gg prediction instruments and resolves their Polymarket tokens/metadata.
   */
  async syncCatalog(predictedClient, force = false) {
    const now = Date.now();
    if (!force && this.catalog.size > 0 && now - this.lastCatalogSyncMs < 20 * 60_000) {
      return this.catalog;
    }

    const instruments = await predictedClient.listAllPredictionInstruments();
    const instBySym = new Map(instruments.map((inst) => [inst.symbol, inst]));

    // 1. Authoritative slug mapping from predicted.gg /v1/markets
    let marketInfoBySym = new Map();
    try {
      marketInfoBySym = await predictedClient.getMarketsBySymbols(instruments.map((i) => i.symbol));
    } catch {
      marketInfoBySym = new Map();
    }

    // 2. Bulk scan active Polymarket Gamma markets (top 1200 by 24h volume)
    const wanted = new Set(instruments.map((i) => i.symbol));
    const resolved = new Map();
    for (let offset = 0; offset < 1200 && resolved.size < wanted.size; offset += 100) {
      const markets = await fetchJsonRetry(
        `${GAMMA_BASE}/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
      );
      if (!Array.isArray(markets) || markets.length === 0) break;
      for (const m of markets) {
        this._registerGammaMarket(m, instBySym, wanted, resolved);
      }
      if (markets.length < 100) break;
    }

    // 3. Fallback: directly fetch any remaining symbols via their authoritative predicted.gg slug
    const missingSlugs = new Set();
    for (const sym of wanted) {
      if (resolved.has(sym)) continue;
      const slug = extractSlugFromUrl(marketInfoBySym.get(sym)?.url);
      if (slug) missingSlugs.add(slug);
    }
    for (const slug of missingSlugs) {
      try {
        const m = await fetchJsonRetry(`${GAMMA_BASE}/markets/slug/${encodeURIComponent(slug)}`);
        if (m && m.slug) this._registerGammaMarket(m, instBySym, wanted, resolved);
      } catch {
        // Ignore retired/unlisted slugs
      }
    }

    this.catalog = resolved;
    this.bySlug.clear();
    for (const meta of resolved.values()) {
      const pair = this.bySlug.get(meta.slug) ?? { slug: meta.slug, question: meta.question, endDateMs: meta.endDateMs };
      if (meta.side === 'YES') pair.yes = meta;
      else pair.no = meta;
      this.bySlug.set(meta.slug, pair);
    }
    this.lastCatalogSyncMs = now;
    return this.catalog;
  }

  _registerGammaMarket(m, instBySym, wanted, resolved) {
    const tokens = parseJsonList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
    if (!m.slug || tokens.length !== 2) return;
    const endDateMs = Date.parse(m.endDate || '');
    for (const [idx, side] of ['YES', 'NO'].entries()) {
      const sym = buildPredictedSymbol(m.slug, side, tokens[idx]);
      if (!wanted.has(sym)) continue;
      const inst = instBySym.get(sym);
      resolved.set(sym, {
        symbol: sym,
        side,
        tokenId: String(tokens[idx]),
        otherTokenId: String(tokens[1 - idx]),
        slug: m.slug,
        question: m.question || inst?.name || sym,
        eventId: inst?.event_id || m.slug,
        cluster: classifyCluster(sym, m.question || inst?.name || '', inst?.event_id || ''),
        endDate: m.endDate || null,
        endDateMs: Number.isFinite(endDateMs) ? endDateMs : null,
        volume24hr: Number(m.volume24hr) || 0,
        liquidity: Number(m.liquidityNum || m.liquidity) || 0,
        acceptingOrders: m.acceptingOrders !== false,
        tradable: Boolean(inst?.tradable),
        closeOnly: Boolean(inst?.close_only),
        resolutionStatus: inst?.resolution_status || 'open',
        priceIncrement: String(inst?.price_increment || '0.001'),
        qtyIncrement: String(inst?.qty_increment || '0.01'),
        minQty: Number(inst?.min_qty || 5),
      });
    }
  }

  /**
   * Batch fetches live L2 order books from Polymarket CLOB for all given symbols.
   */
  async fetchBooksForSymbols(symbols) {
    const metas = symbols.map((s) => this.catalog.get(s)).filter(Boolean);
    const byToken = new Map();
    for (let i = 0; i < metas.length; i += 80) {
      const chunk = metas.slice(i, i + 80);
      const docs = await fetchJsonRetry(`${CLOB_BASE}/books`, {
        method: 'POST',
        body: JSON.stringify(chunk.map((m) => ({ token_id: m.tokenId }))),
      });
      for (const doc of docs ?? []) {
        const summary = summarizeBook(doc);
        if (summary && doc.asset_id) {
          byToken.set(String(doc.asset_id), summary);
        }
      }
    }
    const booksBySymbol = new Map();
    for (const meta of metas) {
      const book = byToken.get(meta.tokenId);
      if (book) booksBySymbol.set(meta.symbol, book);
    }
    return booksBySymbol;
  }

  /**
   * Warms up 7d hourly and 1d 5-minute historical prices from Polymarket Data API v2.
   * Refreshes each token at most once every 30 minutes and appends live mids between refreshes.
   */
  async ensureHistory(metas, maxConcurrency = 2) {
    const now = Date.now();
    const stale = metas.filter((m) => {
      const rec = this.history.get(m.tokenId);
      return !rec || now - rec.fetchedAt > 30 * 60_000;
    });
    if (stale.length === 0) return;

    let cursor = 0;
    const workers = Array.from({ length: Math.min(maxConcurrency, stale.length) }, async () => {
      while (cursor < stale.length) {
        const meta = stale[cursor++];
        try {
          const [h1w, h1d] = await Promise.all([
            fetchJsonRetry(
              `${DATA_V2_BASE}/prices-history?token_id=${encodeURIComponent(meta.tokenId)}&interval=1w&bucket_seconds=3600&limit=200`,
              {},
              2,
              12_000,
            ),
            fetchJsonRetry(
              `${DATA_V2_BASE}/prices-history?token_id=${encodeURIComponent(meta.tokenId)}&interval=1d&bucket_seconds=300&limit=300`,
              {},
              2,
              12_000,
            ),
          ]);
          const hourly = (h1w?.data ?? []).map((d) => Number(d.price)).filter(Number.isFinite);
          const min5 = (h1d?.data ?? []).map((d) => Number(d.price)).filter(Number.isFinite);
          this.history.set(meta.tokenId, { hourly, min5, fetchedAt: Date.now() });
        } catch {
          // Keep existing history if transient failure occurs
          if (!this.history.has(meta.tokenId)) {
            this.history.set(meta.tokenId, { hourly: [], min5: [], fetchedAt: Date.now() - 25 * 60_000 });
          }
        }
      }
    });
    await Promise.all(workers);
  }

  /**
   * Builds enriched per-symbol snapshots combining metadata, live CLOB book, and multi-horizon stats.
   */
  buildSnapshots(symbols, booksBySymbol, nowMs = Date.now()) {
    const snapshots = new Map();
    for (const sym of symbols) {
      const meta = this.catalog.get(sym);
      const book = booksBySymbol.get(sym);
      if (!meta || !book) continue;
      const hist = this.history.get(meta.tokenId) ?? { hourly: [], min5: [] };
      const stats = computePriceStats(hist.hourly, hist.min5, book.mid);
      const dteDays = meta.endDateMs ? (meta.endDateMs - nowMs) / 86_400_000 : 365;
      snapshots.set(sym, {
        ...meta,
        book,
        stats,
        dteDays,
      });
    }
    return snapshots;
  }
}
