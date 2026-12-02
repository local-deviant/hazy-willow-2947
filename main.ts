// Two-sleeve cbBTC scalper — btc-race-4h-20261201-1000.
//
// Idea (built from this bounty’s own 1,440-bar dev window, 24h of cbBTC/USDC
// 1-minute bars, price $59,207 → $60,926, +290 bps with 330 bps of drawdown
// inside it): the window trends up overall, but a 240-bar race window can
// fall, chop, or rally, and nobody knows which. So the bot runs two sleeves
// with opposite jobs, and lets the market’s own trend decide which one works:
//
//   - CORE sleeve (trend capture, up to $600): when the close pulls back
//     15+ bps from the trailing 60-bar high AND the close is above its
//     60-bar average (20-bar average while the 60-bar one is still building),
//     it buys $100 a bar, one tranche at a time, each tranche carrying a
//     laddered take-profit (+50 bps for the first, +15 bps more per open
//     core tranche). A core tranche leaves on its take-profit or on a
//     60 bps trailing stop from its own peak, so winners ride the trend
//     and losers are cut. In a downtrend the core does not buy at all —
//     the capital stays in cash instead of catching a falling knife.
//   - SCALP sleeve (frequency, up to $400): while the close sits 6+ bps
//     under its 14-bar average it buys $100 a bar and sells each tranche
//     at +28 bps or after 30 bars. Its job is trade count: the race needs
//     at least 20 trades in 240 bars, and this sleeve keeps the bot trading
//     in flat and choppy stretches. In a downtrend it switches to a
//     defensive mode (dip 4 bps, take-profit +20 bps, hold 15 bars, at
//     most $200 open), cycling a small position fast instead of letting
//     tranches pile up underwater.
//
// Two mechanics of the harness shape the design and are worth knowing:
// a $100 sell is refused unless it is worth $100 at the latest close or
// empties the whole position, so a tranche bought at a dip can only leave
// once the price is back near its entry — a time-limit exit waits for that
// small recovery instead of selling at a loss, and the trailing stop
// almost never fires on its own for a single tranche. And fills at one
// open walk a shared constant-product pool in reply order, so orders sent
// together pay the impact of their combined size; the bot therefore never
// stacks many orders on one bar (at most one buy per sleeve per bar).
// Batching several tranches into one sell was tested and REJECTED: it
// realises the time-expired losses instead of waiting for the recovery
// and it cut the dev PnL from +$14 to −$13 in simulation.
//
// Every order is $100 (the minimum notional), every exit is one whole
// tranche, and all arithmetic is integer (bigint) so two runs produce
// byte-identical action logs: no clock, no environment, no randomness.
// Two bugs found on the earlier entry for this race format are avoided
// here by construction: the take-profit test compares close against
// entry plus the profit (never the other way round), and each tranche
// carries the decision seq its buy was sent on, because fill_bar is a
// millisecond timestamp rather than a bar index.
//
// Grade-local (kit CLI, process driver) on the frozen dev window is
// recorded in the STATUS file beside this entry; the offline simulator
// that tuned it reproduces the harness fill-for-fill (it matched the
// previous entry’s grade exactly: +$6.09, 191 trades, fees $7.92).

