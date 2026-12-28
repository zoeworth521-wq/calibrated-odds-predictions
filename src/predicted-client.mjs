// Hardened predicted.gg REST API client with strict compliance guards and exponential retry.
// Never logs or serializes API keys; enforces asset_class === "prediction" and mf1.<commit8>.<n> tagging.

import { ASSET_CLASS } from './config.mjs';

export const RACE_TAG_RE = /^mf1\.[0-9a-f]{8}\.[1-9][0-9]*$/;
export const POLYMARKET_SYMBOL_RE = /_(YES|NO)\.POLYMARKET$/;

const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Counts decimal places in a decimal increment string like "0.001" or "0.01".
 */
export function decimalsOf(incrementStr) {
  const s = String(incrementStr ?? '0.01');
  const dot = s.indexOf('.');
  return dot < 0 ? 0 : s.length - dot - 1;
}

/**
 * Rounds a limit price to the nearest valid multiple of price_increment strictly inside (0, 1).
 */
export function roundPriceToIncrement(price, incrementStr = '0.001', mode = 'nearest') {
  const inc = Number(incrementStr);
  const step = Number.isFinite(inc) && inc > 0 ? inc : 0.001;
  const dec = decimalsOf(incrementStr);
  const rawSteps = price / step;
  const snappedSteps =
    mode === 'floor'
      ? Math.floor(rawSteps + 1e-9)
      : mode === 'ceil'
        ? Math.ceil(rawSteps - 1e-9)
        : Math.round(rawSteps);
  const clamped = Math.min(1 - step, Math.max(step, snappedSteps * step));
  return Number(clamped.toFixed(dec)).toFixed(dec);
}

/**
 * Floors a contract quantity to an exact multiple of qty_increment (default "0.01").
 */
export function floorQtyToIncrement(qty, incrementStr = '0.01') {
  const inc = Number(incrementStr);
  const step = Number.isFinite(inc) && inc > 0 ? inc : 0.01;
  const dec = decimalsOf(incrementStr);
  if (!Number.isFinite(qty) || qty <= 0) return (0).toFixed(dec);
  const snapped = Math.floor(qty / step + 1e-9) * step;
  return snapped.toFixed(dec);
}

/**
 * Validates every live race order BEFORE any HTTP call leaves the process.
 * Throws immediately on any asset_class, symbol, tag, or sizing violation.
 */
