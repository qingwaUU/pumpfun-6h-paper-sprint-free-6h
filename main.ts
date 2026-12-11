// Pump.fun 6H Paper Sprint — v2 fresh-launch sniper entry.
//
// Thin entrypoint: the strategy lives in strategy.ts, the protocol in the
// vendored SDK shim (vendor/makefun-bot.ts, a byte-identical copy of the
// kit's sdk/ts/makefun-bot.ts). Run by the grader as `node /bot/main.ts`.
//
// Deterministic: no clock, no randomness, no network — the same batches
// always produce the same orders, so the two grading executions agree.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
