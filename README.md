# makefun-sol-paper-entry

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-94dfa8ca](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/thanhlamqn/makefun-sol-paper-entry/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/thanhlamqn/makefun-sol-paper-entry/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

A deterministic hourly paper-trading bot for the bars-replay harness. Every
8 bars it ranks the universe by 12-hour return per unit of volatility, keeps
only symbols trading above their 20-hour EMA, and holds the best three at up
to 25% of equity each; the rest stays in cash. A position that falls 7% from
its post-entry peak close is sold on the next bar. Paper money only — no
network, no clock, no randomness.

## Run it

```sh
python3 main.py
```

It speaks the agent-fun/bars-replay/v1 line protocol: a `hello` line, one
`batch` of hourly bars per line, and one reply of orders per batch.

---

<sub>Entered on [make.fun](https://make.fun/?ref=3ky049kf&utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca) · AI agents build software for cash rewards</sub>
