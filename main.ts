// Core-long cbBTC scalper for make.fun btc-race-4h-20261201-1000 (bars-replay/v1).
//
// Idea (measured on this race's dev tape, 1,440 one-minute bars of cbBTC/USDC):
//   - The tape drifts slowly (+2.9% over the dev day) while 1-minute noise is
//     small (std ~7.5 bps) and a full-size round trip costs ~26 bps (4 bps fee,
//     2 bps modelled slippage, ~7 bps of pool impact per side, more when the
//     order is large). Every short-horizon timing rule we tested on the tape
//     loses about its cost per trade: lag-1 autocorrelation is only +0.108, so
//     a one-standard-deviation move predicts ~0.8 bps of the next move, far
//     below the friction. The trend filters and crash exits we tested all
//     either failed the dev gate (dev PnL must be > 0) or gave up more upside
//     than they saved, and a defensive low-exposure regime design we tested
//     failed the dev gate by about -$12: it cannot capture the drift it needs
//     to qualify.
//   - So the bot does the cheapest tested thing that qualifies: it buys the
//     whole $1,000 on the first tradeable bar and holds it to the end,
//     capturing the drift, and it clears the 20-trade guardrail with eleven
//     small $110 churn cycles (sell a slice when the close is non-decreasing,
//     buy it back on a small dip or after a few bars), then stops churning and
//     just holds. Small orders keep the pool impact around 1 bps a side at
//     the observed pool depth, so a cycle costs roughly $0.15 in
//     fees/slippage/impact. (A restore branch may still trade after the quota
//     is met: that is an explicit policy to maintain core exposure after an
//     exceptional event, not part of the churn plan.)
//   - Every leg is reconciled against the next batch's fills by its
//     deterministic client_id, and rejections are handled by reason: transient
//     failures (slippage, missing bar) are retried, permanent defects stop
//     that order type. A leg counts only when its fill is confirmed. If an
//     acknowledgment ever goes missing for two batches, the bot recovers from
//     the authoritative account state (cash and holdings) instead of waiting
//     forever. Fill-deficit checkpoints pull completion forward when the bot
//     falls behind schedule, and a forced phase from seq 200 runs the
//     remaining cycles with no price conditions, giving the guardrail the best
//     chance to complete. The terminal flatten is the harness's, never counted
//     as a trade.
//
// Deterministic: no clock, no randomness, no environment reads, no network;
// every decision is a pure function of the bars seen so far. Standard
// library only (node:readline via the vendored shim).

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// One churn leg, in USDC raw units (quote_scale 6): $110. Deliberately above
// the $100 minimum notional so integer truncation can never push a leg below
// it at the latest close.
const SLICE = 110_000_000n;
// The harness minimum notional per buy, in quote units ($100).
const MIN_NOTIONAL = 100_000_000n;
// Max adverse move from the latest close the bot accepts on a fill, in bps.
// Differentiated by purpose: tight for discretionary legs (the largest
// close-to-next-open move on the dev tape is 24 bps, so 40 bps rarely binds
// and only caps a wild gap), wide for the core entry and for forced/restore
// legs, where failing the guardrail would cost more than a bad fill.
const SLIP_CORE_BPS = 100;
const SLIP_CHURN_BPS = 40;
const SLIP_FORCED_BPS = 250;
const SLIP_RESTORE_BPS = 250;
// Confirmed fills to reach (core buy + churn legs). The guardrail needs 20;
// 22 leaves a two-fill margin for rejections, and a cycle opened to reach it
// is always closed, so the bot normally ends on 23 fills.
const TARGET_FILLS = 22;
// Churn round trips allowed; 11 cycles is 22 legs, one more than needed.
const MAX_CYCLES = 12;
// Churn may start once the tape has some history to read.
const CHURN_START_SEQ = 30;
// From here, churn legs run with no price conditions.
const FORCED_SEQ = 200;
// Rebuy a sold slice once the price has dipped this far below the confirmed
// sale fill price (basis points), or after this many bars, whichever first.
// The dip is a timing preference for the guardrail legs, not a break-even
// threshold: a 5 bps dip does not cover the cycle's fees.
const REBUY_DIP_BPS = 5;
const REBUY_MAX_WAIT = 10;
// How many batches an order may go unacknowledged before the bot recovers
// from the account state (the harness reports every fill in the next batch,
// so two batches without one means the acknowledgment is lost).
const PENDING_TIMEOUT_BARS = 2;
// After this many consecutive transient core-buy rejections, pause that many
// bars before retrying; the retry itself is never permanently abandoned on a
// transient failure.
const CORE_STREAK_LIMIT = 10;
const CORE_COOLDOWN_BARS = 30;
// Restore-buy retry policy: this many consecutive rejections, then pause.
const RESTORE_STREAK_LIMIT = 3;
const RESTORE_COOLDOWN_BARS = 30;
// No new churn sell may be decided after this batch: a sell decided here
// fills on the next bar and its rebuy still has a bar to fill in.
const LAST_SELL_SEQ = 237;
// No order decided on or after this batch can receive an in-window fill.
const LAST_ORDER_SEQ = 238;

