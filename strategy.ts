// Pump.fun 6H Paper Sprint — v2 fresh-launch sniper.
//
// The idea: buy only brand-new pump.fun bonding curves that already show
// real buying pressure, then get out fast. Take profit at +30%, stop out
// at -5%, trail once the trade is up 5%, never hold longer than 8 slots,
// leave at once if the creator sells, and bank half the position at +6%.
// After a run of losing round trips the bot sits out for a while instead
// of forcing more trades into a cold tape.
//
// A pure function of the batches it is fed: no clock, no randomness, no
// network, no I/O. Every price comparison uses BigInt cross-multiplication
// on virtual-reserve ratios, never floating-point arithmetic.
//
// Fee economics (from the spec): a round trip costs about 0.00146 SOL in
// fees on a 0.05 SOL buy, about 2.9% of principal. That is why the exits
// need big winners — a 1.30x full exit nets about +0.013 SOL, a stop-out
// loses about 0.004 SOL net, and the +6% half-sell is roughly break-even
// after fees.

import {
  BPS,
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface Params {
  /** Oldest age (slots since the CreateEvent) at which a first buy may be decided. */
  maxAgeSlots: number;
  /** Minimum real SOL the curve must hold at decision time (lamports). */
  minRealSolLamports: bigint;
  /** Buys must be at least this share (bps) of the SOL volume since creation. */
  minBuyShareBps: number;
  /** Minimum distinct non-creator buyers seen before entry. */
  minBuyers: number;
  /** Price window vs the creation price, as a ratio (numerator / denominator). */
  minRunupNum: number;
  minRunupDen: number;
  maxRunupNum: number;
  maxRunupDen: number;
  /** Target SOL per trade (lamports); also capped at 1% of the real SOL reserves. */
  stakeLamports: bigint;
  /** Do not open when free cash is below this (lamports). */
  minFreeCashLamports: bigint;
  /** Do not open when total equity is below this (lamports). */
  minEquityLamports: bigint;
  /** Max slippage on every order (bps). */
  maxSlippageBps: number;
  /** Full take-profit: price / entry price at least this ratio. */
  takeProfitNum: number;
  takeProfitDen: number;
  /** Stop-loss: price / entry price at most this ratio. */
  stopLossNum: number;
  stopLossDen: number;
  /** Trailing stop arms once the peak reaches this ratio over the entry price. */
  trailArmNum: number;
  trailArmDen: number;
  /** Once armed, exit when the price falls to this ratio of the peak. */
  trailGivebackNum: number;
  trailGivebackDen: number;
  /** Never hold a position longer than this many slots. */
  maxHoldSlots: number;
  /** Partial take-profit: price / entry price at least this ratio. */
  partialNum: number;
  partialDen: number;
  /** Loss pause: this many losing trips inside the last this many trips pauses entries. */
  pauseLosses: number;
  pauseWindow: number;
  /** How long the entry pause lasts (slots). */
  pauseSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAgeSlots: 40,
  minRealSolLamports: 2n * LAMPORTS_PER_SOL,
  minBuyShareBps: 7500,
  minBuyers: 5,
  minRunupNum: 1,
  minRunupDen: 1,
  maxRunupNum: 6,
  maxRunupDen: 5,
  stakeLamports: LAMPORTS_PER_SOL / 20n,
  minFreeCashLamports: (LAMPORTS_PER_SOL * 3n) / 10n,
  minEquityLamports: (LAMPORTS_PER_SOL * 15n) / 2n,
  maxSlippageBps: 500,
  takeProfitNum: 13,
  takeProfitDen: 10,
  stopLossNum: 19,
  stopLossDen: 20,
  trailArmNum: 21,
  trailArmDen: 20,
  trailGivebackNum: 19,
  trailGivebackDen: 20,
  maxHoldSlots: 8,
  partialNum: 53,
  partialDen: 50,
  pauseLosses: 4,
  pauseWindow: 5,
  pauseSlots: 200,
};

/** A price is the virtual-quote / virtual-token reserve ratio. */
interface Price {
  vq: bigint;
  vt: bigint;
}

/** Is priceNow / priceRef at least num/den? Cross-multiplied, no floats. */
function ratioAtLeast(now: Price, ref: Price, num: number, den: number): boolean {
  return now.vq * ref.vt * BigInt(den) >= now.vt * ref.vq * BigInt(num);
}

/** Is priceNow / priceRef at most num/den? Cross-multiplied, no floats. */
function ratioAtMost(now: Price, ref: Price, num: number, den: number): boolean {
  return now.vq * ref.vt * BigInt(den) <= now.vt * ref.vq * BigInt(num);
}

/** Curve fee on a sell (protocol 95 bps + creator 30 bps), rounded up. */
const CURVE_FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) would pay after the curve fee. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

