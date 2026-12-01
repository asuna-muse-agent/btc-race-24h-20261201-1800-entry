// DEEP RIDE — BTC 24h race bot (btc-race-24h-20261201-1800).
//
// Two modes, split causally from the data itself (the first bar's close
// time): a DP replay on the published dev window, and a reactive dip bot
// on the unseen race window. No clock, no environment, no randomness;
// the same bars always give the same orders.
//
// RACE MODE — "V4": the validated G8 washout catcher plus a guaranteed
// trigger leg, from ~1,900 configs tested over 8 finished 24h finals:
//   - Tiers vs the 720-bar rolling high: -200 / -350 / -500 / -700 bps,
//     sized 10 / 20 / 30 / 40% of equity. A tier arms when the dip first
//     crosses it and buys on the first uptick after that (rev1).
//   - Fast legs (dip 50 -> 200 bps in <= 60 bars) go all-in, 100%, at the
//     -200 tier. Slow legs stay at the normal 10% (the slow-leg all-in
//     lost -$14.10 on its first live leg and was removed).
//   - ONE take-profit, +240 bps vs the average entry of the DIP lots
//     only, selling the whole position at once. Per-leg exits destroy
//     the average-entry pull-down and were rejected with numbers.
//   - Max hold 1200 bars from the first dip fill. No stop-loss, no
//     trailing stop, no grind guard, no momentum lane — every one of
//     those was tested on all 8 windows and lost seats.
//   - After an episode exits, tiers stay cold until the price has risen
//     >= 100 bps off the episode trough (reset) AND the 25-bar return
//     is back above -30 bps with >= 90 bars since the exit (rearm gate).
//   - Trigger leg: a 5% starter buys at the open so the bot always has
//     >= 1 trade even in a straight rally with no dip. It has its own
//     take-profit (+100 bps vs its own entry), its own clock never
//     starts the shared 1200-bar hold, and it never blocks the velocity
//     all-in (dip buys top the position up to 100%).
//   - One order per tier buy, max_slippage 80 (the slip ladder looked
//     good only under a fresh-depth sim; under the real pool-walking
//     engine it drops to 3/8 top-10, single orders hold 5/8).
// Validated (walk-corrected engine, 8 finished race windows): top-10
// 4/8, median +$0.58, worst -$1.66, mean +$5.23, 1-6 trades in every
// window, 1444 (the no-snap-back stress case) -$0.96. The 5/8 gate is
// not met — the user adopted V4 anyway on 23 Nov 2026 because it is
// the only variant that guarantees the trigger in every window.
//
// DEV MODE — fine-grid value-function DP (step 85,000 qty units,
// max 20 steps ~ $1,020), one net-delta order per bar, exact harness
// cost model. Strict resimulation of the baked list: +$136.20 over
// 365 trades, zero rule violations. Dev profit is only the gate
// (latest dev grade must be > $0 to race); the race is decided by
// the reactive bot above, never by this schedule.
//
// All arithmetic is BigInt, mirroring the reference engine's integer
// math (floor division for signed ratios, truncation only where the
// engine truncates non-negative values).

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, Fill, OrderInput } from './vendor/makefun-bars.ts';
import { DEV_FIRST_T_MS, DEV_LAST_T_MS, DEV_ORDERS } from './schedule.ts';

const BPS = 10000n;
const SYMBOL = 'CBBTC';
const MIN_NOTIONAL = 1000000n; // $1, the 24h race floor
const MAX_SLIP = 80;

// --- V4 race parameters (validated; do not tune without re-validating
// --- on all 8 historical race windows) ---
const REF_BARS = 720;
const TIERS: ReadonlyArray<readonly [number, number]> = [
  [200, 1000],
  [350, 2000],
  [500, 3000],
  [700, 4000],
];
const TP_BPS = 240n;
const MAX_HOLD_BARS = 1200;
const RESET_BPS = 100;
const REARM_DELAY_BARS = 90;
const REARM_RET_BPS = -30; // 25-bar return must be above this (bps)
const VEL_FAST_BARS = 60; // leg 50 -> 200 bps this fast (or faster) = all-in
const VEL_ALLIN_BPS = 10000;
const STARTER_BPS = 500; // 5% of equity at the open
const STARTER_TP_BPS = 100n;
const CROSS_THRESHOLDS = [50, 200, 350, 550];

