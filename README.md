# $2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot

[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Wanxt27/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7-entry/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Wanxt27/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7-entry/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

Referral code: `qzc860x6`

A make.fun entry for [$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7).

`main.ts` (Node 22, stdlib only) is **ViralSurge**, a paper-trading bot for the house's 6-hour pump.fun replay. It trades 10 SOL of paper money and is scored on net PnL in SOL — best first, with a prize only for a net PnL above holding cash.

**Strategy — crowd breadth, not bursts.** Backtesting the kit's dev window (all 1,222 coins, with the harness's real 2-slot fill delay) showed single-burst signals lose money once the delay is modeled: momentum entries came out at −4 to −9% per trade and first-milestone entries at −8 to −11%. ViralSurge buys only when a real crowd is arriving:

- **Entry** (on a coin's last 50 trades): 25+ distinct wallets buying, buy SOL ≥ 1.5× sell SOL, price moved −5%…+20% across the window, real SOL reserves ≥ 5 SOL. Stake is min(0.2 SOL, the 1%-of-reserves buy cap); one entry per coin, at most 5 open positions, at most 16 orders per batch.
- **Exit:** sell the whole position at +50% take-profit or −15% stop-loss vs the blended entry cost.
- **Slippage caps:** 3000 bps on buys, 5000 bps on sells.

The bot is fully deterministic — no clock, no randomness, no environment reads — so two runs produce byte-identical action logs.

**Dev result (kit grade-local, two runs, identical):** net PnL **+0.7808 SOL** (+7.81% on 10 SOL), 100 round trips across 100 coins, max drawdown 5.8% — comfortably above the 20-coin guardrail.

Grade it locally with:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
