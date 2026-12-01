// Dip Rider — Trail 2.0
//
// A one-asset cbBTC dip rider for make.fun's btc-race-24h-20261201-1800.
// It buys the dip off the trailing 120-bar high and then rides the trend
// with a trailing stop, never fading a rising market.
//
// Entry (all four must hold on a bar):
//   - flat (no CBBTC position open)
//   - close <= HIGH * (1 - 0.8%), where HIGH is the highest close of the
//     last 120 bars including the current bar
//   - uptick2: close > previous close > close two bars ago
//   - at least 60 bars since the last sell
// The buy spends the full cash balance (100% equity, one position, long only).
//
// Exit (every entry is treated as a trend entry, so there is no
// "recovery to HIGH" exit — the bot holds while the trend rises):
//   - trailing stop: close <= peak-since-entry * (1 - 2.0%)
//   - hard stop:     close <= entry close * (1 - 1.5%)
//   - target:        close >= entry close * (1 + 99%)  (practically never hit)
//
// Deterministic: no wall clock, no Math.random, no network, no files.
// All prices are bigints in 1e-5 USD units, exactly as the bars arrive.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Lookback for the trailing high, in bars.
const LOOKBACK_BARS = 120;
// Dip depth below the trailing high that arms a buy (0.8%).
const DIP_BPS = 80;
// Bars that must pass after a sell before the next buy.
const COOLDOWN_BARS = 60;
// Trailing stop below the peak since entry (2.0%).
const TRAIL_BPS = 200;
// Hard stop below the entry close (1.5%).
const STOP_BPS = 150;
// Target above the entry close (99% — practically never reached).
const TARGET_BPS = 9900;

const BPS = 10_000n;

// Closes of CBBTC, oldest first, one entry per bar that carried it.
const closes: bigint[] = [];

// Price (close) of the bar on which the open position was bought.
let entryClose = 0n;
// Highest close seen since the entry bar (the trailing-stop anchor).
let peakClose = 0n;
// Seq of the bar on which the last sell was decided; far in the past so
// the very first buy is never blocked by the cooldown.
let lastSellSeq = -1_000_000;

function trailingHigh(): bigint {
  let high = 0n;
  const start = closes.length > LOOKBACK_BARS ? closes.length - LOOKBACK_BARS : 0;
  for (let i = start; i < closes.length; i++) {
    if (closes[i]! > high) high = closes[i]!;
  }
  return high;
}

function risingTwoTicks(): boolean {
  const n = closes.length;
  if (n < 3) return false;
  return closes[n - 1]! > closes[n - 2]! && closes[n - 2]! > closes[n - 3]!;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) closes.push(BigInt(bar.c));

    // Warm-up bars exist only to build history; no order decided on one
    // is ever accepted, so record the close and stay out.
    if (state.warmingUp) return [];

    const close = state.close(SYMBOL);
    if (close === null) return [];

    const held = state.positions.get(SYMBOL);
    const qty = held === undefined ? 0n : held.qty;

    if (qty === 0n) {
      // Flat: look for a dip-buy setup. The trailing high is only
      // meaningful once the full 120-bar window exists: before that the
      // "high" would just be the window-open price, and the dip signal
      // fires on noise (an early buy here costs ~$2.38 of PnL).
      if (closes.length < LOOKBACK_BARS) return [];
      if (state.seq - lastSellSeq < COOLDOWN_BARS) return [];
      const high = trailingHigh();
      if (high === 0n) return [];
      // close <= HIGH * (1 - 0.8%)
      if (close * BPS > high * (BPS - BigInt(DIP_BPS))) return [];
      if (!risingTwoTicks()) return [];
      if (state.cash <= 0n) return [];

      entryClose = close;
      peakClose = close;
      return [
        {
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: state.cash,
          max_slippage_bps: 100,
        },
      ];
    }

    // Holding: maintain the peak and check the trend exits.
    if (close > peakClose) peakClose = close;
    const trailingHit = close * BPS <= peakClose * (BPS - BigInt(TRAIL_BPS));
    const stopHit = close * BPS <= entryClose * (BPS - BigInt(STOP_BPS));
    const targetHit = close * BPS >= entryClose * (BPS + BigInt(TARGET_BPS));
    if (!trailingHit && !stopHit && !targetHit) return [];

    // Keep entryClose/peakClose until the position is actually gone: if
    // this sell is rejected the next bar re-checks the exits against the
    // real entry and peak instead of zeroes. The flat branch overwrites
    // both values on the next buy.
    lastSellSeq = state.seq;
    return [
      {
        side: 'sell',
        symbol: SYMBOL,
        qty,
        max_slippage_bps: 100,
      },
    ];
  },
});