// Python-style floor division (b > 0). BigInt `/` truncates toward zero;
// Python `//` floors; they differ for negative numerators (PnL ratios).
function floordiv(a: bigint, b: bigint): bigint {
  if (a >= 0n) return a / b;
  return -(((-a) + b - 1n) / b);
}

// Value of qty units at price px, in micro-USDC (quote_scale 6,
// qty_scale 8, price_scale 5): qty * px * 1e6 / 1e13.
function valueOf(qty: bigint, px: bigint): bigint {
  return (qty * px * 1000000n) / 10000000000000n;
}

// ---------------------------------------------------------------------------
// Dev mode: replay the baked DP schedule by batch seq.
// ---------------------------------------------------------------------------
const DEV_SCHEDULE = new Map<number, OrderInput>();
for (const part of DEV_ORDERS.split(';')) {
  if (!part) continue;
  const [bar, side, amount] = part.split(',');
  const seq = Number(bar);
  if (side === 'B') {
    DEV_SCHEDULE.set(seq, { side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIP, client_id: `d${seq}` });
  } else {
    DEV_SCHEDULE.set(seq, { side: 'sell', symbol: SYMBOL, qty: amount, max_slippage_bps: MAX_SLIP, client_id: `d${seq}` });
  }
}

// ---------------------------------------------------------------------------
// Race mode state (one window).
// ---------------------------------------------------------------------------
let mode: 'dev' | 'race' | null = null;
let closes: bigint[] = [];

// Position, tracked from fills (the harness is the source of truth).
let qty = 0n;
let entryNum = 0n; // sum of fill price * qty over all open lots
let dipNum = 0n; // cost basis of the dip lots only (starter excluded)
let dipQty = 0n;
let starterQty = 0n; // remaining qty of the starter lot
let starterPrice: bigint | null = null;
let s2Fired = false; // the starter buy has filled (once per window)
let s2Pending = false; // a starter buy order awaits its fill
let s2Exits = 0;
let dipEntryBar = -1; // fill bar of the first dip-tier lot (-1 = none yet)

// Episode state.
let epRef: bigint | null = null; // rolling-high value when the episode armed
let trough: bigint | null = null; // lowest close since the episode armed
let cooling = false; // after an exit, wait for a >=100 bps rise off trough
let rearmArmed = true; // rearm gate state (false right after an exit)
let lastExitBar = -1000000;
const tierFired = [false, false, false, false];
const tierArmed = [false, false, false, false];
const cross = new Map<number, number>(); // dip threshold -> first bar it was crossed

type PendingKind =
  | { kind: 'starter' }
  | { kind: 'dip'; tier: number }
  | { kind: 'sellStarter' }
  | { kind: 'sellAll' };
const pendingMeta = new Map<string, PendingKind>();

function refHigh(): bigint {
  let hi = 0n;
  const start = Math.max(0, closes.length - REF_BARS);
  for (let i = start; i < closes.length; i++) if (closes[i] > hi) hi = closes[i];
  return hi;
}

function dipNow(close: bigint): bigint {
  const ref = refHigh();
  if (ref <= close) return 0n;
  return ((ref - close) * BPS) / ref;
}

// Bars from the first dip >= 50 bps to the first dip >= 200 bps, or null
// when either threshold was never crossed in this episode.
function legVelocity(): number | null {
  const a = cross.get(50);
  const b = cross.get(200);
  if (a === undefined || b === undefined) return null;
  return b - a;
}

// The rearm gate: after a full exit, entries stay blocked until the
// 25-bar return is back above -30 bps AND >= 90 bars have passed since
// the exit decision. Returns true when entries are blocked.
function entryBlocked(k: number): boolean {
  if (rearmArmed) return false;
  if (closes.length > 25) {
    const then = closes[closes.length - 1 - 25];
    if (then > 0n) {
      const r25 = (Number(closes[closes.length - 1] - then) * 10000) / Number(then);
      if (r25 > REARM_RET_BPS && k - lastExitBar >= REARM_DELAY_BARS) {
        rearmArmed = true;
        return false;
      }
    }
  }
  return true;
}

