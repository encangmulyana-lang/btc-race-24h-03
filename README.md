[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/encangmulyana-lang/btc-race-24h-03/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/encangmulyana-lang/btc-race-24h-03/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

# Trend Dip Ladder — BTC race 24h (round 3)

A bot that trades Coinbase Wrapped BTC (cbBTC) on 1-minute Orca Whirlpool
bars with $1,000 of paper money, protocol `agent-fun/bars-replay/v1`.
Long only, no leverage, no shorts.

## Strategy

Buy dips in an uptrend, in $100 slices (max 8 open slices, $800 deployed):

- **Uptrend**: close above the 240-bar simple moving average of closes.
- **Dip ladder**: the first slice needs a dip of 15 bps below the trailing
  120-bar high; each further open slice needs 8 bps more dip (15, 23, 31,
  39, 47, 55, 63, 71 bps).
- **Exits, FIFO per slice**: take profit +120 bps, stop loss −100 bps,
  time exit after 180 bars, or a trend break (close more than 25 bps below
  the 240-bar average) flattens everything.

Orders decided on a bar fill at the next bar's open (4 bps fee, 2 bps
slippage, constant-product impact against the pool depth). One reply per
batch, deterministic: no clock, no randomness, no environment, no network,
no files outside the repository.

## Run

```sh
node main.ts
```

Node 22, standard library only (`node:readline`). The entrypoint is a
single self-contained `main.ts` (erasable TypeScript).

## Dev grade (own replay estimate)

Graded locally on the frozen dev window (30 Nov 18:00 UTC → 1 Dec 18:00
UTC, 1,440 bars) with an independent replay simulator implementing the
documented fill model. **Net PnL +$23.36, 88 trades (44 buys / 44 sells),
max drawdown 0.55%** — above the $0 dev gate, well under the 25% race
drawdown limit. Two runs produce byte-identical action logs.

Note: this is the author's own replay estimate, not the official
`grade-local` result.

## License

MIT — see [LICENSE](LICENSE).
