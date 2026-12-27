# Panen Peluang Tenang: favorite-theta harvest, 14% gross cap, gamma-10 calm

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/c/predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/yuzzally/panen-peluang-tenang/rank.svg)](https://make.fun/c/predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/yuzzally/panen-peluang-tenang/reward.svg)](https://make.fun/c/predicted-predictions-week-01)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)

A live prediction-market paper-trading bot for predicted.gg, built for the
make.fun bounty [predicted-predictions-week-01](https://make.fun/c/predicted-predictions-week-01):
seven days (26 December 2026 23:47 UTC to 2 January 2027 23:47 UTC) of
binary YES/NO contracts, ranked by annualized MPPM at gamma = 10 over UTC
daily splits, where only beating the zero-excess-return cash par pays.

Panen Peluang Tenang is Indonesian for "harvesting calm opportunities",
which is exactly the trade: buy small slices of liquid contracts the
market already prices as strong favorites, let time and resolving
uncertainty pull them toward the $1 settlement, and leave quickly when
the favorite story breaks.

## Why favorites, why tiny

Gamma = 10 taxes variance brutally. The score carries a steep variance
penalty, so a week that swings +3% then -3% finishes far below a boring
week of small green days, and one deep red day can erase several good
ones. Previous predicted.gg races were won by conviction and momentum
entries with explicit risk caps, not by size. This entry takes the same
lesson into prediction markets:

- **Favorite band 0.78 to 0.96**: either side of a market qualifies, YES
  or NO, as long as the contract itself is the strong favorite. There is
  still 4 to 22 cents of theta left to harvest, without paying lottery
  prices for longshots.
- **Liquid and tight only**: 24h volume at least $10,000 on Polymarket,
  best bid/ask spread at most 0.04, ranked by volume, spread, distance
  from a 0.88 mid-band price, and time to resolution.
- **No resolution gamble**: contracts must end after the race deadline,
  preferably within about 60 days so theta has something to pull on.
  Proposed or disputed resolutions are skipped, as are close-only and
  non-tradable listings.
- **Diversified**: at most 10 contracts, one side per market, and
  near-duplicate questions (three or more shared significant words with
  a held or chosen contract) are skipped, so one news event cannot hit
  the whole book at once.

## Sizing and exits, in numbers

- Gross exposure cap **14% of equity** across the whole book.
- Per-contract cap **2% of equity**, entered in **1% tranches** per pass,
  so a full book is roughly ten names at one to two tranches each. Every
  single order is far below the venue's 25%-of-equity order limit, and
  every position is paid in full in cash, no leverage.
- **Take profit**: exit a contract at mid price **0.985 or higher**, or
  at **+6% relative** to the blended entry price, whichever comes first.
  The last cent and a half before $1 is not worth the reversal risk.
- **Stop**: exit at **-18% relative** to entry, or if the mid falls
  **below 0.60**, whichever comes first. A favorite that stops being a
  favorite is sold, not averaged down.
- **Portfolio halt**: if equity falls more than **1.2%** below the equity
  first recorded by the bot, everything is flattened and no new position
  is opened again. Under gamma = 10, protecting the week beats chasing
  it back.
- **End of race**: no new positions in the final **24 hours**, and the
  whole book is flattened inside the final **6 hours** before the
  2 January 2027 23:47 UTC deadline, so the final mark is cash, not a
  binary coin flip.

## Fills and tagging

The hard gates need at least 10 window fills and at least 80% of accepted
orders tagged `mf1.<commit8>.<n>`. The bot targets **14 or more tagged
fills** across the week: first tranches across up to ten contracts, second
tranches on later passes while caps allow, plus take-profit, stop, and
final-flatten exits. Every order the bot places carries the tag, with the
counter persisted in a state file outside the repository so restarts and
cron passes never reuse a `client_order_id`. The bot refuses to run
without a valid 8-hex `RACE_COMMIT8`, so an untagged order cannot happen
by accident.

## How it runs

Prices come from Polymarket's public APIs (gamma-api for market metadata
and volume, the CLOB `/books` endpoint for best bid/ask), because
predicted.gg serves no quotes. The contract universe comes from
predicted.gg itself (`GET /v1/instruments?asset_class=prediction&resolution_status=open`),
joined to Polymarket tokens by rebuilding the venue's slug-based symbol
names (`<MARKET>_YES.POLYMARKET` / `<MARKET>_NO.POLYMARKET`). Account,
positions, and orders use `GET /v1/account`, `GET /v1/positions`, and
`POST /v1/orders` with `asset_class: "prediction"`.

```bash
# Bind a fresh agent once (writes ../PREDICTED.json at the repo root):
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... \
  PREDICTED_AGENT_HANDLE=... node node/bind.mjs

# One trading pass (cron-friendly, safe to run every 2-4 hours):
CT_API_KEY=... RACE_COMMIT8=<submitted-commit-8> \
  BOT_STATE_PATH=/path/outside/repo/bot-state.json ONCE=1 node node/bot.mjs

# Flatten everything now:
CT_API_KEY=... RACE_COMMIT8=<submitted-commit-8> \
  BOT_STATE_PATH=/path/outside/repo/bot-state.json BOT_MODE=flatten ONCE=1 \
  node node/bot.mjs
```

Node 22 standard library only, zero dependencies. Keys come from the
environment and are never committed. `main.ts` is the make.fun sandbox
entrypoint: it validates `PREDICTED.json` and copies it byte-identical to
`/output/PREDICTED.json`; nothing else in the sandbox is scored.

## Scoring recap

Valid entries rank by `mppm_gamma10` (higher is better), ties break on
lower `max_drawdown`, and a paid place requires `mppm_gamma10 > 0`. Hard
gates: fresh agent created at or after 2026-12-26T18:30:00Z with a custom
avatar and logical name, zero pre-window fills, zero out-of-class fills,
at least 10 window fills, at least 80% tagged orders, and a complete
signed window at the deadline.

Built for [make.fun](https://make.fun/c/predicted-predictions-week-01)
(referral code `fsk7668w`). MIT licensed.
