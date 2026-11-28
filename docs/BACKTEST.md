# Backtest

`packages/backend/src/scripts/backtest.ts` replays Relay's **real decision code** on simulated
experiments where the true answer is known in advance. It is seeded, so every run gives the same numbers.

```bash
cd packages/backend && npx tsx src/scripts/backtest.ts > ../../docs/backtest-results.json
```

What it uses from the codebase (not re-implemented):
`WIN_THRESHOLD` / `LOSS_THRESHOLD` (`flagsmith/results.ts`), `decideKill()` (`workers/killSwitch.ts`),
`updateScore()` and `weightForTrust()` (`trust/score.ts`) with the default rollout tiers.
Win probability is a Beta-Binomial Monte Carlo, the Bayesian method Flagsmith reports.

> These are **simulated users**, not real people. The point is to check Relay's rules against a known truth at scale.
> Real-world evidence is separate: 82 unit tests and two full end-to-end runs on GitHub (issues #1 and #4 in relay-flags-demo).

## A. Ship or revert? (3,000 experiments, checked every 5 minutes)

| | |
|---|---|
| Genuinely better changes that reached a win card | **94.4%** |
| Worse changes auto-reverted | **91.1%** |
| Harmful changes that reached a win card (a human still has to approve) | **1.6%** (17 of 1,043) |
| Accuracy when Relay made a call | 82.7% |
| No-effect changes shipped (harmless, caused by checking every 5 min) | 211 of 932 |
| Still inconclusive after 80 minutes | 680 |
| Median time from merge to a decision | 15 min |

## B. Kill switch (2,000 deploys, checked every 10 seconds)

| | |
|---|---|
| Buggy deploys (8–60% errors) turned off | **100%** |
| Median / 95th percentile time to kill | **20 s** / 80 s |
| Healthy deploys turned off by mistake | 2.3% (the safe direction: users fall back to the old code) |

## C. Trust ladder (40 changes per agent persona)

| Agent | Ends at | Users exposed to bad changes vs a fixed 50% rollout |
|---|---|---|
| Strong agent | 50% of users | **−49%** |
| Average agent | 10% of users | **−78%** |
| Weak agent | 5% of users | **−88%** |
