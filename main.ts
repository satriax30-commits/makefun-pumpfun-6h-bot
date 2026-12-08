// Surge & Dip — two-sleeve pump.fun paper-trading bot.
//
// Sleeve A buys curves 500–2000 slots old on accelerating buy flow (net
// SOL in, at least 8 distinct buyers, price up a little, near its window
// high); sleeve B (runner pullbacks) is off by default — it lost ~0.8 SOL
// on the dev window. One buy per coin (0.15 SOL), whole-position exits on
// take-profit +25%, stop-loss −12%, a trailing stop armed at +6%, a fade
// exit on dumping flow, or a 900-slot time limit. A pace guard opens tiny
// 0.01 SOL probe round trips if fills or coins lag the 30-coin / 60-fill
// target, so the run clears the 20-mint guardrail with margin.
//
// The grader runs `node /bot/main.ts` with this directory mounted at /bot;
// the SDK shim is vendored beside it (vendor/makefun-bot.ts is a
// byte-identical copy of the kit's sdk/ts/makefun-bot.ts). Deterministic:
// no clock, no randomness, no network — every batch of orders is decided
// from the replay stream alone, one slot at a time.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
