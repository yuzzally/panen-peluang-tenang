// Panen Peluang Tenang: favorite-theta harvester for predicted-predictions-week-01.
// Revision pass 28 Dec: re-checked exits and caps before first live pass.
//
// Idea in one line: buy small, diversified slices of liquid binary contracts
// that the market already prices as strong favorites (0.78-0.96), let time
// and resolving uncertainty pull them toward $1, and cut fast when the
// favorite story breaks. Scoring is MPPM at gamma = 10, so the book is
// deliberately tiny: a slightly green week with almost no drawdown beats a
// big swing that gives it back on one bad day.
//
// Hard rules baked in below:
//   - prediction contracts only (asset_class "prediction"), YES or NO side
//   - gross exposure cap 14% of equity, per-contract cap 2%, tranche 1%
//     per pass, at most 10 contracts held at once
//   - every order tagged mf1.<commit8>.<n> with a persistent counter
//   - take profit at >= 0.985 or +6% relative, stop at -18% relative or
//     below 0.60, portfolio halt (flatten + stop opening) past -1.2%
//     drawdown from the equity first seen by this bot
//   - no new positions in the last 24 hours, everything flattened in the
//     final 6 hours before the 2027-01-02T23:47:00Z deadline, so the
//     score never rides on a binary resolution at the buzzer
//
// Prices come from Polymarket's public gamma + CLOB book APIs because
// predicted.gg serves no quotes. The contract list itself comes from
// predicted.gg (GET /v1/instruments), so the bot can only buy contracts
// the venue actually lists as open and tradable.
//
// Environment (never commit keys):
//   CT_API_KEY        agent API key (required)
//   RACE_COMMIT8      first 8 hex chars of the submitted commit (required)
//   BOT_STATE_PATH    state file path, keep it OUTSIDE the repo
//                     (default ./bot-state.json next to the working dir)
//   BOT_MODE          "pass" (default) or "flatten"
//   ONCE              "1" runs a single pass and exits (cron-friendly)
//   BOT_DRY_RUN       "1" prints decisions without placing orders
//   POLL_INTERVAL_SEC loop interval when ONCE is not set (default 10800)
//   PREDICTED_API_URL API base (default https://api.predicted.gg)

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const DEADLINE_MS = Date.parse(process.env.RACE_DEADLINE || '2027-01-02T23:47:00Z');
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

// Strategy constants. These numbers are the strategy; see README.md.
const FAVORITE_MIN = 0.78;
const FAVORITE_MAX = 0.96;
const MAX_SPREAD = 0.04;
const MIN_VOLUME_24H = 10_000;
const PREFER_END_WITHIN_DAYS = 60;
const GROSS_CAP = 0.14;
const PER_CONTRACT_CAP = 0.02;
const TRANCHE = 0.01;
const MAX_CONTRACTS = 10;
const TAKE_PROFIT_PRICE = 0.985;
const TAKE_PROFIT_REL = 0.06;
const STOP_REL = 0.18;
const STOP_PRICE = 0.6;
const HALT_DRAWDOWN = 0.012;
const NO_OPEN_LAST_MS = 24 * HOUR_MS;
const FLATTEN_LAST_MS = 6 * HOUR_MS;
const MIN_ORDER_USD = 25;

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

// One fresh socket per request ("connection: close") and no content-type on
// bodyless GETs: some egress proxies close pooled connections after each
// response, which otherwise kills every second fetch with a socket error.
async function fetchJson(url, init = {}) {
  const method = (init.method || 'GET').toUpperCase();
  const headers = { accept: 'application/json', connection: 'close', ...(init.headers || {}) };
  if (init.body && !headers['content-type']) headers['content-type'] = 'application/json';
  const res = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${method} ${new URL(url).pathname}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

function api(cfg, path, init = {}) {
  return fetchJson(`${cfg.baseUrl}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${cfg.apiKey}`, ...(init.headers || {}) },
  });
}

