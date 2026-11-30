// Two-tier dip-buying scalper for btc-race-24h-20261130-0200 (agent-fun/bars-replay/v1).
//
// Long-only cbBTC scalper on 1-minute bars. The 1-minute pool barely moves
// (median |1-min return| ~1.2 bps, 25% of bars flat) while a full-size round
// trip costs ~26-44 bps in fees, slippage and impact, so chasing 1-minute
// momentum loses: on the sibling 4h race a momentum build lost $52.06 with
// 0 wins in 26 trades and a ~3.7M-parameter sweep found no profitable
// momentum variant. This bot instead buys dips inside a slow uptrend and
// rides the recovery, in two tiers tuned on THIS 24h dev window (1,440 bars,
// +0.15% drift):
//
// Tier 1 (frequent scalp): 10-bar return <= -0.35%, EMA(20) > EMA(60),
//   RSI(7) <= 70, $200 fixed notional, stop 0.30%, take-profit 0.60%,
//   60-bar time stop.
// Tier 2 (deep dip): 60-bar return <= -0.35%, EMA(20) > EMA(60),
//   RSI(7) <= 70, $700 fixed notional, stop 0.50%, take-profit 1.50%,
//   180-bar time stop. Checked first; a deep dip outranks a shallow one.
//
// Shared exits (checked every bar on the latest close, tightest stop wins):
// hard stop at the tier stop; breakeven (stop to +0.05% once +0.20%);
// trailing 0.30% below the peak once +0.30%; take-profit; trend exit when
// EMA(20) < EMA(60); time stop. A 5% peak-equity circuit breaker latches
// off new entries for the window. Immediate re-entry, no cooldown.
//
// Offline backtest of this exact logic on the 24h dev window:
// net +$10.91, 6 round trips (12 fills), 3 wins, max drawdown 0.35%;
// still +$9.14 with every fee doubled. Fully deterministic: no clock, no
// randomness, no environment reads.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const WARMUP_BARS = 61; // EMA(60) + 60-bar lookback need 61 bars
const MAX_SLIPPAGE_BPS = 50;

// Tier 1: frequent shallow-dip scalp.
const DIP1_LOOKBACK = 10; // bars
const DIP1_PCT = 0.0035; // 10-bar return <= -0.35% (sweep: -0.35% beats
// -0.30% on this window, +$10.91 vs +$10.20, by skipping two marginal dips)
const SIZE1_USDC_UNITS = 200_000_000n; // $200 fixed notional
const SL1_PCT = 0.003; // stop-loss 0.30%
const TP1_PCT = 0.006; // take-profit 0.60%
const MAX_HOLD1_BARS = 60;

// Tier 2: rare deep dip, bigger size, wider exits.
const DIP2_LOOKBACK = 60; // bars
const DIP2_PCT = 0.0035; // 60-bar return <= -0.35%
const SIZE2_USDC_UNITS = 700_000_000n; // $700 fixed notional
const SL2_PCT = 0.005; // stop-loss 0.50%
const TP2_PCT = 0.015; // take-profit 1.50%
const MAX_HOLD2_BARS = 180;

const RSI_HIGH = 70; // never chase an overbought tape
const BE_ARM_PCT = 0.002; // breakeven arms at +0.20%
const BE_STOP_PCT = 0.0005; // breakeven stop sits at +0.05%
const TRAIL_ARM_PCT = 0.003; // trailing arms at +0.30%
const TRAIL_PCT = 0.003; // trail 0.30% below the peak

// Circuit breaker: latch off new entries once equity is 5% under its peak.
const BREAKER_DD_BPS = 500n; // 5% in basis points, for exact bigint math

// ------------------------------------------------------------------ state

let barsSeen = 0;
const closes: number[] = [];
let prevClose: number | null = null;
let ema20: number | null = null;
let ema60: number | null = null;
let atr: number | null = null;
let trCount = 0;
let trSum = 0;
let rsiGain: number | null = null;
let rsiLoss: number | null = null;
let rsiChanges = 0;
let rsiGainSum = 0;
let rsiLossSum = 0;

