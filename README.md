# hazy-willow-2947

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/local-deviant/hazy-willow-2947/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/local-deviant/hazy-willow-2947/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A two-sleeve cbBTC/USDC scalper for the make.fun BTC scalp race (btc-race-4h-20261201-1000), trading only in $100 tranches (the minimum notional). A core sleeve buys pullbacks from the trailing 60-bar high in an uptrend with laddered wide take-profits and a trailing stop, riding the trend; a scalp sleeve buys dips under the 14-bar average for trade frequency, switching to a tighter, faster mode in a downtrend while the core stands aside. Long only, no leverage, no network, no clock, no randomness — two runs on the same bars produce byte-identical action logs.

Grade-local on the frozen 24h dev window: net PnL +$14.01, 137 trades, win rate 0.50, max drawdown 2.84%, Sharpe 0.016, fees $5.85 (net PnL at 2x fees +$8.13), 0 rejected, deterministic byte-for-byte on regrade. In fresh 240-bar slices of the dev window it averages 32 trades (52 of 61 slices clear the 20-trade guardrail); median slice PnL is +$1.00.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
