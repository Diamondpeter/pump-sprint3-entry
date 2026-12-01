// Steady Eddy — entrypoint for the Six-Hour Pump.fun Paper Trading Sprint.
//
// The grader runs this file as `node /bot/main.ts` (Node 22 strips the types,
// no build step, no install). All it does is wire the strategy in strategy.ts
// into the replay harness: the harness sends a hello, then one batch of chain
// events per slot, and this bot answers each batch with its orders for that
// slot. The strategy itself is a pure function of those batches — no clock, no
// randomness, no network — so the two runs the grader executes produce the same
// action log byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

/** Public name of this entry, shown on the bounty page. */
const BOT_NAME = 'Steady Eddy';

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});

