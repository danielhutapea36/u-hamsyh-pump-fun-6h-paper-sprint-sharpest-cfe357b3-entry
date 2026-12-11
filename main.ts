// Deep-Fall Bounce Sniper — Pump.fun 6h Paper Sprint (pumpfun-replay/v2).
//
// ORIGINAL strategy, written fresh for this competition. It buys the BOUNCE
// after a deep fall — never strength off the peak, never an unconfirmed dip:
//
//   * Track each mint's running peak price (virtual SOL / virtual token).
//   * ARM when the price first falls >= 40% below that peak, with >= 3 trades.
//   * Record the trough (lowest price seen since arming) and keep lowering it
//     while the coin keeps falling.
//   * BUY 0.02 SOL on a later batch only after the price bounces >= 15% off
//     the trough. The bounce is the confirmation: this buys a turn, not a dip.
//   * At most 4 open positions; one buy per mint; every buy respects the 1%
//     of real-reserve size cap and available cash. A buy the market rejects,
//     or whose transaction fails, never opened a position, so the coin is
//     released and may be tried again later.
//   * Exit by selling the whole position on whichever comes first:
//     take-profit +35% over the entry fill price; a trailing exit (15% below
//     the peak once the peak since entry reached +25%); stop-loss -15%; or a
//     9000-slot age exit so capital turns over.
//
// Deliberately different from the five prior sprint strategies: (a)
// surge-pullback buys a +60% surge AFTER a >= 12% pullback; (b) early-strength
// momentum buys the first +10% and rides to +50%; (c) dip-recovery buys only
// strength holding at >= +20% above first-seen; (d) dip-buy off the peak buys
// while still in the -35%..-15% dip band with NO confirmation; (e) momentum
// breakout ladder buys breakouts. This entry buys neither strength nor a dip:
// it buys only a confirmed bounce off a deep-fall trough.
//
// Deterministic: every decision is a pure function of the replay state (slots,
// reserves, fills). No randomness, no clock, no network, no environment reads.
// All price comparisons are exact bigint cross-multiplications of
// virtual-reserve ratios — no floats anywhere in a threshold.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ---- tunable parameters (adopted V2 — best of 3 graded variants) ---------
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 50n; // 0.02 SOL per buy
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 200n; // 0.005 SOL floor
const MAX_OPEN = 4;
const ARM_FALL_NUM = 3n; // arm when price <= peak * (1 - 40%)
const ARM_FALL_DEN = 5n;
const MIN_TRADES_TO_ARM = 3;
const BOUNCE_NUM = 23n; // buy when price >= trough * 115%
const BOUNCE_DEN = 20n;
const TAKE_PROFIT_NUM = 27n; // sell at entry * 135%
const TAKE_PROFIT_DEN = 20n;
const TRAIL_ARM_NUM = 5n; // trailing arms once peak >= entry * 125%
const TRAIL_ARM_DEN = 4n;
const TRAIL_GIVEBACK_NUM = 17n; // then sell at peak * 85%
const TRAIL_GIVEBACK_DEN = 20n;
const STOP_LOSS_NUM = 17n; // sell at entry * 85%
const STOP_LOSS_DEN = 20n;
const MAX_AGE_SLOTS = 9000;
const MAX_SLIPPAGE_BPS = 2000;

// ---- exact bigint price comparisons --------------------------------------
// price(p) = q / t.  p >= (num/den) * r  <=>  q * rT * den >= rQ * t * num.
function priceGteFactor(
  q: bigint, t: bigint,
  rQ: bigint, rT: bigint,
  num: bigint, den: bigint,
): boolean {
  return q * rT * den >= rQ * t * num;
}
function priceLteFactor(
  q: bigint, t: bigint,
  rQ: bigint, rT: bigint,
  num: bigint, den: bigint,
): boolean {
  return q * rT * den <= rQ * t * num;
}

interface Track {
  peakQ: bigint;
  peakT: bigint;
  armed: boolean;
  troughQ: bigint;
  troughT: bigint;
}

interface Entry {
  entryQ: bigint; // SOL spent on the buy fill (fees included)
  entryT: bigint; // tokens received on the buy fill
  peakQ: bigint; // highest price seen since entry
  peakT: bigint;
  slot: number; // slot the buy fill resolved at
}

