# makefun-stocks-race-24h-20261202

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/alprasta/makefun-stocks-race-24h-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/alprasta/makefun-stocks-race-24h-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Four Tranche — a two-layer scalper that trades the four tokenized US stocks
(NVDAX, QQQX, SPYX, TSLAX) minute by minute on the make.fun bars-replay
harness, long only, $1,000 paper.

## Strategy

The dev window is a slow grind, not a sprint: the four xStocks move only
1–9 bps a minute, NVDAX and TSLAX do the moving, QQQX and SPYX mostly sit
flat, and a full-size round trip costs about 42 bps (10 bps fee + 5 bps
slippage each way, plus impact). The bot runs a tranche-grid family retuned
for those costs and speeds, per symbol:

- **Micro layer** — buys small dips under the 10-bar mean (20 bps under, in
  50-USDC tranches) and lets go on a +160 bps target, a −120 bps stop, or
  60 bars of age. At 42 bps a round trip the target has to be wide; the
  layer is nearly break-even on its own and exists to keep the bot trading
  while the core waits.
- **Core layer (the edge)** — fires only on a real breakout: the close 18 bps
  over the 120-bar mean while that mean is not falling over the last 60 bars.
  It commits up to half the equity (the weight cap) in 150-USDC slices,
  takes half off at +450 bps, stops the rest at −150 bps, and the surviving
  half leaves when price mean-reverts back across the 120-bar mean. Dip
  entries against the long mean are tuned off on this window — they caught
  falling knives in the afternoon fade and lost money.

A drawdown brake dumps everything if equity slips 2% off its peak, and from
bar 1260 the bot flattens and stops entering for good, so the window never
ends holding a stale bag.

All money is big integers in USDC raw units (6 decimals); every comparison
is exact integer arithmetic, so two runs on the same bars produce identical
orders. No randomness, no wall clock, no network, no files outside the repo.

## Dev-gate result (frozen dev window, official local grader)

Graded with the kit's `grade-local`, process driver, twice — both runs
identical (see Determinism below):

| Metric | Value |
|---|---|
| Net PnL | **+29.138189 USDC** (29,138,189 micro-USDC) |
| Return | +2.9138189% |
| Trades | 61 over 4 symbols (win rate 0.75) |
| Max drawdown | 0.9677718% |
| Fees | 5.287120 USDC |
| Net PnL at 2x fees | +23.847366 USDC |
| Rejected orders | 0 |
| Guardrails | met (≥20 trades, max DD ≤25%) |
| Dev gate | **PASS** (net PnL > $0) |
| 90% bootstrap interval | 0.811059 … 58.981836 USDC |

Per-symbol (local tuning mirror, cross-checked against the grader):
NVDAX +$19.74 (47 trades), TSLAX +$9.75 (6), QQQX +$0.58 (4),
SPYX −$0.93 (4). The core layer is the edge (core-only: +$24.30);
the micro layer adds a little on top (micro-only: +$1.32).

Robustness: the result stays positive across a neighbourhood of the tuned
parameters (each varied one at a time: +$8.23 … +$26.78 at the earlier
checkpoint) and at 2x fees (+$23.85 official / +$21.52 mirror). The second
half of the dev window alone loses money (−$17.68 standalone) — the
afternoon fade stops out core breakouts — so this is a dev-window edge with
a known weak regime, not a guarantee for the race window.

## Determinism

Two `grade-local` runs, same command, same kit:

- action_log_sha256: `44a97a361a18ed9e19a8399e916ea03cff559493dd18cf9dc948f81a6bb221b6`
  (identical across all three grade-local runs, including before and after
  the README and LICENSE were added)
- L1 regrade: reproduced byte for byte

(The result_sha256 moves with the repository snapshot hash, so it changes
when docs are added; the action log — the entry's own output — is
identical.)

## Run it

```sh
node cli/makefun.mjs grade-local --kit <kit dir> --bot . --driver process
```

Or run the bot directly against the harness protocol (Node 22, type
stripping — erasable syntax only, no build step):

```sh
node main.ts
```

## Files

- `main.ts` — the entrypoint (Node 22, `agent-fun/bars-replay/v1`)
- `vendor/makefun-bars.ts` — the kit's SDK shim, byte-identical
  (sha256 `9677370b0ab7e759c486a929afc95a11fb0fb32c7ec37053d3ebabd426aec5c8`)
- `README.md` — this file
- `LICENSE` — MIT

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
