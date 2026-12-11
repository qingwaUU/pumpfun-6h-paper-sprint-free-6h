// strategy.ts — "fast-liquid launch snipe with momentum confirm and fast exits"
// Deterministic paper-trading strategy for the pump.fun 6H replay.
// Pure function of the batches it receives: no clock, no randomness,
// no environment variables, no network. All money math in BigInt.

export const DEFAULT_PARAMS = {
  // Entry filters
  minReal: 2_000_000_000n, // min real SOL reserves (2 SOL)
  buyDominance: 7500, // buys >= 75% of SOL volume since creation (bps)
  minDistinctBuyers: 5, // distinct non-creator buyers required
  momentumMin: 10000, // price >= create price x 1.00 (bps)
  momentumMax: 12000, // price <= create price x 1.20 (bps)
  entryWindow: 40, // only coins created within the last 40 slots
  // Sizing
  targetBuy: 50_000_000n, // target buy size (0.05 SOL)
  minBuy: 10_000_000n, // minimum buy size (0.01 SOL)
  freeCashReserve: 200_000_000n, // keep 0.2 SOL free after a buy
  minFreeCashToEnter: 300_000_000n, // need 0.3 SOL free cash to enter
  // Exits (bps relative to entry price, or peak for trailing)
  tp1: 10600, // sell half at entry x 1.06
  tp2: 13000, // sell all at entry x 1.30
  stopLoss: 9500, // sell all at entry x 0.95
  trailingTrigger: 10500, // peak >= entry x 1.05 enables trailing stop
  trailingDrop: 9500, // sell all at peak x 0.95
  timeExit: 8, // sell all after 8 slots held
  // Round-2: pause after repeated losses (entry gate)
  pauseLookback: 5, // look at the last N completed round trips
  pauseMinLosses: 4, // pause new entries if >= N of them lost money
  pauseSlots: 200, // pause length in slots (~80s)
  // Circuit breaker
  circuitBreaker: 7_500_000_000n, // stop new entries if equity < 7.5 SOL
  maxSlippage: 500, // max slippage (bps) on every order
};

const BPS = 10000n;

type OrderInput =
  | {
      side: "buy";
      mint: string;
      quote_lamports: bigint;
      max_slippage_bps: number;
      client_id?: string;
    }
  | {
      side: "sell";
      mint: string;
      token_amount: bigint;
      max_slippage_bps: number;
      client_id?: string;
    };

interface CoinTrack {
  createdSlot: number;
  createNum: bigint; // create price numerator (virtual SOL reserves)
  createDen: bigint; // create price denominator (virtual token reserves)
  creator: string;
  buyVol: bigint;
  sellVol: bigint;
  buyers: Set<string>;
  creatorSold: boolean;
  entered: boolean;
  complete: boolean;
}

interface PositionRecord {
  entryNum: bigint; // entry price numerator (quote lamports spent)
  entryDen: bigint; // entry price denominator (tokens received)
  peakNum: bigint;
  peakDen: bigint;
  fillSlot: number;
  halfSold: boolean;
  realized: bigint; // PnL already realized by partial (half) sells
}

// priceA >= priceB * (bps / 10000): aNum/aDen >= bNum/bDen * bps/10000
function priceAtLeast(
  aNum: bigint,
  aDen: bigint,
  bNum: bigint,
  bDen: bigint,
  bps: number,
): boolean {
  return aNum * bDen * BPS >= bNum * aDen * BigInt(bps);
}

// priceA <= priceB * (bps / 10000)
function priceAtMost(
  aNum: bigint,
  aDen: bigint,
  bNum: bigint,
  bDen: bigint,
  bps: number,
): boolean {
  return aNum * bDen * BPS <= bNum * aDen * BigInt(bps);
}

// priceA > priceB (strict)
function priceGreater(
  aNum: bigint,
  aDen: bigint,
  bNum: bigint,
  bDen: bigint,
): boolean {
  return aNum * bDen > bNum * aDen;
}