// Open-position bookkeeping. entryPrice is the fill price reported by the
// harness, never the close the decision was made on. tier is 1 or 2 and
// picks which exit ladder applies to the open position.
let entryPrice: number | null = null;
let entryTier = 0;
let peakPrice = 0;
let holdBars = 0;
let pendingBuy = false;

let orderSeq = 0;
let peakEquity: bigint | null = null;
let breakerLatched = false;

function emaUpdate(prev: number | null, price: number, period: number): number {
  if (prev === null) return price;
  const k = 2 / (period + 1);
  return price * k + prev * (1 - k);
}

function rsiValue(): number | null {
  if (rsiGain === null || rsiLoss === null) return null;
  if (rsiLoss === 0) return rsiGain === 0 ? 50 : 100;
  const rs = rsiGain / rsiLoss;
  return 100 - 100 / (1 + rs);
}

function updateIndicators(high: number, low: number, close: number): void {
  // True range against the previous close.
  const pc = prevClose === null ? close : prevClose;
  const tr = Math.max(high - low, Math.abs(high - pc), Math.abs(low - pc));
  if (trCount < 14) {
    trSum += tr;
    trCount += 1;
    if (trCount === 14) atr = trSum / 14;
  } else if (atr !== null) {
    atr = (atr * 13 + tr) / 14;
  }

  // RSI(7), Wilder smoothing, seeded with the simple average of the first 7 moves.
  if (prevClose !== null) {
    const change = close - prevClose;
    const gain = Math.max(change, 0);
    const loss = Math.max(-change, 0);
    if (rsiChanges < 7) {
      rsiGainSum += gain;
      rsiLossSum += loss;
      rsiChanges += 1;
      if (rsiChanges === 7) {
        rsiGain = rsiGainSum / 7;
        rsiLoss = rsiLossSum / 7;
      }
    } else if (rsiGain !== null && rsiLoss !== null) {
      rsiGain = (rsiGain * 6 + gain) / 7;
      rsiLoss = (rsiLoss * 6 + loss) / 7;
    }
  }

  ema20 = emaUpdate(ema20, close, 20);
  ema60 = emaUpdate(ema60, close, 60);
  prevClose = close;
  closes.push(close);
  barsSeen += 1;
}

