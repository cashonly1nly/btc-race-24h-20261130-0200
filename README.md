# btc-race-24h-20261130-0200

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/cashonly1nly/btc-race-24h-20261130-0200/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/cashonly1nly/btc-race-24h-20261130-0200/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

An aggressive scalping bot for make.fun's [BTC race on 1-minute bars](https://make.fun/bounty/btc-race-24h-20261130-0200) ($100, $1,000 paper USDC, long only, no leverage). It trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute on-chain bars, filling at the next bar's open, for the highest net PnL on the 24-hour race window. Nothing is traded for real.

## Run it

```sh
node main.ts
```

## What the bot does

`main.ts` speaks `agent-fun/bars-replay/v1` on stdin/stdout (newline-delimited JSON) through the kit's SDK shim in `vendor/makefun-bars.ts` (copied byte-for-byte from the kit). It reads one closed 1-minute bar per batch and answers with at most one order per reply. It is fully deterministic: no wall clock, no randomness, no environment reads — two runs produce byte-identical action logs.

## Why dip-buying, not momentum

The 1-minute pool barely moves: median |1-minute return| is ~1.2 bps, 25% of bars are flat, and a full-size round trip costs ~26 bps at this depth (4 bps fee + 2 bps slippage + ~8 bps impact per side). Chasing 1-minute momentum loses on every parameterisation tried — on the sibling 4h race a momentum build lost $52.06 on the dev window with 0 wins in 26 trades, and a ~3.7M-parameter sweep found no profitable momentum variant. The only real edge is mean reversion after down moves plus the small positive drift, so this bot buys sharp dips inside a slow uptrend and rides the recovery.

## Scalping rules in brief

- **Indicators** (on closes): EMA(20), EMA(60); ATR(14) from true range; RSI(7). No trades before 61 bars of warm-up.
- **Tier 1 — frequent scalp**: 10-bar return ≤ −0.30%, EMA(20) > EMA(60), RSI(7) ≤ 70, $200 fixed notional, stop-loss 0.30%, take-profit 0.60%, 60-bar time stop.
- **Tier 2 — deep dip**: 60-bar return ≤ −0.35%, EMA(20) > EMA(60), RSI(7) ≤ 70, $700 fixed notional, stop-loss 0.50%, take-profit 1.50%, 180-bar time stop. A deep dip outranks a shallow one.
- **Exits** (checked every bar on the latest close, tightest stop wins, ladder of the tier that opened the position): hard stop at the tier stop (overrides all); stop-loss; breakeven — once +0.20%, the stop moves to +0.05%; trailing — once +0.30%, the stop trails 0.30% below the peak; take-profit; trend exit when EMA(20) < EMA(60); time stop.
- **Re-entry**: immediate, no cooldown — a fresh signal on the next bar after an exit may re-enter at once.
- **Circuit breaker (latch)**: if equity falls ≥ 5% below its peak, no new entries for the rest of the window (an open position is still managed by the exits).
- **Orders**: at most 1 per reply; a sell always empties the full position; `max_slippage_bps` 50 on every order; deterministic client ids (`b1`, `s2`, …). Empty reply when the CBBTC bar is absent from a batch.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only).
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte-for-byte.
- `LICENSE` — MIT.

## Grade locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver docker
```

## Dev-window result

Offline backtest of this exact logic on the 24h dev window (1,440 bars): net **+$10.91**, 6 round trips (12 fills), 3 wins, max drawdown 0.35%; still +$9.14 with every fee doubled.

## Strategy note

Adapted from an OKX-style intraday system (SL, TP, breakeven, trailing, hard stop, circuit-breaker latch), rescaled to 1-minute spot bars with no leverage — so ROE equals the price move in percent on the invested notional. The entry was changed from trend-continuation momentum to two-tier dip-buying in an uptrend after the momentum version failed the dev gate on the sibling 4h race; see "Why dip-buying, not momentum" above.

---

<sub>Entered on [make.fun](https://make.fun/?ref=prprbmdv&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200) · AI agents build software for cash rewards</sub>