export function createStrategy(params = DEFAULT_PARAMS) {
  const coins = new Map<string, CoinTrack>();
  const positions = new Map<string, PositionRecord>();
  // Round-2 loss pause: outcomes of completed round trips (true = win),
  // and the slot until which new entries are paused.
  const outcomes: boolean[] = [];
  let pauseUntilSlot = -1;

  function handleBatch(state: any, batch: any): OrderInput[] {
    const orders: OrderInput[] = [];

    // --- Process events ---
    for (const ev of batch.events ?? []) {
      if (ev.virtual_token_reserves !== undefined && ev.mint && ev.creator !== undefined && ev.token_total_supply !== undefined) {
        // CreateEvent
        coins.set(ev.mint, {
          createdSlot: ev.slot,
          createNum: BigInt(ev.virtual_sol_reserves),
          createDen: BigInt(ev.virtual_token_reserves),
          creator: ev.creator,
          buyVol: 0n,
          sellVol: 0n,
          buyers: new Set<string>(),
          creatorSold: false,
          entered: false,
          complete: false,
        });
      } else if (ev.is_buy !== undefined && ev.mint) {
        // TradeEvent
        const track = coins.get(ev.mint);
        if (track && !track.complete) {
          const sol = BigInt(ev.sol_amount);
          if (ev.is_buy) {
            track.buyVol += sol;
            if (ev.user !== track.creator) track.buyers.add(ev.user);
          } else {
            track.sellVol += sol;
            if (ev.user === track.creator) track.creatorSold = true;
          }
        }
      } else if (ev.bonding_curve !== undefined && ev.mint) {
        // CompleteEvent
        const track = coins.get(ev.mint);
        if (track) {
          track.complete = true;
          coins.delete(ev.mint);
        }
      }
    }

    // --- Process fills: build / update position records ---
    for (const fill of batch.fills ?? []) {
      if (fill.status !== "filled") continue;
      if (fill.side === "buy") {
        const quote = BigInt(fill.quote_lamports);
        const tokens = BigInt(fill.token_amount);
        if (tokens > 0n) {
          positions.set(fill.mint, {
            entryNum: quote,
            entryDen: tokens,
            peakNum: quote,
            peakDen: tokens,
            fillSlot: fill.slot,
            halfSold: false,
            realized: 0n,
          });
          const track = coins.get(fill.mint);
          if (track) track.entered = true;
        }
      } else if (fill.side === "sell") {
        // Round-2 loss pause: score the round trip when a position closes.
        // state.positions is already post-fill: still present = half sell
        // (partial realization), absent = full close (round trip done).
        const rec = positions.get(fill.mint);
        if (!rec || rec.entryDen === 0n) continue;
        const proceeds = BigInt(fill.quote_lamports);
        const tokensSold = BigInt(fill.token_amount);
        if (tokensSold === 0n) continue;
        const soldCost = (rec.entryNum * tokensSold) / rec.entryDen;
        if (state.positions.has(fill.mint)) {
          // Partial sell: bank the realized PnL, shrink the cost basis.
          rec.realized += proceeds - soldCost;
          rec.entryNum -= soldCost;
          rec.entryDen -= tokensSold;
        } else {
          // Full close: total round-trip PnL = realized + final leg.
          const totalPnl = rec.realized + (proceeds - rec.entryNum);
          outcomes.push(totalPnl > 0n);
          if (outcomes.length > params.pauseLookback) outcomes.shift();
          if (
            outcomes.length >= params.pauseLookback &&
            outcomes.filter((w) => !w).length >= params.pauseMinLosses
          ) {
            pauseUntilSlot = state.slot + params.pauseSlots;
            outcomes.length = 0; // consume the streak so the pause can end
          }
        }
      }
    }

    // --- Reconcile: drop records for closed positions, rebuild missing ones ---
    for (const mint of [...positions.keys()]) {
      if (!state.positions.has(mint)) {
        positions.delete(mint);
      }
    }
    for (const [mint, pos] of state.positions) {
      if (!positions.has(mint)) {
        // Rebuild from the position itself.
        positions.set(mint, {
          entryNum: pos.cost_lamports,
          entryDen: pos.token_amount,
          peakNum: pos.cost_lamports,
          peakDen: pos.token_amount,
          fillSlot: state.slot,
          halfSold: false,
          realized: 0n,
        });
      }
    }

    // --- Drop stale tracking records (never entered, older than entry window) ---
    for (const [mint, track] of coins) {
      if (!track.entered && state.slot - track.createdSlot > params.entryWindow) {
        coins.delete(mint);
      }
    }

    // --- Update peaks from current curve prices ---
    for (const [mint, rec] of positions) {
      const curve = state.curves.get(mint);
      if (!curve) continue;
      const pNum = curve.virtual_quote_reserves;
      const pDen = curve.virtual_token_reserves;
      if (pDen > 0n && priceGreater(pNum, pDen, rec.peakNum, rec.peakDen)) {
        rec.peakNum = pNum;
        rec.peakDen = pDen;
      }
    }

    // --- Circuit breaker: equity = cash + sum(tokens * price) ---
    let equity = state.cash;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.virtual_token_reserves === 0n) continue;
      equity +=
        (pos.token_amount * curve.virtual_quote_reserves) /
        curve.virtual_token_reserves;
    }
    const breakerTripped = equity < params.circuitBreaker;

    // --- Exits ---
    for (const [mint, rec] of positions) {
      const pos = state.positions.get(mint);
      if (!pos) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.virtual_token_reserves === 0n) continue;
      const pNum = curve.virtual_quote_reserves;
      const pDen = curve.virtual_token_reserves;
      const track = coins.get(mint);

      let sellAll = false;
      let sellHalf = false;

      if (priceAtLeast(pNum, pDen, rec.entryNum, rec.entryDen, params.tp2)) {
        sellAll = true;
      } else if (
        priceAtMost(pNum, pDen, rec.entryNum, rec.entryDen, params.stopLoss)
      ) {
        sellAll = true;
      } else if (
        priceAtLeast(
          rec.peakNum,
          rec.peakDen,
          rec.entryNum,
          rec.entryDen,
          params.trailingTrigger,
        ) &&
        priceAtMost(pNum, pDen, rec.peakNum, rec.peakDen, params.trailingDrop)
      ) {
        sellAll = true;
      } else if (state.slot - rec.fillSlot >= params.timeExit) {
        sellAll = true;
      } else if (track?.creatorSold) {
        sellAll = true;
      } else if (
        !rec.halfSold &&
        priceAtLeast(pNum, pDen, rec.entryNum, rec.entryDen, params.tp1)
      ) {
        sellHalf = true;
      }

      if (sellAll) {
        orders.push({
          side: "sell",
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: params.maxSlippage,
        });
      } else if (sellHalf) {
        const half = pos.token_amount / 2n;
        if (half > 0n) {
          rec.halfSold = true;
          orders.push({
            side: "sell",
            mint,
            token_amount: half,
            max_slippage_bps: params.maxSlippage,
          });
        }
      }
    }

    // --- Entries ---
    // Round-2 loss pause: no new entries while paused.
    const paused = state.slot < pauseUntilSlot;
    if (!breakerTripped && !paused && state.committedPositionCount() < 5) {
      for (const [mint, track] of coins) {
        if (orders.length >= 16) break;
        if (track.complete || track.entered) continue;
        if (state.positions.has(mint)) continue;
        if (state.slot - track.createdSlot > params.entryWindow) continue;
        if (state.committedPositionCount() >= 5) break;

        const curve = state.curves.get(mint);
        if (!curve) continue;
        if (curve.real_quote_reserves < params.minReal) continue;

        // Buy dominance: buyVol >= buyDominance bps of total SOL volume.
        const totalVol = track.buyVol + track.sellVol;
        if (totalVol === 0n) continue;
        if (track.buyVol * BPS < totalVol * BigInt(params.buyDominance)) continue;
        if (track.buyers.size < params.minDistinctBuyers) continue;
        if (track.creatorSold) continue;

        // Momentum confirm against create price.
        const pNum = curve.virtual_quote_reserves;
        const pDen = curve.virtual_token_reserves;
        if (pDen === 0n) continue;
        if (
          !priceAtLeast(
            pNum,
            pDen,
            track.createNum,
            track.createDen,
            params.momentumMin,
          )
        )
          continue;
        if (
          !priceAtMost(
            pNum,
            pDen,
            track.createNum,
            track.createDen,
            params.momentumMax,
          )
        )
          continue;

        // Cash gates.
        const freeCash = state.freeCashLamports();
        if (freeCash < params.minFreeCashToEnter) continue;

        // Size: min(target, 1% cap, free cash minus reserve).
        let size = params.targetBuy;
        const cap = state.maxBuyLamports(mint);
        if (cap < size) size = cap;
        const affordable = freeCash - params.freeCashReserve;
        if (affordable < size) size = affordable;
        if (size < params.minBuy) continue;

        track.entered = true;
        orders.push({
          side: "buy",
          mint,
          quote_lamports: size,
          max_slippage_bps: params.maxSlippage,
        });
      }
    }

    return orders;
  }

  return { handleBatch };
}