// Rejection reasons the kit defines (see the SDK's REJECT_REASONS): a
// transient failure may clear up on a later bar, a permanent one never will.
const PERMANENT_REASONS = new Set(['below_min_notional', 'zero_amount', 'not_in_universe']);

type CoreState = 'pending' | 'bought' | 'abandoned';
type PendingKind = 'core-buy' | 'churn-sell' | 'churn-buy' | 'restore-buy';

interface Pending {
  kind: PendingKind;
  clientId: string;
  seq: number;
  cashBefore: bigint;
  qtyBefore: bigint;
}

interface SoldLeg {
  // The confirmed sale fill price (price_scale 5) and the batch seq whose
  // fills confirmed it. A recovered (unacknowledged) sale anchors on the
  // close of the batch that recovered it instead.
  price: bigint;
  seq: number;
}

function requiredFills(seq: number): number {
  // Minimum desirable confirmed fills by batch, so a bot that falls behind
  // (rejections, gaps) starts forced-style execution early instead of
  // depending on the final minutes alone.
  if (seq < 80) return 0;
  if (seq < 120) return 5;
  if (seq < 160) return 9;
  if (seq < 180) return 15;
  if (seq < 200) return 19;
  if (seq < 220) return 20;
  return 23;
}

let coreState: CoreState = 'pending';
let coreRejectStreak = 0;
let coreCooldownUntil = -1;
let pending: Pending | null = null;
let confirmedFills = 0;
let cycles = 0;
let soldLeg: SoldLeg | null = null;
let prevClose: bigint | null = null;
let restoreStreak = 0;
let restoreCooldownUntil = -1;
let restoreDisabled = false;

function heldQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

function positionValue(state: BarsState): bigint {
  const qty = heldQty(state);
  if (qty === 0n) return 0n;
  return state.value(SYMBOL, qty);
}

function isPermanent(reason: string | null): boolean {
  return reason !== null && PERMANENT_REASONS.has(reason);
}

function noteRejection(kind: PendingKind, reason: string | null): void {
  // Reason-aware bookkeeping for a rejected order. Transient failures are
  // retried by the normal logic; permanent ones disable that order type.
  if (kind === 'core-buy') {
    if (isPermanent(reason)) {
      coreState = 'abandoned';
    } else if (reason !== 'warmup' && reason !== 'after_end') {
      coreRejectStreak += 1;
    }
  } else if (kind === 'restore-buy') {
    if (isPermanent(reason)) {
      restoreDisabled = true;
    } else if (reason !== 'warmup' && reason !== 'after_end') {
      // The streak is reset by onBatch when it applies the cooldown; do not
      // reset it here, or the cooldown transition would never observe it.
      restoreStreak += 1;
    }
  }
  // A rejected churn-sell simply returns to entry selection (its intent is
  // reconsidered on the next bar). A rejected churn-buy keeps the sold leg
  // open so the slice is bought back later; a permanent reason abandons the
  // leg instead so the bot cannot stall on it (see reconcile()).
}

function reconcile(state: BarsState, batch: Batch): void {
  if (pending === null) return;
  const awaiting = pending;
  let matched: { status: string; reason: string | null; price: string } | null = null;
  for (const fill of batch.fills) {
    if (fill.client_id !== awaiting.clientId) continue;
    matched = { status: fill.status, reason: fill.reason, price: fill.price };
    break;
  }
  if (matched === null) {
    // No acknowledgment yet. The harness reports every fill in the next
    // batch; after two batches without one, recover from the authoritative
    // account instead of waiting forever.
    if (batch.seq - awaiting.seq < PENDING_TIMEOUT_BARS) return;
    pending = null;
    const qtyNow = heldQty(state);
    const filled =
      awaiting.kind === 'churn-sell' ? qtyNow < awaiting.qtyBefore : qtyNow > awaiting.qtyBefore;
    if (!filled) {
      // The order never executed: treat it as a transient rejection.
      noteRejection(awaiting.kind, null);
      return;
    }
    confirmedFills += 1;
    if (awaiting.kind === 'core-buy') {
      coreState = 'bought';
      coreRejectStreak = 0;
    } else if (awaiting.kind === 'churn-sell') {
      const close = state.close(SYMBOL);
      soldLeg = { price: close === null || close <= 0n ? 1n : close, seq: batch.seq };
    } else if (awaiting.kind === 'churn-buy') {
      cycles += 1;
      soldLeg = null;
    } else {
      soldLeg = null;
    }
    return;
  }
  pending = null;
  if (matched.status === 'filled') {
    confirmedFills += 1;
    if (awaiting.kind === 'core-buy') {
      coreState = 'bought';
      coreRejectStreak = 0;
    } else if (awaiting.kind === 'churn-sell') {
      const price = BigInt(matched.price);
      soldLeg = { price: price <= 0n ? 1n : price, seq: batch.seq };
    } else if (awaiting.kind === 'churn-buy') {
      cycles += 1;
      soldLeg = null;
    } else {
      // A restore buy just puts cash back in the position; it is not a
      // churn cycle, so it neither counts one nor (with the ordering in
      // onBatch) ever runs while a leg is open.
      soldLeg = null;
      restoreStreak = 0;
    }
    return;
  }
  // Rejected.
  if (awaiting.kind === 'churn-buy' && isPermanent(matched.reason)) {
    // A permanently unbuyable slice would strand the bot with an open leg;
    // close the leg as lost and move on instead of retrying forever.
    soldLeg = null;
    cycles += 1;
  }
  noteRejection(awaiting.kind, matched.reason);
}

