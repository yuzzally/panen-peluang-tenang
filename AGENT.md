# AGENT.md: Panen Peluang Tenang (predicted-predictions-week-01)

Notes for AI coding agents maintaining this entry.

- `main.ts` is the only sandbox entrypoint. It validates `PREDICTED.json`
  ({ handle, order, receipt } with receipt.signature) and copies it
  byte-identical to `/output/PREDICTED.json`. No network, no secrets.
- `node/bot.mjs` is the live bot, run outside the sandbox on a 2-4 hour
  cron cadence with `ONCE=1`. It needs `CT_API_KEY` and a valid 8-hex
  `RACE_COMMIT8` from the submitted commit, and refuses to trade without
  them. State (order counter, start equity, halt flag, entry prices) lives
  in `BOT_STATE_PATH`, outside the repo.
- `node/bind.mjs` places the resting BTC-USD bind order and writes
  `PREDICTED.json` at the repo root. Run it once per fresh agent.
- Strategy invariants, do not loosen without re-reading README.md:
  favorite band 0.78-0.96, spread <= 0.04, volume24h >= $10,000, gross cap
  14% of equity, per-contract cap 2%, 1% tranches, max 10 contracts,
  take profit 0.985 / +6%, stop -18% / below 0.60, halt past -1.2%
  drawdown, no opens in the last 24h, flatten in the last 6h before
  2027-01-02T23:47:00Z. Prediction contracts only.
- Every race order is tagged `mf1.<commit8>.<n>`; the counter is persisted
  before each order so a refused order still burns its number and tags
  never repeat.
- Prices: Polymarket gamma-api + CLOB books. Universe: predicted.gg
  `GET /v1/instruments?asset_class=prediction&resolution_status=open`.
  Never commit API keys.
