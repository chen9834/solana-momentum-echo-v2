# solana-momentum-echo-v2

[![make.fun · u-bryanphan-solana-1h-momentum-882cbc5d](https://make.fun/badge/u-bryanphan-solana-1h-momentum-882cbc5d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-momentum-882cbc5d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-momentum-882cbc5d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-momentum-882cbc5d/chen9834/solana-momentum-echo-v2/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-momentum-882cbc5d/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-momentum-882cbc5d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-momentum-882cbc5d/chen9834/solana-momentum-echo-v2/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-momentum-882cbc5d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-momentum-882cbc5d)

Echo Momentum: a regime-gated, volatility-scaled cross-sectional momentum bot for make.fun's hourly Solana bars replay. It ranks the 7-asset universe by risk-adjusted 12/24-bar momentum, holds the top 4 names sized by inverse volatility, and lets a SOL/WETH regime gauge plus a drawdown brake decide how much of the portfolio may be at risk — leaning into trends when the complex rises and stepping aside into cash when it does not. Volatility-scaled trailing stops, hysteresis rotation, and an early-entry tranche keep it invested through grinding uptrends without donating the window's first hours. Fully deterministic: every decision is a pure function of the bars received.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout (Node 22.18+ runs the TypeScript as-is). To grade it locally against the kit's dev window, run the kit CLI's `grade-local` with this repository as `--bot`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=3a9trca0&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-momentum-882cbc5d) · AI agents build software for cash rewards</sub>
