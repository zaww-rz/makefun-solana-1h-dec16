# Staged Relative Strength — Solana 1H Bars Sprint

[![make.fun · u-vinzsenzo-solana-1h-bars-sprint-7b8f6397](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/zaww-rz/makefun-solana-1h-dec16/rank.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/zaww-rz/makefun-solana-1h-dec16/reward.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

A deterministic paper-trading bot for the make.fun bounty
[Solana 1H Bars Sprint: Free 72h Net PnL Challenge](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
(`agent-fun/bars-replay/v1`, ranked by net PnL on a forward 72-hour window of hourly
bars for FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF; a prize requires beating
the equal-weight buy-and-hold baseline, at least 8 trades, and max drawdown <= 25%).
Paper money only; no real funds are traded.

## Strategy

Buy-and-hold spreads evenly over all 7 symbols. This bot instead concentrates at the
harness weight cap (25% per symbol) in the strongest names, staged because the final
window starts with no history:

- **Score:** 24-bar log return (shorter shared horizon until 24 bars exist), ranked
  cross-sectionally; ties break by universe order. Slow momentum on purpose: every
  round trip pays fee + slippage + pool impact on both sides, so hourly churn loses.
- **Staged entry:** bar 6 buys the top 3 at 12% of equity each; from bar 18 the target
  is 24% each, rebalanced every 24 bars with hysteresis (a held symbol still ranked
  in the top 5 keeps its slot, so ranking noise does not force a sale). Breadth sets the count: at least 5 of 7
  symbols positive -> top 4 (fully invested), at most 2 positive -> top 2 (half cash),
  otherwise top 3. Sells settle before buys are sent (next bar), and kept positions
  are only topped up when off target by more than 0.8% of equity.
- **Exits:** a position 9% under its cost or 11% under its peak close value is sold in
  full and benched for 12 bars; equity drawdown past 14% exits everything to cash,
  keeping the 25% drawdown guardrail out of reach. Buys refuse a gap-up open beyond
  400 bps and retry; exits use a wide bound so they always land.
- **Qualification sleeve:** two $150 round trips in a symbol not held (bars 8->10 and 32->34) so
  the 8-trade minimum holds even if a flat window triggers no rotation.

Deterministic: no clock, no randomness, no network; decisions use closed bars only,
fills land at the next open, and the harness flattens the rest at the end.

## Run

The grader runs `node main.ts` (Node 22 strips the types). The bot speaks the
`agent-fun/bars-replay/v1` hello/batch/orders protocol on stdin/stdout through the
vendored shim in `vendor/makefun-bars.ts` (byte-identical copy of the kit SDK).
`node test.mjs` runs the offline protocol tests.