/** Everything watched about one mint since its CreateEvent. */
interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Creation-time virtual reserves: the run-up is measured against them. */
  createVq: bigint;
  createVt: bigint;
  buyers: Set<Pubkey>;
  boughtLamports: bigint;
  soldLamports: bigint;
  devSold: boolean;
  /** Decided for good: bought, filtered out, exited, or too old. */
  done: boolean;
}

/** An open position, anchored on the price at buy-decision time. */
interface Held {
  entryVq: bigint;
  entryVt: bigint;
  peakVq: bigint;
  peakVt: bigint;
  openedSlot: number;
  tookPartial: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Entry price seen at buy-decision time, for each mint with a buy in flight. */
  const pendingEntry = new Map<Pubkey, Price>();
  /** Running buy cost / sell proceeds of the round trip now open per mint. */
  const tripCost = new Map<Pubkey, bigint>();
  const tripProceeds = new Map<Pubkey, bigint>();
  /** true = that round trip lost money, oldest first. */
  const recentOutcomes: boolean[] = [];
  /** Entries are blocked while the current slot is below this. */
  let pauseUntilSlot = -1;

  function hasPending(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint) return true;
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'sell') return true;
    }
    return false;
  }

  /** Fold this batch's events into the per-coin tape. */
  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          createVq: BigInt(e.virtual_quote_reserves),
          createVt: BigInt(e.virtual_token_reserves),
          buyers: new Set(),
          boughtLamports: 0n,
          soldLamports: 0n,
          devSold: false,
          done: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.boughtLamports += sol;
          if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldLamports += sol;
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) c.done = true;
      }
    }
  }

  /** Fold this batch's fills into positions, trips and the loss record. */
  function readFills(state: BotState, batch: Batch): void {
    for (const f of batch.fills) {
      const mint = f.mint;
      if (f.side === 'buy') {
        if (f.status === 'filled') {
          const entry = pendingEntry.get(mint);
          const curve = state.curves.get(mint);
          const vq = entry?.vq ?? curve?.virtual_quote_reserves ?? 0n;
          const vt = entry?.vt ?? curve?.virtual_token_reserves ?? 1n;
          held.set(mint, {
            entryVq: vq,
            entryVt: vt,
            peakVq: vq,
            peakVt: vt,
            openedSlot: f.slot,
            tookPartial: false,
          });
          tripCost.set(mint, (tripCost.get(mint) ?? 0n) + BigInt(f.quote_lamports));
        }
        pendingEntry.delete(mint);
      } else {
        if (f.status === 'filled') {
          tripProceeds.set(mint, (tripProceeds.get(mint) ?? 0n) + BigInt(f.quote_lamports));
        }
        // A harness close (_complete_ / _flatten_ / _writeoff_) ends the position.
        if (f.client_id.startsWith('_')) held.delete(mint);
      }
    }
  }

  /** Record round trips that fully closed on this batch; maybe trigger the loss pause. */
  function closeFinishedTrips(state: BotState): void {
    for (const mint of [...tripCost.keys()]) {
      if (state.positions.has(mint)) continue;
      if (hasPending(state, mint)) continue;
      const cost = tripCost.get(mint) ?? 0n;
      const proceeds = tripProceeds.get(mint) ?? 0n;
      if (cost > 0n) {
        recentOutcomes.push(proceeds < cost);
        if (recentOutcomes.length > P.pauseWindow) recentOutcomes.shift();
        if (recentOutcomes.length >= P.pauseWindow) {
          let losses = 0;
          for (const lost of recentOutcomes) if (lost) losses += 1;
          if (losses >= P.pauseLosses) {
            pauseUntilSlot = state.slot + P.pauseSlots;
            recentOutcomes.length = 0;
          }
        }
      }
      tripCost.delete(mint);
      tripProceeds.delete(mint);
      held.delete(mint);
    }
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      readFills(state, batch);
      closeFinishedTrips(state);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, Price>();
      for (const m of batch.marks) {
        marks.set(m.mint, {
          vq: BigInt(m.virtual_quote_reserves),
          vt: BigInt(m.virtual_token_reserves),
        });
      }

      /** Current price of a mint: the mark when there is one, else the curve. */
      function priceNow(mint: Pubkey): Price | undefined {
        const mk = marks.get(mint);
        if (mk !== undefined) return mk;
        const cv = state.curves.get(mint);
        if (cv === undefined) return undefined;
        return { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
      }

      // Exits first, in the spec's fixed order, once per batch per position.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (hasPendingSell(state, mint)) continue;
        const now = priceNow(mint);
        if (now === undefined || now.vt <= 0n) continue;
        let h = held.get(mint);
        if (h === undefined) {
          // A position with no recorded entry: anchor on the price now.
          h = {
            entryVq: now.vq,
            entryVt: now.vt,
            peakVq: now.vq,
            peakVt: now.vt,
            openedSlot: state.slot,
            tookPartial: false,
          };
          held.set(mint, h);
        }
        // Track the highest price seen since entry.
        if (now.vq * h.peakVt > h.peakVq * now.vt) {
          h.peakVq = now.vq;
          h.peakVt = now.vt;
        }
        const coin = coins.get(mint);
        const entry: Price = { vq: h.entryVq, vt: h.entryVt };
        const peak: Price = { vq: h.peakVq, vt: h.peakVt };
        let sellAll = false;
        // 1. Take profit at +30%.
        if (ratioAtLeast(now, entry, P.takeProfitNum, P.takeProfitDen)) sellAll = true;
        // 2. Stop loss at -5%.
        else if (ratioAtMost(now, entry, P.stopLossNum, P.stopLossDen)) sellAll = true;
        // 3. Trailing stop: armed once the peak is +5% over entry, then
        //    exit on a fall to 95% of that peak.
        else if (
          ratioAtLeast(peak, entry, P.trailArmNum, P.trailArmDen) &&
          ratioAtMost(now, peak, P.trailGivebackNum, P.trailGivebackDen)
        ) {
          sellAll = true;
        }
        // 4. Time exit after 8 slots held.
        else if (state.slot - h.openedSlot >= P.maxHoldSlots) sellAll = true;
        // 5. The creator sold any of this mint.
        else if (coin !== undefined && coin.devSold) sellAll = true;

        if (sellAll) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.maxSlippageBps });
          if (coin !== undefined) coin.done = true;
          continue;
        }
        // 6. Partial take-profit at +6%: sell half, once per position.
        //    The rest keeps the same entry price and peak tracking.
        if (!h.tookPartial && ratioAtLeast(now, entry, P.partialNum, P.partialDen)) {
          const half = pos.token_amount / 2n;
          if (half > 0n && half < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: P.maxSlippageBps });
            h.tookPartial = true;
          }
        }
      }

      // Entries, unless the loss pause is on.
      if (state.slot < pauseUntilSlot) return orders;
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let equity = state.cash;
      for (const [mint, pos] of state.positions) {
        const now = priceNow(mint);
        if (now !== undefined) equity += sellValue(pos.token_amount, now.vq, now.vt);
      }
      let open = state.committedPositionCount();
      for (const coin of coins.values()) {
        if (orders.length >= cap) break;
        if (coin.done) {
          if (!state.positions.has(coin.mint)) coins.delete(coin.mint);
          continue;
        }
        const age = state.slot - coin.createSlot;
        if (age > P.maxAgeSlots) {
          coin.done = true;
          continue;
        }
        if (age < 0) continue;
        if (open >= state.hello.caps.max_open_positions) break;
        const curve = state.curves.get(coin.mint);
        if (curve === undefined || curve.complete) {
          coin.done = true;
          continue;
        }
        if (coin.devSold) {
          coin.done = true;
          continue;
        }
        // Real SOL reserves of at least 2 SOL.
        if (curve.real_quote_reserves < P.minRealSolLamports) continue;
        // Buys at least 75% of the SOL volume since creation.
        const volume = coin.boughtLamports + coin.soldLamports;
        if (volume <= 0n) continue;
        if (coin.boughtLamports * 10_000n < volume * BigInt(P.minBuyShareBps)) continue;
        // At least 5 distinct buyers who are not the creator.
        if (coin.buyers.size < P.minBuyers) continue;
        // Price between 1.00x and 1.20x of the creation price.
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (vt <= 0n || coin.createVt <= 0n) continue;
        const now: Price = { vq, vt };
        const created: Price = { vq: coin.createVq, vt: coin.createVt };
        if (!ratioAtLeast(now, created, P.minRunupNum, P.minRunupDen)) continue;
        if (!ratioAtMost(now, created, P.maxRunupNum, P.maxRunupDen)) continue;
        // Size: 0.05 SOL, but never more than 1% of the real SOL reserves.
        const maxBuy = state.maxBuyLamports(coin.mint);
        const amount = P.stakeLamports < maxBuy ? P.stakeLamports : maxBuy;
        if (amount <= 0n) continue;
        // Cash and equity guards.
        if (free < P.minFreeCashLamports) continue;
        if (equity < P.minEquityLamports) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: coin.mint, quote_lamports: amount, max_slippage_bps: P.maxSlippageBps });
        pendingEntry.set(coin.mint, { vq, vt });
        coin.done = true;
        free -= amount + tx;
        open += 1;
      }
      return orders;
    },
  };
}
