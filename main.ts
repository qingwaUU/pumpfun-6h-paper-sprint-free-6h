// main.ts — thin entrypoint for the pump.fun 6H paper-sprint bot.
// All strategy logic lives in strategy.ts; the wire protocol is owned
// by the vendored shim in vendor/makefun-bot.ts. The bot is a pure
// function of its batches: no clock, no randomness, no I/O, so the two
// harness executions reproduce byte for byte.

import { runBot } from "./vendor/makefun-bot.ts";
import { createStrategy, DEFAULT_PARAMS } from "./strategy.ts";

// Wired with the validated v2 parameters explicitly, so the entrypoint
// — not a default buried in strategy.ts — states what this entry runs.
const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch(state, batch) {
    return strategy.handleBatch(state, batch);
  },
});
