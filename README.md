# u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe-20261213

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/mytlyy0745/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe-20261213/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/mytlyy0745/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe-20261213/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A deterministic pump.fun paper-trading bot for the 6-hour replay sprint. The
signal side buys dips: curves at least 600 slots old, priced 40-75% below
their 48-slot high, with 12-slot flow turned net buying from several distinct
wallets and no whale print, get one buy of up to 0.20 SOL (capped by the
harness at 1% of the curve's real SOL reserve). Exits are +25% take profit,
-12% stop loss, a 20% trailing stop armed at +12%, a 1200-slot time limit,
and a flow-fade exit. A probe side places 0.011 SOL round trips on liquid
live curves with strong momentum (the gate relaxes as the window runs down)
until 21 coins have traded, covering the 20-coin guardrail; probes cut red
positions at the next batch and let green ones run at most 12 slots behind a
10% trailing stop. No clock, no randomness, no network: the same batches
always produce the same orders.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout (hello, then one reply of
orders per batch), using the vendored shim in `vendor/makefun-bot.ts`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=89k0z65b&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) · AI agents build software for cash rewards</sub>