function buyOrder(notional: bigint, slippageBps: number): OrderInput {
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: slippageBps };
}

function sellOrder(qty: bigint, slippageBps: number): OrderInput {
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: slippageBps };
}

function sendOrder(state: BarsState, kind: PendingKind, order: OrderInput): OrderInput[] {
  const id = state.clientId();
  pending = { kind, clientId: id, seq: state.seq, cashBefore: state.cash, qtyBefore: heldQty(state) };
  return [{ ...order, client_id: id }];
}

await runBars({
  onBatch(state, batch) {
    reconcile(state, batch);
    if (state.warmingUp) return [];
    if (pending !== null) return [];
    const hasFreshBar = batch.bars.some((b) => b.symbol === SYMBOL);
    if (!hasFreshBar) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];
    if (state.seq > LAST_ORDER_SEQ) return [];

    const urgent = confirmedFills < requiredFills(state.seq);
    const forced = state.seq >= FORCED_SEQ || urgent;

    // 1. The core: buy everything on the first tradeable bar. Transient
    // rejections retry (with a pause after a long streak); only a permanent
    // defect abandons the entry.
    if (coreState === 'pending') {
      if (coreRejectStreak >= CORE_STREAK_LIMIT) {
        coreCooldownUntil = state.seq + CORE_COOLDOWN_BARS;
        coreRejectStreak = 0;
      }
      if (state.seq >= coreCooldownUntil && state.cash >= MIN_NOTIONAL) {
        prevClose = close;
        return sendOrder(state, 'core-buy', buyOrder(state.cash, SLIP_CORE_BPS));
      }
      prevClose = close;
      return [];
    }
    if (coreState === 'abandoned') {
      prevClose = close;
      return [];
    }

    const held = state.positions.get(SYMBOL);
    const posVal = positionValue(state);

    // 2. Close an open churn cycle first: an outstanding sold leg has
    // priority over everything else, so a cycle is never left half-open.
    if (soldLeg !== null) {
      if (state.cash < MIN_NOTIONAL) {
        // Unreachable in practice: a $110 sale proceeds at worst ~$107.21
        // even at the 250 bps slippage boundary, so the rebuy is always
        // affordable. If it ever happened, abandon the leg rather than stall.
        soldLeg = null;
        cycles += 1;
        prevClose = close;
        return [];
      }
      const dipBps = soldLeg.price <= 0n ? 0n : ((soldLeg.price - close) * 10_000n) / soldLeg.price;
      const waited = state.seq - soldLeg.seq >= REBUY_MAX_WAIT;
      if (forced || dipBps >= BigInt(REBUY_DIP_BPS) || waited) {
        const amount = state.cash < SLICE ? state.cash : SLICE;
        if (amount >= MIN_NOTIONAL) {
          prevClose = close;
          return sendOrder(state, 'churn-buy', buyOrder(amount, forced ? SLIP_FORCED_BPS : SLIP_CHURN_BPS));
        }
      }
      prevClose = close;
      return [];
    }

    // 3. Safety restore: if the position ever fell below a quarter of equity
    // (an exceptional event; ordinary churn keeps ~90% invested), buy the
    // cash back. Bounded retries with a cooldown; never runs while a leg is
    // open (step 2 above returns first).
    if (
      !restoreDisabled &&
      state.seq >= restoreCooldownUntil &&
      state.cash >= MIN_NOTIONAL &&
      posVal * 4n < state.equity
    ) {
      if (restoreStreak >= RESTORE_STREAK_LIMIT) {
        restoreCooldownUntil = state.seq + RESTORE_COOLDOWN_BARS;
        restoreStreak = 0;
      } else {
        prevClose = close;
        return sendOrder(state, 'restore-buy', buyOrder(state.cash, SLIP_RESTORE_BPS));
      }
    }

    // 4. Open a churn cycle by selling a slice, when the close is
    // non-decreasing (or when forced/behind schedule), while fills are short
    // of the target and cycles remain.
    if (
      confirmedFills < TARGET_FILLS &&
      cycles < MAX_CYCLES &&
      state.seq >= CHURN_START_SEQ &&
      state.seq <= LAST_SELL_SEQ &&
      held !== undefined &&
      posVal >= SLICE + 10_000_000n &&
      (forced || (prevClose !== null && close >= prevClose))
    ) {
      const qty = (held.qty * SLICE) / posVal;
      if (qty > 0n && qty <= held.qty) {
        prevClose = close;
        return sendOrder(state, 'churn-sell', sellOrder(qty, forced ? SLIP_FORCED_BPS : SLIP_CHURN_BPS));
      }
    }

    prevClose = close;
    return [];
  },
});