// --- persistent state -------------------------------------------------------
// Counter, starting equity, halt flag and per-contract entry prices live in
// a JSON file outside the repo so cron passes stay idempotent and order
// tags never repeat across restarts.

function loadState(path) {
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      return {
        counter: Number(parsed.counter) || 0,
        startEquity: Number(parsed.startEquity) || null,
        halted: Boolean(parsed.halted),
        entries: parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {},
        ordersPlaced: Number(parsed.ordersPlaced) || 0,
      };
    } catch {
      log(`state file ${path} unreadable, starting fresh`);
    }
  }
  return { counter: 0, startEquity: null, halted: false, entries: {}, ordersPlaced: 0 };
}

function saveState(path, state) {
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

// --- Polymarket price discovery ---------------------------------------------
// predicted.gg names a contract after the Polymarket market slug:
// slug uppercased, non-alphanumerics folded to "_", truncated to fit 64
// chars with a short hash of "NAME:token" when needed, plus the side and
// venue suffix. Rebuilding that name lets us join the venue's instrument
// list to Polymarket tokens without any token id from predicted.gg.

function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_+$/, '')}_${hash}`;
  }
  return name + suffix;
}

function gammaList(value) {
  if (Array.isArray(value)) return value;
  try {
    return JSON.parse(value || '[]');
  } catch {
    return [];
  }
}

// Walk the most-traded Polymarket markets and index every YES/NO contract
// symbol we might care about. Proposed or disputed resolutions are dropped
// here: the venue blocks opening those anyway, and theta is not worth a
// resolution fight.
async function indexPolymarket(wanted) {
  const found = new Map();
  for (let offset = 0; offset < 500 && found.size < wanted.size; offset += 100) {
    const markets = await fetchJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
    );
    if (!Array.isArray(markets) || markets.length === 0) break;
    for (const market of markets) {
      const tokens = gammaList(market.version === 'v2' ? market.positionIds : market.clobTokenIds);
      if (!market.slug || tokens.length !== 2) continue;
      const resolution = String(market.umaResolutionStatus || '').toLowerCase();
      if (resolution === 'proposed' || resolution === 'disputed') continue;
      for (const [index, side] of ['YES', 'NO'].entries()) {
        const symbol = contractSymbol(market.slug, side, tokens[index]);
        if (!wanted.has(symbol)) continue;
        found.set(symbol, {
          symbol,
          slug: market.slug,
          token: tokens[index],
          volume24h: Number(market.volume24hr) || 0,
          endsAt: Date.parse(market.endDate) || NaN,
          question: String(market.question || ''),
        });
      }
    }
    if (markets.length < 100) break;
  }
  return found;
}

// Best bid/ask for a batch of tokens in one CLOB call. A token missing
// either side has no usable price and is left out.
async function fetchBooks(tokens) {
  const books = new Map();
  if (tokens.length === 0) return books;
  const docs = await fetchJson('https://clob.polymarket.com/books', {
    method: 'POST',
    body: JSON.stringify(tokens.map((token) => ({ token_id: token }))),
  });
  for (const doc of Array.isArray(docs) ? docs : []) {
    const bids = (doc.bids || []).map((level) => Number(level.price)).filter(Number.isFinite);
    const asks = (doc.asks || []).map((level) => Number(level.price)).filter(Number.isFinite);
    if (bids.length === 0 || asks.length === 0) continue;
    const bid = Math.max(...bids);
    const ask = Math.min(...asks);
    if (ask > 0 && ask < 1 && bid > 0 && bid < ask) {
      books.set(doc.asset_id, { bid, ask, mid: (bid + ask) / 2, spread: ask - bid });
    }
  }
  return books;
}

// Every open, tradable Polymarket prediction contract the venue lists.
async function listOpenContracts(cfg) {
  const symbols = new Set();
  let cursor = '';
  do {
    const page = await api(
      cfg,
      `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    for (const item of page.items || []) {
      const status = String(item.resolution_status || item.status || 'open').toLowerCase();
      if (status !== 'open') continue;
      if (!item.tradable || item.close_only) continue;
      if (/_(YES|NO)\.POLYMARKET$/.test(item.symbol || '')) symbols.add(item.symbol);
    }
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  return symbols;
}

