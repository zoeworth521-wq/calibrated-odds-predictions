// Deterministic offline sandbox entrypoint for predicted-predictions-week-01 (Node 22+, stdlib only).
// Validates PREDICTED.json at the repository root and copies it byte-identically to /output/PREDICTED.json.
// Live trading runs outside the sandbox via src/bot.mjs; this entrypoint uses zero network and zero secrets.

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const SOURCE_PATH = join(BOT_DIR, 'PREDICTED.json');
const TARGET_PATH = join(OUTPUT_DIR, 'PREDICTED.json');
const MAX_BIND_BYTES = 16_384;
const NONCE_RE = /^mf1:[a-z2-7]{40}$/;

function validateBindPayload(rawText: string): void {
  const bytes = Buffer.byteLength(rawText, 'utf8');
  if (bytes === 0 || bytes > MAX_BIND_BYTES) {
    throw new Error(`PREDICTED.json size ${bytes} bytes is outside (0, ${MAX_BIND_BYTES}]`);
  }
  const doc = JSON.parse(rawText) as {
    handle?: unknown;
    order?: { client_order_id?: unknown };
    receipt?: { signature?: unknown; client_order_id?: unknown; agent_id?: unknown };
  };
  if (typeof doc.handle !== 'string' || doc.handle.length === 0) {
    throw new Error('PREDICTED.json missing non-empty handle');
  }
  const orderNonce = doc.order?.client_order_id;
  const receiptNonce = doc.receipt?.client_order_id;
  if (typeof orderNonce !== 'string' || !NONCE_RE.test(orderNonce)) {
    throw new Error('PREDICTED.json order.client_order_id is not a valid mf1 bind nonce');
  }
  if (receiptNonce !== orderNonce) {
    throw new Error('PREDICTED.json receipt.client_order_id does not match order.client_order_id');
  }
  if (typeof doc.receipt?.signature !== 'string' || doc.receipt.signature.length === 0) {
    throw new Error('PREDICTED.json missing receipt.signature');
  }
}

try {
  const raw = readFileSync(SOURCE_PATH, 'utf8');
  validateBindPayload(raw);
  mkdirSync(OUTPUT_DIR, { recursive: true });
  copyFileSync(SOURCE_PATH, TARGET_PATH);
} catch (err) {
  console.error(`Failed to stage PREDICTED.json: ${(err as Error).message}`);
  process.exit(1);
}