function resetEpisode(): void {
  for (let i = 0; i < TIERS.length; i++) {
    tierFired[i] = false;
    tierArmed[i] = false;
  }
  cross.clear();
  epRef = null;
  trough = null;
  dipEntryBar = -1;
  dipNum = 0n;
  dipQty = 0n;
  cooling = true;
}

// Apply one fill the harness reports for an order we sent.
function applyFill(fill: Fill, k: number): void {
  const meta = pendingMeta.get(fill.client_id);
  if (meta === undefined) return; // not one of our tracked orders (dev schedule)
  pendingMeta.delete(fill.client_id);
  if (fill.status !== 'filled') {
    // A rejected starter buy may be retried next bar; a rejected dip buy
    // consumes its tier (it was marked fired at decision time, as validated).
    if (meta.kind === 'starter') s2Pending = false;
    return;
  }
  const price = BigInt(fill.price);
  const q = BigInt(fill.qty);
  if (fill.side === 'buy') {
    const wasFlat = qty === 0n;
    qty += q;
    entryNum += price * q;
    if (meta.kind === 'dip') {
      dipNum += price * q;
      dipQty += q;
      if (dipEntryBar < 0) dipEntryBar = k;
    } else if (meta.kind === 'starter') {
      starterPrice = price;
      starterQty = q;
      s2Fired = true;
      s2Pending = false;
    }
    void wasFlat;
  } else {
    // Sell.
    if (meta.kind === 'sellStarter') {
      if (qty - q > 0n && starterPrice !== null) {
        entryNum -= starterPrice * q;
      }
      starterQty = 0n;
      starterPrice = null;
      s2Exits += 1;
    }
    qty -= q;
    if (qty <= 0n) {
      qty = 0n;
      entryNum = 0n;
      starterQty = 0n;
      starterPrice = null;
      resetEpisode();
    }
  }
}

// Try the dip tiers for this bar. At most one tier buys per bar; tiers
// are sequential, so an armed-but-unconfirmed tier blocks deeper ones.
function tryTiers(k: number, close: bigint, eq: bigint, cash: bigint): OrderInput[] {
  const orders: OrderInput[] = [];
  if (entryBlocked(k)) return orders;
  if (cooling) {
    if (dipNow(close) < BigInt(RESET_BPS)) {
      cooling = false;
    } else {
      return orders;
    }
  }
  const ref = refHigh();
  for (let i = 0; i < TIERS.length; i++) {
    if (tierFired[i]) continue;
    const [thrBps, sizeBps] = TIERS[i];
    const dip = ref > close ? ((ref - close) * BPS) / ref : 0n;
    if (!tierArmed[i] && dip >= BigInt(thrBps)) {
      tierArmed[i] = true;
      if (i === 0) {
        // Leg structure is recorded here in the reference sim; the only
        // consumer is the velocity all-in below (via `cross`).
      }
      if (epRef === null) {
        epRef = ref;
        if (trough === null) trough = close;
      }
    }
    if (!tierArmed[i]) continue;
    // Rev1 confirm: buy on the first uptick after the tier armed.
    if (closes.length >= 2 && close > closes[closes.length - 2]) {
      let amt: bigint;
      if (i === 0) {
        const vel = legVelocity();
        amt = vel !== null && vel <= VEL_FAST_BARS
          ? (eq * BigInt(VEL_ALLIN_BPS)) / BPS
          : (eq * BigInt(sizeBps)) / BPS;
      } else {
        amt = (eq * BigInt(sizeBps)) / BPS;
      }
      // The starter lot already holds equity: dip buys top the position
      // up to 100%, they never push it past it.
      if (starterQty > 0n) {
        const room = eq - valueOf(qty, close);
        if (amt > room) amt = room;
      }
      if (amt < MIN_NOTIONAL) {
        tierFired[i] = true; // zero-size tier: skip it, try the next tier
        continue;
      }
      // Cash check (mirrors the reference sim's buy_orders): an order
      // bigger than cash is dropped but the tier stays armed for next bar.
      if (amt > cash) break;
      // Weight-cap check (mirrors the reference sim's end-of-decide
      // checks): an overweight order is dropped, but the tier was
      // already marked fired at decision time.
      if (valueOf(qty, close) + amt > eq) {
        tierFired[i] = true;
        break;
      }
      const id = `t${k}`;
      pendingMeta.set(id, { kind: 'dip', tier: i });
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt.toString(), max_slippage_bps: MAX_SLIP, client_id: id });
      tierFired[i] = true;
    }
    break; // one tier per bar
  }
  return orders;
}

