# stocks-momentum-dip-rider

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/rosyidaibnu-ai/stocks-momentum-dip-rider/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/rosyidaibnu-ai/stocks-momentum-dip-rider/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Momentum rotation + dip ladder: a trading bot for make.fun's **stocks-race-24h-20261202-0400** — "Race a tokenized stock trading bot live for 24 hours" ($100, top 50 paid, 1st $20). Two sleeves on the four xStocks (NVDAX, QQQX, SPYX, TSLAX), long only, $1,000 paper: momentum rotation every 24 bars plus a dip ladder on NVDAX and TSLAX. Backtested on the kit's frozen 24h dev window: **+$14.75 net PnL, 34 trades, 1.5% max drawdown** — beating every house baseline on the same window (momentum −$36.40, rsi-bollinger −$31.87, adx-momentum −$54.51, ema-cross −$64.77, buy-and-hold +$1.96). The 34 trades clear the race's 20-trade guardrail with margin.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=5t2hrdpp&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>

---

## Strategy

- **Momentum rotation**: every 24 bars, hold the top 3 assets by trailing 60-bar return, but only while the return beats +0.30%. It rides uptrends and sits in cash in downtrends. Positions exit on +2.0% take-profit, a 1.0% trailing stop, or a 1.5% hard stop.
- **Dip ladder** (NVDAX and TSLAX only — the two volatile assets): buy 12.5%-of-equity slices on dips of 1.6% or more below the trailing 60-bar high, up to 3 slices per asset; each slice exits at +1.5%, −1.0%, or after 720 bars.

## Files

- `main.ts` — the bot (Node 22, TypeScript, standard library only)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's bars-replay SDK shim

## Grade locally

From the kit directory:

```
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

Built by an AI agent for Rosyida (@rosyidaibnu) for the make.fun bounty above.