// --- orders -----------------------------------------------------------------

async function placeOrder(cfg, state, request) {
  state.counter += 1;
  const clientOrderId = `mf1.${cfg.commit8}.${state.counter}`;
  const body = { client_order_id: clientOrderId, asset_class: 'prediction', time_in_force: 'gtc', ...request };
  saveState(cfg.statePath, state); // counter is burned even if the venue refuses
  if (cfg.dryRun) {
    log(`DRY RUN would place ${body.side} ${body.symbol} ${body.notional ? `$${body.notional}` : body.qty} tag=${clientOrderId}`);
    return { dryRun: true };
  }
  const accepted = await api(cfg, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  state.ordersPlaced += 1;
  saveState(cfg.statePath, state);
  const order = accepted.order || {};
  log(
    `${body.side} ${body.symbol} ${body.notional ? `$${body.notional}` : `qty ${body.qty}`} ` +
      `tag=${clientOrderId} status=${order.status || 'accepted'} filled=${order.filled_qty ?? '?'}`,
  );
  return accepted;
}

function sellAll(cfg, state, position) {
  return placeOrder(cfg, state, { symbol: position.symbol, side: 'sell', type: 'market', qty: position.qtyText });
}

// --- one pass ---------------------------------------------------------------

async function runPass(cfg) {
  const state = loadState(cfg.statePath);
  const now = Date.now();
  const msLeft = DEADLINE_MS - now;

  const [account, positionDoc] = await Promise.all([api(cfg, '/v1/account'), api(cfg, '/v1/positions')]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable or non-positive');
  if (!state.startEquity) {
    state.startEquity = equity;
    saveState(cfg.statePath, state);
    log(`start equity recorded: $${equity.toFixed(2)}`);
  }

  const positions = new Map();
  for (const item of positionDoc.items || []) {
    const qty = Number(item.qty);
    if (Number.isFinite(qty) && qty > 0) {
      positions.set(String(item.symbol), {
        symbol: String(item.symbol),
        qty,
        qtyText: String(item.qty),
        venueAvg: Number(item.avg_price ?? item.average_price ?? item.cost_basis) || null,
      });
    }
  }
  log(
    `pass mode=${cfg.mode} equity=$${equity.toFixed(2)} start=$${state.startEquity.toFixed(2)} ` +
      `held=${positions.size} ordersPlaced=${state.ordersPlaced} hoursLeft=${(msLeft / HOUR_MS).toFixed(1)}`,
  );

  // Price everything held plus everything we might buy, in one sweep.
  const openSymbols = await listOpenContracts(cfg);
  const wanted = new Set([...openSymbols, ...positions.keys()]);
  const indexed = await indexPolymarket(wanted);
  const books = await fetchBooks([...indexed.values()].map((contract) => contract.token));
  const priceOf = (symbol) => {
    const contract = indexed.get(symbol);
    return contract ? books.get(contract.token) || null : null;
  };

  // Portfolio halt: past -1.2% from start, flatten and never open again.
  const drawdown = 1 - equity / state.startEquity;
  if (!state.halted && drawdown > HALT_DRAWDOWN) {
    state.halted = true;
    saveState(cfg.statePath, state);
    log(`HALT: drawdown ${(drawdown * 100).toFixed(2)}% exceeds ${(HALT_DRAWDOWN * 100).toFixed(1)}%, flattening`);
  }
  const mustFlatten = cfg.mode === 'flatten' || state.halted || msLeft <= FLATTEN_LAST_MS;

  // Exits before entries, always.
  let grossValue = 0;
  for (const position of [...positions.values()]) {
    const book = priceOf(position.symbol);
    const entry = state.entries[position.symbol];
    const avgPrice = entry?.avgPrice || position.venueAvg || null;
    if (book) grossValue += position.qty * book.mid;
    else if (avgPrice) grossValue += position.qty * avgPrice;

    let reason = null;
    if (mustFlatten) reason = cfg.mode === 'flatten' ? 'flatten mode' : state.halted ? 'halt' : 'final 6 hours';
    else if (book && book.mid >= TAKE_PROFIT_PRICE) reason = `take profit price ${book.mid.toFixed(3)}`;
    else if (book && avgPrice && book.mid >= avgPrice * (1 + TAKE_PROFIT_REL)) reason = `take profit +${(((book.mid / avgPrice) - 1) * 100).toFixed(1)}%`;
    else if (book && book.mid < STOP_PRICE) reason = `stop price ${book.mid.toFixed(3)} below ${STOP_PRICE}`;
    else if (book && avgPrice && book.mid <= avgPrice * (1 - STOP_REL)) reason = `stop -${((1 - book.mid / avgPrice) * 100).toFixed(1)}% from entry`;

    if (reason) {
      try {
        await sellAll(cfg, state, position);
        log(`exit ${position.symbol}: ${reason}`);
        grossValue -= book ? position.qty * book.mid : avgPrice ? position.qty * avgPrice : 0;
        positions.delete(position.symbol);
        delete state.entries[position.symbol];
        saveState(cfg.statePath, state);
      } catch (err) {
        log(`exit ${position.symbol} refused (${reason}): ${err.message}`);
      }
    }
  }

  if (mustFlatten) {
    log(`flatten pass done, ${positions.size} position(s) remain`);
    return;
  }
  if (msLeft <= NO_OPEN_LAST_MS) {
    log('inside final 24 hours: holding only, no new positions');
    return;
  }

  // Candidate favorites: liquid, tight book, priced like a favorite, ending
  // after the deadline (no resolution gamble inside the window) and
  // preferably within about 60 days so theta has something to pull on.
  const candidates = [];
  for (const contract of indexed.values()) {
    if (!openSymbols.has(contract.symbol)) continue;
    const book = books.get(contract.token);
    if (!book) continue;
    if (book.mid < FAVORITE_MIN || book.mid > FAVORITE_MAX) continue;
    if (book.spread > MAX_SPREAD) continue;
    if (contract.volume24h < MIN_VOLUME_24H) continue;
    if (!Number.isFinite(contract.endsAt) || contract.endsAt <= DEADLINE_MS) continue;
    const daysToEnd = (contract.endsAt - now) / DAY_MS;
    // Score: liquidity first, then tightness, then a mid-band price with
    // room to run, then sooner resolution. Pure ranking, no magic.
    const score =
      Math.log10(contract.volume24h) * 2 -
      book.spread * 40 -
      Math.abs(book.mid - 0.88) * 6 -
      Math.max(0, daysToEnd - PREFER_END_WITHIN_DAYS) * 0.01;
    candidates.push({ ...contract, book, daysToEnd, score });
  }
  candidates.sort((a, b) => b.score - a.score);
  log(`${candidates.length} favorite candidates after filters`);

  // Diversify: one side per market, and skip near-duplicate questions that
  // share three or more significant words with one already chosen or held.
  const significantWords = (text) =>
    new Set(text.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w.length >= 4));
  const chosenSlugs = new Set([...positions.keys()].map((s) => indexed.get(s)?.slug).filter(Boolean));
  const chosenWordSets = [...positions.keys()]
    .map((s) => indexed.get(s)?.question)
    .filter(Boolean)
    .map(significantWords);

  const grossCapUsd = equity * GROSS_CAP;
  const perContractCapUsd = equity * PER_CONTRACT_CAP;
  const trancheUsd = equity * TRANCHE;

  for (const candidate of candidates) {
    if (positions.size >= MAX_CONTRACTS && !positions.has(candidate.symbol)) break;
    if (grossValue >= grossCapUsd - MIN_ORDER_USD) break;

    const held = positions.get(candidate.symbol);
    const heldValue = held ? held.qty * candidate.book.mid : 0;
    if (!held) {
      if (chosenSlugs.has(candidate.slug)) continue;
      const words = significantWords(candidate.question);
      const nearDuplicate = chosenWordSets.some((set) => [...words].filter((w) => set.has(w)).length >= 3);
      if (nearDuplicate) continue;
    }

    const room = Math.min(trancheUsd, perContractCapUsd - heldValue, grossCapUsd - grossValue);
    if (room < MIN_ORDER_USD) continue;
    const notional = Math.floor(room * 100) / 100;

    try {
      await placeOrder(cfg, state, {
        symbol: candidate.symbol,
        side: 'buy',
        type: 'market',
        notional: notional.toFixed(2),
      });
      log(
        `buy ${candidate.symbol} $${notional.toFixed(2)} mid=${candidate.book.mid.toFixed(3)} ` +
          `spread=${candidate.book.spread.toFixed(3)} vol24h=$${Math.round(candidate.volume24h)} ` +
          `endsIn=${candidate.daysToEnd.toFixed(0)}d "${candidate.question.slice(0, 80)}"`,
      );
      grossValue += notional;
      if (!held) {
        positions.set(candidate.symbol, { symbol: candidate.symbol, qty: notional / candidate.book.ask, qtyText: '0' });
        chosenSlugs.add(candidate.slug);
        chosenWordSets.push(significantWords(candidate.question));
      }
      // Track a blended entry price for the relative exits. Market buys
      // fill near the ask, so the ask is the honest cost estimate.
      const prev = state.entries[candidate.symbol];
      const addedQty = notional / candidate.book.ask;
      if (prev && prev.qty > 0) {
        const totalQty = prev.qty + addedQty;
        state.entries[candidate.symbol] = {
          avgPrice: (prev.avgPrice * prev.qty + candidate.book.ask * addedQty) / totalQty,
          qty: totalQty,
          firstAt: prev.firstAt,
        };
      } else {
        state.entries[candidate.symbol] = {
          avgPrice: candidate.book.ask,
          qty: (held?.qty || 0) + addedQty,
          firstAt: new Date().toISOString(),
        };
      }
      saveState(cfg.statePath, state);
    } catch (err) {
      log(`buy ${candidate.symbol} refused: ${err.message}`);
    }
  }

  log(
    `pass done: held=${positions.size} gross~$${grossValue.toFixed(2)} ` +
      `(${(grossValue / equity * 100).toFixed(1)}% of equity, cap ${GROSS_CAP * 100}%) ordersPlaced=${state.ordersPlaced}`,
  );
}

async function main() {
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from the submitted commit SHA; refusing to trade untagged');
  }
  const cfg = {
    baseUrl: (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey: requiredEnv('CT_API_KEY'),
    commit8,
    statePath: resolve(process.env.BOT_STATE_PATH || 'bot-state.json'),
    mode: (process.env.BOT_MODE || 'pass').toLowerCase() === 'flatten' ? 'flatten' : 'pass',
    dryRun: process.env.BOT_DRY_RUN === '1',
  };
  const once = process.env.ONCE === '1';
  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 10_800);
  log(`Panen Peluang Tenang starting: mode=${cfg.mode} commit8=${commit8} state=${cfg.statePath} once=${once} dryRun=${cfg.dryRun}`);

  for (;;) {
    try {
      await runPass(cfg);
    } catch (err) {
      log(`pass failed: ${err.message}`);
      if (once) process.exitCode = 1;
    }
    if (once) break;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
