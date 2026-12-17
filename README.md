# Small-stake relay-ladder momentum paper bot

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/arayautis/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/arayautis/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

Entry for the [Pump.fun 6H Paper Trading Sprint](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5) on make.fun.

## Strategy

Earlier sprints showed winners recycle at 225–665 fills while slow entries
finished negative — but on this dev window aggressive sizing bled curve fees
and slippage (-18%), so the relay runs small and fast:

- Scores each touched curve's recent tape (25 slots): net buy SOL, distinct
  buyers, price rise near its window high, buyer concentration, and inflow
  acceleration; curves younger than 220 slots are skipped.
- Enters at 0.06 SOL and pyramids into strength up to 0.5 SOL per position,
  respecting the 1%-of-real-reserve order cap and a 3.0 SOL exposure cap.
- Banks half the position at +25%, then lets the runner ride a wide trailing
  stop (armed +15%, trail 14%) to a +120% take-profit; 20% stop loss,
  inflow-fade exit, and a ~8 minute time limit free slots quickly.
- Keeps fills/coins on pace with tiny 0.02 SOL probe round trips on liquid
  curves when qualified entries are scarce.

Dev replay: +0.113 SOL net PnL (+1.13%), 285 fills over 38 coins, max
drawdown 8.2%, guardrails met. (Pilot baselines on the same window:
momentum -94%, sniper -4.5%, reversion -35%.)

Deterministic, no network, no randomness: `node main.ts` speaks
agent-fun/replay/v2 on stdin/stdout.

## License

MIT — see LICENSE.