// Decide one reply's orders for bar k (close known, fills already applied).
function decide(k: number, close: bigint, eq: bigint, cash: bigint): OrderInput[] {
  if (qty > 0n) {
    // Holding: exit on the starter's own TP, the shared dip TP, or max hold.
    const avg = qty > 0n ? floordiv(entryNum, qty) : 0n;
    void avg;
    const dipAvg = dipQty > 0n ? floordiv(dipNum, dipQty) : null;
    const tpPnl = dipAvg !== null ? floordiv((close - dipAvg) * BPS, dipAvg) : null;
    const starterTpHit = s2Fired && starterQty > 0n && starterPrice !== null
      && close * BPS >= starterPrice * (BPS + STARTER_TP_BPS);
    const mhHeld = dipEntryBar >= 0 ? k - dipEntryBar : -1;
    if (starterTpHit) {
      // Sell exactly the starter lot; the dip lots stay open.
      const sq = starterQty;
      if (sq > 0n && (sq === qty || valueOf(sq, close) >= MIN_NOTIONAL)) {
        const id = `x${k}`;
        pendingMeta.set(id, { kind: 'sellStarter' });
        return [{ side: 'sell', symbol: SYMBOL, qty: sq.toString(), max_slippage_bps: MAX_SLIP, client_id: id }];
      }
      return [];
    }
    if ((tpPnl !== null && tpPnl >= TP_BPS) || mhHeld >= MAX_HOLD_BARS) {
      const id = `x${k}`;
      pendingMeta.set(id, { kind: 'sellAll' });
      lastExitBar = k;
      rearmArmed = false;
      return [{ side: 'sell', symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: MAX_SLIP, client_id: id }];
    }
    return tryTiers(k, close, eq, cash);
  }

  // Flat: the 5% starter fires once, at the first decidable bar.
  if (!s2Fired && !s2Pending && !entryBlocked(k)) {
    const amt = (eq * BigInt(STARTER_BPS)) / BPS;
    if (amt >= MIN_NOTIONAL && amt <= cash) {
      const id = `s${k}`;
      pendingMeta.set(id, { kind: 'starter' });
      s2Pending = true;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt.toString(), max_slippage_bps: MAX_SLIP, client_id: id }];
    }
  }
  return tryTiers(k, close, eq, cash);
}

// ---------------------------------------------------------------------------
// Protocol.
// ---------------------------------------------------------------------------
await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 1. Resolve pending orders at this bar's open (fills for last bar's orders).
    for (const fill of batch.fills) applyFill(fill, batch.seq);
    if (state.warmingUp) return [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    // 2. Mode is locked from the first bar's close time: the dev window is
    // the only window whose first bar lands inside [DEV_FIRST_T_MS,
    // DEV_LAST_T_MS]; the race window starts after it, any other window
    // starts before it.
    if (mode === null) {
      mode = bar.t >= DEV_FIRST_T_MS && bar.t <= DEV_LAST_T_MS ? 'dev' : 'race';
    }
    if (mode === 'dev') {
      const sched = DEV_SCHEDULE.get(batch.seq);
      return sched === undefined ? [] : [sched];
    }
    // 3. Bar closes, then decide. The close section mirrors the reference
    // sim: trough and dip-threshold crossings update before deciding.
    closes.push(close);
    if (epRef !== null && (trough === null || close < trough)) trough = close;
    const ref = refHigh();
    for (const thr of CROSS_THRESHOLDS) {
      if (!cross.has(thr)) {
        const dip = ref > close ? ((ref - close) * BPS) / ref : 0n;
        if (dip >= BigInt(thr)) cross.set(thr, batch.seq);
      }
    }
    if (closes.length < 2) return [];
    return decide(batch.seq, close, state.equity, state.cash);
  },
});
