// Deterministic bind-by-receipt script for predicted-predictions-week-01 (Node 22+, stdlib only).
// Computes mf1:<40-char lowercase unpadded RFC 4648 base32(sha256(...))>, places one far-below-touch
// 24/7 resting BTC-USD limit buy at $1 (qty 0.0001, tif gtc; never fills so out_of_class_fills stays 0),
// and writes the receipt payload to PREDICTED_OUT (default ../PREDICTED.json).

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { COMPETITION_SLUG } from './config.mjs';
import { sleep } from './predicted-client.mjs';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

export function encodeLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  }
  return out;
}

export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${encodeLowerBase32(digest).slice(0, 40)}`;
}

function needEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

async function postBindOrder(baseUrl, apiKey, orderRequest) {
  const url = `${baseUrl.replace(/\/+$/, '')}/v1/orders`;
  let lastErr = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        signal: AbortSignal.timeout(25_000),
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(orderRequest),
      });
      const text = await res.text();
      if (res.ok) return JSON.parse(text);
      if ((res.status === 503 || res.status === 502 || res.status === 504 || res.status === 429) && attempt < 4) {
        await sleep(800 * attempt);
        continue;
      }
      throw new Error(`HTTP ${res.status} /v1/orders: ${text.slice(0, 400)}`);
    } catch (err) {
      lastErr = err;
      if (attempt < 4) {
        await sleep(800 * attempt);
        continue;
      }
    }
  }
  throw lastErr ?? new Error('Bind order request failed');
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').trim();
  const apiKey = needEnv('CT_API_KEY');
  const accountId = needEnv('MAKEFUN_ACCOUNT_ID');
  const agentId = needEnv('PREDICTED_AGENT_ID');
  const handle = needEnv('PREDICTED_AGENT_HANDLE');
  const slug = (process.env.COMPETITION_SLUG || COMPETITION_SLUG).trim();
  const outPath = resolve(process.env.PREDICTED_OUT || './PREDICTED.json');

  const nonce = computeBindNonce(slug, accountId, agentId);
  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };

  const accepted = await postBindOrder(baseUrl, apiKey, orderRequest);
  if (!accepted?.order || !accepted?.receipt) {
    throw new Error('Unexpected POST /v1/orders response: missing order or receipt');
  }

  const payload = {
    handle,
    order: accepted.order,
    receipt: accepted.receipt,
  };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Bound @${handle} (${nonce}, order=${accepted.receipt.order_id}) -> ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