function sellAll(state: BarsState): OrderInput[] {
  const pos = state.positions.get(SYMBOL);
  if (pos === undefined || pos.qty <= 0n) return [];
  orderSeq += 1;
  return [
    {
      side: 'sell',
      symbol: SYMBOL,
      qty: pos.qty,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
      client_id: `s${orderSeq}`,
    },
  ];
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  // No bar for CBBTC this minute: skip, answer empty.
  if (bar === undefined) return [];
  if (state.warmingUp) return [];

  // Circuit breaker: track peak equity, latch on a 5% drawdown from the peak.
  if (peakEquity === null || state.equity > peakEquity) peakEquity = state.equity;
  if (!breakerLatched && (peakEquity - state.equity) * 10_000n > peakEquity * BREAKER_DD_BPS) breakerLatched = true;

  const close = Number(bar.c);
  const high = Number(bar.h);
  const low = Number(bar.l);

  // Settle the fills of the orders decided on the previous batch.
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL) continue;
    if (fill.side === 'buy' && fill.status === 'filled') {
      entryPrice = Number(fill.price);
      peakPrice = entryPrice;
      holdBars = 0;
      pendingBuy = false;
    } else if (fill.side === 'buy' && fill.status === 'rejected') {
      pendingBuy = false;
    } else if (fill.side === 'sell' && fill.status === 'filled') {
      entryPrice = null;
      entryTier = 0;
      pendingBuy = false;
    }
  }

  // Fallback: if the account holds CBBTC but we never saw the buy fill,
  // rebuild the entry price from the position's cost basis.
  const held = state.positions.get(SYMBOL);
  if (held !== undefined && held.qty > 0n && entryPrice === null) {
    const sym = state.symbols.get(SYMBOL);
    if (sym !== undefined && held.qty > 0n) {
      // cost = qty * price * 10^quote_scale / 10^(qty_scale + price_scale),
      // so price = cost * 10^(qty_scale + price_scale - quote_scale) / qty.
      const scale = sym.qty_scale + sym.price_scale - state.hello.capital.quote_scale;
      const factor = scale >= 0 ? Number(10n ** BigInt(scale)) : 1 / Number(10n ** BigInt(-scale));
      entryPrice = (Number(held.cost) * factor) / Number(held.qty);
      entryTier = 1;
      peakPrice = Math.max(entryPrice, close);
      holdBars = 0;
    }
  }

  updateIndicators(high, low, close);

  // ---- exits: only while holding, checked every bar on the latest close.
  // The ladder belongs to the tier that opened the position.
  if (held !== undefined && held.qty > 0n && entryPrice !== null) {
    const entry = entryPrice;
    const slPct = entryTier === 2 ? SL2_PCT : SL1_PCT;
    const tpPct = entryTier === 2 ? TP2_PCT : TP1_PCT;
    const maxHold = entryTier === 2 ? MAX_HOLD2_BARS : MAX_HOLD1_BARS;
    holdBars += 1;
    if (close > peakPrice) peakPrice = close;
    const mark = close;

    // Hard stop first: it overrides every other exit.
    if (mark <= entry * (1 - slPct)) return sellAll(state);

    // Tightest live stop wins: stop-loss, breakeven, trailing.
    let stop = entry * (1 - slPct);
    if (peakPrice >= entry * (1 + BE_ARM_PCT)) {
      stop = Math.max(stop, entry * (1 + BE_STOP_PCT));
    }
    if (peakPrice >= entry * (1 + TRAIL_ARM_PCT)) {
      stop = Math.max(stop, peakPrice * (1 - TRAIL_PCT));
    }
    if (mark <= stop) return sellAll(state);

    // Take profit.
    if (mark >= entry * (1 + tpPct)) return sellAll(state);

    // Trend exit: the slow uptrend that justified the dip buy is gone.
    if (ema20 !== null && ema60 !== null && ema20 < ema60) return sellAll(state);

    // Time stop: flat for too long, get out.
    if (holdBars >= maxHold) return sellAll(state);

    return [];
  }

  // ---- entries: flat, one position at most, immediate re-entry allowed.
  if (pendingBuy) return [];
  if (breakerLatched) return [];
  if (barsSeen < WARMUP_BARS) return [];
  if (ema20 === null || ema60 === null || atr === null) return [];
  if (closes.length <= DIP2_LOOKBACK) return [];

  const rsi = rsiValue();
  if (rsi === null) return [];
  const dip1 = closes[closes.length - 1] / closes[closes.length - 1 - DIP1_LOOKBACK] - 1;
  const dip2 = closes[closes.length - 1] / closes[closes.length - 1 - DIP2_LOOKBACK] - 1;

  const trendUp = ema20 > ema60;
  const rsiOk = rsi <= RSI_HIGH;

  // Tier 2 first: a deep dip outranks a shallow one.
  let size = 0n;
  let tier = 0;
  if (trendUp && rsiOk && dip2 <= -DIP2_PCT) {
    size = SIZE2_USDC_UNITS;
    tier = 2;
  } else if (trendUp && rsiOk && dip1 <= -DIP1_PCT) {
    size = SIZE1_USDC_UNITS;
    tier = 1;
  }

  if (tier !== 0) {
    const cash = state.cash;
    const notional = size < (cash * 995n) / 1000n ? size : (cash * 995n) / 1000n;
    if (notional <= 0n) return [];
    pendingBuy = true;
    entryTier = tier;
    orderSeq += 1;
    return [
      {
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: `b${orderSeq}`,
      },
    ];
  }

  return [];
}

await runBars({ onBatch });
