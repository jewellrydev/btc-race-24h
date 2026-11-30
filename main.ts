// btc-race-24h: a swing bot for Coinbase Wrapped BTC on 1-minute bars.
//
// Idea: BTC on this pool moves in multi-hour swings of 1-4% with 1-minute
// noise of only ~7 bps, while a full round trip costs ~26 bps in fees,
// slippage and impact. So the bot does NOT scalp minutes: it buys $200
// tranches into pullbacks (price at least 0.6% below its 120-bar high),
// up to $1,000, and sells into strength: half at +1.2% over the average
// entry, the rest at +2.0%, with a trailing stop once up 1.2% and a hard
// stop 2% below the average entry. No new entries in the final hour, so
// the harness never flattens a position we just opened.
// Dev-window tuning: the +$7.23 result is identical for dip thresholds
// 0.6-0.8% and first-profit levels +1.0-1.5%, so the parameters sit in
// the middle of a flat plateau, not on a knife edge.
//
// Long only, one asset (CBBTC/USDC), deterministic: no clock, no env,
// no randomness. Every decision comes from the bars the harness sent.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const TRANCHE_QUOTE = 200_000_000; // $200 in micro-USDC
const MAX_TRANCHES = 5;
const BUY_COOLDOWN_BARS = 15;
const DIP_BPS = 60; // buy when >= 0.60% below the 120-bar high
const TP1_BPS = 120; // sell half at +1.20% over average entry
const TP2_BPS = 200; // sell all at +2.00% over average entry
const TRAIL_ARM_BPS = 120; // trailing stop arms at +1.20%
const TRAIL_DROP_BPS = 50; // ...and exits 0.50% below the peak
const HARD_STOP_BPS = 200; // hard stop at -2.00% from average entry
const MIN_HISTORY = 240; // bars of history before the first trade
const NO_NEW_AFTER_SEQ = 1440 - 60; // no new entries in the final hour
const MAX_SLIPPAGE_BPS = 150;

const closes: number[] = [];
let ema60 = 0;
let ema240 = 0;
let lastBuySeq = -1000;
let peak = 0; // peak close since the current position opened
let tookPartial = false;

function avgEntryPrice(state: BarsState): number {
  const pos = state.positions.get(SYMBOL);
  if (!pos || pos.qty === 0n) return 0;
  // cost is micro-USDC, qty is 1e-8 BTC: price USDC = cost * 100 / qty
  return (Number(pos.cost_quote_units) * 100) / Number(pos.qty);
}

function positionQty(state: BarsState): bigint {
  const pos = state.positions.get(SYMBOL);
  return pos ? pos.qty : 0n;
}

function onBatch(state: BarsState): OrderInput[] {
  const closeRaw = state.close(SYMBOL);
  if (closeRaw === null) return [];
  const close = Number(closeRaw) / 100000; // price_scale 5 -> USDC
  closes.push(close);
  if (closes.length === 1) {
    ema60 = close;
    ema240 = close;
  } else {
    ema60 += (close - ema60) * (2 / 61);
    ema240 += (close - ema240) * (2 / 241);
  }
  if (state.warmingUp) return [];

  const qty = positionQty(state);
  const orders: OrderInput[] = [];

  if (qty > 0n) {
    const entry = avgEntryPrice(state);
    const gainBps = ((close / entry) - 1) * 10000;
    if (close > peak) peak = close;
    if (gainBps <= -HARD_STOP_BPS) {
      orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      peak = 0;
      tookPartial = false;
      return orders;
    }
    if (gainBps >= TP2_BPS) {
      orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      peak = 0;
      tookPartial = false;
      return orders;
    }
    if (gainBps >= TRAIL_ARM_BPS && close <= peak * (1 - TRAIL_DROP_BPS / 10000)) {
      orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      peak = 0;
      tookPartial = false;
      return orders;
    }
    if (gainBps >= TP1_BPS && !tookPartial && qty > 1n) {
      orders.push({ side: 'sell', symbol: SYMBOL, qty: qty / 2n, max_slippage_bps: MAX_SLIPPAGE_BPS });
      tookPartial = true;
      return orders;
    }
  } else {
    peak = 0;
    tookPartial = false;
  }

  // Buy a tranche into a pullback.
  if (
    closes.length >= MIN_HISTORY &&
    state.seq < NO_NEW_AFTER_SEQ &&
    state.seq - lastBuySeq >= BUY_COOLDOWN_BARS &&
    state.cash >= BigInt(TRANCHE_QUOTE)
  ) {
    const window = closes.slice(-121, -1);
    const high = window.length > 0 ? Math.max(...window) : close;
    const dipBps = ((high / close) - 1) * 10000;
    const tranchesHeld = qty > 0n ? Number(state.value(SYMBOL, qty)) / TRANCHE_QUOTE : 0;
    if (dipBps >= DIP_BPS && tranchesHeld < MAX_TRANCHES) {
      const room = state.weightRoom(SYMBOL);
      const spend = room < BigInt(TRANCHE_QUOTE) ? room : BigInt(TRANCHE_QUOTE);
      if (spend >= 1_000_000n) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        lastBuySeq = state.seq;
        if (qty === 0n) peak = close;
      }
    }
  }
  return orders;
}

await runBars({ onBatch });
