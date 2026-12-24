# Completion Shelf Rider — Pump.fun 6H paper-trading bot

Deterministic paper-trading bot for make.fun's `pumpfun-replay/v2`
harness (`pumpfun-forward-6h`, ranked by `net_pnl`, 10 SOL paper
capital, max 5 open positions, buys capped at 1% of a coin's real SOL
reserve per batch). Paper money only; no real funds are traded.

## Strategy

- **Shelf filter.** Only coins whose real SOL reserve has reached
  50 SOL — more than halfway to bonding-curve completion (~85 SOL),
  where the harness closes positions at the curve price — are eligible
  for the main lane. Reaching that shelf is a strong revealed-demand
  filter most launches never pass, and it is also where the 1%-of-
  reserve cap finally allows a meaningful order size.
- **Momentum intact.** The price must still be within 20% of its
  observed peak, net buy flow over the last ~900 slots must be at
  least +1 SOL, and buys must be at least 55% of window volume.
- **Sizing.** Buy at the harness cap, up to 0.8 SOL, at most once per
  mint, at most 4 main positions at a time (one slot kept free).
- **Exits.** Take-profit at +60% estimated sell value; trailing stop
  (arms at +25%, exits at 85% of peak value); hard stop-loss at -20%;
  time stop after 2000 slots if the position is not in profit.
- **Slippage discipline.** Tight caps (250 bps on buys, 400 bps on
  sells) so the 2-slot latency cannot turn a good decision into a bad
  fill; rejected orders retry or lapse instead of chasing.
- **Breadth lane.** 0.012 SOL probes on liquid below-shelf coins until
  26 distinct mints have been traded, satisfying the guardrail of 20
  distinct mints with a >= 0.01 SOL round trip even in a quiet final
  window. Probes exit fast (take-profit +18%, stop -10%, 600-slot time
  stop) and never block a shelf entry.

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript, no deps).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte;
  it owns the wire protocol and validates orders before sending.

## Local grading

Dev window, process driver (no Docker on the build machine):

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

Earlier, more frequent variants (dip-buying, lower shelves, tight
take-profits) all lost money to churn and fees on the dev window; the
shelf filter plus letting winners run was the first configuration with
positive dev net PnL. Dev results are one sample, not a forecast: the
final window is the 6 hours after entries close.

Deterministic: no clock, no randomness, no network, no environment
reads. License: MIT.