import { runBars } from './vendor/makefun-bars.ts';
import type { Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Money is in quote units: 1 USDC = 1,000,000 units.
const TRANCHE = 100_000_000n; // $100 per order: the minimum notional.
const CORE_MAX = 600_000_000n; // at most $600 of core tranches open.
const SCALP_MAX = 400_000_000n; // at most $400 of scalp tranches open.
const DOWN_MAX = 200_000_000n; // at most $200 of scalp tranches open in a downtrend.
const MAX_OPEN = 10; // at most 10 tranches open in total.

const HIGH_N = 60; // bars in the trailing high and the trend average.
const CORE_MIN_BARS = 20; // no core buying before 20 bars of history exist.
const CORE_DIP_BPS = 15; // core buys on a pullback of this size from the high.
const CORE_PER_BAR = 1; // core buys at most one tranche a bar: buy lower, not all at once.
const CORE_TP0_BPS = 50; // first core tranche's take-profit.
const CORE_TP_STEP_BPS = 15; // each further open core tranche adds this.
const CORE_TRAIL_BPS = 60; // core trailing stop from the tranche's own peak.
const SMA_N = 14; // bars in the scalp reference average.
const SCALP_DIP_BPS = 6; // scalp buys while the close is this far under the average.
const SCALP_TP_BPS = 28; // scalp take-profit.
const SCALP_HOLD_BARS = 30; // scalp tranches exit after this many bars.
const DOWN_DIP_BPS = 4; // downtrend scalp: smaller dip, faster cycle.
const DOWN_TP_BPS = 20;
const DOWN_HOLD_BARS = 15;
const MAX_SLIPPAGE_BPS = 500; // fills never move this far in one minute.
const MAX_ORDERS = 16; // the harness cap per reply.

interface Tranche {
  qty: bigint; // asset units at qty_scale 8, exactly as filled.
  entry: bigint; // fill price at price_scale 5, slippage and impact included.
  bar: number; // decision seq of the buy (fill_bar is a ms timestamp, not a bar index).
  tp: number; // take-profit for this tranche, in bps over its entry.
  core: boolean; // true: core sleeve (trailing exit); false: scalp sleeve (time exit).
  hold: number; // bars after which a scalp tranche exits (core: never, trailing only).
  peak: bigint; // highest close seen since the tranche was filled (core trailing stop).
}

// Rolling window of closes (price_scale 5 integers) and the open tranches.
const closes: bigint[] = [];
const tranches: Tranche[] = [];
// Orders sent but not yet answered, keyed by client_id, so fills and
// rejections can be matched to the decision that made them. The decision
// seq is stored because fill_bar / decided_bar are ms timestamps, not
// bar indexes, and the time-limit exit needs a bar count.
const pendingBuys = new Map<string, { tp: number; core: boolean; hold: number; seq: number }>();
const pendingSells = new Map<string, Tranche[]>();
let nextId = 1;

function average(n: number): bigint | null {
  if (closes.length < n) return null;
  let sum = 0n;
  for (let i = closes.length - n; i < closes.length; i++) sum += closes[i];
  return sum / BigInt(n);
}

await runBars({
  onBatch(state, batch: Batch): OrderInput[] {
    // 1. Settle the previous reply: turn filled buys into tranches, drop
    // filled sells, and put rejected sells back on the shelf.
    for (const fill of batch.fills) {
      if (fill.client_id.startsWith('_')) continue; // the harness's own closes.
      if (fill.side === 'buy') {
        const decided = pendingBuys.get(fill.client_id);
        pendingBuys.delete(fill.client_id);
        if (fill.status === 'filled' && decided !== undefined) {
          tranches.push({
            qty: BigInt(fill.qty),
            entry: BigInt(fill.price),
            bar: decided.seq,
            tp: decided.tp,
            core: decided.core,
            hold: decided.hold,
            peak: BigInt(fill.price),
          });
        }
      } else {
        const sold = pendingSells.get(fill.client_id);
        pendingSells.delete(fill.client_id);
        if (fill.status === 'rejected' && sold !== undefined) tranches.push(...sold);
      }
    }

    // 2. Feed this bar's close into the reference averages.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) {
      closes.push(BigInt(bar.c));
      if (closes.length > HIGH_N) closes.shift();
    }
    if (state.warmingUp) return [];
    const close = closes[closes.length - 1];
    for (const tranche of tranches) {
      if (close > tranche.peak) tranche.peak = close;
    }

    const orders: OrderInput[] = [];
    const heldQty = state.positions.get(SYMBOL)?.qty ?? 0n;
    let remainingQty = heldQty;

    // 3. Exits first: a core tranche leaves on its take-profit or its
    // trailing stop; a scalp tranche on its take-profit or its time
    // limit. A sell under $100 is skipped unless it empties the whole
    // position (the harness's below_min_notional rule), so a tranche
    // that has not recovered simply waits for the next bar.
    for (const tranche of [...tranches]) {
      if (orders.length >= MAX_ORDERS) break;
      let hit: boolean;
      if (tranche.core) {
        const hitProfit = close * 10000n >= tranche.entry * BigInt(10000 + tranche.tp);
        const hitTrail = close * 10000n <= tranche.peak * BigInt(10000 - CORE_TRAIL_BPS);
        hit = hitProfit || hitTrail;
      } else {
        const hitProfit = close * 10000n >= tranche.entry * BigInt(10000 + tranche.tp);
        const hitTime = state.seq - tranche.bar >= tranche.hold;
        hit = hitProfit || hitTime;
      }
      if (!hit) continue;
      const value = state.value(SYMBOL, tranche.qty);
      const empties = tranche.qty === remainingQty;
      if (value < TRANCHE && !empties) continue;
      const id = `s${nextId++}`;
      orders.push({
        side: 'sell',
        symbol: SYMBOL,
        qty: tranche.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: id,
      });
      pendingSells.set(id, [tranche]);
      tranches.splice(tranches.indexOf(tranche), 1);
      remainingQty -= tranche.qty;
    }

    // 4. Trend read: uptrend while the close holds its 60-bar average
    // (20-bar average while the 60-bar one is still building); a
    // downtrend flips the scalp sleeve into its defensive mode and
    // shuts the core sleeve off entirely.
    const avg60 = average(HIGH_N);
    const avg20 = average(20);
    const down =
      avg60 !== null ? close < avg60 : avg20 !== null ? close < avg20 : false;

    // Cash and position room are tracked inside this reply, because the
    // proceeds of this reply's sells cannot fund its buys.
    let cash = state.cash;
    let positionValue = state.value(SYMBOL, heldQty);
    const sleeveValue = (core: boolean): bigint => {
      let sum = 0n;
      for (const t of tranches) if (t.core === core) sum += state.value(SYMBOL, t.qty);
      return sum;
    };

    // 5. Core entries: a pullback from the trailing 60-bar high, in an
    // uptrend, one $100 tranche a bar, each with a laddered take-profit.
    if (closes.length >= CORE_MIN_BARS) {
      let high = closes[0];
      for (const c of closes) if (c > high) high = c;
      const pullback = Number(((high - close) * 10000n) / high);
      if (pullback >= CORE_DIP_BPS && !down && sleeveValue(true) < CORE_MAX) {
        const coreOpen = tranches.filter((t) => t.core).length;
        for (let i = 0; i < CORE_PER_BAR && orders.length < MAX_ORDERS; i++) {
          if (cash < TRANCHE) break;
          if (positionValue + TRANCHE > state.equity) break;
          if (sleeveValue(true) + TRANCHE > CORE_MAX) break;
          if (tranches.length >= MAX_OPEN) break;
          const tp = CORE_TP0_BPS + CORE_TP_STEP_BPS * Math.min(coreOpen + i, 5);
          const id = `b${nextId++}`;
          orders.push({
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: TRANCHE,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: id,
          });
          pendingBuys.set(id, { tp, core: true, hold: 1_000_000_000, seq: state.seq });
          cash -= TRANCHE;
          positionValue += TRANCHE;
        }
      }
    }

    // 6. Scalp entries: $100 a bar while the close sits under its
    // 14-bar average; tighter and faster in a downtrend.
    const avg14 = average(SMA_N);
    if (avg14 !== null) {
      const dip = down ? DOWN_DIP_BPS : SCALP_DIP_BPS;
      const tp = down ? DOWN_TP_BPS : SCALP_TP_BPS;
      const hold = down ? DOWN_HOLD_BARS : SCALP_HOLD_BARS;
      const cap = down ? DOWN_MAX : SCALP_MAX;
      if (close * 10000n <= avg14 * BigInt(10000 - dip) && sleeveValue(false) < cap) {
        if (
          orders.length < MAX_ORDERS &&
          tranches.length < MAX_OPEN &&
          cash >= TRANCHE &&
          positionValue + TRANCHE <= state.equity &&
          sleeveValue(false) + TRANCHE <= cap
        ) {
          const id = `b${nextId++}`;
          orders.push({
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: TRANCHE,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: id,
          });
          pendingBuys.set(id, { tp, core: false, hold, seq: state.seq });
        }
      }
    }

    return orders;
  },
});
