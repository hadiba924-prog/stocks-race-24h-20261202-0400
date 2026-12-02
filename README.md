[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/hadiba924-prog/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/hadiba924-prog/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# Breakout Trend Rider

A trading bot for the make.fun bounty **Race a tokenized stock trading
bot live for 24 hours** (`stocks-race-24h-20261202-0400`). It trades four
tokenized US stocks on Solana — NVDAX, QQQX, SPYX and TSLAX — minute by
minute on 1-minute bars, starting with $1,000 of paper money, long only,
no leverage, no shorts.

## How it works

Tokenized stocks drift sideways most of the day and then run in
multi-hour trends, so the bot only buys a genuine breakout and then rides
it:

- **Entry:** the 60-minute return is above +0.5%, the 30-minute return
  above +0.2%, the 4-hour return is positive, and the close is within
  0.3% of its 120-bar high. First buy is 25% of equity.
- **Adds:** while the trend strengthens it adds 12.5% of equity when the
  60-minute return tops +1.0%, and another 12.5% when it tops +1.5%
  (never above the 50% per-position weight cap).
- **Exits:** a trailing ladder sells a third 0.8% below the peak since
  entry, half of the rest 1.5% below it, and the remainder 2.5% below it.
  A fast exit sells everything when the 60-minute return turns below
  −0.3% or the position is 1.5% under cost. If the trend makes a new
  high after a partial sale, the sold fraction is bought back once.
- **Guards:** no new entries once equity falls under $980, no new
  entries in the last hour, and a 30-bar cooldown after a full exit.
  Every order caps slippage at 1%.

All thresholds are round numbers and identical for every asset. The bot
reads only the bars and fills the harness sends — no wall clock, no
network, no files outside the repository — so two runs on the same data
produce identical orders.

## Dev-window results

Graded locally with the kit's own grader
(`node cli/makefun.mjs grade-local --kit . --bot . --driver process`)
on the frozen 24-hour dev window:

| Metric | Value |
| --- | --- |
| Net PnL | **+$8.74** |
| Trades | 21 (guardrail: ≥ 20) |
| Max drawdown | 1.29% (guardrail: ≤ 25%) |
| Net PnL at 2× fees | +$4.37 |
| Fees paid | $4.36 |
| Rejected orders | 0 |
| Per-asset PnL | NVDAX +$7.38 (11 trades), TSLAX +$1.49 (8), QQQX −$0.13 (2), SPYX $0.00 (0) |

For comparison, the kit's baselines on the same window: buy-and-hold
+$1.96 (4 trades), momentum −$36.40, ema-cross −$64.77, adx-momentum
−$54.51, rsi-bollinger −$31.87, hold-cash $0.00. The bot passes the dev
gate (net PnL above $0) with margin, meets the trade and drawdown
guardrails, and its edge survives doubled fees.

Two local grading runs produce byte-identical action logs
(`action_log_sha256 28a2d47878b23862e20469fb08faa0786d019b1ebd2a46cf865d59a998ff0806`),
so the entry is deterministic.

## Grade it locally

From the unpacked kit directory (Docker is not needed; the process
driver runs the bot on this machine):

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

The score to expect on the frozen dev window is net PnL **+$8.74**,
21 trades, max drawdown 1.29%, with byte-identical action logs across
runs (`action_log_sha256
28a2d47878b23862e20469fb08faa0786d019b1ebd2a46cf865d59a998ff0806`).

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, speaks
  `agent-fun/bars-replay/v1` via the vendored shim)
- `vendor/makefun-bars.ts` — the kit's SDK shim, byte-identical
- `LICENSE` — MIT

## License

MIT — see [LICENSE](LICENSE).
