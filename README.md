# 6-Hour Solana Memecoin Paper-Trading Bot

[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/ovokai/solana-sprint-6h/rank.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/ovokai/solana-sprint-6h/reward.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

[6-Hour Solana Memecoin Paper-Trading Bot on make.fun](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A conservative paper-trading bot for the pump.fun bonding-curve replay
(agent-fun/replay/v2). It trades 10 SOL of paper money over a 6-hour replay of
Solana memecoin data. Nothing is traded for real.

## Strategy

- **Enter only on confirmed, sustained momentum**: a mature curve whose recent
  tape (20 trades spanning at least 60 slots) shows at least 6 distinct buyers,
  0.15+ SOL of net inflow, price up 8–35% over the window and sitting near its
  window high. Vertical spikes and split-second bursts are skipped.
- **Small, fixed size**: about 0.10 SOL per coin, capped at 1% of the curve's
  real SOL reserve; at most 5 positions open at once.
- **Let winners run**: exits are a stop-loss (−15%), a trailing stop that arms
  only after the position doubles (banking the move on a 30% giveback), a
  big-sell warning, or a 6000-slot time limit. Winners are not cut at +25%:
  the fat right tail (a curve running to completion) is what pays for the
  many small losers.
- **Breadth first**: the bot keeps turning over small positions so it can reach
  the 20-coin round-trip guardrail; entry bars loosen slightly late in the run
  if breadth is lagging.

## Run

Zero dependencies, Node 22+ only:

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout: it reads `hello`, `batch`
and `done` JSON lines and writes exactly one `reply` per batch. It is fully
deterministic — no clock, no randomness, no network, no disk writes — so two
executions produce byte-identical action logs.

## License

MIT — see [LICENSE](LICENSE).
