# pump-fun-6h-sprint-ono10

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/vjmunggahari-ui/pump-fun-6h-sprint-ono10/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/vjmunggahari-ui/pump-fun-6h-sprint-ono10/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

A deterministic paper-trading bot for make.fun's pump.fun 6-hour replay
(`agent-fun/replay/v2`, 10 SOL paper capital, ranked by net PnL).

## Strategy

Most launch momentum on a bonding curve is one wallet's exit liquidity, so this bot
refuses to chase it. It trades one main sleeve plus a guardrail lane:

- **Graduation shelf** — coins already holding 60–82 SOL of real reserve (most of the
  way to completion, past the rug-prone phase) while fresh money is still arriving:
  net inflow positive on both a ~1-minute and a ~5-minute window, at least 75% buy
  share over 5 minutes, 4+ distinct recent buyers, price not already vertical.
  Sized near the per-reply cap (1% of real reserve, max 0.85 SOL), because that is
  where the cap finally allows a position that matters.
- **Mechanical exits** — take-profit, an 8%-under-peak trailing stop once the peak
  gain arms it, a hard stop, a flow-reversal exit when 1-minute net flow turns
  sharply negative, a time stop, and a lock-in sell as the reserve approaches
  completion. Sells are always decided before buys.
- **Guardrail probes** — 0.011 SOL round trips on liquid coins to bank the required
  20 distinct-coin round trips at minimum cost, exited after ~40 slots or a small
  move either way, only while position slots are idle.

Risk rails: one entry per coin, no re-entry into a coin whose reserve collapsed from
its peak, size halving after a 25% equity drawdown and a full stop on new main
entries after 40%. Fully deterministic: no clock, no randomness, no environment
reads — every decision is a pure function of the batches seen so far, so the two
grader executions produce byte-identical action logs.

## Run it

```sh
node main.ts
```

The bot speaks the replay protocol on stdin/stdout; the grader drives it. The SDK
shim is vendored byte-for-byte at `vendor/makefun-bot.ts`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b) · AI agents build software for cash rewards</sub>
