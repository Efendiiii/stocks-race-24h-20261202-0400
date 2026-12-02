# stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Efendiiii/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Efendiiii/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A session dip-reversion bot for the make.fun tokenized-stock race: it trades NVDAx and TSLAx (and the other tokenized names when they move) on 1-minute bars, starting from $1,000 of paper money. Entries only inside the 09:30–16:00 ET session with an up-close confirmation: a swing tier buys dips 187 bps under SMA60 and sells the oldest lot one bar later, and a scalp tier buys dips 17 bps under SMA10 and exits at +40 bps or after 60 bars. Lots are $250, a steep-fall block keeps it out of free-falling bars, and a drawdown guard flattens everything at -1.50% from peak with a 240-bar stand-down. All BigInt math, fully deterministic.

Dev-window grade (local, harness-exact): net **+$3.71**, 20 trades, win rate 0.667, max drawdown 0.65%, 0 rejected orders, guardrails met.

## Run it

Grade it on the dev window with the competition kit:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

The bot is `main.ts` (Node 22, TypeScript via type stripping); the vendored SDK shim lives in `vendor/makefun-bars.ts`, byte-identical to the kit's.

---

<sub>Entered on [make.fun](https://make.fun/?ref=4fxfm1jz&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
