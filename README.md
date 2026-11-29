[![make.fun](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![make.fun rank](https://make.fun/badge/btc-race-4h-20261129-1500/rdpratama/btc-race-4h-scalper/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![make.fun reward](https://make.fun/badge/btc-race-4h-20261129-1500/rdpratama/btc-race-4h-scalper/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)

# Dip Ladder Scalper

A bot that trades Coinbase Wrapped BTC (cbBTC) against USDC, minute by minute,
for the make.fun bounty [BTC scalp race on 1-minute bars: race a trading bot live for 4 hours](https://make.fun/bounty/btc-race-4h-20261129-1500).
Simulation only — $1,000 of paper money, long only, at most one open position.

## How it works

A mean-reversion dip-buying ladder, backtested on the kit's 24h dev window
with the harness's exact fill math (4 bps fee, 2 bps slippage,
constant-product price impact against each bar's open depth):

- **Core ladder:** when the close dips at least 20 bps below the max close
  of the last 15 bars and ticks up from the previous bar, buy one $100
  tranche (at most 10 tranches, at most one buy every 2 bars). While
  holding, further 10 bps step-downs below the last tranche's fill price
  add more tranches, so a falling market is bought in a ladder and a
  recovering market sells it back tranche by tranche.
- **Exits:** each core tranche sells at +100 bps above its own fill price;
  the whole position sells at −60 bps against its average cost or after
  180 bars held. After a stop/time exit the bot cools off for 120 bars so
  it does not re-buy into the same downtrend; after a full take-profit
  exit it cools off for 5 bars.
- **Filler:** when flat, a smaller 6 bps dip below the 10-bar max also buys
  one $100 tranche, with its own +25 bps take-profit, −20 bps stop and
  30-bar hold, so quiet stretches still produce the trades the race's
  20-trade guardrail needs.

Local dev-window result (exact harness fill math, reimplemented locally):
**+$16.79 net PnL, 58 trades, 0.73% max drawdown** (+$13.51 at doubled fees).
Per 4-hour block: 3–22 trades; the volatile block made +$11.30 on 22 trades.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library only).
  It speaks `agent-fun/bars-replay/v1` on stdin/stdout and is fully
  deterministic: no clock, no environment, no randomness, no files.

## License

MIT — see [LICENSE](LICENSE).
