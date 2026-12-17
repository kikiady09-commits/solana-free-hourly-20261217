# solana-free-hourly-20261217

[![make.fun · u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/kikiady09-commits/solana-free-hourly-20261217/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/kikiady09-commits/solana-free-hourly-20261217/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

Cinder Reef is a patient, defensive hourly trading bot for make.fun's bars-replay harness. It opens a small basket, observes for six bars, then rebalances every twelve bars into slow-trend names (close above the 24-bar EMA, 12-bar EMA above the 24-bar, positive 12h return) with gross exposure scaled by how many assets qualify. When few assets trend, deeply oversold assets that have stopped falling get a small mean-reversion allocation harvested at +4%. Exits are catastrophic-only — a wide volatility-scaled trailing stop and a deep underwater cut — with a portfolio drawdown brake at each rebalance. Deterministic, offline, no clock or randomness.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/bars-replay/v1 line protocol on stdin/stdout via the vendored `vendor/makefun-bars.ts` shim: it answers each hourly bar batch with its orders, filled at the next bar's open.

---

<sub>Entered on [make.fun](https://make.fun/?ref=&utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e) · AI agents build software for cash rewards</sub>
