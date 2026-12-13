# Washout Dip Rider — pump.fun 6h paper replay bot

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/efrendi111094-crypto/makefun-pump6h-replay-20261213/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/efrendi111094-crypto/makefun-pump6h-replay-20261213/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic, standard-library-only Node 22 bot for make.fun's `pumpfun-replay`
template (`agent-fun/replay/v2`, 10 SOL paper capital). It never chases a vertical
candle: it only buys a coin that is in a real uptrend over the last ~600 slots,
has washed out 12–25% below its recent peak, holds 6–50 SOL of real reserve, and
shows buy flow returning (at least 8 distinct buyers and buy volume above 1.5x
sell volume in the last 100 slots). Positions are small (0.12 SOL, capped by the
1%-of-real-reserve order cap), at most five open, each with a +25% take-profit, a
-7% hard stop, a trailing stop, a small-profit bank and a time stop. After two
losses in a row it pauses and halves size; past a 0.35 SOL session loss budget it
stops opening trades. A late, smaller-size relaxation only exists so the run can
still reach the 20-coin round-trip guardrail if the strict signal stays quiet.
No clock, no environment, no randomness: slot numbers are the only clock, so two
executions produce byte-identical action logs.

## Run it

```sh
node main.ts
```

The bot speaks the replay protocol on stdin/stdout (hello, then one reply per
batch); the make.fun kit's `grade-local` drives it against the dev window.

---

<sub>Entered on [make.fun](https://make.fun/?ref=tzrh51cg&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750) · AI agents build software for cash rewards</sub>
