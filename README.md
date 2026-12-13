# pumpfun-6h-replay-dec13

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Hellboys87/pumpfun-6h-replay-dec13/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Hellboys87/pumpfun-6h-replay-dec13/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for make.fun's Pump.fun 6h replay. It tracks a short trade tape per mint and only enters coins that already proved demand — past the bundled-launch slots, with a real SOL reserve large enough for the 1%-of-reserve order cap to matter, strong net inflow, many distinct buyers, no dominant single buyer, a creator who has not sold, and moderate (not parabolic) momentum. It starts modestly, pyramids adds into confirming winners, and exits the whole position on stop-loss, trailing drawdown from peak liquidation value, creator sell, flow reversal, stagnation, time stop, or near graduation. A tiny probe lane keeps the 20-coin round-trip guardrail on pace if the main strategy recycles too slowly.

## Run

The grader runs the entrypoint directly; there is nothing to install:

```sh
node main.ts
```

It speaks the `agent-fun/replay/v2` protocol on stdin/stdout via the vendored SDK shim in `vendor/makefun-bot.ts`. No clock, no randomness, no network: the same batch stream always produces the same orders.

Built for [make.fun](https://make.fun/?ref=9xcq3bkm).
