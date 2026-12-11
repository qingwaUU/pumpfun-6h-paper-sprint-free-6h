# Pump.fun 6H Paper Sprint — Fresh-Launch Sniper (v2)

[![Bounty](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/qingwaUU/pumpfun-6h-paper-sprint-free-6h/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/qingwaUU/pumpfun-6h-paper-sprint-free-6h/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A paper-trading bot for the Pump.fun Paper Sprint (free entry, six hours,
top 10 paid). It starts with 10 SOL of paper money and only trades pump.fun
bonding-curve mints in the first seconds after they are created — a
fast-in / fast-out fresh-launch sniper.

## Strategy

**Entry — all of these must hold at the same time:**

- The mint was created no more than 40 slots ago (~16 seconds).
- Its real SOL reserves are at least 2 SOL.
- Buys are at least 75% of the SOL volume since creation.
- At least 5 distinct buyers who are not the creator.
- Its current price is between 1.00x and 1.20x of its creation price
  (it has started rising, but the bot is not chasing a spike).
- The creator has not sold any of it.
- Buy size is 0.05 SOL per trade, but never more than 1% of the mint's
  real SOL reserves. At most 5 open positions at once.
- No new trade when free cash is below 0.3 SOL, or when total equity is
  below 7.5 SOL.
- Every order carries a max slippage of 500 bps.

**Exits — checked in this order, once per batch, for each open position:**

1. Take-profit: price reaches entry price x 1.30 → sell everything.
2. Stop-loss: price falls to entry price x 0.95 → sell everything.
3. Trailing stop: once the highest price since entry reaches entry price
   x 1.05, the trailing stop is armed; if the price then falls to 0.95x
   of that peak, sell everything.
4. Time exit: held for 8 slots → sell everything.
5. Creator sell: the creator sells any of this mint → sell everything
   immediately.
6. Partial take-profit: price reaches entry price x 1.06 → sell half.
   The remaining half keeps the same entry price and peak tracking.

All price comparisons use BigInt cross-multiplication on the
virtual-reserve ratios, never floating-point arithmetic.

**Loss pause:** after each completed round trip the bot records whether it
made or lost money (sell proceeds minus buy cost, including the realised
part of a half-sell). If at least 4 of the last 5 completed round trips
lost money, it stops opening new positions for 200 slots (~80 seconds)
and clears the recorded history so the pause does not re-trigger the
moment it expires. Exits are never paused.

## Measured results (dev window, kit level 189)

| Metric | Value |
| --- | --- |
| Net PnL | +0.035022 SOL |
| Round trips | 16 |
| Win rate | 37.5% (6 of 16) |
| Distinct coins traded | 16 |
| Fills | 32 |
| Max drawdown | 0.000760 SOL |
| Fees | 0.010565 SOL curve + 0.003465 SOL tx |
| Net PnL at 2x fees | +0.020652 SOL |

## Caveats

- The dev window is one frozen slice of pump.fun chain data; the final
  six-hour window is different data, so dev PnL is a guide, not a promise.
- A round trip costs about 0.00146 SOL in fees on a 0.05 SOL buy (about
  2.9% of principal), so the strategy needs big winners: a 1.30x full exit
  nets about +0.013 SOL, a stop-out loses about 0.004 SOL net, and the +6%
  half-sell is roughly break-even after fees.
- About 2% of orders fail in the harness (fee still charged, no fill),
  and fills land 2 slots after the decision, so the price at fill time
  can differ from the price at decision time.
- This is a paper-trading bot. No real funds move.

## Layout

- `main.ts` — thin entrypoint: builds the strategy with its defaults and
  starts the bot runner.
- `strategy.ts` — all strategy logic plus the tunable default parameters.
- `vendor/makefun-bot.ts` — vendored wire shim, a byte-identical copy of
  the kit's `sdk/ts/makefun-bot.ts`.
- `LICENSE` — MIT.

## How to run grade-local

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot <repo-dir> --driver process
```

with `<kit>` pointing at the level-189 kit for this competition.