const tracks = new Map<string, Track>();
const entries = new Map<string, Entry>();
const boughtOnce = new Set<string>(); // mints whose one buy already filled: never bought twice
const attempted = new Set<string>(); // mints with a buy sent and not yet resolved
const buyClientToMint = new Map<string, string>();

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const { caps } = state.hello;
    const tx = state.txFeeLamports();

    // --- fold buy fills: record entry prices, release rejected/failed buys.
    for (const f of batch.fills) {
      if (f.side !== 'buy') continue;
      const mint = buyClientToMint.get(f.client_id);
      if (mint === undefined) continue;
      buyClientToMint.delete(f.client_id);
      attempted.delete(mint);
      if (f.status === 'filled') {
        const spent = BigInt(f.quote_lamports);
        const tokens = BigInt(f.token_amount);
        if (spent > 0n && tokens > 0n) {
          entries.set(mint, { entryQ: spent, entryT: tokens, peakQ: 0n, peakT: 1n, slot: f.slot });
          boughtOnce.add(mint); // one buy per mint, decided once — even after the exit
          const tr = tracks.get(mint);
          if (tr !== undefined) tr.armed = false;
        }
      }
      // rejected / failed: never opened a position; the mint stays armed and
      // may be tried again on a later batch.
    }
    // Drop entry records for positions the harness already closed.
    for (const mint of [...entries.keys()]) {
      if (!state.positions.has(mint)) entries.delete(mint);
    }

    // --- exits first: sell whole positions on TP / trailing / SL / age.
    for (const [mint, holding] of state.positions) {
      const entry = entries.get(mint);
      const curve = state.curves.get(mint);
      if (entry === undefined || curve === undefined || curve.complete) continue;
      const q = curve.virtual_quote_reserves;
      const t = curve.virtual_token_reserves;
      if (t === 0n) continue;
      // Update the peak since entry on every batch the coin is seen.
      if (entry.peakQ === 0n || q * entry.peakT > entry.peakQ * t) {
        entry.peakQ = q;
        entry.peakT = t;
      }
      let sell = false;
      if (priceGteFactor(q, t, entry.entryQ, entry.entryT, TAKE_PROFIT_NUM, TAKE_PROFIT_DEN)) sell = true;
      else if (priceLteFactor(q, t, entry.entryQ, entry.entryT, STOP_LOSS_NUM, STOP_LOSS_DEN)) sell = true;
      else if (batch.slot - entry.slot >= MAX_AGE_SLOTS) sell = true;
      else if (
        priceGteFactor(entry.peakQ, entry.peakT, entry.entryQ, entry.entryT, TRAIL_ARM_NUM, TRAIL_ARM_DEN) &&
        priceLteFactor(q, t, entry.peakQ, entry.peakT, TRAIL_GIVEBACK_NUM, TRAIL_GIVEBACK_DEN)
      ) sell = true;
      if (sell && orders.length < caps.max_orders_per_batch) {
        orders.push({
          side: 'sell', mint,
          token_amount: holding.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        } as SellInput);
      }
    }

    // --- entries: arm on a deep fall, buy only on a confirmed bounce.
    let free = state.freeCashLamports();
    let slots = MAX_OPEN - state.committedPositionCount();
    if (slots < 0) slots = 0;
    for (const [mint, curve] of state.curves) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (curve.complete) continue;
      if (state.positions.has(mint) || attempted.has(mint)) continue;
      if (boughtOnce.has(mint)) continue; // one buy per mint, decided once
      const entry = entries.get(mint);
      if (entry !== undefined) continue; // already holding this mint
      const q = curve.virtual_quote_reserves;
      const t = curve.virtual_token_reserves;
      if (t === 0n || q === 0n) continue;
      let tr = tracks.get(mint);
      if (tr === undefined) {
        tr = { peakQ: q, peakT: t, armed: false, troughQ: q, troughT: t };
        tracks.set(mint, tr);
      }
      // Running peak: highest price seen so far.
      if (q * tr.peakT > tr.peakQ * t) {
        tr.peakQ = q;
        tr.peakT = t;
      }
      if (!tr.armed) {
        // Arm on the first fall of >= 50% below the running peak (>= 3 trades).
        if (
          curve.trades >= MIN_TRADES_TO_ARM &&
          priceLteFactor(q, t, tr.peakQ, tr.peakT, ARM_FALL_NUM, ARM_FALL_DEN)
        ) {
          tr.armed = true;
          tr.troughQ = q;
          tr.troughT = t;
        }
        continue;
      }
      // Armed: lower the trough while the coin keeps falling.
      if (q * tr.troughT < tr.troughQ * t) {
        tr.troughQ = q;
        tr.troughT = t;
        continue;
      }
      // Buy only after a >= 10% bounce off the trough, on a later batch.
      if (!priceGteFactor(q, t, tr.troughQ, tr.troughT, BOUNCE_NUM, BOUNCE_DEN)) continue;
      if (slots <= 0) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (free < amount + tx) continue;
      const clientId = state.clientId();
      orders.push({
        side: 'buy', mint, client_id: clientId,
        quote_lamports: amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      } as BuyInput);
      buyClientToMint.set(clientId, mint);
      attempted.add(mint);
      free -= amount + tx;
      slots -= 1;
    }
    return orders;
  },
});
