# Pump.fun 6H Paper Sprint — fast-liquid launch snipe bot

[![Bounty](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/qingwaUU/pumpfun-6h-paper-sprint-free-6h/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/qingwaUU/pumpfun-6h-paper-sprint-free-6h/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A deterministic paper-trading bot for the [Pump.fun Paper Sprint](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
bounty on make.fun. It trades 10 SOL of paper money on a 6-hour replay of
pump.fun bonding-curve events: sniping fresh launches that attract real
money immediately, and exiting within seconds into the early spike. Pure
function of the batches it receives: no clock, no randomness, no network —
two executions match byte for byte.

This entry reuses the validated v2 strategy that already competed in the
same format (dev +0.028 SOL in its first submission, then +0.034 SOL after
two measured optimization rounds). Three optimization rounds were tried
and measured on the same data; none passed the acceptance line, so v2 is
the final version — no further tuning was done for this entry, only
re-verification on this competition's kit.

## Strategy

**Entry — all conditions must hold at once:**

- Coin created within the last 40 slots (~16 seconds)
- Real SOL reserves ≥ 2 SOL
- Buys ≥ 75% of SOL volume since creation
- At least 5 distinct non-creator buyers
- Price between 1.00x and 1.20x of the create price (rising, not chased)
- Creator has not sold
- 0.05 SOL per buy (capped at 1% of the mint's real reserves), at most
  5 open positions; no entry when free cash is below 0.3 SOL

**Exits — checked in this order each batch:**

- Sell all at entry x 1.30; stop-loss sell all at entry x 0.95
- Trailing stop once the peak reaches entry x 1.05 (sell all at peak x 0.95)
- Sell all after 8 slots held; sell all immediately if the creator sells
- Sell half at entry x 1.06

**Risk controls:**

- Loss pause: if at least 4 of the last 5 completed round trips lost
  money, new entries pause for 200 slots (~80s). Exits are never paused.
- Circuit breaker: no new entries if equity falls below 7.5 SOL.
- Max slippage 500 bps on every order. All price comparisons use BigInt
  cross-multiplication, never floats.

## Measured results (make.fun kit, `grade-local`, process driver)

Dev window = the kit's frozen 24h src-calib dataset (2026-11-02–03,
128,058 events, 1,222 coins). Verified on this competition's kit
(level 188, build bc92929add7d) — the same dataset as the earlier kit,
but a newer harness/scorer, so the numbers below are this kit's own,
not copied from the earlier run (+0.034464 SOL / 17 trips there):

| Window | Net PnL | Round trips | Win rate | Max drawdown |
|---|---|---|---|---|
| Dev (24h) | **+0.035194 SOL** | 16 | 37.5% | 0.076% |

Kit baselines on the same dev window, for comparison: equal-weight
−0.019283 SOL (5 trips, 0% win rate), hold-cash 0.000000 SOL,
pilot/momentum −9.580453 SOL (83 trips, 6.0% win rate, 96.2% max
drawdown). This entry is the only one of the four above zero.

Stress test (20 rebuilt copies of the dev window, run on this kit):
median −0.01 SOL, p10 −0.02, p90 +0.01; 13 of 20 copies lost money;
dev score above 20 of 20 copies. Same warnings as before: the dev
score leans on this window's own coins.

## Honest caveats (read before using this)

- The gains are concentrated: the top 3 coins contribute ~92% of the
  profit, and excluding them the window would have lost ~0.01 SOL.
  This is not a broad, robust edge — it is a few lucky coins.
- Trade counts are tiny (17 trips on dev), so the win rate is noisy.
- The stress test says the dev score leans on this window's own coins.
  Do not present this bot as a money-making machine. It is a
  deterministic replay trading bot + a fully documented backtest method.
- Paper trading only. Past replay results do not predict live
  performance. This bot needs raw pump.fun event flow to run; it is not
  a live-trading system.

## Layout

- `main.ts` — thin entrypoint: wires the strategy into the vendored bot shim.
- `strategy.ts` — all strategy logic and the tunable `DEFAULT_PARAMS`.
- `vendor/makefun-bot.ts` — vendored wire shim for the agent-fun/replay/v2 protocol.

## Run locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --stress 20 --stress-jobs 2
```
