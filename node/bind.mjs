// Bind-by-receipt helper for Panen Peluang Tenang
// (predicted-predictions-week-01, Node 22+, standard library only).
//
// Computes the deterministic bind nonce, places one resting far-below-touch
// limit buy on BTC-USD (asset_class "crypto", qty 0.0001, limit 1, gtc)
// carrying that nonce as client_order_id, and writes PREDICTED.json
// ({ handle, order, receipt }) at the repository root. The order never
// fills at a $1 limit, so it adds no fill and out_of_class_fills stays 0.
//
// Environment (never commit keys):
//   CT_API_KEY             API key for the fresh predicted.gg agent
//   MAKEFUN_ACCOUNT_ID     make.fun account id
//   PREDICTED_AGENT_ID     fresh agent id (agt_...)
//   PREDICTED_AGENT_HANDLE fresh agent handle
//   COMPETITION_SLUG       optional, defaults to predicted-predictions-week-01
//   PREDICTED_OUT          optional output path, defaults to ../PREDICTED.json
//   PREDICTED_API_URL      optional API base, defaults to https://api.predicted.gg

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

// Lowercase unpadded RFC 4648 base32 over raw bytes.
export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

// mf1: + first 40 chars of base32(sha256(preimage)); 44 chars total,
// matching ^mf1:[a-z2-7]{40}$.
export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = requiredEnv('CT_API_KEY');
  const accountId = requiredEnv('MAKEFUN_ACCOUNT_ID');
  const agentId = requiredEnv('PREDICTED_AGENT_ID');
  const handle = requiredEnv('PREDICTED_AGENT_HANDLE');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-predictions-week-01';
  const here = dirname(fileURLToPath(import.meta.url));
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || resolve(here, '..', 'PREDICTED.json'));

  const nonce = computeBindNonce(slug, accountId, agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`Computed nonce has the wrong shape: ${nonce}`);

  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      connection: 'close',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} POST /v1/orders: ${text.slice(0, 400)}`);
  const accepted = JSON.parse(text);
  if (!accepted?.order || !accepted?.receipt?.signature) {
    throw new Error('Unexpected POST /v1/orders response: expected { order, receipt } with receipt.signature');
  }

  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Wrote ${outPath} for @${handle}, nonce ${nonce}, order ${accepted.receipt.order_id}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