export function assertRaceOrderCompliance(order, equityUsd = null) {
  if (!order || typeof order !== 'object') {
    throw new Error('Order payload must be an object');
  }
  if (order.asset_class !== ASSET_CLASS) {
    throw new Error(`Compliance violation: asset_class must be "${ASSET_CLASS}", got "${order.asset_class}"`);
  }
  if (typeof order.symbol !== 'string' || !POLYMARKET_SYMBOL_RE.test(order.symbol)) {
    throw new Error(`Compliance violation: symbol "${order.symbol}" is not a Polymarket binary contract`);
  }
  if (typeof order.client_order_id !== 'string' || !RACE_TAG_RE.test(order.client_order_id)) {
    throw new Error(`Compliance violation: invalid client_order_id "${order.client_order_id}"`);
  }
  if (order.side !== 'buy' && order.side !== 'sell') {
    throw new Error(`Invalid order side "${order.side}"`);
  }
  if (order.type !== 'market' && order.type !== 'limit') {
    throw new Error(`Unsupported order type "${order.type}"`);
  }
  if (order.time_in_force !== 'gtc' && order.time_in_force !== 'day') {
    throw new Error(`Invalid time_in_force "${order.time_in_force}"`);
  }
  const hasQty = order.qty !== undefined;
  const hasNotional = order.notional !== undefined;
  if (hasQty === hasNotional) {
    throw new Error('Order must set exactly one of qty or notional');
  }
  if (hasQty) {
    const q = Number(order.qty);
    if (!Number.isFinite(q) || q <= 0) throw new Error(`Invalid qty "${order.qty}"`);
  }
  if (hasNotional) {
    const n = Number(order.notional);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid notional "${order.notional}"`);
    if (Number.isFinite(equityUsd) && equityUsd > 0 && n > equityUsd * 0.22) {
      throw new Error(`Order notional $${n.toFixed(2)} exceeds internal 22% equity safety cap`);
    }
  }
  if (order.type === 'limit') {
    const lp = Number(order.limit_price);
    if (!Number.isFinite(lp) || lp <= 0 || lp >= 1) {
      throw new Error(`Invalid binary limit_price "${order.limit_price}" (must be strictly inside (0, 1))`);
    }
  }
}

export class PredictedClient {
  constructor({ baseUrl = 'https://api.predicted.gg', apiKey, maxAttempts = 4, timeoutMs = 25_000 }) {
    if (!apiKey || typeof apiKey !== 'string') {
      throw new Error('PredictedClient requires a non-empty apiKey');
    }
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this._apiKey = apiKey;
    this.maxAttempts = maxAttempts;
    this.timeoutMs = timeoutMs;
  }

  async request(path, init = {}) {
    const url = `${this.baseUrl}${path}`;
    let lastErr = null;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        const res = await fetch(url, {
          ...init,
          signal: AbortSignal.timeout(this.timeoutMs),
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            authorization: `Bearer ${this._apiKey}`,
            ...(init.headers ?? {}),
          },
        });
        const text = await res.text();
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        if (res.ok) return json;
        if (RETRYABLE_STATUSES.has(res.status) && attempt < this.maxAttempts) {
          const delayMs = Math.min(8000, 600 * 2 ** (attempt - 1));
          await sleep(delayMs);
          continue;
        }
        const err = new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 320)}`);
        err.status = res.status;
        err.body = json ?? text;
        throw err;
      } catch (err) {
        lastErr = err;
        // Never retry deterministic 4xx client errors (except 408/425/429 handled above)
        if (err.status && !RETRYABLE_STATUSES.has(err.status)) {
          throw err;
        }
        if (attempt < this.maxAttempts) {
          const delayMs = Math.min(8000, 600 * 2 ** (attempt - 1));
          await sleep(delayMs);
          continue;
        }
      }
    }
    throw lastErr ?? new Error(`Request failed: ${path}`);
  }

  getAccount() {
    return this.request('/v1/account');
  }

  getPositions() {
    return this.request('/v1/positions');
  }

  getClock() {
    return this.request('/v1/clock');
  }

  async listOpenPredictionInstruments() {
    const items = [];
    let cursor = '';
    for (let page = 0; page < 25; page++) {
      const qs = new URLSearchParams({
        asset_class: ASSET_CLASS,
        resolution_status: 'open',
        limit: '500',
      });
      if (cursor) qs.set('cursor', cursor);
      const doc = await this.request(`/v1/instruments?${qs.toString()}`);
      for (const inst of doc.items ?? []) {
        items.push(inst);
      }
      if (!doc.has_more || !doc.next_cursor) break;
      cursor = doc.next_cursor;
    }
    return items;
  }

  async listAllPredictionInstruments() {
    const items = [];
    let cursor = '';
    for (let page = 0; page < 25; page++) {
      const qs = new URLSearchParams({
        asset_class: ASSET_CLASS,
        limit: '500',
      });
      if (cursor) qs.set('cursor', cursor);
      const doc = await this.request(`/v1/instruments?${qs.toString()}`);
      for (const inst of doc.items ?? []) {
        items.push(inst);
      }
      if (!doc.has_more || !doc.next_cursor) break;
      cursor = doc.next_cursor;
    }
    return items;
  }

  async getMarketsBySymbols(symbols) {
    const out = new Map();
    const list = [...new Set(symbols)];
    for (let i = 0; i < list.length; i += 40) {
      const batch = list.slice(i, i + 40);
      const qs = new URLSearchParams({ symbols: batch.join(',') });
      const doc = await this.request(`/v1/markets?${qs.toString()}`);
      for (const item of doc.items ?? []) {
        if (item.symbol) out.set(item.symbol, item);
      }
    }
    return out;
  }

  async listOrders(limit = 200) {
    const items = [];
    let cursor = '';
    for (let page = 0; page < 10; page++) {
      const qs = new URLSearchParams({ limit: String(limit) });
      if (cursor) qs.set('cursor', cursor);
      const doc = await this.request(`/v1/orders?${qs.toString()}`);
      for (const o of doc.items ?? []) items.push(o);
      if (!doc.has_more || !doc.next_cursor) break;
      cursor = doc.next_cursor;
    }
    return items;
  }

  async listFills(limit = 200) {
    const items = [];
    let cursor = '';
    for (let page = 0; page < 10; page++) {
      const qs = new URLSearchParams({ limit: String(limit) });
      if (cursor) qs.set('cursor', cursor);
      const doc = await this.request(`/v1/fills?${qs.toString()}`);
      for (const f of doc.items ?? []) items.push(f);
      if (!doc.has_more || !doc.next_cursor) break;
      cursor = doc.next_cursor;
    }
    return items;
  }

  async placeRaceOrder(order, equityUsd = null) {
    assertRaceOrderCompliance(order, equityUsd);
    try {
      return await this.request('/v1/orders', {
        method: 'POST',
        body: JSON.stringify(order),
      });
    } catch (err) {
      // Defensive fallback: if venue rejects optional position_effect on a disputed close, retry once cleanly without it
      if (
        order.position_effect &&
        err.status === 400 &&
        String(err.message).toLowerCase().includes('position_effect')
      ) {
        const retryOrder = { ...order };
        delete retryOrder.position_effect;
        return this.request('/v1/orders', {
          method: 'POST',
          body: JSON.stringify(retryOrder),
        });
      }
      throw err;
    }
  }

  async cancelOrder(orderId) {
    try {
      return await this.request(`/v1/orders/${encodeURIComponent(orderId)}`, {
        method: 'DELETE',
      });
    } catch (err) {
      // 409 means the order already reached a terminal state (filled/cancelled)
      if (err.status === 409 || err.status === 404) {
        return { id: orderId, status: 'already_final' };
      }
      throw err;
    }
  }
}
